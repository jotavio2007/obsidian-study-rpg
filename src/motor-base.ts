/**
 * Base do motor CLÁSSICO (fluxo v1.1.1): estado vivo do `data.json`, ciclo de vida, leitura de notas e a transação
 * em 2 fases com reconciliação (SPEC §2.3). Separada de `motor.ts` para manter cada módulo abaixo de ~800 linhas;
 * as operações públicas (sessão, prova, bônus, decaimento, cadastro, trilha e mapa) ficam em `MotorEstudo`.
 */

import { diaCivilHoje } from "./dates";
import { XP_BASE, planejarGlobal, type PlanoGlobal } from "./math";
import {
	MSG_BLOQUEADO,
	aplicarSnapshot,
	gerarSessionIdPadrao,
	mesmaRevisao,
	type DepsMotor,
	type Falha,
	type MotivoFalha,
	type PlanoTransacao,
	type ResultadoExecucao,
	type SessaoConcluida,
} from "./motor-tipos";
import { resolverNota, valorVazio, type NotaEstudo, type ResolverLink } from "./notas";
import { ArmazenamentoSerial, FilaSerial, carregarDados, dadosPadrao, type ResultadoCarga } from "./storage";
import { descreverErro } from "./util";
import {
	MAX_SESSOES_PROCESSADAS,
	type DadosPlugin,
	type Dificuldade,
	type NotaEsperada,
	type Notificar,
	type TipoSessao,
	type TipoTransacao,
	type TransacaoPendente,
} from "./types";

export abstract class MotorBase {
	/** Decorador com `saveQueue` e `frontmatterQueues`; único ponto de acesso a disco do motor. */
	readonly storage: ArmazenamentoSerial;
	readonly notify: Notificar;

	/** Fila única de operações que alteram progressão. */
	protected readonly transactionQueue = new FilaSerial();
	protected readonly agora: () => Date;
	protected readonly gerarId: () => string;
	protected readonly ouvintes = new Set<() => void>();

	protected _dados: DadosPlugin;
	protected _bloqueado = false;
	protected _resultadoCarga: ResultadoCarga | null = null;
	/** Resolução de `[[links]]` em `prerequisitos` como o Obsidian faz (o adaptador real usa o metadataCache). */
	protected readonly resolverLink: ResolverLink = (link, origem) => this.storage.resolverLink(link, origem);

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

	/**
	 * Executa `tarefa` com exclusividade na `transactionQueue` (nenhuma transação clássica intercala). Usado pelo
	 * orquestrador Kumon-Feynman para aplicar recompensas de XP em `data.json` sem disputar com os snapshots
	 * absolutos das sessões v1 (SPEC §2.3).
	 */
	executarExclusivo<T>(tarefa: () => Promise<T>): Promise<T> {
		return this.transactionQueue.executar(tarefa);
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

	/* ----------------------- Internos (SEMPRE dentro da fila) ---------------- */

	protected falhaInesperada(erro: unknown): Falha {
		console.error("Study RPG: erro inesperado", erro);
		const mensagem = `Erro inesperado: ${descreverErro(erro)}`;
		this.notify(`Study RPG: ${mensagem}`);
		return { ok: false, motivo: "erro", mensagem };
	}

	protected falha(motivo: MotivoFalha, mensagem: string, sessionId?: string): Falha {
		this.notify(mensagem);
		return sessionId === undefined ? { ok: false, motivo, mensagem } : { ok: false, motivo, mensagem, sessionId };
	}

	/** `true` se não restam pendências (reconciliando as existentes antes de qualquer operação nova). */
	protected async garantirSemPendencias(): Promise<boolean> {
		if (this._dados.transacoesPendentes.length === 0) return true;
		return this.reconciliarTudo();
	}

	/** Reconciliação em série de cada item de `transacoesPendentes` (SPEC §2.3, item 4). */
	protected async reconciliarTudo(): Promise<boolean> {
		if (this._bloqueado) return false;
		for (const tx of [...this._dados.transacoesPendentes]) {
			if (!(await this.reconciliarUma(tx))) return false;
		}
		return true;
	}

	protected async reconciliarUma(tx: TransacaoPendente): Promise<boolean> {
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

	protected reconciliacaoInterrompida(tx: TransacaoPendente, nota: NotaEsperada, erro: unknown): false {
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
	protected async reconciliarNota(nota: NotaEsperada, sessionId: string): Promise<void> {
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
	protected escreverCamposDaTransacao(fm: Record<string, unknown>, nota: NotaEsperada, sessionId: string): void {
		const registraEstudo = !mesmaRevisao(fm.ultima_revisao, nota.expectedUltimaRevisao);
		fm.nivel_dominio = nota.expectedNivelDominio;
		if (nota.expectedUltimaRevisao !== null) fm.ultima_revisao = nota.expectedUltimaRevisao;
		else if (valorVazio(fm.ultima_revisao)) fm.ultima_revisao = null;
		if (registraEstudo) fm.ultima_avaliacao_decaimento = null;
		fm.ultima_sessao_id = sessionId;
	}

	/** Etapa 3 (committed): snapshot (se ainda não aplicado) + `sessoesProcessadas` (FIFO 100) + remove o pendente. */
	protected confirmarTransacao(tx: TransacaoPendente): void {
		const d = this._dados;
		if (!d.sessoesProcessadas.includes(tx.sessionId)) {
			aplicarSnapshot(d, tx);
			d.sessoesProcessadas.push(tx.sessionId);
			while (d.sessoesProcessadas.length > MAX_SESSOES_PROCESSADAS) d.sessoesProcessadas.shift();
		}
		d.transacoesPendentes = d.transacoesPendentes.filter((t) => t.sessionId !== tx.sessionId);
	}

	protected async gravarDados(): Promise<void> {
		if (this._bloqueado) throw new Error("plugin bloqueado");
		await this.storage.saveData(this._dados);
	}

	protected novoSessionId(): string {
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
	protected async preparar(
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
}
