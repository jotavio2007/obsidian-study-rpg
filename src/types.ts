/**
 * Tipos e contratos compartilhados do Study RPG.
 *
 * REGRA: este módulo (e todos os módulos de lógica: dates, math, notas, frontmatter,
 * storage, engine, ai, trilha, mapa, prova) NÃO pode importar o runtime do Obsidian.
 * Assim a lógica roda em Node 22 nos testes (`npm test`) com adaptadores em memória.
 */

/** v1 = v1.1.1 · v2 = v1.2.0 (motor Kumon-Feynman: `kumonFeynman`, `moduloProgress`, `outbox`, `recompensasAplicadasIds`). */
export const SCHEMA_VERSION = 2;
export const MAX_SESSOES_PROCESSADAS = 100;

export type Dificuldade = "facil" | "media" | "dificil";

/** Chaves de `XP_base` (SPEC §3.1). Kumon → exercicios · Feynman → feynman · Prova → simulado. */
export type TipoSessao = "revisao" | "exercicios" | "feynman" | "simulado";

/** Modos de desafio com IA (SPEC §4.3). */
export type ModoDesafio = "kumon" | "feynman" | "prova";

/** `sessao` = sessão comum (SPEC §2.3) · `prova` = Prova de Proficiência (SPEC §4.4). */
export type TipoTransacao = "sessao" | "prova";

export type FrontMatter = Record<string, unknown>;

export interface MissoesDia {
	data: string | null;
	resgateConcluido: boolean;
	praticaConcluida: boolean;
	avancoConcluido: boolean;
	bonusReclamado: boolean;
}

export interface RegraPasta {
	pasta: string;
	materia: string;
	dificuldadePadrao: Dificuldade;
	notebookUrl: string;
}

export interface ProvedorIA {
	id: string;
	nome: string;
	baseUrl: string;
	apiKey: string;
	modelo: string;
	ativo: boolean;
	esgotadoHoje: boolean;
	validadoEm: string | null;
}

export interface SnapshotGlobal {
	xpGeral: number;
	/** XP absoluto da matéria alvo após a transação (quando aplicável). */
	materiaXp?: number;
	streakDias: number;
	ultimoEstudo: string | null;
	escudos: number;
	ultimoMarcoEscudoXp: number;
	missoesDia: MissoesDia;
}

export interface NotaEsperada {
	notePath: string;
	expectedNivelDominio: number;
	/**
	 * Data `YYYY-MM-DD`. `null` apenas quando a transação "mantém inalterado" uma nota
	 * legada que nunca teve `ultima_revisao` válida (prova reprovada, SPEC §4.4).
	 */
	expectedUltimaRevisao: string | null;
}

export interface TransacaoPendente {
	sessionId: string;
	tipo: TipoTransacao;
	materia: string;
	snapshotGlobal: SnapshotGlobal;
	notasEsperadas: NotaEsperada[];
	timestamp: number;
}

export interface DadosPlugin {
	schemaVersion: number;
	xpGeral: number;
	streakDias: number;
	ultimoEstudo: string | null;
	escudos: number;
	ultimoMarcoEscudoXp: number;
	diaFolgaSemana: number | null;
	sessoesProcessadas: string[];
	transacoesPendentes: TransacaoPendente[];
	missoesDia: MissoesDia;
	regrasPasta: RegraPasta[];
	provedoresIA: ProvedorIA[];
	dataResetProvedores: string | null;
	materias: Record<string, { xp: number }>;
	/** Feature flag do motor pedagógico (DELTA_SPEC §4): `"v2"` = Tutor Kumon-Feynman (padrão) · `"v1"` = fluxo clássico. */
	srpg_motor: MotorPedagogico;
	/** Sessão Kumon-Feynman por nota (`notaPath`). */
	kumonFeynman: Record<string, KumonFeynmanSaveState>;
	/** Progresso/Gate por módulo (`materiaModulo`). */
	moduloProgress: Record<string, ModuloProgressState>;
	/** Outbox global: ÚNICA fonte de autoridade para efeitos externos (DELTA_SPEC §1.2). */
	outbox: PendingEffect[];
	/** Chaves compostas de recompensas já aplicadas no destino (idempotência, DELTA_SPEC §3.5 e §6.1.4). */
	recompensasAplicadasIds: string[];
	/** HP percentual Kumon-Feynman por nota (destino de `APLICAR_RECOMPENSA { campo: "hpPercentual" }`). */
	hpKumonFeynman: Record<string, number>;
	/** Configuração do Orquestrador local (v1.3.0): URL, modo e planner. O token local NÃO vive aqui. */
	orquestrador: ConfigOrquestrador;
	/** Nível de privacidade padrão para notas/contextos sem opt-in explícito (v1.3.0, fail-closed: "privado"). */
	privacidadePadrao: NivelPrivacidade;
	/** Estado da sincronização RAG (v1.3.0): relógio lógico, fila e remoções pendentes. */
	syncRag: SyncRagEstado;
	/** Sessões de Treino & Rotina por `sessionId` (v1.3.0, Fase 4). */
	sessoesRotina: Record<string, SessaoRotina>;
}

/* -------------------------------------------------------------------------- */
/* Adaptadores injetáveis (SPEC §7 – Arquitetura de Testes)                    */
/* -------------------------------------------------------------------------- */

/**
 * Acesso a disco/vault. A implementação real (em `main.ts`) delega para a API do Obsidian;
 * os testes usam um dublê em memória.
 *
 * Os 7 primeiros membros são o contrato mínimo do SPEC §7. Os demais (`caminhoDados`,
 * `readFrontMatter`, `listStudyNotes`) são leituras sem efeito colateral de que o motor
 * precisa para backup de `data.json`, pré-leitura do estado da nota e varreduras.
 */
export interface StorageAdapter {
	/** Caminho (relativo à raiz do vault) do `data.json` — usado para o backup `data.json.invalid.<ts>`. */
	readonly caminhoDados: string;
	/** `null` se o arquivo não existir. Lança `SyntaxError` se o conteúdo não for JSON válido. */
	loadData(): Promise<unknown>;
	saveData(dados: unknown): Promise<void>;
	readFile(caminho: string): Promise<string>;
	writeFile(caminho: string, conteudo: string): Promise<void>;
	/** Cria UM nível de pasta; o chamador garante os pais e a inexistência prévia. */
	createFolder(caminho: string): Promise<void>;
	fileExists(caminho: string): Promise<boolean>;
	/** Leitura-modificação-escrita atômica do frontmatter (mapeia `app.fileManager.processFrontMatter`). */
	processFrontMatter(caminho: string, fn: (fm: FrontMatter) => void): Promise<void>;
	/** Leitura fresca (sem mutação). `null` se o arquivo não existir; `{}` se existir sem frontmatter. */
	readFrontMatter(caminho: string): Promise<FrontMatter | null>;
	/** Superconjunto seguro dos caminhos `.md` que podem conter metadados do plugin. */
	listStudyNotes(): Promise<string[]>;
	/**
	 * Resolve um link interno (`Limites`, `Pasta/Nota`, o alvo de um `[[wikilink]]`) como o Obsidian faz, a partir
	 * da nota `origem`; `null` se não houver destino. Opcional: sem ele, vale o caminho literal.
	 */
	resolverLink?(link: string, origem: string): string | null;
	/**
	 * Verificação REAL de um embed (`![[imagem.png]]`, DELTA_SPEC §3.6): resolve via
	 * `app.metadataCache.getFirstLinkpathDest(linkpath, notaPath)` e confirma com
	 * `app.vault.getAbstractFileByPath(dest.path) instanceof TFile`. Devolve o caminho confirmado ou `null`.
	 */
	resolverEmbed?(linkpath: string, notaPath: string): string | null;
}

/**
 * Toda chamada HTTP do plugin usa `requestUrl` do Obsidian com `throw: false`
 * (SPEC §1 e §5). O tipo literal `throw: false` impede, em tempo de compilação, que um
 * chamador peça o comportamento que lança exceção em 4xx/5xx.
 */
export interface HttpRequest {
	url: string;
	method: "GET" | "POST";
	headers?: Record<string, string>;
	body?: string;
	contentType?: string;
	throw: false;
}

export interface HttpResponse {
	status: number;
	headers: Record<string, string>;
	text: string;
	json?: unknown;
}

export interface HttpClient {
	requestUrl(req: HttpRequest): Promise<HttpResponse>;
}

export type Notificar = (mensagem: string) => void;

/* ========================================================================== */
/* Motor pedagógico Tutor Kumon-Feynman (v1.2.0 — DELTA_SPEC §2.2)             */
/* ========================================================================== */

export type MotorPedagogico = "v1" | "v2";

export type StatusValidacao = "Pendente" | "OK" | "Reteste";
export type ModoPedagogico = "EXATAS_PROCEDURAL" | "TEXTO_DENSO_INTERPRETACAO" | "MANUAL_OFFLINE";
export type MotivoReteste = "PRE_EXECUCAO" | "MECANICA" | "FRONTEIRA" | "CONCEITO" | "INTERCALADO_ORIGEM" | "GATE_MODULO";

export type FaseSessao = "DIAGNOSTICO" | "PONTE_INTUITIVA" | "N1" | "N2" | "N3" | "FEYNMAN" | "AGUARDANDO_RETESTE" | "CONCLUIDO";

export type FaseGateModulo = "INATIVO" | "MODULO_CACA_ERRO" | "MODULO_SIMULADO" | "APROVADO" | "REPROVADO";

export type StatusResolucaoItem =
	| "PENDENTE"
	| "INDEPENDENTE" // Pontua (1)
	| "APOS_DICA" // Não pontua (0), avança slot
	| "APOS_EXEMPLO" // Não pontua (0), avança slot
	| "APOS_COCONSTRUCAO" // Não pontua (0), dispara substituto no slot
	| "SUBSTITUTO_OK" // Substituto resolvido sem dicas: pontua (1)
	| "SUBSTITUTO_APOS_AJUDA" // Substituto resolvido após dica/exemplo: não pontua (0), avança slot
	| "ESGOTADO_RETESTE"; // Substituto falhou 3x: não pontua (0), avança slot

export interface CandidataIntercalacao {
	notaPath: string;
	retesteAtivo: boolean;
	ultimaAtualizacao?: string;
}

/**
 * Extensões documentadas (opcionais): `materiaModulo` em `xp` e `notaPath` em `hpPercentual` são preenchidos pelo
 * motor a partir do escopo de origem para que o controller resolva o destino mesmo depois que a sessão de origem
 * tiver sido substituída por um novo bloco (o `sessionId` do `scope` deixa de existir em `kumonFeynman`).
 */
export type RecompensaPayload =
	| { campo: "srpg_dominio"; notaPath: string; valorFinal: number }
	/**
	 * `diaCivil` (extensão v1.3.0, Fase 4): dia civil em que o XP e o streak
	 * são contabilizados. Só a rotina o preenche (com a `civilStartDate` da
	 * sessão); sem ele, o destino contabiliza no dia da aplicação, como antes.
	 */
	| { campo: "xp"; xpDelta: number; materiaModulo?: string; diaCivil?: string }
	| { campo: "hpPercentual"; hpAlvoPercentual: 0 | 50 | 100; notaPath?: string };

export type FrontmatterUpdatePayload = {
	notaPath: string;
	srpg_dominio?: number;
	srpg_mecanica?: StatusValidacao;
	srpg_conceito?: StatusValidacao;
	srpg_bloco?: number;
};

/** Item de bateria como a IA o gera (`gerarBateria`, DELTA_SPEC §5 item 4). */
export interface ItemBateriaGerado {
	enunciado: string;
	origem: "ATUAL" | "INTERCALADO" | "FRONTEIRA";
	notaOrigemPath: string;
	gabaritoInterno: string;
}

export interface QuestaoSimuladoModulo {
	enunciado: string;
	notaOrigemPath: string;
	gabaritoInterno: string;
}

export interface ResultadoQuestaoSimulado {
	indice: number;
	correta: boolean;
	notaOrigemPath: string;
	explicacao: string;
}

export type ChamadaIAPayload =
	| { operacao: "gerarDiagnostico"; sessionId: string; args: { notaPath: string; textoNota: string } }
	| {
			operacao: "avaliarDiagnostico";
			sessionId: string;
			args: { notaPath: string; textoNota: string; questoes: QuestaoDiagnostico[]; respostas: [string, string] };
	  }
	| { operacao: "gerarPonteIntuitiva"; sessionId: string; args: { notaPath: string; textoNota: string; modo: ModoPedagogico } }
	| {
			operacao: "gerarBateria";
			sessionId: string;
			args: {
				notaPath: string;
				nivel: 1 | 2 | 3;
				textoNota: string;
				slotsIntercalados: Array<{ slotIndex: number; notaOrigemPath: string }>;
				incluirFronteira: boolean;
				modo: ModoPedagogico;
			};
	  }
	| { operacao: "avaliarPreExecucao"; sessionId: string; args: { notaPath: string; nivel: 2 | 3; texto: string; textoNota: string } }
	| {
			operacao: "avaliarRespostaItem";
			sessionId: string;
			args: { notaPath: string; slotIndex: number; item: ItemBateria; resposta: string; textoNota: string };
	  }
	| {
			operacao: "gerarItemSubstituto";
			sessionId: string;
			args: { notaPath: string; slotIndex: number; itemOriginal: HistoricoItemOriginal; textoNota: string };
	  }
	| {
			operacao: "avaliarFeynman";
			sessionId: string;
			args: { notaPath: string; indice: 1 | 2 | 3; pergunta: string; resposta: string; textoNota: string };
	  }
	| {
			operacao: "gerarVariacaoFeynman";
			sessionId: string;
			args: { notaPath: string; indice: 1 | 2 | 3; perguntaOriginal: string; textoNota: string };
	  }
	| {
			operacao: "gerarGateModulo";
			gateCycleId: string;
			args: {
				materiaModulo: string;
				notasModulo: Array<{ path: string; texto: string }>;
				hashesExcluidos: string[];
				permitirReutilizacao?: boolean;
			};
	  }
	| {
			operacao: "avaliarCacaErro";
			gateCycleId: string;
			args: { materiaModulo: string; textoComErro: string; explicacaoGabarito: string; resposta: string };
	  }
	| {
			operacao: "avaliarSimuladoModulo";
			gateCycleId: string;
			args: { materiaModulo: string; questoes: QuestaoSimuladoModulo[]; respostas: string[] };
	  };

export type OperacaoIA = ChamadaIAPayload["operacao"];

export type EscopoEfeito = `SESSION:${string}` | `MODULE:${string}` | "GLOBAL";
export type StatusEfeito = "PENDENTE" | "CONCLUIDO" | "FALHOU";

export type PendingEffect =
	| {
			effectId: string;
			scope: EscopoEfeito;
			tipo: "CHAMAR_IA";
			payload: ChamadaIAPayload;
			status: StatusEfeito;
			tentativasTecnicas: number; // Cap: 3
	  }
	| {
			effectId: string;
			scope: EscopoEfeito;
			tipo: "ATUALIZAR_FRONTMATTER";
			payload: FrontmatterUpdatePayload;
			status: StatusEfeito;
			tentativasTecnicas: number; // Cap: 3
	  }
	| {
			effectId: string;
			scope: EscopoEfeito;
			tipo: "APLICAR_RECOMPENSA";
			payload: RecompensaPayload;
			status: StatusEfeito;
			tentativasTecnicas: number; // Cap: 3
			recompensaChave: string;
	  };

/** Comandos DECLARATIVOS para o controller — nunca uma cópia executável de `PendingEffect` (DELTA_SPEC §1.2). */
export type EngineEffect =
	| { tipo: "PERSISTIR_ESTADO" }
	| { tipo: "PROCESSAR_OUTBOX" }
	| { tipo: "EXIBIR_ERRO_TECNICO"; mensagem: string; acaoPrimaria: "RETENTAR"; effectId?: string };

export interface EngineContext {
	recompensasAplicadasIds: string[];
}

export type MotivoFalhaTecnica = "REDE" | "SCHEMA" | "TIMEOUT";

/**
 * Ações do motor (DELTA_SPEC §2.2). Extensão necessária e documentada: `BATERIA_GERADA` — a DELTA_SPEC define o
 * contrato `gerarBateria` (§5 item 4) e o efeito `CHAMAR_IA: gerarBateria`, mas nenhuma action de retorno que
 * leve os itens gerados ao estado; sem ela `bateriaAtual` nunca poderia ser preenchida.
 */
export type EngineAction =
	| {
			tipo: "INICIAR_BLOCO";
			notaPath: string;
			materiaModulo: string;
			blocoNumero: number;
			dominioFrontmatter: number;
			modoForcado?: ModoPedagogico;
			textoNota: string;
			candidatasIntercalacao: CandidataIntercalacao[];
	  }
	| { tipo: "DIAGNOSTICO_GERADO"; effectId: string; sessionId: string; questoes: [QuestaoDiagnostico, QuestaoDiagnostico] }
	| { tipo: "SUBMETER_DIAGNOSTICO"; respostas: [string, string] }
	| { tipo: "RESULTADO_DIAGNOSTICO"; effectId: string; sessionId: string; avaliacoes: [boolean, boolean] }
	| { tipo: "PONTE_GERADA"; effectId: string; sessionId: string; ponte: PonteIntuitivaState }
	| { tipo: "SUBMETER_MICROCHECK_PONTE"; indiceEscolhido: 0 | 1 | 2 }
	| { tipo: "CONCLUIR_PONTE"; candidatasIntercalacao: CandidataIntercalacao[] }
	| { tipo: "BATERIA_GERADA"; effectId: string; sessionId: string; nivel: 1 | 2 | 3; itens: ItemBateriaGerado[] }
	| { tipo: "SUBMETER_PRE_EXECUCAO"; nivel: 2 | 3; texto: string }
	| {
			tipo: "RESULTADO_PRE_EXECUCAO";
			effectId: string;
			sessionId: string;
			nivel: 2 | 3;
			aprovada: boolean;
			feedback: string;
			exemploModelo: string;
	  }
	| { tipo: "PEDIR_DICA_SLOT" }
	| { tipo: "SUBMETER_RESPOSTA_ITEM"; resposta: string }
	| {
			tipo: "RESULTADO_AVALIACAO_ITEM";
			effectId: string;
			sessionId: string;
			slotIndex: number;
			correta: boolean;
			feedback: string;
			microDica?: string;
			exemploParalelo?: string;
			coConstrucaoPassos?: string[];
			lacuna?: string;
	  }
	| { tipo: "ITEM_SUBSTITUTO_GERADO"; effectId: string; sessionId: string; slotIndex: number; enunciado: string; gabaritoInterno: string }
	| { tipo: "SUBMETER_FEYNMAN"; indice: 1 | 2 | 3; resposta: string }
	| {
			tipo: "RESULTADO_FEYNMAN";
			effectId: string;
			sessionId: string;
			indice: 1 | 2 | 3;
			aprovado: boolean;
			notaCausal: number;
			lacunaDetectada: string;
			feedbackTutor: string;
			respostaModelo: string;
	  }
	| { tipo: "INICIAR_RECUPERACAO"; candidatasIntercalacao: CandidataIntercalacao[] }
	| { tipo: "VARIACAO_FEYNMAN_GERADA"; effectId: string; sessionId: string; indice: 1 | 2 | 3; perguntaVariacao: string; respostaModelo: string }
	| {
			tipo: "GATE_GERADO";
			effectId: string;
			gateCycleId: string;
			cacaErro: { textoComErro: string; explicacaoGabarito: string };
			simulado: QuestaoSimuladoModulo[];
	  }
	| { tipo: "SUBMETER_CACA_ERRO"; resposta: string }
	| {
			tipo: "RESULTADO_CACA_ERRO";
			effectId: string;
			gateCycleId: string;
			identificouErro: boolean;
			explicouCausa: boolean;
			apresentouCorrecao: boolean;
			feedback: string;
	  }
	| { tipo: "SUBMETER_SIMULADO_MODULO"; respostas: string[] }
	| { tipo: "RESULTADO_SIMULADO_MODULO"; effectId: string; gateCycleId: string; resultadosSimulado: ResultadoQuestaoSimulado[] }
	| {
			tipo: "AVALIAR_PROVA_PROFICIENCIA";
			effectId: string;
			proficiencySessionId: string;
			notasElegiveis: Array<{ notaPath: string; dominioAtual: number }>;
			distribuicao: Array<{ questaoIndex: number; notaPath: string }>;
			resultados: Array<{ questaoIndex: number; notaOrigemPath: string; correta: boolean }>;
	  }
	| { tipo: "RETENTAR_EFEITO"; effectId: string }
	| { tipo: "EFEITO_CONCLUIDO"; effectId: string }
	| { tipo: "EFEITO_FALHOU"; effectId: string; motivo: MotivoFalhaTecnica; mensagem: string }
	/**
	 * Extensão documentada (v1.3.0, Fase 3): visualização de um bloco 3D
	 * (`mol3d`/`sim3d`). O redutor (`src/engine-visual.ts`) só enfileira
	 * `APLICAR_RECOMPENSA` com a chave `visual:<docId>:<blocoId>:<YYYY-MM-DD>`
	 * — 1/bloco/dia pelo anti-duplicação da outbox e teto de 5/dia — e nunca
	 * escreve XP direto.
	 */
	| { tipo: "REGISTRAR_VISUALIZACAO_3D"; docId: string; blocoId: string; diaCivil: string };

export type TipoAcao = EngineAction["tipo"];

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
	/** Extensão (exibição): exemplo-modelo revelado na 2ª rejeição (§3.1 "Protocolo Pré-Execução"). */
	exemploModelo?: string;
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
	/**
	 * Extensão: gabarito interno devolvido por `gerarBateria`/`gerarItemSubstituto` (§5 itens 4 e 7). Guardado para
	 * a avaliação semântica (`avaliarRespostaItem`); NUNCA exibido ao estudante antes da resolução.
	 */
	gabaritoInterno?: string;
	/** Extensão (exibição): feedback da última avaliação deste item, gerado pela IA e mostrado como texto puro. */
	ultimoFeedback?: string;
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

export interface SlotIntercalado {
	slotIndex: number;
	notaOrigemPath: string;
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
	/**
	 * Extensão: plano determinístico de intercalação (§3.2) calculado a partir das `candidatasIntercalacao` recebidas
	 * em `INICIAR_BLOCO`/`CONCLUIR_PONTE`/`INICIAR_RECUPERACAO` e reutilizado nas baterias N2/N3 do ciclo (as actions
	 * que disparam essas baterias não carregam candidatas).
	 */
	slotsIntercaladosPlanejados?: SlotIntercalado[];
	/** Extensão (exibição): última mensagem determinística do motor (ex.: "Bateria N1 aprovada: 3/3."). */
	mensagemFase?: string;
}

export interface ConteudoGateModulo {
	cacaErro: { textoComErro: string; explicacaoGabarito: string };
	simulado: QuestaoSimuladoModulo[];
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
	hashesQuestoesUsadas: string[]; // FNV-1a 32-bit de "${notaOrigemPath}:${enunciadoNormalizado}" (cap FIFO: 2000)
	/** Extensão: conteúdo gerado do Gate (caça-erro + simulado), persistido para sobreviver a reload. */
	conteudoGate?: ConteudoGateModulo | null;
	/** Extensão: nº de gerações do ciclo atual (1ª + 1 alternativa; depois `permitirReutilizacao: true`). */
	geracoesGate?: number;
	/** Extensão: último feedback do caça-erro (exibição). */
	feedbackCacaErro?: string;
	/** Extensão: resultados do último simulado avaliado (exibição). */
	resultadosSimulado?: ResultadoQuestaoSimulado[];
}

/* ========================================================================== */
/* v1.3.0 — Orquestrador, privacidade, contratos compartilhados (PROMPT v55)    */
/* ========================================================================== */

/**
 * Segredos do Orquestrador (v1.3.0):
 * - As chaves novas do Orquestrador ficam EXCLUSIVAMENTE em `~/.orquestrador_secrets.json`
 *   (0600, umask 077, fora do vault e do repositório) ou no cabeçalho efêmero
 *   `X-Provider-Keys` (JSON compacto <= 2_048 bytes, allowlist `google_ai_studio`,
 *   `openrouter`, `groq`, sanitizado em logs e erros, nunca enviado quando
 *   `isPrivate !== false` ou `orchestratorMode === "local"`).
 * - O token local fica em `~/.orquestrador_token` (0600) e NUNCA é persistido em `data.json`.
 * - Permissão de arquivo (0600) NÃO é criptografia nem proteção de hardware: quem lê o
 *   disco com as permissões do usuário lê o segredo. As chaves antigas dos provedores
 *   (`provedoresIA` em `DadosPlugin`) são preservadas para retrocompatibilidade v1.2.0.
 */

/** Nível de opt-in de privacidade (D1): "privado" é o padrão por omissão (fail-closed). */
export type NivelPrivacidade = "privado" | "padrao" | "publico";

/** Modo efetivo do Orquestrador. */
export type OrchestratorMode = "local" | "cloud" | "auto";

/** URL fixa do backend local do Orquestrador. */
export const URL_ORQUESTRADOR_PADRAO = "http://127.0.0.1:8000";

/** Modo padrão do Orquestrador. */
export const ORQUESTRADOR_MODO_PADRAO: OrchestratorMode = "auto";

/** Configuração persistida do Orquestrador (sem segredos: o token vive fora do vault). */
export interface ConfigOrquestrador {
	/** URL do backend local. Sempre `http://127.0.0.1:8000` nesta versão. */
	url: string;
	/** Modo de roteamento. Padrão: "auto". */
	orchestratorMode: OrchestratorMode;
	/** Habilita o CloudPlannerCoordinator. Padrão: true. */
	enableCloudPlanner: boolean;
}

/** Provedores externos aceitos no cabeçalho efêmero `X-Provider-Keys`. */
export type ProvedorExternoChave = "google_ai_studio" | "openrouter" | "groq";

/** Teto do cabeçalho `X-Provider-Keys` (JSON compacto). */
export const MAX_X_PROVIDER_KEYS_BYTES = 2_048;

/** Estados de uma tarefa no backend (Seção 2 do PROMPT v55). */
export type TaskStatusState = "queued" | "running" | "cancel_requested" | "cancelled" | "completed" | "failed";

/** Estágio operacional de uma tarefa (enquanto `state` é a autoridade terminal). */
export type ExecutionStage = "queued" | "planning" | "routing" | "loading_model" | "inferring" | "synthesizing" | "finalizing" | "done";

/** Tipos de resultado de tarefa entregues por `GET /v1/status`. */
export type TaskResultKind = "chat" | "call_turn" | "doc_parse" | "transcribe" | "speak" | "chem_3d" | "control";

/** Envelope de resultado de tarefa. `payload: null` só é permitido quando `kind === "control"`. */
export interface TaskResultEnvelope {
	kind: TaskResultKind;
	payload?: Record<string, unknown> | null;
}

/** Envelope de erro de tarefa (sanitizado: sem stack traces, caminhos internos, tokens ou chaves). */
export interface TaskErrorEnvelope {
	code: string;
	message: string;
	retryable: boolean;
}

/** Envelope de estado de tarefa (`GET /v1/status?taskId=...`). */
export interface TaskStatusEnvelope {
	taskId: string;
	state: TaskStatusState;
	stage: ExecutionStage;
	executionPath?: string;
	result?: TaskResultEnvelope;
	error?: TaskErrorEnvelope;
	cancelRequestedAtMs?: number;
	updatedAtMs: number;
}

/** Telemetria do servidor, sempre presente em `GET /v1/status`. */
export interface TelemetriaServidor {
	ok: boolean;
	activeModel: string | null;
	switchingFrom: string | null;
	switchingTo: string | null;
	memAvailableBytes: number;
	thermalLoad: string;
	activeTasksCount: number;
	activeTombstonesCount: number;
}

/** Sessão unificada do plugin (teclado, chamada de voz ou chamada de vídeo). */
export type TipoSessaoUnificada = "teclado" | "voz_call" | "video_call";

/** Contexto mínimo de uma sessão unificada. */
export interface SessaoUnificada {
	tipo: TipoSessaoUnificada;
	taskId?: string;
	/** `true` por omissão (fail-closed). */
	isPrivate: boolean;
	orchestratorMode: OrchestratorMode;
}

/* ------------------------- executionPath (Seção 0.1) ----------------------- */

/**
 * Formato estrito: `^(local|auto|cloud):(ollama|cloud|cloud->ollama|fallback-ts|offline):(COD|EXA|BIO|MED|QUI|VIS|TRA|ROT|GER|ERR|CANCEL)$`
 * - Segmento 1: modo efetivo aplicado (forçado para `local` sempre que `isPrivate !== false`).
 * - Segmento 2: caminho técnico efetivamente executado.
 * - Segmento 3: categoria funcional (`ERR` quando rejeitado/falho, `CANCEL` quando cancelado).
 */
export const EXECUTION_PATH_REGEX = /^(local|auto|cloud):(ollama|cloud|cloud->ollama|fallback-ts|offline):(COD|EXA|BIO|MED|QUI|VIS|TRA|ROT|GER|ERR|CANCEL)$/;

export type ExecutionPathModo = "local" | "auto" | "cloud";
export type ExecutionPathCaminho = "ollama" | "cloud" | "cloud->ollama" | "fallback-ts" | "offline";
export type ExecutionPathCategoria = "COD" | "EXA" | "BIO" | "MED" | "QUI" | "VIS" | "TRA" | "ROT" | "GER" | "ERR" | "CANCEL";

/**
 * Matriz exaustiva de pares (modo, caminho) permitidos. Qualquer outro par é inválido.
 * `cloud:ollama:*` é exclusivamente o Bunker Offline Ollama após falha/esgotamento
 * externo em requisição pública; `cloud:fallback-ts:*` é sempre rejeitado.
 */
export const CAMINHOS_PERMITIDOS_POR_MODO: Record<ExecutionPathModo, readonly ExecutionPathCaminho[]> = {
	local: ["ollama", "offline"],
	auto: ["ollama", "cloud", "cloud->ollama", "fallback-ts", "offline"],
	cloud: ["cloud", "cloud->ollama", "ollama", "offline"],
};

/* ------------------------- Limites multimodais (bytes) --------------------- */

/** Texto agregado (soma de todos os campos textuais, UTF-8): 64 KiB. */
export const LIMITE_TEXTO_BYTES = 65_536;
/** Imagem decodificada (cada): 2 MiB. */
export const LIMITE_IMAGEM_BYTES = 2_097_152;
/** Imagem pós-decodificação: 4096x4096 px. */
export const LIMITE_IMAGEM_PIXELS = 16_777_216;
/** Máximo de imagens por requisição. */
export const MAX_IMAGENS = 4;
/** Lado máximo da imagem enviada ao Tutor (v1.3.0, Fase 2): 1280 px. */
export const LIMITE_DIMENSAO_IMAGEM_PX = 1280;
/** Qualidade JPEG da imagem enviada ao Tutor (v1.3.0, Fase 2): 0.82. */
export const QUALIDADE_JPEG_TUTOR = 0.82;
/** Áudio decodificado: 3 MiB. */
export const LIMITE_AUDIO_BYTES = 3_145_728;
/** Máximo de partes de áudio por requisição. */
export const MAX_AUDIO_PARTES = 1;
/** Duração real do áudio pós-decodificação: 60_000 ms. */
export const LIMITE_AUDIO_MS = 60_000;
/** Teto combinado decodificado: 15 MiB. */
export const LIMITE_COMBINADO_BYTES = 15_728_640;
/** Corpo HTTP bruto: 21 MiB. */
export const LIMITE_CORPO_HTTP_BYTES = 22_020_096;
/** Teto serializado de `result.payload` em `/v1/status`: 256 KiB. */
export const LIMITE_PAYLOAD_STATUS_BYTES = 262_144;

export type MimeImagem = "image/jpeg" | "image/png" | "image/webp";
export type MimeAudio = "audio/wav" | "audio/webm" | "audio/mp4" | "audio/ogg";

/** Uma parte de conteúdo multimodal. */
export type ParteConteudo =
	| { tipo: "texto"; texto: string }
	| { tipo: "imagem"; mime: MimeImagem; image_base64: string; larguraPx?: number; alturaPx?: number }
	| { tipo: "audio"; mime: MimeAudio; audio_base64: string; durationMs?: number };

/** Contrato multimodal: texto simples ou lista de partes. */
export type ConteudoMultimodal = string | ParteConteudo[];

/* ------------------------- RAG e sincronização ----------------------------- */

/** Estado de revisões de um documento no RAG (`doc_revisions`). */
export interface EstadoRevisaoDoc {
	latest_revision: number;
	deleted_revision: number;
	is_deleted: boolean;
	is_private: boolean;
}

/** Ação de reindexação pública (`/v1/rag/reindex`). */
export type AcaoReindex = "start" | "batch" | "manifest" | "commit" | "invalidate";

/** Página do manifesto paginado de reindexação (só documentos públicos elegíveis). */
export interface ManifestoReindex {
	reindexSessionId: string;
	snapshotRevision: number;
	manifestPageIndex: number;
	manifestDocIdsChunk: string[];
	isFinalManifestPage: boolean;
	confirmedDocIds: string[];
}

/** Operação na fila de sincronização RAG do plugin. */
export interface EntradaFilaSyncRag {
	docId: string;
	docRevision: number;
	operationSequence: number;
	op: "ingest" | "delete";
	contentHash: string;
	status: "pendente" | "enviado" | "confirmado";
	updatedAt: number;
}

/** Estado persistido da sincronização RAG no plugin. */
export interface SyncRagEstado {
	/** Relógio lógico monotônico compartilhado para `docRevision` e `snapshotRevision`. */
	nextSyncRevision: number;
	/** Fila de operações a enviar ao backend, em ordem de `operationSequence`. */
	fila: EntradaFilaSyncRag[];
	/** DocIds com remoção pendente de confirmação remota. */
	pendingDeletionDocIds: string[];
	/** Sessão de reindexação ativa, se houver. */
	reindexSessionId: string | null;
}

/* ------------------------- _Memoria_IA / Treino / 3D / XP ----------------- */

/** Arquivos de memória persistida em `_Memoria_IA/`. */
export type ArquivoMemoriaIA = "memoria_tutor.md" | "memoria_coder.md" | "perfil_treino_rotina.md" | "contexto_ativo.md";

/** Teto estrito de tokens no arquivo de memória persistido. */
export const TETO_TOKENS_MEMORIA_ARQUIVO = 500;
/** Tamanho de entrada/buffer que dispara a compactação pós-commit assíncrona. */
export const LIMITE_COMPACTACAO_TOKENS = 3_000;

/** Orçamentos de tokens da Memória IA (a refinar por arquivo na Fase 2). */
export const TOKEN_BUDGETS: Readonly<Record<ArquivoMemoriaIA, number>> = {
	"memoria_tutor.md": 500,
	"memoria_coder.md": 500,
	"perfil_treino_rotina.md": 500,
	"contexto_ativo.md": 500,
};

/** Formatos aceitos no bloco `mol3d`. */
export type FormatoMol3d = "xyz" | "pdb" | "smiles";

/** Requisição de um bloco `mol3d` (validação completa no `contract-validator`). */
export interface RequisicaoMol3d {
	blocoId?: string;
	formato: FormatoMol3d;
	conteudo: string;
}

/** Requisição de um bloco `sim3d` (JSON declarativo, validado no `contract-validator`). */
export interface RequisicaoSim3d {
	blocoId?: string;
	cena: Record<string, unknown>;
}

/** Gramática estrita de ID explícito de bloco: `^[a-zA-Z0-9_-]{1,48}$`. */
export const BLOCO_ID_REGEX = /^[a-zA-Z0-9_-]{1,48}$/;

/** Teto de bônus visuais de XP por dia (idempotente no destino). */
export const MAX_BONUS_VISUAL_POR_DIA = 5;

/** Estado de uma sessão de Treino & Rotina. */
export type EstadoSessaoRotina = "active" | "paused" | "completed" | "abandoned";

/** Sessão de Treino & Rotina (XP e streak sempre na `civilStartDate`). */
export interface SessaoRotina {
	sessionId: string;
	startedAtMs: number;
	civilStartDate: string;
	referenceTimezone: string;
	state: EstadoSessaoRotina;
	processedEventIds: string[];
}

/**
 * Ações do motor de Treino & Rotina (v1.3.0, Fase 4 — `src/engine-rotina.ts`).
 * O motor é puro e separado do motor Kumon-Feynman: `dispatchRotina(sessao,
 * outbox, aplicadas, acao)` nunca toca no estado do Tutor. `EVENTO_ROTINA`
 * (e o evento opcional de `CONCLUIR_ROTINA`) enfileira `APLICAR_RECOMPENSA`
 * com `effectId` determinístico `rotina:<sessionId>:<eventId>`.
 */
export type AcaoRotina =
	| { tipo: "INICIAR_ROTINA"; sessionId: string; startedAtMs: number; civilStartDate: string; referenceTimezone: string }
	| { tipo: "PAUSAR_ROTINA"; sessionId: string }
	| { tipo: "RETOMAR_ROTINA"; sessionId: string }
	| { tipo: "CONCLUIR_ROTINA"; sessionId: string; eventoConclusao?: { eventId: string; xpDelta: number } }
	| { tipo: "ABANDONAR_ROTINA"; sessionId: string }
	| { tipo: "EVENTO_ROTINA"; sessionId: string; eventId: string; xpDelta: number; rotulo: string };

/* ========================================================================== */
/* v1.3.0 — Fase 2: cliente do Orquestrador, chamada e memória (PROMPT v55)    */
/* ========================================================================== */

/** Rotas do backend que aceitam tarefa rastreada (`taskId` + polling de status). */
export type RotaOrquestrador = "chat" | "call_turn" | "doc_parse" | "transcribe" | "speak" | "chem_3d" | "rot";

/** Estado de uma chamada de voz/vídeo com o Tutor (src/modal-call.ts). */
export type EstadoChamada = "inativa" | "ouvindo" | "pensando" | "falando" | "encerrada";

/** Origem da fala de uma explicação ("Ouvir Explicação"). */
export type OrigemFala = "backend" | "speechSynthesis" | "indisponivel";
