/**
 * Motor Kumon-Feynman — ciclo de vida da sessão da nota (DELTA_SPEC §2.1, §3.1, §3.3, §3.4): INICIAR_BLOCO,
 * Diagnóstico, Ponte Intuitiva, Feynman e Recuperação Direcionada sequencial. Módulo 100% PURO.
 */

import type { CandidataIntercalacao, EngineAction, KumonFeynmanSaveState, ModoPedagogico, PerguntaFeynmanState } from "./types";
import { enfileirarSubstituto } from "./engine-bateria";
import { garantirGeracaoGate, moduloPadrao, reabrirModulo } from "./engine-gate";
import { concluirSessao, entrarAguardandoReteste, entrarFeynman, enfileirarBateria, iniciarNivel, perguntasFeynmanFixas } from "./engine-transicoes";
import {
	CAP_TENTATIVAS_FEYNMAN,
	CAP_TENTATIVAS_PONTE,
	TEXTO_NOTA_HIDRATADO,
	adicionarLacuna,
	adicionarMotivo,
	chamadaEmVoo,
	clampDominio,
	consumirChamada,
	definirConceito,
	detectarModoDenso,
	enfileirarFrontmatter,
	enfileirarIA,
	escopoSessao,
	nivelDaFase,
	planejarIntercalacao,
	podarChamadasDoEscopo,
	removerMotivos,
	textoSeguro,
	type Rascunho,
} from "./engine-util";

type Acao<T extends EngineAction["tipo"]> = Extract<EngineAction, { tipo: T }>;

const MODOS: readonly ModoPedagogico[] = ["EXATAS_PROCEDURAL", "TEXTO_DENSO_INTERPRETACAO", "MANUAL_OFFLINE"];

function modoValido(valor: unknown): valor is ModoPedagogico {
	return typeof valor === "string" && (MODOS as readonly string[]).includes(valor);
}

function sessaoAtiva(r: Rascunho, sessionId?: unknown): KumonFeynmanSaveState | null {
	const estado = r.estado;
	if (!estado) return null;
	if (sessionId !== undefined && estado.sessionId !== sessionId) return null;
	return estado;
}

function candidatas(valor: unknown): CandidataIntercalacao[] {
	return Array.isArray(valor) ? (valor.filter((c) => typeof c === "object" && c !== null) as CandidataIntercalacao[]) : [];
}

function enfileirarDiagnostico(r: Rascunho, estado: KumonFeynmanSaveState): void {
	enfileirarIA(r, escopoSessao(estado), {
		operacao: "gerarDiagnostico",
		sessionId: estado.sessionId,
		args: { notaPath: estado.notaPath, textoNota: TEXTO_NOTA_HIDRATADO },
	});
}

function enfileirarPonte(r: Rascunho, estado: KumonFeynmanSaveState): void {
	enfileirarIA(r, escopoSessao(estado), {
		operacao: "gerarPonteIntuitiva",
		sessionId: estado.sessionId,
		args: { notaPath: estado.notaPath, textoNota: TEXTO_NOTA_HIDRATADO, modo: estado.modo },
	});
}

function enfileirarVariacao(r: Rascunho, estado: KumonFeynmanSaveState, pergunta: PerguntaFeynmanState): void {
	enfileirarIA(r, escopoSessao(estado), {
		operacao: "gerarVariacaoFeynman",
		sessionId: estado.sessionId,
		args: { notaPath: estado.notaPath, indice: pergunta.indice, perguntaOriginal: pergunta.pergunta, textoNota: TEXTO_NOTA_HIDRATADO },
	});
}

/**
 * Retomada robusta: uma fase que depende de conteúdo gerado, sem o conteúdo e sem chamada em voo (PENDENTE ou
 * FALHOU), recebe a geração de novo. Nunca duplica uma chamada existente.
 */
function garantirGeracoesPendentes(r: Rascunho, estado: KumonFeynmanSaveState): void {
	const escopo = escopoSessao(estado);
	if (estado.faseAtual === "DIAGNOSTICO") {
		if (estado.diagnosticoQuestoes.length !== 2 && !chamadaEmVoo(r, escopo, "gerarDiagnostico")) enfileirarDiagnostico(r, estado);
		return;
	}
	if (estado.faseAtual === "PONTE_INTUITIVA") {
		if (!estado.ponte && !chamadaEmVoo(r, escopo, "gerarPonteIntuitiva")) enfileirarPonte(r, estado);
		return;
	}
	const nivel = nivelDaFase(estado.faseAtual);
	if (nivel === null) return;
	if (!estado.bateriaAtual) {
		if (!chamadaEmVoo(r, escopo, "gerarBateria")) enfileirarBateria(r, estado, nivel);
		return;
	}
	const item = estado.bateriaAtual[estado.indiceSlotAtual];
	const original = item?.historicoSubstituicoes[item.historicoSubstituicoes.length - 1];
	if (item && !item.ehSubstituto && item.statusResolucao === "APOS_COCONSTRUCAO" && original && !chamadaEmVoo(r, escopo, "gerarItemSubstituto")) {
		enfileirarSubstituto(r, estado, item.slotIndex, original);
	}
}

/* ------------------------------- INICIAR_BLOCO ----------------------------- */

export function iniciarBloco(r: Rascunho, a: Acao<"INICIAR_BLOCO">): void {
	if (typeof a.notaPath !== "string" || a.notaPath === "" || typeof a.materiaModulo !== "string" || a.materiaModulo === "") return;
	const blocoNumero = Number.isInteger(a.blocoNumero) && a.blocoNumero >= 1 ? a.blocoNumero : 1;
	const dominioFrontmatter = clampDominio(a.dominioFrontmatter);
	if (!r.modulo || r.modulo.materiaModulo !== a.materiaModulo) r.modulo = moduloPadrao(a.materiaModulo);
	reabrirModulo(r.modulo);
	garantirGeracaoGate(r, r.modulo);

	const atual = r.estado && r.estado.notaPath === a.notaPath ? r.estado : null;
	if (atual && atual.faseAtual !== "CONCLUIDO") {
		// Retomada da sessão em andamento (reload/reabertura): sincroniza Domínio e modo; nada pedagógico muda.
		atual.dominioAtual = Math.max(dominioFrontmatter, clampDominio(atual.dominioAtual));
		if (modoValido(a.modoForcado) && a.modoForcado !== atual.modo) atual.modo = a.modoForcado;
		if (atual.materiaModulo !== a.materiaModulo) atual.materiaModulo = a.materiaModulo;
		garantirGeracoesPendentes(r, atual);
		return;
	}

	// Nova sessão: 1ª sessão da nota começa no DIAGNÓSTICO; após CONCLUIDO, um novo bloco recomeça pela Ponte.
	if (atual) podarChamadasDoEscopo(r, escopoSessao(atual));
	const texto = textoSeguro(a.textoNota, Number.MAX_SAFE_INTEGER);
	const modo: ModoPedagogico = modoValido(a.modoForcado)
		? a.modoForcado
		: detectarModoDenso(texto)
			? "TEXTO_DENSO_INTERPRETACAO"
			: "EXATAS_PROCEDURAL";
	const estado: KumonFeynmanSaveState = {
		sessionId: r.gerarId(),
		notaPath: a.notaPath,
		materiaModulo: a.materiaModulo,
		blocoNumero,
		dominioAtual: Math.max(dominioFrontmatter, clampDominio(atual?.dominioAtual)),
		modo,
		faseAtual: atual ? "PONTE_INTUITIVA" : "DIAGNOSTICO",
		pontoFacil: atual?.pontoFacil ?? "N1",
		mecanica: "Pendente",
		conceito: "Pendente",
		retesteMotivos: [],
		ciclosRecuperacao: 0,
		bateriasExecutadas: { N1: 0, N2: 0, N3: 0 },
		preExecucao: {},
		diagnosticoQuestoes: atual ? atual.diagnosticoQuestoes : [],
		ponte: null,
		bateriaAtual: null,
		indiceSlotAtual: 0,
		feynmanPerguntas: [],
		lacunasDetectadas: [],
		ultimaAtualizacao: r.nowIso,
		slotsIntercaladosPlanejados: planejarIntercalacao(candidatas(a.candidatasIntercalacao), a.notaPath, blocoNumero),
		mensagemFase: atual ? `Novo bloco (${blocoNumero}) iniciado pela Ponte Intuitiva.` : "Diagnóstico: 2 questões para calibrar o ponto de partida.",
	};
	r.estado = estado;
	enfileirarFrontmatter(r, escopoSessao(estado), { notaPath: estado.notaPath, srpg_bloco: blocoNumero });
	if (atual) enfileirarPonte(r, estado);
	else enfileirarDiagnostico(r, estado);
}

/* -------------------------------- Diagnóstico ------------------------------ */

export function diagnosticoGerado(r: Rascunho, a: Acao<"DIAGNOSTICO_GERADO">): void {
	if (!Array.isArray(a.questoes) || a.questoes.length !== 2) return;
	if (!a.questoes.every((q) => typeof q === "object" && q !== null && typeof q.enunciado === "string" && q.enunciado.trim() !== "")) return;
	const efeito = consumirChamada(r, a.effectId, "gerarDiagnostico", a.sessionId);
	const estado = sessaoAtiva(r, a.sessionId);
	if (!efeito || !estado || estado.faseAtual !== "DIAGNOSTICO" || estado.diagnosticoQuestoes.length === 2) return;
	estado.diagnosticoQuestoes = a.questoes.map((q, i) => ({
		id: typeof q.id === "string" && q.id !== "" ? q.id : `diag-${i + 1}`,
		nivel: q.nivel === 2 ? 2 : 1,
		enunciado: textoSeguro(q.enunciado),
		gabaritoInterno: textoSeguro(q.gabaritoInterno),
	}));
}

export function submeterDiagnostico(r: Rascunho, a: Acao<"SUBMETER_DIAGNOSTICO">): void {
	const estado = sessaoAtiva(r);
	if (!estado || estado.faseAtual !== "DIAGNOSTICO" || estado.diagnosticoQuestoes.length !== 2) return;
	if (!Array.isArray(a.respostas) || a.respostas.length !== 2 || a.respostas.some((x) => typeof x !== "string")) return;
	if (estado.diagnosticoQuestoes.some((q) => q.correta !== undefined)) return;
	const escopo = escopoSessao(estado);
	if (chamadaEmVoo(r, escopo, "avaliarDiagnostico")) return;
	const respostas: [string, string] = [textoSeguro(a.respostas[0]).trim(), textoSeguro(a.respostas[1]).trim()];
	estado.diagnosticoQuestoes.forEach((q, i) => {
		q.respostaUsuario = respostas[i];
	});
	enfileirarIA(r, escopo, {
		operacao: "avaliarDiagnostico",
		sessionId: estado.sessionId,
		args: {
			notaPath: estado.notaPath,
			textoNota: TEXTO_NOTA_HIDRATADO,
			questoes: estado.diagnosticoQuestoes.map((q) => ({ ...q })),
			respostas,
		},
	});
}

export function resultadoDiagnostico(r: Rascunho, a: Acao<"RESULTADO_DIAGNOSTICO">): void {
	if (!Array.isArray(a.avaliacoes) || a.avaliacoes.length !== 2 || a.avaliacoes.some((v) => typeof v !== "boolean")) return;
	const efeito = consumirChamada(r, a.effectId, "avaliarDiagnostico", a.sessionId);
	const estado = sessaoAtiva(r, a.sessionId);
	if (!efeito || !estado || estado.faseAtual !== "DIAGNOSTICO" || estado.diagnosticoQuestoes.length !== 2) return;
	estado.diagnosticoQuestoes.forEach((q, i) => {
		q.correta = a.avaliacoes[i];
	});
	// 1 tentativa pedagógica por questão: 2/2 → N2; <= 1/2 → N1.
	const acertos = a.avaliacoes.filter((v) => v).length;
	estado.pontoFacil = acertos === 2 ? "N2" : "N1";
	estado.faseAtual = "PONTE_INTUITIVA";
	estado.mensagemFase = `Diagnóstico: ${acertos}/2 — ponto de partida ${estado.pontoFacil}.`;
	enfileirarPonte(r, estado);
}

/* ------------------------------ Ponte Intuitiva ---------------------------- */

export function ponteGerada(r: Rascunho, a: Acao<"PONTE_GERADA">): void {
	const p = a.ponte;
	if (typeof p !== "object" || p === null || typeof p.microCheck !== "object" || p.microCheck === null) return;
	const opcoes = p.microCheck.opcoes;
	if (!Array.isArray(opcoes) || opcoes.length !== 3 || opcoes.some((o) => typeof o !== "string")) return;
	if (p.microCheck.indiceCorreto !== 0 && p.microCheck.indiceCorreto !== 1 && p.microCheck.indiceCorreto !== 2) return;
	const efeito = consumirChamada(r, a.effectId, "gerarPonteIntuitiva", a.sessionId);
	const estado = sessaoAtiva(r, a.sessionId);
	if (!efeito || !estado || estado.faseAtual !== "PONTE_INTUITIVA" || estado.ponte !== null) return;
	estado.ponte = {
		analogia: textoSeguro(p.analogia),
		limitesRegra: textoSeguro(p.limitesRegra),
		microCheck: {
			pergunta: textoSeguro(p.microCheck.pergunta),
			opcoes: [textoSeguro(opcoes[0]), textoSeguro(opcoes[1]), textoSeguro(opcoes[2])],
			indiceCorreto: p.microCheck.indiceCorreto,
			explicacao: textoSeguro(p.microCheck.explicacao),
		},
		tentativas: 0,
		concluida: false,
		feedbackAtual: "",
	};
}

export function submeterMicrocheckPonte(r: Rascunho, a: Acao<"SUBMETER_MICROCHECK_PONTE">): void {
	const estado = sessaoAtiva(r);
	const ponte = estado?.ponte;
	if (!estado || !ponte || estado.faseAtual !== "PONTE_INTUITIVA" || ponte.concluida) return;
	if ((a.indiceEscolhido !== 0 && a.indiceEscolhido !== 1 && a.indiceEscolhido !== 2) || ponte.tentativas >= CAP_TENTATIVAS_PONTE) return;
	ponte.tentativas += 1;
	if (a.indiceEscolhido === ponte.microCheck.indiceCorreto) {
		ponte.concluida = true;
		ponte.feedbackAtual = `Correto. ${ponte.microCheck.explicacao}`.trim();
		return;
	}
	if (ponte.tentativas >= CAP_TENTATIVAS_PONTE) {
		// 2ª falha: explicação objetiva, lacuna registrada e liberação do ponto de partida.
		ponte.concluida = true;
		ponte.feedbackAtual = ponte.microCheck.explicacao;
		adicionarLacuna(estado, `Ponte Intuitiva: ${ponte.microCheck.pergunta}`);
		return;
	}
	ponte.feedbackAtual = "Ainda não. Releia a analogia e os limites da regra e tente de novo.";
}

export function concluirPonte(r: Rascunho, a: Acao<"CONCLUIR_PONTE">): void {
	const estado = sessaoAtiva(r);
	if (!estado || estado.faseAtual !== "PONTE_INTUITIVA" || !estado.ponte?.concluida) return;
	estado.slotsIntercaladosPlanejados = planejarIntercalacao(candidatas(a.candidatasIntercalacao), estado.notaPath, estado.blocoNumero);
	// `pontoFacil` torna-se imutável a partir daqui.
	if (estado.pontoFacil === "N2") {
		estado.bateriasExecutadas.N1 = 0;
		estado.mecanica = "Pendente";
		estado.mensagemFase = "Ponte concluída. Ponto de partida N2: Pré-Execução em 1 linha.";
		iniciarNivel(r, estado, 2);
		return;
	}
	estado.mensagemFase = "Ponte concluída. N1: 3 itens, meta 3/3.";
	iniciarNivel(r, estado, 1);
}

/* ---------------------------------- Feynman -------------------------------- */

function resolvida(p: PerguntaFeynmanState): boolean {
	return p.aprovado || p.respostaModeloExibida;
}

function indiceValido(valor: unknown): valor is 1 | 2 | 3 {
	return valor === 1 || valor === 2 || valor === 3;
}

export function submeterFeynman(r: Rascunho, a: Acao<"SUBMETER_FEYNMAN">): void {
	const estado = sessaoAtiva(r);
	if (!estado || estado.faseAtual !== "FEYNMAN" || estado.feynmanPerguntas.length !== 3 || !indiceValido(a.indice)) return;
	const resposta = textoSeguro(a.resposta).trim();
	const pergunta = estado.feynmanPerguntas[a.indice - 1];
	const proxima = estado.feynmanPerguntas.find((p) => !resolvida(p));
	if (resposta === "" || !pergunta || proxima !== pergunta || pergunta.tentativas >= CAP_TENTATIVAS_FEYNMAN) return;
	const escopo = escopoSessao(estado);
	if (chamadaEmVoo(r, escopo, "avaliarFeynman")) return;
	if (chamadaEmVoo(r, escopo, "gerarVariacaoFeynman", (p) => p.operacao === "gerarVariacaoFeynman" && p.args.indice === a.indice)) return;
	enfileirarIA(r, escopo, {
		operacao: "avaliarFeynman",
		sessionId: estado.sessionId,
		args: { notaPath: estado.notaPath, indice: a.indice, pergunta: pergunta.pergunta, resposta, textoNota: TEXTO_NOTA_HIDRATADO },
	});
}

export function resultadoFeynman(r: Rascunho, a: Acao<"RESULTADO_FEYNMAN">): void {
	if (typeof a.aprovado !== "boolean" || !indiceValido(a.indice)) return;
	const efeito = consumirChamada(r, a.effectId, "avaliarFeynman", a.sessionId, (p) => p.args.indice === a.indice);
	const estado = sessaoAtiva(r, a.sessionId);
	if (!efeito || !estado || estado.faseAtual !== "FEYNMAN" || estado.feynmanPerguntas.length !== 3) return;
	const pergunta = estado.feynmanPerguntas[a.indice - 1];
	if (!pergunta || resolvida(pergunta) || pergunta.tentativas >= CAP_TENTATIVAS_FEYNMAN) return;
	pergunta.tentativas += 1;
	pergunta.feedbackAtual = textoSeguro(a.feedbackTutor);
	const modelo = textoSeguro(a.respostaModelo).trim();
	if (a.aprovado) {
		pergunta.aprovado = true;
	} else {
		adicionarLacuna(estado, a.lacunaDetectada);
		if (pergunta.tentativas >= CAP_TENTATIVAS_FEYNMAN) {
			// 2ª falha: resposta-modelo exibida, `conceito = "Reteste"` (CONCEITO) e avanço para a próxima pergunta.
			if (modelo !== "") pergunta.respostaModelo = modelo;
			pergunta.respostaModeloExibida = true;
			adicionarMotivo(estado, "CONCEITO");
			definirConceito(r, estado, "Reteste");
		}
	}
	if (estado.feynmanPerguntas.every(resolvida)) fecharFeynman(r, estado);
}

function fecharFeynman(r: Rascunho, estado: KumonFeynmanSaveState): void {
	if (estado.feynmanPerguntas.every((p) => p.aprovado)) {
		removerMotivos(estado, ["CONCEITO"]);
		definirConceito(r, estado, "OK");
	} else {
		definirConceito(r, estado, "Reteste");
	}
	if (estado.mecanica === "OK" && estado.conceito === "OK") concluirSessao(r, estado);
	else entrarAguardandoReteste(r, estado);
}

export function variacaoFeynmanGerada(r: Rascunho, a: Acao<"VARIACAO_FEYNMAN_GERADA">): void {
	if (!indiceValido(a.indice) || typeof a.perguntaVariacao !== "string" || a.perguntaVariacao.trim() === "") return;
	const efeito = consumirChamada(r, a.effectId, "gerarVariacaoFeynman", a.sessionId, (p) => p.args.indice === a.indice);
	const estado = sessaoAtiva(r, a.sessionId);
	if (!efeito || !estado || estado.faseAtual !== "FEYNMAN") return;
	const pergunta = estado.feynmanPerguntas[a.indice - 1];
	if (!pergunta || resolvida(pergunta) || pergunta.tentativas !== 0) return;
	pergunta.pergunta = textoSeguro(a.perguntaVariacao).trim();
	const modelo = textoSeguro(a.respostaModelo).trim();
	if (modelo !== "") pergunta.respostaModelo = modelo;
	else delete pergunta.respostaModelo;
	pergunta.respostaModeloExibida = false;
}

/* ------------------------- Recuperação Direcionada ------------------------- */

/**
 * `INICIAR_RECUPERACAO` (§3.4): sempre por clique explícito; `ciclosRecuperacao += 1`; `pontoFacil` ignorado.
 * Mecânica em Reteste → bateria N3 (`bateriasExecutadas.N3 = 0`, `preExecucao.n3` preservado); só depois, e com
 * NOVO clique, o pilar Feynman (variações das perguntas não aprovadas).
 */
export function iniciarRecuperacao(r: Rascunho, a: Acao<"INICIAR_RECUPERACAO">): void {
	const estado = sessaoAtiva(r);
	if (!estado || estado.faseAtual !== "AGUARDANDO_RETESTE") return;
	if (estado.mecanica === "OK" && estado.conceito === "OK") {
		concluirSessao(r, estado);
		return;
	}
	estado.ciclosRecuperacao += 1;
	estado.slotsIntercaladosPlanejados = planejarIntercalacao(candidatas(a.candidatasIntercalacao), estado.notaPath, estado.blocoNumero);
	if (estado.mecanica !== "OK") {
		estado.bateriasExecutadas.N3 = 0;
		estado.mensagemFase = `Recuperação ${estado.ciclosRecuperacao}: retestando a execução no N3.`;
		iniciarNivel(r, estado, 3);
		return;
	}
	if (estado.conceito === "Pendente" || estado.feynmanPerguntas.length !== 3) {
		entrarFeynman(r, estado);
		return;
	}
	estado.faseAtual = "FEYNMAN";
	estado.bateriaAtual = null;
	estado.indiceSlotAtual = 0;
	estado.mensagemFase = `Recuperação ${estado.ciclosRecuperacao}: variações das perguntas Feynman não aprovadas.`;
	for (const pergunta of estado.feynmanPerguntas) {
		if (pergunta.aprovado) continue;
		pergunta.tentativas = 0;
		pergunta.respostaModeloExibida = false;
		pergunta.feedbackAtual = "";
		enfileirarVariacao(r, estado, pergunta);
	}
	if (estado.feynmanPerguntas.every((p) => p.aprovado)) {
		estado.feynmanPerguntas = perguntasFeynmanFixas();
	}
}
