// T2 (parte 1) — recuperação de loadData(), sanitização e filas de serialização (saveQueue / frontmatterQueues).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ArmazenamentoSerial, FilaSerial, FilasPorChave, carregarDados, criarEstadoPadrao, dadosPadrao, sanitizarDados } from "./storage";
import { MemoriaStorage } from "./test-helpers";

const AGORA = () => new Date(1_700_000_000_000);

describe("Estado padrão (SPEC §2.1)", () => {
	it("é exatamente o JSON do contrato", () => {
		assert.deepEqual(dadosPadrao(), {
			srpg_motor: "v2",
			kumonFeynman: {},
			moduloProgress: {},
			outbox: [],
			recompensasAplicadasIds: [],
			hpKumonFeynman: {},
			schemaVersion: 2,
			xpGeral: 0,
			streakDias: 0,
			ultimoEstudo: null,
			escudos: 0,
			ultimoMarcoEscudoXp: 0,
			diaFolgaSemana: null,
			sessoesProcessadas: [],
			transacoesPendentes: [],
			missoesDia: { data: null, resgateConcluido: false, praticaConcluida: false, avancoConcluido: false, bonusReclamado: false },
			regrasPasta: [{ pasta: "Calculo", materia: "calculo", dificuldadePadrao: "media", notebookUrl: "" }],
			provedoresIA: [
				{
					id: "gemini",
					nome: "Google AI Studio (Gemini)",
					baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
					apiKey: "",
					modelo: "",
					ativo: false,
					esgotadoHoje: false,
					validadoEm: null,
				},
				{ id: "groq", nome: "Groq Cloud", baseUrl: "https://api.groq.com/openai/v1", apiKey: "", modelo: "", ativo: false, esgotadoHoje: false, validadoEm: null },
				{ id: "openrouter", nome: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "", modelo: "", ativo: false, esgotadoHoje: false, validadoEm: null },
				{
					id: "ollama-local",
					nome: "Ollama (Termux: localhost · PC: IP)",
					baseUrl: "http://localhost:11434/v1",
					apiKey: "",
					modelo: "qwen2.5:3b",
					ativo: false,
					esgotadoHoje: false,
					validadoEm: null,
				},
			],
			dataResetProvedores: null,
			materias: { calculo: { xp: 0 } },
			orquestrador: { url: "http://127.0.0.1:8000", orchestratorMode: "auto", enableCloudPlanner: true },
			privacidadePadrao: "privado",
			syncRag: { nextSyncRevision: 0, fila: [], pendingDeletionDocIds: [], reindexSessionId: null },
			sessoesRotina: {},
		});
	});

	it("cada chamada devolve uma cópia independente", () => {
		const a = dadosPadrao();
		a.xpGeral = 99;
		a.provedoresIA[0].ativo = true;
		const b = dadosPadrao();
		assert.equal(b.xpGeral, 0);
		assert.equal(b.provedoresIA[0].ativo, false);
	});
});

describe("Migração v1.1.1 → schema 2 (DELTA_SPEC §4)", () => {
	it("data.json v1 é migrado sem perder nada: recebe srpg_motor v2 e estruturas Kumon-Feynman vazias", async () => {
		const storage = new MemoriaStorage();
		const v1 = { ...dadosPadrao(), schemaVersion: 1, xpGeral: 420, streakDias: 9, materias: { fisica: { xp: 70 } } } as Record<string, unknown>;
		for (const chave of ["srpg_motor", "kumonFeynman", "moduloProgress", "outbox", "recompensasAplicadasIds", "hpKumonFeynman"]) delete v1[chave];
		storage.dadosBrutos = JSON.stringify(v1);
		const r = await carregarDados(storage, { notify: () => undefined, agora: AGORA });
		assert.equal(r.bloqueado, false);
		assert.equal(r.dados.schemaVersion, 2);
		assert.equal(r.dados.xpGeral, 420);
		assert.equal(r.dados.streakDias, 9);
		assert.deepEqual(r.dados.materias, { fisica: { xp: 70 } });
		assert.equal(r.dados.srpg_motor, "v2");
		assert.deepEqual(r.dados.kumonFeynman, {});
		assert.deepEqual(r.dados.moduloProgress, {});
		assert.deepEqual(r.dados.outbox, []);
		assert.deepEqual(r.dados.recompensasAplicadasIds, []);
		assert.equal(storage.contarChamadas("saveData"), 0, "carregar nunca grava");
	});

	it("schema 2: preserva sessão/outbox válidas, descarta malformadas e poda efeitos CONCLUIDO (chave → aplicadas)", async () => {
		const storage = new MemoriaStorage();
		const sessao = {
			sessionId: "s1",
			faseAtual: "N2",
			materiaModulo: "F::M",
			blocoNumero: 2,
			dominioAtual: 9,
			bateriasExecutadas: { N1: 1, N2: 1, N3: 0 },
			preExecucao: { n2: { texto: "regra", aprovada: true, tentativas: 1, feedback: "ok" } },
			bateriaAtual: null,
			indiceSlotAtual: 3,
		};
		storage.dadosBrutos = JSON.stringify({
			...dadosPadrao(),
			srpg_motor: "v1",
			kumonFeynman: { "F/a.md": sessao, "F/ruim.md": { faseAtual: "XYZ" }, __proto__x: 1 },
			outbox: [
				{ effectId: "e1", scope: "SESSION:s1", tipo: "CHAMAR_IA", status: "PENDENTE", tentativasTecnicas: 0, payload: { operacao: "gerarBateria", sessionId: "s1", args: { notaPath: "F/a.md", nivel: 2 } } },
				{ effectId: "e2", scope: "SESSION:s1", tipo: "APLICAR_RECOMPENSA", status: "CONCLUIDO", tentativasTecnicas: 0, recompensaChave: "s1:XP_SLOT:1:0", payload: { campo: "xp", xpDelta: 10 } },
				{ effectId: "e3", scope: "nada", tipo: "CHAMAR_IA" },
			],
			recompensasAplicadasIds: ["k0"],
		});
		const r = await carregarDados(storage, { notify: () => undefined, agora: AGORA });
		assert.equal(r.dados.srpg_motor, "v1", "flag preservada");
		assert.deepEqual(Object.keys(r.dados.kumonFeynman), ["F/a.md"]);
		const estado = r.dados.kumonFeynman["F/a.md"];
		assert.equal(estado.dominioAtual, 5, "clamp 0..5");
		assert.equal(estado.indiceSlotAtual, 3);
		assert.equal(estado.preExecucao.n2?.aprovada, true);
		assert.deepEqual(r.dados.outbox.map((e) => e.effectId), ["e1"]);
		assert.deepEqual(r.dados.recompensasAplicadasIds, ["k0", "s1:XP_SLOT:1:0"]);
		assert.ok(r.avisos.length >= 2, "descartes são reportados");
	});
});

describe("carregarDados — recuperação de loadData() (SPEC §2.3)", () => {
	it("arquivo ausente ⇒ estado padrão com schemaVersion 2, sem avisos", async () => {
		const storage = new MemoriaStorage();
		const avisos: string[] = [];
		const r = await carregarDados(storage, { notify: (m) => avisos.push(m), agora: AGORA });
		assert.equal(r.origem, "padrao");
		assert.equal(r.bloqueado, false);
		assert.equal(r.dados.schemaVersion, 2);
		assert.deepEqual(r.dados, dadosPadrao());
		assert.deepEqual(avisos, []);
		assert.equal(storage.contarChamadas("saveData"), 0); // carregar nunca grava
	});

	it("JSON corrompido ⇒ backup data.json.invalid.<ts> com o conteúdo original, Notice e início com padrão", async () => {
		const storage = new MemoriaStorage();
		const corrompido = '{ "xpGeral": 120, "streakDias": 3, ';
		storage.dadosBrutos = corrompido;
		const avisos: string[] = [];
		const r = await carregarDados(storage, { notify: (m) => avisos.push(m), agora: AGORA });

		const destino = `${storage.caminhoDados}.invalid.1700000000000`;
		assert.equal(r.origem, "recuperado");
		assert.equal(r.backup, destino);
		assert.equal(r.bloqueado, false);
		assert.deepEqual(r.dados, dadosPadrao());
		assert.equal(storage.arquivos.get(destino), corrompido, "a cópia preserva o conteúdo corrompido byte a byte");
		assert.equal(avisos.length, 1);
		assert.match(avisos[0], /inválido/);
		assert.ok(avisos[0].includes(destino));
		// o original só é substituído quando o plugin gravar de novo; até lá o arquivo segue intocado
		assert.equal(storage.dadosBrutos, corrompido);
	});

	it("JSON válido porém não-objeto (array, string, número) também é tratado como corrompido", async () => {
		for (const bruto of ["[]", '"texto"', "123", "true"]) {
			const storage = new MemoriaStorage();
			storage.dadosBrutos = bruto;
			const avisos: string[] = [];
			const r = await carregarDados(storage, { notify: (m) => avisos.push(m), agora: AGORA });
			assert.equal(r.origem, "recuperado", bruto);
			assert.equal(storage.arquivos.get(`${storage.caminhoDados}.invalid.1700000000000`), bruto);
			assert.equal(avisos.length, 1);
		}
	});

	it("`null` literal no arquivo equivale a ausente", async () => {
		const storage = new MemoriaStorage();
		storage.dadosBrutos = "null";
		const r = await carregarDados(storage, { notify: () => undefined, agora: AGORA });
		assert.equal(r.origem, "padrao");
	});

	it("se a cópia de segurança falhar, bloqueia (nunca destrói o arquivo original sem backup)", async () => {
		const storage = new MemoriaStorage();
		storage.dadosBrutos = "{quebrado";
		storage.falhaWriteFile = true;
		const avisos: string[] = [];
		const r = await carregarDados(storage, { notify: (m) => avisos.push(m), agora: AGORA });
		assert.equal(r.bloqueado, true);
		assert.equal(r.motivoBloqueio, "leitura");
		assert.match(avisos[0], /cópia de segurança falhou/);
	});

	it("erro de leitura que NÃO é JSON inválido ⇒ bloqueia e não cria backup", async () => {
		const storage = new MemoriaStorage();
		storage.erroLoadData = new Error("EIO: erro de disco");
		const avisos: string[] = [];
		const r = await carregarDados(storage, { notify: (m) => avisos.push(m), agora: AGORA });
		assert.equal(r.bloqueado, true);
		assert.equal(r.motivoBloqueio, "leitura");
		assert.equal(storage.contarChamadas("writeFile"), 0);
		assert.match(avisos[0], /somente leitura/);
	});

	it("schemaVersion > 2 ⇒ bloqueia mutações e avisa que o plugin está desatualizado", async () => {
		const storage = new MemoriaStorage();
		storage.dadosBrutos = JSON.stringify({ ...dadosPadrao(), schemaVersion: 3, xpGeral: 777 });
		const avisos: string[] = [];
		const r = await carregarDados(storage, { notify: (m) => avisos.push(m), agora: AGORA });
		assert.equal(r.bloqueado, true);
		assert.equal(r.motivoBloqueio, "schema-futuro");
		assert.equal(r.dados.xpGeral, 777, "mantém os dados para exibição");
		assert.equal(r.dados.schemaVersion, 3);
		assert.match(avisos[0], /desatualizado/);
		assert.equal(storage.contarChamadas("writeFile"), 0);
	});

	it("chaves ausentes são mescladas com o padrão preservando as existentes (inclusive desconhecidas)", async () => {
		const storage = new MemoriaStorage();
		storage.dadosBrutos = JSON.stringify({
			schemaVersion: 1,
			xpGeral: 250,
			streakDias: 4,
			chaveFutura: { qualquer: "coisa" },
			provedoresIA: [{ id: "groq", apiKey: "gsk_x", modelo: "llama", ativo: true }],
			materias: { fisica: { xp: 40, extra: true } },
		});
		const r = await carregarDados(storage, { notify: () => undefined, agora: AGORA });
		const d = r.dados;
		assert.equal(d.xpGeral, 250);
		assert.equal(d.streakDias, 4);
		assert.deepEqual((d as unknown as Record<string, unknown>).chaveFutura, { qualquer: "coisa" });
		// chaves ausentes ganham o padrão
		assert.equal(d.escudos, 0);
		assert.equal(d.diaFolgaSemana, null);
		assert.deepEqual(d.sessoesProcessadas, []);
		assert.deepEqual(d.transacoesPendentes, []);
		assert.equal(d.missoesDia.bonusReclamado, false);
		assert.deepEqual(d.regrasPasta, dadosPadrao().regrasPasta);
		// o provedor salvo é preservado e completado; os padrões removidos NÃO ressuscitam
		assert.equal(d.provedoresIA.length, 1);
		assert.deepEqual(d.provedoresIA[0], {
			id: "groq",
			nome: "Groq Cloud",
			baseUrl: "https://api.groq.com/openai/v1",
			apiKey: "gsk_x",
			modelo: "llama",
			ativo: true,
			esgotadoHoje: false,
			validadoEm: null,
		});
		assert.deepEqual(d.materias, { fisica: { xp: 40, extra: true } });
	});

	it("corrige tipos inválidos sem propagar NaN (xp, escudos, folga, datas, histórico > 100)", () => {
		const ids = Array.from({ length: 130 }, (_, i) => `id${i}`);
		const { dados } = sanitizarDados({
			xpGeral: "abc",
			streakDias: -4,
			escudos: 99,
			ultimoMarcoEscudoXp: Number.NaN,
			diaFolgaSemana: 9,
			ultimoEstudo: "2026-02-30",
			dataResetProvedores: "ontem",
			sessoesProcessadas: ids,
			missoesDia: { data: "2026-12-01", resgateConcluido: "sim" },
			materias: { __proto__x: 1, calculo: { xp: "muito" } },
		});
		assert.equal(dados.xpGeral, 0);
		assert.equal(dados.streakDias, 0);
		assert.equal(dados.escudos, 2);
		assert.equal(dados.ultimoMarcoEscudoXp, 0);
		assert.equal(dados.diaFolgaSemana, null);
		assert.equal(dados.ultimoEstudo, null);
		assert.equal(dados.dataResetProvedores, null);
		assert.equal(dados.sessoesProcessadas.length, 100);
		assert.equal(dados.sessoesProcessadas[0], "id30");
		assert.equal(dados.sessoesProcessadas[99], "id129");
		assert.equal(dados.missoesDia.data, "2026-12-01");
		assert.equal(dados.missoesDia.resgateConcluido, false);
		assert.equal(dados.materias.calculo.xp, 0);
	});

	it("descarta nome de matéria reservado vindo do JSON (__proto__)", async () => {
		const storage = new MemoriaStorage();
		storage.dadosBrutos = '{"schemaVersion":1,"materias":{"__proto__":{"xp":5},"calculo":{"xp":9}}}';
		const r = await carregarDados(storage, { notify: () => undefined, agora: AGORA });
		assert.deepEqual(Object.keys(r.dados.materias), ["calculo"]);
		assert.equal(Object.getPrototypeOf(r.dados.materias), Object.prototype);
	});

	it("preserva transações pendentes válidas e descarta as malformadas, com aviso", () => {
		const valida = {
			sessionId: "s-ok",
			tipo: "sessao",
			materia: "calculo",
			snapshotGlobal: {
				xpGeral: 94,
				materiaXp: 94,
				streakDias: 1,
				ultimoEstudo: "2026-12-01",
				escudos: 0,
				ultimoMarcoEscudoXp: 0,
				missoesDia: { data: "2026-12-01", resgateConcluido: false, praticaConcluida: true, avancoConcluido: true, bonusReclamado: false },
			},
			notasEsperadas: [{ notePath: "Calculo/Integrais.md", expectedNivelDominio: 1, expectedUltimaRevisao: "2026-12-01" }],
			timestamp: 1_700_000_000_000,
		};
		const { dados, avisos } = sanitizarDados({
			transacoesPendentes: [valida, { sessionId: "s-ruim" }, "lixo", { ...valida, sessionId: "s-ruim2", notasEsperadas: "nao-e-lista" }],
		});
		assert.equal(dados.transacoesPendentes.length, 1);
		assert.deepEqual(dados.transacoesPendentes[0], valida);
		assert.equal(avisos.length, 3);
	});
});

describe("FilaSerial", () => {
	it("executa uma tarefa por vez, na ordem de chegada", async () => {
		const fila = new FilaSerial();
		const log: string[] = [];
		let ativas = 0;
		let maxAtivas = 0;
		const tarefa = (nome: string, ms: number) => async () => {
			ativas++;
			maxAtivas = Math.max(maxAtivas, ativas);
			log.push(`inicio:${nome}`);
			await new Promise((r) => setTimeout(r, ms));
			log.push(`fim:${nome}`);
			ativas--;
			return nome;
		};
		const resultados = await Promise.all([fila.executar(tarefa("a", 15)), fila.executar(tarefa("b", 1)), fila.executar(tarefa("c", 5))]);
		assert.deepEqual(resultados, ["a", "b", "c"]);
		assert.deepEqual(log, ["inicio:a", "fim:a", "inicio:b", "fim:b", "inicio:c", "fim:c"]);
		assert.equal(maxAtivas, 1);
	});

	it("uma tarefa que falha rejeita só a si mesma; a fila segue", async () => {
		const fila = new FilaSerial();
		const r1 = fila.executar(async () => {
			throw new Error("boom");
		});
		const r2 = fila.executar(async () => "ok");
		await assert.rejects(r1, /boom/);
		assert.equal(await r2, "ok");
	});

	it("tarefa síncrona que lança também é isolada", async () => {
		const fila = new FilaSerial();
		const r1 = fila.executar(() => {
			throw new Error("sincrono");
		});
		const r2 = fila.executar(async () => 2);
		await assert.rejects(r1, /sincrono/);
		assert.equal(await r2, 2);
	});
});

describe("FilasPorChave", () => {
	it("serializa por chave, paraleliza entre chaves e libera a memória quando ociosa", async () => {
		const filas = new FilasPorChave();
		const log: string[] = [];
		const tarefa = (nome: string, ms: number) => async () => {
			log.push(`inicio:${nome}`);
			await new Promise((r) => setTimeout(r, ms));
			log.push(`fim:${nome}`);
		};
		await Promise.all([filas.executar("A", tarefa("A1", 10)), filas.executar("A", tarefa("A2", 1)), filas.executar("B", tarefa("B1", 3))]);
		assert.ok(log.indexOf("fim:A1") < log.indexOf("inicio:A2"), "A2 só começa depois de A1");
		assert.ok(log.indexOf("inicio:B1") < log.indexOf("fim:A1"), "B corre em paralelo com A");
		assert.equal(filas.tamanho, 0, "filas ociosas são descartadas");
	});
});

describe("ArmazenamentoSerial — saveQueue e frontmatterQueues", () => {
	it("saveData concorrente nunca se sobrepõe e preserva a ordem", async () => {
		const base = new MemoriaStorage();
		base.atrasoMs = 4;
		const serial = new ArmazenamentoSerial(base);
		const ordem: number[] = [];
		const original = base.saveData.bind(base);
		let ativos = 0;
		let maxAtivos = 0;
		base.saveData = async (dados: unknown) => {
			ativos++;
			maxAtivos = Math.max(maxAtivos, ativos);
			await original(dados);
			ordem.push((dados as { n: number }).n);
			ativos--;
		};
		await Promise.all([1, 2, 3, 4].map((n) => serial.saveData({ n })));
		assert.deepEqual(ordem, [1, 2, 3, 4]);
		assert.equal(maxAtivos, 1);
		assert.deepEqual(JSON.parse(base.dadosBrutos as string), { n: 4 });
	});

	it("processFrontMatter: serializado por arquivo (mesmo arquivo nunca em paralelo), paralelo entre arquivos", async () => {
		const base = new MemoriaStorage();
		base.atrasoMs = 4;
		base.criarNota("A.md", { n: 0 });
		base.criarNota("B.md", { n: 0 });
		const serial = new ArmazenamentoSerial(base);
		const incrementar = (caminho: string) =>
			serial.processFrontMatter(caminho, (fm) => {
				fm.n = (fm.n as number) + 1;
			});
		await Promise.all([incrementar("A.md"), incrementar("A.md"), incrementar("A.md"), incrementar("B.md")]);
		assert.equal(base.fm("A.md").n, 3, "nenhuma atualização perdida");
		assert.equal(base.fm("B.md").n, 1);
		assert.equal(base.maxAtivosPorArquivo, 1, "nunca duas escritas simultâneas no mesmo arquivo");
		assert.equal(base.maxAtivos, 2, "arquivos diferentes podem andar em paralelo");
		assert.equal(serial.frontmatterQueues.tamanho, 0);
	});

	it("normaliza o caminho da chave (barra inicial/duplicada usa a mesma fila)", async () => {
		const base = new MemoriaStorage();
		base.atrasoMs = 3;
		base.criarNota("Pasta/A.md", { n: 0 });
		const serial = new ArmazenamentoSerial(base);
		const inc = (c: string) => serial.processFrontMatter(c, (fm) => void (fm.n = (fm.n as number) + 1));
		await Promise.all([inc("Pasta/A.md"), inc("/Pasta//A.md"), inc("Pasta/./A.md")]);
		assert.equal(base.fm("Pasta/A.md").n, 3);
		assert.equal(base.maxAtivosPorArquivo, 1);
	});
});

describe("Migração v1.3.0 — orquestrador, privacidade e syncRag (PROMPT v55, Fase 0.2)", () => {
	it("criarEstadoPadrao() é o apelido de dadosPadrao() (nome canônico mantido)", () => {
		assert.deepEqual(criarEstadoPadrao(), dadosPadrao());
		assert.notEqual(criarEstadoPadrao(), dadosPadrao());
	});

	it("legado v1.2.0 sem os campos novos recebe os padrões fail-closed", () => {
		const { dados } = sanitizarDados({ schemaVersion: 2, xpGeral: 10 });
		assert.equal(dados.schemaVersion, 2);
		assert.equal(dados.xpGeral, 10);
		assert.deepEqual(dados.orquestrador, { url: "http://127.0.0.1:8000", orchestratorMode: "auto", enableCloudPlanner: true });
		assert.equal(dados.privacidadePadrao, "privado");
		assert.deepEqual(dados.syncRag, { nextSyncRevision: 0, fila: [], pendingDeletionDocIds: [], reindexSessionId: null });
	});

	it("valores inválidos dos campos novos voltam ao padrão (fail-closed)", () => {
		const { dados } = sanitizarDados({
			orquestrador: { url: "https://exemplo.com:8000", orchestratorMode: "nuvem", enableCloudPlanner: "sim" },
			privacidadePadrao: "publico-explicito",
			syncRag: { nextSyncRevision: -5, fila: [{ docId: "" }], pendingDeletionDocIds: "nota.md", reindexSessionId: "" },
		});
		assert.deepEqual(dados.orquestrador, { url: "http://127.0.0.1:8000", orchestratorMode: "auto", enableCloudPlanner: true });
		assert.equal(dados.privacidadePadrao, "privado");
		assert.deepEqual(dados.syncRag, { nextSyncRevision: 0, fila: [], pendingDeletionDocIds: [], reindexSessionId: null });
	});

	it("valores válidos dos campos novos são preservados", () => {
		const { dados } = sanitizarDados({
			orquestrador: { url: "http://127.0.0.1:8000", orchestratorMode: "local", enableCloudPlanner: false },
			privacidadePadrao: "publico",
			syncRag: {
				nextSyncRevision: 7,
				fila: [{ docId: "a", docRevision: 3, operationSequence: 1, op: "ingest", contentHash: "h", status: "pendente", updatedAt: 5 }],
				pendingDeletionDocIds: ["b"],
				reindexSessionId: "sessao-1",
			},
		});
		assert.equal(dados.orquestrador.orchestratorMode, "local");
		assert.equal(dados.orquestrador.enableCloudPlanner, false);
		assert.equal(dados.privacidadePadrao, "publico");
		assert.equal(dados.syncRag.nextSyncRevision, 7);
		assert.equal(dados.syncRag.fila.length, 1);
		assert.deepEqual(dados.syncRag.pendingDeletionDocIds, ["b"]);
		assert.equal(dados.syncRag.reindexSessionId, "sessao-1");
	});

	it("chaves desconhecidas continuam preservadas na migração", () => {
		const { dados } = sanitizarDados({ campoFuturo: { valor: 42 }, outraChave: "x" });
		const bruto = dados as unknown as Record<string, unknown>;
		assert.deepEqual(bruto.campoFuturo, { valor: 42 });
		assert.equal(bruto.outraChave, "x");
	});

	it("carregarDados() com legado v1.2.0 preenche os padrões sem bloquear", async () => {
		const base = new MemoriaStorage();
		base.dadosBrutos = JSON.stringify({ schemaVersion: 2, xpGeral: 3 });
		const { dados, bloqueado, origem } = await carregarDados(base, { notify: () => undefined, agora: AGORA });
		assert.equal(bloqueado, false);
		assert.equal(origem, "arquivo");
		assert.equal(dados.privacidadePadrao, "privado");
		assert.equal(dados.orquestrador.url, "http://127.0.0.1:8000");
	});
});
