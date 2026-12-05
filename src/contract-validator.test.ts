// Fase 0.1/0.4 — regressão dos contratos compartilhados da v1.3.0 (PROMPT v55).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	bytesUtf8,
	contemChaveReal,
	fallbackTsAutorizado,
	parCaminhoPermitido,
	resolverIsPrivate,
	resolverNivelPrivacidade,
	tamanhoDecodificadoBase64,
	validarBlocoId,
	validarConfigOrquestrador,
	validarConteudoMultimodal,
	validarCorpoHttp,
	validarDocRevision,
	validarEnvelopeErro,
	validarEnvelopeResultado,
	validarEnvelopeStatus,
	validarExecutionPath,
	validarRequisicaoMol3d,
	validarRequisicaoSim3d,
	validarSessaoUnificada,
	validarTelemetriaServidor,
	validarXProviderKeys,
} from "./contract-validator";
import type { EstadoRevisaoDoc } from "./types";

/** Base64 canônica com exatamente `decodificado` bytes de zeros. */
function b64DeTamanho(decodificado: number): string {
	return Buffer.from(new Uint8Array(decodificado)).toString("base64");
}

const UUID = "123e4567-e89b-42d3-a456-426614174000";

function envelopeValido(): Record<string, unknown> {
	return {
		taskId: UUID,
		state: "completed",
		stage: "done",
		executionPath: "auto:cloud:GER",
		result: { kind: "chat", payload: { texto: "ok" } },
		updatedAtMs: 1000,
	};
}

describe("bytesUtf8 e base64", () => {
	it("conta bytes UTF-8 (é = 2 bytes, emoji = 4 bytes)", () => {
		assert.equal(bytesUtf8("a"), 1);
		assert.equal(bytesUtf8("é"), 2);
		assert.equal(bytesUtf8("😀"), 4);
	});

	it("tamanho decodificado de base64 (com e sem padding)", () => {
		assert.equal(tamanhoDecodificadoBase64("aGk="), 2);
		assert.equal(tamanhoDecodificadoBase64("aGk"), null);
		assert.equal(tamanhoDecodificadoBase64("aG!k"), null);
		assert.equal(tamanhoDecodificadoBase64(""), 0);
	});
});

describe("privacidade fail-closed (D1)", () => {
	it("só false explícito é não privado", () => {
		assert.equal(resolverIsPrivate(false), false);
		for (const valor of [true, null, undefined, "false", 0, "", {}]) assert.equal(resolverIsPrivate(valor), true);
	});

	it("nível: só publico/padrao explícitos valem; o resto é privado", () => {
		assert.equal(resolverNivelPrivacidade("publico"), "publico");
		assert.equal(resolverNivelPrivacidade("padrao"), "padrao");
		for (const valor of ["privado", "PUBLICO", null, undefined, 1, ""]) assert.equal(resolverNivelPrivacidade(valor), "privado");
	});
});

describe("config do Orquestrador", () => {
	it("aceita a config padrão", () => {
		assert.deepEqual(validarConfigOrquestrador({ url: "http://127.0.0.1:8000", orchestratorMode: "auto", enableCloudPlanner: true }), { ok: true });
	});

	it("rejeita URL fora de 127.0.0.1:8000, modo e planner inválidos", () => {
		assert.equal(validarConfigOrquestrador({ url: "https://127.0.0.1:8000", orchestratorMode: "auto", enableCloudPlanner: true }).ok, false);
		assert.equal(validarConfigOrquestrador({ url: "http://localhost:8000", orchestratorMode: "auto", enableCloudPlanner: true }).ok, false);
		assert.equal(validarConfigOrquestrador({ url: "http://127.0.0.1:9000", orchestratorMode: "auto", enableCloudPlanner: true }).ok, false);
		assert.equal(validarConfigOrquestrador({ url: "http://127.0.0.1:8000", orchestratorMode: "nuvem", enableCloudPlanner: true }).ok, false);
		assert.equal(validarConfigOrquestrador({ url: "http://127.0.0.1:8000", orchestratorMode: "auto", enableCloudPlanner: "sim" }).ok, false);
		assert.equal(validarConfigOrquestrador("http://127.0.0.1:8000").ok, false);
	});
});

describe("X-Provider-Keys", () => {
	it("aceita chaves da allowlist dentro de 2_048 bytes", () => {
		assert.deepEqual(validarXProviderKeys({ google_ai_studio: "chave-a", openrouter: "chave-b", groq: "chave-c" }), { ok: true });
	});

	it("rejeita provedor fora da allowlist, valor vazio e corpo grande", () => {
		assert.equal(validarXProviderKeys({ outro: "x" }).ok, false);
		assert.equal(validarXProviderKeys({ groq: "" }).ok, false);
		assert.equal(validarXProviderKeys({ groq: "x".repeat(2049) }).ok, false);
		assert.equal(validarXProviderKeys([]).ok, false);
	});
});

describe("executionPath", () => {
	it("aceita os pares válidos de cada modo", () => {
		for (const caminho of ["local:ollama:COD", "local:offline:GER", "auto:ollama:EXA", "auto:cloud:BIO", "auto:cloud->ollama:MED", "auto:fallback-ts:QUI", "auto:offline:VIS", "cloud:cloud:TRA", "cloud:cloud->ollama:ROT", "cloud:ollama:GER", "cloud:offline:ERR", "auto:cloud:CANCEL"]) {
			assert.equal(validarExecutionPath(caminho).ok, true, caminho);
		}
	});

	it("rejeita formato, categoria e pares fora da matriz", () => {
		for (const caminho of ["local:cloud:GER", "cloud:fallback-ts:GER", "auto:ollama:ZZZ", "auto:ollama", "LOCAL:ollama:GER", "auto:cloud:ger", "auto::GER", ""]) {
			assert.equal(validarExecutionPath(caminho).ok, false, caminho);
		}
		assert.equal(validarExecutionPath(42).ok, false);
	});

	it("matriz exaustiva de pares (modo, caminho)", () => {
		assert.deepEqual(parCaminhoPermitido("local", "ollama"), true);
		assert.deepEqual(parCaminhoPermitido("local", "offline"), true);
		assert.deepEqual(parCaminhoPermitido("local", "cloud"), false);
		assert.deepEqual(parCaminhoPermitido("local", "fallback-ts"), false);
		assert.deepEqual(parCaminhoPermitido("auto", "fallback-ts"), true);
		assert.deepEqual(parCaminhoPermitido("cloud", "fallback-ts"), false);
		assert.deepEqual(parCaminhoPermitido("cloud", "ollama"), true);
	});
});

describe("conteúdo multimodal", () => {
	it("string dentro do teto de 65_536 bytes passa; acima, falha", () => {
		assert.deepEqual(validarConteudoMultimodal("x".repeat(65_536)), { ok: true });
		assert.equal(validarConteudoMultimodal("x".repeat(65_537)).ok, false);
		assert.equal(validarConteudoMultimodal("é".repeat(32_769)).ok, false);
	});

	it("soma o texto agregado de todas as partes", () => {
		assert.deepEqual(validarConteudoMultimodal([{ tipo: "texto", texto: "x".repeat(40_000) }, { tipo: "texto", texto: "x".repeat(40_000) }]).ok, false);
		assert.deepEqual(validarConteudoMultimodal([{ tipo: "texto", texto: "olá" }]), { ok: true });
	});

	it("imagem válida passa; 5 imagens, mime e tamanho inválidos falham", () => {
		const imagem = { tipo: "imagem", mime: "image/jpeg", image_base64: b64DeTamanho(100), larguraPx: 100, alturaPx: 100 } as const;
		assert.deepEqual(validarConteudoMultimodal([imagem]), { ok: true });
		assert.equal(validarConteudoMultimodal([imagem, imagem, imagem, imagem, imagem]).ok, false);
		assert.equal(validarConteudoMultimodal([{ tipo: "imagem", mime: "image/gif", image_base64: b64DeTamanho(10) }]).ok, false);
		assert.equal(validarConteudoMultimodal([{ tipo: "imagem", mime: "image/png", image_base64: b64DeTamanho(2_097_153) }]).ok, false);
		assert.equal(validarConteudoMultimodal([{ tipo: "imagem", mime: "image/png", image_base64: b64DeTamanho(10), larguraPx: 4097, alturaPx: 4097 }]).ok, false);
		assert.equal(validarConteudoMultimodal([{ tipo: "imagem", mime: "image/png", image_base64: "não-base64!" }]).ok, false);
	});

	it("áudio: no máximo 1 parte, 3 MiB e 60_000 ms", () => {
		const audio = { tipo: "audio", mime: "audio/wav", audio_base64: b64DeTamanho(100), durationMs: 1000 } as const;
		assert.deepEqual(validarConteudoMultimodal([audio]), { ok: true });
		assert.equal(validarConteudoMultimodal([audio, audio]).ok, false);
		assert.equal(validarConteudoMultimodal([{ tipo: "audio", mime: "audio/mp3", audio_base64: b64DeTamanho(10) }]).ok, false);
		assert.equal(validarConteudoMultimodal([{ tipo: "audio", mime: "audio/wav", audio_base64: b64DeTamanho(3_145_729) }]).ok, false);
		assert.equal(validarConteudoMultimodal([{ tipo: "audio", mime: "audio/wav", audio_base64: b64DeTamanho(10), durationMs: 60_001 }]).ok, false);
	});

	it("o máximo legal de partes binárias cabe no teto combinado de 15 MiB", () => {
		const partes = [
			{ tipo: "imagem", mime: "image/jpeg", image_base64: b64DeTamanho(2_097_152) },
			{ tipo: "imagem", mime: "image/jpeg", image_base64: b64DeTamanho(2_097_152) },
			{ tipo: "imagem", mime: "image/jpeg", image_base64: b64DeTamanho(2_097_152) },
			{ tipo: "imagem", mime: "image/jpeg", image_base64: b64DeTamanho(2_097_152) },
			{ tipo: "audio", mime: "audio/wav", audio_base64: b64DeTamanho(3_145_728) },
		];
		assert.deepEqual(validarConteudoMultimodal(partes), { ok: true });
	});

	it("corpo HTTP: teto de 22_020_096 bytes", () => {
		assert.deepEqual(validarCorpoHttp(22_020_096), { ok: true });
		assert.equal(validarCorpoHttp(22_020_097).ok, false);
		assert.equal(validarCorpoHttp(-1).ok, false);
	});
});

describe("envelopes de status, resultado e erro", () => {
	it("envelope completo válido passa", () => {
		assert.deepEqual(validarEnvelopeStatus(envelopeValido()), { ok: true });
	});

	it("taskId fora do formato UUID v4 falha", () => {
		assert.equal(validarEnvelopeStatus({ ...envelopeValido(), taskId: "abc" }).ok, false);
		assert.equal(validarEnvelopeStatus({ ...envelopeValido(), taskId: "123e4567-e89b-12d3-a456-426614174000" }).ok, false);
	});

	it("completed exige stage done; cancelled/failed preservam o último estágio", () => {
		assert.equal(validarEnvelopeStatus({ ...envelopeValido(), stage: "inferring" }).ok, false);
		assert.deepEqual(validarEnvelopeStatus({ ...envelopeValido(), state: "cancelled", stage: "inferring" }), { ok: true });
		assert.deepEqual(validarEnvelopeStatus({ ...envelopeValido(), state: "failed", stage: "loading_model" }), { ok: true });
		assert.equal(validarEnvelopeStatus({ ...envelopeValido(), state: "pronto" }).ok, false);
		assert.equal(validarEnvelopeStatus({ ...envelopeValido(), executionPath: "cloud:fallback-ts:GER" }).ok, false);
	});

	it("payload null só para kind control; teto de 256 KiB", () => {
		assert.deepEqual(validarEnvelopeResultado({ kind: "control", payload: null }), { ok: true });
		assert.equal(validarEnvelopeResultado({ kind: "chat", payload: null }).ok, false);
		assert.equal(validarEnvelopeResultado({ kind: "chat", payload: { dado: "x".repeat(262_145) } }).ok, false);
		assert.deepEqual(validarEnvelopeResultado({ kind: "chat" }), { ok: true });
		assert.equal(validarEnvelopeResultado({ kind: "video" }).ok, false);
	});

	it("erro exige code/message não vazios e retryable booleano", () => {
		assert.deepEqual(validarEnvelopeErro({ code: "ERR", message: "falhou", retryable: false }), { ok: true });
		assert.equal(validarEnvelopeErro({ code: "", message: "falhou", retryable: false }).ok, false);
		assert.equal(validarEnvelopeErro({ code: "ERR", message: "falhou", retryable: "não" }).ok, false);
	});
});

describe("telemetria do servidor", () => {
	it("aceita telemetria válida e rejeita contagens fora da faixa", () => {
		const base = { ok: true, activeModel: null, switchingFrom: null, switchingTo: null, memAvailableBytes: 1000, thermalLoad: "unavailable", activeTasksCount: 0, activeTombstonesCount: 0 };
		assert.deepEqual(validarTelemetriaServidor(base), { ok: true });
		assert.equal(validarTelemetriaServidor({ ...base, activeTombstonesCount: 501 }).ok, false);
		assert.equal(validarTelemetriaServidor({ ...base, memAvailableBytes: -1 }).ok, false);
		assert.equal(validarTelemetriaServidor({ ...base, activeTasksCount: 1.5 }).ok, false);
	});
});

describe("RAG: docRevision", () => {
	const estado: EstadoRevisaoDoc = { latest_revision: 3, deleted_revision: 1, is_deleted: false, is_private: false };

	it("aceita revisão maior que o teto e documento sem revisões", () => {
		assert.deepEqual(validarDocRevision(4, estado), { ok: true });
		assert.deepEqual(validarDocRevision(0, null), { ok: true });
	});

	it("rejeita revisão <= max(latest, deleted)", () => {
		assert.equal(validarDocRevision(3, estado).ok, false);
		assert.equal(validarDocRevision(1, estado).ok, false);
		assert.equal(validarDocRevision(0, estado).ok, false);
	});

	it("reativação exige revisão maior que deleted_revision", () => {
		const apagado: EstadoRevisaoDoc = { latest_revision: 2, deleted_revision: 5, is_deleted: true, is_private: false };
		assert.equal(validarDocRevision(5, apagado).ok, false);
		assert.deepEqual(validarDocRevision(6, apagado), { ok: true });
	});

	it("rejeita revisão inválida", () => {
		assert.equal(validarDocRevision(-1, null).ok, false);
		assert.equal(validarDocRevision(1.5, null).ok, false);
		assert.equal(validarDocRevision("4", null).ok, false);
	});
});

describe("blocos 3D e XP visual", () => {
	it("blocoId segue a gramática ^[a-zA-Z0-9_-]{1,48}$", () => {
		assert.deepEqual(validarBlocoId("abc-123_X"), { ok: true });
		assert.equal(validarBlocoId("").ok, false);
		assert.equal(validarBlocoId("a b").ok, false);
		assert.equal(validarBlocoId("x".repeat(49)).ok, false);
		assert.deepEqual(validarBlocoId("x".repeat(48)), { ok: true });
	});

	it("mol3d: formato e conteúdo", () => {
		assert.deepEqual(validarRequisicaoMol3d({ formato: "smiles", conteudo: "CCO" }), { ok: true });
		assert.equal(validarRequisicaoMol3d({ formato: "mol", conteudo: "CCO" }).ok, false);
		assert.equal(validarRequisicaoMol3d({ formato: "xyz", conteudo: "   " }).ok, false);
		assert.equal(validarRequisicaoMol3d({ formato: "pdb", conteudo: "ATOM", blocoId: "id ruim" }).ok, false);
	});

	it("sim3d: profundidade, strings, arrays, átomos, script e números", () => {
		assert.deepEqual(validarRequisicaoSim3d({ cena: { tipo: "cubo", lado: 2 } }), { ok: true });
		assert.equal(validarRequisicaoSim3d({ cena: { texto: "x".repeat(102_401) } }).ok, false);
		assert.equal(validarRequisicaoSim3d({ cena: { lista: new Array(5_001).fill(1) } }).ok, false);
		assert.equal(validarRequisicaoSim3d({ cena: { atomos: new Array(2_001).fill({}) } }).ok, false);
		assert.equal(validarRequisicaoSim3d({ cena: { html: "<script>alert(1)</script>" } }).ok, false);
		assert.equal(validarRequisicaoSim3d({ cena: { valor: Number.NaN } }).ok, false);
		let aninhado: Record<string, unknown> = {};
		let atual = aninhado;
		for (let i = 0; i < 12; i++) {
			const proximo: Record<string, unknown> = {};
			atual.filho = proximo;
			atual = proximo;
		}
		assert.equal(validarRequisicaoSim3d({ cena: aninhado }).ok, false);
	});
});

describe("fallback-ts (D5) e sessão unificada", () => {
	it("só é autorizado com isPrivate false, modo auto e backend inacessível", () => {
		assert.equal(fallbackTsAutorizado(false, "auto", false), true);
		assert.equal(fallbackTsAutorizado(true, "auto", false), false);
		assert.equal(fallbackTsAutorizado(null, "auto", false), false);
		assert.equal(fallbackTsAutorizado(false, "cloud", false), false);
		assert.equal(fallbackTsAutorizado(false, "local", false), false);
		assert.equal(fallbackTsAutorizado(false, "auto", true), false);
	});

	it("sessão unificada exige tipo, isPrivate booleano e modo válido", () => {
		assert.deepEqual(validarSessaoUnificada({ tipo: "voz_call", isPrivate: true, orchestratorMode: "local" }), { ok: true });
		assert.equal(validarSessaoUnificada({ tipo: "video", isPrivate: true, orchestratorMode: "local" }).ok, false);
		assert.equal(validarSessaoUnificada({ tipo: "teclado", isPrivate: "sim", orchestratorMode: "auto" }).ok, false);
	});
});

describe("chaves reais (0.4)", () => {
	it("casa chaves longas e ignora placeholders curtos", () => {
		assert.equal(contemChaveReal("AIza" + "A".repeat(35)), true);
		assert.equal(contemChaveReal("sk-" + "a".repeat(30)), true);
		assert.equal(contemChaveReal("gsk_" + "a".repeat(30)), true);
		assert.equal(contemChaveReal("Chave do Google AI Studio (AIza…)"), false);
		assert.equal(contemChaveReal("sk-or-…"), false);
		assert.equal(contemChaveReal("gsk_…"), false);
		assert.equal(contemChaveReal("nenhuma chave aqui"), false);
	});
});
