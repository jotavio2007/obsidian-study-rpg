// T2 (transação em 2 fases, falha parcial mantida pendente, reconciliação serializada),
// T3 (destino de XP), T4 (missões pré-sessão) e T5 (idempotência por sessionId + ultima_sessao_id).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { criarAmbienteMotor } from "./test-helpers";
import type { DadosPlugin } from "./types";
import { HOJE, nota } from "./test-helpers-motor";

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
