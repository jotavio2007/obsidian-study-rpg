/**
 * IA — schemas/validação em runtime dos contratos v1.1.1 e extração RESILIENTE de JSON das respostas dos LLMs
 * (cercas markdown, texto ao redor, aspas tipográficas, vírgulas finais, invisíveis). Módulo puro.
 */

import { ALTERNATIVAS_POR_QUESTAO, NOTA_FEYNMAN_MAXIMA } from "./ai-constantes";
import { limparTexto } from "./notas";
import { ehObjeto } from "./util";

/* ---------------------------------- Schemas -------------------------------- */

export interface Questao {
	pergunta: string;
	alternativas: string[];
	gabarito: number;
	justificativa: string;
}

export interface ConjuntoQuestoes {
	questoes: Questao[];
}

export interface PerguntaFeynman {
	pergunta: string;
	criterios_esperados: string[];
}

export interface CorrecaoFeynman {
	nota: number;
	acertos: string[];
	lacunas: string[];
	correcao: string;
}

export type ResultadoValidacao<T> = { ok: true; valor: T } | { ok: false; erro: string };

function invalido<T>(erro: string): ResultadoValidacao<T> {
	return { ok: false, erro };
}

/** Kumon (5) e Prova (4) usam o mesmo schema `{ questoes: [...] }`; a quantidade é exata. */
export function validarQuestoes(obj: unknown, quantidade: number): ResultadoValidacao<ConjuntoQuestoes> {
	if (!ehObjeto(obj) || !Array.isArray(obj.questoes)) return invalido('o campo "questoes" está ausente ou não é uma lista');
	if (obj.questoes.length !== quantidade) {
		return invalido(`esperadas exatamente ${quantidade} questões, mas vieram ${obj.questoes.length}`);
	}
	const questoes: Questao[] = [];
	for (let i = 0; i < obj.questoes.length; i++) {
		const q: unknown = obj.questoes[i];
		const n = i + 1;
		if (!ehObjeto(q)) return invalido(`a questão ${n} não é um objeto`);
		const pergunta = limparTexto(q.pergunta);
		if (pergunta === null) return invalido(`questão ${n}: "pergunta" vazia ou ausente`);
		const alternativas = q.alternativas;
		if (
			!Array.isArray(alternativas) ||
			alternativas.length !== ALTERNATIVAS_POR_QUESTAO ||
			!alternativas.every((a) => typeof a === "string" && a.trim() !== "")
		) {
			return invalido(`questão ${n}: "alternativas" deve ter exatamente ${ALTERNATIVAS_POR_QUESTAO} textos não vazios`);
		}
		const gabarito = q.gabarito;
		if (typeof gabarito !== "number" || !Number.isInteger(gabarito) || gabarito < 0 || gabarito >= ALTERNATIVAS_POR_QUESTAO) {
			return invalido(`questão ${n}: "gabarito" deve ser um inteiro de 0 a ${ALTERNATIVAS_POR_QUESTAO - 1}`);
		}
		if (typeof q.justificativa !== "string") return invalido(`questão ${n}: "justificativa" deve ser um texto`);
		questoes.push({
			pergunta,
			alternativas: (alternativas as string[]).map((a) => a.trim()),
			gabarito,
			justificativa: q.justificativa.trim() === "" ? "Sem justificativa fornecida." : q.justificativa.trim(),
		});
	}
	return { ok: true, valor: { questoes } };
}

export function validarPerguntaFeynman(obj: unknown): ResultadoValidacao<PerguntaFeynman> {
	if (!ehObjeto(obj)) return invalido("a resposta não é um objeto JSON");
	const pergunta = limparTexto(obj.pergunta);
	if (pergunta === null) return invalido('"pergunta" vazia ou ausente');
	const criterios = obj.criterios_esperados;
	if (!Array.isArray(criterios) || criterios.length === 0 || !criterios.every((c) => typeof c === "string" && c.trim() !== "")) {
		return invalido('"criterios_esperados" deve ser uma lista com ao menos 1 texto não vazio');
	}
	return { ok: true, valor: { pergunta, criterios_esperados: (criterios as string[]).map((c) => c.trim()) } };
}

export function validarCorrecaoFeynman(obj: unknown): ResultadoValidacao<CorrecaoFeynman> {
	if (!ehObjeto(obj)) return invalido("a resposta não é um objeto JSON");
	const nota = obj.nota;
	if (typeof nota !== "number" || !Number.isFinite(nota) || nota < 0 || nota > NOTA_FEYNMAN_MAXIMA) {
		return invalido(`"nota" deve ser um número de 0 a ${NOTA_FEYNMAN_MAXIMA}`);
	}
	const lista = (valor: unknown): string[] | null =>
		Array.isArray(valor) && valor.every((v) => typeof v === "string") ? (valor as string[]).map((v) => v.trim()) : null;
	const acertos = lista(obj.acertos);
	if (acertos === null) return invalido('"acertos" deve ser uma lista de textos');
	const lacunas = lista(obj.lacunas);
	if (lacunas === null) return invalido('"lacunas" deve ser uma lista de textos');
	const correcao = limparTexto(obj.correcao);
	if (correcao === null) return invalido('"correcao" vazia ou ausente');
	return { ok: true, valor: { nota, acertos, lacunas, correcao } };
}

/* ------------------------------ Parse JSON seguro --------------------------- */

/** Índice do `}` que fecha o `{` em `inicio`, respeitando strings JSON e escapes; `-1` se não fechar. */
function encontrarFechamento(texto: string, inicio: number): number {
	let profundidade = 0;
	let emString = false;
	let escapado = false;
	for (let i = inicio; i < texto.length; i++) {
		const c = texto[i];
		if (emString) {
			if (escapado) escapado = false;
			else if (c === "\\") escapado = true;
			else if (c === '"') emString = false;
			continue;
		}
		if (c === '"') {
			emString = true;
		} else if (c === "{") {
			profundidade++;
		} else if (c === "}") {
			profundidade--;
			if (profundidade === 0) return i;
		}
	}
	return -1;
}

/**
 * Remove o que nunca é a resposta: blocos de raciocínio (`<think>…</think>` de DeepSeek-R1/Qwen3 via Ollama) e,
 * se o texto inteiro for uma *string* JSON (resposta duplamente codificada), devolve o conteúdo dela.
 */
function prepararTextoJson(texto: string): string {
	const semRaciocinio = texto.replace(/<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi, " ");
	const aparado = semRaciocinio.trim();
	if (aparado.startsWith('"')) {
		try {
			const interno: unknown = JSON.parse(aparado);
			if (typeof interno === "string") return interno;
		} catch {
			// não era uma string JSON: segue com o texto original
		}
	}
	return semRaciocinio;
}

/**
 * Reparo TOLERANTE (só usado quando nenhum candidato estrito existe): remove comentários `//`/`/* *\/` e
 * vírgulas sobrando antes de `}`/`]`, sempre FORA de strings JSON.
 */
function repararJson(texto: string): string {
	let saida = "";
	let emString = false;
	let escapado = false;
	for (let i = 0; i < texto.length; i++) {
		const c = texto[i];
		if (emString) {
			saida += c;
			if (escapado) escapado = false;
			else if (c === "\\") escapado = true;
			else if (c === '"') emString = false;
			continue;
		}
		if (c === '"') {
			emString = true;
			saida += c;
		} else if (c === "/" && texto[i + 1] === "/") {
			while (i + 1 < texto.length && texto[i + 1] !== "\n") i++;
		} else if (c === "/" && texto[i + 1] === "*") {
			const fim = texto.indexOf("*/", i + 2);
			i = fim === -1 ? texto.length : fim + 1;
		} else if (c === ",") {
			let j = i + 1;
			while (j < texto.length && /\s/.test(texto[j])) j++;
			if (texto[j] !== "}" && texto[j] !== "]") saida += c;
		} else {
			saida += c;
		}
	}
	return saida;
}

function coletarObjetos(fonte: string, maximo: number, parse: (trecho: string) => unknown): Array<Record<string, unknown>> {
	const achados: Array<Record<string, unknown>> = [];
	let inicio = fonte.indexOf("{");
	let tentativas = 0;
	while (inicio !== -1 && tentativas < 50 && achados.length < maximo) {
		tentativas++;
		const fim = encontrarFechamento(fonte, inicio);
		if (fim !== -1) {
			let valor: unknown;
			try {
				valor = parse(fonte.slice(inicio, fim + 1));
			} catch {
				valor = undefined; // candidato não é JSON válido: tenta o próximo "{"
			}
			if (ehObjeto(valor)) {
				achados.push(valor);
				inicio = fonte.indexOf("{", fim + 1); // pula o objeto inteiro (não devolve objetos aninhados)
				continue;
			}
		}
		inicio = fonte.indexOf("{", inicio + 1);
	}
	return achados;
}

/**
 * Objetos JSON do texto, na ordem, balanceando `{` e `}` (sem regex frágil). Ignora texto antes/depois, cercas de
 * markdown (```json … ```), chaves dentro de strings e blocos `<think>`. Primeiro vêm os candidatos ESTRITOS; depois,
 * os obtidos com o reparo tolerante (vírgula sobrando, comentários) que ainda não apareceram — assim um objeto
 * externo com uma vírgula a mais não perde para os objetos internos dele.
 * A cascata usa o primeiro candidato que passa no schema da etapa (um "exemplo" no texto não vence a resposta).
 */
export function extrairCandidatosJson(texto: string, maximo = 10): Array<Record<string, unknown>> {
	const fonte = prepararTextoJson(texto);
	const estritos = coletarObjetos(fonte, maximo, (trecho) => JSON.parse(trecho));
	const vistos = new Set(estritos.map((objeto) => JSON.stringify(objeto)));
	const reparados = coletarObjetos(fonte, maximo, (trecho) => JSON.parse(repararJson(trecho))).filter(
		(objeto) => !vistos.has(JSON.stringify(objeto)),
	);
	return [...estritos, ...reparados].slice(0, maximo);
}

/**
 * Extrai o primeiro objeto JSON do texto balanceando `{` e `}` (sem regex frágil). Ignora texto
 * antes/depois, cercas de markdown e chaves dentro de strings. `null` se nada parseável for encontrado.
 */
export function extrairObjetoJson(texto: string): Record<string, unknown> | null {
	return extrairCandidatosJson(texto, 1)[0] ?? null;
}

/* ------------- Provedores: normalização de entrada (URL base, chave e modelo) ------------- */

/**
 * Code points invisíveis que `String.prototype.trim()` NÃO remove e que vêm junto ao colar texto no celular:
 * controles ASCII/C1, soft hyphen, zero-width space/joiners, marcas de direção, separadores de linha, word joiner e BOM.
 * (Faixas numéricas de propósito: nenhum caractere invisível literal no código-fonte.)
 */
const FAIXAS_INVISIVEIS: ReadonlyArray<readonly [number, number]> = [
	[0x0000, 0x001f],
	[0x007f, 0x009f],
	[0x00ad, 0x00ad],
	[0x061c, 0x061c],
	[0x180e, 0x180e],
	[0x200b, 0x200f],
	[0x2028, 0x202e],
	[0x2060, 0x2064],
	[0x2066, 0x206f],
	[0xfeff, 0xfeff],
];
/** Aspas que o teclado/autocorreção às vezes deixa em volta do valor colado: " ' ` « » ‘ ’ “ ”. */
const ASPAS = new Set([0x22, 0x27, 0x60, 0xab, 0xbb, 0x2018, 0x2019, 0x201c, 0x201d]);
/** Hífens "tipográficos" (autocorreção do celular) que nunca fazem parte de um id de modelo: ‐ ‑ ‒ – — ― − ﹘ ﹣ －. */
const TRACOS_TIPOGRAFICOS = new Set([0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0xfe58, 0xfe63, 0xff0d]);

function ehInvisivel(codigo: number): boolean {
	return FAIXAS_INVISIVEIS.some(([inicio, fim]) => codigo >= inicio && codigo <= fim);
}

/** Remove invisíveis e (opcionalmente) troca hífens tipográficos por `-`; itera por code point. */
export function semInvisiveis(texto: string, trocarTracos = false): string {
	let saida = "";
	for (const caractere of texto) {
		const codigo = caractere.codePointAt(0) ?? 0;
		if (ehInvisivel(codigo)) continue;
		saida += trocarTracos && TRACOS_TIPOGRAFICOS.has(codigo) ? "-" : caractere;
	}
	return saida;
}

export function semAspasNasPontas(texto: string): string {
	let inicio = 0;
	let fim = texto.length;
	while (inicio < fim && ASPAS.has(texto.charCodeAt(inicio))) inicio++;
	while (fim > inicio && ASPAS.has(texto.charCodeAt(fim - 1))) fim--;
	return texto.slice(inicio, fim);
}
