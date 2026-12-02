import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { faixaHp, formatarNota, mensagemSessao, resumoNivel, textoStreak } from "./apresentacao";
import type { SessaoConcluida } from "./engine";

function sessao(sobrescrever: Partial<SessaoConcluida> = {}): SessaoConcluida {
	return {
		ok: true,
		sessionId: "s",
		tipo: "sessao",
		materia: "calculo",
		xpGanho: 94,
		bonusPromocao: 0,
		xpTotal: 94,
		nivelDominioAntes: 1,
		nivelDominioDepois: 1,
		nivelGeralAntes: 1,
		nivelGeralDepois: 1,
		streakDias: 1,
		escudosGanhos: 0,
		missoesNovas: [],
		notasPromovidas: [],
		...sobrescrever,
	};
}

describe("faixaHp", () => {
	it("verde ≥ 60, amarelo ≥ 30, vermelho abaixo", () => {
		assert.deepEqual([100, 60, 59, 30, 29, 0].map(faixaHp), ["alto", "alto", "medio", "medio", "baixo", "baixo"]);
	});
});

describe("resumoNivel", () => {
	it("mostra o progresso dentro do nível", () => {
		assert.deepEqual(resumoNivel(0), { nivel: 1, xpTotal: 0, xpNoNivel: 0, xpDoNivel: 100, percentual: 0 });
		assert.deepEqual(resumoNivel(250), { nivel: 2, xpTotal: 250, xpNoNivel: 150, xpDoNivel: 300, percentual: 50 });
		assert.equal(resumoNivel(400).nivel, 3);
	});
	it("é robusto a NaN/negativos", () => {
		assert.equal(resumoNivel(Number.NaN).xpTotal, 0);
		assert.equal(resumoNivel(-10).nivel, 1);
	});
});

describe("mensagemSessao — toast com +X XP", () => {
	it("mensagem mínima", () => {
		assert.equal(mensagemSessao(sessao()), "+94 XP");
	});
	it("inclui nível, domínio, missões e escudos quando ocorrem", () => {
		const texto = mensagemSessao(
			sessao({ nivelGeralDepois: 2, nivelDominioDepois: 2, missoesNovas: ["pratica", "avanco"], escudosGanhos: 1 }),
		);
		assert.equal(texto, "+94 XP · 🎉 Nível 2! · Domínio 1→2 · Missão: Prática, Avanço ✅ · 🛡️ +1");
	});
	it("prova aprovada mostra o resultado, o bônus de promoção e as notas promovidas", () => {
		const texto = mensagemSessao(
			sessao({ xpTotal: 288, xpGanho: 188, bonusPromocao: 100, notasPromovidas: ["a.md", "b.md", "c.md"], prova: { aprovado: true, acertos: 3, total: 4 } }),
		);
		assert.match(texto, /^✅ Aprovado 3\/4 · \+288 XP \(inclui \+100 de promoção\)/);
		assert.match(texto, /3 notas promovidas/);
	});
	it("prova reprovada mostra o resultado e só o XP de consolação", () => {
		const texto = mensagemSessao(sessao({ xpTotal: 94, xpGanho: 94, prova: { aprovado: false, acertos: 2, total: 4 } }));
		assert.equal(texto, "❌ Reprovado 2/4 · +94 XP");
	});
});

describe("textos", () => {
	it("streak no singular/plural e nota Feynman", () => {
		assert.equal(textoStreak(1), "1 dia");
		assert.equal(textoStreak(7), "7 dias");
		assert.equal(formatarNota(7), "7");
		assert.equal(formatarNota(7.46), "7.5");
		assert.equal(formatarNota(0), "0");
	});
});
