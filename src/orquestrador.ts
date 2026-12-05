/**
 * Cliente do Orquestrador Termux (v1.3.0, Fase 2 — PROMPT v55, Seção 2).
 * Módulo próprio (fora de `ai.ts`) para preservar o invariante da Fase 0 de
 * ponto ÚNICO de envio HTTP em `ai.ts` (cascata legada): este cliente fala
 * com o backend local (`/v1/chat`, `/v1/call/turn`, `/v1/audio/speak`,
 * `/v1/status`, `/v1/cancel`) e só recorre aos provedores legados via
 * `montarRequisicaoChat` no fallback-ts guardado.
 */

import { comTimeout, montarRequisicaoChat, TimeoutIA } from "./ai";
import { extrairConteudo } from "./ai-diagnostico";
import { ehProvedorLocal, provedorConfigurado } from "./ai-endpoint";
import { fallbackTsAutorizado, resolverIsPrivate, validarConteudoMultimodal, validarCorpoHttp, validarEnvelopeStatus } from "./contract-validator";
import type { MensagemChat } from "./ai-prompts";
import type {
	ConteudoMultimodal,
	ConfigOrquestrador,
	DadosPlugin,
	ExecutionPathCategoria,
	HttpClient,
	HttpResponse,
	ParteConteudo,
	RotaOrquestrador,
	TaskStatusEnvelope,
} from "./types";

/* v1.3.0 — Fase 2: Cliente do Orquestrador (PROMPT v55, Seção 2)              */
/* ========================================================================== */

/**
 * Cancelamento de rede no cliente do Orquestrador — três classes distintas, sem
 * confundir uma com a outra (o `requestUrl()` do Obsidian não possui `AbortSignal`
 * nativo, então nenhuma delas interrompe um socket já aberto):
 *
 * - **Confirmado (backend):** `POST /v1/cancel` aceito (202) e o polling de status
 *   observou a tarefa em estado terminal `cancelled`. É a única prova de que o
 *   trabalho parou no backend; o estado terminal do backend é a fonte de verdade.
 * - **Cooperativo sinalizado:** `POST /v1/cancel` enviado (ou a espera expirou) e o
 *   cliente aguarda o terminal por até `POLLING_CANCELAMENTO_VISUAL_MS` mantendo o
 *   polling; se o terminal não chegar, o resultado carrega `cancelamentoPendente:
 *   true` — o backend pode ainda estar executando a tarefa.
 * - **Descarte por timeout / `requestEpoch`:** a espera do cliente expirou ou um
 *   novo turno começou (`requestEpoch` avançou); a resposta que chegar depois é
 *   ignorada pelo cliente, MAS a requisição de rede já aberta continua no backend
 *   até terminar ou ser cancelada — `Promise.race()` NUNCA é prova de cancelamento
 *   de rede. É por isso que o cliente sempre dispara `POST /v1/cancel` ao expirar
 *   a espera ou ao trocar de turno.
 *
 * `comTimeout()` (acima) só limita a ESPERA — nunca foi, e nunca será, cancelamento.
 */

/** Espera máxima do cliente por uma resposta do Orquestrador (rota de nuvem). */
export const ESPERA_NUVEM_MS = 35_000;
/** Espera máxima do cliente por uma resposta do Orquestrador (rota local). */
export const ESPERA_LOCAL_MS = 120_000;
/** Orçamento total de um turno de fallback-ts: 30 s contados do disparo. */
export const ORCAMENTO_TURNO_MS = 30_000;
/** Teto atômico de chamadas externas (provedores legados) por turno de fallback-ts. */
export const MAX_CHAMADAS_EXTERNAS_TURNO = 2;
/** Espera máxima de cada chamada externa individual dentro do fallback-ts. */
export const ESPERA_CHAMADA_EXTERNA_MS = 9_000;
/** Intervalo do polling paralelo de `GET /v1/status?taskId=<uuid>`. */
export const INTERVALO_POLLING_STATUS_MS = 2_000;
/** Teto do polling visual após `cancel_requested` / cancelamento enviado. */
export const POLLING_CANCELAMENTO_VISUAL_MS = 15_000;
/** Cabeçalho que carrega as chaves dos provedores legados (só em modo público). */
export const CABECALHO_CHAVES_PROVEDORES = "X-Provider-Keys";

/** Gera um UUID v4 (RFC 4122) com `crypto.getRandomValues` (fallback `Math.random`). */
export function gerarUuidV4(gerarBytes?: (n: number) => Uint8Array): string {
	const bytes =
		gerarBytes ??
		((n: number): Uint8Array => {
			const arr = new Uint8Array(n);
			const cripto = (globalThis as unknown as { crypto?: { getRandomValues(arr: Uint8Array): Uint8Array } }).crypto;
			if (cripto?.getRandomValues) return cripto.getRandomValues(arr);
			for (let i = 0; i < n; i++) arr[i] = Math.floor(Math.random() * 256);
			return arr;
		});
	const b = bytes(16);
	b[6] = (b[6] & 0x0f) | 0x40; // versão 4
	b[8] = (b[8] & 0x3f) | 0x80; // variante RFC 4122
	const hex = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Limite de espera do cliente para uma rota do Orquestrador: 35 s em nuvem
 * (`isPrivate === false`) e 120 s em local (`isPrivate !== false` ou modo
 * `local`). `rota` é reservada para limites por rota no futuro; hoje o limite
 * depende só de `isPrivate`/`orchestratorMode`.
 */
export function limiteEsperaCliente(
	isPrivate: unknown,
	orchestratorMode: string,
	_rota: RotaOrquestrador,
	sobrescrever?: { esperaNuvemMs?: number; esperaLocalMs?: number },
): number {
	const privado = resolverIsPrivate(isPrivate);
	const nuvem = !privado && orchestratorMode !== "local";
	const limite = nuvem ? (sobrescrever?.esperaNuvemMs ?? ESPERA_NUVEM_MS) : (sobrescrever?.esperaLocalMs ?? ESPERA_LOCAL_MS);
	return limite;
}

/** Caminho HTTP de cada rota rastreada do Orquestrador. */
export function caminhoRotaOrquestrador(rota: RotaOrquestrador): string {
	switch (rota) {
		case "chat":
			return "/v1/chat";
		case "call_turn":
			return "/v1/call/turn";
		case "doc_parse":
			return "/v1/doc/parse";
		case "transcribe":
			return "/v1/audio/transcribe";
		case "speak":
			return "/v1/audio/speak";
		case "chem_3d":
			return "/v1/chem/3d";
		case "rot":
			// Rota ROT (Treino & Rotina, Fase 4): o backend NÃO tem endpoint
			// dedicado `/v1/rot` — a rota reutiliza `/v1/chat` e o roteador
			// do backend classifica o conteúdo de treino/rotina (coordenador
			// local). O prompt ROT + o guardrail vivem no plugin.
			return "/v1/chat";
	}
}

/**
 * Monta os cabeçalhos de uma chamada ao Orquestrador. `X-Provider-Keys` só é
 * incluído quando a chamada é pública (`isPrivate === false`) E o modo não é
 * `local`; em qualquer outro caso as chaves são omitidas (fail-closed).
 */
export function montarCabecalhosOrquestrador(opcoes: {
	taskId: string;
	token?: string;
	isPrivate?: unknown;
	orchestratorMode?: string;
	chavesProvedores?: string;
}): Record<string, string> {
	const cabecalhos: Record<string, string> = { "X-Request-ID": opcoes.taskId };
	if (opcoes.token) cabecalhos["Authorization"] = `Bearer ${opcoes.token}`;
	if (opcoes.chavesProvedores !== undefined && opcoes.chavesProvedores !== "") {
		const permitido = resolverIsPrivate(opcoes.isPrivate) === false && opcoes.orchestratorMode !== "local";
		if (permitido) cabecalhos[CABECALHO_CHAVES_PROVEDORES] = opcoes.chavesProvedores;
	}
	return cabecalhos;
}

/** Extrai o envelope de tarefa (`task`) de uma resposta JSON do backend. */
export function extrairEnvelopeStatus(json: unknown): TaskStatusEnvelope | null {
	if (typeof json !== "object" || json === null) return null;
	const tarefa = (json as Record<string, unknown>)["task"];
	if (typeof tarefa !== "object" || tarefa === null) return null;
	const env = tarefa as TaskStatusEnvelope;
	if (typeof env.taskId !== "string" || typeof env.state !== "string") return null;
	return env;
}

/** Extrai texto + `executionPath` da resposta DIRETA de `/v1/chat` (200/503). */
export function extrairTextoRespostaChat(json: unknown): { texto: string; executionPath: string; state: string } | null {
	if (typeof json !== "object" || json === null) return null;
	const obj = json as Record<string, unknown>;
	const state = typeof obj["state"] === "string" ? (obj["state"] as string) : "";
	const executionPath = typeof obj["executionPath"] === "string" ? (obj["executionPath"] as string) : "";
	const resultado = obj["result"];
	if (typeof resultado === "object" && resultado !== null) {
		const payload = (resultado as Record<string, unknown>)["payload"];
		if (typeof payload === "object" && payload !== null) {
			const texto = (payload as Record<string, unknown>)["texto"];
			if (typeof texto === "string") {
				const ep = (payload as Record<string, unknown>)["executionPath"];
				return { texto, executionPath: typeof ep === "string" ? ep : executionPath, state };
			}
		}
	}
	return null;
}

export type MotivoFalhaTurno =
	| "backend-indisponivel"
	| "timeout"
	| "cancelado"
	| "erro-backend"
	| "privacidade"
	| "conteudo-invalido"
	| "fallback-falhou";

export type ResultadoTurno =
	| { ok: true; texto: string; executionPath: string; taskId: string; via: "orquestrador" | "fallback-ts" }
	| {
			ok: false;
			motivo: MotivoFalhaTurno;
			mensagem: string;
			taskId?: string;
			/** O cancelamento foi enviado mas o estado terminal não foi confirmado. */
			cancelamentoPendente?: boolean;
	  };

export interface DepsOrquestrador {
	estado: () => DadosPlugin;
	http: HttpClient;
	/** Agenda polling paralelo sem duplicar inferência (`plugin.registerInterval`). */
	agendarIntervalo: (fn: () => void | Promise<void>, ms: number) => () => void;
	/** Gera o `taskId` do turno (UUID). */
	gerarId: () => string;
	/** Relógio em ms (injetável nos testes). */
	agoraMs: () => number;
	/** Pausa controlável (injetável nos testes; padrão `esperar`). */
	dormir: (ms: number) => Promise<void>;
}

/** Estado mutável de um turno em andamento (orçamento + teto de chamadas externas). */
interface TurnoEmAndamento {
	taskId: string;
	inicioMs: number;
	deadlineMs: number;
	chamadasExternas: number;
}

/**
 * Cliente do Orquestrador Termux (`src/ai.ts`, Fase 2): requisições rastreadas
 * (`taskId` + polling paralelo de `GET /v1/status`), espera com limite por
 * rota/modo, cancelamento cooperativo e fallback-ts estritamente guardado
 * (auto + público + backend inacessível, teto de 2 chamadas externas, orçamento
 * de 30 s). O token do Termux vive SÓ em memória nesta sessão (nunca em
 * `data.json`); `definirTokenTermux()` é chamado pela aba de configurações.
 */
export class ClienteOrquestrador {
	/** Época do turno corrente: avançar descarta qualquer resposta tardia. */
	requestEpoch = 0;
	private tokenTermux: string | null = null;
	/** Modo Offline forçado (chamada offline): impõe `orchestratorMode: "local"`. */
	private offlineForcado = false;

	constructor(private readonly deps: DepsOrquestrador) {}

	/** Token do Termux desta sessão (memória; nunca persistido). */
	definirTokenTermux(token: string | null): void {
		this.tokenTermux = token && token.length > 0 ? token : null;
	}

	/** `taskId` do turno em andamento (`null` fora de um turno). */
	taskIdCorrente: string | null = null;

	/** Cabeçalhos de uma chamada ao Orquestrador (inclui o token da sessão). */
	cabecalhosPara(taskId: string, isPrivate?: unknown): Record<string, string> {
		return montarCabecalhosOrquestrador({
			taskId,
			token: this.tokenTermux ?? undefined,
			isPrivate,
			orchestratorMode: this.modoEfetivo(),
		});
	}

	/** Ativa/desativa o Modo Offline (força `isPrivate: true` + modo `local`). */
	definirOfflineForcado(ativo: boolean): void {
		this.offlineForcado = ativo;
	}

	/** Modo efetivo do turno (Offline força `local`). */
	modoEfetivo(): string {
		return this.offlineForcado ? "local" : this.deps.estado().orquestrador.orchestratorMode;
	}

	/** Avança a época e descarta o turno corrente (sem rede: só invalida respostas tardias). */
	cancelarTurnoCorrente(): void {
		this.requestEpoch++;
	}

	/** Dispara `POST /v1/cancel` para a tarefa e avança a época (descarte por época). */
	async cancelarTarefa(taskId: string, isPrivate?: unknown): Promise<void> {
		this.requestEpoch++;
		await this.enviarCancelamento(taskId, isPrivate);
	}

	/** Executa um turno de chat ou de chamada no Orquestrador (com fallback-ts guardado). */
	async executarTurno(op: {
		rota: "chat" | "call_turn" | "rot";
		conteudo: ConteudoMultimodal;
		isPrivate?: unknown;
		categoria?: ExecutionPathCategoria;
		esperaNuvemMs?: number;
		esperaLocalMs?: number;
		pollingVisualMs?: number;
	}): Promise<ResultadoTurno> {
		const conteudoValido = validarConteudoMultimodal(op.conteudo);
		if (!conteudoValido.ok) {
			return { ok: false, motivo: "conteudo-invalido", mensagem: conteudoValido.erro };
		}
		const config = this.deps.estado().orquestrador;
		const isPrivate = resolverIsPrivate(op.isPrivate);
		const epoch = this.requestEpoch;
		const taskId = this.deps.gerarId();
		this.taskIdCorrente = taskId;
		try {
			return await this.executarTurnoInterno(op, config, isPrivate, epoch, taskId);
		} finally {
			if (this.taskIdCorrente === taskId) this.taskIdCorrente = null;
		}
	}

	private async executarTurnoInterno(
		op: {
			rota: "chat" | "call_turn" | "rot";
			conteudo: ConteudoMultimodal;
			isPrivate?: unknown;
			categoria?: ExecutionPathCategoria;
			esperaNuvemMs?: number;
			esperaLocalMs?: number;
			pollingVisualMs?: number;
		},
		config: ConfigOrquestrador,
		isPrivate: boolean,
		epoch: number,
		taskId: string,
	): Promise<ResultadoTurno> {
		const inicioMs = this.deps.agoraMs();
		const turno: TurnoEmAndamento = { taskId, inicioMs, deadlineMs: inicioMs + ORCAMENTO_TURNO_MS, chamadasExternas: 0 };
		const modo = this.modoEfetivo();
		const limite = limiteEsperaCliente(isPrivate, modo, op.rota, {
			esperaNuvemMs: op.esperaNuvemMs,
			esperaLocalMs: op.esperaLocalMs,
		});
		const corpo: Record<string, unknown> = {
			taskId,
			isPrivate,
			orchestratorMode: modo,
			enableCloudPlanner: config.enableCloudPlanner,
			conteudo: op.conteudo,
		};
		if (op.rota === "call_turn") corpo["etapas"] = ["transcribe", "chat", "speak"];
		const corpoValido = validarCorpoHttp(new TextEncoder().encode(JSON.stringify(corpo)).length);
		if (!corpoValido.ok) {
			return { ok: false, motivo: "conteudo-invalido", mensagem: corpoValido.erro, taskId };
		}
		const resultado = await this.executarRastreada({
			rota: op.rota,
			corpo,
			isPrivate,
			limiteMs: limite,
			pollingVisualMs: op.pollingVisualMs ?? POLLING_CANCELAMENTO_VISUAL_MS,
			taskId,
			epoch,
		});
		if (resultado.ok) {
			return {
				ok: true,
				texto: resultado.texto,
				executionPath: resultado.executionPath,
				taskId,
				via: "orquestrador",
			};
		}
		if (resultado.motivo === "backend-indisponivel" && fallbackTsAutorizado(isPrivate, modo, false)) {
			return this.executarFallbackTs(op.conteudo, turno, epoch, op.categoria ?? "GER");
		}
		if (resultado.motivo === "backend-indisponivel" && modo === "local") {
			return {
				ok: false,
				motivo: "backend-indisponivel",
				mensagem: "Backend local inacessível e o modo é Local: sem fallback para nuvem (falha explícita).",
				taskId,
			};
		}
		return { ...resultado, taskId };
	}

	/**
	 * "Ouvir Explicação": `POST /v1/audio/speak`. Sem cliente TTS injetado o
	 * backend responde 503 com `ttsFallback: true` — é esse sinal que o chamador
	 * usa para cair em `window.speechSynthesis` (nunca um cliente TTS injetado
	 * aqui). Retorna o áudio Base64 quando disponível.
	 */
	async falar(
		texto: string,
		isPrivate?: unknown,
	): Promise<{ ok: true; audioBase64: string } | { ok: false; ttsFallback: boolean; motivo: string }> {
		const config = this.deps.estado().orquestrador;
		const privado = resolverIsPrivate(isPrivate);
		const taskId = this.deps.gerarId();
		const cabecalhos = montarCabecalhosOrquestrador({
			taskId,
			token: this.tokenTermux ?? undefined,
			isPrivate: privado,
			orchestratorMode: this.modoEfetivo(),
		});
		let resposta: HttpResponse;
		try {
			resposta = await this.deps.http.requestUrl({
				url: `${config.url.replace(/\/$/, "")}/v1/audio/speak`,
				method: "POST",
				headers: cabecalhos,
				body: JSON.stringify({ texto, taskId, isPrivate: privado }),
				contentType: "application/json",
				throw: false,
			});
		} catch {
			return { ok: false, ttsFallback: true, motivo: "Backend de fala inacessível; usando fala local." };
		}
		let json: unknown = null;
		try {
			json = JSON.parse(resposta.text);
		} catch {
			json = null;
		}
		if (resposta.status === 200 && typeof json === "object" && json !== null) {
			const audio = (json as Record<string, unknown>)["audio_base64"];
			if (typeof audio === "string" && audio.length > 0) return { ok: true, audioBase64: audio };
		}
		const ttsFallback =
			typeof json === "object" && json !== null && (json as Record<string, unknown>)["ttsFallback"] === true;
		return {
			ok: false,
			ttsFallback: ttsFallback || resposta.status === 503,
			motivo: "Síntese indisponível no backend; usando fala local.",
		};
	}

	/* ------------------------- requisição rastreada ------------------------ */

	private async executarRastreada(op: {
		rota: RotaOrquestrador;
		corpo: Record<string, unknown>;
		isPrivate: boolean;
		limiteMs: number;
		pollingVisualMs: number;
		taskId: string;
		epoch: number;
	}): Promise<{ ok: true; texto: string; executionPath: string } | { ok: false; motivo: MotivoFalhaTurno; mensagem: string; cancelamentoPendente?: boolean }> {
		const config = this.deps.estado().orquestrador;
		const urlBase = config.url.replace(/\/$/, "");
		const { taskId, epoch } = op;
		const inicioMs = this.deps.agoraMs();
		let terminal: TaskStatusEnvelope | null = null;
		let resolverTerminal!: (env: TaskStatusEnvelope) => void;
		const terminalPromessa = new Promise<TaskStatusEnvelope>((res) => {
			resolverTerminal = res;
		});
		void terminalPromessa.then((env) => {
			terminal = env;
		});
		let cancelEnviadoEmMs: number | null = null;
		let pararPolling: (() => void) | null = null;

		const consultarStatus = async (): Promise<void> => {
			if (terminal !== null || this.requestEpoch !== epoch) return;
			if (cancelEnviadoEmMs !== null && this.deps.agoraMs() - cancelEnviadoEmMs > op.pollingVisualMs) {
				pararPolling?.();
				return;
			}
			let resposta: HttpResponse;
			try {
				resposta = await this.deps.http.requestUrl({
					url: `${urlBase}/v1/status?taskId=${encodeURIComponent(taskId)}`,
					method: "GET",
					headers: montarCabecalhosOrquestrador({
						taskId,
						token: this.tokenTermux ?? undefined,
						isPrivate: op.isPrivate,
						orchestratorMode: this.modoEfetivo(),
					}),
					throw: false,
				});
			} catch {
				return; // falha de rede no polling: a requisição principal continua
			}
			if (terminal !== null || this.requestEpoch !== epoch) return;
			if (resposta.status === 404) return; // TASK_NOT_FOUND_OR_EXPIRED: aguarda a principal
			let json: unknown;
			try {
				json = JSON.parse(resposta.text);
			} catch {
				return;
			}
			const env = extrairEnvelopeStatus(json);
			if (env === null || !validarEnvelopeStatus(env).ok) return;
			if (env.state === "completed" || env.state === "cancelled" || env.state === "failed") {
				resolverTerminal(env);
			}
			// `cancel_requested` é não-terminal: o polling continua até o teto visual.
		};

		// Dispara a requisição principal e inicia o polling EM PARALELO (sem duplicar inferência).
		const reqPrincipal = this.deps.http.requestUrl({
			url: `${urlBase}${caminhoRotaOrquestrador(op.rota)}`,
			method: "POST",
			headers: montarCabecalhosOrquestrador({
				taskId,
				token: this.tokenTermux ?? undefined,
				isPrivate: op.isPrivate,
				orchestratorMode: this.modoEfetivo(),
			}),
			body: JSON.stringify(op.corpo),
			contentType: "application/json",
			throw: false,
		});
		void reqPrincipal.catch(() => undefined); // evita rejeição não tratada enquanto o polling roda
		pararPolling = this.deps.agendarIntervalo(() => void consultarStatus(), INTERVALO_POLLING_STATUS_MS);

		// Espera a principal OU o terminal observado pelo polling (o que chegar
		// primeiro vence); a espera expira no limite do cliente. Nenhum dos três
		// cancela o socket da principal: a resposta tardia é descartada por época.
		type Desfecho =
			| { tipo: "principal"; resposta: HttpResponse }
			| { tipo: "terminal"; env: TaskStatusEnvelope }
			| { tipo: "timeout" }
			| { tipo: "erro"; erro: unknown };
		let desfecho: Desfecho;
		try {
			desfecho = await Promise.race([
				comTimeout(reqPrincipal, op.limiteMs).then((resposta) => ({ tipo: "principal" as const, resposta })),
				terminalPromessa.then((env) => ({ tipo: "terminal" as const, env })),
			]);
		} catch (erro) {
			desfecho = erro instanceof TimeoutIA ? { tipo: "timeout" } : { tipo: "erro", erro };
		}

		if (this.requestEpoch !== epoch) {
			pararPolling();
			return { ok: false, motivo: "cancelado", mensagem: "Turno descartado por troca de época (novo turno iniciado)." };
		}

		if (desfecho.tipo === "terminal") {
			pararPolling();
			return this.resultadoDeTerminal(desfecho.env);
		}

		if (desfecho.tipo === "timeout") {
			// Espera expirada: POST /v1/cancel + polling visual até o terminal ou o teto.
			cancelEnviadoEmMs = this.deps.agoraMs();
			await this.enviarCancelamento(taskId, op.isPrivate);
			const env = await Promise.race([
				terminalPromessa,
				this.deps.dormir(op.pollingVisualMs).then(() => null as TaskStatusEnvelope | null),
			]);
			pararPolling();
			if (env !== null) return this.resultadoDeTerminal(env);
			return {
				ok: false,
				motivo: "timeout",
				mensagem: "Tempo de espera esgotado; cancelamento enviado ao backend, mas o estado final não foi confirmado neste turno.",
				cancelamentoPendente: true,
			};
		}

		if (desfecho.tipo === "erro") {
			pararPolling();
			return {
				ok: false,
				motivo: "backend-indisponivel",
				mensagem: "Backend do Orquestrador inacessível (127.0.0.1:8000).",
			};
		}

		const resposta = desfecho.resposta;
		if (resposta.status === 502 || resposta.status === 503) {
			pararPolling();
			return {
				ok: false,
				motivo: "backend-indisponivel",
				mensagem: `Backend do Orquestrador respondeu ${resposta.status} (indisponível).`,
			};
		}
		if (resposta.status === 401 || resposta.status === 403) {
			pararPolling();
			return { ok: false, motivo: "erro-backend", mensagem: "Token do Termux inválido ou ausente (401/403)." };
		}
		if (resposta.status < 200 || resposta.status >= 300) {
			pararPolling();
			return { ok: false, motivo: "erro-backend", mensagem: `Backend respondeu ${resposta.status}.` };
		}
		let jsonDireto: unknown = null;
		try {
			jsonDireto = JSON.parse(resposta.text);
		} catch {
			jsonDireto = null;
		}
		const direto = extrairTextoRespostaChat(jsonDireto);
		if (direto !== null && direto.state === "completed") {
			pararPolling();
			return { ok: true, texto: direto.texto, executionPath: direto.executionPath };
		}
		if (direto !== null && direto.state === "failed") {
			pararPolling();
			return { ok: false, motivo: "erro-backend", mensagem: "Backend concluiu a tarefa como falha." };
		}
		// Resposta direta sem estado terminal: aguarda o terminal via polling pelo
		// restante da espera (limitado a 5 s), senão usa o texto direto, se houver.
		const decorrido = this.deps.agoraMs() - inicioMs;
		const restante = Math.max(0, Math.min(op.limiteMs - decorrido, 5_000));
		const env = await Promise.race([
			terminalPromessa,
			this.deps.dormir(restante).then(() => null as TaskStatusEnvelope | null),
		]);
		pararPolling();
		if (env !== null) return this.resultadoDeTerminal(env);
		if (direto !== null) return { ok: true, texto: direto.texto, executionPath: direto.executionPath };
		return { ok: false, motivo: "erro-backend", mensagem: "Backend respondeu sem texto nem estado terminal." };
	}

	private resultadoDeTerminal(
		env: TaskStatusEnvelope,
	): { ok: true; texto: string; executionPath: string } | { ok: false; motivo: MotivoFalhaTurno; mensagem: string } {
		if (env.state === "completed") {
			const texto = env.result?.payload?.texto;
			if (typeof texto === "string" && texto.length > 0) {
				return { ok: true, texto, executionPath: env.executionPath ?? "" };
			}
			// Tarefa privada: o envelope de status omite o texto; o texto veio na resposta direta.
			return { ok: false, motivo: "erro-backend", mensagem: "Tarefa concluída, mas o texto não veio no envelope de status (tarefa privada)." };
		}
		if (env.state === "cancelled") {
			return { ok: false, motivo: "cancelado", mensagem: "Tarefa cancelada no backend (estado terminal confirmado)." };
		}
		return { ok: false, motivo: "erro-backend", mensagem: `Backend concluiu a tarefa como falha (estado: ${env.state}).` };
	}

	/** `POST /v1/cancel` best-effort (falha de rede é ignorada: o descarte por época já protege o cliente). */
	private async enviarCancelamento(taskId: string, isPrivate?: unknown): Promise<void> {
		const config = this.deps.estado().orquestrador;
		try {
			await this.deps.http.requestUrl({
				url: `${config.url.replace(/\/$/, "")}/v1/cancel`,
				method: "POST",
				headers: montarCabecalhosOrquestrador({
					taskId,
					token: this.tokenTermux ?? undefined,
					isPrivate,
					orchestratorMode: this.modoEfetivo(),
				}),
				body: JSON.stringify({ taskId }),
				contentType: "application/json",
				throw: false,
			});
		} catch {
			// best-effort
		}
	}

	/* ------------------------------ fallback-ts ---------------------------- */

	/**
	 * Reserva ATÔMICA de uma chamada externa do turno: só incrementa quando há
	 * cota (`chamadasExternas < 2`) E o orçamento de 30 s ainda não expirou.
	 * Uma vez reservada, a cota é consumida mesmo que a chamada falhe depois.
	 */
	private reservarChamadaExterna(turno: TurnoEmAndamento): boolean {
		if (turno.chamadasExternas >= MAX_CHAMADAS_EXTERNAS_TURNO) return false;
		if (this.deps.agoraMs() >= turno.deadlineMs) return false;
		turno.chamadasExternas++;
		return true;
	}

	/** Fallback TypeScript para provedores legados (v55): auto + público + backend fora. */
	private async executarFallbackTs(
		conteudo: ConteudoMultimodal,
		turno: TurnoEmAndamento,
		epoch: number,
		categoria: ExecutionPathCategoria,
	): Promise<ResultadoTurno> {
		const estado = this.deps.estado();
		const mensagens = mensagensDeConteudo(conteudo);
		if (mensagens.length === 0) {
			return {
				ok: false,
				motivo: "fallback-falhou",
				mensagem: "Fallback indisponível: o conteúdo não tem texto para enviar aos provedores legados.",
				taskId: turno.taskId,
			};
		}
		for (const provedor of estado.provedoresIA) {
			if (this.requestEpoch !== epoch) {
				return { ok: false, motivo: "cancelado", mensagem: "Turno descartado por troca de época durante o fallback.", taskId: turno.taskId };
			}
			if (!provedor.ativo || !provedorConfigurado(provedor) || ehProvedorLocal(provedor)) continue;
			const montagem = montarRequisicaoChat(provedor, { messages: mensagens });
			if (!montagem.ok) continue; // sem chave/modelo válido: pulado ANTES da reserva, sem consumir cota
			if (!this.reservarChamadaExterna(turno)) break; // teto de 2 ou orçamento de 30 s esgotado
			const restante = turno.deadlineMs - this.deps.agoraMs();
			if (restante <= 0) break;
			let resposta: HttpResponse;
			try {
				resposta = await comTimeout(
					this.deps.http.requestUrl(montagem.req),
					Math.min(ESPERA_CHAMADA_EXTERNA_MS, restante),
				);
			} catch {
				continue; // timeout/erro de rede: cota já consumida; tenta o próximo provedor se houver cota
			}
			if (this.requestEpoch !== epoch) {
				return { ok: false, motivo: "cancelado", mensagem: "Turno descartado por troca de época durante o fallback.", taskId: turno.taskId };
			}
			if (resposta.status < 200 || resposta.status >= 300) continue; // 4xx/5xx (incl. 401/403): sem retry no mesmo provedor
			const texto = extrairConteudo(resposta);
			if (texto === null || texto.trim() === "") continue;
			return {
				ok: true,
				texto,
				executionPath: `auto:fallback-ts:${categoria}`,
				taskId: turno.taskId,
				via: "fallback-ts",
			};
		}
		return {
			ok: false,
			motivo: "fallback-falhou",
			mensagem: "Fallback para provedores legados falhou em todos os provedores configurados (teto de 2 chamadas / 30 s).",
			taskId: turno.taskId,
		};
	}
}

/** Converte conteúdo multimodal em mensagens de chat (texto) para o fallback-ts. */
export function mensagensDeConteudo(conteudo: ConteudoMultimodal): MensagemChat[] {
	if (typeof conteudo === "string") {
		return conteudo.trim() === "" ? [] : [{ role: "user", content: conteudo }];
	}
	const textos = conteudo
		.filter((p): p is Extract<ParteConteudo, { tipo: "texto" }> => p.tipo === "texto")
		.map((p) => p.texto);
	const temMidia = conteudo.some((p) => p.tipo !== "texto");
	const texto = textos.join("\n").trim();
	if (texto === "" && !temMidia) return [];
	const corpo = temMidia ? `${texto}\n[imagem/áudio não enviado no fallback para provedores legados]` : texto;
	return corpo.trim() === "" ? [] : [{ role: "user", content: corpo }];
}
