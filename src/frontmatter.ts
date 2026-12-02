/**
 * Utilitários de frontmatter YAML — puros, sem Obsidian.
 *
 * Produção: o plugin NUNCA reescreve notas existentes por texto; chaves do plugin são
 * atualizadas via `app.fileManager.processFrontMatter()` (SPEC §2.2). Este módulo serve para:
 *  - `separarFrontMatter` / `removerFrontMatter`: extrair o corpo da nota (contexto de IA, prova);
 *  - `serializarFrontMatter` / `montarNota`: gerar o texto de uma nota NOVA (trilha, SPEC §4.4);
 *  - `parseYamlSimples`: parser mínimo (subconjunto plano) usado pelo dublê em memória dos testes.
 */

import type { FrontMatter } from "./types";

const BOM = "\uFEFF";

export interface BlocoFrontMatter {
	/** YAML entre as cercas `---` (sem as cercas); `null` se a nota não possui frontmatter. */
	yaml: string | null;
	/** Texto da nota sem o bloco de frontmatter. */
	corpo: string;
}

// Cerca de abertura na 1ª linha; conteúdo opcional; cerca de fechamento SEMPRE no início de linha.
const BLOCO = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

export function separarFrontMatter(texto: string): BlocoFrontMatter {
	const semBom = texto.startsWith(BOM) ? texto.slice(1) : texto;
	const m = BLOCO.exec(semBom);
	if (!m) return { yaml: null, corpo: semBom };
	return { yaml: m[1] ?? "", corpo: semBom.slice(m[0].length) };
}

export function removerFrontMatter(texto: string): string {
	return separarFrontMatter(texto).corpo;
}

/** Caracteres "úteis": corpo sem frontmatter, com qualquer sequência de espaços colapsada em um só. */
export function contarCaracteresUteis(texto: string): number {
	return removerFrontMatter(texto).replace(/\s+/g, " ").trim().length;
}

/* --------------------------------- Parser --------------------------------- */

function parseEscalar(token: string): unknown {
	const t = token.trim();
	if (t === "" || t === "~" || /^null$/i.test(t)) return null;
	if (t === "true") return true;
	if (t === "false") return false;
	if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
	if (t.startsWith('"')) {
		try {
			return JSON.parse(t);
		} catch {
			return t.replace(/^"/, "").replace(/"$/, "");
		}
	}
	if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
	return t;
}

function parseListaFluxo(token: string): unknown[] {
	const interior = token.trim().replace(/^\[/, "").replace(/\]$/, "");
	if (interior.trim() === "") return [];
	const partes: string[] = [];
	let atual = "";
	let aspas: string | null = null;
	for (let i = 0; i < interior.length; i++) {
		const c = interior[i];
		if (aspas) {
			atual += c;
			if (c === "\\" && aspas === '"') {
				atual += interior[i + 1] ?? "";
				i++;
			} else if (c === aspas) {
				aspas = null;
			}
		} else if (c === '"' || c === "'") {
			aspas = c;
			atual += c;
		} else if (c === ",") {
			partes.push(atual);
			atual = "";
		} else {
			atual += c;
		}
	}
	partes.push(atual);
	return partes.map(parseEscalar);
}

/** Subconjunto plano de YAML: `chave: escalar`, listas em fluxo `[a, b]` e listas em bloco (`- item`). */
export function parseYamlSimples(yaml: string): FrontMatter {
	const resultado: FrontMatter = {};
	const linhas = yaml.split(/\r?\n/);
	for (let i = 0; i < linhas.length; i++) {
		const linha = linhas[i];
		if (/^\s*(#.*)?$/.test(linha)) continue;
		const m = /^([A-Za-z0-9_-]+)\s*:(?:\s+(.*))?$/.exec(linha);
		if (!m) continue;
		const chave = m[1];
		const resto = (m[2] ?? "").trim();
		if (resto === "") {
			const itens: unknown[] = [];
			let j = i + 1;
			while (j < linhas.length && /^\s*-(\s|$)/.test(linhas[j])) {
				itens.push(parseEscalar(linhas[j].replace(/^\s*-\s*/, "")));
				j++;
			}
			if (itens.length > 0) {
				resultado[chave] = itens;
				i = j - 1;
			} else {
				resultado[chave] = null;
			}
		} else if (resto.startsWith("[")) {
			resultado[chave] = parseListaFluxo(resto);
		} else {
			resultado[chave] = parseEscalar(resto);
		}
	}
	return resultado;
}

/** Frontmatter parseado (`{}` se a nota não tiver bloco) + corpo. */
export function extrairFrontMatter(texto: string): { fm: FrontMatter; corpo: string; temBloco: boolean } {
	const { yaml, corpo } = separarFrontMatter(texto);
	return { fm: yaml === null ? {} : parseYamlSimples(yaml), corpo, temBloco: yaml !== null };
}

/* ------------------------------- Serialização ------------------------------ */

const PALAVRAS_RESERVADAS = /^(null|true|false|yes|no|on|off|y|n)$/i;

function serializarString(valor: string): string {
	if (/^\d{4}-\d{2}-\d{2}$/.test(valor)) return valor; // data: propriedade do tipo "Data" no Obsidian
	if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(valor) && !PALAVRAS_RESERVADAS.test(valor)) return valor;
	return JSON.stringify(valor); // string entre aspas duplas compatível com YAML
}

function serializarValor(valor: unknown): string {
	if (valor === null || valor === undefined) return "null";
	if (typeof valor === "boolean") return valor ? "true" : "false";
	if (typeof valor === "number") return Number.isFinite(valor) ? String(valor) : "null";
	if (typeof valor === "string") return serializarString(valor);
	if (Array.isArray(valor)) {
		return valor.length === 0 ? "[]" : `[${valor.map((v) => serializarValor(v)).join(", ")}]`;
	}
	return JSON.stringify(String(valor));
}

/** YAML (sem cercas) de um objeto plano, preservando a ordem de inserção das chaves. */
export function serializarFrontMatter(fm: FrontMatter): string {
	return Object.entries(fm)
		.map(([chave, valor]) => `${chave}: ${serializarValor(valor)}`)
		.join("\n");
}

/** Texto completo de uma nota nova: `---\n<yaml>\n---\n<corpo>`. */
export function montarNota(fm: FrontMatter, corpo: string): string {
	return `---\n${serializarFrontMatter(fm)}\n---\n${corpo}`;
}
