// T2 (transação em 2 fases, falha parcial mantida pendente, reconciliação serializada),
// T3 (destino de XP), T4 (missões pré-sessão) e T5 (idempotência por sessionId + ultima_sessao_id).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adicionarDiasCivis } from "./dates";
import { MotorEstudo } from "./motor";
import { dadosPadrao } from "./storage";
import { MemoriaStorage, criarAmbienteMotor, type AmbienteMotor } from "./test-helpers";
import type { DadosPlugin, NotaEsperada, TransacaoPendente } from "./types";

const HOJE = "2026-12-01";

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
		"# Nota\nconteúdo de estudo\n",
	);
}

function transacaoManual(sessionId: string, notas: NotaEsperada[], xpGeral = 94): TransacaoPendente {
	return {
		sessionId,
		tipo: "sessao",
		materia: "calculo",
		snapshotGlobal: {
			xpGeral,
			materiaXp: xpGeral,
			streakDias: 1,
			ultimoEstudo: HOJE,
			escudos: 0,
			ultimoMarcoEscudoXp: 0,
			missoesDia: { data: HOJE, resgateConcluido: false, praticaConcluida: true, avancoConcluido: true, bonusReclamado: false },
		},
		notasEsperadas: notas,
		timestamp: 1_700_000_000_000,
	};
}

function esperada(notePath: string, nivel: number, revisao: string | null = HOJE): NotaEsperada {
	return { notePath, expectedNivelDominio: nivel, expectedUltimaRevisao: revisao };
}

/** Semeia o `data.json` (como ficaria após um crash) e carrega o motor a partir dele. */
async function carregarComPendentes(amb: AmbienteMotor, pendentes: TransacaoPendente[], extra: Partial<DadosPlugin> = {}): Promise<void> {
	amb.storage.dadosBrutos = JSON.stringify({ ...dadosPadrao(), transacoesPendentes: pendentes, ...extra });
	await amb.motor.carregar();
}

describe("Sessão — transação atômica em 2 fases (T2)", () => {
	it("conclui a sessão: estado global, matéria, streak, missões, frontmatter e persistência", async () => {
		const { motor, storage } = criarAmbienteMotor({ ids: ["sess-1"] });
		nota(storage, "Calculo/Integrais.md");
		const r = await motor.concluirSessao({ notePath: "Calculo/Integrais.md", tipoSessao: "feynman" });

		assert.ok(r.ok);
		assert.equal(r.sessionId, "sess-1");
		assert.equal(r.xpGanho, 94); // round(75 × 1.25 × 1.0) — exemplo do SPEC
		assert.equal(r.nivelDominioAntes, 0);
		assert.equal(r.nivelDominioDepois, 1);
		assert.equal(r.streakDias, 1);

		const d = motor.dados;
		assert.equal(d.xpGeral, 94);
		assert.equal(d.materias.calculo.xp, 94);
		assert.equal(d.streakDias, 1);
		assert.equal(d.ultimoEstudo, HOJE);
		assert.deepEqual(d.missoesDia, {
			data: HOJE,
			resgateConcluido: false,
			praticaConcluida: true,
			avancoConcluido: true,
			bonusReclamado: false,
		});
		assert.deepEqual(d.sessoesProcessadas, ["sess-1"]);
		assert.deepEqual(d.transacoesPendentes, []);

		const fm = storage.fm("Calculo/Integrais.md");
		assert.equal(fm.nivel_dominio, 1);
		assert.equal(fm.ultima_revisao, HOJE);
		assert.equal(fm.ultima_avaliacao_decaimento, null);
		assert.equal(fm.ultima_sessao_id, "sess-1");

		assert.deepEqual(storage.dadosSalvos(), JSON.parse(JSON.stringify(d)), "disco = memória");
		assert.equal(storage.corpo("Calculo/Integrais.md"), "# Nota\nconteúdo de estudo\n", "o corpo da nota nunca é tocado");
	});

	it("ordem das fases: `pending` é gravado ANTES de qualquer nota e SEM mutar os campos principais", async () => {
		const amb = criarAmbienteMotor({ ids: ["sess-1"] });
		const { motor, storage, relogio } = amb;
		nota(storage, "Calculo/Integrais.md", { nivel_dominio: 2, ultima_revisao: "2026-11-20" });

		const capturas: Array<{ persistido: DadosPlugin; xpMemoria: number; pendentesMemoria: number; marcador: unknown }> = [];
		storage.aoProcessarFrontMatter = (caminho) => {
			capturas.push({
				persistido: storage.dadosSalvos(),
				xpMemoria: motor.dados.xpGeral,
				pendentesMemoria: motor.dados.transacoesPendentes.length,
				marcador: storage.fm(caminho).ultima_sessao_id,
			});
		};
		const r = await motor.concluirSessao({ notePath: "Calculo/Integrais.md", tipoSessao: "exercicios" });
		assert.ok(r.ok);
		assert.equal(capturas.length, 1, "a nota foi escrita exatamente uma vez");
		const captura = capturas[0];

		// Naquele instante (antes de gravar a nota):
		assert.equal(captura.persistido.xpGeral, 0, "disco: xpGeral ainda não mutado");
		assert.equal(captura.xpMemoria, 0, "memória: xpGeral ainda não mutado");
		assert.equal(captura.marcador, null, "a nota ainda não tem o marcador");
		assert.equal(captura.pendentesMemoria, 1);
		assert.equal(captura.persistido.transacoesPendentes.length, 1, "pending já está no data.json");
		assert.deepEqual(captura.persistido.transacoesPendentes[0], {
			sessionId: "sess-1",
			tipo: "sessao",
			materia: "calculo",
			snapshotGlobal: {
				xpGeral: 63, // round(50 × 1.25 × 1.0)
				materiaXp: 63,
				streakDias: 1,
				ultimoEstudo: HOJE,
				escudos: 0,
				ultimoMarcoEscudoXp: 0,
				missoesDia: {
					data: HOJE,
					// HP pré-sessão: nível 2 (I=7), 11 dias sem revisar ⇒ HP 0 < 50 ⇒ Resgate ✓
					resgateConcluido: true,
					praticaConcluida: true,
					avancoConcluido: false, // nível pré-sessão 2
					bonusReclamado: false,
				},
			},
			notasEsperadas: [{ notePath: "Calculo/Integrais.md", expectedNivelDominio: 3, expectedUltimaRevisao: HOJE }],
			timestamp: relogio.agora().getTime(),
		});

		// Depois do commit: pendência removida, snapshot aplicado.
		assert.equal(motor.dados.transacoesPendentes.length, 0);
		assert.equal(motor.dados.xpGeral, 63);
		assert.equal(storage.dadosSalvos().xpGeral, 63);
	});

	it("falha ao gravar a nota ⇒ interrompe sem confirmar, mantém a transação pendente e avisa", async () => {
		const { motor, storage, avisos } = criarAmbienteMotor({ ids: ["sess-1"] });
		nota(storage, "Calculo/A.md");
		storage.falhasEscrita.set("Calculo/A.md", 1);
		const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "feynman" });

		assert.equal(r.ok, false);
		assert.ok(!r.ok);
		assert.equal(r.motivo, "falha-escrita");
		assert.equal(r.sessionId, "sess-1");
		assert.equal(motor.dados.xpGeral, 0, "snapshot NÃO aplicado");
		assert.equal(motor.dados.materias.calculo.xp, 0);
		assert.deepEqual(motor.dados.sessoesProcessadas, []);
		assert.equal(motor.dados.transacoesPendentes.length, 1, "continua pendente em memória");
		assert.equal(storage.dadosSalvos().transacoesPendentes.length, 1, "e no data.json");
		assert.ok(avisos.some((a) => /Calculo\/A\.md/.test(a) && /pendente/.test(a)), "Notice de erro");
		assert.equal(storage.fm("Calculo/A.md").ultima_sessao_id, null);
	});

	it("falha no `saveData` da fase 1 ⇒ nada é alterado (nem nota, nem pendência em memória)", async () => {
		const { motor, storage, avisos } = criarAmbienteMotor({ ids: ["sess-1"] });
		nota(storage, "Calculo/A.md");
		storage.falhaSaveData = 1;
		const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "revisao" });
		assert.ok(!r.ok);
		assert.equal(r.motivo, "falha-persistencia");
		assert.equal(motor.dados.transacoesPendentes.length, 0);
		assert.equal(motor.dados.xpGeral, 0);
		assert.equal(storage.contarChamadas("processFrontMatter"), 0, "nenhuma nota foi escrita");
		assert.equal(avisos.length, 1);
	});

	it("falha no `saveData` do commit ⇒ aplica em memória, avisa e a reconciliação do próximo início NÃO duplica o XP", async () => {
		const amb = criarAmbienteMotor({ ids: ["sess-1"] });
		const { motor, storage } = amb;
		nota(storage, "Calculo/A.md");
		storage.falharNasChamadasDeSave.add(2); // 1ª = pending (ok) · 2ª = commit (falha)
		const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "feynman" });

		assert.ok(r.ok);
		assert.ok(r.avisoPersistencia);
		assert.equal(motor.dados.xpGeral, 94, "memória já confirmada");
		const emDisco = storage.dadosSalvos();
		assert.equal(emDisco.xpGeral, 0, "disco ainda sem o commit");
		assert.equal(emDisco.transacoesPendentes.length, 1, "…mas com a transação pendente");
		assert.equal(storage.fm("Calculo/A.md").ultima_sessao_id, "sess-1", "a nota já foi atualizada");

		// "Reinício": novo motor sobre o mesmo disco.
		const textoAntes = storage.arquivos.get("Calculo/A.md");
		const reinicio = criarAmbienteMotor({ storage, ids: ["sess-2"] });
		await reinicio.motor.carregar();
		assert.equal(reinicio.motor.dados.transacoesPendentes.length, 1);
		assert.equal(await reinicio.motor.reconciliar(), true);
		assert.equal(reinicio.motor.dados.xpGeral, 94, "crédito aplicado uma única vez");
		assert.equal(reinicio.motor.dados.materias.calculo.xp, 94);
		assert.deepEqual(reinicio.motor.dados.sessoesProcessadas, ["sess-1"]);
		assert.equal(reinicio.motor.dados.transacoesPendentes.length, 0);
		assert.equal(storage.arquivos.get("Calculo/A.md"), textoAntes, "nota já marcada: não é reescrita");
		assert.deepEqual(storage.dadosSalvos().sessoesProcessadas, ["sess-1"]);

		// E repetir a reconciliação é inofensivo.
		assert.equal(await reinicio.motor.reconciliar(), true);
		assert.equal(reinicio.motor.dados.xpGeral, 94);
	});

	it("uma sessão pendente que não pode ser reconciliada BLOQUEIA novas sessões; ao destravar, reconcilia e segue", async () => {
		const { motor, storage } = criarAmbienteMotor({ ids: ["s1", "s2"] });
		nota(storage, "Calculo/A.md");
		nota(storage, "Calculo/B.md");
		storage.falhasEscrita.set("Calculo/A.md", 2); // falha na sessão E na 1ª tentativa de reconciliação

		const r1 = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "feynman" });
		assert.ok(!r1.ok && r1.motivo === "falha-escrita");

		const r2 = await motor.concluirSessao({ notePath: "Calculo/B.md", tipoSessao: "revisao" });
		assert.ok(!r2.ok);
		assert.equal(r2.motivo, "pendente");
		assert.equal(motor.dados.xpGeral, 0, "nunca se aplica um snapshot sobre outro pendente");
		assert.equal(storage.fm("Calculo/B.md").ultima_sessao_id, null);

		// Destravado (a falha acabou): a próxima sessão reconcilia a pendente primeiro e depois executa.
		const r3 = await motor.concluirSessao({ notePath: "Calculo/B.md", tipoSessao: "revisao" });
		assert.ok(r3.ok);
		assert.equal(storage.fm("Calculo/A.md").ultima_sessao_id, "s1", "a pendente foi reconciliada");
		assert.equal(motor.dados.xpGeral, 94 + 31, "snapshot antigo + sessão nova, em ordem, sem sobrescrita");
		assert.deepEqual(motor.dados.sessoesProcessadas, ["s1", "s2"]);
		assert.equal(motor.dados.transacoesPendentes.length, 0);
	});
});

describe("Destino de XP por modo (T3)", () => {
	const casos: Array<["revisao" | "exercicios" | "feynman" | "simulado", number, string]> = [
		["revisao", 31, "Revisão manual (25)"],
		["exercicios", 63, "Kumon = exercicios (50)"],
		["feynman", 94, "Feynman = feynman (75)"],
		["simulado", 188, "Prova = simulado (150)"],
	];
	for (const [tipo, xp, rotulo] of casos) {
		it(`${rotulo} ⇒ +${xp} em xpGeral e na matéria da nota`, async () => {
			const { motor, storage } = criarAmbienteMotor();
			nota(storage, "Calculo/A.md");
			const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: tipo });
			assert.ok(r.ok);
			assert.equal(r.xpGanho, xp);
			assert.equal(motor.dados.xpGeral, xp);
			assert.equal(motor.dados.materias.calculo.xp, xp);
		});
	}

	it("o XP vai para a matéria da NOTA (frontmatter), criando-a se necessário; outras matérias não mudam", async () => {
		const { motor, storage } = criarAmbienteMotor();
		nota(storage, "Fisica/Cinematica.md", { materia: "fisica" });
		const r = await motor.concluirSessao({ notePath: "Fisica/Cinematica.md", tipoSessao: "feynman" });
		assert.ok(r.ok);
		assert.equal(motor.dados.materias.fisica.xp, 94);
		assert.equal(motor.dados.materias.calculo.xp, 0);
		assert.equal(motor.dados.xpGeral, 94);
	});

	it("o combo cresce com o streak RESULTANTE: dias consecutivos 63 → 66 → 69", async () => {
		const { motor, storage, relogio } = criarAmbienteMotor({ dia: "2026-12-01" });
		nota(storage, "Calculo/A.md", { nivel_dominio: 0, ultima_revisao: "2026-12-01" });
		const xp: number[] = [];
		for (const dia of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
			relogio.definir(dia);
			const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "exercicios" });
			assert.ok(r.ok);
			xp.push(r.xpGanho);
		}
		assert.deepEqual(xp, [63, 66, 69]); // 62.5 · 62.5×1.05 · 62.5×1.1
		assert.equal(motor.dados.streakDias, 3);
		assert.equal(motor.dados.xpGeral, 63 + 66 + 69);
	});

	it("dificuldade da sessão sobrepõe o frontmatter (sessão > frontmatter)", async () => {
		const { motor, storage } = criarAmbienteMotor();
		nota(storage, "Calculo/A.md", { dificuldade: "facil" });
		const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "exercicios", dificuldade: "dificil" });
		assert.ok(r.ok);
		assert.equal(r.xpGanho, 75); // 50 × 1.5
	});

	it("dificuldade inválida no frontmatter ⇒ 'media' com aviso", async () => {
		const { motor, storage, avisos } = criarAmbienteMotor();
		nota(storage, "Calculo/A.md", { dificuldade: "impossível" });
		const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "exercicios" });
		assert.ok(r.ok);
		assert.equal(r.xpGanho, 63);
		assert.ok(avisos.some((a) => /dificuldade inválida/.test(a)));
	});

	it("matéria pela regra de pasta quando o frontmatter não define (frontmatter > pasta)", async () => {
		const { motor, storage } = criarAmbienteMotor();
		storage.criarNota("Calculo/SoPasta.md", { nivel_dominio: 0 }, "# x\n");
		const r = await motor.concluirSessao({ notePath: "Calculo/SoPasta.md", tipoSessao: "revisao" });
		assert.ok(r.ok);
		assert.equal(r.materia, "calculo");
		assert.equal(motor.dados.materias.calculo.xp, 31);
	});

	it("sem matéria (frontmatter nem pasta) ⇒ Notice orientando o cadastro, ZERO XP parcial e nada gravado", async () => {
		const { motor, storage, avisos } = criarAmbienteMotor();
		storage.criarNota("Soltas/SemMateria.md", { nivel_dominio: 1 }, "# x\n");
		const antes = storage.arquivos.get("Soltas/SemMateria.md");
		const r = await motor.concluirSessao({ notePath: "Soltas/SemMateria.md", tipoSessao: "feynman" });
		assert.ok(!r.ok);
		assert.equal(r.motivo, "sem-materia");
		assert.ok(avisos.some((a) => /Cadastrar Nota no Study RPG/.test(a)));
		assert.equal(motor.dados.xpGeral, 0);
		assert.equal(motor.dados.transacoesPendentes.length, 0);
		assert.equal(storage.contarChamadas("saveData"), 0);
		assert.equal(storage.arquivos.get("Soltas/SemMateria.md"), antes);
	});

	it("nota inexistente e tipo de sessão inválido são recusados sem efeitos", async () => {
		const { motor, storage } = criarAmbienteMotor();
		const a = await motor.concluirSessao({ notePath: "Calculo/Fantasma.md", tipoSessao: "revisao" });
		assert.ok(!a.ok && a.motivo === "nota-inexistente");
		nota(storage, "Calculo/A.md");
		// @ts-expect-error tipo inválido de propósito
		const b = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "inexistente" });
		assert.ok(!b.ok && b.motivo === "invalido");
		assert.equal(storage.contarChamadas("saveData"), 0);
	});

	it("preverSessao usa EXATAMENTE o mesmo cálculo da transação", async () => {
		const { motor, storage } = criarAmbienteMotor();
		nota(storage, "Calculo/A.md", { dificuldade: "dificil" });
		const n = await motor.lerNota("Calculo/A.md");
		assert.ok(n);
		const previsto = motor.preverSessao(n, "feynman");
		assert.ok(previsto);
		const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "feynman" });
		assert.ok(r.ok);
		assert.equal(previsto.xpGanho, r.xpGanho);
		assert.deepEqual(previsto.snapshot, {
			xpGeral: motor.dados.xpGeral,
			materiaXp: motor.dados.materias.calculo.xp,
			streakDias: motor.dados.streakDias,
			ultimoEstudo: motor.dados.ultimoEstudo,
			escudos: motor.dados.escudos,
			ultimoMarcoEscudoXp: motor.dados.ultimoMarcoEscudoXp,
			missoesDia: motor.dados.missoesDia,
		});
	});
});

describe("Missões Diárias avaliadas sobre o estado PRÉ-sessão (T4)", () => {
	it("Resgate usa o HP de ANTES (a nota volta a 100% depois da sessão)", async () => {
		const { motor, storage } = criarAmbienteMotor();
		// nível 3 (I=15), revisada há 10 dias ⇒ HP = round(100 − 10/15·100) = 33 < 50
		nota(storage, "Calculo/Velha.md", { nivel_dominio: 3, ultima_revisao: "2026-11-21" });
		const r = await motor.concluirSessao({ notePath: "Calculo/Velha.md", tipoSessao: "revisao" });
		assert.ok(r.ok);
		assert.equal(storage.fm("Calculo/Velha.md").nivel_dominio, 4);
		assert.equal(storage.fm("Calculo/Velha.md").ultima_revisao, HOJE); // HP agora seria 100
		assert.deepEqual(r.missoesNovas, ["resgate"]);
		assert.equal(motor.dados.missoesDia.resgateConcluido, true);
		assert.equal(motor.dados.missoesDia.praticaConcluida, false);
		assert.equal(motor.dados.missoesDia.avancoConcluido, false, "nível pré-sessão 3 não é 0/1");
	});

	it("HP_antes exatamente 50 NÃO é Resgate (estritamente < 50), mas Avanço vale para nível 0", async () => {
		const { motor, storage } = criarAmbienteMotor();
		// nível 0 (I=2), revisada ontem ⇒ HP 50
		nota(storage, "Calculo/Meia.md", { nivel_dominio: 0, ultima_revisao: "2026-11-30" });
		const r = await motor.concluirSessao({ notePath: "Calculo/Meia.md", tipoSessao: "revisao" });
		assert.ok(r.ok);
		assert.deepEqual(r.missoesNovas, ["avanco"]);
		assert.equal(motor.dados.missoesDia.resgateConcluido, false);
	});

	it("Prática (Kumon/Feynman) e Avanço (nível 0/1) em uma sessão; revisão manual não conta como Prática", async () => {
		const { motor, storage } = criarAmbienteMotor();
		nota(storage, "Calculo/A.md", { nivel_dominio: 1 });
		const r1 = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "revisao" });
		assert.ok(r1.ok);
		assert.deepEqual(r1.missoesNovas, ["avanco"]);
		const r2 = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "exercicios" }); // agora nível 2
		assert.ok(r2.ok);
		assert.deepEqual(r2.missoesNovas, ["pratica"]);
	});

	it("bônus: libera ao concluir as 3, é resgatado uma única vez e soma SÓ em xpGeral", async () => {
		const { motor, storage, relogio } = criarAmbienteMotor();
		nota(storage, "Calculo/Velha.md", { nivel_dominio: 3, ultima_revisao: "2026-11-21" });
		nota(storage, "Calculo/Nova.md", { nivel_dominio: 0 });

		const antes = await motor.resgatarBonusMissoes();
		assert.ok(!antes.ok && antes.motivo === "incompleto");

		await motor.concluirSessao({ notePath: "Calculo/Velha.md", tipoSessao: "revisao" }); // Resgate
		const parcial = await motor.resgatarBonusMissoes();
		assert.ok(!parcial.ok && parcial.motivo === "incompleto");

		await motor.concluirSessao({ notePath: "Calculo/Nova.md", tipoSessao: "exercicios" }); // Prática + Avanço
		assert.equal(motor.dados.missoesDia.bonusReclamado, false, "completar as 3 não credita sozinho");
		const xpAntes = motor.dados.xpGeral;
		const materiaAntes = motor.dados.materias.calculo.xp;

		const ok = await motor.resgatarBonusMissoes();
		assert.ok(ok.ok);
		assert.equal(ok.xp, 50);
		assert.equal(motor.dados.xpGeral, xpAntes + 50);
		assert.equal(motor.dados.materias.calculo.xp, materiaAntes, "o bônus NÃO soma em nenhuma matéria");
		assert.equal(motor.dados.missoesDia.bonusReclamado, true);
		assert.equal(storage.dadosSalvos().xpGeral, xpAntes + 50, "persistido");

		const dobro = await motor.resgatarBonusMissoes();
		assert.ok(!dobro.ok && dobro.motivo === "ja-reclamado");
		assert.equal(motor.dados.xpGeral, xpAntes + 50);

		// Dia seguinte: missões resetam e o bônus volta a ser possível depois de novas 3 missões.
		relogio.definir("2026-12-02");
		const novoDia = await motor.resgatarBonusMissoes();
		assert.ok(!novoDia.ok && novoDia.motivo === "incompleto");
	});

	it("o bônus conta para os marcos de escudo (480 + 50 ⇒ 1 escudo)", async () => {
		const amb = criarAmbienteMotor({
			dados: {
				xpGeral: 480,
				missoesDia: { data: HOJE, resgateConcluido: true, praticaConcluida: true, avancoConcluido: true, bonusReclamado: false },
			},
		});
		const r = await amb.motor.resgatarBonusMissoes();
		assert.ok(r.ok);
		assert.equal(amb.motor.dados.xpGeral, 530);
		assert.equal(amb.motor.dados.escudos, 1);
		assert.equal(amb.motor.dados.ultimoMarcoEscudoXp, 500);
	});

	it("escudos e streak vêm do snapshot (cruzar 500 XP numa sessão concede escudo)", async () => {
		const { motor, storage } = criarAmbienteMotor({ dados: { xpGeral: 480, streakDias: 0 } });
		nota(storage, "Calculo/A.md");
		const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "feynman" });
		assert.ok(r.ok);
		assert.equal(r.escudosGanhos, 1);
		assert.equal(motor.dados.escudos, 1);
		assert.equal(motor.dados.ultimoMarcoEscudoXp, 500);
		assert.equal(r.nivelGeralAntes, 3);
		assert.equal(r.nivelGeralDepois, 3);
	});
});

describe("Idempotência por sessionId + ultima_sessao_id (T5)", () => {
	it("sessionId colidente com sessoesProcessadas é regerado (laço até ser único)", async () => {
		let chamadas = 0;
		const sequencia = ["dup", "dup", "livre"];
		const { motor, storage } = criarAmbienteMotor({
			dados: { sessoesProcessadas: ["dup"] },
			depsExtra: { gerarId: () => sequencia[Math.min(chamadas++, sequencia.length - 1)] },
		});
		nota(storage, "Calculo/A.md");
		const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "feynman" });
		assert.ok(r.ok);
		assert.equal(r.sessionId, "livre");
		assert.equal(chamadas, 3);
		assert.deepEqual(motor.dados.sessoesProcessadas, ["dup", "livre"]);
	});

	it("gerador defeituoso (sempre colide) não trava: falha limpa, sem nenhum efeito", async () => {
		const { motor, storage } = criarAmbienteMotor({
			dados: { sessoesProcessadas: ["dup"] },
			depsExtra: { gerarId: () => "dup" },
		});
		nota(storage, "Calculo/A.md");
		const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "feynman" });
		assert.ok(!r.ok);
		assert.equal(r.motivo, "erro");
		assert.equal(motor.dados.transacoesPendentes.length, 0);
		assert.equal(storage.contarChamadas("saveData"), 0);
	});

	it("sessoesProcessadas guarda só os últimos 100 IDs (FIFO: shift ao inserir o 101º)", async () => {
		const ids = Array.from({ length: 100 }, (_, i) => `antigo-${i}`);
		const { motor, storage } = criarAmbienteMotor({ dados: { sessoesProcessadas: ids }, ids: ["novo"] });
		nota(storage, "Calculo/A.md");
		const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "revisao" });
		assert.ok(r.ok);
		const hist = motor.dados.sessoesProcessadas;
		assert.equal(hist.length, 100);
		assert.equal(hist[0], "antigo-1", "o mais antigo saiu");
		assert.equal(hist[99], "novo");
	});

	it("cada sessão concluída recebe um sessionId distinto e grava seu marcador na nota", async () => {
		const { motor, storage } = criarAmbienteMotor({ ids: ["a", "b"] });
		nota(storage, "Calculo/A.md");
		await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "revisao" });
		assert.equal(storage.fm("Calculo/A.md").ultima_sessao_id, "a");
		await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "revisao" });
		assert.equal(storage.fm("Calculo/A.md").ultima_sessao_id, "b");
		assert.deepEqual(motor.dados.sessoesProcessadas, ["a", "b"]);
	});
});

describe("Reconciliação determinística no onload (T2)", () => {
	it("crash após a fase 1: aplica TODAS as notas esperadas e depois o snapshot, uma única vez", async () => {
		const amb = criarAmbienteMotor();
		const { motor, storage } = amb;
		nota(storage, "Calculo/A.md", { nivel_dominio: 0, ultima_revisao: "2026-11-01" });
		nota(storage, "Calculo/B.md", { nivel_dominio: 1, ultima_revisao: "2026-11-01" });
		nota(storage, "Calculo/C.md", { nivel_dominio: 2, ultima_revisao: "2026-11-01" });
		await carregarComPendentes(amb, [
			transacaoManual("crash-1", [esperada("Calculo/A.md", 1), esperada("Calculo/B.md", 2), esperada("Calculo/C.md", 3)]),
		]);

		assert.equal(await motor.reconciliar(), true);
		for (const [caminho, nivel] of [
			["Calculo/A.md", 1],
			["Calculo/B.md", 2],
			["Calculo/C.md", 3],
		] as const) {
			const fm = storage.fm(caminho);
			assert.equal(fm.nivel_dominio, nivel, caminho);
			assert.equal(fm.ultima_revisao, HOJE, caminho);
			assert.equal(fm.ultima_avaliacao_decaimento, null, caminho);
			assert.equal(fm.ultima_sessao_id, "crash-1", caminho);
		}
		assert.equal(motor.dados.xpGeral, 94);
		assert.equal(motor.dados.materias.calculo.xp, 94);
		assert.equal(motor.dados.streakDias, 1);
		assert.deepEqual(motor.dados.sessoesProcessadas, ["crash-1"]);
		assert.deepEqual(motor.dados.transacoesPendentes, []);
		assert.deepEqual(storage.dadosSalvos().sessoesProcessadas, ["crash-1"]);
		assert.equal(storage.dadosSalvos().xpGeral, 94);
	});

	it("verifica cada nota individualmente: só atualiza a que ainda não tem o marcador nem os valores esperados", async () => {
		const amb = criarAmbienteMotor();
		const { motor, storage } = amb;
		// A: já atualizada (marcador). B: valores já coincidem (sem marcador). C: pendente de fato.
		nota(storage, "Calculo/A.md", { nivel_dominio: 1, ultima_revisao: HOJE, ultima_sessao_id: "crash-2" });
		nota(storage, "Calculo/B.md", { nivel_dominio: 2, ultima_revisao: HOJE, ultima_sessao_id: null });
		nota(storage, "Calculo/C.md", { nivel_dominio: 0, ultima_revisao: "2026-11-01" });
		const textoA = storage.arquivos.get("Calculo/A.md");
		const textoB = storage.arquivos.get("Calculo/B.md");
		await carregarComPendentes(amb, [
			transacaoManual("crash-2", [esperada("Calculo/A.md", 1), esperada("Calculo/B.md", 2), esperada("Calculo/C.md", 1)]),
		]);

		assert.equal(await motor.reconciliar(), true);
		assert.equal(storage.arquivos.get("Calculo/A.md"), textoA, "A intacta");
		assert.equal(storage.arquivos.get("Calculo/B.md"), textoB, "B intacta (valores já coincidem)");
		assert.equal(storage.fm("Calculo/C.md").ultima_sessao_id, "crash-2");
		assert.equal(storage.fm("Calculo/C.md").nivel_dominio, 1);
		assert.equal(motor.dados.xpGeral, 94);
	});

	it("apenas arquivos comprovadamente inexistentes (fileExists === false) são ignorados", async () => {
		const amb = criarAmbienteMotor();
		const { motor, storage } = amb;
		nota(storage, "Calculo/A.md", { nivel_dominio: 0, ultima_revisao: "2026-11-01" });
		await carregarComPendentes(amb, [transacaoManual("crash-3", [esperada("Calculo/Apagada.md", 2), esperada("Calculo/A.md", 1)])]);

		assert.equal(await motor.reconciliar(), true);
		assert.equal(storage.fm("Calculo/A.md").ultima_sessao_id, "crash-3");
		assert.equal(motor.dados.xpGeral, 94, "o snapshot foi aplicado mesmo com uma nota apagada");
		assert.equal(motor.dados.transacoesPendentes.length, 0);
		assert.equal(storage.contarChamadas("processFrontMatter:Calculo/Apagada.md"), 0, "nem tenta escrever no que não existe");
	});

	it("erro em fileExists NÃO é 'inexistente': interrompe, mantém pendente e NÃO aplica o snapshot", async () => {
		const amb = criarAmbienteMotor();
		const { motor, storage, avisos } = amb;
		nota(storage, "Calculo/A.md", { nivel_dominio: 0, ultima_revisao: "2026-11-01" });
		nota(storage, "Calculo/B.md", { nivel_dominio: 0, ultima_revisao: "2026-11-01" });
		nota(storage, "Calculo/C.md", { nivel_dominio: 0, ultima_revisao: "2026-11-01" });
		await carregarComPendentes(amb, [
			transacaoManual("crash-4", [esperada("Calculo/A.md", 1), esperada("Calculo/B.md", 1), esperada("Calculo/C.md", 1)]),
		]);
		storage.falhasFileExists.add("Calculo/B.md");

		assert.equal(await motor.reconciliar(), false);
		assert.equal(storage.fm("Calculo/A.md").ultima_sessao_id, "crash-4", "as anteriores à falha já foram aplicadas");
		assert.equal(storage.fm("Calculo/B.md").ultima_sessao_id, null);
		assert.equal(storage.fm("Calculo/C.md").ultima_sessao_id, null, "interrompe imediatamente: C não é tocada");
		assert.equal(motor.dados.xpGeral, 0, "snapshot não aplicado");
		assert.equal(motor.dados.transacoesPendentes.length, 1);
		assert.ok(avisos.some((a) => /Calculo\/B\.md/.test(a)));

		// Destravado: a reconciliação seguinte conclui sem duplicar nada.
		storage.falhasFileExists.clear();
		assert.equal(await motor.reconciliar(), true);
		assert.equal(storage.fm("Calculo/B.md").ultima_sessao_id, "crash-4");
		assert.equal(storage.fm("Calculo/C.md").ultima_sessao_id, "crash-4");
		assert.equal(motor.dados.xpGeral, 94);
		assert.deepEqual(motor.dados.sessoesProcessadas, ["crash-4"]);
	});

	it("falha de escrita em uma nota interrompe a reconciliação e mantém o item pendente", async () => {
		const amb = criarAmbienteMotor();
		const { motor, storage } = amb;
		nota(storage, "Calculo/A.md", { nivel_dominio: 0, ultima_revisao: "2026-11-01" });
		nota(storage, "Calculo/B.md", { nivel_dominio: 0, ultima_revisao: "2026-11-01" });
		await carregarComPendentes(amb, [transacaoManual("crash-5", [esperada("Calculo/A.md", 1), esperada("Calculo/B.md", 1)])]);
		storage.falhasEscrita.set("Calculo/B.md", 1);

		assert.equal(await motor.reconciliar(), false);
		assert.equal(motor.dados.xpGeral, 0);
		assert.equal(motor.dados.transacoesPendentes.length, 1);
		assert.equal(storage.dadosSalvos().transacoesPendentes.length, 1);

		assert.equal(await motor.reconciliar(), true);
		assert.equal(motor.dados.xpGeral, 94);
		assert.equal(motor.dados.transacoesPendentes.length, 0);
	});

	it("é idempotente: reconciliar de novo não repete XP; sessionId já processado não reaplica o snapshot", async () => {
		const amb = criarAmbienteMotor();
		const { motor, storage } = amb;
		nota(storage, "Calculo/A.md", { nivel_dominio: 0, ultima_revisao: "2026-11-01" });
		await carregarComPendentes(amb, [transacaoManual("crash-6", [esperada("Calculo/A.md", 1)])]);
		assert.equal(await motor.reconciliar(), true);
		assert.equal(await motor.reconciliar(), true);
		assert.equal(motor.dados.xpGeral, 94);
		assert.deepEqual(motor.dados.sessoesProcessadas, ["crash-6"]);

		// Variante: o ID já consta em sessoesProcessadas, mas a pendência sobrou ⇒ remove sem reaplicar o snapshot.
		const outro = criarAmbienteMotor();
		nota(outro.storage, "Calculo/A.md", { nivel_dominio: 0, ultima_revisao: "2026-11-01" });
		await carregarComPendentes(outro, [transacaoManual("crash-7", [esperada("Calculo/A.md", 1)], 94)], {
			sessoesProcessadas: ["crash-7"],
			xpGeral: 500,
		});
		assert.equal(await outro.motor.reconciliar(), true);
		assert.equal(outro.motor.dados.xpGeral, 500, "snapshot NÃO reaplicado (já processado)");
		assert.equal(outro.motor.dados.transacoesPendentes.length, 0);
		assert.deepEqual(outro.motor.dados.sessoesProcessadas, ["crash-7"], "sem duplicar o ID");
	});

	it("várias pendências são reconciliadas em série, na ordem; falha na 1ª impede a 2ª", async () => {
		const amb = criarAmbienteMotor();
		const { motor, storage } = amb;
		nota(storage, "Calculo/A.md", { nivel_dominio: 0, ultima_revisao: "2026-11-01" });
		nota(storage, "Calculo/B.md", { nivel_dominio: 0, ultima_revisao: "2026-11-01" });
		await carregarComPendentes(amb, [
			transacaoManual("t1", [esperada("Calculo/A.md", 1)], 94),
			transacaoManual("t2", [esperada("Calculo/B.md", 1)], 200),
		]);
		storage.falhasEscrita.set("Calculo/A.md", 1);
		assert.equal(await motor.reconciliar(), false);
		assert.equal(storage.fm("Calculo/B.md").ultima_sessao_id, null, "t2 só roda depois de t1 ter sucesso");
		assert.equal(motor.dados.xpGeral, 0);

		assert.equal(await motor.reconciliar(), true);
		assert.deepEqual(motor.dados.sessoesProcessadas, ["t1", "t2"]);
		assert.equal(motor.dados.xpGeral, 200, "snapshots absolutos aplicados em ordem");
		const ordem = storage.finalizadas.filter((c) => c.startsWith("processFrontMatter:Calculo/"));
		assert.ok(ordem.indexOf("processFrontMatter:Calculo/A.md") < ordem.lastIndexOf("processFrontMatter:Calculo/B.md"));
	});

	it("inicializar(): reconciliação ANTES do decaimento (nota stale pendente não é rebaixada)", async () => {
		const amb = criarAmbienteMotor();
		const { motor, storage } = amb;
		// Nota antiga que o decaimento rebaixaria; a transação pendente a eleva e renova a revisão.
		nota(storage, "Calculo/A.md", { nivel_dominio: 3, ultima_revisao: "2026-10-01" });
		await carregarComPendentes(amb, [transacaoManual("crash-8", [esperada("Calculo/A.md", 4)])]);
		await motor.inicializar();
		const fm = storage.fm("Calculo/A.md");
		assert.equal(fm.nivel_dominio, 4);
		assert.equal(fm.ultima_revisao, HOJE);
		assert.equal(fm.ultima_avaliacao_decaimento, null, "o decaimento não rebaixou a nota");
		assert.equal(storage.contarChamadas("processFrontMatter:Calculo/A.md"), 1, "uma única escrita (a da reconciliação)");
	});
});

describe("Serialização completa: transactionQueue única (T2)", () => {
	it("duas sessões simultâneas na MESMA nota rodam em série: níveis 0→1→2 e XP somado", async () => {
		const { motor, storage } = criarAmbienteMotor({ ids: ["s1", "s2"] });
		storage.atrasoMs = 3;
		nota(storage, "Calculo/A.md", { nivel_dominio: 0 });
		const [r1, r2] = await Promise.all([
			motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "exercicios" }),
			motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "exercicios" }),
		]);
		assert.ok(r1.ok && r2.ok);
		assert.equal(r1.nivelDominioAntes, 0);
		assert.equal(r1.nivelDominioDepois, 1);
		assert.equal(r2.nivelDominioAntes, 1, "a 2ª enxerga o resultado da 1ª (sem corrida de leitura)");
		assert.equal(r2.nivelDominioDepois, 2);
		assert.equal(storage.fm("Calculo/A.md").nivel_dominio, 2);
		assert.equal(storage.fm("Calculo/A.md").ultima_sessao_id, "s2");
		assert.equal(motor.dados.xpGeral, 63 + 63);
		assert.deepEqual(motor.dados.sessoesProcessadas, ["s1", "s2"]);
		assert.equal(storage.maxAtivos, 1);
		assert.equal(motor.dados.streakDias, 1, "streak avaliado uma vez por dia");
	});

	it("sessão, decaimento, sessão, reconciliação e bônus enfileirados juntos executam em ordem estrita", async () => {
		const { motor, storage } = criarAmbienteMotor({ ids: ["sA", "sB"] });
		storage.atrasoMs = 2;
		nota(storage, "Calculo/A.md", { nivel_dominio: 0 });
		nota(storage, "Calculo/B.md", { nivel_dominio: 0 });
		nota(storage, "Calculo/Velha.md", { nivel_dominio: 3, ultima_revisao: "2026-10-01" }); // decai

		const resultados = await Promise.all([
			motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "revisao" }),
			motor.varrerDecaimento(),
			motor.concluirSessao({ notePath: "Calculo/B.md", tipoSessao: "revisao" }),
			motor.reconciliar(),
			motor.resgatarBonusMissoes(),
		]);
		assert.ok((resultados[0] as { ok: boolean }).ok);
		assert.deepEqual((resultados[1] as { decaidas: string[] }).decaidas, ["Calculo/Velha.md"]);
		assert.ok((resultados[2] as { ok: boolean }).ok);
		assert.equal(resultados[3], true);
		assert.equal((resultados[4] as { ok: boolean }).ok, false); // 3 missões ainda incompletas

		const ordem = storage.finalizadas.filter((c) => c.startsWith("processFrontMatter:"));
		const iA = ordem.indexOf("processFrontMatter:Calculo/A.md");
		const iVelha = ordem.indexOf("processFrontMatter:Calculo/Velha.md");
		const iB = ordem.indexOf("processFrontMatter:Calculo/B.md");
		assert.ok(iA >= 0 && iVelha >= 0 && iB >= 0);
		assert.ok(iA < iVelha && iVelha < iB, `ordem inesperada: ${ordem.join(" → ")}`);
		assert.equal(storage.maxAtivos, 1, "nunca duas escritas simultâneas entre operações");
		assert.equal(motor.dados.xpGeral, 31 + 31);
	});
});

describe("schemaVersion > 2 (futuro) bloqueia TODAS as mutações (T2)", () => {
	it("nenhuma operação grava; o aviso de plugin desatualizado é emitido", async () => {
		const amb = criarAmbienteMotor();
		const { motor, storage, avisos } = amb;
		nota(storage, "Calculo/A.md");
		nota(storage, "Calculo/Velha.md", { nivel_dominio: 3, ultima_revisao: "2026-10-01" });
		storage.dadosBrutos = JSON.stringify({ ...dadosPadrao(), schemaVersion: 3, xpGeral: 321 });
		const bruto = storage.dadosBrutos;
		await motor.carregar();
		assert.equal(motor.bloqueado, true);
		assert.ok(avisos.some((a) => /desatualizado/.test(a)));
		const textoA = storage.arquivos.get("Calculo/A.md");
		const textoVelha = storage.arquivos.get("Calculo/Velha.md");

		const sessao = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "feynman" });
		assert.ok(!sessao.ok && sessao.motivo === "bloqueado");
		const bonus = await motor.resgatarBonusMissoes();
		assert.ok(!bonus.ok && bonus.motivo === "bloqueado");
		const varredura = await motor.varrerDecaimento();
		assert.deepEqual(varredura.decaidas, []);
		assert.equal(await motor.reconciliar(), false);
		assert.equal(await motor.aplicarRegrasPasta("Calculo/A.md"), false);
		assert.equal(await motor.atualizarDados((d) => void (d.escudos = 2)), false);
		const cadastro = await motor.cadastrarNota("Calculo/A.md", { materia: "x", dificuldade: "facil", notebookUrl: "" });
		assert.equal(cadastro.ok, false);
		await motor.persistir();

		assert.equal(storage.contarChamadas("saveData"), 0, "o data.json mais novo nunca é sobrescrito");
		assert.equal(storage.dadosBrutos, bruto);
		assert.equal(storage.arquivos.get("Calculo/A.md"), textoA);
		assert.equal(storage.arquivos.get("Calculo/Velha.md"), textoVelha);
		assert.equal(motor.dados.xpGeral, 321, "ainda exibe os dados para leitura");
	});
});

describe("Integração: data.json corrompido → recuperação → primeira gravação", () => {
	it("o backup preserva o arquivo ruim e a 1ª sessão grava um data.json válido", async () => {
		const { motor, storage } = criarAmbienteMotor({ ids: ["s1"] });
		nota(storage, "Calculo/A.md");
		storage.dadosBrutos = "{ corrompido";
		const carga = await motor.carregar();
		assert.equal(carga.origem, "recuperado");
		const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "feynman" });
		assert.ok(r.ok);
		assert.equal(storage.dadosSalvos().xpGeral, 94);
		assert.equal(storage.arquivos.get(carga.backup as string), "{ corrompido");
	});
});

describe("Ouvintes de mudança e atualizarDados", () => {
	it("notifica após o commit e permite cancelar a inscrição", async () => {
		const { motor, storage } = criarAmbienteMotor();
		nota(storage, "Calculo/A.md");
		let chamadas = 0;
		const cancelar = motor.escutar(() => chamadas++);
		await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "revisao" });
		assert.ok(chamadas >= 1);
		const visto = chamadas;
		cancelar();
		await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "revisao" });
		assert.equal(chamadas, visto);
	});

	it("atualizarDados aplica e persiste; falha de gravação devolve false com aviso", async () => {
		const { motor, storage, avisos } = criarAmbienteMotor();
		assert.equal(await motor.atualizarDados((d) => void (d.diaFolgaSemana = 6)), true);
		assert.equal(storage.dadosSalvos().diaFolgaSemana, 6);
		storage.falhaSaveData = 1;
		assert.equal(await motor.atualizarDados((d) => void (d.diaFolgaSemana = 0)), false);
		assert.ok(avisos.some((a) => /não foi possível salvar/.test(a)));
	});
});

// Garante que o tipo exportado é utilizável por consumidores (UI) sem importar o runtime do Obsidian.
describe("API pública", () => {
	it("MotorEstudo é instanciável com adaptadores em memória", () => {
		const amb = criarAmbienteMotor();
		assert.ok(amb.motor instanceof MotorEstudo);
		assert.equal(amb.motor.hoje(), adicionarDiasCivis(HOJE, 0));
	});
});
