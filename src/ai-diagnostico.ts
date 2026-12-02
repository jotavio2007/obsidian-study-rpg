/**
 * IA — leitura do corpo HTTP, mensagem real da API e diagnóstico de falhas (401/403/404/429/5xx). Módulo puro.
 */

import { ehBaseGemini, ocultarSegredo } from "./ai-endpoint";
import type { HttpResponse } from "./types";
import { ehObjeto } from "./util";

export function corpoComoTexto(resposta: HttpResponse): string {
	if (typeof resposta.text === "string" && resposta.text !== "") return resposta.text;
	try {
		return resposta.json === undefined ? "" : JSON.stringify(resposta.json);
	} catch {
		return "";
	}
}

export function corpoComoJson(resposta: HttpResponse): unknown {
	if (resposta.json !== undefined) return resposta.json;
	try {
		return JSON.parse(resposta.text);
	} catch {
		return undefined;
	}
}

const PADRAO_COTA_DIARIA = /per[\s_-]?day|daily|\brpd\b|\btpd\b|free-models-per-day|requests_per_day|por dia/i;

/** Indicação CLARA de cota diária esgotada no corpo do 429 (Gemini `PerDay`, Groq `TPD`/`per day`, OpenRouter…). */
export function indicaCotaDiaria(resposta: HttpResponse): boolean {
	return PADRAO_COTA_DIARIA.test(corpoComoTexto(resposta));
}

const MAX_MENSAGEM_API = 300;

function compactar(texto: string, limite = MAX_MENSAGEM_API): string {
	const t = texto.replace(/\s+/g, " ").trim();
	return t.length <= limite ? t : `${t.slice(0, limite - 1)}…`;
}

function mensagemDoValor(valor: unknown, profundidade = 0): string | null {
	if (profundidade > 4) return null;
	if (typeof valor === "string") return valor.trim() === "" ? null : valor;
	if (Array.isArray(valor)) {
		// Gemini (compatível com OpenAI) devolve `[{ "error": {…} }]`; FastAPI devolve `"detail": [{ "msg": … }]`.
		const partes = valor.map((item) => mensagemDoValor(item, profundidade + 1)).filter((m): m is string => m !== null);
		return partes.length > 0 ? [...new Set(partes)].join(" | ") : null;
	}
	if (!ehObjeto(valor)) return null;
	if (valor.error !== undefined) {
		const interna = mensagemDoValor(valor.error, profundidade + 1);
		if (interna !== null) {
			// OpenRouter: "Provider returned error" + `metadata.raw` com o erro real do provedor de origem.
			const bruto = ehObjeto(valor.error) && ehObjeto(valor.error.metadata) ? valor.error.metadata.raw : undefined;
			return typeof bruto === "string" && bruto.trim() !== "" ? `${interna} (${bruto})` : interna;
		}
	}
	for (const chave of ["message", "detail", "msg", "error_description", "title"]) {
		const mensagem = mensagemDoValor(valor[chave], profundidade + 1);
		if (mensagem === null) continue;
		const status = typeof valor.status === "string" && !mensagem.includes(valor.status) ? ` [${valor.status}]` : "";
		return `${mensagem}${status}`;
	}
	return null;
}

/**
 * Mensagem REAL devolvida pela API num erro HTTP (já compactada): `{"error":{"message"}}` (OpenAI/Groq/OpenRouter),
 * `[{"error":{"message","status"}}]` (Gemini), `{"error":"…"}` (Ollama), `{"detail"}` (FastAPI) ou texto/HTML puro.
 * `null` se o corpo vier vazio (o Google responde 404 SEM corpo quando o CAMINHO da URL não existe).
 */
export function mensagemErroApi(resposta: HttpResponse): string | null {
	const json = corpoComoJson(resposta);
	if (json !== undefined) {
		const mensagem = mensagemDoValor(json);
		if (mensagem !== null) return compactar(mensagem);
		if ((ehObjeto(json) && Object.keys(json).length === 0) || (Array.isArray(json) && json.length === 0)) return null;
		try {
			return compactar(JSON.stringify(json));
		} catch {
			return null;
		}
	}
	const texto = corpoComoTexto(resposta)
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
		.replace(/<[^>]+>/g, " ");
	const limpo = compactar(texto);
	return limpo === "" ? null : limpo;
}

export type CategoriaErroHttp = "autenticacao" | "nao-encontrado" | "limite" | "servidor" | "requisicao";

export interface DiagnosticoHttp {
	status: number;
	categoria: CategoriaErroHttp;
	/** Rótulo curto em português. */
	rotulo: string;
	/** Mensagem real da API (compactada), quando houver. */
	mensagemApi: string | null;
	dica: string | null;
}

/** O Gemini responde HTTP 400 (não 401) para chave inválida: "API key not valid. Please pass a valid API key." */
const MENCIONA_CHAVE = /api[\s_-]?key|apikey|chave de api|unauthori[sz]ed|authentication|invalid[\s_-]?key/i;

/** Classifica um erro HTTP e produz uma dica acionável (sem expor a chave). */
export function diagnosticarHttp(resposta: HttpResponse, baseUrl: string): DiagnosticoHttp {
	const status = resposta.status;
	const mensagemApi = mensagemErroApi(resposta);
	const gemini = ehBaseGemini(baseUrl);
	if (status === 401 || status === 403 || (status === 400 && mensagemApi !== null && MENCIONA_CHAVE.test(mensagemApi))) {
		return {
			status,
			categoria: "autenticacao",
			rotulo: "chave inválida ou sem permissão",
			mensagemApi,
			dica: "Confira a chave de API (colada inteira, sem espaços) e se ela é deste provedor.",
		};
	}
	if (status === 404) {
		if (mensagemApi === null) {
			return {
				status,
				categoria: "nao-encontrado",
				rotulo: "endereço não encontrado",
				mensagemApi,
				dica: "O servidor não reconhece este caminho: confira a URL base.",
			};
		}
		return {
			status,
			categoria: "nao-encontrado",
			rotulo: "modelo ou endereço não encontrado",
			mensagemApi,
			dica: gemini
				? "O Google não encontrou este modelo ou não o libera para a sua chave (modelos aposentados respondem 404). Use um modelo disponível, ex.: gemini-flash-latest ou gemini-flash-lite-latest."
				: "Confira o nome exato do modelo na lista do provedor.",
		};
	}
	if (status === 429) return { status, categoria: "limite", rotulo: "limite de requisições ou cota atingido", mensagemApi, dica: null };
	if (status >= 500) return { status, categoria: "servidor", rotulo: "erro do servidor", mensagemApi, dica: null };
	return { status, categoria: "requisicao", rotulo: "requisição recusada", mensagemApi, dica: null };
}

/** "HTTP 404 — … Resposta da API: “…”. Dica. URL: … · modelo: …" (sem o nome do provedor e sem a chave). */
export function descreverFalhaHttp(diag: DiagnosticoHttp, urlExibicao: string, modelo: string, apiKey: string): string {
	const partes = [`HTTP ${diag.status} — ${diag.rotulo}.`];
	if (diag.mensagemApi !== null) partes.push(`Resposta da API: “${diag.mensagemApi}”.`);
	if (diag.dica !== null) partes.push(diag.dica);
	partes.push(`URL: ${urlExibicao} · modelo: ${modelo}`);
	return ocultarSegredo(partes.join(" "), apiKey);
}

export function extrairConteudo(resposta: HttpResponse): string | null {
	const json = corpoComoJson(resposta);
	if (!ehObjeto(json) || !Array.isArray(json.choices) || json.choices.length === 0) return null;
	const primeira: unknown = json.choices[0];
	if (!ehObjeto(primeira)) return null;
	if (!ehObjeto(primeira.message)) return typeof primeira.text === "string" ? primeira.text : null;
	const conteudo = primeira.message.content;
	if (typeof conteudo === "string") return conteudo;
	if (Array.isArray(conteudo)) {
		return conteudo
			.map((parte: unknown) => (typeof parte === "string" ? parte : ehObjeto(parte) && typeof parte.text === "string" ? parte.text : ""))
			.join("");
	}
	return null;
}
