/**
 * Tipos, mensagens e utilitários puros do motor clássico (v1.1.1) — separados de `motor.ts` para manter cada
 * módulo abaixo de ~800 linhas. `motor.ts` reexporta tudo daqui (interface pública inalterada).
 */

import { normalizarDataFrontmatter } from "./dates";
import { nomeMateriaValido } from "./notas";
import { temPropriedade } from "./util";
import type {
	DadosPlugin,
	Dificuldade,
	NotaEsperada,
	Notificar,
	SnapshotGlobal,
	StorageAdapter,
	TipoSessao,
	TipoTransacao,
	TransacaoPendente,
} from "./types";
import type { NomeMissao } from "./math";

/* ---------------------------------- Tipos --------------------------------- */

export interface DepsMotor {
	/** Adaptador cru; o motor o decora com `saveQueue` e `frontmatterQueues`. */
	storage: StorageAdapter;
	notify: Notificar;
	/** Relógio injetável (testes). */
	agora?: () => Date;
	/** Gerador de `sessionId` injetável (testes de colisão). */
	gerarId?: () => string;
}

export type MotivoFalha =
	| "bloqueado"
	| "pendente"
	| "sem-materia"
	| "nota-inexistente"
	| "falha-persistencia"
	| "falha-escrita"
	| "incompleto"
	| "ja-reclamado"
	| "invalido"
	| "erro";

export interface Falha {
	ok: false;
	motivo: MotivoFalha;
	mensagem: string;
	sessionId?: string;
}

export interface EntradaSessao {
	notePath: string;
	tipoSessao: TipoSessao;
	/** Dificuldade escolhida só para esta sessão (sobrepõe frontmatter > pasta > "media"). */
	dificuldade?: Dificuldade | null;
}

/** Mínimo de caracteres úteis (sem o frontmatter, espaços colapsados) para a Prova de Proficiência (SPEC §4.4). */
export const MIN_CARACTERES_PROVA = 200;
export const MSG_CONTEUDO_INSUFICIENTE = "Adicione conteúdo à nota antes de desafiá-la";

export interface EntradaProva {
	notePath: string;
	acertos: number;
	total: number;
	dificuldade?: Dificuldade | null;
}

export interface SessaoConcluida {
	ok: true;
	sessionId: string;
	tipo: TipoTransacao;
	materia: string;
	xpGanho: number;
	bonusPromocao: number;
	xpTotal: number;
	nivelDominioAntes: number;
	nivelDominioDepois: number;
	nivelGeralAntes: number;
	nivelGeralDepois: number;
	streakDias: number;
	escudosGanhos: number;
	missoesNovas: NomeMissao[];
	/** Notas elevadas pela transação (apenas Prova de Proficiência aprovada). */
	notasPromovidas: string[];
	/** Presente nas Provas de Proficiência. */
	prova?: { aprovado: boolean; acertos: number; total: number };
	/** Presente quando o commit foi aplicado em memória mas o último `saveData` falhou (será refeito). */
	avisoPersistencia?: string;
}

export type ResultadoSessao = SessaoConcluida | Falha;

export interface BonusResgatado {
	ok: true;
	xp: number;
	xpGeral: number;
}

export type ResultadoBonus = BonusResgatado | Falha;

export interface ResultadoVarredura {
	avaliadas: number;
	decaidas: string[];
	erros: number;
}

export interface EntradaCadastro {
	materia: string;
	dificuldade: Dificuldade;
	notebookUrl: string;
}

export interface PlanoTransacao {
	tipo: TipoTransacao;
	materia: string;
	snapshot: SnapshotGlobal;
	notasEsperadas: NotaEsperada[];
}

export type ResultadoExecucao = { ok: true; sessionId: string; avisoPersistencia?: string } | Falha;

export const MSG_BLOQUEADO =
	"O Study RPG está desatualizado em relação ao seu data.json (ou o arquivo não pôde ser lido): " +
	"alterações estão bloqueadas. Atualize o plugin.";

/* -------------------------------- Utilitários ----------------------------- */

export function gerarSessionIdPadrao(): string {
	const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
	if (c && typeof c.randomUUID === "function") return c.randomUUID();
	return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Mesma data de revisão, tolerando `Date`/string e o par `null`/ausente. */
export function mesmaRevisao(atual: unknown, esperado: string | null): boolean {
	const normalizada = normalizarDataFrontmatter(atual);
	if (esperado === null) return normalizada === null;
	return normalizada === esperado;
}

/** Aplica um `snapshotGlobal` ao estado, SEM recalcular nenhuma fórmula (SPEC §2.3, etapa 3). */
export function aplicarSnapshot(dados: DadosPlugin, tx: TransacaoPendente): void {
	const s = tx.snapshotGlobal;
	dados.xpGeral = s.xpGeral;
	dados.streakDias = s.streakDias;
	dados.ultimoEstudo = s.ultimoEstudo;
	dados.escudos = s.escudos;
	dados.ultimoMarcoEscudoXp = s.ultimoMarcoEscudoXp;
	dados.missoesDia = { ...s.missoesDia };
	if (nomeMateriaValido(tx.materia) && typeof s.materiaXp === "number") {
		const atual = temPropriedade(dados.materias, tx.materia) ? dados.materias[tx.materia] : {};
		dados.materias[tx.materia] = { ...atual, xp: s.materiaXp };
	}
}

