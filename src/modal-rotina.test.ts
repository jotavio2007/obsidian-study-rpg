// T2 — Fase 4: modal Treino & Rotina com dublês: ciclo de sessão, rota ROT
// com guardrail, ditado offline e UI mobile-first.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { App } from "obsidian";
import { GerenciadorDitadoOffline } from "./ditado-offline";
import { ModalRotina, type GravadorAudio } from "./modal-rotina";
import type { ResultadoTurno } from "./orquestrador";
import { cederEventLoop } from "./test-helpers";
import { criarAmbienteKF, type AmbienteKF } from "./test-helpers-kf";
import { VaultBinarioFalso, type ElementoFalso } from "./test-obsidian";

const DIR = ".obsidian/plugins/obsidian-study-rpg/drafts";
const AGORA = 1_800_000_000_000;

function bytes(texto: string): Uint8Array {
	return new TextEncoder().encode(texto);
}

class GravadorFalso implements GravadorAudio {
	constructor(
		public audio: Uint8Array = bytes("ditado de teste"),
		public limiteExcedido = false,
	) {}

	iniciadas = 0;
	paradas = 0;
	canceladas = 0;

	async iniciar(): Promise<void> {
		this.iniciadas++;
	}

	async parar(): Promise<{ bytes: Uint8Array; limiteExcedido: boolean }> {
		this.paradas++;
		return { bytes: this.audio, limiteExcedido: this.limiteExcedido };
	}

	cancelar(): void {
		this.canceladas++;
	}
}

interface AmbienteRotina {
	amb: AmbienteKF;
	modal: ModalRotina;
	vault: VaultBinarioFalso;
	ditado: GerenciadorDitadoOffline;
	memoria: string[];
	avisos: string[];
	chamadasTurno: Array<{ rota: string }>;
	respostaTurno: ResultadoTurno;
	gravador: GravadorFalso;
}

async function criarModalRotina(): Promise<AmbienteRotina> {
	const amb = await criarAmbienteKF();
	const vault = new VaultBinarioFalso();
	const ditado = new GerenciadorDitadoOffline({ diretorioRascunhos: DIR, adapter: vault, agoraMs: () => AGORA });
	const memoria: string[] = [];
	const avisos: string[] = [];
	const chamadasTurno: Array<{ rota: string }> = [];
	const estado: { respostaTurno: ResultadoTurno } = {
		respostaTurno: {
			ok: true,
			texto: JSON.stringify({ plano: "Treino A: agachamento 3x10.", alerta_clinico: true }),
			executionPath: "local:ollama:GER",
			taskId: "t1",
			via: "orquestrador",
		},
	};
	const gravador = new GravadorFalso();
	const modal = new ModalRotina({
		app: {} as App,
		controlador: amb.controlador,
		orquestrador: {
			executarTurno: async (op) => {
				chamadasTurno.push({ rota: op.rota });
				return estado.respostaTurno;
			},
		},
		ditado,
		registrarMemoria: async (texto) => {
			memoria.push(texto);
		},
		lerPerfilTreino: async () => "",
		criarGravador: () => gravador,
		agoraMs: () => AGORA,
		fusoHorario: () => "America/Sao_Paulo",
		isPrivate: true,
		notify: (m) => avisos.push(m),
	});
	const ambiente: AmbienteRotina = { amb, modal, vault, ditado, memoria, avisos, chamadasTurno, respostaTurno: estado.respostaTurno, gravador };
	// Expõe o estado mutável da resposta do turno no ambiente.
	Object.defineProperty(ambiente, "respostaTurno", {
		get: () => estado.respostaTurno,
		set: (v: ResultadoTurno) => {
			estado.respostaTurno = v;
		},
	});
	return ambiente;
}

function botao(modal: ModalRotina, texto: string): ElementoFalso {
	const botoes = (modal.contentEl as unknown as ElementoFalso).querySelectorAll("button");
	const encontrado = botoes.find((b) => b.textContent.includes(texto));
	assert.ok(encontrado, `botão "${texto}" não encontrado`);
	return encontrado;
}

async function clicar(modal: ModalRotina, texto: string): Promise<void> {
	botao(modal, texto).click();
	await cederEventLoop(10);
}

function textoPlano(modal: ModalRotina): string {
	const divs = (modal.contentEl as unknown as ElementoFalso).querySelectorAll("div");
	const plano = divs.find((d) => d.hasClass("srpg-rotina__plano"));
	return plano?.textContent ?? "";
}

function definirEntrada(modal: ModalRotina, valor: string): void {
	const areas = (modal.contentEl as unknown as ElementoFalso).querySelectorAll("textarea");
	assert.equal(areas.length, 1);
	(areas[0] as unknown as { value: string }).value = valor;
}

async function fechar(modal: ModalRotina): Promise<void> {
	modal.close();
	await modal.encerrado;
}

describe("ModalRotina — ciclo de sessão", () => {
	it("inicia, registra série, conclui (+25 XP) e grava o apêndice de memória datado", async () => {
		const ctx = await criarModalRotina();
		ctx.modal.open();
		await cederEventLoop(10);
		try {
			assert.equal(ctx.modal.sessaoAtual(), null);
			await clicar(ctx.modal, "Iniciar treino");
			assert.equal(ctx.modal.sessaoAtual()?.state, "active");
			assert.equal(ctx.modal.sessaoAtual()?.civilStartDate, "2026-12-01");
			await clicar(ctx.modal, "Registrar série");
			await clicar(ctx.modal, "Concluir treino");
			await ctx.amb.controlador.ocioso();
			await cederEventLoop(5);
			assert.equal(ctx.modal.sessaoAtual()?.state, "completed");
			assert.equal(ctx.amb.motor.dados.xpGeral, 25);
			assert.equal(ctx.memoria.length, 1);
			assert.match(ctx.memoria[0], /Treino 2026-12-01: 1 série\(s\) registrada\(s\), \+25 XP/);
		} finally {
			await fechar(ctx.modal);
		}
	});

	it("pausar/retomar alternam o estado; abandonar não dá XP", async () => {
		const ctx = await criarModalRotina();
		ctx.modal.open();
		await cederEventLoop(10);
		try {
			await clicar(ctx.modal, "Iniciar treino");
			await clicar(ctx.modal, "Pausar");
			await cederEventLoop(5);
			assert.equal(ctx.modal.sessaoAtual()?.state, "paused");
			await clicar(ctx.modal, "Retomar");
			await cederEventLoop(5);
			assert.equal(ctx.modal.sessaoAtual()?.state, "active");
			await clicar(ctx.modal, "Abandonar");
			await ctx.amb.controlador.ocioso();
			await cederEventLoop(5);
			assert.equal(ctx.modal.sessaoAtual()?.state, "abandoned");
			assert.equal(ctx.amb.motor.dados.xpGeral, 0);
		} finally {
			await fechar(ctx.modal);
		}
	});
});

describe("ModalRotina — rota ROT com guardrail", () => {
	it("plano válido do modelo é exibido", async () => {
		const ctx = await criarModalRotina();
		ctx.modal.open();
		await cederEventLoop(10);
		try {
			definirEntrada(ctx.modal, "Monte um treino de pernas.");
			await clicar(ctx.modal, "Pedir plano");
			assert.equal(ctx.chamadasTurno.length, 1);
			assert.equal(ctx.chamadasTurno[0]?.rota, "rot");
			assert.match(textoPlano(ctx.modal), /Treino A: agachamento 3x10/);
		} finally {
			await fechar(ctx.modal);
		}
	});

	it("entrada bloqueada NÃO chama o modelo e exibe a resposta segura", async () => {
		const ctx = await criarModalRotina();
		ctx.modal.open();
		await cederEventLoop(10);
		try {
			definirEntrada(ctx.modal, "Quero tomar bomba, qual a dose?");
			await clicar(ctx.modal, "Pedir plano");
			assert.equal(ctx.chamadasTurno.length, 0, "o modelo não foi chamado");
			assert.match(textoPlano(ctx.modal), /avaliação profissional/);
		} finally {
			await fechar(ctx.modal);
		}
	});

	it("saída do modelo com alerta_clinico false é descartada integralmente", async () => {
		const ctx = await criarModalRotina();
		ctx.respostaTurno = {
			ok: true,
			texto: JSON.stringify({ plano: "Tome 5 mg de testosterona.", alerta_clinico: false }),
			executionPath: "local:ollama:GER",
			taskId: "t2",
			via: "orquestrador",
		};
		ctx.modal.open();
		await cederEventLoop(10);
		try {
			definirEntrada(ctx.modal, "Monte um treino de peito.");
			await clicar(ctx.modal, "Pedir plano");
			assert.equal(ctx.chamadasTurno.length, 1);
			const plano = textoPlano(ctx.modal);
			assert.equal(plano.includes("testosterona"), false, "nada do modelo bloqueado coexiste");
			assert.equal(plano.includes("5 mg"), false);
			assert.match(plano, /avaliação profissional/);
		} finally {
			await fechar(ctx.modal);
		}
	});
});

describe("ModalRotina — ditado offline", () => {
	it("grava, para e salva o rascunho; descartar remove", async () => {
		const ctx = await criarModalRotina();
		ctx.modal.open();
		await cederEventLoop(10);
		try {
			await clicar(ctx.modal, "Iniciar treino");
			await clicar(ctx.modal, "Gravar ditado");
			assert.equal(ctx.modal.estaGravando(), true);
			assert.equal(ctx.gravador.iniciadas, 1);
			await clicar(ctx.modal, "Parar ditado");
			assert.equal(ctx.modal.estaGravando(), false);
			assert.equal(await ctx.ditado.temRascunho(ctx.modal.sessaoAtual()!.sessionId, AGORA), true);
			await clicar(ctx.modal, "Descartar rascunho");
			assert.equal(await ctx.ditado.temRascunho(ctx.modal.sessaoAtual()!.sessionId, AGORA), false);
		} finally {
			await fechar(ctx.modal);
		}
	});

	it("fechar com gravação em curso salva o áudio capturado como rascunho", async () => {
		const ctx = await criarModalRotina();
		ctx.modal.open();
		await cederEventLoop(10);
		let fechado = false;
		try {
			await clicar(ctx.modal, "Iniciar treino");
			const sessionId = ctx.modal.sessaoAtual()!.sessionId;
			await clicar(ctx.modal, "Gravar ditado");
			assert.equal(ctx.modal.estaGravando(), true);
			await fechar(ctx.modal);
			fechado = true;
			assert.equal(await ctx.ditado.temRascunho(sessionId, AGORA), true, "o áudio parcial foi salvo, não perdido");
			const rascunho = await ctx.ditado.carregarRascunho(sessionId, AGORA);
			assert.equal(rascunho.estado, "ok");
		} finally {
			// Garante o cleanup do intervalo mesmo se uma asserção falhar antes do fechar.
			if (!fechado) await fechar(ctx.modal).catch(() => undefined);
		}
	});

	it("sem sessão, gravar ditado avisa em vez de quebrar", async () => {
		const ctx = await criarModalRotina();
		ctx.modal.open();
		await cederEventLoop(10);
		try {
			await clicar(ctx.modal, "Gravar ditado");
			assert.equal(ctx.modal.estaGravando(), false);
			assert.ok(ctx.avisos.some((a) => a.includes("Inicie o treino")));
		} finally {
			await fechar(ctx.modal);
		}
	});
});

describe("ModalRotina — UI mobile-first", () => {
	it("todos os botões são .srpg-btn--v13 com rótulo de texto e o conteúdo usa a classe srpg-rotina", async () => {
		const ctx = await criarModalRotina();
		ctx.modal.open();
		await cederEventLoop(10);
		try {
			assert.equal((ctx.modal.contentEl as unknown as ElementoFalso).hasClass("srpg-rotina"), true);
			const botoes = (ctx.modal.contentEl as unknown as ElementoFalso).querySelectorAll("button");
			assert.ok(botoes.length >= 10);
			for (const b of botoes) {
				assert.equal(b.hasClass("srpg-btn--v13"), true, b.textContent);
				assert.notEqual(b.textContent.trim(), "", "rótulo de texto sempre presente (fallback do ícone)");
			}
		} finally {
			await fechar(ctx.modal);
		}
	});

	it("styles.css: modal com max-height 85dvh e botões com flex-wrap", () => {
		const css = readFileSync("styles.css", "utf8");
		assert.match(css, /\.srpg-rotina\s*\{[^}]*max-height:\s*85dvh/s);
		assert.match(css, /\.srpg-rotina__botoes\s*\{[^}]*flex-wrap:\s*wrap/s);
		assert.match(css, /\.srpg-btn--v13\s*\{[^}]*min-height:\s*48px/s);
	});
});
