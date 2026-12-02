// Motor Kumon-Feynman (DELTA_SPEC §2–§3, §6.2): testes PUROS do `dispatch` — sem Obsidian, sem IA, sem relógio.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dispatch, fnv1a32, planejarIntercalacao, detectarModoDenso } from "./engine";
import { SimuladorKF, geradorIds } from "./test-helpers";
import type { EngineAction, KumonFeynmanSaveState, PendingEffect } from "./types";
import { A, B, MOD, apenasDuasComDica, ateN1, concluirNota, congelar, preExecucao } from "./test-helpers-motor-kf";

describe("Motor KF — pureza e contrato do dispatch", () => {
	it("não muta as entradas (congeladas) e é determinístico para as mesmas entradas/deps", () => {
		const acao: EngineAction = {
			tipo: "INICIAR_BLOCO",
			notaPath: A,
			materiaModulo: MOD,
			blocoNumero: 1,
			dominioFrontmatter: 2,
			textoNota: "abc",
			candidatasIntercalacao: [],
		};
		const outbox = congelar([] as PendingEffect[]);
		const ctx = congelar({ recompensasAplicadasIds: ["x"] });
		const r1 = dispatch(null, null, outbox, ctx, congelar(acao), { nowIso: "2026-01-01T00:00:00.000Z", generateId: geradorIds("s") });
		const r2 = dispatch(null, null, outbox, ctx, acao, { nowIso: "2026-01-01T00:00:00.000Z", generateId: geradorIds("s") });
		assert.deepEqual(r1, r2);
		assert.equal(r1.stateChanged, true);
		assert.deepEqual(r1.effects.slice(0, 2), [{ tipo: "PERSISTIR_ESTADO" }, { tipo: "PROCESSAR_OUTBOX" }]);
		assert.equal(r1.nextState?.faseAtual, "DIAGNOSTICO");
		assert.equal(r1.nextState?.dominioAtual, 2);
		assert.deepEqual(r1.nextRecompensasAplicadasIds, ["x"]);
		// Sem deps: ainda puro e determinístico (ids derivados das entradas; sem relógio).
		const s1 = dispatch(null, null, [], { recompensasAplicadasIds: [] }, acao);
		const s2 = dispatch(null, null, [], { recompensasAplicadasIds: [] }, acao);
		assert.deepEqual(s1, s2);
	});

	it("effects só contém comandos declarativos; a outbox é a única autoridade dos efeitos externos", () => {
		const sim = new SimuladorKF();
		const res = sim.iniciar(A);
		assert.ok(res.effects.every((e) => ["PERSISTIR_ESTADO", "PROCESSAR_OUTBOX", "EXIBIR_ERRO_TECNICO"].includes(e.tipo)));
		const tipos = sim.outbox.map((e) => (e.tipo === "CHAMAR_IA" ? e.payload.operacao : e.tipo));
		assert.deepEqual(tipos, ["ATUALIZAR_FRONTMATTER", "gerarDiagnostico"]);
		const fm = sim.outbox[0];
		assert.ok(fm.tipo === "ATUALIZAR_FRONTMATTER" && fm.payload.srpg_bloco === 1);
	});

	it("ação inválida/sem efeito → stateChanged false, nenhum efeito", () => {
		const sim = new SimuladorKF();
		sim.iniciar(A);
		const res = sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 1, resposta: "x" }, A);
		assert.equal(res.stateChanged, false);
		assert.deepEqual(res.effects, []);
		const desconhecida = dispatch(null, null, [], { recompensasAplicadasIds: [] }, { tipo: "NADA" } as unknown as EngineAction);
		assert.equal(desconhecida.stateChanged, false);
	});
});

describe("Motor KF — Diagnóstico, Ponte e Modo Denso", () => {
	it("2/2 no diagnóstico → pontoFacil N2 e CONCLUIR_PONTE salta direto para N2 (N1 = 0)", () => {
		const sim = new SimuladorKF();
		sim.tutor.diagnostico = [true, true];
		ateN1(sim);
		const e = sim.estado(A);
		assert.equal(e.pontoFacil, "N2");
		assert.equal(e.faseAtual, "N2");
		assert.equal(e.bateriasExecutadas.N1, 0);
		assert.equal(e.mecanica, "Pendente");
		assert.equal(e.bateriaAtual?.length, 5);
	});

	it("<= 1/2 no diagnóstico → N1 com 3 slots", () => {
		const sim = new SimuladorKF();
		sim.tutor.diagnostico = [true, false];
		ateN1(sim);
		const e = sim.estado(A);
		assert.equal(e.pontoFacil, "N1");
		assert.equal(e.faseAtual, "N1");
		assert.equal(e.bateriaAtual?.length, 3);
		assert.equal(e.bateriasExecutadas.N1, 1);
	});

	it("micro-checagem: 2ª falha revela explicação, registra lacuna e libera a Ponte", () => {
		const sim = new SimuladorKF();
		sim.iniciar(A);
		sim.processar();
		sim.despachar({ tipo: "SUBMETER_DIAGNOSTICO", respostas: ["a", "b"] }, A);
		sim.processar();
		sim.despachar({ tipo: "CONCLUIR_PONTE", candidatasIntercalacao: [] }, A);
		assert.equal(sim.estado(A).faseAtual, "PONTE_INTUITIVA", "sem micro-checagem concluída não avança");
		sim.despachar({ tipo: "SUBMETER_MICROCHECK_PONTE", indiceEscolhido: 1 }, A);
		assert.equal(sim.estado(A).ponte?.concluida, false);
		sim.despachar({ tipo: "SUBMETER_MICROCHECK_PONTE", indiceEscolhido: 2 }, A);
		const ponte = sim.estado(A).ponte;
		assert.equal(ponte?.concluida, true);
		assert.equal(ponte?.tentativas, 2);
		assert.equal(ponte?.feedbackAtual, "Explicação");
		assert.equal(sim.estado(A).lacunasDetectadas.length, 1);
		const terceira = sim.despachar({ tipo: "SUBMETER_MICROCHECK_PONTE", indiceEscolhido: 0 }, A);
		assert.equal(terceira.stateChanged, false, "cap de 2 tentativas");
	});

	it("Modo Denso: >= 400 palavras sem marcadores e < 3 blocos de código; manual tem prioridade", () => {
		const denso = Array.from({ length: 400 }, (_, i) => `palavra${i}`).join(" ");
		assert.equal(detectarModoDenso(denso), true);
		assert.equal(detectarModoDenso(denso.slice(0, 200)), false);
		assert.equal(detectarModoDenso(`${denso} $x$`), false);
		assert.equal(detectarModoDenso(`${denso} \\frac{a}{b}`), false);
		const tresBlocos = `${denso}\n\`\`\`\na\n\`\`\`\n\`\`\`\nb\n\`\`\`\n\`\`\`\nc\n\`\`\``;
		assert.equal(detectarModoDenso(tresBlocos), false);
		const doisBlocos = `${denso}\n\`\`\`\na\n\`\`\`\n\`\`\`\nb\n\`\`\``;
		assert.equal(detectarModoDenso(doisBlocos), true);
		const sim = new SimuladorKF();
		sim.iniciar(A, MOD, { textoNota: denso });
		assert.equal(sim.estado(A).modo, "TEXTO_DENSO_INTERPRETACAO");
		sim.iniciar(B, MOD, { textoNota: denso, modoForcado: "EXATAS_PROCEDURAL" });
		assert.equal(sim.estado(B).modo, "EXATAS_PROCEDURAL");
		// Toggle manual numa sessão em andamento (INICIAR_BLOCO de retomada).
		sim.iniciar(A, MOD, { textoNota: denso, modoForcado: "MANUAL_OFFLINE" });
		assert.equal(sim.estado(A).modo, "MANUAL_OFFLINE");
		assert.equal(sim.estado(A).faseAtual, "DIAGNOSTICO");
	});
});

describe("Motor KF — baterias, pontuação estrita e escalonamento por slot", () => {
	it("acerto após dica não pontua; 1ª bateria abaixo da meta gera reforço; 2ª falha encerra em AGUARDANDO_RETESTE (HP 0)", () => {
		const sim = new SimuladorKF();
		ateN1(sim);
		sim.resolverBateria(A, apenasDuasComDica);
		let e = sim.estado(A);
		assert.equal(e.faseAtual, "N1");
		assert.equal(e.bateriasExecutadas.N1, 2, "reforço no mesmo nível");
		sim.resolverBateria(A, apenasDuasComDica);
		e = sim.estado(A);
		assert.equal(e.faseAtual, "AGUARDANDO_RETESTE");
		assert.equal(e.mecanica, "Reteste");
		assert.ok(e.retesteMotivos.includes("MECANICA"));
		assert.equal(sim.hp[A], 0);
		assert.ok(sim.recompensasAplicadasIds.includes(`${e.sessionId}:HP_0:ciclo_0`));
		// Só o slot 2 pontuou (nas duas baterias, mesma chave) → 10 XP.
		assert.equal(sim.xp, 10);
		assert.equal(sim.moduloProgress[MOD].blocosConcluidosDesdeUltimoGate, 0, "parcial não conta para o Gate");
	});

	it("escada do slot: micro-dica → exemplo paralelo → co-construção + substituto no MESMO slot (SUBSTITUTO_OK pontua)", () => {
		const sim = new SimuladorKF();
		ateN1(sim);
		for (let i = 0; i < 2; i++) {
			sim.despachar({ tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "errado" }, A);
			sim.processar();
		}
		let item = sim.estado(A).bateriaAtual?.[0];
		assert.deepEqual(item?.historicoDicas, ["Dica"]);
		assert.equal(item?.exemploParalelo, "Exemplo");
		assert.equal(item?.statusResolucao, "PENDENTE");
		sim.despachar({ tipo: "PEDIR_DICA_SLOT" }, A);
		const aposCoconstrucao = sim.estado(A).bateriaAtual?.[0];
		assert.equal(aposCoconstrucao?.statusResolucao, "PENDENTE", "aguarda o resultado da avaliação");
		sim.processar();
		const e = sim.estado(A);
		item = e.bateriaAtual?.[0];
		assert.equal(item?.ehSubstituto, true);
		assert.equal(item?.slotIndex, 0);
		assert.equal(item?.enunciado, "Substituto 0");
		assert.equal(item?.historicoSubstituicoes.length, 1);
		assert.deepEqual(item?.historicoSubstituicoes[0].coConstrucaoPassos, ["Passo 1", "Passo 2"]);
		assert.equal(e.mecanica, "Reteste");
		assert.ok(e.retesteMotivos.includes("MECANICA"));
		assert.equal(e.indiceSlotAtual, 0);
		sim.despachar({ tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "certo" }, A);
		sim.processar();
		assert.equal(sim.estado(A).bateriaAtual?.[0].statusResolucao, "SUBSTITUTO_OK");
		assert.equal(sim.xp, 10);
		sim.resolverBateria(A, () => "certo");
		const fim = sim.estado(A);
		assert.equal(fim.faseAtual, "N2", "3/3 com substituto OK aprova N1");
		assert.equal(fim.mecanica, "OK", "aprovação promove mecânica");
		assert.ok(!fim.retesteMotivos.includes("MECANICA"));
	});

	it("substituto: após ajuda → SUBSTITUTO_APOS_AJUDA (0); falha 3x → ESGOTADO_RETESTE (0) e avança", () => {
		const sim = new SimuladorKF();
		ateN1(sim);
		for (let i = 0; i < 3; i++) {
			sim.despachar({ tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "errado" }, A);
			sim.processar();
		}
		sim.despachar({ tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "errado" }, A);
		sim.processar();
		sim.despachar({ tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "certo" }, A);
		sim.processar();
		assert.equal(sim.estado(A).bateriaAtual?.[0].statusResolucao, "SUBSTITUTO_APOS_AJUDA");
		assert.equal(sim.estado(A).indiceSlotAtual, 1);
		for (let i = 0; i < 3; i++) {
			sim.despachar({ tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "errado" }, A);
			sim.processar();
		}
		for (let i = 0; i < 3; i++) {
			sim.despachar({ tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "errado" }, A);
			sim.processar();
		}
		const e = sim.estado(A);
		assert.equal(e.bateriaAtual?.[1].statusResolucao, "ESGOTADO_RETESTE");
		assert.equal(e.indiceSlotAtual, 2);
	});

	it("Pré-Execução: 2 rejeições → exemplo-modelo, auto-aprovação e Reteste (PRE_EXECUCAO); aprovação da bateria promove OK", () => {
		const sim = new SimuladorKF();
		sim.tutor.diagnostico = [true, true];
		ateN1(sim);
		sim.despachar({ tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "certo" }, A);
		assert.equal(sim.pendentes("avaliarRespostaItem").length, 0, "bateria travada até a Pré-Execução");
		preExecucao(sim, A, 2, "regra vaga");
		assert.equal(sim.estado(A).preExecucao.n2?.aprovada, false);
		preExecucao(sim, A, 2, "regra vaga de novo");
		let e = sim.estado(A);
		assert.equal(e.preExecucao.n2?.aprovada, true);
		assert.equal(e.preExecucao.n2?.tentativas, 2);
		assert.equal(e.preExecucao.n2?.exemploModelo, "Modelo");
		assert.equal(e.mecanica, "Reteste");
		assert.deepEqual(e.retesteMotivos, ["PRE_EXECUCAO"]);
		assert.deepEqual(sim.frontmatter.get(A)?.srpg_mecanica, "Reteste");
		sim.resolverBateria(A, () => "certo");
		e = sim.estado(A);
		assert.equal(e.faseAtual, "N3");
		assert.equal(e.mecanica, "OK");
		assert.deepEqual(e.retesteMotivos, []);
		assert.equal(sim.frontmatter.get(A)?.srpg_mecanica, "OK");
	});

	it("N3: 4/5 sem a Fronteira (slot 4) NÃO aprova; motivo FRONTEIRA", () => {
		const sim = new SimuladorKF();
		sim.tutor.diagnostico = [true, true];
		ateN1(sim);
		preExecucao(sim, A, 2);
		sim.resolverBateria(A, () => "certo");
		preExecucao(sim, A, 3, "ok\nok\nok");
		const n3 = sim.estado(A).bateriaAtual;
		assert.equal(n3?.[4].origem, "FRONTEIRA");
		sim.resolverBateria(A, (slot, item) => (slot === 4 && item.tentativas === 0 ? "DICA" : "certo"));
		const e = sim.estado(A);
		assert.equal(e.faseAtual, "N3");
		assert.equal(e.bateriasExecutadas.N3, 2);
		assert.ok(e.retesteMotivos.includes("FRONTEIRA"));
	});
});

describe("Motor KF — intercalação determinística e contaminação", () => {
	it("ordena por reteste, data mais antiga ('' por último) e FNV-1a; 1 candidata → slot 0, >= 2 → slots 0 e 1", () => {
		const plano = planejarIntercalacao(
			[
				{ notaPath: "x.md", retesteAtivo: false, ultimaAtualizacao: "2026-01-05T00:00:00.000Z" },
				{ notaPath: "y.md", retesteAtivo: false, ultimaAtualizacao: "" },
				{ notaPath: "z.md", retesteAtivo: true, ultimaAtualizacao: "2026-02-01T00:00:00.000Z" },
				{ notaPath: "w.md", retesteAtivo: false, ultimaAtualizacao: "2026-01-01T00:00:00.000Z" },
				{ notaPath: "atual.md", retesteAtivo: true },
			],
			"atual.md",
			2,
		);
		assert.deepEqual(plano, [
			{ slotIndex: 0, notaOrigemPath: "z.md" },
			{ slotIndex: 1, notaOrigemPath: "w.md" },
		]);
		assert.deepEqual(planejarIntercalacao([{ notaPath: "x.md", retesteAtivo: false }], "a.md", 2), [{ slotIndex: 0, notaOrigemPath: "x.md" }]);
		assert.deepEqual(planejarIntercalacao([{ notaPath: "x.md", retesteAtivo: true }], "a.md", 1), [], "bloco 1 não intercala");
		const empate = planejarIntercalacao(
			[
				{ notaPath: "p.md", retesteAtivo: false },
				{ notaPath: "q.md", retesteAtivo: false },
			],
			"a.md",
			3,
		);
		const esperado = [...["p.md", "q.md"]].sort((a, b) => fnv1a32(`${a}:3`) - fnv1a32(`${b}:3`));
		assert.deepEqual(
			empate.map((s) => s.notaOrigemPath),
			esperado,
		);
	});

	it("N2/N3 recebem INTERCALADO nos slots planejados; falha 3x contamina atual + origem (2 escritas, atual primeiro)", () => {
		const sim = new SimuladorKF();
		sim.tutor.diagnostico = [true, true];
		sim.iniciar(A, MOD, { blocoNumero: 2 });
		sim.processar();
		sim.despachar({ tipo: "SUBMETER_DIAGNOSTICO", respostas: ["a", "b"] }, A);
		sim.processar();
		sim.despachar({ tipo: "SUBMETER_MICROCHECK_PONTE", indiceEscolhido: 0 }, A);
		sim.despachar({ tipo: "CONCLUIR_PONTE", candidatasIntercalacao: [{ notaPath: B, retesteAtivo: false, ultimaAtualizacao: "2026-01-01" }] }, A);
		sim.processar();
		const bateria = sim.estado(A).bateriaAtual;
		assert.equal(bateria?.[0].origem, "INTERCALADO");
		assert.equal(bateria?.[0].notaOrigemPath, B);
		assert.equal(bateria?.[1].origem, "ATUAL");
		preExecucao(sim, A, 2);
		for (let i = 0; i < 2; i++) {
			sim.despachar({ tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "errado" }, A);
			sim.processar();
		}
		sim.despachar({ tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "errado" }, A);
		const fms = sim.outbox.filter((e) => e.tipo === "ATUALIZAR_FRONTMATTER");
		assert.equal(fms.length, 0, "ainda aguardando a avaliação");
		const avaliacao = sim.pendentes("avaliarRespostaItem")[0];
		sim.despachar(sim.respostaPara(avaliacao));
		const escritas = sim.outbox.filter((e): e is Extract<PendingEffect, { tipo: "ATUALIZAR_FRONTMATTER" }> => e.tipo === "ATUALIZAR_FRONTMATTER");
		assert.deepEqual(
			escritas.map((e) => [e.payload.notaPath, e.payload.srpg_mecanica]),
			[
				[A, "Reteste"],
				[B, "Reteste"],
			],
		);
		assert.ok(sim.estado(A).retesteMotivos.includes("INTERCALADO_ORIGEM"));
	});
});

describe("Motor KF — Feynman, CONCLUIDO e recompensas idempotentes", () => {
	it("caminho feliz: 3 perguntas fixas, CONCLUIDO com DOMINIO/XP_BONUS/HP_100 e contador do Gate", () => {
		const sim = new SimuladorKF();
		concluirNota(sim);
		const e = sim.estado(A);
		assert.equal(e.faseAtual, "CONCLUIDO");
		assert.equal(e.dominioAtual, 1);
		assert.equal(sim.frontmatter.get(A)?.srpg_dominio, 1);
		assert.equal(sim.frontmatter.get(A)?.srpg_mecanica, "OK");
		assert.equal(sim.frontmatter.get(A)?.srpg_conceito, "OK");
		assert.equal(sim.xp, 30 + 50 + 50 + 30);
		assert.equal(sim.hp[A], 100);
		for (const chave of ["DOMINIO", "XP_BONUS", "HP_100", "XP_SLOT:1:0", "XP_SLOT:3:4"]) {
			assert.ok(sim.recompensasAplicadasIds.includes(`${e.sessionId}:${chave}`), chave);
		}
		assert.equal(sim.moduloProgress[MOD].blocosConcluidosDesdeUltimoGate, 1);
		assert.deepEqual(sim.outbox, []);
	});

	it("Feynman: 2ª falha exibe resposta-modelo, marca CONCEITO e avança; fim parcial → AGUARDANDO_RETESTE com HP 50", () => {
		const sim = new SimuladorKF();
		sim.tutor.diagnostico = [true, true];
		ateN1(sim);
		preExecucao(sim, A, 2);
		sim.resolverBateria(A, () => "certo");
		preExecucao(sim, A, 3, "ok\nok\nok");
		sim.resolverBateria(A, () => "certo");
		assert.equal(sim.estado(A).feynmanPerguntas.length, 3);
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 2, resposta: "causal" }, A);
		assert.equal(sim.pendentes("avaliarFeynman").length, 0, "perguntas em ordem");
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 1, resposta: "sem porquê" }, A);
		sim.processar();
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 1, resposta: "sem porquê" }, A);
		sim.processar();
		let e = sim.estado(A);
		assert.equal(e.feynmanPerguntas[0].respostaModeloExibida, true);
		assert.equal(e.feynmanPerguntas[0].respostaModelo, "Modelo F1");
		assert.equal(e.conceito, "Reteste");
		assert.ok(e.retesteMotivos.includes("CONCEITO"));
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 2, resposta: "causal" }, A);
		sim.processar();
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 3, resposta: "causal" }, A);
		sim.processar();
		e = sim.estado(A);
		assert.equal(e.faseAtual, "AGUARDANDO_RETESTE");
		assert.equal(e.dominioAtual, 0, "Domínio nunca sobe sem os dois pilares OK");
		assert.equal(sim.hp[A], 50);
		assert.ok(sim.recompensasAplicadasIds.includes(`${e.sessionId}:HP_50:ciclo_0`));
		assert.equal(sim.moduloProgress[MOD].blocosConcluidosDesdeUltimoGate, 0);
	});

	it("recuperação natural por pilares (cliques explícitos) até CONCLUIDO sem duplicar XP_SLOT", () => {
		const sim = new SimuladorKF();
		sim.tutor.diagnostico = [true, true];
		ateN1(sim);
		preExecucao(sim, A, 2);
		sim.resolverBateria(A, () => "certo");
		preExecucao(sim, A, 3, "ok\nok\nok");
		sim.resolverBateria(A, apenasDuasComDica);
		sim.resolverBateria(A, apenasDuasComDica);
		let e = sim.estado(A);
		assert.equal(e.faseAtual, "AGUARDANDO_RETESTE");
		assert.deepEqual([e.mecanica, e.conceito], ["Reteste", "Pendente"]);
		const xpAntes = sim.xp;
		// Nunca inicia sozinho: nenhuma chamada pendente até o clique.
		assert.equal(sim.pendentes().length, 0);
		sim.despachar({ tipo: "INICIAR_RECUPERACAO", candidatasIntercalacao: [] }, A);
		sim.processar();
		e = sim.estado(A);
		assert.equal(e.ciclosRecuperacao, 1);
		assert.equal(e.faseAtual, "N3");
		assert.equal(e.bateriasExecutadas.N3, 1, "N3 zerado e 1ª bateria da recuperação");
		assert.equal(e.preExecucao.n3?.aprovada, true, "preExecucao.n3 não é resetado");
		sim.resolverBateria(A, () => "certo");
		assert.equal(sim.xp, xpAntes + 20, "só os slots 0 e 1 (nunca pontuados) rendem XP; 2..4 já premiados não duplicam");
		e = sim.estado(A);
		assert.equal(e.faseAtual, "FEYNMAN", "conceito Pendente → Feynman no mesmo clique");
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 1, resposta: "vago" }, A);
		sim.processar();
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 1, resposta: "vago" }, A);
		sim.processar();
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 2, resposta: "causal" }, A);
		sim.processar();
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 3, resposta: "causal" }, A);
		sim.processar();
		e = sim.estado(A);
		assert.equal(e.faseAtual, "AGUARDANDO_RETESTE");
		assert.deepEqual([e.mecanica, e.conceito], ["OK", "Reteste"]);
		assert.equal(sim.hp[A], 50);
		sim.despachar({ tipo: "INICIAR_RECUPERACAO", candidatasIntercalacao: [] }, A);
		assert.equal(sim.pendentes("gerarVariacaoFeynman").length, 1, "variação só da pergunta não aprovada");
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 1, resposta: "causal" }, A);
		assert.equal(sim.pendentes("avaliarFeynman").length, 0, "aguarda a variação");
		sim.processar();
		e = sim.estado(A);
		assert.equal(e.feynmanPerguntas[0].pergunta, "Variação 1");
		assert.equal(e.feynmanPerguntas[0].tentativas, 0);
		assert.equal(e.feynmanPerguntas[0].respostaModeloExibida, false);
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 1, resposta: "causal" }, A);
		sim.processar();
		e = sim.estado(A);
		assert.equal(e.faseAtual, "CONCLUIDO");
		assert.equal(e.ciclosRecuperacao, 2);
		assert.equal(sim.xp, xpAntes + 20 + 30, "XP_BONUS sem duplicar XP_SLOT");
		assert.equal(sim.hp[A], 100);
		assert.equal(sim.frontmatter.get(A)?.srpg_dominio, 1);
	});

	it("ambos os pilares em Reteste: mecânica primeiro; ao aprovar, NOVO clique para o pilar Feynman", () => {
		const sim = new SimuladorKF();
		sim.tutor.diagnostico = [true, true];
		ateN1(sim);
		preExecucao(sim, A, 2);
		sim.resolverBateria(A, () => "certo");
		preExecucao(sim, A, 3, "ok\nok\nok");
		sim.resolverBateria(A, apenasDuasComDica);
		sim.resolverBateria(A, apenasDuasComDica);
		// Estado persistido com os dois pilares em Reteste (ex.: sessão migrada/restaurada).
		const persistido: KumonFeynmanSaveState = {
			...sim.estado(A),
			conceito: "Reteste",
			feynmanPerguntas: [
				{ indice: 1, pergunta: "P1", tentativas: 2, aprovado: false, respostaModeloExibida: true, feedbackAtual: "" },
				{ indice: 2, pergunta: "P2", tentativas: 1, aprovado: true, respostaModeloExibida: false, feedbackAtual: "" },
				{ indice: 3, pergunta: "P3", tentativas: 1, aprovado: true, respostaModeloExibida: false, feedbackAtual: "" },
			],
		};
		sim.kumonFeynman[A] = persistido;
		sim.despachar({ tipo: "INICIAR_RECUPERACAO", candidatasIntercalacao: [] }, A);
		assert.equal(sim.estado(A).faseAtual, "N3");
		assert.equal(sim.pendentes("gerarVariacaoFeynman").length, 0);
		sim.resolverBateria(A, () => "certo");
		let e = sim.estado(A);
		assert.equal(e.faseAtual, "AGUARDANDO_RETESTE", "nunca inicia o 2º pilar automaticamente");
		assert.deepEqual([e.mecanica, e.conceito], ["OK", "Reteste"]);
		assert.ok(sim.recompensasAplicadasIds.includes(`${e.sessionId}:HP_50:ciclo_1`));
		sim.despachar({ tipo: "INICIAR_RECUPERACAO", candidatasIntercalacao: [] }, A);
		sim.processar();
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 1, resposta: "causal" }, A);
		sim.processar();
		e = sim.estado(A);
		assert.equal(e.faseAtual, "CONCLUIDO");
		assert.equal(e.ciclosRecuperacao, 2);
	});

	it("Domínio 5: DOMINIO registrado direto (sem escrita externa); guarda anti-duplicação usa aplicadas + outbox", () => {
		const sim = new SimuladorKF();
		sim.iniciar(A, MOD, { dominioFrontmatter: 5 });
		sim.processar();
		sim.despachar({ tipo: "SUBMETER_DIAGNOSTICO", respostas: ["a", "b"] }, A);
		sim.processar();
		sim.despachar({ tipo: "SUBMETER_MICROCHECK_PONTE", indiceEscolhido: 0 }, A);
		sim.despachar({ tipo: "CONCLUIR_PONTE", candidatasIntercalacao: [] }, A);
		sim.resolverBateria(A, () => "certo");
		preExecucao(sim, A, 2);
		sim.resolverBateria(A, () => "certo");
		preExecucao(sim, A, 3, "ok\nok\nok");
		sim.resolverBateria(A, () => "certo");
		for (const indice of [1, 2] as const) {
			sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice, resposta: "causal" }, A);
			sim.processar();
		}
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice: 3, resposta: "causal" }, A);
		const efeito = sim.pendentes("avaliarFeynman")[0];
		const res = sim.despachar(sim.respostaPara(efeito));
		const sid = sim.estado(A).sessionId;
		assert.ok(res.nextRecompensasAplicadasIds.includes(`${sid}:DOMINIO`));
		assert.ok(!sim.outbox.some((e) => e.tipo === "APLICAR_RECOMPENSA" && e.payload.campo === "srpg_dominio"));
		assert.equal(sim.estado(A).dominioAtual, 5);
	});
});
