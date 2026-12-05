// T2 — Fase 4: motor puro de Treino & Rotina: transições, XP/streak na
// civilStartDate imutável, idempotência por eventId e effectId determinístico.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	EVENTO_CONCLUSAO_ROTINA,
	MAX_SERIES_ROTINA_POR_SESSAO,
	XP_CONCLUSAO_ROTINA,
	XP_SERIE_ROTINA,
	dispatchRotina,
	effectIdRotina,
	sessaoRotinaAtiva,
	xpDoEventoRotina,
} from "./engine-rotina";
import type { AcaoRotina, PendingEffect, SessaoRotina } from "./types";

const SESSAO: SessaoRotina = {
	sessionId: "sessao-1",
	startedAtMs: 1_000_000,
	civilStartDate: "2026-12-01",
	referenceTimezone: "America/Sao_Paulo",
	state: "active",
	processedEventIds: [],
};

function sessaoAtiva(overrides: Partial<SessaoRotina> = {}): SessaoRotina {
	return { ...SESSAO, ...overrides };
}

describe("dispatchRotina — pureza", () => {
	it("mesmo estado + mesma ação produzem o mesmo resultado; as entradas não são alteradas", () => {
		const sessao = sessaoAtiva();
		const outbox: PendingEffect[] = [];
		const aplicadas: string[] = [];
		const acao: AcaoRotina = { tipo: "EVENTO_ROTINA", sessionId: "sessao-1", eventId: "serie-1", xpDelta: 5, rotulo: "Série 1" };
		const antes = JSON.stringify([sessao, outbox, aplicadas, acao]);
		const r1 = dispatchRotina(sessao, outbox, aplicadas, acao);
		const r2 = dispatchRotina(sessao, outbox, aplicadas, acao);
		assert.deepEqual(r1, r2);
		assert.equal(JSON.stringify([sessao, outbox, aplicadas, acao]), antes);
		assert.equal(r1.stateChanged, true);
		assert.equal(r1.nextSessao?.processedEventIds.length, 1);
	});

	it("INICIAR_ROTINA cria a sessão ativa com civilStartDate imutável e startedAtMs dado", () => {
		const r = dispatchRotina(null, [], [], {
			tipo: "INICIAR_ROTINA",
			sessionId: "nova",
			startedAtMs: 2_000_000,
			civilStartDate: "2026-12-02",
			referenceTimezone: "America/Sao_Paulo",
		});
		assert.equal(r.stateChanged, true);
		assert.deepEqual(r.nextSessao, {
			sessionId: "nova",
			startedAtMs: 2_000_000,
			civilStartDate: "2026-12-02",
			referenceTimezone: "America/Sao_Paulo",
			state: "active",
			processedEventIds: [],
		});
		assert.deepEqual(
			r.effects.map((e) => e.tipo),
			["PERSISTIR_ESTADO"],
		);
	});

	it("INICIAR_ROTINA recusa data civil inválida e sessão já ativa", () => {
		const invalida = dispatchRotina(null, [], [], {
			tipo: "INICIAR_ROTINA",
			sessionId: "x",
			startedAtMs: 1,
			civilStartDate: "2026-02-30",
			referenceTimezone: "America/Sao_Paulo",
		});
		assert.equal(invalida.stateChanged, false);
		assert.equal(invalida.nextSessao, null);
		const ativa = dispatchRotina(sessaoAtiva(), [], [], {
			tipo: "INICIAR_ROTINA",
			sessionId: "outra",
			startedAtMs: 2,
			civilStartDate: "2026-12-02",
			referenceTimezone: "America/Sao_Paulo",
		});
		assert.equal(ativa.stateChanged, false);
		assert.equal(ativa.nextSessao?.sessionId, "sessao-1");
	});

	it("INICIAR_ROTINA recusa referenceTimezone vazio (a sessão precisa do fuso de referência)", () => {
		const semFuso = dispatchRotina(null, [], [], {
			tipo: "INICIAR_ROTINA",
			sessionId: "x",
			startedAtMs: 1,
			civilStartDate: "2026-12-02",
			referenceTimezone: "",
		});
		assert.equal(semFuso.stateChanged, false);
		assert.equal(semFuso.nextSessao, null);
	});

	it("INICIAR_ROTINA após sessão terminal cria uma sessão nova", () => {
		const r = dispatchRotina(sessaoAtiva({ state: "completed" }), [], [], {
			tipo: "INICIAR_ROTINA",
			sessionId: "nova-2",
			startedAtMs: 3_000_000,
			civilStartDate: "2026-12-03",
			referenceTimezone: "America/Sao_Paulo",
		});
		assert.equal(r.stateChanged, true);
		assert.equal(r.nextSessao?.sessionId, "nova-2");
		assert.equal(r.nextSessao?.state, "active");
	});
});

describe("dispatchRotina — transições active/paused/completed/abandoned", () => {
	it("pausar/retomar alternam; concluir e abandonar são terminais e recusam o resto", () => {
		const pausada = dispatchRotina(sessaoAtiva(), [], [], { tipo: "PAUSAR_ROTINA", sessionId: "sessao-1" });
		assert.equal(pausada.nextSessao?.state, "paused");
		const retomada = dispatchRotina(pausada.nextSessao, [], [], { tipo: "RETOMAR_ROTINA", sessionId: "sessao-1" });
		assert.equal(retomada.nextSessao?.state, "active");
		const concluida = dispatchRotina(retomada.nextSessao, [], [], { tipo: "CONCLUIR_ROTINA", sessionId: "sessao-1" });
		assert.equal(concluida.nextSessao?.state, "completed");
		for (const acao of [
			{ tipo: "PAUSAR_ROTINA", sessionId: "sessao-1" },
			{ tipo: "RETOMAR_ROTINA", sessionId: "sessao-1" },
			{ tipo: "ABANDONAR_ROTINA", sessionId: "sessao-1" },
			{ tipo: "EVENTO_ROTINA", sessionId: "sessao-1", eventId: "serie-1", xpDelta: 5, rotulo: "Série 1" },
		] as AcaoRotina[]) {
			const r = dispatchRotina(concluida.nextSessao, [], [], acao);
			assert.equal(r.stateChanged, false, JSON.stringify(acao));
		}
		const abandonada = dispatchRotina(sessaoAtiva(), [], [], { tipo: "ABANDONAR_ROTINA", sessionId: "sessao-1" });
		assert.equal(abandonada.nextSessao?.state, "abandoned");
	});

	it("transição de sessão errada ou inexistente não muda nada", () => {
		const r = dispatchRotina(sessaoAtiva(), [], [], { tipo: "PAUSAR_ROTINA", sessionId: "outra" });
		assert.equal(r.stateChanged, false);
		const semSessao = dispatchRotina(null, [], [], { tipo: "PAUSAR_ROTINA", sessionId: "sessao-1" });
		assert.equal(semSessao.stateChanged, false);
	});
});

describe("dispatchRotina — eventos, XP e effectId determinístico", () => {
	it("EVENTO_ROTINA enfileira APLICAR_RECOMPENSA com effectId rotina:<sessionId>:<eventId> e diaCivil da sessão", () => {
		const r = dispatchRotina(sessaoAtiva(), [], [], { tipo: "EVENTO_ROTINA", sessionId: "sessao-1", eventId: "serie-1", xpDelta: 5, rotulo: "Série 1" });
		assert.equal(r.stateChanged, true);
		assert.equal(r.nextOutbox.length, 1);
		const efeito = r.nextOutbox[0] as Extract<PendingEffect, { tipo: "APLICAR_RECOMPENSA" }>;
		assert.equal(efeito.effectId, "rotina:sessao-1:serie-1");
		assert.equal(efeito.effectId, effectIdRotina("sessao-1", "serie-1"));
		assert.equal(efeito.recompensaChave, "rotina:sessao-1:serie-1");
		assert.equal(efeito.tipo, "APLICAR_RECOMPENSA");
		assert.equal(efeito.scope, "GLOBAL");
		assert.equal(efeito.status, "PENDENTE");
		assert.deepEqual(efeito.payload, { campo: "xp", xpDelta: 5, diaCivil: "2026-12-01" });
		assert.deepEqual(
			r.effects.map((e) => e.tipo),
			["PERSISTIR_ESTADO", "PROCESSAR_OUTBOX"],
		);
	});

	it("mesmo eventId duas vezes não duplica o efeito nem o XP", () => {
		const acao: AcaoRotina = { tipo: "EVENTO_ROTINA", sessionId: "sessao-1", eventId: "serie-1", xpDelta: 5, rotulo: "Série 1" };
		const r1 = dispatchRotina(sessaoAtiva(), [], [], acao);
		const r2 = dispatchRotina(r1.nextSessao, r1.nextOutbox, r1.nextAplicadas, acao);
		assert.equal(r2.stateChanged, false);
		assert.equal(r2.nextOutbox.length, 1);
	});

	it("redespacho após crash (efeito já na outbox, evento não marcado) marca sem duplicar", () => {
		const acao: AcaoRotina = { tipo: "EVENTO_ROTINA", sessionId: "sessao-1", eventId: "serie-1", xpDelta: 5, rotulo: "Série 1" };
		const r1 = dispatchRotina(sessaoAtiva(), [], [], acao);
		// Simula o crash entre as escritas do fallback: a outbox tem o efeito,
		// mas a sessão persistida ainda não tem o evento marcado.
		const r2 = dispatchRotina(sessaoAtiva(), r1.nextOutbox, [], acao);
		assert.equal(r2.stateChanged, true);
		assert.deepEqual(r2.nextSessao?.processedEventIds, ["serie-1"]);
		assert.equal(r2.nextOutbox.length, 1, "nenhum efeito duplicado");
	});

	it("redespacho com a chave já aplicada marca sem enfileirar de novo", () => {
		const acao: AcaoRotina = { tipo: "EVENTO_ROTINA", sessionId: "sessao-1", eventId: "serie-1", xpDelta: 5, rotulo: "Série 1" };
		const r = dispatchRotina(sessaoAtiva(), [], ["rotina:sessao-1:serie-1"], acao);
		assert.equal(r.stateChanged, true);
		assert.deepEqual(r.nextSessao?.processedEventIds, ["serie-1"]);
		assert.equal(r.nextOutbox.length, 0);
	});

	it("CONCLUIR_ROTINA com evento registra +20 XP no mesmo despacho e muda o estado", () => {
		const r = dispatchRotina(sessaoAtiva(), [], [], {
			tipo: "CONCLUIR_ROTINA",
			sessionId: "sessao-1",
			eventoConclusao: { eventId: EVENTO_CONCLUSAO_ROTINA, xpDelta: XP_CONCLUSAO_ROTINA },
		});
		assert.equal(r.nextSessao?.state, "completed");
		assert.deepEqual(r.nextSessao?.processedEventIds, ["conclusao"]);
		assert.equal(r.nextOutbox.length, 1);
		const efeito = r.nextOutbox[0] as Extract<PendingEffect, { tipo: "APLICAR_RECOMPENSA" }>;
		assert.equal(efeito.effectId, "rotina:sessao-1:conclusao");
		assert.deepEqual(efeito.payload, { campo: "xp", xpDelta: 20, diaCivil: "2026-12-01" });
	});

	it("teto de 10 séries com XP por sessão; a 11ª é recusada", () => {
		let sessao: SessaoRotina | null = sessaoAtiva();
		let outbox: PendingEffect[] = [];
		for (let i = 1; i <= MAX_SERIES_ROTINA_POR_SESSAO; i++) {
			const r = dispatchRotina(sessao, outbox, [], { tipo: "EVENTO_ROTINA", sessionId: "sessao-1", eventId: `serie-${i}`, xpDelta: XP_SERIE_ROTINA, rotulo: `Série ${i}` });
			assert.equal(r.stateChanged, true, `serie-${i}`);
			sessao = r.nextSessao;
			outbox = r.nextOutbox;
		}
		assert.equal(outbox.length, 10);
		const r11 = dispatchRotina(sessao, outbox, [], { tipo: "EVENTO_ROTINA", sessionId: "sessao-1", eventId: "serie-11", xpDelta: XP_SERIE_ROTINA, rotulo: "Série 11" });
		assert.equal(r11.stateChanged, false);
		assert.equal(r11.nextOutbox.length, 10);
	});

	it("eventId inválido e xpDelta fora de 0..50 não mudam nada", () => {
		for (const acao of [
			{ tipo: "EVENTO_ROTINA", sessionId: "sessao-1", eventId: "serie 1", xpDelta: 5, rotulo: "x" },
			{ tipo: "EVENTO_ROTINA", sessionId: "sessao-1", eventId: "serie-1", xpDelta: 51, rotulo: "x" },
			{ tipo: "EVENTO_ROTINA", sessionId: "sessao-1", eventId: "serie-1", xpDelta: -1, rotulo: "x" },
			{ tipo: "EVENTO_ROTINA", sessionId: "sessao-1", eventId: "serie-1", xpDelta: 2.5, rotulo: "x" },
		] as AcaoRotina[]) {
			const r = dispatchRotina(sessaoAtiva(), [], [], acao);
			assert.equal(r.stateChanged, false, JSON.stringify(acao));
		}
	});
});

describe("helpers de rotina", () => {
	it("xpDoEventoRotina: conclusao 20, serie-N 5, desconhecido null", () => {
		assert.equal(xpDoEventoRotina("conclusao"), 20);
		assert.equal(xpDoEventoRotina("serie-3"), 5);
		assert.equal(xpDoEventoRotina("outro"), null);
	});

	it("sessaoRotinaAtiva devolve a ativa/pausada mais recente, ou null", () => {
		assert.equal(sessaoRotinaAtiva({}), null);
		const sessoes: Record<string, SessaoRotina> = {
			a: sessaoAtiva({ sessionId: "a", startedAtMs: 100, state: "completed" }),
			b: sessaoAtiva({ sessionId: "b", startedAtMs: 200, state: "paused" }),
			c: sessaoAtiva({ sessionId: "c", startedAtMs: 300, state: "active" }),
		};
		assert.equal(sessaoRotinaAtiva(sessoes)?.sessionId, "c");
		delete sessoes.c;
		assert.equal(sessaoRotinaAtiva(sessoes)?.sessionId, "b");
	});
});
