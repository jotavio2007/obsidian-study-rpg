/**
 * Cascata de provedores de IA (SPEC §5). Módulo puro: HTTP exclusivamente via `HttpClient`
 * (implementado com `requestUrl` do Obsidian em `main.ts`) e SEMPRE com `throw: false`.
 */

import { MAX_PASSOS_POR_PROVEDOR, QUESTOES_KUMON, QUESTOES_PROVA, RETRY_AFTER_MAXIMO_S, TIMEOUT_PROVEDOR_MS } from "./ai-constantes";
import { corpoComoTexto, descreverFalhaHttp, diagnosticarHttp, extrairConteudo, indicaCotaDiaria } from "./ai-diagnostico";
import { camposFaltantesProvedor, limparChaveApi, normalizarModelo, ocultarSegredo, provedorConfigurado, resolverEndpointChat, urlParaExibicao } from "./ai-endpoint";
import {
	extrairCandidatosJson,
	validarCorrecaoFeynman,
	validarPerguntaFeynman,
	validarQuestoes,
	type ConjuntoQuestoes,
	type CorrecaoFeynman,
	type PerguntaFeynman,
	type ResultadoValidacao,
} from "./ai-json";
import { mensagemCorretiva, mensagensFeynmanAvaliacao, mensagensFeynmanPergunta, mensagensQuestoes, type ContextoNota, type MensagemChat } from "./ai-prompts";
import type { DadosPlugin, HttpClient, HttpRequest, HttpResponse, Notificar, ProvedorIA } from "./types";
import { descreverErro, esperar } from "./util";

export * from "./ai-constantes";
export * from "./ai-json";
export * from "./ai-endpoint";
export * from "./ai-diagnostico";
export * from "./ai-prompts";

/* ------------------- Montagem ÚNICA da requisição (teste + geração) ------------------- */

export interface CorpoChat {
	messages: MensagemChat[];
	max_tokens?: number;
	response_format?: { type: "json_object" };
}

export type RequisicaoChat =
	| { ok: true; req: HttpRequest; urlExibicao: string; modelo: string; ajustes: string[] }
	| { ok: false; erro: string };

/**
 * ÚNICO ponto de montagem de URL, cabeçalhos e corpo de `chat/completions`. É usado pelo "Testar conexão" e por
 * TODAS as gerações (Kumon, Feynman, Prova e Prova de Proficiência): o que o teste valida é exatamente o que a
 * geração envia. `throw: false` sempre (SPEC §5).
 */
export function montarRequisicaoChat(provedor: ProvedorIA, corpo: CorpoChat): RequisicaoChat {
	const endpoint = resolverEndpointChat(provedor.baseUrl);
	if (!endpoint.ok) return { ok: false, erro: endpoint.erro };
	const modelo = normalizarModelo(provedor.modelo, provedor.baseUrl);
	if (modelo === "") return { ok: false, erro: "o modelo não foi informado" };
	const headers: Record<string, string> = {};
	const chave = limparChaveApi(provedor.apiKey);
	if (chave !== "") headers.Authorization = `Bearer ${chave}`;
	return {
		ok: true,
		req: {
			url: endpoint.url,
			method: "POST",
			headers,
			body: JSON.stringify({ model: modelo, ...corpo }),
			contentType: "application/json",
			throw: false,
		},
		urlExibicao: urlParaExibicao(endpoint.url),
		modelo,
		ajustes: endpoint.ajustes,
	};
}

/* ---------------------------- Resposta HTTP (helpers) ----------------------- */

export function lerHeader(headers: Record<string, string> | undefined, nome: string): string | null {
	if (!headers) return null;
	const alvo = nome.toLowerCase();
	for (const [chave, valor] of Object.entries(headers)) {
		if (chave.toLowerCase() === alvo) return valor;
	}
	return null;
}

/** `Retry-After` em segundos (aceita inteiro/decimal ou HTTP-date); `null` se ausente/ilegível. */
export function parseRetryAfter(valor: string | null, agora: Date = new Date()): number | null {
	if (valor === null) return null;
	const t = valor.trim();
	if (t === "") return null;
	if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
	const instante = Date.parse(t);
	if (Number.isNaN(instante)) return null;
	return Math.max(0, (instante - agora.getTime()) / 1000);
}

export class TimeoutIA extends Error {}

/** Timeout lógico via `Promise.race` (não interrompe o socket subjacente; apenas ignora o resultado tardio). */
export function comTimeout<T>(promessa: Promise<T>, ms: number): Promise<T> {
	promessa.catch(() => undefined); // evita "unhandled rejection" se o timeout vencer a corrida
	let temporizador: ReturnType<typeof setTimeout> | undefined;
	const limite = new Promise<never>((_, rejeitar) => {
		temporizador = setTimeout(() => rejeitar(new TimeoutIA(`tempo esgotado (${ms} ms)`)), ms);
	});
	return Promise.race([promessa, limite]).finally(() => {
		if (temporizador !== undefined) clearTimeout(temporizador);
	});
}

/* --------------------------------- Cascata --------------------------------- */

export interface ConfigCascata {
	http: HttpClient;
	/** Estado vivo do plugin (a cascata muta `esgotadoHoje`, `dataResetProvedores` e `validadoEm`). */
	estado: () => DadosPlugin;
	/** Persistência via `saveQueue` (a cascata nunca grava direto). */
	persistir: () => Promise<void>;
	hoje: () => string;
	agora?: () => Date;
	notify: Notificar;
	timeoutMs?: number;
	/** Espera injetável (testes do `Retry-After`). */
	esperar?: (ms: number) => Promise<void>;
}

export type MotivoFalhaIA = "sem-provedor" | "todos-falharam" | "cancelado" | "ocupado";

/** Classe técnica de uma falha da cascata (DELTA_SPEC §1.2: `EFEITO_FALHOU.motivo`). */
export type CausaFalhaIA = "REDE" | "SCHEMA" | "TIMEOUT";

export type ResultadoIA<T> =
	| { ok: true; dados: T; provedor: { id: string; nome: string } }
	| { ok: false; motivo: MotivoFalhaIA; mensagem: string; detalhes: string[]; causa?: CausaFalhaIA };

export type ResultadoTeste =
	| { ok: true; status: number; mensagem: string; url: string }
	| {
			ok: false;
			motivo: "inexistente" | "incompleto" | "ocupado" | "cancelado" | "http" | "rede" | "timeout";
			status?: number;
			mensagem: string;
			/** URL final requisitada (sem segredos), quando a requisição chegou a ser montada. */
			url?: string;
			/** Mensagem real devolvida pela API, quando houver. */
			mensagemApi?: string | null;
	  };

/** Uma chamada genérica à cascata: mensagens + validador de schema em runtime. */
export interface OperacaoIA<T> {
	mensagens: MensagemChat[];
	validar: (obj: unknown) => ResultadoValidacao<T>;
	onProgresso?: (nomeProvedor: string) => void;
	/**
	 * Tentativas de REPARO de formato por provedor (resposta fora do JSON/schema → mensagem corretiva no mesmo
	 * provedor). v1.1.1 usa 1; os contratos Kumon-Feynman usam 2 (DELTA_SPEC §5). Nunca consomem tentativa pedagógica.
	 */
	maxReparos?: number;
}

type CategoriaFalha = "schema" | "timeout" | "rede" | "http" | "config";

type Tentativa<T> =
	| { tipo: "ok"; dados: T }
	| { tipo: "avancar"; motivo: string; categoria: CategoriaFalha }
	| { tipo: "cancelado" };

/** Prioridade da causa reportada quando TODOS os provedores falham: schema > timeout > rede/HTTP. */
function causaDaFalha(categorias: readonly CategoriaFalha[]): CausaFalhaIA {
	if (categorias.includes("schema")) return "SCHEMA";
	if (categorias.includes("timeout")) return "TIMEOUT";
	return "REDE";
}

export class CascataIA {
	/** Global ao plugin: incrementado em `cancelar()` para descartar respostas tardias. */
	requestEpoch = 0;
	/** Lock global: apenas 1 requisição de IA ativa por vez. */
	inFlight = false;

	private readonly cancelamentos = new Set<() => void>();
	private readonly timeoutMs: number;
	private readonly dormir: (ms: number) => Promise<void>;
	private readonly agora: () => Date;

	constructor(private readonly cfg: ConfigCascata) {
		this.timeoutMs = cfg.timeoutMs ?? TIMEOUT_PROVEDOR_MS;
		this.dormir = cfg.esperar ?? esperar;
		this.agora = cfg.agora ?? (() => new Date());
	}

	/* ------------------------------- Consultas ------------------------------ */

	/** Há ao menos um provedor ativo e completo? (decide o CTA "Configurar IA"). */
	temProvedorUtilizavel(): boolean {
		return this.cfg.estado().provedoresIA.some((p) => p.ativo && provedorConfigurado(p));
	}

	/** Provedores que a cascata percorreria agora, na ordem configurada. */
	provedoresElegiveis(): ProvedorIA[] {
		return this.cfg.estado().provedoresIA.filter((p) => p.ativo && !p.esgotadoHoje && provedorConfigurado(p));
	}

	/* ------------------------------ Cancelamento ---------------------------- */

	/**
	 * Cancelamento LÓGICO: incrementa `requestEpoch`, libera o lock e resolve imediatamente a operação
	 * pendente. Não interrompe o socket do `requestUrl`; apenas garante que respostas tardias nunca
	 * mutem estado nem disparem próximos hops.
	 */
	cancelar(): void {
		this.requestEpoch++;
		this.inFlight = false;
		for (const liberar of [...this.cancelamentos]) liberar();
		this.cancelamentos.clear();
	}

	private cancelado(epoch: number): boolean {
		return epoch !== this.requestEpoch;
	}

	private avisar(epoch: number, mensagem: string): void {
		if (!this.cancelado(epoch)) this.cfg.notify(mensagem);
	}

	/** Reset diário PERSISTIDO antes de qualquer requisição de rede (SPEC §5). */
	async resetDiarioSeNecessario(): Promise<void> {
		const dados = this.cfg.estado();
		const hoje = this.cfg.hoje();
		if (dados.dataResetProvedores === hoje) return;
		for (const provedor of dados.provedoresIA) provedor.esgotadoHoje = false;
		dados.dataResetProvedores = hoje;
		try {
			await this.cfg.persistir();
		} catch (erro) {
			console.error("Study RPG: falha ao persistir o reset diário dos provedores", erro);
		}
	}

	/* ---------------------------- Lock + cancelamento ----------------------- */

	private async comLock<T>(
		trabalho: (epoch: number) => Promise<T>,
		cancelado: T,
		ocupado: T,
	): Promise<T> {
		if (this.inFlight) return ocupado;
		this.inFlight = true;
		const epoch = this.requestEpoch;
		let liberar: () => void = () => undefined;
		const aoCancelar = new Promise<T>((resolver) => {
			liberar = () => resolver(cancelado);
		});
		this.cancelamentos.add(liberar);
		const execucao = trabalho(epoch);
		execucao.catch(() => undefined);
		try {
			return await Promise.race([execucao, aoCancelar]);
		} finally {
			this.cancelamentos.delete(liberar);
			// Só libera o lock se ainda for a época corrente: após cancelar(), outra requisição pode já ter começado.
			if (epoch === this.requestEpoch) this.inFlight = false;
		}
	}

	/* ------------------------------- Operações ------------------------------ */

	gerarQuestoes(
		modo: "kumon" | "prova",
		ctx: ContextoNota,
		onProgresso?: (nomeProvedor: string) => void,
	): Promise<ResultadoIA<ConjuntoQuestoes>> {
		const quantidade = modo === "kumon" ? QUESTOES_KUMON : QUESTOES_PROVA;
		return this.callAIProvider({
			mensagens: mensagensQuestoes(modo, ctx),
			validar: (obj) => validarQuestoes(obj, quantidade),
			onProgresso,
		});
	}

	/** Feynman, etapa 1: gera a pergunta (NÃO gera `sessionId` nem XP). */
	gerarPerguntaFeynman(ctx: ContextoNota, onProgresso?: (nomeProvedor: string) => void): Promise<ResultadoIA<PerguntaFeynman>> {
		return this.callAIProvider({
			mensagens: mensagensFeynmanPergunta(ctx),
			validar: validarPerguntaFeynman,
			onProgresso,
		});
	}

	/** Feynman, etapa 2: avalia a resposta; a sessão só deve ser registrada quando isto retorna `ok`. */
	avaliarFeynman(
		ctx: ContextoNota,
		pergunta: string,
		criterios: readonly string[],
		resposta: string,
		onProgresso?: (nomeProvedor: string) => void,
	): Promise<ResultadoIA<CorrecaoFeynman>> {
		return this.callAIProvider({
			mensagens: mensagensFeynmanAvaliacao(ctx, pergunta, criterios, resposta),
			validar: validarCorrecaoFeynman,
			onProgresso,
		});
	}

	/**
	 * Ponto ÚNICO de chamada à IA (reutilizado pelos contratos v1.1.1 e pelos 12 contratos Kumon-Feynman): lock
	 * global, cascata de provedores, parser JSON resiliente, validação de schema e reparos de formato. Nunca lança.
	 */
	callAIProvider<T>(operacao: OperacaoIA<T>): Promise<ResultadoIA<T>> {
		const cancelado: ResultadoIA<T> = { ok: false, motivo: "cancelado", mensagem: "Requisição cancelada.", detalhes: [] };
		const ocupado: ResultadoIA<T> = {
			ok: false,
			motivo: "ocupado",
			mensagem: "Já existe uma requisição de IA em andamento.",
			detalhes: [],
		};
		return this.comLock((epoch) => this.percorrer(operacao, epoch), cancelado, ocupado);
	}

	/** Percorre a cascata. Nunca lança: toda falha vira um `ResultadoIA` com `ok: false`. */
	private async percorrer<T>(operacao: OperacaoIA<T>, epoch: number): Promise<ResultadoIA<T>> {
		const cancelado: ResultadoIA<T> = { ok: false, motivo: "cancelado", mensagem: "Requisição cancelada.", detalhes: [] };
		try {
			await this.resetDiarioSeNecessario(); // persistido ANTES de qualquer HTTP
			if (this.cancelado(epoch)) return cancelado;

			const candidatos = this.provedoresElegiveis();
			if (candidatos.length === 0) {
				return {
					ok: false,
					motivo: "sem-provedor",
					mensagem: "Nenhum provedor de IA ativo e configurado. Abra as configurações do plugin para configurar a IA.",
					detalhes: [],
				};
			}

			const detalhes: string[] = [];
			const categorias: CategoriaFalha[] = [];
			for (let i = 0; i < candidatos.length; i++) {
				const provedor = candidatos[i];
				if (this.cancelado(epoch)) return cancelado;
				operacao.onProgresso?.(provedor.nome);
				const tentativa = await this.tentarProvedor(provedor, epoch, operacao, i < candidatos.length - 1);
				if (tentativa.tipo === "ok") {
					return { ok: true, dados: tentativa.dados, provedor: { id: provedor.id, nome: provedor.nome } };
				}
				if (tentativa.tipo === "cancelado" || this.cancelado(epoch)) return cancelado;
				detalhes.push(`${provedor.nome}: ${tentativa.motivo}`);
				categorias.push(tentativa.categoria);
			}

			const mensagem = "Nenhum provedor de IA respondeu com sucesso. Você ainda pode usar os botões de sessão manual.";
			this.avisar(epoch, `Study RPG: ${mensagem}`);
			return { ok: false, motivo: "todos-falharam", mensagem, detalhes, causa: causaDaFalha(categorias) };
		} catch (erro) {
			console.error("Study RPG: erro inesperado na cascata de IA", erro);
			return {
				ok: false,
				motivo: "todos-falharam",
				mensagem: `Erro inesperado na cascata de IA: ${descreverErro(erro)}`,
				detalhes: [descreverErro(erro)],
			};
		}
	}

	/** Envia uma requisição já montada por `montarRequisicaoChat` (timeout lógico via `Promise.race`). */
	private async enviar(req: HttpRequest): Promise<HttpResponse> {
		return comTimeout(this.cfg.http.requestUrl(req), this.timeoutMs);
	}

	private descreverExcecao(erro: unknown): string {
		return erro instanceof TimeoutIA ? `sem resposta em ${Math.round(this.timeoutMs / 1000)}s (timeout)` : `falha de rede (${descreverErro(erro)})`;
	}

	private async marcarEsgotado(provedor: ProvedorIA, epoch: number): Promise<void> {
		if (this.cancelado(epoch)) return;
		provedor.esgotadoHoje = true;
		try {
			await this.cfg.persistir();
		} catch (erro) {
			console.error("Study RPG: falha ao persistir esgotadoHoje", erro);
		}
	}

	/**
	 * Um "hop" da cascata. Classificação (SPEC §5): 401/403 (e o 400 de chave inválida do Gemini) e 404 ⇒ aviso e
	 * avança sem marcar esgotado; 429 ⇒ 1 retry se `Retry-After <= 5s`, marca `esgotadoHoje` só com indicação clara de
	 * cota diária e avança; 5xx/timeout/rede ⇒ avança. JSON/schema inválido ⇒ até `maxReparos` reparos de formato no mesmo provedor (padrão 1; Kumon-Feynman: 2).
	 * Todo aviso de erro HTTP traz a mensagem real da API e a URL final (sem a chave) para facilitar a depuração.
	 */
	private async tentarProvedor<T>(
		provedor: ProvedorIA,
		epoch: number,
		operacao: OperacaoIA<T>,
		haProximo: boolean,
	): Promise<Tentativa<T>> {
		let mensagens = operacao.mensagens;
		const maxReparos = Math.max(0, Math.trunc(operacao.maxReparos ?? 1));
		let reparos = 0;
		let retry429Usado = false;
		let semResponseFormat = false;
		const seguir = haProximo ? " Tentando o próximo provedor…" : "";

		for (let passo = 0; passo < MAX_PASSOS_POR_PROVEDOR; passo++) {
			const corpo: CorpoChat = { messages: mensagens };
			if (!semResponseFormat) corpo.response_format = { type: "json_object" };
			const montagem = montarRequisicaoChat(provedor, corpo);
			if (!montagem.ok) {
				this.avisar(epoch, `Study RPG: ${provedor.nome}: configuração inválida (${montagem.erro}).${seguir}`);
				return { tipo: "avancar", motivo: `configuração inválida (${montagem.erro})`, categoria: "config" };
			}
			const { urlExibicao, modelo } = montagem;

			let resposta: HttpResponse;
			try {
				resposta = await this.enviar(montagem.req);
			} catch (erro) {
				if (this.cancelado(epoch)) return { tipo: "cancelado" };
				return {
					tipo: "avancar",
					motivo: ocultarSegredo(`${this.descreverExcecao(erro)} · URL: ${urlExibicao}`, provedor.apiKey),
					categoria: erro instanceof TimeoutIA ? "timeout" : "rede",
				};
			}
			if (this.cancelado(epoch)) return { tipo: "cancelado" };

			const status = resposta.status;

			if (status >= 200 && status < 300) {
				const conteudo = extrairConteudo(resposta);
				let erroValidacao: string | null = null;
				if (conteudo === null || conteudo.trim() === "") {
					erroValidacao = "a resposta veio vazia";
				} else {
					const candidatos = extrairCandidatosJson(conteudo, 25);
					if (candidatos.length === 0) erroValidacao = "não foi possível extrair um objeto JSON";
					// O primeiro candidato que passa no schema vence (um "exemplo" antes da resposta não a invalida).
					for (const candidato of candidatos) {
						const validacao = operacao.validar(candidato);
						if (validacao.ok) return { tipo: "ok", dados: validacao.valor };
						if (erroValidacao === null) erroValidacao = validacao.erro;
					}
				}
				const erro = erroValidacao ?? "JSON inválido";
				if (reparos >= maxReparos) {
					const sufixo = maxReparos === 1 ? "o retry corretivo" : `${maxReparos} reparos de formato`;
					return { tipo: "avancar", motivo: `JSON inválido após ${sufixo} (${erro})`, categoria: "schema" };
				}
				reparos++;
				mensagens = [
					...mensagens,
					{ role: "assistant", content: conteudo !== null && conteudo.trim() !== "" ? conteudo : "(resposta vazia)" },
					{ role: "user", content: mensagemCorretiva(erro) },
				];
				continue;
			}

			const texto = corpoComoTexto(resposta);

			// `response_format` não suportado pelo provedor/modelo: repete UMA vez sem ele.
			if (!semResponseFormat && (status === 400 || status === 404 || status === 422) && /response_format|json_object|json mode|json_schema/i.test(texto)) {
				semResponseFormat = true;
				continue;
			}

			if (status === 429) {
				const espera = parseRetryAfter(lerHeader(resposta.headers, "retry-after"), this.agora());
				if (!retry429Usado && espera !== null && espera <= RETRY_AFTER_MAXIMO_S) {
					retry429Usado = true;
					await this.dormir(Math.ceil(espera * 1000));
					if (this.cancelado(epoch)) return { tipo: "cancelado" };
					continue;
				}
				const cotaDiaria = indicaCotaDiaria(resposta);
				if (cotaDiaria) await this.marcarEsgotado(provedor, epoch);
				if (this.cancelado(epoch)) return { tipo: "cancelado" };
				const resumo =
					descreverFalhaHttp(diagnosticarHttp(resposta, provedor.baseUrl), urlExibicao, modelo, provedor.apiKey) +
					(cotaDiaria ? " Cota diária esgotada: o provedor fica pausado até amanhã." : "");
				this.avisar(epoch, `Study RPG: ${provedor.nome}: ${resumo}${seguir}`);
				return { tipo: "avancar", motivo: resumo, categoria: "http" };
			}

			const diagnostico = diagnosticarHttp(resposta, provedor.baseUrl);
			const resumo = descreverFalhaHttp(diagnostico, urlExibicao, modelo, provedor.apiKey);
			// 5xx é instabilidade passageira do servidor: vai só para os detalhes (sem Notice a cada hop).
			if (diagnostico.categoria !== "servidor") this.avisar(epoch, `Study RPG: ${provedor.nome}: ${resumo}${seguir}`);
			return { tipo: "avancar", motivo: resumo, categoria: "http" };
		}
		return { tipo: "avancar", motivo: "limite de tentativas no provedor", categoria: "rede" };
	}

	/* ----------------------------- Testar conexão --------------------------- */

	/**
	 * Teste individual: funciona mesmo com `ativo: false`, desde que `baseUrl`, `modelo` e (remotos) `apiKey`
	 * estejam preenchidos. Envia `chat/completions` mínimo (`max_tokens: 1`, mensagem "hi"); nunca usa `/models`.
	 * HTTP 200 ⇒ aviso de sucesso SEM ativar o provedor.
	 */
	async testarConexao(provedorId: string): Promise<ResultadoTeste> {
		const provedor = this.cfg.estado().provedoresIA.find((p) => p.id === provedorId);
		if (!provedor) return { ok: false, motivo: "inexistente", mensagem: "Provedor não encontrado." };

		const faltas = camposFaltantesProvedor(provedor);
		if (faltas.length > 0) {
			const mensagem = `Preencha antes de testar: ${faltas.join(", ")}.`;
			this.cfg.notify(`Study RPG: ${mensagem}`);
			return { ok: false, motivo: "incompleto", mensagem };
		}

		const cancelado: ResultadoTeste = { ok: false, motivo: "cancelado", mensagem: "Teste cancelado." };
		const ocupado: ResultadoTeste = { ok: false, motivo: "ocupado", mensagem: "Já existe uma requisição de IA em andamento." };
		const resultado = await this.comLock((epoch) => this.executarTeste(provedor, epoch), cancelado, ocupado);
		if (!resultado.ok && resultado.motivo === "ocupado") this.cfg.notify(`Study RPG: ${resultado.mensagem}`);
		return resultado;
	}

	/**
	 * Mesma montagem (`montarRequisicaoChat`) e mesmo envio da geração; só o corpo é o mínimo do SPEC
	 * (`max_tokens: 1`, "hi"). Modelos que recusam `max_tokens` (OpenAI o-series/gpt-5 e afins — a geração
	 * nunca o envia) ganham UMA repetição sem ele, para o teste não reprovar o que a geração aceitaria.
	 */
	private async executarTeste(provedor: ProvedorIA, epoch: number): Promise<ResultadoTeste> {
		const cancelado: ResultadoTeste = { ok: false, motivo: "cancelado", mensagem: "Teste cancelado." };
		const mensagens: MensagemChat[] = [{ role: "user", content: "hi" }];
		let corpo: CorpoChat = { max_tokens: 1, messages: mensagens };

		for (let tentativa = 0; tentativa < 2; tentativa++) {
			const montagem = montarRequisicaoChat(provedor, corpo);
			if (!montagem.ok) {
				const mensagem = `${provedor.nome}: ${montagem.erro}.`;
				this.avisar(epoch, `Study RPG: ${mensagem}`);
				return { ok: false, motivo: "incompleto", mensagem };
			}
			const { urlExibicao, modelo, ajustes } = montagem;
			const ajuste = ajustes.length > 0 ? ` Ajuste automático da URL: ${ajustes.join("; ")}.` : "";

			let resposta: HttpResponse;
			try {
				resposta = await this.enviar(montagem.req);
			} catch (erro) {
				if (this.cancelado(epoch)) return cancelado;
				const timeout = erro instanceof TimeoutIA;
				const mensagem = ocultarSegredo(`${provedor.nome}: ${this.descreverExcecao(erro)}. URL: ${urlExibicao}`, provedor.apiKey);
				this.avisar(epoch, `Study RPG: ${mensagem}`);
				return { ok: false, motivo: timeout ? "timeout" : "rede", mensagem, url: urlExibicao };
			}
			if (this.cancelado(epoch)) return cancelado;

			const status = resposta.status;
			if (status >= 200 && status < 300) {
				provedor.validadoEm = this.agora().toISOString();
				try {
					await this.cfg.persistir();
				} catch (erro) {
					console.error("Study RPG: falha ao persistir validadoEm", erro);
				}
				const mensagem =
					`${provedor.nome}: conexão OK (HTTP ${status}) · modelo ${modelo} · ${urlExibicao}.${ajuste} ` +
					"O provedor NÃO foi ativado automaticamente.";
				this.avisar(epoch, `Study RPG ✅ ${mensagem}`);
				return { ok: true, status, mensagem, url: urlExibicao };
			}

			if (tentativa === 0 && (status === 400 || status === 422) && /max_tokens|max_completion_tokens|max_output_tokens|maxoutputtokens/i.test(corpoComoTexto(resposta))) {
				corpo = { messages: mensagens };
				continue;
			}

			const diagnostico = diagnosticarHttp(resposta, provedor.baseUrl);
			const mensagem = `${provedor.nome}: ${descreverFalhaHttp(diagnostico, urlExibicao, modelo, provedor.apiKey)}${ajuste}`;
			this.avisar(epoch, `Study RPG: ${mensagem}`);
			return { ok: false, motivo: "http", status, mensagem, url: urlExibicao, mensagemApi: diagnostico.mensagemApi };
		}
		return { ok: false, motivo: "http", mensagem: `${provedor.nome}: o provedor recusou a requisição de teste.` };
	}
}

/* ========================================================================== */
export * from "./ai-kf-schemas";
export * from "./ai-kumon-feynman";
