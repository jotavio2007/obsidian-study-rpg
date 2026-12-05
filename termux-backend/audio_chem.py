"""Áudio, chamada e química (PROMPT v55, Seção 1.7).

- /v1/audio/transcribe: WAV 16kHz mono via ffmpeg (aqui: validação real via
  ``wave``), duração real <= 60_000 ms (Moonshine quando disponível).
- /v1/audio/speak: qwen3-tts:0.6b é incompatible_task no Ollama; sem cliente
  TTS injetado, retorna 503 / ttsFallback: true (decisão validada).
- /v1/chem/3d: common_molecules.json (30 moléculas) + PubChem SDF 3D com cache
  sanitizado por os.path.basename; bloqueado quando privado ou modo local.
"""

from __future__ import annotations

import base64
import io
import json
import os
import wave

LIMITE_AUDIO_BYTES = 3_145_728
LIMITE_AUDIO_MS = 60_000


def validar_wav(dados: bytes) -> dict:
    """Validação real de WAV: magic bytes RIFF/WAVE e duração via ``wave``."""
    if len(dados) < 12 or dados[0:4] != b"RIFF" or dados[8:12] != b"WAVE":
        return {"ok": False, "erro": "magic bytes WAV inválidos"}
    try:
        with wave.open(io.BytesIO(dados), "rb") as w:
            frames = w.getnframes()
            taxa = w.getframerate()
            canais = w.getnchannels()
            duracao_ms = int(frames / taxa * 1000) if taxa else 0
    except Exception as exc:
        return {"ok": False, "erro": f"WAV inválido: {exc}"}
    if duracao_ms > LIMITE_AUDIO_MS:
        return {"ok": False, "erro": "duração real do áudio excede 60_000 ms"}
    return {"ok": True, "duracaoMs": duracao_ms, "canais": canais, "taxaHz": taxa}


def transcrever(dados: bytes, mime: str = "audio/wav", transcritor=None) -> dict:
    """Transcrição: valida o áudio e delega ao transcritor (Moonshine) quando
    injetado; sem ele, retorna erro estruturado sem inventar transcrição."""
    if len(dados) > LIMITE_AUDIO_BYTES:
        return {"ok": False, "erro": "áudio excede 3 MiB"}
    if mime == "audio/wav":
        v = validar_wav(dados)
        if not v["ok"]:
            return v
    if transcritor is None:
        return {"ok": False, "erro": "transcritor indisponível (Moonshine não carregado)", "codigo": "TRANSCRIBER_UNAVAILABLE"}
    texto = transcritor(dados, mime)
    return {"ok": True, "texto": texto}


def sintetizar_fala(texto: str, tts_client=None) -> dict:
    """Síntese de fala: sem cliente TTS injetado, 503 / ttsFallback: true.
    Com cliente, valida duração real <= 60s e tamanho <= 3 MiB ANTES do Base64."""
    if tts_client is None:
        return {"ok": False, "codigo": "TTS_UNAVAILABLE", "ttsFallback": True,
                "erro": "qwen3-tts:0.6b é incompatible_task no Ollama; nenhum cliente TTS injetado"}
    audio = tts_client(texto)
    if len(audio) > LIMITE_AUDIO_BYTES:
        return {"ok": False, "codigo": "TTS_TOO_LARGE", "ttsFallback": True, "erro": "áudio gerado excede 3 MiB"}
    if audio[0:4] == b"RIFF":
        v = validar_wav(audio)
        if not v["ok"]:
            return {"ok": False, "codigo": "TTS_INVALID", "ttsFallback": True, "erro": v["erro"]}
    return {"ok": True, "ttsFallback": False, "audio_base64": base64.b64encode(audio).decode("ascii")}


# ---------------------------------------------------------------------------
# Química 3D
# ---------------------------------------------------------------------------

def _caminho_moleculas() -> str:
    return os.path.join(os.path.dirname(__file__), "common_molecules.json")


def carregar_moleculas_comuns() -> dict:
    try:
        with open(_caminho_moleculas(), encoding="utf-8") as f:
            dados = json.load(f)
        return {m["nome"].lower(): m for m in dados.get("moleculas", [])}
    except Exception:
        return {}


def buscar_molecula(nome: str, is_private: bool, modo: str, cache_dir: str | None = None,
                    cliente_pubchem=None) -> dict:
    """Busca 3D: common_molecules.json + cache local sempre; PubChem externo
    SOMENTE quando público e modo != local. Cache sanitizado por basename."""
    comuns = carregar_moleculas_comuns()
    chave = (nome or "").strip().lower()
    if chave in comuns:
        return {"ok": True, "fonte": "common_molecules", "molecula": comuns[chave]}
    if is_private is not False or modo == "local":
        return {"ok": False, "codigo": "PUBCHEM_BLOQUEADO",
                "erro": "consulta externa ao PubChem bloqueada (privado ou modo local)"}
    if cache_dir:
        nome_seguro = os.path.basename(f"{chave}.sdf")
        caminho = os.path.join(cache_dir, nome_seguro)
        if os.path.exists(caminho):
            with open(caminho, encoding="utf-8") as f:
                return {"ok": True, "fonte": "cache", "sdf": f.read()}
    if cliente_pubchem is None:
        return {"ok": False, "codigo": "PUBCHEM_UNAVAILABLE", "erro": "PubChem indisponível"}
    sdf = cliente_pubchem(chave)
    if cache_dir:
        os.makedirs(cache_dir, exist_ok=True)
        nome_seguro = os.path.basename(f"{chave}.sdf")
        with open(os.path.join(cache_dir, nome_seguro), "w", encoding="utf-8") as f:
            f.write(sdf)
    return {"ok": True, "fonte": "pubchem", "sdf": sdf}
