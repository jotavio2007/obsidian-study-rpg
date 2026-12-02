/**
 * Infraestrutura de testes do orquestrador Kumon-Feynman (NÃO entra no bundle): mock determinístico de
 * `callAIProvider` que reconhece o contrato pelo prompt, aplica o `validar` real com a MESMA semântica de reparos da
 * cascata (1 tentativa + `maxReparos`) e responde como um tutor previsível; e um ambiente controller + motor + vault
 * em memória.
 */

import type { OperacaoIA, ResultadoIA } from "./ai";
import type { ChamadorIA } from "./ai-kumon-feynman";
import { ControladorKF, type DepsControlador } from "./controller";
import { criarAmbienteMotor, geradorIds, type AmbienteMotor } from "./test-helpers";
import type { ChamadaIAPayload, FrontMatter, KumonFeynmanSaveState } from "./types";

export type OperacaoKFTeste = ChamadaIAPayload["operacao"] | "provaProficiencia";

const ASSINATURAS: ReadonlyArray<[RegExp, OperacaoKFTeste]> = [
	[/Tarefa \(Calibração Diagnóstica\)/, "gerarDiagnostico"],
	[/Tarefa: avalie as 2 respostas do diagnóstico/, "avaliarDiagnostico"],
	[/Tarefa \(Ponte Intuitiva\)/, "gerarPonteIntuitiva"],
	[/Tarefa: gere a bateria do nível/, "gerarBateria"],
	[/Tarefa: avalie o planejamento do estudante/, "avaliarPreExecucao"],
	[/Tarefa: avalie a resposta do estudante para o item/, "avaliarRespostaItem"],
	[/Gere 1 item SUBSTITUTO/, "gerarItemSubstituto"],
	[/Tarefa \(Fechamento Feynman\)/, "avaliarFeynman"],
	[/Tarefa \(Recuperação Direcionada\)/, "gerarVariacaoFeynman"],
	[/Tarefa \(Gate do Módulo/, "gerarGateModulo"],
	[/Tarefa \(Caça-Erro\)/, "avaliarCacaErro"],
	[/Tarefa: corrija as 5 respostas do simulado/, "avaliarSimuladoModulo"],
	[/Tarefa \(Prova de Proficiência\)/, "provaProficiencia"],
];

export function operacaoDoPrompt(texto: string): OperacaoKFTeste | null {
	for (const [padrao, operacao] of ASSINATURAS) if (padrao.test(texto)) return operacao;
	return null;
}

/** Sentinela: "use a resposta padrão (válida) do tutor nesta tentativa". */
export const PADRAO = Symbol("resposta-padrao");

/** Falha técnica roteirizada de UMA chamada inteira. */
export interface FalhaRoteirizada {
	falha: "REDE" | "TIMEOUT" | "ocupado";
}

/**
 * Roteiro de UMA chamada: lista de saídas brutas, uma por tentativa (1ª + reparos); faltando entradas, a última se
 * repete. Ou uma falha técnica da chamada inteira.
 */
export type RoteiroChamada = unknown[] | FalhaRoteirizada;

export interface CriteriosTutor {
	/** Resposta que contém este trecho é considerada correta. */
	item: string;
	pre: string;
	feynman: string;
	diagnostico: string;
	cacaErro: string;
	simulado: string;
	microCheck: 0 | 1 | 2;
	/** Gabarito (0..3) de todas as questões de proficiência. */
	gabaritoProva: 0 | 1 | 2 | 3;
}

function respostasDoEstudante(prompt: string): string[] {
	return [...prompt.matchAll(/<<<INICIO_DA_RESPOSTA_DO_ESTUDANTE>>>\n([\s\S]*?)\n<<<FIM_DA_RESPOSTA_DO_ESTUDANTE>>>/g)].map((m) => m[1]);
}

function caminhosDasNotas(prompt: string): string[] {
	return [...prompt.matchAll(/\(caminho: ([^)\n]+)\)\n<<<INICIO_DA_NOTA>>>/g)].map((m) => m[1]);
}

export class IAFalsaKF implements ChamadorIA {
	readonly chamadas: Array<{ operacao: OperacaoKFTeste | null; prompt: string; tentativas: number }> = [];
	/** Roteiros por operação, consumidos em ordem; sem roteiro ⇒ resposta padrão válida. */
	readonly roteiros = new Map<OperacaoKFTeste, RoteiroChamada[]>();
	/** Gancho antes de responder (ex.: segurar a resposta para simular resultado tardio). */
	antesDeResponder: ((operacao: OperacaoKFTeste | null) => Promise<void>) | null = null;
	criterios: CriteriosTutor = {
		item: "certo",
		pre: "ok",
		feynman: "causal",
		diagnostico: "certo",
		cacaErro: "achei o erro",
		simulado: "certo",
		microCheck: 0,
		gabaritoProva: 2,
	};
	private contador = 0;

	roteirizar(operacao: OperacaoKFTeste, ...roteiros: RoteiroChamada[]): void {
		this.roteiros.set(operacao, [...(this.roteiros.get(operacao) ?? []), ...roteiros]);
	}

	contar(operacao: OperacaoKFTeste): number {
		return this.chamadas.filter((c) => c.operacao === operacao).length;
	}

	async callAIProvider<T>(op: OperacaoIA<T>): Promise<ResultadoIA<T>> {
		const prompt = op.mensagens.map((m) => m.content).join("\n");
		const operacao = operacaoDoPrompt(prompt);
		const registro = { operacao, prompt, tentativas: 0 };
		this.chamadas.push(registro);
		if (this.antesDeResponder) await this.antesDeResponder(operacao);
		const roteiro = operacao ? this.roteiros.get(operacao)?.shift() : undefined;
		if (roteiro && !Array.isArray(roteiro)) {
			if (roteiro.falha === "ocupado") return { ok: false, motivo: "ocupado", mensagem: "Já existe uma requisição de IA em andamento.", detalhes: [] };
			return { ok: false, motivo: "todos-falharam", mensagem: `falha simulada (${roteiro.falha})`, detalhes: [], causa: roteiro.falha };
		}
		const saidas: unknown[] = Array.isArray(roteiro) && roteiro.length > 0 ? roteiro : [PADRAO];
		const limite = 1 + Math.max(0, Math.trunc(op.maxReparos ?? 1));
		for (let i = 0; i < limite; i++) {
			registro.tentativas++;
			const bruta = saidas[Math.min(i, saidas.length - 1)];
			const validacao = op.validar(bruta === PADRAO ? this.padrao(operacao, prompt) : bruta);
			if (validacao.ok) return { ok: true, dados: validacao.valor, provedor: { id: "falso", nome: "IA falsa" } };
		}
		return { ok: false, motivo: "todos-falharam", mensagem: "resposta fora do schema após os reparos", detalhes: [], causa: "SCHEMA" };
	}

	/** Resposta padrão VÁLIDA de cada contrato, decidindo acertos pelos critérios do tutor. */
	padrao(operacao: OperacaoKFTeste | null, prompt: string): unknown {
		const n = ++this.contador;
		const respostas = respostasDoEstudante(prompt);
		const contem = (trecho: string, i = 0): boolean => (respostas[i] ?? "").includes(trecho);
		switch (operacao) {
			case "gerarDiagnostico":
				return {
					questoes: [
						{ id: "d1", nivel: 1, enunciado: `Diagnóstico 1 (#${n})`, gabaritoInterno: "g1" },
						{ id: "d2", nivel: 2, enunciado: `Diagnóstico 2 (#${n})`, gabaritoInterno: "g2" },
					],
				};
			case "avaliarDiagnostico":
				return { avaliacoes: [contem(this.criterios.diagnostico, 0), contem(this.criterios.diagnostico, 1)] };
			case "gerarPonteIntuitiva":
				return {
					analogia: `Analogia (#${n})`,
					limitesRegra: "Vale quando X; falha quando Y.",
					microCheck: { pergunta: "Qual vale?", opcoes: ["A", "B", "C"], indiceCorreto: this.criterios.microCheck, explicacao: "Porque A." },
				};
			case "gerarBateria": {
				const nivel = Number(/bateria do nível (\d)/.exec(prompt)?.[1] ?? "1");
				const total = nivel === 1 ? 3 : 5;
				const notaPath = /notaOrigemPath "([^"]+)"\./.exec(prompt)?.[1] ?? "";
				return {
					itens: Array.from({ length: total }, (_v, i) => ({
						enunciado: `Item N${nivel}.${i} (#${n})`,
						origem: nivel === 3 && i === 4 ? "FRONTEIRA" : "ATUAL",
						notaOrigemPath: notaPath,
						gabaritoInterno: `gabarito ${i}`,
					})),
				};
			}
			case "avaliarPreExecucao": {
				const aprovada = contem(this.criterios.pre);
				return { aprovada, feedback: aprovada ? "Plano adequado." : "Faltou a condição de validade.", exemploModelo: "Modelo de planejamento." };
			}
			case "avaliarRespostaItem": {
				const correta = contem(this.criterios.item);
				return correta
					? { correta, feedback: "Correto." }
					: { correta, feedback: "Ainda não.", microDica: "Dica curta.", exemploParalelo: "Exemplo paralelo.", coConstrucaoPassos: ["Passo 1", "Passo 2"], lacuna: "lacuna do item" };
			}
			case "gerarItemSubstituto":
				return { enunciado: `Substituto (#${n})`, gabaritoInterno: "g-sub" };
			case "avaliarFeynman": {
				const aprovado = contem(this.criterios.feynman);
				return { aprovado, notaCausal: aprovado ? 4 : 1, lacunaDetectada: aprovado ? "" : "lacuna causal", feedbackTutor: aprovado ? "Boa explicação." : "Explique o porquê.", respostaModelo: "Resposta-modelo." };
			}
			case "gerarVariacaoFeynman":
				return { perguntaVariacao: `Variação (#${n})`, respostaModelo: "Resposta-modelo da variação." };
			case "gerarGateModulo": {
				const notas = caminhosDasNotas(prompt);
				return {
					cacaErro: { textoComErro: `Resolução com erro (#${n})`, explicacaoGabarito: "O erro está no passo 2." },
					simulado: Array.from({ length: 5 }, (_v, i) => ({ enunciado: `Simulado ${i} (#${n})`, notaOrigemPath: notas[i % Math.max(1, notas.length)] ?? "", gabaritoInterno: `g${i}` })),
				};
			}
			case "avaliarCacaErro": {
				const ok = contem(this.criterios.cacaErro);
				return { identificouErro: ok, explicouCausa: ok, apresentouCorrecao: ok, feedback: ok ? "Erro encontrado." : "Não encontrou o erro." };
			}
			case "avaliarSimuladoModulo":
				return { resultadosSimulado: Array.from({ length: 5 }, (_v, i) => ({ indice: i, correta: contem(this.criterios.simulado, i), notaOrigemPath: "", explicacao: `exp ${i}` })) };
			case "provaProficiencia": {
				const indices = [...prompt.matchAll(/- questaoIndex (\d+): nota/g)].map((m) => Number(m[1]));
				return {
					questoes: indices.map((questaoIndex) => ({
						questaoIndex,
						pergunta: `Questão ${questaoIndex} (#${n})`,
						alternativas: ["a", "b", "c", "d"],
						gabarito: this.criterios.gabaritoProva,
						justificativa: "porque sim",
					})),
				};
			}
			default:
				return {};
		}
	}
}

/** Agendador manual (sem timers reais): `disparar()` executa o que estiver agendado. */
export class AgendadorManual {
	private tarefas: Array<() => void> = [];
	agendar = (tarefa: () => void): (() => void) => {
		this.tarefas.push(tarefa);
		return () => {
			this.tarefas = this.tarefas.filter((t) => t !== tarefa);
		};
	};
	get pendentes(): number {
		return this.tarefas.length;
	}
	disparar(): void {
		const tarefas = this.tarefas;
		this.tarefas = [];
		for (const tarefa of tarefas) tarefa();
	}
}

export interface AmbienteKF extends AmbienteMotor {
	controlador: ControladorKF;
	ia: IAFalsaKF;
	agendador: AgendadorManual;
	/** Recria o controller (e o motor) sobre o MESMO vault/data.json — simula reload do plugin. */
	recarregar(): Promise<AmbienteKF>;
}

export const NOTA_A = "Calculo/Limites/A.md";
export const NOTA_B = "Calculo/Limites/B.md";
export const NOTA_C = "Calculo/Limites/C.md";

/** Corpo padrão de nota de exatas (com LaTeX: nunca detectada como texto denso). */
export const CORPO_EXATAS = "# Limites\n\nSe $f$ é contínua em $a$, então $\\lim_{x \\to a} f(x) = f(a)$.\n";

/** Ambiente completo: motor carregado, notas cadastradas (`materia: calculo`), IA falsa e agendador manual. */
export async function criarAmbienteKF(
	opcoes: { notas?: Record<string, FrontMatter>; ambiente?: AmbienteMotor; ia?: IAFalsaKF; deps?: Partial<DepsControlador> } = {},
): Promise<AmbienteKF> {
	const base = opcoes.ambiente ?? criarAmbienteMotor();
	if (!opcoes.ambiente) {
		const notas = opcoes.notas ?? { [NOTA_A]: { materia: "calculo" } };
		for (const [caminho, fm] of Object.entries(notas)) base.storage.criarNota(caminho, fm, CORPO_EXATAS);
	}
	await base.motor.carregar();
	const ia = opcoes.ia ?? new IAFalsaKF();
	const agendador = new AgendadorManual();
	const controlador = new ControladorKF({
		motor: base.motor,
		ia,
		agora: base.relogio.agora,
		gerarId: geradorIds("kf"),
		notify: (m) => base.avisos.push(m),
		agendar: agendador.agendar,
		...opcoes.deps,
	});
	const ambiente: AmbienteKF = {
		...base,
		controlador,
		ia,
		agendador,
		async recarregar() {
			controlador.encerrar();
			const novoMotor = criarAmbienteMotor({ storage: base.storage });
			return criarAmbienteKF({ ambiente: { ...novoMotor, relogio: base.relogio }, ia, deps: { ...opcoes.deps, gerarId: geradorIds("kf-r") } });
		},
	};
	return ambiente;
}

/* ------------------------------- Aluno simulado ------------------------------ */

export interface RespostasAluno {
	diagnostico: [string, string];
	microCheck: 0 | 1 | 2;
	pre: string;
	item: string;
	feynman: string;
}

/** Acerta tudo de primeira (com os critérios padrão da `IAFalsaKF`). */
export const ALUNO_PERFEITO: RespostasAluno = { diagnostico: ["certo", "certo"], microCheck: 0, pre: "ok: regra + condição", item: "certo", feynman: "causal porque" };

/**
 * Um passo do aluno na fase atual (como a UI faria) seguido da drenagem da outbox. `false` ⇒ não havia o que fazer
 * (fase terminal, aguardando clique explícito, ou conteúdo ainda não gerado).
 */
export async function passoDoAluno(amb: AmbienteKF, notaPath: string, aluno: RespostasAluno = ALUNO_PERFEITO): Promise<boolean> {
	const c = amb.controlador;
	await c.ocioso();
	const e = c.estado(notaPath);
	if (!e) return false;
	let r;
	switch (e.faseAtual) {
		case "DIAGNOSTICO":
			if (e.diagnosticoQuestoes.length !== 2) return false;
			r = await c.despacharSessao(notaPath, { tipo: "SUBMETER_DIAGNOSTICO", respostas: aluno.diagnostico });
			break;
		case "PONTE_INTUITIVA":
			if (!e.ponte) return false;
			r = e.ponte.concluida ? await c.concluirPonte(notaPath) : await c.despacharSessao(notaPath, { tipo: "SUBMETER_MICROCHECK_PONTE", indiceEscolhido: aluno.microCheck });
			break;
		case "N1":
		case "N2":
		case "N3": {
			const nivel = e.faseAtual === "N1" ? 1 : e.faseAtual === "N2" ? 2 : 3;
			const pre = nivel === 2 ? e.preExecucao.n2 : nivel === 3 ? e.preExecucao.n3 : undefined;
			if (nivel !== 1 && pre?.aprovada !== true) r = await c.despacharSessao(notaPath, { tipo: "SUBMETER_PRE_EXECUCAO", nivel: nivel as 2 | 3, texto: aluno.pre });
			else if (e.bateriaAtual) r = await c.despacharSessao(notaPath, { tipo: "SUBMETER_RESPOSTA_ITEM", resposta: aluno.item });
			else return false;
			break;
		}
		case "FEYNMAN": {
			const pergunta = e.feynmanPerguntas.find((p) => !p.aprovado && !p.respostaModeloExibida);
			if (!pergunta) return false;
			r = await c.despacharSessao(notaPath, { tipo: "SUBMETER_FEYNMAN", indice: pergunta.indice, resposta: aluno.feynman });
			break;
		}
		default:
			return false;
	}
	await c.ocioso();
	return r.ok && r.mudou;
}

/** Conduz a sessão até não haver mais passo possível (CONCLUIDO, AGUARDANDO_RETESTE ou bloqueio técnico). */
export async function conduzir(amb: AmbienteKF, notaPath: string, aluno: RespostasAluno = ALUNO_PERFEITO, maximo = 300): Promise<KumonFeynmanSaveState | null> {
	for (let i = 0; i < maximo; i++) if (!(await passoDoAluno(amb, notaPath, aluno))) break;
	await amb.controlador.ocioso();
	return amb.controlador.estado(notaPath);
}
