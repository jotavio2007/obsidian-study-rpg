// Fase 2 — gerador de trilha por lista (SPEC §4.4): slugify, reutilização de notas, rejeição de slug vazio,
// sufixos só dentro do lote, pasta recursiva e encadeamento de pré-requisitos.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extrairFrontMatter } from "./frontmatter";
import { extrairTopicos, gerarTrilha, normalizarPastaDestino, resumirTrilha, slugify, type EntradaTrilha } from "./trilha";
import { MemoriaStorage, criarAmbienteMotor } from "./test-helpers";
import type { RegraPasta } from "./types";

const HOJE = "2026-12-01";

function entrada(sobrescrever: Partial<EntradaTrilha> = {}): EntradaTrilha {
	return {
		lista: "Limites\nDerivadas\nIntegrais",
		pasta: "Calculo",
		materia: "calculo",
		dificuldade: "media",
		notebookUrl: "",
		regrasPasta: [],
		hoje: HOJE,
		...sobrescrever,
	};
}

function gerar(storage: MemoriaStorage, e: EntradaTrilha) {
	const avisos: string[] = [];
	return gerarTrilha(storage, e, (m) => avisos.push(m)).then((resultado) => ({ resultado, avisos }));
}

describe("slugify (SPEC §4.4)", () => {
	const casos: Array<[string, string]> = [
		["Integrais Definidas", "integrais-definidas"],
		["Funções & Limites", "funcoes-&-limites"],
		["Ação e Reação", "acao-e-reacao"],
		["  Limites   e   Continuidade  ", "limites-e-continuidade"],
		["Derivadas: Regras", "derivadas-regras"], // `:` é removido (não vira hífen)
		['A/B\\C|D?E*F<G>H"I', "abcdefghi"], // todos os 9 caracteres inválidos são removidos
		["snake_case_name", "snake-case-name"],
		["---Bordas---", "bordas"],
		["a - b", "a-b"],
		["Ç ñ ü É", "c-n-u-e"],
		["1. Limites", "1.-limites"],
		["MAIÚSCULAS", "maiusculas"],
	];
	for (const [titulo, esperado] of casos) {
		it(`${JSON.stringify(titulo)} ⇒ ${JSON.stringify(esperado)}`, () => {
			assert.equal(slugify(titulo), esperado);
		});
	}

	it("títulos que só têm caracteres inválidos/separadores geram slug vazio", () => {
		for (const titulo of ["???", "***", "///", '<>:"|', "  ", "--", "_", "- _ -", "\\*?"]) {
			assert.equal(slugify(titulo), "", JSON.stringify(titulo));
		}
	});

	it("é idempotente e nunca produz '--', bordas com '-' ou os caracteres inválidos", () => {
		for (const titulo of ["Álgebra Linear: Matrizes", "a__b  c", "Teoria dos Números (parte 1)", "x/y"]) {
			const s = slugify(titulo);
			assert.equal(slugify(s), s);
			assert.doesNotMatch(s, /--|^-|-$|[<>:"/\\|?*\s_]/);
		}
	});
});

describe("extrairTopicos e normalizarPastaDestino", () => {
	it("descarta linhas vazias, faz trim e deduplica mantendo a ordem da 1ª ocorrência (CRLF incluso)", () => {
		assert.deepEqual(extrairTopicos("A\r\n\r\n  B  \nA\n\n   \nC\nB"), ["A", "B", "C"]);
		assert.deepEqual(extrairTopicos("   \n\n  "), []);
		assert.deepEqual(extrairTopicos(""), []);
	});

	it("títulos que só diferem na caixa NÃO são idênticos (a colisão de slug é tratada à parte)", () => {
		assert.deepEqual(extrairTopicos("Limites\nlimites"), ["Limites", "limites"]);
	});

	it("normaliza barras e caracteres inválidos; rejeita '..'", () => {
		assert.equal(normalizarPastaDestino("Calculo/Sub/"), "Calculo/Sub");
		assert.equal(normalizarPastaDestino("/A//B/"), "A/B");
		assert.equal(normalizarPastaDestino("\\A\\B"), "A/B");
		assert.equal(normalizarPastaDestino("A:B/C*"), "AB/C");
		assert.equal(normalizarPastaDestino(""), "");
		assert.equal(normalizarPastaDestino("A/../B"), null);
		assert.equal(normalizarPastaDestino(".."), null);
	});
});

describe("gerarTrilha — entradas que abortam sem criar nada", () => {
	it("lista vazia ou só espaços: Notice informativo e NENHUM arquivo/pasta criado", async () => {
		for (const lista of ["", "   ", "\n\n  \n"]) {
			const storage = new MemoriaStorage();
			const { resultado, avisos } = await gerar(storage, entrada({ lista }));
			assert.equal(resultado.abortada, true);
			assert.equal(resultado.itens.length, 0);
			assert.equal(avisos.length, 1);
			assert.match(avisos[0], /cole ao menos um tópico/i);
			assert.equal(storage.contarChamadas("createFolder"), 0);
			assert.equal(storage.contarChamadas("writeFile"), 0);
			assert.equal(storage.arquivos.size, 0);
		}
	});

	it("pasta com '..', URL inválida e matéria ausente (sem regra) abortam", async () => {
		const storage = new MemoriaStorage();
		const a = await gerar(storage, entrada({ pasta: "../fora" }));
		assert.equal(a.resultado.abortada, true);
		const b = await gerar(storage, entrada({ notebookUrl: "javascript:alert(1)" }));
		assert.equal(b.resultado.abortada, true);
		const c = await gerar(storage, entrada({ materia: "  " }));
		assert.equal(c.resultado.abortada, true);
		assert.match(c.avisos[0], /matéria/);
		assert.equal(storage.arquivos.size, 0);
		assert.equal(storage.contarChamadas("createFolder"), 0);
	});
});

describe("gerarTrilha — criação, encadeamento e frontmatter inicial", () => {
	it("cria as notas em pasta aninhada INEXISTENTE (createFolder recursivo, um nível por vez)", async () => {
		const storage = new MemoriaStorage();
		const { resultado } = await gerar(storage, entrada({ pasta: "Calculo/Parte 1" }));
		assert.equal(resultado.criadas, 3);
		assert.deepEqual(
			storage.chamadas.filter((c) => c.startsWith("createFolder:")),
			["createFolder:Calculo", "createFolder:Calculo/Parte 1"],
			"pais antes dos filhos",
		);
		assert.ok(storage.pastas.has("Calculo/Parte 1"));
		assert.deepEqual(
			(await storage.listStudyNotes()).sort(),
			["Calculo/Parte 1/derivadas.md", "Calculo/Parte 1/integrais.md", "Calculo/Parte 1/limites.md"],
		);
	});

	it("não recria pasta que já existe", async () => {
		const storage = new MemoriaStorage();
		storage.pastas.add("Calculo"); // o dublê lança se createFolder for chamado numa pasta existente
		const { resultado } = await gerar(storage, entrada());
		assert.equal(resultado.criadas, 3);
		assert.equal(storage.contarChamadas("createFolder"), 0);
	});

	it("frontmatter inicial completo e corpo `# <Título Original>\\n`", async () => {
		const storage = new MemoriaStorage();
		await gerar(storage, entrada({ lista: "Funções & Limites", dificuldade: "dificil", notebookUrl: "https://notebooklm.google.com/notebook/x" }));
		const texto = storage.arquivos.get("Calculo/funcoes-&-limites.md") as string;
		const { fm, corpo } = extrairFrontMatter(texto);
		assert.deepEqual(fm, {
			materia: "calculo",
			topico: "Funções & Limites", // título ORIGINAL, não o slug
			dificuldade: "dificil",
			nivel_dominio: 0,
			ultima_revisao: HOJE,
			ultima_avaliacao_decaimento: null,
			ultima_sessao_id: null,
			prerequisitos: [],
			notebook_url: "https://notebooklm.google.com/notebook/x",
		});
		assert.equal(corpo, "# Funções & Limites\n");
	});

	it("encadeia: o 1º recebe [], cada seguinte recebe [caminho do anterior]", async () => {
		const storage = new MemoriaStorage();
		await gerar(storage, entrada());
		assert.deepEqual(storage.fm("Calculo/limites.md").prerequisitos, []);
		assert.deepEqual(storage.fm("Calculo/derivadas.md").prerequisitos, ["Calculo/limites.md"]);
		assert.deepEqual(storage.fm("Calculo/integrais.md").prerequisitos, ["Calculo/derivadas.md"]);
	});

	it("deduplica títulos idênticos mantendo a ordem da primeira ocorrência", async () => {
		const storage = new MemoriaStorage();
		const { resultado } = await gerar(storage, entrada({ lista: "A\nB\nA\nC\n\nB" }));
		assert.deepEqual(resultado.itens.map((i) => i.titulo), ["A", "B", "C"]);
		assert.deepEqual(storage.fm("Calculo/c.md").prerequisitos, ["Calculo/b.md"]);
	});

	it("pasta vazia = raiz do vault", async () => {
		const storage = new MemoriaStorage();
		const { resultado } = await gerar(storage, entrada({ pasta: "", lista: "Um\nDois" }));
		assert.equal(resultado.criadas, 2);
		assert.deepEqual(storage.fm("dois.md").prerequisitos, ["um.md"]);
		assert.equal(storage.contarChamadas("createFolder"), 0);
	});

	it("normaliza a pasta digitada ('/Calculo//Sub/')", async () => {
		const storage = new MemoriaStorage();
		await gerar(storage, entrada({ pasta: "/Calculo//Sub/", lista: "X" }));
		assert.ok(storage.arquivos.has("Calculo/Sub/x.md"));
	});
});

describe("gerarTrilha — slug vazio é rejeitado só para aquele tópico", () => {
	it("avisa por item, segue com os demais e o encadeamento pula o rejeitado", async () => {
		const storage = new MemoriaStorage();
		const { resultado, avisos } = await gerar(storage, entrada({ lista: "Primeiro\n???\n***\nTerceiro" }));
		assert.equal(resultado.criadas, 2);
		assert.equal(resultado.rejeitadas, 2);
		assert.equal(avisos.filter((a) => /foi ignorado/.test(a)).length, 2);
		assert.ok(avisos.some((a) => a.includes("???")));
		assert.deepEqual(
			resultado.itens.map((i) => [i.titulo, i.status]),
			[["Primeiro", "criada"], ["???", "rejeitada"], ["***", "rejeitada"], ["Terceiro", "criada"]],
		);
		assert.deepEqual(storage.fm("Calculo/terceiro.md").prerequisitos, ["Calculo/primeiro.md"]);
		assert.equal([...storage.arquivos.keys()].length, 2, "nenhum arquivo com nome inválido");
	});

	it("se TODOS os tópicos forem rejeitados, nada é criado (nem mesmo notas vazias)", async () => {
		const storage = new MemoriaStorage();
		const { resultado } = await gerar(storage, entrada({ lista: "???\n///" }));
		assert.equal(resultado.rejeitadas, 2);
		assert.equal(resultado.criadas, 0);
		assert.equal(storage.arquivos.size, 0);
	});
});

describe("gerarTrilha — reutilização de notas existentes", () => {
	it("reutiliza o arquivo, atualiza APENAS prerequisitos e não toca no corpo nem nas outras chaves", async () => {
		const storage = new MemoriaStorage();
		storage.criarNota(
			"Calculo/derivadas.md",
			{ materia: "fisica", nivel_dominio: 3, ultima_revisao: "2026-01-10", prerequisitos: ["Antigo.md"], chave_do_usuario: "intocada" },
			"# Minhas anotações\nTexto escrito à mão.\n",
		);
		const corpoAntes = storage.corpo("Calculo/derivadas.md");
		const { resultado } = await gerar(storage, entrada());

		assert.equal(resultado.criadas, 2);
		assert.equal(resultado.reutilizadas, 1);
		assert.equal(resultado.itens[1].status, "reutilizada");
		const fm = storage.fm("Calculo/derivadas.md");
		assert.deepEqual(fm.prerequisitos, ["Calculo/limites.md"], "prerequisitos reescrito pela trilha");
		assert.equal(fm.materia, "fisica");
		assert.equal(fm.nivel_dominio, 3);
		assert.equal(fm.ultima_revisao, "2026-01-10");
		assert.equal(fm.chave_do_usuario, "intocada");
		assert.equal(storage.corpo("Calculo/derivadas.md"), corpoAntes, "corpo da nota intocado");
		assert.equal(storage.contarChamadas("writeFile:Calculo/derivadas.md"), 0, "nunca reescreve o arquivo inteiro");
		assert.equal([...storage.arquivos.keys()].filter((k) => /derivadas/.test(k)).length, 1, "sem duplicata nem sufixo -2");
		// e o item seguinte aponta para a nota reutilizada
		assert.deepEqual(storage.fm("Calculo/integrais.md").prerequisitos, ["Calculo/derivadas.md"]);
	});

	it("nota reutilizada que é a PRIMEIRA da lista recebe prerequisitos: []", async () => {
		const storage = new MemoriaStorage();
		storage.criarNota("Calculo/limites.md", { prerequisitos: ["X.md"] }, "# l\n");
		await gerar(storage, entrada());
		assert.deepEqual(storage.fm("Calculo/limites.md").prerequisitos, []);
	});

	it("é idempotente: rodar a mesma lista de novo reutiliza tudo, sem sufixos nem duplicatas", async () => {
		const storage = new MemoriaStorage();
		await gerar(storage, entrada({ lista: "Funções\nFuncoes\nLimites" }));
		const antes = [...storage.arquivos.keys()].sort();
		const { resultado } = await gerar(storage, entrada({ lista: "Funções\nFuncoes\nLimites" }));
		assert.equal(resultado.criadas, 0);
		assert.equal(resultado.reutilizadas, 3);
		assert.deepEqual([...storage.arquivos.keys()].sort(), antes, "mesmo conjunto de arquivos");
		assert.deepEqual(antes, ["Calculo/funcoes-2.md", "Calculo/funcoes.md", "Calculo/limites.md"]);
	});
});

describe("gerarTrilha — sufixos -2, -3 SÓ por colisão dentro da mesma lista", () => {
	it("três títulos distintos com o mesmo slug ⇒ funcoes, funcoes-2, funcoes-3 (sem autorreferência)", async () => {
		const storage = new MemoriaStorage();
		const { resultado } = await gerar(storage, entrada({ lista: "Funções\nFuncoes\nFUNÇÕES" }));
		assert.deepEqual(resultado.itens.map((i) => i.caminho), ["Calculo/funcoes.md", "Calculo/funcoes-2.md", "Calculo/funcoes-3.md"]);
		assert.deepEqual(storage.fm("Calculo/funcoes.md").prerequisitos, []);
		assert.deepEqual(storage.fm("Calculo/funcoes-2.md").prerequisitos, ["Calculo/funcoes.md"]);
		assert.deepEqual(storage.fm("Calculo/funcoes-3.md").prerequisitos, ["Calculo/funcoes-2.md"]);
		for (const nota of ["funcoes", "funcoes-2", "funcoes-3"]) {
			const caminho = `Calculo/${nota}.md`;
			assert.ok(!(storage.fm(caminho).prerequisitos as string[]).includes(caminho), `${caminho} não aponta para si mesma`);
		}
	});

	it("arquivo existente no vault NÃO ganha sufixo: o 1º reutiliza `funcoes.md` e só o 2º do lote vira `-2`", async () => {
		const storage = new MemoriaStorage();
		storage.criarNota("Calculo/funcoes.md", { nivel_dominio: 1 }, "# velha\n");
		const { resultado } = await gerar(storage, entrada({ lista: "Funções\nFuncoes" }));
		assert.deepEqual(resultado.itens.map((i) => [i.caminho, i.status]), [
			["Calculo/funcoes.md", "reutilizada"],
			["Calculo/funcoes-2.md", "criada"],
		]);
	});

	it("slug orgânico igual a um sufixado continua único (funcoes-2 vs 'Funcoes 2')", async () => {
		const storage = new MemoriaStorage();
		const { resultado } = await gerar(storage, entrada({ lista: "Funções\nFuncoes\nFuncoes 2" }));
		const caminhos = resultado.itens.map((i) => i.caminho);
		assert.equal(new Set(caminhos).size, 3, `caminhos duplicados: ${caminhos.join(", ")}`);
	});
});

describe("gerarTrilha — matéria, caderno e regras de pasta", () => {
	const REGRA: RegraPasta = { pasta: "Calculo", materia: "calculo-regra", dificuldadePadrao: "dificil", notebookUrl: "https://notebooklm.google.com/notebook/regra" };

	it("sem URL informada, HERDA o caderno da regra de pasta correspondente", async () => {
		const storage = new MemoriaStorage();
		await gerar(storage, entrada({ regrasPasta: [REGRA], lista: "Limites" }));
		assert.equal(storage.fm("Calculo/limites.md").notebook_url, REGRA.notebookUrl);
	});

	it("URL informada vence a da regra; sem regra e sem URL o campo fica vazio", async () => {
		const a = new MemoriaStorage();
		await gerar(a, entrada({ regrasPasta: [REGRA], lista: "Limites", notebookUrl: "https://meu/caderno" }));
		assert.equal(a.fm("Calculo/limites.md").notebook_url, "https://meu/caderno");
		const b = new MemoriaStorage();
		await gerar(b, entrada({ lista: "Limites" }));
		assert.equal(b.fm("Calculo/limites.md").notebook_url, "");
	});

	it("matéria em branco herda a da regra de pasta; regra de outra pasta não interfere", async () => {
		const a = new MemoriaStorage();
		await gerar(a, entrada({ regrasPasta: [REGRA], materia: "", lista: "Limites" }));
		assert.equal(a.fm("Calculo/limites.md").materia, "calculo-regra");
		const b = new MemoriaStorage();
		const { resultado } = await gerar(b, entrada({ regrasPasta: [{ ...REGRA, pasta: "Fisica" }], materia: "", lista: "Limites" }));
		assert.equal(resultado.abortada, true);
	});
});

describe("gerarTrilha — falhas isoladas por item", () => {
	it("falha ao criar uma nota é reportada, o laço segue e o encadeamento pula o item com erro", async () => {
		const storage = new MemoriaStorage();
		storage.falhasWriteFile.add("Calculo/derivadas.md");
		const { resultado, avisos } = await gerar(storage, entrada());
		assert.deepEqual(resultado.itens.map((i) => i.status), ["criada", "erro", "criada"]);
		assert.equal(resultado.erros, 1);
		assert.ok(avisos.some((a) => a.includes("Derivadas")));
		assert.ok(!storage.arquivos.has("Calculo/derivadas.md"));
		assert.deepEqual(storage.fm("Calculo/integrais.md").prerequisitos, ["Calculo/limites.md"]);
	});

	it("falha ao reutilizar (processFrontMatter) também vira 'erro' sem abortar a trilha", async () => {
		const storage = new MemoriaStorage();
		storage.criarNota("Calculo/limites.md", {}, "# l\n");
		storage.falhasEscrita.set("Calculo/limites.md", 1);
		const { resultado } = await gerar(storage, entrada());
		assert.equal(resultado.itens[0].status, "erro");
		assert.equal(resultado.criadas, 2);
	});

	it("falha ao criar a pasta aborta tudo, sem criar notas", async () => {
		const storage = new MemoriaStorage();
		const original = storage.createFolder.bind(storage);
		storage.createFolder = async () => {
			throw new Error("sem permissão");
		};
		const { resultado, avisos } = await gerar(storage, entrada());
		assert.equal(resultado.abortada, true);
		assert.match(avisos[0], /não foi possível criar a pasta/);
		assert.equal(storage.arquivos.size, 0);
		storage.createFolder = original;
	});
});

describe("Motor.gerarTrilha e resumo", () => {
	it("registra a matéria (xp 0) e deixa as notas prontas para estudar", async () => {
		const { motor, storage } = criarAmbienteMotor({ ids: ["s1"] });
		const r = await motor.gerarTrilha({ lista: "Limites\nDerivadas", pasta: "Mat/Calc", materia: "Cálculo", dificuldade: "media", notebookUrl: "" });
		assert.equal(r.criadas, 2);
		assert.deepEqual(motor.dados.materias["Cálculo"], { xp: 0 });
		assert.deepEqual(storage.dadosSalvos().materias["Cálculo"], { xp: 0 });
		const sessao = await motor.concluirSessao({ notePath: "Mat/Calc/limites.md", tipoSessao: "revisao" });
		assert.ok(sessao.ok);
		assert.equal(motor.dados.materias["Cálculo"].xp, 31);
	});

	it("com o plugin bloqueado (schema futuro) não cria nada", async () => {
		const { motor, storage, avisos } = criarAmbienteMotor();
		storage.dadosBrutos = JSON.stringify({ schemaVersion: 3 });
		await motor.carregar();
		const r = await motor.gerarTrilha({ lista: "A", pasta: "P", materia: "x", dificuldade: "media", notebookUrl: "" });
		assert.equal(r.abortada, true);
		assert.equal(storage.arquivos.size, 0);
		assert.ok(avisos.some((a) => /desatualizado|bloqueadas/.test(a)));
	});

	it("resumirTrilha descreve criadas, reutilizadas, ignoradas e erros", () => {
		assert.equal(
			resumirTrilha({ abortada: false, pasta: "Calculo", materia: "c", itens: [], criadas: 2, reutilizadas: 1, rejeitadas: 1, erros: 0 }),
			"Trilha gerada em “Calculo”: 2 criada(s), 1 reutilizada(s), 1 ignorada(s).",
		);
		assert.equal(resumirTrilha({ abortada: true, pasta: "", materia: "", itens: [], criadas: 0, reutilizadas: 0, rejeitadas: 0, erros: 0 }), "Nenhuma nota foi criada.");
	});
});
