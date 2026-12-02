// Cascata de IA (v1.1.1, continuação de ai.test.ts): classificação de erros HTTP, timeout lógico, lock inFlight e
// cancelamento por requestEpoch, "Testar Conexão" e contratos de dados das etapas do Feynman/desafios.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ContextoNota } from "./ai";
import {
	PERGUNTA_FEYNMAN_VALIDA,
	adiado,
	cederEventLoop,
	criarAmbienteIA,
	questoesValidas,
	resposta,
	respostaChat,
} from "./test-helpers";
import type { HttpResponse } from "./types";

const CTX: ContextoNota = { titulo: "Integrais Definidas", materia: "calculo", conteudo: "A integral definida mede a área sob a curva." };

describe("Cascata — classificação de erros HTTP", () => {
	it("401/403 e 404: aviso e avança SEM marcar esgotado", async () => {
		for (const status of [401, 403, 404]) {
			const amb = criarAmbienteIA({ ativar: ["gemini", "groq"] });
			amb.http.enfileirar(resposta(status, "erro"), respostaChat(questoesValidas(5)));
			const r = await amb.cascata.gerarQuestoes("kumon", CTX);
			assert.ok(r.ok, String(status));
			assert.equal(r.provedor.id, "groq");
			assert.equal(amb.estado.provedoresIA[0].esgotadoHoje, false, `${status} não esgota`);
			assert.ok(amb.avisos.some((a) => a.includes("Gemini") && a.includes(String(status))), `aviso para ${status}`);
			assert.equal(amb.http.requisicoes.length, 2, "sem retry em 4xx de autenticação");
		}
	});

	it("429 com Retry-After <= 5s: espera e tenta 1 vez no mesmo provedor", async () => {
		const esperas: number[] = [];
		const amb = criarAmbienteIA({ ativar: ["groq", "openrouter"], config: { esperar: async (ms) => void esperas.push(ms) } });
		amb.http.enfileirar(resposta(429, "Too many requests", { "Retry-After": "2" }), respostaChat(questoesValidas(5)));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(r.provedor.id, "groq");
		assert.deepEqual(esperas, [2000]);
		assert.equal(amb.http.requisicoes.length, 2);
		assert.equal(amb.estado.provedoresIA[1].esgotadoHoje, false);
	});

	it("429 de novo após o retry: avança (apenas 1 tentativa extra) sem esgotar quando não há indício de cota diária", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq", "openrouter"] });
		amb.http.enfileirar(
			resposta(429, "Too many requests", { "retry-after": "1" }),
			resposta(429, "Too many requests", { "retry-after": "1" }),
			respostaChat(questoesValidas(5)),
		);
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(r.provedor.id, "openrouter");
		assert.equal(amb.http.requisicoes.length, 3);
		assert.equal(amb.estado.provedoresIA[1].esgotadoHoje, false);
	});

	it("429 com Retry-After > 5s ou ausente: não espera, avança imediatamente", async () => {
		const variantes: Array<Record<string, string>> = [{ "Retry-After": "30" }, {}];
		for (const headers of variantes) {
			const esperas: number[] = [];
			const amb = criarAmbienteIA({ ativar: ["groq", "openrouter"], config: { esperar: async (ms) => void esperas.push(ms) } });
			amb.http.enfileirar(resposta(429, "slow down", headers), respostaChat(questoesValidas(5)));
			const r = await amb.cascata.gerarQuestoes("kumon", CTX);
			assert.ok(r.ok);
			assert.equal(r.provedor.id, "openrouter");
			assert.deepEqual(esperas, []);
			assert.equal(amb.http.requisicoes.length, 2);
		}
	});

	it("429 com indicação CLARA de cota diária: marca esgotadoHoje, PERSISTE e nas chamadas seguintes pula o provedor", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq", "openrouter"] });
		amb.http.enfileirar(
			resposta(429, { error: { message: "Rate limit reached on tokens per day (TPD): Limit 100000, Used 99990" } }),
			respostaChat(questoesValidas(5)),
			respostaChat(questoesValidas(5)),
		);
		const r1 = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r1.ok);
		assert.equal(r1.provedor.id, "openrouter");
		assert.equal(amb.estado.provedoresIA[1].esgotadoHoje, true);
		const ultima = amb.persistencias[amb.persistencias.length - 1];
		assert.equal(ultima.provedoresIA[1].esgotadoHoje, true, "esgotadoHoje foi persistido");

		const r2 = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r2.ok);
		assert.ok(amb.http.requisicoes[2].url.startsWith("https://openrouter.ai"), "groq foi pulado no dia");
		assert.equal(amb.http.requisicoes.length, 3);
	});

	it("429 com cota diária e Retry-After curto: tenta 1x e, persistindo o 429, marca esgotado", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq", "openrouter"] });
		const diario = () => resposta(429, "requests per day exceeded", { "retry-after": "1" });
		amb.http.enfileirar(diario(), diario(), respostaChat(questoesValidas(5)));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(amb.http.requisicoes.length, 3);
		assert.equal(amb.estado.provedoresIA[1].esgotadoHoje, true);
	});

	it("5xx, falha de rede e timeout avançam imediatamente (sem retry) e não esgotam o provedor", async () => {
		const amb = criarAmbienteIA({ ativar: ["gemini", "groq", "openrouter", "ollama-local"], config: { timeoutMs: 25 } });
		amb.http.enfileirar(
			resposta(503, "indisponível"),
			new Error("getaddrinfo ENOTFOUND"),
			() => new Promise<HttpResponse>(() => undefined), // nunca responde ⇒ timeout lógico
			respostaChat(questoesValidas(5)),
		);
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(r.provedor.id, "ollama-local");
		assert.equal(amb.http.requisicoes.length, 4);
		assert.ok(amb.estado.provedoresIA.every((p) => p.esgotadoHoje === false));
	});

	it("400 mencionando response_format: repete UMA vez sem esse campo", async () => {
		const amb = criarAmbienteIA({ ativar: ["openrouter"] });
		amb.http.enfileirar(resposta(400, { error: { message: "response_format json_object is not supported by this model" } }), respostaChat(questoesValidas(5)));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(amb.http.requisicoes.length, 2);
		assert.ok("response_format" in amb.http.corpo(0));
		assert.equal("response_format" in amb.http.corpo(1), false);
	});

	it("outros 4xx (ex.: 400 genérico) avançam; ao esgotar todos o resultado é 'todos-falharam' com detalhes e Notice", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq", "openrouter"] });
		amb.http.enfileirar(resposta(400, "bad request"), resposta(500, "oops"));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(!r.ok);
		assert.equal(r.motivo, "todos-falharam");
		assert.equal(r.detalhes.length, 2);
		assert.match(r.detalhes[0], /Groq Cloud: HTTP 400/);
		assert.match(r.detalhes[1], /OpenRouter: HTTP 500/);
		assert.ok(amb.avisos.some((a) => /Nenhum provedor de IA respondeu/.test(a)));
		assert.equal(amb.cascata.inFlight, false, "o lock é liberado ao terminar");
	});
});

describe("Cascata — timeout lógico de 15s via Promise.race", () => {
	it("o padrão é 15_000 ms por provedor", async () => {
		const { TIMEOUT_PROVEDOR_MS } = await import("./ai");
		assert.equal(TIMEOUT_PROVEDOR_MS, 15_000);
	});

	it("provedor que não responde estoura o timeout e a cascata segue para o próximo", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq", "openrouter"], config: { timeoutMs: 20 } });
		amb.http.enfileirar(() => new Promise<HttpResponse>(() => undefined), respostaChat(questoesValidas(5)));
		const inicio = Date.now();
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(r.provedor.id, "openrouter");
		assert.ok(Date.now() - inicio < 2000);
	});

	it("resposta que chega DEPOIS do timeout é ignorada (nunca muta estado nem reabre o provedor)", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq", "openrouter"], config: { timeoutMs: 15 } });
		const tardia = adiado<HttpResponse>();
		amb.http.enfileirar(() => tardia.promessa, respostaChat(questoesValidas(5)));
		const r = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(r.ok);
		assert.equal(r.provedor.id, "openrouter");
		const persistencias = amb.persistencias.length;
		tardia.resolver(resposta(429, "requests per day exceeded")); // chegaria a marcar esgotado
		await cederEventLoop();
		assert.equal(amb.estado.provedoresIA[1].esgotadoHoje, false);
		assert.equal(amb.persistencias.length, persistencias);
		assert.equal(amb.http.requisicoes.length, 2);
	});
});

describe("Cascata — lock inFlight e cancelamento lógico por requestEpoch (T6)", () => {
	it("apenas 1 requisição de IA por vez: a 2ª recebe 'ocupado' sem tocar na rede", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq"] });
		const d = adiado<HttpResponse>();
		amb.http.enfileirar(() => d.promessa);
		const primeira = amb.cascata.gerarQuestoes("kumon", CTX);
		await cederEventLoop();
		assert.equal(amb.cascata.inFlight, true);

		const segunda = await amb.cascata.gerarQuestoes("prova", CTX);
		assert.ok(!segunda.ok);
		assert.equal(segunda.motivo, "ocupado");
		const teste = await amb.cascata.testarConexao("groq");
		assert.ok(!teste.ok && teste.motivo === "ocupado");
		assert.equal(amb.http.requisicoes.length, 1);

		d.resolver(respostaChat(questoesValidas(5)));
		assert.ok((await primeira).ok);
		assert.equal(amb.cascata.inFlight, false);
	});

	it("cancelar(): incrementa requestEpoch, libera a UI na hora e resolve a operação como 'cancelado'", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq"] });
		const d = adiado<HttpResponse>();
		amb.http.enfileirar(() => d.promessa);
		const pendente = amb.cascata.gerarQuestoes("kumon", CTX);
		await cederEventLoop();
		assert.equal(amb.cascata.requestEpoch, 0);
		assert.equal(amb.cascata.inFlight, true);

		amb.cascata.cancelar();
		assert.equal(amb.cascata.requestEpoch, 1);
		assert.equal(amb.cascata.inFlight, false, "UI liberada imediatamente");

		const r = await pendente; // resolve SEM esperar a rede
		assert.ok(!r.ok);
		assert.equal(r.motivo, "cancelado");
		d.resolver(respostaChat(questoesValidas(5))); // evita promessa pendurada
	});

	it("resposta tardia após cancelar NUNCA muta estado, notifica ou dispara o próximo provedor", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq", "openrouter"] });
		const d = adiado<HttpResponse>();
		amb.http.enfileirar(() => d.promessa, respostaChat(questoesValidas(5)));
		const progresso: string[] = [];
		const pendente = amb.cascata.gerarQuestoes("kumon", CTX, (nome) => progresso.push(nome));
		await cederEventLoop();
		const persistenciasAntes = amb.persistencias.length;
		const avisosAntes = amb.avisos.length;
		amb.cascata.cancelar();
		await pendente;

		// Chega tarde: um 429 de cota diária que, sem o cancelamento, marcaria esgotado e avançaria.
		d.resolver(resposta(429, "tokens per day (TPD) exceeded"));
		await cederEventLoop(10);
		assert.equal(amb.estado.provedoresIA[1].esgotadoHoje, false, "não marcou esgotado");
		assert.equal(amb.persistencias.length, persistenciasAntes, "não persistiu nada");
		assert.equal(amb.avisos.length, avisosAntes, "não exibiu Notice");
		assert.equal(amb.http.requisicoes.length, 1, "não avançou para o próximo provedor");
		assert.deepEqual(progresso, ["Groq Cloud"], "a UI não foi atualizada pelo zumbi");
	});

	it("também descarta 401 (aviso) e 200 válido que chegam depois do cancelamento", async () => {
		for (const tardia of [resposta(401, "x"), respostaChat(questoesValidas(5))]) {
			const amb = criarAmbienteIA({ ativar: ["groq", "openrouter"] });
			const d = adiado<HttpResponse>();
			amb.http.enfileirar(() => d.promessa);
			const pendente = amb.cascata.gerarQuestoes("kumon", CTX);
			await cederEventLoop();
			const avisosAntes = amb.avisos.length;
			amb.cascata.cancelar();
			assert.equal((await pendente).ok, false);
			d.resolver(tardia);
			await cederEventLoop(10);
			assert.equal(amb.avisos.length, avisosAntes);
			assert.equal(amb.http.requisicoes.length, 1);
		}
	});

	it("uma nova requisição pode começar logo após cancelar; o zumbi não libera o lock da nova", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq"] });
		const antiga = adiado<HttpResponse>();
		const nova = adiado<HttpResponse>();
		amb.http.enfileirar(() => antiga.promessa, () => nova.promessa);

		const p1 = amb.cascata.gerarQuestoes("kumon", CTX);
		await cederEventLoop();
		amb.cascata.cancelar();
		await p1;

		const p2 = amb.cascata.gerarQuestoes("kumon", CTX);
		await cederEventLoop();
		assert.equal(amb.cascata.inFlight, true, "a requisição nova está em andamento");

		antiga.resolver(respostaChat(questoesValidas(5))); // o zumbi termina agora…
		await cederEventLoop(10);
		assert.equal(amb.cascata.inFlight, true, "…e NÃO libera o lock da requisição nova");

		nova.resolver(respostaChat(questoesValidas(5)));
		const r2 = await p2;
		assert.ok(r2.ok);
		assert.equal(amb.cascata.inFlight, false);
		assert.equal(amb.http.requisicoes.length, 2);
	});

	it("cancelar sem nada em andamento é inofensivo", () => {
		const amb = criarAmbienteIA({});
		amb.cascata.cancelar();
		assert.equal(amb.cascata.requestEpoch, 1);
		assert.equal(amb.cascata.inFlight, false);
	});

	it("cancelar durante a espera do Retry-After não dispara o retry", async () => {
		const liberarEspera = adiado<void>();
		const amb = criarAmbienteIA({ ativar: ["groq"], config: { esperar: () => liberarEspera.promessa } });
		amb.http.enfileirar(resposta(429, "x", { "retry-after": "3" }), respostaChat(questoesValidas(5)));
		const pendente = amb.cascata.gerarQuestoes("kumon", CTX);
		await cederEventLoop();
		amb.cascata.cancelar();
		assert.equal((await pendente).ok, false);
		liberarEspera.resolver();
		await cederEventLoop(10);
		assert.equal(amb.http.requisicoes.length, 1, "o retry não aconteceu");
	});
});

describe("Testar Conexão — chat/completions mínimo com max_tokens: 1 (T6)", () => {
	it("funciona com o provedor DESATIVADO, envia o corpo mínimo e NÃO ativa o provedor", async () => {
		const amb = criarAmbienteIA({});
		const groq = amb.estado.provedoresIA[1];
		groq.apiKey = "gsk_teste";
		groq.modelo = "llama-x";
		assert.equal(groq.ativo, false);
		amb.http.enfileirar(resposta(200, { choices: [{ message: { content: "h" } }] }));

		const r = await amb.cascata.testarConexao("groq");
		assert.ok(r.ok);
		assert.equal(r.status, 200);

		const req = amb.http.requisicoes[0];
		assert.equal(req.url, "https://api.groq.com/openai/v1/chat/completions");
		assert.equal(req.url.includes("/models"), false, "nunca usa /models");
		assert.equal(req.throw, false);
		assert.equal(req.headers?.Authorization, "Bearer gsk_teste");
		assert.deepEqual(amb.http.corpo(0), { model: "llama-x", max_tokens: 1, messages: [{ role: "user", content: "hi" }] });
		assert.equal(groq.ativo, false, "sucesso não ativa o provedor automaticamente");
		assert.ok(groq.validadoEm, "registra validadoEm");
		assert.equal(amb.persistencias.at(-1)?.provedoresIA[1].validadoEm, groq.validadoEm);
		assert.ok(amb.avisos.some((a) => /conexão OK/.test(a) && /NÃO foi ativado/.test(a)));
	});

	it("exige baseUrl, modelo e (remotos) apiKey; Ollama local dispensa a chave", async () => {
		const amb = criarAmbienteIA({});
		const incompleto = await amb.cascata.testarConexao("gemini"); // sem modelo e sem chave
		assert.ok(!incompleto.ok);
		assert.equal(incompleto.motivo, "incompleto");
		assert.match(incompleto.mensagem, /modelo/);
		assert.match(incompleto.mensagem, /chave de API/);
		assert.equal(amb.http.requisicoes.length, 0);

		amb.estado.provedoresIA[3].baseUrl = "";
		assert.equal((await amb.cascata.testarConexao("ollama-local")).ok, false);
		amb.estado.provedoresIA[3].baseUrl = "http://localhost:11434/v1";
		amb.http.enfileirar(resposta(200, {}));
		assert.ok((await amb.cascata.testarConexao("ollama-local")).ok, "Ollama sem chave está completo");
		assert.equal(amb.http.requisicoes[0].headers?.Authorization, undefined);

		const inexistente = await amb.cascata.testarConexao("nao-existe");
		assert.ok(!inexistente.ok && inexistente.motivo === "inexistente");
	});

	it("classifica 401/403, 404, 429, 5xx, erro de rede e timeout, sem ativar nem marcar esgotado", async () => {
		const casos: Array<[string, () => HttpResponse | Error | Promise<HttpResponse>, string, number | undefined]> = [
			["401", () => resposta(401, "x"), "http", 401],
			["403", () => resposta(403, "x"), "http", 403],
			["404", () => resposta(404, "x"), "http", 404],
			["429", () => resposta(429, "per day"), "http", 429],
			["500", () => resposta(500, "x"), "http", 500],
			["rede", () => new Error("ENOTFOUND"), "rede", undefined],
			["timeout", () => new Promise<HttpResponse>(() => undefined), "timeout", undefined],
		];
		for (const [nome, fabricar, motivo, status] of casos) {
			const amb = criarAmbienteIA({ ativar: ["groq"], config: { timeoutMs: 20 } });
			amb.estado.provedoresIA[1].ativo = false;
			const roteiro = fabricar();
			amb.http.enfileirar(roteiro instanceof Error ? roteiro : typeof (roteiro as Promise<unknown>).then === "function" ? () => roteiro as Promise<HttpResponse> : (roteiro as HttpResponse));
			const r = await amb.cascata.testarConexao("groq");
			assert.ok(!r.ok, nome);
			assert.equal(r.motivo, motivo, nome);
			if (status !== undefined) assert.equal((r as { status?: number }).status, status, nome);
			assert.equal(amb.estado.provedoresIA[1].ativo, false, nome);
			assert.equal(amb.estado.provedoresIA[1].esgotadoHoje, false, `${nome}: o teste nunca esgota`);
			assert.equal(amb.estado.provedoresIA[1].validadoEm, null, nome);
			assert.equal(amb.cascata.inFlight, false, `${nome}: lock liberado`);
		}
	});

	it("o teste respeita o cancelamento lógico (resposta tardia não grava validadoEm)", async () => {
		const amb = criarAmbienteIA({});
		amb.estado.provedoresIA[3].ativo = false;
		const d = adiado<HttpResponse>();
		amb.http.enfileirar(() => d.promessa);
		const pendente = amb.cascata.testarConexao("ollama-local");
		await cederEventLoop();
		amb.cascata.cancelar();
		const r = await pendente;
		assert.ok(!r.ok && r.motivo === "cancelado");
		d.resolver(resposta(200, {}));
		await cederEventLoop(10);
		assert.equal(amb.estado.provedoresIA[3].validadoEm, null);
	});
});

describe("Etapas do Feynman e dos desafios (contratos de dados)", () => {
	it("Kumon devolve 5 questões tipadas; Feynman etapa 1 não exige sessão nem XP (apenas dados)", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq"] });
		amb.http.enfileirar(respostaChat(questoesValidas(5)), respostaChat(PERGUNTA_FEYNMAN_VALIDA));
		const kumon = await amb.cascata.gerarQuestoes("kumon", CTX);
		assert.ok(kumon.ok);
		assert.equal(kumon.dados.questoes.length, 5);
		for (const q of kumon.dados.questoes) {
			assert.equal(q.alternativas.length, 4);
			assert.ok(q.gabarito >= 0 && q.gabarito <= 3);
		}
		const f1 = await amb.cascata.gerarPerguntaFeynman(CTX);
		assert.ok(f1.ok);
		assert.deepEqual(Object.keys(f1.dados).sort(), ["criterios_esperados", "pergunta"]);
	});

	it("falha na etapa 2 do Feynman devolve ok:false (a UI preserva o texto e NÃO registra sessão)", async () => {
		const amb = criarAmbienteIA({ ativar: ["groq"] });
		amb.http.enfileirar(resposta(500, "x"));
		const r = await amb.cascata.avaliarFeynman(CTX, "P?", ["c"], "resposta longa do estudante");
		assert.ok(!r.ok);
		assert.equal(r.motivo, "todos-falharam");
	});
});
