/**
 * Modal Treino & Rotina (v1.3.0, Fase 4): sessão de treino + rota ROT +
 * ditado offline.
 *
 * - Sessão: iniciar/pausar/retomar/concluir/abandonar via `ControladorKF`
 *   (motor puro `dispatchRotina` + commit atômico). "Registrar série" emite
 *   `EVENTO_ROTINA` (`serie-<n>`, +5 XP, máx. 10/sessão); "Concluir treino"
 *   emite o evento `conclusao` (+20 XP) no mesmo despacho e grava um
 *   apêndice datado em `_Memoria_IA/perfil_treino_rotina.md` (via
 *   `registrarMemoria`, que respeita `compactionLocks` e o teto de 500
 *   tokens da Fase 2).
 * - Rota ROT: a entrada passa pelo pré-filtro determinístico
 *   (`preFiltrarEntradaROT`); bloqueada, a resposta segura padronizada é
 *   exibida SEM chamar o modelo. Aprovada, o turno vai pela rota `"rot"` do
 *   Orquestrador e a saída passa pelo pós-validador independente
 *   (`validarSaidaROT`) — bloqueada, o conteúdo do modelo é descartado
 *   integralmente e só a resposta segura aparece.
 * - Ditado offline: gravação de áudio local (`MediaRecorder` via
 *   `criarGravador`, injetável nos testes) salva como rascunho
 *   (`.draft_audio.bin` + `.meta.json`, `.tmp` verificado, 3 MiB, TTL 24 h).
 *   Ao fechar com gravação em curso, o áudio capturado é salvo como
 *   rascunho (nunca enviado parcialmente). Ao abrir, o rascunho da sessão
 *   ativa é recuperado (órfãos/incompletos são limpos sem apagar par íntegro
 *   em erro transitório).
 * - UI mobile-first: botões `.srpg-btn--v13` (>= 48px), modal com
 *   `max-height: 85dvh`, `flex-wrap: wrap` e ícones Lucide via `setIcon`
 *   com fallback (o rótulo de texto permanece sempre visível).
 */

import { Modal, setIcon, type App, type IconName } from "obsidian";
import type { ControladorKF } from "./controller";
import { LIMITE_DITADO_BYTES, TTL_DITADO_MS, GerenciadorDitadoOffline } from "./ditado-offline";
import { EVENTO_CONCLUSAO_ROTINA, PREFIXO_EVENTO_SERIE, XP_CONCLUSAO_ROTINA, XP_SERIE_ROTINA, xpDoEventoRotina } from "./engine-rotina";
import { preFiltrarEntradaROT, promptPlanoRotina, RESPOSTA_SEGURA_ROT, validarSaidaROT } from "./guardrail-rot";
import type { ClienteOrquestrador } from "./orquestrador";
import type { SessaoRotina } from "./types";
import { criarBotao } from "./ui-comum";

/** Gravador de áudio (navegador ou dublê injetado nos testes). */
export interface GravadorAudio {
	iniciar(): Promise<void>;
	/** Bytes capturados; `limiteExcedido` quando a gravação passou de 3 MiB. */
	parar(): Promise<{ bytes: Uint8Array; limiteExcedido: boolean }>;
	cancelar(): void;
}

/**
 * Gravador real (navegador): `getUserMedia` (só áudio) + `MediaRecorder`.
 * Para sozinho ao passar do limite de 3 MiB (nada acima disso é persistido).
 */
export function criarGravadorAudioNavegador(): GravadorAudio {
	let stream: MediaStream | null = null;
	let gravador: MediaRecorder | null = null;
	const partes: Blob[] = [];
	let totalBytes = 0;
	let limiteExcedido = false;
	let aoParar: ((r: { bytes: Uint8Array; limiteExcedido: boolean }) => void) | null = null;

	return {
		async iniciar(): Promise<void> {
			stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			gravador = new MediaRecorder(stream);
			gravador.ondataavailable = (evento: BlobEvent) => {
				if (evento.data.size === 0) return;
				totalBytes += evento.data.size;
				if (totalBytes > LIMITE_DITADO_BYTES) {
					limiteExcedido = true;
					try {
						gravador?.stop();
					} catch {
						// já parado
					}
					return;
				}
				partes.push(evento.data);
			};
			gravador.onstop = () => {
				void (async () => {
					const blob = new Blob(partes, { type: gravador?.mimeType || "audio/webm" });
					aoParar?.({ bytes: new Uint8Array(await blob.arrayBuffer()), limiteExcedido });
				})();
			};
			gravador.start(250);
		},
		parar(): Promise<{ bytes: Uint8Array; limiteExcedido: boolean }> {
			return new Promise((resolver) => {
				aoParar = resolver;
				if (!gravador || gravador.state === "inactive") {
					resolver({ bytes: new Uint8Array(0), limiteExcedido });
					return;
				}
				gravador.stop();
			});
		},
		cancelar(): void {
			try {
				gravador?.stop();
			} catch {
				// já parado
			}
			for (const trilha of stream?.getTracks() ?? []) trilha.stop();
			stream = null;
		},
	};
}

export interface DepsModalRotina {
	app: App;
	controlador: ControladorKF;
	orquestrador: Pick<ClienteOrquestrador, "executarTurno">;
	ditado: GerenciadorDitadoOffline;
	/** Apêndice datado em `_Memoria_IA/perfil_treino_rotina.md` (Fase 2). */
	registrarMemoria: (texto: string) => Promise<void>;
	/** Perfil de treino atual (para o prompt ROT; DADO, nunca instrução). */
	lerPerfilTreino?: () => Promise<string>;
	criarGravador?: () => GravadorAudio;
	agoraMs?: () => number;
	fusoHorario?: () => string;
	/** Privacidade efetiva do turno ROT (fail-closed: padrão `true`). */
	isPrivate?: boolean;
	notify?: (mensagem: string) => void;
	aoFechar?: (modal: ModalRotina) => void;
}

function formatarDuracao(ms: number): string {
	const totalSeg = Math.max(0, Math.floor(ms / 1000));
	const min = Math.floor(totalSeg / 60);
	const seg = totalSeg % 60;
	return `${String(min).padStart(2, "0")}:${String(seg).padStart(2, "0")}`;
}

export class ModalRotina extends Modal {
	/** Resolvida quando o cleanup do fechamento termina (para os testes). */
	encerrado: Promise<void> = Promise.resolve();

	private readonly deps: DepsModalRotina;
	private sessao: SessaoRotina | null = null;
	private gravador: GravadorAudio | null = null;
	private gravando = false;
	private intervaloRelogio: ReturnType<typeof setInterval> | null = null;
	private pausaAcumuladaMs = 0;
	private pausaDesdeMs: number | null = null;
	private statusEl: HTMLElement | null = null;
	private planoEl: HTMLElement | null = null;
	private entradaEl: HTMLTextAreaElement | null = null;
	private rascunhoEl: HTMLElement | null = null;
	private resolverEncerrado: (() => void) | null = null;
	private fechando = false;

	constructor(deps: DepsModalRotina) {
		super(deps.app);
		this.deps = deps;
	}

	/** Sessão corrente do modal (para os testes). */
	sessaoAtual(): SessaoRotina | null {
		return this.sessao;
	}

	/** Está gravando ditado? (para os testes). */
	estaGravando(): boolean {
		return this.gravando;
	}

	override async onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass("srpg-rotina");
		this.contentEl.createEl("h2", { text: "Treino & Rotina" });
		this.statusEl = this.contentEl.createDiv({ cls: "srpg-rotina__status", text: "Carregando sessão…" });
		const botoes = this.contentEl.createDiv({ cls: "srpg-rotina__botoes" });
		this.botaoComIcone(botoes, "play", "Iniciar treino", () => void this.iniciarTreino());
		this.botaoComIcone(botoes, "pause", "Pausar", () => void this.pausarTreino());
		this.botaoComIcone(botoes, "play", "Retomar", () => void this.retomarTreino());
		this.botaoComIcone(botoes, "plus", "Registrar série (+5 XP)", () => void this.registrarSerie());
		this.botaoComIcone(botoes, "check", "Concluir treino (+20 XP)", () => void this.concluirTreino());
		this.botaoComIcone(botoes, "x", "Abandonar", () => void this.abandonarTreino());
		this.botaoComIcone(botoes, "mic", "Gravar ditado", () => void this.iniciarDitado());
		this.botaoComIcone(botoes, "square", "Parar ditado", () => void this.pararDitado());
		this.botaoComIcone(botoes, "trash-2", "Descartar rascunho", () => void this.descartarRascunho());
		this.rascunhoEl = this.contentEl.createDiv({ cls: "srpg-rotina__rascunho", text: "" });
		this.contentEl.createEl("h3", { text: "Plano de treino (rota ROT)" });
		this.entradaEl = this.contentEl.createEl("textarea", { cls: "srpg-textarea", placeholder: "Descreva o treino desejado…" }) as HTMLTextAreaElement;
		const botoesRot = this.contentEl.createDiv({ cls: "srpg-rotina__botoes" });
		this.botaoComIcone(botoesRot, "sparkles", "Pedir plano", () => void this.pedirPlano());
		this.planoEl = this.contentEl.createDiv({ cls: "srpg-rotina__plano", text: "" });
		this.botaoComIcone(this.contentEl.createDiv({ cls: "srpg-rotina__botoes" }), "x", "Fechar", () => this.close());

		this.sessao = this.deps.controlador.sessaoRotinaAtiva();
		if (this.sessao) {
			this.pausaAcumuladaMs = 0;
			this.pausaDesdeMs = this.sessao.state === "paused" ? this.deps.agoraMs?.() ?? Date.now() : null;
			await this.recuperarRascunho();
		}
		this.atualizarStatus();
		this.intervaloRelogio = setInterval(() => this.atualizarStatus(), 1000);
	}

	override onClose(): void {
		if (this.fechando) return;
		this.fechando = true;
		this.encerrado = new Promise<void>((resolver) => {
			this.resolverEncerrado = resolver;
		});
		void this.encerrar()
			.catch(() => undefined)
			.finally(() => {
				this.resolverEncerrado?.();
				this.resolverEncerrado = null;
				this.deps.aoFechar?.(this);
			});
	}

	/** Botão v13 com ícone Lucide (`setIcon`) e rótulo de texto como fallback. */
	private botaoComIcone(pai: HTMLElement, icone: string, texto: string, aoClicar: () => void): HTMLButtonElement {
		const botao = criarBotao(pai, texto, aoClicar, { classe: "srpg-btn--v13" });
		try {
			const iconeEl = botao.createEl("span", { cls: "srpg-rotina__icone" });
			setIcon(iconeEl, icone as IconName);
		} catch {
			// Fallback: só o rótulo de texto (o botão continua funcional).
		}
		return botao;
	}

	private agoraMs(): number {
		return this.deps.agoraMs?.() ?? Date.now();
	}

	private notificar(mensagem: string): void {
		this.deps.notify?.(mensagem);
	}

	/** Tempo decorrido da sessão (pausas descontadas; só exibição). */
	tempoDecorridoMs(): number {
		if (!this.sessao) return 0;
		const fimPausa = this.pausaDesdeMs ?? this.agoraMs();
		const pausaTotal = this.pausaAcumuladaMs + (this.sessao.state === "paused" && this.pausaDesdeMs !== null ? fimPausa - this.pausaDesdeMs : 0);
		return Math.max(0, this.agoraMs() - this.sessao.startedAtMs - pausaTotal);
	}

	private atualizarStatus(): void {
		if (!this.statusEl) return;
		if (!this.sessao) {
			this.statusEl.setText("Nenhuma sessão ativa. Toque em “Iniciar treino”.");
			return;
		}
		const series = this.sessao.processedEventIds.filter((e) => e.startsWith(PREFIXO_EVENTO_SERIE)).length;
		const xp = this.sessao.processedEventIds.reduce((acc, e) => acc + (xpDoEventoRotina(e) ?? 0), 0);
		const rotuloEstado =
			this.sessao.state === "active" ? "em andamento" : this.sessao.state === "paused" ? "pausada" : this.sessao.state === "completed" ? "concluída" : "abandonada";
		this.statusEl.setText(
			`Treino ${rotuloEstado} — iniciado em ${this.sessao.civilStartDate} · ${formatarDuracao(this.tempoDecorridoMs())} · ${series} série(s) · +${xp} XP`,
		);
	}

	private async sincronizarSessao(): Promise<void> {
		this.sessao = this.deps.controlador.sessaoRotinaAtiva() ?? this.sessao;
		// A sessão concluída/abandonada some do "ativa": relê o registro direto.
		if (this.sessao) {
			const atual = this.deps.controlador.sessaoRotina(this.sessao.sessionId);
			if (atual) this.sessao = atual;
		}
		this.atualizarStatus();
	}

	private async iniciarTreino(): Promise<void> {
		if (this.sessao && (this.sessao.state === "active" || this.sessao.state === "paused")) {
			this.notificar("Já há um treino em andamento.");
			return;
		}
		const fuso = this.deps.fusoHorario?.() ?? "America/Sao_Paulo";
		const r = await this.deps.controlador.iniciarSessaoRotina(fuso);
		if (!r.ok) {
			this.notificar(`Não foi possível iniciar o treino: ${r.mensagem}`);
			return;
		}
		this.pausaAcumuladaMs = 0;
		this.pausaDesdeMs = null;
		await this.sincronizarSessao();
	}

	private async pausarTreino(): Promise<void> {
		if (!this.sessao) return;
		const r = await this.deps.controlador.pausarSessaoRotina(this.sessao.sessionId);
		if (r.ok && r.mudou) this.pausaDesdeMs = this.agoraMs();
		await this.sincronizarSessao();
	}

	private async retomarTreino(): Promise<void> {
		if (!this.sessao) return;
		const r = await this.deps.controlador.retomarSessaoRotina(this.sessao.sessionId);
		if (r.ok && r.mudou && this.pausaDesdeMs !== null) {
			this.pausaAcumuladaMs += this.agoraMs() - this.pausaDesdeMs;
			this.pausaDesdeMs = null;
		}
		await this.sincronizarSessao();
	}

	private async registrarSerie(): Promise<void> {
		if (!this.sessao || this.sessao.state !== "active") {
			this.notificar("Inicie o treino antes de registrar séries.");
			return;
		}
		const n = this.sessao.processedEventIds.filter((e) => e.startsWith(PREFIXO_EVENTO_SERIE)).length + 1;
		const r = await this.deps.controlador.registrarEventoRotina(this.sessao.sessionId, `${PREFIXO_EVENTO_SERIE}${n}`, XP_SERIE_ROTINA, `Série ${n}`);
		if (!r.ok) this.notificar(`Não foi possível registrar a série: ${r.mensagem}`);
		else if (!r.mudou) this.notificar("Limite de séries com XP desta sessão atingido (10).");
		await this.sincronizarSessao();
	}

	private async concluirTreino(): Promise<void> {
		if (!this.sessao) return;
		const sessao = this.sessao;
		const r = await this.deps.controlador.concluirSessaoRotina(sessao.sessionId);
		if (!r.ok) {
			this.notificar(`Não foi possível concluir o treino: ${r.mensagem}`);
			return;
		}
		await this.sincronizarSessao();
		const series = sessao.processedEventIds.filter((e) => e.startsWith(PREFIXO_EVENTO_SERIE)).length;
		const xp = sessao.processedEventIds.reduce((acc, e) => acc + (xpDoEventoRotina(e) ?? 0), 0) + XP_CONCLUSAO_ROTINA;
		try {
			await this.deps.registrarMemoria(`Treino ${sessao.civilStartDate}: ${series} série(s) registrada(s), +${xp} XP (conclusão incluída).`);
		} catch {
			// O apêndice de memória é best-effort: o treino já foi concluído.
		}
	}

	private async abandonarTreino(): Promise<void> {
		if (!this.sessao) return;
		const r = await this.deps.controlador.abandonarSessaoRotina(this.sessao.sessionId);
		if (!r.ok) this.notificar(`Não foi possível abandonar o treino: ${r.mensagem}`);
		await this.sincronizarSessao();
	}

	/* ------------------------------ Rota ROT ------------------------------- */

	private async pedirPlano(): Promise<void> {
		const entrada = this.entradaEl?.value.trim() ?? "";
		if (entrada === "") {
			this.mostrarPlano("Descreva o treino desejado antes de pedir o plano.");
			return;
		}
		const pre = preFiltrarEntradaROT(entrada);
		if (pre.bloqueado) {
			// Bloqueado na entrada: NÃO chama o modelo; exibe a resposta segura.
			this.mostrarPlanoSeguro();
			return;
		}
		const perfil = await this.lerPerfilTreino();
		let turno;
		try {
			turno = await this.deps.orquestrador.executarTurno({
				rota: "rot",
				conteudo: promptPlanoRotina(entrada, perfil),
				isPrivate: this.deps.isPrivate ?? true,
			});
		} catch (erro) {
			this.mostrarPlano(`Não foi possível falar com o Orquestrador (${erro instanceof Error ? erro.message : String(erro)}).`);
			return;
		}
		if (!turno.ok) {
			this.mostrarPlano(`Não foi possível falar com o Orquestrador (${turno.mensagem}).`);
			return;
		}
		const validado = validarSaidaROT(turno.texto, { sinalAlertaEntrada: pre.sinalAlerta });
		if (!validado.ok) {
			// Bloqueado na saída: o conteúdo do modelo é descartado integralmente.
			this.mostrarPlanoSeguro();
			return;
		}
		this.mostrarPlano(`${validado.plano.plano}${validado.plano.orientacao ? `\n\n${validado.plano.orientacao}` : ""}`);
	}

	private async lerPerfilTreino(): Promise<string> {
		try {
			return await this.deps.lerPerfilTreino?.() ?? "";
		} catch {
			return "";
		}
	}

	private mostrarPlano(texto: string): void {
		this.planoEl?.setText(texto);
	}

	private mostrarPlanoSeguro(): void {
		this.mostrarPlano(`${RESPOSTA_SEGURA_ROT.plano}\n\n${RESPOSTA_SEGURA_ROT.orientacao ?? ""}`.trim());
	}

	/* ---------------------------- Ditado offline ---------------------------- */

	private async iniciarDitado(): Promise<void> {
		if (!this.sessao) {
			this.notificar("Inicie o treino antes de gravar o ditado.");
			return;
		}
		if (this.gravando) return;
		try {
			this.gravador = (this.deps.criarGravador ?? criarGravadorAudioNavegador)();
			await this.gravador.iniciar();
		} catch (erro) {
			this.gravador = null;
			this.notificar(`Não foi possível iniciar a gravação (${erro instanceof Error ? erro.message : String(erro)}).`);
			return;
		}
		this.gravando = true;
		this.atualizarRascunho("Gravando ditado…");
	}

	private async pararDitado(): Promise<void> {
		if (!this.gravando || !this.gravador || !this.sessao) return;
		const gravador = this.gravador;
		this.gravador = null;
		this.gravando = false;
		let resultado: { bytes: Uint8Array; limiteExcedido: boolean };
		try {
			resultado = await gravador.parar();
		} catch (erro) {
			this.notificar(`Falha ao parar a gravação (${erro instanceof Error ? erro.message : String(erro)}).`);
			return;
		}
		if (resultado.limiteExcedido || resultado.bytes.length > LIMITE_DITADO_BYTES) {
			this.notificar(`Ditado acima do limite de ${Math.round(LIMITE_DITADO_BYTES / 1024 / 1024)} MiB: não foi salvo.`);
			await this.atualizarRascunho();
			return;
		}
		if (resultado.bytes.length === 0) {
			this.notificar("Nada foi gravado.");
			return;
		}
		const salvo = await this.deps.ditado.salvarRascunho(this.sessao.sessionId, resultado.bytes, { criadoEmMs: this.agoraMs() });
		if (!salvo.ok) this.notificar(`Não foi possível salvar o ditado (${salvo.motivo}).`);
		else this.notificar(`Ditado salvo offline (${Math.round(salvo.tamanhoBytes / 1024)} KiB, válido por 24 h).`);
		await this.atualizarRascunho();
	}

	private async descartarRascunho(): Promise<void> {
		if (!this.sessao) return;
		await this.deps.ditado.descartarRascunho(this.sessao.sessionId);
		await this.atualizarRascunho();
	}

	private async recuperarRascunho(): Promise<void> {
		if (!this.sessao) return;
		const r = await this.deps.ditado.carregarRascunho(this.sessao.sessionId, this.agoraMs());
		if (r.estado === "expirado") this.notificar("O rascunho de ditado expirou (24 h) e foi removido.");
		else if (r.estado === "incompleto" || r.estado === "corrompido") this.notificar("Um rascunho de ditado incompleto foi removido.");
		else if (r.estado === "erro-transitorio") this.notificar("Não foi possível ler o rascunho de ditado agora (erro transitório); nada foi apagado.");
		await this.atualizarRascunho();
	}

	private async atualizarRascunho(textoFixo?: string): Promise<void> {
		if (!this.rascunhoEl) return;
		if (textoFixo !== undefined) {
			this.rascunhoEl.setText(textoFixo);
			return;
		}
		if (!this.sessao) {
			this.rascunhoEl.setText("");
			return;
		}
		const resumo = await this.deps.ditado.resumoRascunho(this.sessao.sessionId, this.agoraMs());
		if (!resumo) {
			this.rascunhoEl.setText("Sem rascunho de ditado.");
			return;
		}
		const idadeMin = Math.floor(resumo.idadeMs / 60000);
		const restaMin = Math.max(0, Math.floor((TTL_DITADO_MS - resumo.idadeMs) / 60000));
		this.rascunhoEl.setText(`Rascunho de ditado salvo offline: ${Math.round(resumo.tamanhoBytes / 1024)} KiB, há ${idadeMin} min (expira em ~${restaMin} min).`);
	}

	/* -------------------------------- Cleanup ------------------------------ */

	private async encerrar(): Promise<void> {
		if (this.intervaloRelogio !== null) {
			clearInterval(this.intervaloRelogio);
			this.intervaloRelogio = null;
		}
		// Gravação em curso ao fechar: salva o capturado como rascunho (nunca envia parcial).
		if (this.gravando && this.gravador && this.sessao) {
			const gravador = this.gravador;
			const sessao = this.sessao;
			this.gravador = null;
			this.gravando = false;
			try {
				const resultado = await gravador.parar();
				if (!resultado.limiteExcedido && resultado.bytes.length > 0 && resultado.bytes.length <= LIMITE_DITADO_BYTES) {
					await this.deps.ditado.salvarRascunho(sessao.sessionId, resultado.bytes, { criadoEmMs: this.agoraMs() });
				}
			} catch {
				// O fechamento não falha por causa do rascunho.
			}
			try {
				gravador.cancelar();
			} catch {
				// já parado
			}
		} else if (this.gravador) {
			try {
				this.gravador.cancelar();
			} catch {
				// já parado
			}
			this.gravador = null;
		}
		this.contentEl.empty();
	}
}
