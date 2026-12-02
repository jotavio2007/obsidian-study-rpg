/**
 * Sanitização/migração das estruturas do motor Kumon-Feynman lidas do `data.json` (schema v2, DELTA_SPEC §4).
 * Módulo puro: nada aqui toca disco. Entradas malformadas são descartadas (com aviso) e campos ausentes recebem o
 * valor padrão — nunca propagamos `undefined`/`NaN` para o motor determinístico.
 */

import type {
	ChamadaIAPayload,
	ConteudoGateModulo,
	EscopoEfeito,
	FaseGateModulo,
	FaseSessao,
	FrontmatterUpdatePayload,
	HistoricoItemOriginal,
	ItemBateria,
	KumonFeynmanSaveState,
	ModoPedagogico,
	ModuloProgressState,
	MotivoReteste,
	MotorPedagogico,
	OperacaoIA,
	PendingEffect,
	PerguntaFeynmanState,
	PonteIntuitivaState,
	PreExecucaoRegistro,
	QuestaoDiagnostico,
	QuestaoSimuladoModulo,
	RecompensaPayload,
	ResultadoQuestaoSimulado,
	SlotIntercalado,
	StatusEfeito,
	StatusResolucaoItem,
	StatusValidacao,
} from "./types";
import { MAX_HASHES_QUESTOES, MAX_RECOMPENSAS_APLICADAS } from "./engine-util";
import { ehObjeto } from "./util";

export { MAX_HASHES_QUESTOES, MAX_RECOMPENSAS_APLICADAS };

const FASES: readonly FaseSessao[] = ["DIAGNOSTICO", "PONTE_INTUITIVA", "N1", "N2", "N3", "FEYNMAN", "AGUARDANDO_RETESTE", "CONCLUIDO"];
const FASES_GATE: readonly FaseGateModulo[] = ["INATIVO", "MODULO_CACA_ERRO", "MODULO_SIMULADO", "APROVADO", "REPROVADO"];
const MODOS: readonly ModoPedagogico[] = ["EXATAS_PROCEDURAL", "TEXTO_DENSO_INTERPRETACAO", "MANUAL_OFFLINE"];
const STATUS_VALIDACAO: readonly StatusValidacao[] = ["Pendente", "OK", "Reteste"];
const MOTIVOS: readonly MotivoReteste[] = ["PRE_EXECUCAO", "MECANICA", "FRONTEIRA", "CONCEITO", "INTERCALADO_ORIGEM", "GATE_MODULO"];
const STATUS_ITEM: readonly StatusResolucaoItem[] = [
	"PENDENTE",
	"INDEPENDENTE",
	"APOS_DICA",
	"APOS_EXEMPLO",
	"APOS_COCONSTRUCAO",
	"SUBSTITUTO_OK",
	"SUBSTITUTO_APOS_AJUDA",
	"ESGOTADO_RETESTE",
];
const STATUS_EFEITO: readonly StatusEfeito[] = ["PENDENTE", "CONCLUIDO", "FALHOU"];
const OPERACOES_SESSAO: readonly OperacaoIA[] = [
	"gerarDiagnostico",
	"avaliarDiagnostico",
	"gerarPonteIntuitiva",
	"gerarBateria",
	"avaliarPreExecucao",
	"avaliarRespostaItem",
	"gerarItemSubstituto",
	"avaliarFeynman",
	"gerarVariacaoFeynman",
];
const OPERACOES_MODULO: readonly OperacaoIA[] = ["gerarGateModulo", "avaliarCacaErro", "avaliarSimuladoModulo"];

/* --------------------------------- Primitivos ------------------------------ */

function um<T extends string>(valor: unknown, permitidos: readonly T[], padrao: T): T {
	return typeof valor === "string" && (permitidos as readonly string[]).includes(valor) ? (valor as T) : padrao;
}

function texto(valor: unknown, padrao = ""): string {
	return typeof valor === "string" ? valor : padrao;
}

function inteiroFaixa(valor: unknown, padrao: number, minimo: number, maximo: number): number {
	if (typeof valor !== "number" || !Number.isFinite(valor)) return padrao;
	return Math.min(maximo, Math.max(minimo, Math.trunc(valor)));
}

function bool(valor: unknown, padrao = false): boolean {
	return typeof valor === "boolean" ? valor : padrao;
}

function textos(valor: unknown): string[] {
	return Array.isArray(valor) ? valor.filter((v): v is string => typeof v === "string") : [];
}

function textoOpcional(valor: unknown): string | undefined {
	return typeof valor === "string" ? valor : undefined;
}

function textosOpcionais(valor: unknown): string[] | undefined {
	return Array.isArray(valor) ? textos(valor) : undefined;
}

/* --------------------------------- Sessão ---------------------------------- */

function sanitizarQuestaoDiagnostico(bruto: unknown): QuestaoDiagnostico | null {
	if (!ehObjeto(bruto) || typeof bruto.enunciado !== "string") return null;
	const q: QuestaoDiagnostico = {
		id: texto(bruto.id, ""),
		nivel: bruto.nivel === 2 ? 2 : 1,
		enunciado: bruto.enunciado,
		gabaritoInterno: texto(bruto.gabaritoInterno),
	};
	if (typeof bruto.respostaUsuario === "string") q.respostaUsuario = bruto.respostaUsuario;
	if (typeof bruto.correta === "boolean") q.correta = bruto.correta;
	return q;
}

function sanitizarPonte(bruto: unknown): PonteIntuitivaState | null {
	if (!ehObjeto(bruto) || !ehObjeto(bruto.microCheck)) return null;
	const mc = bruto.microCheck;
	const opcoes = textos(mc.opcoes);
	if (opcoes.length !== 3) return null;
	const indice = mc.indiceCorreto;
	return {
		analogia: texto(bruto.analogia),
		limitesRegra: texto(bruto.limitesRegra),
		microCheck: {
			pergunta: texto(mc.pergunta),
			opcoes: [opcoes[0], opcoes[1], opcoes[2]],
			indiceCorreto: indice === 1 ? 1 : indice === 2 ? 2 : 0,
			explicacao: texto(mc.explicacao),
		},
		tentativas: inteiroFaixa(bruto.tentativas, 0, 0, 2),
		concluida: bool(bruto.concluida),
		feedbackAtual: texto(bruto.feedbackAtual),
	};
}

function sanitizarPreExecucao(bruto: unknown): PreExecucaoRegistro | undefined {
	if (!ehObjeto(bruto)) return undefined;
	const registro: PreExecucaoRegistro = {
		texto: texto(bruto.texto),
		aprovada: bool(bruto.aprovada),
		tentativas: inteiroFaixa(bruto.tentativas, 0, 0, 2),
		feedback: texto(bruto.feedback),
	};
	const exemplo = textoOpcional(bruto.exemploModelo);
	if (exemplo !== undefined) registro.exemploModelo = exemplo;
	return registro;
}

function sanitizarHistorico(bruto: unknown): HistoricoItemOriginal | null {
	if (!ehObjeto(bruto)) return null;
	const h: HistoricoItemOriginal = {
		id: texto(bruto.id),
		enunciado: texto(bruto.enunciado),
		tentativas: inteiroFaixa(bruto.tentativas, 0, 0, 99),
		historicoDicas: textos(bruto.historicoDicas),
		motivoSubstituicao: "3_FALHAS_MECANICA",
	};
	const exemplo = textoOpcional(bruto.exemploParalelo);
	if (exemplo !== undefined) h.exemploParalelo = exemplo;
	const passos = textosOpcionais(bruto.coConstrucaoPassos);
	if (passos !== undefined) h.coConstrucaoPassos = passos;
	return h;
}

function sanitizarItem(bruto: unknown, indice: number): ItemBateria | null {
	if (!ehObjeto(bruto) || typeof bruto.enunciado !== "string") return null;
	const item: ItemBateria = {
		slotIndex: indice,
		id: texto(bruto.id, `item-${indice}`),
		enunciado: bruto.enunciado,
		origem: um(bruto.origem, ["ATUAL", "INTERCALADO", "FRONTEIRA"] as const, "ATUAL"),
		notaOrigemPath: texto(bruto.notaOrigemPath),
		tentativas: inteiroFaixa(bruto.tentativas, 0, 0, 99),
		statusResolucao: um(bruto.statusResolucao, STATUS_ITEM, "PENDENTE"),
		ehSubstituto: bool(bruto.ehSubstituto),
		historicoSubstituicoes: Array.isArray(bruto.historicoSubstituicoes)
			? bruto.historicoSubstituicoes.map(sanitizarHistorico).filter((h): h is HistoricoItemOriginal => h !== null)
			: [],
		historicoDicas: textos(bruto.historicoDicas),
	};
	const exemplo = textoOpcional(bruto.exemploParalelo);
	if (exemplo !== undefined) item.exemploParalelo = exemplo;
	const passos = textosOpcionais(bruto.coConstrucaoPassos);
	if (passos !== undefined) item.coConstrucaoPassos = passos;
	const gabarito = textoOpcional(bruto.gabaritoInterno);
	if (gabarito !== undefined) item.gabaritoInterno = gabarito;
	const feedback = textoOpcional(bruto.ultimoFeedback);
	if (feedback !== undefined) item.ultimoFeedback = feedback;
	return item;
}

function sanitizarPerguntaFeynman(bruto: unknown, posicao: number): PerguntaFeynmanState | null {
	if (!ehObjeto(bruto) || typeof bruto.pergunta !== "string") return null;
	const indice = bruto.indice === 1 || bruto.indice === 2 || bruto.indice === 3 ? bruto.indice : ((posicao + 1) as 1 | 2 | 3);
	const p: PerguntaFeynmanState = {
		indice,
		pergunta: bruto.pergunta,
		tentativas: inteiroFaixa(bruto.tentativas, 0, 0, 2),
		aprovado: bool(bruto.aprovado),
		respostaModeloExibida: bool(bruto.respostaModeloExibida),
		feedbackAtual: texto(bruto.feedbackAtual),
	};
	const modelo = textoOpcional(bruto.respostaModelo);
	if (modelo !== undefined) p.respostaModelo = modelo;
	return p;
}

function sanitizarSlots(bruto: unknown): SlotIntercalado[] | undefined {
	if (!Array.isArray(bruto)) return undefined;
	const saida: SlotIntercalado[] = [];
	for (const s of bruto) {
		if (ehObjeto(s) && typeof s.notaOrigemPath === "string" && (s.slotIndex === 0 || s.slotIndex === 1)) {
			saida.push({ slotIndex: s.slotIndex, notaOrigemPath: s.notaOrigemPath });
		}
	}
	return saida;
}

/** Estado de sessão lido do disco; `null` se irrecuperável (sem `sessionId` ou fase desconhecida). */
export function sanitizarEstadoKF(bruto: unknown, notaPath: string): KumonFeynmanSaveState | null {
	if (!ehObjeto(bruto)) return null;
	if (typeof bruto.sessionId !== "string" || bruto.sessionId === "") return null;
	if (typeof bruto.faseAtual !== "string" || !(FASES as readonly string[]).includes(bruto.faseAtual)) return null;
	const baterias = ehObjeto(bruto.bateriasExecutadas) ? bruto.bateriasExecutadas : {};
	const pre = ehObjeto(bruto.preExecucao) ? bruto.preExecucao : {};
	const preExecucao: KumonFeynmanSaveState["preExecucao"] = {};
	const n2 = sanitizarPreExecucao(pre.n2);
	const n3 = sanitizarPreExecucao(pre.n3);
	if (n2) preExecucao.n2 = n2;
	if (n3) preExecucao.n3 = n3;
	const bateria = Array.isArray(bruto.bateriaAtual)
		? bruto.bateriaAtual.map(sanitizarItem).filter((i): i is ItemBateria => i !== null)
		: null;
	const estado: KumonFeynmanSaveState = {
		sessionId: bruto.sessionId,
		notaPath,
		materiaModulo: texto(bruto.materiaModulo),
		blocoNumero: inteiroFaixa(bruto.blocoNumero, 1, 1, Number.MAX_SAFE_INTEGER),
		dominioAtual: inteiroFaixa(bruto.dominioAtual, 0, 0, 5),
		modo: um(bruto.modo, MODOS, "EXATAS_PROCEDURAL"),
		faseAtual: bruto.faseAtual as FaseSessao,
		pontoFacil: bruto.pontoFacil === "N2" ? "N2" : "N1",
		mecanica: um(bruto.mecanica, STATUS_VALIDACAO, "Pendente"),
		conceito: um(bruto.conceito, STATUS_VALIDACAO, "Pendente"),
		retesteMotivos: textos(bruto.retesteMotivos).filter((m): m is MotivoReteste => (MOTIVOS as readonly string[]).includes(m)),
		ciclosRecuperacao: inteiroFaixa(bruto.ciclosRecuperacao, 0, 0, Number.MAX_SAFE_INTEGER),
		bateriasExecutadas: {
			N1: inteiroFaixa(baterias.N1, 0, 0, 2),
			N2: inteiroFaixa(baterias.N2, 0, 0, 2),
			N3: inteiroFaixa(baterias.N3, 0, 0, 2),
		},
		preExecucao,
		diagnosticoQuestoes: Array.isArray(bruto.diagnosticoQuestoes)
			? bruto.diagnosticoQuestoes.map(sanitizarQuestaoDiagnostico).filter((q): q is QuestaoDiagnostico => q !== null)
			: [],
		ponte: sanitizarPonte(bruto.ponte),
		bateriaAtual: bateria !== null && bateria.length > 0 ? bateria : null,
		indiceSlotAtual: inteiroFaixa(bruto.indiceSlotAtual, 0, 0, 5),
		feynmanPerguntas: Array.isArray(bruto.feynmanPerguntas)
			? bruto.feynmanPerguntas
					.map((p, i) => sanitizarPerguntaFeynman(p, i))
					.filter((p): p is PerguntaFeynmanState => p !== null)
			: [],
		lacunasDetectadas: textos(bruto.lacunasDetectadas),
		ultimaAtualizacao: texto(bruto.ultimaAtualizacao),
	};
	const slots = sanitizarSlots(bruto.slotsIntercaladosPlanejados);
	if (slots !== undefined) estado.slotsIntercaladosPlanejados = slots;
	const mensagem = textoOpcional(bruto.mensagemFase);
	if (mensagem !== undefined) estado.mensagemFase = mensagem;
	return estado;
}

/* --------------------------------- Módulo ---------------------------------- */

function sanitizarQuestaoSimulado(bruto: unknown): QuestaoSimuladoModulo | null {
	if (!ehObjeto(bruto) || typeof bruto.enunciado !== "string") return null;
	return { enunciado: bruto.enunciado, notaOrigemPath: texto(bruto.notaOrigemPath), gabaritoInterno: texto(bruto.gabaritoInterno) };
}

function sanitizarConteudoGate(bruto: unknown): ConteudoGateModulo | null {
	if (!ehObjeto(bruto) || !ehObjeto(bruto.cacaErro) || !Array.isArray(bruto.simulado)) return null;
	const simulado = bruto.simulado.map(sanitizarQuestaoSimulado).filter((q): q is QuestaoSimuladoModulo => q !== null);
	// 0 questões = simulado de repetição aguardando nova geração (o caça-erro já avaliado é preservado).
	if (simulado.length !== 5 && simulado.length !== 0) return null;
	return {
		cacaErro: { textoComErro: texto(bruto.cacaErro.textoComErro), explicacaoGabarito: texto(bruto.cacaErro.explicacaoGabarito) },
		simulado,
	};
}

function sanitizarResultadosSimulado(bruto: unknown): ResultadoQuestaoSimulado[] | undefined {
	if (!Array.isArray(bruto)) return undefined;
	const saida: ResultadoQuestaoSimulado[] = [];
	for (const r of bruto) {
		if (!ehObjeto(r) || typeof r.correta !== "boolean") continue;
		saida.push({
			indice: inteiroFaixa(r.indice, 0, 0, 4),
			correta: r.correta,
			notaOrigemPath: texto(r.notaOrigemPath),
			explicacao: texto(r.explicacao),
		});
	}
	return saida;
}

export function sanitizarModulo(bruto: unknown, materiaModulo: string): ModuloProgressState | null {
	if (!ehObjeto(bruto)) return null;
	const hashes = textos(bruto.hashesQuestoesUsadas);
	const modulo: ModuloProgressState = {
		materiaModulo,
		faseGate: um(bruto.faseGate, FASES_GATE, "INATIVO"),
		blocosConcluidosDesdeUltimoGate: inteiroFaixa(bruto.blocosConcluidosDesdeUltimoGate, 0, 0, Number.MAX_SAFE_INTEGER),
		gateCycleId: texto(bruto.gateCycleId),
		cacaErroAprovado: bool(bruto.cacaErroAprovado),
		tentativasCacaErro: inteiroFaixa(bruto.tentativasCacaErro, 0, 0, 2),
		tentativasGateSimulado: inteiroFaixa(bruto.tentativasGateSimulado, 0, 0, 2),
		notasDosBlocos: [...new Set(textos(bruto.notasDosBlocos))],
		hashesQuestoesUsadas: hashes.slice(-MAX_HASHES_QUESTOES),
	};
	const conteudo = sanitizarConteudoGate(bruto.conteudoGate);
	if (conteudo !== null) modulo.conteudoGate = conteudo;
	if (typeof bruto.geracoesGate === "number") modulo.geracoesGate = inteiroFaixa(bruto.geracoesGate, 0, 0, 3);
	if (typeof bruto.feedbackCacaErro === "string") modulo.feedbackCacaErro = bruto.feedbackCacaErro;
	const resultados = sanitizarResultadosSimulado(bruto.resultadosSimulado);
	if (resultados !== undefined) modulo.resultadosSimulado = resultados;
	return modulo;
}

/* --------------------------------- Outbox ---------------------------------- */

function escopoValido(valor: unknown): valor is EscopoEfeito {
	return typeof valor === "string" && (valor === "GLOBAL" || /^SESSION:.+/.test(valor) || /^MODULE:.+/.test(valor));
}

function sanitizarChamada(bruto: unknown): ChamadaIAPayload | null {
	if (!ehObjeto(bruto) || !ehObjeto(bruto.args) || typeof bruto.operacao !== "string") return null;
	const operacao = bruto.operacao as OperacaoIA;
	if ((OPERACOES_SESSAO as readonly string[]).includes(operacao)) {
		if (typeof bruto.sessionId !== "string" || bruto.sessionId === "") return null;
		if (typeof bruto.args.notaPath !== "string") return null;
	} else if ((OPERACOES_MODULO as readonly string[]).includes(operacao)) {
		if (typeof bruto.gateCycleId !== "string" || bruto.gateCycleId === "") return null;
		if (typeof bruto.args.materiaModulo !== "string") return null;
	} else {
		return null;
	}
	// A forma interna de `args` foi produzida pelo próprio motor; aqui garantimos o discriminante e os identificadores.
	return bruto as unknown as ChamadaIAPayload;
}

function sanitizarFrontmatterPayload(bruto: unknown): FrontmatterUpdatePayload | null {
	if (!ehObjeto(bruto) || typeof bruto.notaPath !== "string" || bruto.notaPath === "") return null;
	const p: FrontmatterUpdatePayload = { notaPath: bruto.notaPath };
	if (typeof bruto.srpg_dominio === "number" && Number.isFinite(bruto.srpg_dominio)) p.srpg_dominio = inteiroFaixa(bruto.srpg_dominio, 0, 0, 5);
	if (typeof bruto.srpg_bloco === "number" && Number.isFinite(bruto.srpg_bloco)) p.srpg_bloco = inteiroFaixa(bruto.srpg_bloco, 1, 1, Number.MAX_SAFE_INTEGER);
	if (typeof bruto.srpg_mecanica === "string") p.srpg_mecanica = um(bruto.srpg_mecanica, STATUS_VALIDACAO, "Pendente");
	if (typeof bruto.srpg_conceito === "string") p.srpg_conceito = um(bruto.srpg_conceito, STATUS_VALIDACAO, "Pendente");
	return p;
}

function sanitizarRecompensa(bruto: unknown): RecompensaPayload | null {
	if (!ehObjeto(bruto)) return null;
	if (bruto.campo === "xp" && typeof bruto.xpDelta === "number" && Number.isFinite(bruto.xpDelta)) {
		const xp: RecompensaPayload = { campo: "xp", xpDelta: Math.max(0, Math.trunc(bruto.xpDelta)) };
		if (typeof bruto.materiaModulo === "string" && bruto.materiaModulo !== "") xp.materiaModulo = bruto.materiaModulo;
		return xp;
	}
	if (bruto.campo === "hpPercentual" && (bruto.hpAlvoPercentual === 0 || bruto.hpAlvoPercentual === 50 || bruto.hpAlvoPercentual === 100)) {
		const hp: RecompensaPayload = { campo: "hpPercentual", hpAlvoPercentual: bruto.hpAlvoPercentual };
		if (typeof bruto.notaPath === "string" && bruto.notaPath !== "") hp.notaPath = bruto.notaPath;
		return hp;
	}
	if (bruto.campo === "srpg_dominio" && typeof bruto.notaPath === "string" && typeof bruto.valorFinal === "number") {
		return { campo: "srpg_dominio", notaPath: bruto.notaPath, valorFinal: inteiroFaixa(bruto.valorFinal, 0, 0, 5) };
	}
	return null;
}

export function sanitizarEfeito(bruto: unknown): PendingEffect | null {
	if (!ehObjeto(bruto) || typeof bruto.effectId !== "string" || bruto.effectId === "" || !escopoValido(bruto.scope)) return null;
	const base = {
		effectId: bruto.effectId,
		scope: bruto.scope,
		status: um(bruto.status, STATUS_EFEITO, "PENDENTE"),
		tentativasTecnicas: inteiroFaixa(bruto.tentativasTecnicas, 0, 0, Number.MAX_SAFE_INTEGER),
	};
	if (bruto.tipo === "CHAMAR_IA") {
		const payload = sanitizarChamada(bruto.payload);
		return payload ? { ...base, tipo: "CHAMAR_IA", payload } : null;
	}
	if (bruto.tipo === "ATUALIZAR_FRONTMATTER") {
		const payload = sanitizarFrontmatterPayload(bruto.payload);
		return payload ? { ...base, tipo: "ATUALIZAR_FRONTMATTER", payload } : null;
	}
	if (bruto.tipo === "APLICAR_RECOMPENSA") {
		const payload = sanitizarRecompensa(bruto.payload);
		if (!payload || typeof bruto.recompensaChave !== "string" || bruto.recompensaChave === "") return null;
		return { ...base, tipo: "APLICAR_RECOMPENSA", payload, recompensaChave: bruto.recompensaChave };
	}
	return null;
}

/* ------------------------------ Conjunto v2 -------------------------------- */

export interface EstruturasKumonFeynman {
	srpg_motor: MotorPedagogico;
	kumonFeynman: Record<string, KumonFeynmanSaveState>;
	moduloProgress: Record<string, ModuloProgressState>;
	outbox: PendingEffect[];
	recompensasAplicadasIds: string[];
	hpKumonFeynman: Record<string, number>;
}

export function estruturasKumonFeynmanPadrao(): EstruturasKumonFeynman {
	return { srpg_motor: "v2", kumonFeynman: {}, moduloProgress: {}, outbox: [], recompensasAplicadasIds: [], hpKumonFeynman: {} };
}

/** Chaves que nunca podem virar propriedade de mapa (evita poluir o protótipo). */
function chaveSegura(chave: string): boolean {
	return chave !== "" && chave !== "__proto__" && chave !== "constructor" && chave !== "prototype";
}

/**
 * Migração NÃO-destrutiva v1 → v2 e sanitização das estruturas v2. Um `data.json` da v1.1.1 (sem estas chaves)
 * recebe os padrões (`srpg_motor: "v2"`, mapas e outbox vazios); todo o resto do arquivo é preservado pelo chamador.
 * Efeitos `CONCLUIDO` remanescentes são podados e suas chaves vão para `recompensasAplicadasIds` (já aplicados).
 */
export function sanitizarEstruturasKumonFeynman(bruto: Record<string, unknown>, avisos: string[]): EstruturasKumonFeynman {
	const saida = estruturasKumonFeynmanPadrao();
	saida.srpg_motor = bruto.srpg_motor === "v1" ? "v1" : "v2";

	if (ehObjeto(bruto.kumonFeynman)) {
		for (const [notaPath, valor] of Object.entries(bruto.kumonFeynman)) {
			if (!chaveSegura(notaPath)) continue;
			const estado = sanitizarEstadoKF(valor, notaPath);
			if (estado) saida.kumonFeynman[notaPath] = estado;
			else avisos.push(`Sessão Kumon-Feynman malformada descartada ("${notaPath}").`);
		}
	}
	if (ehObjeto(bruto.moduloProgress)) {
		for (const [chave, valor] of Object.entries(bruto.moduloProgress)) {
			if (!chaveSegura(chave)) continue;
			const modulo = sanitizarModulo(valor, chave);
			if (modulo) saida.moduloProgress[chave] = modulo;
			else avisos.push(`Progresso de módulo malformado descartado ("${chave}").`);
		}
	}
	const chaves = new Set<string>();
	const aplicadas: string[] = [];
	for (const chave of textos(bruto.recompensasAplicadasIds)) {
		if (chave !== "" && !chaves.has(chave)) {
			chaves.add(chave);
			aplicadas.push(chave);
		}
	}
	const ids = new Set<string>();
	if (Array.isArray(bruto.outbox)) {
		for (const item of bruto.outbox) {
			const efeito = sanitizarEfeito(item);
			if (!efeito || ids.has(efeito.effectId)) {
				avisos.push("Um efeito malformado (ou duplicado) da outbox foi descartado.");
				continue;
			}
			ids.add(efeito.effectId);
			if (efeito.status === "CONCLUIDO") {
				if (efeito.tipo === "APLICAR_RECOMPENSA" && !chaves.has(efeito.recompensaChave)) {
					chaves.add(efeito.recompensaChave);
					aplicadas.push(efeito.recompensaChave);
				}
				continue;
			}
			saida.outbox.push(efeito);
		}
	}
	saida.recompensasAplicadasIds = aplicadas.slice(-MAX_RECOMPENSAS_APLICADAS);
	if (ehObjeto(bruto.hpKumonFeynman)) {
		for (const [notaPath, valor] of Object.entries(bruto.hpKumonFeynman)) {
			if (chaveSegura(notaPath) && typeof valor === "number" && Number.isFinite(valor)) {
				saida.hpKumonFeynman[notaPath] = inteiroFaixa(valor, 0, 0, 100);
			}
		}
	}
	return saida;
}
