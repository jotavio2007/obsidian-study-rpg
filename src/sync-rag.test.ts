// T2 — Fase 2: Sincronizador RAG: reserva concorrente/crash-safe de
// nextSyncRevision (mutex + guarda monotônica), srpg_id via frontmatterQueues,
// pendingDeletionDocIds persistente, invalidação de reindexação e manifesto.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ArmazenamentoSerial, SincronizadorRag, dadosPadrao, ehNotaElegivelParaRag } from "./storage";
import { MemoriaStorage, cederEventLoop, geradorIds } from "./test-helpers";
import type { DadosPlugin } from "./types";

interface AmbienteSync {
	sync: SincronizadorRag;
	storage: MemoriaStorage;
	estado: DadosPlugin;
	invalidados: string[][];
	avancar: (ms: number) => void;
}

function criarAmbiente(): AmbienteSync {
	const base = new MemoriaStorage();
	const serial = new ArmazenamentoSerial(base);
	const estado = dadosPadrao();
	let agora = 1_000_000;
	const invalidados: string[][] = [];
	const sync = new SincronizadorRag({
		storage: serial,
		lerEstado: () => estado,
		persistir: async () => {
			await serial.saveData(estado);
		},
		gerarId: geradorIds("doc"),
		agoraMs: () => agora,
		aoInvalidarReindex: async (docIds) => {
			invalidados.push(docIds);
		},
	});
	return { sync, storage: base, estado, invalidados, avancar: (ms) => { agora += ms; } };
}

describe("ehNotaElegivelParaRag", () => {
	it("aceita .md fora de _Memoria_IA/ e .obsidian/; rejeita o resto", () => {
		assert.equal(ehNotaElegivelParaRag("Matematica/Nota.md"), true);
		assert.equal(ehNotaElegivelParaRag("_Memoria_IA/memoria_tutor.md"), false);
		assert.equal(ehNotaElegivelParaRag("Pasta/_Memoria_IA/x.md"), false);
		assert.equal(ehNotaElegivelParaRag(".obsidian/plugins/x.md"), false);
		assert.equal(ehNotaElegivelParaRag("imagem.png"), false);
		assert.equal(ehNotaElegivelParaRag("nota.txt"), false);
	});
});

describe("SincronizadorRag.garantirSrpgId", () => {
	it("cria srpg_id quando ausente e o reutiliza depois", async () => {
		const amb = criarAmbiente();
		amb.storage.criarNota("Notas/A.md", {}, "# A\n");
		const primeira = await amb.sync.garantirSrpgId("Notas/A.md");
		assert.equal(primeira.criado, true);
		assert.equal(primeira.docId, "doc-1");
		assert.equal(amb.storage.fm("Notas/A.md")["srpg_id"], "doc-1");
		const segunda = await amb.sync.garantirSrpgId("Notas/A.md");
		assert.equal(segunda.criado, false);
		assert.equal(segunda.docId, "doc-1");
	});

	it("não sobrescreve um srpg_id já existente", async () => {
		const amb = criarAmbiente();
		amb.storage.criarNota("Notas/B.md", { srpg_id: "id-existente" }, "# B\n");
		const resultado = await amb.sync.garantirSrpgId("Notas/B.md");
		assert.equal(resultado.criado, false);
		assert.equal(resultado.docId, "id-existente");
	});
});

describe("SincronizadorRag.enfileirar — reserva concorrente e crash-safe", () => {
	it("reservas paralelas recebem operationSequence distintas e monotônicas", async () => {
		const amb = criarAmbiente();
		amb.storage.atrasoMs = 5;
		const [a, b, c] = await Promise.all([
			amb.sync.enfileirar({ docId: "doc-1", op: "ingest", contentHash: "h1" }),
			amb.sync.enfileirar({ docId: "doc-2", op: "ingest", contentHash: "h2" }),
			amb.sync.enfileirar({ docId: "doc-1", op: "ingest", contentHash: "h3" }),
		]);
		assert.deepEqual([a.operationSequence, b.operationSequence, c.operationSequence], [1, 2, 3]);
		assert.equal(amb.estado.syncRag.nextSyncRevision, 3);
		assert.equal(amb.estado.syncRag.fila.length, 3);
		const salvo = amb.storage.dadosSalvos();
		assert.equal(salvo.syncRag.nextSyncRevision, 3);
		assert.equal(salvo.syncRag.fila.length, 3);
	});

	it("guarda monotônica: disco à frente do estado vivo não gera revisão duplicada", async () => {
		const amb = criarAmbiente();
		// Simula um crash: o disco tem nextSyncRevision 5, o estado vivo voltou a 0.
		const disco = dadosPadrao();
		disco.syncRag.nextSyncRevision = 5;
		await amb.storage.saveData(disco);
		amb.estado.syncRag.nextSyncRevision = 0;
		const entrada = await amb.sync.enfileirar({ docId: "doc-9", op: "ingest", contentHash: "h" });
		assert.equal(entrada.operationSequence, 6);
		assert.equal(entrada.docRevision, 6);
	});

	it("falha na persistência reverte a mutação (retry seguro, sem duplicar)", async () => {
		const amb = criarAmbiente();
		amb.storage.falhaSaveData = 1;
		await assert.rejects(amb.sync.enfileirar({ docId: "doc-1", op: "ingest", contentHash: "h1" }));
		assert.equal(amb.estado.syncRag.nextSyncRevision, 0);
		assert.equal(amb.estado.syncRag.fila.length, 0);
		const entrada = await amb.sync.enfileirar({ docId: "doc-1", op: "ingest", contentHash: "h1" });
		assert.equal(entrada.operationSequence, 1);
		assert.equal(amb.estado.syncRag.fila.length, 1);
	});

	it("docRevision reutiliza validarDocRevision: revisão <= última é rejeitada", async () => {
		const amb = criarAmbiente();
		await amb.sync.enfileirar({ docId: "doc-1", op: "ingest", contentHash: "h1", docRevision: 10 });
		await assert.rejects(
			amb.sync.enfileirar({ docId: "doc-1", op: "ingest", contentHash: "h2", docRevision: 10 }),
			/docRevision inválido/,
		);
		const ok = await amb.sync.enfileirar({ docId: "doc-1", op: "ingest", contentHash: "h2", docRevision: 11 });
		assert.equal(ok.docRevision, 11);
	});
});

describe("SincronizadorRag — remoções pendentes e status", () => {
	it("delete entra em pendingDeletionDocIds; confirmarRemocao tira", async () => {
		const amb = criarAmbiente();
		await amb.sync.enfileirar({ docId: "doc-1", op: "delete", contentHash: "" });
		assert.deepEqual(amb.estado.syncRag.pendingDeletionDocIds, ["doc-1"]);
		assert.deepEqual(amb.storage.dadosSalvos().syncRag.pendingDeletionDocIds, ["doc-1"]);
		await amb.sync.confirmarRemocao("doc-1");
		assert.deepEqual(amb.estado.syncRag.pendingDeletionDocIds, []);
	});

	it("marcarStatus persiste o novo status da operação", async () => {
		const amb = criarAmbiente();
		const entrada = await amb.sync.enfileirar({ docId: "doc-1", op: "ingest", contentHash: "h" });
		await amb.sync.marcarStatus(entrada.operationSequence, "confirmado");
		assert.equal(amb.storage.dadosSalvos().syncRag.fila[0]?.status, "confirmado");
	});
});

describe("SincronizadorRag.notaAlterada — invalidação de reindexação", () => {
	it("durante reindexação ativa, nota elegível dispara invalidate com o docId", async () => {
		const amb = criarAmbiente();
		amb.storage.criarNota("Notas/A.md", { srpg_id: "doc-a" }, "# A\n");
		await amb.sync.definirReindexSessionId("sessao-1");
		const resultado = await amb.sync.notaAlterada("Notas/A.md");
		assert.equal(resultado, "invalidado");
		assert.deepEqual(amb.invalidados, [["doc-a"]]);
	});

	it("sem reindexação ativa, nada dispara; _Memoria_IA/ e binários são ignorados", async () => {
		const amb = criarAmbiente();
		amb.storage.criarNota("Notas/A.md", { srpg_id: "doc-a" }, "# A\n");
		assert.equal(await amb.sync.notaAlterada("Notas/A.md"), "sem-reindex");
		await amb.sync.definirReindexSessionId("sessao-1");
		amb.storage.criarNota("_Memoria_IA/memoria_tutor.md", {}, "# M\n");
		assert.equal(await amb.sync.notaAlterada("_Memoria_IA/memoria_tutor.md"), "ignorado");
		assert.equal(await amb.sync.notaAlterada("imagem.png"), "ignorado");
		assert.deepEqual(amb.invalidados, []);
	});

	it("gravação de srpg_id feita pelo próprio sincronizador não autoinvalida", async () => {
		const amb = criarAmbiente();
		amb.storage.criarNota("Notas/A.md", {}, "# A\n");
		await amb.sync.definirReindexSessionId("sessao-1");
		await amb.sync.garantirSrpgId("Notas/A.md");
		assert.equal(await amb.sync.notaAlterada("Notas/A.md"), "ignorado-proprio");
		assert.deepEqual(amb.invalidados, []);
		// Depois da janela de 10 s, a mesma nota volta a invalidar.
		amb.avancar(11_000);
		assert.equal(await amb.sync.notaAlterada("Notas/A.md"), "invalidado");
	});
});

describe("SincronizadorRag.manifestoPaginado", () => {
	it("só existe para isPrivate === false; páginas contíguas cobrem todas as notas", async () => {
		const amb = criarAmbiente();
		amb.storage.criarNota("Notas/A.md", { srpg_id: "doc-a" }, "# A\n");
		amb.storage.criarNota("Notas/B.md", { srpg_id: "doc-b" }, "# B\n");
		amb.storage.criarNota("Notas/C.md", {}, "# C\n");
		await amb.sync.enfileirar({ docId: "doc-a", op: "ingest", contentHash: "h", docRevision: 7 });

		const privado = await amb.sync.manifestoPaginado(0, 2, true);
		assert.equal(privado.ok, false);
		if (!privado.ok) assert.equal(privado.motivo, "privacidade");

		const pagina0 = await amb.sync.manifestoPaginado(0, 2, false);
		assert.equal(pagina0.ok, true);
		if (pagina0.ok) {
			assert.equal(pagina0.total, 3);
			assert.equal(pagina0.totalPaginas, 2);
			assert.equal(pagina0.entradas.length, 2);
			assert.equal(pagina0.entradas[0]?.docId, "doc-a");
			assert.equal(pagina0.entradas[0]?.docRevision, 7);
			const pagina1 = await amb.sync.manifestoPaginado(1, 2, false);
			assert.equal(pagina1.ok, true);
			if (pagina1.ok) {
				assert.equal(pagina1.entradas.length, 1);
				assert.notEqual(pagina1.entradas[0]?.docId, pagina0.entradas[0]?.docId);
				assert.notEqual(pagina1.entradas[0]?.docId, pagina0.entradas[1]?.docId);
			}
		}
		await cederEventLoop();
	});
});
