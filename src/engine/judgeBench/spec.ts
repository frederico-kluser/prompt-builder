// BANCO DO JUIZ — a definição do juiz que o banco mede.
//
// Fonte única do contrato: `src/decisionJudge.ts`. Aqui só se traduz:
//   - o ESTADO de um caso (as cinco chaves que `buildDecisionJudgeSpec` monta);
//   - o `verdict.config.json` (`jev-config@1` só com a pergunta `verdict`),
//     derivado DIRETAMENTE de `buildDecisionJudgeSpec` — a pergunta do config
//     fica idêntica à que o juiz real envia;
//   - a identidade da spec (modelo + bandas + decomposição + cascata/painel)
//     usada no `looks.jsonl` do holdout.

import {
  DECISION_JUDGE_BANDS_DEFAULT,
  DECISION_JUDGE_MODEL_DEFAULT,
  VERDICT_QID,
  buildDecisionJudgeSpec,
  decisionJudgeContractText,
} from '../../decisionJudge.js';
import { contentHash } from '../hash.js';
import type { ExpectedSpec } from '../groundTruth.js';
import { resolveJudgeSpecRef, type JudgeSpec } from '../judgeSpec/index.js';
import type { DecisionJudgeConfig, StageSpec } from '../../types.js';
import {
  JUDGE_BENCH_VERDICTS,
  type JudgeBenchCase,
  type JudgeBenchRunSpec,
  type JudgeBenchState,
  type JudgeBenchVerdict,
} from './types.js';

export const VERDICT_CONFIG_FORMAT = 'jev-config@1';

/** Chaves do estado do juiz, na ordem em que `buildDecisionJudgeSpec` as monta. */
export interface ScenarioState {
  tarefa: string;
  contexto: string;
  rubrica?: string;
  referencia?: string;
}

/**
 * Texto de referência para a camada `objective`: o RÓTULO ESPERADO da etapa
 * (o `expected` do gabarito determinístico). Lista = alternativas separadas
 * por ` | `; objeto = JSON canônico.
 */
export function expectedReferenceText(expected: ExpectedSpec): string {
  if (typeof expected === 'string') return expected.trim();
  if (Array.isArray(expected)) return expected.map((e) => String(e)).join(' | ').trim();
  try {
    return JSON.stringify(expected);
  } catch {
    return String(expected);
  }
}

/** Estado do cenário (sem a resposta): os campos que definem o cenário. */
export function scenarioStateOf(input: {
  question: string;
  context: string;
  rubric?: string;
  reference?: string;
}): ScenarioState {
  const rubric = input.rubric?.trim() || undefined;
  const reference = input.reference?.trim() || undefined;
  return {
    tarefa: input.question,
    contexto: input.context,
    ...(rubric ? { rubrica: rubric } : {}),
    ...(reference ? { referencia: reference } : {}),
  };
}

/** Estado completo do caso — a mesma forma que `buildDecisionJudgeSpec` monta. */
export function benchStateOf(scenario: ScenarioState, candidate: string): JudgeBenchState {
  return { ...scenario, resposta_candidato: candidate };
}

export function normalizeBenchVerdict(raw: unknown): JudgeBenchVerdict | null {
  if (typeof raw !== 'string') return null;
  const t = raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '');
  if (t === 'resolve') return 'resolve';
  if (t === 'parcial') return 'parcial';
  if (t === 'nao' || t === 'no') return 'nao';
  return null;
}

export function isBenchVerdict(v: unknown): v is JudgeBenchVerdict {
  return typeof v === 'string' && (JUDGE_BENCH_VERDICTS as readonly string[]).includes(v);
}

export type StageFromState =
  | { ok: true; stage: StageSpec; candidate: string }
  | { ok: false; message: string };

/**
 * Reconstrói a `StageSpec` que o juiz real receberia a partir do estado do
 * caso. Sem `expected` de propósito: o banco mede o JUIZ, não o ground-truth.
 */
export function stageFromBenchState(state: unknown): StageFromState {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return { ok: false, message: 'state deve ser um objeto { tarefa, contexto, resposta_candidato, … }.' };
  }
  const s = state as Record<string, unknown>;
  if (typeof s.tarefa !== 'string') return { ok: false, message: 'state.tarefa ausente ou não é texto.' };
  if (typeof s.resposta_candidato !== 'string' || s.resposta_candidato.trim() === '') {
    return { ok: false, message: 'state.resposta_candidato ausente ou vazio.' };
  }
  if (s.contexto !== undefined && typeof s.contexto !== 'string') {
    return { ok: false, message: 'state.contexto deve ser texto.' };
  }
  if (s.rubrica !== undefined && typeof s.rubrica !== 'string') {
    return { ok: false, message: 'state.rubrica deve ser texto.' };
  }
  if (s.referencia !== undefined && typeof s.referencia !== 'string') {
    return { ok: false, message: 'state.referencia deve ser texto.' };
  }
  const rubric = typeof s.rubrica === 'string' && s.rubrica.trim() ? s.rubrica.trim() : undefined;
  const reference = typeof s.referencia === 'string' && s.referencia.trim() ? s.referencia.trim() : undefined;
  const stage: StageSpec = {
    question: s.tarefa,
    productContext: typeof s.contexto === 'string' ? s.contexto : '',
    maxTokens: 0,
    ...(rubric ? { rubric } : {}),
    ...(reference ? { reference } : {}),
  };
  return { ok: true, stage, candidate: s.resposta_candidato };
}

export function stageFromBenchCase(c: JudgeBenchCase): StageFromState {
  return stageFromBenchState(c.state);
}

/**
 * `verdict.config.json`: `jev-config@1` com SÓ a pergunta `verdict`, derivado
 * de `buildDecisionJudgeSpec` (a pergunta sai byte a byte igual à do juiz).
 * O `stateView` cobre os cinco campos — os ausentes simplesmente não são
 * projetados — para o config funcionar também com casos que têm rubrica.
 */
export function verdictConfigFor(opts: { allowPii?: boolean } = {}): Record<string, unknown> {
  const base = buildDecisionJudgeSpec({
    stage: { question: '', productContext: '', maxTokens: 0 },
    candidate: 'x',
  });
  const wireQuestion = base.questions[VERDICT_QID];
  const questions = JSON.parse(JSON.stringify({ [VERDICT_QID]: wireQuestion })) as Record<string, unknown>;
  const policy = JSON.parse(JSON.stringify(base.spec.policy ?? { questions: {} })) as Record<string, unknown>;
  return {
    format: VERDICT_CONFIG_FORMAT,
    mode: 'eval',
    theme: 'Banco do juiz',
    spec: {
      label: base.spec.label,
      questions,
      stateView: {
        fields: [
          { from: 'tarefa', as: 'tarefa' },
          { from: 'contexto', as: 'contexto' },
          { from: 'rubrica', as: 'rubrica' },
          { from: 'referencia', as: 'referencia' },
          { from: 'resposta_candidato', as: 'resposta_candidato', untrusted: true },
        ],
      },
      policy,
    },
    cases: { path: 'cases.jsonl' },
    models: { decision: [DECISION_JUDGE_MODEL_DEFAULT] },
    split: { holdoutRatio: 0, calibrationRatio: 0, seed: 1 },
    ...(opts.allowPii ? { allowPii: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Identidade da spec (modelo + bandas + decomposição + cascata/painel)
// ---------------------------------------------------------------------------

export interface JudgeSpecIdentityInput {
  decisionModelId?: string;
  autoBand?: number;
  hitlBand?: number;
  rubricQuestions?: boolean;
  cascade?: boolean;
  judgeModelIds?: readonly string[];
  /**
   * J5/J7 (aditivo): definição versionada do juiz (`builtin@1` ou objeto
   * `judge-spec@1`). Ausente = comportamento de `main` (identidade sem spec).
   */
  spec?: JudgeSpec | string;
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function uniqueModels(ids: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of ids ?? []) {
    const id = raw.trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * A identidade que decide "mesma spec" no holdout: contrato do juiz (escala +
 * modelo + bandas + decomposição da rubrica) + cascata/painel. `contractText`
 * é o mesmo texto pinado no record; o hash muda com motor e modelo.
 */
export function judgeSpecIdentity(input: JudgeSpecIdentityInput = {}): JudgeBenchRunSpec {
  const decisionModelId = (input.decisionModelId ?? DECISION_JUDGE_MODEL_DEFAULT).trim() || DECISION_JUDGE_MODEL_DEFAULT;
  const autoBand = clamp01(input.autoBand ?? DECISION_JUDGE_BANDS_DEFAULT.auto);
  const hitlBand = clamp01(input.hitlBand ?? DECISION_JUDGE_BANDS_DEFAULT.hitl);
  const rubricQuestions = input.rubricQuestions !== false;
  const cascade = input.cascade === true;
  const judgeModelIds = cascade ? uniqueModels(input.judgeModelIds) : [];
  const decisionJudge: DecisionJudgeConfig = {
    decisionModelId,
    autoBand,
    hitlBand,
    rubricQuestions,
    ...(input.spec !== undefined ? { spec: input.spec } : {}),
  };
  const contractText = decisionJudgeContractText(decisionJudge);
  const contractHash = contentHash(contractText);
  // J5/J7: a identidade da definição (id+hash) entra no `specHash` (o hash do
  // contrato também muda com ela, porque o texto pina id/hash da spec não
  // embutida). Sem `spec`, nada muda: é o hash de `main`.
  const resolvedSpec = input.spec !== undefined ? resolveJudgeSpecRef(input.spec) : null;
  if (resolvedSpec && !resolvedSpec.ok) {
    throw new Error(`Definição do juiz inválida para a identidade do banco: ${resolvedSpec.error}`);
  }
  const specIdentity = resolvedSpec?.ok ? resolvedSpec.resolved : null;
  const specHash = contentHash({
    contractHash,
    cascade,
    judgeModelIds,
    ...(specIdentity && !specIdentity.embedded
      ? { judgeSpecId: specIdentity.identity.id, judgeSpecHash: specIdentity.identity.hash }
      : {}),
  });
  return {
    decisionModelId,
    autoBand,
    hitlBand,
    rubricQuestions,
    cascade,
    judgeModelIds,
    contractText,
    contractHash,
    specHash,
    ...(specIdentity && !specIdentity.embedded
      ? { judgeSpecId: specIdentity.identity.id, judgeSpecHash: specIdentity.identity.hash }
      : {}),
  };
}

export function decisionJudgeConfigOf(identity: JudgeBenchRunSpec): DecisionJudgeConfig {
  return {
    decisionModelId: identity.decisionModelId,
    autoBand: identity.autoBand,
    hitlBand: identity.hitlBand,
    rubricQuestions: identity.rubricQuestions,
  };
}

/** Visão de COMPLIANCE (LGPD + PII) da run do banco — o que o pré-voo varre. */
export function judgeBenchComplianceView(
  cases: readonly JudgeBenchCase[],
  opts: { decisionModelId: string; judgeModelIds?: readonly string[]; allowPii?: boolean },
): Record<string, unknown> {
  const models = [opts.decisionModelId, ...(opts.judgeModelIds ?? [])].map((m) => m.trim()).filter(Boolean);
  return {
    competitorModelIds: [...new Set(models)],
    ...(opts.allowPii ? { allowPii: true } : {}),
    theme: 'Banco do juiz',
    casos: cases.map((c) => ({ id: c.id, estado: c.state })),
  };
}
