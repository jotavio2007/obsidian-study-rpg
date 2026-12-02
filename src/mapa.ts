/**
 * Aba Mapa (SPEC §4.4): árvore de pré-requisitos. Módulo puro.
 *
 *  - **Bloqueado**: algum pré-requisito tem `nivel_dominio < 2` (pré-requisito ausente conta como nível 0);
 *  - **Dominado**: sem pré-requisito pendente e `nivel_dominio >= 2`;
 *  - **Disponível**: os demais.
 * Nunca lança: pré-requisito apagado/movido vira um item com o badge "⚠ Ausente" (e a UI oferece removê-lo).
 */

import { NIVEL_DOMINADO } from "./math";
import { caminhoDoPrerequisito, type NotaEstudo, type ResolverLink } from "./notas";

export type StatusMapa = "bloqueado" | "disponivel" | "dominado";
export type EstadoPrerequisito = "ok" | "ausente" | "ilegivel";

export interface PrerequisitoMapa {
	caminho: string;
	titulo: string;
	/** Pré-requisito ausente ou ilegível conta como nível 0. */
	nivelDominio: number;
	estado: EstadoPrerequisito;
	/** `nivel_dominio < 2`. */
	pendente: boolean;
}

export interface ItemMapa {
	nota: NotaEstudo;
	status: StatusMapa;
	prerequisitos: PrerequisitoMapa[];
	/** Tamanho da maior cadeia de pré-requisitos (ordena a lista na ordem do "programa"). */
	profundidade: number;
}

export interface Mapa {
	bloqueados: ItemMapa[];
	disponiveis: ItemMapa[];
	dominados: ItemMapa[];
	total: number;
}

/** Como o motor resolveu um pré-requisito que NÃO está entre as notas cadastradas. */
export type ResolucaoExterna =
	| { estado: "ok"; nivelDominio: number; titulo?: string }
	| { estado: "ausente" }
	| { estado: "ilegivel" };

function tituloDe(nota: NotaEstudo): string {
	return nota.topico ?? nota.titulo;
}

function tituloDoCaminho(caminho: string): string {
	return (caminho.split("/").pop() ?? caminho).replace(/\.md$/i, "");
}

/** Pré-requisitos (sem autorreferência) de uma nota, já normalizados. */
export function prerequisitosDe(nota: NotaEstudo): string[] {
	return nota.prerequisitos.filter((caminho) => caminho !== nota.path);
}

/** Caminhos citados como pré-requisito que não estão entre as notas cadastradas (o motor precisa resolvê-los). */
export function caminhosExternos(notas: readonly NotaEstudo[]): string[] {
	const conhecidos = new Set(notas.map((n) => n.path));
	const externos = new Set<string>();
	for (const nota of notas) {
		for (const caminho of prerequisitosDe(nota)) if (!conhecidos.has(caminho)) externos.add(caminho);
	}
	return [...externos];
}

/** Maior cadeia de pré-requisitos entre notas cadastradas; ciclos são cortados (nunca recursão infinita). */
function calcularProfundidades(notas: readonly NotaEstudo[]): Map<string, number> {
	const porCaminho = new Map(notas.map((n) => [n.path, n]));
	const memo = new Map<string, number>();
	const visitar = (caminho: string, pilha: Set<string>): number => {
		const guardado = memo.get(caminho);
		if (guardado !== undefined) return guardado;
		const nota = porCaminho.get(caminho);
		if (!nota || pilha.has(caminho)) return 0;
		pilha.add(caminho);
		let maior = 0;
		for (const pre of prerequisitosDe(nota)) maior = Math.max(maior, 1 + visitar(pre, pilha));
		pilha.delete(caminho);
		memo.set(caminho, maior);
		return maior;
	};
	for (const nota of notas) visitar(nota.path, new Set());
	return memo;
}

export function classificar(nota: NotaEstudo, prerequisitos: PrerequisitoMapa[]): StatusMapa {
	if (prerequisitos.some((p) => p.pendente)) return "bloqueado";
	return nota.nivelDominio >= NIVEL_DOMINADO ? "dominado" : "disponivel";
}

export function montarMapa(notas: readonly NotaEstudo[], externos: ReadonlyMap<string, ResolucaoExterna>): Mapa {
	const porCaminho = new Map(notas.map((n) => [n.path, n]));
	const profundidades = calcularProfundidades(notas);

	const itens: ItemMapa[] = notas.map((nota) => {
		const prerequisitos: PrerequisitoMapa[] = prerequisitosDe(nota).map((caminho): PrerequisitoMapa => {
			const cadastrada = porCaminho.get(caminho);
			if (cadastrada) {
				return {
					caminho,
					titulo: tituloDe(cadastrada),
					nivelDominio: cadastrada.nivelDominio,
					estado: "ok",
					pendente: cadastrada.nivelDominio < NIVEL_DOMINADO,
				};
			}
			const externo = externos.get(caminho);
			if (externo && externo.estado === "ok") {
				return {
					caminho,
					titulo: externo.titulo ?? tituloDoCaminho(caminho),
					nivelDominio: externo.nivelDominio,
					estado: "ok",
					pendente: externo.nivelDominio < NIVEL_DOMINADO,
				};
			}
			// Ausente (arquivo movido/apagado) ou ilegível: nível 0 ⇒ continua bloqueando o tópico.
			return {
				caminho,
				titulo: tituloDoCaminho(caminho),
				nivelDominio: 0,
				estado: externo && externo.estado === "ausente" ? "ausente" : "ilegivel",
				pendente: true,
			};
		});
		return { nota, status: classificar(nota, prerequisitos), prerequisitos, profundidade: profundidades.get(nota.path) ?? 0 };
	});

	const ordenar = (a: ItemMapa, b: ItemMapa): number =>
		(a.nota.materia ?? "").localeCompare(b.nota.materia ?? "") ||
		a.profundidade - b.profundidade ||
		tituloDe(a.nota).localeCompare(tituloDe(b.nota)) ||
		a.nota.path.localeCompare(b.nota.path);
	itens.sort(ordenar);

	return {
		bloqueados: itens.filter((i) => i.status === "bloqueado"),
		disponiveis: itens.filter((i) => i.status === "disponivel"),
		dominados: itens.filter((i) => i.status === "dominado"),
		total: itens.length,
	};
}

/**
 * Remove de uma lista BRUTA de `prerequisitos` (como está no YAML) as entradas que apontam para `alvo`, preservando
 * as demais intactas. Com `resolver`, um `[[link]]` que resolve para uma nota EXISTENTE nunca é confundido com o
 * caminho ausente (mesma resolução usada pelo Mapa).
 */
export function removerPrerequisitoDaLista(bruto: unknown, alvo: string, resolver?: ResolverLink, origem = ""): unknown[] {
	const lista = Array.isArray(bruto) ? bruto : typeof bruto === "string" ? [bruto] : [];
	return lista.filter((item) => !(typeof item === "string" && caminhoDoPrerequisito(item, resolver, origem) === alvo));
}
