/**
 * Datas civis (SPEC §2.3).
 *
 * PROIBIDO neste projeto: `new Date("YYYY-MM-DD")` (interpretado como UTC e desloca o dia em UTC-3).
 * Toda aritmética usa o parser estrito abaixo + `Date.UTC(ano, mes - 1, dia)`, que é imune a fuso e a DST.
 */

export interface DataCivil {
	y: number;
	m: number;
	d: number;
	/** `Date.UTC(y, m - 1, d)` — milissegundos na meia-noite UTC do dia civil. */
	utc: number;
}

const FORMATO_DATA_CIVIL = /^\d{4}-\d{2}-\d{2}$/;
const MS_POR_DIA = 86_400_000;
const ANO_MIN = 1000;
const ANO_MAX = 9999;

function dois(n: number): string {
	return n < 10 ? `0${n}` : String(n);
}

function quatro(n: number): string {
	return String(n).padStart(4, "0");
}

export function formatarDataCivil(y: number, m: number, d: number): string {
	return `${quatro(y)}-${dois(m)}-${dois(d)}`;
}

/**
 * Valida o formato estrito `YYYY-MM-DD` com ano em `1000..9999` e confere se
 * `Date.UTC(y, m - 1, d)` reproduz exatamente `y`, `m` e `d` — rejeitando `NaN`
 * e datas inexistentes como `2026-02-30`, `2026-13-01` ou `2026-00-10`.
 * Retorna `null` para qualquer entrada inválida (inclusive não-strings).
 */
export function parseDataCivil(dataStr: unknown): DataCivil | null {
	if (typeof dataStr !== "string" || !FORMATO_DATA_CIVIL.test(dataStr)) return null;
	const y = Number(dataStr.slice(0, 4));
	const m = Number(dataStr.slice(5, 7));
	const d = Number(dataStr.slice(8, 10));
	if (!(y >= ANO_MIN && y <= ANO_MAX)) return null;
	const utc = Date.UTC(y, m - 1, d);
	if (Number.isNaN(utc)) return null;
	const reconstruida = new Date(utc);
	if (
		reconstruida.getUTCFullYear() !== y ||
		reconstruida.getUTCMonth() + 1 !== m ||
		reconstruida.getUTCDate() !== d
	) {
		return null;
	}
	return { y, m, d, utc };
}

/**
 * Dia civil local `YYYY-MM-DD`: usa `getFullYear()`, `getMonth() + 1` e `getDate()` no fuso LOCAL
 * (nunca `toISOString()`, que é UTC). O parâmetro existe para tornar o relógio injetável nos testes.
 */
export function diaCivilHoje(agora: Date = new Date()): string {
	return formatarDataCivil(agora.getFullYear(), agora.getMonth() + 1, agora.getDate());
}

/**
 * Dias civis entre duas datas (`dataFim - dataInicio`). Se alguma entrada for inválida,
 * ou se o resultado for negativo (início no futuro), retorna `0` — nunca propaga `NaN`.
 */
export function diasCivisEntre(dataFim: unknown, dataInicio: unknown): number {
	const fim = parseDataCivil(dataFim);
	const inicio = parseDataCivil(dataInicio);
	if (!fim || !inicio) return 0;
	const diff = Math.round((fim.utc - inicio.utc) / MS_POR_DIA);
	return diff < 0 ? 0 : diff;
}

/** Dia da semana civil (0 = Domingo … 6 = Sábado). Retorna `-1` para data inválida. */
export function weekdayCivil(dataStr: unknown): number {
	const data = parseDataCivil(dataStr);
	if (!data) return -1;
	return new Date(data.utc).getUTCDay();
}

/** Soma `dias` (pode ser negativo) a uma data civil. `null` se a entrada ou o resultado forem inválidos. */
export function adicionarDiasCivis(dataStr: unknown, dias: number): string | null {
	const data = parseDataCivil(dataStr);
	if (!data || !Number.isFinite(dias)) return null;
	const resultado = new Date(Date.UTC(data.y, data.m - 1, data.d + Math.trunc(dias)));
	const y = resultado.getUTCFullYear();
	if (!(y >= ANO_MIN && y <= ANO_MAX)) return null;
	return formatarDataCivil(y, resultado.getUTCMonth() + 1, resultado.getUTCDate());
}

/**
 * Normaliza um valor vindo do frontmatter para `YYYY-MM-DD` válido, ou `null`.
 * Aceita `string` estrita e `Date` (alguns parsers YAML transformam `2026-12-01` em Date à meia-noite UTC).
 */
export function normalizarDataFrontmatter(valor: unknown): string | null {
	if (typeof valor === "string") {
		const limpo = valor.trim();
		return parseDataCivil(limpo) ? limpo : null;
	}
	if (valor instanceof Date && !Number.isNaN(valor.getTime())) {
		const texto = formatarDataCivil(valor.getUTCFullYear(), valor.getUTCMonth() + 1, valor.getUTCDate());
		return parseDataCivil(texto) ? texto : null;
	}
	return null;
}
