/**
 * Painel de Desafios com IA do fluxo CLÁSSICO (SPEC §4.3) e Prova de Proficiência v1 (§4.4), pintado dentro do
 * cartão do Cockpit. Separado de `view.ts` (limite de ~800 linhas por módulo) sem mudar o comportamento: a view
 * hospeda o painel e lhe empresta o contêiner, a dificuldade da sessão e a navegação entre abas.
 */

import { Notice } from "obsidian";
import type { ContextoNota, CorrecaoFeynman, PerguntaFeynman, Questao } from "./ai";
import { formatarNota, mensagemSessao } from "./apresentacao";
import type { ContextoUI } from "./contexto";
import { removerFrontMatter } from "./frontmatter";
import type { SessaoConcluida } from "./motor";
import type { NotaEstudo } from "./notas";
import type { Dificuldade, ModoDesafio, TipoSessao } from "./types";
import { criarBarra, criarBotao } from "./ui-comum";

export const ROTULO_MODO: Readonly<Record<ModoDesafio, string>> = {
	kumon: "Kumon · 5 questões de fixação",
	feynman: "Feynman · explique com suas palavras",
	prova: "Prova · simulado rápido (4 questões)",
};

export const TIPO_DO_MODO: Readonly<Record<ModoDesafio, TipoSessao>> = {
	kumon: "exercicios",
	feynman: "feynman",
	prova: "simulado",
};

export type AbaCockpit = "cockpit" | "mapa";

type FaseDesafio = "carregando" | "pergunta" | "feynman-resposta" | "feynman-avaliando" | "resultado" | "erro";

interface EstadoDesafio {
	modo: ModoDesafio;
	/** Prova de Proficiência (4 questões, registrada via `concluirProva`) — só nasce na aba Mapa. */
	proficiencia: boolean;
	/** Aba para a qual voltar ao fechar. */
	origem: AbaCockpit;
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

/** Conteúdo da nota sem frontmatter ("" se ilegível). */
export async function lerConteudoNota(ctx: ContextoUI, caminho: string): Promise<string> {
	try {
		return removerFrontMatter(await ctx.engine.storage.readFile(caminho));
	} catch (erro) {
		console.error("Study RPG: não foi possível ler o conteúdo da nota", erro);
		return "";
	}
}

/** O que o painel usa da view que o hospeda. */
export interface HospedeiroDesafio {
	readonly ctx: ContextoUI;
	/** Contêiner do cartão da nota (onde o desafio é pintado; criado no `onOpen` da view). */
	cartao(): HTMLElement;
	/** Dificuldade escolhida para esta sessão (sessão > frontmatter > pasta > "media"). */
	dificuldadeSessao(): Dificuldade | null;
	/** Há uma operação de progressão em curso (anti toque duplo)? */
	ocupado(): boolean;
	/** Invalida renders assíncronos pendentes do cartão. */
	invalidarCartao(): void;
	/** Vai para a aba (`null` = mantém a atual) e re-renderiza tudo. */
	irPara(aba: AbaCockpit | null): Promise<void>;
	renderCartao(): Promise<void>;
	agendarRender(): void;
}

export class PainelDesafio {
	private desafio: EstadoDesafio | null = null;

	constructor(private readonly h: HospedeiroDesafio) {}

	get ativo(): boolean {
		return this.desafio !== null;
	}

	/** O estudante está digitando a explicação do Feynman neste contêiner (não recriar a UI)? */
	digitando(el: HTMLElement): boolean {
		return this.desafio?.fase === "feynman-resposta" && el.contains(document.activeElement);
	}

	/** View fechada: cancela a requisição em voo e descarta o desafio. */
	descartar(): void {
		if (this.desafio && (this.desafio.fase === "carregando" || this.desafio.fase === "feynman-avaliando")) {
			this.h.ctx.ia.cancelar();
		}
		this.desafio = null;
	}

	/** Prova de Proficiência (4 questões sobre a nota alvo). O motor bloqueia notas com menos de 200 caracteres úteis. */
	async iniciarProva(nota: NotaEstudo): Promise<void> {
		if (this.desafio || this.h.ctx.ia.inFlight || this.h.ocupado()) return;
		const conteudo = await this.h.ctx.engine.lerConteudoParaProva(nota.path);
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
		await this.h.irPara("cockpit"); // o painel do desafio vive no Cockpit; ao fechar, volta ao Mapa
		await this.buscarQuestoes(desafio);
	}

	/* --------------------------- Desafios com IA (§4.3) --------------------- */

	async iniciar(modo: ModoDesafio, nota: NotaEstudo): Promise<void> {
		if (this.desafio || this.h.ctx.ia.inFlight || this.h.ocupado()) return;
		const conteudo = await lerConteudoNota(this.h.ctx, nota.path);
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
		this.pintar();
		if (modo === "feynman") await this.buscarPerguntaFeynman(desafio);
		else await this.buscarQuestoes(desafio);
	}

	private aoProgresso(desafio: EstadoDesafio): (nomeProvedor: string) => void {
		return (nome) => {
			if (this.desafio !== desafio) return;
			desafio.provedor = nome;
			this.pintar();
		};
	}

	private async buscarQuestoes(desafio: EstadoDesafio): Promise<void> {
		desafio.fase = "carregando";
		desafio.mensagem = null;
		desafio.detalhes = [];
		desafio.provedor = null;
		this.pintar();
		const r = await this.h.ctx.ia.gerarQuestoes(desafio.modo === "kumon" ? "kumon" : "prova", desafio.contexto, this.aoProgresso(desafio));
		if (this.desafio !== desafio) return;
		if (r.ok) {
			desafio.questoes = r.dados.questoes;
			desafio.escolhas = r.dados.questoes.map(() => null);
			desafio.indice = 0;
			desafio.fase = "pergunta";
		} else if (r.motivo === "cancelado") {
			this.desafio = null;
			new Notice("Desafio cancelado.");
			await this.h.irPara(desafio.origem);
			return;
		} else {
			desafio.fase = "erro";
			desafio.mensagem = r.mensagem;
			desafio.detalhes = r.detalhes;
			desafio.semProvedor = r.motivo === "sem-provedor";
		}
		await this.h.renderCartao();
	}

	private async buscarPerguntaFeynman(desafio: EstadoDesafio): Promise<void> {
		desafio.fase = "carregando";
		desafio.mensagem = null;
		desafio.detalhes = [];
		desafio.provedor = null;
		this.pintar();
		// Etapa 1: só gera a pergunta — NÃO gera sessionId nem XP.
		const r = await this.h.ctx.ia.gerarPerguntaFeynman(desafio.contexto, this.aoProgresso(desafio));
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
		await this.h.renderCartao();
	}

	private escolherAlternativa(escolha: number): void {
		const desafio = this.desafio;
		if (!desafio || desafio.fase !== "pergunta" || desafio.escolhas[desafio.indice] !== null) return;
		desafio.escolhas[desafio.indice] = escolha;
		this.pintar();
		if (desafio.indice === desafio.questoes.length - 1) void this.registrarSessaoDoDesafio(desafio);
	}

	private proximaQuestao(): void {
		const desafio = this.desafio;
		if (!desafio || desafio.indice >= desafio.questoes.length - 1) return;
		desafio.indice++;
		this.pintar();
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
		this.pintar();
		const r = await this.h.ctx.ia.avaliarFeynman(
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
			this.pintar();
			// A sessão (sessionId, XP e domínio) só é registrada quando a etapa 2 retorna com sucesso.
			await this.registrarSessaoDoDesafio(desafio);
			return;
		}
		// Falha ou cancelamento: volta ao campo com o TEXTO PRESERVADO para nova tentativa.
		desafio.fase = "feynman-resposta";
		desafio.mensagem = r.motivo === "cancelado" ? null : r.mensagem;
		desafio.detalhes = r.motivo === "cancelado" ? [] : r.detalhes;
		this.pintar();
	}

	private async registrarSessaoDoDesafio(desafio: EstadoDesafio): Promise<void> {
		if (desafio.registrando || desafio.sessao) return;
		desafio.registrando = true;
		desafio.registroFalhou = false;
		desafio.mensagem = null;
		if (this.desafio === desafio) this.pintar();
		const r = desafio.proficiencia
			? await this.h.ctx.engine.concluirProva({
					notePath: desafio.caminho,
					acertos: desafio.escolhas.filter((escolha, i) => escolha === desafio.questoes[i].gabarito).length,
					total: desafio.questoes.length,
				})
			: await this.h.ctx.engine.concluirSessao({
					notePath: desafio.caminho,
					tipoSessao: TIPO_DO_MODO[desafio.modo],
					dificuldade: this.h.dificuldadeSessao(),
				});
		desafio.registrando = false;
		if (r.ok) {
			new Notice(mensagemSessao(r), 6000);
			desafio.sessao = r;
		} else {
			desafio.registroFalhou = true;
			desafio.mensagem = r.mensagem;
		}
		if (this.desafio === desafio) this.pintar();
		this.h.agendarRender();
	}

	private cancelarRequisicao(): void {
		this.h.ctx.ia.cancelar();
	}

	private fechar(): void {
		if (this.h.ctx.ia.inFlight) this.h.ctx.ia.cancelar();
		const origem = this.desafio?.origem ?? null;
		this.desafio = null;
		void this.h.irPara(origem);
	}

	/* ---------------------------- Pintura do desafio ------------------------ */

	/** Redesenha o cartão no estado de desafio (síncrono; invalida renders assíncronos pendentes). */
	pintar(): void {
		const desafio = this.desafio;
		this.h.invalidarCartao();
		const el = this.h.cartao();
		el.empty();
		if (!desafio) return;

		const card = el.createDiv({ cls: "srpg-card srpg-desafio" });
		const topo = card.createDiv({ cls: "srpg-linha srpg-linha--entre" });
		const rotuloModo = desafio.proficiencia ? "Prova de Proficiência" : ROTULO_MODO[desafio.modo].split(" · ")[0];
		topo.createEl("h3", { cls: "srpg-titulo", text: `${rotuloModo} · ${desafio.titulo}` });
		criarBotao(topo, "Fechar", () => this.fechar(), { classe: "srpg-btn--pequeno", aria: "Fechar desafio" });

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
			criarBotao(acoes, "Configurar IA", () => this.h.ctx.abrirConfiguracoes(), { variante: "cta" });
		} else {
			criarBotao(
				acoes,
				"Tentar novamente",
				() => void (desafio.modo === "feynman" ? this.buscarPerguntaFeynman(desafio) : this.buscarQuestoes(desafio)),
				{ variante: "cta" },
			);
		}
		criarBotao(acoes, "Voltar", () => this.fechar());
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
		criarBotao(acoes, "Desistir", () => this.fechar());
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
			criarBotao(card, "Concluir", () => this.fechar(), { variante: "cta", classe: "srpg-btn--bloco" });
			return;
		}
		if (desafio.registroFalhou) {
			card.createDiv({ cls: "srpg-aviso", text: desafio.mensagem ?? "Não foi possível registrar a sessão." });
			criarBotao(card, "Tentar registrar novamente", () => void this.registrarSessaoDoDesafio(desafio), { variante: "cta", classe: "srpg-btn--bloco" });
		}
	}
}
