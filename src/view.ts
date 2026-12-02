/**
 * Cockpit de Estudos (SPEC §6) — UI mobile-first.
 *
 * Aba Cockpit: cabeçalho compacto (nível, barra de XP, streak, escudos, folga) · cartão da nota ativa ·
 * Missões Diárias · Fila de Revisão (menor HP primeiro). Aba Mapa (SPEC §4.4): tópicos por status
 * (Bloqueado/Disponível/Dominado), pré-requisitos ausentes e Prova de Proficiência. Estados vazios orientados a ação:
 *  - nota sem metadados  ⇒ CTA "Cadastrar Nota no Study RPG";
 *  - nenhuma nota aberta ⇒ só Missões + Fila de Revisão;
 *  - sem IA ativa        ⇒ CTA "Configurar IA" e botões manuais 100% funcionais offline.
 */

import { ItemView, MarkdownView, Notice, TFile, debounce, type Debouncer, type WorkspaceLeaf } from "obsidian";
import type { ContextoNota, CorrecaoFeynman, PerguntaFeynman, Questao } from "./ai";
import {
	DESCRICAO_MISSAO,
	DIAS_SEMANA,
	ROTULO_MISSAO,
	ROTULO_TIPO_SESSAO,
	faixaHp,
	formatarNota,
	mensagemSessao,
	resumoNivel,
	textoStreak,
} from "./apresentacao";
import type { ContextoUI } from "./contexto";
import type { SessaoConcluida } from "./engine";
import { removerFrontMatter } from "./frontmatter";
import type { ItemMapa, Mapa, PrerequisitoMapa } from "./mapa";
import { ESCUDOS_MAXIMOS, NIVEL_DOMINIO_MAXIMO, resetarMissoesSeNecessario, todasMissoesConcluidas, type NomeMissao } from "./math";
import {
	DIFICULDADES,
	ROTULO_DIFICULDADE,
	ehUrlHttp,
	montarPromptNotebook,
	nomeBase,
	normalizarDificuldade,
	rotuloMateria,
	type NotaEstudo,
} from "./notas";
import type { Dificuldade, ModoDesafio, TipoSessao } from "./types";

export const VIEW_TYPE_COCKPIT = "study-rpg-cockpit";

const TIPOS_MANUAIS: readonly TipoSessao[] = ["revisao", "exercicios", "feynman", "simulado"];

const ROTULO_MODO: Readonly<Record<ModoDesafio, string>> = {
	kumon: "Kumon · 5 questões de fixação",
	feynman: "Feynman · explique com suas palavras",
	prova: "Prova · simulado rápido (4 questões)",
};

const TIPO_DO_MODO: Readonly<Record<ModoDesafio, TipoSessao>> = {
	kumon: "exercicios",
	feynman: "feynman",
	prova: "simulado",
};

type Aba = "cockpit" | "mapa";

type FaseDesafio = "carregando" | "pergunta" | "feynman-resposta" | "feynman-avaliando" | "resultado" | "erro";

interface EstadoDesafio {
	modo: ModoDesafio;
	/** Prova de Proficiência (4 questões, registrada via `concluirProva`) — só nasce na aba Mapa. */
	proficiencia: boolean;
	/** Aba para a qual voltar ao fechar. */
	origem: Aba;
	caminho: string;
	titulo: string;
	contexto: ContextoNota;
	fase: FaseDesafio;
	/** Nome do provedor sendo consultado (spinner). */
	provedor: string | null;
	questoes: Questao[];
	indice: number;
	escolhas: Array<number | null>;
	pergunta: PerguntaFeynman | null;
	/** Resposta do estudante (mantida em memória durante todo o fluxo — nunca se perde numa falha). */
	respostaTexto: string;
	correcao: CorrecaoFeynman | null;
	mensagem: string | null;
	/** Motivo de cada provedor que falhou (HTTP + mensagem da API + URL final), para depuração. */
	detalhes: string[];
	semProvedor: boolean;
	sessao: SessaoConcluida | null;
	registrando: boolean;
	registroFalhou: boolean;
}

/* ---------------------------------- Helpers DOM --------------------------- */

type VarianteBotao = "padrao" | "cta" | "perigo";

interface OpcoesBotao {
	variante?: VarianteBotao;
	desabilitado?: boolean;
	aria?: string;
	classe?: string;
}

function criarBotao(pai: HTMLElement, texto: string, aoClicar: () => void, opcoes: OpcoesBotao = {}): HTMLButtonElement {
	const classes = ["srpg-btn"];
	if (opcoes.variante === "cta") classes.push("mod-cta");
	if (opcoes.variante === "perigo") classes.push("mod-warning");
	if (opcoes.classe) classes.push(opcoes.classe);
	const botao = pai.createEl("button", { cls: classes, text: texto });
	botao.type = "button";
	if (opcoes.aria) botao.setAttr("aria-label", opcoes.aria);
	if (opcoes.desabilitado) botao.disabled = true;
	botao.addEventListener("click", () => {
		if (!botao.disabled) aoClicar();
	});
	return botao;
}

function criarBarra(pai: HTMLElement, percentual: number, classe: string, rotulo: string): HTMLElement {
	const trilho = pai.createDiv({ cls: "srpg-barra" });
	trilho.setAttr("role", "progressbar");
	trilho.setAttr("aria-label", rotulo);
	trilho.setAttr("aria-valuemin", 0);
	trilho.setAttr("aria-valuemax", 100);
	const pct = Math.max(0, Math.min(100, Math.round(percentual)));
	trilho.setAttr("aria-valuenow", pct);
	const preenchimento = trilho.createDiv({ cls: ["srpg-barra__fill", classe] });
	preenchimento.style.setProperty("--srpg-pct", `${pct}%`);
	return trilho;
}

function criarPontos(pai: HTMLElement, nivel: number, maximo: number): void {
	const pontos = pai.createSpan({ cls: "srpg-pontos" });
	pontos.setAttr("aria-hidden", "true");
	for (let i = 0; i < maximo; i++) {
		pontos.createSpan({ cls: i < nivel ? "srpg-ponto srpg-ponto--cheio" : "srpg-ponto" });
	}
}

async function copiarTexto(texto: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(texto);
		return true;
	} catch {
		// fallback para ambientes sem Clipboard API
	}
	const area = document.createElement("textarea");
	area.value = texto;
	area.setAttribute("readonly", "");
	area.style.position = "fixed";
	area.style.opacity = "0";
	document.body.appendChild(area);
	area.select();
	let ok = false;
	try {
		ok = document.execCommand("copy");
	} catch {
		ok = false;
	}
	area.remove();
	return ok;
}

/* ----------------------------------- View --------------------------------- */

export class CockpitView extends ItemView {
	private raiz!: HTMLElement;
	private avisosEl!: HTMLElement;
	private cabecalhoEl!: HTMLElement;
	private abasEl!: HTMLElement;
	private cockpitEl!: HTMLElement;
	private mapaEl!: HTMLElement;
	private cartaoEl!: HTMLElement;
	private missoesEl!: HTMLElement;
	private filaEl!: HTMLElement;
	private aba: Aba = "cockpit";
	private tokenMapa = 0;
	private readonly gruposAbertos = new Set<string>(["bloqueado", "disponivel"]);

	private caminhoAtivo: string | null = null;
	private dificuldadeSessao: Dificuldade | null = null;
	private modoIA: ModoDesafio = "kumon";
	private desafio: EstadoDesafio | null = null;
	/** Evita toque duplo: enquanto uma operação de progressão está em curso, os botões ficam desabilitados. */
	private ocupado = false;
	private tokenCartao = 0;
	private tokenFila = 0;
	/** `true` após `onClose`: nenhum render (nem leitura de notas) acontece numa view fechada. */
	private fechada = false;
	private readonly renderAdiado: Debouncer<[], void>;
	private readonly agendarRender: () => void;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly ctx: ContextoUI,
	) {
		super(leaf);
		this.renderAdiado = debounce(
			() => {
				void this.renderTudo();
			},
			200,
			true,
		);
		this.agendarRender = () => {
			if (!this.fechada) this.renderAdiado();
		};
	}

	getViewType(): string {
		return VIEW_TYPE_COCKPIT;
	}

	getDisplayText(): string {
		return "Study RPG";
	}

	override getIcon(): string {
		return "trophy";
	}

	override async onOpen(): Promise<void> {
		this.fechada = false;
		this.contentEl.empty();
		this.contentEl.addClass("srpg-view");
		this.raiz = this.contentEl.createDiv({ cls: "srpg" });
		this.avisosEl = this.raiz.createDiv({ cls: "srpg-avisos" });
		this.cabecalhoEl = this.raiz.createDiv({ cls: "srpg-cabecalho" });
		this.abasEl = this.raiz.createDiv({ cls: "srpg-abas", attr: { role: "tablist", "aria-label": "Seções do Study RPG" } });
		this.cockpitEl = this.raiz.createDiv({ cls: "srpg-aba-corpo", attr: { role: "tabpanel" } });
		this.mapaEl = this.raiz.createDiv({ cls: "srpg-aba-corpo", attr: { role: "tabpanel" } });
		this.cartaoEl = this.cockpitEl.createDiv({ cls: "srpg-secao srpg-cartao" });
		this.missoesEl = this.cockpitEl.createDiv({ cls: "srpg-secao" });
		this.filaEl = this.cockpitEl.createDiv({ cls: "srpg-secao" });

		this.registerEvent(this.app.workspace.on("file-open", () => this.aoMudarArquivoAtivo()));
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.aoMudarArquivoAtivo()));
		this.registerEvent(this.app.metadataCache.on("changed", (arquivo) => this.aoMudarMetadados(arquivo)));
		this.registerEvent(this.app.vault.on("rename", () => this.agendarRender()));
		this.registerEvent(this.app.vault.on("delete", () => this.agendarRender()));
		this.register(this.ctx.engine.escutar(() => this.agendarRender()));

		this.caminhoAtivo = this.arquivoAtivo()?.path ?? null;
		await this.renderTudo();

		// Abertura do Cockpit: varredura de decaimento (idempotente; dentro da transactionQueue).
		void this.ctx.engine.varrerDecaimento();
	}

	override async onClose(): Promise<void> {
		this.fechada = true;
		this.renderAdiado.cancel(); // um render agendado leria todas as notas do vault depois de fechar
		if (this.desafio && (this.desafio.fase === "carregando" || this.desafio.fase === "feynman-avaliando")) {
			this.ctx.ia.cancelar();
		}
		this.desafio = null;
	}

	/* ------------------------------- Eventos -------------------------------- */

	private arquivoAtivo(): TFile | null {
		const arquivo = this.app.workspace.getActiveFile();
		return arquivo && arquivo.extension === "md" ? arquivo : null;
	}

	private aoMudarArquivoAtivo(): void {
		const caminho = this.arquivoAtivo()?.path ?? null;
		if (caminho === this.caminhoAtivo) return;
		this.caminhoAtivo = caminho;
		this.dificuldadeSessao = null;
		this.agendarRender();
	}

	private aoMudarMetadados(arquivo: TFile): void {
		if (arquivo.path === this.caminhoAtivo) {
			this.agendarRender();
			return;
		}
		const frontmatter = this.app.metadataCache.getFileCache(arquivo)?.frontmatter;
		if (frontmatter && "materia" in frontmatter) this.agendarRender();
	}

	/* -------------------------------- Render -------------------------------- */

	private async renderTudo(): Promise<void> {
		if (this.fechada) return;
		this.renderAvisos();
		this.renderCabecalho();
		this.renderAbas();
		if (this.aba === "mapa") {
			await this.renderMapa();
			return;
		}
		this.renderMissoes();
		await Promise.all([this.renderCartao(), this.renderFila()]);
	}

	/* ---------------------------------- Abas -------------------------------- */

	private renderAbas(): void {
		const el = this.abasEl;
		el.empty();
		const abas: Array<[Aba, string]> = [
			["cockpit", "Cockpit"],
			["mapa", "Mapa"],
		];
		for (const [id, rotulo] of abas) {
			const selecionada = this.aba === id;
			const botao = el.createEl("button", { cls: selecionada ? "srpg-aba srpg-aba--ativa" : "srpg-aba", text: rotulo });
			botao.type = "button";
			botao.setAttr("role", "tab");
			botao.setAttr("aria-selected", selecionada);
			botao.addEventListener("click", () => this.irParaAba(id));
		}
		this.cockpitEl.toggle(this.aba === "cockpit");
		this.mapaEl.toggle(this.aba === "mapa");
	}

	private irParaAba(aba: Aba): void {
		if (this.aba === aba) return;
		this.aba = aba;
		void this.renderTudo();
	}

	private renderAvisos(): void {
		const el = this.avisosEl;
		el.empty();
		const { engine } = this.ctx;
		if (engine.bloqueado) {
			el.createDiv({
				cls: "srpg-aviso",
				text: "⚠ Plugin desatualizado em relação ao seu data.json (ou o arquivo não pôde ser lido). Alterações estão bloqueadas — atualize o Study RPG.",
			});
		}
		const pendentes = engine.dados.transacoesPendentes.length;
		if (pendentes > 0 && !engine.bloqueado) {
			const caixa = el.createDiv({ cls: "srpg-aviso" });
			caixa.createSpan({ text: `⏳ ${pendentes} sessão(ões) pendente(s) de gravação.` });
			criarBotao(caixa, "Reconciliar agora", () => {
				void engine.reconciliar().then((ok) => {
					new Notice(ok ? "Sessões pendentes reconciliadas." : "Ainda há sessões pendentes — veja os avisos.");
					this.agendarRender();
				});
			});
		}
	}

	private renderCabecalho(): void {
		const el = this.cabecalhoEl;
		el.empty();
		const dados = this.ctx.engine.dados;
		const nivel = resumoNivel(dados.xpGeral);

		const linhaNivel = el.createDiv({ cls: "srpg-linha srpg-linha--entre" });
		linhaNivel.createSpan({ cls: "srpg-nivel", text: `Nível ${nivel.nivel}` });
		linhaNivel.createSpan({ cls: "srpg-xp", text: `${nivel.xpNoNivel}/${nivel.xpDoNivel} XP · total ${nivel.xpTotal}` });
		criarBarra(el, nivel.percentual, "srpg-barra__fill--xp", `Progresso para o nível ${nivel.nivel + 1}`);

		const linhaStatus = el.createDiv({ cls: "srpg-linha srpg-linha--quebra" });
		const hoje = this.ctx.engine.hoje();
		const emRisco = dados.ultimoEstudo !== null && dados.ultimoEstudo !== hoje;
		const streak = linhaStatus.createSpan({ cls: "srpg-chip", text: `🔥 ${textoStreak(dados.streakDias)}` });
		streak.setAttr("title", emRisco ? "Estude hoje para manter a sequência." : "Sequência de dias estudando.");
		linhaStatus.createSpan({ cls: "srpg-chip", text: `🛡️ ${dados.escudos}/${ESCUDOS_MAXIMOS}` }).setAttr("title", "Escudos: protegem o streak em dias perdidos.");

		const folga = linhaStatus.createEl("label", { cls: "srpg-folga" });
		folga.createSpan({ text: "Folga" });
		const seletor = folga.createEl("select", { cls: "srpg-select" });
		seletor.setAttr("aria-label", "Dia de folga semanal");
		seletor.createEl("option", { text: "Nenhum", value: "" });
		DIAS_SEMANA.forEach((nome, i) => seletor.createEl("option", { text: nome.slice(0, 3), value: String(i) }));
		seletor.value = dados.diaFolgaSemana === null ? "" : String(dados.diaFolgaSemana);
		seletor.addEventListener("change", () => {
			const valor = seletor.value;
			void this.ctx.engine.atualizarDados((d) => {
				d.diaFolgaSemana = valor === "" ? null : Number(valor);
			});
		});
	}

	/* ------------------------------ Missões Diárias ------------------------- */

	private renderMissoes(): void {
		const el = this.missoesEl;
		el.empty();
		const hoje = this.ctx.engine.hoje();
		const missoes = resetarMissoesSeNecessario(this.ctx.engine.dados.missoesDia, hoje);
		const estado: Array<[NomeMissao, boolean]> = [
			["resgate", missoes.resgateConcluido],
			["pratica", missoes.praticaConcluida],
			["avanco", missoes.avancoConcluido],
		];
		const feitas = estado.filter(([, ok]) => ok).length;

		const card = el.createDiv({ cls: "srpg-card" });
		const topo = card.createDiv({ cls: "srpg-linha srpg-linha--entre" });
		topo.createEl("h3", { cls: "srpg-titulo", text: "Missões Diárias" });
		topo.createSpan({ cls: "srpg-chip", text: `${feitas}/3` });

		const lista = card.createEl("ul", { cls: "srpg-missoes" });
		for (const [nome, ok] of estado) {
			const item = lista.createEl("li", { cls: ok ? "srpg-missao srpg-missao--ok" : "srpg-missao" });
			item.createSpan({ cls: "srpg-missao__icone", text: ok ? "✅" : "⬜" });
			const texto = item.createDiv({ cls: "srpg-missao__texto" });
			texto.createDiv({ cls: "srpg-missao__nome", text: ROTULO_MISSAO[nome] });
			texto.createDiv({ cls: "srpg-dica", text: DESCRICAO_MISSAO[nome] });
		}

		if (missoes.bonusReclamado) {
			card.createDiv({ cls: "srpg-bonus srpg-bonus--ok", text: "🎁 Bônus de hoje resgatado (+50 XP)." });
		} else if (todasMissoesConcluidas(missoes)) {
			const caixa = card.createDiv({ cls: "srpg-bonus" });
			caixa.createSpan({ text: "🎁 As 3 missões foram concluídas!" });
			criarBotao(
				caixa,
				"Resgatar +50 XP",
				() => {
					void this.resgatarBonus();
				},
				{ variante: "cta", desabilitado: this.ocupado },
			);
		} else {
			card.createDiv({ cls: "srpg-dica", text: "Conclua as 3 para liberar +50 XP (soma apenas no XP geral)." });
		}
	}

	private async resgatarBonus(): Promise<void> {
		if (this.ocupado) return;
		this.ocupado = true;
		this.renderMissoes();
		try {
			const r = await this.ctx.engine.resgatarBonusMissoes();
			if (r.ok) new Notice(`🎁 +${r.xp} XP — bônus das Missões Diárias!`, 6000);
		} finally {
			this.ocupado = false;
			await this.renderTudo();
		}
	}

	/* ----------------------------- Fila de Revisão -------------------------- */

	private async renderFila(): Promise<void> {
		const token = ++this.tokenFila;
		let fila: NotaEstudo[] = [];
		try {
			fila = await this.ctx.engine.montarFilaRevisao(8);
		} catch (erro) {
			console.error("Study RPG: falha ao montar a fila de revisão", erro);
		}
		if (token !== this.tokenFila) return;

		const el = this.filaEl;
		el.empty();
		const card = el.createDiv({ cls: "srpg-card" });
		card.createEl("h3", { cls: "srpg-titulo", text: "Fila de Revisão" });
		if (fila.length === 0) {
			card.createDiv({
				cls: "srpg-dica",
				text: "Nenhuma nota cadastrada ainda. Abra uma nota e use “Cadastrar Nota no Study RPG” (ou crie uma regra de pasta nas configurações).",
			});
			return;
		}
		card.createDiv({ cls: "srpg-dica", text: "Notas com menor HP primeiro. Toque para abrir." });
		const lista = card.createEl("ul", { cls: "srpg-fila" });
		for (const nota of fila) {
			const item = lista.createEl("li", { cls: "srpg-fila__item" });
			const botao = item.createEl("button", { cls: "srpg-linha-clicavel" });
			botao.type = "button";
			botao.setAttr("aria-label", `Abrir ${nota.titulo}, HP ${nota.hp}%`);
			const nome = botao.createDiv({ cls: "srpg-fila__nome" });
			nome.createSpan({ cls: "srpg-fila__titulo", text: nota.topico ?? nota.titulo });
			nome.createSpan({ cls: "srpg-chip srpg-chip--pequeno", text: rotuloMateria(nota.materia ?? "") });
			const meta = botao.createDiv({ cls: "srpg-fila__meta" });
			criarBarra(meta, nota.hp, `srpg-barra__fill--${faixaHp(nota.hp)}`, `HP de ${nota.titulo}`);
			meta.createSpan({ cls: "srpg-fila__hp", text: `HP ${nota.hp}% · nível ${nota.nivelDominio}` });
			botao.addEventListener("click", () => void this.abrirNota(nota.path));
		}
	}

	private async abrirNota(caminho: string): Promise<void> {
		const arquivo = this.app.vault.getAbstractFileByPath(caminho);
		if (!(arquivo instanceof TFile)) {
			new Notice("Study RPG: a nota não foi encontrada.");
			return;
		}
		const aberta = this.app.workspace.getLeavesOfType("markdown").find((folha) => {
			return folha.view instanceof MarkdownView && folha.view.file?.path === caminho;
		});
		const folha = aberta ?? this.app.workspace.getLeaf("tab");
		await folha.openFile(arquivo);
		await this.app.workspace.revealLeaf(folha);
	}

	/* ------------------------------ Aba Mapa (§4.4) ------------------------- */

	private async renderMapa(): Promise<void> {
		const token = ++this.tokenMapa;
		let mapa: Mapa | null = null;
		try {
			mapa = await this.ctx.engine.calcularMapa();
		} catch (erro) {
			console.error("Study RPG: falha ao montar o mapa", erro);
		}
		if (token !== this.tokenMapa) return; // render obsoleto

		const el = this.mapaEl;
		el.empty();
		const barra = el.createDiv({ cls: "srpg-linha srpg-linha--quebra srpg-linha--entre" });
		barra.createEl("h3", { cls: "srpg-titulo", text: "Mapa de pré-requisitos" });
		criarBotao(barra, "Gerar trilha por lista", () => this.ctx.abrirTrilha(), {
			variante: "cta",
			desabilitado: this.ctx.engine.bloqueado,
		});

		if (mapa === null) {
			el.createDiv({ cls: "srpg-aviso", text: "Não foi possível montar o mapa agora. Tente novamente em instantes." });
			return;
		}
		if (mapa.total === 0) {
			el.createDiv({
				cls: "srpg-card srpg-card--vazio srpg-dica",
				text: "Nenhum tópico cadastrado. Use “Gerar trilha por lista” para criar uma sequência de notas encadeadas, ou cadastre suas notas pelo Cockpit.",
			});
			return;
		}

		const temIA = this.ctx.ia.temProvedorUtilizavel();
		if (!temIA) {
			const aviso = el.createDiv({ cls: "srpg-aviso srpg-aviso--leve" });
			aviso.createSpan({ text: "A Prova de Proficiência precisa de uma IA ativa." });
			criarBotao(aviso, "Configurar IA", () => this.ctx.abrirConfiguracoes(), { classe: "srpg-btn--pequeno" });
		}

		this.pintarGrupoMapa(el, "bloqueado", "🔒 Bloqueado", "Algum pré-requisito está abaixo do nível 2.", mapa.bloqueados, true, temIA);
		this.pintarGrupoMapa(el, "disponivel", "📖 Disponível", "Pré-requisitos em dia — pode estudar.", mapa.disponiveis, true, temIA);
		this.pintarGrupoMapa(el, "dominado", "✅ Dominado", "Nível 2 ou mais.", mapa.dominados, false, temIA);
	}

	private pintarGrupoMapa(
		pai: HTMLElement,
		chave: string,
		titulo: string,
		dica: string,
		itens: ItemMapa[],
		permiteProva: boolean,
		temIA: boolean,
	): void {
		const grupo = pai.createEl("details", { cls: `srpg-grupo srpg-grupo--${chave}` });
		if (this.gruposAbertos.has(chave)) grupo.setAttr("open", "");
		grupo.addEventListener("toggle", () => {
			if (grupo.open) this.gruposAbertos.add(chave);
			else this.gruposAbertos.delete(chave);
		});
		const resumo = grupo.createEl("summary", { cls: "srpg-grupo__resumo" });
		resumo.createSpan({ cls: "srpg-grupo__titulo", text: titulo });
		resumo.createSpan({ cls: "srpg-chip", text: String(itens.length) });
		if (itens.length === 0) {
			grupo.createDiv({ cls: "srpg-dica", text: "Nenhum tópico aqui." });
			return;
		}
		grupo.createDiv({ cls: "srpg-dica", text: dica });
		const lista = grupo.createEl("ul", { cls: "srpg-mapa" });
		for (const item of itens) this.pintarItemMapa(lista, item, permiteProva, temIA);
	}

	private pintarItemMapa(lista: HTMLElement, item: ItemMapa, permiteProva: boolean, temIA: boolean): void {
		const { nota } = item;
		const li = lista.createEl("li", { cls: "srpg-mapa__item" });

		const abrir = li.createEl("button", { cls: "srpg-linha-clicavel" });
		abrir.type = "button";
		abrir.setAttr("aria-label", `Abrir ${nota.titulo}`);
		const nome = abrir.createDiv({ cls: "srpg-fila__nome" });
		nome.createSpan({ cls: "srpg-fila__titulo", text: nota.topico ?? nota.titulo });
		nome.createSpan({ cls: "srpg-chip srpg-chip--pequeno", text: rotuloMateria(nota.materia ?? "") });
		const meta = abrir.createDiv({ cls: "srpg-linha srpg-linha--quebra" });
		meta.createSpan({ cls: "srpg-rotulo", text: `Domínio ${nota.nivelDominio}/${NIVEL_DOMINIO_MAXIMO}` });
		criarPontos(meta, nota.nivelDominio, NIVEL_DOMINIO_MAXIMO);
		meta.createSpan({ cls: `srpg-hp srpg-hp--${faixaHp(nota.hp)}`, text: `HP ${nota.hp}%` });
		abrir.addEventListener("click", () => void this.abrirNota(nota.path));

		if (item.prerequisitos.length > 0) {
			const ul = li.createEl("ul", { cls: "srpg-prereqs" });
			for (const pre of item.prerequisitos) this.pintarPrerequisito(ul, item, pre);
		}

		if (permiteProva) {
			criarBotao(li, "Prova de Proficiência", () => void this.iniciarProva(nota), {
				classe: "srpg-btn--bloco",
				desabilitado: !temIA || this.ocupado || this.ctx.ia.inFlight || this.ctx.engine.bloqueado,
				aria: `Fazer a Prova de Proficiência de ${nota.topico ?? nota.titulo}`,
			});
		}
	}

	private pintarPrerequisito(ul: HTMLElement, item: ItemMapa, pre: PrerequisitoMapa): void {
		const classe = pre.estado === "ausente" ? "srpg-prereq srpg-prereq--ausente" : pre.pendente ? "srpg-prereq srpg-prereq--pendente" : "srpg-prereq";
		const li = ul.createEl("li", { cls: classe });
		li.createSpan({ cls: "srpg-prereq__nome", text: `↳ ${pre.titulo}` });
		if (pre.estado === "ausente") {
			// Arquivo movido ou apagado: conta como nível 0 e pode ser removido da lista.
			li.createSpan({ cls: "srpg-chip srpg-chip--aviso", text: "⚠ Ausente" });
			criarBotao(li, "Remover pré-requisito", () => void this.removerPrerequisito(item.nota.path, pre.caminho), {
				classe: "srpg-btn--pequeno",
				variante: "perigo",
				desabilitado: this.ocupado || this.ctx.engine.bloqueado,
			});
		} else if (pre.estado === "ilegivel") {
			li.createSpan({ cls: "srpg-chip srpg-chip--aviso", text: "⚠ Não foi possível ler" });
		} else {
			li.createSpan({ cls: "srpg-chip", text: `nível ${pre.nivelDominio}` });
		}
	}

	private async removerPrerequisito(notePath: string, caminho: string): Promise<void> {
		if (this.ocupado) return;
		this.ocupado = true;
		try {
			const r = await this.ctx.engine.removerPrerequisito(notePath, caminho);
			new Notice(r.ok ? "Pré-requisito removido." : r.mensagem);
		} finally {
			this.ocupado = false;
			await this.renderTudo();
		}
	}

	/** Prova de Proficiência (4 questões sobre a nota alvo). O motor bloqueia notas com menos de 200 caracteres úteis. */
	private async iniciarProva(nota: NotaEstudo): Promise<void> {
		if (this.desafio || this.ctx.ia.inFlight || this.ocupado) return;
		const conteudo = await this.ctx.engine.lerConteudoParaProva(nota.path);
		if (!conteudo.ok) return; // o motor já exibiu o Notice ("Adicione conteúdo à nota antes de desafiá-la")
		const titulo = nota.topico ?? nota.titulo;
		const desafio: EstadoDesafio = {
			modo: "prova",
			proficiencia: true,
			origem: "mapa",
			caminho: nota.path,
			titulo,
			contexto: { titulo, materia: nota.materia, conteudo: conteudo.conteudo },
			fase: "carregando",
			provedor: null,
			questoes: [],
			indice: 0,
			escolhas: [],
			pergunta: null,
			respostaTexto: "",
			correcao: null,
			mensagem: null,
			detalhes: [],
			semProvedor: false,
			sessao: null,
			registrando: false,
			registroFalhou: false,
		};
		this.desafio = desafio;
		this.aba = "cockpit"; // o painel do desafio vive no Cockpit; ao fechar, volta ao Mapa
		await this.renderTudo();
		await this.buscarQuestoes(desafio);
	}

	/* ------------------------------ Cartão da nota -------------------------- */

	private async renderCartao(): Promise<void> {
		const token = ++this.tokenCartao;
		const el = this.cartaoEl;

		if (this.desafio) {
			// Não recria a UI enquanto o estudante digita a explicação do Feynman.
			if (this.desafio.fase === "feynman-resposta" && el.contains(document.activeElement)) return;
			this.pintarDesafio();
			return;
		}

		const caminho = this.caminhoAtivo;
		if (!caminho) {
			el.empty();
			el.createDiv({
				cls: "srpg-dica srpg-vazio",
				text: "Nenhuma nota aberta. Abra uma nota para estudar com o Study RPG; enquanto isso, acompanhe suas missões e a fila de revisão.",
			});
			return;
		}

		let nota: NotaEstudo | null = null;
		let erroLeitura: string | null = null;
		try {
			nota = await this.ctx.engine.lerNota(caminho);
		} catch (erro) {
			erroLeitura = erro instanceof Error ? erro.message : String(erro);
		}
		if (token !== this.tokenCartao) return; // render obsoleto

		el.empty();
		if (erroLeitura !== null) {
			el.createDiv({ cls: "srpg-aviso", text: `Não foi possível ler os metadados da nota: ${erroLeitura}` });
			return;
		}
		if (nota === null) {
			el.createDiv({ cls: "srpg-dica srpg-vazio", text: "A nota ativa não foi encontrada no vault." });
			return;
		}
		if (nota.materia === null) {
			this.pintarCadastroPendente(el, caminho);
			return;
		}
		this.pintarNotaAtiva(el, nota);
	}

	private pintarCadastroPendente(el: HTMLElement, caminho: string): void {
		const card = el.createDiv({ cls: "srpg-card srpg-card--vazio" });
		card.createEl("h3", { cls: "srpg-titulo", text: nomeBase(caminho) });
		card.createEl("p", {
			cls: "srpg-dica",
			text: "Esta nota ainda não tem matéria. Cadastre-a para ganhar XP e acompanhar o seu domínio — sem escrever YAML.",
		});
		criarBotao(card, "Cadastrar Nota no Study RPG", () => this.ctx.abrirCadastro(caminho), { variante: "cta", classe: "srpg-btn--bloco" });
	}

	private pintarNotaAtiva(el: HTMLElement, nota: NotaEstudo): void {
		const card = el.createDiv({ cls: "srpg-card" });
		// A prévia de XP considera a dificuldade escolhida para ESTA sessão (sessão > frontmatter > pasta > "media").
		const notaDaSessao: NotaEstudo = { ...nota, dificuldade: this.dificuldadeSessao ?? nota.dificuldade };

		const topo = card.createDiv({ cls: "srpg-linha srpg-linha--quebra srpg-linha--entre" });
		topo.createEl("h3", { cls: "srpg-titulo srpg-titulo--nota", text: nota.topico ?? nota.titulo });
		const materia = topo.createSpan({ cls: "srpg-chip srpg-chip--materia", text: rotuloMateria(nota.materia ?? "") });
		if (nota.origemMateria === "pasta") materia.setAttr("title", "Matéria definida pela regra da pasta.");
		criarBotao(topo, "Editar", () => this.ctx.abrirCadastro(nota.path), { classe: "srpg-btn--pequeno", aria: "Editar cadastro da nota" });

		const dominio = card.createDiv({ cls: "srpg-linha" });
		dominio.createSpan({ cls: "srpg-rotulo", text: `Domínio ${nota.nivelDominio}/${NIVEL_DOMINIO_MAXIMO}` });
		criarPontos(dominio, nota.nivelDominio, NIVEL_DOMINIO_MAXIMO);

		const linhaHp = card.createDiv({ cls: "srpg-linha srpg-linha--entre" });
		linhaHp.createSpan({ cls: "srpg-rotulo", text: "HP da nota" });
		linhaHp.createSpan({ cls: `srpg-hp srpg-hp--${faixaHp(nota.hp)}`, text: `${nota.hp}%` });
		criarBarra(card, nota.hp, `srpg-barra__fill--${faixaHp(nota.hp)}`, `HP de ${nota.titulo}`);

		for (const aviso of nota.avisos) card.createDiv({ cls: "srpg-aviso srpg-aviso--leve", text: `⚠ ${aviso}` });

		// Dificuldade da sessão (sessão > frontmatter > pasta > "media").
		const linhaDif = card.createEl("label", { cls: "srpg-linha srpg-linha--entre" });
		linhaDif.createSpan({ cls: "srpg-rotulo", text: "Dificuldade desta sessão" });
		const seletorDif = linhaDif.createEl("select", { cls: "srpg-select" });
		seletorDif.createEl("option", { text: `Da nota (${ROTULO_DIFICULDADE[nota.dificuldade]})`, value: "" });
		for (const nivel of DIFICULDADES) seletorDif.createEl("option", { text: ROTULO_DIFICULDADE[nivel], value: nivel });
		seletorDif.value = this.dificuldadeSessao ?? "";
		seletorDif.addEventListener("change", () => {
			this.dificuldadeSessao = normalizarDificuldade(seletorDif.value);
			void this.renderCartao();
		});

		// Botões de sessão manual (100% funcionais offline).
		card.createEl("h4", { cls: "srpg-subtitulo", text: "Concluir sessão" });
		const grade = card.createDiv({ cls: "srpg-grade srpg-grade--sessoes" });
		for (const tipo of TIPOS_MANUAIS) {
			const previa = this.ctx.engine.preverSessao(notaDaSessao, tipo);
			const xp = previa ? `+${previa.xpGanho} XP` : "";
			const botao = criarBotao(grade, "", () => void this.concluirManual(nota.path, tipo), {
				desabilitado: this.ocupado || this.ctx.engine.bloqueado,
				classe: "srpg-btn--sessao",
				aria: `Concluir sessão de ${ROTULO_TIPO_SESSAO[tipo]} ${xp}`,
			});
			botao.createSpan({ cls: "srpg-btn__titulo", text: ROTULO_TIPO_SESSAO[tipo] });
			botao.createSpan({ cls: "srpg-btn__xp", text: xp });
		}

		// Desafio com IA.
		card.createEl("h4", { cls: "srpg-subtitulo", text: "Desafio com IA" });
		if (!this.ctx.ia.temProvedorUtilizavel()) {
			card.createEl("p", {
				cls: "srpg-dica",
				text: "Nenhuma IA ativa. Os botões de sessão acima continuam funcionando offline.",
			});
			criarBotao(card, "Configurar IA", () => this.ctx.abrirConfiguracoes(), { classe: "srpg-btn--bloco" });
		} else {
			const linhaModo = card.createEl("label", { cls: "srpg-linha srpg-linha--entre" });
			linhaModo.createSpan({ cls: "srpg-rotulo", text: "Modo" });
			const seletorModo = linhaModo.createEl("select", { cls: "srpg-select" });
			(Object.keys(ROTULO_MODO) as ModoDesafio[]).forEach((modo) => seletorModo.createEl("option", { text: ROTULO_MODO[modo], value: modo }));
			seletorModo.value = this.modoIA;
			seletorModo.addEventListener("change", () => {
				this.modoIA = seletorModo.value as ModoDesafio;
			});
			criarBotao(card, "Iniciar desafio", () => void this.iniciarDesafio(this.modoIA, nota), {
				variante: "cta",
				classe: "srpg-btn--bloco",
				desabilitado: this.ocupado || this.ctx.ia.inFlight || this.ctx.engine.bloqueado,
			});
		}

		// Ponte NotebookLM.
		if (nota.notebookUrl !== null) {
			card.createEl("h4", { cls: "srpg-subtitulo", text: "NotebookLM" });
			if (ehUrlHttp(nota.notebookUrl)) {
				const linha = card.createDiv({ cls: "srpg-grade" });
				const url = nota.notebookUrl;
				criarBotao(linha, "Abrir Caderno", () => void this.abrirCaderno(url));
				criarBotao(linha, "Copiar Prompt da Nota", () => void this.copiarPrompt(nota));
			} else {
				card.createDiv({ cls: "srpg-aviso srpg-aviso--leve", text: "⚠ O link do NotebookLM precisa começar com http:// ou https://. Edite o cadastro da nota." });
			}
		}
	}

	/* ------------------------------ Sessão manual --------------------------- */

	private async concluirManual(caminho: string, tipo: TipoSessao): Promise<void> {
		if (this.ocupado) return;
		this.ocupado = true;
		void this.renderCartao();
		try {
			const r = await this.ctx.engine.concluirSessao({ notePath: caminho, tipoSessao: tipo, dificuldade: this.dificuldadeSessao });
			if (r.ok) new Notice(mensagemSessao(r), 6000);
		} finally {
			this.ocupado = false;
			await this.renderTudo();
		}
	}

	/* ------------------------------ NotebookLM ------------------------------ */

	private async lerConteudo(caminho: string): Promise<string> {
		try {
			return removerFrontMatter(await this.ctx.engine.storage.readFile(caminho));
		} catch (erro) {
			console.error("Study RPG: não foi possível ler o conteúdo da nota", erro);
			return "";
		}
	}

	private async abrirCaderno(url: string): Promise<void> {
		// Persiste o estado ANTES de sair do app para a URL externa (o Android pode encerrar o processo).
		try {
			await this.ctx.engine.persistir();
		} catch (erro) {
			console.error("Study RPG: falha ao persistir antes de abrir o caderno", erro);
		}
		window.open(url, "_blank");
	}

	private async copiarPrompt(nota: NotaEstudo): Promise<void> {
		const conteudo = await this.lerConteudo(nota.path);
		const prompt = montarPromptNotebook(nota.topico ?? nota.titulo, nota.materia, conteudo);
		const ok = await copiarTexto(prompt);
		new Notice(ok ? "Prompt da nota copiado. Cole no NotebookLM." : "Não foi possível copiar automaticamente.");
	}

	/* --------------------------- Desafios com IA (§4.3) --------------------- */

	private async iniciarDesafio(modo: ModoDesafio, nota: NotaEstudo): Promise<void> {
		if (this.desafio || this.ctx.ia.inFlight || this.ocupado) return;
		const conteudo = await this.lerConteudo(nota.path);
		const titulo = nota.topico ?? nota.titulo;
		const desafio: EstadoDesafio = {
			modo,
			proficiencia: false,
			origem: "cockpit",
			caminho: nota.path,
			titulo,
			contexto: { titulo, materia: nota.materia, conteudo },
			fase: "carregando",
			provedor: null,
			questoes: [],
			indice: 0,
			escolhas: [],
			pergunta: null,
			respostaTexto: "",
			correcao: null,
			mensagem: null,
			detalhes: [],
			semProvedor: false,
			sessao: null,
			registrando: false,
			registroFalhou: false,
		};
		this.desafio = desafio;
		this.pintarDesafio();
		if (modo === "feynman") await this.buscarPerguntaFeynman(desafio);
		else await this.buscarQuestoes(desafio);
	}

	private aoProgresso(desafio: EstadoDesafio): (nomeProvedor: string) => void {
		return (nome) => {
			if (this.desafio !== desafio) return;
			desafio.provedor = nome;
			this.pintarDesafio();
		};
	}

	private async buscarQuestoes(desafio: EstadoDesafio): Promise<void> {
		desafio.fase = "carregando";
		desafio.mensagem = null;
		desafio.detalhes = [];
		desafio.provedor = null;
		this.pintarDesafio();
		const r = await this.ctx.ia.gerarQuestoes(desafio.modo === "kumon" ? "kumon" : "prova", desafio.contexto, this.aoProgresso(desafio));
		if (this.desafio !== desafio) return;
		if (r.ok) {
			desafio.questoes = r.dados.questoes;
			desafio.escolhas = r.dados.questoes.map(() => null);
			desafio.indice = 0;
			desafio.fase = "pergunta";
		} else if (r.motivo === "cancelado") {
			this.aba = desafio.origem;
			this.desafio = null;
			new Notice("Desafio cancelado.");
			await this.renderTudo();
			return;
		} else {
			desafio.fase = "erro";
			desafio.mensagem = r.mensagem;
			desafio.detalhes = r.detalhes;
			desafio.semProvedor = r.motivo === "sem-provedor";
		}
		await this.renderCartao();
	}

	private async buscarPerguntaFeynman(desafio: EstadoDesafio): Promise<void> {
		desafio.fase = "carregando";
		desafio.mensagem = null;
		desafio.detalhes = [];
		desafio.provedor = null;
		this.pintarDesafio();
		// Etapa 1: só gera a pergunta — NÃO gera sessionId nem XP.
		const r = await this.ctx.ia.gerarPerguntaFeynman(desafio.contexto, this.aoProgresso(desafio));
		if (this.desafio !== desafio) return;
		if (r.ok) {
			desafio.pergunta = r.dados;
			desafio.fase = "feynman-resposta";
		} else if (r.motivo === "cancelado") {
			this.desafio = null;
			new Notice("Desafio cancelado.");
		} else {
			desafio.fase = "erro";
			desafio.mensagem = r.mensagem;
			desafio.detalhes = r.detalhes;
			desafio.semProvedor = r.motivo === "sem-provedor";
		}
		await this.renderCartao();
	}

	private escolherAlternativa(escolha: number): void {
		const desafio = this.desafio;
		if (!desafio || desafio.fase !== "pergunta" || desafio.escolhas[desafio.indice] !== null) return;
		desafio.escolhas[desafio.indice] = escolha;
		this.pintarDesafio();
		if (desafio.indice === desafio.questoes.length - 1) void this.registrarSessaoDoDesafio(desafio);
	}

	private proximaQuestao(): void {
		const desafio = this.desafio;
		if (!desafio || desafio.indice >= desafio.questoes.length - 1) return;
		desafio.indice++;
		this.pintarDesafio();
	}

	private async enviarFeynman(): Promise<void> {
		const desafio = this.desafio;
		if (!desafio || !desafio.pergunta || desafio.fase !== "feynman-resposta") return;
		if (desafio.respostaTexto.trim().length < 10) {
			new Notice("Escreva sua explicação antes de enviar.");
			return;
		}
		desafio.fase = "feynman-avaliando";
		desafio.mensagem = null;
		desafio.detalhes = [];
		desafio.provedor = null;
		this.pintarDesafio();
		const r = await this.ctx.ia.avaliarFeynman(
			desafio.contexto,
			desafio.pergunta.pergunta,
			desafio.pergunta.criterios_esperados,
			desafio.respostaTexto,
			this.aoProgresso(desafio),
		);
		if (this.desafio !== desafio) return;
		if (r.ok) {
			desafio.correcao = r.dados;
			desafio.fase = "resultado";
			this.pintarDesafio();
			// A sessão (sessionId, XP e domínio) só é registrada quando a etapa 2 retorna com sucesso.
			await this.registrarSessaoDoDesafio(desafio);
			return;
		}
		// Falha ou cancelamento: volta ao campo com o TEXTO PRESERVADO para nova tentativa.
		desafio.fase = "feynman-resposta";
		desafio.mensagem = r.motivo === "cancelado" ? null : r.mensagem;
		desafio.detalhes = r.motivo === "cancelado" ? [] : r.detalhes;
		this.pintarDesafio();
	}

	private async registrarSessaoDoDesafio(desafio: EstadoDesafio): Promise<void> {
		if (desafio.registrando || desafio.sessao) return;
		desafio.registrando = true;
		desafio.registroFalhou = false;
		desafio.mensagem = null;
		if (this.desafio === desafio) this.pintarDesafio();
		const r = desafio.proficiencia
			? await this.ctx.engine.concluirProva({
					notePath: desafio.caminho,
					acertos: desafio.escolhas.filter((escolha, i) => escolha === desafio.questoes[i].gabarito).length,
					total: desafio.questoes.length,
				})
			: await this.ctx.engine.concluirSessao({
					notePath: desafio.caminho,
					tipoSessao: TIPO_DO_MODO[desafio.modo],
					dificuldade: this.dificuldadeSessao,
				});
		desafio.registrando = false;
		if (r.ok) {
			new Notice(mensagemSessao(r), 6000);
			desafio.sessao = r;
		} else {
			desafio.registroFalhou = true;
			desafio.mensagem = r.mensagem;
		}
		if (this.desafio === desafio) this.pintarDesafio();
		this.agendarRender();
	}

	private cancelarRequisicao(): void {
		this.ctx.ia.cancelar();
	}

	private fecharDesafio(): void {
		if (this.ctx.ia.inFlight) this.ctx.ia.cancelar();
		if (this.desafio) this.aba = this.desafio.origem;
		this.desafio = null;
		void this.renderTudo();
	}

	/* ---------------------------- Pintura do desafio ------------------------ */

	/** Redesenha o cartão no estado de desafio (síncrono; invalida renders assíncronos pendentes). */
	private pintarDesafio(): void {
		const desafio = this.desafio;
		this.tokenCartao++;
		const el = this.cartaoEl;
		el.empty();
		if (!desafio) return;

		const card = el.createDiv({ cls: "srpg-card srpg-desafio" });
		const topo = card.createDiv({ cls: "srpg-linha srpg-linha--entre" });
		const rotuloModo = desafio.proficiencia ? "Prova de Proficiência" : ROTULO_MODO[desafio.modo].split(" · ")[0];
		topo.createEl("h3", { cls: "srpg-titulo", text: `${rotuloModo} · ${desafio.titulo}` });
		criarBotao(topo, "Fechar", () => this.fecharDesafio(), { classe: "srpg-btn--pequeno", aria: "Fechar desafio" });

		switch (desafio.fase) {
			case "carregando":
			case "feynman-avaliando":
				this.pintarSpinner(card, desafio);
				break;
			case "erro":
				this.pintarErro(card, desafio);
				break;
			case "pergunta":
				this.pintarQuestao(card, desafio);
				break;
			case "feynman-resposta":
				this.pintarFeynmanResposta(card, desafio);
				break;
			case "resultado":
				this.pintarFeynmanResultado(card, desafio);
				break;
		}
	}

	private pintarSpinner(card: HTMLElement, desafio: EstadoDesafio): void {
		const caixa = card.createDiv({ cls: "srpg-spinner-caixa", attr: { role: "status", "aria-live": "polite" } });
		caixa.createDiv({ cls: "srpg-spinner" });
		const rotulo = desafio.fase === "feynman-avaliando" ? "Avaliando sua explicação" : "Gerando o desafio";
		caixa.createDiv({
			cls: "srpg-spinner-texto",
			text: desafio.provedor ? `${rotulo} · consultando ${desafio.provedor}…` : `${rotulo}…`,
		});
		criarBotao(card, "Cancelar", () => this.cancelarRequisicao(), { classe: "srpg-btn--bloco" });
	}

	/** Lista "Provedor: HTTP 404 — … Resposta da API: … URL: …" de cada hop que falhou (depuração no próprio app). */
	private pintarDetalhesIA(card: HTMLElement, detalhes: readonly string[]): void {
		if (detalhes.length === 0) return;
		const caixa = card.createEl("details", { cls: "srpg-detalhes-ia" });
		caixa.setAttr("open", "");
		caixa.createEl("summary", { cls: "srpg-detalhes-ia__resumo", text: "O que cada provedor respondeu" });
		const lista = caixa.createEl("ul", { cls: "srpg-lista" });
		for (const detalhe of detalhes) lista.createEl("li", { text: detalhe });
	}

	private pintarErro(card: HTMLElement, desafio: EstadoDesafio): void {
		card.createDiv({ cls: "srpg-aviso", text: desafio.mensagem ?? "Não foi possível gerar o desafio." });
		this.pintarDetalhesIA(card, desafio.detalhes);
		const acoes = card.createDiv({ cls: "srpg-grade" });
		if (desafio.semProvedor) {
			criarBotao(acoes, "Configurar IA", () => this.ctx.abrirConfiguracoes(), { variante: "cta" });
		} else {
			criarBotao(
				acoes,
				"Tentar novamente",
				() => void (desafio.modo === "feynman" ? this.buscarPerguntaFeynman(desafio) : this.buscarQuestoes(desafio)),
				{ variante: "cta" },
			);
		}
		criarBotao(acoes, "Voltar", () => this.fecharDesafio());
	}

	private pintarQuestao(card: HTMLElement, desafio: EstadoDesafio): void {
		const total = desafio.questoes.length;
		const questao = desafio.questoes[desafio.indice];
		const escolha = desafio.escolhas[desafio.indice];
		const respondida = escolha !== null;

		card.createDiv({ cls: "srpg-dica", text: `Questão ${desafio.indice + 1} de ${total}` });
		criarBarra(card, ((desafio.indice + (respondida ? 1 : 0)) / total) * 100, "srpg-barra__fill--xp", "Progresso do desafio");
		card.createEl("p", { cls: "srpg-pergunta", text: questao.pergunta });

		const opcoes = card.createDiv({ cls: "srpg-opcoes", attr: { role: "group", "aria-label": "Alternativas" } });
		questao.alternativas.forEach((texto, i) => {
			const classes = ["srpg-opcao"];
			if (respondida && i === questao.gabarito) classes.push("srpg-opcao--certa");
			else if (respondida && i === escolha) classes.push("srpg-opcao--errada");
			const botao = opcoes.createEl("button", { cls: classes });
			botao.type = "button";
			botao.disabled = respondida;
			botao.createSpan({ cls: "srpg-opcao__letra", text: String.fromCharCode(65 + i) });
			botao.createSpan({ cls: "srpg-opcao__texto", text: texto });
			botao.addEventListener("click", () => this.escolherAlternativa(i));
		});

		if (!respondida) return;

		const acertou = escolha === questao.gabarito;
		const feedback = card.createDiv({ cls: acertou ? "srpg-feedback srpg-feedback--certa" : "srpg-feedback srpg-feedback--errada" });
		feedback.createEl("strong", { text: acertou ? "✅ Correto!" : `❌ Incorreto — a resposta certa é ${String.fromCharCode(65 + questao.gabarito)}.` });
		feedback.createEl("p", { text: questao.justificativa });

		if (desafio.indice < total - 1) {
			criarBotao(card, "Próxima questão", () => this.proximaQuestao(), { variante: "cta", classe: "srpg-btn--bloco" });
			return;
		}

		// Última questão: resultado final e registro da sessão.
		const acertos = desafio.escolhas.filter((e, i) => e === desafio.questoes[i].gabarito).length;
		card.createEl("h4", { cls: "srpg-subtitulo", text: `Resultado: ${acertos}/${total} acertos` });
		if (desafio.proficiencia) {
			const aprovado = acertos / total >= 0.75;
			card.createDiv({
				cls: aprovado ? "srpg-bonus srpg-bonus--ok" : "srpg-aviso",
				text: aprovado
					? "✅ Aprovado! O tópico e os pré-requisitos diretos pendentes foram promovidos."
					: "❌ Reprovado (mínimo de 75%). O tópico continua bloqueado — estude os pré-requisitos e tente de novo quando quiser.",
			});
		}
		this.pintarRegistro(card, desafio);
	}

	private pintarFeynmanResposta(card: HTMLElement, desafio: EstadoDesafio): void {
		card.createEl("p", { cls: "srpg-pergunta", text: desafio.pergunta?.pergunta ?? "" });
		card.createDiv({ cls: "srpg-dica", text: "Explique com suas próprias palavras, como se ensinasse a um colega." });
		const area = card.createEl("textarea", { cls: "srpg-textarea" });
		area.setAttr("rows", 8);
		area.setAttr("placeholder", "Escreva sua explicação aqui…");
		area.setAttr("aria-label", "Sua explicação");
		area.value = desafio.respostaTexto; // preservado em memória: nunca se perde numa falha
		area.addEventListener("input", () => {
			desafio.respostaTexto = area.value;
		});
		if (desafio.mensagem) {
			card.createDiv({ cls: "srpg-aviso", text: `${desafio.mensagem} Seu texto foi preservado — tente novamente.` });
			this.pintarDetalhesIA(card, desafio.detalhes);
		}
		const acoes = card.createDiv({ cls: "srpg-grade" });
		criarBotao(acoes, desafio.mensagem ? "Tentar novamente" : "Enviar resposta", () => void this.enviarFeynman(), { variante: "cta" });
		criarBotao(acoes, "Desistir", () => this.fecharDesafio());
	}

	private pintarFeynmanResultado(card: HTMLElement, desafio: EstadoDesafio): void {
		const correcao = desafio.correcao;
		if (correcao) {
			card.createEl("h4", { cls: "srpg-subtitulo", text: `Nota: ${formatarNota(correcao.nota)}/10` });
			if (correcao.acertos.length > 0) {
				card.createEl("strong", { text: "O que você explicou bem" });
				const lista = card.createEl("ul", { cls: "srpg-lista" });
				correcao.acertos.forEach((item) => lista.createEl("li", { text: item }));
			}
			if (correcao.lacunas.length > 0) {
				card.createEl("strong", { text: "Lacunas" });
				const lista = card.createEl("ul", { cls: "srpg-lista" });
				correcao.lacunas.forEach((item) => lista.createEl("li", { text: item }));
			}
			card.createEl("strong", { text: "Correção" });
			card.createEl("p", { text: correcao.correcao });
		}
		this.pintarRegistro(card, desafio);
	}

	/** Estado do registro da sessão ao final do desafio (+XP, erro com nova tentativa, ou "registrando…"). */
	private pintarRegistro(card: HTMLElement, desafio: EstadoDesafio): void {
		if (desafio.registrando) {
			card.createDiv({ cls: "srpg-dica", text: "Registrando a sessão…" });
			return;
		}
		if (desafio.sessao) {
			card.createDiv({ cls: "srpg-bonus srpg-bonus--ok", text: `🎉 Sessão registrada · ${mensagemSessao(desafio.sessao)}` });
			criarBotao(card, "Concluir", () => this.fecharDesafio(), { variante: "cta", classe: "srpg-btn--bloco" });
			return;
		}
		if (desafio.registroFalhou) {
			card.createDiv({ cls: "srpg-aviso", text: desafio.mensagem ?? "Não foi possível registrar a sessão." });
			criarBotao(card, "Tentar registrar novamente", () => void this.registrarSessaoDoDesafio(desafio), { variante: "cta", classe: "srpg-btn--bloco" });
		}
	}
}
