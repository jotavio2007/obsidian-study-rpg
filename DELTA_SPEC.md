# DELTA_SPEC.md — Obsidian Study RPG (v1.1.1 → v1.2.0)
## Integração Integral e Determinística do Motor Pedagógico Tutor Kumon-Feynman

---

### 1. Arquitetura, Autoridade e Contrato Motor ↔ IA (Outbox Global Único)

O plugin incorpora integralmente a metodologia **Tutor Kumon-Feynman** separando estritamente três camadas:

1. **Motor Determinístico Local (`src/engine.ts` e submódulos):** Única autoridade responsável por transições de fase, contagem de tentativas, limites (*caps*), substituição de itens, metas de aprovação, atualização de `Mecânica`/`Conceito`, cálculo de XP/HP/Domínio, gatilhos de módulo e regras de idempotência.
   * **Contrato Motor ↔ IA (`dispatch / effects`):** `src/engine.ts` e seus submódulos devem ser **100% puros** e **nunca** importar `src/ai.ts` nem APIs do Obsidian. Assinatura única:
     `dispatch(state, moduloState, outbox, globalCtx, action, deps?: { nowIso?: string; generateId?: () => string }) => EngineResult`
     onde:
     `EngineResult = { stateChanged: boolean; nextState: KumonFeynmanSaveState; nextModuloState?: ModuloProgressState; nextOutbox: PendingEffect[]; nextRecompensasAplicadasIds: string[]; effects: EngineEffect[] }`.
2. **Orquestrador Durável (`src/controller.ts`), Fila Serial e Outbox Único:**
   * **Serialização de Mutações:** Todas as chamadas `dispatch → persistência → atualização em memória` passam por uma fila serial (`mutationQueue`/mutex) no `controller.ts` para eliminar corridas entre leituras e gravações (ex.: *double-tap* em tablet).
   * **Autoridade Única da Outbox:** A `outbox` persistida em `data.json` é a **única** fonte de autoridade para executar efeitos externos. O array `effects` emitido pelo motor contém apenas comandos declarativos (`PERSISTIR_ESTADO`, `PROCESSAR_OUTBOX`, `EXIBIR_ERRO_TECNICO`) — **nunca** uma cópia executável duplicada de `PendingEffect`.
   * **Fluxo de Execução:** Sempre que `stateChanged === true`, `effects[0]` **deve** ser `{ tipo: "PERSISTIR_ESTADO" }`, seguido de `{ tipo: "PROCESSAR_OUTBOX" }` sempre que houver ao menos um item em `nextOutbox` com `status === "PENDENTE"`. O controller: (1) grava o snapshot atômico de `data.json`, (2) somente após confirmar a gravação, consulta `outbox` e executa cada `PendingEffect` com `status === "PENDENTE"` por `effectId`.
   * **Atomicidade Delimitada e Escrita Monotônica:** A atomicidade de `PERSISTIR_ESTADO` aplica-se exclusivamente ao snapshot completo de `data.json` (`kumonFeynman`, `moduloProgress`, `outbox`, `recompensasAplicadasIds`). Atualizações em frontmatter são efeitos externos separados: o `PendingEffect` permanece `PENDENTE` até a confirmação da escrita. Para `srpg_dominio`, a escrita no frontmatter deve ser **monotônica**: `srpg_dominio = Math.max(dominioAtualNoFrontmatter, valorFinal)`.
   * **Falha de `PERSISTIR_ESTADO` (Política Desacoplada):** Erros de storage **não** transitam pelo motor. Se `PERSISTIR_ESTADO` falhar, `controller.ts` aborta imediatamente o processamento da `outbox`, **não** chama IA, bloqueia novas mutações em memória e exibe erro técnico com ação `RETENTAR` (sem gravar contador no disco que falhou). Nenhuma action é despachada até o retry ter sucesso.
   * **Falha de Efeito Externo (`REDE` | `SCHEMA` | `TIMEOUT`):** Quando `ai.ts` ou `notas.ts` falha (após os `2` reparos de schema), `controller.ts` despacha `{ tipo: "EFEITO_FALHOU", effectId, motivo, mensagem }`. O motor **não** consome tentativa pedagógica nem avança fase/slot, incrementa `tentativasTecnicas` naquele `PendingEffect` específico e emite `EXIBIR_ERRO_TECNICO` (`acaoPrimaria: "RETENTAR"`, `effectId`). Ao atingir `3` falhas consecutivas no mesmo `effectId`, o efeito permanece com `status = "FALHOU"` e fica bloqueado para execução automática. O usuário pode acionar `RETENTAR_EFEITO` (que retorna o efeito a `status = "PENDENTE"` preservando `effectId` e `tentativasTecnicas`) ou deixá-lo bloqueado. Falhas técnicas nunca alteram `faseAtual` nem marcam Reteste pedagógico (ver §6.1).
   * **Retomada após Reload e Feature Flag `v1`:** Ao carregar o plugin, `controller.ts` varre `outbox` e reexecuta qualquer efeito com `status === "PENDENTE"` (inclusive efeitos `v2` pendentes caso o usuário tenha alternado a UI para `srpg_motor: "v1"`). Efeitos com `status === "FALHOU"` não são reexecutados automaticamente após reload.
3. **Camada Probabilística de IA (`src/ai.ts`):** Gera conteúdo e avaliações semânticas em JSON estrito validado por *schema* em runtime. **Nenhuma resposta do LLM altera diretamente o estado persistido.**

---

### 2. Máquina de Estados Unificada e Tipos Fechados (`src/types.ts`)

#### 2.1. Diagrama de Transições (Sessão da Nota vs. Gate do Módulo)
```text
=== SESSÃO DA NOTA (FaseSessao em KumonFeynmanSaveState) ===
[DIAGNOSTICO] (1ª sessão da nota; falhas técnicas nunca alteram estado pedagógico)
      │
      ▼
[PONTE_INTUITIVA] ───────► Analogia + limites da regra + 1 micro-checagem (cap: 2 tentativas)
      │
      ├──► (Se pontoFacil === "N2") ──► transita direto para N2 ──┐
      ▼                                                            ▼
[N1] (3 slots | meta: 3/3) ─────────────────────────────────► [N2] (Pré-Execução 1 linha + 5 slots | meta: 4/5)
                                                                   │
                                                                   ▼
                                                              [N3] (Pré-Execução 3 linhas + 5 slots c/ FRONTEIRA | meta: 4/5 + Fronteira)
                                                                   │
                                                                   ▼
                                                              [FEYNMAN] (3 perguntas causais fixas | cap: 2 tentativas/pergunta)
                                                                   │
      ┌────────────────────────────────────────────────────────────┴────────────────────────────────────────────────────────────┐
      ▼ (Se mecanica !== "OK" || conceito !== "OK")                                                                             ▼ (Exige mecanica === "OK" && conceito === "OK")
[AGUARDANDO_RETESTE] (0% ou 50% HP; +0 Domínio; NÃO conta para Gate)                                                      [CONCLUIDO] (+1 Domínio; 100% HP; incrementa Gate)

=== GATE DO MÓDULO (FaseGateModulo em ModuloProgressState — disparado quando blocosConcluidosDesdeUltimoGate === 3) ===
[INATIVO] ──(3 blocos CONCLUIDO)──► [MODULO_CACA_ERRO] (cap: 2) ──► [MODULO_SIMULADO] (5 questões, meta 4/5, cap: 2)
                                                                          │
                                           ┌──────────────────────────────┴──────────────────────────────┐
                                           ▼ (cacaErroAprovado && simuladoAprovado)                      ▼ (Falha no Gate)
                                      [APROVADO] (+50 XP; zera contador)                            [REPROVADO] (Marca Reteste; zera na 2ª falha)
                                           │                                                             │
                                           └──────────────────► (Volta a [INATIVO] no próximo INICIAR_BLOCO) ◄───┘
```

#### 2.2. Interfaces e Uniões Discriminadas (`src/types.ts`)
```typescript
export type StatusValidacao = "Pendente" | "OK" | "Reteste";
export type ModoPedagogico = "EXATAS_PROCEDURAL" | "TEXTO_DENSO_INTERPRETACAO" | "MANUAL_OFFLINE";
export type MotivoReteste = "PRE_EXECUCAO" | "MECANICA" | "FRONTEIRA" | "CONCEITO" | "INTERCALADO_ORIGEM" | "GATE_MODULO";

export type FaseSessao =
  | "DIAGNOSTICO"
  | "PONTE_INTUITIVA"
  | "N1"
  | "N2"
  | "N3"
  | "FEYNMAN"
  | "AGUARDANDO_RETESTE"
  | "CONCLUIDO";

export type FaseGateModulo =
  | "INATIVO"
  | "MODULO_CACA_ERRO"
  | "MODULO_SIMULADO"
  | "APROVADO"
  | "REPROVADO";

export type StatusResolucaoItem =
  | "PENDENTE"
  | "INDEPENDENTE"          // Pontua (1)
  | "APOS_DICA"             // Não pontua (0), avança slot
  | "APOS_EXEMPLO"          // Não pontua (0), avança slot
  | "APOS_COCONSTRUCAO"     // Não pontua (0), dispara substituto no slot
  | "SUBSTITUTO_OK"         // Substituto resolvido sem dicas: pontua (1)
  | "SUBSTITUTO_APOS_AJUDA" // Substituto resolvido após dica/exemplo: não pontua (0), avança slot
  | "ESGOTADO_RETESTE";     // Substituto falhou 3x: não pontua (0), avança slot

export interface CandidataIntercalacao {
  notaPath: string;
  retesteAtivo: boolean;
  ultimaAtualizacao?: string;
}

export type RecompensaPayload =
  | { campo: "srpg_dominio"; notaPath: string; valorFinal: number }
  | { campo: "xp"; xpDelta: number }
  | { campo: "hpPercentual"; hpAlvoPercentual: 0 | 50 | 100 };

export type FrontmatterUpdatePayload = {
  notaPath: string;
  srpg_dominio?: number;
  srpg_mecanica?: StatusValidacao;
  srpg_conceito?: StatusValidacao;
  srpg_bloco?: number;
};

export type ChamadaIAPayload =
  | { operacao: "gerarDiagnostico"; sessionId: string; args: { notaPath: string; textoNota: string } }
  | { operacao: "avaliarDiagnostico"; sessionId: string; args: { notaPath: string; textoNota: string; questoes: QuestaoDiagnostico[]; respostas: [string, string] } }
  | { operacao: "gerarPonteIntuitiva"; sessionId: string; args: { notaPath: string; textoNota: string; modo: ModoPedagogico } }
  | { operacao: "gerarBateria"; sessionId: string; args: { notaPath: string; nivel: 1 | 2 | 3; textoNota: string; slotsIntercalados: Array<{ slotIndex: number; notaOrigemPath: string }>; incluirFronteira: boolean; modo: ModoPedagogico } }
  | { operacao: "avaliarPreExecucao"; sessionId: string; args: { notaPath: string; nivel: 2 | 3; texto: string; textoNota: string } }
  | { operacao: "avaliarRespostaItem"; sessionId: string; args: { notaPath: string; slotIndex: number; item: ItemBateria; resposta: string; textoNota: string } }
  | { operacao: "gerarItemSubstituto"; sessionId: string; args: { notaPath: string; slotIndex: number; itemOriginal: HistoricoItemOriginal; textoNota: string } }
  | { operacao: "avaliarFeynman"; sessionId: string; args: { notaPath: string; indice: 1 | 2 | 3; pergunta: string; resposta: string; textoNota: string } }
  | { operacao: "gerarVariacaoFeynman"; sessionId: string; args: { notaPath: string; indice: 1 | 2 | 3; perguntaOriginal: string; textoNota: string } }
  | { operacao: "gerarGateModulo"; gateCycleId: string; args: { materiaModulo: string; notasModulo: Array<{ path: string; texto: string }>; hashesExcluidos: string[]; permitirReutilizacao?: boolean } }
  | { operacao: "avaliarCacaErro"; gateCycleId: string; args: { materiaModulo: string; textoComErro: string; explicacaoGabarito: string; resposta: string } }
  | { operacao: "avaliarSimuladoModulo"; gateCycleId: string; args: { materiaModulo: string; questoes: Array<{ enunciado: string; notaOrigemPath: string; gabaritoInterno: string }>; respostas: string[] } };

export type PendingEffect =
  | {
      effectId: string;
      scope: `SESSION:${string}` | `MODULE:${string}` | "GLOBAL";
      tipo: "CHAMAR_IA";
      payload: ChamadaIAPayload;
      status: "PENDENTE" | "CONCLUIDO" | "FALHOU";
      tentativasTecnicas: number; // Cap: 3
    }
  | {
      effectId: string;
      scope: `SESSION:${string}` | `MODULE:${string}` | "GLOBAL";
      tipo: "ATUALIZAR_FRONTMATTER";
      payload: FrontmatterUpdatePayload;
      status: "PENDENTE" | "CONCLUIDO" | "FALHOU";
      tentativasTecnicas: number; // Cap: 3
    }
  | {
      effectId: string;
      scope: `SESSION:${string}` | `MODULE:${string}` | "GLOBAL";
      tipo: "APLICAR_RECOMPENSA";
      payload: RecompensaPayload;
      status: "PENDENTE" | "CONCLUIDO" | "FALHOU";
      tentativasTecnicas: number; // Cap: 3
      recompensaChave: string;
    };

export type EngineEffect =
  | { tipo: "PERSISTIR_ESTADO" }
  | { tipo: "PROCESSAR_OUTBOX" }
  | { tipo: "EXIBIR_ERRO_TECNICO"; mensagem: string; acaoPrimaria: "RETENTAR"; effectId?: string };

export interface EngineContext {
  recompensasAplicadasIds: string[];
}

export type EngineAction =
  | { tipo: "INICIAR_BLOCO"; notaPath: string; materiaModulo: string; blocoNumero: number; dominioFrontmatter: number; modoForcado?: ModoPedagogico; textoNota: string; candidatasIntercalacao: CandidataIntercalacao[] }
  | { tipo: "DIAGNOSTICO_GERADO"; effectId: string; sessionId: string; questoes: [QuestaoDiagnostico, QuestaoDiagnostico] }
  | { tipo: "SUBMETER_DIAGNOSTICO"; respostas: [string, string] }
  | { tipo: "RESULTADO_DIAGNOSTICO"; effectId: string; sessionId: string; avaliacoes: [boolean, boolean] }
  | { tipo: "PONTE_GERADA"; effectId: string; sessionId: string; ponte: PonteIntuitivaState }
  | { tipo: "SUBMETER_MICROCHECK_PONTE"; indiceEscolhido: 0 | 1 | 2 }
  | { tipo: "CONCLUIR_PONTE"; candidatasIntercalacao: CandidataIntercalacao[] }
  | { tipo: "SUBMETER_PRE_EXECUCAO"; nivel: 2 | 3; texto: string }
  | { tipo: "RESULTADO_PRE_EXECUCAO"; effectId: string; sessionId: string; nivel: 2 | 3; aprovada: boolean; feedback: string; exemploModelo: string }
  | { tipo: "PEDIR_DICA_SLOT" }
  | { tipo: "SUBMETER_RESPOSTA_ITEM"; resposta: string }
  | { tipo: "RESULTADO_AVALIACAO_ITEM"; effectId: string; sessionId: string; slotIndex: number; correta: boolean; feedback: string; microDica?: string; exemploParalelo?: string; coConstrucaoPassos?: string[]; lacuna?: string }
  | { tipo: "ITEM_SUBSTITUTO_GERADO"; effectId: string; sessionId: string; slotIndex: number; enunciado: string; gabaritoInterno: string }
  | { tipo: "SUBMETER_FEYNMAN"; indice: 1 | 2 | 3; resposta: string }
  | { tipo: "RESULTADO_FEYNMAN"; effectId: string; sessionId: string; indice: 1 | 2 | 3; aprovado: boolean; notaCausal: number; lacunaDetectada: string; feedbackTutor: string; respostaModelo: string }
  | { tipo: "INICIAR_RECUPERACAO"; candidatasIntercalacao: CandidataIntercalacao[] }
  | { tipo: "VARIACAO_FEYNMAN_GERADA"; effectId: string; sessionId: string; indice: 1 | 2 | 3; perguntaVariacao: string; respostaModelo: string }
  | { tipo: "GATE_GERADO"; effectId: string; gateCycleId: string; cacaErro: { textoComErro: string; explicacaoGabarito: string }; simulado: Array<{ enunciado: string; notaOrigemPath: string; gabaritoInterno: string }> }
  | { tipo: "SUBMETER_CACA_ERRO"; resposta: string }
  | { tipo: "RESULTADO_CACA_ERRO"; effectId: string; gateCycleId: string; identificouErro: boolean; explicouCausa: boolean; apresentouCorrecao: boolean; feedback: string }
  | { tipo: "SUBMETER_SIMULADO_MODULO"; respostas: string[] }
  | { tipo: "RESULTADO_SIMULADO_MODULO"; effectId: string; gateCycleId: string; resultadosSimulado: Array<{ indice: number; correta: boolean; notaOrigemPath: string; explicacao: string }> }
  | { tipo: "AVALIAR_PROVA_PROFICIENCIA"; effectId: string; proficiencySessionId: string; notasElegiveis: Array<{ notaPath: string; dominioAtual: number }>; distribuicao: Array<{ questaoIndex: number; notaPath: string }>; resultados: Array<{ questaoIndex: number; notaOrigemPath: string; correta: boolean }> }
  | { tipo: "RETENTAR_EFEITO"; effectId: string }
  | { tipo: "EFEITO_CONCLUIDO"; effectId: string }
  | { tipo: "EFEITO_FALHOU"; effectId: string; motivo: "REDE" | "SCHEMA" | "TIMEOUT"; mensagem: string };

export interface QuestaoDiagnostico {
  id: string;
  nivel: 1 | 2;
  enunciado: string;
  gabaritoInterno: string;
  respostaUsuario?: string;
  correta?: boolean;
}

export interface PonteIntuitivaState {
  analogia: string;
  limitesRegra: string;
  microCheck: {
    pergunta: string;
    opcoes: [string, string, string];
    indiceCorreto: 0 | 1 | 2;
    explicacao: string;
  };
  tentativas: number; // Cap: 2
  concluida: boolean;
  feedbackAtual: string;
}

export interface PreExecucaoRegistro {
  texto: string;
  aprovada: boolean;
  tentativas: number; // Cap: 2
  feedback: string;
}

export interface HistoricoItemOriginal {
  id: string;
  enunciado: string;
  tentativas: number;
  historicoDicas: string[];
  exemploParalelo?: string;
  coConstrucaoPassos?: string[];
  motivoSubstituicao: "3_FALHAS_MECANICA";
}

export interface ItemBateria {
  slotIndex: number; // Posição fixa: 0..2 no N1; 0..4 no N2/N3
  id: string;
  enunciado: string;
  origem: "ATUAL" | "INTERCALADO" | "FRONTEIRA";
  notaOrigemPath: string;
  tentativas: number; // Cap: 3 no original; +3 no substituto (cap: 1 substituto/slot)
  statusResolucao: StatusResolucaoItem;
  ehSubstituto: boolean;
  historicoSubstituicoes: HistoricoItemOriginal[];
  historicoDicas: string[];
  exemploParalelo?: string;
  coConstrucaoPassos?: string[];
}

export interface PerguntaFeynmanState {
  indice: 1 | 2 | 3;
  pergunta: string;
  tentativas: number; // Cap: 2 (resetado para 0 na Recuperação Direcionada)
  aprovado: boolean;
  respostaModelo?: string;
  respostaModeloExibida: boolean;
  feedbackAtual: string;
}

export interface KumonFeynmanSaveState {
  sessionId: string; // generateId() na criação; regenerado apenas ao iniciar nova sessão após CONCLUIDO
  notaPath: string;
  materiaModulo: string;
  blocoNumero: number;
  dominioAtual: number; // 0..5; sincronizado via Math.max(dominioFrontmatter, dominioSalvo) e atualizado determinísticamente pelo motor
  modo: ModoPedagogico;
  faseAtual: FaseSessao;
  pontoFacil: "N1" | "N2"; // Definido em RESULTADO_DIAGNOSTICO (ou default "N1") e imutável após CONCLUIR_PONTE
  mecanica: StatusValidacao;
  conceito: StatusValidacao;
  retesteMotivos: MotivoReteste[];
  ciclosRecuperacao: number; // Incrementado a cada início explícito de Recuperação Direcionada (sem cap)
  bateriasExecutadas: { N1: number; N2: number; N3: number }; // Cap: 2 por nível
  preExecucao: {
    n2?: PreExecucaoRegistro;
    n3?: PreExecucaoRegistro;
  };
  diagnosticoQuestoes: QuestaoDiagnostico[];
  ponte: PonteIntuitivaState | null;
  bateriaAtual: ItemBateria[] | null;
  indiceSlotAtual: number;
  feynmanPerguntas: PerguntaFeynmanState[];
  lacunasDetectadas: string[];
  ultimaAtualizacao: string; // ISO 8601
}

export interface ModuloProgressState {
  materiaModulo: string;
  faseGate: FaseGateModulo;
  blocosConcluidosDesdeUltimoGate: number; // Incrementa SOMENTE em CONCLUIDO; dispara Gate ao atingir 3
  gateCycleId: string; // Gerado via generateId() quando contador atinge 3; preservado até o próximo ciclo que atingir 3
  cacaErroAprovado: boolean;
  tentativasCacaErro: number; // Cap: 2
  tentativasGateSimulado: number; // Cap: 2
  notasDosBlocos: string[];
  hashesQuestoesUsadas: string[]; // FNV-1a 32-bit de "${notaOrigemPath}:${enunciadoNormalizado}" (cap FIFO: 2000; evict do mais antigo ao exceder)
}
```

---

### 3. Regras Pedagógicas e Caps Determinísticos (`src/engine.ts`)

#### 3.1. Tabela Oficial de Limites (*Caps*) — Zero Loops Infinitos
| Etapa / Loop | Cap Máximo | Comportamento Exato ao Atingir o Cap |
| :--- | :--- | :--- |
| **Calibração Diagnóstica** | 2 questões (1 tentativa pedagógica cada) | Falha técnica (`EFEITO_FALHOU`) **não** consome tentativa. `2/2` fixa `pontoFacil = "N2"`; `<= 1/2` fixa `pontoFacil = "N1"`. Avança para `PONTE_INTUITIVA`. |
| **Transição Ponte → N2** | Direta se `pontoFacil === "N2"` | `CONCLUIR_PONTE` torna `pontoFacil` imutável e salta diretamente para `FaseSessao.N2` sem entrar em `N1` (`bateriasExecutadas.N1 = 0`, `mecanica = "Pendente"`). |
| **Micro-checagem da Ponte** | 2 tentativas | Na 2ª falha, exibe explicação objetiva, registra lacuna em `lacunasDetectadas` e libera `pontoFacil` (`N1` ou `N2`). |
| **Protocolo Pré-Execução (N2/N3)** | 2 tentativas | Na 2ª rejeição, exibe exemplo-modelo, marca `aprovada = true`, define `mecanica = "Reteste"` (`MotivoReteste: "PRE_EXECUCAO"`) e libera a bateria. **A aprovação na bateria (`3/3` no N1, `4/5` + Fronteira no N2/N3) promove `mecanica = "OK"` e limpa `"PRE_EXECUCAO"` de `retesteMotivos`, independentemente de o Pré-Execução ter sido auto-aprovado por cap.** |
| **Escalonamento por Slot (Original)** | 3 falhas | 1ª falha: micro-dica; 2ª falha: exemplo paralelo; 3ª falha: co-construção (`APOS_COCONSTRUCAO`), salva item original em `historicoSubstituicoes`, marca `mecanica = "Reteste"` e gera **1 item substituto** na mesma posição (`slotIndex`). |
| **Item Substituto no Slot** | 1 substituto/slot (3 falhas) | Admite o mesmo escalonamento. Resolvido sem dicas → `SUBSTITUTO_OK` (pontua `1`); resolvido após dica/exemplo → `SUBSTITUTO_APOS_AJUDA` (pontua `0`, avança); falhar 3x → `ESGOTADO_RETESTE` (pontua `0`, avança). |
| **Reforço de Bateria Reprovada** | 2 baterias/nível (`bateriasExecutadas[nivel]`) | Se a 1ª bateria não atingir a meta (`3/3` ou `4/5` + Fronteira), gera 1 bateria de reforço no mesmo nível. Se a 2ª falhar, encerra o ciclo atual em `AGUARDANDO_RETESTE`. |
| **Fechamento Feynman** | 2 tentativas/pergunta | Na 2ª falha, exibe `respostaModelo`, marca `conceito = "Reteste"` (`MotivoReteste: "CONCEITO"`) e avança para a próxima pergunta. |
| **Gate: Caça-Erro** | 2 tentativas (`tentativasCacaErro`) | Motor calcula `cacaErroAprovado = identificouErro && explicouCausa && apresentouCorrecao`. Se falhar 2x, mantém `cacaErroAprovado = false`, marca notas envolvidas com `GATE_MODULO` e avança para `MODULO_SIMULADO`. |
| **Gate: Simulado de Módulo** | 2 tentativas (`tentativasGateSimulado`) | Condição global: `gateAprovado = cacaErroAprovado && (acertosSimulado >= 4)`. Na 1ª falha do Simulado, marca notas culpadas como `Reteste` (`GATE_MODULO`) e permite 1 repetição. Na 2ª falha (ou se Simulado passar com `cacaErroAprovado === false`), define `faseGate = "REPROVADO"`, zera `blocosConcluidosDesdeUltimoGate = 0` de forma idempotente (via `gateCycleId`), concede **0** `XP_BONUS_MODULO` e libera avanço mantendo notas em `Reteste`. |

#### 3.2. Contagem de Pontos nas Baterias, Problema de Fronteira e Hashing
* **Posições Fixas:** `N1` possui `3` slots (`0..2`); `N2` e `N3` possuem `5` slots (`0..4`).
* **Regra de Pontuação ("Acerto após dica conta como erro"):** Um slot pontua `1` para a meta (`3/3` no N1; `4/5` no N2/N3) **exclusivamente** se `statusResolucao === "INDEPENDENTE"` ou `statusResolucao === "SUBSTITUTO_OK"`. Todos os demais estados contam `0` pontos.
* **Problema de Fronteira (`N3`, slot `4`):** Obrigatório em todo `N3`. Para aprovar `N3`, o aluno deve obter `>= 4/5` **E** o slot `4` (`origem: "FRONTEIRA"`) deve estar como `"INDEPENDENTE"` ou `"SUBSTITUTO_OK"`.
* **Algoritmo Hash Padrão (FNV-1a 32-bit):** Todas as referências a hash usam **FNV-1a 32-bit** (`offset basis = 0x811c9dc5`, `prime = 0x01000193`, `>>> 0`). A normalização de enunciado segue: `lowercase → trim → colapso de whitespace (\s+ → " ") → remoção de pontuação Unicode (\p{P})`.
* **Intercalação Determinística (`blocoNumero >= 2`):**
  * `controller.ts` constrói `candidatasIntercalacao` filtrando notas existentes/acessíveis do módulo; notas sem data válida recebem `ultimaAtualizacao = ""` antes do desempate.
  * No `N2` e `N3`, se houver `1` candidata elegível, o slot `0` é `INTERCALADO`; se houver `>= 2` candidatas, os slots `0` e `1` são `INTERCALADO`.
  * **Seleção:** Ordenar `candidatasIntercalacao` priorizando: (1) `retesteAtivo === true`, (2) `ultimaAtualizacao` mais antiga (com `""` após datas ISO válidas), (3) desempate por FNV-1a 32-bit de `${notaPath}:${blocoNumero}`.
  * **Contaminação de erro:** Falha 3x em slot `INTERCALADO` marca `mecanica = "Reteste"` na nota atual e na `notaOrigemPath` (`MotivoReteste: "INTERCALADO_ORIGEM"`). Quando `notaOrigemPath !== state.notaPath`, o motor enfileira **dois** efeitos `ATUALIZAR_FRONTMATTER` na `outbox` (nota atual primeiro, depois `notaOrigemPath`).

#### 3.3. Protocolo Pré-Execução e 3 Perguntas Feynman Fixas
* **Pré-Execução `N2` (1 linha):** Exige `[Ferramenta/Regra escolhida + Condição principal de validade]`.
* **Pré-Execução `N3` (até 3 linhas):** Exige `(1) O que se pede`, `(2) Princípio/mecanismo governante`, `(3) Hipóteses de validade e caso de borda`.
* **3 Perguntas Feynman (Fixas):**
  1. *"Por que este método, estrutura ou regra funciona aqui e não outro parecido?"*
  2. *"Quando este método ou regra falha, deixa de valer ou encontra uma exceção?"*
  3. *"Como este conceito se conecta mecanicamente a um bloco anterior ou pré-requisito?"*

#### 3.4. Fluxo de Saída de `AGUARDANDO_RETESTE` (Recuperação Direcionada Sequencial)
Ao abrir uma nota em `faseAtual === "AGUARDANDO_RETESTE"`, o modal exibe o resumo das lacunas e exige ação explícita do usuário (`INICIAR_RECUPERACAO`, incrementando `ciclosRecuperacao += 1` sem teto fixo, mas nunca iniciando automaticamente em loop se falhar novamente). `pontoFacil` é ignorado na recuperação:
* **Recuperação Mecânica (`mecanica === "Reteste"`):** `preExecucao.n3` **não** é resetado (o aluno já demonstrou preparação; a recuperação retesta execução). Zera `bateriasExecutadas.N3 = 0` e executa a bateria `N3`. Ao aprovar, promove `mecanica = "OK"`. Se reprovar após 2 baterias, encerra o ciclo atual novamente em `AGUARDANDO_RETESTE`.
* **Recuperação Feynman (`conceito === "Reteste"`):** Para cada `perguntaFeynman[i]` com `aprovado === false`, o motor zera `tentativas = 0`, limpa `respostaModeloExibida = false` e enfileira `CHAMAR_IA: gerarVariacaoFeynman` para substituir `pergunta` e `respostaModelo` por uma variação equivalente. Ao aprovar todas, promove `conceito = "OK"`.
* **Condição Estrita de Conclusão e Sequenciamento Explícito:** A transição para `FaseSessao.CONCLUIDO` ocorre **somente** quando `mecanica === "OK" && conceito === "OK"`. Se ambos os pilares estavam em `"Reteste"` (`mecanica === "Reteste" && conceito === "Reteste"`), a recuperação é **sequencial com clique explícito**: primeiro executa a recuperação mecânica (`N3`); ao aprovar, promove `mecanica = "OK"`, mantém `faseAtual = "AGUARDANDO_RETESTE"` e exibe novo botão `INICIAR_RECUPERACAO` para o pilar Feynman (nunca inicia automaticamente o segundo pilar). Se apenas `1` pilar estava em `"Reteste"`, um único clique resolve tudo.

#### 3.5. Matemática de XP, HP, Domínio, Gate e Prova de Proficiência
* **Recompensas de Sessão (Guarda Anti-Duplicação em Voo + Poda Incondicional):**
  * Uma recompensa é considerada **já aplicada ou em voo** se sua chave constar em `globalCtx.recompensasAplicadasIds` **OU** em qualquer `PendingEffect` na `outbox` com `status ∈ {"PENDENTE", "CONCLUIDO"}`. O motor nunca enfileira efeito duplicado se a chave estiver em qualquer um dos dois conjuntos.
  * Ao receber `EFEITO_CONCLUIDO`, o motor **sempre remove o `PendingEffect` correspondente de `nextOutbox` (poda incondicional)**. Adicionalmente, se o `PendingEffect` possuir `recompensaChave`, o motor adiciona essa chave a `nextRecompensasAplicadasIds`.
  * **XP por Slot:** `10 XP` por slot com pontuação `1`, chave `${sessionId}:XP_SLOT:${nivel}:${slotIndex}`, payload `{ campo: "xp", xpDelta: 10 }`.
  * **Cálculo Determinístico de Domínio (`CONCLUIDO`, `mecanica === "OK" && conceito === "OK"`):** O motor computa `proximoDominio = Math.min(5, state.dominioAtual + 1)` e atualiza `nextState.dominioAtual = proximoDominio`. Se `state.dominioAtual < 5`, enfileira `APLICAR_RECOMPENSA` com payload `{ campo: "srpg_dominio", notaPath: state.notaPath, valorFinal: proximoDominio }` e chave `${sessionId}:DOMINIO`; se `state.dominioAtual === 5`, inclui `${sessionId}:DOMINIO` diretamente em `nextRecompensasAplicadasIds` sem enfileirar escrita externa. Também enfileira `${sessionId}:XP_BONUS` (`{ campo: "xp", xpDelta: 30 }`), `${sessionId}:HP_100` (`{ campo: "hpPercentual", hpAlvoPercentual: 100 }`) e incrementa `blocosConcluidosDesdeUltimoGate += 1`.
  * **Transição `CONCLUIDO` → Gate de Módulo:** Quando `blocosConcluidosDesdeUltimoGate` atinge `3`, `nextState.faseAtual` permanece `"CONCLUIDO"`, `nextModuloState.faseGate` muda para `"MODULO_CACA_ERRO"`, gera `gateCycleId = generateId()` e enfileira `CHAMAR_IA: gerarGateModulo` na `outbox` (`scope: "MODULE:${materiaModulo}"`).
  * **Parcial (`AGUARDANDO_RETESTE`):** Não incrementa `blocosConcluidosDesdeUltimoGate`. Se `1` pilar `"OK"`, enfileira `${sessionId}:HP_50:ciclo_${ciclosRecuperacao}` (`{ campo: "hpPercentual", hpAlvoPercentual: 50 }`); se ambos `"Reteste"`, `0%` HP.
* **Gate de Módulo (Ciclo de Vida e Política de Conteúdo):**
  * Aprovação (`cacaErroAprovado && simuladoAprovado`): define `faseGate = "APROVADO"`, zera `blocosConcluidosDesdeUltimoGate = 0`, enfileira `${gateCycleId}:MODULE_GATE_SUCCESS` (`{ campo: "xp", xpDelta: 50 }`). `gateCycleId` permanece preservado até ser substituído no próximo ciclo que atingir `3`.
  * **Retorno a `INATIVO`:** Se `INICIAR_BLOCO` ocorrer no módulo quando `faseGate ∈ {"APROVADO", "REPROVADO"}`, o motor define `faseGate = "INATIVO"` antes de iniciar o novo bloco; se `faseGate` já estiver em andamento (`"MODULO_CACA_ERRO"` ou `"MODULO_SIMULADO"`), o Gate em andamento não é descartado.
  * **Política de Hashes:** `hashesQuestoesUsadas` (cap FIFO `2000`, removendo o hash mais antigo quando exceder) impede repetição dentro do ciclo. Se após `1` tentativa alternativa não houver `5` questões inéditas, o motor sinaliza `permitirReutilizacao: true` para reutilizar questões antigas (FIFO) sem bloquear o módulo.
* **Definição Formal de "Reteste Ativo":** `srpg_mecanica === "Reteste" || srpg_conceito === "Reteste"` no frontmatter **OU** `KumonFeynmanSaveState.faseAtual === "AGUARDANDO_RETESTE"`. Exclui a nota da Prova de Proficiência.
* **Prova de Proficiência (`computeProficiencyDistribution` + `AVALIAR_PROVA_PROFICIENCIA`):**
  * `computeProficiencyDistribution` recebe `notasElegiveis` já filtradas pelo `controller.ts` (`srpg_dominio >= 1 && !retesteAtivo`). Assinatura pura exportada por `src/engine.ts`:
    `computeProficiencyDistribution(notasElegiveis: Array<{ notaPath: string; dominioAtual: number }>, proficiencySessionId: string) => { disponivel: false; motivo: "SEM_NOTAS_ELEGIVEIS" } | { disponivel: true; distribuicao: Array<{ questaoIndex: number; notaPath: string }> }`.
  * Se `notasElegiveis.length === 0`, retorna `{ disponivel: false, motivo: "SEM_NOTAS_ELEGIVEIS" }`, sem gerar questões nem aplicar promoção/penalidade.
  * Se `notasElegiveis.length >= 1`, ordena as até `5` primeiras notas por FNV-1a 32-bit de `${notaPath}:${proficiencySessionId}` e distribui exatamente `5` questões totais em *round-robin* (`questao[i] → nota[i % numNotas]`).
  * **Promoção (`AVALIAR_PROVA_PROFICIENCIA`):** O controller valida que existem exatamente `5` resultados correspondentes às questões distribuídas. O motor calcula o placar global (`acertos >= 4`): dentro de uma prova `>= 4/5`, **cada nota avaliada** (`>= 1` questão atribuída) que obtiver `100%` de acerto em suas questões sobe **`+1` nível de Domínio** (`valorFinal = Math.min(5, dominioAtual + 1)`, máximo `+1` por nota por prova), enfileirando `APLICAR_RECOMPENSA` monotônico com chave idempotente `${proficiencySessionId}:PROFICIENCIA:${notaPath}`. Notas com erro mantêm o domínio e recebem `mecanica = "Reteste"` via `ATUALIZAR_FRONTMATTER`. Resultados atrasados ou com chaves já registradas são ignorados.

#### 3.6. Modo Denso / Interpretação e Verificação de Imagens
* **Detecção Determinística de `TEXTO_DENSO_INTERPRETACAO`:** Ativado manualmente no modal **OU** detectado automaticamente uma única vez na entrada de `PONTE_INTUITIVA` se: `(a) contagem de palavras >= 400` **E** `(b) zero ocorrências de $, \frac, \ce{, \sum, \int, \begin{ e < 3 blocos de código ``` `. Persistido em `KumonFeynmanSaveState.modo`.
* **Verificação de Imagens:** Resolver cada embed via `app.metadataCache.getFirstLinkpathDest(linkpath, notaPath)` e confirmar existência via `app.vault.getAbstractFileByPath(dest.path) instanceof TFile`. Se não resolver ou se o provedor não suportar visão, inserir `[SEM_LEITURA_VISUAL]` e proibir comentários visuais.

---

### 4. Persistência, Migração e UX Mobile (`src/storage.ts`, `src/modal.ts`, `styles.css`)

* **Estrutura Versionada no `data.json` (`schemaVersion: 2`):**
  ```json
  {
    "schemaVersion": 2,
    "srpg_motor": "v2",
    "kumonFeynman": { "<notaPath>": "KumonFeynmanSaveState" },
    "moduloProgress": { "<materiaModulo>": "ModuloProgressState" },
    "outbox": ["PendingEffect"],
    "recompensasAplicadasIds": ["<chave-composta-concluida>"]
  }
  ```
* **Feature Flag (`srpg_motor: "v2" | "v1"`):** Preserva dados da `v1.1.1`. Se o usuário alternar `srpg_motor` de `"v2"` para `"v1"` durante uma sessão `v2` em andamento, o estado `v2` permanece salvo intacto em `kumonFeynman[notaPath]`, efeitos `PENDENTE` na `outbox` continuam sendo drenados em segundo plano pelo controller, e o plugin abre o fluxo clássico `v1` até que `"v2"` seja reativado.
* **Frontmatter YAML:** Atualizar apenas `srpg_dominio`, `srpg_mecanica`, `srpg_conceito` e `srpg_bloco` via `app.fileManager.processFrontMatter` (com escrita monotônica `Math.max(atual, valorFinal)` em `srpg_dominio`).
* **UX Nativa Android / Tablet:** Proibido cronômetros, contadores regressivos ou HTML bruto do LLM. `<textarea>` com `rows = 2` (hint 1 linha) na Pré-Execução `N2`, e `rows = 4` na Pré-Execução `N3`, respostas abertas e Feynman. Botões **Submeter Resposta** e **Pedir Dica**. Durante `INICIAR_RECUPERACAO` com múltiplas variações Feynman pendentes, exibir indicador de progresso (`gerando variação i/N`).

---

### 5. Contratos de IA (`src/ai.ts`)

Todas as chamadas reutilizam `callAIProvider` da `v1.1.1`, extraem JSON com parser resiliente, validam *schema* em runtime e executam até `2` tentativas de reparo de formato **sem consumir tentativa pedagógica** (disparando `EFEITO_FALHOU` se esgotar):

1. `gerarDiagnostico(notaTexto)` → `{ questoes: Array<{ id: string; nivel: 1 | 2; enunciado: string; gabaritoInterno: string }> }` (`length === 2`).
2. `avaliarDiagnostico(params: { notaTexto: string; questoes: QuestaoDiagnostico[]; respostas: [string, string] })` → `{ avaliacoes: [boolean, boolean] }`.
3. `gerarPonteIntuitiva(notaTexto)` → `{ analogia: string; limitesRegra: string; microCheck: { pergunta: string; opcoes: [string, string, string]; indiceCorreto: 0 | 1 | 2; explicacao: string } }`.
4. `gerarBateria(params)` → `{ itens: Array<{ enunciado: string; origem: "ATUAL" | "INTERCALADO" | "FRONTEIRA"; notaOrigemPath: string; gabaritoInterno: string }> }` (`length === 3` no N1; `length === 5` no N2/N3, com `origem === "FRONTEIRA"` no índice 4 no N3).
5. `avaliarPreExecucao(params)` → `{ aprovada: boolean; feedback: string; exemploModelo: string }`.
6. `avaliarRespostaItem(params)` → `{ correta: boolean; feedback: string; microDica?: string; exemploParalelo?: string; coConstrucaoPassos?: string[]; lacuna?: string }`.
7. `gerarItemSubstituto(params)` → `{ enunciado: string; gabaritoInterno: string }`.
8. `avaliarFeynman(params)` → `{ aprovado: boolean; notaCausal: number; lacunaDetectada: string; feedbackTutor: string; respostaModelo: string }` (`notaCausal` 0–5 apenas informativo).
9. `gerarVariacaoFeynman(params: { indice: 1 | 2 | 3; perguntaOriginal: string; notaTexto: string })` → `{ perguntaVariacao: string; respostaModelo: string }`.
10. `gerarGateModulo(params: { notasModulo: Array<{ path: string; texto: string }>; hashesExcluidos: string[]; permitirReutilizacao?: boolean })` → `{ cacaErro: { textoComErro: string; explicacaoGabarito: string }; simulado: Array<{ enunciado: string; notaOrigemPath: string; gabaritoInterno: string }> }` (`simulado.length === 5`).
11. `avaliarCacaErro` → `{ identificouErro: boolean; explicouCausa: boolean; apresentouCorrecao: boolean; feedback: string }` (o **motor** calcula `cacaErroAprovado = identificouErro && explicouCausa && apresentouCorrecao`).
12. `avaliarSimuladoModulo` → `{ resultadosSimulado: Array<{ indice: number; correta: boolean; notaOrigemPath: string; explicacao: string }> }`.

---

### 6. Garantias de Engenharia, Correções de Borda e Invariantes

#### 6.1. Correções de Contrato e Casos de Borda
1. **Isolamento Absoluto Entre Falha Técnica e Falha Pedagógica:** Falhas técnicas (`EFEITO_FALHOU`) são independentes do estado pedagógico. Ao receber `EFEITO_FALHOU`, o efeito passa para `status = "FALHOU"`, incrementa `tentativasTecnicas` no próprio `PendingEffect` e emite `EXIBIR_ERRO_TECNICO` (`acaoPrimaria: "RETENTAR"`, `effectId`). **Nenhuma** fase pedagógica, tentativa, pontuação, `Mecânica`, `Conceito`, HP ou Domínio é alterado por essa falha. Após `3` falhas técnicas consecutivas no mesmo `effectId`, o efeito fica bloqueado para execução automática até clique explícito em `RETENTAR_EFEITO` (que altera `FALHOU` → `PENDENTE` preservando `effectId` e `tentativasTecnicas`), **nunca** transitando para `AGUARDANDO_RETESTE`.
2. **Correlação Assíncrona Obrigatória:** Toda action de retorno assíncrono carrega `effectId` + identificador de escopo (`sessionId`, `gateCycleId` ou `proficiencySessionId`). Tanto o `controller.ts` quanto o reducer ignoram silenciosamente resultados atrasados, duplicados, de ciclos anteriores ou incompatíveis com a fase/slot atual.
3. **Commit Coordenado de Resultado Assíncrono:** Ao receber uma resposta válida da IA, o controller deve, dentro da mesma fila serial e de um único commit lógico em `data.json`: (1) validar `effectId` e identificadores de escopo, (2) aplicar a action de resultado ao estado via `dispatch`, (3) remover (`podar`) o `PendingEffect` original da `outbox` na mesma transição e (4) persistir o estado atualizado, a `outbox` podada e os efeitos derivados. Se a persistência falhar, nenhum resultado parcial é confirmado em memória e o efeito original permanece recuperável. É proibido persistir o resultado pedagógico e deixar o efeito original `PENDENTE` em um commit separado.
4. **Aplicação Idempotente de Recompensas no Destino:** Para `APLICAR_RECOMPENSA` com campo `"xp"` ou `"hpPercentual"` em `data.json`, o controller verifica `recompensaChave` em `recompensasAplicadasIds` no momento da aplicação: se já existir, não reaplica o delta; se não existir, aplica o valor e registra `recompensaChave` em `recompensasAplicadasIds` no mesmo commit atômico de `data.json`. Para `"srpg_dominio"`, aplica escrita monotônica (`Math.max(dominioAtualNoFrontmatter, valorFinal)`) no frontmatter e confirma `EFEITO_CONCLUIDO` somente após a escrita.

#### 6.2. Invariantes Obrigatórias (Validadas em Teste)
1. **Auditoria Prévia Obrigatória:** Inspecionar integralmente os arquivos da `v1.1.1` antes de editar qualquer arquivo.
2. **Implementação Completa (Zero Placeholders):** Proibido deixar `TODO`, `FIXME`, stubs ou fluxos desconectados da UI.
3. **Invariantes Testáveis:**
   * Sempre que `stateChanged === true`, `effects[0].tipo === "PERSISTIR_ESTADO"`.
   * `outbox.every(e => e.status !== "CONCLUIDO")` após processamento de `EFEITO_CONCLUIDO` ou commit de resultado assíncrono.
   * `bateriaAtual.length === 3` em `N1`; `bateriaAtual.length === 5` em `N2` e `N3` (com `bateriaAtual[4].origem === "FRONTEIRA"` em `N3`).
   * `feynmanPerguntas.length === 3` sempre que `faseAtual === "FEYNMAN"`.
   * `srpg_dominio` e `blocosConcluidosDesdeUltimoGate` nunca incrementam se `mecanica !== "OK"` ou `conceito !== "OK"`.
   * Sessão recuperada de `AGUARDANDO_RETESTE` até `CONCLUIDO` recebe os componentes restantes (`XP_BONUS`, `DOMINIO`, `HP_100`) sem duplicar `XP_SLOT` já concluídos ou em voo na `outbox`.
