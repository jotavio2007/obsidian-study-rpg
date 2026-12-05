/**
 * Metadados de nota: precedências, normalização e regras de pasta não-destrutivas
 * (SPEC §0 "Precedência de Metadados", §2.2 e §4.2). Módulo puro.
 */

import { normalizarDataFrontmatter } from "./dates";
import { removerFrontMatter } from "./frontmatter";
import { calcularHp, clampNivelDominio } from "./math";
import type {
	Dificuldade,
	FrontMatter,
	FrontmatterUpdatePayload,
	MimeImagem,
	ParteConteudo,
	RegraPasta,
	StatusValidacao,
	StorageAdapter,
} from "./types";
import { LIMITE_IMAGEM_BYTES, MAX_IMAGENS } from "./types";

export const DIFICULDADES: readonly Dificuldade[] = ["facil", "media", "dificil"];

export const ROTULO_DIFICULDADE: Readonly<Record<Dificuldade, string>> = {
	facil: "Fácil",
	media: "Média",
	dificil: "Difícil",
};

/** Nomes que nunca podem ser chave de `materias` (evita `__proto__` e afins). */
const NOMES_RESERVADOS = new Set(["__proto__", "constructor", "prototype"]);

export function semAcentos(texto: string): string {
	return texto.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/** Chave de comparação tolerante: minúsculas, sem acentos, espaços colapsados. */
export function chaveComparacao(texto: string): string {
	return semAcentos(texto).toLowerCase().replace(/\s+/g, " ").trim();
}

/** Valor "vazio" no sentido do SPEC §4.2: `undefined`, `null` ou string vazia (aqui, também só-espaços). */
export function valorVazio(valor: unknown): boolean {
	return valor === undefined || valor === null || (typeof valor === "string" && valor.trim() === "");
}

export function limparTexto(valor: unknown): string | null {
	if (typeof valor !== "string") return null;
	const t = valor.trim();
	return t === "" ? null : t;
}

/** `"facil" | "media" | "dificil"` aceitando caixa/acentos (`Média`, `DIFÍCIL`); `null` se inválido. */
export function normalizarDificuldade(valor: unknown): Dificuldade | null {
	if (typeof valor !== "string") return null;
	const v = chaveComparacao(valor);
	return (DIFICULDADES as readonly string[]).includes(v) ? (v as Dificuldade) : null;
}

/** Remove barras duplicadas/iniciais/finais e segmentos `.`; converte `\` em `/`. */
export function normalizarCaminho(caminho: string): string {
	return caminho
		.replace(/\\/g, "/")
		.split("/")
		.map((s) => s.trim())
		.filter((s) => s !== "" && s !== ".")
		.join("/");
}

export function contemTraversal(caminho: string): boolean {
	return caminho
		.replace(/\\/g, "/")
		.split("/")
		.some((s) => s.trim() === "..");
}

export function nomeBase(caminho: string): string {
	const ultimo = normalizarCaminho(caminho).split("/").pop() ?? "";
	return ultimo.replace(/\.md$/i, "");
}

export function pastaDe(caminho: string): string {
	const partes = normalizarCaminho(caminho).split("/");
	partes.pop();
	return partes.join("/");
}

export function nomeMateriaValido(nome: unknown): nome is string {
	const t = limparTexto(nome);
	return t !== null && !NOMES_RESERVADOS.has(t);
}

/** Reaproveita a chave de uma matéria existente que coincida (sem caixa/acentos); senão usa o texto digitado. */
export function resolverNomeMateria(digitado: string, existentes: readonly string[]): string {
	const limpo = digitado.replace(/\s+/g, " ").trim();
	const alvo = chaveComparacao(limpo);
	const igual = existentes.find((e) => chaveComparacao(e) === alvo);
	return igual ?? limpo;
}

export function rotuloMateria(nome: string): string {
	return nome.length === 0 ? nome : nome.charAt(0).toUpperCase() + nome.slice(1);
}

/** Só aceita URLs http(s) para abrir/copiar (bloqueia `javascript:`, `file:` etc.). */
export function ehUrlHttp(url: unknown): url is string {
	return typeof url === "string" && /^https?:\/\/\S+$/i.test(url.trim());
}

/** Resolve um link interno a partir da nota de origem (ver `StorageAdapter.resolverLink`). */
export type ResolverLink = (link: string, origem: string) => string | null;

/**
 * Caminho canônico de UMA entrada de `prerequisitos`: `Pasta/Nota.md`, `Pasta/Nota` ou `[[Nota|alias]]`.
 * Com `resolver`, links curtos como `[[Limites]]` (o formato que a interface de Propriedades do Obsidian grava)
 * apontam para a nota real (`Calculo/Limites.md`) em vez de um `Limites.md` inexistente na raiz — que o Mapa
 * mostraria como "⚠ Ausente" e cuja remoção apagaria um link válido. `null` se a entrada estiver vazia.
 */
export function caminhoDoPrerequisito(item: string, resolver?: ResolverLink, origem = ""): string | null {
	let t = item.trim();
	const wiki = /^\[\[(.*)\]\]$/.exec(t);
	if (wiki) t = wiki[1];
	t = t.split("|")[0].split("#")[0].trim();
	if (t === "") return null;
	if (resolver) {
		try {
			const resolvido = resolver(t, origem);
			if (resolvido && /\.md$/i.test(resolvido)) return normalizarCaminho(resolvido);
		} catch {
			// índice indisponível: vale o caminho literal
		}
	}
	let caminho = normalizarCaminho(t);
	if (caminho === "") return null;
	if (!/\.md$/i.test(caminho)) caminho = `${caminho}.md`;
	return caminho;
}

/** Caminhos de pré-requisitos: aceita `Pasta/Nota.md`, `Pasta/Nota` e `[[Pasta/Nota|alias]]`; devolve `Pasta/Nota.md`. */
export function normalizarPrerequisitos(valor: unknown, resolver?: ResolverLink, origem = ""): string[] {
	const bruto = Array.isArray(valor) ? valor : typeof valor === "string" ? [valor] : [];
	const vistos = new Set<string>();
	const saida: string[] = [];
	for (const item of bruto) {
		if (typeof item !== "string") continue;
		const caminho = caminhoDoPrerequisito(item, resolver, origem);
		if (caminho === null || vistos.has(caminho)) continue;
		vistos.add(caminho);
		saida.push(caminho);
	}
	return saida;
}

/* ------------------------------ Regras por pasta --------------------------- */

/** Regra mais específica (pasta mais longa) cuja pasta contém a nota; `null` se nenhuma. */
export function regraDaPasta(caminhoNota: string, regras: readonly RegraPasta[]): RegraPasta | null {
	const nota = normalizarCaminho(caminhoNota);
	let melhor: RegraPasta | null = null;
	let melhorTamanho = -1;
	for (const regra of regras) {
		const pasta = normalizarCaminho(regra.pasta);
		if (pasta === "" || contemTraversal(regra.pasta)) continue;
		if (nota.startsWith(`${pasta}/`) && pasta.length > melhorTamanho) {
			melhor = regra;
			melhorTamanho = pasta.length;
		}
	}
	return melhor;
}

/**
 * Chaves que a regra de pasta preencheria agora (SPEC §4.2 – NÃO-destrutivo): somente as ausentes,
 * `null` ou vazias. Nunca sobrescreve o que o usuário configurou. Vazio ⇒ nada a fazer.
 *  - `materia` ← regra.materia · `dificuldade` ← regra.dificuldadePadrao
 *  - `notebook_url` ← regra.notebookUrl (apenas se a regra tiver URL) · `ultima_revisao` ← hoje
 */
export function camposFaltantesPorRegra(fm: FrontMatter, regra: RegraPasta, hoje: string): Record<string, string> {
	const faltantes: Record<string, string> = {};
	if (valorVazio(fm.materia) && nomeMateriaValido(regra.materia)) faltantes.materia = regra.materia.trim();
	if (valorVazio(fm.dificuldade)) {
		faltantes.dificuldade = normalizarDificuldade(regra.dificuldadePadrao) ?? "media";
	}
	if (valorVazio(fm.notebook_url) && limparTexto(regra.notebookUrl) !== null) {
		faltantes.notebook_url = (regra.notebookUrl as string).trim();
	}
	if (valorVazio(fm.ultima_revisao)) faltantes.ultima_revisao = hoje;
	return faltantes;
}

/* ------------------------------ Resolução da nota -------------------------- */

export interface NotaEstudo {
	path: string;
	titulo: string;
	materia: string | null;
	origemMateria: "frontmatter" | "pasta" | null;
	topico: string | null;
	dificuldade: Dificuldade;
	origemDificuldade: "sessao" | "frontmatter" | "pasta" | "padrao";
	nivelDominio: number;
	ultimaRevisao: string | null;
	ultimaAvaliacaoDecaimento: string | null;
	ultimaSessaoId: string | null;
	prerequisitos: string[];
	notebookUrl: string | null;
	hp: number;
	/** Avisos de correção automática (ex.: `dificuldade` inválida ⇒ "media"). */
	avisos: string[];
}

export function resolverMateria(
	fm: FrontMatter,
	regra: RegraPasta | null,
): { materia: string | null; origem: "frontmatter" | "pasta" | null } {
	const doFrontmatter = limparTexto(fm.materia);
	if (doFrontmatter !== null && nomeMateriaValido(doFrontmatter)) {
		return { materia: doFrontmatter, origem: "frontmatter" };
	}
	const daRegra = regra ? limparTexto(regra.materia) : null;
	if (daRegra !== null && nomeMateriaValido(daRegra)) return { materia: daRegra, origem: "pasta" };
	return { materia: null, origem: null };
}

/** Dificuldade: sessão > frontmatter > pasta > "media" (valor inválido no frontmatter ⇒ "media" + aviso). */
export function resolverDificuldade(
	fm: FrontMatter,
	regra: RegraPasta | null,
	sessao: Dificuldade | null | undefined,
	avisos: string[],
): { dificuldade: Dificuldade; origem: NotaEstudo["origemDificuldade"] } {
	if (sessao && normalizarDificuldade(sessao)) return { dificuldade: sessao, origem: "sessao" };
	if (!valorVazio(fm.dificuldade)) {
		const valida = normalizarDificuldade(fm.dificuldade);
		if (valida) return { dificuldade: valida, origem: "frontmatter" };
		avisos.push(`dificuldade inválida ("${String(fm.dificuldade)}"): usando "media".`);
		return { dificuldade: "media", origem: "frontmatter" };
	}
	const daRegra = regra ? normalizarDificuldade(regra.dificuldadePadrao) : null;
	if (daRegra) return { dificuldade: daRegra, origem: "pasta" };
	return { dificuldade: "media", origem: "padrao" };
}

/** Notebook: frontmatter > pasta > nenhum. */
export function resolverNotebook(fm: FrontMatter, regra: RegraPasta | null): string | null {
	const doFrontmatter = limparTexto(fm.notebook_url);
	if (doFrontmatter !== null) return doFrontmatter;
	return regra ? limparTexto(regra.notebookUrl) : null;
}

export function resolverNota(
	caminho: string,
	fm: FrontMatter,
	regras: readonly RegraPasta[],
	hoje: string,
	dificuldadeSessao?: Dificuldade | null,
	resolverLink?: ResolverLink,
): NotaEstudo {
	const avisos: string[] = [];
	const regra = regraDaPasta(caminho, regras);
	const { materia, origem: origemMateria } = resolverMateria(fm, regra);
	const { dificuldade, origem: origemDificuldade } = resolverDificuldade(fm, regra, dificuldadeSessao, avisos);

	const nivelDominio = clampNivelDominio(fm.nivel_dominio);
	if (!valorVazio(fm.nivel_dominio) && Number(fm.nivel_dominio) !== nivelDominio) {
		avisos.push(`nivel_dominio fora da faixa 0–5 ("${String(fm.nivel_dominio)}"): ajustado para ${nivelDominio}.`);
	}

	const ultimaRevisao = normalizarDataFrontmatter(fm.ultima_revisao);
	return {
		path: normalizarCaminho(caminho),
		titulo: nomeBase(caminho),
		materia,
		origemMateria,
		topico: limparTexto(fm.topico),
		dificuldade,
		origemDificuldade,
		nivelDominio,
		ultimaRevisao,
		ultimaAvaliacaoDecaimento: normalizarDataFrontmatter(fm.ultima_avaliacao_decaimento),
		ultimaSessaoId: limparTexto(fm.ultima_sessao_id),
		prerequisitos: normalizarPrerequisitos(fm.prerequisitos, resolverLink, normalizarCaminho(caminho)),
		notebookUrl: resolverNotebook(fm, regra),
		hp: calcularHp(hoje, ultimaRevisao, nivelDominio),
		avisos,
	};
}

/* --------------------------------- Prompts --------------------------------- */

const MAX_CONTEUDO_PROMPT = 12_000;

export function truncarConteudo(texto: string, limite: number = MAX_CONTEUDO_PROMPT): string {
	return texto.length <= limite ? texto : `${texto.slice(0, limite)}\n[…conteúdo truncado…]`;
}

/** Prompt estruturado para colar no NotebookLM (SPEC §4.2 – "Copiar Prompt da Nota"). */
export function montarPromptNotebook(titulo: string, materia: string | null, conteudo: string): string {
	const linhas = [
		"Você é meu tutor. Use APENAS as fontes deste caderno para me ajudar a estudar o tópico abaixo.",
		"",
		`Matéria: ${materia ?? "(não informada)"}`,
		`Tópico (título da nota): ${titulo}`,
		"",
		"O que eu preciso:",
		"1. Um resumo em até 8 linhas do que as fontes dizem sobre este tópico.",
		"2. 5 questões de múltipla escolha (4 alternativas, com gabarito e justificativa).",
		"3. 1 pergunta aberta para eu explicar com minhas palavras (técnica de Feynman).",
		"4. Os pontos em que minhas anotações abaixo estão incompletas ou imprecisas.",
		"",
		"Minhas anotações sobre o tópico:",
		"<<<INICIO_DA_NOTA>>>",
		truncarConteudo(conteudo.trim()),
		"<<<FIM_DA_NOTA>>>",
	];
	return linhas.join("\n");
}

/* ------------------- Kumon-Feynman: frontmatter `srpg_*` (DELTA_SPEC §4) ------------------- */

/** Os ÚNICOS campos de frontmatter que o Tutor Kumon-Feynman escreve. */
export const CAMPOS_FRONTMATTER_KF = ["srpg_dominio", "srpg_mecanica", "srpg_conceito", "srpg_bloco"] as const;
const DOMINIO_MAXIMO_KF = 5;

function inteiroEntre(valor: unknown, minimo: number, maximo: number): number | null {
	const numero = typeof valor === "number" ? valor : typeof valor === "string" && valor.trim() !== "" ? Number(valor) : Number.NaN;
	if (!Number.isFinite(numero)) return null;
	return Math.min(maximo, Math.max(minimo, Math.trunc(numero)));
}

/** `srpg_dominio` do frontmatter (0..5); ausente/inválido ⇒ 0. */
export function dominioKFDoFrontmatter(fm: FrontMatter | null | undefined): number {
	return inteiroEntre(fm?.srpg_dominio, 0, DOMINIO_MAXIMO_KF) ?? 0;
}

/** `srpg_bloco` do frontmatter (>= 1) ou `null`. */
export function blocoKFDoFrontmatter(fm: FrontMatter | null | undefined): number | null {
	return inteiroEntre(fm?.srpg_bloco, 1, Number.MAX_SAFE_INTEGER);
}

export function statusValidacao(valor: unknown): StatusValidacao | null {
	return valor === "OK" || valor === "Reteste" || valor === "Pendente" ? valor : null;
}

/** Parte do frontmatter da definição formal de "Reteste ativo" (DELTA_SPEC §3.5). */
export function retesteAtivoNoFrontmatter(fm: FrontMatter | null | undefined): boolean {
	return statusValidacao(fm?.srpg_mecanica) === "Reteste" || statusValidacao(fm?.srpg_conceito) === "Reteste";
}

/** Escrita MONOTÔNICA: `srpg_dominio = Math.max(dominioAtualNoFrontmatter, valorFinal)` (nunca rebaixa). */
export function aplicarDominioMonotonico(fm: FrontMatter, valorFinal: number): void {
	const alvo = inteiroEntre(valorFinal, 0, DOMINIO_MAXIMO_KF);
	if (alvo === null) return;
	const final = Math.max(dominioKFDoFrontmatter(fm), alvo);
	if (fm.srpg_dominio !== final) fm.srpg_dominio = final;
}

/**
 * Aplica um `ATUALIZAR_FRONTMATTER` tocando SOMENTE em `srpg_dominio` (monotônico), `srpg_mecanica`,
 * `srpg_conceito` e `srpg_bloco`; qualquer outra chave do YAML fica intacta.
 */
export function aplicarCamposKF(fm: FrontMatter, payload: FrontmatterUpdatePayload): void {
	if (payload.srpg_dominio !== undefined) aplicarDominioMonotonico(fm, payload.srpg_dominio);
	const mecanica = statusValidacao(payload.srpg_mecanica);
	if (mecanica !== null && fm.srpg_mecanica !== mecanica) fm.srpg_mecanica = mecanica;
	const conceito = statusValidacao(payload.srpg_conceito);
	if (conceito !== null && fm.srpg_conceito !== conceito) fm.srpg_conceito = conceito;
	const bloco = inteiroEntre(payload.srpg_bloco, 1, Number.MAX_SAFE_INTEGER);
	if (payload.srpg_bloco !== undefined && bloco !== null && fm.srpg_bloco !== bloco) fm.srpg_bloco = bloco;
}

/** Escreve um `ATUALIZAR_FRONTMATTER` via `processFrontMatter` (no Obsidian: `app.fileManager.processFrontMatter`). */
export async function escreverFrontmatterKF(storage: Pick<StorageAdapter, "processFrontMatter">, payload: FrontmatterUpdatePayload): Promise<void> {
	await storage.processFrontMatter(payload.notaPath, (fm) => aplicarCamposKF(fm, payload));
}

/** Recompensa `srpg_dominio`: escrita monotônica no frontmatter (DELTA_SPEC §6.1.4). */
export async function escreverDominioKF(storage: Pick<StorageAdapter, "processFrontMatter">, notaPath: string, valorFinal: number): Promise<void> {
	await storage.processFrontMatter(notaPath, (fm) => aplicarDominioMonotonico(fm, valorFinal));
}

/* -------------- Kumon-Feynman: texto da nota para a IA e imagens (DELTA_SPEC §3.6) -------------- */

/** Marcador inserido no lugar de imagens que a IA não consegue ler (provedores só de texto). */
export const MARCADOR_SEM_LEITURA_VISUAL = "[SEM_LEITURA_VISUAL]";

const EXTENSOES_DE_IMAGEM = new Set(["png", "jpg", "jpeg", "gif", "bmp", "svg", "webp", "avif", "heic", "heif", "tif", "tiff", "ico"]);

/** Verificação real de embed: caminho do arquivo confirmado no vault ou `null` (ver `StorageAdapter.resolverEmbed`). */
export type ResolverEmbed = (linkpath: string, notaPath: string) => string | null;

function nomeArquivo(caminho: string): string {
	return caminho.split("/").pop() ?? caminho;
}

function extensaoDe(caminho: string): string {
	const nome = nomeArquivo(caminho);
	const ponto = nome.lastIndexOf(".");
	return ponto > 0 ? nome.slice(ponto + 1).toLowerCase() : "";
}

/**
 * Substitui cada embed `![[alvo]]` conforme a verificação REAL do arquivo:
 *  - imagem (confirmada ou não) e embed que não resolve ⇒ `[SEM_LEITURA_VISUAL]` (os provedores só leem texto);
 *  - nota `.md` confirmada ⇒ referência textual (a IA não vê a transclusão);
 *  - outro anexo confirmado (ex.: PDF) ⇒ referência textual sem conteúdo.
 */
function substituirEmbed(conteudo: string, notaPath: string, resolver: ResolverEmbed | undefined): string {
	const alvo = conteudo.split("|")[0].split("#")[0].trim();
	if (alvo === "") return MARCADOR_SEM_LEITURA_VISUAL;
	let destino: string | null = null;
	try {
		destino = resolver ? resolver(alvo, notaPath) : null;
	} catch {
		destino = null;
	}
	if (destino === null) return `${MARCADOR_SEM_LEITURA_VISUAL} (embed não encontrado: ${nomeArquivo(alvo)})`;
	const extensao = extensaoDe(destino);
	if (EXTENSOES_DE_IMAGEM.has(extensao)) return `${MARCADOR_SEM_LEITURA_VISUAL} (imagem: ${nomeArquivo(destino)})`;
	if (extensao === "md") return `[nota incorporada: ${nomeBase(destino)} — conteúdo não incluído]`;
	return `[anexo incorporado: ${nomeArquivo(destino)} — conteúdo não incluído]`;
}

/**
 * Texto de uma nota pronto para a IA: sem frontmatter e com toda imagem trocada por `[SEM_LEITURA_VISUAL]`
 * (embeds `![[...]]` verificados via `resolver`; imagens Markdown `![](...)` e `<img>` HTML sempre marcadas).
 */
export function prepararTextoParaIA(texto: string, notaPath: string, resolver?: ResolverEmbed): string {
	let saida = removerFrontMatter(typeof texto === "string" ? texto : "");
	saida = saida.replace(/!\[\[([^\]\n]*)\]\]/g, (_m, conteudo: string) => substituirEmbed(conteudo, notaPath, resolver));
	saida = saida.replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, MARCADOR_SEM_LEITURA_VISUAL);
	saida = saida.replace(/<img\b[^>]*>/gi, MARCADOR_SEM_LEITURA_VISUAL);
	return saida;
}

/* ------------------- Conteúdo multimodal para o Tutor (Fase 2) ------------ */

const MIME_POR_EXTENSAO: Readonly<Record<string, MimeImagem>> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
};

/** Base64 de bytes sem depender de `Buffer` (funciona no navegador e no Node). */
export function base64DeBytes(bytes: Uint8Array): string {
	let binario = "";
	const passo = 0x8000;
	for (let i = 0; i < bytes.length; i += passo) {
		binario += String.fromCharCode(...bytes.subarray(i, i + passo));
	}
	return btoa(binario);
}

export interface DepsConteudoMultimodal {
	/** Resolve o embed para o caminho real no vault (`null` = não encontrado). */
	resolver?: ResolverEmbed;
	/** Lê os bytes do arquivo de imagem (`null` = ilegível). */
	lerBinario?: (caminho: string) => Promise<Uint8Array | null>;
	/**
	 * Redimensiona a imagem (≤1280px, JPEG 0.82) no runtime real (canvas).
	 * Sem ele, a imagem vai no tamanho original quando couber no teto de 2 MiB.
	 */
	redimensionar?: (bytes: Uint8Array, mime: MimeImagem) => Promise<{ bytes: Uint8Array; mime: MimeImagem; larguraPx: number; alturaPx: number } | null>;
}

/**
 * Conteúdo multimodal de uma nota para o Tutor (substitui o
 * `[SEM_LEITURA_VISUAL]` do texto puro): o texto vira partes `texto` e cada
 * imagem resolvida vira uma parte `imagem` (≤1280px, JPEG 0.82 quando há
 * `redimensionar`, ≤2 MiB, máx. 4 por requisição). Imagens que não podem ser
 * lidas, excedem o teto ou passam do limite de 4 viram marcador textual com
 * o motivo — nunca quebram o turno.
 */
export async function prepararConteudoMultimodalParaIA(
	texto: string,
	notaPath: string,
	deps: DepsConteudoMultimodal = {},
): Promise<ParteConteudo[]> {
	const semFm = removerFrontMatter(typeof texto === "string" ? texto : "");
	const partes: ParteConteudo[] = [];
	let textoAtual = "";
	const descarregarTexto = (): void => {
		if (textoAtual !== "") {
			partes.push({ tipo: "texto", texto: textoAtual });
			textoAtual = "";
		}
	};
	let imagens = 0;
	const tratarImagem = async (alvo: string, origem: "embed" | "markdown" | "html"): Promise<void> => {
		const nome = nomeArquivo(alvo.split("|")[0].split("#")[0].trim());
		const destino = origem === "embed" && deps.resolver ? (() => { try { return deps.resolver?.(alvo, notaPath) ?? null; } catch { return null; } })() : origem === "embed" ? null : alvo;
		const extensao = extensaoDe(destino ?? "");
		const mime = MIME_POR_EXTENSAO[extensao];
		if (destino === null || mime === undefined) {
			textoAtual += `${MARCADOR_SEM_LEITURA_VISUAL} (imagem não encontrada: ${nome})`;
			return;
		}
		if (imagens >= MAX_IMAGENS) {
			textoAtual += `${MARCADOR_SEM_LEITURA_VISUAL} (imagem além do limite de ${MAX_IMAGENS} por requisição: ${nome})`;
			return;
		}
		const bytes = deps.lerBinario ? await deps.lerBinario(destino).catch(() => null) : null;
		if (bytes === null) {
			textoAtual += `${MARCADOR_SEM_LEITURA_VISUAL} (imagem ilegível: ${nome})`;
			return;
		}
		if (bytes.length > LIMITE_IMAGEM_BYTES) {
			textoAtual += `${MARCADOR_SEM_LEITURA_VISUAL} (imagem acima de 2 MiB: ${nome})`;
			return;
		}
		let final = { bytes, mime, larguraPx: undefined as number | undefined, alturaPx: undefined as number | undefined };
		if (deps.redimensionar) {
			const red = await deps.redimensionar(bytes, mime).catch(() => null);
			if (red !== null) final = { bytes: red.bytes, mime: red.mime, larguraPx: red.larguraPx, alturaPx: red.alturaPx };
		}
		descarregarTexto();
		partes.push({
			tipo: "imagem",
			mime: final.mime,
			image_base64: base64DeBytes(final.bytes),
			...(final.larguraPx !== undefined ? { larguraPx: final.larguraPx } : {}),
			...(final.alturaPx !== undefined ? { alturaPx: final.alturaPx } : {}),
		});
		imagens++;
	};

	const padrao = /(!\[\[([^\]\n]*)\]\])|(!\[[^\]\n]*\]\(([^)\n]*)\))|(<img\b[^>]*>)/gi;
	let ultimo = 0;
	let match: RegExpExecArray | null;
	while ((match = padrao.exec(semFm)) !== null) {
		textoAtual += semFm.slice(ultimo, match.index);
		if (match[2] !== undefined) await tratarImagem(match[2], "embed");
		else if (match[4] !== undefined) await tratarImagem(match[4], "markdown");
		else textoAtual += `${MARCADOR_SEM_LEITURA_VISUAL} (imagem HTML sem arquivo resolvível)`;
		ultimo = match.index + match[0].length;
	}
	textoAtual += semFm.slice(ultimo);
	descarregarTexto();
	return partes.length === 0 ? [{ tipo: "texto", texto: "" }] : partes;
}
