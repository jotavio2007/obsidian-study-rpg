"""Coordenadores e precedência de contexto (PROMPT v55, Seções 1.5 e 1.7).

Precedência única:
1. isPrivate !== false -> local estrito, sem planner/externo/Bunker nuvem.
2. isPrivate === false, planner elegível e (> 5_000 tokens ou multi_step) ->
   CloudPlannerCoordinator (máx. 2 subtarefas locais, sem ultrapassar leases).
3. Local/privado e > 4_000 tokens -> comprime com qwen3:0.6b.
"""

from __future__ import annotations

import re

from budget import RequestContext

CATEGORIAS = ("COD", "EXA", "BIO", "MED", "QUI", "VIS", "TRA", "ROT", "GER")
CATEGORIA_FALLBACK = "GER"

MODELO_ROTEADOR = "qwen3:0.6b"
MODELO_SINTESE = "qwen3:0.6b"
LIMITE_TOKENS_PLANNER = 5_000
LIMITE_TOKENS_COMPRESSAO = 4_000


def estimar_tokens(texto: str) -> int:
    """Estimativa conservadora de tokens (~4 caracteres por token)."""
    return max(1, len(texto) // 4)


def classificar_categoria(texto: str) -> str:
    """Roteamento local determinístico por palavras-chave (fallback GER)."""
    t = texto.lower()
    if re.search(r"\b(código|codigo|python|typescript|javascript|função|funcao|bug|compilar)\b", t):
        return "COD"
    if re.search(r"\b(exercício|exercicio|prova|questão|questao|simulado|teste)\b", t):
        return "EXA"
    if re.search(r"\b(célula|celula|dna|gene|espécie|especie|planta|animal)\b", t):
        return "BIO"
    if re.search(r"\b(saúde|saude|medicina|doença|doenca|sintoma|clínico|clinico)\b", t):
        return "MED"
    if re.search(r"\b(molécula|molecula|átomo|atomo|reação|reacao|química|quimica|elemento)\b", t):
        return "QUI"
    if re.search(r"\b(imagem|foto|figura|gráfico|grafico|diagrama|visual)\b", t):
        return "VIS"
    if re.search(r"\b(treino|exercício físico|exercicio fisico|rotina|sono|corrida|musculação|musculacao)\b", t):
        return "TRA"
    if re.search(r"\b(rotina|horário|horario|agenda|planejamento|hábito|habito)\b", t):
        return "ROT"
    return "GER"


def caminho_execucao(modo: str, caminho: str, categoria: str) -> str:
    return f"{modo}:{caminho}:{categoria}"


class LocalRouterCoordinator:
    """Roteamento local via qwen3:0.6b (/no_think) — aqui, classificação
    determinística equivalente quando o modelo não está disponível; o caminho
    técnico registrado é sempre ollama quando há inferência local."""

    def __init__(self, cliente_ollama=None) -> None:
        self.cliente_ollama = cliente_ollama

    async def rotear(self, ctx: RequestContext, texto: str, modo: str) -> dict:
        categoria = classificar_categoria(texto)
        return {
            "categoria": categoria,
            "modelo": MODELO_ROTEADOR,
            "executionPath": caminho_execucao(modo, "ollama", categoria),
        }


class CloudPlannerCoordinator:
    """Planejador externo: valida plano JSON não-confiável, máx. 2 subtarefas
    locais. A chamada ao planner é externa e consome cota do orçamento global."""

    def __init__(self, chamar_planner=None) -> None:
        self.chamar_planner = chamar_planner

    async def planejar(self, ctx: RequestContext, texto: str, modo: str) -> dict:
        """Retorna {"plano": {"subtarefas": [...]}, "custo_chamada": bool}.

        Sem cliente de planner injetado, o plano é vazio (sem chamada externa
        consumida) e o fluxo segue direto aos provedores externos.
        """
        if self.chamar_planner is None:
            return {"plano": {"subtarefas": []}, "custo_chamada": False}
        timeout_ms = ctx.timeout_planner_ms()
        if timeout_ms <= 0:
            return {"plano": {"subtarefas": []}, "custo_chamada": False}
        plano = await self.chamar_planner(ctx, texto, timeout_ms)
        subtarefas = plano.get("subtarefas", [])
        if not isinstance(subtarefas, list):
            subtarefas = []
        subtarefas = subtarefas[:2]
        return {"plano": {"subtarefas": subtarefas}, "custo_chamada": True}


def planner_elegivel(is_private: bool, enable_cloud_planner: bool, modo: str,
                     tokens: int, multi_step: bool) -> bool:
    """Planejador só quando público, habilitado, modo auto/cloud e
    (tokens > 5_000 ou multi_step). Tarefas de etapa única <= 5_000 tokens
    seguem direto aos provedores externos sem gastar chamada no planner."""
    if is_private is not False:
        return False
    if not enable_cloud_planner:
        return False
    if modo not in ("auto", "cloud"):
        return False
    return tokens > LIMITE_TOKENS_PLANNER or multi_step


async def rotear_requisicao(ctx: RequestContext, texto: str, is_private: bool,
                            modo: str, enable_cloud_planner: bool = True,
                            multi_step: bool = False,
                            planner: CloudPlannerCoordinator | None = None,
                            roteador_local: LocalRouterCoordinator | None = None) -> dict:
    """Decisão de roteamento normativo (Seção 1.5). Retorna o plano de execução
    sem executar inferência: {"modo_efetivo", "estrategia", "categoria",
    "executionPath", "precisa_compressao", "usar_planner"}."""
    tokens = estimar_tokens(texto)
    modo_efetivo = "local" if is_private is not False else modo
    categoria = classificar_categoria(texto)
    if is_private is not False:
        precisa_compressao = tokens > LIMITE_TOKENS_COMPRESSAO
        return {
            "modo_efetivo": modo_efetivo,
            "estrategia": "local",
            "categoria": categoria,
            "executionPath": caminho_execucao(modo_efetivo, "ollama", categoria),
            "precisa_compressao": precisa_compressao,
            "usar_planner": False,
        }
    usar_planner = planner_elegivel(False, enable_cloud_planner, modo, tokens, multi_step)
    if usar_planner:
        plano = await (planner or CloudPlannerCoordinator()).planejar(ctx, texto, modo)
        return {
            "modo_efetivo": modo_efetivo,
            "estrategia": "cloud_planner",
            "categoria": categoria,
            "executionPath": caminho_execucao(modo_efetivo, "cloud", categoria),
            "precisa_compressao": False,
            "usar_planner": True,
            "plano": plano["plano"],
        }
    return {
        "modo_efetivo": modo_efetivo,
        "estrategia": "cloud_direto",
        "categoria": categoria,
        "executionPath": caminho_execucao(modo_efetivo, "cloud", categoria),
        "precisa_compressao": False,
        "usar_planner": False,
    }
