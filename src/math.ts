/**
 * Motor matemático e regras de jogo (SPEC §3 e §4.1). Módulo PURO: sem I/O, sem relógio implícito.
 * Toda função recebe `hoje` (YYYY-MM-DD) como argumento, o que a torna determinística e testável.
 */

import {
	adicionarDiasCivis,
	diasCivisEntre,
	normalizarDataFrontmatter,
	weekdayCivil,
} from "./dates";
import type { Dificuldade, MissoesDia, SnapshotGlobal, TipoSessao } from "./types";

/* ------------------------------- Constantes ------------------------------- */

export const XP_BASE: Readonly<Record<TipoSessao, number>> = {
	revisao: 25,
	exercicios: 50,
	feynman: 75,
	simulado: 150,
};

/** `XP_base` de consolação da Prova de Proficiência reprovada (SPEC §4.4). */
export const XP_BASE_PROVA_REPROVADA = 75;

export const M_DIFICULDADE: Readonly<Record<Dificuldade, number>> = {
	facil: 1.0,
	media: 1.25,
	dificil: 1.5,
};

/** Intervalo ideal (dias) por `nivel_dominio` 0..5 (SPEC §3.3). O nível 0 tem intervalo de 2 dias. */
export const INTERVALOS_DIAS: readonly number[] = [2, 3, 7, 15, 30, 60];

export const NIVEL_DOMINIO_MAXIMO = 5;
/** Nível a partir do qual um tópico conta como "dominado" no Mapa e na promoção. */
export const NIVEL_DOMINADO = 2;
export const LIMIAR_APROVACAO = 0.75;
export const BONUS_MISSOES_XP = 50;
export const XP_POR_ESCUDO = 500;
export const ESCUDOS_MAXIMOS = 2;
export const HP_LIMIAR_RESGATE = 50;
export const BONUS_PROMOCAO_POR_TOPICO = 25;
export const BONUS_PROMOCAO_MAXIMO = 100;

/* --------------------------------- Helpers -------------------------------- */

export function clamp(valor: number, minimo: number, maximo: number): number {
	return Math.min(maximo, Math.max(minimo, valor));
}

function paraNumero(valor: unknown): number {
	if (typeof valor === "number") return valor;
	if (typeof valor === "string" && valor.trim() !== "") return Number(valor);
	return Number.NaN;
}

/** `nivel_dominio` como inteiro em `[0, 5]` (fora da faixa ou inválido sofre clamp; inválido vira 0). */
export function clampNivelDominio(valor: unknown): number {
	const n = paraNumero(valor);
	if (!Number.isFinite(n)) return 0;
	return clamp(Math.trunc(n), 0, NIVEL_DOMINIO_MAXIMO);
}

function inteiroNaoNegativo(valor: unknown): number {
	const n = paraNumero(valor);
	if (!Number.isFinite(n)) return 0;
	return Math.max(0, Math.trunc(n));
}

/* ------------------------------ XP e combos ------------------------------- */

/** `M_combo = Math.min(1.5, 1.0 + Math.max(0, streakDias - 1) * 0.05)` (usa o streak resultante da sessão). */
export function multiplicadorCombo(streakDias: number): number {
	return Math.min(1.5, 1.0 + Math.max(0, streakDias - 1) * 0.05);
}

/** `XP_ganho = Math.round(XP_base * M_dificuldade * M_combo)`. */
export function calcularXpGanho(xpBase: number, dificuldade: Dificuldade, streakDias: number): number {
	return Math.round(xpBase * M_DIFICULDADE[dificuldade] * multiplicadorCombo(streakDias));
}

/* ------------------------------ Curva de níveis ---------------------------- */

/** `N = Math.floor(Math.sqrt(XP_total / 100)) + 1`. */
export function nivelPorXp(xpTotal: number): number {
	const xp = Math.max(0, Number.isFinite(xpTotal) ? xpTotal : 0);
	return Math.floor(Math.sqrt(xp / 100)) + 1;
}

/** `XP(N) = 100 * (N - 1) ** 2`. */
export function xpDoNivel(n: number): number {
	return 100 * (n - 1) ** 2;
}

/** `Progresso (%) = clamp(((XP_total - XP(N)) / (XP(N + 1) - XP(N))) * 100, 0, 100)`. */
export function progressoNivel(xpTotal: number): number {
	const xp = Math.max(0, Number.isFinite(xpTotal) ? xpTotal : 0);
	const n = nivelPorXp(xp);
	const base = xpDoNivel(n);
	const proximo = xpDoNivel(n + 1);
	return clamp(((xp - base) / (proximo - base)) * 100, 0, 100);
}

/* ------------------------- Revisão espaçada, HP, decaimento ----------------- */

/** Intervalo ideal `I` (dias) para o nível de domínio informado (clamp em 0..5). */
export function intervaloIdeal(nivelDominio: unknown): number {
	return INTERVALOS_DIAS[clampNivelDominio(nivelDominio)];
}

/**
 * HP (%) da nota. `ultima_revisao` nula/inválida (nota legada) ⇒ 100.
 * Caso contrário: `Math.round(Math.max(0, 100 - (deltaDias / I) * 100))`.
 */
export function calcularHp(hoje: string, ultimaRevisao: unknown, nivelDominio: unknown): number {
	const revisao = normalizarDataFrontmatter(ultimaRevisao);
	if (revisao === null) return 100;
	const deltaDias = diasCivisEntre(hoje, revisao);
	return Math.round(Math.max(0, 100 - (deltaDias / intervaloIdeal(nivelDominio)) * 100));
}

export interface EntradaDecaimento {
	nivelDominio: unknown;
	ultimaRevisao: unknown;
	ultimaAvaliacaoDecaimento: unknown;
}

export interface ResultadoAvaliacaoDecaimento {
	decair: boolean;
	nivelAntes: number;
	novoNivel: number;
}

/**
 * Decaimento por abandono (SPEC §3.3). Decai quando TODAS as condições valem:
 *  - `ultima_revisao` válida (≠ null), `nivel_dominio > 0`;
 *  - `deltaDias > 2 * I[nivel_dominio]`;
 *  - `ultima_avaliacao_decaimento === null` OU `diasCivisEntre(hoje, ultima_avaliacao_decaimento) >= I[nivel_dominio]`,
 *    onde `I[nivel_dominio]` usa SEMPRE o nível atual (isto é, o novo nível após um decaimento anterior).
 *
 * `ultima_avaliacao_decaimento` presente porém inválida é tratada como nula (autocorreção: a
 * escrita seguinte grava uma data válida), em vez de bloquear o decaimento para sempre.
 */
export function avaliarDecaimento(hoje: string, nota: EntradaDecaimento): ResultadoAvaliacaoDecaimento {
	const nivel = clampNivelDominio(nota.nivelDominio);
	const nao = { decair: false, nivelAntes: nivel, novoNivel: nivel };
	const revisao = normalizarDataFrontmatter(nota.ultimaRevisao);
	if (revisao === null || nivel <= 0) return nao;
	const intervalo = INTERVALOS_DIAS[nivel];
	const deltaDias = diasCivisEntre(hoje, revisao);
	if (!(deltaDias > 2 * intervalo)) return nao;
	const avaliacao = normalizarDataFrontmatter(nota.ultimaAvaliacaoDecaimento);
	if (avaliacao !== null && !(diasCivisEntre(hoje, avaliacao) >= intervalo)) return nao;
	return { decair: true, nivelAntes: nivel, novoNivel: nivel - 1 };
}

/* ------------------------------ Escudos e streak --------------------------- */

export interface EstadoEscudos {
	escudos: number;
	ultimoMarcoEscudoXp: number;
}

/**
 * Ganho de escudos a cada 500 XP em `xpGeral` (SPEC §3.4):
 *   marcos = floor((xpGeral - ultimoMarco) / 500); ganhos = min(2 - escudos, marcos);
 *   escudos += ganhos; ultimoMarco += marcos * 500.
 * (Protegido contra `marcos`/`ganhos` negativos em dados corrompidos.)
 */
export function aplicarMarcosEscudo(xpGeral: number, ultimoMarcoEscudoXp: number, escudos: number): EstadoEscudos {
	const marcos = Math.max(0, Math.floor((xpGeral - ultimoMarcoEscudoXp) / XP_POR_ESCUDO));
	const ganhos = Math.max(0, Math.min(ESCUDOS_MAXIMOS - escudos, marcos));
	return {
		escudos: escudos + ganhos,
		ultimoMarcoEscudoXp: ultimoMarcoEscudoXp + marcos * XP_POR_ESCUDO,
	};
}

export interface EstadoConstancia {
	streakDias: number;
	ultimoEstudo: string | null;
	escudos: number;
	diaFolgaSemana: number | null;
}

export interface ResultadoConstancia extends EstadoConstancia {
	/** `true` quando esta é a primeira sessão do dia (a avaliação de streak foi executada). */
	primeiraSessaoDoDia: boolean;
}

/**
 * Avaliação diária de streak (SPEC §3.4), na primeira sessão do dia (`ultimoEstudo !== hoje`):
 *  - `ultimoEstudo === null` ⇒ `streakDias = 1`;
 *  - senão, para cada dia civil ausente: dia de folga ⇒ ignora; senão, com escudo ⇒ consome 1;
 *    sem escudo ⇒ `streakDias = 0` e encerra. Ao final `streakDias = streakDias === 0 ? 1 : streakDias + 1`.
 */
export function avaliarStreak(estado: EstadoConstancia, hoje: string): ResultadoConstancia {
	if (estado.ultimoEstudo === hoje) return { ...estado, primeiraSessaoDoDia: false };

	let streakDias = estado.streakDias;
	let escudos = estado.escudos;

	if (estado.ultimoEstudo === null) {
		streakDias = 1;
	} else {
		const diasPerdidos = diasCivisEntre(hoje, estado.ultimoEstudo) - 1;
		for (let i = 1; i <= diasPerdidos; i++) {
			const dia = adicionarDiasCivis(estado.ultimoEstudo, i);
			if (dia !== null && weekdayCivil(dia) === estado.diaFolgaSemana) continue;
			if (escudos > 0) {
				escudos -= 1;
				continue;
			}
			streakDias = 0;
			break;
		}
		streakDias = streakDias === 0 ? 1 : streakDias + 1;
	}

	return {
		streakDias,
		ultimoEstudo: hoje,
		escudos,
		diaFolgaSemana: estado.diaFolgaSemana,
		primeiraSessaoDoDia: true,
	};
}

/* --------------------------------- Missões --------------------------------- */

export type NomeMissao = "resgate" | "pratica" | "avanco";

export interface EstadoPreNota {
	/** HP da nota ANTES da sessão. */
	hp: number;
	/** `nivel_dominio` da nota ANTES da sessão. */
	nivelDominio: number;
}

export function missoesVazias(hoje: string | null): MissoesDia {
	return {
		data: hoje,
		resgateConcluido: false,
		praticaConcluida: false,
		avancoConcluido: false,
		bonusReclamado: false,
	};
}

/** Reseta as missões quando `missoesDia.data !== hoje` (SPEC §4.1). */
export function resetarMissoesSeNecessario(missoes: MissoesDia, hoje: string): MissoesDia {
	return missoes.data === hoje ? { ...missoes } : missoesVazias(hoje);
}

/**
 * Avalia as missões SEMPRE sobre o estado PRÉ-sessão da nota (SPEC §4.1):
 *  1. Resgate: `revisao` ou `exercicios` (Kumon) em nota com `HP_antes < 50`;
 *  2. Prática: sessão de `exercicios` (Kumon) ou `feynman`;
 *  3. Avanço: qualquer sessão em nota com `nivel_dominio_antes` 0 ou 1.
 * Missões já concluídas no dia nunca são "desconcluídas".
 */
export function avaliarMissoes(missoes: MissoesDia, tipo: TipoSessao, pre: EstadoPreNota): MissoesDia {
	const resgate = (tipo === "revisao" || tipo === "exercicios") && pre.hp < HP_LIMIAR_RESGATE;
	const pratica = tipo === "exercicios" || tipo === "feynman";
	const avanco = pre.nivelDominio === 0 || pre.nivelDominio === 1;
	return {
		...missoes,
		resgateConcluido: missoes.resgateConcluido || resgate,
		praticaConcluida: missoes.praticaConcluida || pratica,
		avancoConcluido: missoes.avancoConcluido || avanco,
	};
}

export function todasMissoesConcluidas(missoes: MissoesDia): boolean {
	return missoes.resgateConcluido && missoes.praticaConcluida && missoes.avancoConcluido;
}

/* ------------------------- Prova de Proficiência (§4.4) -------------------- */

/** Aprovado quando `acertos / total >= 75%` (com 4 questões: `>= 3`). */
export function aprovadoNaProva(acertos: number, total: number): boolean {
	return total > 0 && acertos / total >= LIMIAR_APROVACAO;
}

/** Bônus de promoção: `Math.min(100, 25 * topicosPromovidos)`. */
export function bonusPromocao(topicosPromovidos: number): number {
	return Math.min(BONUS_PROMOCAO_MAXIMO, BONUS_PROMOCAO_POR_TOPICO * Math.max(0, topicosPromovidos));
}

/* --------------------------- Plano global de sessão ------------------------ */

export interface EstadoGlobalLeitura {
	xpGeral: number;
	streakDias: number;
	ultimoEstudo: string | null;
	escudos: number;
	ultimoMarcoEscudoXp: number;
	diaFolgaSemana: number | null;
	missoesDia: MissoesDia;
	materias: Record<string, { xp: number }>;
}

export interface EntradaPlanoGlobal {
	estado: EstadoGlobalLeitura;
	hoje: string;
	materia: string;
	dificuldade: Dificuldade;
	/** Tipo usado na avaliação das missões. */
	tipoSessao: TipoSessao;
	xpBase: number;
	/** Bônus de promoção (Prova de Proficiência aprovada); `0` nas demais sessões. */
	bonusPromocao: number;
	pre: EstadoPreNota;
}

export interface PlanoGlobal {
	snapshot: SnapshotGlobal;
	xpGanho: number;
	bonusPromocao: number;
	xpTotal: number;
	multiplicadorCombo: number;
	multiplicadorDificuldade: number;
	missoesNovas: NomeMissao[];
	escudosGanhos: number;
	streakAntes: number;
	nivelGeralAntes: number;
	nivelGeralDepois: number;
	nivelMateriaAntes: number;
	nivelMateriaDepois: number;
}

export function xpDaMateria(materias: Record<string, { xp: number }>, materia: string): number {
	if (!Object.prototype.hasOwnProperty.call(materias, materia)) return 0;
	return inteiroNaoNegativo(materias[materia]?.xp);
}

/**
 * Calcula, em memória e sem mutar o estado, o `snapshotGlobal` completo de uma transação
 * (SPEC §2.3 – Preparação): streak/escudos → XP (com combo do streak resultante) → missões
 * (estado pré-sessão da nota) → marcos de escudo sobre o novo `xpGeral`.
 *
 * O bônus de Missões Diárias (+50 XP) NÃO entra aqui: é resgatado numa operação própria e soma só em `xpGeral`.
 */
export function planejarGlobal(entrada: EntradaPlanoGlobal): PlanoGlobal {
	const { estado, hoje } = entrada;

	const constancia = avaliarStreak(
		{
			streakDias: estado.streakDias,
			ultimoEstudo: estado.ultimoEstudo,
			escudos: estado.escudos,
			diaFolgaSemana: estado.diaFolgaSemana,
		},
		hoje,
	);

	const mCombo = multiplicadorCombo(constancia.streakDias);
	const mDificuldade = M_DIFICULDADE[entrada.dificuldade];
	const xpGanho = Math.round(entrada.xpBase * mDificuldade * mCombo);
	const xpTotal = xpGanho + entrada.bonusPromocao;

	const xpGeral = estado.xpGeral + xpTotal;
	const materiaXpAntes = xpDaMateria(estado.materias, entrada.materia);
	const materiaXp = materiaXpAntes + xpTotal;

	const missoesBase = resetarMissoesSeNecessario(estado.missoesDia, hoje);
	const missoes = avaliarMissoes(missoesBase, entrada.tipoSessao, entrada.pre);
	const missoesNovas: NomeMissao[] = [];
	if (!missoesBase.resgateConcluido && missoes.resgateConcluido) missoesNovas.push("resgate");
	if (!missoesBase.praticaConcluida && missoes.praticaConcluida) missoesNovas.push("pratica");
	if (!missoesBase.avancoConcluido && missoes.avancoConcluido) missoesNovas.push("avanco");

	const escudos = aplicarMarcosEscudo(xpGeral, estado.ultimoMarcoEscudoXp, constancia.escudos);

	return {
		snapshot: {
			xpGeral,
			materiaXp,
			streakDias: constancia.streakDias,
			ultimoEstudo: constancia.ultimoEstudo,
			escudos: escudos.escudos,
			ultimoMarcoEscudoXp: escudos.ultimoMarcoEscudoXp,
			missoesDia: missoes,
		},
		xpGanho,
		bonusPromocao: entrada.bonusPromocao,
		xpTotal,
		multiplicadorCombo: mCombo,
		multiplicadorDificuldade: mDificuldade,
		missoesNovas,
		escudosGanhos: escudos.escudos - constancia.escudos,
		streakAntes: estado.streakDias,
		nivelGeralAntes: nivelPorXp(estado.xpGeral),
		nivelGeralDepois: nivelPorXp(xpGeral),
		nivelMateriaAntes: nivelPorXp(materiaXpAntes),
		nivelMateriaDepois: nivelPorXp(materiaXp),
	};
}
