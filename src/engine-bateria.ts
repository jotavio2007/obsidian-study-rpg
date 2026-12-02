/**
 * Motor Kumon-Feynman — baterias N1/N2/N3 (DELTA_SPEC §3.1–§3.3): Pré-Execução, escalonamento por slot
 * (micro-dica → exemplo paralelo → co-construção + 1 substituto), pontuação estrita, Fronteira no slot 4 do N3,
 * reforço (cap 2 baterias/nível) e contaminação de erro intercalado. Módulo 100% PURO.
 */

import type { EngineAction, HistoricoItemOriginal, ItemBateria, KumonFeynmanSaveState } from "./types";
import { aposAprovacaoN3, entrarAguardandoReteste, iniciarNivel, novaBateria } from "./engine-transicoes";
import {
	CAP_BATERIAS_POR_NIVEL,
	CAP_FALHAS_SLOT,
	CAP_TENTATIVAS_PRE_EXECUCAO,
	MARCADOR_PEDIDO_DE_DICA,
	META_POR_NIVEL,
	SLOTS_POR_NIVEL,
	SLOT_FRONTEIRA,
	TEXTO_NOTA_HIDRATADO,
	XP_SLOT,
	adicionarLacuna,
	adicionarMotivo,
	chamadaEmVoo,
	clonar,
	consumirChamada,
	definirMecanica,
	enfileirarFrontmatter,
	enfileirarIA,
	enfileirarRecompensa,
	escopoSessao,
	faseDoNivel,
	nivelDaFase,
	pontua,
	removerMotivos,
	textoSeguro,
	type Rascunho,
} from "./engine-util";

type Acao<T extends EngineAction["tipo"]> = Extract<EngineAction, { tipo: T }>;

function sessaoAtiva(r: Rascunho, sessionId?: unknown): KumonFeynmanSaveState | null {
	const estado = r.estado;
	if (!estado) return null;
	if (sessionId !== undefined && estado.sessionId !== sessionId) return null;
	return estado;
}

function chavePre(nivel: 2 | 3): "n2" | "n3" {
	return nivel === 2 ? "n2" : "n3";
}

function nivelValido(valor: unknown): valor is 1 | 2 | 3 {
	return valor === 1 || valor === 2 || valor === 3;
}

/* ------------------------------- Pré-Execução ------------------------------ */

export function submeterPreExecucao(r: Rascunho, a: Acao<"SUBMETER_PRE_EXECUCAO">): void {
	const estado = sessaoAtiva(r);
	if (!estado || (a.nivel !== 2 && a.nivel !== 3) || estado.faseAtual !== faseDoNivel(a.nivel)) return;
	const chave = chavePre(a.nivel);
	const registro = estado.preExecucao[chave];
	if (registro?.aprovada || (registro?.tentativas ?? 0) >= CAP_TENTATIVAS_PRE_EXECUCAO) return;
	// N2: 1 linha (`Ferramenta/Regra + Condição de validade`); N3: até 3 linhas (o que se pede / princípio / hipóteses).
	const bruto = textoSeguro(a.texto).trim();
	const texto = a.nivel === 2 ? bruto.replace(/\s+/g, " ") : bruto.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "").join("\n");
	const escopo = escopoSessao(estado);
	if (texto === "" || chamadaEmVoo(r, escopo, "avaliarPreExecucao")) return;
	estado.preExecucao[chave] = {
		texto,
		aprovada: false,
		tentativas: registro?.tentativas ?? 0,
		feedback: registro?.feedback ?? "",
	};
	enfileirarIA(r, escopo, {
		operacao: "avaliarPreExecucao",
		sessionId: estado.sessionId,
		args: { notaPath: estado.notaPath, nivel: a.nivel, texto, textoNota: TEXTO_NOTA_HIDRATADO },
	});
}

export function resultadoPreExecucao(r: Rascunho, a: Acao<"RESULTADO_PRE_EXECUCAO">): void {
	if (typeof a.aprovada !== "boolean" || (a.nivel !== 2 && a.nivel !== 3)) return;
	const efeito = consumirChamada(r, a.effectId, "avaliarPreExecucao", a.sessionId, (p) => p.args.nivel === a.nivel);
	const estado = sessaoAtiva(r, a.sessionId);
	if (!efeito || !estado || estado.faseAtual !== faseDoNivel(a.nivel)) return;
	const registro = estado.preExecucao[chavePre(a.nivel)];
	if (!registro || registro.aprovada || registro.tentativas >= CAP_TENTATIVAS_PRE_EXECUCAO) return;
	registro.tentativas += 1;
	registro.feedback = textoSeguro(a.feedback);
	if (a.aprovada) {
		registro.aprovada = true;
		return;
	}
	if (registro.tentativas >= CAP_TENTATIVAS_PRE_EXECUCAO) {
		// 2ª rejeição: exemplo-modelo, auto-aprovação por cap e `mecanica = "Reteste"` (PRE_EXECUCAO).
		registro.aprovada = true;
		registro.exemploModelo = textoSeguro(a.exemploModelo);
		adicionarMotivo(estado, "PRE_EXECUCAO");
		definirMecanica(r, estado, "Reteste");
	}
}

/* --------------------------------- Bateria --------------------------------- */

export function bateriaGerada(r: Rascunho, a: Acao<"BATERIA_GERADA">): void {
	if (!nivelValido(a.nivel) || !Array.isArray(a.itens) || a.itens.length !== SLOTS_POR_NIVEL[a.nivel]) return;
	const validos = a.itens.every(
		(item) => typeof item === "object" && item !== null && typeof item.enunciado === "string" && item.enunciado.trim() !== "",
	);
	if (!validos) return;
	const efeito = consumirChamada(r, a.effectId, "gerarBateria", a.sessionId, (p) => p.args.nivel === a.nivel);
	const estado = sessaoAtiva(r, a.sessionId);
	if (!efeito || !estado || estado.faseAtual !== faseDoNivel(a.nivel) || estado.bateriaAtual !== null) return;
	const plano = new Map(efeito.payload.args.slotsIntercalados.map((s) => [s.slotIndex, s.notaOrigemPath]));
	// O motor é a autoridade das posições: INTERCALADO nos slots planejados, FRONTEIRA no slot 4 do N3, ATUAL no resto.
	estado.bateriaAtual = a.itens.map((gerado, slotIndex): ItemBateria => {
		const intercalada = plano.get(slotIndex);
		const origem = a.nivel === 3 && slotIndex === SLOT_FRONTEIRA ? "FRONTEIRA" : intercalada !== undefined ? "INTERCALADO" : "ATUAL";
		return {
			slotIndex,
			id: r.gerarId(),
			enunciado: textoSeguro(gerado.enunciado),
			origem,
			notaOrigemPath: origem === "INTERCALADO" && intercalada !== undefined ? intercalada : estado.notaPath,
			tentativas: 0,
			statusResolucao: "PENDENTE",
			ehSubstituto: false,
			historicoSubstituicoes: [],
			historicoDicas: [],
			gabaritoInterno: textoSeguro(gerado.gabaritoInterno),
		};
	});
	estado.indiceSlotAtual = 0;
}

/** Item do slot atual apto a receber resposta/pedido de dica (Pré-Execução de N2/N3 já liberado, sem avaliação em voo). */
function itemRespondivel(r: Rascunho, estado: KumonFeynmanSaveState): ItemBateria | null {
	const nivel = nivelDaFase(estado.faseAtual);
	if (nivel === null || !estado.bateriaAtual) return null;
	if (nivel !== 1 && estado.preExecucao[chavePre(nivel)]?.aprovada !== true) return null;
	const item = estado.bateriaAtual[estado.indiceSlotAtual];
	if (!item || item.statusResolucao !== "PENDENTE") return null;
	if (chamadaEmVoo(r, escopoSessao(estado), "avaliarRespostaItem")) return null;
	return item;
}

function enfileirarAvaliacao(r: Rascunho, estado: KumonFeynmanSaveState, item: ItemBateria, resposta: string): void {
	enfileirarIA(r, escopoSessao(estado), {
		operacao: "avaliarRespostaItem",
		sessionId: estado.sessionId,
		args: { notaPath: estado.notaPath, slotIndex: item.slotIndex, item: clonar(item), resposta, textoNota: TEXTO_NOTA_HIDRATADO },
	});
}

export function submeterRespostaItem(r: Rascunho, a: Acao<"SUBMETER_RESPOSTA_ITEM">): void {
	const estado = sessaoAtiva(r);
	const resposta = textoSeguro(a.resposta).trim();
	if (!estado || resposta === "" || resposta === MARCADOR_PEDIDO_DE_DICA) return;
	const item = itemRespondivel(r, estado);
	if (item) enfileirarAvaliacao(r, estado, item, resposta);
}

/** "Pedir Dica" conta como falha do slot (§3.2 "Acerto após dica conta como erro") e aciona o próximo degrau. */
export function pedirDicaSlot(r: Rascunho): void {
	const estado = sessaoAtiva(r);
	if (!estado) return;
	const item = itemRespondivel(r, estado);
	if (item) enfileirarAvaliacao(r, estado, item, MARCADOR_PEDIDO_DE_DICA);
}

/** Falha 3x num slot: Reteste mecânico; slot INTERCALADO contamina também a nota de origem (2 escritas, atual primeiro). */
function marcarRetesteDoSlot(r: Rascunho, estado: KumonFeynmanSaveState, item: ItemBateria): void {
	if (item.origem === "INTERCALADO" && item.notaOrigemPath !== "" && item.notaOrigemPath !== estado.notaPath) {
		adicionarMotivo(estado, "INTERCALADO_ORIGEM");
		estado.mecanica = "Reteste";
		const escopo = escopoSessao(estado);
		enfileirarFrontmatter(r, escopo, { notaPath: estado.notaPath, srpg_mecanica: "Reteste" });
		enfileirarFrontmatter(r, escopo, { notaPath: item.notaOrigemPath, srpg_mecanica: "Reteste" });
		return;
	}
	adicionarMotivo(estado, item.origem === "FRONTEIRA" ? "FRONTEIRA" : "MECANICA");
	definirMecanica(r, estado, "Reteste");
}

export function resultadoAvaliacaoItem(r: Rascunho, a: Acao<"RESULTADO_AVALIACAO_ITEM">): void {
	if (typeof a.correta !== "boolean" || !Number.isInteger(a.slotIndex)) return;
	const efeito = consumirChamada(r, a.effectId, "avaliarRespostaItem", a.sessionId, (p) => p.args.slotIndex === a.slotIndex);
	const estado = sessaoAtiva(r, a.sessionId);
	if (!efeito || !estado || !estado.bateriaAtual) return;
	const nivel = nivelDaFase(estado.faseAtual);
	const item = estado.bateriaAtual[estado.indiceSlotAtual];
	if (nivel === null || a.slotIndex !== estado.indiceSlotAtual || !item || item.statusResolucao !== "PENDENTE") return;
	if (item.id !== efeito.payload.args.item.id) return;

	const correta = a.correta && efeito.payload.args.resposta !== MARCADOR_PEDIDO_DE_DICA;
	const falhasAnteriores = item.tentativas;
	item.tentativas += 1;
	item.ultimoFeedback = textoSeguro(a.feedback);

	if (correta) {
		item.statusResolucao = item.ehSubstituto
			? falhasAnteriores === 0
				? "SUBSTITUTO_OK"
				: "SUBSTITUTO_APOS_AJUDA"
			: falhasAnteriores === 0
				? "INDEPENDENTE"
				: falhasAnteriores === 1
					? "APOS_DICA"
					: "APOS_EXEMPLO";
		if (pontua(item.statusResolucao)) {
			enfileirarRecompensa(r, escopoSessao(estado), `${estado.sessionId}:XP_SLOT:${nivel}:${item.slotIndex}`, {
				campo: "xp",
				xpDelta: XP_SLOT,
			});
		}
		avancarSlot(r, estado, nivel);
		return;
	}

	adicionarLacuna(estado, a.lacuna);
	const ajuda = textoSeguro(a.feedback);
	if (item.tentativas === 1) {
		item.historicoDicas.push(textoSeguro(a.microDica).trim() || ajuda);
		return;
	}
	if (item.tentativas === 2) {
		item.exemploParalelo = textoSeguro(a.exemploParalelo).trim() || textoSeguro(a.microDica).trim() || ajuda;
		return;
	}
	if (item.tentativas < CAP_FALHAS_SLOT) return;
	const passos = Array.isArray(a.coConstrucaoPassos)
		? a.coConstrucaoPassos.filter((p): p is string => typeof p === "string" && p.trim() !== "").map((p) => textoSeguro(p))
		: [];
	item.coConstrucaoPassos = passos.length > 0 ? passos : [ajuda];
	marcarRetesteDoSlot(r, estado, item);
	if (item.ehSubstituto) {
		item.statusResolucao = "ESGOTADO_RETESTE";
		avancarSlot(r, estado, nivel);
		return;
	}
	item.statusResolucao = "APOS_COCONSTRUCAO";
	const original: HistoricoItemOriginal = {
		id: item.id,
		enunciado: item.enunciado,
		tentativas: item.tentativas,
		historicoDicas: [...item.historicoDicas],
		motivoSubstituicao: "3_FALHAS_MECANICA",
	};
	if (item.exemploParalelo !== undefined) original.exemploParalelo = item.exemploParalelo;
	original.coConstrucaoPassos = [...item.coConstrucaoPassos];
	item.historicoSubstituicoes.push(original);
	enfileirarSubstituto(r, estado, item.slotIndex, original);
}

export function enfileirarSubstituto(r: Rascunho, estado: KumonFeynmanSaveState, slotIndex: number, original: HistoricoItemOriginal): void {
	enfileirarIA(r, escopoSessao(estado), {
		operacao: "gerarItemSubstituto",
		sessionId: estado.sessionId,
		args: { notaPath: estado.notaPath, slotIndex, itemOriginal: clonar(original), textoNota: TEXTO_NOTA_HIDRATADO },
	});
}

export function itemSubstitutoGerado(r: Rascunho, a: Acao<"ITEM_SUBSTITUTO_GERADO">): void {
	if (typeof a.enunciado !== "string" || a.enunciado.trim() === "" || !Number.isInteger(a.slotIndex)) return;
	const efeito = consumirChamada(r, a.effectId, "gerarItemSubstituto", a.sessionId, (p) => p.args.slotIndex === a.slotIndex);
	const estado = sessaoAtiva(r, a.sessionId);
	if (!efeito || !estado || !estado.bateriaAtual || nivelDaFase(estado.faseAtual) === null) return;
	const item = estado.bateriaAtual[a.slotIndex];
	if (a.slotIndex !== estado.indiceSlotAtual || !item || item.ehSubstituto || item.statusResolucao !== "APOS_COCONSTRUCAO") return;
	// Cap: 1 substituto por slot, na MESMA posição (`slotIndex`), herdando origem e histórico do original.
	estado.bateriaAtual[a.slotIndex] = {
		slotIndex: a.slotIndex,
		id: r.gerarId(),
		enunciado: textoSeguro(a.enunciado),
		origem: item.origem,
		notaOrigemPath: item.notaOrigemPath,
		tentativas: 0,
		statusResolucao: "PENDENTE",
		ehSubstituto: true,
		historicoSubstituicoes: item.historicoSubstituicoes,
		historicoDicas: [],
		gabaritoInterno: textoSeguro(a.gabaritoInterno),
	};
}

function avancarSlot(r: Rascunho, estado: KumonFeynmanSaveState, nivel: 1 | 2 | 3): void {
	const bateria = estado.bateriaAtual;
	if (!bateria) return;
	estado.indiceSlotAtual += 1;
	if (estado.indiceSlotAtual < bateria.length) return;
	avaliarBateria(r, estado, nivel, bateria);
}

/** Meta: 3/3 (N1) · 4/5 (N2) · 4/5 + Fronteira pontuando (N3). Só INDEPENDENTE/SUBSTITUTO_OK pontuam. */
function avaliarBateria(r: Rascunho, estado: KumonFeynmanSaveState, nivel: 1 | 2 | 3, bateria: ItemBateria[]): void {
	const pontos = bateria.filter((item) => pontua(item.statusResolucao)).length;
	const fronteiraOk = nivel !== 3 || pontua(bateria[SLOT_FRONTEIRA]?.statusResolucao ?? "PENDENTE");
	const placar = `${pontos}/${bateria.length}`;
	if (pontos >= META_POR_NIVEL[nivel] && fronteiraOk) {
		removerMotivos(estado, ["PRE_EXECUCAO", "MECANICA", "FRONTEIRA", "INTERCALADO_ORIGEM"]);
		definirMecanica(r, estado, "OK");
		estado.mensagemFase = `Bateria N${nivel} aprovada: ${placar}.`;
		if (nivel === 3) aposAprovacaoN3(r, estado);
		else iniciarNivel(r, estado, nivel === 1 ? 2 : 3);
		return;
	}
	if (!fronteiraOk) adicionarMotivo(estado, "FRONTEIRA");
	if (estado.bateriasExecutadas[faseDoNivel(nivel)] < CAP_BATERIAS_POR_NIVEL) {
		estado.mensagemFase = `Bateria N${nivel} abaixo da meta (${placar}${fronteiraOk ? "" : ", Fronteira não resolvida"}). Bateria de reforço no mesmo nível.`;
		novaBateria(r, estado, nivel);
		return;
	}
	adicionarMotivo(estado, "MECANICA");
	definirMecanica(r, estado, "Reteste");
	entrarAguardandoReteste(r, estado);
	estado.mensagemFase = `Bateria de reforço N${nivel} abaixo da meta (${placar}). ${estado.mensagemFase ?? ""}`.trim();
}
