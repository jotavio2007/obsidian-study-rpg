"""ModelResourceScheduler (PROMPT v55, Seção 1.6).

Proprietário atômico único de carregamento, evicção e slots. Teto global de 2
modelos residentes: 1 pesado/visão + no máx. 1 leve, ou até 2 leves. Leases:
pesado/visão <= 1; leve <= effectiveOllamaNumParallel. Nunca evicta modelo com
refCount > 0. RAM via /proc/meminfo com pisos 2.500 / 1.200 MiB.
"""

from __future__ import annotations

import asyncio
import time

from catalog import custo_ram_estimado_mib, entrada_por_nome

PISO_CARGA_MIB = 2500
PISO_MICRO_MIB = 1200

CLASSE_POR_MODELO: dict[str, str] = {}


def classe_de(modelo: str) -> str:
    item = entrada_por_nome(modelo)
    return item["classe"] if item else "micro"


def eh_pesado_ou_visao(modelo: str) -> bool:
    return classe_de(modelo) in ("heavy_specialist", "vision_audio")


class SchedulerBusyTimeout(Exception):
    pass


class InsufficientRam(Exception):
    pass


class CanceladoDuranteEspera(Exception):
    pass


def _mem_available_mib() -> int | None:
    try:
        with open("/proc/meminfo", encoding="utf-8") as f:
            for linha in f:
                if linha.startswith("MemAvailable:"):
                    return int(linha.split()[1]) // 1024
    except Exception:
        return None
    return None


class ModelResourceScheduler:
    def __init__(self, effective_num_parallel: int = 2, mem_available_fn=None) -> None:
        self.effective_num_parallel = 2 if effective_num_parallel == 2 else 1
        self._lock = asyncio.Lock()
        self._residentes: dict[str, dict] = {}  # modelo -> {"refCount": int, "classe": str}
        self._mem_available_fn = mem_available_fn or _mem_available_mib

    # -- estado ---------------------------------------------------------------

    def residentes(self) -> list[str]:
        return list(self._residentes.keys())

    def ref_count(self, modelo: str) -> int:
        info = self._residentes.get(modelo)
        return info["refCount"] if info else 0

    def _teto_leases(self, modelo: str) -> int:
        return 1 if eh_pesado_ou_visao(modelo) else self.effective_num_parallel

    def _residencia_permitida(self, modelo: str) -> bool:
        """Teto global de 2 residentes: 1 pesado/visão + 1 leve, ou até 2 leves."""
        if modelo in self._residentes:
            return True
        pesados = sum(1 for m in self._residentes if eh_pesado_ou_visao(m))
        if len(self._residentes) >= 2:
            return False
        if eh_pesado_ou_visao(modelo):
            return pesados == 0
        return True

    def _evictar_ociosos(self) -> None:
        for modelo in list(self._residentes):
            if self._residentes[modelo]["refCount"] == 0:
                del self._residentes[modelo]

    # -- aquisição de lease ----------------------------------------------------

    async def adquirir(self, modelo: str, ctx=None, timeout_ms: int | None = None) -> dict:
        """Adquire um lease de inferência. Enfileira se os slots compatíveis
        estiverem ocupados (refCount > 0), observando cancelamento e remainingMs.
        Retorna {"modelo", "lease_id"}; o chamador deve chamar liberar()."""
        inicio = time.monotonic()
        while True:
            async with self._lock:
                if ctx is not None and getattr(ctx, "cancelado", None) is not None and ctx.cancelado.is_set():
                    raise CanceladoDuranteEspera("cancel_requested durante a espera por lease")
                if modelo in self._residentes:
                    info = self._residentes[modelo]
                    if info["refCount"] < self._teto_leases(modelo):
                        mem = self._mem_available_fn()
                        piso = PISO_CARGA_MIB if eh_pesado_ou_visao(modelo) else PISO_MICRO_MIB
                        if mem is not None and mem < piso:
                            raise InsufficientRam(f"MemAvailable {mem} MiB < piso {piso} MiB")
                        info["refCount"] += 1
                        return {"modelo": modelo, "lease_id": f"{modelo}:{info['refCount']}"}
                else:
                    # Carregar: evicta ociosos primeiro, reavalia RAM e residência.
                    self._evictar_ociosos()
                    if not self._residencia_permitida(modelo):
                        # Sem slot livre e nenhum ocioso para evictar: espera.
                        pass
                    else:
                        mem = self._mem_available_fn()
                        custo = custo_ram_estimado_mib(modelo)
                        if mem is not None and mem - custo < PISO_CARGA_MIB:
                            raise InsufficientRam(f"MemAvailable {mem} MiB - custo {custo} MiB < 2.500 MiB")
                        self._residentes[modelo] = {"refCount": 1, "classe": classe_de(modelo)}
                        return {"modelo": modelo, "lease_id": f"{modelo}:1"}
            # Sem slot: espera um pouco e tenta de novo (sem segurar o lock).
            if ctx is not None and ctx.remaining_ms() <= 5_000:
                raise SchedulerBusyTimeout("remainingMs expirou aguardando lease")
            if timeout_ms is not None and (time.monotonic() - inicio) * 1000 >= timeout_ms:
                raise SchedulerBusyTimeout("timeout aguardando lease")
            await asyncio.sleep(0.01)

    async def liberar(self, modelo: str) -> None:
        async with self._lock:
            info = self._residentes.get(modelo)
            if info and info["refCount"] > 0:
                info["refCount"] -= 1

    async def evictar(self, modelo: str) -> bool:
        """Evicção explícita: proibida com refCount > 0."""
        async with self._lock:
            info = self._residentes.get(modelo)
            if info is None:
                return False
            if info["refCount"] > 0:
                return False
            del self._residentes[modelo]
            return True
