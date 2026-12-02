/**
 * Motor Kumon-Feynman — Prova de Proficiência v2 (DELTA_SPEC §3.5): distribuição determinística das 5 questões e
 * promoção idempotente de Domínio. Módulo 100% PURO.
 */

import type { EngineAction } from "./types";
import {
	ACERTOS_MINIMOS_PROVA,
	NOTAS_MAX_PROFICIENCIA,
	QUESTOES_PROVA_PROFICIENCIA,
	clampDominio,
	enfileirarFrontmatter,
	enfileirarRecompensa,
	fnv1a32,
	recompensaRegistrada,
	registrarAplicada,
	type Rascunho,
} from "./engine-util";

export interface QuestaoDistribuida {
	questaoIndex: number;
	notaPath: string;
}

export type DistribuicaoProficiencia =
	| { disponivel: false; motivo: "SEM_NOTAS_ELEGIVEIS" }
	| { disponivel: true; distribuicao: QuestaoDistribuida[] };

/**
 * Função PURA. `notasElegiveis` chega já filtrada pelo controller (`srpg_dominio >= 1 && !retesteAtivo`).
 * 0 notas → indisponível. Caso contrário: ordena por FNV-1a 32-bit de `${notaPath}:${proficiencySessionId}`
 * (desempate por caminho), toma as até 5 primeiras e distribui exatamente 5 questões em round-robin
 * (`questao[i] → nota[i % numNotas]`). Caminhos repetidos ou vazios são ignorados.
 */
export function computeProficiencyDistribution(
	notasElegiveis: ReadonlyArray<{ notaPath: string; dominioAtual: number }>,
	proficiencySessionId: string,
): DistribuicaoProficiencia {
	const vistas = new Set<string>();
	const notas: Array<{ notaPath: string; hash: number }> = [];
	for (const nota of Array.isArray(notasElegiveis) ? notasElegiveis : []) {
		if (typeof nota !== "object" || nota === null || typeof nota.notaPath !== "string" || nota.notaPath === "") continue;
		if (vistas.has(nota.notaPath)) continue;
		vistas.add(nota.notaPath);
		notas.push({ notaPath: nota.notaPath, hash: fnv1a32(`${nota.notaPath}:${proficiencySessionId}`) });
	}
	if (notas.length === 0) return { disponivel: false, motivo: "SEM_NOTAS_ELEGIVEIS" };
	notas.sort((a, b) => a.hash - b.hash || (a.notaPath < b.notaPath ? -1 : a.notaPath > b.notaPath ? 1 : 0));
	const selecionadas = notas.slice(0, NOTAS_MAX_PROFICIENCIA);
	const distribuicao: QuestaoDistribuida[] = [];
	for (let i = 0; i < QUESTOES_PROVA_PROFICIENCIA; i++) {
		distribuicao.push({ questaoIndex: i, notaPath: selecionadas[i % selecionadas.length].notaPath });
	}
	return { disponivel: true, distribuicao };
}

/**
 * `AVALIAR_PROVA_PROFICIENCIA`: com placar global `>= 4/5`, cada nota com 100% de acerto nas suas questões sobe
 * `+1` Domínio (`min(5, atual + 1)`, chave `${pid}:PROFICIENCIA:${notaPath}`); notas com erro mantêm o Domínio e
 * recebem `srpg_mecanica: "Reteste"`. Distribuição divergente, resultados incompletos, prova já avaliada ou chaves
 * já registradas → ignorado (sem nenhuma alteração).
 */
export function avaliarProvaProficiencia(r: Rascunho, a: Extract<EngineAction, { tipo: "AVALIAR_PROVA_PROFICIENCIA" }>): void {
	const pid = a.proficiencySessionId;
	if (typeof pid !== "string" || pid === "" || typeof a.effectId !== "string" || a.effectId === "") return;
	const marcador = `${pid}:PROFICIENCIA_AVALIADA`;
	if (recompensaRegistrada(r, marcador)) return;
	const calculada = computeProficiencyDistribution(a.notasElegiveis, pid);
	if (!calculada.disponivel) return;
	const esperada = calculada.distribuicao;
	if (!Array.isArray(a.distribuicao) || a.distribuicao.length !== esperada.length) return;
	const mesmaDistribuicao = a.distribuicao.every(
		(d, i) => typeof d === "object" && d !== null && d.questaoIndex === esperada[i].questaoIndex && d.notaPath === esperada[i].notaPath,
	);
	if (!mesmaDistribuicao || !Array.isArray(a.resultados) || a.resultados.length !== QUESTOES_PROVA_PROFICIENCIA) return;
	const corretaPorQuestao = new Map<number, boolean>();
	for (const resultado of a.resultados) {
		if (typeof resultado !== "object" || resultado === null || typeof resultado.correta !== "boolean") return;
		const questao = esperada.find((q) => q.questaoIndex === resultado.questaoIndex);
		if (!questao || questao.notaPath !== resultado.notaOrigemPath || corretaPorQuestao.has(resultado.questaoIndex)) return;
		corretaPorQuestao.set(resultado.questaoIndex, resultado.correta);
	}
	const notasAvaliadas = [...new Set(esperada.map((q) => q.notaPath))];
	if (notasAvaliadas.some((notaPath) => recompensaRegistrada(r, `${pid}:PROFICIENCIA:${notaPath}`))) return;

	registrarAplicada(r, marcador);
	const acertos = [...corretaPorQuestao.values()].filter((v) => v).length;
	const dominioPorNota = new Map(a.notasElegiveis.map((n) => [n.notaPath, clampDominio(n.dominioAtual)]));
	for (const notaPath of notasAvaliadas) {
		const todasCorretas = esperada.filter((q) => q.notaPath === notaPath).every((q) => corretaPorQuestao.get(q.questaoIndex) === true);
		if (!todasCorretas) {
			enfileirarFrontmatter(r, "GLOBAL", { notaPath, srpg_mecanica: "Reteste" });
			continue;
		}
		if (acertos < ACERTOS_MINIMOS_PROVA) continue;
		const atual = dominioPorNota.get(notaPath) ?? 0;
		const chave = `${pid}:PROFICIENCIA:${notaPath}`;
		if (atual < 5) enfileirarRecompensa(r, "GLOBAL", chave, { campo: "srpg_dominio", notaPath, valorFinal: Math.min(5, atual + 1) });
		else registrarAplicada(r, chave);
	}
}
