/**
 * Infraestrutura de testes (NÃO entra no bundle do plugin): stubs em memória de `StorageAdapter` e
 * `HttpClient`. Permite rodar toda a lógica em Node 22 via `npm test`, sem importar o runtime `obsidian`.
 */

import { CascataIA, type ConfigCascata } from "./ai";
import { diaCivilHoje } from "./dates";
import { MotorEstudo, type DepsMotor } from "./engine";
import { extrairFrontMatter, montarNota } from "./frontmatter";
import { normalizarCaminho } from "./notas";
import { dadosPadrao } from "./storage";
import type { DadosPlugin, FrontMatter, HttpClient, HttpRequest, HttpResponse, StorageAdapter } from "./types";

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
	/** Se `true`, TODO `writeFile` falha (ex.: backup do data.json). */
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
