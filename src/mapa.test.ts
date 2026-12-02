// Fase 2 — aba Mapa (SPEC §4.4): Bloqueado / Disponível / Dominado, pré-requisito ausente e remoção.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { caminhosExternos, montarMapa, prerequisitosDe, removerPrerequisitoDaLista, type ResolucaoExterna } from "./mapa";
import { resolverNota, type NotaEstudo } from "./notas";
import { MemoriaStorage, criarAmbienteMotor } from "./test-helpers";

const HOJE = "2026-12-01";

function nota(caminho: string, nivel: number, prerequisitos: string[] = [], extra: Record<string, unknown> = {}): NotaEstudo {
	return resolverNota(
		caminho,
		{ materia: "calculo", nivel_dominio: nivel, ultima_revisao: HOJE, prerequisitos, ...extra },
		[],
		HOJE,
	);
}

const nenhum = new Map<string, ResolucaoExterna>();
const statusDe = (mapa: ReturnType<typeof montarMapa>, caminho: string) =>
	[...mapa.bloqueados.map((i) => [i, "bloqueado"] as const), ...mapa.disponiveis.map((i) => [i, "disponivel"] as const), ...mapa.dominados.map((i) => [i, "dominado"] as const)].find(
		([i]) => i.nota.path === caminho,
	)?.[1];

describe("Mapa — classificação de status", () => {
	it("Disponível (sem pré-requisitos e nível < 2) · Dominado (nível >= 2)", () => {
		const mapa = montarMapa([nota("a.md", 0), nota("b.md", 1), nota("c.md", 2), nota("d.md", 5)], nenhum);
		assert.equal(statusDe(mapa, "a.md"), "disponivel");
		assert.equal(statusDe(mapa, "b.md"), "disponivel");
		assert.equal(statusDe(mapa, "c.md"), "dominado");
		assert.equal(statusDe(mapa, "d.md"), "dominado");
		assert.equal(mapa.total, 4);
	});

	it("Bloqueado quando ALGUM pré-requisito tem nível < 2 (fronteira: 1 bloqueia, 2 libera)", () => {
		const base = [nota("pre.md", 1), nota("alvo.md", 0, ["pre.md"])];
		assert.equal(statusDe(montarMapa(base, nenhum), "alvo.md"), "bloqueado");
		const liberado = [nota("pre.md", 2), nota("alvo.md", 0, ["pre.md"])];
		assert.equal(statusDe(montarMapa(liberado, nenhum), "alvo.md"), "disponivel");
		const dominado = [nota("pre.md", 3), nota("alvo.md", 2, ["pre.md"])];
		assert.equal(statusDe(montarMapa(dominado, nenhum), "alvo.md"), "dominado");
	});

	it("com vários pré-requisitos, basta um pendente para bloquear", () => {
		const mapa = montarMapa([nota("a.md", 4), nota("b.md", 0), nota("c.md", 3), nota("alvo.md", 0, ["a.md", "b.md", "c.md"])], nenhum);
		const alvo = [...mapa.bloqueados][0];
		assert.equal(alvo.nota.path, "alvo.md");
		assert.deepEqual(alvo.prerequisitos.filter((p) => p.pendente).map((p) => p.caminho), ["b.md"]);
	});

	it("tópico já dominado mas com pré-requisito fraco aparece como Bloqueado (o bloqueio prevalece)", () => {
		const mapa = montarMapa([nota("fraco.md", 0), nota("alvo.md", 4, ["fraco.md"])], nenhum);
		assert.equal(statusDe(mapa, "alvo.md"), "bloqueado");
	});

	it("autorreferência é ignorada", () => {
		const n = nota("a.md", 0, ["a.md"]);
		assert.deepEqual(prerequisitosDe(n), []);
		assert.equal(statusDe(montarMapa([n], nenhum), "a.md"), "disponivel");
	});

	it("ciclos (A→B→A) não travam: ambos bloqueados e a ordenação termina", () => {
		const mapa = montarMapa([nota("a.md", 0, ["b.md"]), nota("b.md", 0, ["a.md"])], nenhum);
		assert.equal(mapa.bloqueados.length, 2);
		assert.ok(mapa.bloqueados.every((i) => Number.isFinite(i.profundidade)));
	});
});

describe("Mapa — pré-requisito ausente (arquivo movido ou apagado)", () => {
	it("trata o ausente como nível 0, marca estado 'ausente' e o tópico fica Bloqueado (nunca quebra)", () => {
		const externos = new Map<string, ResolucaoExterna>([["Sumiu.md", { estado: "ausente" }]]);
		const mapa = montarMapa([nota("alvo.md", 3, ["Sumiu.md"])], externos);
		assert.equal(mapa.bloqueados.length, 1);
		const [pre] = mapa.bloqueados[0].prerequisitos;
		assert.deepEqual(pre, { caminho: "Sumiu.md", titulo: "Sumiu", nivelDominio: 0, estado: "ausente", pendente: true });
	});

	it("pré-requisito ilegível NÃO é 'ausente' (a UI não oferece remoção) mas também bloqueia", () => {
		const externos = new Map<string, ResolucaoExterna>([["X.md", { estado: "ilegivel" }]]);
		const [item] = montarMapa([nota("alvo.md", 0, ["X.md"])], externos).bloqueados;
		assert.equal(item.prerequisitos[0].estado, "ilegivel");
		assert.equal(item.prerequisitos[0].nivelDominio, 0);
	});

	it("pré-requisito não resolvido pelo motor é tratado com cautela (ilegível, nunca 'ausente')", () => {
		const [item] = montarMapa([nota("alvo.md", 0, ["Nao/Resolvido.md"])], nenhum).bloqueados;
		assert.equal(item.prerequisitos[0].estado, "ilegivel");
	});

	it("pré-requisito existente que não está cadastrado usa o nível resolvido (e pode liberar)", () => {
		const externos = new Map<string, ResolucaoExterna>([["Solta.md", { estado: "ok", nivelDominio: 3 }]]);
		const mapa = montarMapa([nota("alvo.md", 0, ["Solta.md"])], externos);
		assert.equal(statusDe(mapa, "alvo.md"), "disponivel");
		assert.equal(mapa.disponiveis[0].prerequisitos[0].estado, "ok");
	});

	it("caminhosExternos lista só o que não está cadastrado, sem repetição", () => {
		const notas = [nota("a.md", 0), nota("b.md", 0, ["a.md", "X.md"]), nota("c.md", 0, ["X.md", "Y.md"])];
		assert.deepEqual(caminhosExternos(notas).sort(), ["X.md", "Y.md"]);
	});
});

describe("Mapa — ordenação pelo 'programa' (profundidade da cadeia)", () => {
	it("dentro de cada matéria, pré-requisitos vêm antes de quem depende deles", () => {
		const notas = [
			nota("c.md", 0, ["b.md"], { topico: "Terceiro" }),
			nota("a.md", 0, [], { topico: "Primeiro" }),
			nota("b.md", 0, ["a.md"], { topico: "Segundo" }),
		];
		const mapa = montarMapa(notas, nenhum);
		assert.deepEqual([...mapa.disponiveis, ...mapa.bloqueados].map((i) => i.nota.path).sort(), ["a.md", "b.md", "c.md"]);
		assert.deepEqual(mapa.bloqueados.map((i) => [i.nota.path, i.profundidade]), [["b.md", 1], ["c.md", 2]]);
	});
});

describe("removerPrerequisitoDaLista — preserva as demais entradas BRUTAS", () => {
	it("remove só o caminho alvo (mesmo escrito como wikilink/sem .md) e mantém o resto intacto", () => {
		const bruto = ["Calculo/Limites.md", "[[Calculo/Sumiu|apelido]]", "Calculo/Derivadas", 42];
		assert.deepEqual(removerPrerequisitoDaLista(bruto, "Calculo/Sumiu.md"), ["Calculo/Limites.md", "Calculo/Derivadas", 42]);
		assert.deepEqual(removerPrerequisitoDaLista(["A.md"], "A.md"), []);
		assert.deepEqual(removerPrerequisitoDaLista(undefined, "A.md"), []);
		assert.deepEqual(removerPrerequisitoDaLista("A.md", "A.md"), []);
		assert.deepEqual(removerPrerequisitoDaLista(["B.md"], "A.md"), ["B.md"]);
	});
});

describe("Motor.calcularMapa e removerPrerequisito", () => {
	function montarVault(storage: MemoriaStorage): void {
		const base = { materia: "calculo", dificuldade: "media", ultima_revisao: HOJE };
		storage.criarNota("Calculo/limites.md", { ...base, nivel_dominio: 2, prerequisitos: [] }, "# l\n");
		storage.criarNota("Calculo/derivadas.md", { ...base, nivel_dominio: 0, prerequisitos: ["Calculo/limites.md"] }, "# d\n");
		storage.criarNota("Calculo/integrais.md", { ...base, nivel_dominio: 0, prerequisitos: ["Calculo/derivadas.md", "Calculo/Sumiu.md"] }, "# i\n");
		storage.criarNota("Solta/semmateria.md", { nivel_dominio: 4 }, "# s\n"); // não cadastrada, mas é pré-requisito de alguém
		storage.criarNota("Calculo/series.md", { ...base, nivel_dominio: 0, prerequisitos: ["Solta/semmateria.md"] }, "# s\n");
	}

	it("monta o mapa a partir do vault: status, ausente e pré-requisito não cadastrado", async () => {
		const { motor, storage } = criarAmbienteMotor();
		montarVault(storage);
		const mapa = await motor.calcularMapa();
		assert.deepEqual(mapa.dominados.map((i) => i.nota.path), ["Calculo/limites.md"]);
		assert.deepEqual(mapa.disponiveis.map((i) => i.nota.path).sort(), ["Calculo/derivadas.md", "Calculo/series.md"], "derivadas liberada por limites(2); series liberada pela nota solta (4)");
		assert.deepEqual(mapa.bloqueados.map((i) => i.nota.path), ["Calculo/integrais.md"]);
		const integrais = mapa.bloqueados[0];
		assert.deepEqual(integrais.prerequisitos.map((p) => [p.caminho, p.estado]), [["Calculo/derivadas.md", "ok"], ["Calculo/Sumiu.md", "ausente"]]);
	});

	it("nunca lança: erro ao verificar um pré-requisito vira 'ilegível'", async () => {
		const { motor, storage } = criarAmbienteMotor();
		montarVault(storage);
		storage.falhasFileExists.add("Calculo/Sumiu.md");
		const mapa = await motor.calcularMapa();
		const integrais = mapa.bloqueados.find((i) => i.nota.path === "Calculo/integrais.md");
		assert.ok(integrais);
		assert.equal(integrais.prerequisitos.find((p) => p.caminho === "Calculo/Sumiu.md")?.estado, "ilegivel");
	});

	it("'Remover pré-requisito' tira só o caminho ausente via processFrontMatter e o Mapa se atualiza", async () => {
		const { motor, storage } = criarAmbienteMotor();
		montarVault(storage);
		const corpoAntes = storage.corpo("Calculo/integrais.md");
		const r = await motor.removerPrerequisito("Calculo/integrais.md", "Calculo/Sumiu.md");
		assert.deepEqual(r, { ok: true });
		assert.deepEqual(storage.fm("Calculo/integrais.md").prerequisitos, ["Calculo/derivadas.md"]);
		assert.equal(storage.corpo("Calculo/integrais.md"), corpoAntes);
		const mapa = await motor.calcularMapa();
		assert.ok(mapa.bloqueados.every((i) => i.prerequisitos.every((p) => p.estado !== "ausente")));
	});

	it("recusa remover um pré-requisito que EXISTE (a UI pode estar desatualizada) e erros de escrita", async () => {
		const { motor, storage } = criarAmbienteMotor();
		montarVault(storage);
		const antes = storage.arquivos.get("Calculo/integrais.md");
		const existe = await motor.removerPrerequisito("Calculo/integrais.md", "Calculo/derivadas.md");
		assert.equal(existe.ok, false);
		storage.falhasEscrita.set("Calculo/integrais.md", 1);
		const falha = await motor.removerPrerequisito("Calculo/integrais.md", "Calculo/Sumiu.md");
		assert.equal(falha.ok, false);
		assert.equal(storage.arquivos.get("Calculo/integrais.md"), antes, "frontmatter não é corrompido");
	});
});
