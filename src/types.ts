/**
 * Tipos e contratos compartilhados do Study RPG.
 *
 * REGRA: este módulo (e todos os módulos de lógica: dates, math, notas, frontmatter,
 * storage, engine, ai, trilha, mapa, prova) NÃO pode importar o runtime do Obsidian.
 * Assim a lógica roda em Node 22 nos testes (`npm test`) com adaptadores em memória.
 */

export const SCHEMA_VERSION = 1;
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
}

/* -------------------------------------------------------------------------- */
/* Adaptadores injetáveis (SPEC §7 – Arquitetura de Testes)                    */
/* -------------------------------------------------------------------------- */

/**
 * Acesso a disco/vault. A implementação real (em `main.ts`) delega para a API do Obsidian;
 * os testes usam um stub em memória.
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
