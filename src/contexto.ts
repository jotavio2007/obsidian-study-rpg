/**
 * Contrato entre o plugin (`main.ts`) e as telas (view, modal, settings).
 * Só tipos: não há dependência de runtime entre `main.ts` e os módulos de UI.
 */

import type { App, Modal } from "obsidian";
import type { CascataIA } from "./ai";
import type { MotorEstudo } from "./engine";

export interface ContextoUI {
	readonly app: App;
	readonly engine: MotorEstudo;
	readonly ia: CascataIA;
	readonly manifestId: string;
	/** Abre as configurações do plugin (CTA "Configurar IA"). */
	abrirConfiguracoes(): void;
	/** Abre o modal "Cadastrar / Configurar Nota". */
	abrirCadastro(caminho: string): void;
	/** Abre o modal "Gerar trilha por lista" (Fase 2). */
	abrirTrilha(): void;
	/** Avisado pelos modais do plugin ao fechar (o plugin fecha os que restarem no `onunload`). */
	modalFechado(modal: Modal): void;
}
