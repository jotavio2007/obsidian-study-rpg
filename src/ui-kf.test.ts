// UI nativa do Tutor Kumon-Feynman (modais reais sobre um DOM em memória; `obsidian` → src/test-obsidian.ts):
// progresso Ponte→N1→N2→N3→Feynman, textarea rows 2/4, "Submeter Resposta"/"Pedir Dica", tela explícita
// "Iniciar Recuperação" (inclusive entre pilares), "gerando variação i/N", erros técnicos com RETENTAR, toggle de
// modo, Gate do Módulo (5 questões sem dicas), Prova de Proficiência v2 e a feature flag `srpg_motor: "v1"`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ContextoUI } from "./contexto";
import { MENSAGEM_MOTOR_V1 } from "./controller";
import { TutorKFModal } from "./modal-kf";
import { GateModuloModal, ProficienciaKFModal } from "./modal-kf-modulo";
import { ElementoFalso, instalarDomFalso } from "./test-obsidian";
import { NOTA_A, NOTA_B, NOTA_C, conduzir, criarAmbienteKF, type AmbienteKF } from "./test-helpers-kf";
import type { ItemBateria, KumonFeynmanSaveState } from "./types";

instalarDomFalso();

interface Aberturas {
	gates: string[];
}

function contexto(amb: AmbienteKF, aberturas: Aberturas = { gates: [] }): ContextoUI {
	const ctx = {
		app: {},
		engine: amb.motor,
		ia: { temProvedorUtilizavel: () => true },
		kf: amb.controlador,
		manifestId: "obsidian-study-rpg",
		abrirConfiguracoes: () => undefined,
		abrirCadastro: () => undefined,
		abrirTrilha: () => undefined,
		abrirTutor: () => undefined,
		abrirGate: (materiaModulo: string) => void aberturas.gates.push(materiaModulo),
		abrirProficienciaKF: () => undefined,
		modalFechado: () => undefined,
	};
	return ctx as unknown as ContextoUI;
}

const raiz = (modal: { contentEl: unknown }): ElementoFalso => modal.contentEl as ElementoFalso;

async function esperar(amb: AmbienteKF): Promise<void> {
	for (let i = 0; i < 6; i++) {
		await amb.controlador.ocioso();
		await new Promise<void>((resolver) => setImmediate(resolver));
	}
}

const porTag = (r: ElementoFalso, tag: string): ElementoFalso[] => r.querySelectorAll(tag);
const porClasse = (r: ElementoFalso, classe: string): ElementoFalso[] => r.descendentes().filter((el) => el.hasClass(classe));

function botao(r: ElementoFalso, rotulo: string): ElementoFalso | undefined {
	return porTag(r, "button").find((b) => b.textContent.trim() === rotulo);
}

function clicar(r: ElementoFalso, rotulo: string): void {
	const alvo = botao(r, rotulo);
	assert.ok(alvo, `botão "${rotulo}" ausente. Tela: ${r.textContent}`);
	assert.equal(alvo.disabled, false, `botão "${rotulo}" desabilitado`);
	assert.ok(alvo.hasClass("srpg-btn") || alvo.hasClass("srpg-opcao"), "alvo de toque de 44px");
	alvo.click();
}

function digitar(area: ElementoFalso, texto: string): void {
	area.value = texto;
	area.disparar("input");
}

const ETAPAS = ["Ponte", "N1", "N2", "N3", "Feynman"];
const ROTULO_ETAPA: Record<string, string> = { PONTE_INTUITIVA: "Ponte", N1: "N1", N2: "N2", N3: "N3", FEYNMAN: "Feynman" };

function conferirProgresso(r: ElementoFalso, fase: string): void {
	const [lista] = porClasse(r, "srpg-etapas");
	assert.ok(lista, "barra de progresso ausente");
	assert.deepEqual(
		lista.children.map((li) => li.textContent),
		ETAPAS,
	);
	const atual = lista.children.filter((li) => li.getAttr("aria-current") === "step").map((li) => li.textContent);
	assert.deepEqual(atual, ROTULO_ETAPA[fase] ? [ROTULO_ETAPA[fase]] : []);
}

type Escolha = "certo" | "dica" | "errado";
interface PoliticaUI {
	item(e: KumonFeynmanSaveState, item: ItemBateria): Escolha;
	feynman(e: KumonFeynmanSaveState): string;
}
const SEMPRE_CERTO: PoliticaUI = { item: () => "certo", feynman: () => "causal porque" };

interface Registro {
	pre: string[];
	dicas: number;
}

/** Um toque do aluno na tela atual (só pelos elementos renderizados). `false` ⇒ nada a responder. */
async function tocar(amb: AmbienteKF, modal: { contentEl: unknown }, nota: string, politica: PoliticaUI, registro: Registro): Promise<boolean> {
	await esperar(amb);
	const r = raiz(modal);
	const e = amb.controlador.estado(nota);
	if (!e) return false;
	switch (e.faseAtual) {
		case "DIAGNOSTICO": {
			const areas = porTag(r, "textarea");
			if (areas.length !== 2) return false;
			for (const area of areas) {
				assert.equal(area.rows, 4);
				digitar(area, "certo");
			}
			clicar(r, "Submeter Resposta");
			break;
		}
		case "PONTE_INTUITIVA": {
			if (!e.ponte) return false;
			conferirProgresso(r, e.faseAtual);
			if (e.ponte.concluida) clicar(r, "Avançar para os exercícios");
			else {
				const [opcao] = porClasse(r, "srpg-opcao");
				assert.ok(opcao);
				opcao.click();
			}
			break;
		}
		case "N1":
		case "N2":
		case "N3": {
			conferirProgresso(r, e.faseAtual);
			const [area] = porTag(r, "textarea");
			if (!area) return false;
			const rotulo = area.getAttr("aria-label") ?? "";
			if (rotulo.startsWith("Pré-Execução")) {
				registro.pre.push(`${rotulo}:${area.rows}`);
				digitar(area, "ok: regra + condição");
				clicar(r, "Submeter Resposta");
				break;
			}
			assert.equal(area.rows, 4);
			assert.ok(botao(r, "Pedir Dica"), "item sem Pedir Dica");
			const item = e.bateriaAtual?.[e.indiceSlotAtual];
			assert.ok(item);
			const escolha = politica.item(e, item);
			if (escolha === "dica") {
				registro.dicas++;
				clicar(r, "Pedir Dica");
			} else {
				digitar(area, escolha === "certo" ? "certo" : "não sei");
				clicar(r, "Submeter Resposta");
			}
			break;
		}
		case "FEYNMAN": {
			conferirProgresso(r, e.faseAtual);
			const [area] = porTag(r, "textarea");
			if (!area) return false;
			assert.equal(area.rows, 4);
			digitar(area, politica.feynman(e));
			clicar(r, "Submeter Resposta");
			break;
		}
		default:
			return false;
	}
	await esperar(amb);
	return true;
}

async function tocarAte(amb: AmbienteKF, modal: { contentEl: unknown }, nota: string, politica: PoliticaUI, registro: Registro): Promise<KumonFeynmanSaveState> {
	for (let i = 0; i < 300; i++) if (!(await tocar(amb, modal, nota, politica, registro))) break;
	const estado = amb.controlador.estado(nota);
	assert.ok(estado);
	return estado;
}

async function abrirTutor(amb: AmbienteKF, nota = NOTA_A, aberturas?: Aberturas): Promise<TutorKFModal> {
	const modal = new TutorKFModal(contexto(amb, aberturas), nota);
	modal.open();
	await esperar(amb);
	return modal;
}

function pilulas(r: ElementoFalso): string[] {
	return porClasse(r, "srpg-pilula").map((p) => p.textContent);
}

describe("UI Tutor KF — fluxo completo", () => {
	it("Diagnóstico → Ponte → N2 → N3 → Feynman → CONCLUIDO só por toques na tela (rows 2/4, progresso, pílulas)", async () => {
		const amb = await criarAmbienteKF();
		const modal = await abrirTutor(amb);
		const registro: Registro = { pre: [], dicas: 0 };
		const final = await tocarAte(amb, modal, NOTA_A, SEMPRE_CERTO, registro);
		assert.equal(final.faseAtual, "CONCLUIDO");
		assert.deepEqual(registro.pre, ["Pré-Execução N2:2", "Pré-Execução N3:4"]);
		const r = raiz(modal);
		assert.match(r.textContent, /Bloco 1 concluído/);
		assert.ok(botao(r, "Iniciar novo bloco"));
		assert.deepEqual(pilulas(r), ["Mecânica: OK", "Conceito: OK", "Domínio: 1/5", "HP: 100%"]);
		assert.equal(porTag(r, "textarea").length, 0);
		assert.equal(amb.motor.dados.xpGeral, 130);
		// Diagnóstico 2/2 pula o N1: a etapa aparece riscada, não como pendente.
		const [n1] = porClasse(r, "srpg-etapas")[0].children.filter((li) => li.textContent === "N1");
		assert.ok(n1.hasClass("srpg-etapa--feita") || n1.hasClass("srpg-etapa--pulada"));
		modal.close();
		assert.equal(r.children.length, 0);
	});

	it('Iniciar Recuperação explícito por pilar e "gerando variação i/N" na Recuperação Feynman', async () => {
		const amb = await criarAmbienteKF();
		const modal = await abrirTutor(amb);
		const registro: Registro = { pre: [], dicas: 0 };
		const politica: PoliticaUI = {
			item: (e, item) => (e.faseAtual === "N3" && e.ciclosRecuperacao === 0 && item.slotIndex >= 2 && item.tentativas === 0 ? "dica" : "certo"),
			feynman: (e) => (e.ciclosRecuperacao <= 1 ? "não sei" : "causal porque"),
		};
		let e = await tocarAte(amb, modal, NOTA_A, politica, registro);
		assert.ok(registro.dicas >= 6, "Pedir Dica usado nas duas baterias N3");
		assert.equal(e.faseAtual, "AGUARDANDO_RETESTE");
		const r = raiz(modal);
		assert.match(r.textContent, /Nada começa sozinho/);
		assert.deepEqual(pilulas(r).slice(0, 2), ["Mecânica: Reteste", "Conceito: Pendente"]);
		const chamadas = amb.ia.chamadas.length;
		await esperar(amb);
		assert.equal(amb.ia.chamadas.length, chamadas, "nenhuma chamada sem o clique");
		clicar(r, "Iniciar Recuperação (Mecânica · N3)");
		await esperar(amb);
		assert.equal(amb.controlador.estado(NOTA_A)?.faseAtual, "N3");

		e = await tocarAte(amb, modal, NOTA_A, politica, registro);
		assert.equal(e.faseAtual, "AGUARDANDO_RETESTE");
		assert.deepEqual(pilulas(r).slice(0, 2), ["Mecânica: OK", "Conceito: Reteste"]);
		assert.equal(porTag(r, "textarea").length, 0);

		const indicadores: string[] = [];
		amb.ia.antesDeResponder = async (operacao) => {
			if (operacao === "gerarVariacaoFeynman") indicadores.push(porClasse(r, "srpg-spinner-texto").map((el) => el.textContent).join(" | "));
		};
		clicar(r, "Iniciar Recuperação (Conceito · Feynman)");
		await esperar(amb);
		amb.ia.antesDeResponder = null;
		assert.deepEqual(indicadores, ["gerando variação 1/3…", "gerando variação 2/3…", "gerando variação 3/3…"]);
		assert.equal(amb.controlador.estado(NOTA_A)?.faseAtual, "FEYNMAN");
		assert.equal(porClasse(r, "srpg-spinner-texto").length, 0);

		e = await tocarAte(amb, modal, NOTA_A, politica, registro);
		assert.equal(e.faseAtual, "CONCLUIDO");
		assert.equal(amb.motor.dados.xpGeral, 130);
		modal.close();
	});
});

describe("UI Tutor KF — erros técnicos, modo e feature flag", () => {
	it("3 falhas de schema mostram o erro bloqueado com Tentar novamente (RETENTAR_EFEITO)", async () => {
		const amb = await criarAmbienteKF();
		amb.ia.roteirizar("gerarDiagnostico", [{ x: 1 }], [{ x: 2 }], [{ x: 3 }]);
		const modal = await abrirTutor(amb);
		const r = raiz(modal);
		const [erro] = porClasse(r, "srpg-kf__erro");
		assert.ok(erro, r.textContent);
		assert.match(erro.textContent, /3\/3/);
		assert.equal(porTag(r, "textarea").length, 0);
		clicar(erro, "Tentar novamente");
		await esperar(amb);
		assert.equal(porClasse(r, "srpg-kf__erro").length, 0);
		assert.equal(porTag(r, "textarea").length, 2);
		modal.close();
	});

	it("toggle de modo: manual (Manual/papel) e de volta ao automático (detecção pelo texto)", async () => {
		const amb = await criarAmbienteKF();
		const modal = await abrirTutor(amb);
		const r = raiz(modal);
		const [seletor] = porTag(r, "select");
		assert.ok(seletor.hasClass("srpg-select"));
		assert.deepEqual(
			seletor.children.map((o) => o.value),
			["EXATAS_PROCEDURAL", "TEXTO_DENSO_INTERPRETACAO", "MANUAL_OFFLINE", "__auto__"],
		);
		seletor.value = "MANUAL_OFFLINE";
		seletor.disparar("change");
		await esperar(amb);
		assert.equal(amb.controlador.estado(NOTA_A)?.modo, "MANUAL_OFFLINE");
		assert.equal(porTag(r, "select")[0].value, "MANUAL_OFFLINE");
		const novo = porTag(r, "select")[0];
		novo.value = "__auto__";
		novo.disparar("change");
		await esperar(amb);
		assert.equal(amb.controlador.estado(NOTA_A)?.modo, "EXATAS_PROCEDURAL");
		modal.close();
	});

	it('com srpg_motor "v1" o Tutor não cria sessão e explica como reativar', async () => {
		const amb = await criarAmbienteKF();
		await amb.motor.atualizarDados((d) => {
			d.srpg_motor = "v1";
		});
		const modal = await abrirTutor(amb);
		const r = raiz(modal);
		assert.ok(r.textContent.includes(MENSAGEM_MOTOR_V1));
		assert.equal(porTag(r, "textarea").length, 0);
		assert.equal(amb.motor.dados.kumonFeynman[NOTA_A], undefined);
		modal.close();
	});
});

describe("UI Tutor KF — Orquestrador: requisição ativa, expiração e resposta tardia", () => {
	// Divisão de cobertura (Fase 5 — QA): o que é mecânica do CLIENTE vive em
	// src/orquestrador.test.ts (Fase 2) e NÃO é duplicado aqui — o fio (GET
	// /v1/status, POST /v1/cancel, descarte por requestEpoch no cliente, orçamento
	// de 30 s/deadlineMs, teto atômico de 2 chamadas externas e bloqueio de
	// privacidade no fallback-ts). Aqui fica o que a TELA do Tutor mostra (ou deixa
	// de mostrar) nesses mesmos cenários: indicador de trabalho durante a
	// requisição ativa, erro bloqueado recuperável quando a espera expira e
	// nenhuma repintura quando a resposta chega depois do fechamento do modal.
	async function aguardarSpinner(r: ElementoFalso, texto: string, tentativas = 200): Promise<void> {
		for (let i = 0; i < tentativas; i++) {
			if (porClasse(r, "srpg-spinner-texto").some((el) => el.textContent.includes(texto))) return;
			await new Promise<void>((resolver) => setImmediate(resolver));
		}
		throw new Error(`spinner "${texto}" não apareceu. Tela: ${r.textContent.slice(0, 400)}`);
	}

	it("enquanto a requisição está ativa, o modal mostra o indicador de trabalho e só avança quando a resposta chega", async () => {
		const amb = await criarAmbienteKF();
		const modal = await abrirTutor(amb);
		const r = raiz(modal);
		assert.equal(porTag(r, "textarea").length, 2, "diagnóstico pronto antes da submissão");
		// Segura a resposta de avaliarDiagnostico: a janela da requisição ativa.
		let liberar!: () => void;
		const segurada = new Promise<void>((resolver) => {
			liberar = resolver;
		});
		amb.ia.antesDeResponder = async (operacao) => {
			if (operacao === "avaliarDiagnostico") await segurada;
		};
		for (const area of porTag(r, "textarea")) digitar(area, "certo");
		clicar(r, "Submeter Resposta");
		await aguardarSpinner(r, "Avaliando suas respostas do diagnóstico…");
		assert.equal(porTag(r, "textarea").length, 0, "nada a responder enquanto a requisição está ativa");
		assert.equal(porClasse(r, "srpg-spinner-texto").length, 1);
		// A resposta chega: o spinner some e a Ponte aparece.
		liberar();
		amb.ia.antesDeResponder = null;
		await esperar(amb);
		assert.equal(porClasse(r, "srpg-spinner-texto").length, 0);
		assert.equal(amb.controlador.estado(NOTA_A)?.faseAtual, "PONTE_INTUITIVA");
		assert.match(r.textContent, /Ponte Intuitiva/);
		modal.close();
	});

	it("3 timeouts de espera (TIMEOUT) mostram o erro bloqueado com Tentar novamente", async () => {
		const amb = await criarAmbienteKF();
		// Expiração da espera no lado da IA: 3 tentativas, todas por timeout.
		amb.ia.roteirizar("gerarDiagnostico", { falha: "TIMEOUT" }, { falha: "TIMEOUT" }, { falha: "TIMEOUT" });
		const modal = await abrirTutor(amb);
		const r = raiz(modal);
		assert.equal(amb.ia.contar("gerarDiagnostico"), 3, "as 3 tentativas foram por timeout");
		const [erro] = porClasse(r, "srpg-kf__erro");
		assert.ok(erro, r.textContent);
		assert.match(erro.textContent, /3\/3/);
		assert.equal(porTag(r, "textarea").length, 0);
		clicar(erro, "Tentar novamente");
		await esperar(amb);
		assert.equal(porClasse(r, "srpg-kf__erro").length, 0);
		assert.equal(porTag(r, "textarea").length, 2, "o retry recupera o diagnóstico");
		modal.close();
	});

	it("resposta tardia após fechar o modal não repinta a tela nem dispara novas chamadas", async () => {
		const amb = await criarAmbienteKF();
		const modal = await abrirTutor(amb);
		const r = raiz(modal);
		let liberar!: () => void;
		const segurada = new Promise<void>((resolver) => {
			liberar = resolver;
		});
		amb.ia.antesDeResponder = async (operacao) => {
			if (operacao === "avaliarDiagnostico") await segurada;
		};
		for (const area of porTag(r, "textarea")) digitar(area, "certo");
		clicar(r, "Submeter Resposta");
		await aguardarSpinner(r, "Avaliando suas respostas do diagnóstico…");
		const avaliacoesAntes = amb.ia.contar("avaliarDiagnostico");
		modal.close();
		assert.equal(r.children.length, 0, "modal fechado");
		// A resposta tardia chega depois do fechamento: a tela fechada não é repintada
		// (o fluxo continua no estado — a Ponte é gerada — mas sem repintar o modal).
		liberar();
		amb.ia.antesDeResponder = null;
		await esperar(amb);
		assert.equal(r.children.length, 0, "modal fechado não deve ser repintado pela resposta tardia");
		assert.equal(amb.ia.contar("avaliarDiagnostico"), avaliacoesAntes, "a operação tardia não é repetida após o fechamento");
		assert.equal(amb.controlador.estado(NOTA_A)?.faseAtual, "PONTE_INTUITIVA");
	});
});

describe("UI Gate do Módulo e Prova de Proficiência v2", () => {
	it("3 blocos concluídos liberam o Gate: caça-erro e simulado de 5 questões abertas sem dicas", async () => {
		const amb = await criarAmbienteKF({ notas: { [NOTA_A]: { materia: "calculo" }, [NOTA_B]: { materia: "calculo" }, [NOTA_C]: { materia: "calculo" } } });
		for (const nota of [NOTA_A, NOTA_B, NOTA_C]) {
			assert.equal((await amb.controlador.abrirNota(nota)).ok, true);
			assert.equal((await conduzir(amb, nota))?.faseAtual, "CONCLUIDO");
		}
		await esperar(amb);
		const aberturas: Aberturas = { gates: [] };
		const tutor = await abrirTutor(amb, NOTA_C, aberturas);
		clicar(raiz(tutor), "Fazer o Gate do Módulo");
		const materiaModulo = amb.controlador.estado(NOTA_C)?.materiaModulo ?? "";
		assert.deepEqual(aberturas.gates, [materiaModulo]);

		const gate = new GateModuloModal(contexto(amb), materiaModulo);
		gate.open();
		await esperar(amb);
		const r = raiz(gate);
		assert.equal(amb.controlador.modulo(materiaModulo)?.faseGate, "MODULO_CACA_ERRO");
		const [area] = porTag(r, "textarea");
		assert.equal(area.rows, 4);
		digitar(area, "achei o erro: a causa e a correção");
		clicar(r, "Submeter Resposta");
		await esperar(amb);
		assert.equal(amb.controlador.modulo(materiaModulo)?.faseGate, "MODULO_SIMULADO");

		const areas = porTag(r, "textarea");
		assert.equal(areas.length, 5);
		assert.equal(botao(r, "Pedir Dica"), undefined, "simulado sem dicas");
		const xpAntes = amb.motor.dados.xpGeral;
		for (const a of areas) digitar(a, "certo");
		clicar(r, "Submeter Resposta");
		await esperar(amb);
		assert.equal(amb.controlador.modulo(materiaModulo)?.faseGate, "APROVADO");
		assert.match(r.textContent, /Gate aprovado/);
		assert.match(r.textContent, /Simulado: 5\/5/);
		assert.equal(amb.motor.dados.xpGeral, xpAntes + 50);
		gate.close();
		tutor.close();
	});

	it("Prova de Proficiência v2: 5 questões de múltipla escolha, seleção visível e resultado 5/5", async () => {
		const amb = await criarAmbienteKF();
		await amb.controlador.abrirNota(NOTA_A);
		assert.equal((await conduzir(amb, NOTA_A))?.faseAtual, "CONCLUIDO");
		const modal = new ProficienciaKFModal(contexto(amb), null);
		modal.open();
		await esperar(amb);
		const r = raiz(modal);
		assert.equal(porClasse(r, "srpg-opcoes").length, 5, r.textContent);
		for (let i = 0; i < 5; i++) {
			const grupo = porClasse(r, "srpg-opcoes")[i];
			assert.equal(grupo.children.length, 4);
			grupo.children[amb.ia.criterios.gabaritoProva].click();
			assert.equal(porClasse(r, "srpg-opcoes")[i].children[amb.ia.criterios.gabaritoProva].getAttr("aria-checked"), "true");
		}
		assert.equal(porClasse(r, "srpg-opcao--escolhida").length, 5);
		clicar(r, "Submeter Resposta");
		await esperar(amb);
		assert.match(r.textContent, /Prova concluída: 5\/5/);
		assert.deepEqual(amb.motor.dados.outbox, []);
		modal.close();
	});
});
