# Study RPG — cockpit de estudos gamificado para o Obsidian

Plugin para o Obsidian (desktop **e** Android) que transforma suas notas em um RPG de estudos: XP, níveis por matéria,
streak com escudos e dia de folga, revisão espaçada com "HP" por nota, missões diárias e desafios gerados por IA
(Kumon, Feynman e Prova). O contrato técnico completo está em [`SPEC.md`](SPEC.md).

## Instalação (Android / BRAT)

1. Instale o plugin **BRAT** (Obsidian42 - BRAT) no Obsidian.
2. No BRAT, use **Add Beta plugin** e informe `jotavio2007/obsidian-study-rpg`.
3. Ative **Study RPG** em *Configurações → Plugins da comunidade*.

Cada push na `main` que mude a versão do `manifest.json` publica uma *release* com `main.js`, `manifest.json` e
`styles.css` (veja [Release](#release)).

## O que o plugin faz (v1.1.1)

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
| `src/engine.ts` | `transactionQueue`, transação em 2 fases, reconciliação, decaimento, bônus de missões, Prova de Proficiência |
| `src/ai.ts` | Cascata de IA: montagem **única** da requisição (`montarRequisicaoChat`: URL + cabeçalhos + corpo, usada pelo teste de conexão e pela geração), normalização de URL/chave/modelo, diagnóstico de erros HTTP, reset diário persistido, timeout, `requestEpoch`, parse JSON, schemas |
| `src/view.ts`, `src/modal.ts`, `src/settings.ts`, `styles.css` | Interface mobile-first (alvos ≥ 44px, `safe-area`) |

Toda a lógica fica fora dos módulos que importam o `obsidian`, então roda em Node com adaptadores em memória
(`src/test-helpers.ts`). `src/arquitetura.test.ts` impede, por teste, imports de módulos Node/Desktop, `requestUrl`
sem `throw: false`, datas via `toISOString()` e controles de toque menores que 44px.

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
