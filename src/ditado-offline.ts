/**
 * Ditado offline (v1.3.0, Fase 4 — PROMPT v55).
 *
 * O rascunho de áudio de uma sessão de Treino & Rotina vive fora do índice
 * do vault (`<plugin>/drafts/<sessionId>.draft_audio.bin` +
 * `.draft_audio.meta.json`), gravado via `Vault.adapter`:
 *
 * - Escrita SEMPRE via `.tmp` verificado: grava `<arquivo>.tmp`, relê e
 *   confere tamanho + checksum FNV-1a (e o JSON do meta), e SÓ ENTÃO promove
 *   (remove o final antigo, se houver, e renomeia o `.tmp`).
 * - Limite: 3_145_728 bytes (3 MiB, `LIMITE_AUDIO_BYTES`); acima disso a
 *   gravação é recusada sem escrever nada.
 * - TTL: 86_400_000 ms (24 h, via `createdAtMs` do meta); expirado é removido
 *   na recuperação.
 * - Recuperação (`carregarRascunho`): limpa órfãos/incompletos (só um lado do
 *   par, meta inválido, checksum divergente, `.tmp` sem final) SEM apagar um
 *   par íntegro em erro transitório — falha de LEITURA (não "ausente") nunca
 *   apaga nada: devolve `erro-transitorio` e os arquivos ficam intactos.
 *
 * O `sessionId` é validado (`[A-Za-z0-9_-]{1,64}`) para nunca virar caminho
 * (`/` e `..` são rejeitados). O adaptador é injetado (em produção, o
 * `Vault.adapter` via `main.ts`; nos testes, `VaultBinarioFalso`).
 */

import { LIMITE_AUDIO_BYTES } from "./types";

/** Limite do rascunho de áudio: 3 MiB. */
export const LIMITE_DITADO_BYTES = LIMITE_AUDIO_BYTES;
/** TTL do rascunho: 24 h. */
export const TTL_DITADO_MS = 86_400_000;
/** Gramática do `sessionId` usado nos nomes de arquivo. */
const SESSAO_ID_ARQUIVO_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

/** Adaptador binário mínimo (mesma forma do `AdaptadorBinario3D`). */
export interface AdaptadorBinarioDitado {
	exists(caminho: string): Promise<boolean>;
	readBinary(caminho: string): Promise<Uint8Array>;
	writeBinary(caminho: string, dados: Uint8Array): Promise<void>;
	remove(caminho: string): Promise<void>;
	rename(de: string, para: string): Promise<void>;
}

/** Metadados do rascunho (JSON; `checksumFnv1a` é o FNV-1a dos bytes). */
export interface MetaDitado {
	sessionId: string;
	tamanhoBytes: number;
	checksumFnv1a: string;
	criadoEmMs: number;
	duracaoMs: number | null;
	mime: string;
}

export type ResultadoRascunho =
	| { estado: "ok"; bytes: Uint8Array; meta: MetaDitado }
	| { estado: "ausente" }
	| { estado: "expirado" }
	| { estado: "incompleto" }
	| { estado: "corrompido" }
	| { estado: "erro-transitorio"; erro: string };

/** FNV-1a 32-bit sobre bytes brutos (mesmas constantes do `fnv1a32` de `engine-util`). */
export function fnv1a32Bytes(bytes: Uint8Array): string {
	let hash = 0x811c9dc5;
	for (const byte of bytes) {
		hash ^= byte;
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

function codificarTexto(texto: string): Uint8Array {
	return new TextEncoder().encode(texto);
}

function decodificarTexto(bytes: Uint8Array): string {
	return new TextDecoder().decode(bytes);
}

/** Caminhos do par (bin + meta) e dos `.tmp` de uma sessão. */
export function caminhosDitado(diretorio: string, sessionId: string): { bin: string; meta: string; binTmp: string; metaTmp: string } {
	const base = `${diretorio.replace(/\/$/, "")}/${sessionId}.draft_audio`;
	return { bin: `${base}.bin`, meta: `${base}.meta.json`, binTmp: `${base}.bin.tmp`, metaTmp: `${base}.meta.json.tmp` };
}

export interface DepsDitado {
	diretorioRascunhos: string;
	adapter: AdaptadorBinarioDitado;
	agoraMs?: () => number;
}

export class GerenciadorDitadoOffline {
	private readonly diretorio: string;
	private readonly adapter: AdaptadorBinarioDitado;
	private readonly agoraMs: () => number;

	constructor(deps: DepsDitado) {
		this.diretorio = deps.diretorioRascunhos;
		this.adapter = deps.adapter;
		this.agoraMs = deps.agoraMs ?? (() => Date.now());
	}

	/** O `sessionId` é seguro como nome de arquivo? */
	static sessaoValida(sessionId: string): boolean {
		return SESSAO_ID_ARQUIVO_REGEX.test(sessionId);
	}

	/** Há rascunho (par íntegro e dentro do TTL) para a sessão? */
	async temRascunho(sessionId: string, agoraMs: number = this.agoraMs()): Promise<boolean> {
		const r = await this.carregarRascunho(sessionId, agoraMs);
		return r.estado === "ok";
	}

	/**
	 * Grava o rascunho via `.tmp` verificado. Recusa sem escrever quando o
	 * tamanho passa do limite ou o `sessionId` é inválido. Se a verificação
	 * do `.tmp` falhar, os `.tmp` são removidos e nada é promovido.
	 */
	async salvarRascunho(
		sessionId: string,
		bytes: Uint8Array,
		opcoes: { criadoEmMs?: number; duracaoMs?: number | null; mime?: string } = {},
	): Promise<{ ok: true; tamanhoBytes: number } | { ok: false; motivo: string }> {
		if (!GerenciadorDitadoOffline.sessaoValida(sessionId)) return { ok: false, motivo: "sessao-invalida" };
		if (bytes.length > LIMITE_DITADO_BYTES) return { ok: false, motivo: "limite-excedido" };
		const caminhos = caminhosDitado(this.diretorio, sessionId);
		const meta: MetaDitado = {
			sessionId,
			tamanhoBytes: bytes.length,
			checksumFnv1a: fnv1a32Bytes(bytes),
			criadoEmMs: opcoes.criadoEmMs ?? this.agoraMs(),
			duracaoMs: opcoes.duracaoMs ?? null,
			mime: opcoes.mime ?? "audio/webm",
		};
		const metaTexto = JSON.stringify(meta);
		try {
			await this.adapter.writeBinary(caminhos.binTmp, bytes);
			await this.adapter.writeBinary(caminhos.metaTmp, codificarTexto(metaTexto));
		} catch (erro) {
			await this.removerSilencioso(caminhos.binTmp);
			await this.removerSilencioso(caminhos.metaTmp);
			return { ok: false, motivo: `escrita-tmp-falhou: ${erro instanceof Error ? erro.message : String(erro)}` };
		}
		// Verificação do `.tmp` ANTES de promover (tamanho + checksum + meta).
		try {
			const binLido = await this.adapter.readBinary(caminhos.binTmp);
			const metaLida = JSON.parse(decodificarTexto(await this.adapter.readBinary(caminhos.metaTmp))) as MetaDitado;
			if (binLido.length !== meta.tamanhoBytes || fnv1a32Bytes(binLido) !== meta.checksumFnv1a) throw new Error("checksum divergente");
			if (metaLida.sessionId !== sessionId || metaLida.tamanhoBytes !== meta.tamanhoBytes || metaLida.checksumFnv1a !== meta.checksumFnv1a) {
				throw new Error("meta divergente");
			}
		} catch (erro) {
			await this.removerSilencioso(caminhos.binTmp);
			await this.removerSilencioso(caminhos.metaTmp);
			return { ok: false, motivo: `verificacao-tmp-falhou: ${erro instanceof Error ? erro.message : String(erro)}` };
		}
		// Promoção: remove o final antigo (se houver) e renomeia o `.tmp`.
		try {
			if (await this.adapter.exists(caminhos.bin)) await this.adapter.remove(caminhos.bin);
			await this.adapter.rename(caminhos.binTmp, caminhos.bin);
			if (await this.adapter.exists(caminhos.meta)) await this.adapter.remove(caminhos.meta);
			await this.adapter.rename(caminhos.metaTmp, caminhos.meta);
		} catch (erro) {
			return { ok: false, motivo: `promocao-falhou: ${erro instanceof Error ? erro.message : String(erro)}` };
		}
		return { ok: true, tamanhoBytes: bytes.length };
	}

	/**
	 * Recuperação do rascunho de uma sessão. Limpa órfãos/incompletos
	 * (`.tmp` sem final, só um lado do par, meta inválido, checksum
	 * divergente, expirado) e NUNCA apaga um par íntegro em erro transitório
	 * de leitura (`erro-transitorio`).
	 */
	async carregarRascunho(sessionId: string, agoraMs: number = this.agoraMs()): Promise<ResultadoRascunho> {
		if (!GerenciadorDitadoOffline.sessaoValida(sessionId)) return { estado: "ausente" };
		const caminhos = caminhosDitado(this.diretorio, sessionId);
		let binExiste: boolean;
		let metaExiste: boolean;
		try {
			binExiste = await this.adapter.exists(caminhos.bin);
			metaExiste = await this.adapter.exists(caminhos.meta);
		} catch (erro) {
			return { estado: "erro-transitorio", erro: erro instanceof Error ? erro.message : String(erro) };
		}
		const tmpsExistem = await this.tmpsExistem(caminhos);
		if (!binExiste && !metaExiste) {
			// Sem par final: `.tmp` órfão (escrita interrompida) é removido.
			if (tmpsExistem) await this.removerTmps(caminhos);
			return { estado: "ausente" };
		}
		if (!binExiste || !metaExiste) {
			// Par incompleto: remove o lado existente e os `.tmp`.
			await this.removerSilencioso(caminhos.bin);
			await this.removerSilencioso(caminhos.meta);
			await this.removerTmps(caminhos);
			return { estado: "incompleto" };
		}
		let bytes: Uint8Array;
		let meta: MetaDitado;
		try {
			bytes = await this.adapter.readBinary(caminhos.bin);
			meta = JSON.parse(decodificarTexto(await this.adapter.readBinary(caminhos.meta))) as MetaDitado;
		} catch (erro) {
			// Erro TRANSITÓRIO de leitura: não apaga nada (o par pode estar íntegro).
			return { estado: "erro-transitorio", erro: erro instanceof Error ? erro.message : String(erro) };
		}
		if (meta.sessionId !== sessionId || meta.tamanhoBytes !== bytes.length || fnv1a32Bytes(bytes) !== meta.checksumFnv1a) {
			await this.removerSilencioso(caminhos.bin);
			await this.removerSilencioso(caminhos.meta);
			await this.removerTmps(caminhos);
			return { estado: "corrompido" };
		}
		if (typeof meta.criadoEmMs !== "number" || agoraMs - meta.criadoEmMs > TTL_DITADO_MS) {
			await this.removerSilencioso(caminhos.bin);
			await this.removerSilencioso(caminhos.meta);
			await this.removerTmps(caminhos);
			return { estado: "expirado" };
		}
		// Par íntegro: `.tmp` órfão (de uma gravação interrompida) pode ir embora.
		if (tmpsExistem) await this.removerTmps(caminhos);
		return { estado: "ok", bytes, meta };
	}

	/** Descarta o rascunho da sessão (par + `.tmp`); ausente não é erro. */
	async descartarRascunho(sessionId: string): Promise<void> {
		if (!GerenciadorDitadoOffline.sessaoValida(sessionId)) return;
		const caminhos = caminhosDitado(this.diretorio, sessionId);
		await this.removerSilencioso(caminhos.bin);
		await this.removerSilencioso(caminhos.meta);
		await this.removerTmps(caminhos);
	}

	/** Resumo do rascunho (para a UI) sem carregar os bytes. */
	async resumoRascunho(sessionId: string, agoraMs: number = this.agoraMs()): Promise<{ existe: boolean; tamanhoBytes: number; idadeMs: number } | null> {
		const r = await this.carregarRascunho(sessionId, agoraMs);
		if (r.estado !== "ok") return null;
		return { existe: true, tamanhoBytes: r.meta.tamanhoBytes, idadeMs: agoraMs - r.meta.criadoEmMs };
	}

	private async tmpsExistem(caminhos: ReturnType<typeof caminhosDitado>): Promise<boolean> {
		try {
			return (await this.adapter.exists(caminhos.binTmp)) || (await this.adapter.exists(caminhos.metaTmp));
		} catch {
			return false;
		}
	}

	private async removerTmps(caminhos: ReturnType<typeof caminhosDitado>): Promise<void> {
		await this.removerSilencioso(caminhos.binTmp);
		await this.removerSilencioso(caminhos.metaTmp);
	}

	private async removerSilencioso(caminho: string): Promise<void> {
		try {
			await this.adapter.remove(caminho);
		} catch {
			// ausente ou erro transitório: a recuperação não falha por isso
		}
	}
}
