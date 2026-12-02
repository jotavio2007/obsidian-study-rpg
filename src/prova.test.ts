// Fase 2 — Prova de Proficiência (SPEC §4.4): promoção não-recursiva, XP aprovado/reprovado, destino do XP,
// guarda de conteúdo e a transação em 2 fases com VÁRIAS notas (falha parcial mantida pendente + reconciliação).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MSG_CONTEUDO_INSUFICIENTE } from "./engine";
import { MemoriaStorage, criarAmbienteMotor, type AmbienteMotor } from "./test-helpers";
import type { DadosPlugin } from "./types";

const HOJE = "2026-12-01";
const ANTIGA = "2026-11-20";

/**
 * alvo (calculo, nível 0) ← p1 (calculo, 0) ← g (calculo, 0)        [g é ancestral INDIRETO]
 *                         ← p2 (fisica, 1)
 *                         ← p3 (calculo, 3)                          [já dominado]
 *                         ← ausente.md (não existe)
 */
function arvore(storage: MemoriaStorage, alvoExtra: Record<string, unknown> = {}): void {
	const base = { dificuldade: "media", ultima_revisao: ANTIGA, ultima_avaliacao_decaimento: null, ultima_sessao_id: null };
	storage.criarNota("Calculo/g.md", { ...base, materia: "calculo", nivel_dominio: 0, prerequisitos: [] }, "# g\n");
	storage.criarNota("Calculo/p1.md", { ...base, materia: "calculo", nivel_dominio: 0, prerequisitos: ["Calculo/g.md"] }, "# p1\n");
	storage.criarNota("Fisica/p2.md", { ...base, materia: "fisica", nivel_dominio: 1, prerequisitos: [] }, "# p2\n");
	storage.criarNota("Calculo/p3.md", { ...base, materia: "calculo", nivel_dominio: 3, prerequisitos: [] }, "# p3\n");
	storage.criarNota(
		"Calculo/alvo.md",
		{
			...base,
			materia: "calculo",
			nivel_dominio: 0,
			prerequisitos: ["Calculo/p1.md", "Fisica/p2.md", "Calculo/p3.md", "Calculo/ausente.md"],
			...alvoExtra,
		},
		"# alvo\n",
	);
}

function textos(storage: MemoriaStorage, caminhos: string[]): Record<string, string | undefined> {
	return Object.fromEntries(caminhos.map((c) => [c, storage.arquivos.get(c)]));
}

async function fazerProva(amb: AmbienteMotor, acertos: number, total = 4, extra: Record<string, unknown> = {}) {
	return amb.motor.concluirProva({ notePath: "Calculo/alvo.md", acertos, total, ...extra });
}

describe("Prova de Proficiência — APROVADO (>= 75%)", () => {
	it("promove o alvo e SÓ os pré-requisitos diretos pendentes; XP simulado + bônus; sem recursão", async () => {
		const amb = criarAmbienteMotor({ ids: ["prova-1"] });
		const { motor, storage } = amb;
		arvore(storage);
		const intocadas = textos(storage, ["Calculo/p3.md", "Calculo/g.md"]);

		const r = await fazerProva(amb, 3);
		assert.ok(r.ok);
		assert.equal(r.tipo, "prova");
		assert.deepEqual(r.prova, { aprovado: true, acertos: 3, total: 4 });
		assert.equal(r.xpGanho, 188, "round(150 × 1.25 × 1.0)");
		assert.equal(r.bonusPromocao, 75, "min(100, 25 × 3): alvo + p1 + p2");
		assert.equal(r.xpTotal, 263);
		assert.deepEqual(r.notasPromovidas, ["Calculo/alvo.md", "Calculo/p1.md", "Fisica/p2.md"]);

		for (const caminho of ["Calculo/alvo.md", "Calculo/p1.md", "Fisica/p2.md"]) {
			const fm = storage.fm(caminho);
			assert.equal(fm.nivel_dominio, 2, caminho);
			assert.equal(fm.ultima_revisao, HOJE, caminho);
			assert.equal(fm.ultima_avaliacao_decaimento, null, caminho);
			assert.equal(fm.ultima_sessao_id, "prova-1", caminho);
		}
		// Não-recursiva: o ancestral indireto (g), o já dominado (p3) e o ausente ficam como estavam.
		assert.deepEqual(textos(storage, ["Calculo/p3.md", "Calculo/g.md"]), intocadas);
		assert.equal(storage.fm("Calculo/g.md").nivel_dominio, 0);
		assert.equal(storage.arquivos.has("Calculo/ausente.md"), false, "o ausente nem é criado");
		assert.equal(storage.contarChamadas("processFrontMatter:Calculo/ausente.md"), 0);
		assert.equal(storage.contarChamadas("processFrontMatter:Calculo/g.md"), 0);
	});

	it("XP e bônus vão para xpGeral e SÓ para a matéria da nota ALVO (pré-requisito de outra matéria não ganha XP)", async () => {
		const amb = criarAmbienteMotor();
		arvore(amb.storage);
		await fazerProva(amb, 4);
		const d = amb.motor.dados;
		assert.equal(d.xpGeral, 263);
		assert.equal(d.materias.calculo.xp, 263);
		assert.equal("fisica" in d.materias, false, "p2 (física) foi promovido, mas não recebeu XP");
		assert.deepEqual(amb.storage.dadosSalvos().materias.calculo, { xp: 263 });
	});

	it("persiste a transação com tipo 'prova' e TODAS as notas esperadas, antes de escrever qualquer nota", async () => {
		const amb = criarAmbienteMotor({ ids: ["prova-1"] });
		arvore(amb.storage);
		const capturas: DadosPlugin[] = [];
		amb.storage.aoProcessarFrontMatter = () => capturas.push(amb.storage.dadosSalvos());
		await fazerProva(amb, 3);
		const pendente = capturas[0].transacoesPendentes[0];
		assert.equal(pendente.tipo, "prova");
		assert.equal(pendente.materia, "calculo");
		assert.deepEqual(pendente.notasEsperadas, [
			{ notePath: "Calculo/alvo.md", expectedNivelDominio: 2, expectedUltimaRevisao: HOJE },
			{ notePath: "Calculo/p1.md", expectedNivelDominio: 2, expectedUltimaRevisao: HOJE },
			{ notePath: "Fisica/p2.md", expectedNivelDominio: 2, expectedUltimaRevisao: HOJE },
		]);
		assert.equal(capturas[0].xpGeral, 0, "snapshot só é aplicado depois de todas as notas");
		assert.equal(capturas[0].transacoesPendentes[0].snapshotGlobal.xpGeral, 263);
	});

	it("o bônus de promoção é limitado a 100 (6 tópicos promovidos ⇒ 100, não 150)", async () => {
		const amb = criarAmbienteMotor();
		const { storage } = amb;
		const pres: string[] = [];
		for (let i = 1; i <= 5; i++) {
			storage.criarNota(`Calculo/m${i}.md`, { materia: "calculo", nivel_dominio: 0, ultima_revisao: ANTIGA, prerequisitos: [] }, "# m\n");
			pres.push(`Calculo/m${i}.md`);
		}
		storage.criarNota("Calculo/alvo.md", { materia: "calculo", nivel_dominio: 0, ultima_revisao: ANTIGA, prerequisitos: pres }, "# alvo\n");
		const r = await fazerProva(amb, 4);
		assert.ok(r.ok);
		assert.equal(r.notasPromovidas.length, 6);
		assert.equal(r.bonusPromocao, 100);
		assert.equal(r.xpTotal, 188 + 100);
	});

	it("alvo JÁ em nível >= 2: continua no mesmo nível, renova a revisão e só conta os pré-requisitos promovidos", async () => {
		const amb = criarAmbienteMotor();
		arvore(amb.storage, { nivel_dominio: 4 });
		const r = await fazerProva(amb, 3);
		assert.ok(r.ok);
		assert.equal(amb.storage.fm("Calculo/alvo.md").nivel_dominio, 4, "max(2, 4) = 4");
		assert.equal(amb.storage.fm("Calculo/alvo.md").ultima_revisao, HOJE);
		assert.equal(r.bonusPromocao, 50, "p1 + p2 (o alvo não estava < 2)");
		assert.deepEqual(r.notasPromovidas, ["Calculo/p1.md", "Fisica/p2.md"]);
	});

	it("sem nada a promover (alvo >= 2 e pré-requisitos já dominados): só o XP da sessão, bônus 0", async () => {
		const amb = criarAmbienteMotor();
		const { storage } = amb;
		storage.criarNota("Calculo/p.md", { materia: "calculo", nivel_dominio: 5, ultima_revisao: HOJE, prerequisitos: [] }, "# p\n");
		storage.criarNota("Calculo/alvo.md", { materia: "calculo", nivel_dominio: 2, ultima_revisao: ANTIGA, prerequisitos: ["Calculo/p.md"] }, "# a\n");
		const r = await fazerProva(amb, 4);
		assert.ok(r.ok);
		assert.equal(r.bonusPromocao, 0);
		assert.equal(r.xpTotal, 188);
		assert.deepEqual(r.notasPromovidas, []);
	});

	it("usa M_dificuldade da nota e o combo do streak resultante", async () => {
		const amb = criarAmbienteMotor();
		arvore(amb.storage, { dificuldade: "dificil", prerequisitos: [] });
		const r1 = await fazerProva(amb, 3);
		assert.ok(r1.ok);
		assert.equal(r1.xpGanho, 225, "150 × 1.5 × 1.0");

		const amb2 = criarAmbienteMotor({ dados: { streakDias: 1, ultimoEstudo: "2026-11-30" } });
		arvore(amb2.storage, { prerequisitos: [] });
		const r2 = await fazerProva(amb2, 3);
		assert.ok(r2.ok);
		assert.equal(r2.streakDias, 2);
		assert.equal(r2.xpGanho, 197, "150 × 1.25 × 1.05 = 196.875");
	});

	it("passar na prova NÃO credita o bônus das missões, e a prova conta como 'Avanço' (alvo em nível 0/1)", async () => {
		const amb = criarAmbienteMotor();
		arvore(amb.storage);
		const r = await fazerProva(amb, 3);
		assert.ok(r.ok);
		assert.deepEqual(r.missoesNovas, ["avanco"]);
		assert.equal(amb.motor.dados.missoesDia.bonusReclamado, false);
	});

	it("repetir a prova depois de aprovado: nada mais a promover e novo sessionId", async () => {
		const amb = criarAmbienteMotor({ ids: ["a", "b"] });
		arvore(amb.storage);
		await fazerProva(amb, 3);
		const r = await fazerProva(amb, 3);
		assert.ok(r.ok);
		assert.equal(r.sessionId, "b");
		assert.equal(r.bonusPromocao, 0);
		assert.deepEqual(amb.motor.dados.sessoesProcessadas, ["a", "b"]);
	});
});

describe("Prova de Proficiência — REPROVADO (< 75%)", () => {
	it("XP de consolação (75 × multiplicadores), SEM bônus; nível e revisão do alvo ficam inalterados", async () => {
		const amb = criarAmbienteMotor({ ids: ["falha-1"] });
		const { storage, motor } = amb;
		arvore(storage);
		const p1Antes = storage.arquivos.get("Calculo/p1.md");
		const p2Antes = storage.arquivos.get("Fisica/p2.md");
		const capturas: DadosPlugin[] = [];
		storage.aoProcessarFrontMatter = () => capturas.push(storage.dadosSalvos());

		const r = await fazerProva(amb, 2);
		assert.ok(r.ok);
		assert.deepEqual(r.prova, { aprovado: false, acertos: 2, total: 4 });
		assert.equal(r.xpGanho, 94, "round(75 × 1.25 × 1.0) = 93.75");
		assert.equal(r.bonusPromocao, 0);
		assert.deepEqual(r.notasPromovidas, []);
		assert.equal(motor.dados.xpGeral, 94);
		assert.equal(motor.dados.materias.calculo.xp, 94);

		assert.deepEqual(capturas[0].transacoesPendentes[0].notasEsperadas, [
			{ notePath: "Calculo/alvo.md", expectedNivelDominio: 0, expectedUltimaRevisao: ANTIGA },
		]);
		const fm = storage.fm("Calculo/alvo.md");
		assert.equal(fm.nivel_dominio, 0);
		assert.equal(fm.ultima_revisao, ANTIGA, "ultima_revisao inalterada");
		assert.equal(fm.ultima_sessao_id, "falha-1", "o marcador de sessão é gravado mesmo assim");
		assert.equal(storage.arquivos.get("Calculo/p1.md"), p1Antes);
		assert.equal(storage.arquivos.get("Fisica/p2.md"), p2Antes);
	});

	it("alvo legado sem ultima_revisao continua sem data (nunca 'inventa' revisão numa prova reprovada)", async () => {
		const amb = criarAmbienteMotor();
		amb.storage.criarNota("Calculo/alvo.md", { materia: "calculo", nivel_dominio: 1, prerequisitos: [] }, "# a\n");
		const r = await fazerProva(amb, 1);
		assert.ok(r.ok);
		assert.equal(amb.storage.fm("Calculo/alvo.md").ultima_revisao, null);
		assert.equal(amb.storage.fm("Calculo/alvo.md").nivel_dominio, 1);
	});

	it("o tópico alvo permanece Bloqueado no Mapa e não há limite de tentativas (cada uma com seu sessionId)", async () => {
		const amb = criarAmbienteMotor();
		// Sem o pré-requisito ausente (que, por definição, é nível 0 e bloquearia o alvo até ser removido).
		arvore(amb.storage, { prerequisitos: ["Calculo/p1.md", "Fisica/p2.md", "Calculo/p3.md"] });
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) {
			const r = await fazerProva(amb, 1);
			assert.ok(r.ok);
			ids.push(r.sessionId);
		}
		assert.equal(new Set(ids).size, 3);
		assert.equal(amb.motor.dados.xpGeral, 3 * 94, "mesmo dia: streak 1, combo 1.0");
		assert.equal(amb.motor.dados.sessoesProcessadas.length, 3);
		const mapa = await amb.motor.calcularMapa();
		assert.ok(mapa.bloqueados.some((i) => i.nota.path === "Calculo/alvo.md"));
		// …e depois de passar, o alvo deixa de estar bloqueado.
		const ok = await fazerProva(amb, 4);
		assert.ok(ok.ok);
		const depois = await amb.motor.calcularMapa();
		assert.ok(depois.bloqueados.every((i) => i.nota.path !== "Calculo/alvo.md"));
	});

	it("um pré-requisito AUSENTE (nível 0) segue bloqueando o alvo mesmo depois de aprovado — até ser removido no Mapa", async () => {
		const amb = criarAmbienteMotor();
		arvore(amb.storage); // inclui Calculo/ausente.md, que não existe
		const r = await fazerProva(amb, 4);
		assert.ok(r.ok);
		const mapa = await amb.motor.calcularMapa();
		const alvo = mapa.bloqueados.find((i) => i.nota.path === "Calculo/alvo.md");
		assert.ok(alvo, "continua Bloqueado");
		assert.deepEqual(alvo.prerequisitos.filter((p) => p.pendente).map((p) => [p.caminho, p.estado]), [["Calculo/ausente.md", "ausente"]]);
		await amb.motor.removerPrerequisito("Calculo/alvo.md", "Calculo/ausente.md");
		const depois = await amb.motor.calcularMapa();
		assert.ok(depois.dominados.some((i) => i.nota.path === "Calculo/alvo.md"), "removido o ausente, o alvo fica Dominado");
	});

	it("reprovado em nota difícil: 75 × 1.5 = 112.5 ⇒ 113", async () => {
		const amb = criarAmbienteMotor();
		arvore(amb.storage, { dificuldade: "dificil" });
		const r = await fazerProva(amb, 2);
		assert.ok(r.ok);
		assert.equal(r.xpGanho, 113);
	});
});

describe("Prova de Proficiência — validações", () => {
	it("resultado inválido (acertos > total, negativo, fracionário, total 0) é recusado sem efeitos", async () => {
		const amb = criarAmbienteMotor();
		arvore(amb.storage);
		for (const [acertos, total] of [[5, 4], [-1, 4], [1.5, 4], [0, 0], [Number.NaN, 4]] as const) {
			const r = await fazerProva(amb, acertos, total);
			assert.ok(!r.ok && r.motivo === "invalido", `${acertos}/${total}`);
		}
		assert.equal(amb.storage.contarChamadas("saveData"), 0);
		assert.equal(amb.motor.dados.xpGeral, 0);
	});

	it("nota sem matéria ⇒ orienta o cadastro e não concede XP", async () => {
		const amb = criarAmbienteMotor();
		amb.storage.criarNota("Soltas/alvo.md", { nivel_dominio: 0, prerequisitos: [] }, "# a\n");
		const r = await amb.motor.concluirProva({ notePath: "Soltas/alvo.md", acertos: 4, total: 4 });
		assert.ok(!r.ok && r.motivo === "sem-materia");
		assert.equal(amb.motor.dados.xpGeral, 0);
	});

	it("o bloqueio por schema futuro também vale para a prova", async () => {
		const amb = criarAmbienteMotor();
		arvore(amb.storage);
		amb.storage.dadosBrutos = JSON.stringify({ schemaVersion: 2 });
		await amb.motor.carregar();
		const r = await fazerProva(amb, 4);
		assert.ok(!r.ok && r.motivo === "bloqueado");
		assert.equal(amb.storage.fm("Calculo/alvo.md").nivel_dominio, 0);
	});
});

describe("Prova — falha de escrita PARCIAL mantida pendente e reconciliação (T2, várias notas)", () => {
	async function provaComFalhaNoP2() {
		const amb = criarAmbienteMotor({ ids: ["prova-parcial", "prova-seguinte"] });
		arvore(amb.storage);
		amb.storage.falhasEscrita.set("Fisica/p2.md", 1); // 3ª nota esperada falha uma vez
		const r = await fazerProva(amb, 3);
		return { amb, r };
	}

	it("alvo e p1 gravados, p2 falha: interrompe, mantém a transação pendente e NÃO aplica o snapshot", async () => {
		const { amb, r } = await provaComFalhaNoP2();
		const { storage, motor, avisos } = amb;
		assert.ok(!r.ok);
		assert.equal(r.motivo, "falha-escrita");
		assert.equal(r.sessionId, "prova-parcial");
		assert.equal(storage.fm("Calculo/alvo.md").ultima_sessao_id, "prova-parcial");
		assert.equal(storage.fm("Calculo/p1.md").ultima_sessao_id, "prova-parcial");
		assert.equal(storage.fm("Fisica/p2.md").ultima_sessao_id, null, "a que falhou continua sem o marcador");
		assert.equal(storage.fm("Fisica/p2.md").nivel_dominio, 1);
		assert.equal(motor.dados.xpGeral, 0, "snapshot NÃO aplicado");
		assert.equal(motor.dados.transacoesPendentes.length, 1);
		assert.equal(storage.dadosSalvos().transacoesPendentes[0].notasEsperadas.length, 3, "as 3 notas esperadas estão no data.json");
		assert.ok(avisos.some((a) => a.includes("Fisica/p2.md") && /pendente/.test(a)));
	});

	it("reconciliação: só a nota que faltava é escrita; as já marcadas ficam intactas; snapshot aplicado UMA vez", async () => {
		const { amb } = await provaComFalhaNoP2();
		const { storage, motor } = amb;
		const alvoAntes = storage.arquivos.get("Calculo/alvo.md");
		const p1Antes = storage.arquivos.get("Calculo/p1.md");

		assert.equal(await motor.reconciliar(), true);
		assert.equal(storage.arquivos.get("Calculo/alvo.md"), alvoAntes, "alvo já marcado: não reescrito");
		assert.equal(storage.arquivos.get("Calculo/p1.md"), p1Antes, "p1 já marcado: não reescrito");
		const p2 = storage.fm("Fisica/p2.md");
		assert.equal(p2.nivel_dominio, 2);
		assert.equal(p2.ultima_revisao, HOJE);
		assert.equal(p2.ultima_sessao_id, "prova-parcial");
		assert.equal(motor.dados.xpGeral, 263);
		assert.equal(motor.dados.materias.calculo.xp, 263);
		assert.deepEqual(motor.dados.sessoesProcessadas, ["prova-parcial"]);
		assert.equal(motor.dados.transacoesPendentes.length, 0);
		assert.equal(storage.dadosSalvos().xpGeral, 263);

		assert.equal(await motor.reconciliar(), true);
		assert.equal(motor.dados.xpGeral, 263, "idempotente");
	});

	it("reinício do app (novo motor sobre o mesmo disco) reconcilia do mesmo jeito", async () => {
		const { amb } = await provaComFalhaNoP2();
		const reinicio = criarAmbienteMotor({ storage: amb.storage });
		await reinicio.motor.carregar();
		await reinicio.motor.inicializar(); // reconciliação → decaimento
		assert.equal(reinicio.motor.dados.xpGeral, 263);
		assert.equal(reinicio.storage.fm("Fisica/p2.md").nivel_dominio, 2);
		assert.deepEqual(reinicio.motor.dados.sessoesProcessadas, ["prova-parcial"]);
		assert.equal(reinicio.motor.dados.transacoesPendentes.length, 0);
	});

	it("enquanto a pendente não for reconciliada, novas provas/sessões são recusadas (snapshots absolutos em ordem)", async () => {
		const { amb } = await provaComFalhaNoP2();
		amb.storage.falhasEscrita.set("Fisica/p2.md", 1); // a tentativa automática de reconciliação também falha
		const bloqueada = await fazerProva(amb, 4);
		assert.ok(!bloqueada.ok && bloqueada.motivo === "pendente");
		assert.equal(amb.motor.dados.xpGeral, 0);
		// destravado: reconcilia a anterior e só então executa a nova, sem sobrescrever
		const seguinte = await fazerProva(amb, 2);
		assert.ok(seguinte.ok);
		assert.equal(amb.motor.dados.xpGeral, 263 + 94);
		assert.equal(amb.motor.dados.sessoesProcessadas.length, 2);
	});

	it("falha ao escrever a PRIMEIRA nota (o alvo): nada marcado, pendente mantida e reconciliável", async () => {
		const amb = criarAmbienteMotor({ ids: ["x"] });
		arvore(amb.storage);
		amb.storage.falhasEscrita.set("Calculo/alvo.md", 1);
		const r = await fazerProva(amb, 3);
		assert.ok(!r.ok && r.motivo === "falha-escrita");
		assert.equal(amb.storage.fm("Calculo/p1.md").ultima_sessao_id, null, "interrompe imediatamente: p1 nem é tocada");
		assert.equal(await amb.motor.reconciliar(), true);
		assert.equal(amb.storage.fm("Calculo/p1.md").nivel_dominio, 2);
		assert.equal(amb.motor.dados.xpGeral, 263);
	});

	it("provas simultâneas rodam em série (fila única): resultado igual ao sequencial", async () => {
		const amb = criarAmbienteMotor({ ids: ["p-1", "p-2"] });
		arvore(amb.storage);
		amb.storage.atrasoMs = 2;
		const [a, b] = await Promise.all([fazerProva(amb, 3), fazerProva(amb, 1)]);
		assert.ok(a.ok && b.ok);
		assert.equal(a.bonusPromocao, 75);
		assert.equal(b.bonusPromocao, 0, "a 2ª já enxerga o alvo promovido pela 1ª");
		assert.equal(amb.storage.maxAtivos, 1);
		assert.equal(amb.motor.dados.xpGeral, 263 + 94);
	});
});

describe("Prova — guarda de conteúdo mínimo (200 caracteres úteis)", () => {
	const corpoDe = (n: number) => "a".repeat(n);

	it("com menos de 200 caracteres úteis: Notice exato e bloqueio", async () => {
		const amb = criarAmbienteMotor();
		amb.storage.criarNota("Calculo/curta.md", { materia: "calculo" }, corpoDe(199));
		const r = await amb.motor.lerConteudoParaProva("Calculo/curta.md");
		assert.deepEqual(r, { ok: false, mensagem: "Adicione conteúdo à nota antes de desafiá-la" });
		assert.equal(MSG_CONTEUDO_INSUFICIENTE, "Adicione conteúdo à nota antes de desafiá-la");
		assert.deepEqual(amb.avisos, ["Adicione conteúdo à nota antes de desafiá-la"]);
	});

	it("exatamente 200 caracteres úteis libera e devolve o corpo SEM o frontmatter", async () => {
		const amb = criarAmbienteMotor();
		amb.storage.criarNota("Calculo/ok.md", { materia: "calculo", nivel_dominio: 1 }, corpoDe(200));
		const r = await amb.motor.lerConteudoParaProva("Calculo/ok.md");
		assert.ok(r.ok);
		assert.equal(r.conteudo, corpoDe(200));
		assert.doesNotMatch(r.conteudo, /materia:/);
		assert.equal(amb.avisos.length, 0);
	});

	it("espaços e linhas em branco excedentes NÃO contam: cada sequência de espaços vale 1 caractere útil", async () => {
		const amb = criarAmbienteMotor();
		const folga = `${" ".repeat(400)}\n\n\n\n`;
		// 100 + 1 (espaços colapsados) + 98 = 199 ⇒ bloqueia, apesar de ~500 caracteres no arquivo
		amb.storage.criarNota("Calculo/inflada.md", { materia: "calculo" }, `${corpoDe(100)}${folga}${corpoDe(98)}`);
		const bloqueada = await amb.motor.lerConteudoParaProva("Calculo/inflada.md");
		assert.equal(bloqueada.ok, false);
		// 100 + 1 + 99 = 200 ⇒ libera
		amb.storage.criarNota("Calculo/limite.md", { materia: "calculo" }, `${corpoDe(100)}${folga}${corpoDe(99)}`);
		assert.equal((await amb.motor.lerConteudoParaProva("Calculo/limite.md")).ok, true);
	});

	it("um frontmatter enorme com corpo minúsculo continua bloqueado", async () => {
		const amb = criarAmbienteMotor();
		const grande: Record<string, unknown> = { materia: "calculo" };
		for (let i = 0; i < 40; i++) grande[`chave${i}`] = "valor-bem-longo-para-encher-o-yaml-" + i;
		amb.storage.criarNota("Calculo/fm.md", grande, "# t\npouco\n");
		assert.equal((await amb.motor.lerConteudoParaProva("Calculo/fm.md")).ok, false);
	});

	it("nota inexistente devolve erro sem lançar", async () => {
		const amb = criarAmbienteMotor();
		const r = await amb.motor.lerConteudoParaProva("Calculo/nao-existe.md");
		assert.equal(r.ok, false);
	});
});
