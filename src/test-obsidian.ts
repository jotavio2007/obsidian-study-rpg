/**
 * Dublê mínimo do runtime do Obsidian para testes de UI em Node (NÃO entra no bundle do plugin): o script de teste
 * resolve `import ... from "obsidian"` para este arquivo. Fornece `Modal`, `Notice` e um DOM em memória com as
 * extensões que o Obsidian adiciona aos elementos (`createEl`, `createDiv`, `createSpan`, `empty`, `addClass`,
 * `setAttr`, `setText`). `innerHTML` é proibido: a UI deve inserir todo texto (inclusive o da IA) como texto puro.
 */

type ValorAtributo = string | number | boolean | null;
type OpcoesElemento = { cls?: string | string[]; text?: string; attr?: Record<string, ValorAtributo>; value?: string; type?: string; placeholder?: string; title?: string } | string;
type Ouvinte = (evento: { type: string; target: ElementoFalso }) => void;

export class ElementoFalso {
	readonly tagName: string;
	children: ElementoFalso[] = [];
	parentElement: ElementoFalso | null = null;
	readonly classes = new Set<string>();
	readonly atributos = new Map<string, string>();
	readonly dataset: Record<string, string> = {};
	readonly style: Record<string, string> & { setProperty(nome: string, valor: string): void } = Object.assign(Object.create(null) as Record<string, string>, {
		setProperty(): void {
			// estilos não afetam o comportamento testado
		},
	});
	value = "";
	rows = 0;
	type = "";
	disabled = false;
	open = false;
	selectionStart = 0;
	selectionEnd = 0;
	private texto = "";
	private readonly ouvintes = new Map<string, Ouvinte[]>();

	constructor(tag: string) {
		this.tagName = tag.toUpperCase();
	}

	get textContent(): string {
		return this.texto + this.children.map((filho) => filho.textContent).join("");
	}

	set textContent(valor: string) {
		this.empty();
		this.texto = valor;
	}

	get innerHTML(): string {
		return this.textContent;
	}

	set innerHTML(_valor: string) {
		throw new Error("innerHTML é proibido na UI do Study RPG (texto da IA entra sempre como texto puro).");
	}

	get className(): string {
		return [...this.classes].join(" ");
	}

	createEl(tag: string, opcoes?: OpcoesElemento): ElementoFalso {
		const el = tag === "textarea" ? new TextAreaFalsa() : new ElementoFalso(tag);
		const o = typeof opcoes === "string" ? { cls: opcoes } : (opcoes ?? {});
		if (o.cls) el.addClass(...(Array.isArray(o.cls) ? o.cls : o.cls.split(/\s+/)).filter((c) => c !== ""));
		if (o.text !== undefined) el.texto = o.text;
		if (o.value !== undefined) el.value = o.value;
		if (o.type !== undefined) el.type = o.type;
		if (o.placeholder !== undefined) el.setAttr("placeholder", o.placeholder);
		if (o.title !== undefined) el.setAttr("title", o.title);
		for (const [chave, valor] of Object.entries(o.attr ?? {})) if (valor !== null && valor !== false) el.setAttr(chave, valor);
		this.appendChild(el);
		return el;
	}

	createDiv(opcoes?: OpcoesElemento): ElementoFalso {
		return this.createEl("div", opcoes);
	}

	createSpan(opcoes?: OpcoesElemento): ElementoFalso {
		return this.createEl("span", opcoes);
	}

	appendChild(filho: ElementoFalso): ElementoFalso {
		filho.remove();
		filho.parentElement = this;
		this.children.push(filho);
		return filho;
	}

	insertBefore(filho: ElementoFalso, referencia: ElementoFalso | null): ElementoFalso {
		filho.remove();
		filho.parentElement = this;
		const indice = referencia ? this.children.indexOf(referencia) : -1;
		if (indice < 0) this.children.push(filho);
		else this.children.splice(indice, 0, filho);
		return filho;
	}

	remove(): void {
		if (!this.parentElement) return;
		const irmaos = this.parentElement.children;
		irmaos.splice(irmaos.indexOf(this), 1);
		this.parentElement = null;
	}

	empty(): void {
		for (const filho of this.children) filho.parentElement = null;
		this.children = [];
		this.texto = "";
	}

	addClass(...classes: string[]): void {
		for (const c of classes) this.classes.add(c);
	}

	removeClass(...classes: string[]): void {
		for (const c of classes) this.classes.delete(c);
	}

	toggleClass(classe: string, forcar?: boolean): void {
		const presente = this.classes.has(classe);
		const alvo = forcar === undefined ? !presente : forcar;
		if (alvo) this.classes.add(classe);
		else this.classes.delete(classe);
	}

	hasClass(classe: string): boolean {
		return this.classes.has(classe);
	}

	setText(texto: string): void {
		this.textContent = texto;
	}

	setAttr(nome: string, valor: ValorAtributo): void {
		if (valor === null) this.atributos.delete(nome);
		else this.atributos.set(nome, String(valor));
	}

	setAttribute(nome: string, valor: string): void {
		this.setAttr(nome, valor);
	}

	getAttr(nome: string): string | null {
		return this.atributos.get(nome) ?? null;
	}

	getAttribute(nome: string): string | null {
		return this.getAttr(nome);
	}

	addEventListener(tipo: string, ouvinte: Ouvinte): void {
		this.ouvintes.set(tipo, [...(this.ouvintes.get(tipo) ?? []), ouvinte]);
	}

	disparar(tipo: string): void {
		for (const ouvinte of this.ouvintes.get(tipo) ?? []) ouvinte({ type: tipo, target: this });
	}

	/** Como um toque real: botão desabilitado não dispara nada. */
	click(): void {
		if (!this.disabled) this.disparar("click");
	}

	focus(): void {
		documentoFalso.activeElement = this;
	}

	contains(outro: ElementoFalso | null): boolean {
		for (let atual = outro; atual; atual = atual.parentElement) if (atual === this) return true;
		return false;
	}

	/** Só seletores de tag simples (`"textarea"`), que é o que a UI usa. */
	querySelectorAll(tag: string): ElementoFalso[] {
		return this.descendentes().filter((el) => el.tagName === tag.toUpperCase());
	}

	descendentes(): ElementoFalso[] {
		return this.children.flatMap((filho) => [filho, ...filho.descendentes()]);
	}

	setSelectionRange(inicio: number, fim: number): void {
		this.selectionStart = inicio;
		this.selectionEnd = fim;
	}
}

export class TextAreaFalsa extends ElementoFalso {
	constructor() {
		super("textarea");
	}
}

export const documentoFalso: {
	activeElement: ElementoFalso | null;
	body: ElementoFalso;
	createElement(tag: string): ElementoFalso;
	visibilityState: "visible" | "hidden";
	hidden: boolean;
	addEventListener(tipo: string, ouvinte: (evento: { type: string }) => void): void;
	removeEventListener(tipo: string, ouvinte: (evento: { type: string }) => void): void;
	disparar(tipo: string): void;
} = {
	activeElement: null,
	body: new ElementoFalso("body"),
	createElement: (tag: string) => (tag === "textarea" ? new TextAreaFalsa() : new ElementoFalso(tag)),
	visibilityState: "visible",
	hidden: false,
	addEventListener(tipo: string, ouvinte: (evento: { type: string }) => void): void {
		const lista = (documentoFalso as unknown as { ouvintes: Map<string, Array<(evento: { type: string }) => void>> }).ouvintes;
		lista.set(tipo, [...(lista.get(tipo) ?? []), ouvinte]);
	},
	removeEventListener(tipo: string, ouvinte: (evento: { type: string }) => void): void {
		const lista = (documentoFalso as unknown as { ouvintes: Map<string, Array<(evento: { type: string }) => void>> }).ouvintes;
		lista.set(tipo, (lista.get(tipo) ?? []).filter((o) => o !== ouvinte));
	},
	disparar(tipo: string): void {
		const lista = (documentoFalso as unknown as { ouvintes: Map<string, Array<(evento: { type: string }) => void>> }).ouvintes;
		for (const ouvinte of lista.get(tipo) ?? []) ouvinte({ type: tipo });
	},
};

/** Ouvintes de `documentoFalso` (visibilidade etc.), instalados por `addEventListener`. */
(documentoFalso as unknown as { ouvintes: Map<string, Array<(evento: { type: string }) => void>> }).ouvintes = new Map();

/** Define o estado de visibilidade do documento falso e dispara `visibilitychange` quando muda. */
export function definirVisibilidadeFalsa(visivel: boolean): void {
	documentoFalso.visibilityState = visivel ? "visible" : "hidden";
	documentoFalso.hidden = !visivel;
	documentoFalso.disparar("visibilitychange");
}

/** Instala o DOM falso nos globais usados pela UI (`document`, `HTMLTextAreaElement`). Idempotente. */
export function instalarDomFalso(): void {
	const globais = globalThis as unknown as Record<string, unknown>;
	globais.document = documentoFalso;
	globais.HTMLTextAreaElement = TextAreaFalsa;
}

export class Notice {
	static readonly mensagens: string[] = [];
	constructor(mensagem: string) {
		Notice.mensagens.push(mensagem);
	}
}

export class Modal {
	readonly app: unknown;
	readonly titleEl = new ElementoFalso("div");
	readonly contentEl = new ElementoFalso("div");
	aberto = false;

	constructor(app: unknown) {
		this.app = app;
	}

	open(): void {
		this.aberto = true;
		void this.onOpen();
	}

	close(): void {
		if (!this.aberto) return;
		this.aberto = false;
		this.onClose();
	}

	onOpen(): void | Promise<void> {
		// implementado pelas subclasses
	}

	onClose(): void {
		// implementado pelas subclasses
	}
}

/* -------------------------------------------------------------------------- */
/* Dublês da v1.3.0 (Fase 0.3): binário, blocos Markdown e áudio               */
/* -------------------------------------------------------------------------- */

/** Converte um `Uint8Array` num `ArrayBuffer` com exatamente os mesmos bytes (cópia). */
export function arrayBufferDeUint8Array(bytes: Uint8Array): ArrayBuffer {
	const copia = new Uint8Array(bytes.length);
	copia.set(bytes);
	return copia.buffer;
}

/** Vault binário em memória (`writeBinary`/`readBinary`/`exists`/`remove`/`rename`). */
export class VaultBinarioFalso {
	private readonly arquivos = new Map<string, Uint8Array>();

	async writeBinary(caminho: string, dados: Uint8Array | ArrayBuffer): Promise<void> {
		const bytes = dados instanceof Uint8Array ? dados : new Uint8Array(dados);
		const copia = new Uint8Array(bytes.length);
		copia.set(bytes);
		this.arquivos.set(caminho, copia);
	}

	async readBinary(caminho: string): Promise<Uint8Array> {
		const bytes = this.arquivos.get(caminho);
		if (!bytes) throw new Error(`Arquivo não encontrado: ${caminho}`);
		const copia = new Uint8Array(bytes.length);
		copia.set(bytes);
		return copia;
	}

	async exists(caminho: string): Promise<boolean> {
		return this.arquivos.has(caminho);
	}

	async remove(caminho: string): Promise<void> {
		if (!this.arquivos.delete(caminho)) throw new Error(`Arquivo não encontrado: ${caminho}`);
	}

	async rename(de: string, para: string): Promise<void> {
		const bytes = this.arquivos.get(de);
		if (!bytes) throw new Error(`Arquivo não encontrado: ${de}`);
		if (this.arquivos.has(para)) throw new Error(`O destino já existe: ${para}`);
		this.arquivos.delete(de);
		this.arquivos.set(para, bytes);
	}
}

/** Filho de renderização Markdown (`MarkdownRenderChild`): ciclo carregar/descarregar. */
export class MarkdownRenderChild {
	readonly containerEl: ElementoFalso;
	carregado = false;

	constructor(containerEl: ElementoFalso) {
		this.containerEl = containerEl;
	}

	load(): void {
		if (this.carregado) return;
		this.carregado = true;
		this.onload();
	}

	unload(): void {
		if (!this.carregado) return;
		this.carregado = false;
		this.onunload();
	}

	onload(): void {
		// implementado pelas subclasses
	}

	onunload(): void {
		// implementado pelas subclasses
	}
}

export type ProcessadorBlocoMarkdown = (
	fonte: string,
	el: ElementoFalso,
	ctx: { sourcePath: string; addChild?: (filho: { unload(): void }) => void; getSectionInfo?: (el: ElementoFalso) => { lineStart: number; lineEnd: number } | null },
) => void | Promise<void>;

/** Registro de processadores de bloco Markdown (`registerMarkdownCodeBlockProcessor`). */
export const processadoresBlocoMarkdown = new Map<string, ProcessadorBlocoMarkdown>();

export function registerMarkdownCodeBlockProcessor(linguagem: string, processador: ProcessadorBlocoMarkdown): void {
	processadoresBlocoMarkdown.set(linguagem, processador);
}

export function processadorBlocoMarkdown(linguagem: string): ProcessadorBlocoMarkdown | undefined {
	return processadoresBlocoMarkdown.get(linguagem);
}

/** Nó analisador de áudio (`AnalyserNode`): preenche os arrays com silêncio (zeros). */
export class AnalyserNodeFalso {
	fftSize = 2048;
	smoothingTimeConstant = 0.8;
	minDecibels = -100;
	maxDecibels = -30;

	get frequencyBinCount(): number {
		return this.fftSize / 2;
	}

	getByteFrequencyData(array: Uint8Array): void {
		array.fill(0);
	}

	getByteTimeDomainData(array: Uint8Array): void {
		array.fill(128);
	}
}

/** Contexto de áudio (`AudioContext`) com ciclo suspender/retomar/fechar. */
export class AudioContextFalso {
	readonly sampleRate = 48000;
	readonly baseLatency = 0;
	currentTime = 0;
	state: "suspended" | "running" | "closed" = "suspended";
	readonly analisadores: AnalyserNodeFalso[] = [];

	createAnalyser(): AnalyserNodeFalso {
		if (this.state === "closed") throw new Error("AudioContext fechado");
		const analisador = new AnalyserNodeFalso();
		this.analisadores.push(analisador);
		return analisador;
	}

	async resume(): Promise<void> {
		if (this.state === "closed") throw new Error("AudioContext fechado");
		this.state = "running";
	}

	async suspend(): Promise<void> {
		if (this.state === "closed") throw new Error("AudioContext fechado");
		this.state = "suspended";
	}

	async close(): Promise<void> {
		this.state = "closed";
	}
}

/** Instala o áudio falso nos globais usados pela UI (`AudioContext`, `AnalyserNode`). Idempotente. */
export function instalarAudioFalso(): void {
	const globais = globalThis as unknown as Record<string, unknown>;
	globais.AudioContext = AudioContextFalso;
	globais.AnalyserNode = AnalyserNodeFalso;
}

/* -------------------------------------------------------------------------- */
/* Dublês da v1.3.0 (Fase 2): `Setting`/`PluginSettingTab`/`debounce` e fala   */
/* -------------------------------------------------------------------------- */

export interface ControleDropdownFalso {
	tipo: "dropdown";
	opcoes: Array<{ valor: string; rotulo: string }>;
	valor: string;
	selectEl: ElementoFalso;
	aoMudar: ((valor: string) => void) | null;
}

export interface ControleTextoFalso {
	tipo: "texto";
	valor: string;
	placeholder: string;
	inputEl: ElementoFalso;
	aoMudar: ((valor: string) => void) | null;
}

export interface ControleBotaoFalso {
	tipo: "botao";
	texto: string;
	buttonEl: ElementoFalso;
	aoClicar: (() => void | Promise<void>) | null;
	desabilitado: boolean;
}

export type ControleSettingFalso = ControleDropdownFalso | ControleTextoFalso | ControleBotaoFalso;

type ApiDropdown = {
	addOption(valor: string, rotulo: string): ApiDropdown;
	setValue(valor: string): ApiDropdown;
	onChange(fn: (valor: string) => void): ApiDropdown;
	selectEl: ElementoFalso;
};

type ApiTexto = {
	setPlaceholder(texto: string): ApiTexto;
	setValue(valor: string): ApiTexto;
	onChange(fn: (valor: string) => void): ApiTexto;
	inputEl: ElementoFalso;
};

type ApiBotao = {
	setButtonText(texto: string): ApiBotao;
	setDisabled(desabilitado: boolean): ApiBotao;
	setWarning(): ApiBotao;
	setTooltip(texto: string): ApiBotao;
	onClick(fn: () => void | Promise<void>): ApiBotao;
	buttonEl: ElementoFalso;
};

/** Item de configuração (`Setting`): nome, descrição e controles, registados para os testes. */
export class Setting {
	static readonly instancias: Setting[] = [];
	readonly settingEl: ElementoFalso;
	nome = "";
	descricao = "";
	cabecalho = false;
	classe = "";
	readonly controles: ControleSettingFalso[] = [];

	constructor(pai: ElementoFalso) {
		this.settingEl = pai.createDiv({ cls: "setting-item" });
		Setting.instancias.push(this);
	}

	setName(nome: string): this {
		this.nome = nome;
		return this;
	}

	setDesc(descricao: string): this {
		this.descricao = descricao;
		return this;
	}

	setHeading(): this {
		this.cabecalho = true;
		return this;
	}

	setClass(classe: string): this {
		this.classe = classe;
		return this;
	}

	addDropdown(cb: (dropdown: ApiDropdown) => void): this {
		const controle: ControleDropdownFalso = { tipo: "dropdown", opcoes: [], valor: "", selectEl: new ElementoFalso("select"), aoMudar: null };
		const api: ApiDropdown = {
			addOption: (valor, rotulo) => {
				controle.opcoes.push({ valor, rotulo });
				return api;
			},
			setValue: (valor) => {
				controle.valor = valor;
				return api;
			},
			onChange: (fn) => {
				controle.aoMudar = fn;
				return api;
			},
			selectEl: controle.selectEl,
		};
		cb(api);
		this.controles.push(controle);
		return this;
	}

	addText(cb: (texto: ApiTexto) => void): this {
		const controle: ControleTextoFalso = { tipo: "texto", valor: "", placeholder: "", inputEl: new ElementoFalso("input"), aoMudar: null };
		const api: ApiTexto = {
			setPlaceholder: (texto) => {
				controle.placeholder = texto;
				return api;
			},
			setValue: (valor) => {
				controle.valor = valor;
				controle.inputEl.value = valor;
				return api;
			},
			onChange: (fn) => {
				controle.aoMudar = fn;
				return api;
			},
			inputEl: controle.inputEl,
		};
		cb(api);
		this.controles.push(controle);
		return this;
	}

	addButton(cb: (botao: ApiBotao) => void): this {
		const controle: ControleBotaoFalso = { tipo: "botao", texto: "", buttonEl: new ElementoFalso("button"), aoClicar: null, desabilitado: false };
		const api: ApiBotao = {
			setButtonText: (texto) => {
				controle.texto = texto;
				return api;
			},
			setDisabled: (desabilitado) => {
				controle.desabilitado = desabilitado;
				controle.buttonEl.disabled = desabilitado;
				return api;
			},
			setWarning: () => api,
			setTooltip: () => api,
			onClick: (fn) => {
				controle.aoClicar = fn;
				return api;
			},
			buttonEl: controle.buttonEl,
		};
		cb(api);
		this.controles.push(controle);
		return this;
	}
}

/** Aba de configurações (`PluginSettingTab`): só `containerEl` e o ciclo `display`/`hide`. */
export class PluginSettingTab {
	readonly containerEl = new ElementoFalso("div");
	readonly app: unknown;
	readonly plugin: unknown;

	constructor(app: unknown, plugin: unknown) {
		this.app = app;
		this.plugin = plugin;
	}

	display(): void {
		// implementado pelas subclasses
	}

	hide(): void {
		// implementado pelas subclasses
	}
}

type FuncaoDebounce = ((...args: never[]) => void) & { cancel(): void; run(): void };

/**
 * `debounce` do Obsidian (versão de teste): chamar a função não dispara nada; `run()`
 * executa imediatamente e `cancel()` descarta. Determinístico para os testes.
 */
export function debounce<T extends (...args: never[]) => void>(fn: T, _ms?: number, _imediato?: boolean): T & { cancel(): void; run(): void } {
	const f = (() => undefined) as unknown as FuncaoDebounce;
	f.cancel = () => undefined;
	f.run = () => {
		void fn();
	};
	return f as unknown as T & { cancel(): void; run(): void };
}

/* --------------------------- Ícones Lucide (Fase 3) ------------------------ */

/**
 * `setIcon` do Obsidian (dublê): registra o nome do ícone Lucide como
 * atributo (`data-icone`) em vez de injetar o SVG. O fallback de texto do
 * botão permanece sempre visível.
 */
export function setIcon(el: ElementoFalso, nome: string): void {
	el.setAttr("data-icone", nome);
}

/* --------------------------- Fala (speechSynthesis) ------------------------ */

/** Enunciado de fala (`SpeechSynthesisUtterance`): texto + voz; `onend` dispara ao falar. */
export class SpeechSynthesisUtteranceFalso {
	text = "";
	lang = "";
	rate = 1;
	pitch = 1;
	volume = 1;
	onend: (() => void) | null = null;
	onerror: (() => void) | null = null;

	constructor(texto = "") {
		this.text = texto;
	}
}

/** Síntese de fala (`window.speechSynthesis`): vozes controladas pelos testes. */
export class SpeechSynthesisFalsa {
	vozes: Array<{ name: string; lang: string }> = [{ name: "Voz de teste", lang: "pt-BR" }];
	readonly falados: string[] = [];
	falando = false;
	cancelamentos = 0;

	getVoices(): Array<{ name: string; lang: string }> {
		return [...this.vozes];
	}

	speak(enunciado: SpeechSynthesisUtteranceFalso): void {
		this.falados.push(enunciado.text);
		this.falando = true;
		enunciado.onend?.();
		this.falando = false;
	}

	cancel(): void {
		this.cancelamentos++;
		this.falando = false;
	}
}

/** Instala a fala falsa no global (`speechSynthesis` + `SpeechSynthesisUtterance`). Idempotente. */
export function instalarFalaFalsa(): SpeechSynthesisFalsa {
	const globais = globalThis as unknown as Record<string, unknown>;
	const fala = new SpeechSynthesisFalsa();
	globais.speechSynthesis = fala;
	globais.SpeechSynthesisUtterance = SpeechSynthesisUtteranceFalso;
	return fala;
}
