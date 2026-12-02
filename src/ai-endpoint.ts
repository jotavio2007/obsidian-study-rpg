/**
 * IA — normalização de URL base/chave/modelo e resolução do endpoint `chat/completions` (SPEC §5). Módulo puro.
 */

import { semAspasNasPontas, semInvisiveis } from "./ai-json";
import type { ProvedorIA } from "./types";

/** Host do Google AI Studio (Gemini API). */
export const HOST_GEMINI = "generativelanguage.googleapis.com";
/** ÚNICO caminho do endpoint compatível com a API da OpenAI no Gemini API (fora dele o Google responde 404). */
export const CAMINHO_GEMINI_OPENAI = "/v1beta/openai";

/** URL base sem espaços (inclusive internos), invisíveis e aspas nas pontas. */
export function limparUrlBase(valor: string): string {
	return semAspasNasPontas(semInvisiveis(valor).replace(/\s+/g, ""));
}

/** Chave de API sem espaços/quebras/invisíveis, sem aspas e sem um "Bearer " colado junto. */
export function limparChaveApi(valor: string): string {
	return semAspasNasPontas(semInvisiveis(valor).trim())
		.replace(/^bearer\s+/i, "")
		.replace(/\s+/g, "");
}

function analisarUrlHttp(texto: string): URL | null {
	try {
		const url = new URL(texto);
		return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "" ? url : null;
	} catch {
		return null;
	}
}

function hostDaBase(baseUrl: string): string {
	return analisarUrlHttp(limparUrlBase(baseUrl))?.hostname.toLowerCase() ?? "";
}

/** A URL base aponta para o Gemini API (Google AI Studio)? */
export function ehBaseGemini(baseUrl: string): boolean {
	return hostDaBase(baseUrl) === HOST_GEMINI;
}

/** localhost, loopback e redes privadas (Termux, PC na mesma rede, `.local`). */
export function ehHostLocal(host: string): boolean {
	const h = host.toLowerCase();
	return (
		h === "localhost" ||
		h === "0.0.0.0" ||
		h === "[::1]" ||
		h.endsWith(".localhost") ||
		h.endsWith(".local") ||
		/^127\./.test(h) ||
		/^10\./.test(h) ||
		/^192\.168\./.test(h) ||
		/^172\.(1[6-9]|2\d|3[01])\./.test(h)
	);
}

/**
 * Id do modelo como ele deve ir no corpo: sem invisíveis/aspas, com hífens ASCII. No Gemini os ids são sempre
 * minúsculos e documentados sem o prefixo `models/` — o teclado do Android capitaliza a 1ª letra
 * ("Gemini-2.5-flash") e isso, sozinho, já faz o Google responder HTTP 404.
 */
export function normalizarModelo(modelo: string, baseUrl = ""): string {
	let id = semAspasNasPontas(semInvisiveis(modelo, true).trim()).trim();
	if (ehBaseGemini(baseUrl)) id = id.replace(/^models\//i, "").toLowerCase();
	return id;
}

/** Ollama/localhost/rede privada: dispensam `apiKey` ("remoto" = qualquer outro). */
export function ehProvedorLocal(provedor: ProvedorIA): boolean {
	if (/^ollama/i.test(provedor.id)) return true;
	return ehHostLocal(hostDaBase(provedor.baseUrl));
}

/* ------------------------- Endpoint `chat/completions` ------------------------- */

export type EndpointChat = { ok: true; url: string; ajustes: string[] } | { ok: false; erro: string };

const SUFIXO_CHAT = /\/chat\/completions$/i;

/** Caminho correto de hosts conhecidos quando o informado está claramente errado/incompleto; `null` = manter. */
function caminhoCanonico(host: string, caminho: string): string | null {
	if (host === HOST_GEMINI) return CAMINHO_GEMINI_OPENAI;
	if (host === "api.groq.com" && ["", "/openai", "/v1"].includes(caminho)) return "/openai/v1";
	if (host === "openrouter.ai" && ["", "/api", "/v1"].includes(caminho)) return "/api/v1";
	if (caminho === "" && ehHostLocal(host)) return "/v1"; // Ollama, LM Studio, vLLM…: o endpoint OpenAI fica em /v1
	return null;
}

/**
 * Monta `<base>/chat/completions` a partir da URL base digitada, de forma idempotente:
 *  - remove espaços/invisíveis, barras duplicadas e finais (`trim` + `replace(/\/+$/, "")`);
 *  - NUNCA acrescenta `/v1`: `…/v1beta/openai` vira `…/v1beta/openai/chat/completions` e `…/v1` vira `…/v1/chat/completions`;
 *  - se o usuário colou o endpoint inteiro (`…/chat/completions`), não o duplica; versão repetida (`/v1/v1`) vira uma só;
 *  - no Gemini o caminho é sempre `/v1beta/openai` (o `/v1` a mais, `/v1beta` sem `/openai` etc. dão 404);
 *  - preserva a query string (ex.: `?api-version=` de proxies) e descarta o `#fragmento`.
 * `ajustes` descreve cada correção aplicada, para o diagnóstico exibido ao usuário.
 */
export function resolverEndpointChat(baseUrl: string): EndpointChat {
	const limpa = limparUrlBase(baseUrl);
	if (limpa === "") return { ok: false, erro: "a URL base está vazia" };
	const url = analisarUrlHttp(limpa);
	if (!url) return { ok: false, erro: `URL base inválida (“${limpa.split(/[?#]/)[0]}”)` };

	const ajustes: string[] = [];
	let caminho = url.pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
	if (SUFIXO_CHAT.test(caminho)) {
		caminho = caminho.replace(SUFIXO_CHAT, "");
		ajustes.push("“/chat/completions” removido da URL base (o plugin já o acrescenta)");
	}
	const semVersaoRepetida = caminho.replace(/(\/v\d+[a-z0-9]*)(?:\1)+$/i, "$1");
	if (semVersaoRepetida !== caminho) {
		ajustes.push(`versão repetida removida (“${caminho}” → “${semVersaoRepetida}”)`);
		caminho = semVersaoRepetida;
	}
	const canonico = caminhoCanonico(url.hostname.toLowerCase(), caminho);
	if (canonico !== null && canonico !== caminho) {
		ajustes.push(`caminho “${caminho || "/"}” corrigido para “${canonico}”`);
		caminho = canonico;
	}
	url.pathname = `${caminho}/chat/completions`;
	url.hash = "";
	return { ok: true, url: url.toString(), ajustes };
}

export function urlChatCompletions(baseUrl: string): string {
	const endpoint = resolverEndpointChat(baseUrl);
	return endpoint.ok ? endpoint.url : `${limparUrlBase(baseUrl).replace(/\/+$/, "")}/chat/completions`;
}

const PARAMETRO_SECRETO = /key|token|secret|senha|pass|auth|sig|cred/i;

/** URL segura para exibir: sem usuário/senha e com parâmetros sensíveis (`?key=`…) mascarados. */
export function urlParaExibicao(url: string): string {
	const analisada = analisarUrlHttp(url);
	if (!analisada) return url.split(/[?#]/)[0];
	analisada.username = "";
	analisada.password = "";
	analisada.hash = "";
	for (const nome of [...new Set(analisada.searchParams.keys())]) {
		if (PARAMETRO_SECRETO.test(nome)) analisada.searchParams.set(nome, "***");
	}
	return analisada.toString();
}

/** Garante que a chave nunca apareça em texto exibido (alguns provedores ecoam a chave na mensagem de erro). */
export function ocultarSegredo(texto: string, chave: string): string {
	const segredo = limparChaveApi(chave);
	return segredo.length >= 6 ? texto.split(segredo).join("***") : texto;
}

/** Campos obrigatórios ainda não preenchidos (`baseUrl`, `modelo` e, para remotos, `apiKey`). */
export function camposFaltantesProvedor(provedor: ProvedorIA): string[] {
	const faltas: string[] = [];
	const base = limparUrlBase(provedor.baseUrl);
	if (base === "") faltas.push("URL base");
	else if (!/^https?:\/\//i.test(base)) faltas.push("URL base (deve começar com http:// ou https://)");
	else if (!resolverEndpointChat(base).ok) faltas.push("URL base (endereço inválido)");
	if (normalizarModelo(provedor.modelo, base) === "") faltas.push("modelo");
	if (!ehProvedorLocal(provedor) && limparChaveApi(provedor.apiKey) === "") faltas.push("chave de API");
	return faltas;
}

export function provedorConfigurado(provedor: ProvedorIA): boolean {
	return camposFaltantesProvedor(provedor).length === 0;
}
