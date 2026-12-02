// T5 — datas civis validadas (1000..9999, sem NaN) e imunes a fuso. Todo o arquivo roda em UTC-3.
process.env.TZ = "America/Sao_Paulo";

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	adicionarDiasCivis,
	diaCivilHoje,
	diasCivisEntre,
	formatarDataCivil,
	normalizarDataFrontmatter,
	parseDataCivil,
	weekdayCivil,
} from "./dates";

const TZ_APLICADO = Intl.DateTimeFormat().resolvedOptions().timeZone === "America/Sao_Paulo";

describe("parseDataCivil — formato estrito e calendário real", () => {
	it("aceita datas válidas e devolve y, m, d e Date.UTC", () => {
		const data = parseDataCivil("2026-12-01");
		assert.ok(data);
		assert.deepEqual([data.y, data.m, data.d], [2026, 12, 1]);
		assert.equal(data.utc, Date.UTC(2026, 11, 1));
	});

	it("aceita os limites de ano 1000 e 9999 e o dia bissexto", () => {
		assert.ok(parseDataCivil("1000-01-01"));
		assert.ok(parseDataCivil("9999-12-31"));
		assert.ok(parseDataCivil("2024-02-29"));
		assert.ok(parseDataCivil("2000-02-29"));
	});

	it("rejeita datas inexistentes (sem NaN, sem 'rolar' para o mês seguinte)", () => {
		for (const ruim of ["2026-02-30", "2026-02-29", "1900-02-29", "2026-04-31", "2026-13-01", "2026-00-10", "2026-12-00", "2026-12-32"]) {
			assert.equal(parseDataCivil(ruim), null, ruim);
		}
	});

	it("rejeita ano fora de 1000..9999 e formatos que não são YYYY-MM-DD estrito", () => {
		for (const ruim of [
			"0999-12-31",
			"0000-01-01",
			"10000-01-01",
			"2026-1-1",
			"26-12-01",
			"2026/12/01",
			"2026-12-01T00:00:00Z",
			" 2026-12-01",
			"2026-12-01 ",
			"2026-12-01\n",
			"",
			"abcd-ef-gh",
		]) {
			assert.equal(parseDataCivil(ruim), null, JSON.stringify(ruim));
		}
	});

	it("rejeita entradas que não são string", () => {
		for (const ruim of [null, undefined, 20261201, new Date(), {}, [], true]) {
			assert.equal(parseDataCivil(ruim), null);
		}
	});
});

describe("diasCivisEntre — nunca propaga NaN", () => {
	it("conta dias civis entre datas válidas (mês, ano e bissexto)", () => {
		assert.equal(diasCivisEntre("2026-12-01", "2026-12-01"), 0);
		assert.equal(diasCivisEntre("2026-12-02", "2026-12-01"), 1);
		assert.equal(diasCivisEntre("2027-01-01", "2026-12-31"), 1);
		assert.equal(diasCivisEntre("2024-03-01", "2024-02-28"), 2);
		assert.equal(diasCivisEntre("2025-03-01", "2025-02-28"), 1);
		assert.equal(diasCivisEntre("2027-01-01", "2026-01-01"), 365);
		assert.equal(diasCivisEntre("2028-01-01", "2027-01-01"), 365);
		assert.equal(diasCivisEntre("2029-01-01", "2028-01-01"), 366);
	});

	it("retorna 0 para entrada inválida em qualquer posição", () => {
		for (const ruim of ["2026-02-30", "lixo", "", null, undefined, "0999-01-01"]) {
			const a = diasCivisEntre("2026-12-01", ruim);
			const b = diasCivisEntre(ruim, "2026-12-01");
			assert.equal(a, 0);
			assert.equal(b, 0);
			assert.equal(Number.isNaN(a) || Number.isNaN(b), false);
		}
	});

	it("retorna 0 quando o início é futuro (diff < 0)", () => {
		assert.equal(diasCivisEntre("2026-12-01", "2026-12-05"), 0);
		assert.equal(diasCivisEntre("2026-01-01", "2027-01-01"), 0);
	});

	it("é imune a DST: a virada de horário de verão do hemisfério norte não gera dia fracionado", () => {
		const anterior = process.env.TZ;
		try {
			process.env.TZ = "America/New_York";
			assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, "America/New_York");
			assert.equal(diasCivisEntre("2026-03-09", "2026-03-08"), 1); // 23h de relógio local
			assert.equal(diasCivisEntre("2026-11-02", "2026-11-01"), 1); // 25h de relógio local
			assert.equal(diasCivisEntre("2026-12-01", "2026-03-01"), 275);
		} finally {
			process.env.TZ = anterior;
		}
	});
});

describe("weekdayCivil", () => {
	it("0 = Domingo … 6 = Sábado", () => {
		assert.equal(weekdayCivil("2026-12-06"), 0); // domingo
		assert.equal(weekdayCivil("2026-12-01"), 2); // terça
		assert.equal(weekdayCivil("2026-12-05"), 6); // sábado
		assert.equal(weekdayCivil("2000-01-01"), 6);
	});

	it("retorna -1 para data inválida", () => {
		for (const ruim of ["2026-02-30", "x", "", null, undefined, "0999-01-01"]) assert.equal(weekdayCivil(ruim), -1);
	});

	it("não muda com o fuso do sistema", () => {
		const anterior = process.env.TZ;
		try {
			for (const tz of ["America/Sao_Paulo", "Asia/Tokyo", "Pacific/Kiritimati", "America/Los_Angeles"]) {
				process.env.TZ = tz;
				assert.equal(weekdayCivil("2026-12-01"), 2, tz);
			}
		} finally {
			process.env.TZ = anterior;
		}
	});
});

describe("diaCivilHoje — dia LOCAL, nunca UTC", () => {
	it("formata o dia local pelas partes locais da data (qualquer fuso)", () => {
		assert.equal(diaCivilHoje(new Date(2026, 10, 30, 23, 30)), "2026-11-30");
		assert.equal(diaCivilHoje(new Date(2026, 0, 1, 0, 0)), "2026-01-01");
		assert.equal(diaCivilHoje(new Date(2026, 11, 31, 23, 59, 59)), "2026-12-31");
	});

	it("em UTC-3, 23:30 locais ainda é o dia anterior ao dia UTC", { skip: !TZ_APLICADO && "fuso America/Sao_Paulo indisponível" }, () => {
		const instante = new Date("2026-12-01T02:30:00Z"); // 2026-11-30 23:30 em São Paulo
		assert.equal(instante.toISOString().slice(0, 10), "2026-12-01"); // o erro clássico (UTC)
		assert.equal(diaCivilHoje(instante), "2026-11-30"); // o correto (local)
		assert.equal(diaCivilHoje(new Date("2026-12-01T03:00:00Z")), "2026-12-01"); // meia-noite local
		assert.equal(diaCivilHoje(new Date("2027-01-01T02:59:59Z")), "2026-12-31");
	});

	it("usa o relógio do sistema por padrão e devolve uma data civil válida", () => {
		const hoje = diaCivilHoje();
		assert.ok(parseDataCivil(hoje), hoje);
	});
});

describe("adicionarDiasCivis e formatarDataCivil", () => {
	it("soma/subtrai dias atravessando mês, ano e bissexto", () => {
		assert.equal(adicionarDiasCivis("2026-12-31", 1), "2027-01-01");
		assert.equal(adicionarDiasCivis("2024-02-28", 1), "2024-02-29");
		assert.equal(adicionarDiasCivis("2025-02-28", 1), "2025-03-01");
		assert.equal(adicionarDiasCivis("2026-03-01", -1), "2026-02-28");
		assert.equal(adicionarDiasCivis("2026-12-01", 0), "2026-12-01");
	});

	it("retorna null para entrada inválida ou resultado fora de 1000..9999", () => {
		assert.equal(adicionarDiasCivis("2026-02-30", 1), null);
		assert.equal(adicionarDiasCivis("9999-12-31", 1), null);
		assert.equal(adicionarDiasCivis("1000-01-01", -1), null);
		assert.equal(adicionarDiasCivis("2026-12-01", Number.NaN), null);
	});

	it("formata com zeros à esquerda", () => {
		assert.equal(formatarDataCivil(2026, 3, 7), "2026-03-07");
		assert.equal(formatarDataCivil(1000, 1, 1), "1000-01-01");
	});
});

describe("normalizarDataFrontmatter", () => {
	it("aceita string válida (com trim) e Date à meia-noite UTC", () => {
		assert.equal(normalizarDataFrontmatter("2026-12-01"), "2026-12-01");
		assert.equal(normalizarDataFrontmatter("  2026-12-01  "), "2026-12-01");
		assert.equal(normalizarDataFrontmatter(new Date(Date.UTC(2026, 11, 1))), "2026-12-01");
	});

	it("rejeita o que não é data civil válida", () => {
		for (const ruim of ["2026-02-30", "ontem", "", null, undefined, 20261201, new Date(Number.NaN), {}]) {
			assert.equal(normalizarDataFrontmatter(ruim), null);
		}
	});
});
