import { MarkdownRenderChild, Notice, Platform, Plugin, TFile, normalizePath, parseYaml, requestUrl, setIcon, type IconName, type MarkdownPostProcessorContext, type Modal } from "obsidian";
import { CascataIA } from "./src/ai";
import { ClienteOrquestrador, gerarUuidV4, montarCabecalhosOrquestrador } from "./src/orquestrador";
import { conteudoDaNotaParaTutor } from "./src/ai-kumon-feynman";
import type { ContextoUI } from "./src/contexto";
import { ControladorKF, MENSAGEM_MOTOR_V1 } from "./src/controller";
import { diaCivilHoje } from "./src/dates";
import { fnv1a32 } from "./src/engine-util";
import { MemoriaIA, compactacaoExtrativa } from "./src/memoria-ia";
import { GerenciadorDitadoOffline } from "./src/ditado-offline";
import { ModalCall } from "./src/modal-call";
import { ModalRotina } from "./src/modal-rotina";
import { MotorEstudo } from "./src/motor";
import { separarFrontMatter } from "./src/frontmatter";
import { CadastroNotaModal, TrilhaModal } from "./src/modal";
import { TutorKFModal } from "./src/modal-kf";
import { GateModuloModal, ProficienciaKFModal } from "./src/modal-kf-modulo";
import { pastaDe } from "./src/notas";
import { StudyRpgSettingTab } from "./src/settings";
import { SincronizadorRag } from "./src/storage";
import type { ConteudoMultimodal, FrontMatter, HttpClient, HttpRequest, HttpResponse, MimeImagem, StorageAdapter } from "./src/types";
import { LIMITE_DIMENSAO_IMAGEM_PX, QUALIDADE_JPEG_TUTOR, TETO_TOKENS_MEMORIA_ARQUIVO } from "./src/types";
import { esperar } from "./src/util";
import { CockpitView, VIEW_TYPE_COCKPIT } from "./src/view";
import {
	DIR_LIBS_3D,
	GerenciadorBundles3D,
	RegistroBlocosDocumento,
	criarProcessadorBloco3D,
	extrairBlocos3dDoTexto,
	extrairSdf3d,
	obterPoolWebGLGlobal,
	type AdaptadorBinario3D,
	type ContextoBlocoMarkdown,
	type DepsMontagem3d,
	type DepsProcessador3d,
	type ResultadoSmiles3d,
	type WebGLContextPool,
} from "./src/visual-3d";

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
			// Memória IA (`_Memoria_IA/`): o único caminho de escrita com sobrescrita — a memória é
			// acrescentada/compactada pelo plugin e nunca é conteúdo do usuário (Fase 2).
			if (p.startsWith("_Memoria_IA/")) {
				const existente = arquivo(p);
				if (existente) {
					await app.vault.modify(existente, conteudo);
					return;
				}
				await app.vault.create(p, conteudo);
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
	/** Cliente do Orquestrador Termux (v1.3.0, Fase 2). */
	clienteOrquestrador!: ClienteOrquestrador;
	/** Sincronizador RAG (v1.3.0, Fase 2). */
	syncRag!: SincronizadorRag;
	/** Memória IA em `_Memoria_IA/` (v1.3.0, Fase 2). */
	memoriaIA!: MemoriaIA;
	/** Rascunhos de ditado offline da rotina (v1.3.0, Fase 4). */
	private ditadoRotina!: GerenciadorDitadoOffline;
	/** Download verificado das bibliotecas 3D (v1.3.0, Fase 3). */
	private gerenciadorBundles3d!: GerenciadorBundles3D;
	/** Pool global de contextos WebGL (v1.3.0, Fase 3). */
	private poolWebGL!: WebGLContextPool;
	/** Registro de blocos 3D por documento (IDs derivados + unicidade de explícitos). */
	private readonly registroBlocos3d = new Map<string, { hashTexto: number; registro: RegistroBlocosDocumento }>();
	private storageAdapter!: StorageAdapter;
	private httpClient!: HttpClient;
	private abaConfiguracoes: StudyRpgSettingTab | null = null;
	/** Modais abertos pelo plugin: o Obsidian não os fecha sozinho quando o plugin é desativado/atualizado. */
	private readonly modaisAbertos = new Set<Modal>();

	get manifestId(): string {
		return this.manifest.id;
	}

	override async onload(): Promise<void> {
		this.storageAdapter = criarStorageAdapter(this);
		this.httpClient = criarHttpClient();
		this.engine = new MotorEstudo({
			storage: this.storageAdapter,
			notify: (mensagem) => void new Notice(mensagem, 8000),
		});
		await this.engine.carregar();

		this.ia = new CascataIA({
			http: this.httpClient,
			estado: () => this.engine.dados,
			persistir: () => this.engine.persistir(),
			hoje: () => diaCivilHoje(),
			notify: (mensagem) => void new Notice(mensagem, 8000),
		});

		// Cliente do Orquestrador (Fase 2): polling paralelo via `registerInterval`
		// (o intervalo é cancelado pelo Obsidian no unload; o cancelador devolvido
		// limpa o `setInterval` quando o turno termina antes).
		this.clienteOrquestrador = new ClienteOrquestrador({
			estado: () => this.engine.dados,
			http: this.httpClient,
			agendarIntervalo: (fn, ms) => {
				const id = this.registerInterval(window.setInterval(() => void fn(), ms));
				return () => window.clearInterval(id);
			},
			gerarId: () => gerarUuidV4(),
			agoraMs: () => Date.now(),
			dormir: (ms) => esperar(ms),
		});

		this.syncRag = new SincronizadorRag({
			storage: this.engine.storage,
			lerEstado: () => this.engine.dados,
			persistir: () => this.engine.persistir(),
			gerarId: () => gerarUuidV4(),
			agoraMs: () => Date.now(),
			aoInvalidarReindex: async (docIds) => {
				const config = this.engine.dados.orquestrador;
				const sessionId = this.engine.dados.syncRag.reindexSessionId;
				if (sessionId === null) return;
				await this.httpClient.requestUrl({
					url: `${config.url.replace(/\/$/, "")}/v1/rag/reindex`,
					method: "POST",
					headers: this.clienteOrquestrador.cabecalhosPara(gerarUuidV4(), false),
					body: JSON.stringify({ action: "invalidate", reindexSessionId: sessionId, docIds }),
					contentType: "application/json",
					throw: false,
				});
			},
		});

		this.memoriaIA = new MemoriaIA({
			storage: this.storageAdapter,
			agoraMs: () => Date.now(),
			compactar: async (_arquivo, texto) => {
				const resultado = await this.clienteOrquestrador.executarTurno({
					rota: "chat",
					conteudo: `Resuma a memória abaixo em no máximo ${TETO_TOKENS_MEMORIA_ARQUIVO} tokens, preservando fatos, preferências e rotina; não invente nada; responda só com o resumo:\n\n${texto.slice(0, 8000)}`,
					isPrivate: true,
				});
				return resultado.ok ? resultado.texto : compactacaoExtrativa(texto, TETO_TOKENS_MEMORIA_ARQUIVO);
			},
		});

		this.kf = new ControladorKF({
			motor: this.engine,
			ia: this.ia,
			notify: (mensagem) => void new Notice(mensagem, 8000),
		});

		// Ditado offline da rotina (Fase 4): rascunhos em `<plugin>/drafts/`
		// via `Vault.adapter` (fora do índice do vault, como as libs 3D).
		this.ditadoRotina = new GerenciadorDitadoOffline({
			diretorioRascunhos: `${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/drafts`,
			adapter: this.criarAdaptadorBinarioLibs(),
		});

		// Blocos 3D (Fase 3): pool global de contextos WebGL + download
		// verificado das bibliotecas (3Dmol.js v2.4.2 / Three.js r170) sob
		// demanda em `<plugin>/libs/`. Os `.tmp` órfãos são recuperados aqui.
		this.poolWebGL = obterPoolWebGLGlobal({
			agoraMs: () => Date.now(),
			criarContexto: (canvas, tipo) => {
				try {
					return (canvas as HTMLCanvasElement).getContext(tipo, { preserveDrawingBuffer: false, antialias: true }) as unknown;
				} catch {
					return null;
				}
			},
			perderContexto: (contexto) => {
				const gl = contexto as WebGLRenderingContext;
				const ext = gl.getExtension("WEBGL_lose_context") as { loseContext(): void } | null;
				ext?.loseContext();
			},
			gerarSnapshotPng: (canvas) => {
				try {
					return (canvas as HTMLCanvasElement).toDataURL("image/png");
				} catch {
					return null;
				}
			},
			observarVisibilidade: (canvas, aoMudar) => {
				if (typeof IntersectionObserver === "undefined") return null;
				const observador = new IntersectionObserver(
					(entradas) => {
						for (const entrada of entradas) aoMudar(entrada.isIntersecting);
					},
					{ threshold: 0.1 },
				);
				observador.observe(canvas as Element);
				return () => observador.disconnect();
			},
		});
		this.gerenciadorBundles3d = new GerenciadorBundles3D({
			diretorioLibs: `${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/${DIR_LIBS_3D}`,
			adapter: this.criarAdaptadorBinarioLibs(),
			baixar: (url) => this.baixarBytesBiblioteca(url),
		});
		void this.gerenciadorBundles3d.recuperarOrfaos();
		this.registrarBlocos3d();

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
			id: "iniciar-chamada-tutor",
			name: "Iniciar chamada com o Tutor",
			callback: () => this.abrirChamada(false),
		});

		this.addCommand({
			id: "iniciar-chamada-tutor-offline",
			name: "Iniciar chamada com o Tutor (offline)",
			callback: () => this.abrirChamada(true),
		});

		this.addCommand({
			id: "abrir-treino-rotina",
			name: "Abrir Treino & Rotina",
			callback: () => this.abrirRotina(),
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

		// Sincronização RAG (Fase 2): durante uma reindexação ativa, notas Markdown
		// elegíveis que mudam disparam `POST /v1/rag/reindex` (action: "invalidate").
		this.registerEvent(
			this.app.vault.on("modify", (arquivo) => {
				if (arquivo instanceof TFile && arquivo.extension === "md") void this.syncRag.notaAlterada(arquivo.path);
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
		this.clienteOrquestrador?.cancelarTurnoCorrente(); // descarta respostas tardias do Orquestrador
		this.clienteOrquestrador?.definirOfflineForcado(false);
		// Blocos 3D (Fase 3): descarte definitivo de todos os contextos WebGL
		// (disposeScene + loseContext) e das cenas ainda montadas.
		this.poolWebGL?.liberarTodos();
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
		await this.kf.recuperarRotina(); // retomada da outbox de rotina: reenvia pendentes (XP idempotente)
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

	/** Token do Termux desta sessão (memória; chamado pela aba de configurações). */
	definirTokenTermux(token: string | null): void {
		this.clienteOrquestrador?.definirTokenTermux(token);
	}

	/* ------------------------- Blocos 3D (Fase 3) -------------------------- */

	/** `AdaptadorBinario3D` sobre o `Vault.adapter` (arquivos em `.obsidian/`). */
	private criarAdaptadorBinarioLibs(): AdaptadorBinario3D {
		const adapter = this.app.vault.adapter;
		return {
			exists: (caminho) => adapter.exists(caminho),
			readBinary: async (caminho) => new Uint8Array(await adapter.readBinary(caminho)),
			writeBinary: (caminho, dados) => adapter.writeBinary(caminho, dados.slice().buffer as ArrayBuffer),
			remove: (caminho) => adapter.remove(caminho),
			rename: (de, para) => adapter.rename(de, para),
		};
	}

	/** Download de bytes via `requestUrl` (sempre `throw: false`). */
	private async baixarBytesBiblioteca(url: string): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; erro: string }> {
		try {
			const resposta = await requestUrl({ url, method: "GET", throw: false });
			if (resposta.status !== 200) return { ok: false, erro: `HTTP ${resposta.status}` };
			return { ok: true, bytes: new Uint8Array(resposta.arrayBuffer) };
		} catch (erro) {
			return { ok: false, erro: erro instanceof Error ? erro.message : String(erro) };
		}
	}

	/**
	 * Resolve um SMILES no backend local (`POST /v1/chem/3d` — a rota REAL;
	 * não existe `/v1/chem/3d/cache` no backend). O SMILES só viaja para
	 * `127.0.0.1:8000` com `isPrivate` explícito; o backend bloqueia a consulta
	 * externa ao PubChem quando privado ou modo `local`, e as chaves de
	 * provedor nunca acompanham a chamada.
	 */
	private async resolverSmiles3d(smiles: string, isPrivate: boolean): Promise<ResultadoSmiles3d> {
		const config = this.engine.dados.orquestrador;
		const taskId = gerarUuidV4();
		const res = await this.httpClient.requestUrl({
			url: `${config.url.replace(/\/$/, "")}/v1/chem/3d`,
			method: "POST",
			headers: { ...this.clienteOrquestrador.cabecalhosPara(taskId, isPrivate), "Content-Type": "application/json" },
			body: JSON.stringify({ nome: smiles, isPrivate, orchestratorMode: config.orchestratorMode }),
			contentType: "application/json",
			throw: false,
		});
		if (res.status === 0) return { ok: false, erro: "Orquestrador inacessível (sem conexão com 127.0.0.1:8000)." };
		return extrairSdf3d(res.json);
	}

	/** Registro de blocos 3D de um documento (cache pelo hash do texto da nota). */
	private async obterRegistroBlocos3d(docId: string): Promise<RegistroBlocosDocumento | null> {
		let texto: string;
		try {
			const arquivo = this.app.vault.getAbstractFileByPath(normalizePath(docId));
			if (!(arquivo instanceof TFile)) return null;
			texto = await this.app.vault.read(arquivo);
		} catch {
			return null;
		}
		const hashTexto = fnv1a32(texto);
		const emCache = this.registroBlocos3d.get(docId);
		if (emCache && emCache.hashTexto === hashTexto) return emCache.registro;
		const registro = await RegistroBlocosDocumento.construir(docId, extrairBlocos3dDoTexto(texto));
		if (!registro) return null;
		this.registroBlocos3d.set(docId, { hashTexto, registro });
		return registro;
	}

	/** Registra os processadores `mol3d`/`sim3d` com `MarkdownRenderChild` + `ctx.addChild()`. */
	private registrarBlocos3d(): void {
		const montagem: DepsMontagem3d = {
			gerenciador: this.gerenciadorBundles3d,
			pool: this.poolWebGL,
			isPrivate: () => this.engine.dados.privacidadePadrao !== "publico",
			resolverSmiles: (smiles, isPrivate) => this.resolverSmiles3d(smiles, isPrivate),
			obterRegistro: (docId) => this.obterRegistroBlocos3d(docId),
			aplicarIcone: (el, nome) => setIcon(el, nome as IconName),
			aoRenderizar: (docId, blocoId) => {
				if (this.kf.ativo) void this.kf.registrarVisualizacao3d(docId, blocoId, diaCivilHoje());
			},
		};
		const fabricaFilho: DepsProcessador3d["fabricaFilho"] = (container, ciclo) => {
			const filho = new (class extends MarkdownRenderChild {
				constructor() {
					super(container);
				}
				override async onload(): Promise<void> {
					await ciclo.aoCarregar();
				}
				override onunload(): void {
					ciclo.aoDescarregar();
				}
			})();
			return filho;
		};
		// Adapta o contexto real do Obsidian para o contexto mínimo do
		// processador (o filho criado pela fábrica É um `MarkdownRenderChild`).
		const adaptarCtx = (ctx: MarkdownPostProcessorContext): ContextoBlocoMarkdown => ({
			sourcePath: ctx.sourcePath,
			getSectionInfo: (el) => ctx.getSectionInfo(el),
			addChild: (filho) => ctx.addChild(filho as unknown as MarkdownRenderChild),
		});
		this.registerMarkdownCodeBlockProcessor("mol3d", (fonte, el, ctx) =>
			criarProcessadorBloco3D({ linguagem: "mol3d", montagem, fabricaFilho })(fonte, el, adaptarCtx(ctx)),
		);
		this.registerMarkdownCodeBlockProcessor("sim3d", (fonte, el, ctx) =>
			criarProcessadorBloco3D({ linguagem: "sim3d", montagem, fabricaFilho })(fonte, el, adaptarCtx(ctx)),
		);
	}

	/** Abre a chamada de voz/vídeo com o Tutor (`offline` força privado + modo local). */
	abrirChamada(offline: boolean): void {
		this.clienteOrquestrador.definirOfflineForcado(offline);
		const modal = new ModalCall({
			app: this.app,
			cliente: this.clienteOrquestrador,
			isPrivate: this.engine.dados.privacidadePadrao !== "publico",
			offline,
			taskIdAtual: () => this.clienteOrquestrador.taskIdCorrente,
			aoReceberResposta: (texto) => {
				void this.memoriaIA.registrar("memoria_tutor.md", `Tutor (chamada): ${texto.slice(0, 500)}`);
			},
		});
		this.abrirModal(modal);
	}

	/** Abre o modal Treino & Rotina (v1.3.0, Fase 4). */
	abrirRotina(): void {
		const modal = new ModalRotina({
			app: this.app,
			controlador: this.kf,
			orquestrador: this.clienteOrquestrador,
			ditado: this.ditadoRotina,
			registrarMemoria: (texto) => this.memoriaIA.registrar("perfil_treino_rotina.md", texto),
			lerPerfilTreino: () => this.memoriaIA.ler("perfil_treino_rotina.md"),
			agoraMs: () => Date.now(),
			fusoHorario: () => {
				try {
					return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "America/Sao_Paulo";
				} catch {
					return "America/Sao_Paulo";
				}
			},
			isPrivate: this.engine.dados.privacidadePadrao !== "publico",
			notify: (mensagem) => void new Notice(mensagem, 8000),
			aoFechar: (m) => this.modalFechado(m),
		});
		this.abrirModal(modal);
	}

	/** Conteúdo multimodal da nota para o Tutor (texto + imagens ≤1280px, JPEG 0.82). */
	async conteudoDaNotaParaTutor(caminho: string): Promise<ConteudoMultimodal> {
		const arquivo = this.app.vault.getAbstractFileByPath(normalizePath(caminho));
		if (!(arquivo instanceof TFile)) return [{ tipo: "texto", texto: "" }];
		const texto = await this.app.vault.read(arquivo);
		return conteudoDaNotaParaTutor(caminho, texto, {
			resolver: (link, origem) => this.storageAdapter.resolverEmbed?.(link, origem) ?? null,
			lerBinario: async (p) => {
				const f = this.app.vault.getAbstractFileByPath(normalizePath(p));
				if (!(f instanceof TFile)) return null;
				return new Uint8Array(await this.app.vault.readBinary(f));
			},
			redimensionar: (bytes, mime) => this.redimensionarImagem(bytes, mime),
		});
	}

	/**
	 * Redimensiona uma imagem para o Tutor (≤1280px, JPEG 0.82) via canvas.
	 * Sem `createImageBitmap`/canvas, devolve `null` e a imagem segue no tamanho original (≤2 MiB).
	 */
	private async redimensionarImagem(
		bytes: Uint8Array,
		mime: MimeImagem,
	): Promise<{ bytes: Uint8Array; mime: MimeImagem; larguraPx: number; alturaPx: number } | null> {
		const criarBitmap = (globalThis as unknown as { createImageBitmap?: (b: Blob) => Promise<ImageBitmap> }).createImageBitmap;
		if (!criarBitmap || typeof document === "undefined") return null;
		try {
			const bitmap = await criarBitmap(new Blob([bytes as unknown as BlobPart], { type: mime }));
			const escala = Math.min(1, LIMITE_DIMENSAO_IMAGEM_PX / Math.max(bitmap.width, bitmap.height));
			const largura = Math.max(1, Math.round(bitmap.width * escala));
			const altura = Math.max(1, Math.round(bitmap.height * escala));
			const canvas = document.createElement("canvas");
			canvas.width = largura;
			canvas.height = altura;
			const ctx = canvas.getContext("2d");
			if (!ctx) return null;
			ctx.drawImage(bitmap, 0, 0, largura, altura);
			bitmap.close();
			const saida: Blob | null = await new Promise((resolver) => canvas.toBlob(resolver, "image/jpeg", QUALIDADE_JPEG_TUTOR));
			if (!saida) return null;
			return { bytes: new Uint8Array(await saida.arrayBuffer()), mime: "image/jpeg", larguraPx: largura, alturaPx: altura };
		} catch {
			return null;
		}
	}
}
