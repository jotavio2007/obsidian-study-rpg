// Checklist de aceite da v1.2.0 (Tutor Kumon-Feynman), ponta a ponta sobre o controller real + motor clássico +
// vault em memória, com mock determinístico de `callAIProvider`:
//  (a) Recuperação Direcionada por AGUARDANDO_RETESTE com variação Feynman e um clique explícito por pilar até
//      CONCLUIDO: XP_BONUS, DOMINIO e HP_100 aplicados, sem duplicar XP_SLOT, mesmo com reload antes do frontmatter;
//  (b) 3 falhas técnicas consecutivas bloqueiam a execução automática (RETENTAR_EFEITO) sem mudar `faseAtual` nem
//      marcar Reteste;
//  (c) reload no meio do N2 preserva indiceSlotAtual, bateriaAtual, preExecucao, diagnosticoQuestoes e ponte;
//  (d) `srpg_motor: "v1"` desativa o Tutor sem perder dados v2 nem quebrar sessões clássicas;
//  (e) nenhum marcador de pendência/código provisório em src/ e nenhum import de "obsidian" ou da camada de IA em
//      src/engine*.ts.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ResultadoComando } from "./controller";
import { CAP_TENTATIVAS_TECNICAS } from "./engine";
import { NOTA_A, NOTA_B, conduzir, criarAmbienteKF, type AmbienteKF } from "./test-helpers-kf";
import type { ItemBateria, KumonFeynmanSaveState, PerguntaFeynmanState } from "./types";

/* ------------------------------- Aluno roteirizado ----------------------------- */

type Escolha = "certo" | "dica" | "errado";

interface Politica {
	item(estado: KumonFeynmanSaveState, item: ItemBateria): Escolha;
	feynman(estado: KumonFeynmanSaveState, pergunta: PerguntaFeynmanState): string;
}

const SEMPRE_CERTO: Politica = { item: () => "certo", feynman: () => "causal porque" };

/** Um passo do aluno (como a UI faria) + drenagem. `false` ⇒ nada a fazer sem clique explícito / fase terminal. */
async function passo(amb: AmbienteKF, nota: string, politica: Politica): Promise<boolean> {
	const c = amb.controlador;
	await c.ocioso();
	const e = c.estado(nota);
	if (!e) return false;
	let r: ResultadoComando;
	switch (e.faseAtual) {
		case "DIAGNOSTICO":
			if (e.diagnosticoQuestoes.length !== 2) return false;
			r = await c.despacharSessao(nota, { tipo: "SUBMETER_DIAGNOSTICO", respostas: ["certo", "certo"] });
			break;
		case "PONTE_INTUITIVA":
			if (!e.ponte) return false;
			r = e.ponte.concluida ? await c.concluirPonte(nota) : await c.despacharSessao(nota, { tipo: "SUBMETER_MICROCHECK_PONTE", indiceEscolhido: 0 });
			break;
		case "N1":
		case "N2":
		case "N3": {
			const nivel = e.faseAtual === "N1" ? 1 : e.faseAtual === "N2" ? 2 : 3;
			const pre = nivel === 2 ? e.preExecucao.n2 : nivel === 3 ? e.preExecucao.n3 : undefined;
			if (nivel !== 1 && pre?.aprovada !== true) {
				r = await c.despacharSessao(nota, { tipo: "SUBMETER_PRE_EXECUCAO", nivel: nivel as 2 | 3, texto: "ok: regra + condição" });
				break;
			}
			const item = e.bateriaAtual?.[e.indiceSlotAtual];
			if (!item || item.statusResolucao !== "PENDENTE") return false;
			const escolha = politica.item(e, item);
			r =
				escolha === "dica"
					? await c.despacharSessao(nota, { tipo: "PEDIR_DICA_SLOT" })
					: await c.despacharSessao(nota, { tipo: "SUBMETER_RESPOSTA_ITEM", resposta: escolha === "certo" ? "certo" : "não sei" });
			break;
		}
		case "FEYNMAN": {
			const pergunta = e.feynmanPerguntas.find((p) => !p.aprovado && !p.respostaModeloExibida);
			if (!pergunta) return false;
			r = await c.despacharSessao(nota, { tipo: "SUBMETER_FEYNMAN", indice: pergunta.indice, resposta: politica.feynman(e, pergunta) });
			break;
		}
		default:
			return false;
	}
	await c.ocioso();
	return r.ok && r.mudou;
}

async function ate(amb: AmbienteKF, nota: string, politica: Politica, maximo = 400): Promise<KumonFeynmanSaveState> {
	for (let i = 0; i < maximo; i++) if (!(await passo(amb, nota, politica))) break;
	await amb.controlador.ocioso();
	const estado = amb.controlador.estado(nota);
	assert.ok(estado);
	return estado;
}

async function abrir(amb: AmbienteKF, nota = NOTA_A): Promise<KumonFeynmanSaveState> {
	const r = await amb.controlador.abrirNota(nota);
	assert.equal(r.ok, true, JSON.stringify(r));
	await amb.controlador.ocioso();
	const estado = amb.controlador.estado(nota);
	assert.ok(estado);
	return estado;
}

/** Até o slot `slot` do nível `fase` (aluno perfeito). */
async function irAte(amb: AmbienteKF, fase: "N2" | "N3", slot: number): Promise<KumonFeynmanSaveState> {
	for (let i = 0; i < 60; i++) {
		const e = amb.controlador.estado(NOTA_A);
		if (e?.faseAtual === fase && e.indiceSlotAtual === slot && e.bateriaAtual && (fase !== "N2" || e.preExecucao.n2?.aprovada === true)) return e;
		assert.ok(await passo(amb, NOTA_A, SEMPRE_CERTO), `travou antes de ${fase}[${slot}] (fase ${e?.faseAtual})`);
	}
	assert.fail(`não chegou em ${fase}[${slot}]`);
}

const ocorrencias = (lista: readonly string[], valor: string): number => lista.filter((x) => x === valor).length;

/* ------------------------------------- (a) ------------------------------------- */

describe("(a) Recuperação Direcionada até CONCLUIDO, com reload antes do frontmatter", () => {
	it("um clique por pilar, variação Feynman, XP_BONUS/DOMINIO/HP_100 uma vez e XP_SLOT sem duplicar", async () => {
		const amb = await criarAmbienteKF({ notas: { [NOTA_A]: { materia: "calculo", autor: "eu" } } });
		await abrir(amb);

		// Ciclo 0: N3 com 2/5 independentes (slots 2..4 resolvidos só após dica) nas DUAS baterias ⇒ Reteste mecânico.
		const politica: Politica = {
			item: (e, item) => (e.faseAtual === "N3" && e.ciclosRecuperacao === 0 && item.slotIndex >= 2 && item.tentativas === 0 ? "dica" : "certo"),
			feynman: (e) => (e.ciclosRecuperacao <= 1 ? "não sei" : "causal porque"),
		};
		let e = await ate(amb, NOTA_A, politica);
		assert.equal(e.faseAtual, "AGUARDANDO_RETESTE");
		assert.equal(e.mecanica, "Reteste");
		assert.equal(e.conceito, "Pendente");
		assert.equal(e.bateriasExecutadas.N3, 2);
		assert.ok(e.retesteMotivos.includes("MECANICA"));
		// N2: 5 × 10 · N3: só os slots 0 e 1 pontuaram — e o reforço NÃO os pagou de novo.
		assert.equal(amb.motor.dados.xpGeral, 70);
		assert.equal(amb.motor.dados.hpKumonFeynman[NOTA_A], 0, "nenhum pilar OK ⇒ HP_0 do ciclo 0");
		assert.equal(amb.storage.fm(NOTA_A).srpg_mecanica, "Reteste");

		// Nada recomeça sozinho: nem drenagem nem passo do aluno saem de AGUARDANDO_RETESTE.
		const chamadas = amb.ia.chamadas.length;
		await amb.controlador.processarOutbox();
		assert.equal(await passo(amb, NOTA_A, politica), false);
		assert.equal(amb.controlador.estado(NOTA_A)?.faseAtual, "AGUARDANDO_RETESTE");
		assert.equal(amb.ia.chamadas.length, chamadas);

		// Clique 1 — pilar Mecânica: nova bateria N3 (a Pré-Execução N3 aprovada é mantida).
		assert.equal((await amb.controlador.iniciarRecuperacao(NOTA_A)).ok, true);
		await amb.controlador.ocioso();
		e = amb.controlador.estado(NOTA_A) as KumonFeynmanSaveState;
		assert.equal(e.faseAtual, "N3");
		assert.equal(e.ciclosRecuperacao, 1);
		assert.equal(e.preExecucao.n3?.aprovada, true);

		// Mecânica OK; Feynman sem explicação causal ⇒ Conceito em Reteste e novo AGUARDANDO_RETESTE (entre pilares).
		e = await ate(amb, NOTA_A, politica);
		assert.equal(e.faseAtual, "AGUARDANDO_RETESTE");
		assert.equal(e.mecanica, "OK");
		assert.equal(e.conceito, "Reteste");
		assert.ok(e.feynmanPerguntas.every((p) => p.respostaModeloExibida && !p.aprovado));
		assert.equal(amb.motor.dados.xpGeral, 100, "slots N3 0 e 1 não pagam de novo; 2..4 pagam uma vez");
		assert.equal(amb.motor.dados.hpKumonFeynman[NOTA_A], 50, "um pilar OK ⇒ HP_50 do ciclo 1");
		const perguntasOriginais = e.feynmanPerguntas.map((p) => p.pergunta);

		// Clique 2 — pilar Conceito: variações equivalentes das 3 perguntas não aprovadas.
		assert.equal((await amb.controlador.iniciarRecuperacao(NOTA_A)).ok, true);
		await amb.controlador.ocioso();
		e = amb.controlador.estado(NOTA_A) as KumonFeynmanSaveState;
		assert.equal(e.faseAtual, "FEYNMAN");
		assert.equal(e.ciclosRecuperacao, 2);
		assert.equal(amb.ia.contar("gerarVariacaoFeynman"), 3);
		e.feynmanPerguntas.forEach((p, i) => assert.notEqual(p.pergunta, perguntasOriginais[i], `variação da pergunta ${p.indice}`));

		// Reload ANTES do frontmatter: o plugin "morre" na primeira escrita de nota após o CONCLUIDO confirmado.
		let caiu = false;
		amb.storage.aoProcessarFrontMatter = () => {
			if (caiu || amb.motor.dados.kumonFeynman[NOTA_A]?.faseAtual !== "CONCLUIDO") return;
			caiu = true;
			amb.controlador.encerrar();
			throw new Error("plugin descarregado no meio da escrita");
		};
		e = await ate(amb, NOTA_A, politica);
		assert.equal(e.faseAtual, "CONCLUIDO");
		assert.ok(caiu, "o reload aconteceu antes do frontmatter");
		const noDisco = amb.storage.dadosSalvos();
		assert.ok(noDisco.outbox.some((ef) => ef.status === "PENDENTE"), "efeitos do CONCLUIDO seguem PENDENTE no data.json");
		assert.equal(amb.storage.fm(NOTA_A).srpg_dominio ?? 0, 0, "srpg_dominio ainda não escrito");

		amb.storage.aoProcessarFrontMatter = null;
		const novo = await amb.recarregar();
		await novo.controlador.iniciar();
		await novo.controlador.ocioso();

		const d = novo.motor.dados;
		const final = novo.controlador.estado(NOTA_A) as KumonFeynmanSaveState;
		assert.equal(final.faseAtual, "CONCLUIDO");
		assert.deepEqual(d.outbox, []);
		// 10 slots únicos (N2 + N3) × 10 + XP_BONUS 30 — nenhum XP_SLOT duplicado, nenhum bônus em dobro.
		assert.equal(d.xpGeral, 130);
		assert.equal(d.materias.calculo.xp, 130);
		assert.equal(d.hpKumonFeynman[NOTA_A], 100);
		const sid = final.sessionId;
		for (const chave of [`${sid}:XP_BONUS`, `${sid}:DOMINIO`, `${sid}:HP_100`]) assert.equal(ocorrencias(d.recompensasAplicadasIds, chave), 1, chave);
		const slots = d.recompensasAplicadasIds.filter((k) => k.startsWith(`${sid}:XP_SLOT:`));
		assert.equal(slots.length, 10);
		assert.equal(new Set(slots).size, 10);
		const fm = novo.storage.fm(NOTA_A);
		assert.equal(fm.srpg_dominio, 1);
		assert.equal(fm.srpg_mecanica, "OK");
		assert.equal(fm.srpg_conceito, "OK");
		assert.equal(fm.autor, "eu", "YAML do usuário preservado");
		assert.deepEqual(novo.storage.dadosSalvos().recompensasAplicadasIds, d.recompensasAplicadasIds);
	});
});

/* ------------------------------------- (b) ------------------------------------- */

describe("(b) 3 falhas técnicas consecutivas", () => {
	it("bloqueiam a execução automática até RETENTAR_EFEITO, sem mudar faseAtual nem marcar Reteste", async () => {
		const amb = await criarAmbienteKF();
		await abrir(amb);
		const antes = await irAte(amb, "N2", 1);
		const fmAntes = { ...amb.storage.fm(NOTA_A) };
		amb.ia.roteirizar("avaliarRespostaItem", { falha: "REDE" }, { falha: "TIMEOUT" }, { falha: "REDE" });
		const chamadas = amb.ia.contar("avaliarRespostaItem");

		assert.equal((await amb.controlador.despacharSessao(NOTA_A, { tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "certo" })).ok, true);
		await amb.controlador.ocioso();
		assert.equal(amb.ia.contar("avaliarRespostaItem"), chamadas + CAP_TENTATIVAS_TECNICAS);

		const depois = amb.controlador.estado(NOTA_A) as KumonFeynmanSaveState;
		for (const campo of ["faseAtual", "indiceSlotAtual", "mecanica", "conceito", "retesteMotivos", "ciclosRecuperacao", "bateriasExecutadas", "bateriaAtual", "preExecucao"] as const) {
			assert.deepEqual(depois[campo], antes[campo], campo);
		}
		assert.deepEqual(amb.storage.fm(NOTA_A), fmAntes, "nenhum Reteste escrito na nota");
		const efeito = amb.motor.dados.outbox.find((ef) => ef.tipo === "CHAMAR_IA" && ef.payload.operacao === "avaliarRespostaItem");
		assert.ok(efeito);
		assert.equal(efeito.status, "FALHOU");
		assert.equal(efeito.tentativasTecnicas, CAP_TENTATIVAS_TECNICAS);
		const [erro] = amb.controlador.errosTecnicos(`SESSION:${antes.sessionId}`);
		assert.equal(erro?.bloqueado, true);

		// Bloqueado: nem drenagem, nem nova submissão, nem reload reexecutam.
		await amb.controlador.processarOutbox();
		await amb.controlador.despacharSessao(NOTA_A, { tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "certo" });
		await amb.controlador.ocioso();
		const novo = await amb.recarregar();
		await novo.controlador.iniciar();
		await novo.controlador.ocioso();
		assert.equal(novo.ia.contar("avaliarRespostaItem"), chamadas + CAP_TENTATIVAS_TECNICAS);
		assert.equal(novo.controlador.estado(NOTA_A)?.indiceSlotAtual, antes.indiceSlotAtual);
		assert.equal(novo.controlador.errosTecnicos()[0]?.bloqueado, true);

		// RETENTAR_EFEITO (clique explícito): mesmo effectId, uma avaliação, o slot avança como resposta independente.
		assert.equal((await novo.controlador.retentarEfeito(efeito.effectId)).ok, true);
		await novo.controlador.ocioso();
		const retomado = novo.controlador.estado(NOTA_A) as KumonFeynmanSaveState;
		assert.equal(novo.ia.contar("avaliarRespostaItem"), chamadas + CAP_TENTATIVAS_TECNICAS + 1);
		assert.equal(retomado.indiceSlotAtual, antes.indiceSlotAtual + 1);
		assert.equal(retomado.bateriaAtual?.[antes.indiceSlotAtual].statusResolucao, "INDEPENDENTE");
		assert.deepEqual(novo.controlador.errosTecnicos(), []);
		assert.ok(novo.motor.dados.outbox.every((ef) => ef.status !== "FALHOU"));
	});
});

/* ------------------------------------- (c) ------------------------------------- */

describe("(c) reload no meio do N2", () => {
	it("preserva indiceSlotAtual, bateriaAtual, preExecucao, diagnosticoQuestoes e ponte — e retoma a avaliação pendente uma vez", async () => {
		const amb = await criarAmbienteKF();
		await abrir(amb);
		await irAte(amb, "N2", 2);
		// A avaliação do slot 2 fica PENDENTE (IA ocupada pelo fluxo clássico) quando o plugin recarrega.
		amb.ia.roteirizar("avaliarRespostaItem", { falha: "ocupado" });
		await amb.controlador.despacharSessao(NOTA_A, { tipo: "SUBMETER_RESPOSTA_ITEM", resposta: "certo" });
		await amb.controlador.ocioso();
		const antes = amb.controlador.estado(NOTA_A) as KumonFeynmanSaveState;
		assert.equal(amb.motor.dados.outbox.filter((ef) => ef.status === "PENDENTE").length, 1);
		const chamadas = amb.ia.contar("avaliarRespostaItem");

		const novo = await amb.recarregar();
		const recarregado = novo.controlador.estado(NOTA_A) as KumonFeynmanSaveState;
		assert.equal(recarregado.faseAtual, "N2");
		assert.equal(recarregado.indiceSlotAtual, 2);
		assert.deepEqual(recarregado.bateriaAtual, antes.bateriaAtual);
		assert.equal(recarregado.bateriaAtual?.length, 5);
		assert.deepEqual(recarregado.preExecucao, antes.preExecucao);
		assert.equal(recarregado.preExecucao.n2?.aprovada, true);
		assert.deepEqual(recarregado.diagnosticoQuestoes, antes.diagnosticoQuestoes);
		assert.equal(recarregado.diagnosticoQuestoes.length, 2);
		assert.deepEqual(recarregado.ponte, antes.ponte);
		assert.ok(recarregado.ponte?.concluida);
		assert.deepEqual(recarregado, antes);

		await novo.controlador.iniciar();
		await novo.controlador.ocioso();
		assert.equal(novo.ia.contar("avaliarRespostaItem"), chamadas + 1, "a avaliação pendente roda exatamente uma vez");
		const retomado = novo.controlador.estado(NOTA_A) as KumonFeynmanSaveState;
		assert.equal(retomado.indiceSlotAtual, 3);
		assert.equal(retomado.bateriaAtual?.[2].statusResolucao, "INDEPENDENTE");
		const final = await conduzir(novo, NOTA_A);
		assert.equal(final?.faseAtual, "CONCLUIDO");
		assert.equal(novo.motor.dados.xpGeral, 130);
	});
});

/* ------------------------------------- (d) ------------------------------------- */

describe('(d) srpg_motor: "v1"', () => {
	it("desativa o Tutor sem perder dados v2, drena os efeitos PENDENTE e mantém o fluxo clássico funcionando", async () => {
		const amb = await criarAmbienteKF({ notas: { [NOTA_A]: { materia: "calculo" }, [NOTA_B]: { materia: "calculo" } } });
		await abrir(amb);
		// Até a Ponte concluída; a geração da bateria N2 fica PENDENTE (IA ocupada) no momento da troca de motor.
		for (let i = 0; i < 10; i++) {
			const e = amb.controlador.estado(NOTA_A);
			if (e?.faseAtual === "PONTE_INTUITIVA" && e.ponte?.concluida) break;
			assert.ok(await passo(amb, NOTA_A, SEMPRE_CERTO));
		}
		amb.ia.roteirizar("gerarBateria", { falha: "ocupado" });
		assert.equal((await amb.controlador.concluirPonte(NOTA_A)).ok, true);
		await amb.controlador.ocioso();
		const sessao = amb.controlador.estado(NOTA_A) as KumonFeynmanSaveState;
		assert.equal(sessao.faseAtual, "N2");
		assert.equal(sessao.bateriaAtual, null);
		assert.equal(amb.motor.dados.outbox.filter((ef) => ef.status === "PENDENTE").length, 1);

		await amb.motor.atualizarDados((d) => {
			d.srpg_motor = "v1";
		});
		assert.equal(amb.controlador.ativo, false);

		// Todo comando do estudante é recusado com motivo explícito, sem tocar no estado v2.
		const recusas: ResultadoComando[] = [
			await amb.controlador.abrirNota(NOTA_A),
			await amb.controlador.abrirNota(NOTA_B),
			await amb.controlador.iniciarNovoBloco(NOTA_A),
			await amb.controlador.definirModo(NOTA_A, "MANUAL_OFFLINE"),
			await amb.controlador.despacharSessao(NOTA_A, { tipo: "SUBMETER_PRE_EXECUCAO", nivel: 2, texto: "ok" }),
			await amb.controlador.despacharModulo("calculo::Calculo/Limites", { tipo: "SUBMETER_CACA_ERRO", resposta: "x" }),
			await amb.controlador.concluirPonte(NOTA_A),
			await amb.controlador.iniciarRecuperacao(NOTA_A),
		];
		for (const r of recusas) assert.deepEqual(r.ok ? "aceito" : r.motivo, "motor-v1");
		const prova = await amb.controlador.prepararProvaProficiencia(null);
		assert.equal(prova.ok, false);
		assert.equal(prova.ok ? null : prova.motivo, "motor-v1");
		assert.equal(amb.motor.dados.kumonFeynman[NOTA_B], undefined, "nenhuma sessão nova criada em v1");
		assert.equal(amb.controlador.estado(NOTA_A)?.preExecucao.n2, undefined);

		// A outbox continua sendo drenada em segundo plano: a bateria pendente chega mesmo com o motor v1.
		amb.agendador.disparar();
		await amb.controlador.ocioso();
		assert.equal(amb.controlador.estado(NOTA_A)?.bateriaAtual?.length, 5);
		assert.deepEqual(amb.motor.dados.outbox, []);

		// O fluxo clássico segue funcionando (XP, matéria e frontmatter clássicos).
		const xpAntes = amb.motor.dados.xpGeral;
		const classica = await amb.motor.concluirSessao({ notePath: NOTA_B, tipoSessao: "revisao" });
		assert.ok(classica.ok);
		assert.ok(amb.motor.dados.xpGeral > xpAntes);
		assert.equal(amb.storage.fm(NOTA_B).nivel_dominio, 1);

		// Reload com v1: o estado v2 continua intacto no data.json.
		const v2Salvo = JSON.parse(JSON.stringify(amb.motor.dados.kumonFeynman));
		const novo = await amb.recarregar();
		await novo.controlador.iniciar();
		await novo.controlador.ocioso();
		assert.equal(novo.motor.dados.srpg_motor, "v1");
		assert.deepEqual(novo.motor.dados.kumonFeynman, v2Salvo);
		assert.equal((await novo.controlador.abrirNota(NOTA_A)).ok, false);

		// Reativar v2 retoma a MESMA sessão de onde parou, até CONCLUIDO.
		await novo.motor.atualizarDados((d) => {
			d.srpg_motor = "v2";
		});
		assert.equal((await novo.controlador.abrirNota(NOTA_A)).ok, true);
		await novo.controlador.ocioso();
		assert.equal(novo.controlador.estado(NOTA_A)?.sessionId, sessao.sessionId);
		const final = await conduzir(novo, NOTA_A);
		assert.equal(final?.faseAtual, "CONCLUIDO");
		assert.equal(final?.sessionId, sessao.sessionId);
	});
});

/* ------------------------------------- (e) ------------------------------------- */

const RAIZ = process.cwd();

function semComentarios(codigo: string): string {
	return codigo.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

function especificadores(codigo: string): string[] {
	const achados: string[] = [];
	for (const m of codigo.matchAll(/\b(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']/g)) achados.push(m[1]);
	for (const m of codigo.matchAll(/\bimport\s*["']([^"']+)["']/g)) achados.push(m[1]);
	for (const m of codigo.matchAll(/\b(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/g)) achados.push(m[1]);
	return achados;
}

describe("(e) código sem pendências e motor puro isolado", () => {
	const fontes = readdirSync(join(RAIZ, "src"))
		.filter((nome) => nome.endsWith(".ts"))
		.map((nome) => ({ nome: `src/${nome}`, texto: readFileSync(join(RAIZ, "src", nome), "utf8") }));

	it("nenhum marcador de pendência ou código provisório em src/ (nem em main.ts)", () => {
		// Padrões montados em partes para que este próprio arquivo não os contenha literalmente.
		const marcadores = [
			new RegExp(`\\b${"TO"}${"DO"}\\b`),
			new RegExp(`\\b${"FIX"}${"ME"}\\b`),
			new RegExp(`\\b${"XX"}${"X"}\\b`),
			new RegExp(`\\b${"HA"}${"CK"}\\b`),
			new RegExp(`\\b${"stu"}${"bs?"}\\b`, "i"),
			new RegExp(`${"not "}${"implemented"}`, "i"),
			new RegExp(`n[ãa]o ${"implementad"}[oa]`, "i"),
			new RegExp(`${"lorem "}${"ipsum"}`, "i"),
		];
		const arquivos = [...fontes, { nome: "main.ts", texto: readFileSync(join(RAIZ, "main.ts"), "utf8") }];
		assert.ok(arquivos.length > 40);
		for (const { nome, texto } of arquivos) {
			for (const marcador of marcadores) assert.doesNotMatch(texto, marcador, `${nome}: ${marcador}`);
		}
	});

	it('src/engine*.ts não importa "obsidian" nem a camada de IA (src/ai*.ts)', () => {
		const motores = fontes.filter(({ nome }) => /^src\/engine[^/]*\.ts$/.test(nome) && !nome.endsWith(".test.ts"));
		assert.ok(motores.length >= 7, motores.map((m) => m.nome).join(", "));
		for (const { nome, texto } of motores) {
			const usados = especificadores(semComentarios(texto));
			assert.ok(usados.length > 0 || nome === "src/engine-util.ts", `${nome}: detector sem imports`);
			for (const especificador of usados) {
				assert.notEqual(especificador, "obsidian", `${nome} importa obsidian`);
				assert.doesNotMatch(especificador, /^\.\/ai(?:[-.]|$)/, `${nome} importa ${especificador}`);
			}
		}
	});
});
