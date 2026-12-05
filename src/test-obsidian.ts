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

export const documentoFalso: { activeElement: ElementoFalso | null; body: ElementoFalso; createElement(tag: string): ElementoFalso } = {
	activeElement: null,
	body: new ElementoFalso("body"),
	createElement: (tag: string) => (tag === "textarea" ? new TextAreaFalsa() : new ElementoFalso(tag)),
};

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

export type ProcessadorBlocoMarkdown = (fonte: string, el: ElementoFalso, ctx: { sourcePath: string }) => void | Promise<void>;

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
