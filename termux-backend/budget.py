"""Orçamento temporal único e teto de chamadas externas (PROMPT v55, Seção 2).

- deadlineMs = requestReceivedAtMs + 30_000, consumido por todas as etapas.
- externalCallsCount < 2, com reserva atômica pré-abertura sob externalBudgetLock.
  Uma chamada reservada consome a cota mesmo que falhe ou seja cancelada após
  aberta. Provedores sem chave são pulados ANTES da reserva e não consomem cota.
"""

from __future__ import annotations

import asyncio
import time

ORCAMENTO_MS = 30_000
RESERVA_FINAL_MS = 5_000
TETO_CHAMADAS_EXTERNAS = 2
TIMEOUT_PLANNER_MS = 7_000
TIMEOUT_PROVEDOR_MS = 9_000


def agora_ms() -> int:
    return int(time.time() * 1000)


class OrcamentoExpirado(Exception):
    pass


class SemCotaExterna(Exception):
    pass


class RequestContext:
    """Contexto da requisição: deadline, contador externo e sinal de cancelamento."""

    def __init__(self, recebido_em_ms: int | None = None) -> None:
        self.recebido_em_ms = agora_ms() if recebido_em_ms is None else recebido_em_ms
        self.deadline_ms = self.recebido_em_ms + ORCAMENTO_MS
        self.external_calls_count = 0
        self._budget_lock = asyncio.Lock()
        self.cancelado = asyncio.Event()
        self.planner_executado = False

    def remaining_ms(self, agora: int | None = None) -> int:
        agora = agora_ms() if agora is None else agora
        return max(0, self.deadline_ms - agora)

    async def reservar_chamada_externa(self) -> None:
        """Reserva atômica pré-abertura: verifica remainingMs > 5_000 e
        externalCallsCount < 2, e incrementa ANTES de abrir a conexão."""
        async with self._budget_lock:
            if self.remaining_ms() <= RESERVA_FINAL_MS:
                raise OrcamentoExpirado("remainingMs <= 5_000 antes de chamada externa")
            if self.external_calls_count >= TETO_CHAMADAS_EXTERNAS:
                raise SemCotaExterna("externalCallsCount == 2")
            self.external_calls_count += 1

    def timeout_efetivo(self, timeout_etapa_ms: int, externo: bool = True) -> int:
        """timeoutEfetivo = min(timeoutEtapa, max(0, remainingMs - 5_000)) para
        chamadas externas; min(timeoutEtapa, remainingMs) para internas."""
        margem = RESERVA_FINAL_MS if externo else 0
        return min(timeout_etapa_ms, max(0, self.remaining_ms() - margem))

    def timeout_planner_ms(self) -> int:
        return min(TIMEOUT_PLANNER_MS, max(0, self.remaining_ms() - RESERVA_FINAL_MS))

    def timeout_provedor_ms(self) -> int:
        return min(TIMEOUT_PROVEDOR_MS, max(0, self.remaining_ms() - RESERVA_FINAL_MS))

    def cancelar(self) -> None:
        self.cancelado.set()
