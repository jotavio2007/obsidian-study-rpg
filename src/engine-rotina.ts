/**
 * Motor de Treino & Rotina (v1.3.0, Fase 4 — PROMPT v55).
 *
 * `dispatchRotina(sessao, outbox, aplicadas, acao)` é 100% PURO: zero I/O,
 * rede, timers ou APIs do Obsidian; datas civis estritas via `src/dates.ts`
 * (nunca `toISOString()`); tempo e identificadores chegam pela action.
 *
 * Sessão (`SessaoRotina`, definida em `src/types.ts`): `sessionId`,
 * `startedAtMs`, `civilStartDate` IMUTÁVEL (a data civil de início, no
 * `referenceTimezone` do dispositivo), `state` (`active` | `paused` |
 * `completed` | `abandoned`) e `processedEventIds`. XP e streak são
 * contabilizados SEMPRE na `civilStartDate` — o efeito de recompensa carrega
 * `diaCivil: civilStartDate` e o destino (`ControladorKF.executarRecompensa`)
 * avalia o streak nessa data.
 *
 * XP NUNCA é escrito direto: eventos viram `APLICAR_RECOMPENSA` na outbox
 * com `effectId` determinístico `rotina:<sessionId>:<eventId>` (e a mesma
 * string como `recompensaChave`, para a idempotência do destino). O motor
 * marca o evento em `processedEventIds` no MESMO despacho que enfileira o
 * efeito — no caminho atômico do controller os dois vão no mesmo commit
 * durável; no fallback não-atômico (`src/rotina-persistencia.ts`) a outbox é
 * persistida ANTES da marcação. A recuperação é segura nos dois sentidos:
 * se o efeito já está na outbox ou a chave já foi aplicada, o redespacho do
 * mesmo evento marca o evento como processado SEM enfileirar de novo.
 *
 * Eventos conhecidos (contrato com o modal e com a recuperação — ver
 * `xpDoEventoRotina`): `serie-<n>` (uma série registrada, 5 XP, máx. 10 por
 * sessão) e `conclusao` (treino concluído, 20 XP, uma vez). `EVENTO_ROTINA`
 * aceita qualquer `eventId` válido, mas o XP é limitado a 0..50 por evento.
 */

import { parseDataCivil } from "./dates";
import { clonar } from "./engine-util";
import type { AcaoRotina, EngineEffect, PendingEffect, SessaoRotina } from "./types";

/** XP de uma série registrada no treino. */
export const XP_SERIE_ROTINA = 5;
/** XP da conclusão do treino. */
export const XP_CONCLUSAO_ROTINA = 20;
/** Máximo de séries com XP por sessão (proteção contra toque repetido). */
export const MAX_SERIES_ROTINA_POR_SESSAO = 10;
/** Teto de XP de um único evento de rotina. */
export const MAX_XP_EVENTO_ROTINA = 50;
/** Prefixo dos eventos de série (`serie-1`, `serie-2`, …). */
export const PREFIXO_EVENTO_SERIE = "serie-";
/** Evento da conclusão do treino. */
export const EVENTO_CONCLUSAO_ROTINA = "conclusao";
/** Gramática de `eventId` de rotina: `[A-Za-z0-9_-]{1,64}`. */
export const EVENTO_ROTINA_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

/** `effectId` (e `recompensaChave`) determinístico de um evento de rotina. */
export function effectIdRotina(sessionId: string, eventId: string): string {
	return `rotina:${sessionId}:${eventId}`;
}

/**
 * XP do evento pelo nome (contrato do modal e da recuperação): `conclusao`
 * vale 20, `serie-<n>` vale 5; qualquer outro nome devolve `null` (a
 * recuperação não consegue recriar o efeito sem saber o XP).
 */
export function xpDoEventoRotina(eventId: string): number | null {
	if (eventId === EVENTO_CONCLUSAO_ROTINA) return XP_CONCLUSAO_ROTINA;
	if (/^serie-\d+$/.test(eventId)) return XP_SERIE_ROTINA;
	return null;
}

/** Sessão de Treino & Rotina ativa (ou pausada) mais recente, ou `null`. */
export function sessaoRotinaAtiva(sessoes: Readonly<Record<string, SessaoRotina>>): SessaoRotina | null {
	let ativa: SessaoRotina | null = null;
	for (const sessao of Object.values(sessoes)) {
		if (sessao.state !== "active" && sessao.state !== "paused") continue;
		if (ativa === null || sessao.startedAtMs > ativa.startedAtMs) ativa = sessao;
	}
	return ativa;
}

/** Resultado de `dispatchRotina` (mesma forma do motor do Tutor, sem módulo). */
export interface ResultadoRotina {
	stateChanged: boolean;
	nextSessao: SessaoRotina | null;
	nextOutbox: PendingEffect[];
	nextAplicadas: string[];
	effects: EngineEffect[];
}

interface RascunhoRotina {
	sessao: SessaoRotina | null;
	outbox: PendingEffect[];
	aplicadas: string[];
	erros: EngineEffect[];
}

function sessaoValida(sessao: SessaoRotina): boolean {
	return (
		typeof sessao.sessionId === "string" &&
		sessao.sessionId !== "" &&
		typeof sessao.startedAtMs === "number" &&
		Number.isFinite(sessao.startedAtMs) &&
		sessao.startedAtMs >= 0 &&
		parseDataCivil(sessao.civilStartDate) !== null &&
		typeof sessao.referenceTimezone === "string" &&
		sessao.referenceTimezone !== ""
	);
}

function eventoValido(eventId: unknown, xpDelta: unknown): eventId is string {
	return (
		typeof eventId === "string" &&
		EVENTO_ROTINA_REGEX.test(eventId) &&
		typeof xpDelta === "number" &&
		Number.isInteger(xpDelta) &&
		xpDelta >= 0 &&
		xpDelta <= MAX_XP_EVENTO_ROTINA
	);
}

/**
 * Marca o evento como processado e enfileira a recompensa — SÓ se o efeito
 * ainda não está na outbox e a chave ainda não foi aplicada (o redespacho
 * após um crash marca o evento sem duplicar o XP). `false` quando o evento
 * já estava processado ou a série estourou o teto da sessão.
 */
function registrarEvento(r: RascunhoRotina, sessionId: string, eventId: string, xpDelta: number): boolean {
	const sessao = r.sessao;
	if (!sessao || sessao.sessionId !== sessionId) return false;
	if (sessao.state !== "active" && sessao.state !== "paused") return false;
	if (sessao.processedEventIds.includes(eventId)) return false;
	if (eventId.startsWith(PREFIXO_EVENTO_SERIE)) {
		const series = sessao.processedEventIds.filter((e) => e.startsWith(PREFIXO_EVENTO_SERIE)).length;
		if (series >= MAX_SERIES_ROTINA_POR_SESSAO) return false;
	}
	sessao.processedEventIds = [...sessao.processedEventIds, eventId];
	const effectId = effectIdRotina(sessionId, eventId);
	const jaNaOutbox = r.outbox.some((e) => e.effectId === effectId);
	const jaAplicada = r.aplicadas.includes(effectId);
	if (!jaNaOutbox && !jaAplicada && xpDelta > 0) {
		r.outbox.push({
			effectId,
			scope: "GLOBAL",
			tipo: "APLICAR_RECOMPENSA",
			payload: { campo: "xp", xpDelta, diaCivil: sessao.civilStartDate },
			status: "PENDENTE",
			tentativasTecnicas: 0,
			recompensaChave: effectId,
		});
	}
	return true;
}

function transicao(r: RascunhoRotina, sessionId: string, destino: SessaoRotina["state"]): boolean {
	const sessao = r.sessao;
	if (!sessao || sessao.sessionId !== sessionId) return false;
	if (sessao.state !== "active" && sessao.state !== "paused") return false;
	if (sessao.state === destino) return false;
	sessao.state = destino;
	return true;
}

/**
 * Despacho puro da rotina. As entradas nunca são alteradas (trabalha sobre
 * clones); uma action inválida ou sem efeito devolve `stateChanged: false`
 * com as entradas intactas. `sessao === null` só aceita `INICIAR_ROTINA`.
 */
export function dispatchRotina(
	sessao: SessaoRotina | null,
	outbox: readonly PendingEffect[],
	aplicadas: readonly string[],
	acao: AcaoRotina,
): ResultadoRotina {
	const sessaoEntrada = sessao ?? null;
	const outboxEntrada = Array.isArray(outbox) ? [...outbox] : [];
	const aplicadasEntrada = Array.isArray(aplicadas) ? [...aplicadas] : [];
	const semMudanca = (effects: EngineEffect[] = []): ResultadoRotina => ({
		stateChanged: false,
		nextSessao: sessaoEntrada,
		nextOutbox: [...outboxEntrada],
		nextAplicadas: [...aplicadasEntrada],
		effects,
	});

	const r: RascunhoRotina = {
		sessao: sessaoEntrada ? clonar(sessaoEntrada) : null,
		outbox: clonar(outboxEntrada),
		aplicadas: [...aplicadasEntrada],
		erros: [],
	};

	if (typeof acao !== "object" || acao === null || typeof acao.tipo !== "string") return semMudanca();
	let mudou = false;
	switch (acao.tipo) {
		case "INICIAR_ROTINA": {
			if (r.sessao && (r.sessao.state === "active" || r.sessao.state === "paused")) break;
			if (typeof acao.sessionId !== "string" || acao.sessionId === "") break;
			if (parseDataCivil(acao.civilStartDate) === null) break;
			if (typeof acao.startedAtMs !== "number" || !Number.isFinite(acao.startedAtMs) || acao.startedAtMs < 0) break;
			if (typeof acao.referenceTimezone !== "string" || acao.referenceTimezone === "") break;
			const nova: SessaoRotina = {
				sessionId: acao.sessionId,
				startedAtMs: acao.startedAtMs,
				civilStartDate: acao.civilStartDate,
				referenceTimezone: acao.referenceTimezone,
				state: "active",
				processedEventIds: [],
			};
			if (!sessaoValida(nova)) break;
			r.sessao = nova;
			mudou = true;
			break;
		}
		case "PAUSAR_ROTINA":
			mudou = transicao(r, acao.sessionId, "paused");
			break;
		case "RETOMAR_ROTINA":
			mudou = transicao(r, acao.sessionId, "active");
			break;
		case "CONCLUIR_ROTINA": {
			const evento = acao.eventoConclusao;
			if (evento !== undefined && !eventoValido(evento.eventId, evento.xpDelta)) break;
			// O evento é registrado ANTES da transição: `registrarEvento` só
			// aceita sessão ativa/pausada (depois de "completed" ele recusaria).
			if (evento !== undefined) registrarEvento(r, acao.sessionId, evento.eventId, evento.xpDelta);
			mudou = transicao(r, acao.sessionId, "completed");
			break;
		}
		case "ABANDONAR_ROTINA":
			mudou = transicao(r, acao.sessionId, "abandoned");
			break;
		case "EVENTO_ROTINA": {
			if (!eventoValido(acao.eventId, acao.xpDelta)) break;
			if (typeof acao.rotulo !== "string") break;
			mudou = registrarEvento(r, acao.sessionId, acao.eventId, acao.xpDelta);
			break;
		}
		default:
			return semMudanca();
	}

	if (!mudou) return semMudanca(r.erros);
	const effects: EngineEffect[] = [{ tipo: "PERSISTIR_ESTADO" }];
	if (r.outbox.some((e) => e.status === "PENDENTE")) effects.push({ tipo: "PROCESSAR_OUTBOX" });
	effects.push(...r.erros);
	return {
		stateChanged: true,
		nextSessao: r.sessao,
		nextOutbox: r.outbox,
		nextAplicadas: r.aplicadas,
		effects,
	};
}
