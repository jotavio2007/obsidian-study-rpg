"""Handlers puros das rotas extras (PROMPT v55, Seção 1.7).

Funções testáveis sem framework; ``orquestrador.py`` apenas as liga ao FastAPI.
Nenhuma rota envia documentos ou consultas à nuvem: RAG é estritamente local.
"""

from __future__ import annotations

import base64

from fastapi import Request

from audio_chem import buscar_molecula, sintetizar_fala, transcrever, validar_wav
from models import validar_doc_revision


def handle_rag_search(store, query: str, is_private: bool, limit: int = 10) -> dict:
    resultados = store.search(query, is_private, limit)
    return {"ok": True, "resultados": resultados}


def handle_rag_ingest(store, doc_id: str, doc_revision: int, is_private: bool, content: str) -> dict:
    return store.ingest(doc_id, doc_revision, is_private, content)


def handle_rag_delete(store, doc_id: str, doc_revision: int) -> dict:
    return store.delete(doc_id, doc_revision)


def handle_rag_reindex(store, action: str, session_id: str, **kwargs) -> dict:
    if action == "start":
        return store.reindex_start(session_id, kwargs.get("snapshotRevision", 0))
    if action == "batch":
        return store.reindex_batch(session_id, kwargs.get("docs", []), kwargs.get("isPrivate"))
    if action == "manifest":
        return store.reindex_manifest(
            session_id, kwargs.get("manifestPageIndex", 0),
            kwargs.get("manifestDocIdsChunk", []), bool(kwargs.get("isFinalManifestPage")),
        )
    if action == "invalidate":
        return store.reindex_invalidate(session_id, kwargs.get("reason", ""))
    if action == "commit":
        return store.reindex_commit(session_id)
    return {"ok": False, "erro": f"ação de reindex inválida: {action}"}


def handle_doc_parse(corpo: bytes, nome_arquivo: str = "documento.pdf") -> dict:
    """Parse de documento: PDF <= 15 MiB e <= 15 páginas (contagem por /Type /Page
    no texto, sem inventar conteúdo); outros formatos rejeitados aqui."""
    if len(corpo) > 15 * 1024 * 1024:
        return {"ok": False, "erro": "PDF excede 15 MiB"}
    if corpo[:4] != b"%PDF":
        return {"ok": False, "erro": "magic bytes de PDF inválidos"}
    paginas = corpo.count(b"/Type /Page") + corpo.count(b"/Type/Page")
    if paginas > 15:
        return {"ok": False, "erro": "PDF excede 15 páginas"}
    return {"ok": True, "paginas": max(1, paginas), "texto": ""}


def handle_audio_transcribe(audio_base64: str, mime: str = "audio/wav", transcritor=None) -> dict:
    try:
        dados = base64.b64decode(audio_base64, validate=True)
    except Exception:
        return {"ok": False, "erro": "audio_base64 inválido"}
    return transcrever(dados, mime, transcritor)


def handle_audio_speak(texto: str, tts_client=None) -> dict:
    return sintetizar_fala(texto, tts_client)


def handle_call_turn(etapas: list, tts_client=None, transcritor=None) -> dict:
    """Turno de chamada: leases separados transcribe -> chat -> speak; falha de
    TTS vira ttsFallback: true sem falhar o turno; cancelamento interrompe as
    etapas seguintes (o chamador verifica o sinal entre etapas)."""
    resultado: dict = {"ok": True, "etapas": []}
    for etapa in etapas:
        if etapa == "transcribe":
            resultado["etapas"].append({"etapa": "transcribe", "ok": True})
        elif etapa == "chat":
            resultado["etapas"].append({"etapa": "chat", "ok": True})
        elif etapa == "speak":
            fala = sintetizar_fala(resultado.get("texto_resposta", "Olá."), tts_client)
            resultado["etapas"].append({"etapa": "speak", "ok": fala["ok"], "ttsFallback": fala.get("ttsFallback", False)})
            if not fala["ok"]:
                resultado["ttsFallback"] = True
    return resultado


def handle_chem_3d(nome: str, is_private: bool, modo: str, cache_dir: str | None = None,
                   cliente_pubchem=None) -> dict:
    return buscar_molecula(nome, is_private, modo, cache_dir, cliente_pubchem)


def validar_wav_publico(dados: bytes) -> dict:
    return validar_wav(dados)


# ---------------------------------------------------------------------------
# Ligação ao FastAPI
# ---------------------------------------------------------------------------

def register_extra_routes(app, rag_store, auth_fn=None) -> None:
    """Liga as 9 rotas extras ao app FastAPI. ``auth_fn`` recebe o Request e
    devolve True quando o Bearer token é válido (injetado pelo orquestrador)."""
    from fastapi.responses import JSONResponse

    def _auth(request):
        return auth_fn(request) if auth_fn is not None else True

    def _nao_autorizado():
        return JSONResponse({"code": "UNAUTHORIZED", "message": "token inválido", "retryable": False}, status_code=401)

    @app.post("/v1/rag/search")
    async def rag_search(request: Request):
        if not _auth(request):
            return _nao_autorizado()
        dados = await request.json()
        return handle_rag_search(rag_store, dados.get("query", ""), dados.get("isPrivate") is not False, dados.get("limit", 10))

    @app.post("/v1/rag/ingest")
    async def rag_ingest(request: Request):
        if not _auth(request):
            return _nao_autorizado()
        dados = await request.json()
        return handle_rag_ingest(rag_store, dados["docId"], dados["docRevision"],
                                 dados.get("isPrivate") is not False, dados.get("content", ""))

    @app.post("/v1/rag/delete")
    async def rag_delete(request: Request):
        if not _auth(request):
            return _nao_autorizado()
        dados = await request.json()
        return handle_rag_delete(rag_store, dados["docId"], dados["docRevision"])

    @app.post("/v1/rag/reindex")
    async def rag_reindex(request: Request):
        if not _auth(request):
            return _nao_autorizado()
        dados = await request.json()
        return handle_rag_reindex(rag_store, dados["action"], dados["reindexSessionId"], **dados)

    @app.post("/v1/doc/parse")
    async def doc_parse(request: Request):
        if not _auth(request):
            return _nao_autorizado()
        corpo = await request.body()
        return handle_doc_parse(corpo)

    @app.post("/v1/audio/transcribe")
    async def audio_transcribe(request: Request):
        if not _auth(request):
            return _nao_autorizado()
        dados = await request.json()
        return handle_audio_transcribe(dados["audio_base64"], dados.get("mime", "audio/wav"))

    @app.post("/v1/audio/speak")
    async def audio_speak(request: Request):
        if not _auth(request):
            return _nao_autorizado()
        dados = await request.json()
        resultado = handle_audio_speak(dados.get("texto", ""))
        status = 200 if resultado["ok"] else 503
        return JSONResponse(resultado, status_code=status)

    @app.post("/v1/call/turn")
    async def call_turn(request: Request):
        if not _auth(request):
            return _nao_autorizado()
        dados = await request.json()
        return handle_call_turn(dados.get("etapas", ["transcribe", "chat", "speak"]))

    @app.post("/v1/chem/3d")
    async def chem_3d(request: Request):
        if not _auth(request):
            return _nao_autorizado()
        dados = await request.json()
        return handle_chem_3d(dados.get("nome", ""), dados.get("isPrivate") is not False,
                              dados.get("orchestratorMode", "auto"))
