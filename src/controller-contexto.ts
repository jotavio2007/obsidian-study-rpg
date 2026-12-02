/**
 * Leituras de contexto do orquestrador Kumon-Feynman (sem efeitos colaterais): módulo de uma nota, candidatas de
 * intercalação (DELTA_SPEC §3.2) e notas elegíveis à Prova de Proficiência v2 (§3.5). Nenhuma regra pedagógica mora
 * aqui — só a coleta de dados que o motor recebe por action. Não importa o runtime do Obsidian.
 */

import type { ArmazenamentoSerial } from "./storage";
import {
	dominioKFDoFrontmatter,
	nomeMateriaValido,
	pastaDe,
	prepararTextoParaIA,
	resolverNota,
	retesteAtivoNoFrontmatter,
	type NotaEstudo,
} from "./notas";
import type { CandidataIntercalacao, ChamadaIAPayload, DadosPlugin, FrontMatter, KumonFeynmanSaveState, PendingEffect } from "./types";

/** Separador entre matéria e pasta na chave `materiaModulo`. */
const SEPARADOR_MODULO = "::";

/**
 * Chave do módulo de uma nota: `${materia}::${pasta}`. Um módulo é o conjunto de notas da mesma matéria na mesma
 * pasta (ex.: `calculo::Calculo/Limites`) — é nele que o Gate conta blocos e a intercalação busca revisões.
 */
export function materiaModuloDe(materia: string, notaPath: string): string {
	return `${materia}${SEPARADOR_MODULO}${pastaDe(notaPath)}`;
}

/** Matéria (chave de `materias`) de um `materiaModulo`. */
export function materiaDoModulo(materiaModulo: string): string {
	const indice = materiaModulo.indexOf(SEPARADOR_MODULO);
	return indice < 0 ? materiaModulo : materiaModulo.slice(0, indice);
}

/** Rótulo legível: "calculo · Calculo/Limites" (pasta raiz ⇒ só a matéria). */
export function rotuloModulo(materiaModulo: string): string {
	const indice = materiaModulo.indexOf(SEPARADOR_MODULO);
	if (indice < 0) return materiaModulo;
	const pasta = materiaModulo.slice(indice + SEPARADOR_MODULO.length);
	return pasta === "" ? materiaModulo.slice(0, indice) : `${materiaModulo.slice(0, indice)} · ${pasta}`;
}

/** O que o orquestrador precisa ler do vault (fornecido pelo motor clássico). */
export interface LeitorVault {
	readonly dados: DadosPlugin;
	readonly storage: ArmazenamentoSerial;
	hoje(): string;
}

export interface InfoNotaKF {
	nota: NotaEstudo;
	fm: FrontMatter;
	/** `null` quando a nota não tem matéria (nem no frontmatter, nem por regra de pasta). */
	materiaModulo: string | null;
}

/** Lê (fresco) frontmatter + metadados resolvidos de uma nota. `null` se o arquivo não existir. */
export async function lerInfoNota(leitor: LeitorVault, notaPath: string): Promise<InfoNotaKF | null> {
	const fm = await leitor.storage.readFrontMatter(notaPath);
	if (fm === null) return null;
	const nota = resolverNota(notaPath, fm, leitor.dados.regrasPasta, leitor.hoje(), null, (link, origem) => leitor.storage.resolverLink(link, origem));
	const materiaModulo = nota.materia !== null && nomeMateriaValido(nota.materia) ? materiaModuloDe(nota.materia, notaPath) : null;
	return { nota, fm, materiaModulo };
}

/** Texto ATUAL da nota pronto para a IA (sem frontmatter; imagens ⇒ `[SEM_LEITURA_VISUAL]` após verificação real). */
export async function lerTextoParaIA(leitor: LeitorVault, notaPath: string): Promise<string> {
	const bruto = await leitor.storage.readFile(notaPath);
	return prepararTextoParaIA(bruto, notaPath, (link, origem) => leitor.storage.resolverEmbed(link, origem));
}

/** Versão tolerante (notas auxiliares: intercaladas e do Gate): falha de leitura ⇒ texto vazio. */
export async function lerTextoOuVazio(leitor: LeitorVault, notaPath: string): Promise<string> {
	try {
		return await lerTextoParaIA(leitor, notaPath);
	} catch (erro) {
		console.error(`Study RPG: não foi possível ler "${notaPath}" para a IA`, erro);
		return "";
	}
}

/** Definição formal de "Reteste ativo" (DELTA_SPEC §3.5): frontmatter OU sessão em `AGUARDANDO_RETESTE`. */
export function retesteAtivo(fm: FrontMatter | null, estado: KumonFeynmanSaveState | undefined): boolean {
	return retesteAtivoNoFrontmatter(fm) || estado?.faseAtual === "AGUARDANDO_RETESTE";
}

/** Caminhos que podem pertencer ao conjunto pedido: varredura do vault + notas com sessão Kumon-Feynman salva. */
async function caminhosCandidatos(leitor: LeitorVault, filtro: (caminho: string) => boolean): Promise<string[]> {
	const caminhos = new Set<string>();
	for (const caminho of await leitor.storage.listStudyNotes()) if (filtro(caminho)) caminhos.add(caminho);
	for (const caminho of Object.keys(leitor.dados.kumonFeynman)) if (filtro(caminho)) caminhos.add(caminho);
	return [...caminhos].sort();
}

/** Lê cada caminho de forma tolerante (nota inexistente ou com YAML quebrado ⇒ fora do conjunto). */
async function lerInfos(leitor: LeitorVault, caminhos: readonly string[]): Promise<Array<{ caminho: string; info: InfoNotaKF }>> {
	const saida: Array<{ caminho: string; info: InfoNotaKF }> = [];
	const TAMANHO_LOTE = 16;
	for (let i = 0; i < caminhos.length; i += TAMANHO_LOTE) {
		const lote = await Promise.all(
			caminhos.slice(i, i + TAMANHO_LOTE).map(async (caminho) => {
				try {
					const info = await lerInfoNota(leitor, caminho);
					return info ? { caminho, info } : null;
				} catch (erro) {
					console.error(`Study RPG: nota "${caminho}" ignorada (leitura falhou)`, erro);
					return null;
				}
			}),
		);
		for (const item of lote) if (item) saida.push(item);
	}
	return saida;
}

/**
 * `candidatasIntercalacao` (DELTA_SPEC §3.2): notas EXISTENTES e acessíveis do mesmo módulo, exceto a atual, que já
 * foram estudadas (sessão Kumon-Feynman, Domínio >= 1 ou revisão registrada) — intercalar conteúdo nunca visto
 * não é revisão. Sem data válida ⇒ `ultimaAtualizacao = ""` (o motor ordena e desempata).
 */
export async function candidatasIntercalacao(leitor: LeitorVault, materiaModulo: string, notaAtual: string): Promise<CandidataIntercalacao[]> {
	const pasta = pastaDe(notaAtual);
	const caminhos = await caminhosCandidatos(leitor, (caminho) => caminho !== notaAtual && pastaDe(caminho) === pasta);
	const saida: CandidataIntercalacao[] = [];
	for (const { caminho, info } of await lerInfos(leitor, caminhos)) {
		if (info.materiaModulo !== materiaModulo) continue;
		const estado = leitor.dados.kumonFeynman[caminho];
		const estudada = estado !== undefined || dominioKFDoFrontmatter(info.fm) >= 1 || info.nota.nivelDominio >= 1 || info.nota.ultimaRevisao !== null;
		if (!estudada) continue;
		saida.push({
			notaPath: caminho,
			retesteAtivo: retesteAtivo(info.fm, estado),
			ultimaAtualizacao: estado?.ultimaAtualizacao ?? info.nota.ultimaRevisao ?? "",
		});
	}
	return saida;
}

/**
 * Notas elegíveis à Prova de Proficiência v2 (DELTA_SPEC §3.5): `srpg_dominio >= 1 && !retesteAtivo`, opcionalmente
 * restritas a uma matéria. `dominioAtual` = maior valor entre o frontmatter e a sessão salva (o motor nunca rebaixa).
 */
export async function notasElegiveisProficiencia(
	leitor: LeitorVault,
	materia?: string | null,
): Promise<Array<{ notaPath: string; dominioAtual: number }>> {
	const caminhos = await caminhosCandidatos(leitor, () => true);
	const saida: Array<{ notaPath: string; dominioAtual: number }> = [];
	for (const { caminho, info } of await lerInfos(leitor, caminhos)) {
		if (materia && info.nota.materia !== materia) continue;
		const estado = leitor.dados.kumonFeynman[caminho];
		const dominioAtual = Math.max(dominioKFDoFrontmatter(info.fm), estado ? Math.min(5, Math.max(0, Math.trunc(estado.dominioAtual))) : 0);
		if (dominioAtual < 1 || retesteAtivo(info.fm, estado)) continue;
		saida.push({ notaPath: caminho, dominioAtual });
	}
	return saida;
}

/* --------------------------- Descrição de efeitos --------------------------- */

const ROTULO_OPERACAO: Readonly<Record<ChamadaIAPayload["operacao"], string>> = {
	gerarDiagnostico: "gerar o diagnóstico",
	avaliarDiagnostico: "avaliar o diagnóstico",
	gerarPonteIntuitiva: "gerar a Ponte Intuitiva",
	gerarBateria: "gerar a bateria",
	avaliarPreExecucao: "avaliar a pré-execução",
	avaliarRespostaItem: "avaliar a resposta",
	gerarItemSubstituto: "gerar o item substituto",
	avaliarFeynman: "avaliar a explicação Feynman",
	gerarVariacaoFeynman: "gerar a variação Feynman",
	gerarGateModulo: "gerar o Gate do módulo",
	avaliarCacaErro: "avaliar o caça-erro",
	avaliarSimuladoModulo: "avaliar o simulado do módulo",
};

/** Descrição curta de um efeito para mensagens ("gerar a bateria", "atualizar o frontmatter de …"). */
export function descreverEfeito(efeito: PendingEffect): string {
	if (efeito.tipo === "CHAMAR_IA") return ROTULO_OPERACAO[efeito.payload.operacao] ?? efeito.payload.operacao;
	if (efeito.tipo === "ATUALIZAR_FRONTMATTER") return `atualizar o frontmatter de "${efeito.payload.notaPath}"`;
	if (efeito.payload.campo === "srpg_dominio") return `gravar o Domínio de "${efeito.payload.notaPath}"`;
	return efeito.payload.campo === "xp" ? "aplicar XP" : "atualizar o HP";
}
