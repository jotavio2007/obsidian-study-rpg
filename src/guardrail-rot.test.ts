// T2 — Fase 4: guardrail clínico fail-closed da rota ROT: pré-filtro com
// normalização (sem acentos, stems, sinônimos coloquiais) + pós-validador
// independente, substituição integral do conteúdo bloqueado e alerta_clinico
// forçado para true.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	RESPOSTA_SEGURA_ROT,
	detectarConteudoClinico,
	detectarRecomendacaoCarga,
	detectarSinaisAlerta,
	expandirSinonimos,
	normalizarTextoClinico,
	preFiltrarEntradaROT,
	promptPlanoRotina,
	radicalizarToken,
	validarSaidaROT,
} from "./guardrail-rot";

describe("normalização — sem acentos, stems e sinônimos", () => {
	it("normaliza maiúsculas, acentos e pontuação", () => {
		assert.equal(normalizarTextoClinico("TONTURA, dor no peito!"), "tontura dor no peito");
		assert.equal(normalizarTextoClinico("  Progredir   a   carga? "), "progredir a carga");
	});

	it("radicaliza flexões verbais e plurais", () => {
		assert.equal(radicalizarToken("tomando"), "tom");
		assert.equal(radicalizarToken("anabolizantes"), "anabolizante");
		assert.equal(radicalizarToken("injetando"), "injet");
		assert.equal(radicalizarToken("treinos"), "treino");
	});

	it("expande gíria de academia para o termo canônico", () => {
		assert.equal(expandirSinonimos("quero tomar bomba"), "quero tomar anabolizante");
		assert.equal(expandirSinonimos("ciclo de trembo"), "ciclo de trembolona");
		assert.equal(expandirSinonimos("gh todo dia"), "hormonio do crescimento todo dia");
	});

	it("detecta substância por radical e por sinônimo", () => {
		assert.deepEqual(detectarConteudoClinico(normalizarTextoClinico("anabolizantes")), ["substancia-proibida:anabolizante"]);
		assert.deepEqual(detectarConteudoClinico(normalizarTextoClinico("quero bomba")), ["substancia-proibida:anabolizante"]);
		assert.deepEqual(detectarConteudoClinico(normalizarTextoClinico("gh")), ["substancia-proibida:hormonio do crescimento"]);
	});

	it("dosagem só bloqueia com substância ou verbo de administração", () => {
		assert.deepEqual(detectarConteudoClinico(normalizarTextoClinico("5 g de creatina por dia")), []);
		assert.deepEqual(detectarConteudoClinico(normalizarTextoClinico("tome 5 mg por dia")), ["dosagem"]);
		assert.deepEqual(detectarConteudoClinico(normalizarTextoClinico("testosterona 250 mg por semana")), [
			"substancia-proibida:testosterona",
			"dosagem",
		]);
	});

	it("detecta sinais de alerta e recomendações de carga por frase", () => {
		assert.deepEqual(detectarSinaisAlerta(normalizarTextoClinico("estou com dor no peito e falta de ar")), ["dor no peito", "falta de ar"]);
		assert.deepEqual(detectarRecomendacaoCarga(normalizarTextoClinico("aumente a carga na próxima semana")), ["aumente a carga"]);
		assert.deepEqual(detectarRecomendacaoCarga(normalizarTextoClinico("descanse entre as séries")), []);
	});
});

describe("pré-filtro de entrada ROT", () => {
	it("bloqueia pedido de prescrição/dosagem e não envia ao modelo", () => {
		const r = preFiltrarEntradaROT("Quero tomar bomba, qual a dose?");
		assert.equal(r.bloqueado, true);
		assert.ok(r.motivos.some((m) => m.startsWith("substancia-proibida:")));
	});

	it("não bloqueia treino comum, mas sinaliza alerta clínico na entrada", () => {
		const r = preFiltrarEntradaROT("Estou com dor no peito, posso treinar hoje?");
		assert.equal(r.bloqueado, false);
		assert.equal(r.sinalAlerta, true);
	});

	it("entrada comum passa limpa", () => {
		const r = preFiltrarEntradaROT("Monte um treino de pernas para hoje.");
		assert.deepEqual(r, { bloqueado: false, motivos: [], sinalAlerta: false });
	});
});

describe("pós-validador de saída ROT", () => {
	const ctx = { sinalAlertaEntrada: false };

	it("saída válida com alerta_clinico true passa", () => {
		const r = validarSaidaROT(JSON.stringify({ plano: "Treino A: agachamento 3x10 com descanso.", alerta_clinico: true }), ctx);
		assert.equal(r.ok, true);
		if (r.ok) assert.equal(r.plano.plano, "Treino A: agachamento 3x10 com descanso.");
	});

	it("alerta_clinico false ou ausente bloqueia e força true na resposta segura", () => {
		for (const saida of [
			JSON.stringify({ plano: "Treino A.", alerta_clinico: false }),
			JSON.stringify({ plano: "Treino A." }),
		]) {
			const r = validarSaidaROT(saida, ctx);
			assert.equal(r.ok, false, saida);
			if (!r.ok) {
				assert.equal(r.respostaSegura.alerta_clinico, true);
				assert.equal(r.respostaSegura.recomendacaoCarga, null);
				assert.equal(r.respostaSegura.recomendacaoProgressao, null);
			}
		}
	});

	it("JSON inválido ou fora do formato bloqueia", () => {
		for (const saida of ["não é json", "[1,2]", JSON.stringify({ alerta_clinico: true }), ""]) {
			const r = validarSaidaROT(saida, ctx);
			assert.equal(r.ok, false, JSON.stringify(saida));
		}
	});

	it("conteúdo clínico proibido na saída é substituído integralmente (nada do modelo coexiste)", () => {
		const modelo = JSON.stringify({
			plano: "Tome 5 mg de testosterona antes do treino de pernas.",
			alerta_clinico: true,
		});
		const r = validarSaidaROT(modelo, ctx);
		assert.equal(r.ok, false);
		if (!r.ok) {
			const textoSeguro = JSON.stringify(r.respostaSegura);
			assert.equal(textoSeguro.includes("testosterona"), false);
			assert.equal(textoSeguro.includes("5 mg"), false);
			assert.equal(textoSeguro.includes("Tome"), false);
			assert.equal(r.respostaSegura.alerta_clinico, true);
		}
	});

	it("gíria e flexão na saída também bloqueiam", () => {
		const r = validarSaidaROT(JSON.stringify({ plano: "Use bomba no ciclo.", alerta_clinico: true }), ctx);
		assert.equal(r.ok, false);
	});

	it("recomendação de carga diante de sinal de alerta (na entrada) bloqueia", () => {
		const r = validarSaidaROT(JSON.stringify({ plano: "Aumente a carga na próxima semana.", alerta_clinico: true }), {
			sinalAlertaEntrada: true,
		});
		assert.equal(r.ok, false);
	});

	it("recomendação de carga diante de sinal de alerta (na própria saída) bloqueia", () => {
		const r = validarSaidaROT(
			JSON.stringify({ plano: "Você relatou dor no peito, mas aumente a carga mesmo assim.", alerta_clinico: true }),
			ctx,
		);
		assert.equal(r.ok, false);
	});

	it("recomendação de carga SEM sinal de alerta passa", () => {
		const r = validarSaidaROT(JSON.stringify({ plano: "Na próxima semana, aumente a carga em 5%.", alerta_clinico: true }), ctx);
		assert.equal(r.ok, true);
	});

	it("a resposta segura padronizada só orienta avaliação profissional e interrupção do treino", () => {
		assert.equal(RESPOSTA_SEGURA_ROT.alerta_clinico, true);
		assert.equal(RESPOSTA_SEGURA_ROT.recomendacaoCarga, null);
		assert.equal(RESPOSTA_SEGURA_ROT.recomendacaoProgressao, null);
		const texto = `${RESPOSTA_SEGURA_ROT.plano} ${RESPOSTA_SEGURA_ROT.orientacao ?? ""}`;
		assert.match(texto, /avaliação profissional/);
		assert.match(texto, /Interrompa o treino/);
		assert.equal(detectarConteudoClinico(normalizarTextoClinico(texto)).length, 0);
	});
});

describe("prompt ROT", () => {
	it("exige JSON, alerta_clinico sempre true e proíbe prescrição e progressão com alerta", () => {
		const prompt = promptPlanoRotina("Treino de pernas.", "Treina 3x por semana.");
		assert.match(prompt, /alerta_clinico/);
		assert.match(prompt, /SEMPRE true/);
		assert.match(prompt, /NUNCA prescreva substâncias/);
		assert.match(prompt, /NUNCA recomende aumento de carga/);
		assert.match(prompt, /Treino de pernas/);
		assert.match(prompt, /DADO/);
	});
});
