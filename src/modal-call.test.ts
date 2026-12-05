// T2 — Fase 2: Modal de chamada: VAD (silêncio ~1,2 s + barge-in), cache LRU
// de áudio (≤10 MiB), cleanup total ao fechar e fallback TTS via speechSynthesis.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { App } from "obsidian";
import { ClienteOrquestrador } from "./orquestrador";
import { CacheAudioLRU, DetectorVoz, ModalCall, falarComFallback, type EventoVoz, type FalaLocal } from "./modal-call";
import { dadosPadrao } from "./storage";
import { cederEventLoop, geradorIds, HttpFalso, resposta, adiado } from "./test-helpers";
import {
	AudioContextFalso,
	definirVisibilidadeFalsa,
	documentoFalso,
	instalarAudioFalso,
	instalarFalaFalsa,
} from "./test-obsidian";
import type { DadosPlugin, HttpResponse } from "./types";

function amostrasVoz(forte = false): Uint8Array {
	const valor = forte ? 200 : 160;
	return new Uint8Array(128).fill(valor);
}

function amostrasSilencio(): Uint8Array {
	return new Uint8Array(128).fill(128);
}

describe("DetectorVoz — silêncio ~1,2 s e barge-in energético", () => {
	it("inicio-fala na voz; fim-fala após 1,2 s de silêncio; silêncio curto não fecha", () => {
		let agora = 0;
		const eventos: EventoVoz[] = [];
		const detector = new DetectorVoz(() => agora, (e) => eventos.push(e));
		detector.passo(amostrasSilencio());
		assert.deepEqual(eventos, []);
		detector.passo(amostrasVoz());
		assert.deepEqual(eventos, ["inicio-fala"]);
		agora += 800;
		detector.passo(amostrasSilencio());
		assert.deepEqual(eventos, ["inicio-fala"]);
		agora += 1_200; // 1.200 ms de silêncio desde o início do silêncio
		detector.passo(amostrasSilencio());
		assert.deepEqual(eventos, ["inicio-fala", "fim-fala"]);
	});

	it("barge-in só quando o Tutor está falando e a energia é alta", () => {
		let agora = 0;
		const eventos: EventoVoz[] = [];
		const detector = new DetectorVoz(() => agora, (e) => eventos.push(e));
		detector.passo(amostrasVoz(true));
		assert.deepEqual(eventos, ["inicio-fala"]);
		detector.definirTutorFalando(true);
		detector.passo(amostrasVoz(true));
		assert.deepEqual(eventos, ["inicio-fala", "barge-in"]);
	});
});

describe("CacheAudioLRU — teto de 10 MiB com despejo do menos usado", () => {
	it("guarda, reusa, despeja o LRU e recusa áudio maior que o teto", () => {
		const revogadas: string[] = [];
		const cache = new CacheAudioLRU(150, (b64) => `url:${b64.slice(0, 4)}`, (url) => revogadas.push(url));
		const audioA = "A".repeat(80); // ~60 bytes
		const audioB = "B".repeat(80);
		const urlA = cache.guardar("a", audioA);
		const urlB = cache.guardar("b", audioB);
		assert.ok(urlA && urlB);
		assert.equal(cache.tamanhoBytes, 120);
		// Acessar "a" o torna mais recente; guardar "c" despeja "b".
		assert.equal(cache.obter("a"), urlA);
		cache.guardar("c", "C".repeat(80));
		assert.equal(cache.obter("b"), undefined);
		assert.equal(cache.obter("a"), urlA);
		assert.deepEqual(revogadas, [urlB]);
		assert.equal(cache.guardar("grande", "G".repeat(240)), null);
		cache.limpar();
		assert.equal(cache.tamanho, 0);
		assert.equal(cache.tamanhoBytes, 0);
	});
});

/* ------------------------- ModalCall (com dublês) ------------------------- */

class TrackFalsa {
	enabled = true;
	paradas = 0;
	constructor(readonly kind: "audio" | "video") {}
	stop(): void {
		this.paradas++;
	}
}

class StreamFalso {
	readonly tracks: TrackFalsa[];
	constructor(comVideo = true) {
		this.tracks = [new TrackFalsa("audio"), ...(comVideo ? [new TrackFalsa("video")] : [])];
	}
	getTracks(): TrackFalsa[] {
		return this.tracks;
	}
	getAudioTracks(): TrackFalsa[] {
		return this.tracks.filter((t) => t.kind === "audio");
	}
	getVideoTracks(): TrackFalsa[] {
		return this.tracks.filter((t) => t.kind === "video");
	}
}

class FalaLocalFalsa implements FalaLocal {
	readonly falados: string[] = [];
	paradas = 0;
	constructor(public vozes = true) {}
	disponivel(): boolean {
		return this.vozes;
	}
	falar(texto: string): void {
		this.falados.push(texto);
	}
	parar(): void {
		this.paradas++;
	}
}

interface AmbienteChamada {
	cliente: ClienteOrquestrador;
	http: HttpFalso;
	estado: DadosPlugin;
	stream: StreamFalso;
	fala: FalaLocalFalsa;
	intervalos: Array<() => void | Promise<void>>;
}

function criarAmbienteChamada(opcoes: { comVideo?: boolean; offline?: boolean } = {}): AmbienteChamada {
	const estado = dadosPadrao();
	const http = new HttpFalso();
	const intervalos: Array<() => void | Promise<void>> = [];
	const stream = new StreamFalso(opcoes.comVideo ?? true);
	const fala = new FalaLocalFalsa();
	const cliente = new ClienteOrquestrador({
		estado: () => estado,
		http,
		agendarIntervalo: (fn) => {
			intervalos.push(fn);
			return () => {
				const i = intervalos.indexOf(fn);
				if (i >= 0) intervalos.splice(i, 1);
			};
		},
		gerarId: geradorIds("task"),
		agoraMs: () => Date.now(),
		dormir: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
	});
	return { cliente, http, estado, stream, fala, intervalos };
}

function criarModal(amb: AmbienteChamada, opcoes: { offline?: boolean; isPrivate?: boolean } = {}): ModalCall {
	instalarAudioFalso();
	return new ModalCall({
		app: {} as App,
		cliente: amb.cliente,
		isPrivate: opcoes.isPrivate ?? true,
		offline: opcoes.offline ?? false,
		taskIdAtual: () => amb.cliente.taskIdCorrente,
		midia: {
			getUserMedia: async () => amb.stream as unknown as MediaStream,
		},
		falaLocal: amb.fala,
		agoraMs: () => Date.now(),
	});
}

describe("falarComFallback — /v1/audio/speak + speechSynthesis", () => {
	it("backend com áudio devolve origem backend; 503 ttsFallback usa a fala local", async () => {
		const amb = criarAmbienteChamada();
		amb.http.enfileirar(resposta(200, { ok: true, ttsFallback: false, audio_base64: "QUJD" }));
		const backend = await falarComFallback(amb.cliente, "Olá.", true, amb.fala);
		assert.equal(backend.origem, "backend");
		assert.equal(backend.audioBase64, "QUJD");

		amb.http.enfileirar(resposta(503, { ok: false, codigo: "TTS_UNAVAILABLE", ttsFallback: true }));
		const local = await falarComFallback(amb.cliente, "Explicação.", true, amb.fala);
		assert.equal(local.origem, "speechSynthesis");
		assert.deepEqual(amb.fala.falados, ["Explicação."]);
	});

	it("sem vozes locais, degrada silenciosamente como indisponível", async () => {
		const amb = criarAmbienteChamada();
		amb.fala.vozes = false;
		amb.http.enfileirar(resposta(503, { ok: false, codigo: "TTS_UNAVAILABLE", ttsFallback: true }));
		const resultado = await falarComFallback(amb.cliente, "Oi.", true, amb.fala);
		assert.equal(resultado.origem, "indisponivel");
		assert.deepEqual(amb.fala.falados, []);
	});
});

describe("ModalCall — ciclo de vida e cleanup", () => {
	it("abre ouvindo; fechar faz POST /v1/cancel, para tracks e fecha o AudioContext", async () => {
		const amb = criarAmbienteChamada();
		const modal = criarModal(amb);
		modal.open();
		await cederEventLoop(10);
		assert.equal(modal.estado, "ouvindo");
		assert.equal(modal.estaSomenteAudio(), false);

		// Um turno em andamento (taskId corrente) para o cancelamento do fechamento.
		amb.http.enfileirar(resposta(202, { task: { taskId: "11111111-1111-4111-8111-111111111111", state: "cancelled", stage: "done", updatedAtMs: 1 } }));
		amb.cliente.taskIdCorrente = "task-9";
		modal.cacheAudio.guardar("resp", "QUJDQUJD");
		assert.equal(modal.cacheAudio.tamanho, 1);
		modal.close();
		await modal.encerrado;
		assert.equal(modal.estado, "encerrada");
		assert.equal(modal.cacheAudio.tamanho, 0);
		assert.ok(amb.http.requisicoes.some((r) => r.url.endsWith("/v1/cancel")), "POST /v1/cancel no fechamento");
		assert.equal(amb.stream.tracks.every((t) => t.paradas === 1), true);
		assert.equal(amb.fala.paradas, 1);
	});

	it("vídeo indisponível cai para só-áudio sem quebrar a chamada", async () => {
		const amb = criarAmbienteChamada();
		let chamadas = 0;
		const modal = new ModalCall({
			app: {} as App,
			cliente: amb.cliente,
			isPrivate: true,
			offline: false,
			midia: {
				getUserMedia: async (restricoes) => {
					chamadas++;
					if (restricoes.video) throw new Error("sem câmera");
					return amb.stream as unknown as MediaStream;
				},
			},
			falaLocal: amb.fala,
		});
		modal.open();
		await cederEventLoop(10);
		assert.equal(chamadas, 2);
		assert.equal(modal.estado, "ouvindo");
		modal.close();
		await modal.encerrado;
	});

	it("offline força isPrivate true no turno", async () => {
		const amb = criarAmbienteChamada();
		const modal = criarModal(amb, { offline: true, isPrivate: false });
		assert.equal(modal.isPrivateEfetivo(), true);
		modal.open();
		await cederEventLoop(10);
		amb.http.enfileirar(
			resposta(200, {
				taskId: "task-1",
				state: "completed",
				executionPath: "local:ollama:GER",
				result: { kind: "chat", payload: { texto: "resposta", executionPath: "local:ollama:GER" } },
			}),
		);
		amb.http.enfileirar(resposta(503, { ok: false, codigo: "TTS_UNAVAILABLE", ttsFallback: true }));
		await modal.enviarTurnoVoz("QUJD", "oi");
		assert.equal(amb.http.corpo(0)["isPrivate"], true);
		assert.deepEqual(amb.fala.falados, ["resposta"]);
		modal.close();
		await modal.encerrado;
	});

	it("visibilitychange oculta desliga a câmera e pausa o VAD; ao voltar, retoma", async () => {
		const globais = globalThis as unknown as Record<string, unknown>;
		const documentoAnterior = globais["document"];
		globais["document"] = documentoFalso;
		try {
			const amb = criarAmbienteChamada();
			const modal = criarModal(amb);
			modal.open();
			await cederEventLoop(10);
			definirVisibilidadeFalsa(false);
			assert.equal(modal.vadEstaPausado(), true);
			assert.equal(amb.stream.getVideoTracks()[0]?.enabled, false);
			// VAD pausado: voz não gera evento (o estado segue "ouvindo" sem transição).
			modal.simularAmostraVoz(amostrasVoz());
			definirVisibilidadeFalsa(true);
			assert.equal(modal.vadEstaPausado(), false);
			modal.close();
			await modal.encerrado;
		} finally {
			globais["document"] = documentoAnterior;
		}
	});

	it("barge-in energético durante a fala interrompe a fala local", async () => {
		const amb = criarAmbienteChamada();
		const modal = criarModal(amb);
		modal.open();
		await cederEventLoop(10);
		// A resposta do speak fica pendente para o Tutor seguir "falando" durante o teste.
		const falaPendente = adiado<HttpResponse>();
		amb.http.enfileirar(() => falaPendente.promessa);
		const falando = modal.falarResposta("Uma explicação longa.");
		await cederEventLoop(5);
		assert.equal(modal.estado, "falando");
		modal.simularAmostraVoz(amostrasVoz(true));
		assert.equal(amb.fala.paradas, 1);
		assert.equal(modal.estado, "ouvindo");
		falaPendente.resolver(resposta(503, { ok: false, codigo: "TTS_UNAVAILABLE", ttsFallback: true }));
		await falando;
		modal.close();
		await modal.encerrado;
	});
});

describe("ModalCall — AudioContext falso e fala falsa instalados", () => {
	it("instalarAudioFalso/instalarFalaFalsa expõem os dublês globais", () => {
		instalarAudioFalso();
		const fala = instalarFalaFalsa();
		const globais = globalThis as unknown as { AudioContext: typeof AudioContextFalso; speechSynthesis: typeof fala };
		assert.equal(globais.AudioContext, AudioContextFalso);
		assert.equal(globais.speechSynthesis, fala);
		fala.speak({ text: "oi" } as never);
		assert.deepEqual(fala.falados, ["oi"]);
	});
});
