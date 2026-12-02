/**
 * Motor Kumon-Feynman — Gate do Módulo (DELTA_SPEC §2.1, §3.1 "Gate", §3.5 "Gate de Módulo"). Módulo 100% PURO.
 *
 * Ciclo: INATIVO ─(3 blocos CONCLUIDO)→ MODULO_CACA_ERRO (cap 2) → MODULO_SIMULADO (5 questões, meta 4/5, cap 2)
 * → APROVADO (+50 XP, zera contador) | REPROVADO (Reteste nas notas culpadas, zera contador, 0 XP).
 */

import type { EngineAction, ModuloProgressState, QuestaoSimuladoModulo } from "./types";
import {
	ACERTOS_MINIMOS_SIMULADO,
	CAP_TENTATIVAS_CACA_ERRO,
	CAP_TENTATIVAS_SIMULADO,
	GERACOES_GATE_SEM_REUSO,
	MAX_HASHES_QUESTOES,
	QUESTOES_SIMULADO_MODULO,
	TEXTO_NOTA_HIDRATADO,
	XP_BONUS_MODULO,
	chamadaEmVoo,
	consumirChamada,
	enfileirarFrontmatter,
	enfileirarIA,
	enfileirarRecompensa,
	escopoModulo,
	hashQuestao,
	textoSeguro,
	type Rascunho,
} from "./engine-util";

type Acao<T extends EngineAction["tipo"]> = Extract<EngineAction, { tipo: T }>;

export function moduloPadrao(materiaModulo: string): ModuloProgressState {
	return {
		materiaModulo,
		faseGate: "INATIVO",
		blocosConcluidosDesdeUltimoGate: 0,
		gateCycleId: "",
		cacaErroAprovado: false,
		tentativasCacaErro: 0,
		tentativasGateSimulado: 0,
		notasDosBlocos: [],
		hashesQuestoesUsadas: [],
	};
}

export function gateEmAndamento(modulo: ModuloProgressState): boolean {
	return modulo.faseGate === "MODULO_CACA_ERRO" || modulo.faseGate === "MODULO_SIMULADO";
}

/** `INICIAR_BLOCO` (§3.5): APROVADO/REPROVADO → INATIVO; um Gate em andamento nunca é descartado. */
export function reabrirModulo(modulo: ModuloProgressState): void {
	if (modulo.faseGate === "APROVADO" || modulo.faseGate === "REPROVADO") modulo.faseGate = "INATIVO";
}

function enfileirarGeracao(r: Rascunho, modulo: ModuloProgressState): void {
	const geracoes = modulo.geracoesGate ?? 1;
	enfileirarIA(r, escopoModulo(modulo.materiaModulo), {
		operacao: "gerarGateModulo",
		gateCycleId: modulo.gateCycleId,
		args: {
			materiaModulo: modulo.materiaModulo,
			notasModulo: modulo.notasDosBlocos.map((path) => ({ path, texto: TEXTO_NOTA_HIDRATADO })),
			hashesExcluidos: [...modulo.hashesQuestoesUsadas],
			permitirReutilizacao: geracoes > GERACOES_GATE_SEM_REUSO,
		},
	});
}

/** Abre um novo ciclo de Gate (`blocosConcluidosDesdeUltimoGate` atingiu 3): novo `gateCycleId` + `gerarGateModulo`. */
export function iniciarCicloGate(r: Rascunho, modulo: ModuloProgressState): void {
	modulo.gateCycleId = r.gerarId();
	modulo.faseGate = "MODULO_CACA_ERRO";
	modulo.cacaErroAprovado = false;
	modulo.tentativasCacaErro = 0;
	modulo.tentativasGateSimulado = 0;
	modulo.conteudoGate = null;
	modulo.geracoesGate = 1;
	delete modulo.feedbackCacaErro;
	delete modulo.resultadosSimulado;
	enfileirarGeracao(r, modulo);
}

/** Retomada: Gate em andamento sem conteúdo e sem geração em voo recebe nova `gerarGateModulo`. */
export function garantirGeracaoGate(r: Rascunho, modulo: ModuloProgressState): void {
	if (!gateEmAndamento(modulo) || modulo.gateCycleId === "") return;
	const conteudo = modulo.conteudoGate;
	const faltando = !conteudo || (modulo.faseGate === "MODULO_SIMULADO" && conteudo.simulado.length !== QUESTOES_SIMULADO_MODULO);
	if (faltando && !chamadaEmVoo(r, escopoModulo(modulo.materiaModulo), "gerarGateModulo")) enfileirarGeracao(r, modulo);
}

function registrarHashes(modulo: ModuloProgressState, hashes: readonly string[]): void {
	for (const hash of hashes) {
		const existente = modulo.hashesQuestoesUsadas.indexOf(hash);
		if (existente >= 0) modulo.hashesQuestoesUsadas.splice(existente, 1);
		modulo.hashesQuestoesUsadas.push(hash);
	}
	while (modulo.hashesQuestoesUsadas.length > MAX_HASHES_QUESTOES) modulo.hashesQuestoesUsadas.shift();
}

/** Marca notas com `srpg_mecanica: "Reteste"` (`MotivoReteste: "GATE_MODULO"`) — uma escrita por nota. */
function marcarNotasGate(r: Rascunho, modulo: ModuloProgressState, notas: readonly string[]): void {
	for (const notaPath of new Set(notas)) {
		if (notaPath !== "") enfileirarFrontmatter(r, escopoModulo(modulo.materiaModulo), { notaPath, srpg_mecanica: "Reteste" });
	}
}

function encerrarCiclo(modulo: ModuloProgressState, fase: "APROVADO" | "REPROVADO"): void {
	modulo.faseGate = fase;
	modulo.blocosConcluidosDesdeUltimoGate = 0;
	modulo.notasDosBlocos = [];
}

function questoesValidas(bruto: unknown): bruto is QuestaoSimuladoModulo[] {
	return (
		Array.isArray(bruto) &&
		bruto.length === QUESTOES_SIMULADO_MODULO &&
		bruto.every(
			(q: unknown) =>
				typeof q === "object" &&
				q !== null &&
				typeof (q as QuestaoSimuladoModulo).enunciado === "string" &&
				(q as QuestaoSimuladoModulo).enunciado.trim() !== "" &&
				typeof (q as QuestaoSimuladoModulo).gabaritoInterno === "string" &&
				typeof (q as QuestaoSimuladoModulo).notaOrigemPath === "string",
		)
	);
}

/* --------------------------------- Reducers -------------------------------- */

export function gateGerado(r: Rascunho, a: Acao<"GATE_GERADO">): void {
	if (!questoesValidas(a.simulado) || typeof a.cacaErro !== "object" || a.cacaErro === null) return;
	if (typeof a.cacaErro.textoComErro !== "string" || a.cacaErro.textoComErro.trim() === "") return;
	const efeito = consumirChamada(r, a.effectId, "gerarGateModulo", a.gateCycleId);
	const modulo = r.modulo;
	if (!efeito || !modulo || modulo.gateCycleId !== a.gateCycleId || !gateEmAndamento(modulo)) return;
	const notas = modulo.notasDosBlocos;
	// O motor é a autoridade da atribuição: uma `notaOrigemPath` fora do ciclo é redistribuída deterministicamente.
	const simulado: QuestaoSimuladoModulo[] = a.simulado.map((q, i) => ({
		enunciado: textoSeguro(q.enunciado),
		notaOrigemPath: notas.includes(q.notaOrigemPath) || notas.length === 0 ? q.notaOrigemPath : notas[i % notas.length],
		gabaritoInterno: textoSeguro(q.gabaritoInterno),
	}));
	const hashes = simulado.map((q) => hashQuestao(q.notaOrigemPath, q.enunciado));
	const usados = new Set(modulo.hashesQuestoesUsadas);
	const repetidas = new Set(hashes).size < hashes.length || hashes.some((h) => usados.has(h));
	if (repetidas && efeito.payload.args.permitirReutilizacao !== true) {
		// §3.5: 1 tentativa alternativa; depois `permitirReutilizacao: true` (reuso FIFO, sem bloquear o módulo).
		modulo.geracoesGate = (modulo.geracoesGate ?? 1) + 1;
		enfileirarGeracao(r, modulo);
		return;
	}
	registrarHashes(modulo, hashes);
	const cacaErro =
		modulo.faseGate === "MODULO_SIMULADO" && modulo.conteudoGate
			? modulo.conteudoGate.cacaErro
			: { textoComErro: textoSeguro(a.cacaErro.textoComErro), explicacaoGabarito: textoSeguro(a.cacaErro.explicacaoGabarito) };
	modulo.conteudoGate = { cacaErro, simulado };
	modulo.geracoesGate = 1;
}

export function submeterCacaErro(r: Rascunho, a: Acao<"SUBMETER_CACA_ERRO">): void {
	const modulo = r.modulo;
	if (!modulo || modulo.faseGate !== "MODULO_CACA_ERRO" || !modulo.conteudoGate) return;
	if (modulo.tentativasCacaErro >= CAP_TENTATIVAS_CACA_ERRO) return;
	const resposta = textoSeguro(a.resposta).trim();
	const escopo = escopoModulo(modulo.materiaModulo);
	if (resposta === "" || chamadaEmVoo(r, escopo, "avaliarCacaErro")) return;
	enfileirarIA(r, escopo, {
		operacao: "avaliarCacaErro",
		gateCycleId: modulo.gateCycleId,
		args: {
			materiaModulo: modulo.materiaModulo,
			textoComErro: modulo.conteudoGate.cacaErro.textoComErro,
			explicacaoGabarito: modulo.conteudoGate.cacaErro.explicacaoGabarito,
			resposta,
		},
	});
}

export function resultadoCacaErro(r: Rascunho, a: Acao<"RESULTADO_CACA_ERRO">): void {
	if (typeof a.identificouErro !== "boolean" || typeof a.explicouCausa !== "boolean" || typeof a.apresentouCorrecao !== "boolean") return;
	const efeito = consumirChamada(r, a.effectId, "avaliarCacaErro", a.gateCycleId);
	const modulo = r.modulo;
	if (!efeito || !modulo || modulo.gateCycleId !== a.gateCycleId || modulo.faseGate !== "MODULO_CACA_ERRO") return;
	if (modulo.tentativasCacaErro >= CAP_TENTATIVAS_CACA_ERRO) return;
	modulo.tentativasCacaErro += 1;
	modulo.feedbackCacaErro = textoSeguro(a.feedback);
	// O MOTOR calcula a aprovação (§5 item 11).
	if (a.identificouErro && a.explicouCausa && a.apresentouCorrecao) {
		modulo.cacaErroAprovado = true;
		modulo.faseGate = "MODULO_SIMULADO";
		return;
	}
	if (modulo.tentativasCacaErro >= CAP_TENTATIVAS_CACA_ERRO) {
		modulo.cacaErroAprovado = false;
		marcarNotasGate(r, modulo, modulo.notasDosBlocos);
		modulo.faseGate = "MODULO_SIMULADO";
	}
}

export function submeterSimuladoModulo(r: Rascunho, a: Acao<"SUBMETER_SIMULADO_MODULO">): void {
	const modulo = r.modulo;
	if (!modulo || modulo.faseGate !== "MODULO_SIMULADO" || !modulo.conteudoGate) return;
	if (modulo.conteudoGate.simulado.length !== QUESTOES_SIMULADO_MODULO || modulo.tentativasGateSimulado >= CAP_TENTATIVAS_SIMULADO) return;
	if (!Array.isArray(a.respostas) || a.respostas.length !== QUESTOES_SIMULADO_MODULO) return;
	if (a.respostas.some((resposta) => typeof resposta !== "string")) return;
	const escopo = escopoModulo(modulo.materiaModulo);
	if (chamadaEmVoo(r, escopo, "avaliarSimuladoModulo") || chamadaEmVoo(r, escopo, "gerarGateModulo")) return;
	enfileirarIA(r, escopo, {
		operacao: "avaliarSimuladoModulo",
		gateCycleId: modulo.gateCycleId,
		args: {
			materiaModulo: modulo.materiaModulo,
			questoes: modulo.conteudoGate.simulado.map((q) => ({ ...q })),
			respostas: a.respostas.map((resposta) => textoSeguro(resposta)),
		},
	});
}

export function resultadoSimuladoModulo(r: Rascunho, a: Acao<"RESULTADO_SIMULADO_MODULO">): void {
	if (!Array.isArray(a.resultadosSimulado) || a.resultadosSimulado.length !== QUESTOES_SIMULADO_MODULO) return;
	const porIndice = new Map<number, { correta: boolean; explicacao: string }>();
	for (const resultado of a.resultadosSimulado) {
		if (typeof resultado !== "object" || resultado === null || typeof resultado.correta !== "boolean") return;
		if (!Number.isInteger(resultado.indice) || resultado.indice < 0 || resultado.indice >= QUESTOES_SIMULADO_MODULO) return;
		porIndice.set(resultado.indice, { correta: resultado.correta, explicacao: textoSeguro(resultado.explicacao) });
	}
	if (porIndice.size !== QUESTOES_SIMULADO_MODULO) return;
	const efeito = consumirChamada(r, a.effectId, "avaliarSimuladoModulo", a.gateCycleId);
	const modulo = r.modulo;
	if (!efeito || !modulo || modulo.gateCycleId !== a.gateCycleId || modulo.faseGate !== "MODULO_SIMULADO") return;
	const conteudo = modulo.conteudoGate;
	if (!conteudo || conteudo.simulado.length !== QUESTOES_SIMULADO_MODULO || modulo.tentativasGateSimulado >= CAP_TENTATIVAS_SIMULADO) return;
	modulo.tentativasGateSimulado += 1;
	// A origem de cada questão vem do conteúdo persistido pelo motor (nunca do eco da IA).
	modulo.resultadosSimulado = conteudo.simulado.map((questao, indice) => {
		const avaliado = porIndice.get(indice) ?? { correta: false, explicacao: "" };
		return { indice, correta: avaliado.correta, notaOrigemPath: questao.notaOrigemPath, explicacao: avaliado.explicacao };
	});
	const acertos = modulo.resultadosSimulado.filter((resultado) => resultado.correta).length;
	const simuladoAprovado = acertos >= ACERTOS_MINIMOS_SIMULADO;
	if (modulo.cacaErroAprovado && simuladoAprovado) {
		encerrarCiclo(modulo, "APROVADO");
		enfileirarRecompensa(r, escopoModulo(modulo.materiaModulo), `${modulo.gateCycleId}:MODULE_GATE_SUCCESS`, {
			campo: "xp",
			xpDelta: XP_BONUS_MODULO,
		});
		return;
	}
	marcarNotasGate(
		r,
		modulo,
		modulo.resultadosSimulado.filter((resultado) => !resultado.correta).map((resultado) => resultado.notaOrigemPath),
	);
	if (simuladoAprovado || modulo.tentativasGateSimulado >= CAP_TENTATIVAS_SIMULADO) {
		// Reprovação idempotente: o resultado é correlacionado por `gateCycleId` e o efeito original já foi podado.
		encerrarCiclo(modulo, "REPROVADO");
		return;
	}
	// 1ª falha do simulado: 1 repetição com questões inéditas (o caça-erro já avaliado é preservado).
	modulo.conteudoGate = { cacaErro: conteudo.cacaErro, simulado: [] };
	modulo.geracoesGate = 1;
	enfileirarGeracao(r, modulo);
}
