// Precedência de metadados (SPEC §0) e regras por pasta NÃO-destrutivas (SPEC §4.2).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	camposFaltantesPorRegra,
	ehUrlHttp,
	montarPromptNotebook,
	nomeBase,
	nomeMateriaValido,
	normalizarDificuldade,
	normalizarPrerequisitos,
	regraDaPasta,
	resolverDificuldade,
	resolverMateria,
	resolverNomeMateria,
	resolverNota,
	resolverNotebook,
	valorVazio,
} from "./notas";
import type { RegraPasta } from "./types";

const REGRA: RegraPasta = {
	pasta: "Calculo",
	materia: "calculo",
	dificuldadePadrao: "dificil",
	notebookUrl: "https://notebooklm.google.com/notebook/regra",
};

describe("Precedência — Matéria: frontmatter > regrasPasta > erro", () => {
	it("frontmatter vence a regra", () => {
		assert.deepEqual(resolverMateria({ materia: "fisica" }, REGRA), { materia: "fisica", origem: "frontmatter" });
	});
	it("sem frontmatter, a regra de pasta fornece a matéria", () => {
		assert.deepEqual(resolverMateria({}, REGRA), { materia: "calculo", origem: "pasta" });
		assert.deepEqual(resolverMateria({ materia: "" }, REGRA), { materia: "calculo", origem: "pasta" });
		assert.deepEqual(resolverMateria({ materia: null }, REGRA), { materia: "calculo", origem: "pasta" });
	});
	it("nem frontmatter nem pasta ⇒ null (o motor exibe o Notice de cadastro)", () => {
		assert.deepEqual(resolverMateria({}, null), { materia: null, origem: null });
		assert.deepEqual(resolverMateria({ materia: "   " }, { ...REGRA, materia: "" }), { materia: null, origem: null });
	});
	it("nomes reservados nunca viram matéria (proteção contra __proto__)", () => {
		assert.equal(nomeMateriaValido("__proto__"), false);
		assert.equal(nomeMateriaValido("constructor"), false);
		assert.deepEqual(resolverMateria({ materia: "__proto__" }, null), { materia: null, origem: null });
	});
});

describe("Precedência — Dificuldade: sessão > frontmatter > pasta > 'media'", () => {
	it("sessão vence tudo", () => {
		const avisos: string[] = [];
		assert.equal(resolverDificuldade({ dificuldade: "facil" }, REGRA, "dificil", avisos).dificuldade, "dificil");
		assert.equal(resolverDificuldade({ dificuldade: "facil" }, REGRA, "dificil", avisos).origem, "sessao");
	});
	it("frontmatter > pasta > media", () => {
		const avisos: string[] = [];
		assert.deepEqual(resolverDificuldade({ dificuldade: "facil" }, REGRA, null, avisos), { dificuldade: "facil", origem: "frontmatter" });
		assert.deepEqual(resolverDificuldade({}, REGRA, null, avisos), { dificuldade: "dificil", origem: "pasta" });
		assert.deepEqual(resolverDificuldade({}, null, null, avisos), { dificuldade: "media", origem: "padrao" });
		assert.deepEqual(resolverDificuldade({ dificuldade: "" }, null, undefined, avisos), { dificuldade: "media", origem: "padrao" });
		assert.equal(avisos.length, 0);
	});
	it("valor inválido no frontmatter sofre clamp para 'media' COM aviso (não cai para a pasta)", () => {
		const avisos: string[] = [];
		const r = resolverDificuldade({ dificuldade: "impossivel" }, REGRA, null, avisos);
		assert.equal(r.dificuldade, "media");
		assert.equal(avisos.length, 1);
		assert.match(avisos[0], /impossivel/);
	});
	it("aceita caixa/acentos (Fácil, MÉDIA, difícil)", () => {
		assert.equal(normalizarDificuldade("Fácil"), "facil");
		assert.equal(normalizarDificuldade("MÉDIA"), "media");
		assert.equal(normalizarDificuldade(" difícil "), "dificil");
		assert.equal(normalizarDificuldade("hard"), null);
		assert.equal(normalizarDificuldade(3), null);
	});
});

describe("Precedência — Notebook: frontmatter > pasta > nenhum", () => {
	it("resolve na ordem correta", () => {
		assert.equal(resolverNotebook({ notebook_url: "https://nb/nota" }, REGRA), "https://nb/nota");
		assert.equal(resolverNotebook({ notebook_url: "" }, REGRA), REGRA.notebookUrl);
		assert.equal(resolverNotebook({}, REGRA), REGRA.notebookUrl);
		assert.equal(resolverNotebook({}, { ...REGRA, notebookUrl: "" }), null);
		assert.equal(resolverNotebook({}, null), null);
	});
});

describe("regraDaPasta — pasta mais específica, sem falso positivo por prefixo", () => {
	const regras: RegraPasta[] = [
		{ pasta: "Calculo", materia: "calculo", dificuldadePadrao: "media", notebookUrl: "" },
		{ pasta: "Calculo/Avancado", materia: "calculo-avancado", dificuldadePadrao: "dificil", notebookUrl: "" },
		{ pasta: "/Fisica/", materia: "fisica", dificuldadePadrao: "facil", notebookUrl: "" },
	];
	it("escolhe a regra mais específica", () => {
		assert.equal(regraDaPasta("Calculo/Limites.md", regras)?.materia, "calculo");
		assert.equal(regraDaPasta("Calculo/Avancado/Series.md", regras)?.materia, "calculo-avancado");
		assert.equal(regraDaPasta("Calculo/Avancado/Sub/Fundo.md", regras)?.materia, "calculo-avancado");
	});
	it("não casa por prefixo de nome nem na raiz; normaliza barras", () => {
		assert.equal(regraDaPasta("Calculo2/Algo.md", regras), null);
		assert.equal(regraDaPasta("CalculoSolto.md", regras), null);
		assert.equal(regraDaPasta("Calculo.md", regras), null);
		assert.equal(regraDaPasta("Fisica/Cinematica.md", regras)?.materia, "fisica");
		assert.equal(regraDaPasta("\\Fisica\\Cinematica.md", regras)?.materia, "fisica");
	});
	it("ignora regras com pasta vazia ou com '..'", () => {
		const ruins: RegraPasta[] = [
			{ pasta: "", materia: "x", dificuldadePadrao: "media", notebookUrl: "" },
			{ pasta: "../fora", materia: "y", dificuldadePadrao: "media", notebookUrl: "" },
		];
		assert.equal(regraDaPasta("qualquer/nota.md", ruins), null);
	});
});

describe("camposFaltantesPorRegra — NÃO-destrutivo (SPEC §4.2)", () => {
	const HOJE = "2026-12-01";

	it("preenche apenas o que está ausente, null ou vazio", () => {
		assert.deepEqual(camposFaltantesPorRegra({}, REGRA, HOJE), {
			materia: "calculo",
			dificuldade: "dificil",
			notebook_url: REGRA.notebookUrl,
			ultima_revisao: HOJE,
		});
		assert.deepEqual(camposFaltantesPorRegra({ materia: null, dificuldade: "", notebook_url: undefined, ultima_revisao: null }, REGRA, HOJE), {
			materia: "calculo",
			dificuldade: "dificil",
			notebook_url: REGRA.notebookUrl,
			ultima_revisao: HOJE,
		});
	});

	it("nunca sobrescreve valores já configurados pelo usuário", () => {
		const fm = {
			materia: "fisica",
			dificuldade: "facil",
			notebook_url: "https://meu/caderno",
			ultima_revisao: "2026-01-15",
		};
		assert.deepEqual(camposFaltantesPorRegra(fm, REGRA, HOJE), {});
	});

	it("preserva até uma ultima_revisao inválida (HP trata como legada); só preenche o que falta", () => {
		const r = camposFaltantesPorRegra({ materia: "fisica", ultima_revisao: "data-quebrada" }, REGRA, HOJE);
		assert.deepEqual(r, { dificuldade: "dificil", notebook_url: REGRA.notebookUrl });
	});

	it("não grava notebook_url vazio quando a regra não tem URL", () => {
		const r = camposFaltantesPorRegra({}, { ...REGRA, notebookUrl: "" }, HOJE);
		assert.equal("notebook_url" in r, false);
	});

	it("valorVazio: undefined, null, '' e só-espaços", () => {
		for (const v of [undefined, null, "", "   "]) assert.equal(valorVazio(v), true);
		for (const v of [0, false, "x", [], {}]) assert.equal(valorVazio(v), false);
	});
});

describe("resolverNota", () => {
	const HOJE = "2026-12-10";

	it("consolida metadados, HP e títulos", () => {
		const nota = resolverNota(
			"Calculo/Integrais Definidas.md",
			{ materia: "calculo", topico: "Integrais", nivel_dominio: 2, ultima_revisao: "2026-12-07", prerequisitos: ["Calculo/Limites"] },
			[REGRA],
			HOJE,
		);
		assert.equal(nota.titulo, "Integrais Definidas");
		assert.equal(nota.materia, "calculo");
		assert.equal(nota.origemMateria, "frontmatter");
		assert.equal(nota.nivelDominio, 2);
		assert.equal(nota.hp, 57);
		assert.equal(nota.dificuldade, "dificil"); // da pasta
		assert.deepEqual(nota.prerequisitos, ["Calculo/Limites.md"]);
		assert.equal(nota.notebookUrl, REGRA.notebookUrl);
		assert.deepEqual(nota.avisos, []);
	});

	it("nivel_dominio fora da faixa sofre clamp com aviso", () => {
		const alto = resolverNota("a.md", { materia: "x", nivel_dominio: 9 }, [], HOJE);
		assert.equal(alto.nivelDominio, 5);
		assert.equal(alto.avisos.length, 1);
		const negativo = resolverNota("a.md", { materia: "x", nivel_dominio: -2 }, [], HOJE);
		assert.equal(negativo.nivelDominio, 0);
		assert.equal(negativo.avisos.length, 1);
		const ausente = resolverNota("a.md", { materia: "x" }, [], HOJE);
		assert.equal(ausente.nivelDominio, 0);
		assert.equal(ausente.avisos.length, 0);
	});

	it("sem ultima_revisao ⇒ HP 100 (nota legada)", () => {
		assert.equal(resolverNota("a.md", { materia: "x", nivel_dominio: 3 }, [], HOJE).hp, 100);
	});

	it("matéria apenas pela pasta é marcada como origem 'pasta'", () => {
		const nota = resolverNota("Calculo/x.md", {}, [REGRA], HOJE);
		assert.equal(nota.materia, "calculo");
		assert.equal(nota.origemMateria, "pasta");
	});
});

describe("Utilitários de nota", () => {
	it("normalizarPrerequisitos aceita caminho, wikilink e duplicatas", () => {
		assert.deepEqual(normalizarPrerequisitos(["Calculo/Limites.md", "[[Calculo/Derivadas|Derivadas]]", "Calculo/Limites", " ", 42, null]), [
			"Calculo/Limites.md",
			"Calculo/Derivadas.md",
		]);
		assert.deepEqual(normalizarPrerequisitos("A/b.md"), ["A/b.md"]);
		assert.deepEqual(normalizarPrerequisitos(undefined), []);
		assert.deepEqual(normalizarPrerequisitos({}), []);
	});

	it("resolverNomeMateria reaproveita matéria existente ignorando caixa/acentos", () => {
		assert.equal(resolverNomeMateria("Cálculo", ["calculo", "fisica"]), "calculo");
		assert.equal(resolverNomeMateria("  FISICA  ", ["calculo", "fisica"]), "fisica");
		assert.equal(resolverNomeMateria("Química Orgânica", ["calculo"]), "Química Orgânica");
	});

	it("ehUrlHttp bloqueia esquemas perigosos", () => {
		assert.equal(ehUrlHttp("https://notebooklm.google.com/notebook/abc"), true);
		assert.equal(ehUrlHttp("http://localhost:3000"), true);
		for (const ruim of ["javascript:alert(1)", "file:///etc/passwd", "ftp://x", "notebooklm.google.com", "", "https://a b", null]) {
			assert.equal(ehUrlHttp(ruim), false, String(ruim));
		}
	});

	it("nomeBase remove pasta e extensão", () => {
		assert.equal(nomeBase("Calculo/Sub/Integrais.md"), "Integrais");
		assert.equal(nomeBase("Solta.md"), "Solta");
	});

	it("montarPromptNotebook inclui título, matéria e conteúdo delimitado", () => {
		const prompt = montarPromptNotebook("Integrais", "calculo", "Conteúdo da nota");
		assert.match(prompt, /Tópico \(título da nota\): Integrais/);
		assert.match(prompt, /Matéria: calculo/);
		assert.match(prompt, /<<<INICIO_DA_NOTA>>>\nConteúdo da nota\n<<<FIM_DA_NOTA>>>/);
	});
});
