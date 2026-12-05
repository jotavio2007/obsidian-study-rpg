/**
 * Chamada de voz/vídeo com o Tutor (v1.3.0, Fase 2): `ModalCall` + núcleos
 * puros testáveis (`DetectorVoz`, `CacheAudioLRU`, `falarComFallback`).
 *
 * Regras (PROMPT v55, Seção 2):
 * - Modo Offline força `isPrivate: true` e `orchestratorMode: "local"` (o modo é
 *   imposto pelo plugin ao abrir a chamada; aqui a flag de privacidade é
 *   forçada em todas as chamadas do modal).
 * - `getUserMedia` separado para áudio e vídeo, com fallback só-áudio quando o
 *   vídeo falha; câmera traseira por padrão (`facingMode: "environment"`),
 *   frame máx. 768px, JPEG 0.78.
 * - Cleanup total ao fechar: `POST /v1/cancel`, stop de todas as tracks,
 *   `await audioCtx.close()` e revogação das Blob URLs do cache.
 * - `visibilitychange`: desliga a câmera e pausa o VAD sem envio parcial.
 * - VAD: silêncio ~1,2 s encerra o turno; barge-in energético interrompe a fala.
 * - Cache de áudio LRU ≤ 10 MiB (10_485_760 bytes).
 * - "Ouvir Explicação": `/v1/audio/speak` com `window.speechSynthesis` como
 *   fallback local quando `ttsFallback: true` (degrade silencioso se o
 *   WebView Android não expuser vozes).
 */

import { Modal, type App } from "obsidian";
import type { ClienteOrquestrador } from "./orquestrador";
import { LIMITE_AUDIO_BYTES } from "./types";
import type { EstadoChamada, OrigemFala } from "./types";
import { criarBotao } from "./ui-comum";

/** Silêncio contínuo que encerra um turno de voz (~1,2 s). */
export const SILENCIO_FIM_FALA_MS = 1_200;
/** Energia (0–1) acima da qual há voz. */
export const LIMIAR_ENERGIA_VOZ = 0.02;
/** Energia (0–1) acima da qual há barge-in (interrompe a fala do Tutor). */
export const LIMIAR_BARGE_IN = 0.08;
/** Teto do cache de áudio da chamada: 10 MiB. */
export const TETO_CACHE_AUDIO_BYTES = 10_485_760;
/** Largura/altura máxima do frame de vídeo da chamada. */
export const MAX_FRAME_CHAMADA_PX = 768;
/** Qualidade JPEG do frame enviado ao Tutor. */
export const QUALIDADE_JPEG_CHAMADA = 0.78;

/* ------------------------------ DetectorVoz ------------------------------- */

/** Eventos do detector de atividade de voz (VAD). */
export type EventoVoz = "inicio-fala" | "fim-fala" | "barge-in";

/**
 * VAD puro e testável: recebe amostras de domínio de tempo (`Uint8Array`,
 * 128 = silêncio) e emite `inicio-fala` quando a energia passa do limiar,
 * `fim-fala` após ~1,2 s de silêncio contínuo e `barge-in` quando há energia
 * alta enquanto o Tutor fala. Sem envio parcial: só `fim-fala` fecha o turno.
 */
export class DetectorVoz {
	private falando = false;
	private silencioDesdeMs: number | null = null;
	private tutorFalando = false;

	constructor(
		private readonly agoraMs: () => number,
		private readonly aoEvento: (evento: EventoVoz) => void,
	) {}

	/** Informa se o Tutor está falando (para o barge-in energético). */
	definirTutorFalando(falando: boolean): void {
		this.tutorFalando = falando;
	}

	/** Energia média (0–1) das amostras de domínio de tempo. */
	static energia(amostras: Uint8Array): number {
		if (amostras.length === 0) return 0;
		let soma = 0;
		for (const v of amostras) soma += Math.abs(v - 128) / 128;
		return soma / amostras.length;
	}

	/** Alimenta o detector com um quadro de amostras. */
	passo(amostras: Uint8Array): void {
		const energia = DetectorVoz.energia(amostras);
		const agora = this.agoraMs();
		if (energia >= LIMIAR_BARGE_IN && this.tutorFalando) {
			this.aoEvento("barge-in");
			return;
		}
		if (energia >= LIMIAR_ENERGIA_VOZ) {
			this.silencioDesdeMs = null;
			if (!this.falando) {
				this.falando = true;
				this.aoEvento("inicio-fala");
			}
			return;
		}
		if (this.falando) {
			if (this.silencioDesdeMs === null) this.silencioDesdeMs = agora;
			else if (agora - this.silencioDesdeMs >= SILENCIO_FIM_FALA_MS) {
				this.falando = false;
				this.silencioDesdeMs = null;
				this.aoEvento("fim-fala");
			}
		}
	}

	/** Reseta o estado (ex.: ao pausar o VAD por `visibilitychange`). */
	resetar(): void {
		this.falando = false;
		this.silencioDesdeMs = null;
	}
}

/* ----------------------------- CacheAudioLRU ------------------------------ */

/**
 * Cache LRU de áudio da chamada (≤ 10 MiB): `guardar()` devolve a Blob URL do
 * áudio; quando o teto é atingido, os áudios menos recentemente usados são
 * descartados (e suas URLs revogadas). Áudio maior que o teto não é guardado.
 */
export class CacheAudioLRU {
	private readonly mapa = new Map<string, { bytes: number; url: string }>();
	private totalBytes = 0;

	constructor(
		private readonly tetoBytes: number = TETO_CACHE_AUDIO_BYTES,
		private readonly criarUrl: (base64: string) => string = (base64) => `data:audio/wav;base64,${base64}`,
		private readonly revogarUrl: (url: string) => void = () => undefined,
	) {}

	get tamanhoBytes(): number {
		return this.totalBytes;
	}

	get tamanho(): number {
		return this.mapa.size;
	}

	obter(chave: string): string | undefined {
		const entrada = this.mapa.get(chave);
		if (!entrada) return undefined;
		this.mapa.delete(chave);
		this.mapa.set(chave, entrada);
		return entrada.url;
	}

	guardar(chave: string, audioBase64: string): string | null {
		const bytes = Math.ceil((audioBase64.length * 3) / 4);
		if (bytes > this.tetoBytes) return null;
		const existente = this.mapa.get(chave);
		if (existente) {
			this.totalBytes -= existente.bytes;
			this.mapa.delete(chave);
		}
		while (this.totalBytes + bytes > this.tetoBytes && this.mapa.size > 0) {
			const maisAntigo = this.mapa.keys().next().value as string;
			const removido = this.mapa.get(maisAntigo) as { bytes: number; url: string };
			this.mapa.delete(maisAntigo);
			this.totalBytes -= removido.bytes;
			this.revogarUrl(removido.url);
		}
		const url = this.criarUrl(audioBase64);
		this.mapa.set(chave, { bytes, url });
		this.totalBytes += bytes;
		return url;
	}

	limpar(): void {
		for (const { url } of this.mapa.values()) this.revogarUrl(url);
		this.mapa.clear();
		this.totalBytes = 0;
	}
}

/* --------------------------- Fala local (fallback) ------------------------ */

/** Fala local via `window.speechSynthesis` (fallback de "Ouvir Explicação"). */
export interface FalaLocal {
	/** Há vozes disponíveis (no WebView Android pode não haver nenhuma). */
	disponivel(): boolean;
	falar(texto: string): void;
	parar(): void;
}

type GlobaisFala = {
	speechSynthesis?: { getVoices(): Array<{ lang: string }>; speak(u: unknown): void; cancel(): void };
	SpeechSynthesisUtterance?: new (texto: string) => { lang: string; onend: (() => void) | null };
};

/** `FalaLocal` sobre o `window.speechSynthesis` real (quando existir). */
export function falaLocalSpeechSynthesis(): FalaLocal {
	const globais = () => globalThis as unknown as GlobaisFala;
	return {
		disponivel(): boolean {
			const fala = globais().speechSynthesis;
			if (!fala) return false;
			try {
				return fala.getVoices().length > 0;
			} catch {
				return false;
			}
		},
		falar(texto: string): void {
			const g = globais();
			if (!g.speechSynthesis || !g.SpeechSynthesisUtterance) return;
			const enunciado = new g.SpeechSynthesisUtterance(texto);
			enunciado.lang = "pt-BR";
			g.speechSynthesis.speak(enunciado);
		},
		parar(): void {
			globais().speechSynthesis?.cancel();
		},
	};
}

/**
 * "Ouvir Explicação": tenta o backend (`POST /v1/audio/speak`); quando ele
 * responde `ttsFallback: true` (503, sem cliente TTS injetado), usa
 * `window.speechSynthesis` como fallback local. Se nem a fala local existir,
 * degrada silenciosamente (`origem: "indisponivel"`, sem erro ao usuário).
 */
export async function falarComFallback(
	cliente: ClienteOrquestrador,
	texto: string,
	isPrivate: unknown,
	falaLocal: FalaLocal = falaLocalSpeechSynthesis(),
): Promise<{ origem: OrigemFala; audioBase64?: string }> {
	const resposta = await cliente.falar(texto, isPrivate);
	if (resposta.ok) return { origem: "backend", audioBase64: resposta.audioBase64 };
	if (!resposta.ttsFallback) return { origem: "indisponivel" };
	if (!falaLocal.disponivel()) return { origem: "indisponivel" };
	falaLocal.falar(texto);
	return { origem: "speechSynthesis" };
}

/* --------------------------------- Mídia ---------------------------------- */

/** Dispositivo de mídia injetável (o padrão usa `navigator.mediaDevices`). */
export interface MidiaDispositivo {
	getUserMedia(restricoes: MediaStreamConstraints): Promise<MediaStream>;
}

function midiaPadrao(): MidiaDispositivo {
	const midia = (globalThis as unknown as { navigator?: { mediaDevices?: { getUserMedia(c: MediaStreamConstraints): Promise<MediaStream> } } }).navigator
		?.mediaDevices;
	if (!midia) throw new Error("Dispositivo sem acesso a mídia (navigator.mediaDevices indisponível).");
	return midia;
}

/* ------------------------------- ModalCall -------------------------------- */

export interface DepsModalCall {
	app: App;
	cliente: ClienteOrquestrador;
	/** Privacidade da chamada (forçada para `true` quando `offline`). */
	isPrivate: boolean;
	/** Modo Offline: força `isPrivate: true` e `orchestratorMode: "local"`. */
	offline: boolean;
	/** `taskId` do turno corrente (para o `POST /v1/cancel` no cleanup). */
	taskIdAtual?: () => string | null;
	aoReceberResposta?: (texto: string) => void;
	midia?: MidiaDispositivo;
	falaLocal?: FalaLocal;
	agoraMs?: () => number;
}

/**
 * Modal de chamada de voz/vídeo com o Tutor. O estado é `EstadoChamada`
 * (`inativa` → `ouvindo` → `pensando` → `falando` → `encerrada`).
 */
export class ModalCall extends Modal {
	readonly cacheAudio = new CacheAudioLRU();
	estado: EstadoChamada = "inativa";
	/** Resolvida quando o cleanup do fechamento termina (para os testes). */
	encerrado: Promise<void> = Promise.resolve();

	private readonly deps: DepsModalCall;
	private readonly detector: DetectorVoz;
	private stream: MediaStream | null = null;
	private audioCtx: AudioContext | null = null;
	private analisador: AnalyserNode | null = null;
	private intervaloVad: ReturnType<typeof setInterval> | null = null;
	private somenteAudio = false;
	private vadPausado = false;
	private aoVisibilidade: ((evento: { type: string }) => void) | null = null;
	private resolverEncerrado: (() => void) | null = null;

	constructor(deps: DepsModalCall) {
		super(deps.app);
		this.deps = deps;
		this.detector = new DetectorVoz(deps.agoraMs ?? (() => Date.now()), (evento) => this.aoEventoVoz(evento));
	}

	override async onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass("srpg-chamada");
		this.contentEl.createEl("h2", { text: "Chamada com o Tutor" });
		const videoEl = this.contentEl.createEl("video", { cls: "srpg-chamada__video" });
		(videoEl as unknown as HTMLVideoElement).muted = true;
		const statusEl = this.contentEl.createDiv({ cls: "srpg-chamada__status", text: "Iniciando chamada…" });
		this.contentEl.createDiv({ cls: "srpg-chamada__transcricao", text: "" });
		const botoes = this.contentEl.createDiv({ cls: "srpg-chamada__botoes" });
		criarBotao(botoes, "Encerrar chamada", () => this.close(), { variante: "perigo", classe: "srpg-btn--v13" });
		criarBotao(botoes, "Câmera: ligada", () => this.alternarCamera(), { classe: "srpg-btn--v13" });
		criarBotao(botoes, "Microfone: ligado", () => this.alternarMicrofone(), { classe: "srpg-btn--v13" });
		void statusEl;
		this.registrarVisibilidade();
		this.definirEstado("ouvindo");
		await this.iniciarMidia();
		this.iniciarVad();
	}

	override onClose(): void {
		this.encerrado = new Promise<void>((resolver) => {
			this.resolverEncerrado = resolver;
		});
		void this.encerrar().finally(() => {
			this.resolverEncerrado?.();
			this.resolverEncerrado = null;
		});
	}

	/** Privacidade efetiva da chamada (Offline força privado). */
	isPrivateEfetivo(): boolean {
		return this.deps.offline ? true : this.deps.isPrivate;
	}

	/** Simula um quadro de áudio no VAD (costura de teste; em produção vem do `AnalyserNode`). */
	simularAmostraVoz(amostras: Uint8Array): void {
		if (this.vadPausado || this.estado === "encerrada") return;
		this.detector.passo(amostras);
	}

	/** Envia um turno de voz ao Orquestrador e fala a resposta ("Ouvir Explicação" da chamada). */
	async enviarTurnoVoz(audioBase64: string, textoTranscrito = ""): Promise<void> {
		if (this.estado === "encerrada") return;
		if (audioBase64.length * 3 / 4 > LIMITE_AUDIO_BYTES) return;
		this.definirEstado("pensando");
		const conteudo = textoTranscrito === "" ? [{ tipo: "audio" as const, mime: "audio/webm" as const, audio_base64: audioBase64 }] : [{ tipo: "texto" as const, texto: textoTranscrito }, { tipo: "audio" as const, mime: "audio/webm" as const, audio_base64: audioBase64 }];
		const resultado = await this.deps.cliente.executarTurno({
			rota: "call_turn",
			conteudo,
			isPrivate: this.isPrivateEfetivo(),
		});
		if (this.estaEncerrada()) return;
		if (!resultado.ok) {
			this.definirEstado("ouvindo");
			return;
		}
		this.deps.aoReceberResposta?.(resultado.texto);
		await this.falarResposta(resultado.texto);
		if (!this.estaEncerrada()) this.definirEstado("ouvindo");
	}

	/** Fala a resposta do Tutor (backend ou `speechSynthesis`; degrade silencioso). */
	async falarResposta(texto: string): Promise<OrigemFala> {
		this.definirEstado("falando");
		const fala = await falarComFallback(this.deps.cliente, texto, this.isPrivateEfetivo(), this.deps.falaLocal);
		if (fala.origem === "backend" && fala.audioBase64) {
			this.cacheAudio.guardar(`resposta-${Date.now()}`, fala.audioBase64);
		}
		if (!this.estaEncerrada()) this.definirEstado("ouvindo");
		return fala.origem;
	}

	/** Alterna a câmera (desliga/liga as tracks de vídeo). */
	alternarCamera(): void {
		for (const track of this.stream?.getVideoTracks() ?? []) track.enabled = !track.enabled;
	}

	/** Alterna o microfone (desliga/liga as tracks de áudio). */
	alternarMicrofone(): void {
		for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = !track.enabled;
	}

	/* ------------------------------ internals ------------------------------ */

	private definirEstado(novo: EstadoChamada): void {
		this.estado = novo;
		this.detector.definirTutorFalando(novo === "falando");
	}

	private registrarVisibilidade(): void {
		const documento = (globalThis as unknown as { document?: { addEventListener(t: string, f: (e: { type: string }) => void): void; removeEventListener?: (t: string, f: (e: { type: string }) => void) => void; hidden?: boolean } }).document;
		if (!documento) return;
		this.aoVisibilidade = () => {
			if (documento.hidden) this.pausarPorVisibilidade();
			else this.retomarPorVisibilidade();
		};
		documento.addEventListener("visibilitychange", this.aoVisibilidade);
	}

	/** `visibilitychange` → oculto: desliga a câmera e pausa o VAD sem envio parcial. */
	private pausarPorVisibilidade(): void {
		for (const track of this.stream?.getVideoTracks() ?? []) track.enabled = false;
		this.vadPausado = true;
		this.detector.resetar();
	}

	private retomarPorVisibilidade(): void {
		this.vadPausado = false;
	}

	private async iniciarMidia(): Promise<void> {
		const midia = this.deps.midia ?? midiaPadrao();
		try {
			this.stream = await midia.getUserMedia({
				audio: true,
				video: { facingMode: "environment", width: { max: MAX_FRAME_CHAMADA_PX }, height: { max: MAX_FRAME_CHAMADA_PX } },
			});
		} catch {
			try {
				this.stream = await midia.getUserMedia({ audio: true, video: false });
				this.somenteAudio = true;
			} catch {
				this.stream = null;
			}
		}
		if (!this.stream) return;
		const AudioCtx = (globalThis as unknown as { AudioContext?: new () => AudioContext }).AudioContext;
		if (!AudioCtx) return;
		try {
			this.audioCtx = new AudioCtx();
			this.analisador = this.audioCtx.createAnalyser();
			const criarFonte = (this.audioCtx as unknown as { createMediaStreamSource?: (s: MediaStream) => { connect(n: AnalyserNode): void } }).createMediaStreamSource;
			if (criarFonte) criarFonte.call(this.audioCtx, this.stream).connect(this.analisador);
		} catch {
			this.audioCtx = null;
			this.analisador = null;
		}
	}

	private iniciarVad(): void {
		if (!this.analisador) return;
		const buffer = new Uint8Array(this.analisador.fftSize);
		this.intervaloVad = setInterval(() => {
			if (this.vadPausado || this.estado === "encerrada") return;
			this.analisador?.getByteTimeDomainData(buffer);
			this.detector.passo(buffer);
		}, 100);
	}

	private aoEventoVoz(evento: EventoVoz): void {
		if (this.estado === "encerrada") return;
		if (evento === "barge-in") {
			this.deps.falaLocal?.parar();
			this.definirEstado("ouvindo");
			return;
		}
		if (evento === "inicio-fala") this.definirEstado("ouvindo");
		if (evento === "fim-fala") {
			// Fim da fala sem envio parcial: o áudio gravado é enviado por
			// `enviarTurnoVoz()` (MediaRecorder do chamador); aqui o modal só
			// volta a ouvir — nunca envia um turno incompleto.
			this.definirEstado("ouvindo");
		}
	}

	/**
	 * Cleanup total ao fechar: `POST /v1/cancel` do turno corrente, stop de
	 * todas as tracks, `await audioCtx.close()` e revogação das Blob URLs.
	 */
	private async encerrar(): Promise<void> {
		this.definirEstado("encerrada");
		if (this.intervaloVad !== null) {
			clearInterval(this.intervaloVad);
			this.intervaloVad = null;
		}
		const documento = (globalThis as unknown as { document?: { removeEventListener?: (t: string, f: (e: { type: string }) => void) => void } }).document;
		if (documento?.removeEventListener && this.aoVisibilidade) documento.removeEventListener("visibilitychange", this.aoVisibilidade);
		this.deps.falaLocal?.parar();
		const taskId = this.deps.taskIdAtual?.() ?? null;
		if (taskId !== null) await this.deps.cliente.cancelarTarefa(taskId, this.isPrivateEfetivo());
		for (const track of this.stream?.getTracks() ?? []) {
			try {
				track.stop();
			} catch {
				// track já parada
			}
		}
		this.stream = null;
		if (this.audioCtx) {
			try {
				await this.audioCtx.close();
			} catch {
				// contexto já fechado
			}
			this.audioCtx = null;
		}
		this.cacheAudio.limpar();
		this.detector.resetar();
	}

	/** `true` quando a chamada já foi encerrada. */
	private estaEncerrada(): boolean {
		return this.estado === "encerrada";
	}

	/** `true` quando o VAD está pausado (aba oculta). */
	vadEstaPausado(): boolean {
		return this.vadPausado;
	}

	/** `true` quando o vídeo falhou e a chamada caiu para só-áudio. */
	estaSomenteAudio(): boolean {
		return this.somenteAudio;
	}
}
