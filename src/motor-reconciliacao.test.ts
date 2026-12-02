// Motor clássico (continuação de motor.test.ts): reconciliação no onload, serialização pela transactionQueue,
// bloqueio por schemaVersion futuro, recuperação de data.json corrompido, ouvintes e API pública.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adicionarDiasCivis } from "./dates";
import { MotorEstudo } from "./motor";
import { dadosPadrao } from "./storage";
import { criarAmbienteMotor } from "./test-helpers";
import { HOJE, carregarComPendentes, esperada, nota, transacaoManual } from "./test-helpers-motor";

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
