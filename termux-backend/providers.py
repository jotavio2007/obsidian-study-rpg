"""Provedores externos e failover (PROMPT v55, Seções 1.7 e 2).

Ordem de prioridade: Google AI Studio -> OpenRouter -> Groq -> Bunker Offline
Ollama (este último vive em coordinators.py). Cada chamada externa reserva cota
em ``RequestContext`` ANTES de abrir a conexão; 401/403 falha rápido sem retry
e mantém a chamada contabilizada. Provedores sem chave são pulados antes da
reserva e não consomem cota.
"""

from __future__ import annotations

import httpx

from budget import RequestContext, SemCotaExterna, OrcamentoExpirado

PROVEDORES = ("google_ai_studio", "openrouter", "groq")

URLS = {
    "google_ai_studio": "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    "openrouter": "https://openrouter.ai/api/v1/chat/completions",
    "groq": "https://api.groq.com/openai/v1/chat/completions",
}

MODELOS_PADRAO = {
    "google_ai_studio": "gemini-flash-latest",
    "openrouter": "openrouter/free",
    "groq": "openai/gpt-oss-120b",
}


class ErroProvedor(Exception):
    def __init__(self, provedor: str, status: int | None, mensagem: str) -> None:
        super().__init__(mensagem)
        self.provedor = provedor
        self.status = status
        self.mensagem = mensagem


async def chamar_provedor(ctx: RequestContext, provedor: str, chaves: dict, mensagens: list,
                          cliente: httpx.AsyncClient | None = None) -> dict:
    """Uma chamada a um provedor externo, com reserva atômica pré-abertura."""
    chave = (chaves or {}).get(provedor)
    if not chave:
        raise ErroProvedor(provedor, None, "provedor sem chave configurada (pulado antes da reserva)")
    await ctx.reservar_chamada_externa()
    timeout_s = ctx.timeout_provedor_ms() / 1000.0
    if timeout_s <= 0:
        raise OrcamentoExpirado("sem margem temporal para chamada externa")
    corpo = {"model": MODELOS_PADRAO[provedor], "messages": mensagens}
    headers = {"Authorization": f"Bearer {chave}", "Content-Type": "application/json"}
    fechar = False
    if cliente is None:
        cliente = httpx.AsyncClient(timeout=timeout_s)
        fechar = True
    try:
        resp = await cliente.post(URLS[provedor], json=corpo, headers=headers, timeout=timeout_s)
        if resp.status_code in (401, 403):
            raise ErroProvedor(provedor, resp.status_code, "erro de auth (falha rápida, sem retry)")
        if resp.status_code >= 400:
            raise ErroProvedor(provedor, resp.status_code, f"HTTP {resp.status_code}")
        dados = resp.json()
        try:
            texto = dados["choices"][0]["message"]["content"]
        except Exception:
            raise ErroProvedor(provedor, None, "resposta sem choices/message/content")
        return {"provedor": provedor, "texto": texto}
    except ErroProvedor:
        raise
    except (httpx.TimeoutException, httpx.HTTPError) as exc:
        raise ErroProvedor(provedor, None, f"erro de rede/timeout: {exc}") from exc
    finally:
        if fechar:
            await cliente.aclose()


async def cascata_nuvem(ctx: RequestContext, chaves: dict, mensagens: list,
                        cliente: httpx.AsyncClient | None = None) -> dict:
    """Failover Google AI Studio -> OpenRouter -> Groq, sujeito ao teto global
    de 2 chamadas externas. Retorna {"provedor", "texto"} ou levanta a última
    falha (para o chamador decidir pelo Bunker Offline Ollama)."""
    ultimo_erro: Exception | None = None
    for provedor in PROVEDORES:
        if not (chaves or {}).get(provedor):
            continue
        if ctx.external_calls_count >= 2 or ctx.remaining_ms() <= 5_000:
            break
        try:
            return await chamar_provedor(ctx, provedor, chaves, mensagens, cliente)
        except ErroProvedor as exc:
            ultimo_erro = exc
            if exc.status in (401, 403):
                continue
            continue
        except (SemCotaExterna, OrcamentoExpirado) as exc:
            ultimo_erro = exc
            break
    if ultimo_erro is not None:
        raise ultimo_erro
    raise ErroProvedor("nenhum", None, "nenhum provedor externo disponível")
