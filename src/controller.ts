/**
 * Orquestrador Durável do Tutor Kumon-Feynman (DELTA_SPEC §1.2 e §6.1). NÃO contém regra pedagógica: apenas
 *  - serializa `dispatch → PERSISTIR_ESTADO (commit atômico do data.json) → memória` numa fila única (`mutationQueue`);
 *  - executa, por `effectId`, cada `PendingEffect` PENDENTE da outbox persistida (a única autoridade de efeitos);
 *  - devolve ao motor o resultado (`EFEITO_CONCLUIDO`, `EFEITO_FALHOU` ou a action correlacionada da IA) num commit
 *    coordenado: resultado aplicado + efeito podado + persistência, tudo ou nada (§6.1.3);
 *  - aplica recompensas no destino de forma idempotente (§6.1.4) e `srpg_dominio` de forma monotônica;
 *  - congela mutações quando a gravação do `data.json` falha, até o usuário tocar em RETENTAR.
 * Não importa o runtime do Obsidian (disco via `ArmazenamentoSerial`; imagens via `StorageAdapter.resolverEmbed`).
 */

import { executarChamadaKF, type ChamadorIA, type HidratacaoChamada } from "./ai-kumon-feynman";
import {
	candidatasIntercalacao,
	descreverEfeito,
	lerInfoNota,
	lerTextoOuVazio,
	lerTextoParaIA,
	materiaDoModulo,
	type LeitorVault,
} from "./controller-contexto";
import { corrigirProva, prepararProva, type PreparoProva, type ProvaProficienciaKF, type ResultadoProva } from "./controller-proficiencia";
import { diaCivilHoje, parseDataCivil } from "./dates";
import { CAP_TENTATIVAS_TECNICAS, detectarModoDenso, dispatch, type EngineResultSemSessao } from "./engine";
import { dispatchRotina, effectIdRotina, sessaoRotinaAtiva, XP_CONCLUSAO_ROTINA, type ResultadoRotina } from "./engine-rotina";
import { aplicarMarcosEscudo, avaliarStreak } from "./math";
import { blocoKFDoFrontmatter, dominioKFDoFrontmatter, escreverDominioKF, escreverFrontmatterKF, nomeMateriaValido } from "./notas";
import { planoRecuperacaoRotina } from "./rotina-persistencia";
import { FilaSerial } from "./storage";
import type {
	AcaoRotina,
	ChamadaIAPayload,
	DadosPlugin,
	EngineAction,
	EscopoEfeito,
	KumonFeynmanSaveState,
	ModoPedagogico,
	ModuloProgressState,
	MotivoFalhaTecnica,
	Notificar,
	PendingEffect,
	SessaoRotina,
} from "./types";
import { MAX_BONUS_VISUAL_POR_DIA } from "./types";
import { descreverErro } from "./util";
import { contarXpVisualNoDia, extrairDiaChaveXpVisual } from "./visual-3d";

export { descreverEfeito, materiaDoModulo, materiaModuloDe, rotuloModulo } from "./controller-contexto";
export type { PreparoProva, ProvaProficienciaKF, ResultadoProva } from "./controller-proficiencia";

/** O que o orquestrador usa do motor clássico (`MotorEstudo`): estado vivo, disco serializado e a fila de transações. */
export interface HospedeiroKF extends LeitorVault {
	readonly bloqueado: boolean;
	executarExclusivo<T>(tarefa: () => Promise<T>): Promise<T>;
	emitirMudanca(): void;
}

export interface DepsControlador {
	motor: HospedeiroKF;
	ia: ChamadorIA;
	agora?: () => Date;
	gerarId?: () => string;
	notify?: Notificar;
	/** Agenda uma nova drenagem (efeito adiado: IA ocupada pelo fluxo clássico, transação clássica pendente). */
	agendar?: (tarefa: () => void, ms: number) => () => void;
}

/** De qual sessão/módulo o motor recebe o estado da action. */
export type AlvoKF = { notaPath: string } | { materiaModulo: string } | { global: true };

export type AcaoSessaoUsuario = Extract<
	EngineAction,
	{ tipo: "SUBMETER_DIAGNOSTICO" | "SUBMETER_MICROCHECK_PONTE" | "SUBMETER_PRE_EXECUCAO" | "PEDIR_DICA_SLOT" | "SUBMETER_RESPOSTA_ITEM" | "SUBMETER_FEYNMAN" }
>;
export type AcaoModuloUsuario = Extract<EngineAction, { tipo: "SUBMETER_CACA_ERRO" | "SUBMETER_SIMULADO_MODULO" }>;

export type MotivoRecusa =
	| "congelado"
	| "bloqueado"
	| "encerrado"
	| "persistencia"
	| "nota-inexistente"
	| "sem-materia"
	| "invalido"
	| "motor-v1";
export type ResultadoComando = { ok: true; mudou: boolean } | { ok: false; motivo: MotivoRecusa; mensagem: string };

/** Erro técnico visível na UI. `bloqueado` ⇒ o efeito está `FALHOU` e só volta com RETENTAR (`RETENTAR_EFEITO`). */
export interface ErroTecnicoKF {
	chave: string;
	mensagem: string;
	effectId?: string;
	escopo?: EscopoEfeito;
	bloqueado: boolean;
}

type Commit =
	| { tipo: "ok"; res: EngineResultSemSessao }
	| { tipo: "sem-mudanca"; res: EngineResultSemSessao }
	| { tipo: "falha-persistencia"; mensagem: string }
	| { tipo: "congelado" | "bloqueado" | "encerrado" };

/** Commit da rotina (espelho de `Commit`, com o resultado de `dispatchRotina`). */
type CommitRotina =
	| { tipo: "ok"; res: ResultadoRotina }
	| { tipo: "sem-mudanca"; res: ResultadoRotina }
	| { tipo: "falha-persistencia"; mensagem: string }
	| { tipo: "congelado" | "bloqueado" | "encerrado" };

/** O que repetir no RETENTAR de uma gravação que falhou (`null` ⇒ só regravar o estado confirmado). */
interface Repeticao {
	acao: EngineAction;
	alvo: AlvoKF;
}

/** Feature flag `srpg_motor: "v1"` (DELTA_SPEC §4): só os comandos do estudante são recusados. */
export const MENSAGEM_MOTOR_V1 =
	'O Tutor Kumon-Feynman está desativado (motor clássico "v1" nas configurações). Seu progresso no Tutor foi preservado: reative o motor "v2" para continuar.';

const ESPERA_ADIAMENTO_MS = 2_000;
const ESPERA_ADIAMENTO_MAXIMA_MS = 60_000;
/** Guarda contra laço: cada passo conclui, falha (máx. 3 automáticas) ou adia um efeito. */
const PASSOS_MAXIMOS_POR_DRENAGEM = 5_000;

function agendarPadrao(tarefa: () => void, ms: number): () => void {
	const id = setTimeout(tarefa, ms);
	return () => clearTimeout(id);
}

let contadorIds = 0;
function gerarIdPadrao(): string {
	contadorIds = (contadorIds + 1) % 1_000_000;
	return `kf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${contadorIds.toString(36)}`;
}

export class ControladorKF {
	private readonly motor: HospedeiroKF;
	private readonly ia: ChamadorIA;
	private readonly agora: () => Date;
	private readonly gerarId: () => string;
	private readonly notify: Notificar;
	private readonly agendar: (tarefa: () => void, ms: number) => () => void;

	/** `mutationQueue` (DELTA_SPEC §1.2): toda sequência `dispatch → persistência → memória` passa por aqui. */
	private readonly mutationQueue = new FilaSerial();
	private readonly ouvintes = new Set<() => void>();
	/** Mensagens técnicas por `effectId` (ou `geral:n` para erros sem efeito). Nunca persistidas. */
	private readonly erros = new Map<string, ErroTecnicoKF>();
	private contadorErrosGerais = 0;
	private congelamento: { mensagem: string; repeticao: Repeticao | null } | null = null;
	private drenagem: Promise<void> | null = null;
	private redrenar = false;
	private executando: string | null = null;
	private readonly adiados = new Set<string>();
	private adiamentosSeguidos = 0;
	private cancelarAgendamento: (() => void) | null = null;
	private encerrado = false;

	constructor(deps: DepsControlador) {
		this.motor = deps.motor;
		this.ia = deps.ia;
		this.agora = deps.agora ?? (() => new Date());
		this.gerarId = deps.gerarId ?? gerarIdPadrao;
		this.notify = deps.notify ?? (() => undefined);
		this.agendar = deps.agendar ?? agendarPadrao;
	}

	/* ------------------------------- Leitura (UI) ------------------------------ */

	estado(notaPath: string): KumonFeynmanSaveState | null {
		return this.motor.dados.kumonFeynman[notaPath] ?? null;
	}

	modulo(materiaModulo: string): ModuloProgressState | null {
		return this.motor.dados.moduloProgress[materiaModulo] ?? null;
	}

	/** Efeitos da outbox de um escopo (para indicadores "gerando…", "avaliando…"). */
	efeitosDoEscopo(escopo: EscopoEfeito): PendingEffect[] {
		return this.motor.dados.outbox.filter((e) => e.scope === escopo);
	}

	/** `effectId` em execução agora (ou `null`). */
	get efeitoEmExecucao(): string | null {
		return this.executando;
	}

	/**
	 * `false` com `srpg_motor: "v1"`: o plugin usa o fluxo clássico e o Tutor recusa comandos do estudante. Os estados
	 * v2 ficam intactos e a outbox continua sendo drenada em segundo plano (inclusive RETENTAR de efeitos técnicos).
	 */
	get ativo(): boolean {
		return this.motor.dados.srpg_motor !== "v1";
	}

	/** Mensagem da falha de gravação que congelou as mutações (ou `null`). */
	get falhaPersistencia(): string | null {
		return this.congelamento?.mensagem ?? null;
	}

	/**
	 * Erros técnicos visíveis: todo efeito `FALHOU` da outbox (inclusive os carregados após reload, que NUNCA são
	 * reexecutados sozinhos), avisos de retentativa automática em curso e erros internos sem efeito.
	 */
	errosTecnicos(escopo?: EscopoEfeito): ErroTecnicoKF[] {
		const lista: ErroTecnicoKF[] = [];
		const vistos = new Set<string>();
		for (const efeito of this.motor.dados.outbox) {
			if (escopo !== undefined && efeito.scope !== escopo) continue;
			const registrado = this.erros.get(efeito.effectId);
			if (efeito.status !== "FALHOU" && !registrado) continue;
			vistos.add(efeito.effectId);
			const bloqueado = efeito.status === "FALHOU";
			const mensagem =
				registrado?.mensagem ??
				`Falha técnica ao ${descreverEfeito(efeito)} (tentativa ${efeito.tentativasTecnicas}/${CAP_TENTATIVAS_TECNICAS}). Seu progresso pedagógico não foi alterado.`;
			lista.push({ chave: efeito.effectId, effectId: efeito.effectId, escopo: efeito.scope, mensagem, bloqueado });
		}
		if (escopo === undefined) {
			for (const [chave, erro] of this.erros) if (!vistos.has(chave) && erro.effectId === undefined) lista.push(erro);
		}
		return lista;
	}

	/** Descarta um erro geral (sem efeito associado) já lido pelo usuário. */
	dispensarErro(chave: string): void {
		const erro = this.erros.get(chave);
		if (erro && erro.effectId === undefined) {
			this.erros.delete(chave);
			this.avisarMudanca();
		}
	}

	escutar(ouvinte: () => void): () => void {
		this.ouvintes.add(ouvinte);
		return () => {
			this.ouvintes.delete(ouvinte);
		};
	}

	/* ------------------------------ Ciclo de vida ------------------------------ */

	/**
	 * Retomada após reload (DELTA_SPEC §1.2): reexecuta todo efeito `PENDENTE` — inclusive com `srpg_motor: "v1"`,
	 * em segundo plano. Efeitos `FALHOU` ficam parados até RETENTAR.
	 */
	iniciar(): Promise<void> {
		return this.processarOutbox();
	}

	/** Plugin descarregado: nenhum resultado tardio é mais confirmado (o efeito segue PENDENTE no disco). */
	encerrar(): void {
		this.encerrado = true;
		this.cancelarAgendamento?.();
		this.cancelarAgendamento = null;
		this.ouvintes.clear();
	}

	/** Resolve quando não há drenagem em curso (útil para testes e para a UI aguardar a fila). */
	async ocioso(): Promise<void> {
		while (this.drenagem) await this.drenagem;
		await this.mutationQueue.executar(async () => undefined);
	}

	/* ------------------------------ Comandos (UI) ------------------------------ */

	/**
	 * Abre a nota no Tutor: sem sessão ⇒ cria (Diagnóstico); sessão em andamento ⇒ retoma (sincroniza Domínio do
	 * frontmatter e modo); sessão `CONCLUIDO` ⇒ nada (a UI oferece "Iniciar novo bloco").
	 */
	async abrirNota(notaPath: string, modoForcado?: ModoPedagogico): Promise<ResultadoComando> {
		const recusa = this.recusaMotorV1();
		if (recusa) return recusa;
		const atual = this.estado(notaPath);
		if (atual && atual.faseAtual === "CONCLUIDO") return { ok: true, mudou: false };
		return this.iniciarBloco(notaPath, modoForcado, false);
	}

	/** Novo bloco após `CONCLUIDO` (recomeça pela Ponte Intuitiva, `blocoNumero + 1`). */
	iniciarNovoBloco(notaPath: string): Promise<ResultadoComando> {
		return this.iniciarBloco(notaPath, undefined, true);
	}

	/**
	 * Toggle manual/automático do modo pedagógico. `null` = automático: reaplica a detecção determinística de texto
	 * denso (DELTA_SPEC §3.6) sobre o texto atual da nota.
	 */
	async definirModo(notaPath: string, modo: ModoPedagogico | null): Promise<ResultadoComando> {
		if (modo !== null) return this.iniciarBloco(notaPath, modo, false);
		let texto: string;
		try {
			texto = await lerTextoParaIA(this.motor, notaPath);
		} catch (erro) {
			return { ok: false, motivo: "nota-inexistente", mensagem: `Não foi possível ler a nota (${descreverErro(erro)}).` };
		}
		return this.iniciarBloco(notaPath, detectarModoDenso(texto) ? "TEXTO_DENSO_INTERPRETACAO" : "EXATAS_PROCEDURAL", false);
	}

	/** Ações de resposta do estudante numa sessão. */
	despacharSessao(notaPath: string, acao: AcaoSessaoUsuario): Promise<ResultadoComando> {
		return this.despacharDoEstudante({ notaPath }, acao);
	}

	/** Ações do Gate do módulo (caça-erro e simulado). */
	despacharModulo(materiaModulo: string, acao: AcaoModuloUsuario): Promise<ResultadoComando> {
		return this.despacharDoEstudante({ materiaModulo }, acao);
	}

	/**
	 * XP visual 3D (v1.3.0, Fase 3): despacha `REGISTRAR_VISUALIZACAO_3D` no
	 * escopo GLOBAL — o motor só enfileira `APLICAR_RECOMPENSA` na outbox
	 * (1/bloco/dia, teto 5/dia); a aplicação do XP acontece na drenagem, no
	 * MESMO commit que registra a chave (idempotente). Com o motor v1
	 * (`srpg_motor: "v1"`), o bloco renderiza mas não ganha XP.
	 */
	registrarVisualizacao3d(docId: string, blocoId: string, diaCivil: string): Promise<ResultadoComando> {
		const recusa = this.recusaMotorV1();
		if (recusa) return Promise.resolve(recusa);
		return this.despachar({ global: true }, { tipo: "REGISTRAR_VISUALIZACAO_3D", docId, blocoId, diaCivil });
	}

	/* ------------------------- Treino & Rotina (Fase 4) ------------------------ */

	/** Sessão de rotina ativa (ou pausada) mais recente, ou `null`. */
	sessaoRotinaAtiva(): SessaoRotina | null {
		return sessaoRotinaAtiva(this.motor.dados.sessoesRotina);
	}

	/** Sessão de rotina por `sessionId` (qualquer estado), ou `null`. */
	sessaoRotina(sessionId: string): SessaoRotina | null {
		return this.motor.dados.sessoesRotina[sessionId] ?? null;
	}

	/** Inicia uma sessão de Treino & Rotina (sem efeito quando já há uma ativa). */
	iniciarSessaoRotina(referenceTimezone: string): Promise<ResultadoComando> {
		if (this.sessaoRotinaAtiva()) return Promise.resolve({ ok: true, mudou: false });
		return this.despacharRotina({
			tipo: "INICIAR_ROTINA",
			sessionId: this.gerarId(),
			startedAtMs: this.agora().getTime(),
			civilStartDate: diaCivilHoje(this.agora()),
			referenceTimezone,
		});
	}

	/** Pausa / retoma / abandona a sessão de rotina. */
	pausarSessaoRotina(sessionId: string): Promise<ResultadoComando> {
		return this.despacharRotina({ tipo: "PAUSAR_ROTINA", sessionId });
	}

	retomarSessaoRotina(sessionId: string): Promise<ResultadoComando> {
		return this.despacharRotina({ tipo: "RETOMAR_ROTINA", sessionId });
	}

	abandonarSessaoRotina(sessionId: string): Promise<ResultadoComando> {
		return this.despacharRotina({ tipo: "ABANDONAR_ROTINA", sessionId });
	}

	/**
	 * Conclui a sessão e registra o evento de conclusão (+20 XP, idempotente
	 * por `rotina:<sessionId>:conclusao`) no MESMO despacho/commit.
	 */
	concluirSessaoRotina(sessionId: string): Promise<ResultadoComando> {
		return this.despacharRotina({
			tipo: "CONCLUIR_ROTINA",
			sessionId,
			eventoConclusao: { eventId: "conclusao", xpDelta: XP_CONCLUSAO_ROTINA },
		});
	}

	/** Registra um evento da sessão (ex.: `serie-1`, +5 XP, idempotente). */
	registrarEventoRotina(sessionId: string, eventId: string, xpDelta: number, rotulo: string): Promise<ResultadoComando> {
		return this.despacharRotina({ tipo: "EVENTO_ROTINA", sessionId, eventId, xpDelta, rotulo });
	}

	/**
	 * Recuperação da outbox de rotina (pós-reload): aplica o plano de
	 * recuperação num commit atômico (remarcar + reenfileirar com o mesmo
	 * `effectId` determinístico) e drena a outbox para reenviar os
	 * pendentes — o destino nunca aplica o mesmo XP duas vezes.
	 */
	async recuperarRotina(): Promise<{ reenviados: number; remarcados: number }> {
		if (this.encerrado || this.motor.bloqueado || this.congelamento) return { reenviados: 0, remarcados: 0 };
		const plano = planoRecuperacaoRotina(this.motor.dados);
		if (plano.reenviar.length === 0 && plano.reenfileirar.length === 0 && plano.remarcar.length === 0) {
			return { reenviados: 0, remarcados: 0 };
		}
		const aplicado = await this.mutationQueue.executar(async () => {
			const d = this.motor.dados;
			const sessoesRotina = { ...d.sessoesRotina };
			for (const item of plano.remarcar) {
				const s = sessoesRotina[item.sessionId];
				if (s && !s.processedEventIds.includes(item.eventId)) {
					sessoesRotina[item.sessionId] = { ...s, processedEventIds: [...s.processedEventIds, item.eventId] };
				}
			}
			const outbox = [...d.outbox];
			for (const item of plano.reenfileirar) {
				const effectId = effectIdRotina(item.sessionId, item.eventId);
				if (outbox.some((e) => e.effectId === effectId)) continue;
				outbox.push({
					effectId,
					scope: "GLOBAL",
					tipo: "APLICAR_RECOMPENSA",
					payload: { campo: "xp", xpDelta: item.xpDelta, diaCivil: item.diaCivil },
					status: "PENDENTE",
					tentativasTecnicas: 0,
					recompensaChave: effectId,
				});
			}
			try {
				await this.motor.storage.salvarTransacional(() => {
					const vivo = this.motor.dados;
					const todos = { sessoesRotina, outbox };
					return {
						dados: { ...vivo, ...todos },
						confirmar: () => {
							Object.assign(vivo, todos);
						},
					};
				});
				return true;
			} catch (erro) {
				this.congelar(`Não foi possível gravar a recuperação do Treino & Rotina (${descreverErro(erro)}). Nada foi confirmado.`, null);
				return false;
			}
		});
		if (!aplicado) return { reenviados: 0, remarcados: 0 };
		this.avisarMudanca();
		void this.processarOutbox();
		return { reenviados: plano.reenviar.length + plano.reenfileirar.length, remarcados: plano.remarcar.length };
	}

	/** Fecha a Ponte Intuitiva (candidatas de intercalação coletadas agora). */
	async concluirPonte(notaPath: string): Promise<ResultadoComando> {
		const recusa = this.recusaMotorV1();
		if (recusa) return recusa;
		const estado = this.estado(notaPath);
		if (!estado) return { ok: false, motivo: "invalido", mensagem: "Não há sessão do Tutor para esta nota." };
		const candidatas = await candidatasIntercalacao(this.motor, estado.materiaModulo, notaPath);
		return this.despachar({ notaPath }, { tipo: "CONCLUIR_PONTE", candidatasIntercalacao: candidatas });
	}

	/** Clique explícito em "Iniciar Recuperação" (`AGUARDANDO_RETESTE`, DELTA_SPEC §3.4). */
	async iniciarRecuperacao(notaPath: string): Promise<ResultadoComando> {
		const recusa = this.recusaMotorV1();
		if (recusa) return recusa;
		const estado = this.estado(notaPath);
		if (!estado) return { ok: false, motivo: "invalido", mensagem: "Não há sessão do Tutor para esta nota." };
		const candidatas = await candidatasIntercalacao(this.motor, estado.materiaModulo, notaPath);
		return this.despachar({ notaPath }, { tipo: "INICIAR_RECUPERACAO", candidatasIntercalacao: candidatas });
	}

	/** RETENTAR de um efeito bloqueado: `FALHOU → PENDENTE` (mesmo `effectId`) e drena a outbox. */
	async retentarEfeito(effectId: string): Promise<ResultadoComando> {
		const efeito = this.motor.dados.outbox.find((e) => e.effectId === effectId);
		if (!efeito) return { ok: true, mudou: false };
		this.erros.delete(effectId);
		const resultado = await this.despachar(this.alvoDoEscopo(efeito.scope), { tipo: "RETENTAR_EFEITO", effectId });
		void this.processarOutbox();
		return resultado;
	}

	/**
	 * RETENTAR de uma gravação do `data.json` que falhou: repete a MESMA mutação (ou regrava o estado confirmado).
	 * Só depois do sucesso as mutações e a outbox voltam a andar.
	 */
	async retentarPersistencia(): Promise<boolean> {
		const ok = await this.mutationQueue.executar(async () => {
			const congelamento = this.congelamento;
			if (!congelamento) return true;
			this.congelamento = null;
			if (congelamento.repeticao) {
				const commit = await this.commitar(congelamento.repeticao.acao, congelamento.repeticao.alvo);
				return commit.tipo !== "falha-persistencia" && commit.tipo !== "bloqueado" && commit.tipo !== "encerrado";
			}
			try {
				await this.motor.storage.saveData(this.motor.dados);
			} catch (erro) {
				this.congelar(`Ainda não foi possível gravar o progresso (${descreverErro(erro)}).`, null);
				return false;
			}
			this.avisarMudanca();
			return true;
		});
		if (ok) void this.processarOutbox();
		return ok;
	}

	/* ------------------------- Prova de Proficiência v2 ------------------------ */

	/** Prova efêmera (`proficiencySessionId` novo) — ver `prepararProva`. */
	async prepararProvaProficiencia(materia?: string | null): Promise<PreparoProva> {
		if (!this.ativo) return { ok: false, motivo: "motor-v1", mensagem: MENSAGEM_MOTOR_V1 };
		if (this.congelamento) return { ok: false, motivo: "congelado", mensagem: this.congelamento.mensagem };
		return prepararProva(this.motor, this.ia, this.gerarId(), materia);
	}

	/** Corrige localmente e despacha `AVALIAR_PROVA_PROFICIENCIA`; promoções e Retestes saem pela outbox. */
	async concluirProvaProficiencia(prova: ProvaProficienciaKF, respostas: ReadonlyArray<number | null>): Promise<ResultadoProva> {
		if (!this.ativo) return { ok: false, mensagem: MENSAGEM_MOTOR_V1, acertos: 0, resultados: [] };
		const correcao = corrigirProva(prova, respostas, this.gerarId());
		if (!correcao.ok) return { ok: false, mensagem: correcao.mensagem, acertos: 0, resultados: [] };
		const comando = await this.despachar({ global: true }, correcao.acao);
		if (!comando.ok) return { ok: false, mensagem: comando.mensagem, acertos: correcao.acertos, resultados: correcao.resultados };
		return { ok: true, mensagem: `Prova concluída: ${correcao.acertos}/5.`, acertos: correcao.acertos, resultados: correcao.resultados };
	}

	/* ------------------------------ Fila de mutações --------------------------- */

	private recusaMotorV1(): ResultadoComando | null {
		return this.ativo ? null : { ok: false, motivo: "motor-v1", mensagem: MENSAGEM_MOTOR_V1 };
	}

	private despacharDoEstudante(alvo: AlvoKF, acao: EngineAction): Promise<ResultadoComando> {
		const recusa = this.recusaMotorV1();
		return recusa ? Promise.resolve(recusa) : this.despachar(alvo, acao);
	}

	private async iniciarBloco(notaPath: string, modoForcado: ModoPedagogico | undefined, novoBloco: boolean): Promise<ResultadoComando> {
		const recusa = this.recusaMotorV1();
		if (recusa) return recusa;
		if (this.congelamento) return { ok: false, motivo: "congelado", mensagem: this.congelamento.mensagem };
		let info;
		try {
			info = await lerInfoNota(this.motor, notaPath);
		} catch (erro) {
			return { ok: false, motivo: "nota-inexistente", mensagem: `Não foi possível ler a nota (${descreverErro(erro)}).` };
		}
		if (!info) return { ok: false, motivo: "nota-inexistente", mensagem: `A nota "${notaPath}" não foi encontrada.` };
		if (info.materiaModulo === null) {
			return {
				ok: false,
				motivo: "sem-materia",
				mensagem: 'Esta nota não tem matéria definida. Use "Cadastrar Nota no Study RPG" (ou uma regra de pasta) antes de estudar.',
			};
		}
		let textoNota: string;
		try {
			textoNota = await lerTextoParaIA(this.motor, notaPath);
		} catch (erro) {
			return { ok: false, motivo: "nota-inexistente", mensagem: `Não foi possível ler a nota (${descreverErro(erro)}).` };
		}
		const atual = this.estado(notaPath);
		if (novoBloco && (!atual || atual.faseAtual !== "CONCLUIDO")) return { ok: true, mudou: false };
		const blocoNumero = atual ? (atual.faseAtual === "CONCLUIDO" ? atual.blocoNumero + 1 : atual.blocoNumero) : Math.max(1, blocoKFDoFrontmatter(info.fm) ?? 1);
		const candidatas = await candidatasIntercalacao(this.motor, info.materiaModulo, notaPath);
		const acao: EngineAction = {
			tipo: "INICIAR_BLOCO",
			notaPath,
			materiaModulo: info.materiaModulo,
			blocoNumero,
			dominioFrontmatter: dominioKFDoFrontmatter(info.fm),
			textoNota,
			candidatasIntercalacao: candidatas,
		};
		if (modoForcado !== undefined) acao.modoForcado = modoForcado;
		return this.despachar({ notaPath }, acao);
	}

	private async despachar(alvo: AlvoKF, acao: EngineAction): Promise<ResultadoComando> {
		const commit = await this.mutationQueue.executar(() => this.commitar(acao, alvo));
		switch (commit.tipo) {
			case "ok":
				if (commit.res.effects.some((e) => e.tipo === "PROCESSAR_OUTBOX")) void this.processarOutbox();
				return { ok: true, mudou: true };
			case "sem-mudanca":
				return { ok: true, mudou: false };
			case "falha-persistencia":
				return { ok: false, motivo: "persistencia", mensagem: commit.mensagem };
			case "congelado":
				return { ok: false, motivo: "congelado", mensagem: this.congelamento?.mensagem ?? "Gravação pendente: toque em Tentar novamente." };
			case "bloqueado":
				return { ok: false, motivo: "bloqueado", mensagem: "O data.json está bloqueado (veja os avisos do Study RPG)." };
			case "encerrado":
				return { ok: false, motivo: "encerrado", mensagem: "O plugin foi descarregado." };
		}
	}

	/** Despacho de rotina (espelho de `despachar`, com o commit atômico próprio). */
	private async despacharRotina(acao: AcaoRotina): Promise<ResultadoComando> {
		const commit = await this.mutationQueue.executar(() => this.commitarRotina(acao));
		switch (commit.tipo) {
			case "ok":
				if (commit.res.effects.some((e) => e.tipo === "PROCESSAR_OUTBOX")) void this.processarOutbox();
				return { ok: true, mudou: true };
			case "sem-mudanca":
				return { ok: true, mudou: false };
			case "falha-persistencia":
				return { ok: false, motivo: "persistencia", mensagem: commit.mensagem };
			case "congelado":
				return { ok: false, motivo: "congelado", mensagem: this.congelamento?.mensagem ?? "Gravação pendente: toque em Tentar novamente." };
			case "bloqueado":
				return { ok: false, motivo: "bloqueado", mensagem: "O data.json está bloqueado (veja os avisos do Study RPG)." };
			case "encerrado":
				return { ok: false, motivo: "encerrado", mensagem: "O plugin foi descarregado." };
		}
	}

	/**
	 * Commit atômico da rotina: sessão + outbox + `recompensasAplicadasIds`
	 * num ÚNICO `saveData` (`salvarTransacional`). Falha ⇒ nada é confirmado
	 * e o gesto pode ser repetido (o motor é idempotente por `eventId`).
	 */
	private async commitarRotina(acao: AcaoRotina): Promise<CommitRotina> {
		if (this.encerrado) return { tipo: "encerrado" };
		if (this.motor.bloqueado) return { tipo: "bloqueado" };
		if (this.congelamento) return { tipo: "congelado" };
		const d = this.motor.dados;
		const sessao = d.sessoesRotina[acao.sessionId] ?? null;
		const res = dispatchRotina(sessao, d.outbox, d.recompensasAplicadasIds, acao);
		if (!res.stateChanged) return { tipo: "sem-mudanca", res };
		try {
			await this.motor.storage.salvarTransacional(() => {
				const vivo = this.motor.dados;
				const sessoesRotina = { ...vivo.sessoesRotina };
				if (res.nextSessao) sessoesRotina[res.nextSessao.sessionId] = res.nextSessao;
				const todos: Partial<DadosPlugin> = {
					sessoesRotina,
					outbox: res.nextOutbox,
					recompensasAplicadasIds: res.nextAplicadas,
				};
				return {
					dados: { ...vivo, ...todos },
					confirmar: () => {
						Object.assign(vivo, todos);
					},
				};
			});
		} catch (erro) {
			const mensagem = `Não foi possível gravar o progresso do Treino & Rotina (${descreverErro(erro)}). Nada foi confirmado; toque em Tentar novamente.`;
			this.congelar(mensagem, null);
			return { tipo: "falha-persistencia", mensagem };
		}
		this.avisarMudanca();
		return { tipo: "ok", res };
	}

	private rotear(alvo: AlvoKF, acao: EngineAction): { estado: KumonFeynmanSaveState | null; modulo: ModuloProgressState | null } {
		const d = this.motor.dados;
		if ("notaPath" in alvo) {
			const estado = d.kumonFeynman[alvo.notaPath] ?? null;
			const materiaModulo = acao.tipo === "INICIAR_BLOCO" ? acao.materiaModulo : estado?.materiaModulo;
			return { estado, modulo: materiaModulo ? (d.moduloProgress[materiaModulo] ?? null) : null };
		}
		if ("materiaModulo" in alvo) return { estado: null, modulo: d.moduloProgress[alvo.materiaModulo] ?? null };
		return { estado: null, modulo: null };
	}

	private alvoDoEscopo(escopo: EscopoEfeito): AlvoKF {
		if (escopo.startsWith("SESSION:")) {
			const sessionId = escopo.slice("SESSION:".length);
			const estado = Object.values(this.motor.dados.kumonFeynman).find((e) => e.sessionId === sessionId);
			return estado ? { notaPath: estado.notaPath } : { global: true };
		}
		if (escopo.startsWith("MODULE:")) return { materiaModulo: escopo.slice("MODULE:".length) };
		return { global: true };
	}

	/**
	 * `dispatch → PERSISTIR_ESTADO → memória`. SEMPRE dentro da `mutationQueue`. O snapshot COMPLETO do `data.json`
	 * é montado a partir do estado vivo no instante da gravação (`salvarTransacional`) e só é aplicado em memória
	 * depois da confirmação. Falha ⇒ nada muda, a outbox para e as mutações ficam congeladas até RETENTAR.
	 * `extra` (recompensas `xp`/`hpPercentual`) entra no MESMO commit atômico.
	 */
	private async commitar(acao: EngineAction, alvo: AlvoKF, extra?: (vivo: DadosPlugin) => Partial<DadosPlugin>): Promise<Commit> {
		if (this.encerrado) return { tipo: "encerrado" };
		if (this.motor.bloqueado) return { tipo: "bloqueado" };
		if (this.congelamento) return { tipo: "congelado" };
		const d = this.motor.dados;
		const { estado, modulo } = this.rotear(alvo, acao);
		const res = dispatch(estado, modulo, d.outbox, { recompensasAplicadasIds: d.recompensasAplicadasIds }, acao, {
			nowIso: this.agora().toISOString(),
			generateId: this.gerarId,
		});
		this.registrarErros(res);
		if (!res.stateChanged) {
			if (res.effects.length > 0) this.avisarMudanca();
			return { tipo: "sem-mudanca", res };
		}
		const campos: Partial<DadosPlugin> = { outbox: res.nextOutbox, recompensasAplicadasIds: res.nextRecompensasAplicadasIds };
		if (res.nextState) campos.kumonFeynman = { ...d.kumonFeynman, [res.nextState.notaPath]: res.nextState };
		if (res.nextModuloState) campos.moduloProgress = { ...d.moduloProgress, [res.nextModuloState.materiaModulo]: res.nextModuloState };
		try {
			await this.motor.storage.salvarTransacional(() => {
				const vivo = this.motor.dados;
				const todos: Partial<DadosPlugin> = { ...campos, ...(extra ? extra(vivo) : {}) };
				return {
					dados: { ...vivo, ...todos },
					confirmar: () => {
						Object.assign(vivo, todos);
					},
				};
			});
		} catch (erro) {
			const mensagem = `Não foi possível gravar o progresso do Tutor (${descreverErro(erro)}). Nada foi confirmado; toque em Tentar novamente.`;
			// Commit de recompensa (`extra`): o RETENTAR só regrava o estado confirmado — o efeito continua PENDENTE e é
			// reexecutado pela drenagem (repetir `EFEITO_CONCLUIDO` sem o `extra` podaria a recompensa sem aplicá-la).
			this.congelar(mensagem, extra ? null : { acao, alvo });
			return { tipo: "falha-persistencia", mensagem };
		}
		this.limparErrosResolvidos();
		this.avisarMudanca();
		return { tipo: "ok", res };
	}

	private congelar(mensagem: string, repeticao: Repeticao | null): void {
		this.congelamento = { mensagem, repeticao };
		this.notify(`Study RPG: ${mensagem}`);
		this.avisarMudanca();
	}

	private registrarErros(res: EngineResultSemSessao): void {
		for (const efeito of res.effects) {
			if (efeito.tipo !== "EXIBIR_ERRO_TECNICO") continue;
			if (efeito.effectId !== undefined) {
				this.erros.set(efeito.effectId, { chave: efeito.effectId, effectId: efeito.effectId, mensagem: efeito.mensagem, bloqueado: true });
			} else {
				const chave = `geral:${++this.contadorErrosGerais}`;
				this.erros.set(chave, { chave, mensagem: efeito.mensagem, bloqueado: false });
			}
		}
	}

	/** Mensagens de efeitos que já saíram da outbox (concluídos/podados) deixam de ser exibidas. */
	private limparErrosResolvidos(): void {
		const ativos = new Set(this.motor.dados.outbox.map((e) => e.effectId));
		for (const [chave, erro] of this.erros) if (erro.effectId !== undefined && !ativos.has(erro.effectId)) this.erros.delete(chave);
	}

	private avisarMudanca(): void {
		this.motor.emitirMudanca();
		for (const ouvinte of [...this.ouvintes]) {
			try {
				ouvinte();
			} catch (erro) {
				console.error("Study RPG: erro em ouvinte do Tutor", erro);
			}
		}
	}

	/* --------------------------------- Outbox ---------------------------------- */

	/** Drena a outbox: executa, em ordem e um por vez, cada efeito `PENDENTE` (por `effectId`). */
	processarOutbox(): Promise<void> {
		if (this.drenagem) {
			this.redrenar = true;
			return this.drenagem;
		}
		this.drenagem = this.drenar().finally(() => {
			this.drenagem = null;
		});
		return this.drenagem;
	}

	private async drenar(): Promise<void> {
		do {
			this.redrenar = false;
			this.adiados.clear();
			for (let passo = 0; passo < PASSOS_MAXIMOS_POR_DRENAGEM; passo++) {
				if (this.encerrado || this.congelamento || this.motor.bloqueado) return;
				const efeito = this.motor.dados.outbox.find((e) => e.status === "PENDENTE" && !this.adiados.has(e.effectId));
				if (!efeito) break;
				try {
					await this.executarEfeito(efeito);
				} catch (erro) {
					// Defesa: nada aqui deveria lançar; se lançar, o efeito é tratado como falha técnica isolada.
					console.error("Study RPG: erro inesperado ao executar efeito", erro);
					await this.falharEfeito(efeito.effectId, "REDE", descreverErro(erro));
				}
			}
		} while (this.redrenar && !this.encerrado && !this.congelamento);
		if (this.adiados.size > 0) this.agendarRedrenagem();
		else this.adiamentosSeguidos = 0;
	}

	private agendarRedrenagem(): void {
		if (this.encerrado || this.cancelarAgendamento) return;
		const espera = Math.min(ESPERA_ADIAMENTO_MAXIMA_MS, ESPERA_ADIAMENTO_MS * 2 ** Math.min(this.adiamentosSeguidos, 5));
		this.adiamentosSeguidos++;
		this.cancelarAgendamento = this.agendar(() => {
			this.cancelarAgendamento = null;
			void this.processarOutbox();
		}, espera);
	}

	private async executarEfeito(efeito: PendingEffect): Promise<void> {
		this.executando = efeito.effectId;
		this.avisarMudanca();
		try {
			if (efeito.tipo === "CHAMAR_IA") await this.executarChamada(efeito);
			else if (efeito.tipo === "ATUALIZAR_FRONTMATTER") await this.executarEscrita(efeito, efeito.payload.notaPath, () => escreverFrontmatterKF(this.motor.storage, efeito.payload));
			else await this.executarRecompensa(efeito);
		} finally {
			this.executando = null;
			this.avisarMudanca();
		}
	}

	private async hidratar(payload: ChamadaIAPayload): Promise<HidratacaoChamada> {
		if (payload.operacao === "avaliarCacaErro" || payload.operacao === "avaliarSimuladoModulo") return {};
		if (payload.operacao === "gerarGateModulo") {
			const textosNotas: Record<string, string> = {};
			for (const nota of payload.args.notasModulo) textosNotas[nota.path] = await lerTextoOuVazio(this.motor, nota.path);
			return { textosNotas };
		}
		const textoNota = await lerTextoParaIA(this.motor, payload.args.notaPath);
		if (payload.operacao !== "gerarBateria") return { textoNota };
		const textosNotas: Record<string, string> = {};
		for (const slot of payload.args.slotsIntercalados) textosNotas[slot.notaOrigemPath] = await lerTextoOuVazio(this.motor, slot.notaOrigemPath);
		return { textoNota, textosNotas };
	}

	private async executarChamada(efeito: Extract<PendingEffect, { tipo: "CHAMAR_IA" }>): Promise<void> {
		let hidratacao: HidratacaoChamada;
		try {
			hidratacao = await this.hidratar(efeito.payload);
		} catch (erro) {
			await this.falharEfeito(efeito.effectId, "REDE", `não foi possível ler a nota (${descreverErro(erro)})`);
			return;
		}
		const resultado = await executarChamadaKF(this.ia, efeito.effectId, efeito.payload, hidratacao);
		if (this.encerrado) return;
		if (resultado.ok) await this.commitarResultado(efeito, resultado.acao);
		else if (resultado.transitoria) this.adiados.add(efeito.effectId);
		else await this.falharEfeito(efeito.effectId, resultado.causa, resultado.mensagem);
	}

	/**
	 * Commit coordenado (DELTA_SPEC §6.1.3), dentro da fila: valida `effectId` + escopo, aplica a action de resultado,
	 * poda o efeito original e persiste — num único commit. Resultado tardio/duplicado (efeito já fora da outbox ou
	 * de outro ciclo) é descartado. Se o motor recusar um resultado e o efeito continuar PENDENTE, a resposta não
	 * cabe no estado atual: vira falha técnica `SCHEMA` (nunca um laço de reexecução).
	 */
	private async commitarResultado(efeito: Extract<PendingEffect, { tipo: "CHAMAR_IA" }>, acao: EngineAction): Promise<void> {
		await this.mutationQueue.executar(async () => {
			const vivo = this.motor.dados.outbox.find((e) => e.effectId === efeito.effectId);
			if (!vivo || vivo.tipo !== "CHAMAR_IA" || vivo.status !== "PENDENTE") return;
			if (!escopoConfere(vivo.payload, acao)) return;
			const commit = await this.commitar(acao, this.alvoDoEscopo(vivo.scope));
			if (commit.tipo !== "ok" && commit.tipo !== "sem-mudanca") return;
			const ainda = this.motor.dados.outbox.find((e) => e.effectId === efeito.effectId && e.status === "PENDENTE");
			if (ainda) await this.falharEfeitoNaFila(efeito.effectId, "SCHEMA", "a resposta da IA não corresponde ao estado atual da sessão");
		});
	}

	/** `ATUALIZAR_FRONTMATTER` / `srpg_dominio`: o efeito só conclui DEPOIS da escrita confirmada no arquivo. */
	private async executarEscrita(efeito: PendingEffect, notaPath: string, escrever: () => Promise<void>): Promise<void> {
		let existe: boolean | null = null;
		try {
			existe = await this.motor.storage.fileExists(notaPath);
		} catch {
			existe = null;
		}
		if (existe === false) {
			// Nota comprovadamente apagada/renomeada: não há destino a atualizar (como na reconciliação clássica).
			this.notify(`Study RPG: "${notaPath}" não existe mais; a atualização pendente do Tutor foi descartada.`);
		} else {
			try {
				await escrever();
			} catch (erro) {
				await this.falharEfeito(efeito.effectId, "REDE", `não foi possível atualizar "${notaPath}" (${descreverErro(erro)})`);
				return;
			}
		}
		await this.mutationQueue.executar(() => this.commitar({ tipo: "EFEITO_CONCLUIDO", effectId: efeito.effectId }, this.alvoDoEscopo(efeito.scope)));
	}

	/**
	 * `APLICAR_RECOMPENSA` (DELTA_SPEC §6.1.4): `srpg_dominio` ⇒ escrita monotônica no frontmatter; `xp`/`hpPercentual`
	 * ⇒ aplicados no `data.json` no MESMO commit que registra `recompensaChave` (chave já aplicada ⇒ só poda). Roda com
	 * exclusividade na fila de transações clássicas e é adiado enquanto houver transação v1 pendente, cujo snapshot
	 * absoluto sobrescreveria o XP somado aqui.
	 */
	private async executarRecompensa(efeito: Extract<PendingEffect, { tipo: "APLICAR_RECOMPENSA" }>): Promise<void> {
		const payload = efeito.payload;
		if (payload.campo === "srpg_dominio") {
			await this.executarEscrita(efeito, payload.notaPath, () => escreverDominioKF(this.motor.storage, payload.notaPath, payload.valorFinal));
			return;
		}
		await this.motor.executarExclusivo(async () => {
			if (this.motor.dados.transacoesPendentes.length > 0) {
				this.adiados.add(efeito.effectId);
				return;
			}
			await this.mutationQueue.executar(async () => {
				const vivo = this.motor.dados.outbox.find((e) => e.effectId === efeito.effectId);
				if (!vivo || vivo.status !== "PENDENTE") return;
				const jaAplicada = this.motor.dados.recompensasAplicadasIds.includes(efeito.recompensaChave);
				// Teto idempotente de XP visual no DESTINO (v1.3.0, Fase 3): quando
				// 5 XP visuais distintos já foram aplicados neste dia, o efeito é
				// podado SEM aplicar (mesma semântica de "chave já aplicada") — a
				// guarda do motor ao enfileirar não basta para efeitos que já
				// estavam na outbox. A contagem usa só chaves APLICADAS: a
				// drenagem é serial, então cada commit vê o total atualizado.
				const diaVisual = extrairDiaChaveXpVisual(efeito.recompensaChave);
				const tetoVisual =
					diaVisual !== null && contarXpVisualNoDia(this.motor.dados.recompensasAplicadasIds, diaVisual) >= MAX_BONUS_VISUAL_POR_DIA;
				await this.commitar(
					{ tipo: "EFEITO_CONCLUIDO", effectId: efeito.effectId },
					this.alvoDoEscopo(efeito.scope),
					jaAplicada || tetoVisual ? undefined : (d) => this.camposDaRecompensa(d, efeito),
				);
			});
		});
	}

	private camposDaRecompensa(d: DadosPlugin, efeito: Extract<PendingEffect, { tipo: "APLICAR_RECOMPENSA" }>): Partial<DadosPlugin> {
		const payload = efeito.payload;
		if (payload.campo === "xp") {
			const delta = Math.max(0, Math.trunc(payload.xpDelta));
			const xpGeral = d.xpGeral + delta;
			// XP de rotina (`diaCivil` = `civilStartDate` da sessão): o streak é
			// avaliado NESSA data — nunca no dia da drenagem. Só avança quando
			// a data é >= `ultimoEstudo` (um dia já contabilizado depois dela
			// não volta atrás); sem `diaCivil`, o comportamento é o de antes.
			let streakDias = d.streakDias;
			let ultimoEstudo = d.ultimoEstudo;
			let escudosBase = d.escudos;
			if (payload.diaCivil && parseDataCivil(payload.diaCivil) && (d.ultimoEstudo === null || payload.diaCivil >= d.ultimoEstudo)) {
				const avaliado = avaliarStreak(
					{ streakDias: d.streakDias, ultimoEstudo: d.ultimoEstudo, escudos: d.escudos, diaFolgaSemana: d.diaFolgaSemana },
					payload.diaCivil,
				);
				streakDias = avaliado.streakDias;
				ultimoEstudo = avaliado.ultimoEstudo;
				escudosBase = avaliado.escudos;
			}
			const escudos = aplicarMarcosEscudo(xpGeral, d.ultimoMarcoEscudoXp, escudosBase);
			const campos: Partial<DadosPlugin> = {
				xpGeral,
				escudos: escudos.escudos,
				ultimoMarcoEscudoXp: escudos.ultimoMarcoEscudoXp,
				streakDias,
				ultimoEstudo,
			};
			const materiaModulo = payload.materiaModulo ?? this.materiaModuloDoEscopo(efeito.scope);
			const materia = materiaModulo ? materiaDoModulo(materiaModulo) : null;
			if (materia !== null && nomeMateriaValido(materia)) {
				const anterior = Object.prototype.hasOwnProperty.call(d.materias, materia) ? d.materias[materia].xp : 0;
				campos.materias = { ...d.materias, [materia]: { xp: anterior + delta } };
			}
			return campos;
		}
		if (payload.campo === "hpPercentual") {
			const alvo = this.alvoDoEscopo(efeito.scope);
			const notaPath = payload.notaPath ?? ("notaPath" in alvo ? alvo.notaPath : null);
			if (!notaPath) return {};
			return { hpKumonFeynman: { ...d.hpKumonFeynman, [notaPath]: payload.hpAlvoPercentual } };
		}
		return {};
	}

	private materiaModuloDoEscopo(escopo: EscopoEfeito): string | null {
		if (escopo.startsWith("MODULE:")) return escopo.slice("MODULE:".length);
		const alvo = this.alvoDoEscopo(escopo);
		return "notaPath" in alvo ? (this.estado(alvo.notaPath)?.materiaModulo ?? null) : null;
	}

	private async falharEfeito(effectId: string, motivo: MotivoFalhaTecnica, mensagem: string): Promise<void> {
		await this.mutationQueue.executar(() => this.falharEfeitoNaFila(effectId, motivo, mensagem));
	}

	/**
	 * `EFEITO_FALHOU` (isolado do estado pedagógico). Enquanto o efeito tiver menos de 3 falhas consecutivas, a
	 * execução automática continua (`RETENTAR_EFEITO` imediato); com 3 ele fica `FALHOU`, bloqueado até o clique.
	 */
	private async falharEfeitoNaFila(effectId: string, motivo: MotivoFalhaTecnica, mensagem: string): Promise<void> {
		const efeito = this.motor.dados.outbox.find((e) => e.effectId === effectId);
		if (!efeito) return;
		const commit = await this.commitar({ tipo: "EFEITO_FALHOU", effectId, motivo, mensagem }, this.alvoDoEscopo(efeito.scope));
		if (commit.tipo !== "ok") return;
		const atualizado = this.motor.dados.outbox.find((e) => e.effectId === effectId);
		if (atualizado && atualizado.status === "FALHOU" && atualizado.tentativasTecnicas < CAP_TENTATIVAS_TECNICAS) {
			await this.commitar({ tipo: "RETENTAR_EFEITO", effectId }, this.alvoDoEscopo(atualizado.scope));
		}
	}
}

/** A action de resultado pertence ao mesmo escopo (sessão/ciclo) do efeito que a originou? */
function escopoConfere(payload: ChamadaIAPayload, acao: EngineAction): boolean {
	const sessionId = (acao as { sessionId?: unknown }).sessionId;
	const gateCycleId = (acao as { gateCycleId?: unknown }).gateCycleId;
	if ("sessionId" in payload) return sessionId === payload.sessionId;
	return gateCycleId === payload.gateCycleId;
}
