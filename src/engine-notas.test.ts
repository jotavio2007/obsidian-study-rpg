// Decaimento por abandono (idempotente, serializado), regras de pasta NÃO-destrutivas, cadastro e fila de revisão.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adicionarDiasCivis } from "./dates";
import { MemoriaStorage, criarAmbienteMotor } from "./test-helpers";
import type { RegraPasta } from "./types";

const HOJE = "2026-12-01";
const atras = (dias: number) => adicionarDiasCivis(HOJE, -dias) as string;

function nota(storage: MemoriaStorage, caminho: string, extra: Record<string, unknown> = {}): string {
	return storage.criarNota(
		caminho,
		{
			materia: "calculo",
			dificuldade: "media",
			nivel_dominio: 0,
			ultima_revisao: HOJE,
			ultima_avaliacao_decaimento: null,
			ultima_sessao_id: null,
			prerequisitos: [],
			notebook_url: "",
			...extra,
		},
		"# Nota\n",
	);
}

describe("Varredura de decaimento por abandono", () => {
	it("decai só quem cumpre TODAS as condições, preserva ultima_revisao e marca ultima_avaliacao_decaimento = hoje", async () => {
		const { motor, storage, avisos } = criarAmbienteMotor();
		nota(storage, "N1.md", { nivel_dominio: 3, ultima_revisao: atras(31) }); // 31 > 2×15 ⇒ decai
		nota(storage, "N2.md", { nivel_dominio: 3, ultima_revisao: atras(30) }); // 30 não é > 30
		nota(storage, "N3.md", { nivel_dominio: 0, ultima_revisao: atras(500) }); // nível 0 nunca decai
		nota(storage, "N4.md", { nivel_dominio: 4, ultima_revisao: null }); // sem revisão ⇒ nunca
		nota(storage, "N5.md", { nivel_dominio: 2, ultima_revisao: atras(20) }); // 20 > 14 ⇒ decai
		nota(storage, "N6.md", { nivel_dominio: 1, ultima_revisao: atras(3) }); // 3 não é > 6

		const r = await motor.varrerDecaimento();
		assert.deepEqual(r.decaidas.sort(), ["N1.md", "N5.md"]);
		assert.equal(r.erros, 0);

		assert.equal(storage.fm("N1.md").nivel_dominio, 2);
		assert.equal(storage.fm("N1.md").ultima_revisao, atras(31), "ultima_revisao PRESERVADA (HP não volta a 100%)");
		assert.equal(storage.fm("N1.md").ultima_avaliacao_decaimento, HOJE);
		assert.equal(storage.fm("N5.md").nivel_dominio, 1);
		for (const intacta of ["N2.md", "N3.md", "N4.md", "N6.md"]) {
			assert.equal(storage.fm(intacta).ultima_avaliacao_decaimento, null, intacta);
		}
		assert.equal(storage.fm("N2.md").nivel_dominio, 3);
		assert.ok(avisos.some((a) => /2 nota\(s\) perderam 1 nível/.test(a)));
	});

	it("é idempotente no mesmo dia e só reavalia após I[novo nível] dias (3 → 2 → 1 → 0)", async () => {
		const { motor, storage, relogio } = criarAmbienteMotor();
		nota(storage, "N1.md", { nivel_dominio: 3, ultima_revisao: atras(31) });

		assert.deepEqual((await motor.varrerDecaimento()).decaidas, ["N1.md"]);
		assert.equal(storage.fm("N1.md").nivel_dominio, 2);
		const textoApos = storage.arquivos.get("N1.md");

		// Mesma execução repetida no mesmo dia: nada muda (nem escrita).
		assert.deepEqual((await motor.varrerDecaimento()).decaidas, []);
		assert.equal(storage.arquivos.get("N1.md"), textoApos);

		// 6 dias depois: I[2] = 7 ainda não venceu.
		relogio.definir(adicionarDiasCivis(HOJE, 6) as string);
		assert.deepEqual((await motor.varrerDecaimento()).decaidas, []);

		// 7 dias depois: decai para 1 (usa o NOVO nível 2 ⇒ I = 7).
		relogio.definir(adicionarDiasCivis(HOJE, 7) as string);
		assert.deepEqual((await motor.varrerDecaimento()).decaidas, ["N1.md"]);
		assert.equal(storage.fm("N1.md").nivel_dominio, 1);
		assert.equal(storage.fm("N1.md").ultima_avaliacao_decaimento, adicionarDiasCivis(HOJE, 7));

		// +3 dias (I[1] = 3): decai para 0.
		relogio.definir(adicionarDiasCivis(HOJE, 10) as string);
		assert.deepEqual((await motor.varrerDecaimento()).decaidas, ["N1.md"]);
		assert.equal(storage.fm("N1.md").nivel_dominio, 0);

		// Nível 0: nunca mais.
		relogio.definir(adicionarDiasCivis(HOJE, 400) as string);
		assert.deepEqual((await motor.varrerDecaimento()).decaidas, []);
		assert.equal(storage.fm("N1.md").nivel_dominio, 0);
		assert.equal(storage.fm("N1.md").ultima_revisao, atras(31), "ultima_revisao nunca foi tocada");
	});

	it("falha em uma nota é registrada e a varredura segue sem corromper o frontmatter", async () => {
		const { motor, storage } = criarAmbienteMotor();
		nota(storage, "N1.md", { nivel_dominio: 3, ultima_revisao: atras(40) });
		nota(storage, "N2.md", { nivel_dominio: 2, ultima_revisao: atras(40) });
		const antesN1 = storage.arquivos.get("N1.md");
		storage.falhasEscrita.set("N1.md", 1);

		const r = await motor.varrerDecaimento();
		assert.equal(r.erros, 1);
		assert.deepEqual(r.decaidas, ["N2.md"]);
		assert.equal(storage.arquivos.get("N1.md"), antesN1, "N1 intacta");

		// Na próxima varredura (sem a falha) N1 decai normalmente.
		const r2 = await motor.varrerDecaimento();
		assert.deepEqual(r2.decaidas, ["N1.md"]);
	});

	it("reavalia DENTRO da escrita atômica: se a nota foi revisada no meio, não decai", async () => {
		const { motor, storage } = criarAmbienteMotor();
		nota(storage, "N1.md", { nivel_dominio: 3, ultima_revisao: atras(40) });
		// Entre a leitura inicial da varredura e a escrita, uma sessão renova a revisão.
		let primeira = true;
		storage.aoProcessarFrontMatter = (caminho) => {
			if (!primeira) return;
			primeira = false;
			const fm = storage.fm(caminho);
			storage.criarNota(caminho, { ...fm, ultima_revisao: HOJE }, "# Nota\n");
		};
		const r = await motor.varrerDecaimento();
		assert.deepEqual(r.decaidas, [], "decisão tomada sobre o dado FRESCO");
		assert.equal(storage.fm("N1.md").nivel_dominio, 3);
		assert.equal(storage.fm("N1.md").ultima_avaliacao_decaimento, null);
	});

	it("ignora arquivos ilegíveis/inexistentes e notas sem frontmatter", async () => {
		const { motor, storage } = criarAmbienteMotor();
		storage.criarNota("Solta.md", {}, "# sem frontmatter\n");
		const r = await motor.varrerDecaimento();
		assert.deepEqual(r.decaidas, []);
		assert.equal(r.erros, 0);
	});
});

describe("Regras por pasta — não-destrutivas (SPEC §4.2)", () => {
	const REGRA_COM_URL: RegraPasta = {
		pasta: "Calculo",
		materia: "calculo",
		dificuldadePadrao: "dificil",
		notebookUrl: "https://notebooklm.google.com/notebook/calc",
	};

	it("nota nova sem YAML: preenche materia, dificuldade, notebook_url e ultima_revisao = hoje", async () => {
		const { motor, storage } = criarAmbienteMotor({ dados: { regrasPasta: [REGRA_COM_URL] } });
		storage.criarNota("Calculo/Nova.md", {}, "# Nova\n");
		assert.equal(await motor.aplicarRegrasPasta("Calculo/Nova.md"), true);
		const fm = storage.fm("Calculo/Nova.md");
		assert.equal(fm.materia, "calculo");
		assert.equal(fm.dificuldade, "dificil");
		assert.equal(fm.notebook_url, REGRA_COM_URL.notebookUrl);
		assert.equal(fm.ultima_revisao, HOJE);
		assert.equal(storage.corpo("Calculo/Nova.md"), "# Nova\n", "corpo intocado");
		assert.equal(motor.dados.materias.calculo.xp, 0);
	});

	it("preenche apenas chaves ausentes/null/vazias e NUNCA sobrescreve o que o usuário configurou", async () => {
		const { motor, storage } = criarAmbienteMotor({ dados: { regrasPasta: [REGRA_COM_URL] } });
		storage.criarNota(
			"Calculo/Mista.md",
			{ materia: "fisica", dificuldade: "", notebook_url: null, ultima_revisao: "2026-01-15", topico: "meu-topico" },
			"# Mista\n",
		);
		assert.equal(await motor.aplicarRegrasPasta("Calculo/Mista.md"), true);
		const fm = storage.fm("Calculo/Mista.md");
		assert.equal(fm.materia, "fisica", "valor do usuário preservado");
		assert.equal(fm.ultima_revisao, "2026-01-15", "valor do usuário preservado");
		assert.equal(fm.topico, "meu-topico");
		assert.equal(fm.dificuldade, "dificil", "string vazia é preenchida");
		assert.equal(fm.notebook_url, REGRA_COM_URL.notebookUrl, "null é preenchido");
	});

	it("tudo já configurado ⇒ nenhuma escrita (nem processFrontMatter) e retorno false", async () => {
		const { motor, storage } = criarAmbienteMotor({ dados: { regrasPasta: [REGRA_COM_URL] } });
		nota(storage, "Calculo/Pronta.md", { notebook_url: "https://meu/caderno", dificuldade: "facil", materia: "fisica" });
		assert.equal(await motor.aplicarRegrasPasta("Calculo/Pronta.md"), false);
		assert.equal(storage.contarChamadas("processFrontMatter"), 0);
		assert.equal(storage.fm("Calculo/Pronta.md").materia, "fisica");
	});

	it("ultima_revisao = hoje só quando ausente/nula; subpastas aninhadas herdam a regra; fora da pasta nada muda", async () => {
		const { motor, storage } = criarAmbienteMotor({ dados: { regrasPasta: [{ ...REGRA_COM_URL, notebookUrl: "" }] } });
		storage.criarNota("Calculo/Sub/Fundo/Deep.md", { ultima_revisao: null }, "# d\n");
		storage.criarNota("Outra/Nota.md", {}, "# o\n");
		assert.equal(await motor.aplicarRegrasPasta("Calculo/Sub/Fundo/Deep.md"), true);
		assert.equal(storage.fm("Calculo/Sub/Fundo/Deep.md").ultima_revisao, HOJE);
		assert.equal("notebook_url" in storage.fm("Calculo/Sub/Fundo/Deep.md"), false, "regra sem URL não cria notebook_url vazio");
		const textoFora = storage.arquivos.get("Outra/Nota.md");
		assert.equal(await motor.aplicarRegrasPasta("Outra/Nota.md"), false);
		assert.equal(storage.arquivos.get("Outra/Nota.md"), textoFora);
	});

	it("registra a matéria da regra em data.json (xp 0) e persiste", async () => {
		const { motor, storage } = criarAmbienteMotor({
			dados: { regrasPasta: [{ pasta: "Fisica", materia: "fisica", dificuldadePadrao: "media", notebookUrl: "" }] },
		});
		storage.criarNota("Fisica/Cinematica.md", {}, "# c\n");
		assert.equal(await motor.aplicarRegrasPasta("Fisica/Cinematica.md"), true);
		assert.deepEqual(motor.dados.materias.fisica, { xp: 0 });
		assert.deepEqual(storage.dadosSalvos().materias.fisica, { xp: 0 });
	});

	it("regra mais específica vence (Calculo/Avancado sobre Calculo)", async () => {
		const { motor, storage } = criarAmbienteMotor({
			dados: {
				regrasPasta: [
					{ pasta: "Calculo", materia: "calculo", dificuldadePadrao: "media", notebookUrl: "" },
					{ pasta: "Calculo/Avancado", materia: "calculo-avancado", dificuldadePadrao: "dificil", notebookUrl: "" },
				],
			},
		});
		storage.criarNota("Calculo/Avancado/Series.md", {}, "# s\n");
		await motor.aplicarRegrasPasta("Calculo/Avancado/Series.md");
		assert.equal(storage.fm("Calculo/Avancado/Series.md").materia, "calculo-avancado");
		assert.equal(storage.fm("Calculo/Avancado/Series.md").dificuldade, "dificil");
	});
});

describe("Modal — Cadastrar / Configurar Nota (cadastrarNota)", () => {
	it("grava matéria, dificuldade e notebook; ultima_revisao = hoje quando ausente", async () => {
		const { motor, storage } = criarAmbienteMotor();
		storage.criarNota("Soltas/Quimica.md", {}, "# q\n");
		const r = await motor.cadastrarNota("Soltas/Quimica.md", {
			materia: "Química",
			dificuldade: "dificil",
			notebookUrl: "https://notebooklm.google.com/notebook/q",
		});
		assert.deepEqual(r, { ok: true, materia: "Química" });
		const fm = storage.fm("Soltas/Quimica.md");
		assert.equal(fm.materia, "Química");
		assert.equal(fm.dificuldade, "dificil");
		assert.equal(fm.notebook_url, "https://notebooklm.google.com/notebook/q");
		assert.equal(fm.ultima_revisao, HOJE);
		assert.deepEqual(motor.dados.materias["Química"], { xp: 0 });
		assert.deepEqual(storage.dadosSalvos().materias["Química"], { xp: 0 });
	});

	it("preserva ultima_revisao já existente e reaproveita a matéria existente (sem caixa/acentos)", async () => {
		const { motor, storage } = criarAmbienteMotor();
		storage.criarNota("Soltas/Antiga.md", { ultima_revisao: "2026-03-10", nivel_dominio: 3 }, "# a\n");
		const r = await motor.cadastrarNota("Soltas/Antiga.md", { materia: "CÁLCULO", dificuldade: "facil", notebookUrl: "" });
		assert.deepEqual(r, { ok: true, materia: "calculo" });
		const fm = storage.fm("Soltas/Antiga.md");
		assert.equal(fm.ultima_revisao, "2026-03-10");
		assert.equal(fm.nivel_dominio, 3, "não mexe nas demais chaves");
		assert.equal("notebook_url" in fm, false, "link vazio e chave ausente: não cria a chave");
	});

	it("limpar o link de uma nota que já tinha grava string vazia", async () => {
		const { motor, storage } = criarAmbienteMotor();
		storage.criarNota("Soltas/A.md", { notebook_url: "https://x/y" }, "# a\n");
		await motor.cadastrarNota("Soltas/A.md", { materia: "calculo", dificuldade: "media", notebookUrl: "   " });
		assert.equal(storage.fm("Soltas/A.md").notebook_url, "");
	});

	it("rejeita URL que não é http(s) e matéria vazia/reservada, sem tocar na nota", async () => {
		const { motor, storage } = criarAmbienteMotor();
		storage.criarNota("Soltas/A.md", {}, "# a\n");
		const antes = storage.arquivos.get("Soltas/A.md");
		const url = await motor.cadastrarNota("Soltas/A.md", { materia: "x", dificuldade: "media", notebookUrl: "javascript:alert(1)" });
		assert.equal(url.ok, false);
		const vazia = await motor.cadastrarNota("Soltas/A.md", { materia: "   ", dificuldade: "media", notebookUrl: "" });
		assert.equal(vazia.ok, false);
		const reservada = await motor.cadastrarNota("Soltas/A.md", { materia: "__proto__", dificuldade: "media", notebookUrl: "" });
		assert.equal(reservada.ok, false);
		assert.equal(storage.arquivos.get("Soltas/A.md"), antes);
	});

	it("depois de cadastrada, a nota passa a render XP", async () => {
		const { motor, storage } = criarAmbienteMotor();
		storage.criarNota("Soltas/B.md", {}, "# b\n");
		const antes = await motor.concluirSessao({ notePath: "Soltas/B.md", tipoSessao: "revisao" });
		assert.ok(!antes.ok && antes.motivo === "sem-materia");
		await motor.cadastrarNota("Soltas/B.md", { materia: "historia", dificuldade: "facil", notebookUrl: "" });
		const depois = await motor.concluirSessao({ notePath: "Soltas/B.md", tipoSessao: "revisao" });
		assert.ok(depois.ok);
		assert.equal(motor.dados.materias.historia.xp, 25);
	});
});

describe("Fila de Revisão (menor HP primeiro)", () => {
	it("ordena por HP crescente, desempata por menor domínio e ignora notas sem matéria no frontmatter", async () => {
		const { motor, storage } = criarAmbienteMotor();
		nota(storage, "Calculo/Fresca.md", { nivel_dominio: 2, ultima_revisao: HOJE }); // HP 100
		nota(storage, "Calculo/Meia.md", { nivel_dominio: 0, ultima_revisao: atras(1) }); // HP 50
		nota(storage, "Calculo/Zerada.md", { nivel_dominio: 1, ultima_revisao: atras(10) }); // HP 0
		nota(storage, "Calculo/Zerada2.md", { nivel_dominio: 0, ultima_revisao: atras(10) }); // HP 0, domínio menor
		storage.criarNota("Calculo/SoPasta.md", { nivel_dominio: 0 }, "# sem materia no frontmatter\n");
		storage.criarNota("Soltas/Qualquer.md", {}, "# nada\n");

		const fila = await motor.montarFilaRevisao();
		assert.deepEqual(
			fila.map((n) => [n.path, n.hp]),
			[
				["Calculo/Zerada2.md", 0],
				["Calculo/Zerada.md", 0],
				["Calculo/Meia.md", 50],
				["Calculo/Fresca.md", 100],
			],
		);
		assert.equal((await motor.montarFilaRevisao(2)).length, 2);
	});

	it("nota legada sem ultima_revisao entra com HP 100", async () => {
		const { motor, storage } = criarAmbienteMotor();
		nota(storage, "Calculo/Legada.md", { nivel_dominio: 3, ultima_revisao: null });
		const fila = await motor.montarFilaRevisao();
		assert.equal(fila[0].hp, 100);
	});
});
