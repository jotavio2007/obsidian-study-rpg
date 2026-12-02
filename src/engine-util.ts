/**
 * Motor Kumon-Feynman — constantes, hashing FNV-1a, intercalação determinística, detecção do Modo Denso e
 * helpers do rascunho de despacho (outbox/recompensas). Módulo 100% PURO: não importa `ai.ts` nem o Obsidian.
 */

import type {
	CandidataIntercalacao,
	ChamadaIAPayload,
	EngineEffect,
	EscopoEfeito,
	FaseSessao,
	FrontmatterUpdatePayload,
	KumonFeynmanSaveState,
	ModuloProgressState,
	MotivoReteste,
	OperacaoIA,
	PendingEffect,
	RecompensaPayload,
	SlotIntercalado,
	StatusResolucaoItem,
	StatusValidacao,
} from "./types";

/* ------------------------------- Caps (§3.1) ------------------------------- */

export const CAP_TENTATIVAS_TECNICAS = 3;
export const CAP_TENTATIVAS_PONTE = 2;
export const CAP_TENTATIVAS_PRE_EXECUCAO = 2;
export const CAP_FALHAS_SLOT = 3;
export const CAP_BATERIAS_POR_NIVEL = 2;
export const CAP_TENTATIVAS_FEYNMAN = 2;
export const CAP_TENTATIVAS_CACA_ERRO = 2;
export const CAP_TENTATIVAS_SIMULADO = 2;
/** 1ª geração + 1 tentativa alternativa; depois `permitirReutilizacao: true` (§3.5 "Política de Hashes"). */
export const GERACOES_GATE_SEM_REUSO = 2;

export const SLOTS_POR_NIVEL: Readonly<Record<1 | 2 | 3, number>> = { 1: 3, 2: 5, 3: 5 };
export const META_POR_NIVEL: Readonly<Record<1 | 2 | 3, number>> = { 1: 3, 2: 4, 3: 4 };
export const SLOT_FRONTEIRA = 4;

export const XP_SLOT = 10;
export const XP_BONUS = 30;
export const XP_BONUS_MODULO = 50;
export const DOMINIO_MAXIMO = 5;
export const BLOCOS_PARA_GATE = 3;
export const QUESTOES_SIMULADO_MODULO = 5;
export const ACERTOS_MINIMOS_SIMULADO = 4;
export const QUESTOES_PROVA_PROFICIENCIA = 5;
export const ACERTOS_MINIMOS_PROVA = 4;
export const NOTAS_MAX_PROFICIENCIA = 5;
export const PALAVRAS_MINIMAS_MODO_DENSO = 400;
export const BLOCOS_CODIGO_MAXIMOS_MODO_DENSO = 3;
export const MAX_HASHES_QUESTOES = 2000;
export const MAX_RECOMPENSAS_APLICADAS = 5000;

/** As 3 perguntas Feynman FIXAS (§3.3). */
export const PERGUNTAS_FEYNMAN_FIXAS: readonly [string, string, string] = [
	"Por que este método, estrutura ou regra funciona aqui e não outro parecido?",
	"Quando este método ou regra falha, deixa de valer ou encontra uma exceção?",
	"Como este conceito se conecta mecanicamente a um bloco anterior ou pré-requisito?",
];

/** Resposta enviada a `avaliarRespostaItem` quando o estudante toca em "Pedir Dica" (conta como falha: §3.2). */
export const MARCADOR_PEDIDO_DE_DICA = "[PEDIDO_DE_DICA]";

/** `textoNota` vazio no payload ⇒ o controller hidrata com o texto ATUAL da nota antes da chamada (o motor não lê o vault). */
export const TEXTO_NOTA_HIDRATADO = "";

/* ------------------------------ FNV-1a 32-bit ------------------------------ */

function bytesUtf8(texto: string): number[] {
	const bytes: number[] = [];
	for (const caractere of texto) {
		const c = caractere.codePointAt(0) ?? 0;
		if (c < 0x80) bytes.push(c);
		else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
		else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
		else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
	}
	return bytes;
}

/** FNV-1a 32-bit sobre os bytes UTF-8 (`offset basis = 0x811c9dc5`, `prime = 0x01000193`, `>>> 0`). */
export function fnv1a32(texto: string): number {
	let hash = 0x811c9dc5;
	for (const byte of bytesUtf8(texto)) {
		hash ^= byte;
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash >>> 0;
}

/** Normalização de enunciado (§3.2): lowercase → trim → colapso de whitespace → remoção de pontuação Unicode. */
export function normalizarEnunciado(enunciado: string): string {
	return enunciado
		.toLowerCase()
		.trim()
		.replace(/\s+/g, " ")
		.replace(/\p{P}/gu, "");
}

/** Hash (hex, 8 dígitos) de `${notaOrigemPath}:${enunciadoNormalizado}` usado em `hashesQuestoesUsadas`. */
export function hashQuestao(notaOrigemPath: string, enunciado: string): string {
	return fnv1a32(`${notaOrigemPath}:${normalizarEnunciado(enunciado)}`).toString(16).padStart(8, "0");
}

/* ---------------------------- Datas ISO (texto) ---------------------------- */

const ISO_8601 = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

export function ehIsoValida(valor: unknown): valor is string {
	return typeof valor === "string" && ISO_8601.test(valor);
}

/* ------------------------- Intercalação (§3.2) ----------------------------- */

/**
 * Plano determinístico de slots INTERCALADOS para N2/N3 (`blocoNumero >= 2`): ordena as candidatas por
 * (1) `retesteAtivo`, (2) `ultimaAtualizacao` mais antiga (`""`/inválida depois das datas ISO válidas) e
 * (3) FNV-1a de `${notaPath}:${blocoNumero}`; 1 candidata ⇒ slot 0; `>= 2` ⇒ slots 0 e 1.
 */
export function planejarIntercalacao(
	candidatas: readonly CandidataIntercalacao[],
	notaAtual: string,
	blocoNumero: number,
): SlotIntercalado[] {
	if (blocoNumero < 2) return [];
	const vistas = new Set<string>();
	const elegiveis: Array<{ notaPath: string; reteste: boolean; data: string; hash: number }> = [];
	for (const c of candidatas) {
		if (typeof c.notaPath !== "string" || c.notaPath === "" || c.notaPath === notaAtual || vistas.has(c.notaPath)) continue;
		vistas.add(c.notaPath);
		elegiveis.push({
			notaPath: c.notaPath,
			reteste: c.retesteAtivo === true,
			data: ehIsoValida(c.ultimaAtualizacao) ? c.ultimaAtualizacao : "",
			hash: fnv1a32(`${c.notaPath}:${blocoNumero}`),
		});
	}
	elegiveis.sort((a, b) => {
		if (a.reteste !== b.reteste) return a.reteste ? -1 : 1;
		if (a.data !== b.data) {
			if (a.data === "") return 1;
			if (b.data === "") return -1;
			return a.data < b.data ? -1 : 1;
		}
		if (a.hash !== b.hash) return a.hash - b.hash;
		return a.notaPath < b.notaPath ? -1 : a.notaPath > b.notaPath ? 1 : 0;
	});
	return elegiveis.slice(0, 2).map((c, slotIndex) => ({ slotIndex, notaOrigemPath: c.notaPath }));
}

/* ----------------------------- Modo Denso (§3.6) --------------------------- */

const MARCADORES_EXATAS = ["$", "\\frac", "\\ce{", "\\sum", "\\int", "\\begin{"];

/** `(a)` >= 400 palavras **E** `(b)` zero marcadores de fórmula e < 3 blocos de código ```. */
export function detectarModoDenso(texto: string): boolean {
	const palavras = texto.split(/\s+/).filter((p) => p !== "").length;
	if (palavras < PALAVRAS_MINIMAS_MODO_DENSO) return false;
	if (MARCADORES_EXATAS.some((m) => texto.includes(m))) return false;
	const cercas = (texto.match(/^[ \t]*```/gm) ?? []).length;
	return Math.ceil(cercas / 2) < BLOCOS_CODIGO_MAXIMOS_MODO_DENSO;
}

/* ------------------------------- Pontuação --------------------------------- */

export function pontua(status: StatusResolucaoItem): boolean {
	return status === "INDEPENDENTE" || status === "SUBSTITUTO_OK";
}

/* ---------------------------- Rascunho de despacho ------------------------- */

/**
 * Cópia de trabalho de um `dispatch`: os reducers mutam APENAS o rascunho (clonado das entradas), o que mantém
 * `dispatch` puro — as entradas nunca são alteradas.
 */
export interface Rascunho {
	estado: KumonFeynmanSaveState | null;
	modulo: ModuloProgressState | null;
	outbox: PendingEffect[];
	aplicadas: string[];
	erros: EngineEffect[];
	nowIso: string;
	gerarId: () => string;
}

export function clonar<T>(valor: T): T {
	return valor === null || valor === undefined ? valor : (JSON.parse(JSON.stringify(valor)) as T);
}

export function escopoSessao(estado: KumonFeynmanSaveState): EscopoEfeito {
	return `SESSION:${estado.sessionId}`;
}

export function escopoModulo(materiaModulo: string): EscopoEfeito {
	return `MODULE:${materiaModulo}`;
}

function novoId(r: Rascunho): string {
	for (let i = 0; i < 1000; i++) {
		const id = r.gerarId();
		if (id !== "" && !r.outbox.some((e) => e.effectId === id)) return id;
	}
	throw new Error("generateId não produziu um effectId único");
}

export function enfileirarIA(r: Rascunho, scope: EscopoEfeito, payload: ChamadaIAPayload): void {
	r.outbox.push({ effectId: novoId(r), scope, tipo: "CHAMAR_IA", payload, status: "PENDENTE", tentativasTecnicas: 0 });
}

export function enfileirarFrontmatter(r: Rascunho, scope: EscopoEfeito, payload: FrontmatterUpdatePayload): void {
	r.outbox.push({ effectId: novoId(r), scope, tipo: "ATUALIZAR_FRONTMATTER", payload, status: "PENDENTE", tentativasTecnicas: 0 });
}

/** Chave já aplicada (`recompensasAplicadasIds`) ou em voo na outbox (§3.5: guarda anti-duplicação). */
export function recompensaRegistrada(r: Rascunho, chave: string): boolean {
	if (r.aplicadas.includes(chave)) return true;
	return r.outbox.some((e) => e.tipo === "APLICAR_RECOMPENSA" && e.recompensaChave === chave);
}

/** Enfileira `APLICAR_RECOMPENSA` somente se a chave ainda não foi aplicada nem está em voo. `true` se enfileirou. */
export function enfileirarRecompensa(r: Rascunho, scope: EscopoEfeito, chave: string, payload: RecompensaPayload): boolean {
	if (recompensaRegistrada(r, chave)) return false;
	// Destino explícito (extensão de `RecompensaPayload`): sobrevive à troca de sessão da nota.
	let destino: RecompensaPayload = payload;
	if (payload.campo === "hpPercentual" && payload.notaPath === undefined && r.estado) destino = { ...payload, notaPath: r.estado.notaPath };
	if (payload.campo === "xp" && payload.materiaModulo === undefined) {
		const materiaModulo = scope.startsWith("MODULE:") ? scope.slice("MODULE:".length) : r.estado?.materiaModulo;
		if (materiaModulo) destino = { ...payload, materiaModulo };
	}
	r.outbox.push({
		effectId: novoId(r),
		scope,
		tipo: "APLICAR_RECOMPENSA",
		payload: destino,
		status: "PENDENTE",
		tentativasTecnicas: 0,
		recompensaChave: chave,
	});
	return true;
}

/** Registra uma chave diretamente como aplicada (sem efeito externo), com limite FIFO. */
export function registrarAplicada(r: Rascunho, chave: string): void {
	if (r.aplicadas.includes(chave)) return;
	r.aplicadas.push(chave);
	while (r.aplicadas.length > MAX_RECOMPENSAS_APLICADAS) r.aplicadas.shift();
}

/** Há um `CHAMAR_IA` (PENDENTE ou FALHOU) desta operação no escopo? Bloqueia submissões duplicadas (double-tap). */
export function chamadaEmVoo(
	r: Rascunho,
	scope: EscopoEfeito,
	operacao: OperacaoIA,
	filtro: (payload: ChamadaIAPayload) => boolean = () => true,
): boolean {
	return r.outbox.some(
		(e) => e.tipo === "CHAMAR_IA" && e.scope === scope && e.payload.operacao === operacao && e.status !== "CONCLUIDO" && filtro(e.payload),
	);
}

/** Remove da outbox os `CHAMAR_IA` de um escopo (sessão substituída / ciclo de Gate encerrado). */
export function podarChamadasDoEscopo(r: Rascunho, scope: EscopoEfeito): void {
	r.outbox = r.outbox.filter((e) => !(e.tipo === "CHAMAR_IA" && e.scope === scope));
}

export function adicionarMotivo(estado: KumonFeynmanSaveState, motivo: MotivoReteste): void {
	if (!estado.retesteMotivos.includes(motivo)) estado.retesteMotivos.push(motivo);
}

export function removerMotivos(estado: KumonFeynmanSaveState, motivos: readonly MotivoReteste[]): void {
	estado.retesteMotivos = estado.retesteMotivos.filter((m) => !motivos.includes(m));
}

export function adicionarLacuna(estado: KumonFeynmanSaveState, lacuna: string | undefined): void {
	const t = (lacuna ?? "").trim();
	if (t !== "" && !estado.lacunasDetectadas.includes(t)) estado.lacunasDetectadas.push(t);
}

export function clampDominio(valor: unknown): number {
	if (typeof valor !== "number" || !Number.isFinite(valor)) return 0;
	return Math.min(DOMINIO_MAXIMO, Math.max(0, Math.trunc(valor)));
}

/* -------------------------- Correlação assíncrona -------------------------- */

export type EfeitoChamada = Extract<PendingEffect, { tipo: "CHAMAR_IA" }>;
export type PayloadDe<O extends OperacaoIA> = Extract<ChamadaIAPayload, { operacao: O }>;

/**
 * Correlação obrigatória (§6.1.2/§6.1.3): localiza o `CHAMAR_IA` `effectId` da `operacao` cujo identificador de escopo
 * (`sessionId`/`gateCycleId`) é `idEscopo` e o REMOVE da outbox no mesmo rascunho (poda no mesmo commit do resultado).
 * Resultado sem efeito correspondente (atrasado, duplicado, de outro ciclo) devolve `null` e nada é alterado.
 */
export function consumirChamada<O extends OperacaoIA>(
	r: Rascunho,
	effectId: unknown,
	operacao: O,
	idEscopo: unknown,
	filtro: (payload: PayloadDe<O>) => boolean = () => true,
): (EfeitoChamada & { payload: PayloadDe<O> }) | null {
	if (typeof effectId !== "string" || typeof idEscopo !== "string" || idEscopo === "") return null;
	const indice = r.outbox.findIndex((e) => e.effectId === effectId);
	if (indice < 0) return null;
	const efeito = r.outbox[indice];
	if (efeito.tipo !== "CHAMAR_IA" || efeito.payload.operacao !== operacao) return null;
	const id = "sessionId" in efeito.payload ? efeito.payload.sessionId : efeito.payload.gateCycleId;
	if (id !== idEscopo || !filtro(efeito.payload as PayloadDe<O>)) return null;
	r.outbox.splice(indice, 1);
	return efeito as EfeitoChamada & { payload: PayloadDe<O> };
}

/* --------------------- Status pedagógicos ↔ frontmatter -------------------- */

/** Altera `mecanica`; transições para `OK`/`Reteste` são espelhadas no frontmatter (`srpg_mecanica`). */
export function definirMecanica(r: Rascunho, estado: KumonFeynmanSaveState, valor: StatusValidacao): void {
	if (estado.mecanica === valor) return;
	estado.mecanica = valor;
	if (valor !== "Pendente") enfileirarFrontmatter(r, escopoSessao(estado), { notaPath: estado.notaPath, srpg_mecanica: valor });
}

/** Altera `conceito`; transições para `OK`/`Reteste` são espelhadas no frontmatter (`srpg_conceito`). */
export function definirConceito(r: Rascunho, estado: KumonFeynmanSaveState, valor: StatusValidacao): void {
	if (estado.conceito === valor) return;
	estado.conceito = valor;
	if (valor !== "Pendente") enfileirarFrontmatter(r, escopoSessao(estado), { notaPath: estado.notaPath, srpg_conceito: valor });
}

export function textoSeguro(valor: unknown, limite = 20000): string {
	return typeof valor === "string" ? valor.slice(0, limite) : "";
}

export function nivelDaFase(fase: FaseSessao): 1 | 2 | 3 | null {
	return fase === "N1" ? 1 : fase === "N2" ? 2 : fase === "N3" ? 3 : null;
}

export function faseDoNivel(nivel: 1 | 2 | 3): "N1" | "N2" | "N3" {
	return nivel === 1 ? "N1" : nivel === 2 ? "N2" : "N3";
}
