# Study RPG — cockpit de estudos gamificado para o Obsidian

Plugin para o Obsidian (desktop e Android) que transforma suas notas em um RPG de estudos: você ganha XP,
sobe de nível por matéria e revisa no ritmo certo, sem sair do vault.

**v1.3.0** · TypeScript · 815 testes automatizados · desktop e Android

## O que ele faz

- **Cockpit de estudos**: nível geral, barra de XP, streak com escudos e dia de folga, missões diárias e fila de revisão.
- **Revisão espaçada**: cada nota tem "HP" que decai com o abandono; a fila mostra primeiro o que está mais perto de ser esquecido.
- **Tutor Kumon-Feynman**: blocos progressivos (N1 → N2 → N3) com calibração diagnóstica, ponte intuitiva e fechamento causal, gerados a partir das suas próprias notas.
- **Mapa de pré-requisitos**: trilha por lista com tópicos bloqueados, disponíveis e dominados.
- **Desafios com IA**: questões Kumon, Feynman e Prova por cascata de provedores (Gemini, Groq, OpenRouter, Ollama e outros), com modo local-first e privacidade fail-closed por padrão.
- **Blocos 3D nas notas**: moléculas (`mol3d`) e simulações (`sim3d`) renderizadas dentro da nota.
- **Treino & Rotina**: sessões de treino com XP e streak integrados ao mesmo cockpit.
- **Funciona offline**: sessões manuais de revisão, exercícios e simulado não dependem de rede.

## Instalação (Android / BRAT)

1. Instale o plugin **BRAT** (Obsidian42 - BRAT) no Obsidian.
2. No BRAT, use **Add Beta plugin** e informe `jotavio2007/obsidian-study-rpg`.
3. Ative **Study RPG** em *Configurações → Plugins da comunidade*.

Cada push na `main` que mude a versão do `manifest.json` publica uma *release* com `main.js`, `manifest.json` e
`styles.css` (veja [Release](#release)).

O contrato técnico completo está em [`SPEC.md`](SPEC.md) e as mudanças da v1.2.0 em [`DELTA_SPEC.md`](DELTA_SPEC.md).

---

## Detalhes técnicos

## Novidades da v1.3.0

- **Orquestrador híbrido local-first**: seletor Local / Auto / Nuvem e `enableCloudPlanner` em
  *Configurações → Study RPG*. `isPrivate` é `true` por padrão (fail-closed); as chaves de provedor
  (`X-Provider-Keys`) nunca são enviadas quando privado ou em modo Local. O `fallback-ts` só dispara em modo
  Auto + público + backend local inacessível, com orçamento próprio de 30 s e teto atômico de 2 chamadas
  externas. Polling paralelo de `GET /v1/status?taskId=<uuid>` sem duplicar inferência; espera de 35 s
  (nuvem) / 120 s (local); expiração dispara `POST /v1/cancel`.
- **Token Termux**: geração com `crypto.getRandomValues` e botão *Copiar comando seguro* (grava
  `~/.orquestrador_token` com `chmod 0600`).
- **Sync RAG**: `srpg_id` via frontmatter, `nextSyncRevision` com reserva serializada por mutex e guarda
  monotônica, `pendingDeletionDocIds` persistente e invalidação de reindex sem loop de autoinvalidação.
- **Memória IA** (`_Memoria_IA/`): `memoria_tutor.md`, `memoria_coder.md`, `perfil_treino_rotina.md` e
  `contexto_ativo.md`, teto estrito de 500 tokens persistidos por arquivo e compactação pós-commit.
- **Chamada multimodal**: modal de chamada com o Tutor (áudio/vídeo com fallback só-áudio, VAD com barge-in,
  cache LRU de 10 MiB) e tutor multimodal com imagens (`ParteConteudo[]`, até 1280px, JPEG 0.82, até 2 MiB)
  e *Ouvir Explicação* com `window.speechSynthesis` quando o backend sinaliza `ttsFallback`.
- **Blocos 3D `mol3d` / `sim3d`**: moléculas (XYZ, PDB, SMILES via backend) e simulações JSON declarativas,
  com pool global de no máximo 2 contextos WebGL (snapshot PNG do menos prioritário ao entrar o 3º bloco) e
  download sob demanda dos bundles verificados por SHA-256 (3Dmol.js v2.4.2 e Three.js r170) em
  `.obsidian/plugins/obsidian-study-rpg/libs/`. XP visual via outbox: 1/bloco/dia, teto de 5/dia.
- **Treino & Rotina**: cartão no Cockpit e motor puro (`src/engine-rotina.ts`) com sessão
  (`active` / `paused` / `completed` / `abandoned`), XP e streak sempre na `civilStartDate`, outbox com
  `effectId` determinístico `rotina:<sessionId>:<eventId>`, **guardrail clínico fail-closed na rota ROT**
  (pré-filtro + pós-validador determinísticos; conteúdo clínico proibido é substituído integralmente por
  resposta segura padronizada) e **ditado offline** (até 3 MiB, TTL de 24 h).

**Validação da v1.3.0 — o que foi testado e o que falta:** na VM Linux foram executados `npm test`
(815 testes, 0 falha), `npm run build` e a suíte Python do `termux-backend` (89 testes no venv, 33 no
sistema), além de smoke real do download verificado dos bundles 3D. **Pendências conhecidas, não validadas
em hardware real:** plugin no Obsidian Android (Galaxy Tab S11), renderização 3D real (pool WebGL, snapshot
e restauração na GPU/WebView do tablet), `getUserMedia`/VAD/barge-in, `speechSynthesis` e vozes no WebView
Android, backend Termux com Ollama real, instalação via BRAT, ditado offline com áudio real, rota ROT com
saída real do modelo e alvos de toque de 48 px na tela real.

## Tutor Kumon-Feynman (v1.2.0)

- **Fluxo por bloco**: Calibração Diagnóstica (2 questões) → **Ponte Intuitiva** (analogia, limites da regra e
  micro-checagem) → **N1 → N2 → N3** (baterias com pontuação estrita: só acerto independente pontua; dica, exemplo
  paralelo e co-construção em escada; Problema de Fronteira no N3; revisão intercalada com notas já estudadas do mesmo
  módulo) → **Fechamento Feynman** (3 perguntas causais). Pré-Execução antes do N2 (1 linha) e do N3 (até 3 linhas).
- **Dois pilares** visíveis em pílulas: **Mecânica** e **Conceito** (`Pendente` / `OK` / `Reteste`). Sem os dois em `OK`
  o bloco vai para **Recuperação Direcionada**, que só começa com o toque em **Iniciar Recuperação** (um por pilar).
- **Recompensas idempotentes**: XP por slot, bônus de conclusão, HP da nota e Domínio (`srpg_dominio`, 0–5, nunca
  diminui). O progresso fica gravado no `data.json` a cada resposta: fechar o app ou recarregar o plugin não perde nada.
- **Gate do Módulo** a cada 3 blocos concluídos na mesma pasta/matéria (caça-erro + simulado de 5 questões sem dicas) e
  **Prova de Proficiência v2** (5 questões de múltipla escolha distribuídas entre as notas elegíveis).
- **Modo** automático (texto denso detectado pelo conteúdo) ou manual: Exatas, Texto denso ou Manual/papel (offline).
- Comandos: *Abrir Tutor Kumon-Feynman da nota ativa* e *Prova de Proficiência (Tutor Kumon-Feynman)*; no Cockpit, o
  cartão da nota mostra o status e o botão **Estudar com o Tutor**.
- **Motor pedagógico** (*Configurações → Study RPG*): `v2` (Tutor) ou `v1` (fluxo clássico abaixo). Alternar nunca apaga o
  progresso do Tutor, e tarefas pendentes continuam sendo concluídas em segundo plano.
- Falhas técnicas (rede, resposta fora do formato) nunca contam como erro do estudante: aparecem com **Tentar novamente**.
  Imagens incorporadas na nota viram o marcador `[SEM_LEITURA_VISUAL]` no texto enviado à IA.

Campos gravados no frontmatter pelo Tutor (o restante do YAML é preservado): `srpg_dominio`, `srpg_bloco`,
`srpg_mecanica` e `srpg_conceito`.

## Fluxo clássico (v1.1.1)

- **Cockpit** (ícone de troféu / comando *Abrir cockpit de estudos*): nível geral, barra de XP, streak, escudos,
  dia de folga, cartão da nota ativa, Missões Diárias e Fila de Revisão (menor HP primeiro).
- **Cadastro sem YAML**: regras por pasta (preenchem *apenas* campos vazios) e o modal *Cadastrar / Configurar Nota*.
- **Sessões manuais** (Revisão, Exercícios, Feynman, Simulado) — funcionam 100% offline.
- **Desafios com IA**: Kumon (5 questões), Feynman (pergunta aberta + correção) e Prova (4 questões), por uma
  **cascata de provedores** compatíveis com a API da OpenAI (Gemini, Groq, OpenRouter, Ollama e outros que você adicionar).
- **Ponte NotebookLM**: *Abrir Caderno* e *Copiar Prompt da Nota*.
- **Decaimento por abandono** e **revisão espaçada** idempotentes.
- **Gerador de trilha por lista** (*Gerar trilha por lista*, ou pela aba **Mapa**): cole os tópicos (1 por linha) e o plugin
  cria uma nota por tópico, cada uma com a anterior como pré-requisito. Notas que já existem são reaproveitadas (só o
  campo `prerequisitos` muda), títulos que não geram um nome de arquivo válido são ignorados e a pasta é criada se preciso.
- **Aba Mapa**: tópicos agrupados em **Bloqueado** (algum pré-requisito abaixo do nível 2), **Disponível** e **Dominado**.
  Pré-requisitos apagados ou movidos aparecem com o selo **⚠ Ausente** (contam como nível 0) e podem ser removidos com um toque.
- **Prova de Proficiência**: 4 questões geradas a partir do texto da própria nota (mínimo de 200 caracteres úteis).
  Com **≥ 75%** o tópico e os pré-requisitos *diretos* pendentes sobem para o nível 2 (promoção não-recursiva) e rende
  XP de simulado + bônus de promoção (até 100); abaixo disso rende XP de consolação e o tópico segue bloqueado.

As chaves de API ficam no `data.json` do plugin, dentro do seu vault (ele é ignorado pelo Git deste repositório).

## Configurando a IA e resolvendo erros (HTTP 400/401/404/429)

- **Gemini (Google AI Studio):** URL base `https://generativelanguage.googleapis.com/v1beta/openai`, a sua chave
  `AIza…` e um modelo disponível para ela (ex.: `gemini-2.5-flash`, `gemini-2.5-flash-lite` ou o alias
  `gemini-flash-latest`). O plugin chama `…/v1beta/openai/chat/completions` — o **mesmo** endereço no
  *Testar conexão* e nas gerações.
- Abaixo do campo **URL base** aparece o **endpoint final** que será chamado. Erros comuns são corrigidos sozinhos
  (e informados ali): endpoint colado inteiro (`…/chat/completions`), barras duplicadas, `/v1` a mais no Gemini,
  espaços/caracteres invisíveis colados, `Bearer ` colado junto da chave, `models/` ou letra maiúscula no modelo do Gemini.
- Quando um provedor falha, o aviso e o status do *Testar conexão* mostram **o status HTTP, a mensagem real da API,
  a URL final (sem a chave) e o modelo enviado**. No desafio, *"O que cada provedor respondeu"* lista o motivo de cada um.
  - `404` **sem** mensagem da API ⇒ o caminho da URL não existe: confira a URL base.
  - `404` **com** mensagem (ex.: `models/… is not found` / `no longer available`) ⇒ o *modelo* não existe ou foi
    aposentado/não está liberado para a sua chave: troque o modelo.
  - `400` com `API key not valid` (é assim que o Gemini responde) ou `401/403` ⇒ chave errada ou de outro provedor.
  - `429` ⇒ limite de requisições; com cota **diária** esgotada o provedor fica pausado até o dia seguinte e a cascata
    segue para o próximo provedor ativo.

## Desenvolvimento

```bash
npm install        # dependências (usa package-lock.json)
npm run dev        # build em modo watch
npm test           # testes unitários (Node 22, sem importar o runtime do Obsidian)
npm run build      # type-check + bundle de produção (gera main.js)
```

### Arquitetura

| Arquivo | Responsabilidade |
| --- | --- |
| `main.ts` | Plugin, ciclo de vida e implementações **reais** de `StorageAdapter`/`HttpClient` (`requestUrl` sempre com `throw: false`) |
| `src/types.ts` | Tipos e contratos (`DadosPlugin`, `StorageAdapter`, `HttpClient`…) |
| `src/dates.ts` | Datas civis estritas `YYYY-MM-DD` (ano `1000..9999`, sem `NaN`, sem `new Date("YYYY-MM-DD")`) |
| `src/math.ts` | XP, curva de níveis, HP, decaimento, streak, escudos, missões (funções puras) |
| `src/notas.ts`, `src/frontmatter.ts` | Precedência de metadados, regras de pasta, utilitários de frontmatter |
| `src/trilha.ts`, `src/mapa.ts` | Gerador de trilha por lista (`slugify`, reutilização de notas) e classificação do Mapa de pré-requisitos |
| `src/storage.ts` | Filas (`saveQueue`, `frontmatterQueues`), estado padrão, sanitização e recuperação de `loadData()` |
| `src/motor.ts`, `src/motor-base.ts` | Motor clássico: `transactionQueue`, transação em 2 fases, reconciliação, decaimento, bônus de missões, Prova de Proficiência v1 |
| `src/engine*.ts` | Motor **puro** do Tutor Kumon-Feynman: `dispatch(estado, action) → { nextState, effects }` sem I/O, sem relógio, sem `obsidian` e sem a camada de IA |
| `src/controller*.ts` | Orquestrador durável: `mutationQueue`, outbox persistida por `effectId`, commits atômicos, retentativas técnicas, recompensas idempotentes |
| `src/ai-kumon-feynman.ts`, `src/ai-kf-schemas.ts`, `src/ai-prompts.ts` | Os 12 contratos de IA do Tutor sobre `callAIProvider` (schemas validados em runtime, até 2 reparos de formato) |
| `src/ai.ts` | Cascata de IA: montagem **única** da requisição (`montarRequisicaoChat`: URL + cabeçalhos + corpo, usada pelo teste de conexão e pela geração), normalização de URL/chave/modelo, diagnóstico de erros HTTP, reset diário persistido, timeout, `requestEpoch`, parse JSON, schemas |
| `src/view*.ts`, `src/modal*.ts`, `src/ui-comum.ts`, `src/settings.ts`, `styles.css` | Interface mobile-first (alvos ≥ 44px, `safe-area`); `modal-kf*.ts` são as telas do Tutor, do Gate e da Prova v2 |

Toda a lógica fica fora dos módulos que importam o `obsidian`, então roda em Node com adaptadores em memória
(`src/test-helpers.ts`). `src/arquitetura.test.ts` impede, por teste, imports de módulos Node/Desktop, `requestUrl`
sem `throw: false`, datas via `toISOString()` e controles de toque menores que 44px. Nos testes de UI
(`src/ui-kf.test.ts`), `import "obsidian"` é resolvido para o dublê em memória `src/test-obsidian.ts` (só no bundle de
testes) e os modais reais do Tutor são exercitados toque a toque.

### Sobre o comando `npm test`

O SPEC (§7) descreve o runner como `node --test .test-dist`. No Node 22 isso **falha**: o runner passa a tratar o
argumento como *glob* e tenta executar o próprio diretório como se fosse um módulo (`MODULE_NOT_FOUND`). O
`package.json` mantém o restante do comando exatamente como no SPEC (limpa `.test-dist`, compila cada
`src/*.test.ts` com `esbuild.buildSync`) e troca apenas o último argumento por um padrão **entre aspas**,
`node --test ".test-dist/*.test.js"`, que é expandido pelo próprio Node — nunca pelo shell.

## Release

O workflow [`.github/workflows/release.yml`](.github/workflows/release.yml) roda a cada push na `main`
(e manualmente via *workflow_dispatch*): instala dependências, executa `npm test && npm run build` e publica a
release `v<versão do manifest.json>` com `main.js`, `manifest.json` e `styles.css` **somente se essa tag ainda não existir**.
Para lançar uma nova versão, atualize `version` no `manifest.json` (e em `versions.json`, e no `package.json`).
