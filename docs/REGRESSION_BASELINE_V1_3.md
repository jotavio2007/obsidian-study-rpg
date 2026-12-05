# Linha de base de regressão — v1.3.0

Documenta o estado inicial do repositório antes das mudanças da v1.3.0, para que
qualquer fase possa provar ausência de regressão comparando contra estes números.

## Baseline Inicial — Fase 0

- Data da captura: 2026-12-05
- HEAD: `1b3532c` (Merge pull request #3 from jotavio2007/ccr-f3faa9c7-pr6dik)
- Versão do plugin: 1.2.0 (`package.json`, `manifest.json`, `versions.json`; `minAppVersion: 1.4.4`)
- Comando de build validado: `npm run build` (`tsc -noEmit -skipLibCheck && node esbuild.config.mjs production`) — exit 0; `main.js` gerado com 236742 bytes (artefato gitignorado, não versionado)
- Comando de testes validado: `npm test` — exit 0
- Instalação: `npm ci` — exit 0 (17 pacotes)
- Versões: Node v24.22.1, npm 10.9.4, TypeScript 5.9.3, esbuild 0.28.2, obsidian 1.14.4, @types/node 22.20.7
- Sem biblioteca de JSON Schema instalada (devDependencies: @types/node, esbuild, obsidian, tslib, typescript)

### Estado inicial de todos os testes (`npm test`)

- Total: 471 testes, 121 suites
- Pass: 470 — Fail: 0 — Cancelled: 0 — Skipped: 1 — Todo: 0
- Duração: 3729 ms
- O único teste skipped é o do bundle de produção em `src/arquitetura.test.ts`
  ("o bundle de produção (quando já construído) só requer o 'obsidian'"), que é
  pulado quando `main.js` ainda não existe no momento do teste; após o build ele
  passa a rodar. Não é falha preexistente.

### Arquivos de teste presentes (22)

ai-cascata, ai, apresentacao, arquitetura, auditoria, controller, dates,
endpoint, frontmatter, kumon-feynman, mapa, math, motor-kf-gate, motor-kf,
motor-notas, motor-reconciliacao, motor, notas, prova, storage, trilha, ui-kf
(todos `src/*.test.ts`).

## Comparação Final — Fase 5

- Data da captura: 2026-12-05
- HEAD: `5ab5915` (Fase 4) + commit intermediário de QA/Baseline desta etapa
  (ver `git log`; sem push, sem tag, sem release)
- Versão do plugin: **1.2.0** (`package.json`, `manifest.json`, `versions.json`;
  `minAppVersion: 1.4.4`) — o bump para 1.3.0 NÃO foi feito nesta etapa (trava v55)
- Versões: Node v24.22.1, npm 10.9.4, TypeScript 5.9.3, esbuild 0.28.2,
  obsidian 1.14.4, @types/node 22.20.7, Python 3.12.3 (venv e sistema) —
  idênticas às do baseline (nenhuma dependência nova em nenhuma fase)
- Comandos exatos e resultados reproduzíveis (nesta VM Linux, ver seção (c)):
  `npm test` — exit 0; `npm run build` (`tsc -noEmit -skipLibCheck &&
  node esbuild.config.mjs production`) — exit 0; `main.js` gerado com
  339185 bytes (artefato gitignorado, não versionado; baseline: 236742 bytes);
  `/tmp/venv-orch/bin/python -m unittest discover -s termux-backend -p "test_*.py"`
  — exit 0, 89 testes OK (1 skipped: onnxruntime ausente); `python3 -m unittest
  discover -s termux-backend -p "test_*.py"` — exit 0, 33 testes OK (4 skips
  guardados); `bash -n termux-backend/setup_tab_s11.sh termux-backend/run_orquestrador.sh`
  — exit 0.

### (a) Testes determinísticos unitários

- `npm test`: **815 testes, 207 suites — 815 pass, 0 fail, 0 skipped** (duração ~9,8 s).
  O único teste skipped do baseline (bundle de produção em
  `src/arquitetura.test.ts`, pulado quando `main.js` não existe) passa a rodar
  após o build; na captura final há 0 skipped.
- Progressão por fase (sem regressão em nenhuma): baseline 471 (470 pass,
  1 skipped) → Fase 0: 523 → Fase 1: 624 → Fase 2: 693 → Fase 3: 738 →
  Fase 4: 809 → Fase 5 (QA): **815** (+6: 3 em `src/ui-kf.test.ts`, 2 em
  `src/memoria-ia.test.ts`, 1 em `src/engine-rotina.test.ts`; só testes, sem
  mudança de código de produção nesta etapa).
- Arquivos de teste: 22 (baseline) → **37** `src/*.test.ts`.
- Cobertura verificada nesta etapa (Fase 5 — QA): `src/memoria-ia.test.ts`
  cobre TOKEN_BUDGETS/teto de 500 tokens nos 4 arquivos, cabeçalho
  dado-não-instrução, compactação ~3.000 → ≤500 (injetada e extrativa),
  compactação pós-commit assíncrona e `compactionLocks`; `src/visual-3d.test.ts`
  cobre bundles pinados, parsers/limites/segurança, blocoId, pool WebGL, XP
  visual e montagem no DOM; `src/engine-rotina.test.ts` cobre pureza,
  transições, eventos/XP/`effectId` determinístico e `referenceTimezone`.

### (b) Testes de integração e concorrência

- Critério: arquivos que exercem concorrência, fio HTTP, persistência/
  recuperação ou contratos entre componentes (contagem por `it(` no arquivo).
  Total: **100 testes** nestes arquivos (o restante, 715, é unitário
  determinístico por (a)):
  `src/sync-rag.test.ts` (13: reserva concorrente/monotônica/crash-safe de
  `nextSyncRevision`, invalidação anti-loop, manifesto), `src/orquestrador.test.ts`
  (19: polling paralelo, expiração com POST /v1/cancel, descarte por
  `requestEpoch`, orçamento de 30 s, teto de 2 chamadas externas, bloqueio de
  privacidade), `src/rotina-controller.test.ts` (14: commit atômico, XP
  idempotente, recuperação da outbox), `src/ditado-offline.test.ts` (12: .tmp
  verificado, TTL 24 h, recuperação sem apagar par íntegro), `src/endpoint.test.ts`
  (26), `src/motor-reconciliacao.test.ts` (15) e
  `src/contract-fixtures-parity.test.ts` (1 teste cobrindo as **101 fixtures**
  de `termux-backend/contract_fixtures.json` contra `models.py` e contra o
  `src/contract-validator.ts` real — paridade 100%, incluindo `docRevision`).
- Python (`termux-backend`): 89 testes no venv (1 skip ONNX) e 33 no sistema
  (4 skips guardados), incluindo os testes de concorrência da Fase 1.8
  (tombstone purge na fronteira 499 → 500, corrida `POST /v1/cancel` ×
  `queued → running`, reserva atômica `externalCallsCount < 2`, isolamento
  RAG `is_private` e contenção de leases no `ModelResourceScheduler`).
- Smoke real executado nesta VM (Fase 1): status 401 sem auth / 200 com auth,
  cancel de taskId desconhecido 202, chem 3D 200, RAG ingest+search 200, call
  turn 200, speak 503/`ttsFallback: true`; chat privado `failed`/
  `INSUFFICIENT_RAM` nesta VM (~260 MB livres vs. piso de 2.500 MiB — limite
  da VM, não do tablet). Smoke real da Fase 3: download dos 2 bundles 3D com
  os hashes pinados, reuso da cópia local e promoção de `.tmp` órfão válido.

### (c) Validações em ambiente real Android / Galaxy Tab S11 / Termux

- **Realizadas nesta VM Linux (NÃO equivalem a validação no Tab S11):** tudo
  em (a) e (b); builds; hashes SHA-256 reais dos bundles 3D calculados dos
  bytes baixados (3Dmol.js v2.4.2, 513.564 bytes; Three.js r170, 691.648 bytes,
  conferidos em jsdelivr e unpkg); e os smokes acima, todos com dublês de DOM,
  HTTP, timers e áudio — nenhum deles usa WebView, GPU, microfone ou câmera
  reais.
- **NÃO realizadas — pendentes antes do release 1.3.0 (não afirmar como
  validadas):** instalar/carregar o plugin no Obsidian Android no Galaxy
  Tab S11; renderização 3D real (pool com no máximo 2 contextos WebGL,
  snapshot PNG e restauração sem flicker na GPU/WebView do tablet); `getUserMedia`
  de áudio/vídeo, VAD e barge-in em hardware real; `window.speechSynthesis` e
  vozes no WebView Android; backend Termux (`orquestrador.py`) com Ollama real
  no tablet; instalação via BRAT e download sob demanda das libs em
  `.obsidian/plugins/obsidian-study-rpg/libs/` no dispositivo; ditado offline
  com áudio real do `MediaRecorder`; rota ROT com saída real do modelo;
  alvos de toque de 48 px na tela real. Até essas validações, o release 1.3.0
  permanece travado (ver trava abaixo).

### Trava de pré-release (Fase 5, primeira etapa)

- `PROGRESSO_V1_3.md` NÃO foi removido (< 30 linhas, gitignorado).
- `manifest.json`, `versions.json` e `package.json` continuam em **1.2.0**.
- `README.md` e `DELTA_SPEC.md` NÃO foram editados para release.
- Nenhum `git push`, nenhuma tag, nenhum workflow de release disparado,
  nenhuma submissão ao BRAT/Obsidian. O release 1.3.0 exige aprovação
  explícita do João após esta comparação.
