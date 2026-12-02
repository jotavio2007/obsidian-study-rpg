// Regressão do HTTP 404 do Google AI Studio (Gemini) + montagem ÚNICA da requisição (teste de conexão = geração),
// normalização de URL/chave/modelo, diagnóstico de erro (URL final + mensagem real da API, sem a chave) e
// extração resiliente do JSON devolvido pelo LLM.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	camposFaltantesProvedor,
	descreverFalhaHttp,
	diagnosticarHttp,
	extrairCandidatosJson,
	limparChaveApi,
	limparUrlBase,
	mensagemErroApi,
	montarRequisicaoChat,
	normalizarModelo,
	ocultarSegredo,
	resolverEndpointChat,
	urlParaExibicao,
	type ContextoNota,
} from "./ai";
import { provedoresPadrao } from "./storage";
import { criarAmbienteIA, questoesValidas, resposta, respostaChat } from "./test-helpers";
import type { ProvedorIA } from "./types";

const CTX: ContextoNota = { titulo: "Integrais", materia: "calculo", conteudo: "A integral definida mede a área sob a curva." };
const ENDPOINT_GEMINI = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const CHAVE = "AIzaSyD-chave-de-teste-0123456789";
/** U+200B (zero-width space) e U+FEFF (BOM), montados por código: invisíveis que `trim()` não remove. */
const ZWSP = String.fromCharCode(0x200b);
const BOM = String.fromCharCode(0xfeff);
const TRAVESSAO = String.fromCharCode(0x2013); // "–" (autocorreção do teclado)

function urlDe(base: string): string {
	const r = resolverEndpointChat(base);
	assert.ok(r.ok, `URL deveria ser válida: ${base}`);
	return r.url;
}

function gemini(extra: Partial<ProvedorIA> = {}): ProvedorIA {
	return { ...provedoresPadrao()[0], apiKey: CHAVE, modelo: "gemini-2.5-flash", ativo: true, ...extra };
}

describe("resolverEndpointChat — a URL do relato vira EXATAMENTE o endpoint do Gemini", () => {
	it("https://generativelanguage.googleapis.com/v1beta/openai (sem barra) ⇒ …/v1beta/openai/chat/completions", () => {
		assert.equal(urlDe("https://generativelanguage.googleapis.com/v1beta/openai"), ENDPOINT_GEMINI);
		assert.equal(urlDe("https://generativelanguage.googleapis.com/v1beta/openai/"), ENDPOINT_GEMINI);
		assert.equal(urlDe("  https://generativelanguage.googleapis.com/v1beta/openai///  "), ENDPOINT_GEMINI);
	});

	it("nunca acrescenta /v1: nada de …/openai/v1/chat/completions", () => {
		for (const base of [
			"https://generativelanguage.googleapis.com/v1beta/openai",
			"https://generativelanguage.googleapis.com/v1beta/openai/",
			"https://api.groq.com/openai/v1",
			"https://openrouter.ai/api/v1/",
			"http://localhost:11434/v1",
		]) {
			const url = urlDe(base);
			assert.doesNotMatch(url, /\/v1\/v1|\/v1beta\/openai\/v1/, base);
			if (base.includes("generativelanguage")) assert.equal(url, ENDPOINT_GEMINI, base);
			assert.equal((url.match(/\/chat\/completions/g) ?? []).length, 1, base);
		}
		assert.equal(urlDe("https://api.groq.com/openai/v1"), "https://api.groq.com/openai/v1/chat/completions");
		assert.equal(urlDe("https://a.com/v1"), "https://a.com/v1/chat/completions");
		assert.equal(urlDe("https://api.perplexity.ai"), "https://api.perplexity.ai/chat/completions", "host sem versão: não inventa /v1");
	});

	it("corrige as variações que dão 404 no Google (todas verificadas contra o servidor real)", () => {
		for (const base of [
			"https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", // endpoint inteiro colado
			"https://generativelanguage.googleapis.com/v1beta/openai//",
			"https://generativelanguage.googleapis.com/v1beta/openai/v1", // /v1 "de OpenAI" acrescentado
			"https://generativelanguage.googleapis.com/v1beta", // sem /openai
			"https://generativelanguage.googleapis.com/v1/openai",
			"https://generativelanguage.googleapis.com",
			"https://GenerativeLanguage.googleapis.com/V1beta/OpenAI",
		]) {
			assert.equal(urlDe(base), ENDPOINT_GEMINI, base);
		}
		const r = resolverEndpointChat("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
		assert.ok(r.ok && r.ajustes.length > 0, "o ajuste automático é informado ao usuário");
	});

	it("remove invisíveis/espaços colados, não duplica /chat/completions nem a versão, preserva a query", () => {
		assert.equal(urlDe(`${BOM}https://generativelanguage.googleapis.com/v1beta/openai/${ZWSP}`), ENDPOINT_GEMINI);
		assert.equal(urlDe("https://api.groq.com/openai/v1/chat/completions"), "https://api.groq.com/openai/v1/chat/completions");
		assert.equal(urlDe("https://proxy.exemplo.com/v1/v1"), "https://proxy.exemplo.com/v1/chat/completions");
		assert.equal(
			urlDe("https://x.openai.azure.com/openai/deployments/gpt/chat/completions?api-version=2024-02-01#frag"),
			"https://x.openai.azure.com/openai/deployments/gpt/chat/completions?api-version=2024-02-01",
		);
	});

	it("completa caminhos incompletos SÓ de hosts conhecidos e de servidores locais sem caminho", () => {
		assert.equal(urlDe("https://api.groq.com"), "https://api.groq.com/openai/v1/chat/completions");
		assert.equal(urlDe("https://api.groq.com/openai"), "https://api.groq.com/openai/v1/chat/completions");
		assert.equal(urlDe("https://openrouter.ai/api"), "https://openrouter.ai/api/v1/chat/completions");
		assert.equal(urlDe("http://localhost:11434"), "http://localhost:11434/v1/chat/completions", "Ollama sem /v1");
		assert.equal(urlDe("http://192.168.0.10:1234/"), "http://192.168.0.10:1234/v1/chat/completions", "LM Studio na rede");
		assert.equal(urlDe("http://localhost:3000/api"), "http://localhost:3000/api/chat/completions", "Open WebUI: caminho mantido");
	});

	it("URL vazia, sem esquema ou ilegível ⇒ erro (nenhuma requisição é feita)", () => {
		for (const ruim of ["", "   ", "https://", "ftp://x.com", "texto"]) {
			assert.equal(resolverEndpointChat(ruim).ok, false, JSON.stringify(ruim));
		}
		assert.equal(urlDe("https://exa mple .com"), "https://example.com/chat/completions", "espaços colados no meio são removidos");
	});
});

describe("Normalização de chave e modelo (Android: autocapitalização, invisíveis, autocorreção)", () => {
	it("modelo do Gemini: minúsculo, sem 'models/', sem invisíveis/aspas e com hífen ASCII", () => {
		const base = "https://generativelanguage.googleapis.com/v1beta/openai";
		assert.equal(normalizarModelo("Gemini-2.5-flash", base), "gemini-2.5-flash", "1ª letra capitalizada pelo teclado");
		assert.equal(normalizarModelo("models/gemini-2.5-flash-lite", base), "gemini-2.5-flash-lite");
		assert.equal(normalizarModelo(` "gemini-2.5-flash${ZWSP}" `, base), "gemini-2.5-flash");
		assert.equal(normalizarModelo(`gemini-2.5${TRAVESSAO}flash`, base), "gemini-2.5-flash");
	});

	it("fora do Gemini a caixa do id é preservada (ids como 'meta-llama/Llama-3.3-70B' são sensíveis)", () => {
		assert.equal(normalizarModelo(" meta-llama/Llama-3.3-70B-Instruct ", "https://api.together.xyz/v1"), "meta-llama/Llama-3.3-70B-Instruct");
		assert.equal(normalizarModelo("qwen2.5:3b", "http://localhost:11434/v1"), "qwen2.5:3b");
	});

	it("chave: sem espaços/quebras/invisíveis, sem aspas e sem 'Bearer ' colado", () => {
		assert.equal(limparChaveApi(`  Bearer ${CHAVE}\n`), CHAVE);
		assert.equal(limparChaveApi(`"${CHAVE}"`), CHAVE);
		assert.equal(limparChaveApi(`${CHAVE.slice(0, 10)}${ZWSP}${CHAVE.slice(10)}`), CHAVE);
		assert.equal(limparChaveApi(`${ZWSP} `), "");
		assert.equal(limparUrlBase(` "https://a.com/v1" `), "https://a.com/v1");
	});

	it("camposFaltantesProvedor enxerga os mesmos valores normalizados que serão enviados", () => {
		assert.deepEqual(camposFaltantesProvedor(gemini({ apiKey: ZWSP })), ["chave de API"], "chave só com invisível = vazia");
		assert.deepEqual(camposFaltantesProvedor(gemini({ baseUrl: "https://" })), ["URL base (endereço inválido)"], "placeholder do provedor novo");
		assert.deepEqual(camposFaltantesProvedor(gemini({ modelo: ` ${ZWSP} ` })), ["modelo"]);
		assert.deepEqual(camposFaltantesProvedor(gemini()), []);
	});
});

describe("montarRequisicaoChat — o MESMO construtor no teste de conexão e na geração", () => {
	it("config 'suja' do celular ⇒ mesma URL, mesmo Authorization e mesmo modelo nas duas rotas", async () => {
		const amb = criarAmbienteIA({});
		Object.assign(amb.estado.provedoresIA[0], {
			ativo: true,
			baseUrl: ` https://generativelanguage.googleapis.com/v1beta/openai/${ZWSP}`,
			apiKey: ` Bearer ${CHAVE} `,
			modelo: "Gemini-2.5-flash",
		});
		amb.http.enfileirar(resposta(200, { choices: [{ message: { content: "h" } }] }), respostaChat(questoesValidas(5)));

		const teste = await amb.cascata.testarConexao("gemini");
		assert.ok(teste.ok);
		const geracao = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(geracao.ok);

		const [reqTeste, reqGeracao] = amb.http.requisicoes;
		for (const req of [reqTeste, reqGeracao]) {
			assert.equal(req.url, ENDPOINT_GEMINI);
			assert.equal(req.method, "POST");
			assert.equal(req.throw, false);
			assert.equal(req.contentType, "application/json");
			assert.deepEqual(req.headers, { Authorization: `Bearer ${CHAVE}` });
		}
		assert.equal(amb.http.corpo(0).model, "gemini-2.5-flash");
		assert.equal(amb.http.corpo(1).model, "gemini-2.5-flash");
		assert.equal(amb.http.corpo(0).max_tokens, 1, "o teste continua mínimo (SPEC)");
		assert.deepEqual(amb.http.corpo(1).response_format, { type: "json_object" });
	});

	it("a configuração EXATA do relato (URL sem barra, gemini-2.5-flash / -lite) chama o endpoint correto", async () => {
		for (const modelo of ["gemini-2.5-flash", "gemini-2.5-flash-lite"]) {
			const amb = criarAmbienteIA({});
			Object.assign(amb.estado.provedoresIA[0], { ativo: true, baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKey: CHAVE, modelo });
			amb.http.enfileirar(resposta(200, {}), respostaChat(questoesValidas(4)));
			assert.ok((await amb.cascata.testarConexao("gemini")).ok);
			assert.ok((await amb.cascata.gerarQuestoes("prova", CTX)).ok);
			assert.deepEqual(amb.http.requisicoes.map((r) => r.url), [ENDPOINT_GEMINI, ENDPOINT_GEMINI], modelo);
			assert.equal(amb.http.corpo(1).model, modelo);
		}
	});

	it("chave em query (?key=) vai na requisição, mas é mascarada em tudo que é exibido", () => {
		const montagem = montarRequisicaoChat(gemini({ baseUrl: `https://generativelanguage.googleapis.com/v1beta/openai?key=${CHAVE}` }), {
			messages: [{ role: "user", content: "hi" }],
		});
		assert.ok(montagem.ok);
		assert.equal(montagem.req.url, `${ENDPOINT_GEMINI}?key=${CHAVE}`);
		assert.equal(montagem.urlExibicao, `${ENDPOINT_GEMINI}?key=***`);
		assert.equal(urlParaExibicao("https://user:senha@a.com/v1/chat/completions?api_key=x&q=1"), "https://a.com/v1/chat/completions?api_key=***&q=1");
		assert.equal(ocultarSegredo(`a chave ${CHAVE} vazou`, CHAVE), "a chave *** vazou");
	});
});

describe("Diagnóstico de erro: mensagem REAL da API + URL final, nunca a chave", () => {
	it("lê o formato de erro de cada provedor", () => {
		// Gemini (compatível com OpenAI) devolve um ARRAY.
		assert.equal(
			mensagemErroApi(resposta(404, [{ error: { code: 404, message: "models/gemini-x is not found for API version v1beta", status: "NOT_FOUND" } }])),
			"models/gemini-x is not found for API version v1beta [NOT_FOUND]",
		);
		assert.equal(mensagemErroApi(resposta(400, { error: { message: "Invalid model", type: "invalid_request_error" } })), "Invalid model");
		assert.equal(mensagemErroApi(resposta(404, { error: 'model "x" not found, try pulling it first' })), 'model "x" not found, try pulling it first');
		assert.equal(
			mensagemErroApi(resposta(429, { error: { message: "Provider returned error", code: 429, metadata: { raw: "free-models-per-day" } } })),
			"Provider returned error (free-models-per-day)",
		);
		assert.equal(mensagemErroApi(resposta(422, { detail: [{ msg: "field required" }, { msg: "field required" }] })), "field required");
		assert.equal(mensagemErroApi(resposta(502, "<html><head><style>x{}</style></head><body><h1>Bad   Gateway</h1></body></html>")), "Bad Gateway");
		assert.equal(mensagemErroApi(resposta(404, "")), null, "404 SEM corpo = caminho inexistente no Google");
		assert.equal(mensagemErroApi(resposta(404, {})), null);
		assert.equal(mensagemErroApi(resposta(500, "x".repeat(1000)))?.length, 300, "mensagem longa é truncada");
	});

	it("classifica: 400 de chave inválida do Gemini = autenticação; 404 com/sem corpo; 429; 5xx", () => {
		const base = "https://generativelanguage.googleapis.com/v1beta/openai";
		const chave = diagnosticarHttp(resposta(400, [{ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } }]), base);
		assert.equal(chave.categoria, "autenticacao");
		const caminho = diagnosticarHttp(resposta(404, ""), base);
		assert.equal(caminho.rotulo, "endereço não encontrado");
		assert.match(caminho.dica ?? "", /URL base/);
		const modelo = diagnosticarHttp(resposta(404, [{ error: { message: "This model models/gemini-2.5-flash is no longer available to new users." } }]), base);
		assert.equal(modelo.rotulo, "modelo ou endereço não encontrado");
		assert.match(modelo.dica ?? "", /gemini-flash-latest/);
		assert.equal(diagnosticarHttp(resposta(404, { error: "x" }), "https://api.groq.com/openai/v1").dica, "Confira o nome exato do modelo na lista do provedor.");
		assert.equal(diagnosticarHttp(resposta(429, "x"), base).categoria, "limite");
		assert.equal(diagnosticarHttp(resposta(503, "x"), base).categoria, "servidor");
		assert.equal(diagnosticarHttp(resposta(400, "bad request"), base).categoria, "requisicao");
	});

	it("descreverFalhaHttp junta status, mensagem da API, dica, URL e modelo — e mascara a chave ecoada", () => {
		const diag = diagnosticarHttp(resposta(401, { error: { message: `Incorrect API key provided: ${CHAVE}` } }), "https://api.openai.com/v1");
		const texto = descreverFalhaHttp(diag, "https://api.openai.com/v1/chat/completions", "gpt-x", CHAVE);
		assert.match(texto, /^HTTP 401 — chave inválida ou sem permissão\. Resposta da API: “Incorrect API key provided: \*\*\*”\./);
		assert.match(texto, /URL: https:\/\/api\.openai\.com\/v1\/chat\/completions · modelo: gpt-x$/);
		assert.equal(texto.includes(CHAVE), false);
	});

	it("geração: o 404 de modelo aposentado chega ao usuário com a mensagem do Google, a URL e o modelo", async () => {
		const amb = criarAmbienteIA({ ativar: ["gemini", "groq"] });
		Object.assign(amb.estado.provedoresIA[0], { apiKey: CHAVE, modelo: "gemini-2.5-flash" });
		const msgGoogle = "This model models/gemini-2.5-flash is no longer available to new users. Please update your code to use a newer model.";
		amb.http.enfileirar(resposta(404, [{ error: { code: 404, message: msgGoogle, status: "NOT_FOUND" } }]), respostaChat(questoesValidas(5)));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(r.provedor.id, "groq", "fallback para o próximo provedor ativo");
		const aviso = amb.avisos.find((a) => a.includes("Gemini"));
		assert.ok(aviso);
		assert.ok(aviso.includes(msgGoogle), "mensagem real da API");
		assert.ok(aviso.includes(`URL: ${ENDPOINT_GEMINI}`), "URL final requisitada");
		assert.ok(aviso.includes("modelo: gemini-2.5-flash"));
		assert.match(aviso, /Tentando o próximo provedor…$/);
		assert.ok(amb.avisos.every((a) => !a.includes(CHAVE)), "a chave nunca aparece");
	});

	it("todos falham ⇒ `detalhes` traz, por provedor, status + mensagem + URL (para o painel do desafio)", async () => {
		const amb = criarAmbienteIA({ ativar: ["gemini", "groq"] });
		amb.http.enfileirar(
			resposta(400, [{ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } }]),
			resposta(429, { error: { message: "Rate limit reached for requests per minute" } }),
		);
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(!r.ok);
		assert.equal(r.detalhes.length, 2);
		assert.match(r.detalhes[0], /^Google AI Studio \(Gemini\): HTTP 400 — chave inválida ou sem permissão\. Resposta da API: “API key not valid/);
		assert.match(r.detalhes[0], /URL: https:\/\/generativelanguage\.googleapis\.com\/v1beta\/openai\/chat\/completions/);
		assert.match(r.detalhes[1], /^Groq Cloud: HTTP 429 — limite de requisições ou cota atingido\. Resposta da API: “Rate limit reached/);
		assert.equal(amb.estado.provedoresIA[1].esgotadoHoje, false, "limite por minuto não esgota o dia");
		assert.ok(amb.avisos.some((a) => /Groq Cloud: HTTP 429/.test(a) && !/Tentando o próximo/.test(a)), "último provedor: sem 'tentando o próximo'");
	});

	it("429 de cota diária no 1º provedor: pausa-o, avisa com a mensagem e usa o 2º sem travar", async () => {
		const amb = criarAmbienteIA({ ativar: ["gemini", "groq"] });
		amb.http.enfileirar(
			resposta(429, [{ error: { code: 429, message: "Quota exceeded for metric: GenerateRequestsPerDayPerProjectPerModel-FreeTier", status: "RESOURCE_EXHAUSTED" } }]),
			respostaChat(questoesValidas(5)),
		);
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok && r.provedor.id === "groq");
		assert.equal(amb.estado.provedoresIA[0].esgotadoHoje, true);
		assert.ok(amb.avisos.some((a) => /PerDay/.test(a) && /Cota diária esgotada/.test(a)));
		assert.equal(amb.cascata.inFlight, false);
	});

	it("Testar conexão: falha traz URL + mensagem da API no resultado (exibido no status das configurações)", async () => {
		const amb = criarAmbienteIA({});
		Object.assign(amb.estado.provedoresIA[0], { apiKey: CHAVE, modelo: "gemini-2.5-flash" });
		amb.http.enfileirar(resposta(404, [{ error: { code: 404, message: "models/gemini-2.5-flash is not found for API version v1beta", status: "NOT_FOUND" } }]));
		const r = await amb.cascata.testarConexao("gemini");
		assert.ok(!r.ok);
		assert.equal(r.motivo, "http");
		assert.equal(r.status, 404);
		assert.equal(r.url, ENDPOINT_GEMINI);
		assert.equal(r.mensagemApi, "models/gemini-2.5-flash is not found for API version v1beta [NOT_FOUND]");
		assert.match(r.mensagem, /HTTP 404 — modelo ou endereço não encontrado\. Resposta da API: “models\/gemini-2\.5-flash is not found/);
		assert.match(r.mensagem, /URL: https:\/\/generativelanguage\.googleapis\.com\/v1beta\/openai\/chat\/completions · modelo: gemini-2\.5-flash/);
		assert.equal(r.mensagem.includes(CHAVE), false);
	});

	it("Testar conexão: sucesso informa URL e modelo; modelo que recusa max_tokens é testado 1x sem ele", async () => {
		const amb = criarAmbienteIA({});
		Object.assign(amb.estado.provedoresIA[1], { apiKey: "gsk_teste_123456", modelo: "reasoning-x" });
		amb.http.enfileirar(
			resposta(400, { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } }),
			resposta(200, { choices: [{ message: { content: "h" } }] }),
		);
		const r = await amb.cascata.testarConexao("groq");
		assert.ok(r.ok);
		assert.equal(r.url, "https://api.groq.com/openai/v1/chat/completions");
		assert.match(r.mensagem, /conexão OK \(HTTP 200\) · modelo reasoning-x · https:\/\/api\.groq\.com/);
		assert.equal(amb.http.requisicoes.length, 2);
		assert.equal(amb.http.corpo(0).max_tokens, 1);
		assert.equal("max_tokens" in amb.http.corpo(1), false);
	});

	it("falha de rede/timeout também informa a URL final", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq"] });
		amb.http.enfileirar(new Error("net::ERR_NAME_NOT_RESOLVED"));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(!r.ok);
		assert.match(r.detalhes[0], /falha de rede \(net::ERR_NAME_NOT_RESOLVED\) · URL: https:\/\/api\.groq\.com\/openai\/v1\/chat\/completions/);
	});
});

describe("Extração resiliente do JSON do LLM", () => {
	it("o primeiro candidato que PASSA NO SCHEMA vence: um 'exemplo' antes da resposta não força retry", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq"] });
		const texto = `Formato pedido: {"questoes": []}\n\nAqui está:\n\`\`\`json\n${JSON.stringify(questoesValidas(5))}\n\`\`\``;
		amb.http.enfileirar(respostaChat(texto));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(amb.http.requisicoes.length, 1, "sem retry corretivo");
	});

	it("ignora blocos <think> (com chaves dentro) e aceita JSON duplamente codificado", () => {
		assert.deepEqual(extrairCandidatosJson('<think>rascunho {"a": 0} {</think>\n{"a": 1}'), [{ a: 1 }]);
		assert.deepEqual(extrairCandidatosJson(JSON.stringify(JSON.stringify({ a: 2 }))), [{ a: 2 }]);
		assert.deepEqual(extrairCandidatosJson('```json\n{"a":1}\n```\ntexto {"b":2}'), [{ a: 1 }, { b: 2 }]);
	});

	it("reparo tolerante (vírgula sobrando, comentários — sempre fora de strings) vem DEPOIS dos candidatos estritos", () => {
		assert.deepEqual(extrairCandidatosJson('{"a": [1, 2,], // comentário\n "b": "x, }", /* bloco */ "c": 3,}'), [{ a: [1, 2], b: "x, }", c: 3 }]);
		assert.deepEqual(extrairCandidatosJson('{"url": "https://exemplo.com/a//b",}'), [{ url: "https://exemplo.com/a//b" }]);
		assert.deepEqual(extrairCandidatosJson('{"a":1,} {"b":2}'), [{ b: 2 }, { a: 1 }], "o estrito primeiro; o reparado depois");
		assert.deepEqual(extrairCandidatosJson("sem json"), []);
	});

	it("vírgula sobrando na única resposta do modelo local não custa um retry corretivo", async () => {
		const amb = criarAmbienteIA({ ativar: ["ollama-local"] });
		const json = JSON.stringify(questoesValidas(5)).replace(/\]\}$/, ",]}");
		amb.http.enfileirar(respostaChat(json));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(amb.http.requisicoes.length, 1);
	});
});
