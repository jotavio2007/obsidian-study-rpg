/**
 * Fluxos compartilhados dos testes PUROS do motor Kumon-Feynman (NÃO entra no bundle): caminhos do Simulador
 * (Diagnóstico → Ponte → N1, Pré-Execução, Feynman, conclusão) e utilitários de imutabilidade.
 */

import type { SimuladorKF } from "./test-helpers";
import type { ItemBateria } from "./types";

export const A = "Física/A.md";
export const B = "Física/B.md";
export const C = "Física/C.md";
export const MOD = "Física::Mecânica";

export function congelar<T>(valor: T): T {
	if (valor && typeof valor === "object") {
		Object.freeze(valor);
		for (const filho of Object.values(valor as Record<string, unknown>)) congelar(filho);
	}
	return valor;
}

/** Diagnóstico → Ponte → N1 com bateria gerada. */
export function ateN1(sim: SimuladorKF, nota = A, materia = MOD): void {
	sim.iniciar(nota, materia);
	sim.processar();
	sim.despachar({ tipo: "SUBMETER_DIAGNOSTICO", respostas: ["r1", "r2"] }, nota);
	sim.processar();
	sim.despachar({ tipo: "SUBMETER_MICROCHECK_PONTE", indiceEscolhido: sim.tutor.microCheckCorreto }, nota);
	sim.despachar({ tipo: "CONCLUIR_PONTE", candidatasIntercalacao: [] }, nota);
	sim.processar();
}

export function preExecucao(sim: SimuladorKF, nota: string, nivel: 2 | 3, texto = "ok regra e condição"): void {
	sim.despachar({ tipo: "SUBMETER_PRE_EXECUCAO", nivel, texto }, nota);
	sim.processar();
}

export function feynmanTudo(sim: SimuladorKF, nota: string, resposta = "explicação causal"): void {
	for (const indice of [1, 2, 3] as const) {
		sim.despachar({ tipo: "SUBMETER_FEYNMAN", indice, resposta }, nota);
		sim.processar();
	}
}

/** Caminho feliz completo até CONCLUIDO. */
export function concluirNota(sim: SimuladorKF, nota = A, materia = MOD): void {
	ateN1(sim, nota, materia);
	sim.resolverBateria(nota, () => "certo");
	preExecucao(sim, nota, 2);
	sim.resolverBateria(nota, () => "certo");
	preExecucao(sim, nota, 3, "ok pede\nok princípio\nok hipóteses");
	sim.resolverBateria(nota, () => "certo");
	feynmanTudo(sim, nota);
}

export const apenasDuasComDica = (slot: number, item: ItemBateria): string => (slot < 2 && item.tentativas === 0 ? "DICA" : "certo");
