/**
 * Contrato entre o plugin (`main.ts`) e as telas (view, modal, settings).
 * Só tipos: não há dependência de runtime entre `main.ts` e os módulos de UI.
 */

import type { App, Modal } from "obsidian";
import type { CascataIA } from "./ai";
import type { ControladorKF } from "./controller";
import type { MotorEstudo } from "./motor";

export interface ContextoUI {
	readonly app: App;
	readonly engine: MotorEstudo;
	readonly ia: CascataIA;
	/** Orquestrador durável do Tutor Kumon-Feynman (motor v2). */
	readonly kf: ControladorKF;
	readonly manifestId: string;
	/** Define o token do Termux desta sessão (memória; v1.3.0, Fase 2). Opcional: telas sem Orquestrador não definem. */
	definirTokenTermux?: (token: string | null) => void;
	/** Abre as configurações do plugin (CTA "Configurar IA"). */
	abrirConfiguracoes(): void;
	/** Abre o modal "Cadastrar / Configurar Nota". */
	abrirCadastro(caminho: string): void;
	/** Abre o modal "Gerar trilha por lista" (Fase 2). */
	abrirTrilha(): void;
	/** Abre o modal Treino & Rotina (v1.3.0, Fase 4). */
	abrirRotina(): void;
	/** Abre o Tutor Kumon-Feynman da nota (cria ou retoma a sessão). */
	abrirTutor(caminho: string): void;
	/** Abre o Gate do Módulo (`materia::pasta`). */
	abrirGate(materiaModulo: string): void;
	/** Abre a Prova de Proficiência v2 (matéria opcional). */
	abrirProficienciaKF(materia: string | null): void;
	/** Avisado pelos modais do plugin ao fechar (o plugin fecha os que restarem no `onunload`). */
	modalFechado(modal: Modal): void;
}
