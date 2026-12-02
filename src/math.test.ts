// T3 (fórmulas exatas) e T4 (missões avaliadas sobre o estado PRÉ-sessão) — módulo puro, testado diretamente.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	BONUS_MISSOES_XP,
	INTERVALOS_DIAS,
	XP_BASE,
	aplicarMarcosEscudo,
	aprovadoNaProva,
	avaliarDecaimento,
	avaliarMissoes,
	avaliarStreak,
	bonusPromocao,
	calcularHp,
	calcularXpGanho,
	clampNivelDominio,
	intervaloIdeal,
	missoesVazias,
	multiplicadorCombo,
	nivelPorXp,
	planejarGlobal,
	progressoNivel,
	resetarMissoesSeNecessario,
	todasMissoesConcluidas,
	xpDoNivel,
	type EstadoGlobalLeitura,
} from "./math";
import { adicionarDiasCivis } from "./dates";

function perto(real: number, esperado: number, tolerancia = 1e-9): void {
	assert.ok(Math.abs(real - esperado) <= tolerancia, `${real} ≠ ${esperado}`);
}

function estadoBase(sobrescrever: Partial<EstadoGlobalLeitura> = {}): EstadoGlobalLeitura {
	return {
		xpGeral: 0,
		streakDias: 0,
		ultimoEstudo: null,
		escudos: 0,
		ultimoMarcoEscudoXp: 0,
		diaFolgaSemana: null,
		missoesDia: missoesVazias(null),
		materias: {},
		...sobrescrever,
	};
}

describe("constantes do SPEC", () => {
	it("XP_base e intervalos", () => {
		assert.deepEqual({ ...XP_BASE }, { revisao: 25, exercicios: 50, feynman: 75, simulado: 150 });
		assert.deepEqual([...INTERVALOS_DIAS], [2, 3, 7, 15, 30, 60]);
		assert.equal(BONUS_MISSOES_XP, 50);
	});
});

describe("M_combo = min(1.5, 1.0 + max(0, streak - 1) * 0.05)", () => {
	it("streak 0 e 1 não dão bônus; cresce 5% por dia; teto de 1.5", () => {
		assert.equal(multiplicadorCombo(0), 1);
		assert.equal(multiplicadorCombo(1), 1);
		perto(multiplicadorCombo(2), 1.05);
		perto(multiplicadorCombo(3), 1.1);
		perto(multiplicadorCombo(5), 1.2);
		assert.equal(multiplicadorCombo(11), 1.5);
		assert.equal(multiplicadorCombo(12), 1.5);
		assert.equal(multiplicadorCombo(500), 1.5);
	});
});

describe("XP_ganho = Math.round(XP_base * M_dificuldade * M_combo)", () => {
	const casos: Array<[number, "facil" | "media" | "dificil", number, number]> = [
		[25, "facil", 1, 25],
		[25, "media", 1, 31], // 31.25
		[25, "dificil", 1, 38], // 37.5 → arredonda para cima
		[50, "media", 1, 63], // 62.5
		[75, "media", 1, 94], // 93.75 (exemplo do SPEC §2.3)
		[150, "media", 1, 188], // 187.5
		[150, "dificil", 12, 338], // 150 * 1.5 * 1.5 = 337.5 (combo no teto)
		[50, "dificil", 3, 83], // 50 * 1.5 * 1.1
		[50, "media", 5, 75],
		[75, "dificil", 7, 146], // 146.25
		[150, "facil", 2, 158], // 157.5
	];
	for (const [base, dificuldade, streak, esperado] of casos) {
		it(`base ${base} · ${dificuldade} · streak ${streak} ⇒ ${esperado}`, () => {
			assert.equal(calcularXpGanho(base, dificuldade, streak), esperado);
		});
	}
});

describe("Curva de níveis (geral e por matéria)", () => {
	it("N = floor(sqrt(XP/100)) + 1 e XP(N) = 100 * (N-1)^2", () => {
		const tabela: Array<[number, number]> = [
			[0, 1],
			[99, 1],
			[100, 2],
			[399, 2],
			[400, 3],
			[899, 3],
			[900, 4],
			[10_000, 11],
		];
		for (const [xp, nivel] of tabela) assert.equal(nivelPorXp(xp), nivel, `xp ${xp}`);
		assert.deepEqual([1, 2, 3, 4, 11].map(xpDoNivel), [0, 100, 400, 900, 10_000]);
	});

	it("Progresso (%) = clamp((XP - XP(N)) / (XP(N+1) - XP(N)) * 100, 0, 100)", () => {
		assert.equal(progressoNivel(0), 0);
		assert.equal(progressoNivel(100), 0);
		assert.equal(progressoNivel(250), 50); // (250-100)/(400-100)
		perto(progressoNivel(150), (50 / 300) * 100);
		perto(progressoNivel(399), (299 / 300) * 100);
		assert.equal(progressoNivel(400), 0);
	});

	it("XP negativo ou NaN é tratado como 0 (sem NaN na UI)", () => {
		assert.equal(nivelPorXp(-50), 1);
		assert.equal(nivelPorXp(Number.NaN), 1);
		assert.equal(progressoNivel(-1), 0);
		assert.equal(progressoNivel(Number.NaN), 0);
	});
});

describe("Intervalo ideal e HP", () => {
	it("I[0] = 2 dias e clamp de nível", () => {
		assert.equal(intervaloIdeal(0), 2);
		assert.equal(intervaloIdeal(5), 60);
		assert.equal(intervaloIdeal(-3), 2);
		assert.equal(intervaloIdeal(99), 60);
		assert.equal(intervaloIdeal("3"), 15);
		assert.equal(intervaloIdeal(undefined), 2);
		assert.equal(clampNivelDominio(2.9), 2);
		assert.equal(clampNivelDominio("x"), 0);
	});

	it("HP = round(max(0, 100 - delta/I * 100))", () => {
		const hoje = "2026-12-10";
		assert.equal(calcularHp(hoje, "2026-12-10", 0), 100);
		assert.equal(calcularHp(hoje, "2026-12-09", 0), 50); // I=2
		assert.equal(calcularHp(hoje, "2026-12-08", 0), 0);
		assert.equal(calcularHp(hoje, "2026-12-01", 0), 0); // nunca negativo
		assert.equal(calcularHp(hoje, "2026-12-07", 2), 57); // 100 - 3/7*100 = 57.14
		assert.equal(calcularHp(hoje, "2026-11-10", 5), 50); // 30/60
		assert.equal(calcularHp(hoje, "2026-12-07", 1), 0); // 3/3
	});

	it("nota legada (ultima_revisao nula/ausente/inválida) ⇒ HP 100; futura ⇒ 100", () => {
		for (const ruim of [null, undefined, "", "ontem", "2026-02-30", 123]) {
			assert.equal(calcularHp("2026-12-10", ruim, 3), 100, String(ruim));
		}
		assert.equal(calcularHp("2026-12-10", "2026-12-20", 3), 100);
	});
});

describe("Decaimento por abandono (idempotente)", () => {
	const nota = (nivel: number, revisao: string | null, avaliacao: string | null = null) => ({
		nivelDominio: nivel,
		ultimaRevisao: revisao,
		ultimaAvaliacaoDecaimento: avaliacao,
	});

	it("só decai quando deltaDias > 2 * I[nivel]", () => {
		// nível 3 ⇒ I=15 ⇒ limiar 30 dias
		assert.equal(avaliarDecaimento("2026-12-31", nota(3, "2026-12-01")).decair, false); // 30 dias
		const r = avaliarDecaimento("2027-01-01", nota(3, "2026-12-01")); // 31 dias
		assert.equal(r.decair, true);
		assert.equal(r.novoNivel, 2);
	});

	it("nunca decai: nível 0, ultima_revisao nula/inválida", () => {
		assert.equal(avaliarDecaimento("2030-01-01", nota(0, "2026-01-01")).decair, false);
		assert.equal(avaliarDecaimento("2030-01-01", nota(3, null)).decair, false);
		assert.equal(avaliarDecaimento("2030-01-01", nota(3, "2026-02-30")).decair, false);
	});

	it("reavalia usando o NOVO nível: sequência completa 3 → 2 → 1 → 0, preservando ultima_revisao", () => {
		const revisao = "2026-01-01";
		let nivel = 3;
		let avaliacao: string | null = null;
		const passos: Array<[string, boolean]> = [];
		const rodar = (dia: string) => {
			const r = avaliarDecaimento(dia, nota(nivel, revisao, avaliacao));
			if (r.decair) {
				nivel = r.novoNivel;
				avaliacao = dia;
			}
			passos.push([dia, r.decair]);
			return r.decair;
		};
		const d0 = revisao;
		const em = (n: number) => adicionarDiasCivis(d0, n) as string;

		assert.equal(rodar(em(31)), true); // 3 → 2 (I[3]=15; 31 > 30)
		assert.equal(nivel, 2);
		assert.equal(rodar(em(37)), false); // 6 dias < I[2]=7
		assert.equal(rodar(em(38)), true); // 7 >= I[2]=7 e 38 > 14
		assert.equal(nivel, 1);
		assert.equal(rodar(em(40)), false); // 2 dias < I[1]=3
		assert.equal(rodar(em(41)), true); // 3 >= I[1]=3 e 41 > 6
		assert.equal(nivel, 0);
		assert.equal(rodar(em(400)), false); // nível 0 nunca decai
		assert.equal(nivel, 0);
	});

	it("é idempotente no mesmo dia: logo após decair (avaliação = hoje) não decai de novo", () => {
		const hoje = "2027-01-01";
		const primeira = avaliarDecaimento(hoje, nota(3, "2026-12-01"));
		assert.equal(primeira.decair, true);
		const segunda = avaliarDecaimento(hoje, nota(primeira.novoNivel, "2026-12-01", hoje));
		assert.equal(segunda.decair, false);
	});

	it("ultima_avaliacao_decaimento inválida é tratada como nula (não bloqueia o decaimento para sempre)", () => {
		assert.equal(avaliarDecaimento("2027-01-01", nota(3, "2026-12-01", "lixo")).decair, true);
	});
});

describe("Escudos: a cada 500 XP em xpGeral (máx. 2)", () => {
	it("marcos, teto e consumo de marcos acima do teto", () => {
		assert.deepEqual(aplicarMarcosEscudo(499, 0, 0), { escudos: 0, ultimoMarcoEscudoXp: 0 });
		assert.deepEqual(aplicarMarcosEscudo(500, 0, 0), { escudos: 1, ultimoMarcoEscudoXp: 500 });
		assert.deepEqual(aplicarMarcosEscudo(1000, 0, 0), { escudos: 2, ultimoMarcoEscudoXp: 1000 });
		assert.deepEqual(aplicarMarcosEscudo(1500, 0, 0), { escudos: 2, ultimoMarcoEscudoXp: 1500 }); // marco 3 consumido sem escudo
		assert.deepEqual(aplicarMarcosEscudo(500, 0, 2), { escudos: 2, ultimoMarcoEscudoXp: 500 });
		assert.deepEqual(aplicarMarcosEscudo(1200, 500, 1), { escudos: 2, ultimoMarcoEscudoXp: 1000 });
	});

	it("dados corrompidos (marco à frente do XP) nunca produzem escudos negativos", () => {
		assert.deepEqual(aplicarMarcosEscudo(100, 500, 1), { escudos: 1, ultimoMarcoEscudoXp: 500 });
	});
});

describe("Streak (avaliação diária, folga e escudos)", () => {
	const base = { streakDias: 4, ultimoEstudo: "2026-12-01", escudos: 0, diaFolgaSemana: null as number | null };

	it("primeiro estudo da vida: streak = 1", () => {
		const r = avaliarStreak({ ...base, streakDias: 0, ultimoEstudo: null }, "2026-12-01");
		assert.deepEqual([r.streakDias, r.ultimoEstudo, r.escudos, r.primeiraSessaoDoDia], [1, "2026-12-01", 0, true]);
	});

	it("segunda sessão no mesmo dia não altera nada", () => {
		const r = avaliarStreak(base, "2026-12-01");
		assert.deepEqual([r.streakDias, r.escudos, r.primeiraSessaoDoDia], [4, 0, false]);
	});

	it("dia seguinte: streak + 1", () => {
		const r = avaliarStreak(base, "2026-12-02");
		assert.deepEqual([r.streakDias, r.ultimoEstudo, r.escudos], [5, "2026-12-02", 0]);
	});

	it("1 dia perdido sem escudo e sem folga: streak recomeça em 1", () => {
		const r = avaliarStreak(base, "2026-12-03");
		assert.deepEqual([r.streakDias, r.escudos], [1, 0]);
	});

	it("1 dia perdido com escudo: consome 1 escudo e mantém o streak (+1)", () => {
		const r = avaliarStreak({ ...base, escudos: 1 }, "2026-12-03");
		assert.deepEqual([r.streakDias, r.escudos], [5, 0]);
	});

	it("2 dias perdidos com 1 escudo: o 2º quebra o streak e o laço encerra", () => {
		const r = avaliarStreak({ ...base, escudos: 1 }, "2026-12-04");
		assert.deepEqual([r.streakDias, r.escudos], [1, 0]);
	});

	it("dia de folga é ignorado e NÃO consome escudo", () => {
		// 2026-12-05 é sábado (6); ultimoEstudo sexta 12-04, hoje domingo 12-06 ⇒ dia perdido = sábado
		const r = avaliarStreak({ ...base, ultimoEstudo: "2026-12-04", escudos: 1, diaFolgaSemana: 6 }, "2026-12-06");
		assert.deepEqual([r.streakDias, r.escudos], [5, 1]);
	});

	it("folga + escudo no mesmo intervalo: folga ignora, o outro dia consome o escudo", () => {
		// sexta 11-27 → segunda 11-30: perdidos sábado (28) e domingo (29); folga = domingo (0)
		const r = avaliarStreak({ ...base, ultimoEstudo: "2026-11-27", escudos: 1, diaFolgaSemana: 0 }, "2026-11-30");
		assert.deepEqual([r.streakDias, r.escudos], [5, 0]);
	});

	it("sem escudo, o dia não-folga quebra o streak (a folga não salva os outros dias)", () => {
		const r = avaliarStreak({ ...base, ultimoEstudo: "2026-11-27", escudos: 0, diaFolgaSemana: 0 }, "2026-11-30");
		assert.equal(r.streakDias, 1);
	});

	it("ultimoEstudo inválido/futuro não gera NaN nem laço longo", () => {
		for (const ruim of ["2026-02-30", "lixo", "2027-01-01"]) {
			const r = avaliarStreak({ ...base, ultimoEstudo: ruim }, "2026-12-01");
			assert.equal(r.streakDias, 5);
			assert.equal(Number.isNaN(r.streakDias), false);
		}
	});

	it("ausência de anos termina rápido (laço encerra no primeiro dia sem escudo)", () => {
		const r = avaliarStreak({ ...base, ultimoEstudo: "2001-01-01", escudos: 2 }, "2026-12-01");
		assert.deepEqual([r.streakDias, r.escudos], [1, 0]);
	});
});

describe("Missões Diárias — avaliadas sobre o estado PRÉ-sessão (T4)", () => {
	const vazias = missoesVazias("2026-12-01");

	it("Resgate: revisao ou exercicios (Kumon) em nota com HP_antes < 50", () => {
		assert.equal(avaliarMissoes(vazias, "revisao", { hp: 49, nivelDominio: 3 }).resgateConcluido, true);
		assert.equal(avaliarMissoes(vazias, "exercicios", { hp: 0, nivelDominio: 3 }).resgateConcluido, true);
		assert.equal(avaliarMissoes(vazias, "revisao", { hp: 50, nivelDominio: 3 }).resgateConcluido, false); // estritamente < 50
		assert.equal(avaliarMissoes(vazias, "feynman", { hp: 10, nivelDominio: 3 }).resgateConcluido, false);
		assert.equal(avaliarMissoes(vazias, "simulado", { hp: 10, nivelDominio: 3 }).resgateConcluido, false);
	});

	it("Prática: exercicios (Kumon) ou feynman", () => {
		assert.equal(avaliarMissoes(vazias, "exercicios", { hp: 100, nivelDominio: 4 }).praticaConcluida, true);
		assert.equal(avaliarMissoes(vazias, "feynman", { hp: 100, nivelDominio: 4 }).praticaConcluida, true);
		assert.equal(avaliarMissoes(vazias, "revisao", { hp: 100, nivelDominio: 4 }).praticaConcluida, false);
		assert.equal(avaliarMissoes(vazias, "simulado", { hp: 100, nivelDominio: 4 }).praticaConcluida, false);
	});

	it("Avanço: qualquer sessão em nota com nivel_dominio_antes 0 ou 1", () => {
		for (const tipo of ["revisao", "exercicios", "feynman", "simulado"] as const) {
			assert.equal(avaliarMissoes(vazias, tipo, { hp: 100, nivelDominio: 0 }).avancoConcluido, true, tipo);
			assert.equal(avaliarMissoes(vazias, tipo, { hp: 100, nivelDominio: 1 }).avancoConcluido, true, tipo);
			assert.equal(avaliarMissoes(vazias, tipo, { hp: 100, nivelDominio: 2 }).avancoConcluido, false, tipo);
		}
	});

	it("missões já concluídas nunca são desfeitas", () => {
		const feito = { ...vazias, resgateConcluido: true, praticaConcluida: true, avancoConcluido: true };
		const r = avaliarMissoes(feito, "simulado", { hp: 100, nivelDominio: 5 });
		assert.equal(todasMissoesConcluidas(r), true);
	});

	it("reset automático quando missoesDia.data !== hoje (inclui bonusReclamado)", () => {
		const ontem = { data: "2026-11-30", resgateConcluido: true, praticaConcluida: true, avancoConcluido: true, bonusReclamado: true };
		assert.deepEqual(resetarMissoesSeNecessario(ontem, "2026-12-01"), missoesVazias("2026-12-01"));
		const hoje = { ...ontem, data: "2026-12-01" };
		assert.deepEqual(resetarMissoesSeNecessario(hoje, "2026-12-01"), hoje);
		assert.deepEqual(resetarMissoesSeNecessario(missoesVazias(null), "2026-12-01"), missoesVazias("2026-12-01"));
	});
});

describe("Prova de Proficiência — aprovação e bônus de promoção", () => {
	it("aprovado com >= 75% (3/4); reprovado abaixo", () => {
		assert.equal(aprovadoNaProva(4, 4), true);
		assert.equal(aprovadoNaProva(3, 4), true);
		assert.equal(aprovadoNaProva(2, 4), false);
		assert.equal(aprovadoNaProva(0, 4), false);
		assert.equal(aprovadoNaProva(0, 0), false);
	});

	it("bônus = min(100, 25 * topicosPromovidos)", () => {
		assert.deepEqual([0, 1, 2, 3, 4, 5, 20].map(bonusPromocao), [0, 25, 50, 75, 100, 100, 100]);
	});
});

describe("planejarGlobal — snapshot completo calculado em memória", () => {
	it("reproduz o snapshot do exemplo do SPEC §2.3 (1ª sessão Feynman, nota nível 0, dificuldade média)", () => {
		const plano = planejarGlobal({
			estado: estadoBase(),
			hoje: "2026-12-01",
			materia: "calculo",
			dificuldade: "media",
			tipoSessao: "feynman",
			xpBase: XP_BASE.feynman,
			bonusPromocao: 0,
			pre: { hp: 100, nivelDominio: 0 },
		});
		assert.deepEqual(plano.snapshot, {
			xpGeral: 94,
			materiaXp: 94,
			streakDias: 1,
			ultimoEstudo: "2026-12-01",
			escudos: 0,
			ultimoMarcoEscudoXp: 0,
			missoesDia: {
				data: "2026-12-01",
				resgateConcluido: false,
				praticaConcluida: true,
				avancoConcluido: true,
				bonusReclamado: false,
			},
		});
		assert.equal(plano.xpGanho, 94);
		assert.deepEqual(plano.missoesNovas, ["pratica", "avanco"]);
	});

	it("o combo usa o streak RESULTANTE da sessão (dia seguinte ⇒ streak 5 ⇒ ×1.2)", () => {
		const plano = planejarGlobal({
			estado: estadoBase({ streakDias: 4, ultimoEstudo: "2026-11-30" }),
			hoje: "2026-12-01",
			materia: "calculo",
			dificuldade: "media",
			tipoSessao: "exercicios",
			xpBase: XP_BASE.exercicios,
			bonusPromocao: 0,
			pre: { hp: 100, nivelDominio: 2 },
		});
		assert.equal(plano.snapshot.streakDias, 5);
		perto(plano.multiplicadorCombo, 1.2);
		assert.equal(plano.xpGanho, 75); // round(50 * 1.25 * 1.2)
	});

	it("XP soma em xpGeral e na matéria; escudo ganho ao cruzar 500 XP", () => {
		const plano = planejarGlobal({
			estado: estadoBase({ xpGeral: 480, materias: { calculo: { xp: 200 } } }),
			hoje: "2026-12-01",
			materia: "calculo",
			dificuldade: "media",
			tipoSessao: "feynman",
			xpBase: 75,
			bonusPromocao: 0,
			pre: { hp: 100, nivelDominio: 3 },
		});
		assert.equal(plano.snapshot.xpGeral, 574);
		assert.equal(plano.snapshot.materiaXp, 294);
		assert.equal(plano.snapshot.escudos, 1);
		assert.equal(plano.snapshot.ultimoMarcoEscudoXp, 500);
		assert.equal(plano.escudosGanhos, 1);
	});

	it("o bônus de promoção entra em xpGeral E na matéria", () => {
		const plano = planejarGlobal({
			estado: estadoBase({ materias: { calculo: { xp: 10 } } }),
			hoje: "2026-12-01",
			materia: "calculo",
			dificuldade: "facil",
			tipoSessao: "simulado",
			xpBase: 150,
			bonusPromocao: 50,
			pre: { hp: 100, nivelDominio: 0 },
		});
		assert.equal(plano.xpGanho, 150);
		assert.equal(plano.xpTotal, 200);
		assert.equal(plano.snapshot.xpGeral, 200);
		assert.equal(plano.snapshot.materiaXp, 210);
	});

	it("o bônus de Missões Diárias NÃO é creditado pelo plano (é resgatado à parte)", () => {
		const estado = estadoBase({
			missoesDia: { data: "2026-12-01", resgateConcluido: true, praticaConcluida: true, avancoConcluido: false, bonusReclamado: false },
		});
		const plano = planejarGlobal({
			estado,
			hoje: "2026-12-01",
			materia: "calculo",
			dificuldade: "facil",
			tipoSessao: "revisao",
			xpBase: 25,
			bonusPromocao: 0,
			pre: { hp: 100, nivelDominio: 0 },
		});
		assert.equal(todasMissoesConcluidas(plano.snapshot.missoesDia), true); // completou as 3 agora…
		assert.equal(plano.snapshot.missoesDia.bonusReclamado, false); // …mas o bônus continua por resgatar
		assert.equal(plano.snapshot.xpGeral, 25); // sem +50
	});

	it("não muta o estado de entrada", () => {
		const estado = estadoBase({ xpGeral: 10, materias: { calculo: { xp: 5 } } });
		const antes = JSON.stringify(estado);
		planejarGlobal({
			estado,
			hoje: "2026-12-01",
			materia: "calculo",
			dificuldade: "media",
			tipoSessao: "revisao",
			xpBase: 25,
			bonusPromocao: 0,
			pre: { hp: 10, nivelDominio: 0 },
		});
		assert.equal(JSON.stringify(estado), antes);
	});

	it("matéria desconhecida (ou nome como 'constructor') começa em 0 XP", () => {
		for (const materia of ["nova", "constructor", "toString"]) {
			const plano = planejarGlobal({
				estado: estadoBase(),
				hoje: "2026-12-01",
				materia,
				dificuldade: "facil",
				tipoSessao: "revisao",
				xpBase: 25,
				bonusPromocao: 0,
				pre: { hp: 100, nivelDominio: 0 },
			});
			assert.equal(plano.snapshot.materiaXp, 25, materia);
		}
	});
});
