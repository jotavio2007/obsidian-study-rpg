// Paridade de fixtures (Fase 1.4): todas as fixtures de
// termux-backend/contract_fixtures.json passam pelas funções REAIS de
// src/contract-validator.ts. Qualquer divergência futura entre o JSON e o
// validator quebra este teste. Protocolo de materialização compartilhado com
// o lado Python: $base64bytes, $repetir e $chavesProvedor.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	resolverIsPrivate,
	validarConteudoMultimodal,
	validarCorpoHttp,
	validarDocRevision,
	validarEnvelopeErro,
	validarEnvelopeResultado,
	validarEnvelopeStatus,
	validarExecutionPath,
	validarTelemetriaServidor,
	validarXProviderKeys,
} from "./contract-validator";

interface Fixture {
	id: string;
	categoria: string;
	validador: string;
	descricao: string;
	entrada: Record<string, unknown>;
	esperado: "ok" | "erro";
	paridadeTs: boolean;
	isPrivateEsperado?: boolean;
}

function materializar(valor: unknown): unknown {
	if (Array.isArray(valor)) return valor.map(materializar);
	if (valor !== null && typeof valor === "object") {
		const obj = valor as Record<string, unknown>;
		if (typeof obj.$base64bytes === "number") {
			return Buffer.alloc(obj.$base64bytes as number).toString("base64");
		}
		if (obj.$repetir !== null && typeof obj.$repetir === "object") {
			const r = obj.$repetir as { texto: string; vezes: number };
			return r.texto.repeat(r.vezes);
		}
		if (typeof obj.$chavesProvedor === "number") {
			return { google_ai_studio: "k".repeat(obj.$chavesProvedor as number) };
		}
		const saida: Record<string, unknown> = {};
		for (const [chave, conteudo] of Object.entries(obj)) saida[chave] = materializar(conteudo);
		return saida;
	}
	return valor;
}

function carregarFixtures(): Fixture[] {
	const caminho = join(process.cwd(), "termux-backend", "contract_fixtures.json");
	const dados = JSON.parse(readFileSync(caminho, "utf8")) as { versao: string; fixtures: Fixture[] };
	assert.equal(dados.versao, "1.3.0");
	assert.equal(dados.fixtures.length, 101);
	for (const fx of dados.fixtures) assert.equal(fx.paridadeTs, true, `${fx.id} sem paridadeTs`);
	return dados.fixtures;
}

function avaliar(fx: Fixture): boolean {
	const entrada = materializar(fx.entrada) as Record<string, unknown>;
	switch (fx.validador) {
		case "executionPath":
			return validarExecutionPath(entrada.executionPath).ok;
		case "multimodal":
			return validarConteudoMultimodal(entrada.conteudo).ok;
		case "isPrivate":
			return resolverIsPrivate(entrada.valor) === fx.isPrivateEsperado;
		case "status":
			return validarEnvelopeStatus(entrada.envelope).ok;
		case "resultado":
			return validarEnvelopeResultado(entrada.envelope).ok;
		case "erro":
			return validarEnvelopeErro(entrada.envelope).ok;
		case "telemetria":
			return validarTelemetriaServidor(entrada.envelope).ok;
		case "docRevision": {
			const estado = entrada.estado as { latest_revision: number; deleted_revision: number } | null;
			return validarDocRevision(
				entrada.docRevision,
				estado === null
					? null
					: { latest_revision: estado.latest_revision, deleted_revision: estado.deleted_revision, is_deleted: false, is_private: false },
			).ok;
		}
		case "xProviderKeys":
			return validarXProviderKeys(entrada.chaves).ok;
		case "corpoHttp":
			return validarCorpoHttp(entrada.tamanhoBytes as number).ok;
		default:
			throw new Error(`validador desconhecido: ${fx.validador}`);
	}
}

describe("Paridade de fixtures (1.4) — validator real da Fase 0", () => {
	const fixtures = carregarFixtures();
	for (const fx of fixtures) {
		it(`${fx.id}: ${fx.descricao} (esperado ${fx.esperado})`, () => {
			assert.equal(avaliar(fx), fx.esperado === "ok", fx.id);
		});
	}
});
