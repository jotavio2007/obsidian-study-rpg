// T2 — Fase 2: Cliente do Orquestrador: polling paralelo, espera com limite,
// expiração com POST /v1/cancel, descarte por requestEpoch, fallback-ts
// (orçamento de 30 s, teto de 2 chamadas externas, bloqueio de privacidade).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	caminhoRotaOrquestrador,
	ClienteOrquestrador,
	ESPERA_LOCAL_MS,
	ESPERA_NUVEM_MS,
	gerarUuidV4,
	limiteEsperaCliente,
	montarCabecalhosOrquestrador,
} from "./orquestrador";
import { dadosPadrao } from "./storage";
import { adiado, cederEventLoop, geradorIds, HttpFalso, resposta } from "./test-helpers";
import type { DadosPlugin, HttpResponse, TaskStatusEnvelope } from "./types";

function envelopeTerminal(over: Partial<TaskStatusEnvelope> = {}): TaskStatusEnvelope {
	return {
		taskId: "11111111-1111-4111-8111-111111111111",
		state: "completed",
		stage: "done",
		executionPath: "auto:ollama:GER",
		updatedAtMs: 1000,
		result: { kind: "chat", payload: { texto: "resposta do backend", executionPath: "auto:ollama:GER" } },
		...over,
	};
}

function respostaChatDireta(texto = "Olá do backend"): unknown {
	return {
		taskId: "task-1",
		state: "completed",
		executionPath: "auto:ollama:GER",
		result: { kind: "chat", payload: { texto, executionPath: "auto:ollama:GER" } },
	};
}

interface AmbienteOrquestrador {
	cliente: ClienteOrquestrador;
	http: HttpFalso;
	estado: DadosPlugin;
	intervalos: Array<() => void | Promise<void>>;
	dormidas: Array<{ ms: number; resolver: () => void }>;
	avancar: (ms: number) => void;
	resolverDormidas: () => void;
}

function criarAmbiente(opcoes: { modo?: "local" | "auto" | "cloud"; isPrivate?: boolean; ativar?: string[]; dormirReal?: boolean } = {}): AmbienteOrquestrador {
	const estado = dadosPadrao();
	estado.orquestrador.orchestratorMode = opcoes.modo ?? "auto";
	const http = new HttpFalso();
	const intervalos: Array<() => void | Promise<void>> = [];
	const dormidas: Array<{ ms: number; resolver: () => void }> = [];
	let agora = 1_000_000;
	for (const id of opcoes.ativar ?? []) {
		const p = estado.provedoresIA.find((x) => x.id === id);
		if (!p) throw new Error(`provedor de teste inexistente: ${id}`);
		p.ativo = true;
		if (p.modelo === "") p.modelo = `modelo-${id}`;
		if (id !== "ollama-local" && p.apiKey === "") p.apiKey = `chave-${id}`;
	}
	const cliente = new ClienteOrquestrador({
		estado: () => estado,
		http,
		agendarIntervalo: (fn) => {
			intervalos.push(fn);
			return () => {
				const i = intervalos.indexOf(fn);
				if (i >= 0) intervalos.splice(i, 1);
			};
		},
		gerarId: geradorIds("task"),
		agoraMs: () => agora,
		dormir: opcoes.dormirReal
			? (ms) => new Promise<void>((resolver) => setTimeout(resolver, ms))
			: (ms) =>
					new Promise<void>((resolver) => {
						dormidas.push({ ms, resolver });
					}),
	});
	return {
		cliente,
		http,
		estado,
		intervalos,
		dormidas,
		avancar: (ms) => {
			agora += ms;
		},
		resolverDormidas: () => {
			while (dormidas.length > 0) dormidas.shift()?.resolver();
		},
	};
}

/** Aguarda uma condição com relógio real (prazos curtos, para timeouts de rede). */
async function aguardar(condicao: () => boolean, limiteMs = 2_000): Promise<void> {
	const inicio = Date.now();
	while (!condicao()) {
		if (Date.now() - inicio > limiteMs) throw new Error("aguardar: condição não satisfeita no prazo");
		await new Promise((resolver) => setTimeout(resolver, 5));
	}
}

describe("limiteEsperaCliente — 35 s nuvem vs. 120 s local", () => {
	it("nuvem (público + auto/cloud) usa 35 s; privado ou modo local usa 120 s", () => {
		assert.equal(limiteEsperaCliente(false, "auto", "chat"), ESPERA_NUVEM_MS);
		assert.equal(limiteEsperaCliente(false, "cloud", "chat"), ESPERA_NUVEM_MS);
		assert.equal(limiteEsperaCliente(true, "auto", "chat"), ESPERA_LOCAL_MS);
		assert.equal(limiteEsperaCliente(false, "local", "chat"), ESPERA_LOCAL_MS);
		assert.equal(limiteEsperaCliente(undefined, "auto", "chat"), ESPERA_LOCAL_MS);
	});
});

describe("montarCabecalhosOrquestrador — X-Provider-Keys só em público não-local", () => {
	it("omite as chaves quando privado, quando modo local e quando ausentes", () => {
		assert.equal(montarCabecalhosOrquestrador({ taskId: "t", isPrivate: true, orchestratorMode: "auto", chavesProvedores: "{}" })["X-Provider-Keys"], undefined);
		assert.equal(montarCabecalhosOrquestrador({ taskId: "t", isPrivate: false, orchestratorMode: "local", chavesProvedores: "{}" })["X-Provider-Keys"], undefined);
		assert.equal(montarCabecalhosOrquestrador({ taskId: "t", isPrivate: false, orchestratorMode: "auto" })["X-Provider-Keys"], undefined);
		assert.equal(
			montarCabecalhosOrquestrador({ taskId: "t", isPrivate: false, orchestratorMode: "auto", chavesProvedores: "{}" })["X-Provider-Keys"],
			"{}",
		);
		assert.equal(montarCabecalhosOrquestrador({ taskId: "t", token: "tok" })["Authorization"], "Bearer tok");
		assert.equal(montarCabecalhosOrquestrador({ taskId: "t" })["X-Request-ID"], "t");
	});
});

describe("gerarUuidV4", () => {
	it("gera UUID v4 válido e distintos", () => {
		const a = gerarUuidV4();
		const b = gerarUuidV4();
		assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		assert.notEqual(a, b);
	});
});

describe("ClienteOrquestrador.executarTurno — resposta direta + polling", () => {
	it("conclui pela resposta direta e limpa o polling", async () => {
		const amb = criarAmbiente();
		amb.http.enfileirar(resposta(200, respostaChatDireta()));
		const resultado = await amb.cliente.executarTurno({ rota: "chat", conteudo: "Explique fotossíntese.", esperaNuvemMs: 500, esperaLocalMs: 500 });
		assert.equal(resultado.ok, true);
		if (resultado.ok) {
			assert.equal(resultado.texto, "Olá do backend");
			assert.equal(resultado.via, "orquestrador");
			assert.equal(resultado.executionPath, "auto:ollama:GER");
		}
		assert.equal(amb.intervalos.length, 0);
		assert.equal(amb.http.requisicoes[0]?.url, "http://127.0.0.1:8000/v1/chat");
		const corpo = amb.http.corpo(0);
		assert.equal(corpo["taskId"], "task-1");
		assert.equal(corpo["isPrivate"], true);
	});

	it("polling paralelo roda durante a requisição ativa e observa o terminal", async () => {
		const amb = criarAmbiente();
		const principal = adiado<HttpResponse>();
		amb.http.enfileirar(() => principal.promessa);
		const turno = amb.cliente.executarTurno({ rota: "chat", conteudo: "Oi.", esperaNuvemMs: 5_000, esperaLocalMs: 5_000 });
		await cederEventLoop();
		assert.equal(amb.intervalos.length, 1);
		// Poll 1: tarefa em execução (não-terminal) — o turno continua.
		amb.http.enfileirar(resposta(200, { task: envelopeTerminal({ state: "running", stage: "inferring", result: undefined }) }));
		await amb.intervalos[0]?.();
		await cederEventLoop();
		assert.equal(amb.http.requisicoes.filter((r) => r.url.includes("/v1/status")).length, 1);
		// Poll 2: terminal concluído — o turno conclui pelo polling, sem esperar a principal.
		amb.http.enfileirar(resposta(200, { task: envelopeTerminal() }));
		await amb.intervalos[0]?.();
		const resultado = await turno;
		assert.equal(resultado.ok, true);
		if (resultado.ok) assert.equal(resultado.texto, "resposta do backend");
		assert.equal(amb.intervalos.length, 0);
		// A principal tardia é descartada (o turno já terminou).
		principal.resolver(resposta(200, respostaChatDireta("tardia")));
		await cederEventLoop();
	});

	it("polling ignora 404 (tarefa ainda não registrada) e envelope inválido", async () => {
		const amb = criarAmbiente();
		const principal = adiado<HttpResponse>();
		amb.http.enfileirar(() => principal.promessa);
		const turno = amb.cliente.executarTurno({ rota: "chat", conteudo: "Oi.", esperaNuvemMs: 5_000, esperaLocalMs: 5_000 });
		await cederEventLoop();
		amb.http.enfileirar(resposta(404, { code: "TASK_NOT_FOUND_OR_EXPIRED" }));
		await amb.intervalos[0]?.();
		amb.http.enfileirar(resposta(200, { task: { taskId: "task-1", state: "???", stage: "done" } }));
		await amb.intervalos[0]?.();
		principal.resolver(resposta(200, respostaChatDireta()));
		const resultado = await turno;
		assert.equal(resultado.ok, true);
	});
});

describe("ClienteOrquestrador — expiração da espera e cancelamento", () => {
	it("expirou a espera: POST /v1/cancel + cancelamentoPendente quando o terminal não chega", async () => {
		const amb = criarAmbiente({ dormirReal: true });
		const principal = adiado<HttpResponse>();
		amb.http.enfileirar(() => principal.promessa);
		amb.http.enfileirar(resposta(202, { task: envelopeTerminal({ state: "cancel_requested", stage: "inferring", result: undefined }) }));
		const turno = amb.cliente.executarTurno({ rota: "chat", conteudo: "Oi.", esperaNuvemMs: 40, esperaLocalMs: 40, pollingVisualMs: 100 });
		const resultado = await turno;
		assert.equal(resultado.ok, false);
		if (!resultado.ok) {
			assert.equal(resultado.motivo, "timeout");
			assert.equal(resultado.cancelamentoPendente, true);
		}
		const cancel = amb.http.requisicoes.find((r) => r.url.endsWith("/v1/cancel"));
		assert.ok(cancel, "POST /v1/cancel deve ser disparado ao expirar a espera");
		assert.equal(JSON.parse(cancel?.body ?? "{}").taskId, "task-1");
		await cederEventLoop();
	});

	it("expirou a espera mas o polling observa o terminal cancelled: motivo cancelado, confirmado", async () => {
		const amb = criarAmbiente({ dormirReal: true });
		const principal = adiado<HttpResponse>();
		amb.http.enfileirar(() => principal.promessa);
		amb.http.enfileirar(resposta(202, { task: envelopeTerminal({ state: "cancel_requested", stage: "inferring", result: undefined }) }));
		const turno = amb.cliente.executarTurno({ rota: "chat", conteudo: "Oi.", esperaNuvemMs: 40, esperaLocalMs: 40, pollingVisualMs: 5_000 });
		// Aguarda a espera expirar (o POST /v1/cancel aparece) e só então o polling observa o terminal.
		await aguardar(() => amb.http.requisicoes.some((r) => r.url.endsWith("/v1/cancel")));
		amb.http.enfileirar(resposta(200, { task: envelopeTerminal({ state: "cancelled", stage: "done", result: undefined }) }));
		await amb.intervalos[0]?.();
		const resultado = await turno;
		assert.equal(resultado.ok, false);
		if (!resultado.ok) {
			assert.equal(resultado.motivo, "cancelado");
			assert.equal(resultado.cancelamentoPendente, undefined);
		}
	});
});

describe("ClienteOrquestrador — descarte por requestEpoch", () => {
	it("resposta tardia após troca de época é descartada como cancelada", async () => {
		const amb = criarAmbiente();
		const principal = adiado<HttpResponse>();
		amb.http.enfileirar(() => principal.promessa);
		const turno = amb.cliente.executarTurno({ rota: "chat", conteudo: "Oi.", esperaNuvemMs: 5_000, esperaLocalMs: 5_000 });
		await cederEventLoop();
		amb.cliente.cancelarTurnoCorrente();
		principal.resolver(resposta(200, respostaChatDireta()));
		const resultado = await turno;
		assert.equal(resultado.ok, false);
		if (!resultado.ok) assert.equal(resultado.motivo, "cancelado");
		assert.equal(amb.intervalos.length, 0);
	});
});

describe("ClienteOrquestrador — fallback-ts", () => {
	it("backend fora + auto + público: recorre ao provedor legado (via fallback-ts)", async () => {
		const amb = criarAmbiente({ ativar: ["groq"] });
		amb.estado.orquestrador.orchestratorMode = "auto";
		amb.http.enfileirar(new Error("ECONNREFUSED 127.0.0.1:8000"));
		amb.http.enfileirar(
			resposta(200, { choices: [{ index: 0, message: { role: "assistant", content: "resposta do fallback" } }] }),
		);
		const resultado = await amb.cliente.executarTurno({ rota: "chat", conteudo: "Oi.", isPrivate: false, esperaNuvemMs: 500, esperaLocalMs: 500 });
		assert.equal(resultado.ok, true);
		if (resultado.ok) {
			assert.equal(resultado.via, "fallback-ts");
			assert.equal(resultado.texto, "resposta do fallback");
			assert.equal(resultado.executionPath, "auto:fallback-ts:GER");
		}
	});

	it("backend fora + privado: sem fallback (fail-closed), sem chamada externa", async () => {
		const amb = criarAmbiente({ ativar: ["groq"] });
		amb.http.enfileirar(new Error("ECONNREFUSED 127.0.0.1:8000"));
		const resultado = await amb.cliente.executarTurno({ rota: "chat", conteudo: "Oi.", isPrivate: true, esperaNuvemMs: 500, esperaLocalMs: 500 });
		assert.equal(resultado.ok, false);
		if (!resultado.ok) assert.equal(resultado.motivo, "backend-indisponivel");
		assert.equal(amb.http.requisicoes.length, 1);
	});

	it("backend fora + modo local: falha explícita, sem fallback para nuvem", async () => {
		const amb = criarAmbiente({ modo: "local", ativar: ["groq"] });
		amb.http.enfileirar(new Error("ECONNREFUSED 127.0.0.1:8000"));
		const resultado = await amb.cliente.executarTurno({ rota: "chat", conteudo: "Oi.", isPrivate: false, esperaNuvemMs: 500, esperaLocalMs: 500 });
		assert.equal(resultado.ok, false);
		if (!resultado.ok) {
			assert.equal(resultado.motivo, "backend-indisponivel");
			assert.match(resultado.mensagem, /sem fallback/);
		}
		assert.equal(amb.http.requisicoes.length, 1);
	});

	it("teto atômico de 2 chamadas externas: 3 provedores com 500 geram só 2 chamadas", async () => {
		const amb = criarAmbiente({ ativar: ["groq", "openrouter", "gemini"] });
		amb.http.enfileirar(new Error("ECONNREFUSED"));
		amb.http.enfileirar(resposta(500, { error: "boom" }));
		amb.http.enfileirar(resposta(500, { error: "boom" }));
		const resultado = await amb.cliente.executarTurno({ rota: "chat", conteudo: "Oi.", isPrivate: false, esperaNuvemMs: 500, esperaLocalMs: 500 });
		assert.equal(resultado.ok, false);
		if (!resultado.ok) assert.equal(resultado.motivo, "fallback-falhou");
		const externas = amb.http.requisicoes.filter((r) => !r.url.includes("127.0.0.1"));
		assert.equal(externas.length, 2);
	});

	it("orçamento de 30 s: quando o relógio passa do deadline, o próximo provedor não é chamado", async () => {
		const amb = criarAmbiente({ ativar: ["groq", "openrouter"] });
		amb.http.enfileirar(new Error("ECONNREFUSED"));
		amb.http.enfileirar(() => {
			amb.avancar(31_000); // a 1ª chamada externa consumiu o orçamento do turno
			return resposta(500, { error: "boom" });
		});
		const resultado = await amb.cliente.executarTurno({ rota: "chat", conteudo: "Oi.", isPrivate: false, esperaNuvemMs: 500, esperaLocalMs: 500 });
		assert.equal(resultado.ok, false);
		if (!resultado.ok) assert.equal(resultado.motivo, "fallback-falhou");
		const externas = amb.http.requisicoes.filter((r) => !r.url.includes("127.0.0.1"));
		assert.equal(externas.length, 1);
	});

	it("provedor sem chave é pulado antes da reserva e não consome cota", async () => {
		const amb = criarAmbiente({ ativar: ["groq", "openrouter"] });
		const semChave = amb.estado.provedoresIA.find((p) => p.id === "openrouter");
		if (semChave) semChave.apiKey = ""; // sem chave: pulado sem consumir cota
		amb.http.enfileirar(new Error("ECONNREFUSED"));
		amb.http.enfileirar(resposta(500, { error: "boom" }));
		amb.http.enfileirar(resposta(500, { error: "boom" }));
		// groq falha (1 cota); openrouter sem chave é pulado; não há 3º provedor com chave.
		const resultado = await amb.cliente.executarTurno({ rota: "chat", conteudo: "Oi.", isPrivate: false, esperaNuvemMs: 500, esperaLocalMs: 500 });
		assert.equal(resultado.ok, false);
		const externas = amb.http.requisicoes.filter((r) => !r.url.includes("127.0.0.1"));
		assert.equal(externas.length, 1);
	});
});

describe("ClienteOrquestrador.falar — /v1/audio/speak e ttsFallback", () => {
	it("200 com audio_base64 devolve o áudio; 503 com ttsFallback sinaliza o fallback local", async () => {
		const amb = criarAmbiente();
		amb.http.enfileirar(resposta(200, { ok: true, ttsFallback: false, audio_base64: "QUJD" }));
		const ok = await amb.cliente.falar("Olá, estudante.");
		assert.deepEqual(ok, { ok: true, audioBase64: "QUJD" });

		amb.http.enfileirar(resposta(503, { ok: false, codigo: "TTS_UNAVAILABLE", ttsFallback: true, erro: "sem cliente TTS" }));
		const fallback = await amb.cliente.falar("Olá de novo.");
		assert.equal(fallback.ok, false);
		if (!fallback.ok) assert.equal(fallback.ttsFallback, true);
	});

	it("backend inacessível na fala: ttsFallback true (cai para speechSynthesis)", async () => {
		const amb = criarAmbiente();
		amb.http.enfileirar(new Error("ECONNREFUSED"));
		const resultado = await amb.cliente.falar("Oi.");
		assert.equal(resultado.ok, false);
		if (!resultado.ok) assert.equal(resultado.ttsFallback, true);
	});
});

describe("ClienteOrquestrador — modo offline força local", () => {
	it("definirOfflineForcado(true) usa espera local e bloqueia o fallback", async () => {
		const amb = criarAmbiente({ ativar: ["groq"] });
		amb.cliente.definirOfflineForcado(true);
		assert.equal(amb.cliente.modoEfetivo(), "local");
		amb.http.enfileirar(new Error("ECONNREFUSED"));
		const resultado = await amb.cliente.executarTurno({ rota: "chat", conteudo: "Oi.", isPrivate: false, esperaNuvemMs: 500, esperaLocalMs: 500 });
		assert.equal(resultado.ok, false);
		if (!resultado.ok) assert.match(resultado.mensagem, /sem fallback/);
		assert.equal(amb.http.requisicoes.length, 1);
	});
});

describe("caminhoRotaOrquestrador — rota rot (Fase 4)", () => {
	it("a rota rot usa o endpoint de chat existente (o backend não tem /v1/rot dedicado)", () => {
		assert.equal(caminhoRotaOrquestrador("rot"), "/v1/chat");
		assert.equal(caminhoRotaOrquestrador("chat"), "/v1/chat");
		assert.equal(caminhoRotaOrquestrador("call_turn"), "/v1/call/turn");
	});
});
