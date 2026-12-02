/**
 * Modais nativos do plugin: "Cadastrar / Configurar Nota" (SPEC §4.2 — cadastro sem YAML, por toque) e
 * "Gerar trilha por lista" (SPEC §4.4 — Fase 2).
 */

import { Modal, Notice, Setting } from "obsidian";
import type { ContextoUI } from "./contexto";
import {
	DIFICULDADES,
	ROTULO_DIFICULDADE,
	limparTexto,
	nomeBase,
	normalizarDificuldade,
	regraDaPasta,
	rotuloMateria,
} from "./notas";
import { campoTecnico } from "./settings";
import { caminhoDaNota, normalizarPastaDestino, resumirTrilha } from "./trilha";
import type { Dificuldade, FrontMatter } from "./types";

const OPCAO_NOVA_MATERIA = "__nova__";

/** Janela de cadastro: matéria (existente ou nova), dificuldade e link opcional do NotebookLM. */
export class CadastroNotaModal extends Modal {
	private materiaSelecionada = OPCAO_NOVA_MATERIA;
	private materiaNova = "";
	private dificuldade: Dificuldade = "media";
	private notebookUrl = "";
	private erroEl: HTMLElement | null = null;
	private salvando = false;

	constructor(
		private readonly ctx: ContextoUI,
		private readonly caminho: string,
	) {
		super(ctx.app);
	}

	override async onOpen(): Promise<void> {
		const { contentEl, titleEl } = this;
		titleEl.setText("Cadastrar / Configurar Nota");
		contentEl.addClass("srpg-modal");

		let fm: FrontMatter = {};
		try {
			fm = (await this.ctx.engine.storage.readFrontMatter(this.caminho)) ?? {};
		} catch (erro) {
			console.error("Study RPG: não foi possível ler o frontmatter da nota", erro);
		}

		const dados = this.ctx.engine.dados;
		const regra = regraDaPasta(this.caminho, dados.regrasPasta);
		const doFrontmatter = limparTexto(fm.materia);

		const existentes = new Set<string>(Object.keys(dados.materias));
		for (const r of dados.regrasPasta) if (limparTexto(r.materia)) existentes.add(r.materia.trim());
		if (doFrontmatter) existentes.add(doFrontmatter);
		const materias = [...existentes].sort((a, b) => a.localeCompare(b));

		// Pré-seleção: frontmatter > regra de pasta > primeira existente > "nova".
		const regraMateria = regra ? limparTexto(regra.materia) : null;
		this.materiaSelecionada = doFrontmatter ?? regraMateria ?? materias[0] ?? OPCAO_NOVA_MATERIA;
		this.dificuldade =
			normalizarDificuldade(fm.dificuldade) ?? (regra ? normalizarDificuldade(regra.dificuldadePadrao) : null) ?? "media";
		this.notebookUrl = limparTexto(fm.notebook_url) ?? "";

		contentEl.createEl("p", { cls: "srpg-modal__nota", text: nomeBase(this.caminho) });

		let linhaNova: Setting | null = null;
		const atualizarVisibilidade = (): void => {
			linhaNova?.settingEl.toggle(this.materiaSelecionada === OPCAO_NOVA_MATERIA);
		};

		new Setting(contentEl)
			.setName("Matéria")
			.setDesc("Escolha uma matéria existente ou crie uma nova.")
			.addDropdown((dropdown) => {
				for (const materia of materias) dropdown.addOption(materia, rotuloMateria(materia));
				dropdown.addOption(OPCAO_NOVA_MATERIA, "➕ Nova matéria…");
				dropdown.setValue(this.materiaSelecionada);
				dropdown.selectEl.addClass("srpg-select");
				dropdown.onChange((valor) => {
					this.materiaSelecionada = valor;
					atualizarVisibilidade();
				});
			});

		linhaNova = new Setting(contentEl).setName("Nome da nova matéria").addText((texto) => {
			texto.setPlaceholder("Ex.: Cálculo, Física, História…");
			texto.setValue(this.materiaNova);
			texto.inputEl.addClass("srpg-input");
			texto.onChange((valor) => {
				this.materiaNova = valor;
			});
		});
		atualizarVisibilidade();

		new Setting(contentEl).setName("Dificuldade").addDropdown((dropdown) => {
			for (const nivel of DIFICULDADES) dropdown.addOption(nivel, ROTULO_DIFICULDADE[nivel]);
			dropdown.setValue(this.dificuldade);
			dropdown.selectEl.addClass("srpg-select");
			dropdown.onChange((valor) => {
				this.dificuldade = normalizarDificuldade(valor) ?? "media";
			});
		});

		new Setting(contentEl)
			.setName("Link do NotebookLM (opcional)")
			.setDesc("Habilita os atalhos “Abrir Caderno” e “Copiar Prompt da Nota”.")
			.addText((texto) => {
				texto.setPlaceholder("https://notebooklm.google.com/notebook/…");
				texto.setValue(this.notebookUrl);
				texto.inputEl.addClass("srpg-input");
				texto.inputEl.setAttr("inputmode", "url");
				campoTecnico(texto.inputEl);
				texto.onChange((valor) => {
					this.notebookUrl = valor;
				});
			});

		this.erroEl = contentEl.createDiv({ cls: "srpg-erro" });
		this.erroEl.hide();

		new Setting(contentEl)
			.setClass("srpg-modal__rodape")
			.addButton((botao) => {
				botao.setButtonText("Salvar").setCta();
				botao.buttonEl.addClass("srpg-btn");
				botao.onClick(() => void this.salvar());
			})
			.addButton((botao) => {
				botao.setButtonText("Cancelar");
				botao.buttonEl.addClass("srpg-btn");
				botao.onClick(() => this.close());
			});
	}

	override onClose(): void {
		this.contentEl.empty();
		this.ctx.modalFechado(this);
	}

	private mostrarErro(mensagem: string): void {
		if (!this.erroEl) return;
		this.erroEl.setText(mensagem);
		this.erroEl.show();
	}

	private async salvar(): Promise<void> {
		if (this.salvando) return;
		const materia = this.materiaSelecionada === OPCAO_NOVA_MATERIA ? this.materiaNova.trim() : this.materiaSelecionada;
		if (materia === "") {
			this.mostrarErro("Informe o nome da matéria.");
			return;
		}
		this.salvando = true;
		try {
			const resultado = await this.ctx.engine.cadastrarNota(this.caminho, {
				materia,
				dificuldade: this.dificuldade,
				notebookUrl: this.notebookUrl,
			});
			if (!resultado.ok) {
				this.mostrarErro(resultado.mensagem);
				return;
			}
			new Notice(`Nota cadastrada no Study RPG · matéria: ${resultado.materia}`);
			this.close();
		} finally {
			this.salvando = false;
		}
	}
}

/** Gerador de trilha por lista: o usuário cola os tópicos (1 por linha) e escolhe pasta, matéria e dificuldade. */
export class TrilhaModal extends Modal {
	private lista = "";
	private pasta: string;
	private materiaSelecionada = OPCAO_NOVA_MATERIA;
	private materiaNova = "";
	private materiaTocada = false;
	private dificuldade: Dificuldade = "media";
	private notebookUrl = "";
	private dicaEl: HTMLElement | null = null;
	private erroEl: HTMLElement | null = null;
	private botaoGerar: HTMLButtonElement | null = null;
	private gerando = false;

	constructor(
		private readonly ctx: ContextoUI,
		pastaInicial: string,
	) {
		super(ctx.app);
		this.pasta = pastaInicial;
	}

	override onOpen(): void {
		const { contentEl, titleEl } = this;
		titleEl.setText("Gerar trilha por lista");
		contentEl.addClass("srpg-modal");

		const dados = this.ctx.engine.dados;
		const existentes = new Set<string>(Object.keys(dados.materias));
		for (const regra of dados.regrasPasta) if (limparTexto(regra.materia)) existentes.add(regra.materia.trim());
		const materias = [...existentes].sort((a, b) => a.localeCompare(b));
		const regraInicial = regraDaPasta(caminhoDaNota(normalizarPastaDestino(this.pasta) ?? "", "x"), dados.regrasPasta);
		this.materiaSelecionada = (regraInicial ? limparTexto(regraInicial.materia) : null) ?? materias[0] ?? OPCAO_NOVA_MATERIA;
		if (regraInicial) this.dificuldade = normalizarDificuldade(regraInicial.dificuldadePadrao) ?? "media";

		contentEl.createEl("p", {
			cls: "srpg-dica",
			text:
				"Cole os tópicos na ordem de estudo, um por linha. Cada nota recebe a anterior como pré-requisito. " +
				"Notas que já existem são reaproveitadas (só os pré-requisitos mudam).",
		});

		new Setting(contentEl).setName("Tópicos").addTextArea((area) => {
			area.setPlaceholder("Limites\nDerivadas\nIntegrais");
			area.inputEl.addClass("srpg-textarea");
			area.inputEl.setAttr("rows", 7);
			area.onChange((valor) => {
				this.lista = valor;
			});
		});

		let dropdownMateria: { setValue(valor: string): unknown } | null = null;
		let linhaNova: Setting | null = null;
		const atualizarNova = (): void => linhaNova?.settingEl.toggle(this.materiaSelecionada === OPCAO_NOVA_MATERIA);

		const atualizarDica = (): void => {
			const regra = regraDaPasta(caminhoDaNota(normalizarPastaDestino(this.pasta) ?? "", "x"), this.ctx.engine.dados.regrasPasta);
			this.dicaEl?.setText(
				regra
					? `Regra de pasta encontrada: matéria “${regra.materia}”${limparTexto(regra.notebookUrl) ? " · o link do caderno será herdado" : ""}.`
					: "Nenhuma regra de pasta para esta pasta.",
			);
			if (regra && !this.materiaTocada && limparTexto(regra.materia) && materias.includes(regra.materia.trim())) {
				this.materiaSelecionada = regra.materia.trim();
				dropdownMateria?.setValue(this.materiaSelecionada);
				atualizarNova();
			}
		};

		new Setting(contentEl)
			.setName("Pasta de destino")
			.setDesc("Criada automaticamente (com as pastas-pai) se não existir. Em branco = raiz do vault.")
			.addText((texto) => {
				texto.setPlaceholder("Calculo");
				texto.setValue(this.pasta);
				texto.inputEl.addClass("srpg-input");
				campoTecnico(texto.inputEl);
				texto.onChange((valor) => {
					this.pasta = valor;
				});
				texto.inputEl.addEventListener("change", atualizarDica);
				texto.inputEl.addEventListener("blur", atualizarDica);
			});
		this.dicaEl = contentEl.createDiv({ cls: "srpg-dica" });

		new Setting(contentEl).setName("Matéria").addDropdown((dropdown) => {
			for (const materia of materias) dropdown.addOption(materia, rotuloMateria(materia));
			dropdown.addOption(OPCAO_NOVA_MATERIA, "➕ Nova matéria…");
			dropdown.setValue(this.materiaSelecionada);
			dropdown.selectEl.addClass("srpg-select");
			dropdownMateria = dropdown;
			dropdown.onChange((valor) => {
				this.materiaSelecionada = valor;
				this.materiaTocada = true;
				atualizarNova();
			});
		});

		linhaNova = new Setting(contentEl).setName("Nome da nova matéria").addText((texto) => {
			texto.setPlaceholder("Ex.: Cálculo, Física…");
			texto.inputEl.addClass("srpg-input");
			texto.onChange((valor) => {
				this.materiaNova = valor;
			});
		});
		atualizarNova();

		new Setting(contentEl).setName("Dificuldade").addDropdown((dropdown) => {
			for (const nivel of DIFICULDADES) dropdown.addOption(nivel, ROTULO_DIFICULDADE[nivel]);
			dropdown.setValue(this.dificuldade);
			dropdown.selectEl.addClass("srpg-select");
			dropdown.onChange((valor) => {
				this.dificuldade = normalizarDificuldade(valor) ?? "media";
			});
		});

		new Setting(contentEl)
			.setName("Link do NotebookLM (opcional)")
			.setDesc("Em branco: herda o link da regra de pasta correspondente, se houver.")
			.addText((texto) => {
				texto.setPlaceholder("https://notebooklm.google.com/notebook/…");
				texto.inputEl.addClass("srpg-input");
				texto.inputEl.setAttr("inputmode", "url");
				campoTecnico(texto.inputEl);
				texto.onChange((valor) => {
					this.notebookUrl = valor;
				});
			});

		this.erroEl = contentEl.createDiv({ cls: "srpg-erro" });
		this.erroEl.hide();

		new Setting(contentEl)
			.setClass("srpg-modal__rodape")
			.addButton((botao) => {
				botao.setButtonText("Gerar trilha").setCta();
				botao.buttonEl.addClass("srpg-btn");
				this.botaoGerar = botao.buttonEl;
				botao.onClick(() => void this.gerar());
			})
			.addButton((botao) => {
				botao.setButtonText("Cancelar");
				botao.buttonEl.addClass("srpg-btn");
				botao.onClick(() => this.close());
			});

		atualizarDica();
	}

	override onClose(): void {
		this.contentEl.empty();
		this.ctx.modalFechado(this);
	}

	private async gerar(): Promise<void> {
		if (this.gerando) return;
		this.gerando = true;
		if (this.botaoGerar) this.botaoGerar.disabled = true;
		this.erroEl?.hide();
		try {
			const materia = this.materiaSelecionada === OPCAO_NOVA_MATERIA ? this.materiaNova.trim() : this.materiaSelecionada;
			const resultado = await this.ctx.engine.gerarTrilha({
				lista: this.lista,
				pasta: this.pasta,
				materia,
				dificuldade: this.dificuldade,
				notebookUrl: this.notebookUrl,
			});
			if (resultado.abortada) {
				// O motor já exibiu um Notice informativo; mantém o modal aberto para o usuário corrigir.
				this.erroEl?.setText("Nada foi criado. Revise os campos e tente novamente.");
				this.erroEl?.show();
				return;
			}
			new Notice(resumirTrilha(resultado), 8000);
			this.close();
		} finally {
			this.gerando = false;
			if (this.botaoGerar) this.botaoGerar.disabled = false;
		}
	}
}
