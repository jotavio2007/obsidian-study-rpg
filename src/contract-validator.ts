/**
 * Validador de contratos compartilhados v1.3.0 (PROMPT v55, Fase 0.1).
 *
 * Puro e sem dependências externas: implementa as regras normativas completas dos
 * contratos compartilhados (tipos, faixas numéricas, regexes, matrizes semânticas,
 * campos obrigatórios e limites em bytes) — não apenas reconhece valores literais.
 * Pode rodar em Node 22 (testes) e no plugin (sem importar o runtime do Obsidian).
 *
 * Privacidade (D1, fail-closed): só o valor `false` explícito significa "não privado".
 * Qualquer outro valor (desconhecido, ausente, inválido, sem opt-in explícito) é privado.
 */

import {
	BLOCO_ID_REGEX,
	CAMINHOS_PERMITIDOS_POR_MODO,
	EXECUTION_PATH_REGEX,
	LIMITE_AUDIO_BYTES,
	LIMITE_AUDIO_MS,
	LIMITE_COMBINADO_BYTES,
	LIMITE_CORPO_HTTP_BYTES,
	LIMITE_IMAGEM_BYTES,
	LIMITE_IMAGEM_PIXELS,
	LIMITE_PAYLOAD_STATUS_BYTES,
	LIMITE_TEXTO_BYTES,
	MAX_AUDIO_PARTES,
	MAX_IMAGENS,
	MAX_X_PROVIDER_KEYS_BYTES,
	type EstadoRevisaoDoc,
	type ExecutionStage,
	type ExecutionPathCaminho,
	type ExecutionPathModo,
	type NivelPrivacidade,
	type OrchestratorMode,
	type ParteConteudo,
	type TaskResultKind,
	type TaskStatusState,
} from "./types";

export type ResultadoValidacao = { ok: true } | { ok: false; erro: string };

function ok(): ResultadoValidacao {
	return { ok: true };
}

function falha(erro: string): ResultadoValidacao {
	return { ok: false, erro };
}

function ehObjeto(valor: unknown): valor is Record<string, unknown> {
	return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

/** Tamanho em bytes UTF-8 de um texto. */
export function bytesUtf8(texto: string): number {
	return new TextEncoder().encode(texto).length;
}

/**
 * Tamanho decodificado de uma string base64 (sem decodificar), ou `null` quando a
 * string não é base64 canônica (alfabeto inválido ou comprimento fora de múltiplo de 4).
 */
export function tamanhoDecodificadoBase64(base64: string): number | null {
	if (typeof base64 !== "string" || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return null;
	const pad = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
	return (base64.length / 4) * 3 - pad;
}

/* ------------------------------ Privacidade (D1) --------------------------- */

/** Resolve o nível de opt-in: só "publico" e "padrao" explícitos valem; o resto é "privado". */
export function resolverNivelPrivacidade(valor: unknown): NivelPrivacidade {
	if (valor === "publico" || valor === "padrao") return valor;
	return "privado";
}

/** `isPrivate` de um nível de opt-in: "publico" é o único nível que libera a nuvem. */
export function isPrivateDeNivel(nivel: NivelPrivacidade): boolean {
	return nivel !== "publico";
}

/**
 * Resolve `isPrivate` de um valor arbitrário (fail-closed): somente o booleano
 * `false` explícito significa "não privado". Desconhecido, ausente, inválido ou
 * sem opt-in explícito é sempre privado (`true`).
 */
export function resolverIsPrivate(valor: unknown): boolean {
	return valor !== false;
}

/* --------------------------- Config do Orquestrador ------------------------ */

/** Valida a configuração do Orquestrador (URL fixa local, modo e planner). */
export function validarConfigOrquestrador(valor: unknown): ResultadoValidacao {
	if (!ehObjeto(valor)) return falha("configuração do Orquestrador deve ser um objeto");
	if (typeof valor.url !== "string") return falha("orquestrador.url deve ser uma string");
	let url: URL;
	try {
		url = new URL(valor.url);
	} catch {
		return falha("orquestrador.url inválida");
	}
	if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port !== "8000") {
		return falha("orquestrador.url deve ser http://127.0.0.1:8000");
	}
	const modos: OrchestratorMode[] = ["local", "cloud", "auto"];
	if (!modos.includes(valor.orchestratorMode as OrchestratorMode)) return falha("orchestratorMode inválido");
	if (typeof valor.enableCloudPlanner !== "boolean") return falha("enableCloudPlanner deve ser booleano");
	return ok();
}

/** Valida o cabeçalho efêmero `X-Provider-Keys` (JSON compacto <= 2_048 bytes, allowlist). */
export function validarXProviderKeys(valor: unknown): ResultadoValidacao {
	if (!ehObjeto(valor)) return falha("X-Provider-Keys deve ser um objeto");
	const permitidas = ["google_ai_studio", "openrouter", "groq"];
	for (const [chave, conteudo] of Object.entries(valor)) {
		if (!permitidas.includes(chave)) return falha(`provedor não permitido em X-Provider-Keys: ${chave}`);
		if (typeof conteudo !== "string" || conteudo.trim() === "") return falha(`chave vazia em X-Provider-Keys: ${chave}`);
	}
	if (bytesUtf8(JSON.stringify(valor)) > MAX_X_PROVIDER_KEYS_BYTES) return falha("X-Provider-Keys excede 2_048 bytes");
	return ok();
}

/* ------------------------------ executionPath ------------------------------ */

export interface ExecutionPathValido {
	modo: ExecutionPathModo;
	caminho: ExecutionPathCaminho;
	categoria: string;
}

export type ResultadoExecutionPath =
	| { ok: true; modo: ExecutionPathModo; caminho: ExecutionPathCaminho; categoria: string }
	| { ok: false; erro: string };

/** O par (modo, caminho) é permitido pela matriz semântica da Seção 0.1? */
export function parCaminhoPermitido(modo: ExecutionPathModo, caminho: ExecutionPathCaminho): boolean {
	return CAMINHOS_PERMITIDOS_POR_MODO[modo].includes(caminho);
}

/** Valida `executionPath`: regex estrita + matriz de pares (modo, caminho). */
export function validarExecutionPath(valor: unknown): ResultadoExecutionPath {
	if (typeof valor !== "string") return { ok: false, erro: "executionPath deve ser uma string" };
	const m = EXECUTION_PATH_REGEX.exec(valor);
	if (!m) return { ok: false, erro: `executionPath fora do formato: ${valor}` };
	const modo = m[1] as ExecutionPathModo;
	const caminho = m[2] as ExecutionPathCaminho;
	if (!parCaminhoPermitido(modo, caminho)) return { ok: false, erro: `par (modo, caminho) não permitido: ${modo}:${caminho}` };
	return { ok: true, modo, caminho, categoria: m[3] };
}

/* --------------------------- Conteúdo multimodal --------------------------- */

const MIMES_IMAGEM = ["image/jpeg", "image/png", "image/webp"];
const MIMES_AUDIO = ["audio/wav", "audio/webm", "audio/mp4", "audio/ogg"];

/** Valida o contrato multimodal `string | ParteConteudo[]` com os limites em bytes. */
export function validarConteudoMultimodal(conteudo: unknown): ResultadoValidacao {
	if (typeof conteudo === "string") {
		if (bytesUtf8(conteudo) > LIMITE_TEXTO_BYTES) return falha("texto excede 65_536 bytes");
		return ok();
	}
	if (!Array.isArray(conteudo)) return falha("conteúdo multimodal deve ser string ou lista de partes");
	let textoBytes = 0;
	let imagens = 0;
	let audios = 0;
	let decodificadoTotal = 0;
	for (const parte of conteudo as ParteConteudo[]) {
		if (!ehObjeto(parte) || typeof parte.tipo !== "string") return falha("parte multimodal inválida");
		if (parte.tipo === "texto") {
			if (typeof parte.texto !== "string") return falha("parte de texto sem campo texto");
			textoBytes += bytesUtf8(parte.texto);
		} else if (parte.tipo === "imagem") {
			imagens++;
			if (imagens > MAX_IMAGENS) return falha("máximo de 4 imagens por requisição");
			if (!MIMES_IMAGEM.includes(parte.mime as string)) return falha(`mime de imagem não permitido: ${String(parte.mime)}`);
			const tamanho = tamanhoDecodificadoBase64(parte.image_base64 as string);
			if (tamanho === null) return falha("image_base64 inválida");
			if (tamanho > LIMITE_IMAGEM_BYTES) return falha("imagem excede 2 MiB decodificados");
			decodificadoTotal += tamanho;
			if (typeof parte.larguraPx === "number" && typeof parte.alturaPx === "number") {
				if (parte.larguraPx * parte.alturaPx > LIMITE_IMAGEM_PIXELS) return falha("imagem excede 16_777_216 px");
			}
		} else if (parte.tipo === "audio") {
			audios++;
			if (audios > MAX_AUDIO_PARTES) return falha("máximo de 1 parte de áudio por requisição");
			if (!MIMES_AUDIO.includes(parte.mime as string)) return falha(`mime de áudio não permitido: ${String(parte.mime)}`);
			const tamanho = tamanhoDecodificadoBase64(parte.audio_base64 as string);
			if (tamanho === null) return falha("audio_base64 inválido");
			if (tamanho > LIMITE_AUDIO_BYTES) return falha("áudio excede 3 MiB decodificados");
			decodificadoTotal += tamanho;
			if (typeof parte.durationMs === "number" && parte.durationMs > LIMITE_AUDIO_MS) return falha("áudio excede 60_000 ms");
		} else {
			return falha(`tipo de parte desconhecido: ${String((parte as Record<string, unknown>).tipo)}`);
		}
	}
	if (textoBytes > LIMITE_TEXTO_BYTES) return falha("texto agregado excede 65_536 bytes");
	if (decodificadoTotal > LIMITE_COMBINADO_BYTES) return falha("teto combinado decodificado excede 15 MiB");
	return ok();
}

/** Valida o teto do corpo HTTP bruto (21 MiB). */
export function validarCorpoHttp(tamanhoBytes: number): ResultadoValidacao {
	if (!Number.isFinite(tamanhoBytes) || tamanhoBytes < 0) return falha("tamanho do corpo HTTP inválido");
	if (tamanhoBytes > LIMITE_CORPO_HTTP_BYTES) return falha("corpo HTTP excede 22_020_096 bytes");
	return ok();
}

/* --------------------- Envelopes de status / resultado / erro -------------- */

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ESTADOS: TaskStatusState[] = ["queued", "running", "cancel_requested", "cancelled", "completed", "failed"];
const ESTAGIOS: ExecutionStage[] = ["queued", "planning", "routing", "loading_model", "inferring", "synthesizing", "finalizing", "done"];
const TIPOS_RESULTADO: TaskResultKind[] = ["chat", "call_turn", "doc_parse", "transcribe", "speak", "chem_3d", "control"];

/** Valida `TaskResultEnvelope` (payload null só para kind "control", teto de 256 KiB). */
export function validarEnvelopeResultado(valor: unknown): ResultadoValidacao {
	if (!ehObjeto(valor)) return falha("result deve ser um objeto");
	if (!TIPOS_RESULTADO.includes(valor.kind as TaskResultKind)) return falha(`kind de resultado inválido: ${String(valor.kind)}`);
	if (valor.payload === null && valor.kind !== "control") return falha("payload null só é permitido quando kind é control");
	if (valor.payload !== undefined && valor.payload !== null) {
		if (!ehObjeto(valor.payload)) return falha("result.payload deve ser um objeto ou null");
		if (bytesUtf8(JSON.stringify(valor.payload)) > LIMITE_PAYLOAD_STATUS_BYTES) return falha("result.payload excede 262_144 bytes");
	}
	return ok();
}

/** Valida `TaskErrorEnvelope` (campos obrigatórios, mensagem sempre string). */
export function validarEnvelopeErro(valor: unknown): ResultadoValidacao {
	if (!ehObjeto(valor)) return falha("error deve ser um objeto");
	if (typeof valor.code !== "string" || valor.code.trim() === "") return falha("error.code deve ser uma string não vazia");
	if (typeof valor.message !== "string" || valor.message.trim() === "") return falha("error.message deve ser uma string não vazia");
	if (typeof valor.retryable !== "boolean") return falha("error.retryable deve ser booleano");
	return ok();
}

/** Valida `TaskStatusEnvelope` completo, incluindo a relação state vs. stage. */
export function validarEnvelopeStatus(valor: unknown): ResultadoValidacao {
	if (!ehObjeto(valor)) return falha("envelope de status deve ser um objeto");
	if (typeof valor.taskId !== "string" || !UUID_V4_REGEX.test(valor.taskId)) return falha("taskId deve ser um UUID v4");
	if (!ESTADOS.includes(valor.state as TaskStatusState)) return falha(`state inválido: ${String(valor.state)}`);
	if (!ESTAGIOS.includes(valor.stage as ExecutionStage)) return falha(`stage inválido: ${String(valor.stage)}`);
	if (valor.state === "completed" && valor.stage !== "done") return falha("state completed exige stage done");
	if (typeof valor.updatedAtMs !== "number" || !Number.isFinite(valor.updatedAtMs) || valor.updatedAtMs < 0) {
		return falha("updatedAtMs deve ser um número finito >= 0");
	}
	if (valor.cancelRequestedAtMs !== undefined) {
		if (typeof valor.cancelRequestedAtMs !== "number" || !Number.isFinite(valor.cancelRequestedAtMs) || valor.cancelRequestedAtMs < 0) {
			return falha("cancelRequestedAtMs deve ser um número finito >= 0");
		}
	}
	if (valor.executionPath !== undefined) {
		const r = validarExecutionPath(valor.executionPath);
		if (!r.ok) return falha(r.erro);
	}
	if (valor.result !== undefined) {
		const r = validarEnvelopeResultado(valor.result);
		if (!r.ok) return r;
	}
	if (valor.error !== undefined) {
		const r = validarEnvelopeErro(valor.error);
		if (!r.ok) return r;
	}
	return ok();
}

/** Valida a telemetria do servidor em `GET /v1/status`. */
export function validarTelemetriaServidor(valor: unknown): ResultadoValidacao {
	if (!ehObjeto(valor)) return falha("telemetria deve ser um objeto");
	if (typeof valor.ok !== "boolean") return falha("telemetria.ok deve ser booleano");
	for (const campo of ["activeModel", "switchingFrom", "switchingTo"] as const) {
		if (valor[campo] !== null && typeof valor[campo] !== "string") return falha(`telemetria.${campo} deve ser string ou null`);
	}
	if (typeof valor.memAvailableBytes !== "number" || !Number.isFinite(valor.memAvailableBytes) || valor.memAvailableBytes < 0) {
		return falha("telemetria.memAvailableBytes deve ser um número finito >= 0");
	}
	if (typeof valor.thermalLoad !== "string") return falha("telemetria.thermalLoad deve ser uma string");
	for (const campo of ["activeTasksCount", "activeTombstonesCount"] as const) {
		if (!Number.isInteger(valor[campo]) || (valor[campo] as number) < 0) return falha(`telemetria.${campo} deve ser um inteiro >= 0`);
	}
	if ((valor.activeTombstonesCount as number) > 500) return falha("telemetria.activeTombstonesCount excede 500");
	return ok();
}

/* ------------------------------ RAG: docRevision -------------------------- */

/**
 * Valida a ingestão de um documento no RAG: rejeita `docRevision <= max(latest_revision,
 * deleted_revision)`; a reativação de um documento apagado exige `docRevision >
 * deleted_revision`. `estado === null` significa documento sem revisões anteriores.
 */
export function validarDocRevision(docRevision: unknown, estado: EstadoRevisaoDoc | null): ResultadoValidacao {
	if (!Number.isSafeInteger(docRevision) || (docRevision as number) < 0) return falha("docRevision deve ser um inteiro seguro >= 0");
	if (estado === null) return ok();
	const teto = Math.max(estado.latest_revision, estado.deleted_revision);
	if ((docRevision as number) <= teto) {
		return falha(`docRevision ${docRevision} <= max(latest_revision, deleted_revision) (${teto})`);
	}
	return ok();
}

/* ------------------------------ Blocos 3D / XP ---------------------------- */

/** Valida um ID explícito de bloco (`^[a-zA-Z0-9_-]{1,48}$`). */
export function validarBlocoId(valor: unknown): ResultadoValidacao {
	if (typeof valor !== "string" || !BLOCO_ID_REGEX.test(valor)) return falha("blocoId fora da gramática ^[a-zA-Z0-9_-]{1,48}$");
	return ok();
}

/** Valida uma requisição `mol3d` (formato e conteúdo). */
export function validarRequisicaoMol3d(valor: unknown): ResultadoValidacao {
	if (!ehObjeto(valor)) return falha("requisição mol3d deve ser um objeto");
	if (valor.blocoId !== undefined) {
		const r = validarBlocoId(valor.blocoId);
		if (!r.ok) return r;
	}
	if (!["xyz", "pdb", "smiles"].includes(valor.formato as string)) return falha(`formato mol3d inválido: ${String(valor.formato)}`);
	if (typeof valor.conteudo !== "string" || valor.conteudo.trim() === "") return falha("conteúdo mol3d vazio");
	return ok();
}

function validarValorSim3d(valor: unknown, profundidade: number): ResultadoValidacao {
	if (profundidade > 10) return falha("sim3d: profundidade excede 10");
	if (typeof valor === "string") {
		if (bytesUtf8(valor) > 102_400) return falha("sim3d: string excede 102_400 bytes");
		if (/<script/i.test(valor)) return falha("sim3d: conteúdo com <script>");
		return ok();
	}
	if (typeof valor === "number") {
		if (!Number.isFinite(valor)) return falha("sim3d: número não finito");
		return ok();
	}
	if (Array.isArray(valor)) {
		if (valor.length > 5_000) return falha("sim3d: array excede 5_000 itens");
		for (const item of valor) {
			const r = validarValorSim3d(item, profundidade + 1);
			if (!r.ok) return r;
		}
		return ok();
	}
	if (ehObjeto(valor)) {
		const atomos = (valor as Record<string, unknown>).atomos ?? (valor as Record<string, unknown>).atoms;
		if (Array.isArray(atomos) && atomos.length > 2_000) return falha("sim3d: átomos excedem 2_000");
		for (const filho of Object.values(valor)) {
			const r = validarValorSim3d(filho, profundidade + 1);
			if (!r.ok) return r;
		}
		return ok();
	}
	return ok();
}

/**
 * Valida uma requisição `sim3d` (JSON declarativo): strings <= 100 KiB, profundidade
 * <= 10, arrays <= 5_000, átomos <= 2_000, sem `<script>` e sem números não finitos.
 */
export function validarRequisicaoSim3d(valor: unknown): ResultadoValidacao {
	if (!ehObjeto(valor)) return falha("requisição sim3d deve ser um objeto");
	if (valor.blocoId !== undefined) {
		const r = validarBlocoId(valor.blocoId);
		if (!r.ok) return r;
	}
	if (!ehObjeto(valor.cena)) return falha("sim3d: cena deve ser um objeto");
	return validarValorSim3d(valor.cena, 0);
}

/* ------------------------------ Fallback (D5) ------------------------------ */

/**
 * O fallback nativo TypeScript só é autorizado quando `isPrivate === false`,
 * `orchestratorMode === "auto"` e o backend local está inacessível. Qualquer outro
 * caso é `false` (fail-closed). `isPrivate` aqui deve ser o valor já resolvido.
 */
export function fallbackTsAutorizado(isPrivate: unknown, orchestratorMode: unknown, backendAcessivel: boolean): boolean {
	return isPrivate === false && orchestratorMode === "auto" && backendAcessivel === false;
}

/** Valida uma sessão unificada (tipo, privacidade e modo). */
export function validarSessaoUnificada(valor: unknown): ResultadoValidacao {
	if (!ehObjeto(valor)) return falha("sessão unificada deve ser um objeto");
	if (!["teclado", "voz_call", "video_call"].includes(valor.tipo as string)) return falha(`tipo de sessão inválido: ${String(valor.tipo)}`);
	if (typeof valor.isPrivate !== "boolean") return falha("sessão.isPrivate deve ser booleano");
	if (!["local", "cloud", "auto"].includes(valor.orchestratorMode as string)) return falha("sessão.orchestratorMode inválido");
	return ok();
}

/* --------------------------- Chaves reais (0.4) --------------------------- */

/**
 * Casa chaves reais de provedor (nunca placeholders curtos): prefixo seguido de
 * 20 ou mais caracteres do alfabeto da chave. "AIza…", "sk-or-…" e "gsk_…" não casam.
 */
export const CHAVE_REAL_REGEX = /(?:AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,})/;

/** O texto contém uma chave real de provedor? */
export function contemChaveReal(texto: string): boolean {
	return CHAVE_REAL_REGEX.test(texto);
}
