/**
 * Motor Kumon-Feynman — transições compartilhadas entre os reducers de sessão e de bateria: entrada nos níveis,
 * entrada no Feynman, encerramento parcial (`AGUARDANDO_RETESTE`) e conclusão (`CONCLUIDO` + recompensas + Gate).
 * Módulo 100% PURO.
 */

import type { KumonFeynmanSaveState, PerguntaFeynmanState } from "./types";
import { gateEmAndamento, iniciarCicloGate, moduloPadrao } from "./engine-gate";
import {
	BLOCOS_PARA_GATE,
	CAP_BATERIAS_POR_NIVEL,
	DOMINIO_MAXIMO,
	PERGUNTAS_FEYNMAN_FIXAS,
	TEXTO_NOTA_HIDRATADO,
	XP_BONUS,
	enfileirarIA,
	enfileirarRecompensa,
	escopoSessao,
	faseDoNivel,
	recompensaRegistrada,
	registrarAplicada,
	type Rascunho,
} from "./engine-util";

/** Enfileira `gerarBateria` do nível (sem contar execução — usado também na retomada). */
export function enfileirarBateria(r: Rascunho, estado: KumonFeynmanSaveState, nivel: 1 | 2 | 3): void {
	const slots = nivel === 1 ? [] : (estado.slotsIntercaladosPlanejados ?? []).map((s) => ({ ...s }));
	enfileirarIA(r, escopoSessao(estado), {
		operacao: "gerarBateria",
		sessionId: estado.sessionId,
		args: {
			notaPath: estado.notaPath,
			nivel,
			textoNota: TEXTO_NOTA_HIDRATADO,
			slotsIntercalados: slots,
			incluirFronteira: nivel === 3,
			modo: estado.modo,
		},
	});
}

/** Nova bateria no nível atual: conta em `bateriasExecutadas[nivel]` (cap 2) e pede a geração. */
export function novaBateria(r: Rascunho, estado: KumonFeynmanSaveState, nivel: 1 | 2 | 3): void {
	const chave = faseDoNivel(nivel);
	estado.bateriasExecutadas[chave] = Math.min(CAP_BATERIAS_POR_NIVEL, estado.bateriasExecutadas[chave] + 1);
	estado.bateriaAtual = null;
	estado.indiceSlotAtual = 0;
	enfileirarBateria(r, estado, nivel);
}

/**
 * Entrada em N1/N2/N3. A bateria é gerada já na entrada (em paralelo ao Pré-Execução de N2/N3, que apenas libera
 * a resolução): o Pré-Execução nunca bloqueia a bateria, mesmo quando auto-aprovado por cap (§3.1).
 */
export function iniciarNivel(r: Rascunho, estado: KumonFeynmanSaveState, nivel: 1 | 2 | 3): void {
	estado.faseAtual = faseDoNivel(nivel);
	novaBateria(r, estado, nivel);
}

export function perguntasFeynmanFixas(): PerguntaFeynmanState[] {
	return PERGUNTAS_FEYNMAN_FIXAS.map((pergunta, i) => ({
		indice: (i + 1) as 1 | 2 | 3,
		pergunta,
		tentativas: 0,
		aprovado: false,
		respostaModeloExibida: false,
		feedbackAtual: "",
	}));
}

export function entrarFeynman(r: Rascunho, estado: KumonFeynmanSaveState): void {
	estado.faseAtual = "FEYNMAN";
	estado.bateriaAtual = null;
	estado.indiceSlotAtual = 0;
	estado.feynmanPerguntas = perguntasFeynmanFixas();
	estado.mensagemFase = "Mecânica aprovada. Agora explique com suas palavras: 3 perguntas causais.";
}

/** Saída do N3 aprovado: decide pelo pilar conceitual (OK → CONCLUIDO · Reteste → novo clique · Pendente → FEYNMAN). */
export function aposAprovacaoN3(r: Rascunho, estado: KumonFeynmanSaveState): void {
	if (estado.conceito === "OK") concluirSessao(r, estado);
	else if (estado.conceito === "Reteste") entrarAguardandoReteste(r, estado);
	else entrarFeynman(r, estado);
}

/**
 * Encerramento parcial (§3.5 "Parcial"): não conta para o Gate e não altera Domínio. HP: 1 pilar OK → 50%
 * (`HP_50:ciclo_N`); nenhum pilar OK → 0% (`HP_0:ciclo_N`).
 */
export function entrarAguardandoReteste(r: Rascunho, estado: KumonFeynmanSaveState): void {
	estado.faseAtual = "AGUARDANDO_RETESTE";
	estado.bateriaAtual = null;
	estado.indiceSlotAtual = 0;
	const pilaresOk = (estado.mecanica === "OK" ? 1 : 0) + (estado.conceito === "OK" ? 1 : 0);
	const hp: 0 | 50 = pilaresOk >= 1 ? 50 : 0;
	enfileirarRecompensa(r, escopoSessao(estado), `${estado.sessionId}:HP_${hp}:ciclo_${estado.ciclosRecuperacao}`, {
		campo: "hpPercentual",
		hpAlvoPercentual: hp,
	});
	estado.mensagemFase =
		pilaresOk >= 1
			? "Um pilar foi validado. Inicie a Recuperação Direcionada para o pilar restante."
			: "Ciclo encerrado sem validação. Revise as lacunas e inicie a Recuperação Direcionada.";
}

/**
 * `CONCLUIDO` (§3.5): exige `mecanica === "OK" && conceito === "OK"`. Domínio `min(5, atual + 1)` (escrita externa
 * só se `< 5`), `XP_BONUS`, `HP_100` e +1 bloco no contador do Gate — tudo por chaves idempotentes.
 */
export function concluirSessao(r: Rascunho, estado: KumonFeynmanSaveState): void {
	if (estado.mecanica !== "OK" || estado.conceito !== "OK") return;
	estado.faseAtual = "CONCLUIDO";
	estado.bateriaAtual = null;
	estado.indiceSlotAtual = 0;
	estado.retesteMotivos = [];
	const sid = estado.sessionId;
	const escopo = escopoSessao(estado);
	const chaveDominio = `${sid}:DOMINIO`;
	if (!recompensaRegistrada(r, chaveDominio)) {
		const proximoDominio = Math.min(DOMINIO_MAXIMO, estado.dominioAtual + 1);
		if (estado.dominioAtual < DOMINIO_MAXIMO) {
			enfileirarRecompensa(r, escopo, chaveDominio, { campo: "srpg_dominio", notaPath: estado.notaPath, valorFinal: proximoDominio });
		} else {
			registrarAplicada(r, chaveDominio);
		}
		estado.dominioAtual = proximoDominio;
	}
	enfileirarRecompensa(r, escopo, `${sid}:XP_BONUS`, { campo: "xp", xpDelta: XP_BONUS });
	enfileirarRecompensa(r, escopo, `${sid}:HP_100`, { campo: "hpPercentual", hpAlvoPercentual: 100 });
	estado.mensagemFase = `Bloco concluído! Domínio ${estado.dominioAtual}/${DOMINIO_MAXIMO}.`;

	const chaveBloco = `${sid}:BLOCO_CONCLUIDO`;
	if (recompensaRegistrada(r, chaveBloco)) return;
	registrarAplicada(r, chaveBloco);
	if (!r.modulo || r.modulo.materiaModulo !== estado.materiaModulo) r.modulo = moduloPadrao(estado.materiaModulo);
	const modulo = r.modulo;
	modulo.blocosConcluidosDesdeUltimoGate += 1;
	if (!modulo.notasDosBlocos.includes(estado.notaPath)) modulo.notasDosBlocos.push(estado.notaPath);
	if (modulo.blocosConcluidosDesdeUltimoGate >= BLOCOS_PARA_GATE && !gateEmAndamento(modulo)) iniciarCicloGate(r, modulo);
}
