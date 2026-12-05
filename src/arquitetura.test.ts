// T1 (build limpo, sem imports Node/Desktop, HTTP só via requestUrl com throw:false, datas civis) e
// T7 (alvos de toque >= 44px, safe-area, layout estreito) + contrato de release (workflow, versões, .gitignore).
// Estes testes leem os ARQUIVOS-FONTE; por isso este arquivo (e os helpers de teste) ficam fora da varredura.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { contemChaveReal } from "./contract-validator";

const RAIZ = process.cwd();
const ler = (caminho: string): string => readFileSync(join(RAIZ, caminho), "utf8");

const ARQUIVOS_DE_TESTE = new Set(["test-helpers.ts", "test-helpers-kf.ts", "test-helpers-motor.ts", "test-helpers-motor-kf.ts", "test-obsidian.ts"]);
const MODULOS_DE_UI = new Set(["modal.ts", "modal-call.ts", "modal-kf.ts", "modal-kf-modulo.ts", "modal-rotina.ts", "view.ts", "view-desafio.ts", "settings.ts", "contexto.ts"]);

/** Código do plugin que vai para o bundle: `main.ts` + `src/*.ts` (exceto testes e helpers de teste). */
function fontesDoPlugin(): Array<{ nome: string; texto: string }> {
	const dentroDeSrc = readdirSync(join(RAIZ, "src"))
		.filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !ARQUIVOS_DE_TESTE.has(f))
		.map((f) => ({ nome: `src/${f}`, texto: ler(`src/${f}`) }));
	return [{ nome: "main.ts", texto: ler("main.ts") }, ...dentroDeSrc];
}

/** Remove linhas de comentário e comentários de fim de linha (heurística suficiente para o estilo do projeto). */
function semComentarios(texto: string): string {
	const linhas = texto.split("\n");
	let emBloco = false;
	const saida: string[] = [];
	for (const linha of linhas) {
		let atual = linha;
		if (emBloco) {
			const fim = atual.indexOf("*/");
			if (fim === -1) continue;
			atual = atual.slice(fim + 2);
			emBloco = false;
		}
		const inicio = atual.indexOf("/*");
		if (inicio !== -1 && !/["'`].*\/\*.*["'`]/.test(atual)) {
			const fim = atual.indexOf("*/", inicio + 2);
			if (fim === -1) {
				emBloco = true;
				atual = atual.slice(0, inicio);
			} else {
				atual = atual.slice(0, inicio) + atual.slice(fim + 2);
			}
		}
		const t = atual.trim();
		if (t.startsWith("//") || t.startsWith("*")) continue;
		atual = atual.replace(/(^|\s)\/\/(?![^"'`]*["'`][^"'`]*$).*$/, "$1");
		saida.push(atual);
	}
	return saida.join("\n");
}

function especificadoresDeModulo(texto: string): string[] {
	const alvos: string[] = [];
	const padroes = [
		/\bimport\s+(?:type\s+)?(?:[^'"`;]*?\sfrom\s*)?["']([^"']+)["']/g,
		/\bexport\s+(?:type\s+)?[^'"`;]*?\sfrom\s*["']([^"']+)["']/g,
		/\brequire\(\s*["']([^"']+)["']\s*\)/g,
		/\bimport\(\s*["']([^"']+)["']\s*\)/g,
	];
	for (const padrao of padroes) {
		for (const m of texto.matchAll(padrao)) alvos.push(m[1]);
	}
	return alvos;
}

function ehModuloNodeOuDesktop(especificador: string): boolean {
	const semPrefixo = especificador.replace(/^node:/, "");
	const base = semPrefixo.split("/")[0];
	return especificador.startsWith("node:") || builtinModules.includes(semPrefixo) || builtinModules.includes(base) || base === "electron";
}

describe("T1 — código do plugin sem módulos exclusivos de Node/Desktop", () => {
	it("nenhum import/require de fs, path, os, child_process, electron (nem de qualquer builtin do Node)", () => {
		const infratores: string[] = [];
		for (const { nome, texto } of fontesDoPlugin()) {
			for (const alvo of especificadoresDeModulo(semComentarios(texto))) {
				if (ehModuloNodeOuDesktop(alvo)) infratores.push(`${nome} → ${alvo}`);
			}
		}
		assert.deepEqual(infratores, []);
	});

	it("o detector realmente enxerga os padrões (sanidade do próprio teste)", () => {
		const amostra = 'import fs from "fs";\nconst p = require("node:path");\nimport("os");\nexport * from "child_process";\nimport { x } from "electron";';
		const achados = especificadoresDeModulo(amostra).filter(ehModuloNodeOuDesktop);
		assert.deepEqual(achados.sort(), ["child_process", "electron", "fs", "node:path", "os"]);
		assert.equal(ehModuloNodeOuDesktop("obsidian"), false);
		assert.equal(ehModuloNodeOuDesktop("./storage"), false);
	});

	it("módulos de lógica NÃO importam o runtime do Obsidian (rodam em Node nos testes)", () => {
		const infratores: string[] = [];
		for (const { nome, texto } of fontesDoPlugin()) {
			const arquivo = nome.replace(/^src\//, "");
			if (nome === "main.ts" || MODULOS_DE_UI.has(arquivo)) continue;
			if (especificadoresDeModulo(semComentarios(texto)).includes("obsidian")) infratores.push(nome);
		}
		assert.deepEqual(infratores, []);
	});

	it("o bundle de produção (quando já construído) só requer o 'obsidian'", { skip: !existsSync(join(RAIZ, "main.js")) && "main.js ainda não foi construído" }, () => {
		const requires = [...ler("main.js").matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
		const proibidos = requires.filter((r) => r !== "obsidian" && !r.startsWith("@codemirror/") && !r.startsWith("@lezer/"));
		assert.deepEqual(proibidos, []);
	});
});

describe("T1 — HTTP exclusivamente via requestUrl com throw:false", () => {
	it("não há fetch/XMLHttpRequest/axios no código do plugin", () => {
		for (const { nome, texto } of fontesDoPlugin()) {
			const codigo = semComentarios(texto);
			assert.doesNotMatch(codigo, /\bfetch\s*\(/, `${nome}: fetch()`);
			assert.doesNotMatch(codigo, /XMLHttpRequest/, `${nome}: XMLHttpRequest`);
			assert.doesNotMatch(codigo, /\baxios\b/, `${nome}: axios`);
			assert.doesNotMatch(codigo, /\bnew WebSocket\b/, `${nome}: WebSocket`);
		}
	});

	it("TODA chamada requestUrl({ ... }) declara throw: false", () => {
		let chamadas = 0;
		for (const { nome, texto } of fontesDoPlugin()) {
			const codigo = semComentarios(texto);
			for (const m of codigo.matchAll(/\brequestUrl\s*\(\s*\{/g)) {
				chamadas++;
				const inicio = (m.index ?? 0) + m[0].length - 1;
				let profundidade = 0;
				let fim = inicio;
				for (let i = inicio; i < codigo.length; i++) {
					if (codigo[i] === "{") profundidade++;
					else if (codigo[i] === "}" && --profundidade === 0) {
						fim = i;
						break;
					}
				}
				assert.match(codigo.slice(inicio, fim + 1), /\bthrow:\s*false\b/, `${nome}: requestUrl sem throw: false`);
			}
		}
		assert.ok(chamadas >= 1, `esperava ao menos a chamada real de main.ts, achei ${chamadas}`);
	});

	it("ai.ts: UMA montagem de requisição (URL + cabeçalhos + corpo, com throw: false) usada pelo teste de conexão e pela geração", () => {
		const ai = semComentarios(ler("src/ai.ts"));
		assert.equal((ai.match(/\.requestUrl\(/g) ?? []).length, 1, "um único ponto de envio HTTP");
		const inicio = ai.indexOf("export function montarRequisicaoChat(");
		assert.ok(inicio >= 0, "montarRequisicaoChat existe");
		const fim = ai.indexOf("\n}\n", inicio);
		assert.match(ai.slice(inicio, fim), /\bthrow:\s*false\b/, "a requisição montada declara throw: false");
		// definição + "Testar conexão" (executarTeste) + geração (tentarProvedor)
		assert.equal((ai.match(/\bmontarRequisicaoChat\(/g) ?? []).length, 3);
		for (const metodo of ["private async executarTeste(", "private async tentarProvedor<T>("]) {
			const corpo = ai.slice(ai.indexOf(metodo), ai.indexOf("\n\t}\n", ai.indexOf(metodo)));
			assert.match(corpo, /montarRequisicaoChat\(provedor, corpo\)/, `${metodo} usa o construtor único`);
			assert.match(corpo, /this\.enviar\(montagem\.req\)/, `${metodo} envia a requisição montada`);
		}
	});

	it("o tipo HttpRequest só aceita `throw: false` (erro em tempo de compilação para outro valor)", () => {
		assert.match(ler("src/types.ts"), /export interface HttpRequest \{[^}]*\bthrow:\s*false;/s);
	});

	it("o adaptador real em main.ts usa requestUrl do Obsidian", () => {
		const principal = ler("main.ts");
		assert.match(principal, /import \{[^}]*\brequestUrl\b[^}]*\} from "obsidian"/);
	});
});

describe("Datas civis — nada de new Date('YYYY-MM-DD') nem dia UTC via toISOString", () => {
	it("não há new Date com literal de data civil, nem toISOString().slice(0, 10)/split('T')", () => {
		for (const { nome, texto } of fontesDoPlugin()) {
			const codigo = semComentarios(texto);
			assert.doesNotMatch(codigo, /new Date\(\s*["'`]\d{4}-\d{2}-\d{2}/, `${nome}: new Date("YYYY-MM-DD")`);
			assert.doesNotMatch(codigo, /toISOString\(\)\s*\.\s*(slice|substring|substr)\(\s*0\s*,\s*10\s*\)/, `${nome}: dia UTC via toISOString`);
			assert.doesNotMatch(codigo, /toISOString\(\)\s*\.\s*split\(\s*["']T["']\s*\)/, `${nome}: dia UTC via toISOString().split`);
		}
	});

	it("Date.parse só aparece em ai.ts (Retry-After em HTTP-date, que é um instante e não uma data civil)", () => {
		const usos = fontesDoPlugin()
			.filter(({ texto }) => /\bDate\.parse\(/.test(semComentarios(texto)))
			.map(({ nome }) => nome);
		assert.deepEqual(usos, ["src/ai.ts"]);
	});

	it("a aritmética civil usa Date.UTC e o dia local usa getFullYear/getMonth/getDate", () => {
		const datas = semComentarios(ler("src/dates.ts"));
		assert.match(datas, /Date\.UTC\(/);
		assert.match(datas, /getFullYear\(\)/);
		assert.match(datas, /getMonth\(\) \+ 1/);
		assert.match(datas, /getDate\(\)/);
	});
});

/* ------------------------------------------------------------------------- */
/* T7 — CSS                                                                  */
/* ------------------------------------------------------------------------- */

interface RegraCss {
	seletor: string;
	declaracoes: Map<string, string>;
}

/** Parser mínimo de CSS: regras de topo (sem @media/@keyframes) e regras dentro de @media. */
function analisarCss(css: string): { topo: RegraCss[]; emMedia: RegraCss[]; medias: string[] } {
	const limpo = css.replace(/\/\*[\s\S]*?\*\//g, "");
	const topo: RegraCss[] = [];
	const emMedia: RegraCss[] = [];
	const medias: string[] = [];

	function lerBloco(texto: string, inicioChave: number): number {
		let profundidade = 0;
		for (let i = inicioChave; i < texto.length; i++) {
			if (texto[i] === "{") profundidade++;
			else if (texto[i] === "}" && --profundidade === 0) return i;
		}
		return texto.length - 1;
	}

	function declaracoesDe(corpo: string): Map<string, string> {
		const mapa = new Map<string, string>();
		for (const parte of corpo.split(";")) {
			const i = parte.indexOf(":");
			if (i === -1) continue;
			mapa.set(parte.slice(0, i).trim(), parte.slice(i + 1).trim());
		}
		return mapa;
	}

	function percorrer(texto: string, destino: RegraCss[], dentroDeMedia: boolean): void {
		let i = 0;
		while (i < texto.length) {
			const abre = texto.indexOf("{", i);
			if (abre === -1) break;
			const cabecalho = texto.slice(i, abre).trim();
			const fecha = lerBloco(texto, abre);
			const corpo = texto.slice(abre + 1, fecha);
			if (cabecalho.startsWith("@media")) {
				medias.push(cabecalho);
				percorrer(corpo, emMedia, true);
			} else if (cabecalho.startsWith("@")) {
				// @keyframes etc.: ignorado
			} else if (!dentroDeMedia || destino === emMedia) {
				for (const seletor of cabecalho.split(",")) destino.push({ seletor: seletor.trim(), declaracoes: declaracoesDe(corpo) });
			}
			i = fecha + 1;
		}
	}
	percorrer(limpo, topo, false);
	return { topo, emMedia, medias };
}

function declaracaoDe(regras: RegraCss[], seletor: string, propriedade: string): string | undefined {
	let valor: string | undefined;
	for (const regra of regras) if (regra.seletor === seletor && regra.declaracoes.has(propriedade)) valor = regra.declaracoes.get(propriedade);
	return valor;
}

const px = (valor: string | undefined): number => (valor && /^(\d+(?:\.\d+)?)px$/.test(valor) ? Number(valor.replace("px", "")) : Number.NaN);

describe("T7 — alvos de toque >= 44px × 44px e layout para Android", () => {
	const css = analisarCss(ler("styles.css"));

	it("todo controle interativo declara min-height e min-width de 44px", () => {
		const interativos = [".srpg-btn", ".srpg-btn--pequeno", ".srpg-btn--icone", ".srpg-select", ".srpg-input", ".srpg-opcao", ".srpg-linha-clicavel", ".srpg-aba"];
		for (const seletor of interativos) {
			assert.equal(px(declaracaoDe(css.topo, seletor, "min-height")), 44, `${seletor}: min-height`);
			assert.equal(px(declaracaoDe(css.topo, seletor, "min-width")), 44, `${seletor}: min-width`);
		}
	});

	it("resumo de <details> (provedores/regras) e textarea também respeitam a altura mínima", () => {
		assert.ok(px(declaracaoDe(css.topo, ".srpg-provedor__resumo", "min-height")) >= 44);
		assert.ok(px(declaracaoDe(css.topo, ".srpg-grupo__resumo", "min-height")) >= 44);
		assert.ok(px(declaracaoDe(css.topo, ".srpg-detalhes-ia__resumo", "min-height")) >= 44);
		assert.ok(px(declaracaoDe(css.topo, ".srpg-textarea", "min-height")) >= 44);
		assert.ok(px(declaracaoDe(css.topo, ".srpg-btn--sessao", "min-height")) >= 44);
	});

	it("nenhum controle interativo fixa height/max-height abaixo de 44px", () => {
		const interativos = new Set([".srpg-btn", ".srpg-btn--pequeno", ".srpg-btn--icone", ".srpg-select", ".srpg-input", ".srpg-opcao", ".srpg-linha-clicavel", ".srpg-provedor__resumo", ".srpg-grupo__resumo", ".srpg-aba", ".srpg-textarea"]);
		for (const regra of [...css.topo, ...css.emMedia]) {
			if (!interativos.has(regra.seletor)) continue;
			for (const propriedade of ["height", "max-height", "min-height"]) {
				const valor = px(regra.declaracoes.get(propriedade));
				if (!Number.isNaN(valor)) assert.ok(valor >= 44, `${regra.seletor} { ${propriedade}: ${valor}px } < 44px`);
			}
		}
	});

	it("respeita env(safe-area-inset-*) à esquerda, direita, embaixo e no topo", () => {
		const bruto = ler("styles.css");
		for (const lado of ["left", "right", "bottom", "top"]) assert.match(bruto, new RegExp(`env\\(safe-area-inset-${lado}\\)`), lado);
	});

	it("tem layout para telas estreitas (@media max-width) e quebra de linha flexível", () => {
		assert.ok(css.medias.some((m) => /max-width:\s*\d+px/.test(m)));
		assert.equal(declaracaoDe(css.topo, ".srpg-linha--quebra", "flex-wrap"), "wrap");
		assert.equal(declaracaoDe(css.topo, ".srpg-grade", "display"), "grid");
		assert.match(declaracaoDe(css.topo, ".srpg-grade", "grid-template-columns") ?? "", /auto-fit/);
		assert.equal(declaracaoDe(css.topo, ".srpg", "min-width"), "0");
	});

	it("o JS só cria <button>/<select>/<textarea> com as classes de alvo de toque", () => {
		const ui = [
			"src/view.ts",
			"src/view-desafio.ts",
			"src/view-kf.ts",
			"src/ui-comum.ts",
			"src/modal.ts",
			"src/modal-kf.ts",
			"src/modal-kf-modulo.ts",
			"src/settings.ts",
		].map((arquivo) => ({ arquivo, codigo: semComentarios(ler(arquivo)) }));
		let botoes = 0;
		const classeDeToque = /srpg-btn|srpg-opcao|srpg-linha-clicavel|srpg-aba/;
		for (const { arquivo, codigo } of ui) {
			for (const m of codigo.matchAll(/createEl\(\s*"button"\s*,\s*\{([^}]*)\}/g)) {
				botoes++;
				let classes = m[1];
				// `cls: variavel` ⇒ resolve a inicialização `const variavel = [ "srpg-..." ]` mais próxima, acima da chamada.
				const variavel = /\bcls:\s*([A-Za-z_]\w*)\s*[,}]/.exec(`${m[1]},`);
				if (variavel) {
					const antes = codigo.slice(0, m.index ?? 0);
					const inicio = [...antes.matchAll(new RegExp(`(?:const|let)\\s+${variavel[1]}\\s*(?::[^=]+)?=\\s*\\[([^\\]]*)\\]`, "g"))].pop();
					classes = inicio ? inicio[1] : "";
				}
				assert.match(classes, classeDeToque, `${arquivo}: <button> sem classe de toque: ${m[1].trim()}`);
			}
			for (const m of codigo.matchAll(/createEl\(\s*"select"\s*,\s*\{([^}]*)\}/g)) assert.match(m[1], /srpg-select/, `${arquivo}: <select>`);
			for (const m of codigo.matchAll(/createEl\(\s*"textarea"\s*,\s*\{([^}]*)\}/g)) assert.match(m[1], /srpg-textarea/, `${arquivo}: <textarea>`);
		}
		assert.ok(botoes >= 2);
		// criarBotao é o ponto único dos demais botões e sempre aplica `srpg-btn`.
		assert.match(semComentarios(ler("src/ui-comum.ts")), /const classes = \["srpg-btn"\]/);
	});
});

describe("Android — campos técnicos e código-fonte sem caracteres invisíveis", () => {
	it("URL base, chave, modelo, pasta e links usam campoTecnico (sem autocapitalização/autocorreção)", () => {
		const settings = semComentarios(ler("src/settings.ts"));
		assert.match(settings, /setAttribute\("autocapitalize", "off"\)/);
		assert.match(settings, /setAttribute\("autocorrect", "off"\)/);
		assert.match(settings, /spellcheck = false/);
		for (const campo of ["URL base", "Chave de API", "Modelo"]) {
			const inicio = settings.indexOf(`.setName("${campo}")`);
			assert.ok(inicio >= 0, campo);
			const bloco = settings.slice(inicio, settings.indexOf("texto.onChange", inicio));
			assert.match(bloco, /campoTecnico\(texto\.inputEl\)/, `${campo} sem campoTecnico`);
		}
		assert.ok((settings.match(/campoTecnico\(texto\.inputEl\)/g) ?? []).length >= 5, "pasta e link do NotebookLM das regras também");
		assert.ok((semComentarios(ler("src/modal.ts")).match(/campoTecnico\(texto\.inputEl\)/g) ?? []).length >= 3, "pasta e links dos modais");
	});

	it("nenhum arquivo do plugin contém caracteres invisíveis literais (ZWSP, BOM, U+2028…), que quebram regex e comparações", () => {
		const invisiveis = [0x00ad, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x2060, 0xfeff].map((c) => String.fromCharCode(c));
		for (const { nome, texto } of [...fontesDoPlugin(), { nome: "styles.css", texto: ler("styles.css") }]) {
			for (const c of invisiveis) assert.equal(texto.includes(c), false, `${nome}: U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
		}
	});
});

/* ------------------------------------------------------------------------- */
/* Contrato de release                                                       */
/* ------------------------------------------------------------------------- */

describe("Release — manifest, versões, .gitignore e scripts", () => {
	const manifest = JSON.parse(ler("manifest.json")) as Record<string, unknown>;
	const pacote = JSON.parse(ler("package.json")) as { version: string; scripts: Record<string, string> };
	const versoes = JSON.parse(ler("versions.json")) as Record<string, string>;

	it("manifest.json: id, isDesktopOnly:false e versão sincronizada com package.json e versions.json", () => {
		assert.equal(manifest.id, "obsidian-study-rpg");
		assert.equal(manifest.isDesktopOnly, false);
		assert.match(String(manifest.version), /^\d+\.\d+\.\d+$/);
		assert.equal(pacote.version, manifest.version);
		assert.equal(versoes[String(manifest.version)], manifest.minAppVersion);
	});

	it("arquivos obrigatórios do plugin existem na raiz", () => {
		for (const arquivo of ["main.ts", "styles.css", "manifest.json", "versions.json", "esbuild.config.mjs", "tsconfig.json", "package.json", "SPEC.md"]) {
			assert.ok(existsSync(join(RAIZ, arquivo)), arquivo);
		}
	});

	it(".gitignore ignora node_modules/, main.js e .test-dist/", () => {
		const linhas = ler(".gitignore").split(/\r?\n/).map((l) => l.trim());
		for (const alvo of ["node_modules/", "main.js", ".test-dist/", "PROGRESSO_V1_3.md"]) assert.ok(linhas.includes(alvo), alvo);
	});

	it("script `test`: limpa .test-dist antes de compilar, sem globs de shell, e usa o runner nativo do Node", () => {
		const teste = pacote.scripts.test;
		const limpa = teste.indexOf("fs.rmSync('.test-dist',{recursive:true,force:true})");
		const compila = teste.indexOf("esbuild.buildSync({entryPoints:files,bundle:true,platform:'node',outdir:'.test-dist',");
		assert.ok(limpa >= 0 && compila > limpa, "limpeza antes da compilação");
		// Testes de UI: "obsidian" resolve para o dublê em memória SÓ no bundle de testes (o build de produção não muda).
		assert.match(teste, /alias:\{obsidian:'\.\/src\/test-obsidian\.ts'\}\}\);/);
		assert.doesNotMatch(ler("esbuild.config.mjs"), /test-obsidian/);
		assert.match(teste, /readdirSync\('src'\)\.filter\(f=>f\.endsWith\('\.test\.ts'\)\)\.map\(f=>'src\/'\+f\)/);
		assert.match(teste, / && node --test /);
		// O glob é expandido pelo runner do Node (entre aspas), nunca pelo shell.
		assert.match(teste, /node --test \\?"\.test-dist\/\*\.test\.js\\?"$/);
	});

	it("script `build`: type-check + bundle de produção", () => {
		assert.equal(pacote.scripts.build, "tsc -noEmit -skipLibCheck && node esbuild.config.mjs production");
	});
});

describe("Release — .github/workflows/release.yml", () => {
	const yml = ler(".github/workflows/release.yml");
	const posicao = (trecho: string): number => {
		const i = yml.indexOf(trecho);
		assert.ok(i >= 0, `trecho ausente no workflow: ${trecho}`);
		return i;
	};

	it("gatilhos, permissões e ambiente", () => {
		assert.match(yml, /^on:\n {2}push:\n {4}branches:\n {6}- main\n {2}workflow_dispatch:/m);
		assert.match(yml, /^permissions:\n {2}contents: write$/m);
		assert.match(yml, /uses: actions\/checkout@v4\n\s+with:\n(?:\s+#.*\n)*\s+fetch-depth: 0/);
		assert.match(yml, /uses: actions\/setup-node@v4\n\s+with:\n\s+node-version: '22'/);
	});

	it("instala dependências, roda `npm test && npm run build`, confere a tag e só então publica", () => {
		const instala = posicao("if [ -f package-lock.json ]; then npm ci; else npm install; fi");
		const testa = posicao("npm test && npm run build");
		const versao = posicao("VERSION=$(node -p \"require('./manifest.json').version\")");
		const publica = posicao("uses: softprops/action-gh-release@v2");
		assert.ok(instala < testa && testa < versao && versao < publica, "ordem dos passos");
		assert.ok(yml.includes('echo "VERSION=$VERSION" >> "$GITHUB_ENV"'));
		assert.ok(yml.includes('if git rev-parse "refs/tags/v${VERSION}" >/dev/null 2>&1; then'));
		assert.ok(yml.includes('echo "TAG_EXISTS=true" >> "$GITHUB_ENV"'));
		assert.ok(yml.includes('echo "TAG_EXISTS=false" >> "$GITHUB_ENV"'));
	});

	it("publica SOMENTE se a tag ainda não existir, com make_latest e os 3 artefatos", () => {
		const bloco = yml.slice(posicao("- name: Publish release"));
		assert.match(bloco, /if: env\.TAG_EXISTS == 'false'/);
		assert.match(bloco, /tag_name: v\$\{\{ env\.VERSION \}\}/);
		assert.match(bloco, /make_latest: true/);
		for (const arquivo of ["main.js", "manifest.json", "styles.css"]) assert.match(bloco, new RegExp(`^\\s+${arquivo.replace(".", "\\.")}$`, "m"), arquivo);
		assert.equal((yml.match(/softprops\/action-gh-release@v2/g) ?? []).length, 1);
	});
});

/* v1.3.0 — T7 para os componentes novos e segurança (Fase 0.4)              */
/* ------------------------------------------------------------------------- */

describe("T7 v1.3.0 — alvos de toque >= 48px nos componentes novos", () => {
	const css = analisarCss(ler("styles.css"));

	it("a classe dos componentes novos da v1.3.0 declara min-height e min-width de 48px", () => {
		assert.equal(px(declaracaoDe(css.topo, ".srpg-btn--v13", "min-height")), 48);
		assert.equal(px(declaracaoDe(css.topo, ".srpg-btn--v13", "min-width")), 48);
	});

	it("os alvos legados continuam em 44px (T7 original preservado)", () => {
		for (const seletor of [".srpg-btn", ".srpg-select", ".srpg-input", ".srpg-aba"]) {
			assert.equal(px(declaracaoDe(css.topo, seletor, "min-height")), 44, `${seletor}: min-height`);
		}
	});
});

describe("Segurança v1.3.0 — código dinâmico, chaves e Blob URL (Fase 0.4)", () => {
	it("nenhum eval() nem new Function() no código do plugin", () => {
		for (const { nome, texto } of fontesDoPlugin()) {
			const codigo = semComentarios(texto);
			assert.doesNotMatch(codigo, /\beval\s*\(/, `${nome}: eval()`);
			assert.doesNotMatch(codigo, /\bnew\s+Function\s*\(/, `${nome}: new Function()`);
		}
	});

	it("nenhuma escrita em innerHTML dinâmico no código do plugin", () => {
		for (const { nome, texto } of fontesDoPlugin()) {
			const codigo = semComentarios(texto);
			assert.doesNotMatch(codigo, /\.innerHTML\s*=/, `${nome}: escrita em innerHTML`);
		}
	});

	it("nenhuma chave real de provedor no código do plugin (placeholders curtos não contam)", () => {
		for (const { nome, texto } of fontesDoPlugin()) {
			assert.equal(contemChaveReal(semComentarios(texto)), false, `${nome}: chave real presente`);
		}
		// Sanidade do detector: casa chaves longas e ignora os placeholders de settings.ts.
		assert.equal(contemChaveReal("AIza" + "A".repeat(35)), true);
		assert.equal(contemChaveReal("sk-" + "a".repeat(30)), true);
		assert.equal(contemChaveReal("gsk_" + "a".repeat(30)), true);
		assert.equal(contemChaveReal("Chave do Google AI Studio (AIza…)"), false);
		assert.equal(contemChaveReal("sk-or-…"), false);
		assert.equal(contemChaveReal("gsk_…"), false);
	});

	it("Blob URL só é permitido em src/visual-3d.ts e src/modal-call.ts", () => {
		const permitidos = new Set(["src/visual-3d.ts", "src/modal-call.ts"]);
		for (const { nome, texto } of fontesDoPlugin()) {
			if (/createObjectURL|revokeObjectURL/.test(semComentarios(texto))) {
				assert.ok(permitidos.has(nome), `${nome}: Blob URL fora dos arquivos permitidos`);
			}
		}
	});
});
