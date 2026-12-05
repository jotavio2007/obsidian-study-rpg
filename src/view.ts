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
import {
	DESCRICAO_MISSAO,
	DIAS_SEMANA,
	ROTULO_MISSAO,
	ROTULO_TIPO_SESSAO,
	faixaHp,
	mensagemSessao,
	resumoNivel,
	textoStreak,
} from "./apresentacao";
import type { ContextoUI } from "./contexto";
import { PREFIXO_EVENTO_SERIE, sessaoRotinaAtiva, xpDoEventoRotina } from "./engine-rotina";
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
import { criarBarra, criarBotao, criarPontos, copiarTexto } from "./ui-comum";
import { pintarSecaoTutor } from "./view-kf";
import { PainelDesafio, ROTULO_MODO, lerConteudoNota, type AbaCockpit } from "./view-desafio";

export const VIEW_TYPE_COCKPIT = "study-rpg-cockpit";

const TIPOS_MANUAIS: readonly TipoSessao[] = ["revisao", "exercicios", "feynman", "simulado"];

type Aba = AbaCockpit;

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
	private rotinaEl!: HTMLElement;
	private filaEl!: HTMLElement;
	private aba: Aba = "cockpit";
	private tokenMapa = 0;
	private readonly gruposAbertos = new Set<string>(["bloqueado", "disponivel"]);

	private caminhoAtivo: string | null = null;
	private dificuldadeSessao: Dificuldade | null = null;
	private modoIA: ModoDesafio = "kumon";
	/** Desafio com IA / Prova v1 em andamento (pintado no cartão). */
	private readonly painel: PainelDesafio;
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
		this.painel = new PainelDesafio({
			ctx,
			cartao: () => this.cartaoEl,
			dificuldadeSessao: () => this.dificuldadeSessao,
			ocupado: () => this.ocupado,
			invalidarCartao: () => {
				this.tokenCartao++;
			},
			irPara: async (aba) => {
				if (aba) this.aba = aba;
				await this.renderTudo();
			},
			renderCartao: () => this.renderCartao(),
			agendarRender: () => this.agendarRender(),
		});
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
		this.rotinaEl = this.cockpitEl.createDiv({ cls: "srpg-secao" });
		this.filaEl = this.cockpitEl.createDiv({ cls: "srpg-secao" });

		this.registerEvent(this.app.workspace.on("file-open", () => this.aoMudarArquivoAtivo()));
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.aoMudarArquivoAtivo()));
		this.registerEvent(this.app.metadataCache.on("changed", (arquivo) => this.aoMudarMetadados(arquivo)));
		this.registerEvent(this.app.vault.on("rename", () => this.agendarRender()));
		this.registerEvent(this.app.vault.on("delete", () => this.agendarRender()));
		this.register(this.ctx.engine.escutar(() => this.agendarRender()));
		this.register(this.ctx.kf.escutar(() => this.agendarRender()));

		this.caminhoAtivo = this.arquivoAtivo()?.path ?? null;
		await this.renderTudo();

		// Abertura do Cockpit: varredura de decaimento (idempotente; dentro da transactionQueue).
		void this.ctx.engine.varrerDecaimento();
	}

	override async onClose(): Promise<void> {
		this.fechada = true;
		this.renderAdiado.cancel(); // um render agendado leria todas as notas do vault depois de fechar
		this.painel.descartar();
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
		this.renderRotina();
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

	/* --------------------------- Treino & Rotina ---------------------------- */

	/** Cartão "Treino & Rotina" (v1.3.0, Fase 4): sessão ativa ou CTA para abrir o modal. */
	private renderRotina(): void {
		const el = this.rotinaEl;
		el.empty();
		const card = el.createDiv({ cls: "srpg-card" });
		const topo = card.createDiv({ cls: "srpg-linha srpg-linha--entre" });
		topo.createEl("h3", { cls: "srpg-titulo", text: "Treino & Rotina" });
		const sessao = sessaoRotinaAtiva(this.ctx.engine.dados.sessoesRotina);
		if (!sessao) {
			card.createDiv({ cls: "srpg-dica", text: "Nenhum treino em andamento." });
		} else {
			const series = sessao.processedEventIds.filter((e) => e.startsWith(PREFIXO_EVENTO_SERIE)).length;
			const xp = sessao.processedEventIds.reduce((acc, e) => acc + (xpDoEventoRotina(e) ?? 0), 0);
			const estado = sessao.state === "active" ? "em andamento" : "pausado";
			topo.createSpan({ cls: "srpg-chip", text: sessao.state === "active" ? "▶ Em andamento" : "⏸ Pausado" });
			card.createDiv({ cls: "srpg-dica", text: `Treino ${estado} — iniciado em ${sessao.civilStartDate} · ${series} série(s) · +${xp} XP.` });
		}
		criarBotao(
			card,
			sessao ? "Retomar treino" : "Abrir Treino & Rotina",
			() => this.ctx.abrirRotina(),
			{ classe: "srpg-btn--v13", desabilitado: this.ocupado },
		);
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

		if (permiteProva && this.ctx.kf.ativo) {
			// Motor v2: Prova de Proficiência v2 da matéria (5 questões distribuídas entre as notas elegíveis).
			const materia = nota.materia;
			criarBotao(li, "Prova de Proficiência", () => this.ctx.abrirProficienciaKF(materia), {
				classe: "srpg-btn--bloco",
				desabilitado: !temIA || this.ctx.engine.bloqueado,
				aria: `Fazer a Prova de Proficiência de ${rotuloMateria(materia ?? "")}`,
			});
		} else if (permiteProva) {
			criarBotao(li, "Prova de Proficiência", () => void this.painel.iniciarProva(nota), {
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

	/* ------------------------------ Cartão da nota -------------------------- */

	private async renderCartao(): Promise<void> {
		const token = ++this.tokenCartao;
		const el = this.cartaoEl;

		if (this.painel.ativo) {
			// Não recria a UI enquanto o estudante digita a explicação do Feynman.
			if (this.painel.digitando(el)) return;
			this.painel.pintar();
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

		// Motor v2: o Tutor Kumon-Feynman substitui o Desafio com IA clássico (feature flag `srpg_motor`).
		if (this.ctx.kf.ativo) {
			pintarSecaoTutor(card, this.ctx, nota.path, this.ocupado);
		} else {
			this.pintarDesafioClassico(card, nota);
		}

		this.pintarNotebook(card, nota);
	}

	/** Desafio com IA do fluxo clássico (`srpg_motor: "v1"`). */
	private pintarDesafioClassico(card: HTMLElement, nota: NotaEstudo): void {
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
			criarBotao(card, "Iniciar desafio", () => void this.painel.iniciar(this.modoIA, nota), {
				variante: "cta",
				classe: "srpg-btn--bloco",
				desabilitado: this.ocupado || this.ctx.ia.inFlight || this.ctx.engine.bloqueado,
			});
		}
	}

	/** Ponte NotebookLM. */
	private pintarNotebook(card: HTMLElement, nota: NotaEstudo): void {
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
		const conteudo = await lerConteudoNota(this.ctx, nota.path);
		const prompt = montarPromptNotebook(nota.topico ?? nota.titulo, nota.materia, conteudo);
		const ok = await copiarTexto(prompt);
		new Notice(ok ? "Prompt da nota copiado. Cole no NotebookLM." : "Não foi possível copiar automaticamente.");
	}

}
