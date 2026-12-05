"""Testes de RAG, áudio e química (Fase 1.7 e 1.8).

Cobre: isolamento is_private = 1 vs 0, reindex com manifesto contíguo,
concorrência de ingest com threads, validação real de WAV, TTS com fallback e
bloqueio de PubChem em contexto privado/local.
"""

from __future__ import annotations

import io
import os
import sys
import threading
import unittest
import wave

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

try:
    import pydantic  # noqa: F401
except ImportError:
    raise unittest.SkipTest("pydantic ausente — rode no venv com as dependências instaladas")

from audio_chem import buscar_molecula, sintetizar_fala, validar_wav  # noqa: E402
from endpoints_extra import handle_audio_speak, handle_chem_3d, handle_doc_parse  # noqa: E402
from rag import RagStore, fatiar_chunks  # noqa: E402


def wav_bytes(duracao_s: float, taxa: int = 16000) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(taxa)
        w.writeframes(b"\x00\x00" * int(duracao_s * taxa))
    return buffer.getvalue()


class TestRagIsolamento(unittest.TestCase):
    def test_busca_publica_nunca_retorna_privado(self):
        store = RagStore()
        store.ingest("doc-privado", 1, True, "segredo da nota privada")
        store.ingest("doc-publico", 1, False, "conteúdo público comum")
        publicos = store.search("segredo", False)
        self.assertEqual(publicos, [])
        privados = store.search("segredo", True)
        self.assertEqual(len(privados), 1)
        self.assertEqual(privados[0]["docId"], "doc-privado")

    def test_busca_privada_retorna_ambos(self):
        store = RagStore()
        store.ingest("doc-privado", 1, True, "conteúdo comum privado")
        store.ingest("doc-publico", 1, False, "conteúdo comum público")
        resultados = store.search("comum", True)
        self.assertEqual({r["docId"] for r in resultados}, {"doc-privado", "doc-publico"})

    def test_ingest_rejeita_revisao_antiga(self):
        store = RagStore()
        self.assertTrue(store.ingest("doc-1", 5, False, "texto")["ok"])
        r = store.ingest("doc-1", 3, False, "texto antigo")
        self.assertFalse(r["ok"])
        r = store.ingest("doc-1", 5, False, "texto igual")
        self.assertFalse(r["ok"])

    def test_delete_e_reativacao(self):
        store = RagStore()
        store.ingest("doc-2", 1, False, "texto")
        store.delete("doc-2", 2)
        self.assertFalse(store.ingest("doc-2", 2, False, "texto")["ok"])
        self.assertTrue(store.ingest("doc-2", 3, False, "texto novo")["ok"])

    def test_chunks_600_overlap_100(self):
        chunks = fatiar_chunks("a" * 1300)
        self.assertEqual(len(chunks), 3)
        self.assertEqual(len(chunks[0]), 600)
        self.assertEqual(len(chunks[1]), 600)
        self.assertEqual(chunks[1][:100], chunks[0][-100:])


class TestRagReindex(unittest.TestCase):
    def _store_com_docs(self):
        store = RagStore()
        store.ingest("pub-1", 1, False, "conteúdo público um")
        store.ingest("pub-2", 1, False, "conteúdo público dois")
        store.ingest("priv-1", 1, True, "conteúdo privado um")
        return store

    def test_commit_preserva_privados_e_pos_snapshot(self):
        store = self._store_com_docs()
        store.reindex_start("sessao-1", 1)
        store.ingest("pub-3", 2, False, "conteúdo público três pós-snapshot")
        store.reindex_manifest("sessao-1", 0, ["pub-1"], False)
        store.reindex_manifest("sessao-1", 1, ["pub-2"], True)
        r = store.reindex_commit("sessao-1")
        self.assertTrue(r["ok"])
        # pub-1 e pub-2 no manifesto: permanecem. priv-1 intacto.
        self.assertEqual(store.search("privado", True)[0]["docId"], "priv-1")
        self.assertEqual(store.search("três", False)[0]["docId"], "pub-3")

    def test_commit_remove_publico_ausente_do_manifesto(self):
        store = self._store_com_docs()
        store.reindex_start("sessao-2", 1)
        store.reindex_manifest("sessao-2", 0, ["pub-1"], True)
        r = store.reindex_commit("sessao-2")
        self.assertTrue(r["ok"])
        self.assertIn("pub-2", r["removidos"])
        self.assertEqual(store.search("dois", False), [])

    def test_lacuna_no_manifesto_invalida(self):
        store = self._store_com_docs()
        store.reindex_start("sessao-3", 1)
        r = store.reindex_manifest("sessao-3", 1, ["pub-1"], True)
        self.assertFalse(r["ok"])
        r = store.reindex_commit("sessao-3")
        self.assertFalse(r["ok"])

    def test_pagina_repetida_identica_idempotente(self):
        store = self._store_com_docs()
        store.reindex_start("sessao-4", 1)
        self.assertTrue(store.reindex_manifest("sessao-4", 0, ["pub-1"], False)["ok"])
        self.assertTrue(store.reindex_manifest("sessao-4", 0, ["pub-1"], False)["ok"])
        r = store.reindex_manifest("sessao-4", 1, ["pub-2"], True)
        self.assertTrue(r["ok"])
        self.assertTrue(r["enumerationComplete"])

    def test_invalidate_bloqueia_commit(self):
        store = self._store_com_docs()
        store.reindex_start("sessao-5", 1)
        store.reindex_manifest("sessao-5", 0, ["pub-1", "pub-2"], True)
        store.reindex_invalidate("sessao-5", "nota alterada durante reindex")
        self.assertFalse(store.reindex_commit("sessao-5")["ok"])

    def test_batch_rejeita_privado(self):
        store = self._store_com_docs()
        store.reindex_start("sessao-6", 1)
        r = store.reindex_batch("sessao-6", [{"docId": "x", "docRevision": 1, "content": "t"}], True)
        self.assertFalse(r["ok"])


class TestRagConcorrencia(unittest.TestCase):
    def test_ingestoes_concorrentes_mesmo_docid_so_maior_revisao_vence(self):
        store = RagStore()
        erros = []

        def _ingestir(revisao):
            try:
                store.ingest("doc-concorrente", revisao, False, f"conteúdo revisão {revisao}")
            except Exception as exc:  # pragma: no cover
                erros.append(exc)

        threads = [threading.Thread(target=_ingestir, args=(i,)) for i in range(1, 11)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(erros, [])
        revisao = store.revisao("doc-concorrente")
        self.assertEqual(revisao["latest_revision"], 10)

    def test_buscas_durante_ingest_nao_veem_estado_parcial(self):
        store = RagStore()
        store.ingest("doc-base", 1, False, "conteúdo base estável")
        vistos = []

        def _buscar():
            for _ in range(50):
                vistos.extend(r["docId"] for r in store.search("base", False))

        def _ingerir():
            for i in range(2, 12):
                store.ingest("doc-base", i, False, "conteúdo base estável")

        t1 = threading.Thread(target=_buscar)
        t2 = threading.Thread(target=_ingerir)
        t1.start()
        t2.start()
        t1.join()
        t2.join()
        self.assertTrue(all(doc == "doc-base" for doc in vistos))
        self.assertEqual(store.revisao("doc-base")["latest_revision"], 11)


class TestAudio(unittest.TestCase):
    def test_wav_valido_1s(self):
        r = validar_wav(wav_bytes(1.0))
        self.assertTrue(r["ok"])
        self.assertEqual(r["duracaoMs"], 1000)
        self.assertEqual(r["canais"], 1)

    def test_wav_magic_bytes_invalidos(self):
        self.assertFalse(validar_wav(b"NAO-EH-WAV" + b"\x00" * 100)["ok"])

    def test_wav_maior_que_60s_rejeitado(self):
        r = validar_wav(wav_bytes(61.0))
        self.assertFalse(r["ok"])
        self.assertIn("60_000", r["erro"])

    def test_audio_maior_que_3mib_rejeitado(self):
        from endpoints_extra import handle_audio_transcribe
        import base64
        grande = base64.b64encode(b"\x00" * (3_145_729)).decode("ascii")
        r = handle_audio_transcribe(grande, "audio/wav")
        self.assertFalse(r["ok"])

    def test_speak_sem_cliente_tts_503_fallback(self):
        r = sintetizar_fala("Olá, mundo.")
        self.assertFalse(r["ok"])
        self.assertEqual(r["codigo"], "TTS_UNAVAILABLE")
        self.assertTrue(r["ttsFallback"])
        r2 = handle_audio_speak("Olá, mundo.")
        self.assertFalse(r2["ok"])
        self.assertTrue(r2["ttsFallback"])


class TestChem(unittest.TestCase):
    def test_molecula_comum_encontrada(self):
        r = buscar_molecula("Água", True, "local")
        self.assertTrue(r["ok"])
        self.assertEqual(r["fonte"], "common_molecules")
        self.assertEqual(r["molecula"]["formula"], "H2O")

    def test_molecula_desconhecida_privada_bloqueia_pubchem(self):
        r = buscar_molecula("molécula-inventada-xyz", True, "auto")
        self.assertFalse(r["ok"])
        self.assertEqual(r["codigo"], "PUBCHEM_BLOQUEADO")

    def test_molecula_desconhecida_modo_local_bloqueia_pubchem(self):
        r = buscar_molecula("molécula-inventada-xyz", False, "local")
        self.assertFalse(r["ok"])
        self.assertEqual(r["codigo"], "PUBCHEM_BLOQUEADO")

    def test_cache_sanitizado_por_basename(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            r = handle_chem_3d("../etc/passwd", False, "auto", cache_dir=tmp)
            self.assertFalse(r["ok"])
            # Nenhum arquivo fora do cache foi criado.
            self.assertEqual(os.listdir(tmp), [])

    def test_doc_parse_pdf_invalido(self):
        self.assertFalse(handle_doc_parse(b"nao-e-pdf")["ok"])

    def test_doc_parse_mais_15_paginas_rejeitado(self):
        pdf = b"%PDF-1.4\n" + b"/Type /Page\n" * 16
        self.assertFalse(handle_doc_parse(pdf)["ok"])

    def test_doc_parse_pdf_ok(self):
        pdf = b"%PDF-1.4\n/Type /Page\n/Type /Page\n"
        r = handle_doc_parse(pdf)
        self.assertTrue(r["ok"])
        self.assertEqual(r["paginas"], 2)


if __name__ == "__main__":
    unittest.main()
