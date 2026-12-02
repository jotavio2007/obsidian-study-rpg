/** Utilitários mínimos compartilhados (puros, sem Obsidian). */

export function descreverErro(erro: unknown): string {
	return erro instanceof Error ? erro.message : String(erro);
}

export function temPropriedade(objeto: object, chave: string): boolean {
	return Object.prototype.hasOwnProperty.call(objeto, chave);
}

export function ehObjeto(valor: unknown): valor is Record<string, unknown> {
	return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

export function esperar(ms: number): Promise<void> {
	return new Promise((resolver) => setTimeout(resolver, ms));
}
