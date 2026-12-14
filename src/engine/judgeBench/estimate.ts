// BANCO DO JUIZ — estimativa ANTES de gastar (`judge bench run --dry-run`).
//
// Estimativa, nunca fatura: o dinheiro real sai de `usage.cost` no ledger. O
// modelo é o MESMO dos comandos de decisão (entrada por token, saída grátis no
// endpoint de decisões, piso de ~300 tokens/request) + o painel LLM no pior
// caso quando `--cascade` está ligado (toda célula escala).

import {
  DECISION_REQUEST_OVERHEAD_TOKENS,
  RESERVE_TOKEN_MARGIN,
  countTextTokens,
} from '../../openrouter.js';
import { priceCall } from '../../estimate.js';
import { ROLE_MAX_TOKENS } from '../../roleLimits.js';
import { buildReferenceJudgePrompt } from '../../refJudge.js';
import { JEV_FALLBACK_PROMPT_PRICE, JEV_HIGH_FACTOR } from '../jev/estimate.js';
import type { OpenRouterModel } from '../../types.js';
import type { JudgeSpec } from '../judgeSpec/index.js';
import type { JudgeBenchCase, JudgeBenchRunSpec } from './types.js';
import { stageFromBenchCase } from './spec.js';
import { buildDecisionJudgeSpec } from '../../decisionJudge.js';

/** Saída esperada de um voto do painel (JSON + motivo); a decisão tem saída grátis. */
const PANEL_OUTPUT_TOKENS = 80;

export interface JudgeBenchModelEstimate {
  model: string;
  kind: 'decision' | 'judge';
  requests: number;
  tokensIn: number;
  usd: number;
  priceSource: 'catalog' | 'fallback' | 'unknown';
}

export interface JudgeBenchEstimate {
  cases: number;
  requests: number;
  tokensIn: number;
  usd: number;
  usdLow: number;
  usdHigh: number;
  reserveUsd: number;
  byModel: JudgeBenchModelEstimate[];
  unknownPriceModelIds: string[];
  notes: string[];
}

function priceOf(model: OpenRouterModel | undefined, promptTokens: number, completionTokens: number): number | null {
  if (!model) return null;
  return priceCall(model, promptTokens, completionTokens);
}

/**
 * Estimativa da run do banco para o split selecionado. `cases` já é o
 * subconjunto do split; `identity` traz o modelo, a decomposição e a cascata.
 */
export function estimateJudgeBench(params: {
  cases: readonly JudgeBenchCase[];
  identity: JudgeBenchRunSpec;
  decisionCatalog?: readonly OpenRouterModel[];
  chatCatalog?: readonly OpenRouterModel[];
  /**
   * J5/J7 (aditivo): definição versionada do juiz cujo custo se estima
   * (`builtin@1` ou objeto `judge-spec@1`). Ausente = `builtin@1`, como antes.
   */
  judgeSpec?: JudgeSpec | string;
}): JudgeBenchEstimate {
  const { cases, identity } = params;
  const decisionById = new Map((params.decisionCatalog ?? []).map((m) => [m.id, m]));
  const chatById = new Map((params.chatCatalog ?? []).map((m) => [m.id, m]));
  const notes: string[] = [];
  const byModel: JudgeBenchModelEstimate[] = [];
  const unknownPriceModelIds: string[] = [];
  let requests = 0;
  let tokensIn = 0;
  let decisionUsd = 0;
  let decisionReserve = 0;
  let llmUsd = 0;
  let llmReserve = 0;

  // Decisão: uma chamada por caso (o mesmo body de `judgeOneDecision`).
  const decModel = decisionById.get(identity.decisionModelId);
  const decPrice = decModel?.pricing?.prompt;
  const decUnit = typeof decPrice === 'number' && Number.isFinite(decPrice) && decPrice >= 0 ? decPrice : JEV_FALLBACK_PROMPT_PRICE;
  const decSource: JudgeBenchModelEstimate['priceSource'] =
    typeof decPrice === 'number' && Number.isFinite(decPrice) && decPrice >= 0 ? 'catalog' : 'fallback';
  let decTokens = 0;
  for (const c of cases) {
    const parsed = stageFromBenchCase(c);
    if (!parsed.ok) continue;
    const parts = buildDecisionJudgeSpec({
      stage: parsed.stage,
      reference: parsed.stage.reference,
      candidate: parsed.candidate,
      decisionJudge: {
        decisionModelId: identity.decisionModelId,
        rubricQuestions: identity.rubricQuestions,
        ...(params.judgeSpec !== undefined ? { spec: params.judgeSpec } : {}),
      },
    });
    decTokens += countTextTokens(JSON.stringify({ state: parts.state, questions: parts.questions })) + DECISION_REQUEST_OVERHEAD_TOKENS;
  }
  decisionUsd = decTokens * decUnit;
  decisionReserve = Math.ceil(decTokens * RESERVE_TOKEN_MARGIN) * decUnit;
  requests += cases.length;
  tokensIn += decTokens;
  byModel.push({
    model: identity.decisionModelId,
    kind: 'decision',
    requests: cases.length,
    tokensIn: decTokens,
    usd: decisionUsd,
    priceSource: decSource,
  });
  if (decSource === 'fallback') {
    notes.push(
      `preço de decisão fora do catálogo: estimativa com US$ ${(JEV_FALLBACK_PROMPT_PRICE * 1e6).toFixed(3)}/Mtok (o custo real vem de usage.cost).`,
    );
  }

  // Painel LLM (só com --cascade e ao menos um --judge): pior caso = toda célula escala.
  const panel = identity.cascade ? identity.judgeModelIds : [];
  if (panel.length > 0 && cases.length > 0) {
    for (const id of panel) {
      const m = chatById.get(id);
      let tokens = 0;
      for (const c of cases) {
        const parsed = stageFromBenchCase(c);
        if (!parsed.ok) continue;
        const prompt = buildReferenceJudgePrompt(parsed.stage, parsed.stage.reference?.trim() ?? '', parsed.candidate);
        tokens += countTextTokens(`${prompt.system}\n${prompt.user}`);
      }
      const unitCentral = priceOf(m, tokens, PANEL_OUTPUT_TOKENS * cases.length);
      const unitReserve = priceOf(m, Math.ceil(tokens * RESERVE_TOKEN_MARGIN), ROLE_MAX_TOKENS.judge * cases.length);
      const usd = unitCentral ?? 0;
      const reserve = unitReserve ?? 0;
      llmUsd += usd;
      llmReserve += reserve;
      requests += cases.length;
      tokensIn += tokens;
      const source: JudgeBenchModelEstimate['priceSource'] = unitCentral === null ? 'unknown' : 'catalog';
      if (source === 'unknown' && !unknownPriceModelIds.includes(id)) unknownPriceModelIds.push(id);
      byModel.push({ model: id, kind: 'judge', requests: cases.length, tokensIn: tokens, usd, priceSource: source });
    }
    notes.push('cascata estimada no PIOR CASO (todas as células escalam para o painel); na execução só as bandas hitl/abstain/failed chamam o painel.');
  }

  if (unknownPriceModelIds.length > 0) {
    notes.push(
      `LLM do painel sem preço no catálogo (${unknownPriceModelIds.join(', ')}): a parte dele sai 0 e a faixa é limite INFERIOR — defina um teto.`,
    );
  }
  if (identity.cascade && panel.length === 0) {
    notes.push('--cascade sem --judge: células fora de auto ficam com o veredito declarado (nenhum painel é chamado).');
  }

  const usd = decisionUsd + llmUsd;
  return {
    cases: cases.length,
    requests,
    tokensIn,
    usd,
    usdLow: usd * 0.8,
    usdHigh: decisionUsd * JEV_HIGH_FACTOR + llmUsd * 2,
    reserveUsd: decisionReserve + llmReserve,
    byModel,
    unknownPriceModelIds,
    notes,
  };
}
