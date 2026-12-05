/**
 * Motor Determinístico Local do Tutor Kumon-Feynman (DELTA_SPEC §1.1) — ÚNICA autoridade de transições de fase,
 * tentativas, caps, substituições, metas, Mecânica/Conceito, XP/HP/Domínio, Gate e idempotência.
 *
 * `dispatch` é 100% PURO: não importa `ai.ts` nem APIs do Obsidian, não lê relógio nem gera aleatoriedade (tempo e
 * ids chegam por `deps`; sem `deps`, usa o `ultimaAtualizacao` anterior e um gerador determinístico derivado das
 * entradas) e nunca altera as entradas (trabalha sobre clones). Efeitos externos saem SOMENTE pela outbox.
 */

import type {
	EngineAction,
	EngineContext,
	EngineEffect,
	KumonFeynmanSaveState,
	ModuloProgressState,
	PendingEffect,
	TipoAcao,
} from "./types";
import {
	bateriaGerada,
	itemSubstitutoGerado,
	pedirDicaSlot,
	resultadoAvaliacaoItem,
	resultadoPreExecucao,
	submeterPreExecucao,
	submeterRespostaItem,
} from "./engine-bateria";
import { gateGerado, resultadoCacaErro, resultadoSimuladoModulo, submeterCacaErro, submeterSimuladoModulo } from "./engine-gate";
import { avaliarProvaProficiencia } from "./engine-proficiencia";
import { registrarVisualizacao3d } from "./engine-visual";
import {
	concluirPonte,
	diagnosticoGerado,
	iniciarBloco,
	iniciarRecuperacao,
	ponteGerada,
	resultadoDiagnostico,
	resultadoFeynman,
	submeterDiagnostico,
	submeterFeynman,
	submeterMicrocheckPonte,
	variacaoFeynmanGerada,
} from "./engine-sessao";
import { CAP_TENTATIVAS_TECNICAS, clonar, fnv1a32, registrarAplicada, type Rascunho } from "./engine-util";

export { computeProficiencyDistribution } from "./engine-proficiencia";
export type { DistribuicaoProficiencia, QuestaoDistribuida } from "./engine-proficiencia";
export {
	CAP_TENTATIVAS_TECNICAS,
	MARCADOR_PEDIDO_DE_DICA,
	PERGUNTAS_FEYNMAN_FIXAS,
	detectarModoDenso,
	fnv1a32,
	hashQuestao,
	normalizarEnunciado,
	planejarIntercalacao,
} from "./engine-util";
export { moduloPadrao } from "./engine-gate";

export interface EngineDeps {
	nowIso?: string;
	generateId?: () => string;
}

/** `EngineResult` da DELTA_SPEC §1.1. */
export interface EngineResult {
	stateChanged: boolean;
	nextState: KumonFeynmanSaveState;
	nextModuloState?: ModuloProgressState;
	nextOutbox: PendingEffect[];
	nextRecompensasAplicadasIds: string[];
	effects: EngineEffect[];
}

/** Variante para ações de escopo de módulo/global despachadas sem sessão carregada (`state === null`). */
export interface EngineResultSemSessao extends Omit<EngineResult, "nextState"> {
	nextState: KumonFeynmanSaveState | null;
}

type Redutor<T extends TipoAcao> = (r: Rascunho, acao: Extract<EngineAction, { tipo: T }>) => void;

/* ----------------------------- Efeitos externos ---------------------------- */

/** Poda incondicional (§3.5): o efeito sai da outbox; recompensa confirmada entra em `recompensasAplicadasIds`. */
function efeitoConcluido(r: Rascunho, a: Extract<EngineAction, { tipo: "EFEITO_CONCLUIDO" }>): void {
	const indice = r.outbox.findIndex((e) => e.effectId === a.effectId);
	if (indice < 0) return;
	const [efeito] = r.outbox.splice(indice, 1);
	if (efeito.tipo === "APLICAR_RECOMPENSA") registrarAplicada(r, efeito.recompensaChave);
}

const DESCRICAO_MOTIVO: Readonly<Record<string, string>> = {
	REDE: "falha de rede",
	SCHEMA: "resposta fora do formato esperado",
	TIMEOUT: "tempo esgotado",
};

/**
 * Falha técnica (§6.1.1): isolada do estado pedagógico. Só o próprio `PendingEffect` muda (`FALHOU`,
 * `tentativasTecnicas + 1`); com 3 falhas consecutivas fica bloqueado para execução automática.
 */
function efeitoFalhou(r: Rascunho, a: Extract<EngineAction, { tipo: "EFEITO_FALHOU" }>): void {
	const efeito = r.outbox.find((e) => e.effectId === a.effectId);
	if (!efeito || efeito.status !== "PENDENTE") return;
	efeito.status = "FALHOU";
	efeito.tentativasTecnicas += 1;
	const motivo = DESCRICAO_MOTIVO[a.motivo] ?? "falha técnica";
	const detalhe = typeof a.mensagem === "string" && a.mensagem.trim() !== "" ? `: ${a.mensagem.trim().slice(0, 300)}` : "";
	const bloqueado = efeito.tentativasTecnicas >= CAP_TENTATIVAS_TECNICAS;
	r.erros.push({
		tipo: "EXIBIR_ERRO_TECNICO",
		mensagem: `Falha técnica (${motivo}${detalhe}). Tentativa ${efeito.tentativasTecnicas}/${CAP_TENTATIVAS_TECNICAS}.${
			bloqueado ? " Execução automática bloqueada até você tocar em Tentar novamente." : ""
		} Seu progresso pedagógico não foi alterado.`,
		acaoPrimaria: "RETENTAR",
		effectId: efeito.effectId,
	});
}

/** `RETENTAR_EFEITO`: `FALHOU → PENDENTE` preservando `effectId` e `tentativasTecnicas`. */
function retentarEfeito(r: Rascunho, a: Extract<EngineAction, { tipo: "RETENTAR_EFEITO" }>): void {
	const efeito = r.outbox.find((e) => e.effectId === a.effectId);
	if (efeito && efeito.status === "FALHOU") efeito.status = "PENDENTE";
}

const REDUTORES: { [T in TipoAcao]: Redutor<T> } = {
	INICIAR_BLOCO: iniciarBloco,
	DIAGNOSTICO_GERADO: diagnosticoGerado,
	SUBMETER_DIAGNOSTICO: submeterDiagnostico,
	RESULTADO_DIAGNOSTICO: resultadoDiagnostico,
	PONTE_GERADA: ponteGerada,
	SUBMETER_MICROCHECK_PONTE: submeterMicrocheckPonte,
	CONCLUIR_PONTE: concluirPonte,
	BATERIA_GERADA: bateriaGerada,
	SUBMETER_PRE_EXECUCAO: submeterPreExecucao,
	RESULTADO_PRE_EXECUCAO: resultadoPreExecucao,
	PEDIR_DICA_SLOT: (r) => pedirDicaSlot(r),
	SUBMETER_RESPOSTA_ITEM: submeterRespostaItem,
	RESULTADO_AVALIACAO_ITEM: resultadoAvaliacaoItem,
	ITEM_SUBSTITUTO_GERADO: itemSubstitutoGerado,
	SUBMETER_FEYNMAN: submeterFeynman,
	RESULTADO_FEYNMAN: resultadoFeynman,
	INICIAR_RECUPERACAO: iniciarRecuperacao,
	VARIACAO_FEYNMAN_GERADA: variacaoFeynmanGerada,
	GATE_GERADO: gateGerado,
	SUBMETER_CACA_ERRO: submeterCacaErro,
	RESULTADO_CACA_ERRO: resultadoCacaErro,
	SUBMETER_SIMULADO_MODULO: submeterSimuladoModulo,
	RESULTADO_SIMULADO_MODULO: resultadoSimuladoModulo,
	AVALIAR_PROVA_PROFICIENCIA: avaliarProvaProficiencia,
	REGISTRAR_VISUALIZACAO_3D: registrarVisualizacao3d,
	RETENTAR_EFEITO: retentarEfeito,
	EFEITO_CONCLUIDO: efeitoConcluido,
	EFEITO_FALHOU: efeitoFalhou,
};

/* -------------------------------- dispatch --------------------------------- */

function geradorDeterministico(semente: string): () => string {
	const base = fnv1a32(semente).toString(36);
	let contador = 0;
	return () => `kf-${base}-${(contador++).toString(36)}`;
}

function json(valor: unknown): string {
	return JSON.stringify(valor ?? null);
}

export function dispatch(
	state: KumonFeynmanSaveState,
	moduloState: ModuloProgressState | null | undefined,
	outbox: readonly PendingEffect[],
	globalCtx: EngineContext,
	action: EngineAction,
	deps?: EngineDeps,
): EngineResult;
export function dispatch(
	state: KumonFeynmanSaveState | null | undefined,
	moduloState: ModuloProgressState | null | undefined,
	outbox: readonly PendingEffect[],
	globalCtx: EngineContext,
	action: EngineAction,
	deps?: EngineDeps,
): EngineResultSemSessao;
export function dispatch(
	state: KumonFeynmanSaveState | null | undefined,
	moduloState: ModuloProgressState | null | undefined,
	outbox: readonly PendingEffect[],
	globalCtx: EngineContext,
	action: EngineAction,
	deps?: EngineDeps,
): EngineResultSemSessao {
	const estadoEntrada = state ?? null;
	const moduloEntrada = moduloState ?? null;
	const outboxEntrada = Array.isArray(outbox) ? outbox : [];
	const aplicadasEntrada = Array.isArray(globalCtx?.recompensasAplicadasIds) ? globalCtx.recompensasAplicadasIds : [];
	const r: Rascunho = {
		estado: clonar(estadoEntrada),
		modulo: clonar(moduloEntrada),
		outbox: clonar([...outboxEntrada]),
		aplicadas: [...aplicadasEntrada],
		erros: [],
		nowIso: typeof deps?.nowIso === "string" && deps.nowIso !== "" ? deps.nowIso : (estadoEntrada?.ultimaAtualizacao ?? ""),
		gerarId: deps?.generateId ?? geradorDeterministico(json([estadoEntrada, moduloEntrada, outboxEntrada, action])),
	};
	const semMudanca = (effects: EngineEffect[]): EngineResultSemSessao => ({
		stateChanged: false,
		nextState: estadoEntrada,
		...(moduloEntrada ? { nextModuloState: moduloEntrada } : {}),
		nextOutbox: [...outboxEntrada],
		nextRecompensasAplicadasIds: [...aplicadasEntrada],
		effects,
	});

	const redutor = typeof action === "object" && action !== null ? (REDUTORES as Record<string, unknown>)[action.tipo] : undefined;
	if (typeof redutor !== "function") return semMudanca([]);
	try {
		(redutor as (rascunho: Rascunho, acao: EngineAction) => void)(r, action);
	} catch (erro) {
		// Defesa em profundidade: uma exceção nunca produz estado parcial.
		const mensagem = erro instanceof Error ? erro.message : String(erro);
		return semMudanca([{ tipo: "EXIBIR_ERRO_TECNICO", mensagem: `Erro interno do motor: ${mensagem}`, acaoPrimaria: "RETENTAR" }]);
	}

	const estadoMudou = json(r.estado) !== json(estadoEntrada);
	if (estadoMudou && r.estado && r.nowIso !== "") r.estado.ultimaAtualizacao = r.nowIso;
	const stateChanged =
		estadoMudou || json(r.modulo) !== json(moduloEntrada) || json(r.outbox) !== json(outboxEntrada) || json(r.aplicadas) !== json(aplicadasEntrada);
	if (!stateChanged) return semMudanca(r.erros);

	const effects: EngineEffect[] = [{ tipo: "PERSISTIR_ESTADO" }];
	if (r.outbox.some((e) => e.status === "PENDENTE")) effects.push({ tipo: "PROCESSAR_OUTBOX" });
	effects.push(...r.erros);
	return {
		stateChanged: true,
		nextState: r.estado,
		...(r.modulo ? { nextModuloState: r.modulo } : {}),
		nextOutbox: r.outbox,
		nextRecompensasAplicadasIds: r.aplicadas,
		effects,
	};
}
