// Fase 0.3 — regressão dos dublês da v1.3.0 em src/test-obsidian.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	AnalyserNodeFalso,
	AudioContextFalso,
	MarkdownRenderChild,
	VaultBinarioFalso,
	arrayBufferDeUint8Array,
	instalarAudioFalso,
	processadorBlocoMarkdown,
	registerMarkdownCodeBlockProcessor,
} from "./test-obsidian";

describe("arrayBufferDeUint8Array", () => {
	it("devolve um ArrayBuffer com exatamente os mesmos bytes (cópia)", () => {
		const original = new Uint8Array([1, 2, 3, 255]);
		const buffer = arrayBufferDeUint8Array(original);
		assert.ok(buffer instanceof ArrayBuffer);
		assert.deepEqual(new Uint8Array(buffer), original);
		original[0] = 9;
		assert.equal(new Uint8Array(buffer)[0], 1);
	});
});

describe("VaultBinarioFalso", () => {
	it("escreve, lê, verifica, remove e renomeia binários", async () => {
		const vault = new VaultBinarioFalso();
		assert.equal(await vault.exists("a.bin"), false);
		await vault.writeBinary("a.bin", new Uint8Array([10, 20, 30]));
		assert.equal(await vault.exists("a.bin"), true);
		assert.deepEqual(await vault.readBinary("a.bin"), new Uint8Array([10, 20, 30]));
		await vault.rename("a.bin", "b.bin");
		assert.equal(await vault.exists("a.bin"), false);
		assert.deepEqual(await vault.readBinary("b.bin"), new Uint8Array([10, 20, 30]));
		await vault.remove("b.bin");
		assert.equal(await vault.exists("b.bin"), false);
		await assert.rejects(vault.readBinary("b.bin"));
		await assert.rejects(vault.remove("b.bin"));
		await assert.rejects(vault.rename("b.bin", "c.bin"));
	});

	it("aceita ArrayBuffer na escrita e isola a cópia lida", async () => {
		const vault = new VaultBinarioFalso();
		const buffer = new Uint8Array([5, 6]).buffer;
		await vault.writeBinary("x.bin", buffer);
		const lido = await vault.readBinary("x.bin");
		lido[0] = 99;
		assert.deepEqual(await vault.readBinary("x.bin"), new Uint8Array([5, 6]));
		await vault.writeBinary("y.bin", new Uint8Array([1]));
		await assert.rejects(vault.rename("x.bin", "y.bin"));
	});
});

describe("MarkdownRenderChild e processadores de bloco", () => {
	it("ciclo carregar/descarregar com ganchos", () => {
		const filho = new MarkdownRenderChild({} as never);
		const eventos: string[] = [];
		filho.onload = () => eventos.push("load");
		filho.onunload = () => eventos.push("unload");
		filho.load();
		filho.load();
		filho.unload();
		filho.unload();
		assert.deepEqual(eventos, ["load", "unload"]);
		assert.equal(filho.carregado, false);
	});

	it("registra e recupera processadores por linguagem", async () => {
		const chamadas: string[] = [];
		registerMarkdownCodeBlockProcessor("mol3d", (fonte) => {
			chamadas.push(fonte);
		});
		const processador = processadorBlocoMarkdown("mol3d");
		assert.ok(processador);
		await processador("CCO", {} as never, { sourcePath: "nota.md" });
		assert.deepEqual(chamadas, ["CCO"]);
		assert.equal(processadorBlocoMarkdown("inexistente"), undefined);
	});
});

describe("AudioContextFalso e AnalyserNodeFalso", () => {
	it("ciclo suspender/retomar/fechar e analisador com silêncio", async () => {
		const ctx = new AudioContextFalso();
		assert.equal(ctx.state, "suspended");
		assert.equal(ctx.sampleRate, 48000);
		const analisador = ctx.createAnalyser();
		assert.ok(analisador instanceof AnalyserNodeFalso);
		assert.equal(analisador.frequencyBinCount, 1024);
		const freq = new Uint8Array(4);
		freq.fill(7);
		analisador.getByteFrequencyData(freq);
		assert.deepEqual(freq, new Uint8Array([0, 0, 0, 0]));
		const tempo = new Uint8Array(2);
		analisador.getByteTimeDomainData(tempo);
		assert.deepEqual(tempo, new Uint8Array([128, 128]));
		await ctx.resume();
		assert.equal(ctx.state, "running");
		await ctx.suspend();
		assert.equal(ctx.state, "suspended");
		await ctx.close();
		assert.equal(ctx.state, "closed");
		await assert.rejects(ctx.resume());
		assert.throws(() => ctx.createAnalyser());
	});

	it("instalarAudioFalso expõe os globais", () => {
		instalarAudioFalso();
		const globais = globalThis as unknown as Record<string, unknown>;
		assert.equal(globais.AudioContext, AudioContextFalso);
		assert.equal(globais.AnalyserNode, AnalyserNodeFalso);
	});
});
