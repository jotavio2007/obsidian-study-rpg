# Proveniência — `tiny_identity.onnx`

- **Arquivo:** `tiny_identity.onnx`, 87 bytes (< 1 KiB).
- **Conteúdo:** modelo ONNX mínimo e determinístico com um único nó `Identity`
  (entrada `X` float[1] -> saída `Y` float[1]), `ir_version: 7`, `opset: 13`,
  nome do grafo `tiny`, produtor `tiny-identity`.
- **Proveniência:** gerado à mão neste repositório por codificação direta do
  protobuf do ONNX (sem modelo pré-treinado, sem pesos, sem dados externos).
  Não há pesos de terceiros nem dados de treinamento.
- **Licença:** o arquivo é uma construção trivial (grafo Identity vazio) e é
  distribuído sob a mesma licença MIT do repositório.
- **Uso:** fixture offline para testar o pipeline ONNX sem rede. Quando o
  `onnxruntime` não estiver disponível (ou o teste falhar), o teste registra
  `skip` e desativa apenas os pipelines ONNX, sem quebrar a suíte.
- **Validação:** re-parse mínimo dos campos (`ir_version == 7`, presença de
  `Identity`, tamanho < 1 KiB) em `test_setup_catalog.py`.
