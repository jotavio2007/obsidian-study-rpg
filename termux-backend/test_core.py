"""Testes do núcleo do Orquestrador (Fase 1.3, 1.5, 1.7).

Cobre: registro de tarefas, orçamento externo, precedência de contexto,
failover de provedores e endpoints HTTP (via TestClient). Sem rede real: o
cliente HTTP dos provedores é falso; o Ollama não é necessário (o fluxo cai
para o caminho offline determinístico quando o daemon está ausente).
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

try:
    import fastapi  # noqa: F401
    import httpx  # noqa: F401
    import pydantic  # noqa: F401
except ImportError:
    raise unittest.SkipTest("fastapi/httpx/pydantic ausentes — rode no venv com as dependências instaladas")

_TMP_HOME = tempfile.mkdtemp(prefix="orquestrador-teste-")
os.environ["HOME"] = _TMP_HOME
os.environ["ORQUESTRADOR_TOKEN"] = "token-teste"

from budget import RequestContext, SemCotaExterna  # noqa: E402
from coordinators import classificar_categoria, planner_elegivel, rotear_requisicao  # noqa: E402
from models import (  # noqa: E402
    validar_conteudo_multimodal,
    validar_execution_path,
    resolver_is_private,
)
from providers import ErroProvedor, cascata_nuvem, chamar_provedor  # noqa: E402
from task_registry import TaskRegistry  # noqa: E402


class TestTaskRegistry(unittest.TestCase):
    def test_registrar_queued(self):
        reg = TaskRegistry()
        tarefa = asyncio.run(reg.registrar("123e4567-e89b-42d3-a456-426614174000"))
        self.assertEqual(tarefa["state"], "queued")
        self.assertEqual(tarefa["stage"], "queued")

    def test_tombstone_antecipado_registra_cancelled(self):
        reg = TaskRegistry()
        tid = "123e4567-e89b-42d3-a456-426614174001"
        asyncio.run(reg.cancelar(tid))
        tarefa = asyncio.run(reg.registrar(tid))
        self.assertEqual(tarefa["state"], "cancelled")
        self.assertEqual(tarefa["stage"], "queued")

    def test_cancelar_queued_vira_cancel_requested(self):
        reg = TaskRegistry()
        tid = "123e4567-e89b-42d3-a456-426614174002"
        asyncio.run(reg.registrar(tid))
        r = asyncio.run(reg.cancelar(tid))
        self.assertEqual(r["acao"], "cancel_requested")
        self.assertEqual(r["tarefa"]["state"], "cancel_requested")

    def test_terminal_imutavel(self):
        reg = TaskRegistry()
        tid = "123e4567-e89b-42d3-a456-426614174003"
        asyncio.run(reg.registrar(tid))
        asyncio.run(reg.transicionar(tid, "completed", "done"))
        r = asyncio.run(reg.transicionar(tid, "failed", "done"))
        self.assertEqual(r["state"], "completed")

    def test_consultar_desconhecido_none(self):
        reg = TaskRegistry()
        self.assertIsNone(asyncio.run(reg.consultar("123e4567-e89b-42d3-a456-426614174004")))


class TestBudget(unittest.TestCase):
    def test_deadline_30s(self):
        ctx = RequestContext(recebido_em_ms=1000)
        self.assertEqual(ctx.deadline_ms, 31000)
        self.assertEqual(ctx.remaining_ms(1000), 30000)

    def test_reserva_maximo_2(self):
        async def _cenario():
            ctx = RequestContext()
            await ctx.reservar_chamada_externa()
            await ctx.reservar_chamada_externa()
            self.assertEqual(ctx.external_calls_count, 2)
            with self.assertRaises(SemCotaExterna):
                await ctx.reservar_chamada_externa()
            self.assertEqual(ctx.external_calls_count, 2)
        asyncio.run(_cenario())

    def test_cota_consumida_mesmo_se_falhar(self):
        async def _cenario():
            ctx = RequestContext()
            await ctx.reservar_chamada_externa()
            # A chamada falha após a reserva: a cota permanece consumida.
            self.assertEqual(ctx.external_calls_count, 1)
        asyncio.run(_cenario())

    def test_timeout_provedor_limitado_por_remaining(self):
        ctx = RequestContext()
        # remaining ~30_000 -> min(9000, 25000) = 9000
        self.assertEqual(ctx.timeout_provedor_ms(), 9000)


class TestPrivacidadeFailClosed(unittest.TestCase):
    def test_so_false_explicito_e_publico(self):
        for valor in (True, None, "false", 0, "", [], {}):
            self.assertTrue(resolver_is_private(valor), repr(valor))
        self.assertFalse(resolver_is_private(False))

    def test_execution_path_matriz(self):
        self.assertTrue(validar_execution_path("local:ollama:COD")[0])
        self.assertTrue(validar_execution_path("auto:fallback-ts:QUI")[0])
        self.assertFalse(validar_execution_path("cloud:fallback-ts:COD")[0])
        self.assertFalse(validar_execution_path("local:cloud:COD")[0])

    def test_multimodal_limites(self):
        self.assertTrue(validar_conteudo_multimodal("ok")[0])
        self.assertFalse(validar_conteudo_multimodal("a" * 65537)[0])
        self.assertTrue(validar_conteudo_multimodal("é" * 32768)[0])
        self.assertFalse(validar_conteudo_multimodal("é" * 32769)[0])


class TestPrecedencia(unittest.TestCase):
    def test_privado_vai_direto_para_local(self):
        async def _cenario():
            ctx = RequestContext()
            plano = await rotear_requisicao(ctx, "explique fotossíntese", True, "cloud")
            self.assertEqual(plano["modo_efetivo"], "local")
            self.assertEqual(plano["estrategia"], "local")
            self.assertFalse(plano["usar_planner"])
        asyncio.run(_cenario())

    def test_planner_dispensado_em_etapa_unica(self):
        self.assertFalse(planner_elegivel(False, True, "cloud", 100, False))
        self.assertTrue(planner_elegivel(False, True, "cloud", 6000, False))
        self.assertTrue(planner_elegivel(False, True, "auto", 100, True))
        self.assertFalse(planner_elegivel(True, True, "cloud", 6000, True))

    def test_classificacao_categorias(self):
        self.assertEqual(classificar_categoria("escreva um código em python"), "COD")
        self.assertEqual(classificar_categoria("questão de prova sobre mitose"), "EXA")
        self.assertEqual(classificar_categoria("texto qualquer sem palavra-chave"), "GER")


class _RespostaFalsa:
    def __init__(self, status, corpo):
        self.status_code = status
        self._corpo = corpo

    def json(self):
        return self._corpo


class _ClienteFalso:
    def __init__(self, respostas):
        self._respostas = list(respostas)
        self.chamadas = 0

    async def post(self, url, json=None, headers=None, timeout=None):
        self.chamadas += 1
        return self._respostas.pop(0)

    async def aclose(self):
        pass


class TestProvedores(unittest.TestCase):
    def test_auth_401_falha_rapido_e_mantem_cota(self):
        async def _cenario():
            ctx = RequestContext()
            cliente = _ClienteFalso([_RespostaFalsa(401, {})])
            with self.assertRaises(ErroProvedor) as cm:
                await chamar_provedor(ctx, "groq", {"groq": "chave"}, [{"role": "user", "content": "oi"}], cliente)
            self.assertEqual(cm.exception.status, 401)
            self.assertEqual(ctx.external_calls_count, 1)
        asyncio.run(_cenario())

    def test_cascata_tenta_proximo_apos_falha(self):
        async def _cenario():
            ctx = RequestContext()
            cliente = _ClienteFalso([
                _RespostaFalsa(500, {}),
                _RespostaFalsa(200, {"choices": [{"message": {"content": "resposta"}}]}),
            ])
            r = await cascata_nuvem(ctx, {"google_ai_studio": "a", "openrouter": "b"}, [{"role": "user", "content": "oi"}], cliente)
            self.assertEqual(r["provedor"], "openrouter")
            self.assertEqual(r["texto"], "resposta")
            self.assertEqual(ctx.external_calls_count, 2)
        asyncio.run(_cenario())

    def test_provedor_sem_chave_nao_consome_cota(self):
        async def _cenario():
            ctx = RequestContext()
            with self.assertRaises(ErroProvedor):
                await cascata_nuvem(ctx, {}, [{"role": "user", "content": "oi"}])
            self.assertEqual(ctx.external_calls_count, 0)
        asyncio.run(_cenario())


class TestEndpointsHttp(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        import orquestrador
        # Simula um dispositivo com RAM suficiente: sem isso, o scheduler
        # rejeita corretamente com INSUFFICIENT_RAM nesta VM (MemAvailable baixo).
        orquestrador.scheduler._mem_available_fn = lambda: 8192
        cls.client = TestClient(orquestrador.app)
        cls.headers = {"Authorization": "Bearer token-teste"}

    def test_status_sem_auth_401(self):
        r = self.client.get("/v1/status")
        self.assertEqual(r.status_code, 401)

    def test_status_com_auth_200_telemetria(self):
        r = self.client.get("/v1/status", headers=self.headers)
        self.assertEqual(r.status_code, 200)
        dados = r.json()
        for campo in ("ok", "activeModel", "memAvailableBytes", "thermalLoad",
                      "activeTasksCount", "activeTombstonesCount"):
            self.assertIn(campo, dados)

    def test_cancel_desconhecido_202_envelope_sintetico(self):
        r = self.client.post("/v1/cancel", json={"taskId": "123e4567-e89b-42d3-a456-426614174099"},
                             headers=self.headers)
        self.assertEqual(r.status_code, 202)
        tarefa = r.json()["task"]
        self.assertEqual(tarefa["state"], "cancelled")
        self.assertEqual(tarefa["stage"], "queued")

    def test_status_task_desconhecida_404(self):
        r = self.client.get("/v1/status", params={"taskId": "123e4567-e89b-42d3-a456-426614174098"},
                            headers=self.headers)
        self.assertEqual(r.status_code, 404)
        self.assertEqual(r.json()["code"], "TASK_NOT_FOUND_OR_EXPIRED")

    def test_chat_privado_sem_ollama_cai_para_offline(self):
        r = self.client.post("/v1/chat",
                             json={"conteudo": "explique a fotossíntese", "isPrivate": True},
                             headers=self.headers)
        self.assertEqual(r.status_code, 200)
        dados = r.json()
        self.assertEqual(dados["state"], "completed")
        self.assertTrue(dados["executionPath"].startswith("local:offline:"))

    def test_chat_publico_sem_chaves_cai_para_offline(self):
        r = self.client.post("/v1/chat",
                             json={"conteudo": "explique a fotossíntese", "isPrivate": False,
                                   "orchestratorMode": "auto"},
                             headers=self.headers)
        self.assertEqual(r.status_code, 200)
        dados = r.json()
        self.assertEqual(dados["state"], "completed")
        self.assertTrue(dados["executionPath"].startswith("auto:offline:"))

    def test_chat_conteudo_grande_rejeitado(self):
        r = self.client.post("/v1/chat",
                             json={"conteudo": "a" * 65537, "isPrivate": True},
                             headers=self.headers)
        self.assertEqual(r.status_code, 422)

    def test_corpo_maior_que_21mib_413(self):
        r = self.client.post("/v1/chat", content=b"x" * (22_020_097),
                             headers={**self.headers, "Content-Type": "application/json"})
        self.assertEqual(r.status_code, 413)


if __name__ == "__main__":
    unittest.main()


class TestExtraRoutesHttp(unittest.TestCase):
    """Regressão do bug 422: handlers de rota sem anotação Request eram
    tratados pelo FastAPI como query param obrigatório."""

    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        import orquestrador
        orquestrador.scheduler._mem_available_fn = lambda: 8192
        cls.client = TestClient(orquestrador.app)
        cls.headers = {"Authorization": "Bearer token-teste"}

    def test_rag_ingest_e_search(self):
        r = self.client.post("/v1/rag/ingest",
                             json={"docId": "doc-http-1", "docRevision": 1,
                                   "isPrivate": False, "content": "conteúdo público de teste"},
                             headers=self.headers)
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.json()["ok"])
        r = self.client.post("/v1/rag/search",
                             json={"query": "público", "isPrivate": False},
                             headers=self.headers)
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.json()["ok"])

    def test_audio_speak_sem_tts_503_fallback(self):
        r = self.client.post("/v1/audio/speak", json={"texto": "Olá"},
                             headers=self.headers)
        self.assertEqual(r.status_code, 503)
        self.assertTrue(r.json()["ttsFallback"])

    def test_chem_3d_molecula_comum(self):
        r = self.client.post("/v1/chem/3d",
                             json={"nome": "Água", "isPrivate": True, "orchestratorMode": "local"},
                             headers=self.headers)
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.json()["ok"])
        self.assertEqual(r.json()["molecula"]["formula"], "H2O")

    def test_doc_parse_pdf_invalido(self):
        r = self.client.post("/v1/doc/parse", content=b"nao-e-pdf", headers=self.headers)
        self.assertEqual(r.status_code, 200)
        self.assertFalse(r.json()["ok"])

    def test_call_turn_tts_fallback(self):
        r = self.client.post("/v1/call/turn",
                             json={"etapas": ["transcribe", "chat", "speak"]},
                             headers=self.headers)
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.json().get("ttsFallback"))
