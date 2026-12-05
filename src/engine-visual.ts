/**
 * XP visual 3D no motor (v1.3.0, Fase 3 — PROMPT v55).
 *
 * O redutor NÃO escreve XP direto: enfileira `APLICAR_RECOMPENSA` na outbox
 * com a chave idempotente `visual:<docId>:<blocoId>:<YYYY-MM-DD>`, pelo
 * pipeline existente (`enfileirarRecompensa` — que já recusa a chave quando
 * aplicada ou em voo: máx. 1/bloco/dia). O teto de 5/dia é guardado aqui (não
 * enfileira além) E no destino (`ControladorKF.executarRecompensa`, que poda
 * sem aplicar quando o teto já foi atingido): a guarda do destino é a
 * autoridade, porque a outbox pode conter efeitos enfileirados por outra
 * versão do plugin.
 */

import type { EngineAction } from "./types";
import { MAX_BONUS_VISUAL_POR_DIA } from "./types";
import { enfileirarRecompensa, type Rascunho } from "./engine-util";
import { chaveXpVisual, contarXpVisualNoDia, XP_VISUAL_3D } from "./visual-3d";

export function registrarVisualizacao3d(r: Rascunho, a: Extract<EngineAction, { tipo: "REGISTRAR_VISUALIZACAO_3D" }>): void {
	const chave = chaveXpVisual(a.docId, a.blocoId, a.diaCivil);
	const chaves = [
		...r.aplicadas,
		...r.outbox.filter((e) => e.tipo === "APLICAR_RECOMPENSA").map((e) => e.recompensaChave),
	];
	if (contarXpVisualNoDia(chaves, a.diaCivil) >= MAX_BONUS_VISUAL_POR_DIA) return;
	enfileirarRecompensa(r, "GLOBAL", chave, { campo: "xp", xpDelta: XP_VISUAL_3D });
}
