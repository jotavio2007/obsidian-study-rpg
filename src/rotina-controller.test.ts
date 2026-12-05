// T2 — Fase 4: controller da rotina: commit atômico (sessão + outbox no
// mesmo saveData), fallback ordenado, recuperação idempotente e XP/streak
// contabilizados na civilStartDate.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { criarAmbienteKF, type AmbienteKF } from "./test-helpers-kf";
import { MemoriaStorage } from "./test-helpers";
import { gravarEventoRotinaOrdenado, planoRecuperacaoRotina } from "./rotina-persistencia";
import { dadosPadrao } from "./storage";
import { effectIdRotina } from "./engine-rotina";
import type { DadosPlugin, PendingEffect, SessaoRotina } from "./types";

async function iniciar(amb: AmbienteKF): Promise<SessaoRotina> {
	const r = await amb.controlador.iniciarSessaoRotina("America/Sao_Paulo");
	assert.equal(r.ok, true, JSON.stringify(r));
	const sessao = amb.controlador.sessaoRotinaAtiva();
	assert.ok(sessao);
	return sessao;
}

/** Disco (data.json) idêntico à memória nas chaves da rotina. */
function assertDiscoIgualMemoriaRotina(amb: AmbienteKF): void {
	const disco = amb.storage.dadosSalvos();
	assert.deepEqual(disco.sessoesRotina, JSON.parse(JSON.stringify(amb.motor.dados.sessoesRotina)));
	assert.deepEqual(disco.outbox, JSON.parse(JSON.stringify(amb.motor.dados.outbox)));
	assert.deepEqual(disco.recompensasAplicadasIds, [...amb.motor.dados.recompensasAplicadasIds]);
}

describe("ControladorKF — sessão de rotina e commit atômico", () => {
	it("iniciar/pausar/retomar/concluir persiste sessão + outbox no mesmo commit", async () => {
		const amb = await criarAmbienteKF();
		const sessao = await iniciar(amb);
		assert.equal(sessao.state, "active");
		assert.equal(sessao.civilStartDate, "2026-12-01");
		assert.equal(sessao.referenceTimezone, "America/Sao_Paulo");
		assertDiscoIgualMemoriaRotina(amb);

		await amb.controlador.pausarSessaoRotina(sessao.sessionId);
		assert.equal(amb.controlador.sessaoRotina(sessao.sessionId)?.state, "paused");
		await amb.controlador.retomarSessaoRotina(sessao.sessionId);
		assert.equal(amb.controlador.sessaoRotina(sessao.sessionId)?.state, "active");
		await amb.controlador.concluirSessaoRotina(sessao.sessionId);
		await amb.controlador.ocioso();
		assert.equal(amb.controlador.sessaoRotina(sessao.sessionId)?.state, "completed");
		assertDiscoIgualMemoriaRotina(amb);
	});

	it("segundo iniciar com sessão ativa não cria outra sessão", async () => {
		const amb = await criarAmbienteKF();
		const s1 = await iniciar(amb);
		const r = await amb.controlador.iniciarSessaoRotina("America/Sao_Paulo");
		assert.equal(r.ok, true);
		assert.equal(r.mudou, false);
		assert.equal(Object.keys(amb.motor.dados.sessoesRotina).length, 1);
		assert.equal(amb.controlador.sessaoRotinaAtiva()?.sessionId, s1.sessionId);
	});

	it("abandonar marca a sessão sem XP de conclusão", async () => {
		const amb = await criarAmbienteKF();
		const sessao = await iniciar(amb);
		await amb.controlador.abandonarSessaoRotina(sessao.sessionId);
		await amb.controlador.ocioso();
		assert.equal(amb.controlador.sessaoRotina(sessao.sessionId)?.state, "abandoned");
		assert.equal(amb.motor.dados.xpGeral, 0);
		assert.deepEqual(amb.motor.dados.outbox, []);
	});
});

describe("ControladorKF — eventos de rotina e XP idempotente", () => {
	it("série + conclusão aplicam XP uma vez (5 + 20) e registram as chaves", async () => {
		const amb = await criarAmbienteKF();
		const sessao = await iniciar(amb);
		await amb.controlador.registrarEventoRotina(sessao.sessionId, "serie-1", 5, "Série 1");
		await amb.controlador.concluirSessaoRotina(sessao.sessionId);
		await amb.controlador.ocioso();
		assert.equal(amb.motor.dados.xpGeral, 25);
		assert.ok(amb.motor.dados.recompensasAplicadasIds.includes("rotina:kf-1:serie-1"));
		assert.ok(amb.motor.dados.recompensasAplicadasIds.includes("rotina:kf-1:conclusao"));
		assert.deepEqual(amb.motor.dados.outbox, []);
		assertDiscoIgualMemoriaRotina(amb);
	});

	it("mesmo evento duas vezes aplica o XP só uma vez", async () => {
		const amb = await criarAmbienteKF();
		const sessao = await iniciar(amb);
		await amb.controlador.registrarEventoRotina(sessao.sessionId, "serie-1", 5, "Série 1");
		await amb.controlador.registrarEventoRotina(sessao.sessionId, "serie-1", 5, "Série 1");
		await amb.controlador.ocioso();
		assert.equal(amb.motor.dados.xpGeral, 5);
		assert.equal(amb.motor.dados.outbox.filter((e) => e.effectId === "rotina:kf-1:serie-1").length, 0);
	});

	it("o effectId determinístico flui pelo controller até a recompensa aplicada", async () => {
		const amb = await criarAmbienteKF();
		const sessao = await iniciar(amb);
		await amb.controlador.registrarEventoRotina(sessao.sessionId, "serie-2", 5, "Série 2");
		await amb.controlador.ocioso();
		assert.equal(amb.motor.dados.xpGeral, 5);
		assert.ok(amb.motor.dados.recompensasAplicadasIds.includes(effectIdRotina(sessao.sessionId, "serie-2")));
		assert.deepEqual(amb.motor.dados.sessoesRotina[sessao.sessionId]?.processedEventIds, ["serie-2"]);
	});
});

describe("ControladorKF — XP e streak na civilStartDate", () => {
	it("o streak é avaliado na civilStartDate, não no dia da drenagem", async () => {
		const amb = await criarAmbienteKF();
		const s1 = await iniciar(amb); // 2026-12-01
		await amb.controlador.concluirSessaoRotina(s1.sessionId);
		await amb.controlador.ocioso();
		assert.equal(amb.motor.dados.ultimoEstudo, "2026-12-01");
		assert.equal(amb.motor.dados.streakDias, 1);

		amb.relogio.definir("2026-12-02");
		const s2 = await iniciar(amb);
		assert.equal(s2.civilStartDate, "2026-12-02");
		await amb.controlador.concluirSessaoRotina(s2.sessionId);
		await amb.controlador.ocioso();
		assert.equal(amb.motor.dados.ultimoEstudo, "2026-12-02");
		assert.equal(amb.motor.dados.streakDias, 2);
	});

	it("recompensa de rotina não volta o ultimoEstudo para trás", async () => {
		const amb = await criarAmbienteKF();
		amb.motor.dados.ultimoEstudo = "2026-12-05";
		amb.motor.dados.streakDias = 3;
		const sessao = await iniciar(amb); // civilStartDate 2026-12-01 < 2026-12-05
		await amb.controlador.registrarEventoRotina(sessao.sessionId, "serie-1", 5, "Série 1");
		await amb.controlador.ocioso();
		assert.equal(amb.motor.dados.xpGeral, 5, "o XP aplica normalmente");
		assert.equal(amb.motor.dados.ultimoEstudo, "2026-12-05", "o streak não volta atrás");
		assert.equal(amb.motor.dados.streakDias, 3);
	});
});

describe("Fallback não-atômico — ordem outbox antes de marcar processado", () => {
	it("a 1ª escrita tem o efeito na outbox sem o evento marcado; a 2ª marca o evento", async () => {
		const storage = new MemoriaStorage();
		const snapshots: string[] = [];
		const original = storage.saveData.bind(storage);
		storage.saveData = async (dados: unknown) => {
			snapshots.push(JSON.stringify(dados));
			return original(dados);
		};
		const dados = dadosPadrao();
		const sessao: SessaoRotina = {
			sessionId: "s1",
			startedAtMs: 1000,
			civilStartDate: "2026-12-01",
			referenceTimezone: "America/Sao_Paulo",
			state: "active",
			processedEventIds: ["serie-1"],
		};
		const efeito: PendingEffect = {
			effectId: "rotina:s1:serie-1",
			scope: "GLOBAL",
			tipo: "APLICAR_RECOMPENSA",
			payload: { campo: "xp", xpDelta: 5, diaCivil: "2026-12-01" },
			status: "PENDENTE",
			tentativasTecnicas: 0,
			recompensaChave: "rotina:s1:serie-1",
		};
		const r = await gravarEventoRotinaOrdenado(storage, dados, sessao, efeito);
		assert.equal(r.escritasConfirmadas, 2);
		assert.equal(snapshots.length, 2);
		const primeira = JSON.parse(snapshots[0]) as DadosPlugin;
		const segunda = JSON.parse(snapshots[1]) as DadosPlugin;
		assert.equal(primeira.outbox.length, 1, "efeito já na outbox na 1ª escrita");
		assert.deepEqual(primeira.sessoesRotina["s1"]?.processedEventIds, [], "evento AINDA NÃO marcado na 1ª escrita");
		assert.equal(segunda.outbox.length, 1);
		assert.deepEqual(segunda.sessoesRotina["s1"]?.processedEventIds, ["serie-1"], "evento marcado só na 2ª escrita");
	});

	it("se a 1ª escrita falha, nada é marcado", async () => {
		const storage = new MemoriaStorage();
		storage.falhaSaveData = 1;
		const dados = dadosPadrao();
		const sessao: SessaoRotina = {
			sessionId: "s1",
			startedAtMs: 1000,
			civilStartDate: "2026-12-01",
			referenceTimezone: "America/Sao_Paulo",
			state: "active",
			processedEventIds: ["serie-1"],
		};
		const efeito: PendingEffect = {
			effectId: "rotina:s1:serie-1",
			scope: "GLOBAL",
			tipo: "APLICAR_RECOMPENSA",
			payload: { campo: "xp", xpDelta: 5, diaCivil: "2026-12-01" },
			status: "PENDENTE",
			tentativasTecnicas: 0,
			recompensaChave: "rotina:s1:serie-1",
		};
		await assert.rejects(() => gravarEventoRotinaOrdenado(storage, dados, sessao, efeito));
		assert.equal(storage.dadosBrutos, null, "nenhuma escrita durável aconteceu");
	});
});

describe("Recuperação da outbox de rotina", () => {
	it("evento processado sem efeito é reenfileirado com o mesmo effectId e o XP aplica uma vez", async () => {
		const amb = await criarAmbienteKF();
		const sessao = await iniciar(amb);
		await amb.controlador.registrarEventoRotina(sessao.sessionId, "serie-1", 5, "Série 1");
		await amb.controlador.ocioso();
		assert.equal(amb.motor.dados.xpGeral, 5);
		// Simula perda do efeito (outbox podada) com o evento marcado e sem aplicação registrada.
		amb.motor.dados.outbox = [];
		amb.motor.dados.recompensasAplicadasIds = amb.motor.dados.recompensasAplicadasIds.filter((c) => c !== "rotina:kf-1:serie-1");
		const plano = planoRecuperacaoRotina(amb.motor.dados);
		assert.equal(plano.reenfileirar.length, 1);
		assert.equal(plano.reenfileirar[0]?.eventId, "serie-1");
		const rec = await amb.controlador.recuperarRotina();
		assert.equal(rec.reenviados, 1);
		await amb.controlador.ocioso();
		assert.equal(amb.motor.dados.xpGeral, 10, "o XP do evento reenfileirado aplica uma vez");
		assert.equal(amb.motor.dados.outbox.filter((e) => e.effectId === "rotina:kf-1:serie-1").length, 0);
	});

	it("efeito PENDENTE sem evento marcado é remarcado e drenado sem duplicar", async () => {
		const amb = await criarAmbienteKF();
		const sessao = await iniciar(amb);
		// Constrói o estado do crash entre as escritas do fallback SEM passar pelo
		// dreno: efeito PENDENTE na outbox, evento ainda não marcado.
		amb.motor.dados.outbox.push({
			effectId: effectIdRotina(sessao.sessionId, "serie-1"),
			scope: "GLOBAL",
			tipo: "APLICAR_RECOMPENSA",
			payload: { campo: "xp", xpDelta: 5, diaCivil: sessao.civilStartDate },
			status: "PENDENTE",
			tentativasTecnicas: 0,
			recompensaChave: effectIdRotina(sessao.sessionId, "serie-1"),
		});
		const plano = planoRecuperacaoRotina(amb.motor.dados);
		assert.equal(plano.remarcar.length, 1);
		assert.equal(plano.reenviar.length, 1);
		const rec = await amb.controlador.recuperarRotina();
		assert.equal(rec.remarcados, 1);
		await amb.controlador.ocioso();
		assert.equal(amb.motor.dados.xpGeral, 5, "XP aplicado uma única vez");
		assert.deepEqual(amb.motor.dados.sessoesRotina[sessao.sessionId]?.processedEventIds, ["serie-1"]);
	});

	it("sem nada pendente a recuperação é no-op", async () => {
		const amb = await criarAmbienteKF();
		const rec = await amb.controlador.recuperarRotina();
		assert.deepEqual(rec, { reenviados: 0, remarcados: 0 });
	});
});

describe("Sanitização de sessoesRotina na carga", () => {
	it("sessão válida é preservada; malformada é descartada; ausente vira {}", async () => {
		const { sanitizarDados } = await import("./storage");
		const { dados } = sanitizarDados({
			sessoesRotina: {
				boa: {
					sessionId: "boa",
					startedAtMs: 1000,
					civilStartDate: "2026-12-01",
					referenceTimezone: "America/Sao_Paulo",
					state: "active",
					processedEventIds: ["serie-1"],
				},
				ruim: { sessionId: "ruim", startedAtMs: "ontem", civilStartDate: "2026-02-30", state: "active", processedEventIds: [] },
				trocada: {
					sessionId: "outra",
					startedAtMs: 1000,
					civilStartDate: "2026-12-01",
					referenceTimezone: "America/Sao_Paulo",
					state: "active",
					processedEventIds: [],
				},
			},
		});
		assert.deepEqual(Object.keys(dados.sessoesRotina), ["boa"]);
		const { dados: padrao } = sanitizarDados({});
		assert.deepEqual(padrao.sessoesRotina, {});
	});
});
