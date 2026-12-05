"""Validação das fixtures de contrato (Fase 1.4).

Todas as 101 fixtures de ``contract_fixtures.json`` são validadas contra os
validadores Python espelhados de ``models.py`` E contra os modelos Pydantic
(envelopes). O protocolo de materialização ($base64bytes, $repetir,
$chavesProvedor) é o mesmo do teste TS de paridade — bytes grandes não são
embutidos no JSON.
"""

from __future__ import annotations

import base64
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

try:
    import pydantic  # noqa: F401
except ImportError:
    raise unittest.SkipTest("pydantic ausente — rode no venv com as dependências instaladas")

from models import (  # noqa: E402
    TaskErrorEnvelope,
    TaskResultEnvelope,
    TaskStatusEnvelope,
    TelemetriaServidor,
    resolver_is_private,
    validar_conteudo_multimodal,
    validar_corpo_http,
    validar_doc_revision,
    validar_execution_path,
    validar_x_provider_keys,
)


def materializar(valor):
    if isinstance(valor, list):
        return [materializar(v) for v in valor]
    if isinstance(valor, dict):
        if isinstance(valor.get("$base64bytes"), int):
            return base64.b64encode(b"\x00" * valor["$base64bytes"]).decode("ascii")
        if isinstance(valor.get("$repetir"), dict):
            r = valor["$repetir"]
            return r["texto"] * r["vezes"]
        if isinstance(valor.get("$chavesProvedor"), int):
            return {"google_ai_studio": "k" * valor["$chavesProvedor"]}
        return {k: materializar(v) for k, v in valor.items()}
    return valor


def carregar_fixtures():
    caminho = os.path.join(os.path.dirname(os.path.abspath(__file__)), "contract_fixtures.json")
    with open(caminho, encoding="utf-8") as f:
        dados = json.load(f)
    assert dados["versao"] == "1.3.0"
    assert len(dados["fixtures"]) == 101
    assert all(fx.get("paridadeTs") is True for fx in dados["fixtures"])
    return dados["fixtures"]


def avaliar(fx):
    entrada = materializar(fx["entrada"])
    validador = fx["validador"]
    if validador == "executionPath":
        return validar_execution_path(entrada["executionPath"])[0]
    if validador == "multimodal":
        return validar_conteudo_multimodal(entrada["conteudo"])[0]
    if validador == "isPrivate":
        return resolver_is_private(entrada.get("valor")) == fx["isPrivateEsperado"]
    if validador == "status":
        try:
            TaskStatusEnvelope(**entrada["envelope"])
            return True
        except Exception:
            return False
    if validador == "resultado":
        try:
            TaskResultEnvelope(**entrada["envelope"])
            return True
        except Exception:
            return False
    if validador == "erro":
        try:
            TaskErrorEnvelope(**entrada["envelope"])
            return True
        except Exception:
            return False
    if validador == "telemetria":
        try:
            TelemetriaServidor(**entrada["envelope"])
            return True
        except Exception:
            return False
    if validador == "docRevision":
        return validar_doc_revision(entrada["docRevision"], entrada.get("estado"))[0]
    if validador == "xProviderKeys":
        return validar_x_provider_keys(entrada["chaves"])[0]
    if validador == "corpoHttp":
        return validar_corpo_http(entrada["tamanhoBytes"])[0]
    raise AssertionError(f"validador desconhecido: {validador}")


class TestContractFixtures(unittest.TestCase):
    def test_todas_as_fixtures_contra_models_py(self):
        fixtures = carregar_fixtures()
        falhas = []
        for fx in fixtures:
            esperado_ok = fx["esperado"] == "ok"
            try:
                resultado = avaliar(fx)
            except Exception as exc:
                resultado = f"exceção: {exc}"
            if resultado != esperado_ok:
                falhas.append(f"{fx['id']}: esperado {fx['esperado']}, obtido {resultado}")
        self.assertEqual(falhas, [])

    def test_protocolo_materializacao(self):
        self.assertEqual(len(base64.b64decode(materializar({"$base64bytes": 3}))), 3)
        self.assertEqual(materializar({"$repetir": {"texto": "é", "vezes": 2}}), "éé")
        chaves = materializar({"$chavesProvedor": 2030})
        self.assertEqual(len(chaves["google_ai_studio"]), 2030)
        self.assertGreater(len(json.dumps(chaves)), 2048)

    def test_teto_combinado_inalcancavel_documentado(self):
        # Máximo legal: 65_536 + 4×2_097_152 + 3_145_728 = 11_599_872 < 15_728_640.
        maximo_legal = 65_536 + 4 * 2_097_152 + 3_145_728
        self.assertEqual(maximo_legal, 11_599_872)
        self.assertLess(maximo_legal, 15_728_640)


if __name__ == "__main__":
    unittest.main()
