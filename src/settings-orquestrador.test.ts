// T2 — Fase 2: Token do Termux e seção do Orquestrador nas configurações:
// crypto.getRandomValues, comando seguro de salvamento e controles Local/Auto/Nuvem.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { App, Plugin } from "obsidian";
import { dadosPadrao } from "./storage";
import { Setting, Notice } from "./test-obsidian";
import type { ContextoUI } from "./contexto";
import { comandoSalvarTokenTermux, gerarTokenTermux, StudyRpgSettingTab, validarTokenTermux } from "./settings";
import type { DadosPlugin } from "./types";

describe("gerarTokenTermux / validarTokenTermux", () => {
	it("gera 64 caracteres hexadecimais, distintos a cada chamada", () => {
		const a = gerarTokenTermux();
		const b = gerarTokenTermux();
		assert.match(a, /^[0-9a-f]{64}$/);
		assert.notEqual(a, b);
		assert.equal(validarTokenTermux(a), true);
	});

	it("com bytes determinísticos, o token é reproduzível", () => {
		const bytes = (n: number): Uint8Array => new Uint8Array(n).fill(0xab);
		assert.equal(gerarTokenTermux(bytes), "ab".repeat(32));
	});

	it("rejeita tokens curtos, longos ou fora do hexadecimal", () => {
		assert.equal(validarTokenTermux(""), false);
		assert.equal(validarTokenTermux("ab".repeat(31)), false);
		assert.equal(validarTokenTermux("ab".repeat(33)), false);
		assert.equal(validarTokenTermux("zz".repeat(32)), false);
		assert.equal(validarTokenTermux("AB".repeat(32)), false);
	});
});

describe("comandoSalvarTokenTermux — comando seguro para o Termux", () => {
	it("pede o token sem eco, salva com 0600 via .tmp e valida a permissão", () => {
		const comando = comandoSalvarTokenTermux();
		assert.match(comando, /stty -echo/);
		assert.match(comando, /read -rs TOKEN/);
		assert.match(comando, /trap 'stty echo'/);
		assert.match(comando, /umask 077/);
		assert.match(comando, /\.orquestrador_token\.tmp/);
		assert.match(comando, /chmod 0600/);
		assert.match(comando, /mv ~\/\.orquestrador_token\.tmp ~\/\.orquestrador_token/);
		assert.match(comando, /unset TOKEN/);
		assert.match(comando, /stat -c %a ~\/\.orquestrador_token/);
		assert.match(comando, /= "600"/);
		assert.doesNotMatch(comando, /[0-9a-f]{64}/);
	});
});

describe("StudyRpgSettingTab — seção do Orquestrador", () => {
	function criarAba(): { aba: StudyRpgSettingTab; dados: DadosPlugin; tokensSessao: Array<string | null> } {
		Setting.instancias.length = 0;
		Notice.mensagens.length = 0;
		const dados = dadosPadrao();
		const tokensSessao: Array<string | null> = [];
		const ctx = {
			engine: { dados, bloqueado: false, persistir: async () => undefined, emitirMudanca: () => undefined },
			definirTokenTermux: (token: string | null) => {
				tokensSessao.push(token);
			},
		} as unknown as ContextoUI;
		const aba = new StudyRpgSettingTab({} as App, {} as Plugin, ctx);
		aba.display();
		return { aba, dados, tokensSessao };
	}

	function settingPorNome(nome: string): Setting {
		const encontrado = Setting.instancias.find((s) => s.nome === nome);
		assert.ok(encontrado, `Setting "${nome}" não renderizada`);
		return encontrado as Setting;
	}

	it("seletor Local/Auto/Nuvem altera orchestratorMode; planner liga/desliga", () => {
		const { dados } = criarAba();
		const modo = settingPorNome("Modo do Orquestrador");
		const dropdownModo = modo.controles.find((c) => c.tipo === "dropdown");
		assert.ok(dropdownModo && dropdownModo.tipo === "dropdown");
		assert.deepEqual(dropdownModo.opcoes.map((o) => o.valor), ["local", "auto", "cloud"]);
		dropdownModo.aoMudar?.("local");
		assert.equal(dados.orquestrador.orchestratorMode, "local");
		dropdownModo.aoMudar?.("cloud");
		assert.equal(dados.orquestrador.orchestratorMode, "cloud");

		const planner = settingPorNome("Planner em nuvem (enableCloudPlanner)");
		const dropdownPlanner = planner.controles.find((c) => c.tipo === "dropdown");
		assert.ok(dropdownPlanner && dropdownPlanner.tipo === "dropdown");
		dropdownPlanner.aoMudar?.("nao");
		assert.equal(dados.orquestrador.enableCloudPlanner, false);
		dropdownPlanner.aoMudar?.("sim");
		assert.equal(dados.orquestrador.enableCloudPlanner, true);
	});

	it("botões do token usam .srpg-btn--v13; gerar define o token da sessão", () => {
		const { dados, tokensSessao } = criarAba();
		assert.equal(dados.orquestrador.url, "http://127.0.0.1:8000");
		const linha = settingPorNome("Token do Termux");
		const botoes = linha.controles.filter((c) => c.tipo === "botao");
		assert.equal(botoes.length, 3);
		for (const botao of botoes) {
			assert.ok(botao.tipo === "botao" && botao.buttonEl.hasClass("srpg-btn--v13"), "todo botão novo tem alvo de toque ≥48px");
		}
		const gerar = botoes[0];
		assert.ok(gerar && gerar.tipo === "botao");
		gerar.aoClicar?.();
		assert.equal(tokensSessao.length, 1);
		assert.equal(validarTokenTermux(tokensSessao[0] ?? ""), true);
	});

	it("copiar comando seguro escreve o comando na área de transferência", async () => {
		const copiados: string[] = [];
		const globais = globalThis as unknown as Record<string, unknown>;
		// `navigator` é getter-only no Node: usa defineProperty e restaura o descritor original.
		const descritorOriginal = Object.getOwnPropertyDescriptor(globalThis, "navigator");
		Object.defineProperty(globalThis, "navigator", {
			value: { clipboard: { writeText: async (t: string) => { copiados.push(t); } } },
			configurable: true,
		});
		try {
			criarAba();
			const linha = settingPorNome("Token do Termux");
			const copiar = linha.controles.filter((c) => c.tipo === "botao")[2];
			assert.ok(copiar && copiar.tipo === "botao");
			await copiar.aoClicar?.();
			assert.equal(copiados.length, 1);
			assert.equal(copiados[0], comandoSalvarTokenTermux());
		} finally {
			if (descritorOriginal) Object.defineProperty(globalThis, "navigator", descritorOriginal);
			else delete (globalThis as Record<string, unknown>)["navigator"];
		}
	});
});
