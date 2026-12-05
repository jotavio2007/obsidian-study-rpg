"""Testes de setup, catálogo e fixture ONNX (Fase 1.1 e 1.2).

A ausência de pkg / termux-wake-lock / onnxruntime neste Linux é tratada com
skip limpo, sem quebrar o runner. Os scripts shell são validados por sintaxe
(bash -n) e os testes de conteúdo leem os arquivos sem executá-los.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

BASE = os.path.dirname(os.path.abspath(__file__))
RAIZ_REPO = os.path.dirname(BASE)

from catalog import (  # noqa: E402
    PIPELINES_PYTHON,
    catalogo,
    classificar_entrada,
    configuracao_ollama,
    detectar_effective_num_parallel,
    entrada_por_nome,
)


class TestCatalogo(unittest.TestCase):
    def test_15_entradas_ollama_mais_2_pipelines(self):
        itens = catalogo()
        ollama = [i for i in itens if i["origem"] == "ollama"]
        pipelines = [i for i in itens if i["origem"] == "python_onnx"]
        self.assertEqual(len(ollama), 15)
        self.assertEqual(len(pipelines), 2)
        self.assertEqual(len(PIPELINES_PYTHON), 2)

    def test_nomes_exatos_do_prompt(self):
        nomes = {i["nome"] for i in catalogo()}
        for esperado in ("qwen3:0.6b", "functiongemma:270m", "qwen3-embedding:0.6b",
                         "qwen3-reranker:0.6b", "qwen3-vl-embedding:2b", "qwen3-tts:0.6b",
                         "qwen2.5-coder:7b", "qwen2.5-math:7b", "cellgemma:e4b", "medgemma:4b",
                         "phi4-mini", "translategemma:4b", "qwen2.5-vl:3b", "txgemma:2b",
                         "gemma4:e4b", "smoldocling", "moonshine"):
            self.assertIn(esperado, nomes)

    def test_qwen3_tts_incompatible_task(self):
        self.assertEqual(classificar_entrada("qwen3-tts:0.6b"), "incompatible_task")
        self.assertEqual(entrada_por_nome("qwen3-tts:0.6b")["status"], "incompatible_task")

    def test_demais_entradas_unverified_sem_invencao(self):
        for item in catalogo():
            if item["nome"] != "qwen3-tts:0.6b":
                self.assertEqual(item["status"], "unverified")

    def test_functiongemma_so_function_calling(self):
        self.assertTrue(entrada_por_nome("functiongemma:270m")["somente_function_calling"])
        self.assertFalse(entrada_por_nome("qwen3:0.6b")["somente_function_calling"])

    def test_classes_validas(self):
        for item in catalogo():
            self.assertIn(item["classe"], ("micro", "embedding_rerank", "vision_audio", "heavy_specialist", "pipeline_python"))

    def test_effective_num_parallel_degrada_sem_daemon(self):
        # Sem Ollama instalado neste Linux, o resultado é 1 (degradação segura).
        self.assertEqual(detectar_effective_num_parallel(), 1)
        self.assertEqual(detectar_effective_num_parallel(mem_available_mib=8192, versao=(0, 1, 33)), 2)
        self.assertEqual(detectar_effective_num_parallel(mem_available_mib=2048, versao=(0, 1, 33)), 1)
        self.assertEqual(detectar_effective_num_parallel(mem_available_mib=8192, versao=(0, 1, 32)), 1)

    def test_configuracao_ollama(self):
        cfg = configuracao_ollama()
        self.assertEqual(cfg["OLLAMA_MAX_LOADED_MODELS"], 2)
        self.assertEqual(cfg["OLLAMA_MAX_QUEUE"], 8)
        self.assertEqual(cfg["OLLAMA_KV_CACHE_TYPE"], "q8_0")
        self.assertIn(cfg["effectiveOllamaNumParallel"], (1, 2))


class TestScriptsShell(unittest.TestCase):
    def test_bash_n_setup_e_run(self):
        for script in ("setup_tab_s11.sh", "run_orquestrador.sh"):
            caminho = os.path.join(BASE, script)
            r = subprocess.run(["bash", "-n", caminho], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, f"bash -n falhou em {script}: {r.stderr}")

    def test_setup_sem_curl_pipe_bash(self):
        with open(os.path.join(BASE, "setup_tab_s11.sh"), encoding="utf-8") as f:
            conteudo = f.read()
        # Nenhuma LINHA DE COMANDO usa curl | bash (a frase aparece só num
        # comentário de aviso: "Nunca execute via `curl | bash`").
        comandos = [l for l in conteudo.splitlines() if not l.strip().startswith("#")]
        self.assertFalse(any("curl" in l and "|" in l and "bash" in l for l in comandos))
        self.assertIn("umask 077", conteudo)
        self.assertIn("0600", conteudo)
        self.assertIn(".orquestrador_token", conteudo)
        self.assertIn(".orquestrador_secrets.json", conteudo)

    def test_run_libera_wake_lock_so_apos_encerramento(self):
        with open(os.path.join(BASE, "run_orquestrador.sh"), encoding="utf-8") as f:
            conteudo = f.read()
        self.assertIn("termux-wake-lock", conteudo)
        self.assertIn("termux-wake-unlock", conteudo)
        self.assertIn("wait", conteudo)
        self.assertIn("SIGTERM", conteudo)

    def test_pkg_e_wake_lock_ausentes_neste_linux(self):
        # Documenta a degradação limpa: sem pkg/wake-lock, os scripts seguem
        # com avisos em vez de falhar.
        self.assertIsNone(shutil.which("pkg"))
        self.assertIsNone(shutil.which("termux-wake-lock"))


class TestFixtureOnnx(unittest.TestCase):
    def test_fixture_menor_que_1kib_e_ir_version_7(self):
        caminho = os.path.join(BASE, "fixtures", "tiny_identity.onnx")
        dados = open(caminho, "rb").read()
        self.assertLess(len(dados), 1024)
        self.assertEqual(dados[0], 0x08)  # campo 1, varint
        self.assertEqual(dados[1], 7)     # ir_version = 7
        self.assertIn(b"Identity", dados)

    def test_provenance_documentada(self):
        caminho = os.path.join(BASE, "fixtures", "PROVENANCE.md")
        self.assertTrue(os.path.exists(caminho))
        with open(caminho, encoding="utf-8") as f:
            conteudo = f.read()
        self.assertIn("MIT", conteudo)
        self.assertIn("87 bytes", conteudo)

    def test_onnxruntime_ausente_skip_limpo(self):
        try:
            import onnxruntime  # noqa: F401
        except ImportError:
            self.skipTest("onnxruntime ausente neste ambiente — pipelines ONNX desativados (skip planejado)")
        # Se presente, o modelo carrega offline.
        import onnxruntime as ort
        sessao = ort.InferenceSession(os.path.join(BASE, "fixtures", "tiny_identity.onnx"))
        self.assertEqual(len(sessao.get_inputs()), 1)


class TestIntegracaoRepo(unittest.TestCase):
    def test_tsconfig_exclui_termux_backend(self):
        with open(os.path.join(RAIZ_REPO, "tsconfig.json"), encoding="utf-8") as f:
            tsconfig = json.load(f)
        self.assertIn("termux-backend", tsconfig.get("exclude", []))

    def test_gitignore_ignora_pycache(self):
        with open(os.path.join(RAIZ_REPO, ".gitignore"), encoding="utf-8") as f:
            conteudo = f.read()
        self.assertIn("__pycache__", conteudo)
        self.assertIn("*.pyc", conteudo)

    def test_common_molecules_30(self):
        with open(os.path.join(BASE, "common_molecules.json"), encoding="utf-8") as f:
            dados = json.load(f)
        self.assertEqual(len(dados["moleculas"]), 30)
        nomes = {m["nome"] for m in dados["moleculas"]}
        self.assertIn("Água", nomes)
        self.assertIn("Benzeno", nomes)
        for m in dados["moleculas"]:
            self.assertTrue(m["smiles"])
            self.assertTrue(m["formula"])

    def test_requirements_pins_presentes(self):
        with open(os.path.join(BASE, "requirements.txt"), encoding="utf-8") as f:
            conteudo = f.read()
        for pin in ("fastapi==0.115.12", "uvicorn==0.34.0", "httpx==0.28.1",
                    "huggingface-hub==0.28.1", "pydantic==2.10.6"):
            self.assertIn(pin, conteudo)


if __name__ == "__main__":
    unittest.main()
