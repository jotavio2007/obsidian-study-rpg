"""Orquestrador híbrido (PROMPT v55, Fases 1.3 e 1.7).

FastAPI, bind 127.0.0.1:8000, workers 1, Bearer token, CORS explícito.
Três buckets independentes de rate-limit (15 / 120 / 240 req/min). Corpo HTTP
limitado a 22_020_096 bytes (413 se ultrapassar), nunca request.json() irrestrito.

Execução: `uvicorn orquestrador:app --host 127.0.0.1 --port 8000 --workers 1`
(a partir de termux-backend/).
"""

from __future__ import annotations

import json
import os
import time
import uuid

import httpx
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from budget import RequestContext
from catalog import detectar_effective_num_parallel
from coordinators import classificar_categoria, rotear_requisicao
from models import ChatRequest, resolver_is_private, validar_execution_path
from providers import cascata_nuvem
from rag import RagStore
from scheduler import CanceladoDuranteEspera, InsufficientRam, ModelResourceScheduler, SchedulerBusyTimeout
from task_registry import TaskRegistry, agora_ms

LIMITE_CORPO_HTTP_BYTES = 22_020_096
BUCKETS = {"inferencia": 15, "status": 120, "cancel": 240}

TOKEN_ARQUIVO = os.path.expanduser("~/.orquestrador_token")


def carregar_token() -> str:
    """Token local: ~/.orquestrador_token (0600) ou variável de ambiente."""
    try:
        with open(TOKEN_ARQUIVO, encoding="utf-8") as f:
            token = f.read().strip()
            if token:
                return token
    except Exception:
        pass
    return os.environ.get("ORQUESTRADOR_TOKEN", "orquestrador-dev-token")


TOKEN = carregar_token()

registry = TaskRegistry()
scheduler = ModelResourceScheduler(effective_num_parallel=detectar_effective_num_parallel())
rag_store = RagStore(os.path.expanduser("~/.orquestrador_rag.db"))
_buckets: dict[str, list[float]] = {}


def _dentro_do_bucket(nome: str, cliente: str) -> bool:
    """Bucket independente por rota, janela de 60 s."""
    agora = time.time()
    chave = f"{nome}:{cliente}"
    eventos = [t for t in _buckets.get(chave, []) if agora - t < 60]
    if len(eventos) >= BUCKETS[nome]:
        return False
    eventos.append(agora)
    _buckets[chave] = eventos
    return True


def _mem_available_bytes() -> int:
    try:
        with open("/proc/meminfo", encoding="utf-8") as f:
            for linha in f:
                if linha.startswith("MemAvailable:"):
                    return int(linha.split()[1]) * 1024
    except Exception:
        return 0
    return 0


async def _telemetria() -> dict:
    contagens = await registry.contagens()
    residentes = scheduler.residentes()
    return {
        "ok": True,
        "activeModel": residentes[0] if residentes else None,
        "switchingFrom": None,
        "switchingTo": None,
        "memAvailableBytes": _mem_available_bytes(),
        "thermalLoad": "unavailable",
        "activeTasksCount": contagens["activeTasksCount"],
        "activeTombstonesCount": contagens["activeTombstonesCount"],
    }


def _envelope_tarefa_privado(tarefa: dict) -> dict:
    """No /v1/status de tarefas privadas: sem texto derivado do prompt/resposta
    em result.payload (só metadados estruturais) e error.message genérica."""
    copia = dict(tarefa)
    if copia.get("isPrivate") is not False:
        if isinstance(copia.get("result"), dict):
            copia["result"] = {"kind": copia["result"].get("kind")}
        if isinstance(copia.get("error"), dict):
            copia["error"] = {
                "code": copia["error"].get("code", "ERRO"),
                "message": f"erro {copia['error'].get('code', 'ERRO')}",
                "retryable": bool(copia["error"].get("retryable", False)),
            }
    return copia


async def _ollama_gerar(modelo: str, mensagens: list, timeout_ms: int) -> str | None:
    """Geração via Ollama local; None se o daemon estiver inacessível."""
    try:
        async with httpx.AsyncClient(timeout=timeout_ms / 1000.0) as cliente:
            resp = await cliente.post(
                "http://127.0.0.1:11434/api/chat",
                json={"model": modelo, "messages": mensagens, "stream": False,
                      "options": {"num_predict": 512}},
            )
            if resp.status_code != 200:
                return None
            return resp.json().get("message", {}).get("content")
    except Exception:
        return None


def create_app() -> FastAPI:
    app = FastAPI(title="Orquestrador Study RPG", version="1.3.0")

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["app://obsidian.md", "capacitor://localhost", "http://localhost"],
        allow_methods=["GET", "POST"],
        allow_headers=["*"],
    )

    @app.middleware("http")
    async def limitar_corpo(request: Request, call_next):
        if request.method == "POST":
            corpo = await request.body()
            if len(corpo) > LIMITE_CORPO_HTTP_BYTES:
                return JSONResponse(
                    {"code": "PAYLOAD_TOO_LARGE", "message": "corpo excede 21 MiB", "retryable": False},
                    status_code=413,
                )
            request._body = corpo
        return await call_next(request)

    def _auth(request: Request) -> bool:
        return request.headers.get("Authorization") == f"Bearer {TOKEN}"

    @app.post("/v1/chat")
    async def chat(request: Request):
        cliente = request.client.host if request.client else "desconhecido"
        if not _dentro_do_bucket("inferencia", cliente):
            return JSONResponse({"code": "RATE_LIMITED", "message": "muitas requisições", "retryable": True}, status_code=429)
        if not _auth(request):
            return JSONResponse({"code": "UNAUTHORIZED", "message": "token inválido", "retryable": False}, status_code=401)
        try:
            dados = json.loads(await request.body() or b"{}")
        except Exception:
            return JSONResponse({"code": "INVALID_JSON", "message": "corpo JSON inválido", "retryable": False}, status_code=400)
        try:
            req = ChatRequest(**dados)
        except Exception as exc:
            return JSONResponse({"code": "VALIDATION_ERROR", "message": str(exc), "retryable": False}, status_code=422)
        is_private = resolver_is_private(req.isPrivate)
        task_id = req.taskId or str(uuid.uuid4())
        if request.headers.get("X-Request-ID") and request.headers["X-Request-ID"] != task_id:
            task_id = request.headers["X-Request-ID"]
        ctx = RequestContext()
        tarefa = await registry.registrar(task_id)
        tarefa["isPrivate"] = is_private
        if tarefa["state"] == "cancelled":
            return JSONResponse(_envelope_tarefa_privado(tarefa), status_code=200)
        texto = req.conteudo if isinstance(req.conteudo, str) else " ".join(
            p.texto for p in req.conteudo if p.tipo == "texto" and p.texto
        )
        await registry.iniciar_execucao(task_id)
        plano = await rotear_requisicao(ctx, texto, is_private, req.orchestratorMode,
                                        req.enableCloudPlanner, req.multi_step)
        categoria = plano["categoria"]
        mensagens = [{"role": "user", "content": texto}]
        try:
            if plano["estrategia"] == "local":
                lease = await scheduler.adquirir("qwen3:0.6b", ctx)
                try:
                    texto_gerado = await _ollama_gerar("qwen3:0.6b", mensagens, ctx.timeout_efetivo(120_000, externo=False))
                finally:
                    await scheduler.liberar("qwen3:0.6b")
                if texto_gerado is None:
                    ep = f"{plano['modo_efetivo']}:offline:{categoria}"
                    resultado = {"kind": "chat", "payload": {"texto": f"[offline] {texto[:200]}", "executionPath": ep}}
                    await registry.transicionar(task_id, "completed", "done", ep, resultado)
                    return JSONResponse({"taskId": task_id, "state": "completed", "executionPath": ep, "result": resultado})
                ep = f"{plano['modo_efetivo']}:ollama:{categoria}"
                resultado = {"kind": "chat", "payload": {"texto": texto_gerado, "executionPath": ep}}
                await registry.transicionar(task_id, "completed", "done", ep, resultado)
                return JSONResponse({"taskId": task_id, "state": "completed", "executionPath": ep, "result": resultado})
            # Fluxo nuvem (público, auto/cloud): planner já decidido; provedores.
            try:
                resposta = await cascata_nuvem(ctx, _chaves_provedores(request), mensagens)
                ep = f"{plano['modo_efetivo']}:cloud:{categoria}"
                resultado = {"kind": "chat", "payload": {"texto": resposta["texto"], "executionPath": ep}}
                await registry.transicionar(task_id, "completed", "done", ep, resultado)
                return JSONResponse({"taskId": task_id, "state": "completed", "executionPath": ep, "result": resultado})
            except Exception:
                # Bunker Offline Ollama (só público): tenta Ollama, senão offline.
                texto_gerado = await _ollama_gerar("qwen3:0.6b", mensagens, ctx.timeout_efetivo(120_000, externo=False))
                if texto_gerado is not None:
                    ep = f"{plano['modo_efetivo']}:ollama:{categoria}"
                    resultado = {"kind": "chat", "payload": {"texto": texto_gerado, "executionPath": ep}}
                else:
                    ep = f"{plano['modo_efetivo']}:offline:{categoria}"
                    resultado = {"kind": "chat", "payload": {"texto": f"[offline] {texto[:200]}", "executionPath": ep}}
                await registry.transicionar(task_id, "completed", "done", ep, resultado)
                return JSONResponse({"taskId": task_id, "state": "completed", "executionPath": ep, "result": resultado})
        except InsufficientRam as exc:
            ep = f"{plano['modo_efetivo']}:offline:ERR"
            erro = {"code": "INSUFFICIENT_RAM", "message": "memória insuficiente", "retryable": False}
            await registry.transicionar(task_id, "failed", "loading_model", ep, None, erro)
            return JSONResponse({"taskId": task_id, "state": "failed", "executionPath": ep, "error": erro}, status_code=503)
        except (SchedulerBusyTimeout, CanceladoDuranteEspera) as exc:
            ep = f"{plano['modo_efetivo']}:offline:ERR"
            erro = {"code": "SCHEDULER_BUSY_TIMEOUT", "message": "agendamento ocupado", "retryable": True}
            await registry.transicionar(task_id, "failed", "loading_model", ep, None, erro)
            return JSONResponse({"taskId": task_id, "state": "failed", "executionPath": ep, "error": erro}, status_code=503)

    @app.get("/v1/status")
    async def status(request: Request, taskId: str | None = None):
        cliente = request.client.host if request.client else "desconhecido"
        if not _dentro_do_bucket("status", cliente):
            return JSONResponse({"code": "RATE_LIMITED", "message": "muitas requisições", "retryable": True}, status_code=429)
        if not _auth(request):
            return JSONResponse({"code": "UNAUTHORIZED", "message": "token inválido", "retryable": False}, status_code=401)
        telemetria = await _telemetria()
        resposta: dict = dict(telemetria)
        if taskId:
            tarefa = await registry.consultar(taskId)
            if tarefa is None:
                return JSONResponse(
                    {"code": "TASK_NOT_FOUND_OR_EXPIRED", "message": "tarefa desconhecida ou expirada",
                     "retryable": False, "taskId": taskId},
                    status_code=404,
                )
            resposta["task"] = _envelope_tarefa_privado(tarefa)
        return JSONResponse(resposta)

    @app.post("/v1/cancel")
    async def cancel(request: Request):
        cliente = request.client.host if request.client else "desconhecido"
        if not _dentro_do_bucket("cancel", cliente):
            return JSONResponse({"code": "RATE_LIMITED", "message": "muitas requisições", "retryable": True}, status_code=429)
        if not _auth(request):
            return JSONResponse({"code": "UNAUTHORIZED", "message": "token inválido", "retryable": False}, status_code=401)
        try:
            dados = json.loads(await request.body() or b"{}")
        except Exception:
            return JSONResponse({"code": "INVALID_JSON", "message": "corpo JSON inválido", "retryable": False}, status_code=400)
        task_id = dados.get("taskId") or request.headers.get("X-Request-ID") or str(uuid.uuid4())
        resultado = await registry.cancelar(task_id)
        if resultado["acao"] == "capacidade":
            return JSONResponse(
                {"code": "TOMBSTONE_CAPACITY_EXCEEDED", "message": "teto de 500 tombstones excedido",
                 "retryable": True, "taskId": task_id},
                status_code=429,
            )
        return JSONResponse({"task": resultado["tarefa"]}, status_code=202)

    from endpoints_extra import register_extra_routes
    register_extra_routes(app, rag_store, auth_fn=_auth)

    return app


def _chaves_provedores(request: Request) -> dict:
    """Chaves externas: header efêmero X-Provider-Keys (JSON) ou arquivo
    ~/.orquestrador_secrets.json. Nunca logadas."""
    cabecalho = request.headers.get("X-Provider-Keys")
    if cabecalho:
        try:
            dados = json.loads(cabecalho)
            if isinstance(dados, dict):
                return dados
        except Exception:
            return {}
    try:
        with open(os.path.expanduser("~/.orquestrador_secrets.json"), encoding="utf-8") as f:
            dados = json.load(f)
            return dados if isinstance(dados, dict) else {}
    except Exception:
        return {}


app = create_app()

