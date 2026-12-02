/**
 * Modal nativo do Tutor Kumon-Feynman (DELTA_SPEC §2.1, §3 e §4 "UX Nativa Android / Tablet"): barra de progresso
 * Ponte → N1 → N2 → N3 → Feynman, pílulas Mecânica/Conceito, tela explícita "Iniciar Recuperação", indicador
 * "gerando variação i/N", `<textarea>` rows 2 (Pré-Execução N2) / rows 4 (N3, respostas abertas e Feynman), botões
 * "Submeter Resposta" e "Pedir Dica", erros técnicos recuperáveis (RETENTAR / RETENTAR_EFEITO) e toggle de modo.
 * Sem cronômetros e sem HTML do LLM: todo texto gerado entra como texto puro. Nenhuma regra pedagógica aqui — a UI
 * só despacha actions pelo controller e pinta o estado persistido.
 */

import { Modal, Notice } from "obsidian";
import type { ContextoUI } from "./contexto";
import { rotuloModulo, type ResultadoComando } from "./controller";
import { nomeBase } from "./notas";
import type { ChamadaIAPayload, ItemBateria, KumonFeynmanSaveState, ModoPedagogico, MotivoReteste, PendingEffect, StatusValidacao } from "./types";
import { capturarFoco, criarAreaTexto, criarBotao, criarIndicador, criarPilula, restaurarFoco } from "./ui-comum";

const ETAPAS: ReadonlyArray<{ rotulo: string; fases: readonly string[] }> = [
	{ rotulo: "Ponte", fases: ["PONTE_INTUITIVA"] },
	{ rotulo: "N1", fases: ["N1"] },
	{ rotulo: "N2", fases: ["N2"] },
	{ rotulo: "N3", fases: ["N3"] },
	{ rotulo: "Feynman", fases: ["FEYNMAN"] },
];

const ROTULO_MODO: Readonly<Record<ModoPedagogico, string>> = {
	EXATAS_PROCEDURAL: "Exatas / procedural",
	TEXTO_DENSO_INTERPRETACAO: "Texto denso / interpretação",
	MANUAL_OFFLINE: "Manual / papel (offline)",
};
const MODO_AUTOMATICO = "__auto__";

const TRABALHANDO: Readonly<Partial<Record<ChamadaIAPayload["operacao"], string>>> = {
	gerarDiagnostico: "Gerando o diagnóstico…",
	avaliarDiagnostico: "Avaliando suas respostas do diagnóstico…",
	gerarPonteIntuitiva: "Preparando a Ponte Intuitiva…",
	gerarBateria: "Gerando a bateria…",
	avaliarPreExecucao: "Avaliando seu planejamento…",
	avaliarRespostaItem: "Avaliando sua resposta…",
	gerarItemSubstituto: "Gerando um item substituto para este slot…",
	avaliarFeynman: "Avaliando sua explicação…",
};

const DESCRICAO_MOTIVO: Readonly<Record<MotivoReteste, string>> = {
	PRE_EXECUCAO: "Pré-Execução aprovada só por limite de tentativas",
	MECANICA: "Bateria abaixo da meta após o reforço",
	FRONTEIRA: "Problema de Fronteira não resolvido sozinho",
	CONCEITO: "Pergunta Feynman sem explicação causal suficiente",
	INTERCALADO_ORIGEM: "Erro repetido num item intercalado",
	GATE_MODULO: "Gate do módulo",
};

const ROTULO_STATUS_ITEM: Readonly<Record<ItemBateria["statusResolucao"], string>> = {
	PENDENTE: "•",
	INDEPENDENTE: "✓",
	SUBSTITUTO_OK: "✓",
	APOS_DICA: "½",
	APOS_EXEMPLO: "½",
	APOS_COCONSTRUCAO: "↻",
	SUBSTITUTO_APOS_AJUDA: "½",
	ESGOTADO_RETESTE: "✗",
};

function varianteStatus(status: StatusValidacao): "ok" | "aviso" | "neutra" {
	return status === "OK" ? "ok" : status === "Reteste" ? "aviso" : "neutra";
}

/** Operação de um efeito pendente da sessão (`null` se não for chamada de IA). */
function operacaoDe(efeito: PendingEffect): ChamadaIAPayload["operacao"] | null {
	return efeito.tipo === "CHAMAR_IA" ? efeito.payload.operacao : null;
}

export class TutorKFModal extends Modal {
	/** Rascunhos por chave estável: nada do que o aluno digitou se perde num re-render ou numa falha. */
	private readonly rascunhos = new Map<string, string>();
	private enviando = false;
	private aviso: string | null = null;
	private erroAbertura: { mensagem: string; semMateria: boolean } | null = null;
	private abrindo = true;
	private aberto = false;
	private cancelarEscuta: (() => void) | null = null;
	/** Total de variações Feynman do ciclo de recuperação em curso (para "gerando variação i/N"). */
	private totalVariacoes = new Map<string, number>();

	constructor(
		private readonly ctx: ContextoUI,
		private readonly notaPath: string,
	) {
		super(ctx.app);
	}

	override async onOpen(): Promise<void> {
		this.aberto = true;
		this.titleEl.setText("Tutor Kumon-Feynman");
		this.contentEl.addClass("srpg-modal", "srpg-kf");
		this.cancelarEscuta = this.ctx.kf.escutar(() => this.render());
		this.render();
		const r = await this.ctx.kf.abrirNota(this.notaPath);
		this.abrindo = false;
		if (!r.ok) this.erroAbertura = { mensagem: r.mensagem, semMateria: r.motivo === "sem-materia" };
		this.render();
	}

	override onClose(): void {
		this.aberto = false;
		this.cancelarEscuta?.();
		this.cancelarEscuta = null;
		this.contentEl.empty();
		this.ctx.modalFechado(this);
	}

	/* --------------------------------- Comandos -------------------------------- */

	private async executar(comando: () => Promise<ResultadoComando>, limparChaves: readonly string[] = []): Promise<void> {
		if (this.enviando) return;
		this.enviando = true;
		this.aviso = null;
		this.render();
		try {
			const r = await comando();
			if (!r.ok) this.aviso = r.mensagem;
			else for (const chave of limparChaves) this.rascunhos.delete(chave);
		} finally {
			this.enviando = false;
			this.render();
		}
	}

	private texto(chave: string): string {
		return this.rascunhos.get(chave) ?? "";
	}

	private submeterTexto(chave: string, montar: (texto: string) => () => Promise<ResultadoComando>): void {
		const texto = this.texto(chave).trim();
		if (texto === "") {
			new Notice("Escreva sua resposta antes de enviar.");
			return;
		}
		void this.executar(montar(texto), [chave]);
	}

	/* ---------------------------------- Render --------------------------------- */

	private render(): void {
		if (!this.aberto) return;
		const raiz = this.contentEl;
		const foco = capturarFoco(raiz);
		raiz.empty();
		raiz.createEl("p", { cls: "srpg-modal__nota", text: nomeBase(this.notaPath) });
		const estado = this.ctx.kf.estado(this.notaPath);
		if (!estado) {
			this.pintarSemSessao(raiz);
		} else {
			this.pintarCabecalho(raiz, estado);
			this.pintarErros(raiz, estado);
			if (this.aviso) raiz.createDiv({ cls: "srpg-aviso", text: this.aviso });
			if (estado.mensagemFase) raiz.createDiv({ cls: "srpg-dica srpg-kf__mensagem", text: estado.mensagemFase });
			const corpo = raiz.createDiv({ cls: "srpg-card srpg-kf__corpo" });
			this.pintarFase(corpo, estado);
		}
		const rodape = raiz.createDiv({ cls: "srpg-modal__rodape" });
		criarBotao(rodape, "Fechar", () => this.close());
		restaurarFoco(raiz, foco);
	}

	private pintarSemSessao(raiz: HTMLElement): void {
		if (this.erroAbertura) {
			raiz.createDiv({ cls: "srpg-aviso", text: this.erroAbertura.mensagem });
			if (this.erroAbertura.semMateria) {
				criarBotao(raiz, "Cadastrar Nota no Study RPG", () => {
					this.close();
					this.ctx.abrirCadastro(this.notaPath);
				}, { variante: "cta", classe: "srpg-btn--bloco" });
			}
			return;
		}
		if (this.ctx.kf.falhaPersistencia) this.pintarFalhaPersistencia(raiz);
		if (this.abrindo) criarIndicador(raiz, "Preparando a sessão do Tutor…");
	}

	private pintarCabecalho(raiz: HTMLElement, e: KumonFeynmanSaveState): void {
		const topo = raiz.createDiv({ cls: "srpg-linha srpg-linha--quebra srpg-linha--entre" });
		topo.createSpan({ cls: "srpg-chip srpg-chip--materia", text: rotuloModulo(e.materiaModulo) });
		topo.createSpan({ cls: "srpg-chip srpg-chip--pequeno", text: `Bloco ${e.blocoNumero}` });

		// Barra de progresso Ponte → N1 → N2 → N3 → Feynman.
		const lista = raiz.createEl("ol", { cls: "srpg-etapas", attr: { "aria-label": "Progresso do bloco" } });
		const atual = ETAPAS.findIndex((etapa) => etapa.fases.includes(e.faseAtual));
		const posDiagnostico = e.faseAtual !== "DIAGNOSTICO";
		ETAPAS.forEach((etapa, i) => {
			let classe = "srpg-etapa";
			let estadoEtapa = "pendente";
			if (e.faseAtual === "CONCLUIDO" || (atual >= 0 && i < atual)) {
				classe += " srpg-etapa--feita";
				estadoEtapa = "concluída";
			} else if (i === atual) {
				classe += " srpg-etapa--atual";
				estadoEtapa = "atual";
			}
			if (etapa.rotulo === "N1" && e.pontoFacil === "N2" && posDiagnostico && e.bateriasExecutadas.N1 === 0 && e.faseAtual !== "N1") {
				classe = "srpg-etapa srpg-etapa--pulada";
				estadoEtapa = "pulada (diagnóstico 2/2)";
			}
			const item = lista.createEl("li", { cls: classe, text: etapa.rotulo });
			item.setAttr("aria-label", `${etapa.rotulo}: ${estadoEtapa}`);
			if (i === atual) item.setAttr("aria-current", "step");
		});
		if (e.faseAtual === "DIAGNOSTICO") raiz.createDiv({ cls: "srpg-dica", text: "Calibração diagnóstica antes da Ponte." });

		const pilulas = raiz.createDiv({ cls: "srpg-linha srpg-linha--quebra" });
		criarPilula(pilulas, "Mecânica", e.mecanica, varianteStatus(e.mecanica));
		criarPilula(pilulas, "Conceito", e.conceito, varianteStatus(e.conceito));
		criarPilula(pilulas, "Domínio", `${e.dominioAtual}/5`, "neutra");
		const hp = this.ctx.engine.dados.hpKumonFeynman[e.notaPath];
		if (hp !== undefined) criarPilula(pilulas, "HP", `${hp}%`, hp >= 100 ? "ok" : hp <= 0 ? "aviso" : "neutra");

		if (e.faseAtual !== "CONCLUIDO") this.pintarModo(raiz, e);
	}

	/** Toggle manual/automático do modo pedagógico (persistido em `KumonFeynmanSaveState.modo`). */
	private pintarModo(raiz: HTMLElement, e: KumonFeynmanSaveState): void {
		const linha = raiz.createEl("label", { cls: "srpg-linha srpg-linha--entre srpg-linha--quebra" });
		linha.createSpan({ cls: "srpg-rotulo", text: "Modo" });
		const seletor = linha.createEl("select", { cls: "srpg-select" });
		for (const modo of Object.keys(ROTULO_MODO) as ModoPedagogico[]) seletor.createEl("option", { text: ROTULO_MODO[modo], value: modo });
		seletor.createEl("option", { text: "Automático (detectar pelo texto)", value: MODO_AUTOMATICO });
		seletor.value = e.modo;
		seletor.disabled = this.enviando;
		seletor.addEventListener("change", () => {
			const valor = seletor.value;
			const modo = valor === MODO_AUTOMATICO ? null : (valor as ModoPedagogico);
			void this.executar(() => this.ctx.kf.definirModo(this.notaPath, modo));
		});
	}

	private pintarFalhaPersistencia(raiz: HTMLElement): void {
		const mensagem = this.ctx.kf.falhaPersistencia;
		if (!mensagem) return;
		const caixa = raiz.createDiv({ cls: "srpg-aviso srpg-kf__erro" });
		caixa.createEl("p", { text: mensagem });
		criarBotao(caixa, "Tentar novamente", () => {
			void this.ctx.kf.retentarPersistencia().then(() => this.render());
		}, { variante: "cta" });
	}

	/** Erros técnicos recuperáveis: gravação (RETENTAR) e efeitos bloqueados (RETENTAR_EFEITO). */
	private pintarErros(raiz: HTMLElement, e: KumonFeynmanSaveState): void {
		this.pintarFalhaPersistencia(raiz);
		const kf = this.ctx.kf;
		const erros = [...kf.errosTecnicos(`SESSION:${e.sessionId}`), ...kf.errosTecnicos().filter((erro) => erro.effectId === undefined)];
		for (const erro of erros) {
			const caixa = raiz.createDiv({ cls: erro.bloqueado ? "srpg-aviso srpg-kf__erro" : "srpg-aviso srpg-aviso--leve" });
			caixa.createEl("p", { text: erro.mensagem });
			if (erro.effectId !== undefined && erro.bloqueado) {
				const effectId = erro.effectId;
				criarBotao(caixa, "Tentar novamente", () => void this.executar(() => kf.retentarEfeito(effectId)), { variante: "cta" });
			} else if (erro.effectId === undefined) {
				criarBotao(caixa, "Dispensar", () => kf.dispensarErro(erro.chave), { classe: "srpg-btn--pequeno" });
			}
		}
	}

	/** Efeitos PENDENTES da sessão (o que o controller está processando agora). */
	private pendentes(e: KumonFeynmanSaveState): PendingEffect[] {
		return this.ctx.kf.efeitosDoEscopo(`SESSION:${e.sessionId}`).filter((efeito) => efeito.status === "PENDENTE");
	}

	private emAndamento(e: KumonFeynmanSaveState, ...operacoes: Array<ChamadaIAPayload["operacao"]>): boolean {
		return this.ctx.kf.efeitosDoEscopo(`SESSION:${e.sessionId}`).some((efeito) => {
			const op = operacaoDe(efeito);
			return op !== null && operacoes.includes(op);
		});
	}

	private pintarTrabalhando(corpo: HTMLElement, e: KumonFeynmanSaveState, ...operacoes: Array<ChamadaIAPayload["operacao"]>): boolean {
		const efeito = this.pendentes(e).find((p) => {
			const op = operacaoDe(p);
			return op !== null && operacoes.includes(op);
		});
		if (!efeito) return false;
		const op = operacaoDe(efeito);
		criarIndicador(corpo, (op && TRABALHANDO[op]) ?? "Processando…");
		return true;
	}

	private pintarFase(corpo: HTMLElement, e: KumonFeynmanSaveState): void {
		switch (e.faseAtual) {
			case "DIAGNOSTICO":
				this.pintarDiagnostico(corpo, e);
				break;
			case "PONTE_INTUITIVA":
				this.pintarPonte(corpo, e);
				break;
			case "N1":
			case "N2":
			case "N3":
				this.pintarNivel(corpo, e, e.faseAtual === "N1" ? 1 : e.faseAtual === "N2" ? 2 : 3);
				break;
			case "FEYNMAN":
				this.pintarFeynman(corpo, e);
				break;
			case "AGUARDANDO_RETESTE":
				this.pintarRecuperacao(corpo, e);
				break;
			case "CONCLUIDO":
				this.pintarConcluido(corpo, e);
				break;
		}
	}

	/* -------------------------------- Diagnóstico ------------------------------ */

	private pintarDiagnostico(corpo: HTMLElement, e: KumonFeynmanSaveState): void {
		corpo.createEl("h4", { cls: "srpg-subtitulo", text: "Calibração diagnóstica" });
		if (e.diagnosticoQuestoes.length !== 2) {
			this.pintarTrabalhando(corpo, e, "gerarDiagnostico");
			return;
		}
		const avaliando = this.emAndamento(e, "avaliarDiagnostico");
		const chaves = e.diagnosticoQuestoes.map((_q, i) => `${e.sessionId}:diag:${i}`);
		e.diagnosticoQuestoes.forEach((questao, i) => {
			corpo.createEl("p", { cls: "srpg-pergunta", text: `${i + 1}. ${questao.enunciado}` });
			if (avaliando) {
				corpo.createDiv({ cls: "srpg-feedback", text: questao.respostaUsuario ?? this.texto(chaves[i]) });
				return;
			}
			criarAreaTexto(corpo, {
				linhas: 4,
				chave: chaves[i],
				valor: this.texto(chaves[i]),
				rotulo: `Resposta da questão ${i + 1}`,
				dica: "Responda com suas palavras (sem consultar a nota).",
				aoDigitar: (valor) => this.rascunhos.set(chaves[i], valor),
			});
		});
		if (avaliando) {
			this.pintarTrabalhando(corpo, e, "avaliarDiagnostico");
			return;
		}
		criarBotao(corpo, "Submeter Resposta", () => {
			const respostas = chaves.map((chave) => this.texto(chave).trim());
			if (respostas.some((r) => r === "")) {
				new Notice("Responda as 2 questões antes de enviar.");
				return;
			}
			void this.executar(() => this.ctx.kf.despacharSessao(this.notaPath, { tipo: "SUBMETER_DIAGNOSTICO", respostas: [respostas[0], respostas[1]] }), chaves);
		}, { variante: "cta", classe: "srpg-btn--bloco", desabilitado: this.enviando });
	}

	/* ---------------------------------- Ponte ---------------------------------- */

	private pintarPonte(corpo: HTMLElement, e: KumonFeynmanSaveState): void {
		corpo.createEl("h4", { cls: "srpg-subtitulo", text: "Ponte Intuitiva" });
		const ponte = e.ponte;
		if (!ponte) {
			this.pintarTrabalhando(corpo, e, "gerarPonteIntuitiva");
			return;
		}
		corpo.createEl("strong", { text: "Analogia" });
		corpo.createEl("p", { text: ponte.analogia });
		corpo.createEl("strong", { text: "Limites da regra" });
		corpo.createEl("p", { text: ponte.limitesRegra });
		corpo.createEl("strong", { text: "Micro-checagem" });
		corpo.createEl("p", { cls: "srpg-pergunta", text: ponte.microCheck.pergunta });
		const opcoes = corpo.createDiv({ cls: "srpg-opcoes", attr: { role: "group", "aria-label": "Alternativas da micro-checagem" } });
		ponte.microCheck.opcoes.forEach((texto, i) => {
			const botao = opcoes.createEl("button", { cls: ["srpg-opcao"] });
			botao.type = "button";
			botao.disabled = ponte.concluida || this.enviando;
			botao.createSpan({ cls: "srpg-opcao__letra", text: String.fromCharCode(65 + i) });
			botao.createSpan({ cls: "srpg-opcao__texto", text: texto });
			botao.addEventListener("click", () => {
				void this.executar(() => this.ctx.kf.despacharSessao(this.notaPath, { tipo: "SUBMETER_MICROCHECK_PONTE", indiceEscolhido: i as 0 | 1 | 2 }));
			});
		});
		if (ponte.feedbackAtual) corpo.createDiv({ cls: "srpg-feedback", text: ponte.feedbackAtual });
		corpo.createDiv({ cls: "srpg-dica", text: `Tentativas: ${ponte.tentativas}/2` });
		if (ponte.concluida) {
			criarBotao(corpo, "Avançar para os exercícios", () => void this.executar(() => this.ctx.kf.concluirPonte(this.notaPath)), {
				variante: "cta",
				classe: "srpg-btn--bloco",
				desabilitado: this.enviando,
			});
		}
	}

	/* --------------------------------- N1 · N2 · N3 ----------------------------- */

	private pintarNivel(corpo: HTMLElement, e: KumonFeynmanSaveState, nivel: 1 | 2 | 3): void {
		const execucoes = nivel === 1 ? e.bateriasExecutadas.N1 : nivel === 2 ? e.bateriasExecutadas.N2 : e.bateriasExecutadas.N3;
		corpo.createEl("h4", { cls: "srpg-subtitulo", text: `Nível N${nivel} · bateria ${Math.max(1, execucoes)}/2` });
		if (e.modo === "MANUAL_OFFLINE") corpo.createDiv({ cls: "srpg-dica", text: "Resolva no papel e transcreva só o resultado e o raciocínio essencial." });
		if (nivel !== 1) {
			const registro = nivel === 2 ? e.preExecucao.n2 : e.preExecucao.n3;
			if (registro?.aprovada !== true) {
				this.pintarPreExecucao(corpo, e, nivel);
				return;
			}
			if (registro.exemploModelo && registro.tentativas >= 2) {
				const caixa = corpo.createDiv({ cls: "srpg-feedback" });
				caixa.createEl("strong", { text: "Exemplo-modelo de planejamento" });
				caixa.createEl("p", { text: registro.exemploModelo });
			}
		}
		const bateria = e.bateriaAtual;
		if (!bateria) {
			if (!this.pintarTrabalhando(corpo, e, "gerarBateria")) corpo.createDiv({ cls: "srpg-dica", text: "Aguardando a bateria." });
			return;
		}
		const faixa = corpo.createDiv({ cls: "srpg-linha srpg-linha--quebra srpg-kf__slots", attr: { "aria-label": "Slots da bateria" } });
		bateria.forEach((item, i) => {
			const classes = ["srpg-chip", "srpg-chip--pequeno"];
			if (item.statusResolucao === "INDEPENDENTE" || item.statusResolucao === "SUBSTITUTO_OK") classes.push("srpg-chip--ok");
			if (item.statusResolucao === "ESGOTADO_RETESTE") classes.push("srpg-chip--aviso");
			if (i === e.indiceSlotAtual) classes.push("srpg-kf__slot--atual");
			faixa.createSpan({ cls: classes, text: `${i + 1} ${ROTULO_STATUS_ITEM[item.statusResolucao]}` });
		});
		const item = bateria[e.indiceSlotAtual];
		if (!item) {
			this.pintarTrabalhando(corpo, e, "gerarBateria");
			return;
		}
		this.pintarItem(corpo, e, nivel, item, bateria.length);
	}

	private pintarPreExecucao(corpo: HTMLElement, e: KumonFeynmanSaveState, nivel: 2 | 3): void {
		const registro = nivel === 2 ? e.preExecucao.n2 : e.preExecucao.n3;
		corpo.createEl("strong", { text: "Pré-Execução: planeje antes de resolver" });
		corpo.createDiv({
			cls: "srpg-dica",
			text:
				nivel === 2
					? "Em 1 linha: [ferramenta/regra escolhida] + [condição principal de validade]."
					: "Até 3 linhas: (1) o que se pede · (2) princípio/mecanismo governante · (3) hipóteses de validade e caso de borda.",
		});
		if (registro?.feedback) corpo.createDiv({ cls: "srpg-feedback srpg-feedback--errada", text: registro.feedback });
		if (this.pintarTrabalhando(corpo, e, "avaliarPreExecucao")) return;
		const chave = `${e.sessionId}:pre:${nivel}:${registro?.tentativas ?? 0}`;
		criarAreaTexto(corpo, {
			linhas: nivel === 2 ? 2 : 4,
			chave,
			valor: this.texto(chave),
			rotulo: `Pré-Execução N${nivel}`,
			dica: nivel === 2 ? "Ex.: Regra da cadeia, pois f(g(x)) com g derivável." : "1) … 2) … 3) …",
			aoDigitar: (valor) => this.rascunhos.set(chave, valor),
		});
		corpo.createDiv({ cls: "srpg-dica", text: `Tentativa ${(registro?.tentativas ?? 0) + 1}/2` });
		criarBotao(corpo, "Submeter Resposta", () => {
			this.submeterTexto(chave, (texto) => () => this.ctx.kf.despacharSessao(this.notaPath, { tipo: "SUBMETER_PRE_EXECUCAO", nivel, texto }));
		}, { variante: "cta", classe: "srpg-btn--bloco", desabilitado: this.enviando });
	}

	private pintarItem(corpo: HTMLElement, e: KumonFeynmanSaveState, nivel: 1 | 2 | 3, item: ItemBateria, total: number): void {
		const topo = corpo.createDiv({ cls: "srpg-linha srpg-linha--quebra" });
		topo.createSpan({ cls: "srpg-rotulo", text: `Item ${item.slotIndex + 1}/${total}` });
		if (item.origem === "INTERCALADO") topo.createSpan({ cls: "srpg-chip srpg-chip--pequeno", text: `Revisão intercalada · ${nomeBase(item.notaOrigemPath)}` });
		if (item.origem === "FRONTEIRA") topo.createSpan({ cls: "srpg-chip srpg-chip--pequeno", text: "Problema de Fronteira" });
		if (item.ehSubstituto) topo.createSpan({ cls: "srpg-chip srpg-chip--pequeno", text: "Item substituto" });
		corpo.createEl("p", { cls: "srpg-pergunta", text: item.enunciado });

		if (item.historicoDicas.length > 0) {
			corpo.createEl("strong", { text: "Dicas" });
			const lista = corpo.createEl("ul", { cls: "srpg-lista" });
			for (const dica of item.historicoDicas) lista.createEl("li", { text: dica });
		}
		if (item.exemploParalelo) {
			const caixa = corpo.createDiv({ cls: "srpg-feedback" });
			caixa.createEl("strong", { text: "Exemplo paralelo" });
			caixa.createEl("p", { text: item.exemploParalelo });
		}
		if (item.coConstrucaoPassos && item.coConstrucaoPassos.length > 0) {
			const caixa = corpo.createDiv({ cls: "srpg-feedback" });
			caixa.createEl("strong", { text: "Co-construção" });
			const lista = caixa.createEl("ol", { cls: "srpg-lista" });
			for (const passo of item.coConstrucaoPassos) lista.createEl("li", { text: passo });
		}
		if (item.ultimoFeedback) corpo.createDiv({ cls: "srpg-feedback", text: item.ultimoFeedback });

		if (item.statusResolucao !== "PENDENTE") {
			this.pintarTrabalhando(corpo, e, "gerarItemSubstituto", "gerarBateria");
			return;
		}
		if (this.pintarTrabalhando(corpo, e, "avaliarRespostaItem", "gerarItemSubstituto")) return;
		const chave = `${e.sessionId}:item:${nivel}:${e.bateriasExecutadas.N1}${e.bateriasExecutadas.N2}${e.bateriasExecutadas.N3}:${item.slotIndex}:${item.id}:${item.tentativas}`;
		criarAreaTexto(corpo, {
			linhas: 4,
			chave,
			valor: this.texto(chave),
			rotulo: `Resposta do item ${item.slotIndex + 1}`,
			dica: "Resultado + raciocínio essencial.",
			aoDigitar: (valor) => this.rascunhos.set(chave, valor),
		});
		corpo.createDiv({ cls: "srpg-dica", text: `Tentativa ${item.tentativas + 1}/3 · acerto após dica conta como erro.` });
		const acoes = corpo.createDiv({ cls: "srpg-grade" });
		criarBotao(acoes, "Submeter Resposta", () => {
			this.submeterTexto(chave, (resposta) => () => this.ctx.kf.despacharSessao(this.notaPath, { tipo: "SUBMETER_RESPOSTA_ITEM", resposta }));
		}, { variante: "cta", desabilitado: this.enviando });
		criarBotao(acoes, "Pedir Dica", () => void this.executar(() => this.ctx.kf.despacharSessao(this.notaPath, { tipo: "PEDIR_DICA_SLOT" })), {
			desabilitado: this.enviando,
		});
	}

	/* --------------------------------- Feynman --------------------------------- */

	private pintarFeynman(corpo: HTMLElement, e: KumonFeynmanSaveState): void {
		corpo.createEl("h4", { cls: "srpg-subtitulo", text: "Fechamento Feynman" });
		corpo.createDiv({ cls: "srpg-dica", text: "Explique o PORQUÊ com suas palavras, como se ensinasse a um colega." });
		this.pintarProgressoVariacoes(corpo, e);
		const atual = e.feynmanPerguntas.find((p) => !p.aprovado && !p.respostaModeloExibida);
		for (const pergunta of e.feynmanPerguntas) {
			const bloco = corpo.createDiv({ cls: pergunta === atual ? "srpg-kf__feynman srpg-kf__feynman--atual" : "srpg-kf__feynman" });
			const topo = bloco.createDiv({ cls: "srpg-linha srpg-linha--quebra" });
			topo.createSpan({ cls: "srpg-rotulo", text: `Pergunta ${pergunta.indice}` });
			const status = pergunta.aprovado ? "Aprovada" : pergunta.respostaModeloExibida ? "Resposta-modelo exibida" : `Tentativa ${pergunta.tentativas + 1}/2`;
			topo.createSpan({ cls: pergunta.aprovado ? "srpg-chip srpg-chip--pequeno srpg-chip--ok" : "srpg-chip srpg-chip--pequeno", text: status });
			bloco.createEl("p", { cls: "srpg-pergunta", text: pergunta.pergunta });
			if (pergunta.feedbackAtual) bloco.createDiv({ cls: "srpg-feedback", text: pergunta.feedbackAtual });
			if (pergunta.respostaModeloExibida && pergunta.respostaModelo) {
				const caixa = bloco.createDiv({ cls: "srpg-feedback srpg-feedback--errada" });
				caixa.createEl("strong", { text: "Resposta-modelo" });
				caixa.createEl("p", { text: pergunta.respostaModelo });
			}
			if (pergunta !== atual) continue;
			const variacaoPendente = this.ctx.kf
				.efeitosDoEscopo(`SESSION:${e.sessionId}`)
				.some((ef) => ef.tipo === "CHAMAR_IA" && ef.payload.operacao === "gerarVariacaoFeynman" && ef.payload.args.indice === pergunta.indice);
			if (variacaoPendente) continue;
			if (this.pintarTrabalhando(bloco, e, "avaliarFeynman")) continue;
			const chave = `${e.sessionId}:fey:${e.ciclosRecuperacao}:${pergunta.indice}:${pergunta.tentativas}`;
			criarAreaTexto(bloco, {
				linhas: 4,
				chave,
				valor: this.texto(chave),
				rotulo: `Explicação da pergunta ${pergunta.indice}`,
				dica: "Porque… / Falha quando… / Conecta-se a…",
				aoDigitar: (valor) => this.rascunhos.set(chave, valor),
			});
			criarBotao(bloco, "Submeter Resposta", () => {
				this.submeterTexto(chave, (resposta) => () => this.ctx.kf.despacharSessao(this.notaPath, { tipo: "SUBMETER_FEYNMAN", indice: pergunta.indice, resposta }));
			}, { variante: "cta", classe: "srpg-btn--bloco", desabilitado: this.enviando });
		}
	}

	/** "gerando variação i/N" enquanto a Recuperação Feynman gera as variações em sequência. */
	private pintarProgressoVariacoes(corpo: HTMLElement, e: KumonFeynmanSaveState): void {
		const pendentes = this.ctx.kf
			.efeitosDoEscopo(`SESSION:${e.sessionId}`)
			.filter((ef) => ef.tipo === "CHAMAR_IA" && ef.payload.operacao === "gerarVariacaoFeynman").length;
		const chave = `${e.sessionId}:${e.ciclosRecuperacao}`;
		if (pendentes === 0) {
			this.totalVariacoes.delete(chave);
			return;
		}
		const total = Math.max(this.totalVariacoes.get(chave) ?? 0, pendentes);
		this.totalVariacoes.set(chave, total);
		criarIndicador(corpo, `gerando variação ${total - pendentes + 1}/${total}…`);
	}

	/* ---------------------------- Recuperação Direcionada ---------------------- */

	private pintarRecuperacao(corpo: HTMLElement, e: KumonFeynmanSaveState): void {
		corpo.createEl("h4", { cls: "srpg-subtitulo", text: "Recuperação Direcionada" });
		corpo.createDiv({ cls: "srpg-dica", text: `Ciclos de recuperação já iniciados: ${e.ciclosRecuperacao}. Nada começa sozinho: você decide quando retomar.` });
		if (e.retesteMotivos.length > 0) {
			corpo.createEl("strong", { text: "Motivos" });
			const lista = corpo.createEl("ul", { cls: "srpg-lista" });
			for (const motivo of e.retesteMotivos) lista.createEl("li", { text: DESCRICAO_MOTIVO[motivo] ?? motivo });
		}
		if (e.lacunasDetectadas.length > 0) {
			corpo.createEl("strong", { text: "Lacunas detectadas" });
			const lista = corpo.createEl("ul", { cls: "srpg-lista" });
			for (const lacuna of e.lacunasDetectadas) lista.createEl("li", { text: lacuna });
		}
		const mecanicaPendente = e.mecanica !== "OK";
		const ambos = e.mecanica === "Reteste" && e.conceito === "Reteste";
		corpo.createDiv({
			cls: "srpg-feedback",
			text: mecanicaPendente
				? "Próximo pilar: Mecânica — nova bateria N3 (sua Pré-Execução N3 é mantida)."
				: e.conceito === "OK"
					? "Os dois pilares estão OK: conclua o bloco."
					: "Próximo pilar: Conceito — variações equivalentes das perguntas Feynman não aprovadas.",
		});
		if (ambos) corpo.createDiv({ cls: "srpg-dica", text: "Os dois pilares estão em Reteste: a recuperação é sequencial, com um clique por pilar." });
		const rotulo = mecanicaPendente ? "Iniciar Recuperação (Mecânica · N3)" : e.conceito === "OK" ? "Concluir bloco" : "Iniciar Recuperação (Conceito · Feynman)";
		criarBotao(corpo, rotulo, () => void this.executar(() => this.ctx.kf.iniciarRecuperacao(this.notaPath)), {
			variante: "cta",
			classe: "srpg-btn--bloco",
			desabilitado: this.enviando,
		});
	}

	/* -------------------------------- Concluído -------------------------------- */

	private pintarConcluido(corpo: HTMLElement, e: KumonFeynmanSaveState): void {
		corpo.createEl("h4", { cls: "srpg-subtitulo", text: `Bloco ${e.blocoNumero} concluído` });
		corpo.createDiv({ cls: "srpg-bonus srpg-bonus--ok", text: "Mecânica e Conceito validados. XP, HP e Domínio foram registrados." });
		const modulo = this.ctx.kf.modulo(e.materiaModulo);
		if (modulo && (modulo.faseGate === "MODULO_CACA_ERRO" || modulo.faseGate === "MODULO_SIMULADO")) {
			corpo.createDiv({ cls: "srpg-aviso srpg-aviso--leve", text: "Gate do Módulo liberado: caça-erro + simulado de 5 questões." });
			criarBotao(corpo, "Fazer o Gate do Módulo", () => {
				this.close();
				this.ctx.abrirGate(e.materiaModulo);
			}, { variante: "cta", classe: "srpg-btn--bloco" });
		} else if (modulo) {
			corpo.createDiv({ cls: "srpg-dica", text: `Blocos concluídos desde o último Gate: ${modulo.blocosConcluidosDesdeUltimoGate}/3.` });
		}
		criarBotao(corpo, "Iniciar novo bloco", () => void this.executar(() => this.ctx.kf.iniciarNovoBloco(this.notaPath)), {
			classe: "srpg-btn--bloco",
			desabilitado: this.enviando,
		});
	}
}
