/**
 * Seção "Tutor Kumon-Feynman" do cartão da nota no Cockpit (motor `srpg_motor: "v2"`): status persistido da
 * sessão (fase, pílulas Mecânica/Conceito, Domínio e Bloco), CTA para abrir o Tutor e atalho para o Gate do Módulo.
 * Só lê o estado do controller; toda mutação acontece dentro dos modais do Tutor.
 */

import type { ContextoUI } from "./contexto";
import type { FaseSessao, KumonFeynmanSaveState, StatusValidacao } from "./types";
import { criarBotao, criarPilula } from "./ui-comum";

const ROTULO_FASE: Readonly<Record<FaseSessao, string>> = {
	DIAGNOSTICO: "Diagnóstico",
	PONTE_INTUITIVA: "Ponte Intuitiva",
	N1: "Nível N1",
	N2: "Nível N2",
	N3: "Nível N3",
	FEYNMAN: "Fechamento Feynman",
	AGUARDANDO_RETESTE: "Aguardando recuperação",
	CONCLUIDO: "Bloco concluído",
};

function variante(status: StatusValidacao): "ok" | "aviso" | "neutra" {
	return status === "OK" ? "ok" : status === "Reteste" ? "aviso" : "neutra";
}

function rotuloCta(estado: KumonFeynmanSaveState | null): string {
	if (!estado) return "Estudar com o Tutor";
	if (estado.faseAtual === "AGUARDANDO_RETESTE") return "Abrir Recuperação Direcionada";
	if (estado.faseAtual === "CONCLUIDO") return "Ver bloco / iniciar novo bloco";
	return "Continuar no Tutor";
}

/** Pinta a seção do Tutor no cartão da nota ativa. `ocupado` desabilita o CTA durante outra operação da view. */
export function pintarSecaoTutor(card: HTMLElement, ctx: ContextoUI, notaPath: string, ocupado: boolean): void {
	card.createEl("h4", { cls: "srpg-subtitulo", text: "Tutor Kumon-Feynman" });
	const estado = ctx.kf.estado(notaPath);
	if (estado) {
		const linha = card.createDiv({ cls: "srpg-linha srpg-linha--quebra" });
		linha.createSpan({ cls: "srpg-chip srpg-chip--pequeno", text: `Bloco ${estado.blocoNumero} · ${ROTULO_FASE[estado.faseAtual]}` });
		const pilulas = card.createDiv({ cls: "srpg-linha srpg-linha--quebra" });
		criarPilula(pilulas, "Mecânica", estado.mecanica, variante(estado.mecanica));
		criarPilula(pilulas, "Conceito", estado.conceito, variante(estado.conceito));
		criarPilula(pilulas, "Domínio", `${estado.dominioAtual}/5`, "neutra");
		const erros = ctx.kf.errosTecnicos(`SESSION:${estado.sessionId}`).filter((e) => e.bloqueado).length;
		if (erros > 0) card.createDiv({ cls: "srpg-aviso srpg-aviso--leve", text: `⚠ ${erros} tarefa(s) do Tutor aguardando "Tentar novamente".` });
	} else {
		card.createEl("p", {
			cls: "srpg-dica",
			text: "Diagnóstico → Ponte Intuitiva → N1 → N2 → N3 → Feynman. Sem cronômetro: o progresso fica salvo a cada resposta.",
		});
	}

	const temIA = ctx.ia.temProvedorUtilizavel();
	if (!temIA) {
		card.createEl("p", { cls: "srpg-dica", text: "O Tutor precisa de uma IA ativa para gerar e avaliar as etapas." });
		criarBotao(card, "Configurar IA", () => ctx.abrirConfiguracoes(), { classe: "srpg-btn--bloco" });
	}
	if (temIA || estado) {
		criarBotao(card, rotuloCta(estado), () => ctx.abrirTutor(notaPath), {
			variante: "cta",
			classe: "srpg-btn--bloco",
			desabilitado: ocupado || ctx.engine.bloqueado,
		});
	}

	const modulo = estado ? ctx.kf.modulo(estado.materiaModulo) : null;
	if (estado && modulo && (modulo.faseGate === "MODULO_CACA_ERRO" || modulo.faseGate === "MODULO_SIMULADO")) {
		const materiaModulo = estado.materiaModulo;
		card.createDiv({ cls: "srpg-aviso srpg-aviso--leve", text: "Gate do Módulo liberado: caça-erro + simulado de 5 questões." });
		criarBotao(card, "Fazer o Gate do Módulo", () => ctx.abrirGate(materiaModulo), { classe: "srpg-btn--bloco", desabilitado: ctx.engine.bloqueado });
	}
}
