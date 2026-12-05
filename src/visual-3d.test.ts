// Visualização 3D (v1.3.0, Fase 3): parsers/limites/segurança, identidade de
// bloco, XP visual via outbox, pool WebGL, download verificado e montagem.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { dispatch } from "./engine";
import { criarAmbienteKF } from "./test-helpers-kf";
import type { PendingEffect } from "./types";
import { ElementoFalso, VaultBinarioFalso, instalarDomFalso, setIcon } from "./test-obsidian";
import {
	BUNDLE_3DMOL,
	BUNDLE_THREE,
	GerenciadorBundles3D,
	RegistroBlocosDocumento,
	TETO_BUNDLE_BYTES,
	WebGLContextPool,
	analisarMol3d,
	analisarPdb,
	analisarSdf,
	analisarSim3d,
	analisarXyz,
	canonizarFonteBloco3d,
	carregarBiblioteca3d,
	chaveXpVisual,
	contarXpVisualNoDia,
	criarProcessadorBloco3D,
	derivarBlocoId,
	desmontarBloco3d,
	ehChaveXpVisual,
	extrairBlocos3dDoTexto,
	extrairDiaChaveXpVisual,
	extrairSdf3d,
	montarBloco3d,
	obterPoolWebGLGlobal,
	resolverBlocoIdExplicito,
	sha256Hex,
	validarSmiles,
	type Bundle3d,
	type DepsMontagem3d,
	type DepsPoolWebGL,
	type SlotWebGL,
} from "./visual-3d";

/** Digestão falsa determinística (FNV, 64 hex) — os testes NUNCA usam o SHA-256 real com bytes falsos. */
async function digestFalso(bytes: Uint8Array): Promise<string> {
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (const b of bytes) {
		h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
		h2 = Math.imul(h2 ^ b, 0x85ebca6b) >>> 0;
	}
	return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).repeat(4);
}

const XYZ_AGUA = `3
agua
O 0.000 0.000 0.000
H 0.757 0.586 0.000
H -0.757 0.586 0.000`;

const PDB_AGUA = [
	"ATOM      1  O   HOH A   1       0.000   0.000   0.000  1.00  0.00           O",
	"ATOM      2  H1  HOH A   1       0.757   0.586   0.000  1.00  0.00           H",
	"ATOM      3  H2  HOH A   1      -0.757   0.586   0.000  1.00  0.00           H",
].join("\n");

const SDF_AGUA = ["agua", "  test", "", "  3  0  0  0  0  0  0  0  0  0  0  0  0  0", "    0.0000    0.0000    0.0000 O   0  0", "    0.7570    0.5860    0.0000 H   0  0", "   -0.7570    0.5860    0.0000 H   0  0", "M  END"].join("\n");

describe("Bundles verificados — pinagem TOFU (valores reais, calculados do download)", () => {
	it("URLs imutáveis HTTPS, tamanhos <= 5 MiB e SHA-256 de 64 hex", () => {
		for (const bundle of [BUNDLE_3DMOL, BUNDLE_THREE]) {
			assert.ok(bundle.url.startsWith("https://"));
			assert.ok(bundle.bytes > 0 && bundle.bytes <= TETO_BUNDLE_BYTES);
			assert.match(bundle.sha256, /^[0-9a-f]{64}$/);
		}
		assert.equal(BUNDLE_3DMOL.url, "https://cdn.jsdelivr.net/npm/3dmol@2.4.2/build/3Dmol-min.js");
		assert.equal(BUNDLE_THREE.url, "https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.min.js");
	});

	it("tamanhos e hashes são os bytes baixados e conferidos em 2026-12-05 (jsdelivr == unpkg)", () => {
		assert.equal(BUNDLE_3DMOL.bytes, 513_564);
		assert.equal(BUNDLE_3DMOL.sha256, "06b6d2fc7d418e8bef62a32cca44373ff21b2b787bd377613dd4039394a4e9ff");
		assert.equal(BUNDLE_THREE.bytes, 691_648);
		assert.equal(BUNDLE_THREE.sha256, "08fd7545d13d2c7fb65ab691530a802dafefd638596501854f267d0fb13c39e7");
	});

	it("SHA-256 real confere com o vetor conhecido de 'abc'", async () => {
		assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	});
});

describe("Parsers mol3d — XYZ, PDB, SDF e SMILES", () => {
	it("XYZ válido: 3 átomos, sem perfil leve", () => {
		const r = analisarXyz(XYZ_AGUA);
		assert.equal(r.ok, true);
		if (r.ok) {
			assert.equal(r.valor.atomos.length, 3);
			assert.equal(r.valor.atomos[0].elemento, "O");
			assert.equal(r.valor.perfilLeve, false);
		}
	});

	it("XYZ rejeita contagem divergente, elemento desconhecido e coordenada não finita (1e999)", () => {
		assert.equal(analisarXyz("2\nc\nO 0 0 0").ok, false);
		assert.equal(analisarXyz("1\nc\nZz 0 0 0").ok, false);
		assert.equal(analisarXyz("1\nc\nO 1e999 0 0").ok, false);
		assert.equal(analisarXyz("1\nc\nO NaN 0 0").ok, false);
	});

	it("XYZ com > 2000 átomos é rejeitado; > 500 ativa o perfil leve", () => {
		const linhas = ["600", "muitos", ...Array.from({ length: 600 }, (_, i) => `H ${i}.0 0 0`)];
		const r = analisarXyz(linhas.join("\n"));
		assert.equal(r.ok, true);
		if (r.ok) assert.equal(r.valor.perfilLeve, true);
		const demais = ["2001", "muitos", ...Array.from({ length: 2001 }, (_, i) => `H ${i}.0 0 0`)];
		assert.equal(analisarXyz(demais.join("\n")).ok, false);
	});

	it("PDB válido (colunas fixas) e SDF válido (contagem na linha 4)", () => {
		const pdb = analisarPdb(PDB_AGUA);
		assert.equal(pdb.ok, true);
		if (pdb.ok) assert.equal(pdb.valor.atomos.length, 3);
		const sdf = analisarSdf(SDF_AGUA);
		assert.equal(sdf.ok, true);
		if (sdf.ok) assert.equal(sdf.valor.atomos[1].elemento, "H");
		assert.equal(analisarPdb("ATOM      1  O   HOH A   1       0.000   0.000   0.000  1.00  0.00           O").ok, true);
		assert.equal(analisarSdf("a\nb\nc\n  0  0").ok, false);
	});

	it("SMILES válido e inválidos (espaço, desbalanceado, vazio)", () => {
		assert.equal(validarSmiles("CCO").ok, true);
		assert.equal(validarSmiles("C C O").ok, false);
		assert.equal(validarSmiles("C(C").ok, false);
		assert.equal(validarSmiles("").ok, false);
		assert.equal(validarSmiles("CCO<script>").ok, false);
	});

	it("mol3d: cabeçalho id/formato/titulo, farejo de formato e propriedade desconhecida", () => {
		const r = analisarMol3d(`id: agua\nformato: xyz\ntitulo: Água\n${XYZ_AGUA}`);
		assert.equal(r.ok, true);
		if (r.ok) {
			assert.equal(r.valor.requisicao.blocoId, "agua");
			assert.equal(r.valor.titulo, "Água");
			assert.equal(r.valor.precisaResolverSmiles, false);
		}
		assert.equal(analisarMol3d(XYZ_AGUA).ok, true); // fareja xyz
		assert.equal(analisarMol3d(PDB_AGUA).ok, true); // fareja pdb
		assert.equal(analisarMol3d("formato: smiles\nCCO").ok, true);
		const smiles = analisarMol3d("formato: smiles\nCCO");
		assert.equal(smiles.ok && smiles.valor.precisaResolverSmiles, true);
		assert.equal(analisarMol3d("formato: xyz\nlixo").ok, false);
		assert.equal(analisarMol3d("desconhecido: 1\nCCO").ok, false);
		assert.equal(analisarMol3d("formato: smiles\nCCO").ok, true);
		assert.equal(analisarMol3d("id: ruim!\nformato: xyz\n" + XYZ_AGUA).ok, false);
	});

	it("mol3d rejeita texto > 100 KiB e <script>", () => {
		assert.equal(analisarMol3d(`formato: smiles\n${"C".repeat(102_401)}`).ok, false);
		assert.equal(analisarMol3d("formato: xyz\n<script>alert(1)</script>").ok, false);
	});
});

describe("Parser sim3d — JSON declarativo e segurança", () => {
	const cenaValida = JSON.stringify({ cena: { objetos: [{ forma: "esfera", posicao: [0, 0, 0], cor: "#ff0000" }], fundo: "#ffffff" } });

	it("cena válida e esquema (formas, vetores, cores, câmera)", () => {
		const r = analisarSim3d(cenaValida);
		assert.equal(r.ok, true);
		if (r.ok) {
			assert.equal(r.valor.cena.objetos.length, 1);
			assert.equal(r.valor.cena.objetos[0].forma, "esfera");
		}
		const comCamera = analisarSim3d(JSON.stringify({ blocoId: "cena1", cena: { objetos: [{ forma: "caixa", posicao: [1, 2, 3], tamanho: [1, 2, 3] }], camera: { posicao: [0, 0, 5], alvo: [0, 0, 0] } } }));
		assert.equal(comCamera.ok, true);
		if (comCamera.ok) assert.equal(comCamera.valor.requisicao.blocoId, "cena1");
	});

	it("rejeita JSON inválido, NaN/Infinity (1e999), <script> e código dinâmico", () => {
		assert.equal(analisarSim3d("{invalid").ok, false);
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: [{ forma: "esfera", posicao: [1e999, 0, 0] }] } })).ok, false);
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: [{ forma: "esfera", posicao: [0, 0, 0] }], titulo: "<script>x</script>" } })).ok, false);
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: [{ forma: "esfera", posicao: [0, 0, 0] }], titulo: "eval(1)" } })).ok, false);
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: [{ forma: "esfera", posicao: [0, 0, 0] }], titulo: "new Function(1)" } })).ok, false);
	});

	it("rejeita string > 100 KiB, profundidade > 10, array > 5000 e átomos > 2000", () => {
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: [], titulo: "x".repeat(102_401) } })).ok, false);
		let profundo: unknown = 1;
		for (let i = 0; i < 12; i++) profundo = [profundo];
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: profundo } })).ok, false);
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: Array.from({ length: 5001 }, () => ({ forma: "esfera", posicao: [0, 0, 0] })) } })).ok, false);
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: [], atomos: Array.from({ length: 2001 }, () => ({})) } })).ok, false);
	});

	it("rejeita propriedades desconhecidas (topo, cena, objeto, câmera)", () => {
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: [] }, surpresa: 1 })).ok, false);
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: [], camera: { zoom: 2 } } })).ok, false);
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: [{ forma: "esfera", posicao: [0, 0, 0], massa: 5 }] } })).ok, false);
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: [{ forma: "cone", posicao: [0, 0, 0] }] } })).ok, false);
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: [{ forma: "esfera", posicao: [0, 0] }] } })).ok, false);
		assert.equal(analisarSim3d(JSON.stringify({ cena: { objetos: [{ forma: "esfera", posicao: [0, 0, 0], cor: "vermelho" }] } })).ok, false);
	});
});

describe("Identidade de bloco (blocoId)", () => {
	it("ID explícito: gramática ^[a-zA-Z0-9_-]{1,48}$", () => {
		assert.equal(resolverBlocoIdExplicito("agua-1_x").ok, true);
		assert.equal(resolverBlocoIdExplicito("ruim!").ok, false);
		assert.equal(resolverBlocoIdExplicito("x".repeat(49)).ok, false);
		assert.equal(resolverBlocoIdExplicito("").ok, false);
		assert.equal(resolverBlocoIdExplicito(42).ok, false);
	});

	it("canonização remove linhas id:/blocoId: — blocos idênticos têm o mesmo hash", async () => {
		const a = await derivarBlocoId(canonizarFonteBloco3d("id: a\nformato: xyz\n" + XYZ_AGUA), 0, digestFalso);
		const b = await derivarBlocoId(canonizarFonteBloco3d("id: b\nformato: xyz\n" + XYZ_AGUA), 0, digestFalso);
		assert.equal(a, b);
		assert.match(a ?? "", /^[0-9a-f]{12}:0$/);
	});

	it("IDs derivados: ocorrência 0/1 para blocos idênticos no mesmo doc, em ordem", async () => {
		const texto = ["```mol3d", XYZ_AGUA, "```", "", "```mol3d", XYZ_AGUA, "```"].join("\n");
		const blocos = extrairBlocos3dDoTexto(texto);
		assert.equal(blocos.length, 2);
		assert.equal(blocos[0].lineStart, 1);
		assert.equal(blocos[1].lineStart, 9);
		const registro = await RegistroBlocosDocumento.construir("nota.md", blocos, digestFalso);
		assert.ok(registro);
		const id0 = registro?.obterDerivado(1);
		const id1 = registro?.obterDerivado(9);
		assert.ok(id0 && id1 && id0 !== id1);
		assert.ok(id0?.endsWith(":0"));
		assert.ok(id1?.endsWith(":1"));
		assert.equal(registro?.obterDerivado(99), null);
	});

	it("ID explícito duplicado no mesmo doc falha; em docs diferentes, passa", async () => {
		const registro = await RegistroBlocosDocumento.construir("nota.md", [], digestFalso);
		assert.ok(registro);
		assert.equal(registro?.registrarExplicito("agua"), true);
		assert.equal(registro?.registrarExplicito("agua"), false);
		assert.equal(registro?.registrarExplicito("outro"), true);
		const outro = await RegistroBlocosDocumento.construir("outra.md", [], digestFalso);
		assert.equal(outro?.registrarExplicito("agua"), true);
	});
});

describe("XP visual — chave, contagem e motor (outbox)", () => {
	it("chave visual:<docId>:<blocoId>:<YYYY-MM-DD> e extração do dia", () => {
		const chave = chaveXpVisual("nota.md", "agua", "2026-12-05");
		assert.equal(chave, "visual:nota.md:agua:2026-12-05");
		assert.equal(ehChaveXpVisual(chave), true);
		assert.equal(extrairDiaChaveXpVisual(chave), "2026-12-05");
		assert.equal(ehChaveXpVisual("sessao:XP_BONUS"), false);
		assert.equal(contarXpVisualNoDia([chave, "visual:nota.md:b2:2026-12-05", "visual:nota.md:agua:2026-12-06"], "2026-12-05"), 2);
	});

	it("dispatch REGISTRAR_VISUALIZACAO_3D enfileira APLICAR_RECOMPENSA xp=5 GLOBAL", () => {
		const res = dispatch(null, null, [], { recompensasAplicadasIds: [] }, { tipo: "REGISTRAR_VISUALIZACAO_3D", docId: "nota.md", blocoId: "agua", diaCivil: "2026-12-05" }, { generateId: () => "efeito-1" });
		assert.equal(res.stateChanged, true);
		assert.equal(res.nextOutbox.length, 1);
		const efeito = res.nextOutbox[0];
		assert.equal(efeito.tipo, "APLICAR_RECOMPENSA");
		if (efeito.tipo === "APLICAR_RECOMPENSA") {
			assert.equal(efeito.recompensaChave, "visual:nota.md:agua:2026-12-05");
			assert.deepEqual(efeito.payload, { campo: "xp", xpDelta: 5 });
			assert.equal(efeito.scope, "GLOBAL");
		}
		assert.ok(res.effects.some((e) => e.tipo === "PROCESSAR_OUTBOX"));
	});

	it("1/bloco/dia: repetir o mesmo bloco não enfileira de novo", () => {
		const primeira = dispatch(null, null, [], { recompensasAplicadasIds: [] }, { tipo: "REGISTRAR_VISUALIZACAO_3D", docId: "nota.md", blocoId: "agua", diaCivil: "2026-12-05" }, { generateId: () => "efeito-1" });
		const segunda = dispatch(null, null, primeira.nextOutbox, { recompensasAplicadasIds: primeira.nextRecompensasAplicadasIds }, { tipo: "REGISTRAR_VISUALIZACAO_3D", docId: "nota.md", blocoId: "agua", diaCivil: "2026-12-05" }, { generateId: () => "efeito-2" });
		assert.equal(segunda.stateChanged, false);
		assert.equal(segunda.nextOutbox.length, 1);
	});

	it("teto 5/dia no motor: o 6º bloco distinto no mesmo dia é recusado; noutro dia, passa", () => {
		let outbox: PendingEffect[] = [];
		let aplicadas: string[] = [];
		for (let i = 1; i <= 5; i++) {
			const res = dispatch(null, null, outbox, { recompensasAplicadasIds: aplicadas }, { tipo: "REGISTRAR_VISUALIZACAO_3D", docId: "nota.md", blocoId: `b${i}`, diaCivil: "2026-12-05" }, { generateId: () => `efeito-${i}` });
			assert.equal(res.stateChanged, true, `bloco ${i}`);
			outbox = res.nextOutbox;
			aplicadas = res.nextRecompensasAplicadasIds;
		}
		const sexta = dispatch(null, null, outbox, { recompensasAplicadasIds: aplicadas }, { tipo: "REGISTRAR_VISUALIZACAO_3D", docId: "nota.md", blocoId: "b6", diaCivil: "2026-12-05" }, { generateId: () => "efeito-6" });
		assert.equal(sexta.stateChanged, false);
		assert.equal(sexta.nextOutbox.length, 5);
		const outroDia = dispatch(null, null, outbox, { recompensasAplicadasIds: aplicadas }, { tipo: "REGISTRAR_VISUALIZACAO_3D", docId: "nota.md", blocoId: "b6", diaCivil: "2026-12-06" }, { generateId: () => "efeito-7" });
		assert.equal(outroDia.stateChanged, true);
		assert.equal(outroDia.nextOutbox.length, 6);
	});
});

describe("Resolução de SMILES — resposta de POST /v1/chem/3d", () => {
	it("SDF do PubChem/cache vira renderização; catálogo local sem coordenadas explica o limite", () => {
		assert.deepEqual(extrairSdf3d({ ok: true, fonte: "pubchem", sdf: SDF_AGUA }), { ok: true, sdf: SDF_AGUA, fonte: "pubchem" });
		assert.deepEqual(extrairSdf3d({ ok: true, fonte: "cache", sdf: SDF_AGUA }), { ok: true, sdf: SDF_AGUA, fonte: "cache" });
		const semCoord = extrairSdf3d({ ok: true, fonte: "common_molecules", molecula: { nome: "Água", smiles: "O" } });
		assert.equal(semCoord.ok, false);
		if (!semCoord.ok) assert.equal(semCoord.codigo, "SEM_COORDENADAS");
	});

	it("PUBCHEM_BLOQUEADO (privado/local) tem mensagem legível; erro genérico repassa o motivo", () => {
		const bloqueado = extrairSdf3d({ ok: false, codigo: "PUBCHEM_BLOQUEADO", erro: "consulta externa ao PubChem bloqueada (privado ou modo local)" });
		assert.equal(bloqueado.ok, false);
		if (!bloqueado.ok) {
			assert.equal(bloqueado.codigo, "PUBCHEM_BLOQUEADO");
			assert.match(bloqueado.erro, /privado ou modo local/);
		}
		assert.equal(extrairSdf3d({ ok: false, codigo: "PUBCHEM_UNAVAILABLE", erro: "PubChem indisponível" }).ok, false);
		assert.equal(extrairSdf3d(null).ok, false);
	});
});

describe("WebGLContextPool — máx. 2 ativos, snapshot, restauração, loseContext", () => {
	function criarPoolFalso() {
		const perdidos: unknown[] = [];
		const eventos: string[] = [];
		let agora = 1000;
		const criar = (canvas: unknown, tipo: "webgl" | "webgl2") => ({ canvas, tipo });
		const callbacks = (id: string) => ({
			aoDescartarCena: () => {
				eventos.push(`dispose:${id}`);
			},
			aoRenderizarQuadro: () => {
				eventos.push(`quadro:${id}`);
			},
			aoRestaurar: () => {
				eventos.push(`render:${id}`);
			},
			aoSuspender: () => {
				eventos.push(`suspender:${id}`);
			},
			aoRetomar: () => {
				eventos.push(`retomar:${id}`);
			},
		});
		const pool = new WebGLContextPool({
			agoraMs: () => agora,
			criarContexto: criar,
			perderContexto: (ctx) => {
				perdidos.push(ctx);
			},
			gerarSnapshotPng: () => "data:image/png;base64,falso",
		});
		return { pool, perdidos, eventos, callbacks, avancar: (ms: number) => (agora += ms) };
	}

	it("máx. 2 ativos: o 3º suspende o menos prioritário (snapshot + dispose, SEM loseContext)", async () => {
		const { pool, perdidos, eventos, callbacks } = criarPoolFalso();
		const a = await pool.adquirir("a", {}, callbacks("a"));
		const b = await pool.adquirir("b", {}, callbacks("b"));
		assert.equal(a.ok && b.ok, true);
		assert.equal(pool.contagemAtiva(), 2);
		const c = await pool.adquirir("c", {}, callbacks("c"));
		assert.equal(c.ok, true);
		assert.equal(pool.estadoDe("a"), "suspenso");
		assert.equal(pool.snapshotDe("a"), "data:image/png;base64,falso");
		assert.equal(pool.contagemAtiva(), 2);
		assert.deepEqual(perdidos, [], "loseContext NÃO é chamado na suspensão");
		assert.ok(eventos.includes("quadro:a"), "1 quadro antes do snapshot");
		assert.ok(eventos.includes("dispose:a"));
		assert.ok(eventos.includes("suspender:a"));
	});

	it("prioridade: invisível antes de visível; empate → FIFO", async () => {
		const { pool, callbacks, avancar } = criarPoolFalso();
		await pool.adquirir("a", {}, callbacks("a"));
		await pool.adquirir("b", {}, callbacks("b"));
		pool.definirVisivel("b", false);
		avancar(5000);
		pool.registrarInteracao("a");
		await pool.adquirir("c", {}, callbacks("c"));
		assert.equal(pool.estadoDe("b"), "suspenso", "invisível é a vítima mesmo com interação antiga de 'a'");
		assert.equal(pool.estadoDe("a"), "ativo");
	});

	it("restauração renderiza o 1º quadro ANTES de ocultar o snapshot", async () => {
		const { pool, eventos, callbacks } = criarPoolFalso();
		await pool.adquirir("a", {}, callbacks("a"));
		await pool.adquirir("b", {}, callbacks("b"));
		await pool.adquirir("c", {}, callbacks("c"));
		assert.equal(pool.estadoDe("a"), "suspenso");
		eventos.length = 0;
		const ok = await pool.restaurar("a");
		assert.equal(ok, true);
		assert.equal(pool.estadoDe("a"), "ativo");
		assert.equal(pool.snapshotDe("a"), null);
		const render = eventos.indexOf("render:a");
		const retomar = eventos.indexOf("retomar:a");
		assert.ok(render >= 0 && retomar > render, "render antes de retomar (sem flicker)");
	});

	it("adquirir o mesmo id devolve o slot (sem novo contexto); liberar definitivo chama loseContext", async () => {
		const { pool, perdidos, callbacks } = criarPoolFalso();
		let criacoes = 0;
		const pool2 = new WebGLContextPool({
			agoraMs: () => 1000,
			criarContexto: () => {
				criacoes++;
				return { id: criacoes };
			},
			perderContexto: (ctx) => perdidos.push(ctx),
			gerarSnapshotPng: () => null,
		});
		const um = await pool2.adquirir("x", {}, callbacks("x"));
		const dois = await pool2.adquirir("x", {}, callbacks("x"));
		assert.equal(criacoes, 1);
		assert.equal(um.ok && dois.ok && um.slot === dois.slot, true);
		pool2.liberar("x", true);
		assert.equal(perdidos.length, 1);
		assert.equal(pool2.tem("x"), false);
		pool2.liberar("x", true);
		assert.equal(perdidos.length, 1, "liberar 2x não perde o contexto 2x");
		await pool.adquirir("z", {}, callbacks("z"));
		pool.liberarTodos();
		assert.equal(pool.contagemAtiva(), 0);
	});

	it("singleton global: a mesma instância sobrevive a novos acessos", () => {
		const deps: DepsPoolWebGL = {
			agoraMs: () => 0,
			criarContexto: () => ({}),
			perderContexto: () => undefined,
			gerarSnapshotPng: () => null,
		};
		assert.equal(obterPoolWebGLGlobal(deps), obterPoolWebGLGlobal(deps));
	});
});

describe("GerenciadorBundles3D — download verificado e .tmp", () => {
	async function bundleTeste(nome: "3dmol" | "three", arquivo: string, bytes: Uint8Array): Promise<Bundle3d> {
		return { nome, arquivo, url: `https://exemplo.test/${arquivo}`, bytes: bytes.length, sha256: await digestFalso(bytes) };
	}

	function novoGerenciador(
		baixar: (url: string) => Promise<{ ok: true; bytes: Uint8Array } | { ok: false; erro: string }>,
		adapter = new VaultBinarioFalso(),
	) {
		return {
			adapter,
			gerenciador: new GerenciadorBundles3D({ diretorioLibs: "libs", adapter, baixar, digest: digestFalso }),
		};
	}

	it("baixa, valida, promove via .tmp e reutiliza a cópia local", async () => {
		const bytes = new TextEncoder().encode("bytes-da-biblioteca");
		const bundle = await bundleTeste("3dmol", "3Dmol-min.js", bytes);
		let downloads = 0;
		const { adapter, gerenciador } = novoGerenciador(async () => {
			downloads++;
			return { ok: true, bytes };
		});
		const r1 = await gerenciador.garantir(bundle);
		assert.equal(r1.ok, true);
		assert.equal(downloads, 1);
		assert.equal(await adapter.exists("libs/3Dmol-min.js"), true);
		assert.equal(await adapter.exists("libs/3Dmol-min.js.tmp"), false);
		const r2 = await gerenciador.garantir(bundle);
		assert.equal(r2.ok, true);
		assert.equal(downloads, 1, "2ª chamada usa a cópia local");
	});

	it("hash divergente e tamanho divergente não gravam nada", async () => {
		const bytes = new TextEncoder().encode("bytes-da-biblioteca");
		const bundle = await bundleTeste("3dmol", "3Dmol-min.js", bytes);
		const { adapter, gerenciador } = novoGerenciador(async () => ({ ok: true, bytes: new TextEncoder().encode("bytes-da-bibliotecx") }));
		const r = await gerenciador.garantir(bundle);
		assert.equal(r.ok, false);
		if (!r.ok) assert.equal(r.codigo, "HASH");
		assert.equal(await adapter.exists("libs/3Dmol-min.js"), false);
		const curto = novoGerenciador(async () => ({ ok: true, bytes: new TextEncoder().encode("curto") }));
		const bundleCurto = await bundleTeste("three", "three-r170.min.js", bytes);
		const r2 = await curto.gerenciador.garantir(bundleCurto);
		assert.equal(r2.ok, false);
		if (!r2.ok) assert.equal(r2.codigo, "TAMANHO");
	});

	it("offline sem cópia local: falha OFFLINE legível; cópia corrompida é removida e baixada de novo", async () => {
		const bytes = new TextEncoder().encode("bytes-da-biblioteca");
		const bundle = await bundleTeste("3dmol", "3Dmol-min.js", bytes);
		const offline = novoGerenciador(async () => ({ ok: false, erro: "sem rede" }));
		const r = await offline.gerenciador.garantir(bundle);
		assert.equal(r.ok, false);
		if (!r.ok) {
			assert.equal(r.codigo, "OFFLINE");
			assert.match(r.erro, /sem conexão/);
		}
		const { adapter, gerenciador } = novoGerenciador(async () => ({ ok: true, bytes }));
		await adapter.writeBinary("libs/3Dmol-min.js", new TextEncoder().encode("conteúdo-corrompido!"));
		const r2 = await gerenciador.garantir(bundle);
		assert.equal(r2.ok, true);
		assert.deepEqual(r2.ok ? [...r2.bytes] : [], [...bytes]);
	});

	it("recupera .tmp órfão válido (promove) e remove .tmp corrompido ou redundante", async () => {
		const bytes = new TextEncoder().encode("bytes-da-biblioteca");
		const bundle = await bundleTeste("3dmol", "3Dmol-min.js", bytes);
		const { adapter, gerenciador } = novoGerenciador(async () => ({ ok: false, erro: "nunca chamado" }));
		await adapter.writeBinary("libs/3Dmol-min.js.tmp", bytes);
		const rec1 = await gerenciador.recuperarOrfaos([bundle]);
		assert.deepEqual(rec1.promovidos, ["libs/3Dmol-min.js"]);
		assert.equal(await adapter.exists("libs/3Dmol-min.js.tmp"), false);
		await adapter.writeBinary("libs/3Dmol-min.js.tmp", new TextEncoder().encode("lixo"));
		const rec2 = await gerenciador.recuperarOrfaos([bundle]);
		assert.deepEqual(rec2.removidos, ["libs/3Dmol-min.js.tmp"]);
		assert.equal(await adapter.exists("libs/3Dmol-min.js"), true);
		await adapter.writeBinary("libs/3Dmol-min.js.tmp", bytes);
		const rec3 = await gerenciador.recuperarOrfaos([bundle]);
		assert.deepEqual(rec3.removidos, ["libs/3Dmol-min.js.tmp"]);
	});
});

describe("Carregamento das bibliotecas (bytes já verificados)", () => {
	it("Three via import() dinâmico da Blob URL, com REVISION 170 e revogação", async () => {
		const revogados: string[] = [];
		const threeFalso = { REVISION: "170", Scene: class {} };
		const r = await carregarBiblioteca3d(BUNDLE_THREE, new Uint8Array([1, 2, 3]), {
			importarModulo: async () => threeFalso,
			criarBlobUrl: () => "blob:three",
			revogarBlobUrl: (url) => revogados.push(url),
		});
		assert.equal(r.ok, true);
		if (r.ok) assert.equal(r.biblioteca, threeFalso);
		assert.deepEqual(revogados, ["blob:three"]);
		assert.equal((await carregarBiblioteca3d(BUNDLE_THREE, new Uint8Array([1]), { importarModulo: async () => ({ REVISION: "169" }) })).ok, false);
	});

	it("3Dmol via <script> com Blob URL expõe o global 3Dmol", async () => {
		const globais = globalThis as unknown as Record<string, unknown>;
		const r = await carregarBiblioteca3d(BUNDLE_3DMOL, new Uint8Array([1, 2, 3]), {
			injetarScript: async () => {
				globais["3Dmol"] = { createViewer: () => ({}) };
			},
			criarBlobUrl: () => "blob:3dmol",
		});
		assert.equal(r.ok, true);
		delete globais["3Dmol"];
		const semGlobal = await carregarBiblioteca3d(BUNDLE_3DMOL, new Uint8Array([1]), { injetarScript: async () => undefined });
		assert.equal(semGlobal.ok, false);
	});
});

/* ------------------------------ Montagem ---------------------------------- */

class ViewerFalso {
	readonly chamadas: Array<{ metodo: string; args: unknown[] }> = [];
	addModel(texto: string, formato: string): void {
		this.chamadas.push({ metodo: "addModel", args: [texto, formato] });
	}
	setStyle(a: unknown, b: unknown): void {
		this.chamadas.push({ metodo: "setStyle", args: [a, b] });
	}
	zoomTo(): void {
		this.chamadas.push({ metodo: "zoomTo", args: [] });
	}
	render(): void {
		this.chamadas.push({ metodo: "render", args: [] });
	}
}

class VetorFalso {
	x = 0;
	y = 0;
	z = 0;
	set(x: number, y: number, z: number): void {
		this.x = x;
		this.y = y;
		this.z = z;
	}
}

class CenaFalsa {
	readonly filhos: unknown[] = [];
	readonly rotation = new VetorFalso();
	add(o: unknown): void {
		this.filhos.push(o);
	}
}

class CameraFalsa {
	readonly position = new VetorFalso();
	lookAtArgs: unknown[] | null = null;
	lookAt(...args: unknown[]): void {
		this.lookAtArgs = args;
	}
}

class RenderizadorFalso {
	renders = 0;
	descartado = false;
	constructor(public readonly opts: unknown) {}
	setSize(): void {}
	setClearColor(): void {}
	render(): void {
		this.renders++;
	}
	dispose(): void {
		this.descartado = true;
	}
}

class GeometriaFalsa {
	descartada = false;
	constructor(public readonly args: unknown[]) {}
	dispose(): void {
		this.descartada = true;
	}
}

class MaterialFalso {
	descartado = false;
	constructor(public readonly opts: unknown) {}
	dispose(): void {
		this.descartado = true;
	}
}

class MalhaFalsa {
	readonly position = new VetorFalso();
	readonly rotation = new VetorFalso();
	constructor(
		public readonly geometria: unknown,
		public readonly material: unknown,
	) {}
}

class CorFalsa {
	constructor(public readonly hex: unknown) {}
}

class LuzFalsa {
	readonly position = new VetorFalso();
	constructor(
		public readonly cor: unknown,
		public readonly intensidade: unknown,
	) {}
}

const threeFalso = {
	REVISION: "170",
	Scene: CenaFalsa,
	PerspectiveCamera: CameraFalsa,
	WebGLRenderer: RenderizadorFalso,
	SphereGeometry: GeometriaFalsa,
	BoxGeometry: GeometriaFalsa,
	CylinderGeometry: GeometriaFalsa,
	MeshStandardMaterial: MaterialFalso,
	Mesh: MalhaFalsa,
	Color: CorFalsa,
	AmbientLight: LuzFalsa,
	DirectionalLight: LuzFalsa,
};

async function bundleTeste(nome: "3dmol" | "three", arquivo: string, bytes: Uint8Array): Promise<Bundle3d> {
	return { nome, arquivo, url: `https://exemplo.test/${arquivo}`, bytes: bytes.length, sha256: await digestFalso(bytes) };
}

interface MundoMontagem {
	deps: DepsMontagem3d;
	viewer: ViewerFalso;
	poolPerdidos: unknown[];
	renderizacoes: Array<[string, string]>;
	baixarChamadas: string[];
	offline: { ativo: boolean };
	registro: RegistroBlocosDocumento | null;
}

async function criarMundoMontagem(notaTexto: string): Promise<MundoMontagem> {
	const adapter = new VaultBinarioFalso();
	const bytesMol = new TextEncoder().encode("falso-3dmol");
	const bytesThree = new TextEncoder().encode("falso-three");
	const bundleMol = await bundleTeste("3dmol", "3Dmol-min.js", bytesMol);
	const bundleThree = await bundleTeste("three", "three-r170.min.js", bytesThree);
	const mundo: MundoMontagem = {
		viewer: new ViewerFalso(),
		poolPerdidos: [],
		renderizacoes: [],
		baixarChamadas: [],
		offline: { ativo: false },
		registro: await RegistroBlocosDocumento.construir("nota.md", extrairBlocos3dDoTexto(notaTexto), digestFalso),
	} as unknown as MundoMontagem;
	const gerenciador = new GerenciadorBundles3D({
		diretorioLibs: "libs",
		adapter,
		baixar: async (url) => {
			mundo.baixarChamadas.push(url);
			if (mundo.offline.ativo) return { ok: false, erro: "sem rede" };
			return { ok: true, bytes: url.includes("3Dmol") ? bytesMol : bytesThree };
		},
		digest: digestFalso,
	});
	const pool = new WebGLContextPool({
		agoraMs: () => 1000,
		criarContexto: (canvas, tipo) => ({ canvas, tipo }),
		perderContexto: (ctx) => mundo.poolPerdidos.push(ctx),
		gerarSnapshotPng: () => "data:image/png;base64,falso",
	});
	mundo.deps = {
		gerenciador,
		pool,
		digest: digestFalso,
		bundleMol3d: bundleMol,
		bundleSim3d: bundleThree,
		isPrivate: () => true,
		obterRegistro: async () => mundo.registro,
		aplicarIcone: (el, nome) => setIcon(el as unknown as ElementoFalso, nome),
		criarVisualizadorMol3d: () => mundo.viewer,
		importarModulo: async () => threeFalso,
		injetarScript: async () => {
			(globalThis as unknown as Record<string, unknown>)["3Dmol"] = { createViewer: () => mundo.viewer };
		},
		criarBlobUrl: () => "blob:falso",
		revogarBlobUrl: () => undefined,
		aoRenderizar: (docId, blocoId) => mundo.renderizacoes.push([docId, blocoId]),
	};
	return mundo;
}

function descendentesDe(container: ElementoFalso): ElementoFalso[] {
	return container.descendentes();
}

function aguardar(condicao: () => boolean, tentativas = 50): Promise<void> {
	return new Promise((resolver, rejeitar) => {
		let n = 0;
		const passo = (): void => {
			if (condicao()) return resolver();
			if (++n > tentativas) return rejeitar(new Error("tempo esgotado aguardando condição"));
			setTimeout(passo, 0);
		};
		passo();
	});
}

describe("Montagem do bloco no DOM (dublê)", () => {
	it("mol3d xyz renderiza, usa .srpg-btn--v13 + ícone, e notifica o XP 1x", async () => {
		instalarDomFalso();
		const fonte = `id: agua\nformato: xyz\n${XYZ_AGUA}`;
		const mundo = await criarMundoMontagem(["```mol3d", fonte, "```"].join("\n"));
		const container = new ElementoFalso("div");
		const montagem = await montarBloco3d(container as unknown as HTMLElement, "mol3d", fonte, "nota.md", mundo.deps, { lineStart: 1 });
		assert.equal(montagem.blocoId, "agua");
		assert.match(container.textContent, /Visualização 3D pronta/);
		assert.deepEqual(
			mundo.viewer.chamadas.filter((c) => c.metodo === "addModel"),
			[{ metodo: "addModel", args: [XYZ_AGUA, "xyz"] }],
		);
		const canvas = descendentesDe(container).find((el) => el.tagName === "CANVAS");
		assert.ok(canvas);
		assert.ok(canvas?.hasClass("srpg-visual-3d__canvas"));
		assert.equal(canvas?.style.touchAction, "none");
		const botoes = descendentesDe(container).filter((el) => el.tagName === "BUTTON");
		assert.ok(botoes.length >= 1);
		assert.ok(botoes.every((b) => b.hasClass("srpg-btn") && b.hasClass("srpg-btn--v13")));
		assert.equal(botoes[0].getAttr("data-icone"), "rotate-ccw");
		assert.deepEqual(mundo.renderizacoes, [["nota.md", "agua"]]);
		montagem.desmontar();
		assert.equal(mundo.poolPerdidos.length, 1, "desmontar perde o contexto (descarte definitivo)");
		assert.equal(container.children.length, 0);
		delete (globalThis as unknown as Record<string, unknown>)["3Dmol"];
	});

	it("sem id explícito, usa o ID derivado do registro; sem registro, deriva com ocorrência 0", async () => {
		instalarDomFalso();
		const mundo = await criarMundoMontagem(["```mol3d", XYZ_AGUA, "```"].join("\n"));
		const container = new ElementoFalso("div");
		const montagem = await montarBloco3d(container as unknown as HTMLElement, "mol3d", XYZ_AGUA, "nota.md", mundo.deps, { lineStart: 1 });
		assert.match(montagem.blocoId ?? "", /^[0-9a-f]{12}:0$/);
		assert.deepEqual(mundo.renderizacoes, [["nota.md", montagem.blocoId ?? ""]]);
		montagem.desmontar();
		const mundoSemRegistro = await criarMundoMontagem(["```mol3d", XYZ_AGUA, "```"].join("\n"));
		mundoSemRegistro.deps.obterRegistro = async () => null;
		const container2 = new ElementoFalso("div");
		const montagem2 = await montarBloco3d(container2 as unknown as HTMLElement, "mol3d", XYZ_AGUA, "nota.md", mundoSemRegistro.deps, { lineStart: null });
		assert.match(montagem2.blocoId ?? "", /^[0-9a-f]{12}:0$/);
		montagem2.desmontar();
		delete (globalThis as unknown as Record<string, unknown>)["3Dmol"];
	});

	it("ID explícito duplicado na mesma nota: 2º bloco falha e não ganha XP", async () => {
		instalarDomFalso();
		const fonte = `id: dup\nformato: xyz\n${XYZ_AGUA}`;
		const mundo = await criarMundoMontagem(["```mol3d", fonte, "```", "```mol3d", fonte, "```"].join("\n"));
		const c1 = new ElementoFalso("div");
		const m1 = await montarBloco3d(c1 as unknown as HTMLElement, "mol3d", fonte, "nota.md", mundo.deps, { lineStart: 1 });
		assert.equal(m1.blocoId, "dup");
		const c2 = new ElementoFalso("div");
		const m2 = await montarBloco3d(c2 as unknown as HTMLElement, "mol3d", fonte, "nota.md", mundo.deps, { lineStart: 5 });
		assert.match(c2.textContent, /duplicado/);
		assert.deepEqual(mundo.renderizacoes, [["nota.md", "dup"]]);
		m1.desmontar();
		m2.desmontar();
		delete (globalThis as unknown as Record<string, unknown>)["3Dmol"];
	});

	it("conteúdo inválido vira caixa de erro legível, sem XP e sem renderizar", async () => {
		instalarDomFalso();
		const mundo = await criarMundoMontagem(["```mol3d", "formato: xyz", "lixo", "```"].join("\n"));
		const container = new ElementoFalso("div");
		const montagem = await montarBloco3d(container as unknown as HTMLElement, "mol3d", "formato: xyz\nlixo", "nota.md", mundo.deps, { lineStart: 1 });
		assert.match(container.textContent, /Visualização 3D indisponível/);
		assert.deepEqual(mundo.renderizacoes, []);
		assert.equal(mundo.viewer.chamadas.length, 0);
		montagem.desmontar();
		delete (globalThis as unknown as Record<string, unknown>)["3Dmol"];
	});

	it("offline: caixa legível + botão de nova tentativa; ao voltar a rede, o retry renderiza", async () => {
		instalarDomFalso();
		const fonte = `formato: xyz\n${XYZ_AGUA}`;
		const mundo = await criarMundoMontagem(["```mol3d", fonte, "```"].join("\n"));
		mundo.offline.ativo = true;
		const container = new ElementoFalso("div");
		await montarBloco3d(container as unknown as HTMLElement, "mol3d", fonte, "nota.md", mundo.deps, { lineStart: 1 });
		assert.match(container.textContent, /sem conexão/);
		const retry = descendentesDe(container).find((el) => el.tagName === "BUTTON" && el.textContent === "Tentar novamente");
		assert.ok(retry);
		assert.ok(retry?.hasClass("srpg-btn--v13"));
		mundo.offline.ativo = false;
		retry?.click();
		await aguardar(() => mundo.renderizacoes.length === 1);
		assert.match(container.textContent, /Visualização 3D pronta/);
		delete (globalThis as unknown as Record<string, unknown>)["3Dmol"];
	});

	it("SMILES resolve no backend local com isPrivate e renderiza o SDF; bloqueado vira erro legível", async () => {
		instalarDomFalso();
		const fonte = "formato: smiles\nCCO";
		const mundo = await criarMundoMontagem(["```mol3d", fonte, "```"].join("\n"));
		const resolvidos: Array<[string, boolean]> = [];
		mundo.deps.resolverSmiles = async (smiles, isPrivate) => {
			resolvidos.push([smiles, isPrivate]);
			return { ok: true, sdf: SDF_AGUA, fonte: "cache" };
		};
		const container = new ElementoFalso("div");
		await montarBloco3d(container as unknown as HTMLElement, "mol3d", fonte, "nota.md", mundo.deps, { lineStart: 1 });
		assert.deepEqual(resolvidos, [["CCO", true]]);
		assert.deepEqual(
			mundo.viewer.chamadas.filter((c) => c.metodo === "addModel"),
			[{ metodo: "addModel", args: [SDF_AGUA, "sdf"] }],
		);
		const mundoBloqueado = await criarMundoMontagem(["```mol3d", fonte, "```"].join("\n"));
		mundoBloqueado.deps.resolverSmiles = async () => ({ ok: false, codigo: "PUBCHEM_BLOQUEADO", erro: "Molécula não encontrada localmente e a consulta externa está bloqueada (bloco privado ou modo local)." });
		const container2 = new ElementoFalso("div");
		await montarBloco3d(container2 as unknown as HTMLElement, "mol3d", fonte, "nota.md", mundoBloqueado.deps, { lineStart: 1 });
		assert.match(container2.textContent, /bloqueada \(bloco privado ou modo local\)/);
		assert.deepEqual(mundoBloqueado.renderizacoes, []);
		delete (globalThis as unknown as Record<string, unknown>)["3Dmol"];
	});

	it("sim3d renderiza com o Three e o botão Recarregar remonta sem vazar o slot", async () => {
		instalarDomFalso();
		const fonte = JSON.stringify({ cena: { objetos: [{ forma: "esfera", posicao: [0, 0, 0] }] } });
		const mundo = await criarMundoMontagem(["```sim3d", fonte, "```"].join("\n"));
		const container = new ElementoFalso("div");
		const montagem = await montarBloco3d(container as unknown as HTMLElement, "sim3d", fonte, "nota.md", mundo.deps, { lineStart: 1 });
		assert.match(container.textContent, /Visualização 3D pronta/);
		assert.equal(mundo.renderizacoes.length, 1);
		assert.match(montagem.blocoId ?? "", /^[0-9a-f]{12}:0$/);
		const botao = descendentesDe(container).find((el) => el.tagName === "BUTTON" && el.textContent === "Recarregar");
		assert.ok(botao);
		botao?.click();
		await aguardar(() => mundo.renderizacoes.length === 2);
		assert.equal(mundo.poolPerdidos.length, 1, "a montagem anterior foi desmontada (slot liberado)");
		// A montagem antiga já foi desmontada pela troca de sessão: o
		// descarregamento do filho desmonta a montagem CORRENTE.
		montagem.desmontar();
		assert.equal(container.children.length, 1, "desmontar() da montagem antiga é idempotente e não toca na corrente");
		desmontarBloco3d(container as unknown as HTMLElement);
		assert.equal(container.children.length, 0);
		assert.equal(mundo.poolPerdidos.length, 2);
		delete (globalThis as unknown as Record<string, unknown>)["3Dmol"];
	});
});

describe("Processador Markdown — filho de renderização e ciclo de vida", () => {
	it("registra o filho via addChild; unload desmonta a montagem corrente", async () => {
		instalarDomFalso();
		const fonte = `id: proc\nformato: xyz\n${XYZ_AGUA}`;
		const mundo = await criarMundoMontagem(["```mol3d", fonte, "```"].join("\n"));
		const filhos: Array<{ carregar: () => Promise<void>; unload: () => void }> = [];
		const adicionados: unknown[] = [];
		const processador = criarProcessadorBloco3D({
			linguagem: "mol3d",
			montagem: mundo.deps,
			fabricaFilho: (_container, ciclo) => {
				const filho = { carregar: () => ciclo.aoCarregar(), unload: () => ciclo.aoDescarregar() };
				filhos.push(filho);
				return filho;
			},
		});
		const container = new ElementoFalso("div");
		await processador(fonte, container as unknown as HTMLElement, {
			sourcePath: "nota.md",
			addChild: (f) => adicionados.push(f),
			getSectionInfo: () => ({ lineStart: 1, lineEnd: 5 }),
		});
		assert.equal(adicionados.length, 1);
		assert.equal(filhos.length, 1);
		await filhos[0].carregar();
		assert.match(container.textContent, /Visualização 3D pronta/);
		assert.deepEqual(mundo.renderizacoes, [["nota.md", "proc"]]);
		filhos[0].unload();
		assert.equal(container.children.length, 0);
		assert.equal(mundo.poolPerdidos.length, 1);
		delete (globalThis as unknown as Record<string, unknown>)["3Dmol"];
	});
});

describe("XP visual — teto de 5/dia no DESTINO (controller)", () => {
	it("5 blocos aplicam 25 XP; o 6º efeito já na outbox é podado sem aplicar", async () => {
		const amb = await criarAmbienteKF();
		const dia = "2026-12-05";
		for (let i = 1; i <= 5; i++) {
			const r = await amb.controlador.registrarVisualizacao3d("nota.md", `b${i}`, dia);
			assert.equal(r.ok, true, JSON.stringify(r));
		}
		await amb.controlador.processarOutbox();
		await amb.controlador.ocioso();
		assert.equal(amb.motor.dados.xpGeral, 25);
		assert.equal(amb.motor.dados.outbox.length, 0);
		// Efeito enfileirado por outra versão (a guarda do motor não o viu):
		// o destino poda sem aplicar o XP.
		amb.motor.dados.outbox.push({
			effectId: "efeito-visual-6",
			scope: "GLOBAL",
			tipo: "APLICAR_RECOMPENSA",
			payload: { campo: "xp", xpDelta: 5 },
			status: "PENDENTE",
			tentativasTecnicas: 0,
			recompensaChave: `visual:nota.md:b6:${dia}`,
		});
		await amb.controlador.processarOutbox();
		await amb.controlador.ocioso();
		assert.equal(amb.motor.dados.xpGeral, 25);
		assert.equal(amb.motor.dados.outbox.length, 0);
		assert.ok(amb.motor.dados.recompensasAplicadasIds.includes(`visual:nota.md:b6:${dia}`), "podado como aplicado (nunca retenta)");
	});
});

describe("CSS dos blocos 3D", () => {
	it("canvas tem touch-action: none e os botões novos têm 48px", () => {
		const css = readFileSync("styles.css", "utf8");
		assert.match(css, /\.srpg-visual-3d__canvas\s*\{[^}]*touch-action:\s*none/s);
		assert.match(css, /\.srpg-btn--v13\s*\{[^}]*min-height:\s*48px/s);
	});
});
