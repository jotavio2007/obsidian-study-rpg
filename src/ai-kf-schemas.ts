/**
 * IA Kumon-Feynman — validação de schema em RUNTIME dos 12 contratos (DELTA_SPEC §5) e do contrato auxiliar da
 * Prova de Proficiência v2. Cada validador devolve `ResultadoValidacao` com uma mensagem de erro objetiva, usada na
 * mensagem de REPARO enviada de volta ao provedor. Módulo puro.
 */

import type { ResultadoValidacao } from "./ai-json";
import type { ItemBateriaGerado, QuestaoDiagnostico, QuestaoSimuladoModulo, ResultadoQuestaoSimulado } from "./types";
import { ehObjeto } from "./util";

const MAX_TEXTO = 8_000;

function invalido<T>(erro: string): ResultadoValidacao<T> {
	return { ok: false, erro };
}

function texto(valor: unknown): string | null {
	if (typeof valor !== "string") return null;
	const t = valor.trim();
	return t === "" ? null : t.slice(0, MAX_TEXTO);
}

function textoOpcional(valor: unknown): string | undefined {
	return texto(valor) ?? undefined;
}

function textoOuVazio(valor: unknown): string {
	return texto(valor) ?? "";
}

function booleano(valor: unknown): boolean | null {
	if (typeof valor === "boolean") return valor;
	if (valor === "true") return true;
	if (valor === "false") return false;
	return null;
}

function inteiro(valor: unknown): number | null {
	const n = typeof valor === "string" && /^\s*-?\d+\s*$/.test(valor) ? Number(valor) : valor;
	return typeof n === "number" && Number.isInteger(n) ? n : null;
}

/* ------------------------------ 1. gerarDiagnostico ----------------------------- */

export interface DiagnosticoGerado {
	questoes: [QuestaoDiagnostico, QuestaoDiagnostico];
}

export function validarDiagnosticoGerado(obj: unknown): ResultadoValidacao<DiagnosticoGerado> {
	if (!ehObjeto(obj) || !Array.isArray(obj.questoes)) return invalido('o campo "questoes" está ausente ou não é uma lista');
	if (obj.questoes.length !== 2) return invalido(`"questoes" deve ter exatamente 2 itens (veio ${obj.questoes.length})`);
	const questoes: QuestaoDiagnostico[] = [];
	for (let i = 0; i < 2; i++) {
		const q: unknown = obj.questoes[i];
		if (!ehObjeto(q)) return invalido(`a questão ${i + 1} não é um objeto`);
		const enunciado = texto(q.enunciado);
		const gabarito = texto(q.gabaritoInterno);
		if (enunciado === null) return invalido(`a questão ${i + 1} está sem "enunciado"`);
		if (gabarito === null) return invalido(`a questão ${i + 1} está sem "gabaritoInterno"`);
		const nivel = inteiro(q.nivel);
		questoes.push({ id: texto(q.id) ?? `diag-${i + 1}`, nivel: nivel === 2 ? 2 : nivel === 1 ? 1 : i === 0 ? 1 : 2, enunciado, gabaritoInterno: gabarito });
	}
	return { ok: true, valor: { questoes: [questoes[0], questoes[1]] } };
}

/* ----------------------------- 2. avaliarDiagnostico ---------------------------- */

export function validarAvaliacaoDiagnostico(obj: unknown): ResultadoValidacao<{ avaliacoes: [boolean, boolean] }> {
	if (!ehObjeto(obj) || !Array.isArray(obj.avaliacoes) || obj.avaliacoes.length !== 2) {
		return invalido('"avaliacoes" deve ser uma lista com exatamente 2 booleanos');
	}
	const a = booleano(obj.avaliacoes[0]);
	const b = booleano(obj.avaliacoes[1]);
	if (a === null || b === null) return invalido('"avaliacoes" deve conter apenas true/false');
	return { ok: true, valor: { avaliacoes: [a, b] } };
}

/* ----------------------------- 3. gerarPonteIntuitiva --------------------------- */

export interface PonteGerada {
	analogia: string;
	limitesRegra: string;
	microCheck: { pergunta: string; opcoes: [string, string, string]; indiceCorreto: 0 | 1 | 2; explicacao: string };
}

export function validarPonte(obj: unknown): ResultadoValidacao<PonteGerada> {
	if (!ehObjeto(obj)) return invalido("a resposta não é um objeto JSON");
	const analogia = texto(obj.analogia);
	const limites = texto(obj.limitesRegra);
	if (analogia === null) return invalido('"analogia" vazia ou ausente');
	if (limites === null) return invalido('"limitesRegra" vazio ou ausente');
	const mc = obj.microCheck;
	if (!ehObjeto(mc)) return invalido('"microCheck" ausente');
	const pergunta = texto(mc.pergunta);
	if (pergunta === null) return invalido('"microCheck.pergunta" vazia');
	if (!Array.isArray(mc.opcoes) || mc.opcoes.length !== 3) return invalido('"microCheck.opcoes" deve ter exatamente 3 textos');
	const opcoes = mc.opcoes.map(texto);
	if (opcoes.some((o) => o === null)) return invalido('"microCheck.opcoes" contém opção vazia');
	const indice = inteiro(mc.indiceCorreto);
	if (indice !== 0 && indice !== 1 && indice !== 2) return invalido('"microCheck.indiceCorreto" deve ser 0, 1 ou 2');
	const explicacao = texto(mc.explicacao);
	if (explicacao === null) return invalido('"microCheck.explicacao" vazia');
	return {
		ok: true,
		valor: {
			analogia,
			limitesRegra: limites,
			microCheck: { pergunta, opcoes: [opcoes[0] as string, opcoes[1] as string, opcoes[2] as string], indiceCorreto: indice, explicacao },
		},
	};
}

/* --------------------------------- 4. gerarBateria ------------------------------ */

const ORIGENS = ["ATUAL", "INTERCALADO", "FRONTEIRA"] as const;

export function validarBateria(nivel: 1 | 2 | 3, notaPath: string): (obj: unknown) => ResultadoValidacao<{ itens: ItemBateriaGerado[] }> {
	const esperado = nivel === 1 ? 3 : 5;
	return (obj) => {
		if (!ehObjeto(obj) || !Array.isArray(obj.itens)) return invalido('o campo "itens" está ausente ou não é uma lista');
		if (obj.itens.length !== esperado) return invalido(`"itens" deve ter exatamente ${esperado} itens no N${nivel} (veio ${obj.itens.length})`);
		const itens: ItemBateriaGerado[] = [];
		for (let i = 0; i < esperado; i++) {
			const item: unknown = obj.itens[i];
			if (!ehObjeto(item)) return invalido(`o item ${i} não é um objeto`);
			const enunciado = texto(item.enunciado);
			const gabarito = texto(item.gabaritoInterno);
			if (enunciado === null) return invalido(`o item ${i} está sem "enunciado"`);
			if (gabarito === null) return invalido(`o item ${i} está sem "gabaritoInterno"`);
			const origem = (ORIGENS as readonly unknown[]).includes(item.origem) ? (item.origem as ItemBateriaGerado["origem"]) : null;
			if (origem === null) return invalido(`o item ${i} tem "origem" inválida (use ATUAL, INTERCALADO ou FRONTEIRA)`);
			itens.push({ enunciado, origem, notaOrigemPath: texto(item.notaOrigemPath) ?? notaPath, gabaritoInterno: gabarito });
		}
		if (nivel === 3 && itens[4].origem !== "FRONTEIRA") return invalido('no N3 o item de índice 4 deve ter "origem": "FRONTEIRA"');
		return { ok: true, valor: { itens } };
	};
}

/* ------------------------------ 5. avaliarPreExecucao --------------------------- */

export interface AvaliacaoPreExecucao {
	aprovada: boolean;
	feedback: string;
	exemploModelo: string;
}

export function validarPreExecucao(obj: unknown): ResultadoValidacao<AvaliacaoPreExecucao> {
	if (!ehObjeto(obj)) return invalido("a resposta não é um objeto JSON");
	const aprovada = booleano(obj.aprovada);
	if (aprovada === null) return invalido('"aprovada" deve ser booleano');
	const feedback = texto(obj.feedback);
	if (feedback === null) return invalido('"feedback" vazio ou ausente');
	const exemplo = texto(obj.exemploModelo);
	if (exemplo === null) return invalido('"exemploModelo" vazio ou ausente');
	return { ok: true, valor: { aprovada, feedback, exemploModelo: exemplo } };
}

/* ----------------------------- 6. avaliarRespostaItem --------------------------- */

export interface AvaliacaoItem {
	correta: boolean;
	feedback: string;
	microDica?: string;
	exemploParalelo?: string;
	coConstrucaoPassos?: string[];
	lacuna?: string;
}

export function validarAvaliacaoItem(obj: unknown): ResultadoValidacao<AvaliacaoItem> {
	if (!ehObjeto(obj)) return invalido("a resposta não é um objeto JSON");
	const correta = booleano(obj.correta);
	if (correta === null) return invalido('"correta" deve ser booleano');
	const feedback = texto(obj.feedback);
	if (feedback === null) return invalido('"feedback" vazio ou ausente');
	const valor: AvaliacaoItem = { correta, feedback };
	const dica = textoOpcional(obj.microDica);
	if (dica !== undefined) valor.microDica = dica;
	const exemplo = textoOpcional(obj.exemploParalelo);
	if (exemplo !== undefined) valor.exemploParalelo = exemplo;
	if (obj.coConstrucaoPassos !== undefined && obj.coConstrucaoPassos !== null) {
		if (!Array.isArray(obj.coConstrucaoPassos)) return invalido('"coConstrucaoPassos" deve ser uma lista de textos');
		const passos = obj.coConstrucaoPassos.map(texto).filter((p): p is string => p !== null);
		if (passos.length > 0) valor.coConstrucaoPassos = passos;
	}
	const lacuna = textoOpcional(obj.lacuna);
	if (lacuna !== undefined) valor.lacuna = lacuna;
	return { ok: true, valor };
}

/* ----------------------------- 7. gerarItemSubstituto -------------------------- */

export function validarItemSubstituto(obj: unknown): ResultadoValidacao<{ enunciado: string; gabaritoInterno: string }> {
	if (!ehObjeto(obj)) return invalido("a resposta não é um objeto JSON");
	const enunciado = texto(obj.enunciado);
	const gabarito = texto(obj.gabaritoInterno);
	if (enunciado === null) return invalido('"enunciado" vazio ou ausente');
	if (gabarito === null) return invalido('"gabaritoInterno" vazio ou ausente');
	return { ok: true, valor: { enunciado, gabaritoInterno: gabarito } };
}

/* -------------------------------- 8. avaliarFeynman ----------------------------- */

export interface AvaliacaoFeynmanKF {
	aprovado: boolean;
	notaCausal: number;
	lacunaDetectada: string;
	feedbackTutor: string;
	respostaModelo: string;
}

export function validarAvaliacaoFeynmanKF(obj: unknown): ResultadoValidacao<AvaliacaoFeynmanKF> {
	if (!ehObjeto(obj)) return invalido("a resposta não é um objeto JSON");
	const aprovado = booleano(obj.aprovado);
	if (aprovado === null) return invalido('"aprovado" deve ser booleano');
	const nota = typeof obj.notaCausal === "number" ? obj.notaCausal : typeof obj.notaCausal === "string" ? Number(obj.notaCausal) : NaN;
	if (!Number.isFinite(nota)) return invalido('"notaCausal" deve ser um número de 0 a 5');
	const feedback = texto(obj.feedbackTutor);
	if (feedback === null) return invalido('"feedbackTutor" vazio ou ausente');
	const modelo = texto(obj.respostaModelo);
	if (modelo === null) return invalido('"respostaModelo" vazia ou ausente');
	return {
		ok: true,
		valor: { aprovado, notaCausal: Math.min(5, Math.max(0, nota)), lacunaDetectada: textoOuVazio(obj.lacunaDetectada), feedbackTutor: feedback, respostaModelo: modelo },
	};
}

/* ----------------------------- 9. gerarVariacaoFeynman -------------------------- */

export function validarVariacaoFeynman(obj: unknown): ResultadoValidacao<{ perguntaVariacao: string; respostaModelo: string }> {
	if (!ehObjeto(obj)) return invalido("a resposta não é um objeto JSON");
	const pergunta = texto(obj.perguntaVariacao);
	const modelo = texto(obj.respostaModelo);
	if (pergunta === null) return invalido('"perguntaVariacao" vazia ou ausente');
	if (modelo === null) return invalido('"respostaModelo" vazia ou ausente');
	return { ok: true, valor: { perguntaVariacao: pergunta, respostaModelo: modelo } };
}

/* ------------------------------- 10. gerarGateModulo ---------------------------- */

export interface GateGerado {
	cacaErro: { textoComErro: string; explicacaoGabarito: string };
	simulado: QuestaoSimuladoModulo[];
}

export function validarGateModulo(notasModulo: readonly string[]): (obj: unknown) => ResultadoValidacao<GateGerado> {
	return (obj) => {
		if (!ehObjeto(obj) || !ehObjeto(obj.cacaErro)) return invalido('o campo "cacaErro" está ausente');
		const textoComErro = texto(obj.cacaErro.textoComErro);
		const explicacao = texto(obj.cacaErro.explicacaoGabarito);
		if (textoComErro === null) return invalido('"cacaErro.textoComErro" vazio');
		if (explicacao === null) return invalido('"cacaErro.explicacaoGabarito" vazio');
		if (!Array.isArray(obj.simulado) || obj.simulado.length !== 5) return invalido('"simulado" deve ter exatamente 5 questões');
		const simulado: QuestaoSimuladoModulo[] = [];
		for (let i = 0; i < 5; i++) {
			const q: unknown = obj.simulado[i];
			if (!ehObjeto(q)) return invalido(`a questão ${i + 1} do simulado não é um objeto`);
			const enunciado = texto(q.enunciado);
			const gabarito = texto(q.gabaritoInterno);
			const origem = texto(q.notaOrigemPath);
			if (enunciado === null) return invalido(`a questão ${i + 1} do simulado está sem "enunciado"`);
			if (gabarito === null) return invalido(`a questão ${i + 1} do simulado está sem "gabaritoInterno"`);
			if (origem === null || (notasModulo.length > 0 && !notasModulo.includes(origem))) {
				return invalido(`a questão ${i + 1} do simulado deve ter "notaOrigemPath" igual a um dos caminhos informados`);
			}
			simulado.push({ enunciado, notaOrigemPath: origem, gabaritoInterno: gabarito });
		}
		return { ok: true, valor: { cacaErro: { textoComErro, explicacaoGabarito: explicacao }, simulado } };
	};
}

/* ------------------------------- 11. avaliarCacaErro ---------------------------- */

export interface AvaliacaoCacaErro {
	identificouErro: boolean;
	explicouCausa: boolean;
	apresentouCorrecao: boolean;
	feedback: string;
}

export function validarCacaErro(obj: unknown): ResultadoValidacao<AvaliacaoCacaErro> {
	if (!ehObjeto(obj)) return invalido("a resposta não é um objeto JSON");
	const identificou = booleano(obj.identificouErro);
	const explicou = booleano(obj.explicouCausa);
	const corrigiu = booleano(obj.apresentouCorrecao);
	if (identificou === null || explicou === null || corrigiu === null) {
		return invalido('"identificouErro", "explicouCausa" e "apresentouCorrecao" devem ser booleanos');
	}
	const feedback = texto(obj.feedback);
	if (feedback === null) return invalido('"feedback" vazio ou ausente');
	return { ok: true, valor: { identificouErro: identificou, explicouCausa: explicou, apresentouCorrecao: corrigiu, feedback } };
}

/* ---------------------------- 12. avaliarSimuladoModulo ------------------------- */

export function validarSimuladoModulo(questoes: readonly QuestaoSimuladoModulo[]): (obj: unknown) => ResultadoValidacao<{ resultadosSimulado: ResultadoQuestaoSimulado[] }> {
	return (obj) => {
		if (!ehObjeto(obj) || !Array.isArray(obj.resultadosSimulado)) return invalido('o campo "resultadosSimulado" está ausente');
		if (obj.resultadosSimulado.length !== questoes.length) return invalido(`"resultadosSimulado" deve ter exatamente ${questoes.length} itens`);
		const vistos = new Set<number>();
		const resultados: ResultadoQuestaoSimulado[] = [];
		for (const bruto of obj.resultadosSimulado as unknown[]) {
			if (!ehObjeto(bruto)) return invalido("um item de resultadosSimulado não é um objeto");
			const indice = inteiro(bruto.indice);
			if (indice === null || indice < 0 || indice >= questoes.length || vistos.has(indice)) {
				return invalido(`"indice" deve ser único, de 0 a ${questoes.length - 1}`);
			}
			const correta = booleano(bruto.correta);
			if (correta === null) return invalido(`"correta" da questão ${indice} deve ser booleano`);
			vistos.add(indice);
			resultados.push({ indice, correta, notaOrigemPath: questoes[indice].notaOrigemPath, explicacao: textoOuVazio(bruto.explicacao) });
		}
		resultados.sort((a, b) => a.indice - b.indice);
		return { ok: true, valor: { resultadosSimulado: resultados } };
	};
}

/* ------------------- Auxiliar: Prova de Proficiência v2 (§3.5) ------------------ */

export interface QuestaoProficiencia {
	questaoIndex: number;
	pergunta: string;
	alternativas: [string, string, string, string];
	gabarito: 0 | 1 | 2 | 3;
	justificativa: string;
}

/** 5 questões de múltipla escolha (4 alternativas), uma por `questaoIndex` da distribuição — correção local e determinística. */
export function validarProvaProficiencia(total: number): (obj: unknown) => ResultadoValidacao<{ questoes: QuestaoProficiencia[] }> {
	return (obj) => {
		if (!ehObjeto(obj) || !Array.isArray(obj.questoes)) return invalido('o campo "questoes" está ausente');
		if (obj.questoes.length !== total) return invalido(`"questoes" deve ter exatamente ${total} itens`);
		const porIndice = new Map<number, QuestaoProficiencia>();
		for (const bruto of obj.questoes as unknown[]) {
			if (!ehObjeto(bruto)) return invalido("uma questão não é um objeto");
			const indice = inteiro(bruto.questaoIndex);
			if (indice === null || indice < 0 || indice >= total || porIndice.has(indice)) return invalido(`"questaoIndex" deve ser único, de 0 a ${total - 1}`);
			const pergunta = texto(bruto.pergunta);
			if (pergunta === null) return invalido(`a questão ${indice} está sem "pergunta"`);
			if (!Array.isArray(bruto.alternativas) || bruto.alternativas.length !== 4) return invalido(`a questão ${indice} deve ter 4 alternativas`);
			const alternativas = bruto.alternativas.map(texto);
			if (alternativas.some((a) => a === null)) return invalido(`a questão ${indice} tem alternativa vazia`);
			const gabarito = inteiro(bruto.gabarito);
			if (gabarito !== 0 && gabarito !== 1 && gabarito !== 2 && gabarito !== 3) return invalido(`"gabarito" da questão ${indice} deve ser 0..3`);
			porIndice.set(indice, {
				questaoIndex: indice,
				pergunta,
				alternativas: alternativas as [string, string, string, string],
				gabarito,
				justificativa: textoOuVazio(bruto.justificativa),
			});
		}
		return { ok: true, valor: { questoes: [...porIndice.values()].sort((a, b) => a.questaoIndex - b.questaoIndex) } };
	};
}
