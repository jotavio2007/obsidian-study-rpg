/**
 * Persistência da rotina (v1.3.0, Fase 4 — PROMPT v55).
 *
 * O caminho NORMAL do controller (`ControladorKF.despacharRotina`) grava
 * `processedEventIds` e outbox no MESMO commit durável (`salvarTransacional`:
 * um único `saveData` do `data.json`). Este módulo cobre o FALLBACK
 * não-atômico e a RECUPERAÇÃO:
 *
 * - `gravarEventoRotinaOrdenado`: quando o commit único não está disponível,
 *   persiste PRIMEIRO o efeito na outbox (escrita durável nº 1, com o
 *   `effectId` determinístico `rotina:<sessionId>:<eventId>`) e marca o evento
 *   em `processedEventIds` SOMENTE DEPOIS da escrita durável na outbox
 *   (escrita nº 2). Se a nº 1 falhar, nada é marcado; se a nº 2 falhar, o
 *   efeito continua PENDENTE na outbox e a recuperação o reenvia (o XP é
 *   idempotente no destino pela `recompensaChave`).
 * - `planoRecuperacaoRotina` (puro): a partir do estado persistido, calcula
 *   o que a recuperação precisa fazer — reenviar efeitos PENDENTE de rotina,
 *   reenfileirar efeitos perdidos de eventos já processados (com o mesmo
 *   `effectId` determinístico) e remarcar eventos cujo efeito já está na
 *   outbox mas ainda não foram marcados (crash entre as duas escritas do
 *   fallback). O controller aplica o plano num commit atômico e drena a
 *   outbox; o destino nunca aplica o mesmo XP duas vezes.
 */

import { effectIdRotina, xpDoEventoRotina } from "./engine-rotina";
import type { DadosPlugin, PendingEffect, SessaoRotina, StorageAdapter } from "./types";

/** Plano de recuperação da outbox de rotina (puro; nada é escrito aqui). */
export interface PlanoRecuperacaoRotina {
	/** Efeitos de rotina PENDENTE já na outbox: basta drenar (reenvio). */
	reenviar: PendingEffect[];
	/** Eventos processados cujo efeito sumiu da outbox e não foi aplicado: reenfileirar com o mesmo `effectId`. */
	reenfileirar: Array<{ sessionId: string; eventId: string; xpDelta: number; diaCivil: string }>;
	/** Eventos cujo efeito está na outbox mas ainda não foram marcados como processados: só remarcar. */
	remarcar: Array<{ sessionId: string; eventId: string }>;
}

/**
 * Plano de recuperação (puro). Eventos com `xpDoEventoRotina(eventId) ===
 * null` (nome fora do contrato) não podem ser recriados e são ignorados —
 * o XP deles nunca foi enfileirado com valor conhecido.
 */
export function planoRecuperacaoRotina(dados: DadosPlugin): PlanoRecuperacaoRotina {
	const plano: PlanoRecuperacaoRotina = { reenviar: [], reenfileirar: [], remarcar: [] };
	const porEffectId = new Map<string, PendingEffect>();
	for (const efeito of dados.outbox) porEffectId.set(efeito.effectId, efeito);
	for (const efeito of dados.outbox) {
		if (efeito.effectId.startsWith("rotina:") && efeito.status === "PENDENTE") plano.reenviar.push(efeito);
	}
	for (const sessao of Object.values(dados.sessoesRotina)) {
		for (const eventId of sessao.processedEventIds) {
			const effectId = effectIdRotina(sessao.sessionId, eventId);
			const efeito = porEffectId.get(effectId);
			if (efeito) {
				if (efeito.status === "PENDENTE") continue; // já está em `reenviar`
				continue; // CONCLUIDO/FALHOU: o destino já decidiu; nada a fazer
			}
			if (dados.recompensasAplicadasIds.includes(effectId)) continue; // XP já aplicado
			const xpDelta = xpDoEventoRotina(eventId);
			if (xpDelta === null) continue; // fora do contrato: sem XP conhecido
			plano.reenfileirar.push({ sessionId: sessao.sessionId, eventId, xpDelta, diaCivil: sessao.civilStartDate });
		}
		// Efeito na outbox sem o evento marcado: crash entre as escritas do fallback.
		for (const efeito of dados.outbox) {
			if (!efeito.effectId.startsWith(`rotina:${sessao.sessionId}:`)) continue;
			const eventId = efeito.effectId.slice(`rotina:${sessao.sessionId}:`.length);
			if (eventId !== "" && !sessao.processedEventIds.includes(eventId)) plano.remarcar.push({ sessionId: sessao.sessionId, eventId });
		}
	}
	return plano;
}

/**
 * Fallback não-atômico (ordem ESTRITA): 1º persiste o efeito na outbox, 2º
 * marca o evento em `processedEventIds`. Cada passo é um `saveData`
 * completo do `data.json`; `storage` é o adaptador serializado do motor (a
 * `saveQueue` impede que outra gravação intercale). `dados` NÃO é mutado.
 * Devolve quantas escritas duráveis foram confirmadas (1 ou 2).
 */
export async function gravarEventoRotinaOrdenado(
	storage: Pick<StorageAdapter, "saveData">,
	dados: DadosPlugin,
	sessao: SessaoRotina,
	efeito: PendingEffect,
): Promise<{ escritasConfirmadas: number }> {
	const effectId = efeito.effectId;
	const sessaoSemEvento: SessaoRotina = {
		...sessao,
		processedEventIds: sessao.processedEventIds.filter((e) => e !== effectId.slice(`rotina:${sessao.sessionId}:`.length)),
	};
	const outboxComEfeito = dados.outbox.some((e) => e.effectId === effectId) ? dados.outbox : [...dados.outbox, efeito];
	// Escrita nº 1 (durável): o efeito entra na outbox; o evento AINDA NÃO está marcado.
	await storage.saveData({ ...dados, outbox: outboxComEfeito, sessoesRotina: { ...dados.sessoesRotina, [sessao.sessionId]: sessaoSemEvento } });
	// Escrita nº 2 (durável): SÓ DEPOIS da nº 1, marca o evento como processado.
	await storage.saveData({ ...dados, outbox: outboxComEfeito, sessoesRotina: { ...dados.sessoesRotina, [sessao.sessionId]: sessao } });
	return { escritasConfirmadas: 2 };
}
