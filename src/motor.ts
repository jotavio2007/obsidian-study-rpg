/**
 * Motor CLÁSSICO de estudo (fluxo v1.1.1, `srpg_motor: "v1"`): estado global + transações serializadas
 * (SPEC §2.3, §3 e §4.1). O motor pedagógico Kumon-Feynman (puro) vive em `engine.ts`.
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
} from "./math";
import { caminhosExternos, montarMapa, removerPrerequisitoDaLista, type Mapa, type ResolucaoExterna } from "./mapa";
import { MotorBase } from "./motor-base";
import {
	MIN_CARACTERES_PROVA,
	MSG_BLOQUEADO,
	MSG_CONTEUDO_INSUFICIENTE,
	type EntradaCadastro,
	type EntradaProva,
	type EntradaSessao,
	type ResultadoBonus,
	type ResultadoSessao,
	type ResultadoVarredura,
} from "./motor-tipos";
import {
	camposFaltantesPorRegra,
	ehUrlHttp,
	nomeMateriaValido,
	normalizarCaminho,
	regraDaPasta,
	resolverNomeMateria,
	valorVazio,
} from "./notas";
import { gerarTrilha as gerarTrilhaPura, trilhaAbortada, type EntradaTrilha, type ResultadoTrilha } from "./trilha";
import { descreverErro, temPropriedade } from "./util";
import type { NotaEsperada } from "./types";

export { MotorBase } from "./motor-base";
export {
	MIN_CARACTERES_PROVA,
	MSG_BLOQUEADO,
	MSG_CONTEUDO_INSUFICIENTE,
	aplicarSnapshot,
	gerarSessionIdPadrao,
	type BonusResgatado,
	type DepsMotor,
	type EntradaCadastro,
	type EntradaProva,
	type EntradaSessao,
	type Falha,
	type MotivoFalha,
	type PlanoTransacao,
	type ResultadoBonus,
	type ResultadoExecucao,
	type ResultadoSessao,
	type ResultadoVarredura,
	type SessaoConcluida,
} from "./motor-tipos";

/* ---------------------------------- Motor --------------------------------- */
/* ---------------------------------- Motor --------------------------------- */

export class MotorEstudo extends MotorBase {
	/** Reconciliação e, em seguida, varredura de decaimento (ambas dentro da `transactionQueue`). */
	async inicializar(): Promise<void> {
		await this.reconciliar();
		await this.varrerDecaimento();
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
