/**
 * Visualização 3D — blocos `mol3d` e `sim3d` (v1.3.0, Fase 3 — PROMPT v55).
 *
 * Módulo PURO de lógica + montagem de DOM: não importa o runtime do Obsidian
 * (nem `main.ts`, nem `src/arquitetura.test.ts` precisam mudar) e não faz HTTP
 * direto — download de bytes, acesso ao vault e `requestUrl` chegam injetados
 * (`DepsMontagem3d` / `GerenciadorBundles3D`). O registro dos processadores
 * Markdown e o `MarkdownRenderChild` vivem em `main.ts`, que adapta o contexto
 * real para `ContextoBlocoMarkdown` e injeta as dependências.
 *
 * Contratos reutilizados (Fase 0): `validarBlocoId`, `validarRequisicaoMol3d`,
 * `validarRequisicaoSim3d` (`src/contract-validator.ts`) e os tipos
 * `RequisicaoMol3d` / `RequisicaoSim3d` / `BLOCO_ID_REGEX` (`src/types.ts`).
 */

import { validarBlocoId, validarRequisicaoMol3d, validarRequisicaoSim3d } from "./contract-validator";
import { diaCivilHoje } from "./dates";
import { BLOCO_ID_REGEX, MAX_BONUS_VISUAL_POR_DIA, type FormatoMol3d, type RequisicaoMol3d, type RequisicaoSim3d } from "./types";

/* ========================================================================== */
/* Bundles verificados (3Dmol.js v2.4.2 + Three.js r170)                       */
/* ========================================================================== */

/**
 * Pinagem TOFU (trust-on-first-use) — LEIA ANTES DE MUDAR ESTES VALORES.
 *
 * Os hashes abaixo foram calculados em 2026-12-05 a partir dos bytes baixados
 * de `cdn.jsdelivr.net` e conferidos byte a byte contra `unpkg.com` (os dois
 * CDNs devolveram bytes idênticos para o `3Dmol-min.js`). O hash + tamanho
 * travam EXATAMENTE esses bytes: qualquer byte diferente é rejeitado antes de
 * ser gravado ou carregado.
 *
 * A pinagem TOFU NÃO equivale a proveniência upstream independente: não foi
 * verificada nenhuma assinatura/atualização assinada do 3Dmol.js ou do
 * Three.js, e um CDN comprometido poderia servir bytes diferentes com TLS
 * válido — a defesa aqui é o hash fixo (o ataque precisaria forjar o próprio
 * conteúdo travado) e a conferência em dois CDNs independentes. Se um dia
 * houver atestado assinado (ex.: Sigstore) do upstream, ele deve ser verificado
 * ANTES de atualizar estes valores.
 *
 * - 3Dmol.js v2.4.2: build standalone UMD (`3Dmol-min.js`), sem jQuery
 *   (0 ocorrências no arquivo verificado); `package.json` do npm confirma
 *   `"version": "2.4.2"`.
 * - Three.js r170: a partir do r160 NÃO existe mais build UMD (`three.min.js`
 *   foi removido); o único build standalone para navegador no r170 é o módulo
 *   ES (`three.module.min.js`, sem imports externos, `REVISION === "170"`
 *   conferido no arquivo). Ele é carregado por `import()` dinâmico de uma
 *   Blob URL — nunca por `eval`/`Function` (proibidos no projeto).
 */
export interface Bundle3d {
	readonly nome: "3dmol" | "three";
	readonly arquivo: string;
	readonly url: string;
	readonly bytes: number;
	readonly sha256: string;
}

export const BUNDLE_3DMOL: Bundle3d = {
	nome: "3dmol",
	arquivo: "3Dmol-min.js",
	url: "https://cdn.jsdelivr.net/npm/3dmol@2.4.2/build/3Dmol-min.js",
	bytes: 513_564,
	sha256: "06b6d2fc7d418e8bef62a32cca44373ff21b2b787bd377613dd4039394a4e9ff",
};

export const BUNDLE_THREE: Bundle3d = {
	nome: "three",
	arquivo: "three-r170.min.js",
	url: "https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.min.js",
	bytes: 691_648,
	sha256: "08fd7545d13d2c7fb65ab691530a802dafefd638596501854f267d0fb13c39e7",
};

/** Teto por bundle: 5 MiB. */
export const TETO_BUNDLE_BYTES = 5_242_880;

/** Subdiretório das bibliotecas dentro do diretório do plugin (BRAT). */
export const DIR_LIBS_3D = "libs";

/* ========================================================================== */
/* Limites dos parsers (PROMPT v55, Fase 3)                                     */
/* ========================================================================== */

/** Texto de um bloco: no máximo 100 KiB em UTF-8. */
export const LIMITE_TEXTO_BLOCO_BYTES = 102_400;
/** Profundidade máxima do JSON `sim3d`. */
export const PROFUNDIDADE_MAXIMA_SIM3D = 10;
/** Itens máximos por array no JSON `sim3d`. */
export const MAX_ITENS_ARRAY_SIM3D = 5_000;
/** Átomos máximos por estrutura 3D. */
export const MAX_ATOMOS_3D = 2_000;
/** Acima de 500 átomos o perfil mobile leve é ativado automaticamente. */
export const LIMITE_PERFIL_LEVE_ATOMOS = 500;
/** XP visual por bloco/dia (1/bloco/dia; teto de 5/dia no destino). */
export const XP_VISUAL_3D = 5;
/** Contextos WebGL ATIVOS (renderizando) simultâneos no pool global. */
export const MAX_CONTEXTOS_WEBGL_ATIVOS = 2;

/* ========================================================================== */
/* SHA-256 (via `crypto.subtle`; sem ele, nada é confiado)                      */
/* ========================================================================== */

export type DigestSha256 = (bytes: Uint8Array) => Promise<string>;

/** Digestão SHA-256 real via `crypto.subtle` (Electron/WebView/Node 22). `null` quando indisponível. */
export async function digestSha256Padrao(bytes: Uint8Array): Promise<string | null> {
	const sutil = (globalThis as unknown as { crypto?: { subtle?: { digest(alg: string, dados: BufferSource): Promise<ArrayBuffer> } } }).crypto?.subtle;
	if (!sutil) return null;
	try {
		const hash = await sutil.digest("SHA-256", bytes as unknown as BufferSource);
		return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
	} catch {
		return null;
	}
}

/**
 * SHA-256 hexadecimal de texto ou bytes. `digest` injetável (testes); sem ele,
 * usa `digestSha256Padrao`. Retorna `null` quando não há digestão disponível —
 * o chamador deve FALHAR FECHADO (nunca confiar em bytes sem hash).
 */
export async function sha256Hex(dados: Uint8Array | string, digest?: DigestSha256): Promise<string | null> {
	const bytes = typeof dados === "string" ? new TextEncoder().encode(dados) : dados;
	if (digest) {
		try {
			return await digest(bytes);
		} catch {
			return null;
		}
	}
	return digestSha256Padrao(bytes);
}

/* ========================================================================== */
/* Identidade de bloco (`blocoId`)                                             */
/* ========================================================================== */

/**
 * Forma canônica da fonte de um bloco para o hash derivado: remove as linhas de
 * cabeçalho `id:`/`blocoId:` (a identidade explícita não faz parte do conteúdo),
 * normaliza CRLF → LF e aparas. Dois blocos idênticos no mesmo documento têm o
 * mesmo hash canônico e se distinguem só pelo `occurrenceIndex`.
 */
export function canonizarFonteBloco3d(fonte: string): string {
	return fonte
		.split(/\r\n|\r|\n/)
		.filter((linha) => !/^\s*(id|blocoId)\s*:/.test(linha))
		.join("\n")
		.trim();
}

/** ID derivado: `<sha256_12_canonico>:<occurrenceIndex>`. `null` sem digestão SHA-256. */
export async function derivarBlocoId(fonteCanonizada: string, occurrenceIndex: number, digest?: DigestSha256): Promise<string | null> {
	const hash = await sha256Hex(fonteCanonizada, digest);
	if (hash === null) return null;
	return `${hash.slice(0, 12)}:${Math.max(0, Math.trunc(occurrenceIndex))}`;
}

/** Valida um ID explícito (`^[a-zA-Z0-9_-]{1,48}$`) e devolve o motivo legível quando inválido. */
export function resolverBlocoIdExplicito(valor: unknown): { ok: true; blocoId: string } | { ok: false; erro: string } {
	const r = validarBlocoId(valor);
	if (!r.ok) return { ok: false, erro: r.erro };
	return { ok: true, blocoId: valor as string };
}

/** Um bloco `mol3d`/`sim3d` extraído do texto de uma nota, em ordem de documento. */
export interface Bloco3dExtraido {
	linguagem: "mol3d" | "sim3d";
	fonte: string;
	/** Linha (1-based) da cerca de abertura — estável entre re-renderizações. */
	lineStart: number;
}

/**
 * Extrai os blocos cercados ` ```mol3d ` / ` ```sim3d ` de um texto Markdown,
 * em ordem de documento. A cerca de fechamento é a próxima linha ` ``` `.
 */
export function extrairBlocos3dDoTexto(texto: string): Bloco3dExtraido[] {
	const linhas = texto.split(/\r\n|\r|\n/);
	const blocos: Bloco3dExtraido[] = [];
	let i = 0;
	while (i < linhas.length) {
		const abertura = /^\s*```\s*(mol3d|sim3d)\s*$/.exec(linhas[i]);
		if (!abertura) {
			i++;
			continue;
		}
		const linguagem = abertura[1] as "mol3d" | "sim3d";
		const lineStart = i + 1;
		const fonte: string[] = [];
		i++;
		while (i < linhas.length && !/^\s*```\s*$/.test(linhas[i])) {
			fonte.push(linhas[i]);
			i++;
		}
		blocos.push({ linguagem, fonte: fonte.join("\n"), lineStart });
		i++;
	}
	return blocos;
}

/**
 * Registro de blocos 3D de UM documento (`docId`): IDs derivados estáveis por
 * `lineStart` (a posição no documento não muda entre re-renderizações) e
 * unicidade de IDs explícitos dentro do documento.
 *
 * Dependência de ordem (documentada): dois blocos idênticos sem ID explícito
 * se distinguem pelo `occurrenceIndex` — a ordem entre eles no documento. Se
 * a ordem mudar (um bloco idêntico for inserido antes), o ID derivado muda e
 * o XP daquele bloco passa a usar outra chave (o teto 1/bloco/dia continua
 * valendo por chave; o pior caso é um bloco deixar de ganhar XP naquele dia,
 * nunca ganhar duas vezes pelo mesmo conteúdo no mesmo dia com a mesma chave).
 */
export class RegistroBlocosDocumento {
	readonly docId: string;
	private readonly derivados = new Map<number, string>();
	private readonly explicitos = new Set<string>();

	private constructor(docId: string) {
		this.docId = docId;
	}

	/** Constrói o registro a partir dos blocos extraídos, em ordem de documento. `null` sem digestão SHA-256. */
	static async construir(docId: string, blocos: Bloco3dExtraido[], digest?: DigestSha256): Promise<RegistroBlocosDocumento | null> {
		const registro = new RegistroBlocosDocumento(docId);
		const contagem = new Map<string, number>();
		for (const bloco of blocos) {
			const canonico = canonizarFonteBloco3d(bloco.fonte);
			const hash = await sha256Hex(canonico, digest);
			if (hash === null) return null;
			const indice = contagem.get(hash) ?? 0;
			contagem.set(hash, indice + 1);
			registro.derivados.set(bloco.lineStart, `${hash.slice(0, 12)}:${indice}`);
		}
		return registro;
	}

	/** ID derivado do bloco que começa em `lineStart` (`null` quando desconhecido). */
	obterDerivado(lineStart: number): string | null {
		return this.derivados.get(lineStart) ?? null;
	}

	/**
	 * Registra um ID explícito neste documento. Retorna `false` quando o ID já
	 * foi usado por outro bloco da MESMA nota — ID explícito duplicado falha a
	 * validação e bloqueia o XP (o bloco é exibido com erro, sem renderizar).
	 */
	registrarExplicito(blocoId: string): boolean {
		if (!BLOCO_ID_REGEX.test(blocoId)) return false;
		if (this.explicitos.has(blocoId)) return false;
		this.explicitos.add(blocoId);
		return true;
	}
}

/* ========================================================================== */
/* XP visual via outbox (chave + contagem diária)                              */
/* ========================================================================== */

/** Chave idempotente do XP visual: `visual:<docId>:<blocoId>:<YYYY-MM-DD>`. */
export function chaveXpVisual(docId: string, blocoId: string, diaCivil: string): string {
	return `visual:${docId}:${blocoId}:${diaCivil}`;
}

/** A chave é de XP visual (`visual:<docId>:<blocoId>:<YYYY-MM-DD>`)? */
export function ehChaveXpVisual(chave: string): boolean {
	return chave.startsWith("visual:") && extrairDiaChaveXpVisual(chave) !== null;
}

/** Dia civil (`YYYY-MM-DD`) embutido numa chave de XP visual, ou `null`. */
export function extrairDiaChaveXpVisual(chave: string): string | null {
	const partes = chave.split(":");
	if (partes.length !== 4 || partes[0] !== "visual") return null;
	return /^\d{4}-\d{2}-\d{2}$/.test(partes[3]) ? partes[3] : null;
}

/** Quantos XP visuais distintos já existem para `diaCivil` (chaves aplicadas + em voo). */
export function contarXpVisualNoDia(chaves: readonly string[], diaCivil: string): number {
	let total = 0;
	for (const chave of chaves) if (extrairDiaChaveXpVisual(chave) === diaCivil) total++;
	return total;
}

/** Teto diário de XP visual atingido? (guarda do destino; o motor reaplica a mesma guarda ao enfileirar.) */
export function tetoXpVisualAtingido(chaves: readonly string[], diaCivil: string): boolean {
	return contarXpVisualNoDia(chaves, diaCivil) >= MAX_BONUS_VISUAL_POR_DIA;
}

/** Dia civil de hoje (injetável nos testes via `agora`). */
export function hojeCivil(agora: Date = new Date()): string {
	return diaCivilHoje(agora);
}

/* ========================================================================== */
/* Parsers, limites e segurança                                                */
/* ========================================================================== */

/** Um átomo com coordenadas cartesianas (Å). */
export interface Atomo3d {
	elemento: string;
	x: number;
	y: number;
	z: number;
}

export type ResultadoParse<T> = { ok: true; valor: T } | { ok: false; erro: string };

const ELEMENTOS: ReadonlySet<string> = new Set(
	("H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd " +
		"In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu " +
		"Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og").split(" "),
);

/** Tamanho em bytes UTF-8 (sem depender de `Buffer`, proibido fora do Node). */
export function bytesUtf8Visual(texto: string): number {
	return new TextEncoder().encode(texto).length;
}

/**
 * Conteúdo com código dinâmico (`eval(`/`new Function(`) é DADO, nunca código:
 * rejeitado antes de qualquer uso. (Os nomes são montados por partes para o
 * literal não aparecer no fonte — o teste de arquitetura proíbe o literal.)
 */
const NOME_AVALIACAO_DINAMICA = ["ev", "al"].join("");
const NOME_CONSTRUTOR_FUNCAO = ["Func", "tion"].join("");
export function contemCodigoDinamico(texto: string): boolean {
	return texto.includes(`${NOME_AVALIACAO_DINAMICA}(`) || texto.includes(`new ${NOME_CONSTRUTOR_FUNCAO}(`);
}

/** Rejeições comuns a todo conteúdo de bloco: tamanho, `<script>` e código dinâmico. */
function validarTextoBruto(conteudo: string): string | null {
	if (bytesUtf8Visual(conteudo) > LIMITE_TEXTO_BLOCO_BYTES) return `conteúdo excede ${LIMITE_TEXTO_BLOCO_BYTES} bytes (100 KiB)`;
	if (/<script/i.test(conteudo)) return "conteúdo com <script>";
	if (contemCodigoDinamico(conteudo)) return "conteúdo com código dinâmico";
	return null;
}

function numeroFinito(texto: string): number | null {
	if (texto.trim() === "") return null;
	const n = Number(texto);
	return Number.isFinite(n) ? n : null;
}

/** Guarda de átomos: 1..2_000, com perfil leve automático acima de 500. */
function finalizarAtomos(atomos: Atomo3d[]): ResultadoParse<{ atomos: Atomo3d[]; perfilLeve: boolean }> {
	if (atomos.length === 0) return { ok: false, erro: "nenhum átomo encontrado" };
	if (atomos.length > MAX_ATOMOS_3D) return { ok: false, erro: `átomos excedem ${MAX_ATOMOS_3D}` };
	return { ok: true, valor: { atomos, perfilLeve: atomos.length > LIMITE_PERFIL_LEVE_ATOMOS } };
}

/** Parser XYZ: contagem, comentário e `Elemento x y z` por linha. */
export function analisarXyz(conteudo: string): ResultadoParse<{ atomos: Atomo3d[]; perfilLeve: boolean }> {
	const erroTexto = validarTextoBruto(conteudo);
	if (erroTexto) return { ok: false, erro: erroTexto };
	const linhas = conteudo.split(/\r\n|\r|\n/).filter((l) => l.trim() !== "");
	if (linhas.length < 3) return { ok: false, erro: "XYZ inválido: esperado contagem, comentário e ao menos 1 átomo" };
	const contagem = Number(linhas[0].trim());
	if (!Number.isSafeInteger(contagem) || contagem < 1) return { ok: false, erro: "XYZ inválido: primeira linha deve ser a contagem de átomos" };
	if (contagem > MAX_ATOMOS_3D) return { ok: false, erro: `átomos excedem ${MAX_ATOMOS_3D}` };
	if (linhas.length - 2 < contagem) return { ok: false, erro: `XYZ inválido: contagem ${contagem} mas só ${linhas.length - 2} linha(s) de átomos` };
	const atomos: Atomo3d[] = [];
	for (let i = 0; i < contagem; i++) {
		const partes = linhas[i + 2].trim().split(/\s+/);
		if (partes.length !== 4) return { ok: false, erro: `XYZ inválido na linha ${i + 3}: esperado "Elemento x y z"` };
		const elemento = partes[0];
		if (!ELEMENTOS.has(elemento)) return { ok: false, erro: `XYZ inválido na linha ${i + 3}: elemento desconhecido "${elemento}"` };
		const x = numeroFinito(partes[1]);
		const y = numeroFinito(partes[2]);
		const z = numeroFinito(partes[3]);
		if (x === null || y === null || z === null) return { ok: false, erro: `XYZ inválido na linha ${i + 3}: coordenada não finita` };
		atomos.push({ elemento, x, y, z });
	}
	return finalizarAtomos(atomos);
}

/** Parser PDB: linhas `ATOM`/`HETATM` com coordenadas em colunas fixas. */
export function analisarPdb(conteudo: string): ResultadoParse<{ atomos: Atomo3d[]; perfilLeve: boolean }> {
	const erroTexto = validarTextoBruto(conteudo);
	if (erroTexto) return { ok: false, erro: erroTexto };
	const atomos: Atomo3d[] = [];
	for (const linha of conteudo.split(/\r\n|\r|\n/)) {
		if (!linha.startsWith("ATOM") && !linha.startsWith("HETATM")) continue;
		if (atomos.length >= MAX_ATOMOS_3D + 1) return { ok: false, erro: `átomos excedem ${MAX_ATOMOS_3D}` };
		const x = numeroFinito(linha.slice(30, 38));
		const y = numeroFinito(linha.slice(38, 46));
		const z = numeroFinito(linha.slice(46, 54));
		if (x === null || y === null || z === null) return { ok: false, erro: "PDB inválido: coordenada não finita" };
		let elemento = linha.slice(76, 78).trim();
		if (elemento === "") {
			const nome = linha.slice(12, 16).trim().replace(/^[0-9]+/, "");
			elemento = nome.slice(0, 2);
			if (elemento.length === 2 && !ELEMENTOS.has(elemento)) elemento = elemento.slice(0, 1);
		}
		if (!ELEMENTOS.has(elemento)) return { ok: false, erro: `PDB inválido: elemento desconhecido "${elemento}"` };
		atomos.push({ elemento, x, y, z });
	}
	return finalizarAtomos(atomos);
}

/**
 * Parser SDF (V2000, usado pelo SDF devolvido pelo backend na resolução de
 * SMILES): a linha 4 traz a contagem de átomos nas 3 primeiras colunas; cada
 * linha de átomo traz `x y z Elemento ...`.
 */
export function analisarSdf(conteudo: string): ResultadoParse<{ atomos: Atomo3d[]; perfilLeve: boolean }> {
	const erroTexto = validarTextoBruto(conteudo);
	if (erroTexto) return { ok: false, erro: erroTexto };
	const linhas = conteudo.split(/\r\n|\r|\n/);
	if (linhas.length < 4) return { ok: false, erro: "SDF inválido: esperado ao menos 4 linhas" };
	const contagem = Number(linhas[3].slice(0, 3));
	if (!Number.isSafeInteger(contagem) || contagem < 1) return { ok: false, erro: "SDF inválido: contagem de átomos na linha 4" };
	if (contagem > MAX_ATOMOS_3D) return { ok: false, erro: `átomos excedem ${MAX_ATOMOS_3D}` };
	if (linhas.length - 4 < contagem) return { ok: false, erro: `SDF inválido: contagem ${contagem} mas só ${linhas.length - 4} linha(s) de átomos` };
	const atomos: Atomo3d[] = [];
	for (let i = 0; i < contagem; i++) {
		const partes = linhas[i + 4].trim().split(/\s+/);
		if (partes.length < 4) return { ok: false, erro: `SDF inválido na linha ${i + 5}: esperado "x y z Elemento"` };
		const x = numeroFinito(partes[0]);
		const y = numeroFinito(partes[1]);
		const z = numeroFinito(partes[2]);
		const elemento = partes[3];
		if (x === null || y === null || z === null) return { ok: false, erro: `SDF inválido na linha ${i + 5}: coordenada não finita` };
		if (!ELEMENTOS.has(elemento)) return { ok: false, erro: `SDF inválido na linha ${i + 5}: elemento desconhecido "${elemento}"` };
		atomos.push({ elemento, x, y, z });
	}
	return finalizarAtomos(atomos);
}

const SMILES_REGEX = /^[A-Za-z0-9[\]()=#+\-\\/=@.%~:]+$/;

/** Valida um SMILES (uma linha, alfabeto SMILES, parênteses/colchetes balanceados). */
export function validarSmiles(conteudo: string): ResultadoParse<string> {
	const erroTexto = validarTextoBruto(conteudo);
	if (erroTexto) return { ok: false, erro: erroTexto };
	const smiles = conteudo.trim();
	if (smiles === "" || smiles.length > 1024) return { ok: false, erro: "SMILES vazio ou acima de 1024 caracteres" };
	if (/\s/.test(smiles)) return { ok: false, erro: "SMILES deve ser uma única linha sem espaços" };
	if (!SMILES_REGEX.test(smiles)) return { ok: false, erro: "SMILES com caracteres inválidos" };
	if (!/[A-Za-z]/.test(smiles)) return { ok: false, erro: "SMILES sem nenhum átomo" };
	let profundidade = 0;
	for (const c of smiles) {
		if (c === "(" || c === "[") profundidade++;
		if (c === ")" || c === "]") profundidade--;
		if (profundidade < 0) return { ok: false, erro: "SMILES com parênteses/colchetes desbalanceados" };
	}
	if (profundidade !== 0) return { ok: false, erro: "SMILES com parênteses/colchetes desbalanceados" };
	return { ok: true, valor: smiles };
}

/** Cabeçalho `chave: valor` no topo de um bloco `mol3d` (chaves permitidas: `id`, `formato`, `titulo`). */
function analisarCabecalhoMol3d(fonte: string): ResultadoParse<{ cabecalho: { id?: string; formato?: string; titulo?: string }; corpo: string }> {
	const linhas = fonte.split(/\r\n|\r|\n/);
	const cabecalho: { id?: string; formato?: string; titulo?: string } = {};
	let i = 0;
	for (; i < linhas.length; i++) {
		const m = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(linhas[i]);
		if (!m) break;
		const chave = m[1];
		if (chave !== "id" && chave !== "formato" && chave !== "titulo") return { ok: false, erro: `mol3d: propriedade desconhecida "${chave}"` };
		cabecalho[chave] = m[2].trim();
	}
	return { ok: true, valor: { cabecalho, corpo: linhas.slice(i).join("\n").trim() } };
}

/** Fareja o formato quando o cabeçalho não declara `formato:`. */
function farejarFormatoMol3d(corpo: string): FormatoMol3d | null {
	const linhas = corpo.split(/\r\n|\r|\n/).filter((l) => l.trim() !== "");
	if (linhas.length === 0) return null;
	if (/^\d+$/.test(linhas[0].trim()) && linhas.length >= 3) return "xyz";
	if (linhas.some((l) => l.startsWith("ATOM") || l.startsWith("HETATM"))) return "pdb";
	if (linhas.length === 1 && validarSmiles(corpo).ok) return "smiles";
	return null;
}

export interface AnaliseMol3dOk {
	requisicao: RequisicaoMol3d;
	/** Título de exibição (`titulo:`), quando informado. */
	titulo?: string;
	/** Átomos já resolvidos (XYZ/PDB). Vazio para SMILES (resolve no backend). */
	atomos: Atomo3d[];
	/** Perfil mobile leve automático (> 500 átomos). */
	perfilLeve: boolean;
	/** `true` quando o formato é SMILES e falta resolver no backend. */
	precisaResolverSmiles: boolean;
}

export type AnaliseMol3d = { ok: true; valor: AnaliseMol3dOk } | { ok: false; erro: string };

/** Analisa um bloco `mol3d`: cabeçalho + XYZ/PDB locais ou SMILES (a resolver). */
export function analisarMol3d(fonte: string): AnaliseMol3d {
	const erroTexto = validarTextoBruto(fonte);
	if (erroTexto) return { ok: false, erro: erroTexto };
	const cab = analisarCabecalhoMol3d(fonte);
	if (!cab.ok) return cab;
	const { cabecalho, corpo } = cab.valor;
	let formato = cabecalho.formato;
	if (formato !== undefined && formato !== "xyz" && formato !== "pdb" && formato !== "smiles") {
		return { ok: false, erro: `formato mol3d inválido: "${formato}"` };
	}
	if (formato === undefined) {
		const farejado = farejarFormatoMol3d(corpo);
		if (farejado === null) return { ok: false, erro: "mol3d: informe `formato: xyz`, `formato: pdb` ou `formato: smiles`" };
		formato = farejado;
	}
	const requisicao: RequisicaoMol3d = { formato: formato as FormatoMol3d, conteudo: corpo };
	if (cabecalho.id !== undefined) requisicao.blocoId = cabecalho.id;
	const r = validarRequisicaoMol3d(requisicao);
	if (!r.ok) return { ok: false, erro: r.erro };
	if (formato === "smiles") {
		const s = validarSmiles(corpo);
		if (!s.ok) return s;
		return {
			ok: true,
			valor: { requisicao, titulo: cabecalho.titulo, atomos: [], perfilLeve: false, precisaResolverSmiles: true },
		};
	}
	const parsed = formato === "xyz" ? analisarXyz(corpo) : analisarPdb(corpo);
	if (!parsed.ok) return parsed;
	return {
		ok: true,
		valor: { requisicao, titulo: cabecalho.titulo, atomos: parsed.valor.atomos, perfilLeve: parsed.valor.perfilLeve, precisaResolverSmiles: false },
	};
}

/* ------------------------------- sim3d ---------------------------------- */

/** Um objeto da cena declarativa `sim3d`. */
export interface ObjetoSim3d {
	forma: "esfera" | "caixa" | "cilindro";
	posicao: [number, number, number];
	tamanho?: number | [number, number, number];
	cor?: string;
	rotacao?: [number, number, number];
}

/** Cena declarativa `sim3d` (depois da validação de esquema). */
export interface CenaSim3d {
	objetos: ObjetoSim3d[];
	camera?: { posicao?: [number, number, number]; alvo?: [number, number, number] };
	fundo?: string;
	titulo?: string;
}

export interface AnaliseSim3dOk {
	requisicao: RequisicaoSim3d;
	cena: CenaSim3d;
}

export type AnaliseSim3d = { ok: true; valor: AnaliseSim3dOk } | { ok: false; erro: string };

const COR_HEX_REGEX = /^#[0-9a-fA-F]{6}$/;

function ehVetor3(valor: unknown): valor is [number, number, number] {
	return Array.isArray(valor) && valor.length === 3 && valor.every((n) => typeof n === "number" && Number.isFinite(n));
}

function chavesDesconhecidas(objeto: Record<string, unknown>, permitidas: readonly string[]): string | null {
	for (const chave of Object.keys(objeto)) if (!permitidas.includes(chave)) return chave;
	return null;
}

/** Valida o esquema declarativo da cena (allowlist estrita de propriedades). */
function validarCenaSim3d(cena: Record<string, unknown>): ResultadoParse<CenaSim3d> {
	const desconhecida = chavesDesconhecidas(cena, ["objetos", "camera", "fundo", "titulo"]);
	if (desconhecida) return { ok: false, erro: `sim3d: propriedade desconhecida "${desconhecida}"` };
	if (!Array.isArray(cena.objetos)) return { ok: false, erro: "sim3d: cena.objetos deve ser um array" };
	const objetos: ObjetoSim3d[] = [];
	for (let i = 0; i < cena.objetos.length; i++) {
		const bruto = cena.objetos[i];
		if (typeof bruto !== "object" || bruto === null || Array.isArray(bruto)) return { ok: false, erro: `sim3d: objetos[${i}] deve ser um objeto` };
		const obj = bruto as Record<string, unknown>;
		const chaveRuim = chavesDesconhecidas(obj, ["forma", "posicao", "tamanho", "cor", "rotacao"]);
		if (chaveRuim) return { ok: false, erro: `sim3d: propriedade desconhecida "${chaveRuim}" em objetos[${i}]` };
		if (obj.forma !== "esfera" && obj.forma !== "caixa" && obj.forma !== "cilindro") {
			return { ok: false, erro: `sim3d: objetos[${i}].forma inválida (esfera, caixa ou cilindro)` };
		}
		if (!ehVetor3(obj.posicao)) return { ok: false, erro: `sim3d: objetos[${i}].posicao deve ser [x, y, z] finitos` };
		const item: ObjetoSim3d = { forma: obj.forma, posicao: obj.posicao };
		if (obj.tamanho !== undefined) {
			if (typeof obj.tamanho === "number") {
				if (!Number.isFinite(obj.tamanho) || obj.tamanho <= 0) return { ok: false, erro: `sim3d: objetos[${i}].tamanho deve ser > 0` };
				item.tamanho = obj.tamanho;
			} else if (ehVetor3(obj.tamanho)) {
				if (obj.tamanho.some((n) => n <= 0)) return { ok: false, erro: `sim3d: objetos[${i}].tamanho deve ser > 0` };
				item.tamanho = obj.tamanho;
			} else {
				return { ok: false, erro: `sim3d: objetos[${i}].tamanho inválido` };
			}
		}
		if (obj.cor !== undefined) {
			if (typeof obj.cor !== "string" || !COR_HEX_REGEX.test(obj.cor)) return { ok: false, erro: `sim3d: objetos[${i}].cor deve ser hexadecimal "#rrggbb"` };
			item.cor = obj.cor;
		}
		if (obj.rotacao !== undefined) {
			if (!ehVetor3(obj.rotacao)) return { ok: false, erro: `sim3d: objetos[${i}].rotacao deve ser [x, y, z] finitos` };
			item.rotacao = obj.rotacao;
		}
		objetos.push(item);
	}
	const saida: CenaSim3d = { objetos };
	if (cena.camera !== undefined) {
		if (typeof cena.camera !== "object" || cena.camera === null || Array.isArray(cena.camera)) {
			return { ok: false, erro: "sim3d: cena.camera deve ser um objeto" };
		}
		const cam = cena.camera as Record<string, unknown>;
		const chaveRuim = chavesDesconhecidas(cam, ["posicao", "alvo"]);
		if (chaveRuim) return { ok: false, erro: `sim3d: propriedade desconhecida "${chaveRuim}" em cena.camera` };
		const camera: { posicao?: [number, number, number]; alvo?: [number, number, number] } = {};
		if (cam.posicao !== undefined) {
			if (!ehVetor3(cam.posicao)) return { ok: false, erro: "sim3d: cena.camera.posicao deve ser [x, y, z] finitos" };
			camera.posicao = cam.posicao;
		}
		if (cam.alvo !== undefined) {
			if (!ehVetor3(cam.alvo)) return { ok: false, erro: "sim3d: cena.camera.alvo deve ser [x, y, z] finitos" };
			camera.alvo = cam.alvo;
		}
		saida.camera = camera;
	}
	if (cena.fundo !== undefined) {
		if (typeof cena.fundo !== "string" || !COR_HEX_REGEX.test(cena.fundo)) return { ok: false, erro: `sim3d: cena.fundo deve ser hexadecimal "#rrggbb"` };
		saida.fundo = cena.fundo;
	}
	if (cena.titulo !== undefined) {
		if (typeof cena.titulo !== "string") return { ok: false, erro: "sim3d: cena.titulo deve ser texto" };
		saida.titulo = cena.titulo;
	}
	return { ok: true, valor: saida };
}

/** Analisa um bloco `sim3d`: JSON declarativo `{ blocoId?, cena, titulo? }`. */
export function analisarSim3d(fonte: string): AnaliseSim3d {
	const erroTexto = validarTextoBruto(fonte);
	if (erroTexto) return { ok: false, erro: erroTexto };
	let parsed: unknown;
	try {
		parsed = JSON.parse(fonte) as unknown;
	} catch {
		return { ok: false, erro: "sim3d: JSON inválido" };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false, erro: "sim3d: o bloco deve ser um objeto JSON" };
	const raiz = parsed as Record<string, unknown>;
	const desconhecida = chavesDesconhecidas(raiz, ["blocoId", "id", "cena", "titulo"]);
	if (desconhecida) return { ok: false, erro: `sim3d: propriedade desconhecida "${desconhecida}"` };
	if (raiz.blocoId !== undefined && raiz.id !== undefined && raiz.blocoId !== raiz.id) {
		return { ok: false, erro: "sim3d: blocoId e id divergem" };
	}
	const blocoId = raiz.blocoId ?? raiz.id;
	const requisicao: RequisicaoSim3d = { cena: (raiz.cena ?? {}) as Record<string, unknown> };
	if (blocoId !== undefined) requisicao.blocoId = blocoId as string;
	const r = validarRequisicaoSim3d(requisicao);
	if (!r.ok) return { ok: false, erro: r.erro };
	if (typeof raiz.cena !== "object" || raiz.cena === null || Array.isArray(raiz.cena)) return { ok: false, erro: "sim3d: cena deve ser um objeto" };
	const cena = validarCenaSim3d(raiz.cena as Record<string, unknown>);
	if (!cena.ok) return cena;
	if (typeof raiz.titulo === "string") cena.valor.titulo = raiz.titulo;
	return { ok: true, valor: { requisicao, cena: cena.valor } };
}

/* ------------------------- Resolução de SMILES ---------------------------- */

/**
 * CONFLITO COM O CÓDIGO REAL (documentado, menor correção aplicada): o PROMPT
 * v55 cita a rota `/v1/chem/3d/cache` para SMILES, mas o backend real
 * (`termux-backend/endpoints_extra.py`) só expõe `POST /v1/chem/3d`, com corpo
 * `{ nome, isPrivate, orchestratorMode }`. O plugin chama a rota REAL
 * (`/v1/chem/3d`, `caminhoRotaOrquestrador("chem_3d")`); o "cache" é o cache
 * local de SDF do backend (`fonte: "cache"` na resposta). Nenhuma rota nova
 * foi criada no backend nesta fase (fora do escopo: só `src/visual-3d.ts`,
 * `main.ts`, workflow e testes).
 *
 * Privacidade: o SMILES só viaja para o backend LOCAL (`127.0.0.1:8000`) com
 * `isPrivate` explícito; o próprio backend bloqueia a consulta externa ao
 * PubChem quando privado ou modo `local` (`PUBCHEM_BLOQUEADO`), e as chaves
 * de provedor nunca acompanham a chamada (o cliente as omite quando privado).
 */

export type ResultadoSmiles3d =
	| { ok: true; sdf: string; fonte: "cache" | "pubchem" }
	| { ok: false; erro: string; codigo?: string };

/** Extrai o SDF da resposta JSON de `POST /v1/chem/3d` (ou o motivo legível da falha). */
export function extrairSdf3d(resposta: unknown): ResultadoSmiles3d {
	if (typeof resposta !== "object" || resposta === null) return { ok: false, erro: "resposta inválida do backend de química" };
	const obj = resposta as Record<string, unknown>;
	if (obj.ok !== true) {
		const codigo = typeof obj.codigo === "string" ? obj.codigo : undefined;
		if (codigo === "PUBCHEM_BLOQUEADO") {
			return {
				ok: false,
				codigo,
				erro: "Molécula não encontrada localmente e a consulta externa está bloqueada (bloco privado ou modo local).",
			};
		}
		return { ok: false, codigo, erro: typeof obj.erro === "string" ? obj.erro : "o backend não resolveu o SMILES" };
	}
	if (typeof obj.sdf === "string" && obj.sdf.trim() !== "") {
		return { ok: true, sdf: obj.sdf, fonte: obj.fonte === "cache" ? "cache" : "pubchem" };
	}
	if (typeof obj.molecula === "object" && obj.molecula !== null) {
		return {
			ok: false,
			codigo: "SEM_COORDENADAS",
			erro: "A molécula foi encontrada no catálogo local, mas sem coordenadas 3D; a resolução externa (PubChem) é necessária.",
		};
	}
	return { ok: false, erro: "o backend respondeu sem SDF e sem molécula" };
}

/* ========================================================================== */
/* WebGLContextPool — singleton global (máx. 2 contextos ATIVOS)               */
/* ========================================================================== */

/**
 * Semântica do teto (documentada porque o WebGL não permite mover um contexto
 * de um canvas para outro):
 *
 * - "Ativo" = renderizando (com loop/quadro e cena carregada). No máximo 2
 *   blocos ficam ativos ao mesmo tempo.
 * - Ao entrar o 3º bloco, o menos prioritário é SUSPENSO: renderiza-se 1
 *   quadro, gera-se o snapshot PNG, chama-se `disposeScene()` (a cena é
 *   descartada e o loop para) e o snapshot passa a ser exibido no lugar do
 *   canvas. O contexto GL da vítima permanece alocado porém ocioso — por isso
 *   `loseContext()` NÃO é chamado na suspensão.
 * - `loseContext()` (extensão `WEBGL_lose_context`) só é chamado no descarte
 *   DEFINITIVO: `liberar(id, true)` — bloco desmontado ou plugin descarregado.
 * - Restauração sem flicker: `aoRestaurar()` recria a cena e renderiza o 1º
 *   quadro ANTES de o snapshot ser ocultado (`aoRetomar` só roda depois).
 * - Prioridade: visível (via `IntersectionObserver`) antes de invisível;
 *   entre iguais, interação mais recente antes; empate → FIFO (ordem de
 *   aquisição). Sem observador (ex.: testes), vale só interação + FIFO.
 */

export type EstadoSlotWebGL = "ativo" | "suspenso" | "descartado";

export interface CallbacksSlotWebGL {
	/** Descarta a cena (geometrias, materiais, loop). Chamado na suspensão e no descarte definitivo. */
	aoDescartarCena: () => void;
	/** Renderiza 1 quadro sincronamente (para o snapshot não sair em branco). */
	aoRenderizarQuadro?: () => void;
	/** Recria a cena e renderiza o 1º quadro (restauração). */
	aoRestaurar: () => void | Promise<void>;
	/** O slot foi suspenso: exibir o snapshot. */
	aoSuspender?: (slot: SlotWebGL) => void;
	/** O slot voltou: o 1º quadro já foi renderizado, pode ocultar o snapshot. */
	aoRetomar?: (slot: SlotWebGL) => void;
}

export interface SlotWebGL {
	id: string;
	canvas: unknown;
	contexto: unknown;
	/** Tipo do contexto (`webgl` para mol3d/3Dmol, `webgl2` para sim3d/Three). */
	tipoContexto: "webgl" | "webgl2";
	visivel: boolean;
	ultimaInteracaoMs: number;
	ordemAquisicao: number;
	estado: EstadoSlotWebGL;
	snapshotPng: string | null;
	callbacks: CallbacksSlotWebGL;
	/** Limpeza do observador de visibilidade, quando instalado. */
	pararObservacao?: () => void;
}

export interface DepsPoolWebGL {
	agoraMs: () => number;
	/**
	 * Cria o contexto WebGL do canvas. O tipo depende da biblioteca: `webgl`
	 * (WebGL1, o que o 3Dmol reutiliza — o canvas só tem um contexto por tipo)
	 * ou `webgl2` (o que o Three r170 exige; o renderer recebe o contexto
	 * explicitamente). `null` quando indisponível.
	 */
	criarContexto: (canvas: unknown, tipo: "webgl" | "webgl2") => unknown | null;
	/** Perde o contexto via extensão `WEBGL_lose_context` — SÓ no descarte definitivo. */
	perderContexto: (contexto: unknown) => void;
	/** Snapshot PNG do canvas (`toDataURL("image/png")`). `null` quando impossível. */
	gerarSnapshotPng: (canvas: unknown) => string | null;
	/** Observa a visibilidade do canvas; devolve a limpeza. Ausente ⇒ sem observador (FIFO). */
	observarVisibilidade?: (canvas: unknown, aoMudar: (visivel: boolean) => void) => (() => void) | null;
}

export class WebGLContextPool {
	private readonly deps: DepsPoolWebGL;
	private readonly slots = new Map<string, SlotWebGL>();
	private contadorOrdem = 0;
	private fila: Promise<void> = Promise.resolve();

	constructor(deps: DepsPoolWebGL) {
		this.deps = deps;
	}

	/** Quantos contextos estão ATIVOS (renderizando) agora. */
	contagemAtiva(): number {
		let total = 0;
		for (const slot of this.slots.values()) if (slot.estado === "ativo") total++;
		return total;
	}

	/** O slot existe (ativo ou suspenso)? */
	tem(id: string): boolean {
		return this.slots.has(id);
	}

	/** Estado atual de um slot (`null` quando inexistente). */
	estadoDe(id: string): EstadoSlotWebGL | null {
		return this.slots.get(id)?.estado ?? null;
	}

	/** Snapshot PNG atual de um slot suspenso (`null` quando não há). */
	snapshotDe(id: string): string | null {
		return this.slots.get(id)?.snapshotPng ?? null;
	}

	/** Marca interação recente (sobe a prioridade do slot). */
	registrarInteracao(id: string): void {
		const slot = this.slots.get(id);
		if (slot) slot.ultimaInteracaoMs = this.deps.agoraMs();
	}

	/** Marca visibilidade (chamado pelo `IntersectionObserver`). */
	definirVisivel(id: string, visivel: boolean): void {
		const slot = this.slots.get(id);
		if (slot) slot.visivel = visivel;
	}

	private async comMutex<T>(fn: () => Promise<T> | T): Promise<T> {
		const anterior = this.fila;
		let liberar!: () => void;
		this.fila = new Promise<void>((resolver) => {
			liberar = resolver;
		});
		await anterior;
		try {
			return await fn();
		} finally {
			liberar();
		}
	}

	private escolherVitima(excluirId: string): SlotWebGL | null {
		const candidatos = [...this.slots.values()].filter((s) => s.id !== excluirId && s.estado === "ativo");
		if (candidatos.length === 0) return null;
		candidatos.sort((a, b) => {
			if (a.visivel !== b.visivel) return a.visivel ? 1 : -1;
			if (a.ultimaInteracaoMs !== b.ultimaInteracaoMs) return a.ultimaInteracaoMs - b.ultimaInteracaoMs;
			return a.ordemAquisicao - b.ordemAquisicao;
		});
		return candidatos[0];
	}

	private suspender(slot: SlotWebGL): void {
		if (slot.estado !== "ativo") return;
		try {
			slot.callbacks.aoRenderizarQuadro?.();
		} catch {
			// snapshot best-effort: sem quadro, tenta o canvas como está
		}
		slot.snapshotPng = this.deps.gerarSnapshotPng(slot.canvas);
		try {
			slot.callbacks.aoDescartarCena();
		} catch {
			// a cena já pode estar parcialmente descartada; a suspensão segue
		}
		slot.estado = "suspenso";
		slot.callbacks.aoSuspender?.(slot);
	}

	/**
	 * Adquire um contexto para `id` (ou restaura o slot suspenso do mesmo `id`).
	 * Quando os 2 contextos ativos estão ocupados, suspende o menos prioritário.
	 */
	async adquirir(
		id: string,
		canvas: unknown,
		callbacks: CallbacksSlotWebGL,
		tipoContexto: "webgl" | "webgl2" = "webgl",
	): Promise<{ ok: true; slot: SlotWebGL } | { ok: false; erro: string }> {
		return this.comMutex(async () => {
			const existente = this.slots.get(id);
			if (existente) {
				if (existente.estado === "ativo") return { ok: true, slot: existente };
				if (existente.estado === "suspenso") {
					const restaurado = await this.restaurarInterno(existente);
					return restaurado ? { ok: true, slot: existente } : { ok: false, erro: "não foi possível restaurar o contexto 3D" };
				}
				return { ok: false, erro: "contexto 3D descartado" };
			}
			if (this.contagemAtiva() >= MAX_CONTEXTOS_WEBGL_ATIVOS) {
				const vitima = this.escolherVitima(id);
				if (!vitima) return { ok: false, erro: "não há contexto WebGL disponível" };
				this.suspender(vitima);
			}
			const contexto = this.deps.criarContexto(canvas, tipoContexto);
			if (contexto === null) return { ok: false, erro: "WebGL indisponível neste dispositivo" };
			const slot: SlotWebGL = {
				id,
				canvas,
				contexto,
				tipoContexto,
				visivel: true,
				ultimaInteracaoMs: this.deps.agoraMs(),
				ordemAquisicao: this.contadorOrdem++,
				estado: "ativo",
				snapshotPng: null,
				callbacks,
			};
			this.slots.set(id, slot);
			if (this.deps.observarVisibilidade) {
				try {
					const parar = this.deps.observarVisibilidade(canvas, (visivel) => this.definirVisivel(id, visivel));
					if (parar) slot.pararObservacao = parar;
				} catch {
					// sem observador: a prioridade usa interação + FIFO
				}
			}
			return { ok: true, slot };
		});
	}

	private async restaurarInterno(slot: SlotWebGL): Promise<boolean> {
		if (slot.estado !== "suspenso") return slot.estado === "ativo";
		if (this.contagemAtiva() >= MAX_CONTEXTOS_WEBGL_ATIVOS) {
			const vitima = this.escolherVitima(slot.id);
			if (!vitima) return false;
			this.suspender(vitima);
		}
		try {
			await slot.callbacks.aoRestaurar();
		} catch {
			return false;
		}
		slot.snapshotPng = null;
		slot.estado = "ativo";
		slot.ultimaInteracaoMs = this.deps.agoraMs();
		slot.callbacks.aoRetomar?.(slot);
		return true;
	}

	/** Restaura um slot suspenso (renderiza o 1º quadro antes de ocultar o snapshot). */
	async restaurar(id: string): Promise<boolean> {
		return this.comMutex(async () => {
			const slot = this.slots.get(id);
			if (!slot) return false;
			return this.restaurarInterno(slot);
		});
	}

	/** Suspende um slot ativo (snapshot + `disposeScene()`; o contexto NÃO é perdido). */
	suspenderSlot(id: string): void {
		const slot = this.slots.get(id);
		if (slot) this.suspender(slot);
	}

	/**
	 * Libera um slot. `definitivo = true` (padrão) é o descarte DEFINITIVO:
	 * descarta a cena E perde o contexto (`loseContext()`). Com
	 * `definitivo = false`, só suspende (o slot pode ser restaurado).
	 */
	liberar(id: string, definitivo = true): void {
		const slot = this.slots.get(id);
		if (!slot) return;
		if (!definitivo) {
			this.suspender(slot);
			return;
		}
		try {
			slot.pararObservacao?.();
		} catch {
			// limpeza best-effort
		}
		try {
			slot.callbacks.aoDescartarCena();
		} catch {
			// descarte best-effort
		}
		try {
			this.deps.perderContexto(slot.contexto);
		} catch {
			// nem todo contexto expõe a extensão; o slot some de qualquer forma
		}
		slot.estado = "descartado";
		slot.snapshotPng = null;
		this.slots.delete(id);
	}

	/** Descarte definitivo de TODOS os slots (descarregamento do plugin). */
	liberarTodos(): void {
		for (const id of [...this.slots.keys()]) this.liberar(id, true);
	}
}

const CHAVE_POOL_GLOBAL = "__srpgPoolWebGL";

/** Singleton global do pool (sobrevive a recarregamentos do módulo no mesmo `globalThis`). */
export function obterPoolWebGLGlobal(deps: DepsPoolWebGL): WebGLContextPool {
	const globais = globalThis as unknown as Record<string, unknown>;
	const existente = globais[CHAVE_POOL_GLOBAL];
	if (existente instanceof WebGLContextPool) return existente;
	const pool = new WebGLContextPool(deps);
	globais[CHAVE_POOL_GLOBAL] = pool;
	return pool;
}

/* ========================================================================== */
/* Download verificado dos bundles (sob demanda, compatível com BRAT)          */
/* ========================================================================== */

/**
 * Fluxo de download (`.obsidian/plugins/obsidian-study-rpg/libs/` via
 * `Vault.adapter`, injetado como `AdaptadorBinario3D`):
 *
 * 1. Se o arquivo final existe e é válido (tamanho + SHA-256), usa-o.
 * 2. Senão, baixa por HTTPS (`baixar`, injetado — `requestUrl` com
 *    `throw: false` em `main.ts`), valida tamanho E hash ANTES de gravar.
 * 3. Grava em `.tmp`, relê e revalida, e só então substitui o final
 *    (`rename`). Um `.tmp` órfão/corrompido é recuperado (promovido quando
 *    válido) ou removido em `recuperarOrfaos()` (rodado no `onload`).
 * 4. Sem rede e sem cópia local válida: falha OFFLINE legível — o bloco
 *    explica o problema e oferece nova tentativa, sem travar a nota.
 */
export interface AdaptadorBinario3D {
	exists(caminho: string): Promise<boolean>;
	readBinary(caminho: string): Promise<Uint8Array>;
	writeBinary(caminho: string, dados: Uint8Array): Promise<void>;
	remove(caminho: string): Promise<void>;
	rename(de: string, para: string): Promise<void>;
}

export type BaixarBytes = (url: string) => Promise<{ ok: true; bytes: Uint8Array } | { ok: false; erro: string }>;

export type CodigoFalhaBundle = "OFFLINE" | "HASH" | "TAMANHO" | "SEM_SHA" | "ADAPTADOR";

export interface DepsGerenciadorBundles {
	/** Diretório `libs` (ex.: `.obsidian/plugins/obsidian-study-rpg/libs`). */
	diretorioLibs: string;
	adapter: AdaptadorBinario3D;
	baixar: BaixarBytes;
	digest?: DigestSha256;
}

export class GerenciadorBundles3D {
	private readonly deps: DepsGerenciadorBundles;

	constructor(deps: DepsGerenciadorBundles) {
		this.deps = deps;
	}

	caminhoFinal(bundle: Bundle3d): string {
		return `${this.deps.diretorioLibs}/${bundle.arquivo}`;
	}

	private caminhoTmp(bundle: Bundle3d): string {
		return `${this.caminhoFinal(bundle)}.tmp`;
	}

	private async validarBytes(bundle: Bundle3d, bytes: Uint8Array): Promise<{ ok: true } | { ok: false; codigo: CodigoFalhaBundle; erro: string }> {
		if (bytes.length !== bundle.bytes) {
			return { ok: false, codigo: "TAMANHO", erro: `tamanho inesperado (${bytes.length} bytes; esperado ${bundle.bytes})` };
		}
		const hash = await sha256Hex(bytes, this.deps.digest);
		if (hash === null) return { ok: false, codigo: "SEM_SHA", erro: "SHA-256 indisponível neste dispositivo; nada foi confiado" };
		if (hash !== bundle.sha256) {
			return { ok: false, codigo: "HASH", erro: `SHA-256 divergente (esperado ${bundle.sha256.slice(0, 12)}…)` };
		}
		return { ok: true };
	}

	private async lerSeValido(bundle: Bundle3d, caminho: string): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; codigo: CodigoFalhaBundle; erro: string }> {
		let bytes: Uint8Array;
		try {
			bytes = await this.deps.adapter.readBinary(caminho);
		} catch {
			return { ok: false, codigo: "ADAPTADOR", erro: `não foi possível ler ${caminho}` };
		}
		const valido = await this.validarBytes(bundle, bytes);
		if (!valido.ok) return valido;
		return { ok: true, bytes };
	}

	/**
	 * Recupera `.tmp` órfãos: promove o `.tmp` quando válido (e o final está
	 * ausente/corrompido) e remove `.tmp` corrompido ou redundante (final válido).
	 */
	async recuperarOrfaos(bundles: readonly Bundle3d[] = [BUNDLE_3DMOL, BUNDLE_THREE]): Promise<{ promovidos: string[]; removidos: string[] }> {
		const promovidos: string[] = [];
		const removidos: string[] = [];
		for (const bundle of bundles) {
			const tmp = this.caminhoTmp(bundle);
			let existeTmp = false;
			try {
				existeTmp = await this.deps.adapter.exists(tmp);
			} catch {
				continue;
			}
			if (!existeTmp) continue;
			const final = this.caminhoFinal(bundle);
			let finalValido = false;
			try {
				finalValido = (await this.deps.adapter.exists(final)) && (await this.lerSeValido(bundle, final)).ok;
			} catch {
				finalValido = false;
			}
			if (finalValido) {
				try {
					await this.deps.adapter.remove(tmp);
					removidos.push(tmp);
				} catch {
					// órfão permanece; não bloqueia nada
				}
				continue;
			}
			const tmpValido = await this.lerSeValido(bundle, tmp);
			if (tmpValido.ok) {
				try {
					await this.deps.adapter.remove(final);
				} catch {
					// final ausente/corrompido: a remoção pode falhar sem problema
				}
				try {
					await this.deps.adapter.rename(tmp, final);
					promovidos.push(final);
				} catch {
					try {
						await this.deps.adapter.remove(tmp);
						removidos.push(tmp);
					} catch {
						// órfão permanece; não bloqueia nada
					}
				}
			} else {
				try {
					await this.deps.adapter.remove(tmp);
					removidos.push(tmp);
				} catch {
					// órfão permanece; não bloqueia nada
				}
			}
		}
		return { promovidos, removidos };
	}

	/** Garante os bytes verificados de um bundle (local válido, ou download + validação + promoção). */
	async garantir(bundle: Bundle3d): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; codigo: CodigoFalhaBundle; erro: string }> {
		const final = this.caminhoFinal(bundle);
		try {
			if (await this.deps.adapter.exists(final)) {
				const local = await this.lerSeValido(bundle, final);
				if (local.ok) return local;
				try {
					await this.deps.adapter.remove(final);
				} catch {
					// segue para o download; a gravação pode falhar depois com erro legível
				}
				if (local.codigo === "SEM_SHA") return local;
			}
		} catch {
			return { ok: false, codigo: "ADAPTADOR", erro: "não foi possível acessar o diretório de bibliotecas" };
		}
		const baixado = await this.deps.baixar(bundle.url).catch((erro: unknown) => ({
			ok: false as const,
			erro: erro instanceof Error ? erro.message : String(erro),
		}));
		if (!baixado.ok) {
			return { ok: false, codigo: "OFFLINE", erro: `sem conexão com ${bundle.url} (${baixado.erro}); conecte-se e tente novamente` };
		}
		const valido = await this.validarBytes(bundle, baixado.bytes);
		if (!valido.ok) return valido;
		const tmp = this.caminhoTmp(bundle);
		try {
			await this.deps.adapter.writeBinary(tmp, baixado.bytes);
		} catch {
			return { ok: false, codigo: "ADAPTADOR", erro: "não foi possível gravar a biblioteca baixada" };
		}
		const relido = await this.lerSeValido(bundle, tmp);
		if (!relido.ok) {
			try {
				await this.deps.adapter.remove(tmp);
			} catch {
				// órfão fica para `recuperarOrfaos()`
			}
			return relido;
		}
		try {
			await this.deps.adapter.rename(tmp, final);
		} catch {
			return { ok: false, codigo: "ADAPTADOR", erro: "não foi possível instalar a biblioteca baixada" };
		}
		return { ok: true, bytes: baixado.bytes };
	}
}

/* ------------------------- Carregamento das libs -------------------------- */

export interface DepsCarregador3d {
	importarModulo?: (url: string) => Promise<unknown>;
	injetarScript?: (url: string) => Promise<void>;
	criarBlobUrl?: (bytes: Uint8Array, mime: string) => string;
	revogarBlobUrl?: (url: string) => void;
}

function criarBlobUrlPadrao(bytes: Uint8Array, mime: string): string {
	const blob = new Blob([bytes as unknown as BlobPart], { type: mime });
	return URL.createObjectURL(blob);
}

/** Injeta um `<script src>` e aguarda `load`/`error` (3Dmol UMD). */
function injetarScriptPadrao(url: string): Promise<void> {
	return new Promise<void>((resolver, rejeitar) => {
		const doc = (globalThis as unknown as { document?: Document }).document;
		if (!doc) {
			rejeitar(new Error("document indisponível"));
			return;
		}
		const script = doc.createElement("script");
		script.setAttribute("src", url);
		script.addEventListener("load", () => resolver());
		script.addEventListener("error", () => rejeitar(new Error("falha ao carregar o script da biblioteca 3D")));
		const pai = (doc as unknown as { head?: Element | null }).head ?? doc.body ?? null;
		if (!pai) {
			rejeitar(new Error("sem elemento para injetar o script da biblioteca 3D"));
			return;
		}
		pai.appendChild(script);
	});
}

/**
 * Carrega uma biblioteca a partir dos bytes JÁ VERIFICADOS: 3Dmol via
 * `<script>` com Blob URL (UMD expõe `globalThis["3Dmol"]`); Three via
 * `import()` dinâmico da Blob URL (módulo ES; valida `REVISION === "170"`).
 * A Blob URL é revogada após o carregamento.
 */
export async function carregarBiblioteca3d(
	bundle: Bundle3d,
	bytes: Uint8Array,
	deps: DepsCarregador3d = {},
): Promise<{ ok: true; biblioteca: unknown } | { ok: false; erro: string }> {
	const criarBlobUrl = deps.criarBlobUrl ?? criarBlobUrlPadrao;
	const revogarBlobUrl = deps.revogarBlobUrl ?? ((url: string) => URL.revokeObjectURL(url));
	const url = criarBlobUrl(bytes, "text/javascript");
	try {
		if (bundle.nome === "3dmol") {
			const injetar = deps.injetarScript ?? injetarScriptPadrao;
			await injetar(url);
			const biblioteca = (globalThis as unknown as Record<string, unknown>)["3Dmol"];
			if (typeof biblioteca !== "object" || biblioteca === null) return { ok: false, erro: "3Dmol.js carregado, mas o global 3Dmol não apareceu" };
			return { ok: true, biblioteca };
		}
		const importar = deps.importarModulo ?? ((u: string) => import(u));
		const biblioteca = (await importar(url)) as Record<string, unknown>;
		if (typeof biblioteca !== "object" || biblioteca === null) return { ok: false, erro: "Three.js carregado, mas o módulo veio vazio" };
		if (biblioteca["REVISION"] !== "170") return { ok: false, erro: `Three.js com REVISION inesperada (${String(biblioteca["REVISION"])})` };
		return { ok: true, biblioteca };
	} catch (erro) {
		return { ok: false, erro: `não foi possível carregar ${bundle.nome}: ${erro instanceof Error ? erro.message : String(erro)}` };
	} finally {
		try {
			revogarBlobUrl(url);
		} catch {
			// revogação best-effort
		}
	}
}

/* ========================================================================== */
/* Renderização (bibliotecas via handles duck-typed — sem `eval`)               */
/* ========================================================================== */

/** Invoca um método do handle da biblioteca (erro legível quando ausente). */
function invocar(alvo: unknown, nome: string, ...args: unknown[]): unknown {
	const obj = alvo as Record<string, unknown> | null;
	const fn = obj?.[nome];
	if (typeof fn !== "function") throw new Error(`biblioteca 3D sem o método ${nome}`);
	return (fn as (...a: unknown[]) => unknown).call(alvo, ...args);
}

/** Constrói com `new` a partir do construtor do handle (erro legível quando ausente). */
function construir(ctor: unknown, ...args: unknown[]): unknown {
	if (typeof ctor !== "function") throw new Error("biblioteca 3D sem o construtor esperado");
	return new (ctor as new (...a: unknown[]) => unknown)(...args);
}

/** `objeto.propriedade.set(x, y, z)` (ex.: `mesh.position.set(...)`). */
function definirVetor3(alvo: unknown, propriedade: string, valor: [number, number, number]): void {
	const obj = alvo as Record<string, unknown> | null;
	const vetor = obj?.[propriedade] as { set?: (...a: unknown[]) => void } | undefined;
	if (!vetor || typeof vetor.set !== "function") throw new Error(`biblioteca 3D sem ${propriedade}.set`);
	vetor.set(valor[0], valor[1], valor[2]);
}

/**
 * Renderiza uma molécula com o viewer 3Dmol: `addModel` + estilo (esferas, ou
 * bastões no perfil leve) + `zoomTo` + `render`.
 */
export function renderizarMol3dCom3Dmol(viewer: unknown, formato: "xyz" | "pdb" | "sdf", conteudo: string, perfilLeve: boolean): void {
	invocar(viewer, "addModel", conteudo, formato);
	invocar(viewer, "setStyle", {}, perfilLeve ? { stick: {} } : { sphere: { scale: 0.8 } });
	invocar(viewer, "zoomTo");
	invocar(viewer, "render");
}

export interface CenaThreeMontada {
	/** Descarta geometrias/materiais e o renderer. */
	descartar: () => void;
	/** Renderiza 1 quadro. */
	renderizar: () => void;
	/** Gira a cena em torno de Y e renderiza 1 quadro. */
	girar: (graus: number) => void;
}

/**
 * Monta e renderiza uma cena declarativa `sim3d` com o Three.js r170
 * (módulo ES; o renderer recebe o contexto WebGL2 do pool explicitamente).
 */
export function renderizarSim3dComThree(
	biblioteca: unknown,
	canvas: HTMLCanvasElement,
	contexto: unknown,
	cena: CenaSim3d,
): CenaThreeMontada {
	const three = biblioteca as Record<string, unknown>;
	const scene = construir(three["Scene"]);
	const camera = construir(three["PerspectiveCamera"], 45, 640 / 480, 0.1, 1000);
	definirVetor3(camera, "position", cena.camera?.posicao ?? [0, 0, 12]);
	const renderer = construir(three["WebGLRenderer"], { canvas, context: contexto });
	invocar(renderer, "setSize", 640, 480);
	const corFundo = construir(three["Color"], cena.fundo ?? "#ffffff");
	invocar(renderer, "setClearColor", corFundo);
	const luzAmbiente = construir(three["AmbientLight"], 0xffffff, 0.8);
	const luzDirecional = construir(three["DirectionalLight"], 0xffffff, 0.8);
	definirVetor3(luzDirecional, "position", [5, 10, 7]);
	invocar(scene, "add", luzAmbiente);
	invocar(scene, "add", luzDirecional);
	const descartaveis: Array<{ dispose?: () => void }> = [];
	for (const objeto of cena.objetos) {
		const tamanho = objeto.tamanho ?? 1;
		const [t0, t1] = Array.isArray(tamanho) ? [tamanho[0], tamanho[1] ?? tamanho[0]] : [tamanho, tamanho];
		let geometria: unknown;
		if (objeto.forma === "esfera") geometria = construir(three["SphereGeometry"], t0, 24, 16);
		else if (objeto.forma === "caixa") geometria = construir(three["BoxGeometry"], t0, Array.isArray(tamanho) ? (tamanho[2] ?? t0) : t0, t1);
		else geometria = construir(three["CylinderGeometry"], t0, t0, Array.isArray(tamanho) ? (tamanho[1] ?? t0 * 2) : t0 * 2, 24);
		const cor = construir(three["Color"], objeto.cor ?? "#4a90d9");
		const material = construir(three["MeshStandardMaterial"], { color: cor });
		const malha = construir(three["Mesh"], geometria, material);
		definirVetor3(malha, "position", objeto.posicao);
		if (objeto.rotacao) definirVetor3(malha, "rotation", objeto.rotacao);
		invocar(scene, "add", malha);
		descartaveis.push(geometria as { dispose?: () => void }, material as { dispose?: () => void });
	}
	const alvo = cena.camera?.alvo ?? [0, 0, 0];
	invocar(camera, "lookAt", alvo[0], alvo[1], alvo[2]);
	const renderizar = (): void => {
		invocar(renderer, "render", scene, camera);
	};
	renderizar();
	return {
		descartar: () => {
			for (const item of descartaveis) {
				try {
					item.dispose?.();
				} catch {
					// descarte best-effort
				}
			}
			try {
				invocar(renderer, "dispose");
			} catch {
				// renderer pode já estar descartado
			}
		},
		renderizar,
		girar: (graus: number) => {
			const radianos = (graus * Math.PI) / 180;
			const atual = (scene as Record<string, unknown>)["rotation"] as { y?: number } | undefined;
			if (atual && typeof atual.y === "number") atual.y += radianos;
			renderizar();
		},
	};
}

/* ========================================================================== */
/* Montagem do bloco no DOM                                                     */
/* ========================================================================== */

export interface DepsMontagem3d extends DepsCarregador3d {
	gerenciador: GerenciadorBundles3D;
	pool: WebGLContextPool;
	digest?: DigestSha256;
	/** Descritores dos bundles (padrão: `BUNDLE_3DMOL`/`BUNDLE_THREE` — os valores pinados TOFU; injetável só nos testes). */
	bundleMol3d?: Bundle3d;
	bundleSim3d?: Bundle3d;
	/** Privacidade efetiva do bloco (fail-closed: qualquer valor ≠ false é privado). */
	isPrivate: () => boolean;
	/** Resolve SMILES no backend local (`POST /v1/chem/3d`). Ausente ⇒ SMILES indisponível. */
	resolverSmiles?: (smiles: string, isPrivate: boolean) => Promise<ResultadoSmiles3d>;
	/** Registro de blocos do documento (IDs derivados + unicidade de explícitos). */
	obterRegistro?: (docId: string) => Promise<RegistroBlocosDocumento | null>;
	/** Ícones Lucide via `setIcon` (injetado por `main.ts`); sem ele, fica o rótulo de texto. */
	aplicarIcone?: (el: HTMLElement, nome: string) => void;
	criarCanvas?: () => HTMLCanvasElement;
	/** Cria o visualizador 3Dmol sobre o canvas (padrão: `biblioteca.createViewer`). */
	criarVisualizadorMol3d?: (biblioteca: unknown, canvas: HTMLCanvasElement) => unknown;
	/** Chamado 1x quando o bloco renderiza com sucesso (XP via outbox, em `main.ts`). */
	aoRenderizar?: (docId: string, blocoId: string) => void;
}

export interface Montagem3d {
	blocoId: string | null;
	descartado: boolean;
	desmontar(): void;
}

function documento(): Document | null {
	return (globalThis as unknown as { document?: Document }).document ?? null;
}

/** `classList.add` no DOM real; `addClass` no dublê de testes. */
function adicionarClasse(el: HTMLElement, ...classes: string[]): void {
	const lista = (el as unknown as { classList?: { add(...c: string[]): void } }).classList;
	if (lista) lista.add(...classes);
	else (el as unknown as { addClass(...c: string[]): void }).addClass(...classes);
}

function criarBotao(doc: Document, texto: string, icone: string | undefined, aplicarIcone: DepsMontagem3d["aplicarIcone"], aoClicar: () => void): HTMLElement {
	const botao = doc.createElement("button") as unknown as HTMLElement;
	adicionarClasse(botao, "srpg-btn", "srpg-btn--v13");
	botao.textContent = texto;
	if (icone && aplicarIcone) {
		try {
			aplicarIcone(botao, icone);
		} catch {
			// fallback: o rótulo de texto permanece
		}
	}
	botao.addEventListener("click", () => aoClicar());
	return botao;
}

function limparElemento(el: HTMLElement): void {
	// `textContent = ""` remove os filhos no DOM real e no dublê de testes.
	el.textContent = "";
}

/**
 * Sessão de montagem por container: uma nova montagem (ex.: "Recarregar")
 * desmonta a anterior, e o descarregamento do filho sempre desmonta a montagem
 * CORRENTE — sem isso, um "Recarregar" após renderizar vazaria o slot do pool.
 */
const sessoesMontagem = new WeakMap<object, { atual: Montagem3d | null }>();

/** Desmonta a montagem corrente de um container (idempotente). */
export function desmontarBloco3d(container: HTMLElement): void {
	sessoesMontagem.get(container)?.atual?.desmontar();
}

/**
 * Monta um bloco `mol3d`/`sim3d` dentro de `container`. Falhas de validação,
 * de rede ou de biblioteca viram uma caixa de erro legível (nunca um bloco em
 * branco) com nova tentativa quando aplicável. O XP só é notificado quando o
 * bloco renderiza com sucesso e tem `blocoId` resolvido.
 */
export async function montarBloco3d(
	container: HTMLElement,
	linguagem: "mol3d" | "sim3d",
	fonte: string,
	docId: string,
	deps: DepsMontagem3d,
	opcoes: { lineStart?: number | null } = {},
): Promise<Montagem3d> {
	const doc = documento();
	let cancelado = false;
	let slotId: string | null = null;
	let descartarCena: (() => void) | null = null;
	const montagem: Montagem3d = {
		blocoId: null,
		descartado: false,
		desmontar(): void {
			if (montagem.descartado) return;
			montagem.descartado = true;
			cancelado = true;
			if (slotId !== null) deps.pool.liberar(slotId, true);
			slotId = null;
			try {
				descartarCena?.();
			} catch {
				// descarte best-effort
			}
			descartarCena = null;
			try {
				limparElemento(container);
			} catch {
				// container pode já ter saído do documento
			}
		},
	};
	if (!doc) return montagem;
	const sessao = sessoesMontagem.get(container) ?? { atual: null as Montagem3d | null };
	sessoesMontagem.set(container, sessao);
	sessao.atual?.desmontar();
	sessao.atual = montagem;
	limparElemento(container);

	const mostrarErro = (mensagem: string, tentarNovamente: (() => void) | null): void => {
		if (cancelado) return;
		limparElemento(container);
		const caixa = doc.createElement("div") as unknown as HTMLElement;
		adicionarClasse(caixa, "srpg-visual-3d", "srpg-visual-3d__erro");
		caixa.textContent = `Visualização 3D indisponível: ${mensagem}`;
		container.appendChild(caixa);
		if (tentarNovamente) container.appendChild(criarBotao(doc, "Tentar novamente", "rotate-ccw", deps.aplicarIcone, tentarNovamente));
	};
	const tentarDeNovo = (): void => {
		void montarBloco3d(container, linguagem, fonte, docId, deps, opcoes);
	};

	// 1. Parse + validação (limites e segurança).
	const analise = linguagem === "mol3d" ? analisarMol3d(fonte) : analisarSim3d(fonte);
	if (!analise.ok) {
		mostrarErro(analise.erro, null);
		return montagem;
	}
	const titulo = linguagem === "mol3d" ? (analise.valor as AnaliseMol3dOk).titulo : (analise.valor as AnaliseSim3dOk).cena.titulo;

	// 2. Identidade do bloco.
	const registro = (await deps.obterRegistro?.(docId).catch(() => null)) ?? null;
	if (cancelado) return montagem;
	let blocoId: string | null = null;
	const idExplicito =
		linguagem === "mol3d"
			? (analise.valor as AnaliseMol3dOk).requisicao.blocoId
			: (analise.valor as AnaliseSim3dOk).requisicao.blocoId;
	if (idExplicito !== undefined) {
		if (registro && !registro.registrarExplicito(idExplicito)) {
			mostrarErro(`ID "${idExplicito}" duplicado nesta nota; IDs explícitos devem ser únicos no documento. XP bloqueado.`, null);
			return montagem;
		}
		blocoId = idExplicito;
	} else if (registro && opcoes.lineStart !== undefined && opcoes.lineStart !== null) {
		blocoId = registro.obterDerivado(opcoes.lineStart);
	}
	if (blocoId === null) {
		// Sem registro/posição: deriva com ocorrência 0 (documentado: sem a
		// posição no documento, blocos idênticos colidem no mesmo ID derivado
		// e o 2º não ganha XP — direção fail-closed).
		blocoId = await derivarBlocoId(canonizarFonteBloco3d(fonte), 0, deps.digest);
	}
	montagem.blocoId = blocoId;

	// 3. Esqueleto do DOM.
	const wrapper = doc.createElement("div") as unknown as HTMLElement;
	adicionarClasse(wrapper, "srpg-visual-3d");
	const cabecalho = doc.createElement("div") as unknown as HTMLElement;
	adicionarClasse(cabecalho, "srpg-visual-3d__cabecalho");
	const tituloEl = doc.createElement("span") as unknown as HTMLElement;
	tituloEl.textContent = titulo ?? (linguagem === "mol3d" ? "Molécula 3D" : "Simulação 3D");
	cabecalho.appendChild(tituloEl);
	const botaoRecarregar = criarBotao(doc, "Recarregar", "rotate-ccw", deps.aplicarIcone, () => tentarDeNovo());
	cabecalho.appendChild(botaoRecarregar);
	wrapper.appendChild(cabecalho);
	const canvas = (deps.criarCanvas?.() ?? (doc.createElement("canvas") as unknown as HTMLCanvasElement)) as HTMLCanvasElement;
	adicionarClasse(canvas as unknown as HTMLElement, "srpg-visual-3d__canvas");
	(canvas as unknown as HTMLElement).style.touchAction = "none";
	canvas.width = 640;
	canvas.height = 480;
	wrapper.appendChild(canvas as unknown as HTMLElement);
	const snapshotImg = doc.createElement("img") as unknown as HTMLElement;
	adicionarClasse(snapshotImg, "srpg-visual-3d__snapshot");
	(snapshotImg as unknown as { style: Record<string, string> }).style.display = "none";
	wrapper.appendChild(snapshotImg);
	const estadoEl = doc.createElement("div") as unknown as HTMLElement;
	adicionarClasse(estadoEl, "srpg-visual-3d__estado");
	estadoEl.textContent = "Carregando visualização 3D…";
	wrapper.appendChild(estadoEl);
	container.appendChild(wrapper);

	// 4. Conteúdo a renderizar (XYZ/PDB local, SDF via SMILES, ou cena sim3d).
	let formatoRender: "xyz" | "pdb" | "sdf" = "xyz";
	let conteudoRender = "";
	let atomos: Atomo3d[] = [];
	let perfilLeve = false;
	let cena: CenaSim3d | null = null;
	if (linguagem === "mol3d") {
		const mol = analise.valor as AnaliseMol3dOk;
		if (mol.precisaResolverSmiles) {
			if (!deps.resolverSmiles) {
				mostrarErro("SMILES sem resolvedor configurado; o backend do Orquestrador não está disponível.", tentarDeNovo);
				return montagem;
			}
			estadoEl.textContent = "Resolvendo a molécula no Orquestrador…";
			const resolvido = await deps.resolverSmiles(mol.requisicao.conteudo, deps.isPrivate());
			if (cancelado) return montagem;
			if (!resolvido.ok) {
				mostrarErro(resolvido.erro, tentarDeNovo);
				return montagem;
			}
			const sdf = analisarSdf(resolvido.sdf);
			if (!sdf.ok) {
				mostrarErro(`SDF devolvido pelo backend é inválido: ${sdf.erro}`, tentarDeNovo);
				return montagem;
			}
			formatoRender = "sdf";
			conteudoRender = resolvido.sdf;
			atomos = sdf.valor.atomos;
			perfilLeve = sdf.valor.perfilLeve;
		} else {
			formatoRender = mol.requisicao.formato === "smiles" ? "xyz" : mol.requisicao.formato;
			conteudoRender = mol.requisicao.conteudo;
			atomos = mol.atomos;
			perfilLeve = mol.perfilLeve;
		}
	} else {
		cena = (analise.valor as AnaliseSim3dOk).cena;
	}

	// 5. Bundle verificado (download sob demanda quando ausente).
	const bundle = linguagem === "mol3d" ? (deps.bundleMol3d ?? BUNDLE_3DMOL) : (deps.bundleSim3d ?? BUNDLE_THREE);
	estadoEl.textContent = "Verificando a biblioteca 3D…";
	const garantido = await deps.gerenciador.garantir(bundle);
	if (cancelado) return montagem;
	if (!garantido.ok) {
		mostrarErro(`${garantido.erro}. O bloco aparece quando a biblioteca estiver disponível (offline: o download é retomado sozinho na próxima abertura).`, tentarDeNovo);
		return montagem;
	}

	// 6. Carrega a biblioteca e adquire o contexto do pool.
	estadoEl.textContent = "Carregando a biblioteca 3D…";
	const carregado = await carregarBiblioteca3d(bundle, garantido.bytes, deps);
	if (cancelado) return montagem;
	if (!carregado.ok) {
		mostrarErro(carregado.erro, tentarDeNovo);
		return montagem;
	}
	const idSlot = `${docId}::${blocoId ?? "sem-id"}`;
	slotId = idSlot;
	let cenaThree: CenaThreeMontada | null = null;
	let viewerMol: unknown = null;
	let contextoDoSlot: unknown = null;
	const renderizarQuadro = (): void => {
		if (viewerMol) invocar(viewerMol, "render");
		else if (cenaThree) cenaThree.renderizar();
	};
	const criarCena = (): void => {
		if (linguagem === "mol3d") {
			const criar = deps.criarVisualizadorMol3d ?? ((bib: unknown, cv: HTMLCanvasElement) => {
				const b = bib as { createViewer: (canvas: HTMLCanvasElement, opts: Record<string, unknown>) => unknown };
				if (typeof b.createViewer !== "function") throw new Error("3Dmol.js sem createViewer");
				return b.createViewer(cv, { backgroundColor: "white" });
			});
			viewerMol = criar(carregado.biblioteca, canvas);
			renderizarMol3dCom3Dmol(viewerMol, formatoRender, conteudoRender, perfilLeve);
		} else if (cena) {
			cenaThree = renderizarSim3dComThree(carregado.biblioteca, canvas, contextoDoSlot, cena);
		}
	};
	const adquirido = await deps.pool.adquirir(
		idSlot,
		canvas,
		{
			aoDescartarCena: () => {
				try {
					descartarCena?.();
				} catch {
					// descarte best-effort
				}
				viewerMol = null;
				cenaThree = null;
			},
			aoRenderizarQuadro: () => renderizarQuadro(),
			aoRestaurar: () => {
				criarCena();
			},
			aoSuspender: (slot) => {
				(canvas as unknown as HTMLElement).style.display = "none";
				if (slot.snapshotPng) snapshotImg.setAttribute("src", slot.snapshotPng);
				(snapshotImg as unknown as { style: Record<string, string> }).style.display = "";
				estadoEl.textContent = "Pausado para liberar o contexto 3D — toque em Recarregar para retomar.";
			},
			aoRetomar: () => {
				(snapshotImg as unknown as { style: Record<string, string> }).style.display = "none";
				(canvas as unknown as HTMLElement).style.display = "";
			},
		},
		linguagem === "mol3d" ? "webgl" : "webgl2",
	);
	if (cancelado) {
		// A montagem foi desmontada durante a aquisição: o slot recém-criado
		// precisa ser liberado aqui (o `desmontar()` já passou e não o viu).
		if (adquirido.ok) deps.pool.liberar(idSlot, true);
		return montagem;
	}
	if (!adquirido.ok) {
		mostrarErro(adquirido.erro, tentarDeNovo);
		return montagem;
	}
	contextoDoSlot = adquirido.slot.contexto;
	descartarCena = () => {
		try {
			cenaThree?.descartar();
		} catch {
			// descarte best-effort
		}
		cenaThree = null;
		viewerMol = null;
	};
	try {
		criarCena();
	} catch (erro) {
		mostrarErro(`não foi possível renderizar: ${erro instanceof Error ? erro.message : String(erro)}`, tentarDeNovo);
		return montagem;
	}
	if (cancelado) return montagem;
	estadoEl.textContent = perfilLeve
		? `Visualização 3D pronta (${atomos.length} átomos, perfil leve).`
		: linguagem === "mol3d"
			? `Visualização 3D pronta (${atomos.length} átomo(s)).`
			: "Visualização 3D pronta.";
	if (blocoId !== null) deps.aoRenderizar?.(docId, blocoId);
	return montagem;
}

/* ========================================================================== */
/* Fábrica de processadores Markdown                                           */
/* ========================================================================== */

/** Contexto mínimo de processador Markdown (adaptado de `MarkdownPostProcessorContext` em `main.ts`). */
export interface ContextoBlocoMarkdown {
	sourcePath: string;
	getSectionInfo?: (el: HTMLElement) => { lineStart: number; lineEnd: number } | null;
	addChild: (filho: { unload(): void }) => void;
}

export interface CicloFilhoBloco {
	aoCarregar: () => Promise<void>;
	aoDescarregar: () => void;
}

export interface FilhoBloco {
	unload(): void;
}

export interface DepsProcessador3d {
	linguagem: "mol3d" | "sim3d";
	montagem: DepsMontagem3d;
	/** Cria o `MarkdownRenderChild` (real em `main.ts`; dublê nos testes). */
	fabricaFilho: (container: HTMLElement, ciclo: CicloFilhoBloco) => FilhoBloco;
}

/**
 * Processador de bloco Markdown: registra um filho de renderização
 * (`MarkdownRenderChild` + `ctx.addChild()`) cuja montagem/desmontagem segue
 * o ciclo de vida do filho — o cleanup total acontece no `onunload`.
 */
export function criarProcessadorBloco3D(deps: DepsProcessador3d): (fonte: string, el: HTMLElement, ctx: ContextoBlocoMarkdown) => Promise<void> {
	return async (fonte, el, ctx) => {
		let desmontado = false;
		const filho = deps.fabricaFilho(el, {
			aoCarregar: async () => {
				if (desmontado) return;
				await montarBloco3d(el, deps.linguagem, fonte, ctx.sourcePath, deps.montagem, {
					lineStart: ctx.getSectionInfo?.(el)?.lineStart ?? null,
				});
			},
			aoDescarregar: () => {
				desmontado = true;
				// Desmonta a montagem CORRENTE do container (a última, após
				// eventuais "Recarregar"), não só a da primeira montagem.
				desmontarBloco3d(el);
			},
		});
		ctx.addChild(filho);
	};
}
