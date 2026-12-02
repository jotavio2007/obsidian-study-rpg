/**
 * Formatação para a UI (puro, testável): faixas de HP, resumo de nível, textos de toast.
 * Nenhuma função aqui toca o DOM nem importa o runtime do Obsidian.
 */

import type { SessaoConcluida } from "./engine";
import { nivelPorXp, progressoNivel, xpDoNivel, type NomeMissao } from "./math";
import type { TipoSessao } from "./types";

export const ROTULO_TIPO_SESSAO: Readonly<Record<TipoSessao, string>> = {
	revisao: "Revisão",
	exercicios: "Exercícios",
	feynman: "Feynman",
	simulado: "Simulado",
};

export const ROTULO_MISSAO: Readonly<Record<NomeMissao, string>> = {
	resgate: "Resgate",
	pratica: "Prática",
	avanco: "Avanço",
};

export const DESCRICAO_MISSAO: Readonly<Record<NomeMissao, string>> = {
	resgate: "Revise ou faça exercícios numa nota com HP abaixo de 50%",
	pratica: "Conclua um Kumon (exercícios) ou um Feynman",
	avanco: "Estude uma nota com domínio 0 ou 1",
};

export const DIAS_SEMANA: readonly string[] = ["Domingo", "Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado"];

export type FaixaHp = "alto" | "medio" | "baixo";

/** Cor da barra de HP: verde ≥ 60, amarelo ≥ 30, vermelho abaixo disso. */
export function faixaHp(hp: number): FaixaHp {
	if (hp >= 60) return "alto";
	if (hp >= 30) return "medio";
	return "baixo";
}

export interface ResumoNivel {
	nivel: number;
	xpTotal: number;
	/** XP acumulado dentro do nível atual. */
	xpNoNivel: number;
	/** XP necessário para completar o nível atual. */
	xpDoNivel: number;
	percentual: number;
}

export function resumoNivel(xpTotal: number): ResumoNivel {
	const xp = Math.max(0, Number.isFinite(xpTotal) ? Math.floor(xpTotal) : 0);
	const nivel = nivelPorXp(xp);
	const base = xpDoNivel(nivel);
	return {
		nivel,
		xpTotal: xp,
		xpNoNivel: xp - base,
		xpDoNivel: xpDoNivel(nivel + 1) - base,
		percentual: progressoNivel(xp),
	};
}

/** Texto do toast ao concluir uma sessão: `+X XP` e, quando houver, nível, domínio, missões e escudos. */
export function mensagemSessao(r: SessaoConcluida): string {
	const partes: string[] = [];
	if (r.prova) {
		partes.push(r.prova.aprovado ? `✅ Aprovado ${r.prova.acertos}/${r.prova.total}` : `❌ Reprovado ${r.prova.acertos}/${r.prova.total}`);
	}
	partes.push(r.bonusPromocao > 0 ? `+${r.xpTotal} XP (inclui +${r.bonusPromocao} de promoção)` : `+${r.xpTotal} XP`);
	if (r.nivelGeralDepois > r.nivelGeralAntes) partes.push(`🎉 Nível ${r.nivelGeralDepois}!`);
	if (r.nivelDominioDepois !== r.nivelDominioAntes) partes.push(`Domínio ${r.nivelDominioAntes}→${r.nivelDominioDepois}`);
	if (r.missoesNovas.length > 0) partes.push(`Missão: ${r.missoesNovas.map((m) => ROTULO_MISSAO[m]).join(", ")} ✅`);
	if (r.escudosGanhos > 0) partes.push(`🛡️ +${r.escudosGanhos}`);
	if (r.notasPromovidas.length > 1) partes.push(`${r.notasPromovidas.length} notas promovidas`);
	return partes.join(" · ");
}

export function textoStreak(dias: number): string {
	return dias === 1 ? "1 dia" : `${dias} dias`;
}

/** Pontuação 0–10 do Feynman com no máximo 1 casa decimal. */
export function formatarNota(nota: number): string {
	const arredondada = Math.round(nota * 10) / 10;
	return Number.isInteger(arredondada) ? String(arredondada) : arredondada.toFixed(1);
}
