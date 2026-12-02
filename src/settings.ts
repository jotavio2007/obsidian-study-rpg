/**
 * Configurações do plugin (SPEC §5): cascata de provedores de IA, regras por pasta e constância.
 * Edições gravam no estado vivo e persistem com debounce (via `saveQueue`); `hide()` descarrega o pendente.
 */

import { Notice, PluginSettingTab, Setting, debounce, type App, type Plugin } from "obsidian";
import { camposFaltantesProvedor, ehProvedorLocal } from "./ai";
import { DIAS_SEMANA } from "./apresentacao";
import type { ContextoUI } from "./contexto";
import { DIFICULDADES, ROTULO_DIFICULDADE, normalizarDificuldade } from "./notas";
import type { DadosPlugin, ProvedorIA, RegraPasta } from "./types";

const SUGESTOES: Readonly<Record<string, { modelo: string; chave: string }>> = {
	gemini: { modelo: "ex.: gemini-2.0-flash", chave: "Chave do Google AI Studio" },
	groq: { modelo: "ex.: llama-3.3-70b-versatile", chave: "gsk_…" },
	openrouter: { modelo: "ex.: meta-llama/llama-3.3-70b-instruct:free", chave: "sk-or-…" },
	"ollama-local": { modelo: "ex.: qwen2.5:3b", chave: "(opcional — não é necessária em localhost)" },
};

const PLACEHOLDER_URL_LOCAL = "http://localhost:11434/v1 ou http://<IP-do-PC>:11434/v1";

function descricaoValidacao(provedor: ProvedorIA): string {
	if (!provedor.validadoEm) return "Conexão ainda não testada.";
	const data = new Date(provedor.validadoEm);
	return Number.isNaN(data.getTime()) ? "Conexão validada." : `✅ Conexão validada em ${data.toLocaleString()}.`;
}

export class StudyRpgSettingTab extends PluginSettingTab {
	private readonly abertos = new Set<string>();
	private readonly persistirDepois = debounce(
		() => {
			void this.ctx.engine
				.persistir()
				.catch((erro: unknown) => console.error("Study RPG: falha ao salvar configurações", erro))
				.then(() => this.ctx.engine.emitirMudanca());
		},
		500,
		true,
	);

	constructor(
		app: App,
		plugin: Plugin,
		private readonly ctx: ContextoUI,
	) {
		super(app, plugin);
	}

	override hide(): void {
		this.persistirDepois.cancel();
		void this.ctx.engine.persistir();
		this.ctx.engine.emitirMudanca();
	}

	/** Aplica uma edição de configuração ao estado vivo (recusa se o plugin está bloqueado) e agenda o salvamento. */
	private mutar(alteracao: (dados: DadosPlugin) => void): boolean {
		if (this.ctx.engine.bloqueado) {
			new Notice("Study RPG: alterações bloqueadas (plugin desatualizado em relação ao data.json).");
			return false;
		}
		alteracao(this.ctx.engine.dados);
		this.persistirDepois();
		return true;
	}

	override display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass("srpg-settings");

		if (this.ctx.engine.bloqueado) {
			containerEl.createDiv({
				cls: "srpg-aviso",
				text: "⚠ O Study RPG está desatualizado em relação ao seu data.json (ou o arquivo não pôde ser lido). Alterações estão bloqueadas.",
			});
		}

		this.secaoConstancia(containerEl);
		this.secaoProvedores(containerEl);
		this.secaoRegras(containerEl);
	}

	/* ------------------------------- Constância ----------------------------- */

	private secaoConstancia(pai: HTMLElement): void {
		new Setting(pai).setName("Constância").setHeading();
		new Setting(pai)
			.setName("Dia de folga semanal")
			.setDesc("Esse dia da semana não quebra o streak e não consome escudo.")
			.addDropdown((dropdown) => {
				dropdown.addOption("", "Sem folga");
				DIAS_SEMANA.forEach((nome, indice) => dropdown.addOption(String(indice), nome));
				dropdown.setValue(this.ctx.engine.dados.diaFolgaSemana === null ? "" : String(this.ctx.engine.dados.diaFolgaSemana));
				dropdown.selectEl.addClass("srpg-select");
				dropdown.onChange((valor) => {
					this.mutar((d) => {
						d.diaFolgaSemana = valor === "" ? null : Number(valor);
					});
				});
			});
	}

	/* ------------------------------ Provedores de IA ------------------------ */

	private secaoProvedores(pai: HTMLElement): void {
		new Setting(pai).setName("Provedores de IA (cascata)").setHeading();
		pai.createEl("p", {
			cls: "setting-item-description",
			text:
				"A cascata consulta os provedores ATIVOS na ordem desta lista (use ↑ ↓ para mudar a prioridade). " +
				"Se um falhar, passa para o próximo. Os botões de sessão manual funcionam mesmo sem nenhuma IA.",
		});

		const provedores = this.ctx.engine.dados.provedoresIA;
		provedores.forEach((provedor, indice) => this.blocoProvedor(pai, provedor, indice, provedores.length));

		new Setting(pai).addButton((botao) => {
			botao.setButtonText("➕ Adicionar provedor");
			botao.buttonEl.addClass("srpg-btn");
			botao.onClick(() => {
				const id = `custom-${Date.now().toString(36)}`;
				const ok = this.mutar((d) => {
					d.provedoresIA.push({
						id,
						nome: "Novo provedor (compatível com OpenAI)",
						baseUrl: "https://",
						apiKey: "",
						modelo: "",
						ativo: false,
						esgotadoHoje: false,
						validadoEm: null,
					});
				});
				if (ok) {
					this.abertos.add(id);
					this.display();
				}
			});
		});
	}

	private blocoProvedor(pai: HTMLElement, provedor: ProvedorIA, indice: number, total: number): void {
		const bloco = pai.createEl("details", { cls: "srpg-provedor" });
		if (this.abertos.has(provedor.id)) bloco.setAttr("open", "");
		bloco.addEventListener("toggle", () => {
			if (bloco.open) this.abertos.add(provedor.id);
			else this.abertos.delete(provedor.id);
		});

		const resumo = bloco.createEl("summary", { cls: "srpg-provedor__resumo" });
		const titulo = resumo.createSpan({ cls: "srpg-provedor__titulo" });
		const chipEstado = resumo.createSpan({ cls: "srpg-chip" });
		const atualizarResumo = (): void => {
			titulo.setText(`${indice + 1}. ${provedor.nome}`);
			const incompleto = camposFaltantesProvedor(provedor).length > 0;
			chipEstado.removeClass("srpg-chip--ok", "srpg-chip--aviso");
			if (!provedor.ativo) chipEstado.setText("inativo");
			else if (incompleto) {
				chipEstado.setText("⚠ incompleto");
				chipEstado.addClass("srpg-chip--aviso");
			} else if (provedor.esgotadoHoje) {
				chipEstado.setText("esgotado hoje");
				chipEstado.addClass("srpg-chip--aviso");
			} else {
				chipEstado.setText("ativo");
				chipEstado.addClass("srpg-chip--ok");
			}
		};
		atualizarResumo();

		const sugestao = SUGESTOES[provedor.id] ?? { modelo: "nome do modelo", chave: "cole a chave de API" };
		const local = ehProvedorLocal(provedor);

		// Botão (e não o toggle nativo): garante alvo de toque >= 44px no celular.
		new Setting(bloco)
			.setName("Ativo")
			.setDesc("Só pode ser ativado com URL base, modelo e (em provedores remotos) chave de API preenchidos.")
			.addButton((botao) => {
				botao.buttonEl.addClass("srpg-btn");
				botao.buttonEl.setAttr("role", "switch");
				const pintar = (): void => {
					botao.setButtonText(provedor.ativo ? "✅ Ativo — toque para desativar" : "Inativo — toque para ativar");
					botao.buttonEl.setAttr("aria-checked", provedor.ativo);
					botao.buttonEl.toggleClass("mod-cta", provedor.ativo);
				};
				pintar();
				botao.onClick(() => {
					const ativar = !provedor.ativo;
					if (ativar) {
						const faltas = camposFaltantesProvedor(provedor);
						if (faltas.length > 0) {
							new Notice(`Study RPG: não é possível ativar "${provedor.nome}". Preencha: ${faltas.join(", ")}.`);
							return;
						}
					}
					if (this.mutar(() => void (provedor.ativo = ativar))) {
						pintar();
						atualizarResumo();
					}
				});
			});

		new Setting(bloco).setName("Nome").addText((texto) => {
			texto.setValue(provedor.nome);
			texto.inputEl.addClass("srpg-input");
			texto.onChange((valor) => {
				this.mutar(() => void (provedor.nome = valor));
				atualizarResumo();
			});
		});

		new Setting(bloco)
			.setName("URL base")
			.setDesc(local ? "Ex.: http://localhost:11434/v1 (Termux) ou http://<IP-do-PC>:11434/v1 (PC na mesma rede)." : "Endereço compatível com a API OpenAI (sem /chat/completions).")
			.addText((texto) => {
				texto.setPlaceholder(local ? PLACEHOLDER_URL_LOCAL : "https://…/v1");
				texto.setValue(provedor.baseUrl);
				texto.inputEl.addClass("srpg-input");
				texto.inputEl.setAttr("inputmode", "url");
				texto.onChange((valor) => {
					this.mutar(() => void (provedor.baseUrl = valor.trim()));
					atualizarResumo();
				});
			});

		new Setting(bloco)
			.setName("Chave de API")
			.setDesc(local ? "Opcional em provedores locais." : "Guardada apenas no data.json deste vault.")
			.addText((texto) => {
				texto.setPlaceholder(sugestao.chave);
				texto.setValue(provedor.apiKey);
				texto.inputEl.type = "password";
				texto.inputEl.addClass("srpg-input");
				texto.inputEl.setAttr("autocomplete", "off");
				texto.onChange((valor) => {
					this.mutar(() => void (provedor.apiKey = valor.trim()));
					atualizarResumo();
				});
			});

		new Setting(bloco).setName("Modelo").addText((texto) => {
			texto.setPlaceholder(sugestao.modelo);
			texto.setValue(provedor.modelo);
			texto.inputEl.addClass("srpg-input");
			texto.onChange((valor) => {
				this.mutar(() => void (provedor.modelo = valor.trim()));
				atualizarResumo();
			});
		});

		const statusEl = bloco.createDiv({ cls: "srpg-provedor__status setting-item-description", text: descricaoValidacao(provedor) });

		new Setting(bloco)
			.setClass("srpg-provedor__acoes")
			.addButton((botao) => {
				botao.setButtonText("Testar conexão");
				botao.buttonEl.addClass("srpg-btn");
				botao.onClick(async () => {
					botao.setDisabled(true);
					botao.setButtonText("Testando…");
					try {
						await this.ctx.ia.testarConexao(provedor.id);
						statusEl.setText(descricaoValidacao(provedor));
					} finally {
						botao.setDisabled(false);
						botao.setButtonText("Testar conexão");
					}
				});
			})
			.addButton((botao) => {
				botao.setButtonText("↑");
				botao.setTooltip("Subir prioridade");
				botao.setDisabled(indice === 0);
				botao.buttonEl.addClass("srpg-btn", "srpg-btn--icone");
				botao.onClick(() => this.mover(provedor.id, -1));
			})
			.addButton((botao) => {
				botao.setButtonText("↓");
				botao.setTooltip("Descer prioridade");
				botao.setDisabled(indice === total - 1);
				botao.buttonEl.addClass("srpg-btn", "srpg-btn--icone");
				botao.onClick(() => this.mover(provedor.id, 1));
			})
			.addButton((botao) => {
				botao.setButtonText("Remover");
				botao.setWarning();
				botao.buttonEl.addClass("srpg-btn");
				let confirmando = false;
				botao.onClick(() => {
					if (!confirmando) {
						confirmando = true;
						botao.setButtonText("Confirmar remoção");
						window.setTimeout(() => {
							confirmando = false;
							botao.setButtonText("Remover");
						}, 3500);
						return;
					}
					if (this.mutar((d) => void (d.provedoresIA = d.provedoresIA.filter((p) => p.id !== provedor.id)))) this.display();
				});
			});
	}

	private mover(id: string, deslocamento: -1 | 1): void {
		const ok = this.mutar((d) => {
			const i = d.provedoresIA.findIndex((p) => p.id === id);
			const j = i + deslocamento;
			if (i < 0 || j < 0 || j >= d.provedoresIA.length) return;
			[d.provedoresIA[i], d.provedoresIA[j]] = [d.provedoresIA[j], d.provedoresIA[i]];
		});
		if (ok) this.display();
	}

	/* ------------------------------- Regras de pasta ------------------------ */

	private secaoRegras(pai: HTMLElement): void {
		new Setting(pai).setName("Regras por pasta").setHeading();
		pai.createEl("p", {
			cls: "setting-item-description",
			text:
				"Ao abrir uma nota dentro de uma destas pastas, o plugin preenche SOMENTE os campos vazios " +
				"(matéria, dificuldade, link do NotebookLM e data da última revisão). Nada que você já configurou é sobrescrito.",
		});

		this.ctx.engine.dados.regrasPasta.forEach((regra, indice) => this.blocoRegra(pai, regra, indice));

		new Setting(pai).addButton((botao) => {
			botao.setButtonText("➕ Adicionar regra");
			botao.buttonEl.addClass("srpg-btn");
			botao.onClick(() => {
				const ok = this.mutar((d) => {
					d.regrasPasta.push({ pasta: "", materia: "", dificuldadePadrao: "media", notebookUrl: "" });
				});
				if (ok) {
					this.abertos.add(`regra-${this.ctx.engine.dados.regrasPasta.length - 1}`);
					this.display();
				}
			});
		});
	}

	private blocoRegra(pai: HTMLElement, regra: RegraPasta, indice: number): void {
		const chave = `regra-${indice}`;
		const bloco = pai.createEl("details", { cls: "srpg-provedor" });
		if (this.abertos.has(chave)) bloco.setAttr("open", "");
		bloco.addEventListener("toggle", () => {
			if (bloco.open) this.abertos.add(chave);
			else this.abertos.delete(chave);
		});
		const resumo = bloco.createEl("summary", { cls: "srpg-provedor__resumo" });
		const titulo = resumo.createSpan({ cls: "srpg-provedor__titulo" });
		const atualizarTitulo = (): void => titulo.setText(`${regra.pasta.trim() || "(pasta nova)"} → ${regra.materia.trim() || "?"}`);
		atualizarTitulo();

		new Setting(bloco)
			.setName("Pasta")
			.setDesc("Caminho dentro do vault (inclui subpastas). Ex.: Calculo")
			.addText((texto) => {
				texto.setPlaceholder("Calculo");
				texto.setValue(regra.pasta);
				texto.inputEl.addClass("srpg-input");
				texto.onChange((valor) => {
					this.mutar(() => void (regra.pasta = valor));
					atualizarTitulo();
				});
			});

		new Setting(bloco).setName("Matéria").addText((texto) => {
			texto.setPlaceholder("calculo");
			texto.setValue(regra.materia);
			texto.inputEl.addClass("srpg-input");
			texto.onChange((valor) => {
				this.mutar(() => void (regra.materia = valor));
				atualizarTitulo();
			});
		});

		new Setting(bloco).setName("Dificuldade padrão").addDropdown((dropdown) => {
			for (const nivel of DIFICULDADES) dropdown.addOption(nivel, ROTULO_DIFICULDADE[nivel]);
			dropdown.setValue(regra.dificuldadePadrao);
			dropdown.selectEl.addClass("srpg-select");
			dropdown.onChange((valor) => {
				this.mutar(() => void (regra.dificuldadePadrao = normalizarDificuldade(valor) ?? "media"));
			});
		});

		new Setting(bloco)
			.setName("Link do NotebookLM (opcional)")
			.setDesc("Herdado pelas notas da pasta que não tiverem o próprio link.")
			.addText((texto) => {
				texto.setPlaceholder("https://notebooklm.google.com/notebook/…");
				texto.setValue(regra.notebookUrl);
				texto.inputEl.addClass("srpg-input");
				texto.inputEl.setAttr("inputmode", "url");
				texto.onChange((valor) => {
					this.mutar(() => void (regra.notebookUrl = valor.trim()));
				});
			});

		new Setting(bloco).setClass("srpg-provedor__acoes").addButton((botao) => {
			botao.setButtonText("Remover regra");
			botao.setWarning();
			botao.buttonEl.addClass("srpg-btn");
			let confirmando = false;
			botao.onClick(() => {
				if (!confirmando) {
					confirmando = true;
					botao.setButtonText("Confirmar remoção");
					window.setTimeout(() => {
						confirmando = false;
						botao.setButtonText("Remover regra");
					}, 3500);
					return;
				}
				if (this.mutar((d) => void d.regrasPasta.splice(indice, 1))) this.display();
			});
		});
	}
}
