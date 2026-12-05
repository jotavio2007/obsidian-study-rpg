/**
 * Persistência: filas de serialização, estado padrão, sanitização e recuperação de `loadData()`
 * (SPEC §2.1 e §2.3). Módulo puro: fala com o disco apenas através de `StorageAdapter`.
 */

import { parseDataCivil } from "./dates";
import { resolverIsPrivate, resolverNivelPrivacidade, validarDocRevision } from "./contract-validator";
import { missoesVazias } from "./math";
import { limparTexto, nomeMateriaValido, normalizarCaminho, normalizarDificuldade } from "./notas";
import { estruturasKumonFeynmanPadrao, sanitizarEstruturasKumonFeynman } from "./storage-kumon-feynman";
import {
	MAX_SESSOES_PROCESSADAS,
	ORQUESTRADOR_MODO_PADRAO,
	SCHEMA_VERSION,
	URL_ORQUESTRADOR_PADRAO,
	type ConfigOrquestrador,
	type DadosPlugin,
	type EntradaFilaSyncRag,
	type FrontMatter,
	type MissoesDia,
	type Notificar,
	type NotaEsperada,
	type ProvedorIA,
	type RegraPasta,
	type SessaoRotina,
	type SnapshotGlobal,
	type StorageAdapter,
	type SyncRagEstado,
	type TransacaoPendente,
} from "./types";
import { descreverErro, ehObjeto } from "./util";

/* ------------------------------ Filas serializadas ------------------------- */

/**
 * Executa tarefas assíncronas estritamente uma de cada vez, na ordem de chegada.
 * Uma tarefa que falha rejeita apenas a SUA promessa; a fila segue para a próxima.
 */
export class FilaSerial {
	private cauda: Promise<void> = Promise.resolve();

	executar<T>(tarefa: () => Promise<T>): Promise<T> {
		const execucao = this.cauda.then(tarefa);
		this.cauda = execucao.then(
			() => undefined,
			() => undefined,
		);
		return execucao;
	}
}

/** Uma `FilaSerial` por chave (ex.: `file.path`), descartada quando fica ociosa. */
export class FilasPorChave {
	private readonly mapa = new Map<string, { fila: FilaSerial; ativos: number }>();

	executar<T>(chave: string, tarefa: () => Promise<T>): Promise<T> {
		let entrada = this.mapa.get(chave);
		if (!entrada) {
			entrada = { fila: new FilaSerial(), ativos: 0 };
			this.mapa.set(chave, entrada);
		}
		const atual = entrada;
		atual.ativos++;
		return atual.fila.executar(tarefa).finally(() => {
			atual.ativos--;
			if (atual.ativos === 0 && this.mapa.get(chave) === atual) this.mapa.delete(chave);
		});
	}

	get tamanho(): number {
		return this.mapa.size;
	}
}

/**
 * Decora um `StorageAdapter` para garantir (SPEC §2.3):
 *  - `saveQueue`: toda chamada de `saveData` é serializada;
 *  - `frontmatterQueues`: `processFrontMatter` (e `writeFile`) serializados por `file.path`.
 * Todos os módulos do plugin usam este decorador, nunca o adaptador cru.
 */
export class ArmazenamentoSerial implements StorageAdapter {
	readonly saveQueue = new FilaSerial();
	readonly frontmatterQueues = new FilasPorChave();

	constructor(private readonly base: StorageAdapter) {}

	get caminhoDados(): string {
		return this.base.caminhoDados;
	}

	loadData(): Promise<unknown> {
		return this.base.loadData();
	}

	saveData(dados: unknown): Promise<void> {
		return this.saveQueue.executar(() => this.base.saveData(dados));
	}

	/**
	 * Commit ATÔMICO de snapshot (DELTA_SPEC §1.2 e §6.1.3). Dentro da `saveQueue` (nenhuma outra gravação intercala):
	 *  1. `preparar()` monta o objeto COMPLETO a gravar a partir do estado vivo daquele instante;
	 *  2. grava-o com UMA chamada de `saveData`;
	 *  3. SOMENTE após a confirmação executa `confirmar()` (que aplica o snapshot em memória).
	 * Se a gravação falhar, `confirmar` nunca roda: nada parcial é confirmado e o erro é propagado ao chamador.
	 */
	salvarTransacional<T>(preparar: () => { dados: unknown; confirmar: () => T }): Promise<T> {
		return this.saveQueue.executar(async () => {
			const { dados, confirmar } = preparar();
			await this.base.saveData(dados);
			return confirmar();
		});
	}

	readFile(caminho: string): Promise<string> {
		return this.base.readFile(caminho);
	}

	writeFile(caminho: string, conteudo: string): Promise<void> {
		return this.frontmatterQueues.executar(normalizarCaminho(caminho), () => this.base.writeFile(caminho, conteudo));
	}

	createFolder(caminho: string): Promise<void> {
		return this.base.createFolder(caminho);
	}

	fileExists(caminho: string): Promise<boolean> {
		return this.base.fileExists(caminho);
	}

	processFrontMatter(caminho: string, fn: (fm: FrontMatter) => void): Promise<void> {
		return this.frontmatterQueues.executar(normalizarCaminho(caminho), () => this.base.processFrontMatter(caminho, fn));
	}

	readFrontMatter(caminho: string): Promise<FrontMatter | null> {
		return this.base.readFrontMatter(caminho);
	}

	listStudyNotes(): Promise<string[]> {
		return this.base.listStudyNotes();
	}

	resolverLink(link: string, origem: string): string | null {
		return this.base.resolverLink ? this.base.resolverLink(link, origem) : null;
	}

	resolverEmbed(linkpath: string, notaPath: string): string | null {
		return this.base.resolverEmbed ? this.base.resolverEmbed(linkpath, notaPath) : null;
	}
}

/* ------------------------------- Estado padrão ----------------------------- */

export function provedoresPadrao(): ProvedorIA[] {
	const base = { apiKey: "", ativo: false, esgotadoHoje: false, validadoEm: null };
	return [
		{
			id: "gemini",
			nome: "Google AI Studio (Gemini)",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
			modelo: "",
			...base,
		},
		{ id: "groq", nome: "Groq Cloud", baseUrl: "https://api.groq.com/openai/v1", modelo: "", ...base },
		{ id: "openrouter", nome: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", modelo: "", ...base },
		{
			id: "ollama-local",
			nome: "Ollama (Termux: localhost · PC: IP)",
			baseUrl: "http://localhost:11434/v1",
			modelo: "qwen2.5:3b",
			...base,
		},
	];
}

/** Estado inicial (SPEC §2.1 + DELTA_SPEC §4: `schemaVersion: 2`, `srpg_motor: "v2"`), sempre uma cópia nova. */
export function dadosPadrao(): DadosPlugin {
	return {
		...estruturasKumonFeynmanPadrao(),
		schemaVersion: SCHEMA_VERSION,
		xpGeral: 0,
		streakDias: 0,
		ultimoEstudo: null,
		escudos: 0,
		ultimoMarcoEscudoXp: 0,
		diaFolgaSemana: null,
		sessoesProcessadas: [],
		transacoesPendentes: [],
		missoesDia: missoesVazias(null),
		regrasPasta: [{ pasta: "Calculo", materia: "calculo", dificuldadePadrao: "media", notebookUrl: "" }],
		provedoresIA: provedoresPadrao(),
		dataResetProvedores: null,
		materias: { calculo: { xp: 0 } },
		orquestrador: { url: URL_ORQUESTRADOR_PADRAO, orchestratorMode: ORQUESTRADOR_MODO_PADRAO, enableCloudPlanner: true },
		privacidadePadrao: "privado",
		syncRag: { nextSyncRevision: 0, fila: [], pendingDeletionDocIds: [], reindexSessionId: null },
		sessoesRotina: {},
	};
}

/**
 * Apelido documentado de `dadosPadrao()` (nome usado pelo PROMPT v55, Fase 0.2).
 * O nome canônico no repositório é `dadosPadrao()`; este apelido existe só para
 * compatibilidade com a nomenclatura do prompt e devolve o mesmo estado inicial.
 */
export function criarEstadoPadrao(): DadosPlugin {
	return dadosPadrao();
}

/* -------------------------------- Sanitização ------------------------------ */

function inteiro(valor: unknown, padrao: number, minimo = 0, maximo = Number.MAX_SAFE_INTEGER): number {
	if (typeof valor !== "number" || !Number.isFinite(valor)) return padrao;
	return Math.min(maximo, Math.max(minimo, Math.trunc(valor)));
}

function booleano(valor: unknown, padrao: boolean): boolean {
	return typeof valor === "boolean" ? valor : padrao;
}

function dataOuNula(valor: unknown): string | null {
	return typeof valor === "string" && parseDataCivil(valor) ? valor : null;
}

function sanitizarMissoes(bruto: unknown): MissoesDia {
	const padrao = missoesVazias(null);
	if (!ehObjeto(bruto)) return padrao;
	return {
		...bruto,
		data: dataOuNula(bruto.data),
		resgateConcluido: booleano(bruto.resgateConcluido, false),
		praticaConcluida: booleano(bruto.praticaConcluida, false),
		avancoConcluido: booleano(bruto.avancoConcluido, false),
		bonusReclamado: booleano(bruto.bonusReclamado, false),
	};
}

function sanitizarProvedores(bruto: unknown): ProvedorIA[] {
	if (!Array.isArray(bruto)) return provedoresPadrao();
	const padroes = new Map(provedoresPadrao().map((p) => [p.id, p]));
	const vistos = new Set<string>();
	const saida: ProvedorIA[] = [];
	bruto.forEach((item, indice) => {
		if (!ehObjeto(item)) return;
		let id = limparTexto(item.id) ?? `custom-${indice + 1}`;
		while (vistos.has(id)) id = `${id}-x`;
		vistos.add(id);
		const padrao = padroes.get(id);
		saida.push({
			...item,
			id,
			nome: limparTexto(item.nome) ?? padrao?.nome ?? id,
			baseUrl: typeof item.baseUrl === "string" ? item.baseUrl : (padrao?.baseUrl ?? ""),
			apiKey: typeof item.apiKey === "string" ? item.apiKey : "",
			modelo: typeof item.modelo === "string" ? item.modelo : (padrao?.modelo ?? ""),
			ativo: booleano(item.ativo, false),
			esgotadoHoje: booleano(item.esgotadoHoje, false),
			validadoEm: typeof item.validadoEm === "string" ? item.validadoEm : null,
		});
	});
	return saida;
}

function sanitizarRegras(bruto: unknown): RegraPasta[] {
	if (!Array.isArray(bruto)) return dadosPadrao().regrasPasta;
	const saida: RegraPasta[] = [];
	for (const item of bruto) {
		if (!ehObjeto(item)) continue;
		const pasta = typeof item.pasta === "string" ? normalizarCaminho(item.pasta) : "";
		if (pasta === "") continue;
		saida.push({
			...item,
			pasta,
			materia: typeof item.materia === "string" ? item.materia.trim() : "",
			dificuldadePadrao: normalizarDificuldade(item.dificuldadePadrao) ?? "media",
			notebookUrl: typeof item.notebookUrl === "string" ? item.notebookUrl.trim() : "",
		});
	}
	return saida;
}

function sanitizarMaterias(bruto: unknown): Record<string, { xp: number }> {
	if (!ehObjeto(bruto)) return dadosPadrao().materias;
	const saida: Record<string, { xp: number }> = {};
	for (const [nome, valor] of Object.entries(bruto)) {
		if (!nomeMateriaValido(nome)) continue;
		const objeto = ehObjeto(valor) ? valor : {};
		saida[nome] = { ...objeto, xp: inteiro(objeto.xp, 0) };
	}
	return saida;
}

/** Sanitiza a config do Orquestrador: URL fora de `http://127.0.0.1:8000` volta ao padrão. */
function sanitizarOrquestrador(bruto: unknown): ConfigOrquestrador {
	const padrao: ConfigOrquestrador = { url: URL_ORQUESTRADOR_PADRAO, orchestratorMode: ORQUESTRADOR_MODO_PADRAO, enableCloudPlanner: true };
	if (!ehObjeto(bruto)) return padrao;
	let url = padrao.url;
	if (typeof bruto.url === "string") {
		try {
			const u = new URL(bruto.url);
			if (u.protocol === "http:" && u.hostname === "127.0.0.1" && u.port === "8000") url = bruto.url;
		} catch {
			// URL inválida: mantém o padrão.
		}
	}
	return {
		url,
		orchestratorMode:
			bruto.orchestratorMode === "local" || bruto.orchestratorMode === "cloud" || bruto.orchestratorMode === "auto"
				? bruto.orchestratorMode
				: padrao.orchestratorMode,
		enableCloudPlanner: typeof bruto.enableCloudPlanner === "boolean" ? bruto.enableCloudPlanner : true,
	};
}

/** Sanitiza o estado da sincronização RAG: revisões inválidas voltam a 0; entradas malformadas saem da fila. */
function sanitizarSyncRag(bruto: unknown): SyncRagEstado {
	const padrao: SyncRagEstado = { nextSyncRevision: 0, fila: [], pendingDeletionDocIds: [], reindexSessionId: null };
	if (!ehObjeto(bruto)) return padrao;
	const nextSyncRevision =
		typeof bruto.nextSyncRevision === "number" && Number.isSafeInteger(bruto.nextSyncRevision) && bruto.nextSyncRevision >= 0
			? bruto.nextSyncRevision
			: 0;
	const fila: EntradaFilaSyncRag[] = [];
	if (Array.isArray(bruto.fila)) {
		for (const item of bruto.fila) {
			if (!ehObjeto(item)) continue;
			if (typeof item.docId !== "string" || item.docId === "") continue;
			if (!Number.isSafeInteger(item.docRevision) || (item.docRevision as number) < 0) continue;
			if (!Number.isSafeInteger(item.operationSequence)) continue;
			if (item.op !== "ingest" && item.op !== "delete") continue;
			if (typeof item.contentHash !== "string") continue;
			if (item.status !== "pendente" && item.status !== "enviado" && item.status !== "confirmado") continue;
			if (typeof item.updatedAt !== "number" || !Number.isFinite(item.updatedAt)) continue;
			fila.push(item as unknown as EntradaFilaSyncRag);
		}
	}
	const pendingDeletionDocIds = Array.isArray(bruto.pendingDeletionDocIds)
		? [...new Set(bruto.pendingDeletionDocIds.filter((d): d is string => typeof d === "string" && d !== ""))]
		: [];
	return {
		nextSyncRevision,
		fila,
		pendingDeletionDocIds,
		reindexSessionId: typeof bruto.reindexSessionId === "string" && bruto.reindexSessionId !== "" ? bruto.reindexSessionId : null,
	};
}

/** Sessões de Treino & Rotina malformadas são descartadas (nunca propagam `NaN`/`undefined` ao motor). */
function sanitizarSessoesRotina(bruto: unknown): Record<string, SessaoRotina> {
	if (!ehObjeto(bruto)) return {};
	const estados = new Set(["active", "paused", "completed", "abandoned"]);
	const saida: Record<string, SessaoRotina> = {};
	for (const [chave, item] of Object.entries(bruto)) {
		if (!ehObjeto(item)) continue;
		if (typeof item.sessionId !== "string" || item.sessionId === "" || item.sessionId !== chave) continue;
		if (typeof item.startedAtMs !== "number" || !Number.isFinite(item.startedAtMs) || item.startedAtMs < 0) continue;
		if (typeof item.civilStartDate !== "string" || !parseDataCivil(item.civilStartDate)) continue;
		if (typeof item.referenceTimezone !== "string" || item.referenceTimezone === "") continue;
		if (typeof item.state !== "string" || !estados.has(item.state)) continue;
		if (!Array.isArray(item.processedEventIds) || !item.processedEventIds.every((e) => typeof e === "string" && e !== "")) continue;
		saida[chave] = {
			sessionId: item.sessionId,
			startedAtMs: item.startedAtMs,
			civilStartDate: item.civilStartDate,
			referenceTimezone: item.referenceTimezone,
			state: item.state as SessaoRotina["state"],
			processedEventIds: [...new Set(item.processedEventIds)],
		};
	}
	return saida;
}

function sanitizarSnapshot(bruto: unknown): SnapshotGlobal | null {
	if (!ehObjeto(bruto)) return null;
	for (const chave of ["xpGeral", "streakDias", "escudos", "ultimoMarcoEscudoXp"] as const) {
		if (typeof bruto[chave] !== "number" || !Number.isFinite(bruto[chave])) return null;
	}
	const snapshot: SnapshotGlobal = {
		xpGeral: inteiro(bruto.xpGeral, 0),
		streakDias: inteiro(bruto.streakDias, 0),
		ultimoEstudo: dataOuNula(bruto.ultimoEstudo),
		escudos: inteiro(bruto.escudos, 0, 0, 2),
		ultimoMarcoEscudoXp: inteiro(bruto.ultimoMarcoEscudoXp, 0),
		missoesDia: sanitizarMissoes(bruto.missoesDia),
	};
	if (typeof bruto.materiaXp === "number" && Number.isFinite(bruto.materiaXp)) {
		snapshot.materiaXp = inteiro(bruto.materiaXp, 0);
	}
	return snapshot;
}

function sanitizarNotasEsperadas(bruto: unknown): NotaEsperada[] | null {
	if (!Array.isArray(bruto)) return null;
	const saida: NotaEsperada[] = [];
	for (const item of bruto) {
		if (!ehObjeto(item)) return null;
		const notePath = limparTexto(item.notePath);
		if (notePath === null || typeof item.expectedNivelDominio !== "number") return null;
		const revisao = item.expectedUltimaRevisao;
		if (revisao !== null && dataOuNula(revisao) === null) return null;
		saida.push({
			notePath,
			expectedNivelDominio: inteiro(item.expectedNivelDominio, 0, 0, 5),
			expectedUltimaRevisao: revisao === null ? null : (revisao as string),
		});
	}
	return saida;
}

/** Valida uma transação pendente lida do disco; `null` se estiver malformada (não pode ser reconciliada). */
export function sanitizarTransacao(bruto: unknown): TransacaoPendente | null {
	if (!ehObjeto(bruto)) return null;
	const sessionId = limparTexto(bruto.sessionId);
	const materia = limparTexto(bruto.materia);
	const snapshotGlobal = sanitizarSnapshot(bruto.snapshotGlobal);
	const notasEsperadas = sanitizarNotasEsperadas(bruto.notasEsperadas);
	if (sessionId === null || materia === null || !snapshotGlobal || !notasEsperadas) return null;
	return {
		sessionId,
		tipo: bruto.tipo === "prova" ? "prova" : "sessao",
		materia,
		snapshotGlobal,
		notasEsperadas,
		timestamp: typeof bruto.timestamp === "number" && Number.isFinite(bruto.timestamp) ? bruto.timestamp : 0,
	};
}

export interface ResultadoSanitizacao {
	dados: DadosPlugin;
	avisos: string[];
}

/**
 * Mescla o conteúdo lido com o estado padrão: chaves ausentes recebem o padrão; chaves existentes
 * (inclusive as desconhecidas, para compatibilidade futura) são preservadas; valores com tipo
 * inválido são corrigidos para nunca propagar `NaN`/`undefined` para o motor.
 */
export function sanitizarDados(bruto: Record<string, unknown>): ResultadoSanitizacao {
	const padrao = dadosPadrao();
	const avisos: string[] = [];

	const pendentesBrutos = Array.isArray(bruto.transacoesPendentes) ? bruto.transacoesPendentes : [];
	const transacoesPendentes: TransacaoPendente[] = [];
	for (const item of pendentesBrutos) {
		const tx = sanitizarTransacao(item);
		if (tx) transacoesPendentes.push(tx);
		else avisos.push("Uma transação pendente malformada foi descartada.");
	}

	const sessoes = Array.isArray(bruto.sessoesProcessadas)
		? bruto.sessoesProcessadas.filter((s): s is string => typeof s === "string" && s !== "")
		: [];

	// Dia de folga fora de 0..6 é inválido ⇒ null (nunca "clampar" para um dia de folga inexistente).
	const folgaBruta = bruto.diaFolgaSemana;
	const diaFolgaSemana =
		typeof folgaBruta === "number" && Number.isInteger(folgaBruta) && folgaBruta >= 0 && folgaBruta <= 6 ? folgaBruta : null;

	// Migração não-destrutiva v1 (v1.1.1) → v2: as chaves Kumon-Feynman ausentes recebem o padrão; o resto é preservado.
	const kumonFeynman = sanitizarEstruturasKumonFeynman(bruto, avisos);

	const dados = {
		...bruto,
		...kumonFeynman,
		schemaVersion: SCHEMA_VERSION,
		xpGeral: inteiro(bruto.xpGeral, padrao.xpGeral),
		streakDias: inteiro(bruto.streakDias, padrao.streakDias),
		ultimoEstudo: dataOuNula(bruto.ultimoEstudo),
		escudos: inteiro(bruto.escudos, padrao.escudos, 0, 2),
		ultimoMarcoEscudoXp: inteiro(bruto.ultimoMarcoEscudoXp, padrao.ultimoMarcoEscudoXp),
		diaFolgaSemana,
		sessoesProcessadas: sessoes.slice(-MAX_SESSOES_PROCESSADAS),
		transacoesPendentes,
		missoesDia: sanitizarMissoes(bruto.missoesDia),
		regrasPasta: sanitizarRegras(bruto.regrasPasta),
		provedoresIA: sanitizarProvedores(bruto.provedoresIA),
		dataResetProvedores: dataOuNula(bruto.dataResetProvedores),
		materias: sanitizarMaterias(bruto.materias),
		orquestrador: sanitizarOrquestrador(bruto.orquestrador),
		privacidadePadrao: resolverNivelPrivacidade(bruto.privacidadePadrao),
		syncRag: sanitizarSyncRag(bruto.syncRag),
		sessoesRotina: sanitizarSessoesRotina(bruto.sessoesRotina),
	} as DadosPlugin;

	return { dados, avisos };
}

/* ---------------------------- Carga com recuperação ------------------------ */

export interface OpcoesCarga {
	notify: Notificar;
	agora?: () => Date;
}

export type MotivoBloqueio = "schema-futuro" | "leitura";

export interface ResultadoCarga {
	dados: DadosPlugin;
	/** `true` ⇒ o motor NÃO deve mutar nem gravar nada (protege dados de versões mais novas / ilegíveis). */
	bloqueado: boolean;
	motivoBloqueio: MotivoBloqueio | null;
	origem: "padrao" | "arquivo" | "recuperado";
	backup: string | null;
	avisos: string[];
}

/**
 * `loadData()` com recuperação (SPEC §2.3):
 *  - arquivo ausente ⇒ estado padrão (`schemaVersion: 2`);
 *  - `schemaVersion` 1 (v1.1.1) ou ausente ⇒ migração não-destrutiva para o schema 2 (DELTA_SPEC §4);
 *  - JSON inválido ⇒ copia o conteúdo para `data.json.invalid.<timestamp>` via `StorageAdapter`,
 *    exibe `Notice` e inicia com o padrão;
 *  - `schemaVersion > 2` ⇒ bloqueia mutações e avisa que o plugin está desatualizado;
 *  - chaves ausentes ⇒ mescla com o padrão preservando as existentes.
 * Falhas de leitura que NÃO são JSON inválido também bloqueiam: nunca sobrescrevemos um
 * `data.json` que simplesmente não conseguimos ler.
 */
export async function carregarDados(storage: StorageAdapter, opcoes: OpcoesCarga): Promise<ResultadoCarga> {
	const agora = opcoes.agora ?? (() => new Date());
	let bruto: unknown;

	try {
		bruto = await storage.loadData();
	} catch (erro) {
		if (!(erro instanceof SyntaxError)) {
			opcoes.notify(
				`Study RPG: não foi possível ler o data.json (${descreverErro(erro)}). ` +
					"Para proteger seus dados, o plugin ficará somente leitura nesta sessão.",
			);
			return {
				dados: dadosPadrao(),
				bloqueado: true,
				motivoBloqueio: "leitura",
				origem: "padrao",
				backup: null,
				avisos: [descreverErro(erro)],
			};
		}
		return recuperarCorrompido(storage, opcoes, agora, descreverErro(erro));
	}

	if (bruto === null || bruto === undefined) {
		return { dados: dadosPadrao(), bloqueado: false, motivoBloqueio: null, origem: "padrao", backup: null, avisos: [] };
	}

	if (!ehObjeto(bruto)) {
		return recuperarCorrompido(storage, opcoes, agora, "o conteúdo não é um objeto JSON");
	}

	if (typeof bruto.schemaVersion === "number" && bruto.schemaVersion > SCHEMA_VERSION) {
		opcoes.notify(
			`Study RPG: o data.json usa o schema v${bruto.schemaVersion}, mais novo que o suportado (v${SCHEMA_VERSION}). ` +
				"O plugin está desatualizado: atualize-o. Alterações estão bloqueadas para não corromper seus dados.",
		);
		const { dados, avisos } = sanitizarDados(bruto);
		dados.schemaVersion = bruto.schemaVersion;
		return { dados, bloqueado: true, motivoBloqueio: "schema-futuro", origem: "arquivo", backup: null, avisos };
	}

	const { dados, avisos } = sanitizarDados(bruto);
	return { dados, bloqueado: false, motivoBloqueio: null, origem: "arquivo", backup: null, avisos };
}

async function recuperarCorrompido(
	storage: StorageAdapter,
	opcoes: OpcoesCarga,
	agora: () => Date,
	motivo: string,
): Promise<ResultadoCarga> {
	const destino = `${storage.caminhoDados}.invalid.${agora().getTime()}`;
	let conteudo = "";
	try {
		conteudo = await storage.readFile(storage.caminhoDados);
		await storage.writeFile(destino, conteudo);
	} catch (erro) {
		opcoes.notify(
			`Study RPG: data.json inválido e a cópia de segurança falhou (${descreverErro(erro)}). ` +
				"O plugin ficará somente leitura para não destruir o arquivo original.",
		);
		return {
			dados: dadosPadrao(),
			bloqueado: true,
			motivoBloqueio: "leitura",
			origem: "padrao",
			backup: null,
			avisos: [motivo],
		};
	}
	opcoes.notify(
		`Study RPG: o data.json estava inválido (${motivo}). Uma cópia foi salva em "${destino}" e o plugin iniciou com dados padrão.`,
	);
	return {
		dados: dadosPadrao(),
		bloqueado: false,
		motivoBloqueio: null,
		origem: "recuperado",
		backup: destino,
		avisos: [motivo],
	};
}

/* ========================================================================== */
/* v1.3.0 — Fase 2: Sincronizador RAG (PROMPT v55, Seção 2)                    */
/* ========================================================================== */

/** Janela em que uma gravação de `srpg_id` feita pelo sincronizador é ignorada pelo observador de notas. */
export const ESCRITA_PROPRIA_JANELA_MS = 10_000;

/** Pasta de memória IA: notas aqui nunca entram no RAG nem disparam invalidação. */
export const PASTA_MEMORIA_IA = "_Memoria_IA/";

/** Nota Markdown elegível para o RAG: `.md`, fora de `_Memoria_IA/` e de `.obsidian/`. */
export function ehNotaElegivelParaRag(caminho: string): boolean {
	const c = normalizarCaminho(caminho);
	if (!c.endsWith(".md")) return false;
	if (c.startsWith(PASTA_MEMORIA_IA) || c.includes(`/${PASTA_MEMORIA_IA}`)) return false;
	if (c.startsWith(".obsidian/") || c.includes("/.obsidian/")) return false;
	return true;
}

export interface DepsSincronizadorRag {
	storage: ArmazenamentoSerial;
	/** Estado vivo do plugin (fonte de `syncRag`). */
	lerEstado: () => DadosPlugin;
	/** Persiste o estado vivo (ex.: `engine.persistir()`). */
	persistir: () => Promise<void>;
	gerarId: () => string;
	agoraMs: () => number;
	/** Dispara `POST /v1/rag/reindex` (`action: "invalidate"`) no backend. */
	aoInvalidarReindex?: (docIds: string[]) => Promise<void>;
}

export type ResultadoNotaAlterada = "invalidado" | "sem-reindex" | "ignorado" | "ignorado-proprio";

/**
 * Sincronizador RAG (`src/storage.ts`, Fase 2): `srpg_id` via `frontmatterQueues`,
 * reserva concorrente/crash-safe de `nextSyncRevision` serializada por mutex
 * (`FilaSerial`) com guarda monotônica `max(persistido, carregado)`, persistida na
 * mesma operação durável que enfileira a operação; `pendingDeletionDocIds`
 * persistente; invalidação de reindexação ativa sem loop de autoinvalidação;
 * manifesto paginado contíguo só para `isPrivate === false`.
 *
 * A validação de `docRevision` é a de `validarDocRevision` (contract-validator,
 * Fase 0) — reutilizada, nunca duplicada com outra semântica.
 */
export class SincronizadorRag {
	private readonly filaReserva = new FilaSerial();
	private readonly escritasProprias = new Map<string, number>();

	constructor(private readonly deps: DepsSincronizadorRag) {}

	/**
	 * Garante `srpg_id` na nota (cria um UUID quando ausente/inválido) via
	 * `processFrontMatter` — serializado por caminho pelas `frontmatterQueues`.
	 * A gravação é marcada como própria para o observador de notas ignorá-la.
	 */
	async garantirSrpgId(caminho: string): Promise<{ docId: string; criado: boolean }> {
		const c = normalizarCaminho(caminho);
		let docId = "";
		let criado = false;
		this.marcarEscritaPropria(c);
		await this.deps.storage.processFrontMatter(c, (fm) => {
			const atual = typeof fm["srpg_id"] === "string" ? (fm["srpg_id"] as string) : "";
			if (atual !== "") {
				docId = atual;
				return;
			}
			docId = this.deps.gerarId();
			fm["srpg_id"] = docId;
			criado = true;
		});
		return { docId, criado };
	}

	/**
	 * Enfileira uma operação RAG com reserva atômica de revisão: dentro do mutex,
	 * lê o `nextSyncRevision` persistido em disco, aplica a guarda monotônica
	 * `max(persistido, carregado)`, incrementa, muta o estado vivo e persiste na
	 * mesma operação durável. Se a persistência falhar, a mutação é revertida
	 * (retry seguro, sem duplicar a operação nem consumir a revisão).
	 */
	async enfileirar(op: {
		docId: string;
		op: "ingest" | "delete";
		contentHash: string;
		docRevision?: number;
	}): Promise<EntradaFilaSyncRag> {
		return this.filaReserva.executar(async () => {
			const estado = this.deps.lerEstado();
			const sync = estado.syncRag;
			const persistido = await this.lerNextSyncRevisionPersistido();
			const revisao = Math.max(sync.nextSyncRevision, persistido) + 1;
			const docRevision = op.docRevision ?? revisao;
			const ultimo = [...sync.fila].reverse().find((e) => e.docId === op.docId);
			const validacao = validarDocRevision(docRevision, ultimo ? { latest_revision: ultimo.docRevision, deleted_revision: 0, is_deleted: false, is_private: false } : null);
			if (!validacao.ok) throw new Error(`docRevision inválido para "${op.docId}": ${validacao.erro}`);
			const entrada: EntradaFilaSyncRag = {
				docId: op.docId,
				docRevision,
				operationSequence: revisao,
				op: op.op,
				contentHash: op.contentHash,
				status: "pendente",
				updatedAt: this.deps.agoraMs(),
			};
			const antes = JSON.parse(JSON.stringify(sync)) as SyncRagEstado;
			sync.nextSyncRevision = revisao;
			sync.fila.push(entrada);
			if (op.op === "delete" && !sync.pendingDeletionDocIds.includes(op.docId)) {
				sync.pendingDeletionDocIds.push(op.docId);
			}
			try {
				await this.deps.persistir();
			} catch (erro) {
				Object.assign(sync, antes);
				throw erro;
			}
			return entrada;
		});
	}

	/** Marca operações como enviadas/confirmadas (muta + persiste, com rollback em falha). */
	async marcarStatus(operationSequence: number, status: "enviado" | "confirmado"): Promise<void> {
		await this.mutarEPersistir((sync) => {
			const entrada = sync.fila.find((e) => e.operationSequence === operationSequence);
			if (entrada) entrada.status = status;
		});
	}

	/** Remove o docId de `pendingDeletionDocIds` após a confirmação remota da remoção. */
	async confirmarRemocao(docId: string): Promise<void> {
		await this.mutarEPersistir((sync) => {
			sync.pendingDeletionDocIds = sync.pendingDeletionDocIds.filter((d) => d !== docId);
		});
	}

	/** Inicia/encerra a sessão de reindexação ativa (persistido junto ao estado). */
	async definirReindexSessionId(sessionId: string | null): Promise<void> {
		await this.mutarEPersistir((sync) => {
			sync.reindexSessionId = sessionId;
		});
	}

	/**
	 * Observador de notas (chamado pelo `vault.on("modify")` em `main.ts`): durante
	 * uma reindexação ativa, dispara `POST /v1/rag/reindex` (`action: "invalidate"`)
	 * quando uma nota Markdown elegível muda — ignorando `_Memoria_IA/`, `.obsidian/`,
	 * binários e gravações de `srpg_id` feitas pelo próprio sincronizador.
	 */
	async notaAlterada(caminho: string): Promise<ResultadoNotaAlterada> {
		const c = normalizarCaminho(caminho);
		if (this.ehEscritaPropria(c)) return "ignorado-proprio";
		if (!ehNotaElegivelParaRag(c)) return "ignorado";
		const estado = this.deps.lerEstado();
		if (estado.syncRag.reindexSessionId === null) return "sem-reindex";
		if (!this.deps.aoInvalidarReindex) return "sem-reindex";
		const fm = await this.deps.storage.readFrontMatter(c).catch(() => null);
		const docId = typeof fm?.["srpg_id"] === "string" && fm["srpg_id"] !== "" ? (fm["srpg_id"] as string) : c;
		await this.deps.aoInvalidarReindex([docId]);
		return "invalidado";
	}

	/**
	 * Manifesto paginado contíguo da reindexação — SÓ para `isPrivate === false`.
	 * Páginas estáveis sobre a lista ordenada de notas; cada entrada traz o
	 * `docId` (`srpg_id` ou o caminho) e a última `docRevision` conhecida.
	 */
	async manifestoPaginado(
		pagina: number,
		tamanhoPagina: number,
		isPrivate: unknown,
	): Promise<
		| { ok: true; pagina: number; tamanhoPagina: number; total: number; totalPaginas: number; entradas: Array<{ docId: string; caminho: string; docRevision: number }> }
		| { ok: false; motivo: "privacidade"; mensagem: string }
	> {
		if (resolverIsPrivate(isPrivate)) {
			return { ok: false, motivo: "privacidade", mensagem: "Manifesto de reindexação só existe para documentos públicos (isPrivate === false)." };
		}
		const estado = this.deps.lerEstado();
		const revisaoPorDoc = new Map<string, number>();
		for (const entrada of estado.syncRag.fila) {
			revisaoPorDoc.set(entrada.docId, Math.max(revisaoPorDoc.get(entrada.docId) ?? 0, entrada.docRevision));
		}
		const caminhos = (await this.deps.storage.listStudyNotes()).filter(ehNotaElegivelParaRag).sort();
		const total = caminhos.length;
		const totalPaginas = Math.max(1, Math.ceil(total / Math.max(1, tamanhoPagina)));
		const paginaSegura = Math.min(Math.max(0, pagina), totalPaginas - 1);
		const fatia = caminhos.slice(paginaSegura * tamanhoPagina, (paginaSegura + 1) * tamanhoPagina);
		const entradas: Array<{ docId: string; caminho: string; docRevision: number }> = [];
		for (const caminho of fatia) {
			const fm = await this.deps.storage.readFrontMatter(caminho).catch(() => null);
			const docId = typeof fm?.["srpg_id"] === "string" && fm["srpg_id"] !== "" ? (fm["srpg_id"] as string) : caminho;
			entradas.push({ docId, caminho, docRevision: revisaoPorDoc.get(docId) ?? revisaoPorDoc.get(caminho) ?? 0 });
		}
		return { ok: true, pagina: paginaSegura, tamanhoPagina, total, totalPaginas, entradas };
	}

	/** `nextSyncRevision` persistido em disco (0 quando o `data.json` não existe). */
	private async lerNextSyncRevisionPersistido(): Promise<number> {
		try {
			const bruto = await this.deps.storage.loadData();
			if (!ehObjeto(bruto)) return 0;
			const { dados } = sanitizarDados(bruto as Record<string, unknown>);
			return dados.syncRag.nextSyncRevision;
		} catch {
			return 0;
		}
	}

	/** Aplica uma mutação no `syncRag` vivo e persiste; em falha, reverte a mutação. */
	private async mutarEPersistir(mutacao: (sync: SyncRagEstado) => void): Promise<void> {
		const sync = this.deps.lerEstado().syncRag;
		const antes = JSON.parse(JSON.stringify(sync)) as SyncRagEstado;
		mutacao(sync);
		try {
			await this.deps.persistir();
		} catch (erro) {
			Object.assign(sync, antes);
			throw erro;
		}
	}

	private marcarEscritaPropria(caminho: string): void {
		this.escritasProprias.set(normalizarCaminho(caminho), this.deps.agoraMs());
	}

	private ehEscritaPropria(caminho: string): boolean {
		const marcadoEm = this.escritasProprias.get(normalizarCaminho(caminho));
		if (marcadoEm === undefined) return false;
		if (this.deps.agoraMs() - marcadoEm > ESCRITA_PROPRIA_JANELA_MS) {
			this.escritasProprias.delete(normalizarCaminho(caminho));
			return false;
		}
		return true;
	}
}
