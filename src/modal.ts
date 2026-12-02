/**
 * Modais nativos do plugin (SPEC §4.2): "Cadastrar / Configurar Nota" — cadastro sem YAML, por toque.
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
