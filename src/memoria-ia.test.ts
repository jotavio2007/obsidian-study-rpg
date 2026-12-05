// T2 — Fase 2: Memória IA: teto de 500 tokens por arquivo, compactação
// pós-commit assíncrona (~3.000 → ≤500), locks por arquivo e dado-não-instrução.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoriaIA, cortarTextoParaTeto, compactacaoExtrativa, estimarTokens, CABECALHO_MEMORIA_IA } from "./memoria-ia";
import { MemoriaStorage, cederEventLoop } from "./test-helpers";
import { TETO_TOKENS_MEMORIA_ARQUIVO, TOKEN_BUDGETS } from "./types";

function criarMemoria(opcoes: { compactar?: (arquivo: string, texto: string) => Promise<string> | string } = {}): {
	memoria: MemoriaIA;
	storage: MemoriaStorage;
} {
	const storage = new MemoriaStorage();
	const memoria = new MemoriaIA({
		storage,
		agoraMs: () => Date.parse("2026-12-05T12:00:00Z"),
		compactar: opcoes.compactar as never,
	});
	return { memoria, storage };
}

describe("TOKEN_BUDGETS e tetos", () => {
	it("todos os arquivos têm teto de 500 tokens", () => {
		assert.equal(TETO_TOKENS_MEMORIA_ARQUIVO, 500);
		for (const arquivo of ["memoria_tutor.md", "memoria_coder.md", "perfil_treino_rotina.md", "contexto_ativo.md"] as const) {
			assert.equal(TOKEN_BUDGETS[arquivo], 500);
			assert.equal(MemoriaIA.tetoTokens(arquivo), 500);
		}
	});
});

describe("MemoriaIA.registrar", () => {
	it("cria _Memoria_IA/ com o cabeçalho dado-não-instrução e acrescenta trechos", async () => {
		const { memoria, storage } = criarMemoria();
		await memoria.registrar("memoria_tutor.md", "O estudante prefere exemplos de física.");
		const texto = storage.arquivos.get("_Memoria_IA/memoria_tutor.md") ?? "";
		assert.ok(texto.startsWith(CABECALHO_MEMORIA_IA));
		assert.match(texto, /O estudante prefere exemplos de física\./);
		assert.match(texto, /## 2026-12-05/);
		assert.ok(storage.pastas.has("_Memoria_IA"));
	});

	it("trecho vazio não escreve nada", async () => {
		const { memoria, storage } = criarMemoria();
		await memoria.registrar("memoria_tutor.md", "   ");
		assert.equal(storage.arquivos.has("_Memoria_IA/memoria_tutor.md"), false);
	});

	it("ler devolve '' quando o arquivo não existe", async () => {
		const { memoria } = criarMemoria();
		assert.equal(await memoria.ler("memoria_coder.md"), "");
	});

	it("ler devolve o conteúdo registrado (com o cabeçalho)", async () => {
		const { memoria } = criarMemoria();
		await memoria.registrar("memoria_tutor.md", "Trecho registrado para leitura.");
		const texto = await memoria.ler("memoria_tutor.md");
		assert.match(texto, /Trecho registrado para leitura\./);
		assert.ok(texto.startsWith(CABECALHO_MEMORIA_IA));
	});

	it("perfil_treino_rotina.md (Fase 4): registrar acrescenta apêndice datado", async () => {
		const { memoria } = criarMemoria();
		await memoria.registrar("perfil_treino_rotina.md", "Treino de hoje: 3 séries.");
		const texto = await memoria.ler("perfil_treino_rotina.md");
		assert.match(texto, /## 2026-12-05/);
		assert.match(texto, /Treino de hoje: 3 séries\./);
	});
});

describe("MemoriaIA.compactarAgora", () => {
	it("não compacta arquivo abaixo do teto", async () => {
		const { memoria, storage } = criarMemoria();
		await memoria.registrar("memoria_tutor.md", "Trecho curto.");
		const resultado = await memoria.compactarAgora("memoria_tutor.md");
		assert.equal(resultado.compactado, false);
		assert.equal(storage.arquivos.get("_Memoria_IA/memoria_tutor.md")?.includes("Trecho curto."), true);
	});

	it("compacta ~3.000 tokens para ≤500 com o compactador injetado", async () => {
		const { memoria, storage } = criarMemoria({
			compactar: async () => "Resumo compacto da memória do tutor.",
		});
		const grande = "x".repeat(12_000); // ~3.000 tokens
		await storage.writeFile("_Memoria_IA/memoria_tutor.md", `${CABECALHO_MEMORIA_IA}${grande}`);
		const resultado = await memoria.compactarAgora("memoria_tutor.md");
		assert.equal(resultado.compactado, true);
		assert.ok(resultado.antes >= 3_000);
		assert.ok(resultado.depois <= 500);
		assert.match(storage.arquivos.get("_Memoria_IA/memoria_tutor.md") ?? "", /Resumo compacto/);
	});

	it("sem compactador injetado, usa a compactação extrativa (mantém o final)", async () => {
		const { memoria, storage } = criarMemoria();
		const linhas = Array.from({ length: 200 }, (_, i) => `linha ${i} com conteúdo relevante para o estudo`.repeat(3)).join("\n");
		await storage.writeFile("_Memoria_IA/contexto_ativo.md", `${CABECALHO_MEMORIA_IA}${linhas}`);
		const resultado = await memoria.compactarAgora("contexto_ativo.md");
		assert.equal(resultado.compactado, true);
		assert.ok(resultado.depois <= 500);
		const final = storage.arquivos.get("_Memoria_IA/contexto_ativo.md") ?? "";
		assert.ok(final.includes("linha 199"), "a compactação extrativa mantém o conteúdo mais recente");
		assert.ok(final.startsWith(CABECALHO_MEMORIA_IA));
	});

	it("compactação pós-commit assíncrona dispara ao passar de ~3.000 tokens", async () => {
		const { memoria, storage } = criarMemoria({
			compactar: async () => "resumo",
		});
		await memoria.registrar("memoria_coder.md", "y".repeat(12_000));
		await cederEventLoop(10);
		assert.equal(memoria.locksAtivos(), 0);
		const final = storage.arquivos.get("_Memoria_IA/memoria_coder.md") ?? "";
		assert.ok(estimarTokens(final) <= 500);
		assert.match(final, /resumo/);
	});

	it("compactionLocks: registros concorrentes não compactam em paralelo", async () => {
		let emAndamento = 0;
		let maxEmAndamento = 0;
		const { memoria, storage } = criarMemoria({
			compactar: async () => {
				emAndamento++;
				maxEmAndamento = Math.max(maxEmAndamento, emAndamento);
				await new Promise((r) => setTimeout(r, 20));
				emAndamento--;
				return "resumo";
			},
		});
		await storage.writeFile("_Memoria_IA/perfil_treino_rotina.md", `${CABECALHO_MEMORIA_IA}${"z".repeat(12_000)}`);
		await Promise.all([
			memoria.registrar("perfil_treino_rotina.md", "a".repeat(100)),
			memoria.registrar("perfil_treino_rotina.md", "b".repeat(100)),
		]);
		// Aguarda as compactações pós-commit (fire-and-forget) terminarem.
		const inicio = Date.now();
		while (memoria.locksAtivos() > 0 && Date.now() - inicio < 2_000) {
			await new Promise((r) => setTimeout(r, 5));
		}
		assert.equal(maxEmAndamento, 1);
		assert.equal(memoria.locksAtivos(), 0);
		assert.ok(estimarTokens(storage.arquivos.get("_Memoria_IA/perfil_treino_rotina.md") ?? "") <= 500);
	});
});

describe("cortarTextoParaTeto e compactacaoExtrativa", () => {
	it("cortarTextoParaTeto respeita o teto e marca o corte", () => {
		const texto = `${CABECALHO_MEMORIA_IA}${"a".repeat(4_000)}`;
		const cortado = cortarTextoParaTeto(texto, 500);
		assert.ok(estimarTokens(cortado) <= 500);
		assert.match(cortado, /teto de 500 tokens/);
		assert.ok(cortado.startsWith(CABECALHO_MEMORIA_IA));
	});

	it("compactacaoExtrativa não altera texto abaixo do teto", () => {
		assert.equal(compactacaoExtrativa("curto", 500), "curto");
	});
});
