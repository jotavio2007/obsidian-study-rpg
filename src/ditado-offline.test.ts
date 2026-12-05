// T2 — Fase 4: ditado offline: limite 3 MiB, TTL 24 h, gravação via `.tmp`
// verificado, recuperação que limpa órfãos/incompletos sem apagar par íntegro
// em erro transitório.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	LIMITE_DITADO_BYTES,
	TTL_DITADO_MS,
	caminhosDitado,
	fnv1a32Bytes,
	GerenciadorDitadoOffline,
	type AdaptadorBinarioDitado,
} from "./ditado-offline";
import { VaultBinarioFalso } from "./test-obsidian";

const DIR = ".obsidian/plugins/obsidian-study-rpg/drafts";
const SESSAO = "sessao-1";
const AGORA = 1_800_000_000_000;

function bytes(texto: string): Uint8Array {
	return new TextEncoder().encode(texto);
}

/** Adaptador que delega ao `VaultBinarioFalso` com falhas injetáveis. */
class AdaptadorComFalha implements AdaptadorBinarioDitado {
	constructor(
		private readonly base: VaultBinarioFalso,
		public falharLeitura = false,
		public corromperTmp = false,
	) {}

	exists(caminho: string): Promise<boolean> {
		return this.base.exists(caminho);
	}

	async readBinary(caminho: string): Promise<Uint8Array> {
		if (this.falharLeitura) throw new Error("falha transitória de leitura");
		return this.base.readBinary(caminho);
	}

	async writeBinary(caminho: string, dados: Uint8Array): Promise<void> {
		if (this.corromperTmp && caminho.endsWith(".tmp")) {
			const copia = new Uint8Array(dados);
			if (copia.length > 0) copia[0] = (copia[0] + 1) % 256;
			await this.base.writeBinary(caminho, copia);
			return;
		}
		await this.base.writeBinary(caminho, dados);
	}

	remove(caminho: string): Promise<void> {
		return this.base.remove(caminho);
	}

	rename(de: string, para: string): Promise<void> {
		return this.base.rename(de, para);
	}
}

describe("GerenciadorDitadoOffline — salvar e carregar", () => {
	it("salva via .tmp verificado e carrega o par íntegro", async () => {
		const vault = new VaultBinarioFalso();
		const g = new GerenciadorDitadoOffline({ diretorioRascunhos: DIR, adapter: vault, agoraMs: () => AGORA });
		const salvo = await g.salvarRascunho(SESSAO, bytes("audio de teste"), { criadoEmMs: AGORA, duracaoMs: 5000 });
		assert.deepEqual(salvo, { ok: true, tamanhoBytes: 14 });
		const caminhos = caminhosDitado(DIR, SESSAO);
		assert.equal(await vault.exists(caminhos.binTmp), false, "nenhum .tmp restante");
		assert.equal(await vault.exists(caminhos.metaTmp), false, "nenhum .tmp restante");
		const r = await g.carregarRascunho(SESSAO, AGORA);
		assert.equal(r.estado, "ok");
		if (r.estado === "ok") {
			assert.equal(new TextDecoder().decode(r.bytes), "audio de teste");
			assert.equal(r.meta.sessionId, SESSAO);
			assert.equal(r.meta.tamanhoBytes, 14);
			assert.equal(r.meta.checksumFnv1a, fnv1a32Bytes(bytes("audio de teste")));
			assert.equal(r.meta.criadoEmMs, AGORA);
			assert.equal(r.meta.duracaoMs, 5000);
		}
	});

	it("recusa áudio acima de 3 MiB sem escrever nada", async () => {
		const vault = new VaultBinarioFalso();
		const g = new GerenciadorDitadoOffline({ diretorioRascunhos: DIR, adapter: vault, agoraMs: () => AGORA });
		const grande = new Uint8Array(LIMITE_DITADO_BYTES + 1);
		const r = await g.salvarRascunho(SESSAO, grande, { criadoEmMs: AGORA });
		assert.deepEqual(r, { ok: false, motivo: "limite-excedido" });
		const caminhos = caminhosDitado(DIR, SESSAO);
		assert.equal(await vault.exists(caminhos.bin), false);
		assert.equal(await vault.exists(caminhos.meta), false);
		assert.equal(await vault.exists(caminhos.binTmp), false);
	});

	it("recusa sessionId com caminho (travessia de diretório)", async () => {
		const vault = new VaultBinarioFalso();
		const g = new GerenciadorDitadoOffline({ diretorioRascunhos: DIR, adapter: vault, agoraMs: () => AGORA });
		for (const id of ["../x", "a/b", "", "sessao com espaço"]) {
			const r = await g.salvarRascunho(id, bytes("x"), { criadoEmMs: AGORA });
			assert.deepEqual(r, { ok: false, motivo: "sessao-invalida" }, id);
		}
	});

	it(".tmp corrompido falha a verificação e nada é promovido", async () => {
		const vault = new VaultBinarioFalso();
		const adapter = new AdaptadorComFalha(vault, false, true);
		const g = new GerenciadorDitadoOffline({ diretorioRascunhos: DIR, adapter, agoraMs: () => AGORA });
		const r = await g.salvarRascunho(SESSAO, bytes("audio"), { criadoEmMs: AGORA });
		assert.equal(r.ok, false);
		if (!r.ok) assert.match(r.motivo, /verificacao-tmp-falhou/);
		const caminhos = caminhosDitado(DIR, SESSAO);
		assert.equal(await vault.exists(caminhos.bin), false);
		assert.equal(await vault.exists(caminhos.meta), false);
		assert.equal(await vault.exists(caminhos.binTmp), false, ".tmp removido após a falha");
	});
});

describe("GerenciadorDitadoOffline — TTL e recuperação", () => {
	it("expirado (24 h) é removido na recuperação", async () => {
		const vault = new VaultBinarioFalso();
		const g = new GerenciadorDitadoOffline({ diretorioRascunhos: DIR, adapter: vault, agoraMs: () => AGORA });
		await g.salvarRascunho(SESSAO, bytes("velho"), { criadoEmMs: AGORA - TTL_DITADO_MS - 1000 });
		const r = await g.carregarRascunho(SESSAO, AGORA);
		assert.equal(r.estado, "expirado");
		const caminhos = caminhosDitado(DIR, SESSAO);
		assert.equal(await vault.exists(caminhos.bin), false);
		assert.equal(await vault.exists(caminhos.meta), false);
	});

	it("dentro do TTL continua válido", async () => {
		const vault = new VaultBinarioFalso();
		const g = new GerenciadorDitadoOffline({ diretorioRascunhos: DIR, adapter: vault, agoraMs: () => AGORA });
		await g.salvarRascunho(SESSAO, bytes("novo"), { criadoEmMs: AGORA - TTL_DITADO_MS + 60_000 });
		assert.equal((await g.carregarRascunho(SESSAO, AGORA)).estado, "ok");
	});

	it("par incompleto (só o bin) é limpo sem erro", async () => {
		const vault = new VaultBinarioFalso();
		const g = new GerenciadorDitadoOffline({ diretorioRascunhos: DIR, adapter: vault, agoraMs: () => AGORA });
		const caminhos = caminhosDitado(DIR, SESSAO);
		await vault.writeBinary(caminhos.bin, bytes("orfao"));
		const r = await g.carregarRascunho(SESSAO, AGORA);
		assert.equal(r.estado, "incompleto");
		assert.equal(await vault.exists(caminhos.bin), false);
	});

	it(".tmp órfão sem par final é removido e devolve ausente", async () => {
		const vault = new VaultBinarioFalso();
		const g = new GerenciadorDitadoOffline({ diretorioRascunhos: DIR, adapter: vault, agoraMs: () => AGORA });
		const caminhos = caminhosDitado(DIR, SESSAO);
		await vault.writeBinary(caminhos.binTmp, bytes("tmp orfao"));
		const r = await g.carregarRascunho(SESSAO, AGORA);
		assert.equal(r.estado, "ausente");
		assert.equal(await vault.exists(caminhos.binTmp), false);
	});

	it("bytes adulterados após a gravação são detectados como corrompidos e removidos", async () => {
		const vault = new VaultBinarioFalso();
		const g = new GerenciadorDitadoOffline({ diretorioRascunhos: DIR, adapter: vault, agoraMs: () => AGORA });
		await g.salvarRascunho(SESSAO, bytes("integro"), { criadoEmMs: AGORA });
		const caminhos = caminhosDitado(DIR, SESSAO);
		await vault.writeBinary(caminhos.bin, bytes("adulterado"));
		const r = await g.carregarRascunho(SESSAO, AGORA);
		assert.equal(r.estado, "corrompido");
		assert.equal(await vault.exists(caminhos.bin), false);
	});

	it("erro transitório de leitura NÃO apaga o par íntegro", async () => {
		const vault = new VaultBinarioFalso();
		const adapter = new AdaptadorComFalha(vault);
		const g = new GerenciadorDitadoOffline({ diretorioRascunhos: DIR, adapter, agoraMs: () => AGORA });
		await g.salvarRascunho(SESSAO, bytes("integro"), { criadoEmMs: AGORA });
		adapter.falharLeitura = true;
		const r = await g.carregarRascunho(SESSAO, AGORA);
		assert.equal(r.estado, "erro-transitorio");
		const caminhos = caminhosDitado(DIR, SESSAO);
		assert.equal(await vault.exists(caminhos.bin), true, "par íntegro preservado");
		assert.equal(await vault.exists(caminhos.meta), true, "par íntegro preservado");
		adapter.falharLeitura = false;
		assert.equal((await g.carregarRascunho(SESSAO, AGORA)).estado, "ok");
	});

	it("descartar remove o par e o resumo reflete a ausência", async () => {
		const vault = new VaultBinarioFalso();
		const g = new GerenciadorDitadoOffline({ diretorioRascunhos: DIR, adapter: vault, agoraMs: () => AGORA });
		await g.salvarRascunho(SESSAO, bytes("x"), { criadoEmMs: AGORA });
		assert.equal((await g.resumoRascunho(SESSAO, AGORA))?.tamanhoBytes, 1);
		await g.descartarRascunho(SESSAO);
		assert.equal(await g.resumoRascunho(SESSAO, AGORA), null);
	});

	it("fnv1a32Bytes é determinístico", () => {
		assert.equal(fnv1a32Bytes(bytes("abc")), fnv1a32Bytes(bytes("abc")));
		assert.notEqual(fnv1a32Bytes(bytes("abc")), fnv1a32Bytes(bytes("abd")));
	});
});
