"""Testes de concorrência reais do scheduler e do registro (Fase 1.8).

Usam asyncio.gather / threads de verdade: fronteira de tombstones 499 -> 500,
corrida POST /v1/cancel x queued -> running, reserva atômica de
externalCallsCount < 2, contenção de leases e effectiveOllamaNumParallel 2 vs 1.
"""

from __future__ import annotations

import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from budget import RequestContext  # noqa: E402
from scheduler import CanceladoDuranteEspera, InsufficientRam, ModelResourceScheduler, SchedulerBusyTimeout  # noqa: E402
from task_registry import TTL_TOMBSTONE_MS, TaskRegistry  # noqa: E402


class TestTombstoneBoundary(unittest.TestCase):
    def test_fronteira_499_500_com_expurgo(self):
        async def _cenario():
            reg = TaskRegistry()
            agora = 1_000_000
            # 499 tombstones válidos + 1 expirado.
            for i in range(499):
                await reg.cancelar(f"tid-valido-{i}", agora=agora)
            await reg.cancelar("tid-expirado", agora=agora - TTL_TOMBSTONE_MS)
            contagens = await reg.contagens(agora=agora)
            self.assertEqual(contagens["activeTombstonesCount"], 499)
            # O 500º cabe porque o expirado é expurgado antes do cálculo.
            r500 = await reg.cancelar("tid-500", agora=agora)
            self.assertEqual(r500["acao"], "tombstone")
            # O 501º é rejeitado com capacidade excedida.
            r501 = await reg.cancelar("tid-501", agora=agora)
            self.assertEqual(r501["acao"], "capacidade")
            contagens = await reg.contagens(agora=agora)
            self.assertEqual(contagens["activeTombstonesCount"], 500)
        asyncio.run(_cenario())

    def test_expurgo_incondicional_em_consulta(self):
        async def _cenario():
            reg = TaskRegistry()
            agora = 1_000_000
            await reg.cancelar("tid-expirado-2", agora=agora - TTL_TOMBSTONE_MS)
            # A consulta expurga antes de calcular: o tombstone some.
            self.assertIsNone(await reg.consultar("tid-expirado-2", agora=agora))
            contagens = await reg.contagens(agora=agora)
            self.assertEqual(contagens["activeTombstonesCount"], 0)
        asyncio.run(_cenario())


class TestCancelVsRunningRace(unittest.TestCase):
    def test_corrida_cancel_x_queued_running_50_tarefas(self):
        async def _cenario():
            reg = TaskRegistry()
            ids = [f"123e4567-e89b-42d3-a456-42661417{i:04d}" for i in range(50)]

            async def _disputa(tid):
                await reg.registrar(tid)
                await asyncio.gather(reg.cancelar(tid), reg.iniciar_execucao(tid))

            await asyncio.gather(*[_disputa(tid) for tid in ids])
            for tid in ids:
                tarefa = await reg.consultar(tid)
                # Nenhuma tarefa chega a "running" após cancel_requested.
                self.assertIn(tarefa["state"], ("cancel_requested", "cancelled"), tid)
                if tarefa["state"] == "cancelled":
                    self.assertEqual(tarefa["stage"], "queued")
        asyncio.run(_cenario())


class TestExternalBudgetRace(unittest.TestCase):
    def test_reserva_atomica_maximo_2_em_10_corrotinas(self):
        async def _cenario():
            ctx = RequestContext()
            resultados = []

            async def _tentar():
                try:
                    await ctx.reservar_chamada_externa()
                    resultados.append(True)
                except Exception:
                    resultados.append(False)

            await asyncio.gather(*[_tentar() for _ in range(10)])
            self.assertEqual(sum(resultados), 2)
            self.assertEqual(ctx.external_calls_count, 2)
        asyncio.run(_cenario())


class TestSchedulerLeases(unittest.TestCase):
    def test_leve_admite_2_leases_quando_parallel_2(self):
        async def _cenario():
            sch = ModelResourceScheduler(effective_num_parallel=2, mem_available_fn=lambda: 8192)
            l1 = await sch.adquirir("qwen3:0.6b")
            l2 = await sch.adquirir("qwen3:0.6b")
            self.assertEqual(sch.ref_count("qwen3:0.6b"), 2)
            await sch.liberar("qwen3:0.6b")
            await sch.liberar("qwen3:0.6b")
            self.assertEqual(sch.ref_count("qwen3:0.6b"), 0)
        asyncio.run(_cenario())

    def test_leve_admite_1_lease_quando_parallel_1(self):
        async def _cenario():
            sch = ModelResourceScheduler(effective_num_parallel=1, mem_available_fn=lambda: 8192)
            await sch.adquirir("qwen3:0.6b")
            with self.assertRaises(SchedulerBusyTimeout):
                await sch.adquirir("qwen3:0.6b", timeout_ms=200)
            await sch.liberar("qwen3:0.6b")
        asyncio.run(_cenario())

    def test_pesado_admite_1_lease(self):
        async def _cenario():
            sch = ModelResourceScheduler(effective_num_parallel=2, mem_available_fn=lambda: 8192)
            await sch.adquirir("qwen2.5-coder:7b")
            with self.assertRaises(SchedulerBusyTimeout):
                await sch.adquirir("qwen2.5-coder:7b", timeout_ms=200)
            await sch.liberar("qwen2.5-coder:7b")
        asyncio.run(_cenario())

    def test_modelo_com_refcount_maior_que_0_nunca_evictado(self):
        async def _cenario():
            sch = ModelResourceScheduler(effective_num_parallel=2, mem_available_fn=lambda: 8192)
            await sch.adquirir("qwen2.5-coder:7b")
            self.assertFalse(await sch.evictar("qwen2.5-coder:7b"))
            self.assertIn("qwen2.5-coder:7b", sch.residentes())
            await sch.liberar("qwen2.5-coder:7b")
            self.assertTrue(await sch.evictar("qwen2.5-coder:7b"))
        asyncio.run(_cenario())

    def test_teto_2_residentes_pesado_mais_1_leve(self):
        async def _cenario():
            sch = ModelResourceScheduler(effective_num_parallel=2, mem_available_fn=lambda: 16384)
            await sch.adquirir("qwen2.5-coder:7b")
            await sch.adquirir("qwen3:0.6b")
            self.assertEqual(len(sch.residentes()), 2)
            # Um terceiro modelo (outro leve) não cabe enquanto os 2 estão ocupados.
            with self.assertRaises(SchedulerBusyTimeout):
                await sch.adquirir("qwen3-embedding:0.6b", timeout_ms=200)
            await sch.liberar("qwen2.5-coder:7b")
            await sch.liberar("qwen3:0.6b")
        asyncio.run(_cenario())

    def test_espera_observa_cancelamento(self):
        async def _cenario():
            sch = ModelResourceScheduler(effective_num_parallel=2, mem_available_fn=lambda: 16384)
            ctx = RequestContext()
            await sch.adquirir("qwen2.5-coder:7b")
            tarefa = asyncio.ensure_future(sch.adquirir("medgemma:4b", ctx))
            await asyncio.sleep(0.05)
            ctx.cancelar()
            with self.assertRaises(CanceladoDuranteEspera):
                await tarefa
            self.assertNotIn("medgemma:4b", sch.residentes())
            await sch.liberar("qwen2.5-coder:7b")
        asyncio.run(_cenario())

    def test_ram_insuficiente_rejeita_carga(self):
        async def _cenario():
            sch = ModelResourceScheduler(effective_num_parallel=2, mem_available_fn=lambda: 1000)
            with self.assertRaises(InsufficientRam):
                await sch.adquirir("qwen2.5-coder:7b")
        asyncio.run(_cenario())


if __name__ == "__main__":
    unittest.main()
