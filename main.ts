import { Notice, Platform, Plugin, TFile, normalizePath, parseYaml, requestUrl, type Modal } from "obsidian";
import { CascataIA } from "./src/ai";
import type { ContextoUI } from "./src/contexto";
import { ControladorKF, MENSAGEM_MOTOR_V1 } from "./src/controller";
import { diaCivilHoje } from "./src/dates";
import { MotorEstudo } from "./src/motor";
import { separarFrontMatter } from "./src/frontmatter";
import { CadastroNotaModal, TrilhaModal } from "./src/modal";
import { TutorKFModal } from "./src/modal-kf";
import { GateModuloModal, ProficienciaKFModal } from "./src/modal-kf-modulo";
import { pastaDe } from "./src/notas";
import { StudyRpgSettingTab } from "./src/settings";
import type { FrontMatter, HttpClient, HttpRequest, HttpResponse, StorageAdapter } from "./src/types";
import { CockpitView, VIEW_TYPE_COCKPIT } from "./src/view";

/** Chaves de frontmatter que indicam que uma nota pode ter metadados do plugin. */
const CHAVES_DO_PLUGIN = [
	"materia",
	"nivel_dominio",
	"ultima_revisao",
	"topico",
	"prerequisitos",
	"srpg_dominio",
	"srpg_bloco",
	"srpg_mecanica",
	"srpg_conceito",
];

/* -------------------------------------------------------------------------- */
/* Implementações REAIS dos adaptadores injetáveis (SPEC §7)                   */
/* -------------------------------------------------------------------------- */

/** `StorageAdapter` sobre a API do Obsidian. Os testes usam um dublê em memória equivalente. */
export function criarStorageAdapter(plugin: Plugin): StorageAdapter {
	const { app } = plugin;
	const diretorio = plugin.manifest.dir ?? `${app.vault.configDir}/plugins/${plugin.manifest.id}`;
	const caminhoDados = normalizePath(`${diretorio}/data.json`);

	const arquivo = (caminho: string): TFile | null => {
		const item = app.vault.getAbstractFileByPath(normalizePath(caminho));
		return item instanceof TFile ? item : null;
	};
	// Arquivos dentro de `.obsidian/` não são indexados pelo vault: vão direto pelo adaptador de disco.
	const ehConfiguracao = (caminho: string): boolean => normalizePath(caminho).startsWith(`${app.vault.configDir}/`);

	return {
		caminhoDados,

		async loadData(): Promise<unknown> {
			// Leitura própria (em vez de Plugin.loadData) para NUNCA engolir JSON inválido: o motor precisa
			// distinguir "ausente" de "corrompido" para fazer o backup `data.json.invalid.<ts>`.
			if (!(await app.vault.adapter.exists(caminhoDados))) return null;
			const texto = await app.vault.adapter.read(caminhoDados);
			if (texto.trim() === "") return null;
			return JSON.parse(texto) as unknown;
		},

		async saveData(dados: unknown): Promise<void> {
			await plugin.saveData(dados);
		},

		async readFile(caminho: string): Promise<string> {
			const p = normalizePath(caminho);
			const f = arquivo(p);
			return f ? app.vault.read(f) : app.vault.adapter.read(p);
		},

		async writeFile(caminho: string, conteudo: string): Promise<void> {
			const p = normalizePath(caminho);
			if (ehConfiguracao(p)) {
				await app.vault.adapter.write(p, conteudo); // backup do data.json (fora do índice do vault)
				return;
			}
			// Notas só são CRIADAS por aqui (trilha). Se a nota surgiu entre a checagem e a escrita (ex.: sync),
			// falha em vez de sobrescrever o conteúdo do usuário — `vault.create` também recusa arquivo existente.
			if (arquivo(p)) throw new Error(`"${p}" já existe no vault; o Study RPG nunca sobrescreve uma nota existente.`);
			await app.vault.create(p, conteudo);
		},

		async createFolder(caminho: string): Promise<void> {
			await app.vault.createFolder(normalizePath(caminho));
		},

		async fileExists(caminho: string): Promise<boolean> {
			// Consulta o disco (não o índice do vault, que pode estar incompleto durante a inicialização).
			return app.vault.adapter.exists(normalizePath(caminho));
		},

		async processFrontMatter(caminho: string, fn: (fm: FrontMatter) => void): Promise<void> {
			const f = arquivo(caminho);
			if (!f) throw new Error(`Arquivo não encontrado no vault: ${caminho}`);
			await app.fileManager.processFrontMatter(f, (fm: FrontMatter) => {
				fn(fm);
			});
		},

		async readFrontMatter(caminho: string): Promise<FrontMatter | null> {
			const f = arquivo(caminho);
			if (!f) return null;
			const { yaml } = separarFrontMatter(await app.vault.read(f)); // leitura fresca do disco
			if (yaml === null || yaml.trim() === "") return {};
			let valor: unknown;
			try {
				valor = parseYaml(yaml);
			} catch (erro) {
				throw new Error(`Frontmatter inválido em "${caminho}": ${erro instanceof Error ? erro.message : String(erro)}`);
			}
			return typeof valor === "object" && valor !== null && !Array.isArray(valor) ? (valor as FrontMatter) : {};
		},

		async listStudyNotes(): Promise<string[]> {
			return app.vault
				.getMarkdownFiles()
				.filter((f) => {
					const cache = app.metadataCache.getFileCache(f);
					if (!cache) return true; // ainda não indexada: pode conter metadados
					const fm = cache.frontmatter;
					return fm !== undefined && CHAVES_DO_PLUGIN.some((chave) => chave in fm);
				})
				.map((f) => f.path);
		},

		resolverLink(link: string, origem: string): string | null {
			return app.metadataCache.getFirstLinkpathDest(link, origem)?.path ?? null;
		},

		resolverEmbed(linkpath: string, notaPath: string): string | null {
			// Verificação REAL (DELTA_SPEC §2.2): o link resolve E o destino existe como arquivo no vault.
			const destino = app.metadataCache.getFirstLinkpathDest(linkpath, notaPath);
			if (!destino) return null;
			return app.vault.getAbstractFileByPath(destino.path) instanceof TFile ? destino.path : null;
		},
	};
}

/** `HttpClient` sobre `requestUrl` do Obsidian — SEMPRE com `throw: false` (4xx/5xx não lançam). */
export function criarHttpClient(): HttpClient {
	return {
		async requestUrl(req: HttpRequest): Promise<HttpResponse> {
			const resposta = await requestUrl({
				url: req.url,
				method: req.method,
				headers: req.headers,
				body: req.body,
				contentType: req.contentType,
				throw: false,
			});
			let texto = "";
			let json: unknown;
			try {
				texto = resposta.text;
			} catch {
				texto = "";
			}
			try {
				json = resposta.json; // o getter lança se o corpo não for JSON
			} catch {
				json = undefined;
			}
			return { status: resposta.status, headers: resposta.headers ?? {}, text: texto, json };
		},
	};
}

/* -------------------------------------------------------------------------- */
/* Plugin                                                                      */
/* -------------------------------------------------------------------------- */

export default class StudyRpgPlugin extends Plugin implements ContextoUI {
	engine!: MotorEstudo;
	ia!: CascataIA;
	kf!: ControladorKF;
	private abaConfiguracoes: StudyRpgSettingTab | null = null;
	/** Modais abertos pelo plugin: o Obsidian não os fecha sozinho quando o plugin é desativado/atualizado. */
	private readonly modaisAbertos = new Set<Modal>();

	get manifestId(): string {
		return this.manifest.id;
	}

	override async onload(): Promise<void> {
		this.engine = new MotorEstudo({
			storage: criarStorageAdapter(this),
			notify: (mensagem) => void new Notice(mensagem, 8000),
		});
		await this.engine.carregar();

		this.ia = new CascataIA({
			http: criarHttpClient(),
			estado: () => this.engine.dados,
			persistir: () => this.engine.persistir(),
			hoje: () => diaCivilHoje(),
			notify: (mensagem) => void new Notice(mensagem, 8000),
		});

		this.kf = new ControladorKF({
			motor: this.engine,
			ia: this.ia,
			notify: (mensagem) => void new Notice(mensagem, 8000),
		});

		this.registerView(VIEW_TYPE_COCKPIT, (folha) => new CockpitView(folha, this));
		this.abaConfiguracoes = new StudyRpgSettingTab(this.app, this, this);
		this.addSettingTab(this.abaConfiguracoes);

		this.addRibbonIcon("trophy", "Study RPG: abrir cockpit de estudos", () => {
			void this.abrirCockpit();
		});

		this.addCommand({
			id: "abrir-cockpit",
			name: "Abrir cockpit de estudos",
			callback: () => void this.abrirCockpit(),
		});

		this.addCommand({
			id: "cadastrar-nota",
			name: "Cadastrar / configurar nota ativa",
			checkCallback: (checando) => {
				const arquivo = this.app.workspace.getActiveFile();
				if (!arquivo || arquivo.extension !== "md") return false;
				if (!checando) this.abrirCadastro(arquivo.path);
				return true;
			},
		});

		this.addCommand({
			id: "abrir-tutor-kumon-feynman",
			name: "Abrir Tutor Kumon-Feynman da nota ativa",
			checkCallback: (checando) => {
				const arquivo = this.app.workspace.getActiveFile();
				if (!arquivo || arquivo.extension !== "md") return false;
				if (!checando) this.abrirTutor(arquivo.path);
				return true;
			},
		});

		this.addCommand({
			id: "prova-proficiencia-kf",
			name: "Prova de Proficiência (Tutor Kumon-Feynman)",
			callback: () => this.abrirProficienciaKF(null),
		});

		this.addCommand({
			id: "gerar-trilha",
			name: "Gerar trilha por lista",
			callback: () => this.abrirTrilha(),
		});

		this.addCommand({
			id: "reconciliar-sessoes",
			name: "Reconciliar sessões pendentes",
			callback: () => {
				void this.engine.reconciliar().then((ok) => {
					new Notice(ok ? "Study RPG: nenhuma sessão pendente." : "Study RPG: ainda há sessões pendentes — veja os avisos.");
				});
			},
		});

		this.addCommand({
			id: "verificar-decaimento",
			name: "Verificar decaimento por abandono agora",
			callback: () => {
				void this.engine.varrerDecaimento().then((r) => {
					new Notice(
						r.decaidas.length > 0
							? `Study RPG: ${r.decaidas.length} nota(s) perderam 1 nível por abandono.`
							: "Study RPG: nenhuma nota precisou decair.",
					);
				});
			},
		});

		// Regras por pasta: ao abrir uma nota, preenche apenas os campos vazios (não-destrutivo).
		this.registerEvent(
			this.app.workspace.on("file-open", (arquivo) => {
				if (arquivo instanceof TFile && arquivo.extension === "md") void this.engine.aplicarRegrasPasta(arquivo.path);
			}),
		);

		// Reconciliação e decaimento precisam do índice do vault completo: rodam com o layout pronto,
		// ambos dentro da transactionQueue (reconciliação primeiro).
		this.app.workspace.onLayoutReady(() => {
			void this.iniciarEstado();
		});
	}

	override onunload(): void {
		this.kf?.encerrar(); // nenhum resultado tardio do Tutor é confirmado depois disto (o efeito segue PENDENTE)
		this.ia?.cancelar(); // descarta respostas tardias de IA (nenhuma muta estado depois disto)
		// Grava JÁ uma edição de configuração ainda no debounce: se ela disparasse depois, uma instância nova do
		// plugin (atualização pelo BRAT) teria seu data.json sobrescrito por este estado antigo.
		this.abaConfiguracoes?.descarregar();
		for (const modal of [...this.modaisAbertos]) modal.close();
		this.modaisAbertos.clear();
	}

	modalFechado(modal: Modal): void {
		this.modaisAbertos.delete(modal);
	}

	private abrirModal(modal: Modal): void {
		this.modaisAbertos.add(modal);
		modal.open();
	}

	private async iniciarEstado(): Promise<void> {
		await this.ia.resetDiarioSeNecessario(); // persistido antes de qualquer requisição de IA
		await this.engine.inicializar(); // reconciliação → varredura de decaimento
		await this.kf.iniciar(); // retomada da outbox do Tutor: reexecuta efeitos PENDENTE (FALHOU espera RETENTAR)
	}

	async abrirCockpit(): Promise<void> {
		const { workspace } = this.app;
		let folha = workspace.getLeavesOfType(VIEW_TYPE_COCKPIT)[0];
		if (!folha) {
			// No celular a sidebar é uma gaveta: o cockpit abre como aba principal.
			const nova = Platform.isMobile ? workspace.getLeaf("tab") : (workspace.getRightLeaf(false) ?? workspace.getLeaf("tab"));
			await nova.setViewState({ type: VIEW_TYPE_COCKPIT, active: true });
			folha = nova;
		}
		await workspace.revealLeaf(folha);
	}

	abrirConfiguracoes(): void {
		const configuracoes = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
		if (configuracoes) {
			configuracoes.open();
			configuracoes.openTabById(this.manifest.id);
		} else {
			new Notice("Abra Configurações → Study RPG para configurar a IA.");
		}
	}

	abrirCadastro(caminho: string): void {
		this.abrirModal(new CadastroNotaModal(this, caminho));
	}

	/** Feature flag `srpg_motor: "v1"`: as telas do Tutor não abrem (o fluxo clássico segue disponível). */
	private tutorDisponivel(): boolean {
		if (this.kf.ativo) return true;
		new Notice(MENSAGEM_MOTOR_V1, 8000);
		return false;
	}

	abrirTutor(caminho: string): void {
		if (this.tutorDisponivel()) this.abrirModal(new TutorKFModal(this, caminho));
	}

	abrirGate(materiaModulo: string): void {
		if (this.tutorDisponivel()) this.abrirModal(new GateModuloModal(this, materiaModulo));
	}

	abrirProficienciaKF(materia: string | null): void {
		if (this.tutorDisponivel()) this.abrirModal(new ProficienciaKFModal(this, materia));
	}

	abrirTrilha(): void {
		// Pasta sugerida: a da nota ativa (ou a raiz do vault).
		const arquivo = this.app.workspace.getActiveFile();
		this.abrirModal(new TrilhaModal(this, arquivo ? pastaDe(arquivo.path) : ""));
	}
}
