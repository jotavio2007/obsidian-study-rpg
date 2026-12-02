/**
 * Infraestrutura de testes (NÃO entra no bundle do plugin): dublês em memória de `StorageAdapter` e
 * `HttpClient`. Permite rodar toda a lógica em Node 22 via `npm test`, sem importar o runtime `obsidian`.
 */

import { CascataIA, type ConfigCascata } from "./ai";
import { diaCivilHoje } from "./dates";
import { dispatch, type EngineResultSemSessao } from "./engine";
import { MotorEstudo, type DepsMotor } from "./motor";
import { extrairFrontMatter, montarNota } from "./frontmatter";
import { normalizarCaminho } from "./notas";
import { dadosPadrao } from "./storage";
import type {
	DadosPlugin,
	EngineAction,
	FrontMatter,
	HttpClient,
	HttpRequest,
	HttpResponse,
	ItemBateria,
	KumonFeynmanSaveState,
	ModuloProgressState,
	OperacaoIA,
	PendingEffect,
	StorageAdapter,
} from "./types";

/* -------------------------------- Storage --------------------------------- */

export class MemoriaStorage implements StorageAdapter {
	readonly caminhoDados = ".obsidian/plugins/obsidian-study-rpg/data.json";

	/** Notas e demais arquivos do vault (caminho normalizado → texto). */
	arquivos = new Map<string, string>();
	pastas = new Set<string>([""]);
	/** Conteúdo bruto do `data.json` (`null` = ausente). */
	dadosBrutos: string | null = null;

	/** Log de chamadas na ordem em que COMEÇARAM. */
	chamadas: string[] = [];
	/** Log de fim de operações de frontmatter (para checar ordem/serialização). */
	finalizadas: string[] = [];

	/** Falha as próximas N chamadas de `saveData`. */
	falhaSaveData = 0;
	/** Índices (1-based) das chamadas de `saveData` que devem falhar (ex.: só a 2ª = commit). */
	falharNasChamadasDeSave = new Set<number>();
	private contadorSave = 0;
	/** Gancho executado no INÍCIO de cada `processFrontMatter` (inspeciona o estado naquele instante). */
	aoProcessarFrontMatter: ((caminho: string) => void) | null = null;
	/** Caminho → nº de falhas restantes em `processFrontMatter`. */
	falhasEscrita = new Map<string, number>();
	/** Caminhos para os quais `fileExists` lança. */
	falhasFileExists = new Set<string>();
	/** Caminhos cujo `readFrontMatter` lança (ex.: YAML quebrado na nota). */
	falhasLeitura = new Set<string>();
	/** Se definido, `loadData` lança este erro (ex.: erro de I/O não-JSON). */
	erroLoadData: Error | null = null;
	/** Se `true`, todo `writeFile` falha (ex.: backup do data.json). */
	falhaWriteFile = false;
	/** Caminhos específicos cujo `writeFile` falha. */
	falhasWriteFile = new Set<string>();
	/** Atraso assíncrono artificial (ms) nas operações de escrita, para expor concorrência. */
	atrasoMs = 0;

	ativos = 0;
	maxAtivos = 0;
	private ativosPorArquivo = new Map<string, number>();
	maxAtivosPorArquivo = 0;

	private async pausa(): Promise<void> {
		if (this.atrasoMs > 0) await new Promise<void>((resolver) => setTimeout(resolver, this.atrasoMs));
		else await Promise.resolve();
	}

	/* --- contrato StorageAdapter --- */

	async loadData(): Promise<unknown> {
		this.chamadas.push("loadData");
		if (this.erroLoadData) throw this.erroLoadData;
		if (this.dadosBrutos === null) return null;
		return JSON.parse(this.dadosBrutos);
	}

	async saveData(dados: unknown): Promise<void> {
		this.chamadas.push("saveData");
		const texto = JSON.stringify(dados); // como o Obsidian: serializa no início da chamada
		this.contadorSave++;
		const indice = this.contadorSave;
		await this.pausa();
		if (this.falharNasChamadasDeSave.has(indice)) throw new Error(`falha simulada na chamada #${indice} de saveData`);
		if (this.falhaSaveData > 0) {
			this.falhaSaveData--;
			throw new Error("falha simulada ao gravar o data.json");
		}
		this.dadosBrutos = texto;
	}

	async readFile(caminho: string): Promise<string> {
		const c = normalizarCaminho(caminho);
		if (c === normalizarCaminho(this.caminhoDados)) {
			if (this.dadosBrutos === null) throw new Error(`ENOENT: ${c}`);
			return this.dadosBrutos;
		}
		const texto = this.arquivos.get(c);
		if (texto === undefined) throw new Error(`ENOENT: ${c}`);
		return texto;
	}

	async writeFile(caminho: string, conteudo: string): Promise<void> {
		const c = normalizarCaminho(caminho);
		this.chamadas.push(`writeFile:${c}`);
		await this.pausa();
		if (this.falhaWriteFile || this.falhasWriteFile.has(c)) throw new Error(`falha simulada em writeFile("${c}")`);
		if (c === normalizarCaminho(this.caminhoDados)) this.dadosBrutos = conteudo;
		else this.arquivos.set(c, conteudo);
	}

	async createFolder(caminho: string): Promise<void> {
		const c = normalizarCaminho(caminho);
		this.chamadas.push(`createFolder:${c}`);
		if (this.pastas.has(c)) throw new Error("Folder already exists.");
		const partes = c.split("/");
		partes.pop();
		if (!this.pastas.has(partes.join("/"))) throw new Error(`ENOENT: pasta pai inexistente de "${c}"`);
		this.pastas.add(c);
	}

	async fileExists(caminho: string): Promise<boolean> {
		const c = normalizarCaminho(caminho);
		this.chamadas.push(`fileExists:${c}`);
		if (this.falhasFileExists.has(c)) throw new Error(`falha simulada em fileExists("${c}")`);
		if (c === normalizarCaminho(this.caminhoDados)) return this.dadosBrutos !== null;
		return this.arquivos.has(c) || this.pastas.has(c);
	}

	async processFrontMatter(caminho: string, fn: (fm: FrontMatter) => void): Promise<void> {
		const c = normalizarCaminho(caminho);
		this.chamadas.push(`processFrontMatter:${c}`);
		this.aoProcessarFrontMatter?.(c);
		this.ativos++;
		this.maxAtivos = Math.max(this.maxAtivos, this.ativos);
		const doArquivo = (this.ativosPorArquivo.get(c) ?? 0) + 1;
		this.ativosPorArquivo.set(c, doArquivo);
		this.maxAtivosPorArquivo = Math.max(this.maxAtivosPorArquivo, doArquivo);
		try {
			await this.pausa();
			const restantes = this.falhasEscrita.get(c) ?? 0;
			if (restantes > 0) {
				this.falhasEscrita.set(c, restantes - 1);
				throw new Error(`falha simulada ao escrever "${c}"`);
			}
			const texto = this.arquivos.get(c);
			if (texto === undefined) throw new Error(`ENOENT: ${c}`);
			const { fm, corpo } = extrairFrontMatter(texto);
			const antes = JSON.stringify(fm);
			fn(fm); // leitura-modificação-escrita sem nenhum `await` no meio ⇒ atômica
			if (JSON.stringify(fm) !== antes) this.arquivos.set(c, montarNota(fm, corpo));
			this.finalizadas.push(`processFrontMatter:${c}`);
		} finally {
			this.ativos--;
			this.ativosPorArquivo.set(c, (this.ativosPorArquivo.get(c) ?? 1) - 1);
		}
	}

	async readFrontMatter(caminho: string): Promise<FrontMatter | null> {
		const c = normalizarCaminho(caminho);
		if (this.falhasLeitura.has(c)) throw new Error(`Frontmatter inválido em "${c}" (falha simulada)`);
		const texto = this.arquivos.get(c);
		if (texto === undefined) return null;
		return extrairFrontMatter(texto).fm;
	}

	async listStudyNotes(): Promise<string[]> {
		return [...this.arquivos.keys()].filter((k) => k.endsWith(".md")).sort();
	}

	/**
	 * Resolução de link no estilo do Obsidian (simplificada): caminho exato (com ou sem `.md`); senão, a nota cujo
	 * caminho termina no link — preferindo a da mesma pasta da origem.
	 */
	resolverLink(link: string, origem: string): string | null {
		const alvo = normalizarCaminho(link);
		if (alvo === "") return null;
		const comMd = /\.md$/i.test(alvo) ? alvo : `${alvo}.md`;
		if (this.arquivos.has(comMd)) return comMd;
		const pasta = normalizarCaminho(origem).split("/").slice(0, -1).join("/");
		const candidatos = [...this.arquivos.keys()].filter((c) => c.endsWith(`/${comMd}`)).sort();
		return candidatos.find((c) => c === `${pasta}/${comMd}`) ?? candidatos[0] ?? null;
	}

	/**
	 * Embed `![[alvo]]` como `getFirstLinkpathDest` + `getAbstractFileByPath(...) instanceof TFile`: caminho exato (ou
	 * com `.md`); senão, o arquivo de mesmo nome — preferindo a pasta da nota de origem. `null` se não existir.
	 */
	resolverEmbed(linkpath: string, origem: string): string | null {
		const alvo = normalizarCaminho(linkpath);
		if (alvo === "") return null;
		for (const exato of [alvo, `${alvo}.md`]) if (this.arquivos.has(exato)) return exato;
		const pasta = normalizarCaminho(origem).split("/").slice(0, -1).join("/");
		const candidatos = [...this.arquivos.keys()].filter((c) => c.endsWith(`/${alvo}`) || c.endsWith(`/${alvo}.md`)).sort();
		return candidatos.find((c) => c.startsWith(`${pasta}/`)) ?? candidatos[0] ?? null;
	}

	/* --- atalhos de teste --- */

	/** Cria uma nota (e as pastas pai) com frontmatter e corpo. */
	criarNota(caminho: string, fm: FrontMatter = {}, corpo = "# Nota\n"): string {
		const c = normalizarCaminho(caminho);
		const partes = c.split("/");
		partes.pop();
		let acumulado = "";
		for (const parte of partes) {
			acumulado = acumulado === "" ? parte : `${acumulado}/${parte}`;
			this.pastas.add(acumulado);
		}
		this.arquivos.set(c, Object.keys(fm).length === 0 ? corpo : montarNota(fm, corpo));
		return c;
	}

	fm(caminho: string): FrontMatter {
		const texto = this.arquivos.get(normalizarCaminho(caminho));
		if (texto === undefined) throw new Error(`nota inexistente: ${caminho}`);
		return extrairFrontMatter(texto).fm;
	}

	corpo(caminho: string): string {
		const texto = this.arquivos.get(normalizarCaminho(caminho));
		if (texto === undefined) throw new Error(`nota inexistente: ${caminho}`);
		return extrairFrontMatter(texto).corpo;
	}

	/** `data.json` persistido, parseado. */
	dadosSalvos(): DadosPlugin {
		if (this.dadosBrutos === null) throw new Error("data.json ausente");
		return JSON.parse(this.dadosBrutos) as DadosPlugin;
	}

	contarChamadas(prefixo: string): number {
		return this.chamadas.filter((c) => c.startsWith(prefixo)).length;
	}
}

/* ----------------------------------- HTTP --------------------------------- */

export type Roteiro = HttpResponse | Error | ((req: HttpRequest) => HttpResponse | Promise<HttpResponse>);

export class HttpFalso implements HttpClient {
	requisicoes: HttpRequest[] = [];
	private fila: Roteiro[] = [];

	enfileirar(...respostas: Roteiro[]): this {
		this.fila.push(...respostas);
		return this;
	}

	async requestUrl(req: HttpRequest): Promise<HttpResponse> {
		this.requisicoes.push(req);
		const proximo = this.fila.shift();
		if (proximo === undefined) throw new Error("HttpFalso: nenhuma resposta roteirizada para esta chamada");
		if (proximo instanceof Error) throw proximo;
		if (typeof proximo === "function") return proximo(req);
		return proximo;
	}

	/** Corpo JSON da n-ésima requisição. */
	corpo(indice: number): Record<string, unknown> {
		const bruto = this.requisicoes[indice]?.body;
		if (bruto === undefined) throw new Error(`requisição ${indice} sem corpo`);
		return JSON.parse(bruto) as Record<string, unknown>;
	}
}

export function resposta(status: number, corpo: unknown = {}, headers: Record<string, string> = {}): HttpResponse {
	const eTexto = typeof corpo === "string";
	return { status, headers, text: eTexto ? corpo : JSON.stringify(corpo), json: eTexto ? undefined : corpo };
}

/** Resposta 200 no formato OpenAI `chat/completions` com o conteúdo informado. */
export function respostaChat(conteudo: unknown): HttpResponse {
	const texto = typeof conteudo === "string" ? conteudo : JSON.stringify(conteudo);
	return resposta(200, { choices: [{ index: 0, message: { role: "assistant", content: texto } }] });
}

/** Promessa controlável (para simular respostas tardias). */
export function adiado<T>(): { promessa: Promise<T>; resolver: (v: T) => void; rejeitar: (e: Error) => void } {
	let resolver!: (v: T) => void;
	let rejeitar!: (e: Error) => void;
	const promessa = new Promise<T>((res, rej) => {
		resolver = res;
		rejeitar = rej;
	});
	return { promessa, resolver, rejeitar };
}

/** Cede o controle até que as microtarefas e timers imediatos pendentes rodem. */
export function cederEventLoop(ciclos = 5): Promise<void> {
	return new Promise((resolver) => {
		const passo = (restantes: number) => {
			if (restantes <= 0) resolver();
			else setImmediate(() => passo(restantes - 1));
		};
		passo(ciclos);
	});
}

/* ------------------------------ Dados de exemplo --------------------------- */

export function questoesValidas(quantidade: number): { questoes: unknown[] } {
	return {
		questoes: Array.from({ length: quantidade }, (_, i) => ({
			pergunta: `Pergunta ${i + 1}?`,
			alternativas: ["A", "B", "C", "D"],
			gabarito: i % 4,
			justificativa: `Porque ${i + 1}.`,
		})),
	};
}

export const PERGUNTA_FEYNMAN_VALIDA = { pergunta: "Explique o conceito.", criterios_esperados: ["ponto 1", "ponto 2"] };
export const CORRECAO_FEYNMAN_VALIDA = { nota: 7.5, acertos: ["a"], lacunas: ["b"], correcao: "Faltou b." };

/* ------------------------------- Fábricas ---------------------------------- */

/** Relógio controlável: sempre meio-dia LOCAL do dia informado (evita bordas de fuso/DST). */
export class Relogio {
	private data: Date;
	constructor(dia: string) {
		this.data = Relogio.meioDia(dia);
	}
	static meioDia(dia: string): Date {
		const [y, m, d] = dia.split("-").map(Number);
		return new Date(y, m - 1, d, 12, 0, 0);
	}
	definir(dia: string): void {
		this.data = Relogio.meioDia(dia);
	}
	agora = (): Date => new Date(this.data.getTime());
}

export interface AmbienteMotor {
	motor: MotorEstudo;
	storage: MemoriaStorage;
	avisos: string[];
	relogio: Relogio;
}

export function criarAmbienteMotor(
	opcoes: { dia?: string; ids?: string[]; dados?: Partial<DadosPlugin>; storage?: MemoriaStorage; depsExtra?: Partial<DepsMotor> } = {},
): AmbienteMotor {
	const storage = opcoes.storage ?? new MemoriaStorage();
	const avisos: string[] = [];
	const relogio = new Relogio(opcoes.dia ?? "2026-12-01");
	let proximo = 0;
	const ids = opcoes.ids;
	const motor = new MotorEstudo({
		storage,
		notify: (m) => avisos.push(m),
		agora: relogio.agora,
		gerarId: ids ? () => ids[Math.min(proximo++, ids.length - 1)] : () => `sessao-${++proximo}`,
		...opcoes.depsExtra,
	});
	if (opcoes.dados) Object.assign(motor.dados, opcoes.dados);
	return { motor, storage, avisos, relogio };
}

export interface AmbienteIA {
	cascata: CascataIA;
	http: HttpFalso;
	estado: DadosPlugin;
	avisos: string[];
	/** Cópia (JSON) do estado a cada chamada de `persistir`. */
	persistencias: DadosPlugin[];
	/** Ordem de eventos "persistir" × "http". */
	eventos: string[];
	relogio: Relogio;
}

export function criarAmbienteIA(
	opcoes: {
		dia?: string;
		estado?: DadosPlugin;
		ativar?: string[];
		config?: Partial<ConfigCascata>;
	} = {},
): AmbienteIA {
	const estado = opcoes.estado ?? dadosPadrao();
	const http = new HttpFalso();
	const avisos: string[] = [];
	const persistencias: DadosPlugin[] = [];
	const eventos: string[] = [];
	const relogio = new Relogio(opcoes.dia ?? "2026-12-01");

	// Ativa e completa os provedores pedidos (chave + modelo), sem tocar nos demais.
	for (const id of opcoes.ativar ?? []) {
		const p = estado.provedoresIA.find((x) => x.id === id);
		if (!p) throw new Error(`provedor de teste inexistente: ${id}`);
		p.ativo = true;
		if (p.modelo === "") p.modelo = `modelo-${id}`;
		if (id !== "ollama-local" && p.apiKey === "") p.apiKey = `chave-${id}`;
	}

	const httpRegistrado: HttpClient = {
		requestUrl: (req) => {
			eventos.push(`http:${req.url}`);
			return http.requestUrl(req);
		},
	};

	const cascata = new CascataIA({
		http: httpRegistrado,
		estado: () => estado,
		persistir: async () => {
			eventos.push("persistir");
			persistencias.push(JSON.parse(JSON.stringify(estado)) as DadosPlugin);
		},
		hoje: () => diaCivilHoje(relogio.agora()),
		agora: relogio.agora,
		notify: (m) => avisos.push(m),
		esperar: async () => undefined,
		...opcoes.config,
	});
	return { cascata, http, estado, avisos, persistencias, eventos, relogio };
}

/* ===================== Motor Kumon-Feynman (testes puros) ===================== */

/** Gerador determinístico de ids para `deps.generateId`. */
export function geradorIds(prefixo = "id"): () => string {
	let n = 0;
	return () => `${prefixo}-${++n}`;
}

/**
 * Invariantes da DELTA_SPEC §6.2 checadas em todo resultado de `dispatch` produzido pelos simuladores de teste.
 * Lança `Error` descritivo na primeira violação.
 */
export function verificarInvariantesKF(res: EngineResultSemSessao): void {
	const falhar = (msg: string): never => {
		throw new Error(`Invariante violada: ${msg}`);
	};
	if (res.stateChanged) {
		if (res.effects[0]?.tipo !== "PERSISTIR_ESTADO") falhar("effects[0] deve ser PERSISTIR_ESTADO quando stateChanged");
		const temPendente = res.nextOutbox.some((e) => e.status === "PENDENTE");
		if (temPendente && res.effects[1]?.tipo !== "PROCESSAR_OUTBOX") falhar("PROCESSAR_OUTBOX deve seguir PERSISTIR_ESTADO");
	}
	if (res.effects.some((e) => (e as { tipo: string }).tipo === "CHAMAR_IA")) falhar("effects nunca carrega PendingEffect executável");
	if (!res.nextOutbox.every((e) => e.status !== "CONCLUIDO")) falhar("outbox com efeito CONCLUIDO");
	if (new Set(res.nextOutbox.map((e) => e.effectId)).size !== res.nextOutbox.length) falhar("effectId duplicado na outbox");
	const s = res.nextState;
	if (s?.bateriaAtual) {
		if (s.faseAtual === "N1" && s.bateriaAtual.length !== 3) falhar("N1 exige 3 slots");
		if ((s.faseAtual === "N2" || s.faseAtual === "N3") && s.bateriaAtual.length !== 5) falhar(`${s.faseAtual} exige 5 slots`);
		if (s.faseAtual === "N3" && s.bateriaAtual[4]?.origem !== "FRONTEIRA") falhar("N3 exige FRONTEIRA no slot 4");
	}
	if (s?.faseAtual === "FEYNMAN" && s.feynmanPerguntas.length !== 3) falhar("FEYNMAN exige 3 perguntas");
	if (s && (s.dominioAtual < 0 || s.dominioAtual > 5)) falhar("dominioAtual fora de 0..5");
}

/** Comportamento configurável do tutor falso (respostas da "IA" por convenção de texto). */
export interface ComportamentoTutor {
	/** Avaliações do diagnóstico. */
	diagnostico: [boolean, boolean];
	/** Índice correto da micro-checagem. */
	microCheckCorreto: 0 | 1 | 2;
	/** Resposta de item é correta se contiver este texto. */
	itemCorretoSe: string;
	/** Pré-Execução aprovada se o texto contiver isto. */
	preAprovadaSe: string;
	/** Feynman aprovado se a resposta contiver isto. */
	feynmanAprovadoSe: string;
	/** Caça-erro aprovado se a resposta contiver isto. */
	cacaErroAprovadoSe: string;
	/** Questão do simulado correta se a resposta contiver isto. */
	simuladoCorretoSe: string;
	/** Força repetição de enunciados nas N primeiras gerações de Gate. */
	gatesRepetidos: number;
	/** Falhas técnicas a injetar por operação (consumidas em ordem). */
	falhasTecnicas: Partial<Record<OperacaoIA, number>>;
}

/** Simula o `data.json` + controller num ambiente 100% puro: roteia actions, aplica resultados e "executa" a outbox. */
export class SimuladorKF {
	kumonFeynman: Record<string, KumonFeynmanSaveState> = {};
	moduloProgress: Record<string, ModuloProgressState> = {};
	outbox: PendingEffect[] = [];
	recompensasAplicadasIds: string[] = [];
	/** Frontmatter aplicado por nota (efeitos ATUALIZAR_FRONTMATTER / srpg_dominio confirmados). */
	frontmatter = new Map<string, Record<string, unknown>>();
	/** Ordem das escritas de frontmatter confirmadas. */
	escritas: Array<{ notaPath: string; campos: Record<string, unknown> }> = [];
	xp = 0;
	hp: Record<string, number> = {};
	resultados: EngineResultSemSessao[] = [];
	errosTecnicos: string[] = [];
	ms = Date.UTC(2026, 0, 10, 12);
	readonly gerarId = geradorIds("kf");
	private contadorGate = 0;
	tutor: ComportamentoTutor = {
		diagnostico: [false, false],
		microCheckCorreto: 0,
		itemCorretoSe: "certo",
		preAprovadaSe: "ok",
		feynmanAprovadoSe: "causal",
		cacaErroAprovadoSe: "erro",
		simuladoCorretoSe: "certo",
		gatesRepetidos: 0,
		falhasTecnicas: {},
	};

	agoraIso(): string {
		this.ms += 60_000;
		return new Date(this.ms).toISOString();
	}

	estado(notaPath: string): KumonFeynmanSaveState {
		const estado = this.kumonFeynman[notaPath];
		if (!estado) throw new Error(`sem sessão para ${notaPath}`);
		return estado;
	}

	/** Rota: sessão/módulo do escopo da action (como o controller real faz). */
	private rotear(acao: EngineAction, notaPath?: string): { estado: KumonFeynmanSaveState | null; modulo: ModuloProgressState | null } {
		let estado: KumonFeynmanSaveState | null = notaPath ? (this.kumonFeynman[notaPath] ?? null) : null;
		let materia: string | undefined;
		const sessionId = (acao as { sessionId?: string }).sessionId;
		const gateCycleId = (acao as { gateCycleId?: string }).gateCycleId;
		const effectId = (acao as { effectId?: string }).effectId;
		if (acao.tipo === "INICIAR_BLOCO") {
			materia = acao.materiaModulo;
			estado = this.kumonFeynman[acao.notaPath] ?? null;
		}
		if (sessionId) estado = Object.values(this.kumonFeynman).find((e) => e.sessionId === sessionId) ?? null;
		if (gateCycleId) materia = Object.values(this.moduloProgress).find((m) => m.gateCycleId === gateCycleId)?.materiaModulo;
		if (effectId && !sessionId && !gateCycleId) {
			const efeito = this.outbox.find((e) => e.effectId === effectId);
			if (efeito?.scope.startsWith("SESSION:")) {
				const sid = efeito.scope.slice("SESSION:".length);
				estado = Object.values(this.kumonFeynman).find((e) => e.sessionId === sid) ?? null;
			} else if (efeito?.scope.startsWith("MODULE:")) {
				materia = efeito.scope.slice("MODULE:".length);
			}
		}
		materia ??= estado?.materiaModulo;
		return { estado, modulo: materia ? (this.moduloProgress[materia] ?? null) : null };
	}

	despachar(acao: EngineAction, notaPath?: string): EngineResultSemSessao {
		const { estado, modulo } = this.rotear(acao, notaPath);
		const res = dispatch(estado, modulo, this.outbox, { recompensasAplicadasIds: this.recompensasAplicadasIds }, acao, {
			nowIso: this.agoraIso(),
			generateId: this.gerarId,
		});
		verificarInvariantesKF(res);
		this.resultados.push(res);
		if (res.stateChanged) {
			if (res.nextState) this.kumonFeynman[res.nextState.notaPath] = res.nextState;
			if (res.nextModuloState) this.moduloProgress[res.nextModuloState.materiaModulo] = res.nextModuloState;
			this.outbox = res.nextOutbox;
			this.recompensasAplicadasIds = res.nextRecompensasAplicadasIds;
		}
		for (const efeito of res.effects) if (efeito.tipo === "EXIBIR_ERRO_TECNICO") this.errosTecnicos.push(efeito.mensagem);
		return res;
	}

	pendentes(operacao?: OperacaoIA): Array<Extract<PendingEffect, { tipo: "CHAMAR_IA" }>> {
		return this.outbox.filter(
			(e): e is Extract<PendingEffect, { tipo: "CHAMAR_IA" }> =>
				e.tipo === "CHAMAR_IA" && e.status === "PENDENTE" && (operacao === undefined || e.payload.operacao === operacao),
		);
	}

	/** Resposta do tutor falso para um `CHAMAR_IA` (mapeada para a action de resultado correlacionada). */
	respostaPara(efeito: Extract<PendingEffect, { tipo: "CHAMAR_IA" }>): EngineAction {
		const p = efeito.payload;
		const effectId = efeito.effectId;
		const t = this.tutor;
		switch (p.operacao) {
			case "gerarDiagnostico":
				return {
					tipo: "DIAGNOSTICO_GERADO",
					effectId,
					sessionId: p.sessionId,
					questoes: [
						{ id: "d1", nivel: 1, enunciado: "Diag 1", gabaritoInterno: "g1" },
						{ id: "d2", nivel: 2, enunciado: "Diag 2", gabaritoInterno: "g2" },
					],
				};
			case "avaliarDiagnostico":
				return { tipo: "RESULTADO_DIAGNOSTICO", effectId, sessionId: p.sessionId, avaliacoes: [...t.diagnostico] as [boolean, boolean] };
			case "gerarPonteIntuitiva":
				return {
					tipo: "PONTE_GERADA",
					effectId,
					sessionId: p.sessionId,
					ponte: {
						analogia: "Analogia",
						limitesRegra: "Limites",
						microCheck: { pergunta: "Micro?", opcoes: ["a", "b", "c"], indiceCorreto: t.microCheckCorreto, explicacao: "Explicação" },
						tentativas: 0,
						concluida: false,
						feedbackAtual: "",
					},
				};
			case "gerarBateria": {
				const total = p.args.nivel === 1 ? 3 : 5;
				return {
					tipo: "BATERIA_GERADA",
					effectId,
					sessionId: p.sessionId,
					nivel: p.args.nivel,
					itens: Array.from({ length: total }, (_, i) => ({
						enunciado: `N${p.args.nivel} item ${i} (${effectId})`,
						origem: "ATUAL" as const,
						notaOrigemPath: p.args.notaPath,
						gabaritoInterno: `gab ${i}`,
					})),
				};
			}
			case "avaliarPreExecucao": {
				const aprovada = p.args.texto.includes(t.preAprovadaSe);
				return { tipo: "RESULTADO_PRE_EXECUCAO", effectId, sessionId: p.sessionId, nivel: p.args.nivel, aprovada, feedback: aprovada ? "Boa." : "Incompleto.", exemploModelo: "Modelo" };
			}
			case "avaliarRespostaItem": {
				const correta = p.args.resposta.includes(t.itemCorretoSe);
				return {
					tipo: "RESULTADO_AVALIACAO_ITEM",
					effectId,
					sessionId: p.sessionId,
					slotIndex: p.args.slotIndex,
					correta,
					feedback: correta ? "Correto." : "Revise.",
					...(correta ? {} : { microDica: "Dica", exemploParalelo: "Exemplo", coConstrucaoPassos: ["Passo 1", "Passo 2"], lacuna: "Lacuna X" }),
				};
			}
			case "gerarItemSubstituto":
				return { tipo: "ITEM_SUBSTITUTO_GERADO", effectId, sessionId: p.sessionId, slotIndex: p.args.slotIndex, enunciado: `Substituto ${p.args.slotIndex}`, gabaritoInterno: "gs" };
			case "avaliarFeynman": {
				const aprovado = p.args.resposta.includes(t.feynmanAprovadoSe);
				return { tipo: "RESULTADO_FEYNMAN", effectId, sessionId: p.sessionId, indice: p.args.indice, aprovado, notaCausal: aprovado ? 5 : 1, lacunaDetectada: aprovado ? "" : `Lacuna F${p.args.indice}`, feedbackTutor: aprovado ? "Causal." : "Faltou o porquê.", respostaModelo: `Modelo F${p.args.indice}` };
			}
			case "gerarVariacaoFeynman":
				return { tipo: "VARIACAO_FEYNMAN_GERADA", effectId, sessionId: p.sessionId, indice: p.args.indice, perguntaVariacao: `Variação ${p.args.indice}`, respostaModelo: `Modelo V${p.args.indice}` };
			case "gerarGateModulo": {
				const repetir = this.contadorGate < t.gatesRepetidos;
				const lote = repetir ? 0 : ++this.contadorGate + 1000;
				if (repetir) this.contadorGate++;
				const notas = p.args.notasModulo.map((n) => n.path);
				return {
					tipo: "GATE_GERADO",
					effectId,
					gateCycleId: p.gateCycleId,
					cacaErro: { textoComErro: "Texto com erro", explicacaoGabarito: "Gabarito" },
					simulado: Array.from({ length: 5 }, (_, i) => ({ enunciado: `Simulado ${lote}-${i}`, notaOrigemPath: notas[i % Math.max(1, notas.length)] ?? "", gabaritoInterno: "g" })),
				};
			}
			case "avaliarCacaErro": {
				const ok = p.args.resposta.includes(t.cacaErroAprovadoSe);
				return { tipo: "RESULTADO_CACA_ERRO", effectId, gateCycleId: p.gateCycleId, identificouErro: ok, explicouCausa: ok, apresentouCorrecao: ok, feedback: ok ? "Achou." : "Não achou." };
			}
			case "avaliarSimuladoModulo":
				return {
					tipo: "RESULTADO_SIMULADO_MODULO",
					effectId,
					gateCycleId: p.gateCycleId,
					resultadosSimulado: p.args.respostas.map((resposta, indice) => ({ indice, correta: resposta.includes(t.simuladoCorretoSe), notaOrigemPath: p.args.questoes[indice].notaOrigemPath, explicacao: "" })),
				};
		}
	}

	/** Executa UM efeito pendente (como o controller): IA → action de resultado; frontmatter/recompensa → EFEITO_CONCLUIDO. */
	executar(efeito: PendingEffect): void {
		if (efeito.tipo === "CHAMAR_IA") {
			const restantes = this.tutor.falhasTecnicas[efeito.payload.operacao] ?? 0;
			if (restantes > 0) {
				this.tutor.falhasTecnicas[efeito.payload.operacao] = restantes - 1;
				this.despachar({ tipo: "EFEITO_FALHOU", effectId: efeito.effectId, motivo: "REDE", mensagem: "offline" });
				return;
			}
			this.despachar(this.respostaPara(efeito));
			return;
		}
		if (efeito.tipo === "ATUALIZAR_FRONTMATTER") {
			const { notaPath, ...campos } = efeito.payload;
			const atual = this.frontmatter.get(notaPath) ?? {};
			if (typeof campos.srpg_dominio === "number") campos.srpg_dominio = Math.max(Number(atual.srpg_dominio ?? 0), campos.srpg_dominio);
			this.frontmatter.set(notaPath, { ...atual, ...campos });
			this.escritas.push({ notaPath, campos });
		} else {
			const chave = efeito.recompensaChave;
			if (!this.recompensasAplicadasIds.includes(chave)) {
				const p = efeito.payload;
				if (p.campo === "xp") this.xp += p.xpDelta;
				else if (p.campo === "hpPercentual") {
					const sid = efeito.scope.slice("SESSION:".length);
					const nota = p.notaPath ?? Object.values(this.kumonFeynman).find((e) => e.sessionId === sid)?.notaPath ?? sid;
					this.hp[nota] = p.hpAlvoPercentual;
				} else {
					const atual = this.frontmatter.get(p.notaPath) ?? {};
					this.frontmatter.set(p.notaPath, { ...atual, srpg_dominio: Math.max(Number(atual.srpg_dominio ?? 0), p.valorFinal) });
					this.escritas.push({ notaPath: p.notaPath, campos: { srpg_dominio: p.valorFinal } });
				}
			}
		}
		this.despachar({ tipo: "EFEITO_CONCLUIDO", effectId: efeito.effectId });
	}

	/** Drena a outbox (efeitos PENDENTE, em ordem) até esvaziar ou atingir `limite` execuções. */
	processar(limite = 500): void {
		for (let i = 0; i < limite; i++) {
			const proximo = this.outbox.find((e) => e.status === "PENDENTE");
			if (!proximo) return;
			this.executar(proximo);
		}
		throw new Error("processar: limite de execuções atingido (loop?)");
	}

	/** Drena apenas os efeitos externos (frontmatter/recompensas), mantendo os CHAMAR_IA pendentes. */
	processarExternos(): void {
		for (;;) {
			const proximo = this.outbox.find((e) => e.status === "PENDENTE" && e.tipo !== "CHAMAR_IA");
			if (!proximo) return;
			this.executar(proximo);
		}
	}

	iniciar(notaPath: string, materiaModulo = "Física::Mecânica", extras: Partial<Extract<EngineAction, { tipo: "INICIAR_BLOCO" }>> = {}): EngineResultSemSessao {
		return this.despachar({
			tipo: "INICIAR_BLOCO",
			notaPath,
			materiaModulo,
			blocoNumero: 1,
			dominioFrontmatter: 0,
			textoNota: "Texto curto com $x^2$.",
			candidatasIntercalacao: [],
			...extras,
		});
	}

	/** Resolve a bateria atual respondendo cada slot com `resposta(slot)` (aplica efeitos após cada resposta). */
	resolverBateria(notaPath: string, resposta: (slotIndex: number, item: ItemBateria) => string | "DICA"): void {
		for (let guarda = 0; guarda < 100; guarda++) {
			this.processar();
			const estado = this.estado(notaPath);
			const nivel = estado.faseAtual;
			if ((nivel !== "N1" && nivel !== "N2" && nivel !== "N3") || !estado.bateriaAtual) return;
			const item = estado.bateriaAtual[estado.indiceSlotAtual];
			if (!item || item.statusResolucao !== "PENDENTE") return;
			const r = resposta(estado.indiceSlotAtual, item);
			this.despachar(r === "DICA" ? { tipo: "PEDIR_DICA_SLOT" } : { tipo: "SUBMETER_RESPOSTA_ITEM", resposta: r }, notaPath);
			this.processar();
			const depois = this.estado(notaPath);
			if (depois.faseAtual !== nivel || depois.bateriaAtual !== null && depois.bateriaAtual[0]?.id !== estado.bateriaAtual[0]?.id) return;
		}
	}
}
