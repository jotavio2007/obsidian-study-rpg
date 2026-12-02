/**
 * Gerador de trilha por lista (SPEC §4.4). Módulo puro: fala com o vault só através de `StorageAdapter`.
 *
 * O usuário cola uma lista ordenada de tópicos (1 por linha); cada tópico vira uma nota encadeada ao anterior
 * por `prerequisitos`. Notas que já existem são REUTILIZADAS (só `prerequisitos` é atualizado) e nunca duplicadas.
 */

import { montarNota } from "./frontmatter";
import {
	contemTraversal,
	ehUrlHttp,
	limparTexto,
	nomeMateriaValido,
	regraDaPasta,
} from "./notas";
import type { Dificuldade, FrontMatter, Notificar, RegraPasta, StorageAdapter } from "./types";
import { descreverErro } from "./util";

/**
 * `slugify(topico)`: (a) minúsculas; (b) NFD removendo diacríticos; (c) remove os caracteres inválidos
 * `< > : " / \ | ? *`; (d) espaços e underscores viram `-`; (e) colapsa `-` repetidos e remove as bordas.
 */
export function slugify(topico: string): string {
	return topico
		.toLowerCase()
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[<>:"/\\|?*]/g, "")
		.replace(/[\s_]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^-+|-+$/g, "");
}

/** Pasta de destino normalizada (sem barras sobrando, sem caracteres inválidos). `null` se tentar sair do vault (`..`). */
export function normalizarPastaDestino(pasta: string): string | null {
	if (contemTraversal(pasta)) return null;
	return pasta
		.replace(/\\/g, "/")
		.split("/")
		.map((segmento) => segmento.replace(/[<>:"|?*]/g, "").trim())
		.filter((segmento) => segmento !== "" && segmento !== ".")
		.join("/");
}

export function caminhoDaNota(pasta: string, nome: string): string {
	return pasta === "" ? `${nome}.md` : `${pasta}/${nome}.md`;
}

/** Linhas não vazias (com `trim`) deduplicadas mantendo a ordem da primeira ocorrência. */
export function extrairTopicos(lista: string): string[] {
	const linhas = lista
		.split(/\r?\n/)
		.map((linha) => linha.trim())
		.filter((linha) => linha !== "");
	return [...new Set(linhas)];
}

export interface EntradaTrilha {
	lista: string;
	pasta: string;
	materia: string;
	dificuldade: Dificuldade;
	/** Vazio ⇒ herda da regra de pasta correspondente (se houver). */
	notebookUrl: string;
	regrasPasta: readonly RegraPasta[];
	hoje: string;
}

export type StatusItemTrilha = "criada" | "reutilizada" | "rejeitada" | "erro";

export interface ItemTrilha {
	titulo: string;
	status: StatusItemTrilha;
	caminho: string | null;
	motivo?: string;
}

export interface ResultadoTrilha {
	/** Lista vazia/só espaços, ou entrada inválida: nada foi criado. */
	abortada: boolean;
	pasta: string;
	materia: string;
	itens: ItemTrilha[];
	criadas: number;
	reutilizadas: number;
	rejeitadas: number;
	erros: number;
}

/** Resultado "nada foi criado" (lista vazia, entrada inválida ou plugin bloqueado). */
export function trilhaAbortada(pasta = "", materia = ""): ResultadoTrilha {
	return { abortada: true, pasta, materia, itens: [], criadas: 0, reutilizadas: 0, rejeitadas: 0, erros: 0 };
}

/** Cria a pasta (e os pais) via `createFolder`, um nível por vez, só onde ainda não existe. */
export async function garantirPasta(storage: StorageAdapter, pasta: string): Promise<void> {
	if (pasta === "") return;
	let acumulado = "";
	for (const segmento of pasta.split("/")) {
		acumulado = acumulado === "" ? segmento : `${acumulado}/${segmento}`;
		if (!(await storage.fileExists(acumulado))) await storage.createFolder(acumulado);
	}
}

export async function gerarTrilha(storage: StorageAdapter, entrada: EntradaTrilha, avisar: Notificar): Promise<ResultadoTrilha> {
	const topicos = extrairTopicos(entrada.lista);
	if (topicos.length === 0) {
		avisar("Study RPG: cole ao menos um tópico (1 por linha) para gerar a trilha. Nenhum arquivo foi criado.");
		return trilhaAbortada();
	}

	const pasta = normalizarPastaDestino(entrada.pasta);
	if (pasta === null) {
		avisar("Study RPG: a pasta de destino não pode conter “..”. Nenhum arquivo foi criado.");
		return trilhaAbortada();
	}

	// A regra da pasta fornece matéria e caderno quando o usuário não informou.
	const regra = regraDaPasta(caminhoDaNota(pasta, "x"), entrada.regrasPasta);
	const materia = limparTexto(entrada.materia) ?? (regra ? limparTexto(regra.materia) : null);
	if (materia === null || !nomeMateriaValido(materia)) {
		avisar("Study RPG: informe a matéria da trilha. Nenhum arquivo foi criado.");
		return trilhaAbortada(pasta);
	}

	const urlInformada = entrada.notebookUrl.trim();
	if (urlInformada !== "" && !ehUrlHttp(urlInformada)) {
		avisar("Study RPG: o link do NotebookLM deve começar com http:// ou https://. Nenhum arquivo foi criado.");
		return trilhaAbortada(pasta, materia);
	}
	const notebookUrl = urlInformada !== "" ? urlInformada : ((regra ? limparTexto(regra.notebookUrl) : null) ?? "");

	try {
		await garantirPasta(storage, pasta); // pasta inexistente: criada recursivamente ANTES das notas
	} catch (erro) {
		avisar(`Study RPG: não foi possível criar a pasta "${pasta}" (${descreverErro(erro)}). Nenhum arquivo foi criado.`);
		return trilhaAbortada(pasta, materia);
	}

	const resultado: ResultadoTrilha = { abortada: false, pasta, materia, itens: [], criadas: 0, reutilizadas: 0, rejeitadas: 0, erros: 0 };
	const usadosNoLote = new Set<string>();
	let anterior: string | null = null;

	for (const titulo of topicos) {
		const slug = slugify(titulo);
		if (slug === "") {
			// Rejeita só este tópico; os demais seguem (nunca cria um arquivo com nome inválido).
			resultado.itens.push({ titulo, status: "rejeitada", caminho: null, motivo: "o título não gera um nome de arquivo válido" });
			resultado.rejeitadas++;
			avisar(`Study RPG: o tópico “${titulo}” foi ignorado — o título não gera um nome de arquivo válido.`);
			continue;
		}

		// Sufixos -2, -3… SÓ quando dois títulos distintos DESTA lista geram o mesmo slug.
		let nome = slug;
		let caminho = caminhoDaNota(pasta, nome);
		for (let n = 2; usadosNoLote.has(caminho); n++) {
			nome = `${slug}-${n}`;
			caminho = caminhoDaNota(pasta, nome);
		}
		usadosNoLote.add(caminho);

		const prerequisitos = anterior === null ? [] : [anterior];
		try {
			if (await storage.fileExists(caminho)) {
				// Reutiliza a nota existente: atualiza APENAS `prerequisitos`, sem tocar no corpo nem nas demais chaves.
				await storage.processFrontMatter(caminho, (fm) => {
					fm.prerequisitos = prerequisitos;
				});
				resultado.itens.push({ titulo, status: "reutilizada", caminho });
				resultado.reutilizadas++;
			} else {
				const frontmatter: FrontMatter = {
					materia,
					topico: titulo,
					dificuldade: entrada.dificuldade,
					nivel_dominio: 0,
					ultima_revisao: entrada.hoje,
					ultima_avaliacao_decaimento: null,
					ultima_sessao_id: null,
					prerequisitos,
					notebook_url: notebookUrl,
				};
				await storage.writeFile(caminho, montarNota(frontmatter, `# ${titulo}\n`));
				resultado.itens.push({ titulo, status: "criada", caminho });
				resultado.criadas++;
			}
			anterior = caminho; // o próximo item válido aponta para este
		} catch (erro) {
			const motivo = descreverErro(erro);
			resultado.itens.push({ titulo, status: "erro", caminho, motivo });
			resultado.erros++;
			avisar(`Study RPG: não foi possível processar “${titulo}” (${motivo}).`);
		}
	}

	return resultado;
}

/** Resumo para o toast final. */
export function resumirTrilha(r: ResultadoTrilha): string {
	if (r.abortada) return "Nenhuma nota foi criada.";
	const partes = [`${r.criadas} criada(s)`, `${r.reutilizadas} reutilizada(s)`];
	if (r.rejeitadas > 0) partes.push(`${r.rejeitadas} ignorada(s)`);
	if (r.erros > 0) partes.push(`${r.erros} com erro`);
	return `Trilha gerada em “${r.pasta || "/"}”: ${partes.join(", ")}.`;
}
