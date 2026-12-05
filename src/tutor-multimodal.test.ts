// T2 — Fase 2: Tutor multimodal: conteúdo da nota como ParteConteudo[]
// (texto + imagens ≤1280px, JPEG 0.82, ≤2 MiB) em vez de [SEM_LEITURA_VISUAL],
// e o prompt KF com exatamente uma ocorrência do marcador.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { conteudoDaNotaParaTutor, promptGerarDiagnostico } from "./ai-kumon-feynman";
import { MARCADOR_SEM_LEITURA_VISUAL, base64DeBytes, prepararConteudoMultimodalParaIA } from "./notas";
import type { ParteConteudo } from "./types";

const NOTA_COM_IMAGEM = `# Fotossíntese

A fotossíntese converte luz em energia química.

![[diagrama.png]]

O ciclo de Calvin ocorre no estroma.
`;

function depsImagem(mapa: Record<string, Uint8Array>): {
	resolver: (link: string, origem: string) => string | null;
	lerBinario: (caminho: string) => Promise<Uint8Array | null>;
} {
	return {
		resolver: (link) => (mapa[link] ? link : null),
		lerBinario: async (caminho) => mapa[caminho] ?? null,
	};
}

describe("base64DeBytes", () => {
	it("codifica bytes sem depender de Buffer", () => {
		assert.equal(base64DeBytes(new Uint8Array([72, 101, 108, 108, 111])), "SGVsbG8=");
		assert.equal(base64DeBytes(new Uint8Array([])), "");
	});
});

describe("prepararConteudoMultimodalParaIA", () => {
	it("texto + imagem resolvida viram partes texto/imagem/texto", async () => {
		const bytes = new Uint8Array([1, 2, 3, 4]);
		const partes = await prepararConteudoMultimodalParaIA(NOTA_COM_IMAGEM, "Notas/A.md", depsImagem({ "diagrama.png": bytes }));
		assert.equal(partes.length, 3);
		assert.equal(partes[0]?.tipo, "texto");
		assert.match((partes[0] as { texto: string }).texto, /fotossíntese converte luz/);
		assert.equal(partes[1]?.tipo, "imagem");
		if (partes[1]?.tipo === "imagem") {
			assert.equal(partes[1].mime, "image/png");
			assert.equal(partes[1].image_base64, base64DeBytes(bytes));
		}
		assert.equal(partes[2]?.tipo, "texto");
		assert.match((partes[2] as { texto: string }).texto, /ciclo de Calvin/);
	});

	it("sem leitor de binário, a imagem vira marcador com motivo (sem quebrar o turno)", async () => {
		const partes = await prepararConteudoMultimodalParaIA(NOTA_COM_IMAGEM, "Notas/A.md", {
			resolver: () => "diagrama.png",
		});
		assert.equal(partes.length, 1);
		assert.equal(partes[0]?.tipo, "texto");
		assert.match((partes[0] as { texto: string }).texto, new RegExp(MARCADOR_SEM_LEITURA_VISUAL.replace(/[[\]]/g, "\\$&")));
		assert.match((partes[0] as { texto: string }).texto, /ilegível/);
	});

	it("embed não encontrado e imagem acima de 2 MiB viram marcador com motivo", async () => {
		const grande = new Uint8Array(2_097_153);
		const partes = await prepararConteudoMultimodalParaIA(
			"![[falta.png]]\n![[grande.jpg]]",
			"Notas/A.md",
			depsImagem({ "grande.jpg": grande }),
		);
		const texto = partes.map((p) => (p.tipo === "texto" ? p.texto : "")).join("");
		assert.match(texto, /não encontrada: falta\.png/);
		assert.match(texto, /acima de 2 MiB: grande\.jpg/);
		assert.equal(partes.filter((p) => p.tipo === "imagem").length, 0);
	});

	it("no máximo 4 imagens por requisição; a 5ª vira marcador", async () => {
		const nota = Array.from({ length: 5 }, (_, i) => `![[img${i}.png]]`).join("\n");
		const mapa: Record<string, Uint8Array> = {};
		for (let i = 0; i < 5; i++) mapa[`img${i}.png`] = new Uint8Array([i]);
		const partes = await prepararConteudoMultimodalParaIA(nota, "Notas/A.md", depsImagem(mapa));
		assert.equal(partes.filter((p) => p.tipo === "imagem").length, 4);
		const texto = partes.map((p) => (p.tipo === "texto" ? p.texto : "")).join("");
		assert.match(texto, /além do limite de 4 por requisição: img4\.png/);
	});

	it("com redimensionar, a imagem sai JPEG 0.82 com dimensões (≤1280px)", async () => {
		const partes = await prepararConteudoMultimodalParaIA(NOTA_COM_IMAGEM, "Notas/A.md", {
			...depsImagem({ "diagrama.png": new Uint8Array([1, 2, 3]) }),
			redimensionar: async () => ({ bytes: new Uint8Array([9, 9, 9]), mime: "image/jpeg" as const, larguraPx: 800, alturaPx: 600 }),
		});
		const imagem = partes.find((p) => p.tipo === "imagem") as Extract<ParteConteudo, { tipo: "imagem" }>;
		assert.ok(imagem);
		assert.equal(imagem.mime, "image/jpeg");
		assert.equal(imagem.larguraPx, 800);
		assert.equal(imagem.alturaPx, 600);
	});

	it("nota sem imagens devolve uma única parte de texto", async () => {
		const partes = await prepararConteudoMultimodalParaIA("# Só texto\n\nNada visual aqui.", "Notas/A.md", {});
		assert.deepEqual(partes, [{ tipo: "texto", texto: "# Só texto\n\nNada visual aqui." }]);
	});
});

describe("conteudoDaNotaParaTutor", () => {
	it("delega para o builder multimodal", async () => {
		const partes = await conteudoDaNotaParaTutor("Notas/A.md", NOTA_COM_IMAGEM, depsImagem({ "diagrama.png": new Uint8Array([7]) }));
		assert.equal(partes.length, 3);
		assert.equal(partes[1]?.tipo, "imagem");
	});
});

describe("SISTEMA_KF — marcador de imagem invisível", () => {
	it("o prompt do Tutor menciona o marcador exatamente uma vez e explica as partes de imagem", () => {
		const mensagens = promptGerarDiagnostico("Notas/A.md", "texto");
		const sistema = mensagens.find((m) => m.role === "system")?.content ?? "";
		const ocorrencias = sistema.split(MARCADOR_SEM_LEITURA_VISUAL).length - 1;
		assert.equal(ocorrencias, 1);
		assert.match(sistema, /CONSEGUE ver/);
	});
});
