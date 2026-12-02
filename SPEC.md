# SPEC.md — Obsidian Study RPG & Cockpit de Estudos (v4.9 — Contrato Final)

Contrato técnico consolidado e auditado. Toda regra possui fórmula, comportamento determinístico e critério de aceite.

## 0. Decisões Arquiteturais Fechadas
- **Stack & Build:** TypeScript + Obsidian API (`obsidian-sample-plugin`), zero dependências pesadas extras, `isDesktopOnly: false`.
- **CI/CD para Android (BRAT):** Workflow `.github/workflows/release.yml` em Node 22 com `actions/checkout@v4` (`fetch-depth: 0`), rodando `npm test && npm run build` a cada push na `main` e publicando `main.js`, `manifest.json` e `styles.css` **somente quando a tag `v${VERSION}` ainda não existir** (`1.0.0` na Fase 1, `1.1.0` na Fase 2, com `make_latest: true`).
- **Schema & Migração:** `schemaVersion: 1` obrigatório em `data.json`, com backup automático (`data.json.invalid.<ts>`) em caso de JSON corrompido.
- **Datas Civis Validadas:** Proibido usar `new Date("YYYY-MM-DD")`. Toda aritmética usa parser estrito `YYYY-MM-DD` com ano entre `1000` e `9999` (rejeitando `NaN` e datas inexistentes como `2026-02-30`) e `Date.UTC(ano, mes - 1, dia)`.
- **Concorrência & Transação Serializada em 2 Fases:** Fila única `transactionQueue` serializando sessões, reconciliação no `onload` e varredura de decaimento; gravação `pending` com `snapshotGlobal` e `notasEsperadas` → atualização individual de frontmatter com `ultima_sessao_id` → confirmação `committed`.
- **Intervalo Base `I[0]`:** Domínio `0` tem intervalo ideal de `2` dias (`[2, 3, 7, 15, 30, 60]`).
- **Decaimento por Abandono:** Executado dentro de `transactionQueue` e idempotente via `ultima_avaliacao_decaimento`; reduz `nivel_dominio` em `1`, **preserva** `ultima_revisao` (não restaura HP para 100%) e só reavalia após `diasCivisEntre(hoje, ultima_avaliacao_decaimento) >= I[nivel_dominio]` (usando o **novo** `nivel_dominio` pós-decremento).
- **Mapeamento e Destino de XP:** `Kumon` = `exercicios (50)`; `Feynman` = `feynman (75)`; `Prova` e `Prova de Proficiência (Aprovado)` = `simulado (150)`; `Prova de Proficiência (Reprovado)` = `75`. XP e bônus de promoção da Prova de Proficiência somam em `xpGeral` e na matéria da **nota alvo** (`materias[materiaAlvo].xp`); bônus de Missões Diárias (`+50 XP`) soma apenas em `xpGeral`.
- **Cascata de IA:** Lista dinâmica iniciada com 4 provedores (`Gemini`, `Groq`, `OpenRouter` com `modelo: ""`; `Ollama` em `http://localhost:11434/v1` com `qwen2.5:3b` editável), reset diário persistido antes das chamadas de rede, `requestUrl` sempre com `throw: false`, timeout lógico de `15s` via `Promise.race`, cancelamento lógico por `requestEpoch` global e teste de conexão via `chat/completions` mínimo (`max_tokens: 1`).
- **Cadastro sem YAML:** Automação por regras de pasta (preenchendo apenas campos ausentes/nulos/vazios) + Modal nativo por toque, gravando `ultima_revisao = hoje` no cadastro inicial.
- **Precedência de Metadados:** Matéria: `frontmatter > regrasPasta > erro+toast` · Dificuldade: `sessão > frontmatter > pasta > "media"` · Notebook: `frontmatter > pasta > nenhum`.

## 1. Stack, Restrições Mobile e CI/CD
- **Base:** Template oficial `obsidian-sample-plugin` (`esbuild`, `typescript`, `obsidian`).
- **Mobile-first (`isDesktopOnly: false`):**
  - Proibido importar módulos exclusivos de Node/Desktop (`fs`, `path`, `os`, `child_process`, `electron`) no código fonte do plugin (`src/` e `main.ts`).
  - Todas as requisições HTTP devem usar exclusivamente `requestUrl` da API do Obsidian com `throw: false` (via adaptador injetável `HttpClient` para permitir testes em Node).
  - Alvos de toque mínimos de `44px × 44px`, respeitando `env(safe-area-inset-*)` e layouts estreitos (tela dividida 50% no Android).
- **Automação de Release (`.github/workflows/release.yml`):**
  - Disparado em `push` na branch `main` e `workflow_dispatch`, com `permissions: contents: write`.
  - Executa `actions/checkout@v4` (`fetch-depth: 0`), `actions/setup-node@v4` (`node-version: '22'`), instala dependências (`npm ci` se existir `package-lock.json`, senão `npm install`), executa `npm test && npm run build`, verifica se `refs/tags/v${VERSION}` já existe e publica a release com `softprops/action-gh-release@v2` (`tag_name: v${{ env.VERSION }}`, `make_latest: true`) anexando `main.js`, `manifest.json` e `styles.css` apenas se a tag ainda não existir.

## 2. Modelo de Dados e Persistência

### 2.1. Estado Global (`data.json`)
```json
{
  "schemaVersion": 1,
  "xpGeral": 0,
  "streakDias": 0,
  "ultimoEstudo": null,
  "escudos": 0,
  "ultimoMarcoEscudoXp": 0,
  "diaFolgaSemana": null,
  "sessoesProcessadas": [],
  "transacoesPendentes": [],
  "missoesDia": {
    "data": null,
    "resgateConcluido": false,
    "praticaConcluida": false,
    "avancoConcluido": false,
    "bonusReclamado": false
  },
  "regrasPasta": [
    {
      "pasta": "Calculo",
      "materia": "calculo",
      "dificuldadePadrao": "media",
      "notebookUrl": ""
    }
  ],
  "provedoresIA": [
    {
      "id": "gemini",
      "nome": "Google AI Studio (Gemini)",
      "baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai/",
      "apiKey": "",
      "modelo": "",
      "ativo": false,
      "esgotadoHoje": false,
      "validadoEm": null
    },
    {
      "id": "groq",
      "nome": "Groq Cloud",
      "baseUrl": "https://api.groq.com/openai/v1",
      "apiKey": "",
      "modelo": "",
      "ativo": false,
      "esgotadoHoje": false,
      "validadoEm": null
    },
    {
      "id": "openrouter",
      "nome": "OpenRouter",
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKey": "",
      "modelo": "",
      "ativo": false,
      "esgotadoHoje": false,
      "validadoEm": null
    },
    {
      "id": "ollama-local",
      "nome": "Ollama (Termux: localhost · PC: IP)",
      "baseUrl": "http://localhost:11434/v1",
      "apiKey": "",
      "modelo": "qwen2.5:3b",
      "ativo": false,
      "esgotadoHoje": false,
      "validadoEm": null
    }
  ],
  "dataResetProvedores": null,
  "materias": {
    "calculo": { "xp": 0 }
  }
}
```
- `sessoesProcessadas`: histórico auxiliar limitado aos últimos `100` IDs (`sessionId`) confirmados (`shift()` ao inserir o 101º). A proteção primária de idempotência reside na dupla `transacoesPendentes` + marcador `ultima_sessao_id` por nota.
- `transacoesPendentes`: fila de transações em curso até que todas as notas e o estado global estejam persistidos.
- `diaFolgaSemana`: inteiro `0` (Domingo) a `6` (Sábado), ou `null`.
- `escudos`: inteiro limitado a `[0, 2]`.

### 2.2. Metadados da Nota (YAML Frontmatter)
```yaml
---
materia: calculo
topico: integrais-definidas
dificuldade: media
nivel_dominio: 0
ultima_revisao: 2026-12-01
ultima_avaliacao_decaimento: null
ultima_sessao_id: null
prerequisitos: []
notebook_url: ""
---
```
- `dificuldade`: `"facil" | "media" | "dificil"` (valores inválidos sofrem *clamp* para `"media"` com aviso).
- `nivel_dominio`: inteiro `[0, 5]` (valores fora da faixa sofrem *clamp* com aviso).
- `ultima_sessao_id`: string `sessionId` da última transação aplicada à nota (marcador persistente por arquivo para idempotência na reconciliação).
- `prerequisitos`: array de caminhos canônicos de arquivos no vault (ex.: `["Calculo/Limites.md"]`). *(v1.1.1)* Entradas `[[Nota]]`/`Nota` (como a interface de Propriedades grava) são resolvidas como links do Obsidian (`metadataCache.getFirstLinkpathDest`), tanto no Mapa quanto em "Remover pré-requisito" — um link válido nunca é tratado como ausente.
- Nunca reescrever o arquivo inteiro por texto; atualizar apenas as chaves do plugin via `app.fileManager.processFrontMatter()`.

### 2.3. Concorrência, Transações, Datas Civis e Recuperação
- **Datas civis (`src/dates.ts`):**
  - `parseDataCivil(dataStr)`: valida formato estrito `^\d{4}-\d{2}-\d{2}$` com ano `1000 <= y <= 9999` e verifica se `Date.UTC(y, m - 1, d)` reproduz exatamente `y`, `m` e `d` (rejeitando `NaN` e datas como `2026-02-30`, retornando `null`).
  - `diaCivilHoje()`: extrai `getFullYear()`, `getMonth() + 1`, `getDate()` no fuso local e formata `YYYY-MM-DD`.
  - `diasCivisEntre(dataFim, dataInicio)`: usa `parseDataCivil`; se alguma entrada for inválida ou futura (`diff < 0`), retorna `0` sem propagar `NaN`.
  - `weekdayCivil(dataStr)`: usa `parseDataCivil`; se inválido, retorna `-1`.
- **Serialização Completa (`transactionQueue` & `saveQueue`):**
  - Toda operação que altera progressão de estudo (conclusão de sessão, prova de proficiência, resgate de bônus de missão, reconciliação no `onload` e varredura de decaimento) entra em uma fila sequencial única (`transactionQueue`) — impedindo concorrência entre sessões simultâneas ou entre decaimento e conclusão de sessão.
  - `saveQueue` serializa qualquer chamada de `saveData`, e `frontmatterQueues` (Map por `file.path`) serializa `processFrontMatter` por arquivo.
- **Schema de `transacoesPendentes` e Transação Atômica em 2 Fases:**
  ```json
  {
    "sessionId": "uuid",
    "tipo": "sessao",
    "materia": "calculo",
    "snapshotGlobal": {
      "xpGeral": 94,
      "materiaXp": 94,
      "streakDias": 1,
      "ultimoEstudo": "2026-12-01",
      "escudos": 0,
      "ultimoMarcoEscudoXp": 0,
      "missoesDia": {
        "data": "2026-12-01",
        "resgateConcluido": false,
        "praticaConcluida": true,
        "avancoConcluido": true,
        "bonusReclamado": false
      }
    },
    "notasEsperadas": [
      {
        "notePath": "Calculo/Integrais.md",
        "expectedNivelDominio": 1,
        "expectedUltimaRevisao": "2026-12-01"
      }
    ],
    "timestamp": 1700000000000
  }
  ```
  1. **Preparação (`pending`):** Gera `sessionId` único (verificando colisão antes de prosseguir), calcula em memória o `snapshotGlobal` completo (incluindo `xpGeral`, `materiaXp` da matéria alvo quando aplicável, `streakDias`, `ultimoEstudo`, `escudos`, `ultimoMarcoEscudoXp` e `missoesDia` atualizados) e a lista completa `notasEsperadas` (nota principal + todos os pré-requisitos diretos promovidos), gravando o item em `transacoesPendentes` no `data.json` **sem mutar** os campos principais ainda.
  2. **Aplicação nas Notas:** Para **cada** item em `notasEsperadas`, atualiza o frontmatter via `processFrontMatter` gravando `nivel_dominio = expectedNivelDominio`, `ultima_revisao = expectedUltimaRevisao`, `ultima_avaliacao_decaimento = null` e `ultima_sessao_id = sessionId`. Se qualquer escrita falhar, interrompe imediatamente sem executar a etapa 3, mantendo a transação em `transacoesPendentes` e exibindo `Notice` de erro.
     - *(v1.1.1)* `ultima_avaliacao_decaimento = null` só é gravado quando a transação **muda** `ultima_revisao` (registra estudo). Na Prova de Proficiência reprovada (nível e revisão mantidos) o marcador é preservado — zerá-lo liberava um 2º decaimento no mesmo dia. `expectedUltimaRevisao = null` nunca apaga um valor já escrito pelo usuário (só grava `null` onde não havia nada).
     - *(v1.1.1)* Se a gravação da fase 1 falhar, a remoção do `pending` é regravada assim que possível (outro save pode tê-lo levado ao disco).
  3. **Confirmação (`committed`):** Somente após **todas** as notas de `notasEsperadas` terem sido gravadas com sucesso, aplica diretamente os valores de `snapshotGlobal` no `data.json` (sem recalcular fórmulas), adiciona `sessionId` em `sessoesProcessadas` (FIFO 100) e remove a transação de `transacoesPendentes`.
  4. **Reconciliação determinística no `onload`:** Executada em série dentro de `transactionQueue` para cada item em `transacoesPendentes`:
     - Verifica individualmente **cada** nota em `notasEsperadas`: se o arquivo existir e ainda não possuir `ultima_sessao_id === sessionId` (nem `nivel_dominio === expectedNivelDominio && ultima_revisao === expectedUltimaRevisao`), aplica sua atualização de frontmatter agora; se qualquer atualização falhar com erro de escrita, interrompe a reconciliação dessa transação, exibe `Notice`/log e mantém o item em `transacoesPendentes` sem aplicar `snapshotGlobal`. (Apenas arquivos comprovadamente inexistentes via `fileExists === false` são ignorados.)
     - Somente após confirmar que **todas** as notas existentes de `notasEsperadas` estão atualizadas, aplica `snapshotGlobal` no `data.json` (caso `sessionId` ainda não conste em `sessoesProcessadas`), registra `sessionId` em `sessoesProcessadas` e remove o item de `transacoesPendentes`.
- **Recuperação de `loadData()`:**
  - Arquivo ausente → inicializa estado padrão (`schemaVersion: 1`).
  - JSON inválido → salva cópia `data.json.invalid.<timestamp>` via `StorageAdapter`, exibe `Notice` e inicia padrão.
  - `schemaVersion > 1` → bloqueia mutações e avisa que o plugin está desatualizado.
  - Chaves ausentes → mescla com valores padrão preservando chaves existentes.

## 3. Motor Matemático e Regras de Jogo

### 3.1. Cálculo de XP por Sessão e Modos
- Cada conclusão gera `sessionId` via `crypto.randomUUID()` (ou fallback `${Date.now()}-${Math.random().toString(36).slice(2)}`) em laço `while` até garantir que o ID não existe em `sessoesProcessadas` nem em `transacoesPendentes`.
- `XP_ganho = Math.round(XP_base * M_dificuldade * M_combo)`
- `XP_base`: `revisao = 25`, `exercicios = 50`, `feynman = 75`, `simulado = 150`.
- **Mapeamento dos modos e destino do XP:**
  - Modo **Kumon** usa `XP_base = exercicios (50)`.
  - Modo **Feynman** usa `XP_base = feynman (75)`.
  - Modo **Prova (Simulado Rápido)** usa `XP_base = simulado (150)`.
  - **Prova de Proficiência (Aprovado `>= 75%`)** usa `XP_base = simulado (150)` com multiplicadores + bônus `Math.min(100, 25 * topicosPromovidos)`. Ambos (XP da sessão e bônus de promoção) são atribuídos exclusivamente a `xpGeral` e a `materias[materiaAlvo].xp` (matéria da **nota alvo**; pré-requisitos promovidos em outras matérias têm apenas `nivel_dominio` e `ultima_revisao` atualizados, sem receber XP).
  - **Prova de Proficiência (Reprovado `< 75%`)** usa `XP_base = 75` (com `M_dificuldade` e `M_combo`), sem bônus de promoção, somado em `xpGeral` e `materias[materiaAlvo].xp`.
  - **Bônus de Missões Diárias (`+50 XP`):** Somado exclusivamente em `xpGeral` (não atribuído a uma matéria específica).
- `M_dificuldade`: `facil = 1.0`, `media = 1.25`, `dificil = 1.5`.
- `M_combo`: `Math.min(1.5, 1.0 + Math.max(0, streakDias - 1) * 0.05)` (calculado com o `streakDias` resultante da sessão).
- Se a nota não possuir `materia` definida (nem no frontmatter nem por pasta), exibir `Notice` orientando o cadastro e não conceder XP parcial.

### 3.2. Curva de Níveis (Geral e por Matéria)
- `N = Math.floor(Math.sqrt(XP_total / 100)) + 1`
- `XP(N) = 100 * (N - 1) ** 2`
- `Progresso (%) = clamp(((XP_total - XP(N)) / (XP(N + 1) - XP(N))) * 100, 0, 100)`

### 3.3. Revisão Espaçada, HP e Decaimento Idempotente
- **Intervalo ideal `I` (dias) por `nivel_dominio`:** `[2, 3, 7, 15, 30, 60]` para níveis `0, 1, 2, 3, 4, 5`.
- **HP (%) da nota:**
  - Ao cadastrar uma nota nova (via Modal ou regra de pasta), gravar `ultima_revisao = hoje` se estiver ausente/nula.
  - Se `ultima_revisao` for `null` ou inválida em nota legada: `HP = 100`.
  - Caso contrário: `HP = Math.round(Math.max(0, 100 - (deltaDias / I) * 100))`.
- **Decaimento por abandono (idempotente e serializado):**
  - Condição: `ultima_revisao !== null`, `nivel_dominio > 0`, `deltaDias > 2 * I[nivel_dominio]`, e (`ultima_avaliacao_decaimento === null` ou `diasCivisEntre(hoje, ultima_avaliacao_decaimento) >= I[nivel_dominio]`, onde `I[nivel_dominio]` após o primeiro decaimento refere-se sempre ao **novo** `nivel_dominio` atual).
  - Ação: executada dentro de `transactionQueue`, atualiza atomicamente via `processFrontMatter` da nota `nivel_dominio -= 1` e `ultima_avaliacao_decaimento = hoje`, **preservando `ultima_revisao`**, e recalcula o HP com o novo intervalo (se falhar em uma nota, registra erro e segue sem corromper o frontmatter).
  - Executado no `onload` (após a reconciliação de `transacoesPendentes`) e na abertura do Cockpit.
- **Conclusão de sessão na nota:** `nivel_dominio = Math.min(5, nivel_dominio + 1)`, `ultima_revisao = hoje`, `ultima_avaliacao_decaimento = null`.

### 3.4. Escudos e Constância (Streak e Folga)
- **Ganho de Escudos (a cada `500 XP` em `xpGeral`):**
  ```ts
  const marcos = Math.floor((state.xpGeral - state.ultimoMarcoEscudoXp) / 500);
  const ganhos = Math.min(2 - state.escudos, marcos);
  state.escudos += ganhos;
  state.ultimoMarcoEscudoXp += marcos * 500;
  ```
- **Avaliação diária de Streak (na primeira sessão do dia, quando `ultimoEstudo !== hoje`):**
  - Se `ultimoEstudo === null`: `streakDias = 1`.
  - Caso contrário, calcula `diasPerdidos = diasCivisEntre(hoje, ultimoEstudo) - 1` e itera cada dia civil ausente:
    - Se `weekdayCivil(dia) === diaFolgaSemana`: ignora.
    - Senão, se `escudos > 0`: `escudos -= 1`.
    - Senão: `streakDias = 0` e encerra o laço.
  - Ao final: `streakDias = streakDias === 0 ? 1 : streakDias + 1`, e `ultimoEstudo = hoje`.

## 4. Regras de Jogo, Modos de Estudo e Integrações

### 4.1. Missões Diárias
- Resetadas automaticamente quando `missoesDia.data !== hoje`.
- Avaliadas sempre sobre o **estado pré-sessão** da nota (nota: modo **Kumon** mapeia para `exercicios`; modo **Feynman** mapeia para `feynman`):
  1. **Resgate:** concluir `revisao` ou `exercicios` (`Kumon`) em nota com `HP_antes < 50`.
  2. **Prática:** concluir sessão de `exercicios` (`Kumon`) ou `feynman`.
  3. **Avanço:** concluir qualquer sessão em nota com `nivel_dominio_antes` igual a `0` ou `1`.
- Concluir as 3 libera `+50 XP` uma única vez no dia (`bonusReclamado = true`), creditado em `xpGeral`.

### 4.2. Cadastro sem YAML e Ponte NotebookLM
- **Regras por pasta (não-destrutivas):** Ao abrir ou cadastrar uma nota dentro de uma pasta configurada em `regrasPasta`, o plugin preenche **apenas** as chaves que estiverem ausentes (`undefined`), `null` ou string vazia (`""`) no frontmatter (`materia`, `dificuldade`, `notebook_url` e `ultima_revisao = hoje`), nunca sobrescrevendo valores já configurados pelo usuário.
- **Modal "Cadastrar / Configurar Nota":** Janela nativa do Obsidian (`Modal`) com campos grandes para selecionar matéria (existente ou nova), dificuldade (`Fácil`, `Média`, `Difícil`) e link opcional do NotebookLM, gravando via `processFrontMatter` (definindo `ultima_revisao = hoje` se ausente).
- **Atalhos NotebookLM:** Se `notebook_url` estiver resolvida (nota ou pasta), exibe botões para **Abrir Caderno** (persiste o estado antes de abrir URL externa) e **Copiar Prompt da Nota** (monta prompt estruturado com o título e conteúdo da nota).

### 4.3. Modos de Desafio com IA e Schemas Fechados
1. **Kumon (Fixação — `5` questões de múltipla escolha):**
   - Schema obrigatório:
     ```json
     {
       "questoes": [
         {
           "pergunta": "string",
           "alternativas": ["string", "string", "string", "string"],
           "gabarito": 0,
           "justificativa": "string"
         }
       ]
     }
     ```
2. **Prova (Simulado Rápido — `4` questões de múltipla escolha):**
   - Usa exatamente o mesmo schema `{ "questoes": [...] }` acima com `4` questões integradas e maior rigor.
3. **Feynman (Explicação Ativa — `1` pergunta aberta + correção):**
   - Etapa 1 (Geração da pergunta — não gera `sessionId` nem XP):
     ```json
     {
       "pergunta": "string",
       "criterios_esperados": ["string"]
     }
     ```
   - Etapa 2 (Avaliação da resposta escrita pelo estudante):
     - Envia no prompt a pergunta original, os `criterios_esperados` da Etapa 1, o conteúdo da nota e a resposta do estudante.
     - A resposta digitada pelo estudante é mantida em memória na UI durante o fluxo; se a chamada da Etapa 2 falhar, o texto é preservado no campo para nova tentativa sem perda.
     - A sessão (`sessionId`, XP e atualização de domínio) só é registrada quando a Etapa 2 retorna com sucesso:
     ```json
     {
       "nota": 0,
       "acertos": ["string"],
       "lacunas": ["string"],
       "correcao": "string"
     }
     ```

### 4.4. Prova de Proficiência e Árvore de Pré-requisitos (Fase 2)
- **Gerador de trilha por lista:** Modal onde o usuário cola uma lista ordenada de tópicos (1 por linha) e escolhe pasta/matéria (com opção de informar `notebook_url` ou herdar automaticamente da `regrasPasta` correspondente):
  - **Lista vazia ou só espaços:** Exibe `Notice` informativo e aborta sem criar arquivos.
  - **Deduplicação, reutilização e `slugify(topico)`:** Remove linhas vazias e deduplica títulos idênticos mantendo a ordem da primeira ocorrência. Converte cada título em slug via `slugify`: (a) minúsculas; (b) normalização NFD removendo diacríticos/acentos; (c) remove caracteres inválidos `< > : " / \ | ? *`; (d) espaços e underscores viram `-`; (e) colapsa múltiplos `-` e remove bordas.
    - Se `slugify(topico)` resultar em string vazia (`""`), rejeita apenas esse tópico com `Notice` informativo e prossegue com os demais sem criar arquivo inválido.
    - Se `<pasta>/<slug>.md` **já existir no vault** (e não tiver sido usado por um item anterior da mesma lista colada), **reutiliza o arquivo existente** sem duplicar nem adicionar sufixo `-2`, atualizando **apenas** `prerequisitos` via `processFrontMatter` sem tocar no corpo da nota.
    - Sufixos `-2`, `-3`, etc. são aplicados **exclusivamente** quando dois títulos distintos dentro da **mesma lista colada** geram o mesmo slug (evitando colisão no mesmo lote e impedindo autorreferência nos pré-requisitos).
  - **Pasta inexistente:** Cria a pasta de destino recursivamente via `createFolder` antes de criar as notas.
  - **Encadeamento:** O primeiro item válido da lista recebe `prerequisitos: []`; cada item subsequente `i` recebe `prerequisitos: [caminhoDoItemAnterior]`.
  - **Criação de nota nova:** Se `<pasta>/<slug>.md` não existir, cria o arquivo com `# <Título Original>\n` e frontmatter inicial (`materia`, `topico`, `dificuldade`, `nivel_dominio: 0`, `ultima_revisao: hoje`, `ultima_avaliacao_decaimento: null`, `ultima_sessao_id: null`, `prerequisitos`, `notebook_url`).
- **Aba Mapa:** Lista tópicos agrupados por status: **Bloqueado** (algum pré-requisito tem `nivel_dominio < 2`), **Disponível** e **Dominado** (`nivel_dominio >= 2`).
  - **Pré-requisito ausente (arquivo movido ou apagado):** Trata o pré-requisito inexistente como `nivel_dominio = 0`, exibe o item na aba Mapa com o badge `"⚠ Ausente"` e oferece botão `"Remover pré-requisito"` que remove o caminho inválido via `processFrontMatter` (nunca trava ou quebra a aba).
- **Prova de Proficiência (Promoção não-recursiva):**
  - **Fonte de contexto:** Lê o conteúdo textual da própria nota alvo (removendo o bloco YAML frontmatter). Se a nota possuir menos de `200` caracteres úteis (sem espaços excedentes), bloqueia o início da prova com `Notice("Adicione conteúdo à nota antes de desafiá-la")` para evitar questões genéricas/alucinadas.
  - Gera `4` questões de múltipla escolha sobre a nota alvo.
  - **Aprovado (`>= 75%`, ou seja, `>= 3/4` acertos):**
    - Registra na transação (`notasEsperadas`) a elevação do tópico alvo para `nivel_dominio = Math.max(2, nivel_dominio)` e de **apenas os pré-requisitos diretos** pendentes (`nivel_dominio < 2`) existentes do tópico alvo para `nivel_dominio = 2`, todos com `ultima_revisao = hoje` e `ultima_avaliacao_decaimento = null` (promoção intencionalmente não-recursiva: ancestrais indiretos acima dos pré-requisitos diretos não são alterados automaticamente).
    - Concede XP de `simulado` (`XP_base = 150` com multiplicadores) + `Math.min(100, 25 * topicosPromovidos)`, onde `topicosPromovidos` conta o tópico alvo (se estava `< 2`) somado aos pré-requisitos diretos que transicionaram de `< 2` para `2`, creditados em `xpGeral` e `materias[materiaAlvo].xp`.
  - **Reprovado (`< 75%`):**
    - Concede XP de consolação (`XP_base = 75` com `M_dificuldade` e `M_combo`), sem bônus de promoção, creditado em `xpGeral` e `materias[materiaAlvo].xp` (`notasEsperadas` mantém `nivel_dominio` e `ultima_revisao` inalterados).
    - O tópico alvo permanece bloqueado; não há limite diário de novas tentativas, mas cada tentativa gera seu próprio `sessionId`.

## 5. Cascata de Provedores de IA (`src/ai.ts`)
- **Reset diário persistido:** Antes de iniciar a cascata (e no `onload`), se `dataResetProvedores !== hoje`, define `esgotadoHoje = false` em todos os itens de `provedoresIA`, atualiza `dataResetProvedores = hoje` e persiste em `data.json` via `saveQueue` **antes** de realizar qualquer requisição HTTP.
- **Iteração:** Percorre `provedoresIA` na ordem configurada filtrando `ativo === true && !esgotadoHoje`. Pula provedores remotos com `apiKey` vazia ou `modelo`/`baseUrl` vazios.
- **Chamada HTTP (`requestUrl`):** Toda chamada via `requestUrl` deve definir `throw: false` para inspecionar `status`, `headers` e `json/text` diretamente sem que erros `4xx/5xx` lancem exceção não tipada antes da classificação.
- **Timeout Lógico, Lock & Cancelamento Lógico:**
  - Timeout lógico de `15_000 ms` por provedor via `Promise.race`.
  - A UI impõe um lock `inFlight` global (apenas 1 requisição de IA ativa por vez no plugin).
  - `requestEpoch` é global ao plugin: ao tocar em **Cancelar**, `requestEpoch` é incrementado, liberando a UI imediatamente e descartando qualquer resposta tardia (nem timeout nem cancelamento afirmam interrupção física do socket HTTP subjacente do `requestUrl`, mas garantem que respostas tardias nunca mutam o estado nem disparam próximos hops).
- **Contrato JSON & Parse Seguro:** Envia `response_format: { type: "json_object" }` quando suportado e instrui JSON puro no `system`. Extrai o objeto balanceando `{` e `}` (sem regex frágil), valida o schema específico da etapa (Kumon/Prova, Feynman Pergunta ou Feynman Correção) e faz no máximo `1` retry corretivo no mesmo provedor antes de avançar.
- **Classificação de Erros HTTP:** `401/403` e `404` exibem aviso e avançam sem marcar esgotado; `429` tenta `1x` se `Retry-After <= 5s`, marca `esgotadoHoje = true` apenas se houver indicação clara de cota diária esgotada e avança; `5xx`/timeout/falha de rede avançam imediatamente.
- *(v1.1.1)* **Montagem única e diagnóstico:**
  - `montarRequisicaoChat` é o ÚNICO ponto que monta URL, cabeçalhos e corpo — usado pelo *Testar Conexão* e por todas as gerações.
  - URL: remove espaços/invisíveis, barras duplicadas e finais; **nunca acrescenta `/v1`** (`…/v1beta/openai` ⇒ `…/v1beta/openai/chat/completions`); não duplica `/chat/completions` nem a versão (`/v1/v1`); no host `generativelanguage.googleapis.com` o caminho é sempre `/v1beta/openai`; completa caminhos vazios só de hosts conhecidos (Groq `/openai/v1`, OpenRouter `/api/v1`) e de servidores locais (`/v1`); preserva a query e descarta o `#fragmento`.
  - Chave: sem espaços/invisíveis/aspas e sem `Bearer ` colado. Modelo: sem invisíveis/aspas, hífens ASCII; no Gemini, minúsculo e sem `models/`. Os campos técnicos da UI desligam autocapitalização/autocorreção (Android).
  - Todo aviso de erro HTTP (`400`, `401/403`, `404`, `429`…) mostra status, **mensagem real da API** (formatos OpenAI, `[{"error":…}]` do Gemini, Ollama, OpenRouter `metadata.raw`, FastAPI, texto/HTML), uma dica, a **URL final sem segredos** (`?key=` mascarado) e o modelo enviado; o `400` "API key not valid" do Gemini é classificado como erro de chave. `ResultadoIA.detalhes` traz o motivo de cada provedor para o painel do desafio.
  - O *Testar Conexão* repete **uma** vez sem `max_tokens` se o provedor recusar esse parâmetro (a geração não o envia).
  - Parse JSON: candidatos estritos primeiro, depois os obtidos com reparo tolerante (vírgula sobrando, comentários, sempre fora de strings); blocos `<think>…</think>` e respostas duplamente codificadas são tratados; vence o primeiro candidato que passa no schema da etapa.
- **Configurações do Plugin:**
  - Permite ativar/desativar provedores (bloqueando ativação se `modelo` estiver vazio ou se `apiKey` estiver vazia em provedores remotos), editar URL/chave/modelo (com placeholders sugestivos, incluindo `http://localhost:11434/v1 ou http://<IP-do-PC>:11434/v1` no Ollama), reordenar prioridade (`↑ / ↓`) e adicionar novos provedores.
  - Botão **Testar Conexão** individual funciona mesmo com o provedor **desativado** (`ativo: false`), desde que `baseUrl`, `modelo` e (para remotos) `apiKey` estejam preenchidos. Envia uma requisição mínima para `/chat/completions` com `max_tokens: 1` e `messages: [{ role: "user", content: "hi" }]` (não usa `/models`); HTTP `200` exibe aviso de sucesso sem ativar o provedor automaticamente.

## 6. UI/UX Android e Estados Vazios (`src/view.ts` & `styles.css`)
- **Cockpit Principal:** Cabeçalho compacto com Nível Geral, barra de XP, Streak, Escudos e seletor de dia de folga; cartão da nota ativa (matéria, domínio, barra de HP colorida, botões de sessão e seletor de modo IA); Missões Diárias; Fila de Revisão ordenada por menor HP.
- **Estados Vazios Orientados a Ação:** Nota sem metadados exibe CTA **"Cadastrar Nota no Study RPG"**; nenhuma nota aberta exibe Missões Diárias + Fila de Revisão; sem IA ativa exibe CTA **"Configurar IA"** mantendo os botões manuais 100% funcionais offline.
- **Feedback visual:** Spinner com nome do provedor consultado, botão **Cancelar**, e toast de confirmação com `+X XP` ao concluir sessão.

## 7. Escopo das Fases e Critérios de Aceitação
- **Fase 1 (MVP — v1.0.0):** `src/types.ts`, `src/dates.ts`, `src/math.ts`, `src/ai.ts`, `src/storage.ts`, `src/modal.ts`, `src/view.ts`, `src/settings.ts`, `main.ts`, `styles.css` e `.github/workflows/release.yml`, cobrindo seções 1 a 6 (exceto §4.4).
- **Fase 2 (v1.1.0):** Implementação completa da seção `4.4` (Gerador de trilha por lista com reutilização de notas existentes e rejeição de slug vazio, Aba Mapa e Prova de Proficiência).
- **Arquitetura de Testes (`npm test`):**
  - `package.json` define `"test": "node -e \"const fs=require('fs'),esbuild=require('esbuild');fs.rmSync('.test-dist',{recursive:true,force:true});const files=fs.readdirSync('src').filter(f=>f.endsWith('.test.ts')).map(f=>'src/'+f);esbuild.buildSync({entryPoints:files,bundle:true,platform:'node',outdir:'.test-dist'});\" && node --test .test-dist"` (com `.test-dist/` no `.gitignore`).
  - `src/dates.ts` e `src/math.ts` são módulos puros testados diretamente.
  - `StorageAdapter` expõe explicitamente `loadData`, `saveData`, `readFile`, `writeFile`, `createFolder`, `fileExists` e `processFrontMatter`; `HttpClient` expõe `requestUrl` (com suporte a `throw: false`). Ambos recebem implementação real (delegando para a API do Obsidian) em `main.ts` e stubs em memória nos arquivos `src/*.test.ts` para rodar via `npm test` em Node 22 sem importar `obsidian`.
- **Checklist (`T1`–`T7`):** Build limpo sem imports Node; recuperação de JSON corrompido, falha de escrita parcial mantida pendente e reconciliação serializada de `notasEsperadas` + `snapshotGlobal`; fórmulas matemáticas exatas e destino de XP; missões pré-sessão; datas civis validadas (`1000..9999`, sem `NaN`) em UTC-3 e idempotência por `sessionId` + `ultima_sessao_id`; cascata de IA com reset persistido, `throw: false`, cancelamento lógico, teste `max_tokens: 1` e validação de schemas; alvos de toque `>= 44px`.
