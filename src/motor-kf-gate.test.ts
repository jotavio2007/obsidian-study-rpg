// Motor puro Kumon-Feynman (continuação de motor-kf.test.ts): falhas técnicas, correlação e poda de efeitos,
// Gate do Módulo, FNV-1a/normalização e Prova de Proficiência v2.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeProficiencyDistribution, dispatch, fnv1a32, hashQuestao, normalizarEnunciado } from "./engine";
import { SimuladorKF, verificarInvariantesKF } from "./test-helpers";
import type { EngineAction, PendingEffect } from "./types";
import { A, B, C, MOD, ateN1, concluirNota, preExecucao } from "./test-helpers-motor-kf";

describe("Motor KF — falhas técnicas, correlação e poda", () => {
	it("EFEITO_FALHOU nunca altera o estado pedagógico; 3 falhas bloqueiam; RETENTAR_EFEITO preserva effectId/tentativas", () => {
		const sim = new SimuladorKF();
		sim.iniciar(A);
		const chamada = sim.pendentes("gerarDiagnostico")[0];
		const antes = JSON.stringify(sim.estado(A));
		for (let i = 1; i <= 3; i++) {
			const res = sim.despachar({ tipo: "EFEITO_FALHOU", effectId: chamada.effectId, motivo: "TIMEOUT", mensagem: "lento" });
			assert.equal(res.effects[0].tipo, "PERSISTIR_ESTADO");
			const erro = res.effects.find((e) => e.tipo === "EXIBIR_ERRO_TECNICO");
			assert.ok(erro && erro.tipo === "EXIBIR_ERRO_TECNICO" && erro.effectId === chamada.effectId && erro.acaoPrimaria === "RETENTAR");
			const efeito = sim.outbox.find((e) => e.effectId === chamada.effectId);
			assert.equal(efeito?.status, "FALHOU");
			assert.equal(efeito?.tentativasTecnicas, i);
			if (i < 3) sim.despachar({ tipo: "RETENTAR_EFEITO", effectId: chamada.effectId });
		}
		assert.equal(JSON.stringify(sim.estado(A)), antes, "fase/tentativas pedagógicas intactas");
		assert.equal(sim.estado(A).faseAtual, "DIAGNOSTICO");
		const duplicada = sim.despachar({ tipo: "EFEITO_FALHOU", effectId: chamada.effectId, motivo: "REDE", mensagem: "x" });
		assert.equal(duplicada.stateChanged, false, "efeito FALHOU não recebe nova falha");
		sim.processar();
		assert.equal(sim.outbox.find((e) => e.effectId === chamada.effectId)?.status, "FALHOU", "bloqueado p/ execução automática");
		sim.despachar({ tipo: "RETENTAR_EFEITO", effectId: chamada.effectId });
		const retentado = sim.outbox.find((e) => e.effectId === chamada.effectId);
		assert.equal(retentado?.status, "PENDENTE");
		assert.equal(retentado?.tentativasTecnicas, 3);
		sim.processar();
		assert.equal(sim.estado(A).diagnosticoQuestoes.length, 2);
	});

	it("resultados atrasados, duplicados ou de outra sessão são ignorados; resultado aceito poda o efeito no mesmo commit", () => {
		const sim = new SimuladorKF();
		sim.iniciar(A);
		const chamada = sim.pendentes("gerarDiagnostico")[0];
		const resposta = sim.respostaPara(chamada);
		const forjada = sim.despachar({ ...(resposta as Extract<EngineAction, { tipo: "DIAGNOSTICO_GERADO" }>), sessionId: "outra" }, A);
		assert.equal(forjada.stateChanged, false);
		const aceita = sim.despachar(resposta);
		assert.equal(aceita.stateChanged, true);
		assert.ok(!aceita.nextOutbox.some((e) => e.effectId === chamada.effectId), "podado no mesmo dispatch");
		const duplicada = sim.despachar(resposta);
		assert.equal(duplicada.stateChanged, false);
		assert.deepEqual(duplicada.effects, []);
	});

	it("EFEITO_CONCLUIDO poda incondicionalmente e registra recompensaChave; chave aplicada nunca é re-enfileirada", () => {
		const sim = new SimuladorKF();
		concluirNota(sim);
		const sid = sim.estado(A).sessionId;
		const ctx = { recompensasAplicadasIds: [`${sid}:XP_BONUS`] };
		const efeito: PendingEffect = {
			effectId: "e1",
			scope: `SESSION:${sid}`,
			tipo: "APLICAR_RECOMPENSA",
			payload: { campo: "xp", xpDelta: 30 },
			status: "FALHOU",
			tentativasTecnicas: 3,
			recompensaChave: `${sid}:XP_EXTRA`,
		};
		const res = dispatch(sim.estado(A), null, [efeito], ctx, { tipo: "EFEITO_CONCLUIDO", effectId: "e1" });
		assert.deepEqual(res.nextOutbox, []);
		assert.ok(res.nextRecompensasAplicadasIds.includes(`${sid}:XP_EXTRA`));
		verificarInvariantesKF(res);
		const inexistente = dispatch(sim.estado(A), null, [], ctx, { tipo: "EFEITO_CONCLUIDO", effectId: "nao-existe" });
		assert.equal(inexistente.stateChanged, false);
	});

	it("double-tap: a 2ª submissão idêntica com avaliação em voo é ignorada", () => {
		const sim = new SimuladorKF();
		ateN1(sim);
		sim.despachar({ tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "certo" }, A);
		const segunda = sim.despachar({ tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "certo" }, A);
		assert.equal(segunda.stateChanged, false);
		assert.equal(sim.pendentes("avaliarRespostaItem").length, 1);
	});
});

describe("Motor KF — Gate do Módulo", () => {
	it("3 blocos CONCLUIDO disparam o Gate; aprovação concede +50 XP uma única vez e INICIAR_BLOCO volta a INATIVO", () => {
		const sim = new SimuladorKF();
		concluirNota(sim, A);
		concluirNota(sim, B);
		assert.equal(sim.moduloProgress[MOD].faseGate, "INATIVO");
		const xpAntes = sim.xp;
		ateN1(sim, C);
		sim.resolverBateria(C, () => "certo");
		preExecucao(sim, C, 2);
		sim.resolverBateria(C, () => "certo");
		preExecucao(sim, C, 3, "ok\nok\nok");
		sim.resolverBateria(C, () => "certo");
		for (const indice of [1, 2] as const) {
			sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice, resposta: "causal" }, C);
			sim.processar();
		}
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 3, resposta: "causal" }, C);
		const res = sim.despachar(sim.respostaPara(sim.pendentes("avaliarFeynman")[0]));
		assert.equal(res.nextState?.faseAtual, "CONCLUIDO");
		assert.equal(res.nextModuloState?.faseGate, "MODULO_CACA_ERRO");
		assert.notEqual(res.nextModuloState?.gateCycleId, "");
		const gerar = res.nextOutbox.find((e) => e.tipo === "CHAMAR_IA" && e.payload.operacao === "gerarGateModulo");
		assert.equal(gerar?.scope, `MODULE:${MOD}`);
		sim.processar();
		const modulo = sim.moduloProgress[MOD];
		assert.equal(modulo.conteudoGate?.simulado.length, 5);
		assert.equal(modulo.hashesQuestoesUsadas.length, 5);
		sim.despachar({ tipo: "SUBMETER_CACA_ERRO", resposta: "achei o erro" }, C);
		sim.processar();
		assert.equal(sim.moduloProgress[MOD].faseGate, "MODULO_SIMULADO");
		assert.equal(sim.moduloProgress[MOD].cacaErroAprovado, true);
		sim.despachar({ tipo: "SUBMETER_SIMULADO_MODULO", respostas: ["certo", "certo", "certo", "certo", "x"] }, C);
		sim.processar();
		const fim = sim.moduloProgress[MOD];
		assert.equal(fim.faseGate, "APROVADO");
		assert.equal(fim.blocosConcluidosDesdeUltimoGate, 0);
		assert.ok(sim.recompensasAplicadasIds.includes(`${fim.gateCycleId}:MODULE_GATE_SUCCESS`));
		assert.equal(sim.xp - xpAntes, 160 + 50);
		const ciclo = fim.gateCycleId;
		sim.iniciar(A);
		assert.equal(sim.moduloProgress[MOD].faseGate, "INATIVO");
		assert.equal(sim.moduloProgress[MOD].gateCycleId, ciclo, "gateCycleId preservado até o próximo ciclo");
		assert.equal(sim.estado(A).faseAtual, "PONTE_INTUITIVA", "novo bloco após CONCLUIDO recomeça pela Ponte");
	});

	it("falhas do Gate: caça-erro 2x marca todas as notas; simulado 1ª falha marca culpadas e repete com questões inéditas; 2ª → REPROVADO", () => {
		const sim = new SimuladorKF();
		concluirNota(sim, A);
		concluirNota(sim, B);
		concluirNota(sim, C);
		sim.processar();
		for (let i = 0; i < 2; i++) {
			sim.despachar({ tipo: "SUBMETER_CACA_ERRO", resposta: "não sei" }, A);
			sim.processar();
		}
		let modulo = sim.moduloProgress[MOD];
		assert.equal(modulo.faseGate, "MODULO_SIMULADO");
		assert.equal(modulo.cacaErroAprovado, false);
		for (const nota of [A, B, C]) assert.equal(sim.frontmatter.get(nota)?.srpg_mecanica, "Reteste", nota);
		const hashesAntes = [...modulo.hashesQuestoesUsadas];
		sim.despachar({ tipo: "SUBMETER_SIMULADO_MODULO", respostas: ["x", "certo", "certo", "certo", "certo"] }, A);
		sim.processar();
		modulo = sim.moduloProgress[MOD];
		assert.equal(modulo.faseGate, "REPROVADO", "simulado aprovado com caça-erro reprovado → REPROVADO");
		assert.equal(modulo.blocosConcluidosDesdeUltimoGate, 0);
		assert.ok(!sim.recompensasAplicadasIds.some((k) => k.endsWith(":MODULE_GATE_SUCCESS")));
		assert.equal(hashesAntes.length, 5);

		// Novo ciclo: simulado reprova 2x.
		const sim2 = new SimuladorKF();
		concluirNota(sim2, A);
		concluirNota(sim2, B);
		concluirNota(sim2, C);
		sim2.processar();
		sim2.despachar({ tipo: "SUBMETER_CACA_ERRO", resposta: "o erro está aqui" }, A);
		sim2.processar();
		const primeiro = sim2.moduloProgress[MOD].conteudoGate?.simulado.map((q) => q.enunciado);
		sim2.despachar({ tipo: "SUBMETER_SIMULADO_MODULO", respostas: ["x", "x", "certo", "certo", "certo"] }, A);
		sim2.processar();
		let m2 = sim2.moduloProgress[MOD];
		assert.equal(m2.faseGate, "MODULO_SIMULADO");
		assert.equal(m2.tentativasGateSimulado, 1);
		assert.equal(m2.hashesQuestoesUsadas.length, 10);
		assert.notDeepEqual(
			m2.conteudoGate?.simulado.map((q) => q.enunciado),
			primeiro,
		);
		sim2.despachar({ tipo: "SUBMETER_SIMULADO_MODULO", respostas: ["x", "x", "x", "certo", "certo"] }, A);
		sim2.processar();
		m2 = sim2.moduloProgress[MOD];
		assert.equal(m2.faseGate, "REPROVADO");
		assert.equal(m2.blocosConcluidosDesdeUltimoGate, 0);
		const sessaoA = sim2.estado(A).sessionId;
		assert.ok(!sim2.recompensasAplicadasIds.includes(`${sessaoA}:XP_BONUS:extra`));
	});

	it("política de hashes: repetição → 1 tentativa alternativa → permitirReutilizacao: true", () => {
		const sim = new SimuladorKF();
		concluirNota(sim, A);
		concluirNota(sim, B);
		concluirNota(sim, C);
		// 1ª geração aceita (lote 1001); força repetição nas próximas 2 gerações (lote 0 é idêntico entre si).
		sim.tutor.gatesRepetidos = 0;
		sim.processar();
		sim.despachar({ tipo: "SUBMETER_CACA_ERRO", resposta: "erro" }, A);
		sim.processar();
		// Prepara repetição: injeta no módulo os hashes do lote 0 para que a próxima geração repita.
		const notas = sim.moduloProgress[MOD].notasDosBlocos;
		const repetidos = Array.from({ length: 5 }, (_, i) => hashQuestao(notas[i % notas.length], `Simulado 0-${i}`));
		sim.moduloProgress[MOD].hashesQuestoesUsadas.push(...repetidos);
		sim.tutor.gatesRepetidos = 99;
		sim.despachar({ tipo: "SUBMETER_SIMULADO_MODULO", respostas: ["x", "x", "x", "x", "x"] }, A);
		const avaliacao = sim.pendentes("avaliarSimuladoModulo")[0];
		sim.despachar(sim.respostaPara(avaliacao));
		const g1 = sim.pendentes("gerarGateModulo")[0];
		assert.ok(g1.payload.operacao === "gerarGateModulo" && g1.payload.args.permitirReutilizacao === false);
		sim.despachar(sim.respostaPara(g1));
		const g2 = sim.pendentes("gerarGateModulo")[0];
		assert.ok(g2.payload.operacao === "gerarGateModulo" && g2.payload.args.permitirReutilizacao === false, "1 alternativa");
		sim.despachar(sim.respostaPara(g2));
		const g3 = sim.pendentes("gerarGateModulo")[0];
		assert.ok(g3.payload.operacao === "gerarGateModulo" && g3.payload.args.permitirReutilizacao === true, "reuso liberado");
		sim.despachar(sim.respostaPara(g3));
		assert.equal(sim.moduloProgress[MOD].conteudoGate?.simulado.length, 5, "módulo nunca bloqueia");
		assert.ok(sim.moduloProgress[MOD].hashesQuestoesUsadas.length <= 2000);
	});
});

describe("Motor KF — FNV-1a, normalização e Prova de Proficiência", () => {
	it("FNV-1a 32-bit confere com os vetores oficiais; normalização remove pontuação Unicode", () => {
		assert.equal(fnv1a32(""), 0x811c9dc5);
		assert.equal(fnv1a32("a"), 0xe40c292c);
		assert.equal(fnv1a32("foobar"), 0xbf9cf968);
		assert.equal(normalizarEnunciado("  Qual   é a «Força»?!\n"), "qual é a força");
		assert.equal(hashQuestao("n.md", "Qual é a força?"), hashQuestao("n.md", "  qual  É a FORÇA "));
	});

	it("computeProficiencyDistribution: 0 notas → indisponível; round-robin determinístico de 5 questões", () => {
		assert.deepEqual(computeProficiencyDistribution([], "p1"), { disponivel: false, motivo: "SEM_NOTAS_ELEGIVEIS" });
		const uma = computeProficiencyDistribution([{ notaPath: "x.md", dominioAtual: 2 }], "p1");
		assert.ok(uma.disponivel);
		assert.deepEqual(
			uma.distribuicao.map((q) => q.notaPath),
			["x.md", "x.md", "x.md", "x.md", "x.md"],
		);
		const notas = ["a", "b", "c", "d", "e", "f", "g"].map((n) => ({ notaPath: `${n}.md`, dominioAtual: 1 }));
		const d1 = computeProficiencyDistribution(notas, "sessao-9");
		const d2 = computeProficiencyDistribution([...notas].reverse(), "sessao-9");
		assert.deepEqual(d1, d2, "independe da ordem de entrada");
		assert.ok(d1.disponivel);
		assert.equal(new Set(d1.distribuicao.map((q) => q.notaPath)).size, 5);
		const duas = computeProficiencyDistribution(notas.slice(0, 2), "s");
		assert.ok(duas.disponivel);
		const ordem = duas.distribuicao.map((q) => q.notaPath);
		assert.deepEqual(ordem, [ordem[0], ordem[1], ordem[0], ordem[1], ordem[0]]);
	});

	it("AVALIAR_PROVA_PROFICIENCIA: >= 4/5 promove +1 só notas 100% corretas; erro → Reteste; duplicado ignorado", () => {
		const sim = new SimuladorKF();
		const notasElegiveis = [
			{ notaPath: "x.md", dominioAtual: 2 },
			{ notaPath: "y.md", dominioAtual: 5 },
			{ notaPath: "z.md", dominioAtual: 1 },
		];
		const calc = computeProficiencyDistribution(notasElegiveis, "prof-1");
		assert.ok(calc.disponivel);
		const errada = calc.distribuicao.find((q) => q.notaPath === "z.md");
		assert.ok(errada);
		const acao: EngineAction = {
			tipo: "AVALIAR_PROVA_PROFICIENCIA",
			effectId: "ef-prof",
			proficiencySessionId: "prof-1",
			notasElegiveis,
			distribuicao: calc.distribuicao,
			resultados: calc.distribuicao.map((q) => ({ questaoIndex: q.questaoIndex, notaOrigemPath: q.notaPath, correta: q.questaoIndex !== errada.questaoIndex })),
		};
		const res = sim.despachar(acao);
		assert.equal(res.stateChanged, true);
		assert.equal(res.nextState, null);
		const dominios = sim.outbox.filter((e): e is Extract<PendingEffect, { tipo: "APLICAR_RECOMPENSA" }> => e.tipo === "APLICAR_RECOMPENSA");
		assert.deepEqual(
			dominios.map((e) => [e.recompensaChave, e.payload]),
			[["prof-1:PROFICIENCIA:x.md", { campo: "srpg_dominio", notaPath: "x.md", valorFinal: 3 }]],
		);
		assert.ok(sim.recompensasAplicadasIds.includes("prof-1:PROFICIENCIA:y.md"), "domínio 5: chave registrada sem escrita");
		const reteste = sim.outbox.filter((e) => e.tipo === "ATUALIZAR_FRONTMATTER");
		assert.deepEqual(
			reteste.map((e) => e.tipo === "ATUALIZAR_FRONTMATTER" && [e.payload.notaPath, e.payload.srpg_mecanica]),
			[["z.md", "Reteste"]],
		);
		assert.equal(sim.despachar(acao).stateChanged, false, "prova já avaliada");
		sim.processar();
		assert.equal(sim.despachar(acao).stateChanged, false, "chaves já registradas");
		assert.equal(sim.frontmatter.get("x.md")?.srpg_dominio, 3);

		const fraca = computeProficiencyDistribution(notasElegiveis, "prof-2");
		assert.ok(fraca.disponivel);
		sim.despachar({
			...acao,
			proficiencySessionId: "prof-2",
			distribuicao: fraca.distribuicao,
			resultados: fraca.distribuicao.map((q) => ({ questaoIndex: q.questaoIndex, notaOrigemPath: q.notaPath, correta: q.questaoIndex < 3 })),
		});
		assert.ok(!sim.outbox.some((e) => e.tipo === "APLICAR_RECOMPENSA"), "placar < 4/5 não promove");
		const divergente = sim.despachar({ ...acao, proficiencySessionId: "prof-3", distribuicao: calc.distribuicao.map((q) => ({ ...q, notaPath: "w.md" })) });
		assert.equal(divergente.stateChanged, false, "distribuição divergente da calculada → ignorado");
	});
});
