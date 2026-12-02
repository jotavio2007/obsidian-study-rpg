/**
 * Prova de Proficiência v2 (DELTA_SPEC §3.5) do lado do orquestrador: coleta das notas elegíveis, distribuição
 * determinística (calculada pelo motor puro), geração das 5 questões pela IA e correção LOCAL de múltipla escolha.
 * Quem decide promoções/Retestes é o motor (`AVALIAR_PROVA_PROFICIENCIA`). Não importa o runtime do Obsidian.
 */

import { gerarProvaProficiencia, type ChamadorIA } from "./ai-kumon-feynman";
import type { QuestaoProficiencia } from "./ai-kf-schemas";
import { lerTextoOuVazio, notasElegiveisProficiencia, type LeitorVault } from "./controller-contexto";
import { computeProficiencyDistribution } from "./engine";
import type { EngineAction } from "./types";

/** Nº de questões (e de resultados) de toda prova (DELTA_SPEC §3.5). */
export const QUESTOES_DA_PROVA = 5;

export interface ProvaProficienciaKF {
	proficiencySessionId: string;
	notasElegiveis: Array<{ notaPath: string; dominioAtual: number }>;
	distribuicao: Array<{ questaoIndex: number; notaPath: string }>;
	/** Uma questão por item de `distribuicao`, na mesma ordem. */
	questoes: QuestaoProficiencia[];
}

export type PreparoProva =
	| { ok: true; prova: ProvaProficienciaKF }
	| { ok: false; motivo: "SEM_NOTAS_ELEGIVEIS" | "IA" | "congelado" | "motor-v1"; mensagem: string };

export interface ResultadoProva {
	ok: boolean;
	mensagem: string;
	acertos: number;
	resultados: Array<{ questaoIndex: number; notaOrigemPath: string; correta: boolean }>;
}

/**
 * Monta uma prova efêmera: notas elegíveis (`srpg_dominio >= 1 && !retesteAtivo`), distribuição do motor
 * (`computeProficiencyDistribution`; 0 elegíveis ⇒ indisponível, sem gerar nada) e 5 questões da IA.
 */
export async function prepararProva(
	leitor: LeitorVault,
	ia: ChamadorIA,
	proficiencySessionId: string,
	materia?: string | null,
): Promise<PreparoProva> {
	const notasElegiveis = await notasElegiveisProficiencia(leitor, materia);
	const calculada = computeProficiencyDistribution(notasElegiveis, proficiencySessionId);
	if (!calculada.disponivel) {
		return { ok: false, motivo: "SEM_NOTAS_ELEGIVEIS", mensagem: "Prova indisponível: nenhuma nota com Domínio >= 1 fora de Reteste." };
	}
	const textos = new Map<string, string>();
	for (const { notaPath } of calculada.distribuicao) {
		if (!textos.has(notaPath)) textos.set(notaPath, await lerTextoOuVazio(leitor, notaPath));
	}
	const entrada = calculada.distribuicao.map((d) => ({ questaoIndex: d.questaoIndex, notaPath: d.notaPath, texto: textos.get(d.notaPath) ?? "" }));
	const resultado = await gerarProvaProficiencia(ia, entrada);
	if (!resultado.ok) return { ok: false, motivo: "IA", mensagem: resultado.mensagem };
	const porIndice = new Map(resultado.dados.questoes.map((q) => [q.questaoIndex, q]));
	const questoes: QuestaoProficiencia[] = [];
	for (const d of calculada.distribuicao) {
		const questao = porIndice.get(d.questaoIndex);
		if (!questao) return { ok: false, motivo: "IA", mensagem: "A IA não devolveu uma questão por item da prova." };
		questoes.push(questao);
	}
	return { ok: true, prova: { proficiencySessionId, notasElegiveis, distribuicao: calculada.distribuicao, questoes } };
}

export type CorrecaoProva =
	| { ok: true; acao: Extract<EngineAction, { tipo: "AVALIAR_PROVA_PROFICIENCIA" }>; acertos: number; resultados: ResultadoProva["resultados"] }
	| { ok: false; mensagem: string };

/**
 * Correção local (alternativa escolhida === gabarito) e validação do controller: EXATAMENTE 5 resultados, um por
 * questão distribuída. Devolve a action pronta para o motor.
 */
export function corrigirProva(prova: ProvaProficienciaKF, respostas: ReadonlyArray<number | null>, effectId: string): CorrecaoProva {
	if (prova.distribuicao.length !== QUESTOES_DA_PROVA || prova.questoes.length !== QUESTOES_DA_PROVA) {
		return { ok: false, mensagem: "A prova precisa ter exatamente 5 questões distribuídas." };
	}
	if (respostas.length !== QUESTOES_DA_PROVA || respostas.some((r) => r === null || r === undefined)) {
		return { ok: false, mensagem: "Responda todas as questões antes de enviar." };
	}
	const resultados = prova.distribuicao.map((d, i) => ({
		questaoIndex: d.questaoIndex,
		notaOrigemPath: d.notaPath,
		correta: respostas[i] === prova.questoes[i].gabarito,
	}));
	if (new Set(resultados.map((r) => r.questaoIndex)).size !== QUESTOES_DA_PROVA) {
		return { ok: false, mensagem: "A prova precisa ter exatamente 5 resultados correspondentes às questões distribuídas." };
	}
	return {
		ok: true,
		acertos: resultados.filter((r) => r.correta).length,
		resultados,
		acao: {
			tipo: "AVALIAR_PROVA_PROFICIENCIA",
			effectId,
			proficiencySessionId: prova.proficiencySessionId,
			notasElegiveis: prova.notasElegiveis,
			distribuicao: prova.distribuicao,
			resultados,
		},
	};
}
