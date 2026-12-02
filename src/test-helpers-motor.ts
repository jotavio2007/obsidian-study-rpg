/**
 * Fixtures compartilhadas dos testes do motor clássico (NÃO entra no bundle): nota cadastrada padrão, transação
 * pendente montada à mão (como após um crash) e carga do motor a partir de um data.json semeado.
 */

import { dadosPadrao } from "./storage";
import type { AmbienteMotor, MemoriaStorage } from "./test-helpers";
import type { DadosPlugin, NotaEsperada, TransacaoPendente } from "./types";

export const HOJE = "2026-12-01";

export function nota(storage: MemoriaStorage, caminho: string, extra: Record<string, unknown> = {}): string {
	return storage.criarNota(
		caminho,
		{
			materia: "calculo",
			dificuldade: "media",
			nivel_dominio: 0,
			ultima_revisao: HOJE,
			ultima_avaliacao_decaimento: null,
			ultima_sessao_id: null,
			prerequisitos: [],
			notebook_url: "",
			...extra,
		},
		"# Nota\nconteúdo de estudo\n",
	);
}

export function transacaoManual(sessionId: string, notas: NotaEsperada[], xpGeral = 94): TransacaoPendente {
	return {
		sessionId,
		tipo: "sessao",
		materia: "calculo",
		snapshotGlobal: {
			xpGeral,
			materiaXp: xpGeral,
			streakDias: 1,
			ultimoEstudo: HOJE,
			escudos: 0,
			ultimoMarcoEscudoXp: 0,
			missoesDia: { data: HOJE, resgateConcluido: false, praticaConcluida: true, avancoConcluido: true, bonusReclamado: false },
		},
		notasEsperadas: notas,
		timestamp: 1_700_000_000_000,
	};
}

export function esperada(notePath: string, nivel: number, revisao: string | null = HOJE): NotaEsperada {
	return { notePath, expectedNivelDominio: nivel, expectedUltimaRevisao: revisao };
}

/** Semeia o `data.json` (como ficaria após um crash) e carrega o motor a partir dele. */
export async function carregarComPendentes(amb: AmbienteMotor, pendentes: TransacaoPendente[], extra: Partial<DadosPlugin> = {}): Promise<void> {
	amb.storage.dadosBrutos = JSON.stringify({ ...dadosPadrao(), transacoesPendentes: pendentes, ...extra });
	await amb.motor.carregar();
}
