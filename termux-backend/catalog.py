"""Catálogo de modelos do Orquestrador (PROMPT v55, Fase 1.2).

15 entradas Ollama exatas do prompt, separadas de 2 pipelines Python/ONNX.
Nenhuma validação é inventada: sem acesso ao registro do Ollama, as entradas
ficam como ``unverified`` (exceto o caso documentado do TTS).
"""

from __future__ import annotations

import os
import re

CLASSES = ("micro", "embedding_rerank", "vision_audio", "heavy_specialist")

# (nome, classe, ram_estimada_mib, uso)
ENTRADAS_OLLAMA: tuple[tuple[str, str, int, str], ...] = (
    ("qwen3:0.6b", "micro", 800, "roteamento/síntese local"),
    ("functiongemma:270m", "micro", 500, "function calling"),
    ("qwen3-embedding:0.6b", "embedding_rerank", 800, "embedding RAG"),
    ("qwen3-reranker:0.6b", "embedding_rerank", 800, "reranking RAG"),
    ("qwen3-vl-embedding:2b", "vision_audio", 3200, "embedding multimodal"),
    ("qwen3-tts:0.6b", "micro", 800, "síntese de fala"),
    ("qwen2.5-coder:7b", "heavy_specialist", 5500, "código"),
    ("qwen2.5-math:7b", "heavy_specialist", 5500, "matemática"),
    ("cellgemma:e4b", "heavy_specialist", 9500, "biologia celular"),
    ("medgemma:4b", "heavy_specialist", 5500, "medicina"),
    ("phi4-mini", "heavy_specialist", 3200, "raciocínio geral"),
    ("translategemma:4b", "heavy_specialist", 5500, "tradução"),
    ("qwen2.5-vl:3b", "vision_audio", 3200, "visão"),
    ("txgemma:2b", "heavy_specialist", 3200, "toxicologia/química"),
    ("gemma4:e4b", "heavy_specialist", 9500, "multimodal geral"),
)

PIPELINES_PYTHON: tuple[tuple[str, str], ...] = (
    ("smoldocling", "parse de PDF (fallback poppler/pdftotext)"),
    ("moonshine", "transcrição de áudio (base/tiny ONNX)"),
)

STATUS_VALIDOS = ("official_validated", "tag_not_found", "incompatible_task", "external_only", "unverified")


def classificar_entrada(nome: str) -> str:
    """Classificação de uma entrada do catálogo.

    ``qwen3-tts:0.6b`` é ``incompatible_task``: o Ollama não serve síntese de
    fala (decisão validada na revisão da Fase 1). Todas as demais ficam
    ``unverified`` até uma validação real contra o registro do Ollama — nenhuma
    validação é inventada aqui.
    """
    if nome == "qwen3-tts:0.6b":
        return "incompatible_task"
    return "unverified"


def catalogo() -> list[dict]:
    """Catálogo completo: 15 entradas Ollama + 2 pipelines Python/ONNX."""
    itens = []
    for nome, classe, ram_mib, uso in ENTRADAS_OLLAMA:
        itens.append({
            "nome": nome,
            "classe": classe,
            "ram_estimada_mib": ram_mib,
            "uso": uso,
            "origem": "ollama",
            "status": classificar_entrada(nome),
            "somente_function_calling": nome == "functiongemma:270m",
        })
    for nome, uso in PIPELINES_PYTHON:
        itens.append({
            "nome": nome,
            "classe": "pipeline_python",
            "ram_estimada_mib": 800,
            "uso": uso,
            "origem": "python_onnx",
            "status": "unverified",
            "somente_function_calling": False,
        })
    return itens


def entrada_por_nome(nome: str) -> dict | None:
    for item in catalogo():
        if item["nome"] == nome:
            return item
    return None


def _versao_ollama() -> tuple[int, ...] | None:
    """Versão do daemon Ollama via `ollama --version`, ou None se ausente."""
    import shutil
    import subprocess

    caminho = shutil.which("ollama")
    if not caminho:
        return None
    try:
        saida = subprocess.run([caminho, "--version"], capture_output=True, text=True, timeout=10, shell=False)
    except Exception:
        return None
    m = re.search(r"(\d+)\.(\d+)\.(\d+)", saida.stdout or "")
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def _mem_available_mib() -> int | None:
    """MemAvailable de /proc/meminfo em MiB, ou None se indisponível."""
    try:
        with open("/proc/meminfo", encoding="utf-8") as f:
            for linha in f:
                if linha.startswith("MemAvailable:"):
                    return int(linha.split()[1]) // 1024
    except Exception:
        return None
    return None


def detectar_effective_num_parallel(mem_available_mib: int | None = None, versao: tuple[int, ...] | None = None) -> int:
    """effectiveOllamaNumParallel (2 ou 1).

    Retorna 2 somente com Ollama >= 0.1.33 E MemAvailable >= 4096 MiB; caso
    contrário degrada explicitamente para 1. Sem daemon ou sem leitura de RAM,
    o resultado é 1 (degradação segura).
    """
    if versao is None:
        versao = _versao_ollama()
    if versao is None or versao < (0, 1, 33):
        return 1
    mem = _mem_available_mib() if mem_available_mib is None else mem_available_mib
    if mem is None or mem < 4096:
        return 1
    return 2


def configuracao_ollama() -> dict:
    """Configuração efetiva do Ollama (com degradação explícita registrada)."""
    num_parallel = detectar_effective_num_parallel()
    return {
        "OLLAMA_MAX_LOADED_MODELS": 2,
        "OLLAMA_NUM_PARALLEL": num_parallel,
        "OLLAMA_MAX_QUEUE": 8,
        "OLLAMA_KV_CACHE_TYPE": "q8_0",
        "contexto": "4096-8192",
        "effectiveOllamaNumParallel": num_parallel,
        "degradado": num_parallel == 1,
    }


def variaveis_ambiente_ollama() -> dict[str, str]:
    """Variáveis de ambiente a exportar antes de iniciar o daemon Ollama."""
    cfg = configuracao_ollama()
    return {
        "OLLAMA_MAX_LOADED_MODELS": str(cfg["OLLAMA_MAX_LOADED_MODELS"]),
        "OLLAMA_NUM_PARALLEL": str(cfg["OLLAMA_NUM_PARALLEL"]),
        "OLLAMA_MAX_QUEUE": str(cfg["OLLAMA_MAX_QUEUE"]),
        "OLLAMA_KV_CACHE_TYPE": str(cfg["OLLAMA_KV_CACHE_TYPE"]),
    }


def custo_ram_estimado_mib(nome: str) -> int:
    """Estimativa de RAM por classe (0.6b ~800 MiB, 2b-4b ~3.200 MiB, 7b/e4b ~5.500-9.500 MiB)."""
    item = entrada_por_nome(nome)
    if item is None:
        return 3200
    return int(item["ram_estimada_mib"])
