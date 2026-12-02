/**
 * Helpers de DOM compartilhados pelas telas (Cockpit, modais do Tutor Kumon-Feynman). Todo controle criado aqui
 * usa as classes de alvo de toque (>= 44px). Texto vindo da IA é SEMPRE inserido como texto puro (`text:`), nunca
 * como HTML. Os helpers `createEl/createDiv/createSpan` são extensões de DOM do runtime do Obsidian.
 */

export type VarianteBotao = "padrao" | "cta" | "perigo";

export interface OpcoesBotao {
	variante?: VarianteBotao;
	desabilitado?: boolean;
	aria?: string;
	classe?: string;
}

/** Ponto único de criação de botões: sempre `srpg-btn` (alvo de toque de 44px). */
export function criarBotao(pai: HTMLElement, texto: string, aoClicar: () => void, opcoes: OpcoesBotao = {}): HTMLButtonElement {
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

export function criarBarra(pai: HTMLElement, percentual: number, classe: string, rotulo: string): HTMLElement {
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

export function criarPontos(pai: HTMLElement, nivel: number, maximo: number): void {
	const pontos = pai.createSpan({ cls: "srpg-pontos" });
	pontos.setAttr("aria-hidden", "true");
	for (let i = 0; i < maximo; i++) {
		pontos.createSpan({ cls: i < nivel ? "srpg-ponto srpg-ponto--cheio" : "srpg-ponto" });
	}
}

export async function copiarTexto(texto: string): Promise<boolean> {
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

export interface OpcoesAreaTexto {
	/** Linhas visíveis (`rows`): 2 na Pré-Execução N2 (hint de 1 linha), 4 na N3, respostas abertas e Feynman. */
	linhas: 2 | 4 | 8;
	/** Chave estável do rascunho (restaura texto, foco e cursor após re-render). */
	chave: string;
	valor: string;
	rotulo: string;
	dica?: string;
	aoDigitar: (valor: string) => void;
}

/** `<textarea>` com altura dada por `rows` (sem cronômetros, sem limite de tempo) e rascunho preservado. */
export function criarAreaTexto(pai: HTMLElement, opcoes: OpcoesAreaTexto): HTMLTextAreaElement {
	const area = pai.createEl("textarea", { cls: ["srpg-textarea", "srpg-textarea--linhas"] });
	area.rows = opcoes.linhas;
	area.dataset.srpgChave = opcoes.chave;
	area.setAttr("aria-label", opcoes.rotulo);
	if (opcoes.dica) area.setAttr("placeholder", opcoes.dica);
	area.value = opcoes.valor;
	area.addEventListener("input", () => opcoes.aoDigitar(area.value));
	return area;
}

/** Captura foco/cursor de um `<textarea>` com chave antes de um re-render (para restaurar depois). */
export function capturarFoco(raiz: HTMLElement): { chave: string; inicio: number; fim: number } | null {
	const ativo = document.activeElement;
	if (!(ativo instanceof HTMLTextAreaElement) || !raiz.contains(ativo) || !ativo.dataset.srpgChave) return null;
	return { chave: ativo.dataset.srpgChave, inicio: ativo.selectionStart, fim: ativo.selectionEnd };
}

export function restaurarFoco(raiz: HTMLElement, foco: { chave: string; inicio: number; fim: number } | null): void {
	if (!foco) return;
	for (const area of Array.from(raiz.querySelectorAll("textarea"))) {
		if (area.dataset.srpgChave !== foco.chave) continue;
		area.focus();
		area.setSelectionRange(foco.inicio, foco.fim);
		return;
	}
}

/** Pílula de status (Mecânica/Conceito/Domínio…): texto puro + variante visual. */
export function criarPilula(pai: HTMLElement, rotulo: string, valor: string, variante: "ok" | "aviso" | "neutra"): HTMLElement {
	const classes = ["srpg-chip", "srpg-pilula"];
	if (variante === "ok") classes.push("srpg-chip--ok");
	if (variante === "aviso") classes.push("srpg-chip--aviso");
	const pilula = pai.createSpan({ cls: classes });
	pilula.createSpan({ cls: "srpg-pilula__rotulo", text: `${rotulo}: ` });
	pilula.createSpan({ cls: "srpg-pilula__valor", text: valor });
	return pilula;
}

/** Indicador "trabalhando" sem cronômetro: spinner + texto (aria-live). */
export function criarIndicador(pai: HTMLElement, texto: string): HTMLElement {
	const caixa = pai.createDiv({ cls: "srpg-spinner-caixa", attr: { role: "status", "aria-live": "polite" } });
	caixa.createDiv({ cls: "srpg-spinner" });
	caixa.createDiv({ cls: "srpg-spinner-texto", text: texto });
	return caixa;
}
