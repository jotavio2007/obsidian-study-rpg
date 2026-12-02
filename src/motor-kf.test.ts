// Motor Kumon-Feynman (DELTA_SPEC §2–§3, §6.2): testes PUROS do `dispatch` — sem Obsidian, sem IA, sem relógio.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeProficiencyDistribution, dispatch, fnv1a32, hashQuestao, normalizarEnunciado, planejarIntercalacao, detectarModoDenso } from "./engine";
import { SimuladorKF, geradorIds, verificarInvariantesKF } from "./test-helpers";
import type { EngineAction, ItemBateria, KumonFeynmanSaveState, PendingEffect } from "./types";

const A = "Física/A.md";
const B = "Física/B.md";
const C = "Física/C.md";
const MOD = "Física::Mecânica";

function congelar<T>(valor: T): T {
	if (valor && typeof valor === "object") {
		Object.freeze(valor);
		for (const filho of Object.values(valor as Record<string, unknown>)) congelar(filho);
	}
	return valor;
}

/** Diagnóstico → Ponte → N1 com bateria gerada. */
function ateN1(sim: SimuladorKF, nota = A, materia = MOD): void {
	sim.iniciar(nota, materia);
	sim.processar();
	sim.despachar({ tipo: "SUBMETER_DIAGNOSTICO", respostas: ["r1", "r2"] }, nota);
	sim.processar();
	sim.despachar({ tipo: "SUBMETER_MICROCHECK_PONTE", indiceEscolhido: sim.tutor.microCheckCorreto }, nota);
	sim.despachar({ tipo: "CONCLUIR_PONTE", candidatasIntercalacao: [] }, nota);
	sim.processar();
}

function preExecucao(sim: SimuladorKF, nota: string, nivel: 2 | 3, texto = "ok regra e condição"): void {
	sim.despachar({ tipo: "SUBMETER_PRE_EXECUCAO", nivel, texto }, nota);
	sim.processar();
}

function feynmanTudo(sim: SimuladorKF, nota: string, resposta = "explicação causal"): void {
	for (const indice of [1, 2, 3] as const) {
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice, resposta }, nota);
		sim.processar();
	}
}

/** Caminho feliz completo até CONCLUIDO. */
function concluirNota(sim: SimuladorKF, nota = A, materia = MOD): void {
	ateN1(sim, nota, materia);
	sim.resolverBateria(nota, () => "certo");
	preExecucao(sim, nota, 2);
	sim.resolverBateria(nota, () => "certo");
	preExecucao(sim, nota, 3, "ok pede\nok princípio\nok hipóteses");
	sim.resolverBateria(nota, () => "certo");
	feynmanTudo(sim, nota);
}

const apenasDuasComDica = (slot: number, item: ItemBateria): string => (slot < 2 && item.tentativas === 0 ? "DICA" : "certo");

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
