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
