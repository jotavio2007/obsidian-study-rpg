"""Registro de tarefas e tombstones de cancelamento (PROMPT v55, Seção 2).

Toda operação sob ``taskRegistryLock`` expurga primeiro as entradas expiradas
(TTL 300_000 ms) antes de consultar tarefas/tombstones, verificar capacidade ou
calcular ``activeTombstonesCount``. Teto: 500 tombstones ativos.
"""

from __future__ import annotations

import asyncio
import time
import uuid

TTL_TOMBSTONE_MS = 300_000
TETO_TOMBSTONES = 500
TETO_TERMINAIS = 100

ESTADOS_TERMINAIS = ("completed", "cancelled", "failed")
ESTADOS_NAO_TERMINAIS = ("queued", "running", "cancel_requested")


def agora_ms() -> int:
    return int(time.time() * 1000)


def novo_task_id() -> str:
    return str(uuid.uuid4())


class CapacidadeTombstoneExcedida(Exception):
    """Rejeição estruturada de novo tombstone (HTTP 429/503)."""


class TaskRegistry:
    """Registro atômico de tarefas + tombstones, sob um único lock asyncio."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._tarefas: dict[str, dict] = {}
        self._tombstones: dict[str, int] = {}  # taskId -> createdAtMs
        self._terminais: list[dict] = []  # retenção terminal (máx. 100 recentes)

    # -- expurgo (sempre primeiro, sob o lock) --------------------------------

    def _expurgar(self, agora: int) -> None:
        expirados = [tid for tid, criado in self._tombstones.items() if agora - criado >= TTL_TOMBSTONE_MS]
        for tid in expirados:
            del self._tombstones[tid]
        self._terminais = [t for t in self._terminais if agora - t["updatedAtMs"] < TTL_TOMBSTONE_MS]
        if len(self._terminais) > TETO_TERMINAIS:
            self._terminais = self._terminais[-TETO_TERMINAIS:]

    # -- entrada da requisição principal ---------------------------------------

    async def registrar(self, task_id: str, agora: int | None = None) -> dict:
        """Registra a tarefa imediatamente sob o lock.

        Se houver tombstone ativo para o taskId, registra como "cancelled"
        terminal sintética (stage "queued"); caso contrário, como "queued".
        """
        agora = agora_ms() if agora is None else agora
        async with self._lock:
            self._expurgar(agora)
            if task_id in self._tombstones:
                criado = self._tombstones.pop(task_id)
                tarefa = {
                    "taskId": task_id,
                    "state": "cancelled",
                    "stage": "queued",
                    "cancelRequestedAtMs": criado,
                    "updatedAtMs": criado,
                }
                self._tarefas[task_id] = tarefa
                self._reter_terminal(tarefa)
                return dict(tarefa)
            tarefa = {
                "taskId": task_id,
                "state": "queued",
                "stage": "queued",
                "updatedAtMs": agora,
            }
            self._tarefas[task_id] = tarefa
            return dict(tarefa)

    # -- transição queued -> running -------------------------------------------

    async def iniciar_execucao(self, task_id: str, agora: int | None = None) -> dict | None:
        """Efetiva queued -> running. Se já estiver cancel_requested/cancelled,
        transiciona atomicamente para "cancelled" (stage "queued") e NÃO adquire
        modelos/slots. Retorna a tarefa ou None se desconhecida."""
        agora = agora_ms() if agora is None else agora
        async with self._lock:
            self._expurgar(agora)
            tarefa = self._tarefas.get(task_id)
            if tarefa is None:
                return None
            if tarefa["state"] in ("cancel_requested", "cancelled"):
                tarefa["state"] = "cancelled"
                tarefa["stage"] = "queued"
                tarefa["updatedAtMs"] = agora
                self._reter_terminal(tarefa)
                return dict(tarefa)
            if tarefa["state"] != "queued":
                return dict(tarefa)
            tarefa["state"] = "running"
            tarefa["stage"] = "planning"
            tarefa["updatedAtMs"] = agora
            return dict(tarefa)

    # -- POST /v1/cancel --------------------------------------------------------

    async def cancelar(self, task_id: str, agora: int | None = None) -> dict:
        """Cancela uma tarefa ou cria tombstone antecipado.

        Retorna {"acao": "cancel_requested" | "tombstone" | "terminal" | "capacidade",
        "tarefa": ...}.
        """
        agora = agora_ms() if agora is None else agora
        async with self._lock:
            self._expurgar(agora)
            tarefa = self._tarefas.get(task_id)
            if tarefa is not None:
                if tarefa["state"] in ("queued", "running"):
                    tarefa["state"] = "cancel_requested"
                    tarefa["cancelRequestedAtMs"] = agora
                    tarefa["updatedAtMs"] = agora
                    return {"acao": "cancel_requested", "tarefa": dict(tarefa)}
                return {"acao": "terminal", "tarefa": dict(tarefa)}
            if len(self._tombstones) >= TETO_TOMBSTONES:
                return {"acao": "capacidade", "tarefa": None}
            self._tombstones[task_id] = agora
            return {"acao": "tombstone", "tarefa": {
                "taskId": task_id,
                "state": "cancelled",
                "stage": "queued",
                "cancelRequestedAtMs": agora,
                "updatedAtMs": agora,
            }}

    # -- transições gerais / consulta ------------------------------------------

    async def transicionar(self, task_id: str, estado: str, stage: str | None = None,
                           execution_path: str | None = None, resultado: dict | None = None,
                           erro: dict | None = None, agora: int | None = None) -> dict | None:
        """Transição de estado (respeitando a imutabilidade dos terminais)."""
        agora = agora_ms() if agora is None else agora
        async with self._lock:
            self._expurgar(agora)
            tarefa = self._tarefas.get(task_id)
            if tarefa is None:
                return None
            if tarefa["state"] in ESTADOS_TERMINAIS:
                return dict(tarefa)
            tarefa["state"] = estado
            if stage is not None:
                tarefa["stage"] = stage
            if execution_path is not None:
                tarefa["executionPath"] = execution_path
            if resultado is not None:
                tarefa["result"] = resultado
            if erro is not None:
                tarefa["error"] = erro
            tarefa["updatedAtMs"] = agora
            if estado in ESTADOS_TERMINAIS:
                self._reter_terminal(tarefa)
            return dict(tarefa)

    async def consultar(self, task_id: str, agora: int | None = None) -> dict | None:
        """Consulta atômica: tarefas ativas, retenção terminal e tombstones."""
        agora = agora_ms() if agora is None else agora
        async with self._lock:
            self._expurgar(agora)
            tarefa = self._tarefas.get(task_id)
            if tarefa is not None:
                return dict(tarefa)
            if task_id in self._tombstones:
                criado = self._tombstones[task_id]
                return {
                    "taskId": task_id,
                    "state": "cancelled",
                    "stage": "queued",
                    "cancelRequestedAtMs": criado,
                    "updatedAtMs": criado,
                }
            for terminal in self._terminais:
                if terminal["taskId"] == task_id:
                    return dict(terminal)
            return None

    async def contagens(self, agora: int | None = None) -> dict:
        agora = agora_ms() if agora is None else agora
        async with self._lock:
            self._expurgar(agora)
            ativas = sum(1 for t in self._tarefas.values() if t["state"] in ESTADOS_NAO_TERMINAIS)
            return {"activeTasksCount": ativas, "activeTombstonesCount": len(self._tombstones)}

    def _reter_terminal(self, tarefa: dict) -> None:
        self._terminais = [t for t in self._terminais if t["taskId"] != tarefa["taskId"]]
        self._terminais.append(dict(tarefa))
        if len(self._terminais) > TETO_TERMINAIS:
            self._terminais = self._terminais[-TETO_TERMINAIS:]
