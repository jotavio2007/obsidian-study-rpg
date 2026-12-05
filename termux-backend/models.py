"""Modelos Pydantic e validadores espelhados do TS (PROMPT v55, Seções 0.1 e 1.4).

Os mesmos limites do ``src/contract-validator.ts`` da Fase 0, em bytes inteiros
UTF-8. Qualquer divergência entre este arquivo e o validator TS quebra o teste
de paridade (``test_contract_fixtures.py`` + ``contract-fixtures-parity.test.ts``).
"""

from __future__ import annotations

import base64
import binascii
import json
import math
import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

LIMITE_TEXTO_BYTES = 65_536
LIMITE_IMAGEM_BYTES = 2_097_152
LIMITE_IMAGEM_PIXELS = 16_777_216
LIMITE_AUDIO_BYTES = 3_145_728
LIMITE_AUDIO_MS = 60_000
LIMITE_COMBINADO_BYTES = 15_728_640
LIMITE_CORPO_HTTP_BYTES = 22_020_096
LIMITE_PAYLOAD_STATUS_BYTES = 262_144
MAX_IMAGENS = 4
MAX_AUDIO_PARTES = 1
MAX_X_PROVIDER_KEYS_BYTES = 2_048

EXECUTION_PATH_REGEX = re.compile(
    r"^(local|auto|cloud):(ollama|cloud|cloud->ollama|fallback-ts|offline):"
    r"(COD|EXA|BIO|MED|QUI|VIS|TRA|ROT|GER|ERR|CANCEL)$"
)

CAMINHOS_PERMITIDOS_POR_MODO = {
    "local": ("ollama", "offline"),
    "auto": ("ollama", "cloud", "cloud->ollama", "fallback-ts", "offline"),
    "cloud": ("cloud", "cloud->ollama", "ollama", "offline"),
}

MIMES_IMAGEM = ("image/jpeg", "image/png", "image/webp")
MIMES_AUDIO = ("audio/wav", "audio/webm", "audio/mp4", "audio/ogg")
PROVEDORES_CHAVE = ("google_ai_studio", "openrouter", "groq")

UUID_V4_REGEX = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.IGNORECASE
)

CHAVE_REAL_REGEX = re.compile(r"(?:AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,})")


def bytes_utf8(texto: str) -> int:
    return len(texto.encode("utf-8"))


def tamanho_decodificado_base64(valor: str) -> int | None:
    if not isinstance(valor, str) or len(valor) % 4 != 0:
        return None
    if not re.fullmatch(r"[A-Za-z0-9+/]*={0,2}", valor):
        return None
    try:
        return len(base64.b64decode(valor, validate=True))
    except (binascii.Error, ValueError):
        return None


def contem_chave_real(texto: str) -> bool:
    return bool(CHAVE_REAL_REGEX.search(texto))


def resolver_is_private(valor: Any) -> bool:
    """Fail-closed: só o booleano False explícito significa 'não privado'."""
    return valor is not False


def validar_execution_path(valor: Any) -> tuple[bool, str]:
    if not isinstance(valor, str):
        return False, "executionPath deve ser uma string"
    m = EXECUTION_PATH_REGEX.match(valor)
    if not m:
        return False, f"executionPath fora do formato: {valor}"
    modo, caminho = m.group(1), m.group(2)
    if caminho not in CAMINHOS_PERMITIDOS_POR_MODO[modo]:
        return False, f"par (modo, caminho) não permitido: {modo}:{caminho}"
    return True, ""


def validar_doc_revision(doc_revision: Any, estado: dict | None) -> tuple[bool, str]:
    """Rejeita docRevision <= max(latest_revision, deleted_revision)."""
    if not isinstance(doc_revision, int) or isinstance(doc_revision, bool) or doc_revision < 0:
        return False, "docRevision deve ser um inteiro seguro >= 0"
    if estado is None:
        return True, ""
    teto = max(int(estado.get("latest_revision", 0)), int(estado.get("deleted_revision", 0)))
    if doc_revision <= teto:
        return False, f"docRevision {doc_revision} <= max(latest_revision, deleted_revision) ({teto})"
    return True, ""


def validar_conteudo_multimodal(conteudo: Any) -> tuple[bool, str]:
    if isinstance(conteudo, str):
        if bytes_utf8(conteudo) > LIMITE_TEXTO_BYTES:
            return False, "texto excede 65_536 bytes"
        return True, ""
    if not isinstance(conteudo, list):
        return False, "conteúdo multimodal deve ser string ou lista de partes"
    texto_bytes = 0
    imagens = 0
    audios = 0
    decodificado_total = 0
    for parte in conteudo:
        if not isinstance(parte, dict) or not isinstance(parte.get("tipo"), str):
            return False, "parte multimodal inválida"
        tipo = parte["tipo"]
        if tipo == "texto":
            if not isinstance(parte.get("texto"), str):
                return False, "parte de texto sem campo texto"
            texto_bytes += bytes_utf8(parte["texto"])
        elif tipo == "imagem":
            imagens += 1
            if imagens > MAX_IMAGENS:
                return False, "máximo de 4 imagens por requisição"
            if parte.get("mime") not in MIMES_IMAGEM:
                return False, f"mime de imagem não permitido: {parte.get('mime')}"
            tamanho = tamanho_decodificado_base64(parte.get("image_base64", ""))
            if tamanho is None:
                return False, "image_base64 inválida"
            if tamanho > LIMITE_IMAGEM_BYTES:
                return False, "imagem excede 2 MiB decodificados"
            decodificado_total += tamanho
            largura = parte.get("larguraPx")
            altura = parte.get("alturaPx")
            if isinstance(largura, (int, float)) and isinstance(altura, (int, float)):
                if largura * altura > LIMITE_IMAGEM_PIXELS:
                    return False, "imagem excede 16_777_216 px"
        elif tipo == "audio":
            audios += 1
            if audios > MAX_AUDIO_PARTES:
                return False, "máximo de 1 parte de áudio por requisição"
            if parte.get("mime") not in MIMES_AUDIO:
                return False, f"mime de áudio não permitido: {parte.get('mime')}"
            tamanho = tamanho_decodificado_base64(parte.get("audio_base64", ""))
            if tamanho is None:
                return False, "audio_base64 inválido"
            if tamanho > LIMITE_AUDIO_BYTES:
                return False, "áudio excede 3 MiB decodificados"
            decodificado_total += tamanho
            if isinstance(parte.get("durationMs"), (int, float)) and parte["durationMs"] > LIMITE_AUDIO_MS:
                return False, "áudio excede 60_000 ms"
        else:
            return False, f"tipo de parte desconhecido: {tipo}"
    if texto_bytes > LIMITE_TEXTO_BYTES:
        return False, "texto agregado excede 65_536 bytes"
    if decodificado_total > LIMITE_COMBINADO_BYTES:
        return False, "teto combinado decodificado excede 15 MiB"
    return True, ""


def validar_x_provider_keys(valor: Any) -> tuple[bool, str]:
    if not isinstance(valor, dict):
        return False, "X-Provider-Keys deve ser um objeto"
    for chave, conteudo in valor.items():
        if chave not in PROVEDORES_CHAVE:
            return False, f"provedor não permitido em X-Provider-Keys: {chave}"
        if not isinstance(conteudo, str) or conteudo.strip() == "":
            return False, f"chave vazia em X-Provider-Keys: {chave}"
    if bytes_utf8(json.dumps(valor)) > MAX_X_PROVIDER_KEYS_BYTES:
        return False, "X-Provider-Keys excede 2_048 bytes"
    return True, ""


def validar_corpo_http(tamanho_bytes: int) -> tuple[bool, str]:
    if not isinstance(tamanho_bytes, int) or isinstance(tamanho_bytes, bool) or tamanho_bytes < 0:
        return False, "tamanho do corpo HTTP inválido"
    if tamanho_bytes > LIMITE_CORPO_HTTP_BYTES:
        return False, "corpo HTTP excede 22_020_096 bytes"
    return True, ""


# ---------------------------------------------------------------------------
# Modelos Pydantic
# ---------------------------------------------------------------------------

class ParteConteudo(BaseModel):
    model_config = ConfigDict(extra="allow")
    tipo: Literal["texto", "imagem", "audio"]
    texto: str | None = None
    mime: str | None = None
    image_base64: str | None = None
    audio_base64: str | None = None
    larguraPx: int | None = None
    alturaPx: int | None = None
    durationMs: int | None = None


class ChatRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    conteudo: str | list[ParteConteudo]
    isPrivate: bool | None = None
    orchestratorMode: Literal["local", "cloud", "auto"] = "auto"
    enableCloudPlanner: bool = True
    taskId: str | None = None
    multi_step: bool = False

    @field_validator("conteudo")
    @classmethod
    def _conteudo_valido(cls, v):
        bruto = v if isinstance(v, str) else [p.model_dump(exclude_none=True) for p in v]
        ok, erro = validar_conteudo_multimodal(bruto)
        if not ok:
            raise ValueError(erro)
        return v


class TaskResultEnvelope(BaseModel):
    model_config = ConfigDict(extra="allow")
    kind: Literal["chat", "call_turn", "doc_parse", "transcribe", "speak", "chem_3d", "control"]
    payload: dict | None = None

    @model_validator(mode="after")
    def _payload_null_so_control(self):
        if self.payload is None and self.kind != "control":
            raise ValueError("payload null só é permitido quando kind é control")
        if self.payload is not None and bytes_utf8(json.dumps(self.payload)) > LIMITE_PAYLOAD_STATUS_BYTES:
            raise ValueError("result.payload excede 262_144 bytes")
        return self


class TaskErrorEnvelope(BaseModel):
    model_config = ConfigDict(extra="allow")
    code: str
    message: str
    retryable: bool

    @field_validator("code", "message")
    @classmethod
    def _nao_vazio(cls, v):
        if not isinstance(v, str) or v.strip() == "":
            raise ValueError("campo obrigatório não vazio")
        return v


class TaskStatusEnvelope(BaseModel):
    model_config = ConfigDict(extra="allow")
    taskId: str
    state: Literal["queued", "running", "cancel_requested", "cancelled", "completed", "failed"]
    stage: Literal["queued", "planning", "routing", "loading_model", "inferring", "synthesizing", "finalizing", "done"]
    executionPath: str | None = None
    result: TaskResultEnvelope | None = None
    error: TaskErrorEnvelope | None = None
    cancelRequestedAtMs: int | None = Field(default=None, ge=0)
    updatedAtMs: int = Field(ge=0)

    @field_validator("taskId")
    @classmethod
    def _uuid_v4(cls, v):
        if not UUID_V4_REGEX.match(v):
            raise ValueError("taskId deve ser um UUID v4")
        return v

    @field_validator("executionPath")
    @classmethod
    def _execution_path(cls, v):
        if v is None:
            return v
        ok, erro = validar_execution_path(v)
        if not ok:
            raise ValueError(erro)
        return v

    @model_validator(mode="after")
    def _state_stage(self):
        if self.state == "completed" and self.stage != "done":
            raise ValueError("state completed exige stage done")
        return self


class TelemetriaServidor(BaseModel):
    model_config = ConfigDict(extra="allow")
    ok: bool
    activeModel: str | None
    switchingFrom: str | None
    switchingTo: str | None
    memAvailableBytes: int = Field(ge=0)
    thermalLoad: str
    activeTasksCount: int = Field(ge=0)
    activeTombstonesCount: int = Field(ge=0)

    @field_validator("activeTombstonesCount")
    @classmethod
    def _teto_tombstones(cls, v):
        if v > 500:
            raise ValueError("telemetria.activeTombstonesCount excede 500")
        return v


class RagIngestRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    docId: str
    docRevision: int
    isPrivate: bool | None = None
    content: str = ""
    chunks: list[str] | None = None

    @field_validator("docRevision")
    @classmethod
    def _revisao(cls, v):
        if not isinstance(v, int) or isinstance(v, bool) or v < 0:
            raise ValueError("docRevision deve ser um inteiro seguro >= 0")
        return v


class RagSearchRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    query: str
    isPrivate: bool | None = None
    limit: int = 10


class RagDeleteRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    docId: str
    docRevision: int


class RagReindexRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    action: Literal["start", "batch", "manifest", "commit", "invalidate"]
    reindexSessionId: str
    snapshotRevision: int | None = None
    isPrivate: bool | None = None
    manifestPageIndex: int | None = None
    manifestDocIdsChunk: list[str] | None = None
    isFinalManifestPage: bool | None = None
    reason: str | None = None
    docs: list[dict] | None = None


class Chem3dRequest(BaseModel):
    # O nome "json" é o do contrato TS; o ConfigDict abaixo silencia o aviso de
    # namespace protegido do Pydantic sem alterar o schema.
    model_config = ConfigDict(extra="allow", protected_namespaces=())
    formato: Literal["xyz", "pdb", "smiles"]
    conteudo: str
    blocoId: str | None = None
    json: dict | None = None

    @field_validator("conteudo")
    @classmethod
    def _conteudo(cls, v):
        if not isinstance(v, str) or v.strip() == "":
            raise ValueError("conteúdo mol3d vazio")
        return v


class AudioTranscribeRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    audio_base64: str
    mime: str = "audio/wav"
    durationMs: int | None = None


class AudioSpeakRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    texto: str
    isPrivate: bool | None = None
    orchestratorMode: Literal["local", "cloud", "auto"] = "auto"
