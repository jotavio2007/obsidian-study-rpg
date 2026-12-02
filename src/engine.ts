/**
 * Motor de estudo: estado global + transações serializadas (SPEC §2.3, §3 e §4.1).
 *
 * Invariantes:
 *  - TODA operação que altera progressão (sessão, prova, bônus de missão, reconciliação e varredura de
 *    decaimento) passa pela fila única `transactionQueue` — nunca há duas em paralelo.
 *  - Sessão = 2 fases: (1) grava `pending` (snapshot + notas esperadas) sem mutar o estado;
 *    (2) atualiza cada nota (marcador `ultima_sessao_id`); (3) só então aplica o snapshot e confirma.
 *  - Como o snapshot é ABSOLUTO, nenhuma operação nova começa enquanto restar uma transação pendente:
 *    primeiro tenta-se reconciliá-la; se não for possível, a operação é recusada (nunca se aplica um
 *    snapshot velho por cima de um estado mais novo).
 *  - Se o `data.json` pertence a um schema mais novo (ou está ilegível), `bloqueado` impede qualquer gravação.
 */

import { diaCivilHoje, normalizarDataFrontmatter } from "./dates";
import { contarCaracteresUteis, removerFrontMatter } from "./frontmatter";
import {
	BONUS_MISSOES_XP,
	NIVEL_DOMINADO,
	NIVEL_DOMINIO_MAXIMO,
	XP_BASE,
	XP_BASE_PROVA_REPROVADA,
	aplicarMarcosEscudo,
	aprovadoNaProva,
	avaliarDecaimento,
	bonusPromocao,
	clampNivelDominio,
	planejarGlobal,
	resetarMissoesSeNecessario,
	todasMissoesConcluidas,
	type NomeMissao,
	type PlanoGlobal,
} from "./math";
import { caminhosExternos, montarMapa, removerPrerequisitoDaLista, type Mapa, type ResolucaoExterna } from "./mapa";
import {
	camposFaltantesPorRegra,
	ehUrlHttp,
	nomeMateriaValido,
	normalizarCaminho,
	regraDaPasta,
	resolverNomeMateria,
	resolverNota,
	valorVazio,
	type NotaEstudo,
	type ResolverLink,
} from "./notas";
import { ArmazenamentoSerial, FilaSerial, carregarDados, dadosPadrao, type ResultadoCarga } from "./storage";
import { gerarTrilha as gerarTrilhaPura, trilhaAbortada, type EntradaTrilha, type ResultadoTrilha } from "./trilha";
import { descreverErro, temPropriedade } from "./util";
import {
	MAX_SESSOES_PROCESSADAS,
	type DadosPlugin,
	type Dificuldade,
	type NotaEsperada,
	type Notificar,
	type SnapshotGlobal,
	type StorageAdapter,
	type TipoSessao,
	type TipoTransacao,
	type TransacaoPendente,
} from "./types";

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
function mesmaRevisao(atual: unknown, esperado: string | null): boolean {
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

/* ---------------------------------- Motor --------------------------------- */

export class MotorEstudo {
	/** Decorador com `saveQueue` e `frontmatterQueues`; único ponto de acesso a disco do motor. */
	readonly storage: ArmazenamentoSerial;
	readonly notify: Notificar;

	/** Fila única de operações que alteram progressão. */
	private readonly transactionQueue = new FilaSerial();
	private readonly agora: () => Date;
	private readonly gerarId: () => string;
	private readonly ouvintes = new Set<() => void>();

	private _dados: DadosPlugin;
	private _bloqueado = false;
	private _resultadoCarga: ResultadoCarga | null = null;
	/** Resolução de `[[links]]` em `prerequisitos` como o Obsidian faz (o adaptador real usa o metadataCache). */
	private readonly resolverLink: ResolverLink = (link, origem) => this.storage.resolverLink(link, origem);

	constructor(deps: DepsMotor) {
		this.storage = new ArmazenamentoSerial(deps.storage);
		this.notify = deps.notify;
		this.agora = deps.agora ?? (() => new Date());
		this.gerarId = deps.gerarId ?? gerarSessionIdPadrao;
		this._dados = dadosPadrao();
	}

	/* --------------------------- Estado e ciclo de vida --------------------- */

	get dados(): DadosPlugin {
		return this._dados;
	}

	get bloqueado(): boolean {
		return this._bloqueado;
	}

	get resultadoCarga(): ResultadoCarga | null {
		return this._resultadoCarga;
	}

	/** Data civil de hoje no fuso local, pelo relógio do motor. */
	hoje(): string {
		return diaCivilHoje(this.agora());
	}

	/** `loadData()` com recuperação (SPEC §2.3). Deve rodar antes de qualquer outra operação. */
	async carregar(): Promise<ResultadoCarga> {
		const resultado = await carregarDados(this.storage, { notify: this.notify, agora: this.agora });
		this._dados = resultado.dados;
		this._bloqueado = resultado.bloqueado;
		this._resultadoCarga = resultado;
		return resultado;
	}

	/** Reconciliação e, em seguida, varredura de decaimento (ambas dentro da `transactionQueue`). */
	async inicializar(): Promise<void> {
		await this.reconciliar();
		await this.varrerDecaimento();
	}

	/** Grava o `data.json` (via `saveQueue`). No-op quando bloqueado. */
	async persistir(): Promise<void> {
		if (this._bloqueado) return;
		await this.storage.saveData(this._dados);
	}

	/** Mutação de configuração (provedores, regras, folga…): aplica e persiste. */
	async atualizarDados(mutador: (dados: DadosPlugin) => void): Promise<boolean> {
		if (this._bloqueado) {
			this.notify(MSG_BLOQUEADO);
			return false;
		}
		mutador(this._dados);
		try {
			await this.persistir();
		} catch (erro) {
			this.notify(`Study RPG: não foi possível salvar as configurações (${descreverErro(erro)}).`);
			return false;
		}
		this.emitirMudanca();
		return true;
	}

	/** Registra um ouvinte de mudanças de estado (a UI re-renderiza). Retorna a função de cancelamento. */
	escutar(ouvinte: () => void): () => void {
		this.ouvintes.add(ouvinte);
		return () => {
			this.ouvintes.delete(ouvinte);
		};
	}

	emitirMudanca(): void {
		for (const ouvinte of [...this.ouvintes]) {
			try {
				ouvinte();
			} catch (erro) {
				console.error("Study RPG: erro em ouvinte de mudança", erro);
			}
		}
	}

	/* --------------------------------- Leitura ------------------------------ */

	/** Lê (fresco, do disco) e resolve os metadados de uma nota. `null` se o arquivo não existir. */
	async lerNota(caminho: string, dificuldadeSessao?: Dificuldade | null): Promise<NotaEstudo | null> {
		const fm = await this.storage.readFrontMatter(caminho);
		if (fm === null) return null;
		return resolverNota(caminho, fm, this._dados.regrasPasta, this.hoje(), dificuldadeSessao, this.resolverLink);
	}

	/**
	 * Notas cadastradas (com `materia` explícita no frontmatter), lidas em lotes.
	 * Base da Fila de Revisão e da aba Mapa.
	 */
	async lerNotasRegistradas(): Promise<NotaEstudo[]> {
		const hoje = this.hoje();
		const caminhos = await this.storage.listStudyNotes();
		const notas: NotaEstudo[] = [];
		const TAMANHO_LOTE = 16;
		for (let i = 0; i < caminhos.length; i += TAMANHO_LOTE) {
			const lote = caminhos.slice(i, i + TAMANHO_LOTE);
			const lidas = await Promise.all(
				lote.map(async (caminho) => {
					try {
						const fm = await this.storage.readFrontMatter(caminho);
						if (fm === null) return null;
						const nota = resolverNota(caminho, fm, this._dados.regrasPasta, hoje, null, this.resolverLink);
						return nota.origemMateria === "frontmatter" ? nota : null;
					} catch (erro) {
						console.error(`Study RPG: falha ao ler "${caminho}"`, erro);
						return null;
					}
				}),
			);
			for (const nota of lidas) if (nota) notas.push(nota);
		}
		return notas;
	}

	/** Fila de Revisão: notas cadastradas ordenadas por menor HP (empate: menor domínio, depois caminho). */
	async montarFilaRevisao(limite = 10): Promise<NotaEstudo[]> {
		const notas = await this.lerNotasRegistradas();
		notas.sort((a, b) => a.hp - b.hp || a.nivelDominio - b.nivelDominio || a.path.localeCompare(b.path));
		return notas.slice(0, limite);
	}

	/** Prévia do XP de uma sessão, usando EXATAMENTE o mesmo cálculo da transação (sem efeitos). */
	preverSessao(nota: NotaEstudo, tipoSessao: TipoSessao): PlanoGlobal | null {
		if (nota.materia === null) return null;
		return planejarGlobal({
			estado: this._dados,
			hoje: this.hoje(),
			materia: nota.materia,
			dificuldade: nota.dificuldade,
			tipoSessao,
			xpBase: XP_BASE[tipoSessao],
			bonusPromocao: 0,
			pre: { hp: nota.hp, nivelDominio: nota.nivelDominio },
		});
	}

	/* ------------------------- Operações (transactionQueue) ----------------- */

	/** Reconcilia as transações pendentes. `true` se não restou nenhuma. */
	reconciliar(): Promise<boolean> {
		return this.transactionQueue.executar(async () => {
			try {
				return await this.reconciliarTudo();
			} catch (erro) {
				console.error("Study RPG: erro inesperado na reconciliação", erro);
				return false;
			}
		});
	}

	concluirSessao(entrada: EntradaSessao): Promise<ResultadoSessao> {
		return this.transactionQueue.executar(async () => {
			try {
				return await this.executarSessao(entrada);
			} catch (erro) {
				return this.falhaInesperada(erro);
			}
		});
	}

	/** Prova de Proficiência: promoção não-recursiva + XP, na mesma transação em 2 fases das sessões. */
	concluirProva(entrada: EntradaProva): Promise<ResultadoSessao> {
		return this.transactionQueue.executar(async () => {
			try {
				return await this.executarProva(entrada);
			} catch (erro) {
				return this.falhaInesperada(erro);
			}
		});
	}

	/** Resgate do bônus das Missões Diárias (+50 XP, somente em `xpGeral`, uma vez por dia). */
	resgatarBonusMissoes(): Promise<ResultadoBonus> {
		return this.transactionQueue.executar(async () => {
			try {
				return await this.executarResgateBonus();
			} catch (erro) {
				return this.falhaInesperada(erro);
			}
		});
	}

	/** Decaimento por abandono sobre todas as notas candidatas (idempotente). */
	varrerDecaimento(): Promise<ResultadoVarredura> {
		return this.transactionQueue.executar(async () => {
			try {
				return await this.executarVarredura();
			} catch (erro) {
				console.error("Study RPG: erro inesperado na varredura de decaimento", erro);
				return { avaliadas: 0, decaidas: [], erros: 1 };
			}
		});
	}

	/* ----------------------- Internos (SEMPRE dentro da fila) ---------------- */

	private falhaInesperada(erro: unknown): Falha {
		console.error("Study RPG: erro inesperado", erro);
		const mensagem = `Erro inesperado: ${descreverErro(erro)}`;
		this.notify(`Study RPG: ${mensagem}`);
		return { ok: false, motivo: "erro", mensagem };
	}

	private falha(motivo: MotivoFalha, mensagem: string, sessionId?: string): Falha {
		this.notify(mensagem);
		return sessionId === undefined ? { ok: false, motivo, mensagem } : { ok: false, motivo, mensagem, sessionId };
	}

	/** `true` se não restam pendências (reconciliando as existentes antes de qualquer operação nova). */
	private async garantirSemPendencias(): Promise<boolean> {
		if (this._dados.transacoesPendentes.length === 0) return true;
		return this.reconciliarTudo();
	}

	/** Reconciliação em série de cada item de `transacoesPendentes` (SPEC §2.3, item 4). */
	private async reconciliarTudo(): Promise<boolean> {
		if (this._bloqueado) return false;
		for (const tx of [...this._dados.transacoesPendentes]) {
			if (!(await this.reconciliarUma(tx))) return false;
		}
		return true;
	}

	private async reconciliarUma(tx: TransacaoPendente): Promise<boolean> {
		for (const nota of tx.notasEsperadas) {
			let existe: boolean;
			try {
				existe = await this.storage.fileExists(nota.notePath);
			} catch (erro) {
				return this.reconciliacaoInterrompida(tx, nota, erro);
			}
			// Apenas arquivos COMPROVADAMENTE inexistentes (`fileExists === false`) são ignorados.
			if (existe === false) continue;
			try {
				await this.reconciliarNota(nota, tx.sessionId);
			} catch (erro) {
				return this.reconciliacaoInterrompida(tx, nota, erro);
			}
		}

		// Todas as notas existentes estão atualizadas: aplica o snapshot (se ainda não aplicado) e confirma.
		this.confirmarTransacao(tx);
		try {
			await this.gravarDados();
		} catch (erro) {
			// Em memória já está confirmado; o disco será atualizado no próximo save (e a reconciliação
			// de um eventual reinício é idempotente graças ao marcador `ultima_sessao_id`).
			this.notify(`Study RPG: sessão ${tx.sessionId} reconciliada, mas o data.json não pôde ser salvo (${descreverErro(erro)}).`);
		}
		this.emitirMudanca();
		return true;
	}

	private reconciliacaoInterrompida(tx: TransacaoPendente, nota: NotaEsperada, erro: unknown): false {
		console.error(`Study RPG: reconciliação interrompida em "${nota.notePath}"`, erro);
		this.notify(
			`Study RPG: não foi possível reconciliar a sessão pendente ${tx.sessionId} ` +
				`(nota "${nota.notePath}": ${descreverErro(erro)}). Ela continuará pendente.`,
		);
		return false;
	}

	/**
	 * Aplica a atualização esperada a uma nota SOMENTE se ela ainda não a possui — verificação e escrita
	 * numa única operação atômica de frontmatter: pula se `ultima_sessao_id === sessionId` ou se
	 * `nivel_dominio` e `ultima_revisao` já coincidem com o esperado.
	 */
	private async reconciliarNota(nota: NotaEsperada, sessionId: string): Promise<void> {
		await this.storage.processFrontMatter(nota.notePath, (fm) => {
			if (fm.ultima_sessao_id === sessionId) return;
			if (Number(fm.nivel_dominio) === nota.expectedNivelDominio && mesmaRevisao(fm.ultima_revisao, nota.expectedUltimaRevisao)) {
				return;
			}
			this.escreverCamposDaTransacao(fm, nota, sessionId);
		});
	}

	/**
	 * Grava os campos da transação numa nota. Duas proteções:
	 *  - `ultima_avaliacao_decaimento` só é zerada quando a transação REGISTRA estudo (muda `ultima_revisao`). Numa
	 *    Prova reprovada (nível e revisão mantidos), zerá-la liberaria um 2º decaimento por abandono no mesmo dia;
	 *  - `expectedUltimaRevisao === null` ("mantém inalterada" em nota legada) nunca apaga um valor que o usuário
	 *    escreveu, mesmo que não seja uma data válida: só grava `null` onde já não havia nada.
	 */
	private escreverCamposDaTransacao(fm: Record<string, unknown>, nota: NotaEsperada, sessionId: string): void {
		const registraEstudo = !mesmaRevisao(fm.ultima_revisao, nota.expectedUltimaRevisao);
		fm.nivel_dominio = nota.expectedNivelDominio;
		if (nota.expectedUltimaRevisao !== null) fm.ultima_revisao = nota.expectedUltimaRevisao;
		else if (valorVazio(fm.ultima_revisao)) fm.ultima_revisao = null;
		if (registraEstudo) fm.ultima_avaliacao_decaimento = null;
		fm.ultima_sessao_id = sessionId;
	}

	/** Etapa 3 (committed): snapshot (se ainda não aplicado) + `sessoesProcessadas` (FIFO 100) + remove o pendente. */
	private confirmarTransacao(tx: TransacaoPendente): void {
		const d = this._dados;
		if (!d.sessoesProcessadas.includes(tx.sessionId)) {
			aplicarSnapshot(d, tx);
			d.sessoesProcessadas.push(tx.sessionId);
			while (d.sessoesProcessadas.length > MAX_SESSOES_PROCESSADAS) d.sessoesProcessadas.shift();
		}
		d.transacoesPendentes = d.transacoesPendentes.filter((t) => t.sessionId !== tx.sessionId);
	}

	private async gravarDados(): Promise<void> {
		if (this._bloqueado) throw new Error("plugin bloqueado");
		await this.storage.saveData(this._dados);
	}

	private novoSessionId(): string {
		for (let tentativa = 0; tentativa < 1000; tentativa++) {
			const id = this.gerarId();
			const emUso =
				this._dados.sessoesProcessadas.includes(id) || this._dados.transacoesPendentes.some((t) => t.sessionId === id);
			if (!emUso) return id;
		}
		throw new Error("não foi possível gerar um sessionId único");
	}

	/* ------------------------- Sessão comum (SPEC §3.1) --------------------- */

	/** Verificações comuns a toda operação de progressão sobre uma nota. */
	private async preparar(
		caminho: string,
		dificuldade: Dificuldade | null | undefined,
	): Promise<{ ok: true; nota: NotaEstudo; materia: string; hoje: string } | Falha> {
		if (this._bloqueado) return this.falha("bloqueado", MSG_BLOQUEADO);
		if (!(await this.garantirSemPendencias())) {
			return this.falha(
				"pendente",
				"Há uma sessão anterior pendente que ainda não pôde ser concluída. Tente novamente em instantes.",
			);
		}
		const hoje = this.hoje();
		const nota = await this.lerNota(caminho, dificuldade);
		if (nota === null) return this.falha("nota-inexistente", `A nota "${caminho}" não foi encontrada.`);
		if (nota.materia === null) {
			return this.falha(
				"sem-materia",
				'Esta nota não tem matéria definida. Use "Cadastrar Nota no Study RPG" (ou configure uma regra de pasta) antes de estudar.',
			);
		}
		for (const aviso of nota.avisos) this.notify(`Study RPG ⚠ ${nota.titulo}: ${aviso}`);
		return { ok: true, nota, materia: nota.materia, hoje };
	}

	private async executarSessao(entrada: EntradaSessao): Promise<ResultadoSessao> {
		if (!(entrada.tipoSessao in XP_BASE)) {
			return this.falha("invalido", `Tipo de sessão inválido: ${String(entrada.tipoSessao)}`);
		}
		const prep = await this.preparar(entrada.notePath, entrada.dificuldade);
		if (!prep.ok) return prep;
		const { nota, materia, hoje } = prep;

		const plano = planejarGlobal({
			estado: this._dados,
			hoje,
			materia,
			dificuldade: nota.dificuldade,
			tipoSessao: entrada.tipoSessao,
			xpBase: XP_BASE[entrada.tipoSessao],
			bonusPromocao: 0,
			pre: { hp: nota.hp, nivelDominio: nota.nivelDominio },
		});

		const nivelDepois = Math.min(NIVEL_DOMINIO_MAXIMO, nota.nivelDominio + 1);
		const exec = await this.executarTransacao({
			tipo: "sessao",
			materia,
			snapshot: plano.snapshot,
			notasEsperadas: [{ notePath: nota.path, expectedNivelDominio: nivelDepois, expectedUltimaRevisao: hoje }],
		});
		if (!exec.ok) return exec;

		return this.montarResultado(exec, "sessao", materia, plano, nota.nivelDominio, nivelDepois, []);
	}

	protected montarResultado(
		exec: { sessionId: string; avisoPersistencia?: string },
		tipo: TipoTransacao,
		materia: string,
		plano: PlanoGlobal,
		nivelAntes: number,
		nivelDepois: number,
		notasPromovidas: string[],
		prova?: { aprovado: boolean; acertos: number; total: number },
	): SessaoConcluida {
		const resultado: SessaoConcluida = {
			ok: true,
			sessionId: exec.sessionId,
			tipo,
			materia,
			xpGanho: plano.xpGanho,
			bonusPromocao: plano.bonusPromocao,
			xpTotal: plano.xpTotal,
			nivelDominioAntes: nivelAntes,
			nivelDominioDepois: nivelDepois,
			nivelGeralAntes: plano.nivelGeralAntes,
			nivelGeralDepois: plano.nivelGeralDepois,
			streakDias: plano.snapshot.streakDias,
			escudosGanhos: plano.escudosGanhos,
			missoesNovas: plano.missoesNovas,
			notasPromovidas,
		};
		if (prova !== undefined) resultado.prova = prova;
		if (exec.avisoPersistencia !== undefined) resultado.avisoPersistencia = exec.avisoPersistencia;
		return resultado;
	}

	/**
	 * Transação atômica em 2 fases (SPEC §2.3):
	 *  1. `pending`: grava a transação em `transacoesPendentes` SEM mutar os campos principais;
	 *  2. atualiza cada nota (marcador `ultima_sessao_id`) — qualquer falha interrompe, mantendo o pendente;
	 *  3. `committed`: aplica o snapshot, registra em `sessoesProcessadas` (FIFO 100) e remove o pendente.
	 */
	protected async executarTransacao(plano: PlanoTransacao): Promise<ResultadoExecucao> {
		const sessionId = this.novoSessionId();
		const tx: TransacaoPendente = {
			sessionId,
			tipo: plano.tipo,
			materia: plano.materia,
			snapshotGlobal: plano.snapshot,
			notasEsperadas: plano.notasEsperadas,
			timestamp: this.agora().getTime(),
		};

		// Fase 1 — pending
		this._dados.transacoesPendentes.push(tx);
		try {
			await this.gravarDados();
		} catch (erro) {
			this._dados.transacoesPendentes = this._dados.transacoesPendentes.filter((t) => t.sessionId !== sessionId);
			// Outro save (ex.: configurações) pode ter levado o `pending` ao disco enquanto este falhava: tenta gravar a
			// remoção para que a reconciliação do próximo início não aplique uma sessão que o usuário viu falhar.
			void this.storage.saveData(this._dados).catch(() => undefined);
			return this.falha(
				"falha-persistencia",
				`Study RPG: não foi possível gravar o data.json (${descreverErro(erro)}). Nada foi alterado.`,
			);
		}

		// Fase 2 — notas, uma a uma (qualquer falha interrompe sem confirmar)
		for (const nota of tx.notasEsperadas) {
			try {
				await this.storage.processFrontMatter(nota.notePath, (fm) => {
					this.escreverCamposDaTransacao(fm, nota, sessionId);
				});
			} catch (erro) {
				console.error(`Study RPG: falha ao gravar "${nota.notePath}"`, erro);
				return this.falha(
					"falha-escrita",
					`Study RPG: erro ao gravar a nota "${nota.notePath}" (${descreverErro(erro)}). ` +
						"A sessão ficou pendente e será reconciliada.",
					sessionId,
				);
			}
		}

		// Fase 3 — committed
		this.confirmarTransacao(tx);
		let avisoPersistencia: string | undefined;
		try {
			await this.gravarDados();
		} catch (erro) {
			avisoPersistencia = `Study RPG: sessão aplicada, mas o data.json não pôde ser salvo (${descreverErro(erro)}). Será refeito automaticamente.`;
			this.notify(avisoPersistencia);
		}
		this.emitirMudanca();
		return avisoPersistencia === undefined ? { ok: true, sessionId } : { ok: true, sessionId, avisoPersistencia };
	}

	/* ------------------- Prova de Proficiência (SPEC §4.4) ------------------ */

	/**
	 * Aprovado (>= 75%): o tópico alvo vai para `max(2, nível)` e APENAS os pré-requisitos diretos existentes com
	 * nível < 2 vão para 2 (promoção não-recursiva), todos com `ultima_revisao = hoje`. XP = `simulado (150)` com
	 * multiplicadores + `min(100, 25 × topicosPromovidos)`.
	 * Reprovado: XP de consolação (`75`), sem bônus; `notasEsperadas` mantém nível e revisão inalterados.
	 * O XP (e o bônus) vão para `xpGeral` e SOMENTE para a matéria da nota alvo.
	 */
	private async executarProva(entrada: EntradaProva): Promise<ResultadoSessao> {
		const { acertos, total } = entrada;
		if (!Number.isInteger(acertos) || !Number.isInteger(total) || total <= 0 || acertos < 0 || acertos > total) {
			return this.falha("invalido", "Resultado da prova inválido.");
		}
		const prep = await this.preparar(entrada.notePath, entrada.dificuldade);
		if (!prep.ok) return prep;
		const { nota, materia, hoje } = prep;
		const aprovado = aprovadoNaProva(acertos, total);

		// Pré-requisitos DIRETOS pendentes que existem (nada além deles é tocado).
		const promovidos: string[] = [];
		if (aprovado) {
			for (const caminho of nota.prerequisitos) {
				if (caminho === nota.path) continue;
				try {
					if ((await this.storage.fileExists(caminho)) === false) continue; // ausente: não é promovido
					const fm = await this.storage.readFrontMatter(caminho);
					if (fm !== null && clampNivelDominio(fm.nivel_dominio) < NIVEL_DOMINADO) promovidos.push(caminho);
				} catch (erro) {
					// YAML quebrado num pré-requisito não pode custar a prova inteira: ele só não é promovido.
					console.error(`Study RPG: pré-requisito "${caminho}" ilegível — não será promovido`, erro);
				}
			}
		}
		const alvoPromovido = aprovado && nota.nivelDominio < NIVEL_DOMINADO;
		const topicosPromovidos = (alvoPromovido ? 1 : 0) + promovidos.length;

		const plano = planejarGlobal({
			estado: this._dados,
			hoje,
			materia,
			dificuldade: nota.dificuldade,
			tipoSessao: "simulado",
			xpBase: aprovado ? XP_BASE.simulado : XP_BASE_PROVA_REPROVADA,
			bonusPromocao: aprovado ? bonusPromocao(topicosPromovidos) : 0,
			pre: { hp: nota.hp, nivelDominio: nota.nivelDominio },
		});

		const nivelDepois = aprovado ? Math.max(NIVEL_DOMINADO, nota.nivelDominio) : nota.nivelDominio;
		const notasEsperadas: NotaEsperada[] = [
			{ notePath: nota.path, expectedNivelDominio: nivelDepois, expectedUltimaRevisao: aprovado ? hoje : nota.ultimaRevisao },
		];
		for (const caminho of promovidos) {
			notasEsperadas.push({ notePath: caminho, expectedNivelDominio: NIVEL_DOMINADO, expectedUltimaRevisao: hoje });
		}

		const exec = await this.executarTransacao({ tipo: "prova", materia, snapshot: plano.snapshot, notasEsperadas });
		if (!exec.ok) return exec;
		const elevadas = [...(alvoPromovido ? [nota.path] : []), ...promovidos];
		return this.montarResultado(exec, "prova", materia, plano, nota.nivelDominio, nivelDepois, elevadas, { aprovado, acertos, total });
	}

	/**
	 * Contexto da Prova de Proficiência: o texto da PRÓPRIA nota alvo, sem o frontmatter. Com menos de 200 caracteres
	 * úteis bloqueia o início da prova (evita questões genéricas/alucinadas).
	 */
	async lerConteudoParaProva(caminho: string): Promise<{ ok: true; conteudo: string } | { ok: false; mensagem: string }> {
		let texto: string;
		try {
			texto = await this.storage.readFile(caminho);
		} catch (erro) {
			const mensagem = `Não foi possível ler a nota (${descreverErro(erro)}).`;
			this.notify(`Study RPG: ${mensagem}`);
			return { ok: false, mensagem };
		}
		if (contarCaracteresUteis(texto) < MIN_CARACTERES_PROVA) {
			this.notify(MSG_CONTEUDO_INSUFICIENTE);
			return { ok: false, mensagem: MSG_CONTEUDO_INSUFICIENTE };
		}
		return { ok: true, conteudo: removerFrontMatter(texto) };
	}

	/* ------------------------- Bônus das Missões (SPEC §4.1) ---------------- */

	private async executarResgateBonus(): Promise<ResultadoBonus> {
		if (this._bloqueado) return this.falha("bloqueado", MSG_BLOQUEADO);
		if (!(await this.garantirSemPendencias())) {
			return this.falha("pendente", "Há uma sessão pendente; tente resgatar novamente em instantes.");
		}
		const d = this._dados;
		const missoes = resetarMissoesSeNecessario(d.missoesDia, this.hoje());
		if (!todasMissoesConcluidas(missoes)) {
			return this.falha("incompleto", "Conclua as 3 Missões Diárias de hoje para liberar o bônus.");
		}
		if (missoes.bonusReclamado) {
			return this.falha("ja-reclamado", "O bônus das Missões Diárias de hoje já foi resgatado.");
		}

		d.missoesDia = { ...missoes, bonusReclamado: true };
		d.xpGeral += BONUS_MISSOES_XP; // somente em `xpGeral`, nunca em uma matéria
		const escudos = aplicarMarcosEscudo(d.xpGeral, d.ultimoMarcoEscudoXp, d.escudos);
		d.escudos = escudos.escudos;
		d.ultimoMarcoEscudoXp = escudos.ultimoMarcoEscudoXp;

		try {
			await this.gravarDados();
		} catch (erro) {
			this.notify(`Study RPG: bônus aplicado, mas o data.json não pôde ser salvo (${descreverErro(erro)}).`);
		}
		this.emitirMudanca();
		return { ok: true, xp: BONUS_MISSOES_XP, xpGeral: d.xpGeral };
	}

	/* ------------------------ Decaimento por abandono ---------------------- */

	private async executarVarredura(): Promise<ResultadoVarredura> {
		const resultado: ResultadoVarredura = { avaliadas: 0, decaidas: [], erros: 0 };
		if (this._bloqueado) return resultado;
		if (!(await this.garantirSemPendencias())) return resultado;

		const hoje = this.hoje();
		const caminhos = await this.storage.listStudyNotes();
		for (const caminho of caminhos) {
			let fm: Record<string, unknown> | null;
			try {
				fm = await this.storage.readFrontMatter(caminho);
			} catch (erro) {
				resultado.erros++;
				console.error(`Study RPG: decaimento — falha ao ler "${caminho}"`, erro);
				continue;
			}
			if (fm === null) continue;
			resultado.avaliadas++;
			const previa = avaliarDecaimento(hoje, {
				nivelDominio: fm.nivel_dominio,
				ultimaRevisao: fm.ultima_revisao,
				ultimaAvaliacaoDecaimento: fm.ultima_avaliacao_decaimento,
			});
			if (!previa.decair) continue;

			try {
				let decaiu = false;
				// Reavalia dentro da escrita atômica: nunca decai com base em leitura velha.
				await this.storage.processFrontMatter(caminho, (atual) => {
					const d = avaliarDecaimento(hoje, {
						nivelDominio: atual.nivel_dominio,
						ultimaRevisao: atual.ultima_revisao,
						ultimaAvaliacaoDecaimento: atual.ultima_avaliacao_decaimento,
					});
					if (!d.decair) return;
					atual.nivel_dominio = d.novoNivel;
					atual.ultima_avaliacao_decaimento = hoje; // `ultima_revisao` é PRESERVADA
					decaiu = true;
				});
				if (decaiu) resultado.decaidas.push(caminho);
			} catch (erro) {
				resultado.erros++;
				console.error(`Study RPG: decaimento — falha ao gravar "${caminho}"`, erro);
			}
		}

		if (resultado.decaidas.length > 0) {
			this.notify(`Study RPG: ${resultado.decaidas.length} nota(s) perderam 1 nível de domínio por abandono.`);
			this.emitirMudanca();
		}
		return resultado;
	}

	/* ------------------- Cadastro e regras de pasta (SPEC §4.2) ------------- */

	/** Garante que a matéria exista em `materias` (xp 0). */
	private async registrarMateria(nome: string): Promise<void> {
		if (!nomeMateriaValido(nome) || temPropriedade(this._dados.materias, nome)) return;
		this._dados.materias[nome] = { xp: 0 };
		try {
			await this.persistir();
		} catch (erro) {
			console.error("Study RPG: falha ao registrar matéria", erro);
		}
	}

	/**
	 * Regras por pasta (não-destrutivas): ao abrir uma nota dentro de uma pasta configurada, preenche
	 * SOMENTE chaves ausentes/nulas/vazias. Retorna `true` se algo foi gravado.
	 */
	async aplicarRegrasPasta(caminho: string): Promise<boolean> {
		if (this._bloqueado) return false;
		const regra = regraDaPasta(caminho, this._dados.regrasPasta);
		if (!regra) return false;
		const hoje = this.hoje();
		try {
			const fm = await this.storage.readFrontMatter(caminho);
			if (fm === null || Object.keys(camposFaltantesPorRegra(fm, regra, hoje)).length === 0) return false;
			let gravou = false;
			await this.storage.processFrontMatter(caminho, (atual) => {
				for (const [chave, valor] of Object.entries(camposFaltantesPorRegra(atual, regra, hoje))) {
					atual[chave] = valor; // re-checado de forma atômica: nunca sobrescreve valor já configurado
					gravou = true;
				}
			});
			if (gravou) {
				await this.registrarMateria(regra.materia.trim());
				this.emitirMudanca();
			}
			return gravou;
		} catch (erro) {
			console.error(`Study RPG: regra de pasta falhou em "${caminho}"`, erro);
			return false;
		}
	}

	/** Modal "Cadastrar / Configurar Nota": grava matéria, dificuldade, notebook e `ultima_revisao = hoje` se ausente. */
	async cadastrarNota(
		caminho: string,
		entrada: EntradaCadastro,
	): Promise<{ ok: true; materia: string } | { ok: false; mensagem: string }> {
		if (this._bloqueado) return { ok: false, mensagem: MSG_BLOQUEADO };
		const materia = resolverNomeMateria(entrada.materia, Object.keys(this._dados.materias));
		if (!nomeMateriaValido(materia)) return { ok: false, mensagem: "Informe um nome de matéria válido." };
		const url = entrada.notebookUrl.trim();
		if (url !== "" && !ehUrlHttp(url)) {
			return { ok: false, mensagem: "O link do NotebookLM deve começar com http:// ou https://." };
		}
		const hoje = this.hoje();
		try {
			await this.storage.processFrontMatter(caminho, (fm) => {
				fm.materia = materia;
				fm.dificuldade = entrada.dificuldade;
				// Vazio só é gravado quando a chave já existia (o usuário quer remover o link).
				if (url !== "" || fm.notebook_url !== undefined) fm.notebook_url = url;
				if (valorVazio(fm.ultima_revisao)) fm.ultima_revisao = hoje;
			});
		} catch (erro) {
			return { ok: false, mensagem: `Não foi possível gravar a nota (${descreverErro(erro)}).` };
		}
		await this.registrarMateria(materia);
		this.emitirMudanca();
		return { ok: true, materia };
	}

	/* ----------------- Trilha por lista e aba Mapa (SPEC §4.4) -------------- */

	/** Gerador de trilha por lista: cria/reutiliza notas encadeadas por `prerequisitos`. */
	async gerarTrilha(entrada: Omit<EntradaTrilha, "regrasPasta" | "hoje">): Promise<ResultadoTrilha> {
		if (this._bloqueado) {
			this.notify(MSG_BLOQUEADO);
			return trilhaAbortada();
		}
		const resultado = await gerarTrilhaPura(
			this.storage,
			{ ...entrada, regrasPasta: this._dados.regrasPasta, hoje: this.hoje() },
			this.notify,
		);
		if (!resultado.abortada) {
			if (resultado.criadas + resultado.reutilizadas > 0) await this.registrarMateria(resultado.materia);
			this.emitirMudanca();
		}
		return resultado;
	}

	private async resolverPrerequisitoExterno(caminho: string): Promise<ResolucaoExterna> {
		try {
			if (!(await this.storage.fileExists(caminho))) return { estado: "ausente" };
			const fm = await this.storage.readFrontMatter(caminho);
			// Existe no disco mas não pôde ser lido como nota: NÃO é "ausente" (a UI não oferece remoção).
			if (fm === null) return { estado: "ilegivel" };
			return { estado: "ok", nivelDominio: clampNivelDominio(fm.nivel_dominio) };
		} catch (erro) {
			console.error(`Study RPG: não foi possível resolver o pré-requisito "${caminho}"`, erro);
			return { estado: "ilegivel" };
		}
	}

	/** Mapa de pré-requisitos (Bloqueado / Disponível / Dominado). Nunca lança. */
	async calcularMapa(): Promise<Mapa> {
		const notas = await this.lerNotasRegistradas();
		const externos = new Map<string, ResolucaoExterna>();
		for (const caminho of caminhosExternos(notas)) externos.set(caminho, await this.resolverPrerequisitoExterno(caminho));
		return montarMapa(notas, externos);
	}

	/** Remove de `prerequisitos` um caminho que não existe mais (arquivo movido/apagado). Só atua se ele realmente estiver ausente. */
	async removerPrerequisito(notePath: string, prerequisito: string): Promise<{ ok: true } | { ok: false; mensagem: string }> {
		if (this._bloqueado) return { ok: false, mensagem: MSG_BLOQUEADO };
		const alvo = normalizarCaminho(prerequisito);
		try {
			if (await this.storage.fileExists(alvo)) {
				return { ok: false, mensagem: "O pré-requisito existe no vault; mova ou edite a nota manualmente." };
			}
			await this.storage.processFrontMatter(notePath, (fm) => {
				fm.prerequisitos = removerPrerequisitoDaLista(fm.prerequisitos, alvo, this.resolverLink, normalizarCaminho(notePath));
			});
		} catch (erro) {
			return { ok: false, mensagem: `Não foi possível remover o pré-requisito (${descreverErro(erro)}).` };
		}
		this.emitirMudanca();
		return { ok: true };
	}
}
