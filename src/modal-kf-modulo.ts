/**
 * Modais nativos do Tutor Kumon-Feynman no nível do módulo/matéria (DELTA_SPEC §3.5):
 *  - `GateModuloModal`: Gate do Módulo (MODULO_CACA_ERRO → MODULO_SIMULADO de 5 questões abertas, sem dicas);
 *  - `ProficienciaKFModal`: Prova de Proficiência v2 (5 questões de múltipla escolha, correção local).
 * Sem cronômetros e sem HTML do LLM (texto puro). A decisão de aprovação é sempre do motor puro.
 */

import { Modal, Notice } from "obsidian";
import type { ContextoUI } from "./contexto";
import { rotuloModulo, type ProvaProficienciaKF, type ResultadoComando, type ResultadoProva } from "./controller";
import { nomeBase } from "./notas";
import type { ChamadaIAPayload, EscopoEfeito, ModuloProgressState } from "./types";
import { capturarFoco, criarAreaTexto, criarBotao, criarIndicador, restaurarFoco } from "./ui-comum";

const QUESTOES_SIMULADO = 5;
const ACERTOS_MINIMOS = 4;
const TENTATIVAS_CACA_ERRO = 2;
const TENTATIVAS_SIMULADO = 2;

const ETAPAS_GATE: ReadonlyArray<{ rotulo: string; fase: ModuloProgressState["faseGate"] }> = [
	{ rotulo: "Caça-erro", fase: "MODULO_CACA_ERRO" },
	{ rotulo: "Simulado", fase: "MODULO_SIMULADO" },
];

/** Erros técnicos (RETENTAR / RETENTAR_EFEITO) de um escopo, com o mesmo visual do Tutor. */
function pintarErrosEscopo(raiz: HTMLElement, ctx: ContextoUI, escopo: EscopoEfeito, executar: (comando: () => Promise<ResultadoComando>) => void, aoMudar: () => void): void {
	const kf = ctx.kf;
	const falha = kf.falhaPersistencia;
	if (falha) {
		const caixa = raiz.createDiv({ cls: "srpg-aviso srpg-kf__erro" });
		caixa.createEl("p", { text: falha });
		criarBotao(caixa, "Tentar novamente", () => void kf.retentarPersistencia().then(aoMudar), { variante: "cta" });
	}
	for (const erro of kf.errosTecnicos(escopo)) {
		const caixa = raiz.createDiv({ cls: erro.bloqueado ? "srpg-aviso srpg-kf__erro" : "srpg-aviso srpg-aviso--leve" });
		caixa.createEl("p", { text: erro.mensagem });
		if (erro.effectId !== undefined && erro.bloqueado) {
			const effectId = erro.effectId;
			criarBotao(caixa, "Tentar novamente", () => executar(() => kf.retentarEfeito(effectId)), { variante: "cta" });
		}
	}
}

/* ------------------------------------------------------------------------------ */
/* Gate do Módulo                                                                  */
/* ------------------------------------------------------------------------------ */

export class GateModuloModal extends Modal {
	private readonly rascunhos = new Map<string, string>();
	private enviando = false;
	private aviso: string | null = null;
	private aberto = false;
	private cancelarEscuta: (() => void) | null = null;

	constructor(
		private readonly ctx: ContextoUI,
		private readonly materiaModulo: string,
	) {
		super(ctx.app);
	}

	private get escopo(): EscopoEfeito {
		return `MODULE:${this.materiaModulo}`;
	}

	override onOpen(): void {
		this.aberto = true;
		this.titleEl.setText("Gate do Módulo");
		this.contentEl.addClass("srpg-modal", "srpg-kf");
		this.cancelarEscuta = this.ctx.kf.escutar(() => this.render());
		this.render();
		void this.ctx.kf.processarOutbox();
	}

	override onClose(): void {
		this.aberto = false;
		this.cancelarEscuta?.();
		this.cancelarEscuta = null;
		this.contentEl.empty();
		this.ctx.modalFechado(this);
	}

	private executar(comando: () => Promise<ResultadoComando>, limparChaves: readonly string[] = []): void {
		if (this.enviando) return;
		this.enviando = true;
		this.aviso = null;
		this.render();
		void comando()
			.then((r) => {
				if (!r.ok) this.aviso = r.mensagem;
				else for (const chave of limparChaves) this.rascunhos.delete(chave);
			})
			.finally(() => {
				this.enviando = false;
				this.render();
			});
	}

	private emAndamento(operacao: ChamadaIAPayload["operacao"]): boolean {
		return this.ctx.kf
			.efeitosDoEscopo(this.escopo)
			.some((ef) => ef.status === "PENDENTE" && ef.tipo === "CHAMAR_IA" && ef.payload.operacao === operacao);
	}

	private render(): void {
		if (!this.aberto) return;
		const raiz = this.contentEl;
		const foco = capturarFoco(raiz);
		raiz.empty();
		raiz.createDiv({ cls: "srpg-linha srpg-linha--quebra" }).createSpan({ cls: "srpg-chip srpg-chip--materia", text: rotuloModulo(this.materiaModulo) });
		const modulo = this.ctx.kf.modulo(this.materiaModulo);
		pintarErrosEscopo(raiz, this.ctx, this.escopo, (c) => this.executar(c), () => this.render());
		if (this.aviso) raiz.createDiv({ cls: "srpg-aviso", text: this.aviso });
		if (modulo) this.pintarProgresso(raiz, modulo);
		const corpo = raiz.createDiv({ cls: "srpg-card srpg-kf__corpo" });
		if (!modulo) corpo.createDiv({ cls: "srpg-dica", text: "Este módulo ainda não tem blocos concluídos no Tutor." });
		else this.pintarFase(corpo, modulo);
		const rodape = raiz.createDiv({ cls: "srpg-modal__rodape" });
		criarBotao(rodape, "Fechar", () => this.close());
		restaurarFoco(raiz, foco);
	}

	private pintarProgresso(raiz: HTMLElement, modulo: ModuloProgressState): void {
		const lista = raiz.createEl("ol", { cls: "srpg-etapas", attr: { "aria-label": "Progresso do Gate" } });
		const atual = ETAPAS_GATE.findIndex((etapa) => etapa.fase === modulo.faseGate);
		const encerrado = modulo.faseGate === "APROVADO" || modulo.faseGate === "REPROVADO";
		ETAPAS_GATE.forEach((etapa, i) => {
			const feita = encerrado || (atual >= 0 && i < atual);
			const item = lista.createEl("li", { cls: feita ? "srpg-etapa srpg-etapa--feita" : i === atual ? "srpg-etapa srpg-etapa--atual" : "srpg-etapa", text: etapa.rotulo });
			if (i === atual) item.setAttr("aria-current", "step");
		});
	}

	private pintarFase(corpo: HTMLElement, modulo: ModuloProgressState): void {
		switch (modulo.faseGate) {
			case "INATIVO":
				corpo.createDiv({
					cls: "srpg-dica",
					text: `O Gate é liberado a cada 3 blocos concluídos neste módulo (agora: ${modulo.blocosConcluidosDesdeUltimoGate}/3).`,
				});
				break;
			case "MODULO_CACA_ERRO":
				this.pintarCacaErro(corpo, modulo);
				break;
			case "MODULO_SIMULADO":
				this.pintarSimulado(corpo, modulo);
				break;
			case "APROVADO":
			case "REPROVADO":
				this.pintarEncerrado(corpo, modulo);
				break;
		}
	}

	private pintarCacaErro(corpo: HTMLElement, modulo: ModuloProgressState): void {
		corpo.createEl("h4", { cls: "srpg-subtitulo", text: "Caça-erro" });
		const conteudo = modulo.conteudoGate;
		if (!conteudo) {
			criarIndicador(corpo, "Gerando o Gate do módulo…");
			return;
		}
		corpo.createDiv({ cls: "srpg-dica", text: "O texto abaixo tem um erro conceitual. Identifique-o, explique a causa e apresente a correção." });
		corpo.createEl("p", { cls: "srpg-pergunta", text: conteudo.cacaErro.textoComErro });
		if (modulo.feedbackCacaErro) corpo.createDiv({ cls: "srpg-feedback srpg-feedback--errada", text: modulo.feedbackCacaErro });
		if (this.emAndamento("avaliarCacaErro")) {
			criarIndicador(corpo, "Avaliando sua análise…");
			return;
		}
		const chave = `${modulo.gateCycleId}:caca:${modulo.tentativasCacaErro}`;
		criarAreaTexto(corpo, {
			linhas: 4,
			chave,
			valor: this.rascunhos.get(chave) ?? "",
			rotulo: "Análise do caça-erro",
			dica: "O erro é… / Acontece porque… / O correto é…",
			aoDigitar: (valor) => this.rascunhos.set(chave, valor),
		});
		corpo.createDiv({ cls: "srpg-dica", text: `Tentativa ${modulo.tentativasCacaErro + 1}/${TENTATIVAS_CACA_ERRO}` });
		criarBotao(corpo, "Submeter Resposta", () => {
			const resposta = (this.rascunhos.get(chave) ?? "").trim();
			if (resposta === "") {
				new Notice("Escreva sua análise antes de enviar.");
				return;
			}
			this.executar(() => this.ctx.kf.despacharModulo(this.materiaModulo, { tipo: "SUBMETER_CACA_ERRO", resposta }), [chave]);
		}, { variante: "cta", classe: "srpg-btn--bloco", desabilitado: this.enviando });
	}

	private pintarSimulado(corpo: HTMLElement, modulo: ModuloProgressState): void {
		corpo.createEl("h4", { cls: "srpg-subtitulo", text: `Simulado do módulo · tentativa ${modulo.tentativasGateSimulado + 1}/${TENTATIVAS_SIMULADO}` });
		corpo.createDiv({
			cls: modulo.cacaErroAprovado ? "srpg-bonus srpg-bonus--ok" : "srpg-aviso srpg-aviso--leve",
			text: modulo.cacaErroAprovado ? "Caça-erro aprovado." : "Caça-erro não aprovado: as notas do ciclo foram marcadas para Reteste de Mecânica.",
		});
		if (modulo.resultadosSimulado && modulo.tentativasGateSimulado > 0) {
			const acertos = modulo.resultadosSimulado.filter((r) => r.correta).length;
			corpo.createDiv({ cls: "srpg-feedback srpg-feedback--errada", text: `Tentativa anterior: ${acertos}/${QUESTOES_SIMULADO} (mínimo ${ACERTOS_MINIMOS}). Novas questões inéditas abaixo.` });
		}
		const conteudo = modulo.conteudoGate;
		if (!conteudo || conteudo.simulado.length !== QUESTOES_SIMULADO) {
			criarIndicador(corpo, "Gerando as questões do simulado…");
			return;
		}
		corpo.createDiv({ cls: "srpg-dica", text: "5 questões abertas, sem dicas. Responda com o resultado e o raciocínio essencial." });
		const avaliando = this.emAndamento("avaliarSimuladoModulo");
		const chaves = conteudo.simulado.map((_q, i) => `${modulo.gateCycleId}:sim:${modulo.tentativasGateSimulado}:${i}`);
		conteudo.simulado.forEach((questao, i) => {
			const bloco = corpo.createDiv({ cls: "srpg-kf__feynman" });
			bloco.createEl("p", { cls: "srpg-pergunta", text: `${i + 1}. ${questao.enunciado}` });
			if (avaliando) {
				bloco.createDiv({ cls: "srpg-feedback", text: this.rascunhos.get(chaves[i]) ?? "" });
				return;
			}
			criarAreaTexto(bloco, {
				linhas: 4,
				chave: chaves[i],
				valor: this.rascunhos.get(chaves[i]) ?? "",
				rotulo: `Resposta da questão ${i + 1}`,
				aoDigitar: (valor) => this.rascunhos.set(chaves[i], valor),
			});
		});
		if (avaliando) {
			criarIndicador(corpo, "Avaliando o simulado…");
			return;
		}
		criarBotao(corpo, "Submeter Resposta", () => {
			const respostas = chaves.map((chave) => (this.rascunhos.get(chave) ?? "").trim());
			if (respostas.some((r) => r === "")) {
				new Notice("Responda as 5 questões antes de enviar.");
				return;
			}
			// Os rascunhos ficam até a avaliação: o texto enviado segue visível enquanto a IA corrige.
			this.executar(() => this.ctx.kf.despacharModulo(this.materiaModulo, { tipo: "SUBMETER_SIMULADO_MODULO", respostas }));
		}, { variante: "cta", classe: "srpg-btn--bloco", desabilitado: this.enviando });
	}

	private pintarEncerrado(corpo: HTMLElement, modulo: ModuloProgressState): void {
		const aprovado = modulo.faseGate === "APROVADO";
		corpo.createEl("h4", { cls: "srpg-subtitulo", text: aprovado ? "Gate aprovado" : "Gate encerrado" });
		corpo.createDiv({
			cls: aprovado ? "srpg-bonus srpg-bonus--ok" : "srpg-aviso",
			text: aprovado
				? "Caça-erro e simulado aprovados: bônus de XP do módulo registrado."
				: "As notas das questões erradas foram marcadas com Mecânica em Reteste. Retome-as pelo Tutor.",
		});
		const resultados = modulo.resultadosSimulado ?? [];
		if (resultados.length > 0) {
			const acertos = resultados.filter((r) => r.correta).length;
			corpo.createEl("strong", { text: `Simulado: ${acertos}/${QUESTOES_SIMULADO}` });
			const lista = corpo.createEl("ul", { cls: "srpg-lista" });
			for (const r of resultados) {
				const item = lista.createEl("li");
				item.createSpan({ cls: r.correta ? "srpg-chip srpg-chip--pequeno srpg-chip--ok" : "srpg-chip srpg-chip--pequeno srpg-chip--aviso", text: r.correta ? "Certa" : "Errada" });
				item.createSpan({ text: ` ${r.indice + 1}. ${nomeBase(r.notaOrigemPath)}${r.explicacao ? ` — ${r.explicacao}` : ""}` });
			}
		}
		corpo.createDiv({ cls: "srpg-dica", text: "O próximo Gate é liberado após mais 3 blocos concluídos neste módulo." });
	}
}

/* ------------------------------------------------------------------------------ */
/* Prova de Proficiência v2                                                        */
/* ------------------------------------------------------------------------------ */

type EtapaProva =
	| { tipo: "preparando" }
	| { tipo: "erro"; mensagem: string; indisponivel: boolean }
	| { tipo: "prova"; prova: ProvaProficienciaKF; respostas: Array<number | null>; enviando: boolean; aviso: string | null }
	| { tipo: "resultado"; prova: ProvaProficienciaKF; respostas: Array<number | null>; resultado: ResultadoProva };

export class ProficienciaKFModal extends Modal {
	private etapa: EtapaProva = { tipo: "preparando" };
	private aberto = false;

	constructor(
		private readonly ctx: ContextoUI,
		private readonly materia: string | null,
	) {
		super(ctx.app);
	}

	override onOpen(): void {
		this.aberto = true;
		this.titleEl.setText("Prova de Proficiência");
		this.contentEl.addClass("srpg-modal", "srpg-kf");
		void this.preparar();
	}

	override onClose(): void {
		this.aberto = false;
		this.contentEl.empty();
		this.ctx.modalFechado(this);
	}

	private async preparar(): Promise<void> {
		this.etapa = { tipo: "preparando" };
		this.render();
		const r = await this.ctx.kf.prepararProvaProficiencia(this.materia);
		this.etapa = r.ok
			? { tipo: "prova", prova: r.prova, respostas: r.prova.questoes.map(() => null), enviando: false, aviso: null }
			: { tipo: "erro", mensagem: r.mensagem, indisponivel: r.motivo === "SEM_NOTAS_ELEGIVEIS" || r.motivo === "motor-v1" };
		this.render();
	}

	private async enviar(): Promise<void> {
		const etapa = this.etapa;
		if (etapa.tipo !== "prova" || etapa.enviando) return;
		if (etapa.respostas.some((r) => r === null)) {
			etapa.aviso = "Responda todas as questões antes de enviar.";
			this.render();
			return;
		}
		etapa.enviando = true;
		etapa.aviso = null;
		this.render();
		const resultado = await this.ctx.kf.concluirProvaProficiencia(etapa.prova, etapa.respostas);
		if (resultado.ok) {
			this.etapa = { tipo: "resultado", prova: etapa.prova, respostas: etapa.respostas, resultado };
		} else {
			etapa.enviando = false;
			etapa.aviso = resultado.mensagem;
		}
		this.render();
	}

	private render(): void {
		if (!this.aberto) return;
		const raiz = this.contentEl;
		raiz.empty();
		if (this.materia) raiz.createDiv({ cls: "srpg-linha" }).createSpan({ cls: "srpg-chip srpg-chip--materia", text: this.materia });
		const corpo = raiz.createDiv({ cls: "srpg-card srpg-kf__corpo" });
		const etapa = this.etapa;
		switch (etapa.tipo) {
			case "preparando":
				criarIndicador(corpo, "Montando a prova com as notas elegíveis…");
				break;
			case "erro":
				corpo.createDiv({ cls: etapa.indisponivel ? "srpg-dica" : "srpg-aviso", text: etapa.mensagem });
				if (!etapa.indisponivel) criarBotao(corpo, "Tentar novamente", () => void this.preparar(), { variante: "cta", classe: "srpg-btn--bloco" });
				break;
			case "prova":
				this.pintarProva(corpo, etapa);
				break;
			case "resultado":
				this.pintarResultado(corpo, etapa);
				break;
		}
		const rodape = raiz.createDiv({ cls: "srpg-modal__rodape" });
		criarBotao(rodape, "Fechar", () => this.close());
	}

	private pintarProva(corpo: HTMLElement, etapa: Extract<EtapaProva, { tipo: "prova" }>): void {
		corpo.createDiv({ cls: "srpg-dica", text: "5 questões, uma alternativa cada. Acertos promovem Domínio; erros abrem Reteste na nota de origem." });
		etapa.prova.questoes.forEach((questao, i) => {
			const bloco = corpo.createDiv({ cls: "srpg-kf__feynman" });
			bloco.createEl("p", { cls: "srpg-pergunta", text: `${i + 1}. ${questao.pergunta}` });
			bloco.createDiv({ cls: "srpg-dica", text: nomeBase(etapa.prova.distribuicao[i]?.notaPath ?? "") });
			const opcoes = bloco.createDiv({ cls: "srpg-opcoes", attr: { role: "radiogroup", "aria-label": `Alternativas da questão ${i + 1}` } });
			questao.alternativas.forEach((texto, j) => {
				const escolhida = etapa.respostas[i] === j;
				const botao = opcoes.createEl("button", { cls: escolhida ? ["srpg-opcao", "srpg-opcao--escolhida"] : ["srpg-opcao"] });
				botao.type = "button";
				botao.setAttr("role", "radio");
				botao.setAttr("aria-checked", escolhida ? "true" : "false");
				botao.disabled = etapa.enviando;
				botao.createSpan({ cls: "srpg-opcao__letra", text: String.fromCharCode(65 + j) });
				botao.createSpan({ cls: "srpg-opcao__texto", text: texto });
				botao.addEventListener("click", () => {
					etapa.respostas[i] = j;
					this.render();
				});
			});
		});
		if (etapa.aviso) corpo.createDiv({ cls: "srpg-aviso", text: etapa.aviso });
		if (etapa.enviando) criarIndicador(corpo, "Registrando o resultado…");
		criarBotao(corpo, "Submeter Resposta", () => void this.enviar(), { variante: "cta", classe: "srpg-btn--bloco", desabilitado: etapa.enviando });
	}

	private pintarResultado(corpo: HTMLElement, etapa: Extract<EtapaProva, { tipo: "resultado" }>): void {
		const { resultado, prova } = etapa;
		corpo.createDiv({ cls: resultado.acertos >= ACERTOS_MINIMOS ? "srpg-bonus srpg-bonus--ok" : "srpg-bonus", text: resultado.mensagem });
		prova.questoes.forEach((questao, i) => {
			const r = resultado.resultados[i];
			const bloco = corpo.createDiv({ cls: "srpg-kf__feynman" });
			bloco.createEl("p", { cls: "srpg-pergunta", text: `${i + 1}. ${questao.pergunta}` });
			const escolhida = etapa.respostas[i];
			bloco.createDiv({
				cls: r?.correta ? "srpg-feedback srpg-feedback--certa" : "srpg-feedback srpg-feedback--errada",
				text: `${r?.correta ? "Certa" : "Errada"} · gabarito ${String.fromCharCode(65 + questao.gabarito)}${escolhida !== null && escolhida !== undefined ? ` · você marcou ${String.fromCharCode(65 + escolhida)}` : ""}`,
			});
			bloco.createEl("p", { text: questao.justificativa });
			if (r) bloco.createDiv({ cls: "srpg-dica", text: `Nota de origem: ${nomeBase(r.notaOrigemPath)}` });
		});
		corpo.createDiv({ cls: "srpg-dica", text: "Promoções de Domínio e Retestes são gravados nas notas em segundo plano." });
		criarBotao(corpo, "Nova prova", () => void this.preparar(), { classe: "srpg-btn--bloco" });
	}
}
