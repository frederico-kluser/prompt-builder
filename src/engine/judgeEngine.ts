// Motor de julgamento dos modos de benchmark (compare/variation/training):
// nomes e recusas numa FONTE ÚNICA — CLI, MCP, API HTTP e SPA (o configFile
// espelhado importa daqui) usam as mesmas constantes.
//
// O JEV (TypeSafe) saiu do produto: o juiz default é um modelo de decisão
// (`liquid/d1.3-ultra`, ver `src/decisionJudge.ts`). Os nomes antigos (`jev`,
// `jevJudge`, `judging.jev`, `--jev-judge-model`, o comando `jev`) falham alto,
// com o que fazer — nunca são aceitos nem descartados em silêncio.

/**
 * Modelo de decisão DEFAULT do produto — o juiz de decisão dos modos de
 * benchmark e o `models.decision` do modo de decisões. Snapshot FIXADO (nunca
 * um alias `~…-latest`: limiares calibrados precisam de snapshot estável).
 */
export const DECISION_MODEL_DEFAULT = 'liquid/d1.3-ultra';

/** Azure e Turing avaliam cada resposta com uma única decisão, sem painel de chat. */
export function decisionOnly(config: { azure?: boolean; decisionJudge?: { turing?: unknown } }): boolean {
  return config.azure === true || config.decisionJudge?.turing !== undefined;
}

/** Motores aceitos. `decision` (DEFAULT) = modelo de decisão + cascata ao painel; `llm` = painel puro. */
export const JUDGE_ENGINES = ['decision', 'llm'] as const;

/** Recusa do valor removido `jev` (texto sem o prefixo "Erro:", que o renderizador põe). */
export const JEV_ENGINE_REMOVED_MESSAGE =
  'o motor de juiz "jev" foi removido (o JEV saiu do produto) — Solução: use "decision" ' +
  '(modelo de decisão; default liquid/d1.3-ultra) ou "llm" (painel de juízes LLM).';

/** Mensagem de valor inválido do motor: o `jev` removido ganha a solução; o resto, a lista. */
export function judgeEngineValueMessage(input: unknown): string {
  return input === 'jev' ? JEV_ENGINE_REMOVED_MESSAGE : "deve ser 'decision' ou 'llm'";
}
