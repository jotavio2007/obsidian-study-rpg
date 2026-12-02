// Orquestrador Durável Kumon-Feynman (DELTA_SPEC §1.2 e §6.1): fila serial, commit atômico, outbox por effectId,
// reparos de schema, isolamento de falha técnica, congelamento por falha de gravação, resultados tardios, retomada
// após reload, recompensas idempotentes e preservação do YAML. IA = mock determinístico de `callAIProvider`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CAP_TENTATIVAS_TECNICAS } from "./engine";
import { adiado } from "./test-helpers";
import {
	ALUNO_PERFEITO,
	CORPO_EXATAS,
	IAFalsaKF,
	NOTA_A,
	NOTA_B,
	PADRAO,
	conduzir,
	criarAmbienteKF,
	passoDoAluno,
	type AmbienteKF,
} from "./test-helpers-kf";
import type { DadosPlugin, KumonFeynmanSaveState } from "./types";

const camposKF = (d: DadosPlugin) => ({
	kumonFeynman: d.kumonFeynman,
	moduloProgress: d.moduloProgress,
	outbox: d.outbox,
	recompensasAplicadasIds: d.recompensasAplicadasIds,
	hpKumonFeynman: d.hpKumonFeynman,
	xpGeral: d.xpGeral,
});

/** O data.json gravado é exatamente o estado confirmado em memória (nada parcial). */
function assertDiscoIgualMemoria(amb: AmbienteKF): void {
	assert.deepEqual(camposKF(amb.storage.dadosSalvos()), JSON.parse(JSON.stringify(camposKF(amb.motor.dados))));
}

async function abrir(amb: AmbienteKF, nota = NOTA_A): Promise<KumonFeynmanSaveState> {
	const r = await amb.controlador.abrirNota(nota);
	assert.equal(r.ok, true, JSON.stringify(r));
	await amb.controlador.ocioso();
	const estado = amb.controlador.estado(nota);
	assert.ok(estado);
	return estado;
}

describe("Controller KF — fila serial, outbox e commit atômico", () => {
	it("abrir a nota cria a sessão, executa a outbox (IA + frontmatter) e persiste tudo atomicamente", async () => {
		const amb = await criarAmbienteKF();
		const estado = await abrir(amb);
		assert.equal(estado.faseAtual, "DIAGNOSTICO");
		assert.equal(estado.diagnosticoQuestoes.length, 2);
		assert.equal(amb.ia.contar("gerarDiagnostico"), 1);
		assert.deepEqual(amb.motor.dados.outbox, []);
		assert.equal(amb.storage.fm(NOTA_A).srpg_bloco, 1);
		assertDiscoIgualMemoria(amb);
	});

	it("nota sem matéria é recusada sem tocar no estado", async () => {
		// Fora da pasta "Calculo" (regra de pasta padrão) e sem `materia` no frontmatter.
		const amb = await criarAmbienteKF({ notas: { "Outros/Solta.md": { tags: ["x"] } } });
		const r = await amb.controlador.abrirNota("Outros/Solta.md");
		assert.equal(r.ok, false);
		assert.equal(r.ok === false && r.motivo, "sem-materia");
		assert.deepEqual(amb.motor.dados.kumonFeynman, {});
		assert.equal(amb.ia.chamadas.length, 0);
	});

	it("fluxo completo do aluno perfeito: CONCLUIDO com XP, HP, Domínio e pilares OK aplicados UMA vez", async () => {
		const amb = await criarAmbienteKF({ notas: { [NOTA_A]: { materia: "calculo", tags: ["limites"], autor: "eu" } } });
		await abrir(amb);
		const final = await conduzir(amb, NOTA_A);
		assert.equal(final?.faseAtual, "CONCLUIDO");
		// Diagnóstico 2/2 ⇒ N2 direto: 5 slots no N2 + 5 no N3 (10 XP cada) + XP_BONUS (30).
		assert.equal(amb.motor.dados.xpGeral, 130);
		assert.equal(amb.motor.dados.materias.calculo.xp, 130);
		assert.equal(amb.motor.dados.hpKumonFeynman[NOTA_A], 100);
		const fm = amb.storage.fm(NOTA_A);
		assert.equal(fm.srpg_dominio, 1);
		assert.equal(fm.srpg_mecanica, "OK");
		assert.equal(fm.srpg_conceito, "OK");
		assert.equal(fm.autor, "eu");
		assert.deepEqual(fm.tags, ["limites"]);
		assert.deepEqual(amb.motor.dados.outbox, []);
		const sid = final?.sessionId;
		for (const chave of [`${sid}:XP_BONUS`, `${sid}:HP_100`, `${sid}:DOMINIO`, `${sid}:XP_SLOT:3:4`]) {
			assert.ok(amb.motor.dados.recompensasAplicadasIds.includes(chave), chave);
		}
		assertDiscoIgualMemoria(amb);
	});

	it("double-tap: duas submissões simultâneas geram UMA única avaliação (fila serial + guarda do motor)", async () => {
		const amb = await criarAmbienteKF();
		await abrir(amb);
		const respostas: [string, string] = ["certo", "certo"];
		await Promise.all([
			amb.controlador.despacharSessao(NOTA_A, { tipo: "SUBMETER_DIAGNOSTICO", respostas }),
			amb.controlador.despacharSessao(NOTA_A, { tipo: "SUBMETER_DIAGNOSTICO", respostas }),
			amb.controlador.processarOutbox(),
			amb.controlador.processarOutbox(),
		]);
		await amb.controlador.ocioso();
		assert.equal(amb.ia.contar("avaliarDiagnostico"), 1);
		assert.equal(amb.controlador.estado(NOTA_A)?.faseAtual, "PONTE_INTUITIVA");
	});
});

describe("Controller KF — reparos de schema e falhas técnicas", () => {
	it("até 2 reparos de formato por chamada NÃO consomem tentativa pedagógica nem técnica", async () => {
		const ia = new IAFalsaKF();
		ia.roteirizar("gerarDiagnostico", [{ lixo: true }, "nem json", PADRAO]);
		const amb = await criarAmbienteKF({ ia });
		const estado = await abrir(amb);
		assert.equal(ia.chamadas[0].tentativas, 3);
		assert.equal(estado.diagnosticoQuestoes.length, 2);
		assert.deepEqual(amb.motor.dados.outbox, []);
		assert.deepEqual(amb.controlador.errosTecnicos(), []);
	});

	it("schema inválido após os reparos ⇒ EFEITO_FALHOU isolado; 3 falhas consecutivas bloqueiam até RETENTAR_EFEITO", async () => {
		const ia = new IAFalsaKF();
		ia.roteirizar("gerarDiagnostico", [{ lixo: 1 }], [{ lixo: 2 }], [{ lixo: 3 }]);
		const amb = await criarAmbienteKF({ ia });
		const estado = await abrir(amb);
		assert.equal(ia.contar("gerarDiagnostico"), CAP_TENTATIVAS_TECNICAS, "retentativa automática até o cap");
		assert.equal(estado.faseAtual, "DIAGNOSTICO");
		assert.deepEqual(estado.diagnosticoQuestoes, []);
		assert.deepEqual(estado.retesteMotivos, []);
		const [efeito] = amb.motor.dados.outbox;
		assert.equal(efeito.status, "FALHOU");
		assert.equal(efeito.tentativasTecnicas, 3);
		const erros = amb.controlador.errosTecnicos();
		assert.equal(erros.length, 1);
		assert.equal(erros[0].bloqueado, true);
		assert.match(erros[0].mensagem, /3\/3/);
		// Bloqueado: novas drenagens não reexecutam.
		await amb.controlador.processarOutbox();
		assert.equal(ia.contar("gerarDiagnostico"), 3);
		// Clique explícito em RETENTAR: mesmo effectId, contador preservado; agora a IA responde.
		const r = await amb.controlador.retentarEfeito(efeito.effectId);
		assert.equal(r.ok, true);
		await amb.controlador.ocioso();
		assert.equal(amb.controlador.estado(NOTA_A)?.diagnosticoQuestoes.length, 2);
		assert.deepEqual(amb.motor.dados.outbox, []);
		assert.deepEqual(amb.controlador.errosTecnicos(), []);
	});

	it("falha de REDE nunca altera o estado pedagógico (só o PendingEffect muda)", async () => {
		const ia = new IAFalsaKF();
		const amb = await criarAmbienteKF({ ia });
		await abrir(amb);
		ia.roteirizar("avaliarDiagnostico", { falha: "REDE" }, { falha: "TIMEOUT" }, { falha: "REDE" });
		// Estado pedagógico logo após a submissão do aluno (antes de qualquer falha técnica).
		const capturas: KumonFeynmanSaveState[] = [];
		ia.antesDeResponder = async () => {
			capturas.push(JSON.parse(JSON.stringify(amb.controlador.estado(NOTA_A))) as KumonFeynmanSaveState);
		};
		await amb.controlador.despacharSessao(NOTA_A, { tipo: "SUBMETER_DIAGNOSTICO", respostas: ["certo", "certo"] });
		await amb.controlador.ocioso();
		const depois = amb.controlador.estado(NOTA_A);
		assert.equal(capturas.length, 3);
		assert.deepEqual(depois, capturas[0], "as 3 falhas técnicas não mudaram nada pedagógico");
		const efeito = amb.motor.dados.outbox.find((e) => e.tipo === "CHAMAR_IA");
		assert.equal(efeito?.status, "FALHOU");
		assert.equal(efeito?.tentativasTecnicas, 3);
	});

	it("IA ocupada (lock do fluxo clássico) adia o efeito sem falha e reagenda a drenagem", async () => {
		const ia = new IAFalsaKF();
		ia.roteirizar("gerarDiagnostico", { falha: "ocupado" });
		const amb = await criarAmbienteKF({ ia });
		await abrir(amb);
		const [efeito] = amb.motor.dados.outbox;
		assert.equal(efeito.status, "PENDENTE");
		assert.equal(efeito.tentativasTecnicas, 0);
		assert.equal(amb.agendador.pendentes, 1);
		amb.agendador.disparar();
		await amb.controlador.ocioso();
		assert.equal(amb.controlador.estado(NOTA_A)?.diagnosticoQuestoes.length, 2);
	});
});

describe("Controller KF — falha de PERSISTIR_ESTADO (política desacoplada)", () => {
	it("falha ao gravar: aborta a outbox, não chama IA, congela mutações e só retoma no RETENTAR", async () => {
		const amb = await criarAmbienteKF();
		await abrir(amb);
		const outboxAntes = JSON.stringify(amb.motor.dados.outbox);
		amb.storage.falhaSaveData = 1;
		const r = await amb.controlador.despacharSessao(NOTA_A, { tipo: "SUBMETER_DIAGNOSTICO", respostas: ["certo", "certo"] });
		assert.equal(r.ok, false);
		assert.equal(r.ok === false && r.motivo, "persistencia");
		assert.ok(amb.controlador.falhaPersistencia);
		assert.equal(JSON.stringify(amb.motor.dados.outbox), outboxAntes, "nada confirmado em memória");
		await amb.controlador.ocioso();
		assert.equal(amb.ia.contar("avaliarDiagnostico"), 0, "nenhuma IA chamada");
		// Mutações bloqueadas até o retry.
		const bloqueada = await amb.controlador.despacharSessao(NOTA_A, { tipo: "PEDIR_DICA_SLOT" });
		assert.equal(bloqueada.ok === false && bloqueada.motivo, "congelado");
		assert.equal(await amb.controlador.retentarPersistencia(), true);
		await amb.controlador.ocioso();
		assert.equal(amb.controlador.falhaPersistencia, null);
		assert.equal(amb.ia.contar("avaliarDiagnostico"), 1);
		assert.equal(amb.controlador.estado(NOTA_A)?.faseAtual, "PONTE_INTUITIVA");
		assertDiscoIgualMemoria(amb);
	});

	it("commit coordenado: se a gravação do RESULTADO da IA falha, nada é confirmado e o efeito segue recuperável", async () => {
		const amb = await criarAmbienteKF();
		await abrir(amb);
		await amb.controlador.despacharSessao(NOTA_A, { tipo: "SUBMETER_DIAGNOSTICO", respostas: ["certo", "certo"] });
		// A próxima gravação é a do commit do resultado (avaliarDiagnostico) — falha.
		amb.storage.falhaSaveData = 1;
		await amb.controlador.ocioso();
		const efeito = amb.motor.dados.outbox.find((e) => e.tipo === "CHAMAR_IA");
		assert.equal(efeito?.status, "PENDENTE", "efeito original permanece");
		assert.equal(amb.controlador.estado(NOTA_A)?.faseAtual, "DIAGNOSTICO", "resultado não confirmado");
		assert.equal(amb.storage.dadosSalvos().outbox.find((e) => e.tipo === "CHAMAR_IA")?.status, "PENDENTE");
		assert.ok(amb.controlador.falhaPersistencia);
		// RETENTAR reaplica o MESMO resultado (sem nova chamada de IA) num único commit.
		assert.equal(await amb.controlador.retentarPersistencia(), true);
		await amb.controlador.ocioso();
		assert.equal(amb.ia.contar("avaliarDiagnostico"), 1);
		assert.equal(amb.controlador.estado(NOTA_A)?.faseAtual, "PONTE_INTUITIVA");
		assert.ok(amb.motor.dados.outbox.every((e) => e.status !== "CONCLUIDO"));
		assertDiscoIgualMemoria(amb);
	});
});

describe("Controller KF — resultados tardios e retomada após reload", () => {
	it("reload no meio de uma chamada: a nova instância reexecuta o PENDENTE; o resultado tardio da antiga é descartado", async () => {
		const ia = new IAFalsaKF();
		const segurar = adiado<void>();
		let segurou = false;
		ia.antesDeResponder = async (operacao) => {
			if (operacao === "gerarDiagnostico" && !segurou) {
				segurou = true;
				await segurar.promessa;
			}
		};
		const amb = await criarAmbienteKF({ ia });
		await amb.controlador.abrirNota(NOTA_A);
		await new Promise((r) => setImmediate(r));
		assert.equal(amb.storage.dadosSalvos().outbox.filter((e) => e.status === "PENDENTE").length >= 1, true);
		const novo = await amb.recarregar();
		await novo.controlador.iniciar();
		await novo.controlador.ocioso();
		assert.equal(novo.controlador.estado(NOTA_A)?.diagnosticoQuestoes.length, 2);
		const questoes = JSON.stringify(novo.controlador.estado(NOTA_A)?.diagnosticoQuestoes);
		segurar.resolver();
		await amb.controlador.ocioso();
		assert.equal(JSON.stringify(novo.storage.dadosSalvos().kumonFeynman[NOTA_A].diagnosticoQuestoes), questoes, "resultado tardio não sobrescreve");
	});

	it("efeitos FALHOU não são reexecutados após reload; PENDENTE sim — mesmo com srpg_motor = v1", async () => {
		const ia = new IAFalsaKF();
		ia.roteirizar("gerarDiagnostico", [{ x: 1 }], [{ x: 2 }], [{ x: 3 }]);
		const amb = await criarAmbienteKF({ ia, notas: { [NOTA_A]: { materia: "calculo" }, [NOTA_B]: { materia: "calculo" } } });
		await abrir(amb, NOTA_A);
		assert.equal(amb.motor.dados.outbox[0].status, "FALHOU");
		// B fica com o gerarDiagnostico PENDENTE no disco (IA "ocupada" nesta instância).
		ia.roteirizar("gerarDiagnostico", { falha: "ocupado" });
		await abrir(amb, NOTA_B);
		await amb.motor.atualizarDados((d) => {
			d.srpg_motor = "v1";
		});
		const chamadasAntes = ia.contar("gerarDiagnostico");
		const novo = await amb.recarregar();
		assert.equal(novo.motor.dados.srpg_motor, "v1");
		await novo.controlador.iniciar();
		await novo.controlador.ocioso();
		assert.equal(ia.contar("gerarDiagnostico"), chamadasAntes + 1, "só o PENDENTE de B foi retomado");
		assert.equal(novo.controlador.estado(NOTA_B)?.diagnosticoQuestoes.length, 2);
		assert.equal(novo.controlador.estado(NOTA_A)?.diagnosticoQuestoes.length, 0);
		const erros = novo.controlador.errosTecnicos();
		assert.equal(erros.length, 1);
		assert.equal(erros[0].bloqueado, true);
	});

	it("reload no meio do N2 preserva slot, bateria, pré-execução, diagnóstico e ponte", async () => {
		const amb = await criarAmbienteKF();
		await abrir(amb);
		for (let i = 0; i < 20; i++) {
			const e = amb.controlador.estado(NOTA_A);
			if (e?.faseAtual === "N2" && e.indiceSlotAtual === 2) break;
			await passoDoAluno(amb, NOTA_A, ALUNO_PERFEITO);
		}
		const antes = amb.controlador.estado(NOTA_A);
		assert.equal(antes?.faseAtual, "N2");
		assert.equal(antes?.indiceSlotAtual, 2);
		const novo = await amb.recarregar();
		await novo.controlador.iniciar();
		const depois = novo.controlador.estado(NOTA_A);
		assert.deepEqual(depois, antes);
		assert.equal(depois?.bateriaAtual?.length, 5);
		assert.equal(depois?.preExecucao.n2?.aprovada, true);
		assert.equal(depois?.diagnosticoQuestoes.length, 2);
		assert.ok(depois?.ponte?.concluida);
		const final = await conduzir(novo, NOTA_A);
		assert.equal(final?.faseAtual, "CONCLUIDO");
	});
});

describe("Controller KF — recompensas idempotentes e frontmatter", () => {
	it("XP é adiado enquanto há transação clássica pendente (snapshot absoluto) e aplicado depois, uma vez", async () => {
		const amb = await criarAmbienteKF();
		await abrir(amb);
		amb.motor.dados.transacoesPendentes.push({
			sessionId: "v1-pendente",
			tipo: "sessao",
			materia: "calculo",
			snapshotGlobal: { xpGeral: 0, streakDias: 0, ultimoEstudo: null, escudos: 0, ultimoMarcoEscudoXp: 0, missoesDia: amb.motor.dados.missoesDia, xpMateria: 0 },
			notasEsperadas: [],
			timestamp: 0,
		} as unknown as DadosPlugin["transacoesPendentes"][number]);
		await conduzir(amb, NOTA_A);
		assert.equal(amb.controlador.estado(NOTA_A)?.faseAtual, "CONCLUIDO");
		assert.equal(amb.motor.dados.xpGeral, 0, "nenhum XP aplicado com transação v1 pendente");
		assert.ok(amb.motor.dados.outbox.some((e) => e.tipo === "APLICAR_RECOMPENSA" && e.status === "PENDENTE"));
		assert.ok(amb.agendador.pendentes >= 1);
		amb.motor.dados.transacoesPendentes = [];
		amb.agendador.disparar();
		await amb.controlador.ocioso();
		assert.equal(amb.motor.dados.xpGeral, 130);
		assert.deepEqual(amb.motor.dados.outbox, []);
	});

	it("chave já registrada no destino ⇒ o efeito é podado SEM reaplicar o delta", async () => {
		const amb = await criarAmbienteKF();
		await abrir(amb);
		const sid = amb.controlador.estado(NOTA_A)?.sessionId ?? "";
		amb.motor.dados.outbox.push({
			effectId: "manual-xp",
			scope: `SESSION:${sid}`,
			tipo: "APLICAR_RECOMPENSA",
			payload: { campo: "xp", xpDelta: 10 },
			status: "PENDENTE",
			tentativasTecnicas: 0,
			recompensaChave: `${sid}:XP_EXTRA`,
		});
		amb.motor.dados.recompensasAplicadasIds.push(`${sid}:XP_EXTRA`);
		await amb.controlador.processarOutbox();
		assert.equal(amb.motor.dados.xpGeral, 0);
		assert.deepEqual(amb.motor.dados.outbox, []);
	});

	it("srpg_dominio é monotônico no frontmatter (Math.max) e só os 4 campos srpg_* são escritos", async () => {
		const amb = await criarAmbienteKF({ notas: { [NOTA_A]: { materia: "calculo", aliases: ["lim"], nivel_dominio: 2, srpg_dominio: 3 } } });
		const estado = await abrir(amb);
		assert.equal(estado.dominioAtual, 3, "Domínio sincronizado do frontmatter");
		await amb.storage.processFrontMatter(NOTA_A, (fm) => {
			fm.srpg_dominio = 5; // o usuário (ou outra sessão) subiu o Domínio no meio do bloco
		});
		await conduzir(amb, NOTA_A);
		const fm = amb.storage.fm(NOTA_A);
		assert.equal(fm.srpg_dominio, 5, "valorFinal 4 nunca rebaixa o 5 do frontmatter");
		assert.deepEqual(fm.aliases, ["lim"]);
		assert.equal(fm.nivel_dominio, 2);
		assert.equal(fm.materia, "calculo");
		const chaves = Object.keys(fm).filter((k) => k.startsWith("srpg_")).sort();
		assert.deepEqual(chaves, ["srpg_bloco", "srpg_conceito", "srpg_dominio", "srpg_mecanica"]);
		assert.ok(amb.storage.corpo(NOTA_A).includes("$f$"), "corpo intacto");
	});

	it("nota apagada: a escrita pendente de frontmatter é descartada em vez de travar a outbox", async () => {
		const amb = await criarAmbienteKF();
		await abrir(amb);
		amb.motor.dados.outbox.push({
			effectId: "fm-orfao",
			scope: "GLOBAL",
			tipo: "ATUALIZAR_FRONTMATTER",
			payload: { notaPath: "Calculo/Limites/Apagada.md", srpg_mecanica: "Reteste" },
			status: "PENDENTE",
			tentativasTecnicas: 0,
		});
		await amb.controlador.processarOutbox();
		assert.deepEqual(amb.motor.dados.outbox, []);
		assert.ok(amb.avisos.some((a) => a.includes("Apagada.md")));
	});
});

describe("Controller KF — imagens e texto para a IA (DELTA_SPEC §3.6)", () => {
	it("embeds verificados de verdade: imagem existente, ausente e Markdown viram [SEM_LEITURA_VISUAL]", async () => {
		const amb = await criarAmbienteKF({ notas: {} });
		amb.storage.criarNota(NOTA_A, { materia: "calculo" }, `${CORPO_EXATAS}\n![[grafico.png]]\n![[sumiu.png]]\n![](https://x.y/z.png)\n![[B]]\n`);
		amb.storage.criarNota(NOTA_B, { materia: "calculo" }, CORPO_EXATAS);
		amb.storage.arquivos.set("Calculo/Limites/grafico.png", "");
		await abrir(amb);
		const prompt = amb.ia.chamadas.find((c) => c.operacao === "gerarDiagnostico")?.prompt ?? "";
		assert.equal((prompt.match(/\[SEM_LEITURA_VISUAL\]/g) ?? []).length, 3 + 1, "3 imagens + a regra do sistema");
		assert.match(prompt, /\[SEM_LEITURA_VISUAL\] \(imagem: grafico\.png\)/);
		assert.match(prompt, /\[SEM_LEITURA_VISUAL\] \(embed não encontrado: sumiu\.png\)/);
		assert.match(prompt, /\[nota incorporada: B/);
		assert.doesNotMatch(prompt, /!\[\[/);
		assert.doesNotMatch(prompt, /materia: calculo/, "frontmatter fora do prompt");
	});
});
