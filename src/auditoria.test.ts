// Regressões da auditoria (Fase C): integridade do frontmatter/data.json, decaimento sem duplicidade após Prova
// reprovada, pré-requisitos em formato [[wikilink]] no Mapa e na remoção, e tolerância a YAML quebrado.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adicionarDiasCivis } from "./dates";
import { removerPrerequisitoDaLista } from "./mapa";
import { caminhoDoPrerequisito, normalizarPrerequisitos } from "./notas";
import { MemoriaStorage, cederEventLoop, criarAmbienteMotor } from "./test-helpers";

const HOJE = "2026-12-01";
const atras = (dias: number) => adicionarDiasCivis(HOJE, -dias) as string;
const CORPO_LONGO = `# Integrais\n${"A integral definida mede a área sob a curva e é o limite das somas de Riemann. ".repeat(4)}\n`;

function nota(storage: MemoriaStorage, caminho: string, extra: Record<string, unknown> = {}, corpo = "# Nota\n"): string {
	return storage.criarNota(
		caminho,
		{
			materia: "calculo",
			dificuldade: "media",
			nivel_dominio: 0,
			ultima_revisao: HOJE,
			ultima_avaliacao_decaimento: null,
			ultima_sessao_id: null,
			prerequisitos: [],
			...extra,
		},
		corpo,
	);
}

describe("Prova de Proficiência reprovada NÃO libera um 2º decaimento no mesmo dia", () => {
	it("nota que decaiu hoje, reprovada em seguida, não decai de novo na próxima varredura", async () => {
		const { motor, storage } = criarAmbienteMotor({ ids: ["reprova-1"] });
		nota(storage, "Calculo/alvo.md", { nivel_dominio: 3, ultima_revisao: atras(40) }, CORPO_LONGO);

		assert.deepEqual((await motor.varrerDecaimento()).decaidas, ["Calculo/alvo.md"]); // 3 → 2, marcador = hoje
		assert.equal(storage.fm("Calculo/alvo.md").ultima_avaliacao_decaimento, HOJE);

		const r = await motor.concluirProva({ notePath: "Calculo/alvo.md", acertos: 1, total: 4 });
		assert.ok(r.ok && r.prova?.aprovado === false);
		const fm = storage.fm("Calculo/alvo.md");
		assert.equal(fm.nivel_dominio, 2, "nível mantido");
		assert.equal(fm.ultima_revisao, atras(40), "revisão mantida");
		assert.equal(fm.ultima_avaliacao_decaimento, HOJE, "o marcador de decaimento é PRESERVADO (antes: zerado)");
		assert.equal(fm.ultima_sessao_id, "reprova-1");

		assert.deepEqual((await motor.varrerDecaimento()).decaidas, [], "sem 2º decaimento (antes: 2 → 1)");
		assert.equal(storage.fm("Calculo/alvo.md").nivel_dominio, 2);
	});

	it("sessão comum e prova aprovada continuam zerando o marcador (registram estudo hoje)", async () => {
		const { motor, storage } = criarAmbienteMotor();
		nota(storage, "Calculo/a.md", { nivel_dominio: 3, ultima_revisao: atras(40), ultima_avaliacao_decaimento: atras(1) });
		nota(storage, "Calculo/b.md", { nivel_dominio: 1, ultima_revisao: atras(40), ultima_avaliacao_decaimento: atras(1) }, CORPO_LONGO);
		assert.ok((await motor.concluirSessao({ notePath: "Calculo/a.md", tipoSessao: "revisao" })).ok);
		assert.ok((await motor.concluirProva({ notePath: "Calculo/b.md", acertos: 4, total: 4 })).ok);
		for (const caminho of ["Calculo/a.md", "Calculo/b.md"]) {
			assert.equal(storage.fm(caminho).ultima_revisao, HOJE, caminho);
			assert.equal(storage.fm(caminho).ultima_avaliacao_decaimento, null, caminho);
		}
	});

	it("prova reprovada nunca apaga uma ultima_revisao escrita à mão, mesmo que não seja uma data válida", async () => {
		const { motor, storage } = criarAmbienteMotor();
		nota(storage, "Calculo/alvo.md", { nivel_dominio: 1, ultima_revisao: "ontem" }, CORPO_LONGO);
		const r = await motor.concluirProva({ notePath: "Calculo/alvo.md", acertos: 0, total: 4 });
		assert.ok(r.ok);
		assert.equal(storage.fm("Calculo/alvo.md").ultima_revisao, "ontem", "antes: sobrescrita por null");
		assert.equal(storage.fm("Calculo/alvo.md").nivel_dominio, 1);
	});
});

describe("YAML quebrado num pré-requisito não derruba a Prova de Proficiência", () => {
	it("aprovado: o pré-requisito ilegível só não é promovido; a prova é registrada", async () => {
		const { motor, storage } = criarAmbienteMotor();
		nota(storage, "Calculo/p1.md", { nivel_dominio: 0 });
		nota(storage, "Calculo/quebrado.md", { nivel_dominio: 0 });
		nota(storage, "Calculo/alvo.md", { nivel_dominio: 0, prerequisitos: ["Calculo/p1.md", "Calculo/quebrado.md"] }, CORPO_LONGO);
		storage.falhasLeitura.add("Calculo/quebrado.md");

		const r = await motor.concluirProva({ notePath: "Calculo/alvo.md", acertos: 4, total: 4 });
		assert.ok(r.ok, "antes: 'Erro inesperado: Frontmatter inválido…' e a prova se perdia");
		assert.deepEqual(r.notasPromovidas, ["Calculo/alvo.md", "Calculo/p1.md"]);
		assert.equal(storage.fm("Calculo/quebrado.md").nivel_dominio, 0, "não foi tocado");
		assert.equal(storage.contarChamadas("processFrontMatter:Calculo/quebrado.md"), 0);
	});
});

/** Disco que GRAVA e só depois reporta erro (ex.: fsync), deixando o `pending` no data.json. */
class DiscoQueFalhaDepoisDeGravar extends MemoriaStorage {
	falharAposGravar = 1;
	override async saveData(dados: unknown): Promise<void> {
		await super.saveData(dados);
		if (this.falharAposGravar > 0) {
			this.falharAposGravar--;
			throw new Error("fsync falhou depois de gravar");
		}
	}
}

describe("data.json: falha na fase 1 não deixa uma sessão 'fantasma' pendente no disco", () => {
	it("o pending que chegou ao disco é removido logo em seguida (o usuário viu 'Nada foi alterado')", async () => {
		const storage = new DiscoQueFalhaDepoisDeGravar();
		const { motor } = criarAmbienteMotor({ storage, ids: ["fantasma-1"] });
		nota(storage, "Calculo/A.md");
		const r = await motor.concluirSessao({ notePath: "Calculo/A.md", tipoSessao: "revisao" });
		assert.ok(!r.ok && r.motivo === "falha-persistencia");
		await cederEventLoop(10); // deixa a gravação de limpeza (fire-and-forget) terminar
		assert.deepEqual(storage.dadosSalvos().transacoesPendentes, [], "antes: o pending ficava no disco e era reconciliado no próximo início");
		assert.equal(storage.fm("Calculo/A.md").ultima_sessao_id, null);

		// Um "reinício" sobre o mesmo disco não aplica a sessão que falhou.
		const reinicio = criarAmbienteMotor({ storage });
		await reinicio.motor.carregar();
		assert.equal(await reinicio.motor.reconciliar(), true);
		assert.equal(reinicio.motor.dados.xpGeral, 0);
		assert.equal(storage.fm("Calculo/A.md").ultima_sessao_id, null);
	});
});

describe("Pré-requisitos em formato [[wikilink]] (como a interface de Propriedades do Obsidian grava)", () => {
	function vault(storage: MemoriaStorage): void {
		nota(storage, "Calculo/limites.md", { nivel_dominio: 2 });
		nota(storage, "Calculo/derivadas.md", { nivel_dominio: 0, prerequisitos: ["[[limites]]", "[[Sumiu]]"] });
	}

	it("caminhoDoPrerequisito/normalizarPrerequisitos usam o resolvedor de links; sem ele, o caminho literal", () => {
		const resolver = (link: string) => (link === "limites" ? "Calculo/limites.md" : null);
		assert.equal(caminhoDoPrerequisito("[[limites|Limites]]", resolver, "Calculo/derivadas.md"), "Calculo/limites.md");
		assert.equal(caminhoDoPrerequisito("[[limites]]"), "limites.md");
		assert.equal(caminhoDoPrerequisito("[[Sumiu#Seção]]", resolver), "Sumiu.md");
		assert.equal(caminhoDoPrerequisito("[[ ]]", resolver), null);
		assert.deepEqual(normalizarPrerequisitos(["[[limites]]", "Calculo/limites.md"], resolver), ["Calculo/limites.md"], "duplicata resolvida");
		const quebrado = () => {
			throw new Error("índice indisponível");
		};
		assert.equal(caminhoDoPrerequisito("Calculo/x", quebrado), "Calculo/x.md", "resolvedor com erro ⇒ caminho literal");
	});

	it("o Mapa resolve [[limites]] para Calculo/limites.md (não é 'Ausente'); o link realmente quebrado continua Ausente", async () => {
		const { motor, storage } = criarAmbienteMotor();
		vault(storage);
		const mapa = await motor.calcularMapa();
		const derivadas = mapa.bloqueados.find((i) => i.nota.path === "Calculo/derivadas.md");
		assert.ok(derivadas, "bloqueada só pelo link quebrado");
		assert.deepEqual(
			derivadas.prerequisitos.map((p) => [p.caminho, p.estado]),
			[
				["Calculo/limites.md", "ok"],
				["Sumiu.md", "ausente"],
			],
		);
	});

	it("'Remover pré-requisito' tira só o link quebrado e NUNCA o [[link]] válido", async () => {
		const { motor, storage } = criarAmbienteMotor();
		vault(storage);
		const r = await motor.removerPrerequisito("Calculo/derivadas.md", "Sumiu.md");
		assert.deepEqual(r, { ok: true });
		assert.deepEqual(storage.fm("Calculo/derivadas.md").prerequisitos, ["[[limites]]"], "o link válido é preservado como estava");
		const mapa = await motor.calcularMapa();
		assert.ok(mapa.disponiveis.some((i) => i.nota.path === "Calculo/derivadas.md"), "liberada: limites tem nível 2");
	});

	it("removerPrerequisitoDaLista com resolvedor: [[x]] que resolve para OUTRA nota não casa com o caminho ausente", () => {
		const resolver = (link: string) => (link === "limites" ? "Calculo/limites.md" : null);
		assert.deepEqual(removerPrerequisitoDaLista(["[[limites]]", "limites.md"], "limites.md", resolver), ["[[limites]]"]);
		assert.deepEqual(removerPrerequisitoDaLista(["[[limites]]"], "limites.md"), [], "sem resolvedor: comportamento antigo");
	});
});
