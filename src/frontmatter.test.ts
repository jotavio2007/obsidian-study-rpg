import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	contarCaracteresUteis,
	extrairFrontMatter,
	montarNota,
	parseYamlSimples,
	removerFrontMatter,
	separarFrontMatter,
	serializarFrontMatter,
} from "./frontmatter";

describe("separarFrontMatter / removerFrontMatter", () => {
	it("separa o bloco YAML do corpo", () => {
		const r = separarFrontMatter("---\nmateria: calculo\nnivel_dominio: 2\n---\n# Título\nTexto\n");
		assert.equal(r.yaml, "materia: calculo\nnivel_dominio: 2");
		assert.equal(r.corpo, "# Título\nTexto\n");
	});

	it("nota sem frontmatter: yaml nulo e corpo intacto", () => {
		const r = separarFrontMatter("# Só corpo\n---\nnão é frontmatter\n---\n");
		assert.equal(r.yaml, null);
		assert.equal(r.corpo, "# Só corpo\n---\nnão é frontmatter\n---\n");
	});

	it("bloco vazio, CRLF e BOM", () => {
		assert.equal(separarFrontMatter("---\n---\ncorpo").corpo, "corpo");
		assert.equal(separarFrontMatter("---\n---\ncorpo").yaml, "");
		assert.equal(removerFrontMatter("---\r\nmateria: x\r\n---\r\nCorpo CRLF"), "Corpo CRLF");
		assert.equal(removerFrontMatter("\uFEFF---\nmateria: x\n---\nCom BOM"), "Com BOM");
	});

	it("sem cerca de fechamento: não remove nada", () => {
		const texto = "---\nmateria: x\n# esqueci de fechar\n";
		assert.equal(removerFrontMatter(texto), texto);
	});

	it("'---' no meio de uma linha do YAML não fecha o bloco; '---' no corpo não afeta", () => {
		const r = separarFrontMatter("---\ntitulo: a---b\n---\nlinha\n---\ncontinua\n");
		assert.equal(r.yaml, "titulo: a---b");
		assert.equal(r.corpo, "linha\n---\ncontinua\n");
	});
});

describe("contarCaracteresUteis (guarda de 200 caracteres da Prova de Proficiência)", () => {
	it("ignora o frontmatter e colapsa espaços/linhas em branco excedentes", () => {
		const texto = "---\nmateria: calculo\n---\n\n\n   Olá     mundo   \n\n\n  de   novo  \n";
		assert.equal(contarCaracteresUteis(texto), "Olá mundo de novo".length);
	});

	it("só espaços/frontmatter ⇒ 0", () => {
		assert.equal(contarCaracteresUteis("---\nmateria: x\n---\n   \n\n  "), 0);
		assert.equal(contarCaracteresUteis(""), 0);
	});

	it("espaços não inflam a contagem (199 úteis + muito espaço continua < 200)", () => {
		const texto = `${"a".repeat(100)}${" ".repeat(500)}${"b".repeat(99)}`;
		assert.equal(contarCaracteresUteis(texto), 100 + 1 + 99);
	});
});

describe("parseYamlSimples / serializarFrontMatter (round-trip do subconjunto plano)", () => {
	it("lê escalares, null, listas em fluxo e em bloco", () => {
		const fm = parseYamlSimples(
			[
				"materia: calculo",
				'topico: "Integrais: definidas"',
				"nivel_dominio: 2",
				"ultima_revisao: 2026-12-01",
				"ultima_avaliacao_decaimento: null",
				"ultima_sessao_id:",
				"prerequisitos: [\"Calculo/Limites.md\", 'Calculo/Derivadas.md']",
				'notebook_url: ""',
				"tags:",
				"  - a",
				"  - b",
				"ativo: true",
			].join("\n"),
		);
		assert.deepEqual(fm, {
			materia: "calculo",
			topico: "Integrais: definidas",
			nivel_dominio: 2,
			ultima_revisao: "2026-12-01",
			ultima_avaliacao_decaimento: null,
			ultima_sessao_id: null,
			prerequisitos: ["Calculo/Limites.md", "Calculo/Derivadas.md"],
			notebook_url: "",
			tags: ["a", "b"],
			ativo: true,
		});
	});

	it("serializa o frontmatter inicial de uma nota nova e o relê sem perda", () => {
		const original = {
			materia: "calculo",
			topico: "Funções & Limites (parte 1)",
			dificuldade: "media",
			nivel_dominio: 0,
			ultima_revisao: "2026-12-01",
			ultima_avaliacao_decaimento: null,
			ultima_sessao_id: null,
			prerequisitos: ["Calculo/Limites.md", "Calculo/a, b.md"],
			notebook_url: "",
		};
		const yaml = serializarFrontMatter(original);
		assert.match(yaml, /^materia: calculo$/m);
		assert.match(yaml, /^ultima_revisao: 2026-12-01$/m); // data sem aspas (propriedade "Data")
		assert.match(yaml, /^nivel_dominio: 0$/m);
		assert.match(yaml, /^ultima_sessao_id: null$/m);
		assert.match(yaml, /^notebook_url: ""$/m);
		assert.deepEqual(parseYamlSimples(yaml), original);
	});

	it("strings ambíguas (true, null, números, vazias) saem entre aspas e voltam como string", () => {
		const original = { a: "true", b: "null", c: "123", d: "", e: "com: dois-pontos", f: "# comentário" };
		assert.deepEqual(parseYamlSimples(serializarFrontMatter(original)), original);
	});

	it("montarNota + extrairFrontMatter", () => {
		const texto = montarNota({ materia: "calculo", prerequisitos: [] }, "# Título\n");
		assert.equal(texto, "---\nmateria: calculo\nprerequisitos: []\n---\n# Título\n");
		const { fm, corpo, temBloco } = extrairFrontMatter(texto);
		assert.deepEqual(fm, { materia: "calculo", prerequisitos: [] });
		assert.equal(corpo, "# Título\n");
		assert.equal(temBloco, true);
		assert.equal(extrairFrontMatter("só corpo").temBloco, false);
	});
});
