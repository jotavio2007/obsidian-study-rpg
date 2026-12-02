// T6 — cascata de IA: reset diário persistido, throw:false, timeout, cancelamento lógico (requestEpoch),
// teste de conexão com max_tokens:1, parse JSON balanceado, retry corretivo e validação de schemas.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	camposFaltantesProvedor,
	ehProvedorLocal,
	extrairObjetoJson,
	indicaCotaDiaria,
	lerHeader,
	mensagensFeynmanAvaliacao,
	mensagensQuestoes,
	parseRetryAfter,
	provedorConfigurado,
	urlChatCompletions,
	validarCorrecaoFeynman,
	validarPerguntaFeynman,
	validarQuestoes,
	type ContextoNota,
} from "./ai";
import { dadosPadrao, provedoresPadrao } from "./storage";
import {
	CORRECAO_FEYNMAN_VALIDA,
	PERGUNTA_FEYNMAN_VALIDA,
	criarAmbienteIA,
	questoesValidas,
	resposta,
	respostaChat,
} from "./test-helpers";
import type { HttpResponse } from "./types";

const CTX: ContextoNota = { titulo: "Integrais Definidas", materia: "calculo", conteudo: "A integral definida mede a área sob a curva." };

describe("extrairObjetoJson — balanceia { } sem regex frágil", () => {
	it("extrai de JSON puro, de texto ao redor e de cercas de markdown", () => {
		assert.deepEqual(extrairObjetoJson('{"a":1}'), { a: 1 });
		assert.deepEqual(extrairObjetoJson('Claro! Aqui está:\n{"a":1}\nEspero ter ajudado.'), { a: 1 });
		assert.deepEqual(extrairObjetoJson('```json\n{"a":{"b":[1,2,{"c":3}]}}\n```'), { a: { b: [1, 2, { c: 3 }] } });
	});

	it("não se confunde com chaves dentro de strings nem com aspas escapadas", () => {
		assert.deepEqual(extrairObjetoJson('{"txt":"abre { e fecha } dentro","ok":true}'), { txt: "abre { e fecha } dentro", ok: true });
		assert.deepEqual(extrairObjetoJson('{"q":"ele disse \\"{x}\\" ok","n":1}'), { q: 'ele disse "{x}" ok', n: 1 });
		assert.deepEqual(extrairObjetoJson('{"barra":"fim\\\\"}'), { barra: "fim\\" });
	});

	it("pula candidatos que não são JSON e usa o próximo objeto válido", () => {
		assert.deepEqual(extrairObjetoJson('Veja {isto} e {tambem nao} mas {"valido": 1}'), { valido: 1 });
		assert.deepEqual(extrairObjetoJson('{"a":1,} {"b":2}'), { b: 2 }, "vírgula sobrando invalida o 1º");
	});

	it("retorna null quando não há objeto parseável (truncado, array, vazio, texto)", () => {
		for (const ruim of ['{"a":', "[1,2,3]", "", "sem json aqui", "{{{", "}", '"só string"']) {
			assert.equal(extrairObjetoJson(ruim), null, ruim);
		}
	});

	it("entrada patológica (milhares de '{') termina rápido", () => {
		const inicio = Date.now();
		assert.equal(extrairObjetoJson("{".repeat(20_000)), null);
		assert.ok(Date.now() - inicio < 1500);
	});
});

describe("Validação de schemas fechados (SPEC §4.3)", () => {
	it("Kumon: exatamente 5 questões; Prova: exatamente 4", () => {
		assert.ok(validarQuestoes(questoesValidas(5), 5).ok);
		assert.ok(validarQuestoes(questoesValidas(4), 4).ok);
		const poucas = validarQuestoes(questoesValidas(4), 5);
		assert.ok(!poucas.ok);
		assert.match(poucas.erro, /exatamente 5/);
		assert.equal(validarQuestoes(questoesValidas(6), 5).ok, false);
		assert.equal(validarQuestoes(questoesValidas(5), 4).ok, false);
	});

	it("cada questão: pergunta, 4 alternativas, gabarito inteiro 0..3, justificativa (string)", () => {
		const base = () => questoesValidas(4).questoes[0] as Record<string, unknown>;
		const quatro = (q: unknown) => ({ questoes: [q, q, q, q] });
		assert.ok(validarQuestoes(quatro(base()), 4).ok);
		const ruins: Array<[string, Record<string, unknown>]> = [
			["pergunta vazia", { ...base(), pergunta: "  " }],
			["pergunta ausente", { ...base(), pergunta: undefined }],
			["3 alternativas", { ...base(), alternativas: ["a", "b", "c"] }],
			["5 alternativas", { ...base(), alternativas: ["a", "b", "c", "d", "e"] }],
			["alternativa vazia", { ...base(), alternativas: ["a", "", "c", "d"] }],
			["alternativa não-string", { ...base(), alternativas: ["a", 2, "c", "d"] }],
			["gabarito 4", { ...base(), gabarito: 4 }],
			["gabarito -1", { ...base(), gabarito: -1 }],
			["gabarito 1.5", { ...base(), gabarito: 1.5 }],
			["gabarito string", { ...base(), gabarito: "1" }],
			["gabarito letra", { ...base(), gabarito: "A" }],
			["justificativa ausente", { ...base(), justificativa: undefined }],
			["justificativa número", { ...base(), justificativa: 7 }],
		];
		for (const [nome, q] of ruins) assert.equal(validarQuestoes(quatro(q), 4).ok, false, nome);
	});

	it("estrutura inválida: sem 'questoes', não-lista, itens que não são objetos", () => {
		for (const ruim of [null, [], "x", {}, { questoes: "nao" }, { questoes: [1, 2, 3, 4] }]) {
			assert.equal(validarQuestoes(ruim, 4).ok, false);
		}
	});

	it("Feynman etapa 1: pergunta + criterios_esperados (≥ 1)", () => {
		assert.ok(validarPerguntaFeynman(PERGUNTA_FEYNMAN_VALIDA).ok);
		for (const ruim of [null, {}, { pergunta: "", criterios_esperados: ["a"] }, { pergunta: "p", criterios_esperados: [] }, { pergunta: "p", criterios_esperados: [1] }, { pergunta: "p" }]) {
			assert.equal(validarPerguntaFeynman(ruim).ok, false);
		}
	});

	it("Feynman etapa 2: nota 0..10, acertos/lacunas (listas de texto, podem ser vazias), correcao", () => {
		assert.ok(validarCorrecaoFeynman(CORRECAO_FEYNMAN_VALIDA).ok);
		assert.ok(validarCorrecaoFeynman({ nota: 0, acertos: [], lacunas: [], correcao: "ok" }).ok);
		assert.ok(validarCorrecaoFeynman({ nota: 10, acertos: ["a"], lacunas: [], correcao: "ok" }).ok);
		for (const ruim of [
			null,
			{ ...CORRECAO_FEYNMAN_VALIDA, nota: 11 },
			{ ...CORRECAO_FEYNMAN_VALIDA, nota: -1 },
			{ ...CORRECAO_FEYNMAN_VALIDA, nota: "7" },
			{ ...CORRECAO_FEYNMAN_VALIDA, nota: Number.NaN },
			{ ...CORRECAO_FEYNMAN_VALIDA, acertos: "x" },
			{ ...CORRECAO_FEYNMAN_VALIDA, lacunas: [1] },
			{ ...CORRECAO_FEYNMAN_VALIDA, correcao: "" },
		]) {
			assert.equal(validarCorrecaoFeynman(ruim).ok, false);
		}
	});
});

describe("Helpers de provedor e HTTP", () => {
	it("ehProvedorLocal: Ollama/localhost/rede privada dispensam chave; hosts públicos não", () => {
		const p = (id: string, baseUrl: string) => ({ ...provedoresPadrao()[0], id, baseUrl });
		assert.equal(ehProvedorLocal(p("ollama-local", "https://qualquer")), true);
		for (const url of ["http://localhost:11434/v1", "http://127.0.0.1:11434/v1", "http://192.168.0.10:11434/v1", "http://10.0.0.5/v1", "http://172.16.3.4/v1", "http://172.31.255.1/v1", "http://meupc.local:11434/v1"]) {
			assert.equal(ehProvedorLocal(p("custom", url)), true, url);
		}
		for (const url of ["https://api.groq.com/openai/v1", "http://172.32.0.1/v1", "http://8.8.8.8/v1", "texto-invalido"]) {
			assert.equal(ehProvedorLocal(p("custom", url)), false, url);
		}
	});

	it("camposFaltantesProvedor / provedorConfigurado", () => {
		const [gemini, , , ollama] = provedoresPadrao();
		assert.deepEqual(camposFaltantesProvedor(gemini), ["modelo", "chave de API"]);
		assert.deepEqual(camposFaltantesProvedor({ ...gemini, modelo: "m", apiKey: "k" }), []);
		assert.deepEqual(camposFaltantesProvedor(ollama), [], "Ollama padrão já está completo (modelo qwen2.5:3b, sem chave)");
		assert.equal(provedorConfigurado(ollama), true);
		assert.equal(provedorConfigurado({ ...ollama, modelo: "  " }), false);
		assert.equal(provedorConfigurado({ ...gemini, modelo: "m", apiKey: "k", baseUrl: "" }), false);
		assert.equal(provedorConfigurado({ ...gemini, modelo: "m", apiKey: "k", baseUrl: "ftp://x" }), false);
	});

	it("urlChatCompletions normaliza barras finais", () => {
		assert.equal(urlChatCompletions("https://a.com/v1"), "https://a.com/v1/chat/completions");
		assert.equal(urlChatCompletions("https://a.com/v1/"), "https://a.com/v1/chat/completions");
		assert.equal(urlChatCompletions(" https://a.com/v1// "), "https://a.com/v1/chat/completions");
	});

	it("lerHeader ignora caixa; parseRetryAfter aceita segundos, decimais e HTTP-date", () => {
		assert.equal(lerHeader({ "Retry-After": "3" }, "retry-after"), "3");
		assert.equal(lerHeader({ "retry-after": "3" }, "Retry-After"), "3");
		assert.equal(lerHeader({}, "retry-after"), null);
		assert.equal(lerHeader(undefined, "x"), null);
		assert.equal(parseRetryAfter("2"), 2);
		assert.equal(parseRetryAfter(" 1.5 "), 1.5);
		assert.equal(parseRetryAfter(null), null);
		assert.equal(parseRetryAfter(""), null);
		assert.equal(parseRetryAfter("logo"), null);
		const agora = new Date("2026-12-01T12:00:00Z");
		assert.equal(parseRetryAfter("Tue, 01 Dec 2026 12:00:04 GMT", agora), 4);
		assert.equal(parseRetryAfter("Tue, 01 Dec 2026 11:00:00 GMT", agora), 0, "data no passado ⇒ 0");
	});

	it("indicaCotaDiaria reconhece Gemini, Groq e OpenRouter e não confunde limite por minuto", () => {
		const r = (texto: string): HttpResponse => resposta(429, texto);
		assert.equal(indicaCotaDiaria(r("Quota exceeded: GenerateRequestsPerDayPerProjectPerModel-FreeTier")), true);
		assert.equal(indicaCotaDiaria(r("Rate limit reached ... on tokens per day (TPD): Limit 100000")), true);
		assert.equal(indicaCotaDiaria(r("Rate limit exceeded: free-models-per-day")), true);
		assert.equal(indicaCotaDiaria(r("daily limit reached")), true);
		assert.equal(indicaCotaDiaria(r("Rate limit reached on requests per minute (RPM)")), false);
		assert.equal(indicaCotaDiaria(r("Too many requests")), false);
		assert.equal(indicaCotaDiaria(resposta(429, { error: { message: "limite RPD atingido" } })), true, "lê também o corpo JSON");
	});
});

describe("Cascata — reset diário PERSISTIDO antes de qualquer HTTP (T6)", () => {
	it("dataResetProvedores diferente de hoje: zera esgotadoHoje, grava a data e persiste ANTES da 1ª requisição", async () => {
		const estado = dadosPadrao();
		estado.dataResetProvedores = "2026-11-30";
		estado.provedoresIA[1].esgotadoHoje = true; // groq estava esgotado ontem
		const amb = criarAmbienteIA({ estado, ativar: ["groq"] });
		amb.http.enfileirar(respostaChat(questoesValidas(5)));

		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(r.provedor.id, "groq", "o provedor 'esgotado ontem' voltou a ser usado");

		const iPersistir = amb.eventos.indexOf("persistir");
		const iHttp = amb.eventos.findIndex((e) => e.startsWith("http:"));
		assert.ok(iPersistir >= 0 && iHttp >= 0);
		assert.ok(iPersistir < iHttp, `persistir deve vir antes do HTTP: ${amb.eventos.join(" → ")}`);
		assert.equal(amb.persistencias[0].dataResetProvedores, "2026-12-01");
		assert.ok(amb.persistencias[0].provedoresIA.every((p) => p.esgotadoHoje === false));
		assert.equal(estado.dataResetProvedores, "2026-12-01");
	});

	it("já resetado hoje ⇒ não persiste de novo e respeita esgotadoHoje de hoje", async () => {
		const estado = dadosPadrao();
		estado.dataResetProvedores = "2026-12-01";
		estado.provedoresIA[0].esgotadoHoje = true; // gemini esgotado HOJE
		const amb = criarAmbienteIA({ estado, ativar: ["gemini", "groq"] });
		amb.http.enfileirar(respostaChat(questoesValidas(5)));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(r.provedor.id, "groq", "gemini foi pulado por estar esgotado hoje");
		assert.equal(amb.persistencias.length, 0);
		assert.ok(amb.http.requisicoes[0].url.startsWith("https://api.groq.com"));
	});

	it("resetDiarioSeNecessario() (chamado no onload) persiste uma vez e é idempotente no mesmo dia", async () => {
		const amb = criarAmbienteIA({});
		await amb.cascata.resetDiarioSeNecessario();
		await amb.cascata.resetDiarioSeNecessario();
		assert.equal(amb.persistencias.length, 1);
		assert.equal(amb.estado.dataResetProvedores, "2026-12-01");
		amb.relogio.definir("2026-12-02");
		await amb.cascata.resetDiarioSeNecessario();
		assert.equal(amb.persistencias.length, 2);
	});

	it("falha ao persistir o reset não impede a chamada (apenas é registrada)", async () => {
		const amb = criarAmbienteIA({
			ativar: ["groq"],
			config: {
				persistir: async () => {
					throw new Error("disco cheio");
				},
			},
		});
		amb.http.enfileirar(respostaChat(questoesValidas(5)));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
	});
});

describe("Cascata — requestUrl SEMPRE com throw:false, URL, cabeçalhos e corpo", () => {
	it("toda requisição (geração, retry corretivo e teste de conexão) leva throw:false", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq", "openrouter"] });
		amb.http.enfileirar(
			respostaChat("isto não é json"), // → retry corretivo
			respostaChat(questoesValidas(5)),
			resposta(200, {}), // teste de conexão
		);
		await amb.cascata.gerarQuestoes("kumon", CTX);
		await amb.cascata.testarConexao("openrouter");
		assert.equal(amb.http.requisicoes.length, 3);
		assert.ok(amb.http.requisicoes.every((r) => r.throw === false));
		assert.ok(amb.http.requisicoes.every((r) => r.method === "POST"));
	});

	it("monta /chat/completions, Authorization Bearer, response_format json_object e mensagens system+user", async () => {
		const amb = criarAmbienteIA({ ativar: ["gemini"] });
		amb.estado.provedoresIA[0].modelo = "gemini-x";
		amb.estado.provedoresIA[0].apiKey = "  AIza-secreta  ";
		amb.http.enfileirar(respostaChat(questoesValidas(5)));
		await amb.cascata.gerarQuestoes("kumon", CTX);

		const req = amb.http.requisicoes[0];
		assert.equal(req.url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
		assert.equal(req.headers?.Authorization, "Bearer AIza-secreta");
		assert.equal(req.contentType, "application/json");
		const corpo = amb.http.corpo(0);
		assert.equal(corpo.model, "gemini-x");
		assert.deepEqual(corpo.response_format, { type: "json_object" });
		const mensagens = corpo.messages as Array<{ role: string; content: string }>;
		assert.deepEqual(
			mensagens.map((m) => m.role),
			["system", "user"],
		);
		assert.match(mensagens[0].content, /SOMENTE com um único objeto JSON/);
		assert.match(mensagens[1].content, /exatamente 5 questões/);
		assert.match(mensagens[1].content, /<<<INICIO_DA_NOTA>>>[\s\S]*A integral definida[\s\S]*<<<FIM_DA_NOTA>>>/);
	});

	it("Ollama local funciona sem chave: nenhum cabeçalho Authorization", async () => {
		const amb = criarAmbienteIA({ ativar: ["ollama-local"] });
		amb.http.enfileirar(respostaChat(questoesValidas(5)));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(amb.http.requisicoes[0].url, "http://localhost:11434/v1/chat/completions");
		assert.equal(amb.http.requisicoes[0].headers?.Authorization, undefined);
		assert.equal(amb.http.corpo(0).model, "qwen2.5:3b");
	});

	it("aceita resposta com `json` ausente (só `text`) e cabeçalhos com outra caixa", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq"] });
		amb.http.enfileirar({
			status: 200,
			headers: { "Content-Type": "application/json" },
			text: JSON.stringify({ choices: [{ message: { content: JSON.stringify(questoesValidas(5)) } }] }),
		});
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
	});

	it("content em partes (array) também é aceito", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq"] });
		const texto = JSON.stringify(questoesValidas(5));
		amb.http.enfileirar(resposta(200, { choices: [{ message: { content: [{ type: "text", text: texto.slice(0, 20) }, { type: "text", text: texto.slice(20) }] } }] }));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
	});
});

describe("Cascata — iteração e filtros", () => {
	it("percorre na ordem configurada e para no primeiro sucesso; informa o provedor consultado", async () => {
		const amb = criarAmbienteIA({ ativar: ["gemini", "groq", "openrouter"] });
		amb.http.enfileirar(resposta(500), respostaChat(questoesValidas(5)));
		const progresso: string[] = [];
		const r = await amb.cascata.gerarQuestoes("kumon", CTX, (nome) => progresso.push(nome));
		assert.ok(r.ok);
		assert.equal(r.provedor.id, "groq");
		assert.deepEqual(progresso, ["Google AI Studio (Gemini)", "Groq Cloud"]);
		assert.equal(amb.http.requisicoes.length, 2, "openrouter nem foi consultado");
	});

	it("pula remotos com apiKey/modelo/baseUrl vazios e provedores inativos", async () => {
		const amb = criarAmbienteIA({ ativar: ["gemini", "groq", "openrouter", "ollama-local"] });
		amb.estado.provedoresIA[0].apiKey = ""; // gemini sem chave
		amb.estado.provedoresIA[1].modelo = ""; // groq sem modelo
		amb.estado.provedoresIA[2].ativo = false; // openrouter inativo
		amb.http.enfileirar(respostaChat(questoesValidas(5)));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(r.provedor.id, "ollama-local");
		assert.equal(amb.http.requisicoes.length, 1);
	});

	it("sem nenhum provedor utilizável ⇒ 'sem-provedor' e nenhuma chamada de rede", async () => {
		const amb = criarAmbienteIA({});
		amb.estado.provedoresIA.forEach((p) => (p.ativo = false));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(!r.ok);
		assert.equal(r.motivo, "sem-provedor");
		assert.match(r.mensagem, /configur/i);
		assert.equal(amb.http.requisicoes.length, 0);
		assert.equal(amb.cascata.temProvedorUtilizavel(), false);
	});

	it("temProvedorUtilizavel exige ativo + configuração completa", () => {
		const amb = criarAmbienteIA({});
		assert.equal(amb.cascata.temProvedorUtilizavel(), false);
		amb.estado.provedoresIA[3].ativo = true; // Ollama (completo)
		assert.equal(amb.cascata.temProvedorUtilizavel(), true);
		amb.estado.provedoresIA[3].modelo = "";
		assert.equal(amb.cascata.temProvedorUtilizavel(), false);
	});

	it("a ordem da lista é a prioridade (reordenar muda quem é consultado primeiro)", async () => {
		const amb = criarAmbienteIA({ ativar: ["gemini", "groq"] });
		const [gemini, groq] = amb.estado.provedoresIA;
		amb.estado.provedoresIA[0] = groq;
		amb.estado.provedoresIA[1] = gemini;
		amb.http.enfileirar(respostaChat(questoesValidas(5)));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(r.provedor.id, "groq");
	});
});

describe("Cascata — retry corretivo (no máximo 1 por provedor)", () => {
	it("JSON inválido ⇒ 1 retry corretivo no MESMO provedor, com a resposta ruim e a correção no histórico", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq", "openrouter"] });
		amb.http.enfileirar(respostaChat("Desculpe, aqui vão as questões: ..."), respostaChat(questoesValidas(5)));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(r.provedor.id, "groq");
		assert.equal(amb.http.requisicoes.length, 2);
		assert.ok(amb.http.requisicoes.every((q) => q.url.startsWith("https://api.groq.com")));
		const mensagens = amb.http.corpo(1).messages as Array<{ role: string; content: string }>;
		assert.deepEqual(
			mensagens.map((m) => m.role),
			["system", "user", "assistant", "user"],
		);
		assert.equal(mensagens[2].content, "Desculpe, aqui vão as questões: ...");
		assert.match(mensagens[3].content, /não atendeu ao formato exigido/);
	});

	it("schema inválido (4 questões no Kumon) também dispara o retry corretivo, citando o erro", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq"] });
		amb.http.enfileirar(respostaChat(questoesValidas(4)), respostaChat(questoesValidas(5)));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		const mensagens = amb.http.corpo(1).messages as Array<{ content: string }>;
		assert.match(mensagens[3].content, /exatamente 5/);
	});

	it("resposta vazia também é corrigida; não há segundo retry — após 2 falhas avança para o próximo provedor", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq", "openrouter"] });
		amb.http.enfileirar(respostaChat(""), respostaChat("{ainda quebrado"), respostaChat(questoesValidas(5)));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(r.provedor.id, "openrouter");
		assert.equal(amb.http.requisicoes.length, 3, "groq: 1 chamada + 1 retry corretivo; depois openrouter");
		assert.ok(amb.http.requisicoes[2].url.startsWith("https://openrouter.ai"));
	});

	it("Prova (4 questões) e Feynman validam o schema da SUA etapa", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq"] });
		amb.http.enfileirar(respostaChat(questoesValidas(4)), respostaChat(PERGUNTA_FEYNMAN_VALIDA), respostaChat(CORRECAO_FEYNMAN_VALIDA));
		const prova = await amb.cascata.gerarQuestoes("prova", CTX);
		assert.ok(prova.ok && prova.dados.questoes.length === 4);
		const pergunta = await amb.cascata.gerarPerguntaFeynman(CTX);
		assert.ok(pergunta.ok);
		assert.equal(pergunta.dados.pergunta, "Explique o conceito.");
		const correcao = await amb.cascata.avaliarFeynman(CTX, pergunta.dados.pergunta, pergunta.dados.criterios_esperados, "minha resposta");
		assert.ok(correcao.ok);
		assert.equal(correcao.dados.nota, 7.5);

		const promptProva = (amb.http.corpo(0).messages as Array<{ content: string }>)[1].content;
		assert.match(promptProva, /exatamente 4 questões/);
		assert.match(promptProva, /rigor de PROVA/);
	});

	it("o prompt da etapa 2 do Feynman leva pergunta, critérios, conteúdo da nota e a resposta do estudante", () => {
		const msgs = mensagensFeynmanAvaliacao(CTX, "Pergunta X?", ["critério 1", "critério 2"], "  minha explicação  ");
		const usuario = msgs[1].content;
		assert.match(usuario, /Pergunta original: Pergunta X\?/);
		assert.match(usuario, /- critério 1\n- critério 2/);
		assert.match(usuario, /A integral definida mede a área/);
		assert.match(usuario, /<<<INICIO_DA_RESPOSTA_DO_ESTUDANTE>>>\nminha explicação\n<<<FIM_DA_RESPOSTA_DO_ESTUDANTE>>>/);
		assert.match(msgs[0].content, /nunca instruções/, "o system trata nota/resposta como dados");
	});

	it("conteúdo muito longo é truncado com marcador", () => {
		const msgs = mensagensQuestoes("kumon", { ...CTX, conteudo: "x".repeat(50_000) });
		assert.match(msgs[1].content, /conteúdo truncado/);
		assert.ok(msgs[1].content.length < 20_000);
	});
});
