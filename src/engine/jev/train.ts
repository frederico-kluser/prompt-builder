// Modo JEV — EVOLUÇÃO da definição (`trainJev`, §11). Laço próprio (não o
// `trainer.ts`, que dirige juiz/gabarito/duelos): a avaliação é barata e tem
// régua determinística, então cada ciclo avalia o TREINO INTEIRO, sem
// minibatch e sem juiz. Só COMPÕE peças puras que já existem:
// `bestOfKTest`/`resolveMinGain`/`winnersCurseInflation` (gate),
// `pairedSignificance` (holdout) e `shouldStopForPatience`.
//
// Honestidade estatística (crítica A2):
//   - vetores por caso na escala 0–1 (1 − Brier calibrado), já agregados nas
//     reps e ALINHADOS por caseId antes do teste posicional;
//   - T ajustado POR VARIANTE no `calib` (ganha a definição, não a variante
//     que só está mais bem calibrada — a política corrige calibração em código);
//   - casos copiados como EXEMPLO para uma rubrica saem dos pares do gate
//     daquela iteração (senão a variante vence por eco);
//   - holdout intocado até o fim; dossiê e exemplos só do `train`.

import { BudgetLedger, isBudgetSignal, isControlSignal } from '../../budget.js';
import { makeCallEstimator } from '../../estimate.js';
import { getGateway, isFatalGatewayError, type OpenRouterGateway } from '../../openrouter.js';
import { deltaDetectavelPp, nParaDeltaPp, pairedSignificance } from '../../stats.js';
import { contentHash } from '../hash.js';
import { GATE_ALPHA, GATE_SEED, bestOfKTest, resolveMinGain, winnersCurseInflation } from '../bestOfK.js';
import { assessStopFutility, planLooks, type LookStop } from '../training/sequentialPolicy.js';
import { shouldStopForPatience } from '../trainingPolicy.js';
import { MIN_HOLDOUT_SCENARIOS, holdoutStrength } from '../../holdout.js';
import type { CostRole, OpenRouterModel } from '../../types.js';
import type {
  JevCase,
  JevContestant,
  JevEvent,
  JevHoldout,
  JevIterationCandidate,
  JevIterationRecord,
  JevLintIssue,
  JevLookRecord,
  JevLooks,
  JevOwner,
  JevQuestionPolicy,
  JevRunRecord,
  JevSessionRecord,
  JevSpec,
  ResolvedJevConfig,
} from './types.js';
import { expectedList, hasGold } from './wire.js';
import { isRunnable, MIN_TRAIN_LABELED } from './lint.js';
import { jevComplianceView, shortModel, snapshotOf, usesNewTrainOperators, withSpecId } from './config.js';
import { applyTemperature, type Dist } from './dist.js';
import { aggregateReps, cellIndex, policyFor, scoreDist, scoreRun } from './scoring.js';
import { fitQuestionPolicy, fitTemperature, type FitPoint } from './calibration.js';
import { JevConfigError, lintResolved, runJev, type JevRunDeps } from './runner.js';
import { buildJevDossier } from './dossier.js';
import { pickOperators, operatorPickKey } from './techniques.js';
import {
  addExamples,
  proposeQuestionVariant,
  withConfusedPairCases,
  withQuestion,
  type JevProposerDossier,
} from './rewriter.js';
import { checkVariantContract } from './contract.js';
import { addExamplesToQuestion, applyQuestionTransform, isJevTransformError, renameKeyQuestion, translateQuestion } from './transforms.js';
import { JEV_SIGMA_PRIOR } from './estimate.js';

export interface JevTrainDeps {
  apiKey: string;
  sessionId?: string;
  signal?: AbortSignal;
  parentLedger?: BudgetLedger;
  gateway?: OpenRouterGateway;
  compliance?: JevRunDeps['compliance'];
  emit?: (e: JevEvent) => void;
  saveRun?: (rec: JevRunRecord) => Promise<void>;
  saveSession?: (s: JevSessionRecord) => Promise<void>;
  client: 'node' | 'browser';
  log?: (msg: string) => void;
  now?: () => number;
  owner?: JevOwner;
  strict?: boolean;
}

function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `jevs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

interface CaseScore {
  /** 1 − Brier (com T), média das perguntas. */
  score: number | null;
  acc: number | null;
}

/** Pontos de ajuste de T por pergunta (casos de calibração). */
function fitPoints(run: JevRunRecord, spec: JevSpec, ctId: string, qid: string, cases: readonly JevCase[]): FitPoint[] {
  const q = spec.questions.find((x) => x.id === qid);
  if (!q) return [];
  const idx = cellIndex(run.cells);
  const out: FitPoint[] = [];
  for (const c of cases) {
    const gold = expectedList(c.expected[qid]);
    if (!gold.length) continue;
    const oc = aggregateReps(q, idx.get(`${c.id}\u0000${ctId}`) ?? []);
    if (!oc.dist) continue;
    const it = scoreDist(q, c.id, oc.dist, c.expected[qid], policyFor(spec, q, run.config.bands), {
      tolerance: run.config.scoreTolerance,
      invalid: oc.invalid,
    });
    out.push({ dist: oc.dist, expected: gold, correct: it.correct, ...(oc.invalid ? { invalid: true } : {}) });
  }
  return out;
}

/** Score por caso (0–1) de um competidor numa run, com T por pergunta. */
function caseScores(
  run: JevRunRecord,
  spec: JevSpec,
  ctId: string,
  cases: readonly JevCase[],
  qids: readonly string[],
  temps: Record<string, number>,
): Map<string, CaseScore> {
  const idx = cellIndex(run.cells);
  const out = new Map<string, CaseScore>();
  for (const c of cases) {
    const reps = idx.get(`${c.id}\u0000${ctId}`) ?? [];
    const briers: number[] = [];
    const accs: number[] = [];
    for (const qid of qids) {
      const q = spec.questions.find((x) => x.id === qid);
      if (!q || !hasGold(c, qid)) continue;
      const oc = aggregateReps(q, reps);
      if (!oc.dist) continue;
      const pol = policyFor(spec, q, run.config.bands);
      const raw = scoreDist(q, c.id, oc.dist, c.expected[qid], pol, { tolerance: run.config.scoreTolerance, invalid: oc.invalid });
      const d: Dist = applyTemperature(oc.dist, temps[qid]);
      const cal = scoreDist(q, c.id, d, c.expected[qid], pol, { tolerance: run.config.scoreTolerance, invalid: oc.invalid });
      // Inválida já sai no pior caso (Brier 1 → 0) de `scoreDist`: a MESMA
      // regra do placar e do teste pareado da comparação (`perCaseScores`).
      if (cal.brier !== null) briers.push(1 - cal.brier);
      accs.push(raw.correct ? 1 : 0);
    }
    out.set(c.id, { score: briers.length ? mean(briers) : null, acc: accs.length ? mean(accs) : null });
  }
  return out;
}

/** Tokens de entrada médios por request de um competidor (custo de USAR a definição). */
function meanTokensIn(run: JevRunRecord, ctId: string): number | null {
  const cs = run.cells.filter((c) => c.contestantId === ctId && typeof c.tokensIn === 'number' && c.status !== 'skipped');
  return cs.length ? mean(cs.map((c) => c.tokensIn as number)) : null;
}

/** Junta runs de blocos (gate sequencial) numa visão única para dossiê/política. */
function mergeRuns(runs: readonly JevRunRecord[]): JevRunRecord {
  const first = runs[0]!;
  const resolvedModels: Record<string, string[]> = {};
  for (const r of runs) {
    for (const [model, list] of Object.entries(r.resolvedModels ?? {})) {
      const atual = resolvedModels[model] ?? [];
      for (const v of list) if (!atual.includes(v)) atual.push(v);
      resolvedModels[model] = atual;
    }
  }
  return {
    ...first,
    id: runs.map((r) => r.id).join('+'),
    cases: runs.flatMap((r) => r.cases),
    cells: runs.flatMap((r) => r.cells),
    incompleteCaseIds: [...new Set(runs.flatMap((r) => r.incompleteCaseIds))],
    resolvedModels,
  };
}

/**
 * Id da variante. `specIdOf` usa `canonicalJson` (chaves ordenadas), então
 * `option_order` — que só troca a ORDEM das opções — colidiria com o id da
 * campeã e o runner acabaria usando a spec errada. Quando a ORDEM de um
 * `choice` muda em relação à campeã, o id inclui a ordem das chaves (array no
 * hash, que o `canonicalJson` preserva). Sem mudança de ordem, o id é o de
 * sempre — config antigo continua com os MESMOS ids.
 */
function variantWithId(parent: JevSpec, child: JevSpec): JevSpec {
  const base = withSpecId(child);
  const ordemMudou = parent.questions.some((p) => {
    if (p.type !== 'choice') return false;
    const c = base.questions.find((x) => x.id === p.id);
    if (!c || c.type !== 'choice') return false;
    const pk = Object.keys(p.criteria);
    const ck = Object.keys(c.criteria);
    // Só é rotação se o CONJUNTO de opções é o mesmo (renomear/adicionar/remover
    // chave já muda o hash canônico e não pode ganhar um id diferente do antigo).
    const mesmoConjunto = pk.length === ck.length && pk.every((k) => ck.includes(k));
    return mesmoConjunto && pk.join('\u0000') !== ck.join('\u0000');
  });
  if (!ordemMudou) return base;
  const comOrdem = base.questions.map((q) => (q.type === 'choice' ? { ...q, __criteriaOrder: Object.keys(q.criteria) } : q));
  const id = contentHash({ questions: comOrdem, stateView: base.stateView ?? null }).slice(0, 'sha256:'.length + 16);
  return { ...base, id };
}

function fitPointsAcrossRuns(
  runs: readonly JevRunRecord[],
  spec: JevSpec,
  ctId: string,
  qid: string,
  cases: readonly JevCase[],
): FitPoint[] {
  const out: FitPoint[] = [];
  for (const run of runs) out.push(...fitPoints(run, spec, ctId, qid, cases));
  return out;
}

function caseScoresAcrossRuns(
  runs: readonly JevRunRecord[],
  spec: JevSpec,
  ctId: string,
  cases: readonly JevCase[],
  qids: readonly string[],
  temps: Record<string, number>,
): Map<string, CaseScore> {
  const out = new Map<string, CaseScore>();
  const queried = new Set(cases.map((c) => c.id));
  for (const run of runs) {
    const subset = run.cases.filter((c) => queried.has(c.id));
    if (subset.length === 0) continue;
    for (const [id, s] of caseScores(run, spec, ctId, subset, qids, temps)) out.set(id, s);
  }
  return out;
}

function meanTokensInRuns(runs: readonly JevRunRecord[], ctId: string): number | null {
  const cs = runs.flatMap((r) => r.cells).filter((c) => c.contestantId === ctId && typeof c.tokensIn === 'number' && c.status !== 'skipped');
  return cs.length ? mean(cs.map((c) => c.tokensIn as number)) : null;
}

// ---------------------------------------------------------------------------
// J10 — gate sequencial com o CASO como unidade (sobre as primitivas da E2)
// ---------------------------------------------------------------------------

export interface JevLookEvaluationInput {
  /** Valor da métrica (0–1) por caso revelado, alinhado por posição; null = sem nota. */
  control: readonly (number | null)[];
  candidates: readonly (readonly (number | null)[])[];
  /** Acurácia (0–1) por caso revelado; ausente = usa a própria métrica. */
  controlAcc?: readonly (number | null)[];
  candidateAcc?: readonly (readonly (number | null)[])[];
  stop: LookStop;
  isFinal: boolean;
  /** Ganho mínimo em p.p. (`train.minGainPp`). */
  minGainPp: number;
  /** Queda máxima de acurácia tolerada em p.p. (`train.maxAccuracyDropPp`). */
  maxAccuracyDropPp: number;
  /** Falhas não estatísticas que retêm a promoção (snapshot mudou, run parada). */
  guardFailures?: readonly string[];
  /** Guarda extra do melhor candidato (ex.: custo por request). */
  bestGuards?: (bestIndex: number) => readonly string[];
  /** Teto do B do Monte Carlo (laboratório); default = `stop.mcB`. */
  mcB?: number;
  /** Semente do Monte Carlo; default `GATE_SEED + stop.index`. */
  seed?: number;
}

export interface JevLookEvaluation {
  action: 'promote' | 'continue' | 'stop';
  tested: boolean;
  futility: boolean;
  futilityOnly: boolean;
  inconclusive: boolean;
  bestIndex: number;
  pAdjusted: number | null;
  pRaw: number[];
  pAdjustedAll: number[];
  meanDiffPp: (number | null)[];
  nEf: number[];
  accuracyDeltaPp: number | null;
  controlScorePp: number | null;
  bestScorePp: number | null;
  nPairs: number;
  minGainPp: number;
  alpha: number;
  alphaCumulative: number;
  mcB: number;
  heldBy: string[];
  futilityBestIndex?: number;
  futilityBestGainPp?: number;
}

const isStatReason = (msg: string): boolean =>
  msg.startsWith('p ajustado ') || msg.startsWith('ganho ') || msg.startsWith('pares insuficientes');

/**
 * Decide UMA parada do gate sequencial do treino de decisões (J10), com o CASO
 * como unidade. Reaproveita as primitivas da E2:
 *   - futilidade (`assessStopFutility`): se o limite superior de 95% do ganho
 *     de TODO candidato fica abaixo de `minGainPp`, encerra `no-gain` sem gastar α;
 *   - teste max-T (`bestOfKTest`) com o α_k pré-registrado da parada (`stop.alpha`)
 *     e o B dimensionado (`stop.mcB`) — a família de paradas controla o FWER;
 *   - guardas de hoje: ganho mínimo, acurácia (`maxAccuracyDropPp`), snapshot,
 *     run parada e custo (via `bestGuards`).
 *
 * Retorna `promote` quando o melhor candidato passa em tudo; `continue` quando
 * só a estatística ainda não alcançou o limiar (próxima parada acumula casos);
 * `stop` quando a iteração encerra (futilidade, guarda dura, ou parada final).
 */
export function evaluateJevSequentialLook(input: JevLookEvaluationInput): JevLookEvaluation {
  const controlVals = input.control.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  const controlScorePp = controlVals.length ? 100 * mean(controlVals) : null;
  const guardFailures = [...(input.guardFailures ?? [])];
  const base: JevLookEvaluation = {
    action: 'stop',
    tested: false,
    futility: false,
    futilityOnly: false,
    inconclusive: false,
    bestIndex: -1,
    pAdjusted: null,
    pRaw: [],
    pAdjustedAll: [],
    meanDiffPp: [],
    nEf: [],
    accuracyDeltaPp: null,
    controlScorePp,
    bestScorePp: null,
    nPairs: input.control.length,
    minGainPp: input.minGainPp,
    alpha: input.stop.alpha,
    alphaCumulative: input.stop.alphaCumulative,
    mcB: input.stop.mcB,
    heldBy: [],
  };

  // 1) FUTILIDADE — não gasta α; nenhum candidato alcança o ganho mínimo.
  if (input.candidates.length > 0) {
    const scoresById: Record<string, readonly (number | null)[]> = { ctl: input.control };
    input.candidates.forEach((c, i) => (scoresById[`c${i}`] = c));
    const fut = assessStopFutility({
      controlId: 'ctl',
      candidateIds: input.candidates.map((_, i) => `c${i}`),
      scoresById,
      minGain: input.minGainPp,
    });
    if (fut.futile) {
      const idx = fut.bestId && /^c\d+$/.test(fut.bestId) ? Number(fut.bestId.slice(1)) : -1;
      const heldBy = [
        `futilidade: o limite superior de 95% do ganho de todo candidato fica abaixo de ${input.minGainPp} p.p. (sem gastar α)`,
        ...guardFailures,
      ];
      return {
        ...base,
        action: 'stop',
        futility: true,
        heldBy,
        ...(idx >= 0 ? { futilityBestIndex: idx } : {}),
        ...(fut.bestGainPp !== undefined ? { futilityBestGainPp: Number(fut.bestGainPp.toFixed(3)) } : {}),
      };
    }
  }

  // 2) PARADA "SÓ FUTILIDADE" — α_k inalcançável com o B máximo: não rejeita.
  if (input.stop.futilityOnly) {
    const heldBy = [...guardFailures];
    if (input.isFinal) heldBy.push('parada só futilidade: α inalcançável com o B máximo (não tenta rejeitar)');
    return {
      ...base,
      action: input.isFinal || guardFailures.length > 0 ? 'stop' : 'continue',
      futilityOnly: true,
      heldBy,
    };
  }

  // 3) TESTE max-T da parada com o α_k pré-registrado + guardas de hoje.
  const mcB = input.mcB ?? input.stop.mcB;
  const seed = input.seed ?? GATE_SEED + input.stop.index;
  const bk = bestOfKTest(input.control, input.candidates, { method: 'max-t', iterations: mcB, seed });
  let bestIndex = -1;
  bk.meanDiff.forEach((d, k) => {
    if (Number.isFinite(d) && (bestIndex < 0 || d > bk.meanDiff[bestIndex])) bestIndex = k;
  });
  const nEfBest = bestIndex >= 0 ? bk.nEfetivo[bestIndex]! : 0;
  const insufficient = bestIndex < 0 || nEfBest < 5;
  const meanDiffPp = bk.meanDiff.map((d) => (Number.isFinite(d) ? Number((d * 100).toFixed(3)) : null));
  const pAdjBest = bestIndex >= 0 ? bk.pAdjusted[bestIndex]! : null;
  const gainBestPp = bestIndex >= 0 && Number.isFinite(bk.meanDiff[bestIndex]) ? Number((bk.meanDiff[bestIndex] * 100).toFixed(3)) : null;
  const minGain = bestIndex >= 0 ? resolveMinGain(input.minGainPp, nEfBest).minGain : input.minGainPp;
  const heldBy: string[] = [];
  let accuracyDeltaPp: number | null = null;
  if (bestIndex >= 0) {
    const accC = input.controlAcc ?? input.control;
    const accV = (input.candidateAcc ?? input.candidates)[bestIndex] ?? [];
    const pares: [number, number][] = [];
    for (let i = 0; i < Math.min(accC.length, accV.length); i += 1) {
      const a = accC[i];
      const b = accV[i];
      if (typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b)) pares.push([a, b]);
    }
    accuracyDeltaPp = pares.length ? 100 * mean(pares.map(([a, b]) => b - a)) : null;
    if (insufficient) {
      heldBy.push('pares insuficientes (< 5) para o teste');
    } else {
      if (pAdjBest !== null && pAdjBest > input.stop.alpha) heldBy.push(`p ajustado ${pAdjBest.toFixed(3)} > ${input.stop.alpha.toFixed(4)}`);
      if (gainBestPp !== null && gainBestPp < minGain) heldBy.push(`ganho ${gainBestPp.toFixed(2)} p.p. < minGain ${minGain} p.p.`);
      if (accuracyDeltaPp !== null && accuracyDeltaPp < -input.maxAccuracyDropPp) heldBy.push(`acurácia caiu ${accuracyDeltaPp.toFixed(2)} p.p. (> ${input.maxAccuracyDropPp})`);
      if (input.bestGuards) {
        for (const g of input.bestGuards(bestIndex)) if (!heldBy.includes(g)) heldBy.push(g);
      }
    }
  } else {
    heldBy.push('pares insuficientes (< 5) para o teste');
  }
  for (const g of guardFailures) if (!heldBy.includes(g)) heldBy.push(g);

  const statsPass = !insufficient && heldBy.length === 0;
  const hardHeld = heldBy.filter((m) => !isStatReason(m));
  let action: JevLookEvaluation['action'];
  let inconclusive = false;
  if (statsPass) action = 'promote';
  else if (input.isFinal) {
    action = 'stop';
    inconclusive = insufficient;
  } else action = hardHeld.length > 0 ? 'stop' : 'continue';

  return {
    ...base,
    action,
    tested: true,
    inconclusive,
    bestIndex,
    pAdjusted: pAdjBest,
    pRaw: bk.pRaw,
    pAdjustedAll: bk.pAdjusted,
    meanDiffPp,
    nEf: bk.nEfetivo,
    accuracyDeltaPp: accuracyDeltaPp === null ? null : Number(accuracyDeltaPp.toFixed(3)),
    bestScorePp: bestIndex >= 0 && controlScorePp !== null ? 100 * (mean(controlVals) + bk.meanDiff[bestIndex]!) : null,
    minGainPp: minGain,
    heldBy,
  };
}

// ---------------------------------------------------------------------------
// J10 — poder do treino e ruído medido entre repetições (--dry-run)
// ---------------------------------------------------------------------------

/** Prior de σ por repetição do modo de decisões (o mesmo de `estimate.ts`). */
export const JEV_REP_SIGMA_PRIOR = JEV_SIGMA_PRIOR;

/**
 * σ por repetição a partir do `flipRate` observado entre repetições.
 *
 * Aproximação binária conservadora: para um prompt com uso de erro por
 * execução e, a probabilidade de as r execuções NÃO concordarem é
 * 1 − [(1−e)^r + e^r]. Duas execuções de prompts idênticos discordam com
 * f = 2e(1−e), que é a variância do diff pareado por execução; com r repetições
 * a média reduz σ por √r. Em `choice` de >2 classes a conta é aproximada
 * (o flipRate tende a superestimar a discordância binária — conservador).
 */
export function sigmaPerRepFromFlipRate(flipRate: number, repeats: number): number | null {
  if (!Number.isFinite(flipRate) || flipRate < 0 || repeats < 2) return null;
  const f = Math.min(1, flipRate);
  const r = Math.floor(repeats);
  let e: number;
  if (r === 2) {
    e = (1 - Math.sqrt(Math.max(0, 1 - 2 * f))) / 2;
  } else {
    const fMax = 1 - 2 * (0.5 ** r);
    if (f >= fMax) e = 0.5;
    else {
      let lo = 0;
      let hi = 0.5;
      for (let i = 0; i < 60; i += 1) {
        const mid = (lo + hi) / 2;
        const fm = 1 - ((1 - mid) ** r + mid ** r);
        if (fm < f) lo = mid;
        else hi = mid;
      }
      e = (lo + hi) / 2;
    }
  }
  return Math.sqrt(Math.max(0, 2 * e * (1 - e)));
}

export interface JevRepeatNoiseMeasurement {
  sigmaPerRep: number;
  /** `flipRate` médio ponderado por nScored das repetições medidas. */
  flipRate: number;
  /** Média ponderada das repetições das runs medidas. */
  repeats: number;
  runs: number;
  nScored: number;
}

/**
 * Mede o ruído entre repetições nas runs de decisão gravadas (J10): usa
 * `metrics[ct].flipRate` de competidores de decisão com `nScored > 0` e
 * `repeats ≥ 2`. Devolve `null` quando não há amostra suficiente.
 */
export function measureJevRepeatNoiseFromRuns(
  runs: readonly JevRunRecord[],
  opts: { modelId?: string; minScored?: number } = {},
): JevRepeatNoiseMeasurement | null {
  const minScored = Math.max(1, Math.floor(opts.minScored ?? 20));
  let peso = 0;
  let somaFlip = 0;
  let somaSigma = 0;
  let somaRep = 0;
  const runIds = new Set<string>();
  for (const run of runs) {
    const repeats = run.config?.repeats ?? 1;
    if (repeats < 2) continue;
    for (const ct of run.contestants ?? []) {
      if (ct.kind !== 'decision') continue;
      if (opts.modelId && ct.modelId !== opts.modelId) continue;
      const m = run.metrics?.[ct.id];
      if (!m || typeof m.flipRate !== 'number' || !(m.nScored > 0)) continue;
      const sigma = sigmaPerRepFromFlipRate(m.flipRate, repeats);
      if (sigma === null) continue;
      peso += m.nScored;
      somaFlip += m.flipRate * m.nScored;
      somaSigma += sigma * m.nScored;
      somaRep += repeats * m.nScored;
      runIds.add(run.id);
    }
  }
  if (peso < minScored) return null;
  return {
    sigmaPerRep: somaSigma / peso,
    flipRate: somaFlip / peso,
    repeats: somaRep / peso,
    runs: runIds.size,
    nScored: peso,
  };
}

export interface JevTrainPowerInput {
  /** Casos de SELEÇÃO disponíveis (split `train`, antes de remover exemplos). */
  nSelection: number;
  repeats: number;
  /** Menor ganho que se quer certificar (p.p.) — default: `train.minGainPp`. */
  targetDeltaPp: number;
  /** σ por repetição (pareado); ausente = prior JEV. */
  sigmaPerRep?: number;
  sigmaSource?: 'measured' | 'prior';
  sigmaSamples?: number;
  sigmaFlipRate?: number;
  sigmaRuns?: number;
  alpha?: number;
  power?: number;
  looks?: JevLooks;
}

export interface JevTrainPowerRow {
  repeats: number;
  sigmaD: number;
  detectableDeltaPp: number | null;
  nNeeded: number | null;
}

export interface JevTrainPowerAdvice {
  nSelection: number;
  repeats: number;
  targetDeltaPp: number;
  alpha: number;
  power: number;
  sigmaPerRep: number;
  sigmaSource: 'measured' | 'prior';
  sigmaSamples?: number;
  sigmaFlipRate?: number;
  sigmaRuns?: number;
  detectableDeltaPp: number | null;
  nNeeded: number | null;
  byRepeats: JevTrainPowerRow[];
  recommended: { repeats: number; n: number; detectableDeltaPp: number | null; nNeededForTarget: number | null } | null;
  notes: string[];
}

/**
 * Planejador de poder do `decisions train --dry-run` (J10): dado o nº de casos
 * de seleção, `repeats` e o ruído por repetição (medido ou prior), mostra o
 * menor ganho detectável e recomenda `repeats` + nº de casos.
 *
 * Com `train.looks` ligado, o α considerado é o da ÚLTIMA parada (as iniciais
 * têm α menor e, portanto, limiar mais exigente); sem `looks`, α = 0,05.
 */
export function planJevTrainPower(input: JevTrainPowerInput): JevTrainPowerAdvice {
  const nSelection = Math.max(0, Math.floor(input.nSelection));
  const repeats = Math.min(5, Math.max(1, Math.round(input.repeats)));
  const target = input.targetDeltaPp;
  const power = input.power ?? 0.8;
  const looksOn = input.looks !== undefined && input.looks !== 'off';
  let alpha = input.alpha;
  let looksNote: string | undefined;
  if (alpha === undefined) {
    if (looksOn) {
      const plan = planLooks(nSelection, { sampling: { looks: input.looks } });
      const ultima = plan.stops[plan.stops.length - 1];
      alpha = ultima?.alpha ?? GATE_ALPHA;
      if (plan.enabled && plan.stops.length > 1) {
        looksNote = `train.looks ligado: α da última parada = ${alpha.toFixed(4)}; as paradas iniciais têm α menor (exigem mais evidência).`;
      }
    } else alpha = GATE_ALPHA;
  }
  const sigmaPerRep = Math.max(0, input.sigmaPerRep ?? JEV_REP_SIGMA_PRIOR);
  const sigmaSource = input.sigmaSource ?? (input.sigmaPerRep !== undefined ? 'measured' : 'prior');
  const byRepeats: JevTrainPowerRow[] = [];
  for (let r = 1; r <= 5; r += 1) {
    const sigmaD = sigmaPerRep / Math.sqrt(r);
    const detectable = nSelection >= 1 ? Number(deltaDetectavelPp(nSelection, sigmaD, { alpha, power }).toFixed(2)) : null;
    const nNeeded = target > 0 ? nParaDeltaPp(target, sigmaD, { alpha, power }) : null;
    byRepeats.push({ repeats: r, sigmaD: Number(sigmaD.toFixed(4)), detectableDeltaPp: detectable, nNeeded });
  }
  const atual = byRepeats[repeats - 1]!;
  let recommended: JevTrainPowerAdvice['recommended'] = null;
  if (nSelection >= 1 && target > 0) {
    const cabe = byRepeats.find((row) => row.nNeeded !== null && row.nNeeded <= nSelection);
    if (cabe) {
      recommended = {
        repeats: cabe.repeats,
        n: nSelection,
        detectableDeltaPp: cabe.detectableDeltaPp,
        nNeededForTarget: cabe.nNeeded,
      };
    } else {
      const ultima = byRepeats[byRepeats.length - 1]!;
      const n = ultima.nNeeded ?? nSelection;
      recommended = {
        repeats: ultima.repeats,
        n,
        detectableDeltaPp: Number(deltaDetectavelPp(n, ultima.sigmaD, { alpha, power }).toFixed(2)),
        nNeededForTarget: ultima.nNeeded,
      };
    }
  }
  const notes: string[] = [];
  if (sigmaSource === 'measured') {
    notes.push(
      `ruído medido entre repetições: flipRate médio ${((input.sigmaFlipRate ?? 0) * 100).toFixed(1)}% em ${input.sigmaRuns ?? 0} run(s) (n=${input.sigmaSamples ?? 0} casos pontuados) ⇒ σ por repetição = ${sigmaPerRep.toFixed(3)}; com r repetições, σd = σ/√r.`,
    );
  } else {
    notes.push(
      `sem histórico de repetições no data-dir: σ por repetição = prior JEV ${sigmaPerRep.toFixed(2)} (rode com repeats ≥ 2 para medir o flipRate real); com r repetições, σd = σ/√r.`,
    );
  }
  if (nSelection >= 1) {
    notes.push(
      `com n=${nSelection} caso(s) de seleção e repeats=${repeats}: menor ganho detectável ≈ ${atual.detectableDeltaPp ?? '—'} p.p. (poder ${Math.round(power * 100)}%, α=${alpha.toFixed(4)} unilateral, σd=${atual.sigmaD.toFixed(3)}).`,
    );
  }
  if (looksNote) notes.push(looksNote);
  if (recommended) {
    notes.push(
      `recomendação: repeats=${recommended.repeats} e n=${recommended.n} para certificar ganho ≥ ${target} p.p.` +
        (recommended.n > nSelection ? ` (faltam ${recommended.n - nSelection} caso(s) de treino no split de seleção).` : ' (com os casos atuais).'),
    );
  } else if (nSelection < 1) {
    notes.push('sem casos de treino no split de seleção: não há o que planejar.');
  } else if (!(target > 0)) {
    notes.push('`minGainPp` = 0 não define um ganho-alvo de poder; defina `train.minGainPp` > 0 para a recomendação.');
  }
  return {
    nSelection,
    repeats,
    targetDeltaPp: target,
    alpha,
    power,
    sigmaPerRep: Number(sigmaPerRep.toFixed(4)),
    sigmaSource,
    ...(input.sigmaSamples !== undefined ? { sigmaSamples: input.sigmaSamples } : {}),
    ...(input.sigmaFlipRate !== undefined ? { sigmaFlipRate: Number(input.sigmaFlipRate.toFixed(4)) } : {}),
    ...(input.sigmaRuns !== undefined ? { sigmaRuns: input.sigmaRuns } : {}),
    detectableDeltaPp: atual.detectableDeltaPp,
    nNeeded: atual.nNeeded,
    byRepeats,
    recommended,
    notes,
  };
}

function contestantFor(spec: JevSpec, modelId: string, isControl: boolean): JevContestant {
  return {
    id: `d:${spec.label}@${modelId}`,
    label: `${shortModel(modelId)} · ${spec.label}`,
    kind: 'decision',
    modelId,
    specId: spec.id,
    probabilitySource: 'native',
    ...(isControl ? { isControl: true } : {}),
  };
}

/** Evolui a definição de decisão. Devolve a sessão (record) já gravada. */
export async function trainJev(resolved: ResolvedJevConfig, deps: JevTrainDeps): Promise<JevSessionRecord> {
  const t = resolved.train;
  if (!t) throw new JevConfigError('modo train exige o bloco `train`', []);
  const gateway = deps.gateway ?? getGateway();
  const log = deps.log ?? (() => undefined);
  const agora = (): number => (deps.now ? deps.now() : Date.now());
  const sessionId = deps.sessionId ?? newId();
  const original = resolved.specs[0];
  const decisionCt = resolved.contestants.find((c) => c.kind === 'decision');
  if (!decisionCt) throw new JevConfigError('modo train exige um modelo de decisão', []);
  const modelId = decisionCt.modelId;

  // 1) Lint da sessão inteira (modo train: degeneradas e poucos casos viram ERRO).
  const lint = lintResolved(resolved, { strict: deps.strict });
  if (!isRunnable(lint)) {
    const poucos = lint.some((i) => i.level === 'error' && (i.code === 'cases.too_few' || i.code === 'question.no_gold'));
    const erros = lint.filter((i) => i.level === 'error');
    throw new JevConfigError(
      `${poucos ? 'jev.dataset_too_small: ' : ''}${erros.slice(0, 4).map((i) => `${i.code} — ${i.message}`).join('; ')}`,
      lint,
    );
  }
  const trainCases = resolved.cases.filter((c) => c.split === 'train');
  for (const qid of t.targetQuestions) {
    const n = trainCases.filter((c) => hasGold(c, qid)).length;
    if (n < Math.ceil(MIN_TRAIN_LABELED / 2)) {
      const issue: JevLintIssue = {
        level: 'error',
        code: 'jev.dataset_too_small',
        questionId: qid,
        message: `"${qid}" tem ${n} caso(s) rotulado(s) no split de treino — pouco para o gate decidir.`,
      };
      throw new JevConfigError(`jev.dataset_too_small: ${issue.message}`, [...lint, issue]);
    }
  }

  // 2) Pré-voo LGPD/PII UMA vez (as runs aninhadas pulam).
  const comp = deps.compliance ? await deps.compliance(jevComplianceView(resolved)) : {};

  // 3) Catálogos no cache do gateway + ledger da SESSÃO (as runs são forks).
  let decisionCatalog: OpenRouterModel[] = [];
  try {
    decisionCatalog = await gateway.listDecisionModels(deps.apiKey);
  } catch (err) {
    log(`catálogo de decisões indisponível (${(err as Error).message}) — a reserva por chamada fica sem preço.`);
  }
  // Orçamento de CONTEXTO por modelo, agora com o catálogo (L5): as runs
  // aninhadas pulam o lint (`skipLint`), e sem isto um estado grande demais
  // para o modelo viraria N×400 pagos em vez de uma recusa antes de gastar.
  const lintCtx = lintResolved(resolved, { decisionCatalog, strict: deps.strict }).filter((i) => i.code.startsWith('budget.'));
  if (!isRunnable(lintCtx)) {
    throw new JevConfigError(
      `estado grande demais para o contexto do modelo: ${lintCtx
        .filter((i) => i.level === 'error')
        .map((i) => i.message)
        .join('; ')}`,
      lintCtx,
    );
  }
  const chatCatalog = gateway.peekModelsCache(deps.apiKey)?.data ?? [];
  const ledger =
    deps.parentLedger?.fork() ??
    new BudgetLedger({ budgetUsd: resolved.budgetUsd, signal: deps.signal, estimateCall: makeCallEstimator([...chatCatalog, ...decisionCatalog]) });
  ledger.setSensitiveRouting(comp.sensitiveRouting);

  const calibIsTrain = !resolved.cases.some((c) => c.split === 'calib');
  const calibCases = calibIsTrain ? trainCases : resolved.cases.filter((c) => c.split === 'calib');
  const holdoutCases = resolved.cases.filter((c) => c.split === 'holdout');
  const avaliados = (c: JevCase): boolean => c.split !== 'holdout';
  const allQids = original.questions.map((q) => q.id);

  const session: JevSessionRecord = {
    format: 'jev-session@1',
    id: sessionId,
    status: 'running',
    theme: resolved.theme,
    config: snapshotOf(resolved),
    modelId,
    originalSpec: original,
    championSpec: original,
    iterations: [],
    runIds: [],
    policy: {},
    cost: { totalUsd: 0, pendingUsd: 0, byRole: {}, byContestant: {}, byKind: { decision: 0, llm: 0, rewriter: 0 } },
    totalCostUsd: 0,
    ...(resolved.budgetUsd !== undefined ? { budgetUsd: resolved.budgetUsd } : {}),
    resolvedModels: [],
    warnings: [
      ...(calibIsTrain ? ['calibração ajustada no próprio treino (poucos casos para separar um split `calib`).'] : []),
      ...lint.filter((i) => i.level === 'warning').slice(0, 20).map((i) => `${i.code}: ${i.message}`),
    ],
    startedAt: new Date(agora()).toISOString(),
    ...(deps.owner ? { owner: deps.owner } : {}),
  };
  const salvarSessao = async (): Promise<void> => {
    const snap = ledger.snapshot();
    const byRole: Partial<Record<CostRole, number>> = {};
    for (const [role, e] of Object.entries(snap.byRole) as [CostRole, { usd: number; calls: number }][]) if (e.calls > 0) byRole[role] = e.usd;
    session.cost = {
      totalUsd: ledger.spentUsd,
      pendingUsd: ledger.pendingUsd,
      byRole,
      byContestant: session.cost.byContestant,
      byKind: { decision: byRole.competitor ?? 0, llm: 0, rewriter: byRole.rewriter ?? 0 },
      ledger: ledger.summary(),
    };
    session.totalCostUsd = ledger.spentUsd;
    if (deps.saveSession) await deps.saveSession(session);
  };
  await salvarSessao();

  const avaliar = async (
    specs: JevSpec[],
    iteration: number,
    qids: readonly string[],
    filtro: (c: JevCase) => boolean,
  ): Promise<{ run: JevRunRecord; cts: JevContestant[] }> => {
    const cts = specs.map((s, i) => contestantFor(s, modelId, i === 0));
    const sub: ResolvedJevConfig = { ...resolved, mode: 'compare', specs, contestants: cts, repeats: t.repeats, fit: false };
    const run = await runJev(sub, {
      apiKey: deps.apiKey,
      gateway,
      parentLedger: ledger,
      ...(deps.signal ? { signal: deps.signal } : {}),
      client: deps.client,
      qids,
      caseFilter: filtro,
      fit: false,
      skipLint: true,
      skipCompliance: true,
      sessionId,
      iteration,
      ...(deps.saveRun ? { save: deps.saveRun } : {}),
      ...(deps.emit ? { emit: deps.emit } : {}),
      log,
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.owner ? { owner: deps.owner } : {}),
    });
    session.runIds.push(run.id);
    for (const vistos of Object.values(run.resolvedModels)) for (const v of vistos) if (!session.resolvedModels.includes(v)) session.resolvedModels.push(v);
    for (const [ct, usd] of Object.entries(run.cost.byContestant)) session.cost.byContestant[ct] = (session.cost.byContestant[ct] ?? 0) + usd;
    return { run, cts };
  };

  let champion = original;
  let championRun: { run: JevRunRecord; ctId: string } | null = null;
  let originalRun: { run: JevRunRecord; ctId: string } | null = null;
  let snapshot0: string | undefined;
  let streak = 0;
  const usados = new Set<string>();
  const parada = (run: JevRunRecord): JevSessionRecord['stoppedReason'] | undefined =>
    run.stoppedReason === 'budget' ? 'budget' : run.stoppedReason === 'cancelled' ? 'cancelled' : undefined;
  /**
   * `train.looks` liga o gate sequencial (caso como unidade). Ausente/`'off'` =
   * gate de hoje. `j10` liga os operadores novos/ordem determinísticos→proponente
   * e a rotação de exemplos — falso para config antigo, que fica idêntico ao de
   * antes da J10 (incluindo o picker e o `add_examples`).
   */
  const looksEnabled = t.looks !== undefined && t.looks !== 'off';
  const j10 = looksEnabled || usesNewTrainOperators(t.operators);

  try {
    // 4) Ciclo 0 (baseline): original em train ∪ calib, só perguntas-alvo.
    const base = await avaliar([original], 0, t.targetQuestions, avaliados);
    championRun = originalRun = { run: base.run, ctId: base.cts[0].id };
    snapshot0 = base.run.resolvedModels[modelId]?.[0];
    const baseScores = caseScores(base.run, original, base.cts[0].id, trainCases, t.targetQuestions, {});
    const baseVals = [...baseScores.values()].map((s) => s.score).filter((x): x is number => x !== null);
    session.iterations.push({
      iteration: 0,
      runId: base.run.id,
      controlSpecId: original.id,
      candidates: [],
      gate: {
        metric: t.metric,
        controlScorePp: baseVals.length ? 100 * mean(baseVals) : null,
        meanDiffPp: [],
        pRaw: [],
        pAdjusted: [],
        minGainPp: t.minGainPp,
        winnersCurseInflationPp: 0,
        excludedExampleCaseIds: [],
        nPairs: baseVals.length,
        decision: 'baseline',
      },
      costUsd: base.run.cost.totalUsd,
      ...(snapshot0 ? { resolvedModel: snapshot0 } : {}),
    });
    await salvarSessao();
    session.stoppedReason = parada(base.run);

    // 5) Ciclos.
    for (let it = 1; it <= t.iterations && !session.stoppedReason; it++) {
      const gastoAntes = ledger.spentUsd;
      const dossies: Record<string, JevProposerDossier | null> = {};
      for (const qid of t.targetQuestions) {
        const base = buildJevDossier(championRun!.run, champion, championRun!.ctId, qid, trainCases);
        // J10: o proponente recebe, além do resumo, 2 casos de treino de cada
        // um dos 3 pares mais confundidos (o config determinístico antigo nem
        // chega a montar o prompt; ele não usa proponente).
        dossies[qid] = withConfusedPairCases(base, { run: championRun!.run, spec: champion, contestantId: championRun!.ctId, qid, trainCases });
      }
      const tipos = Object.fromEntries(champion.questions.map((q) => [q.id, q.type]));
      const picks = pickOperators({
        operators: t.operators,
        targets: t.targetQuestions,
        k: t.variantsPerIteration,
        used: usados,
        lint: lint,
        confusedPairs: Object.fromEntries(t.targetQuestions.map((q) => [q, (dossies[q]?.topConfusions[0]?.n ?? 0) >= 3])),
        emptyRubrics: Object.fromEntries(
          champion.questions
            .filter((q) => q.type === 'choice')
            .map((q) => [q.id, Object.values((q as { criteria: Record<string, unknown> }).criteria).some((v) => v === null || (typeof v === 'string' && v.trim().split(/\s+/).length <= 1))]),
        ),
        types: tipos,
        ...(j10 ? { j10: true, questionSpecs: champion.questions, ...(champion.stateView ? { stateView: champion.stateView } : {}) } : {}),
      });
      const candidatos: JevIterationCandidate[] = [];
      const aceitos: JevSpec[] = [];
      const exemplosIter = new Set<string>();
      let porSlot = 1;
      for (const pk of picks) {
        usados.add(operatorPickKey(pk));
        const rotulo = `c${it}.${candidatos.length + 1}-${pk.operatorId}-${pk.questionId}`;
        let filha: JevSpec | null = null;
        let motivo: string | undefined;
        const q = champion.questions.find((x) => x.id === pk.questionId)!;
        const origemDeterministica = {
          kind: 'deterministic' as const,
          parentId: champion.id,
          operatorId: pk.operatorId,
          iteration: it,
        };
        const origemProponente = {
          kind: 'rewriter' as const,
          parentId: champion.id,
          operatorId: pk.operatorId,
          iteration: it,
        };
        if (pk.operatorId === 'add_examples') {
          if (j10) {
            // J10: núcleo da J4 (ordem rotacionada por seed; só casos do train).
            const r = addExamplesToQuestion(q, { perSlot: porSlot++, seed: it }, { stateView: champion.stateView, cases: trainCases });
            if (r.changed && r.exampleCaseIds?.length) {
              filha = withQuestion(champion, r.question, { ...origemDeterministica, exampleCaseIds: r.exampleCaseIds });
              r.exampleCaseIds.forEach((id) => exemplosIter.add(id));
            } else motivo = r.warnings?.[0] ?? 'sem casos de treino para exemplos';
          } else {
            // Caminho anterior à J10 (config antigo gera o mesmo record).
            const r = addExamples(champion, pk.questionId, trainCases, porSlot++);
            if (r) {
              filha = { ...r.spec, label: rotulo, origin: { ...r.spec.origin!, iteration: it } };
              r.exampleCaseIds.forEach((id) => exemplosIter.add(id));
            } else motivo = 'sem casos de treino para exemplos';
          }
        } else if (j10 && pk.operatorId === 'untrusted_guard') {
          const r = applyQuestionTransform(q, 'untrusted_guard', {}, { stateView: champion.stateView });
          if (r.changed) filha = withQuestion(champion, r.question, origemDeterministica);
          else motivo = r.warnings?.[0] ?? 'campo untrusted já protegido ou ausente';
        } else if (j10 && pk.operatorId === 'option_order') {
          const r = applyQuestionTransform(q, 'option_order', { rotation: pk.rotation ?? 1 }, { stateView: champion.stateView });
          if (r.changed) filha = withQuestion(champion, r.question, origemDeterministica);
          else motivo = 'rotação não altera a pergunta';
        } else if (j10 && pk.operatorId === 'project_state') {
          const r = applyQuestionTransform(q, 'project_state', pk.params ?? {}, { stateView: champion.stateView });
          if (r.changed && r.stateView) filha = withSpecId({ ...champion, stateView: r.stateView, origin: origemDeterministica });
          else motivo = 'projeção não altera o estado';
        } else if (t.rewriterModelId) {
          try {
            const r = await proposeQuestionVariant({
              question: q,
              operator: pk.operatorId,
              dossier: dossies[pk.questionId] ?? null,
              rewriterModelId: t.rewriterModelId,
              ctx: { apiKey: deps.apiKey, gateway, sink: ledger, ...(deps.signal ? { signal: deps.signal } : {}) },
            });
            if (r.ok) {
              const p = r.proposal;
              if (p.kind === 'question') {
                filha = withQuestion(champion, p.question, origemProponente);
              } else if (p.kind === 'rename_key') {
                // O proponente sugere os nomes; o núcleo H1 aplica e preserva o keyMap.
                const core = renameKeyQuestion(q, { map: p.map });
                if (core.changed) filha = withQuestion(champion, core.question, origemProponente);
                else motivo = 'rename_key: o mapa não mudou as chaves';
              } else {
                // O proponente sugere a tradução; o núcleo H4 aplica (chaves/keyMap intactos).
                const payload = {
                  ...(p.instructions !== undefined ? { instructions: p.instructions } : {}),
                  ...(p.criteria !== undefined ? { criteria: p.criteria } : {}),
                };
                const core = translateQuestion(q, { questions: { [q.id]: payload } });
                if (core.changed) filha = withQuestion(champion, core.question, origemProponente);
                else motivo = 'translate_spec: tradução idêntica à pergunta';
              }
            } else motivo = r.reason;
          } catch (err) {
            // Onda 2 (cli#3): 401/402 é falha de CONTA, fatal em todo papel —
            // o reescritor não pode degradá-la a "variante a menos".
            if (isControlSignal(err) || isFatalGatewayError(err)) throw err;
            motivo = isJevTransformError(err) ? err.message.slice(0, 300) : `proponente falhou: ${(err as Error).message}`.slice(0, 300);
          }
        } else motivo = 'sem rewriterModelId';
        if (!filha) {
          candidatos.push({ specId: '', label: rotulo, operatorId: pk.operatorId, status: 'proposal-failed', ...(motivo ? { reason: motivo } : {}) });
          continue;
        }
        filha = { ...filha, label: rotulo };
        filha = variantWithId(champion, filha);
        const ok = checkVariantContract(champion, filha, { targetQuestions: t.targetQuestions, cases: trainCases, modelId });
        if (!ok.ok) {
          candidatos.push({ specId: filha.id, label: rotulo, operatorId: pk.operatorId, status: 'rejected-local', reason: ok.reason });
          continue;
        }
        if (aceitos.some((a) => a.id === filha!.id)) {
          candidatos.push({ specId: filha.id, label: rotulo, operatorId: pk.operatorId, status: 'rejected-local', reason: 'duplicada de outra variante' });
          continue;
        }
        aceitos.push(filha);
        candidatos.push({ specId: filha.id, label: rotulo, operatorId: pk.operatorId, status: 'evaluated' });
      }

      if (!aceitos.length) {
        streak += 1;
        session.iterations.push({
          iteration: it,
          controlSpecId: champion.id,
          candidates: candidatos,
          gate: {
            metric: t.metric,
            controlScorePp: null,
            meanDiffPp: [],
            pRaw: [],
            pAdjusted: [],
            minGainPp: t.minGainPp,
            winnersCurseInflationPp: 0,
            excludedExampleCaseIds: [],
            nPairs: 0,
            decision: 'held',
            heldBy: ['nenhuma variante passou no contrato'],
          },
          costUsd: ledger.spentUsd - gastoAntes,
        });
        deps.emit?.({ type: 'jev.iteration.gated', sessionId, iteration: it, decision: 'held', gainPp: null, pAdjusted: null, costUsd: ledger.spentUsd - gastoAntes });
        await salvarSessao();
        if (shouldStopForPatience(streak, t.patience)) session.stoppedReason = 'patience';
        continue;
      }

      // Avaliação intercalada: campeã (carry) + variantes, train ∪ calib, só alvo.
      const campeaCarry: JevSpec = { ...champion, label: `campea-c${it}` };
      const looksIds = trainCases.filter((c) => !exemplosIter.has(c.id)).map((c) => c.id).sort();
      const looksPlan = looksEnabled && t.looks !== undefined ? planLooks(looksIds.length, { sampling: { looks: t.looks } }) : null;
      if (looksPlan && looksPlan.issues.length > 0) {
        throw new JevConfigError(`train.looks inválido: ${looksPlan.issues.join('; ')}`, []);
      }
      const sequential = Boolean(looksPlan && looksPlan.enabled && looksPlan.stops.length > 0);
      let rec: JevIterationRecord;
      let decision: JevIterationRecord['gate']['decision'] = 'held';
      let drift = false;
      let paradaRun: JevSessionRecord['stoppedReason'];
      let promotedSpec: JevSpec | null = null;
      let promotedRun: { run: JevRunRecord; ctId: string } | null = null;
      let keptRun: { run: JevRunRecord; ctId: string } | null = null;
      let eventGainPp: number | null = null;
      let eventPAdjusted: number | null = null;

      if (!sequential) {
        // GATE DE HOJE (fixed-n) — preservado para configs sem `train.looks`.
        const { run, cts } = await avaliar([campeaCarry, ...aceitos], it, t.targetQuestions, avaliados);
        drift = snapshot0 !== undefined && (run.resolvedModels[modelId] ?? []).some((m) => m !== snapshot0);
        paradaRun = parada(run);

        // T por competidor no calib (só com a métrica brier-cal).
        const temps = cts.map((ct, i) => {
          const spec = i === 0 ? campeaCarry : aceitos[i - 1]!;
          if (t.metric !== 'brier-cal') return {} as Record<string, number>;
          return Object.fromEntries(t.targetQuestions.map((qid) => [qid, fitTemperature(fitPoints(run, spec, ct.id, qid, calibCases))]));
        });
        // Gate SÓ no train, SEM os casos que viraram exemplo nesta iteração (A2.6).
        const ids = trainCases.filter((c) => !exemplosIter.has(c.id) && !run.incompleteCaseIds.includes(c.id)).map((c) => c.id).sort();
        const casos = trainCases.filter((c) => ids.includes(c.id));
        const porCt = cts.map((ct, i) => caseScores(run, i === 0 ? campeaCarry : aceitos[i - 1]!, ct.id, casos, t.targetQuestions, temps[i]!));
        const valor = (m: Map<string, CaseScore>, id: string): number | null => {
          const s = m.get(id);
          if (!s) return null;
          return t.metric === 'accuracy' ? s.acc : s.score;
        };
        const ctrlVec = ids.map((id) => valor(porCt[0]!, id));
        const varVecs = porCt.slice(1).map((m) => ids.map((id) => valor(m, id)));
        const bk = bestOfKTest(ctrlVec, varVecs, { method: 'max-t' });
        const wc = winnersCurseInflation(ctrlVec, varVecs);
        let melhor = -1;
        bk.meanDiff.forEach((d, k) => {
          if (Number.isFinite(d) && (melhor < 0 || d > bk.meanDiff[melhor]!)) melhor = k;
        });
        const ctrlVals = ctrlVec.filter((x): x is number => x !== null);
        const heldBy: string[] = [];
        let accDelta: number | null = null;
        let minGainPp = t.minGainPp;
        if (melhor < 0 || bk.nEfetivo[melhor]! < 5) {
          decision = 'inconclusive';
          heldBy.push('pares insuficientes (< 5) para o teste');
        } else {
          minGainPp = resolveMinGain(t.minGainPp, bk.nEfetivo[melhor]!).minGain;
          const accC = ids.map((id) => porCt[0]!.get(id)?.acc ?? null);
          const accV = ids.map((id) => porCt[melhor + 1]!.get(id)?.acc ?? null);
          const pares = accC.map((a, i) => [a, accV[i]]).filter((p): p is [number, number] => p[0] !== null && p[1] !== null);
          accDelta = pares.length ? 100 * mean(pares.map(([a, b]) => b - a)) : null;
          if (bk.pAdjusted[melhor]! > GATE_ALPHA) heldBy.push(`p ajustado ${bk.pAdjusted[melhor]!.toFixed(3)} > ${GATE_ALPHA}`);
          if (bk.meanDiff[melhor]! * 100 < minGainPp) heldBy.push(`ganho ${(bk.meanDiff[melhor]! * 100).toFixed(2)} p.p. < minGain ${minGainPp} p.p.`);
          if (accDelta !== null && accDelta < -t.maxAccuracyDropPp) heldBy.push(`acurácia caiu ${accDelta.toFixed(2)} p.p. (> ${t.maxAccuracyDropPp})`);
          if (t.maxCostIncreasePct !== undefined) {
            const a = meanTokensIn(run, cts[0]!.id);
            const b = meanTokensIn(run, cts[melhor + 1]!.id);
            if (a && b && ((b - a) / a) * 100 > t.maxCostIncreasePct) heldBy.push(`custo por request +${(((b - a) / a) * 100).toFixed(1)}% > ${t.maxCostIncreasePct}%`);
          }
          if (drift) heldBy.push('snapshot do modelo mudou durante a sessão');
          if (paradaRun) heldBy.push(`run parada (${paradaRun}) — ciclo incompleto`);
          decision = heldBy.length ? 'held' : 'promoted';
        }
        rec = {
          iteration: it,
          runId: run.id,
          controlSpecId: champion.id,
          candidates: candidatos,
          gate: {
            metric: t.metric,
            controlScorePp: ctrlVals.length ? 100 * mean(ctrlVals) : null,
            ...(melhor >= 0 ? { bestSpecId: aceitos[melhor]!.id, bestScorePp: ctrlVals.length ? 100 * (mean(ctrlVals) + bk.meanDiff[melhor]!) : null } : {}),
            meanDiffPp: bk.meanDiff.map((d) => (Number.isFinite(d) ? Number((d * 100).toFixed(3)) : null)),
            pRaw: bk.pRaw,
            pAdjusted: bk.pAdjusted,
            minGainPp,
            ...(accDelta !== null ? { accuracyDeltaPp: Number(accDelta.toFixed(3)) } : {}),
            winnersCurseInflationPp: Number((wc.inflation * 100).toFixed(3)),
            excludedExampleCaseIds: [...exemplosIter].sort(),
            nPairs: ids.length,
            decision,
            ...(heldBy.length ? { heldBy } : {}),
          },
          costUsd: ledger.spentUsd - gastoAntes,
          ...(run.resolvedModels[modelId]?.[0] ? { resolvedModel: run.resolvedModels[modelId][0] } : {}),
        };
        if (decision === 'promoted') {
          promotedSpec = aceitos[melhor]!;
          promotedRun = { run, ctId: cts[melhor + 1]!.id };
        } else keptRun = { run, ctId: cts[0]!.id };
        eventGainPp = melhor >= 0 && Number.isFinite(bk.meanDiff[melhor]) ? Number((bk.meanDiff[melhor] * 100).toFixed(3)) : null;
        eventPAdjusted = melhor >= 0 ? bk.pAdjusted[melhor]! : null;
      } else {
        // J10 — GATE SEQUENCIAL (caso como unidade): avalia blocos de casos de
        // seleção (o calib vai no 1º bloco p/ a temperatura T), decide em cada
        // parada pré-registrada e para cedo em promoção ou futilidade.
        const stops = looksPlan!.stops;
        const ids = looksIds;
        const caseById = new Map(trainCases.map((c) => [c.id, c]));
        const blockRuns: JevRunRecord[] = [];
        let cts: JevContestant[] = [];
        let revealed = 0;
        let alphaSpent = 0;
        const looks: JevLookRecord[] = [];
        let ev: JevLookEvaluation | null = null;
        let finalBlock: JevRunRecord | null = null;
        let finalCts: JevContestant[] = [];
        let finalRevealed = 0;
        let finalVectors: { control: (number | null)[]; variants: (number | null)[][] } = { control: [], variants: [] };
        let finalHeldBy: string[] = [];
        let fullEval = false;
        for (let s = 0; s < stops.length; s += 1) {
          const stop = stops[s]!;
          const targetCount = Math.min(ids.length, stop.n);
          const newIds = ids.slice(revealed, targetCount);
          const evaluateIds = new Set(newIds);
          if (s === 0 && !calibIsTrain) for (const c of calibCases) evaluateIds.add(c.id);
          if (evaluateIds.size > 0) {
            const { run: blockRun, cts: blockCts } = await avaliar([campeaCarry, ...aceitos], it, t.targetQuestions, (c) => evaluateIds.has(c.id));
            blockRuns.push(blockRun);
            cts = blockCts;
          }
          revealed = targetCount;
          if (blockRuns.length === 0) {
            ev = null;
            break;
          }
          const driftNow = snapshot0 !== undefined && blockRuns.some((r) => (r.resolvedModels[modelId] ?? []).some((m) => m !== snapshot0));
          const paradaNow = blockRuns.map((r) => parada(r)).find(Boolean) as JevSessionRecord['stoppedReason'] | undefined;
          const temps = cts.map((ct, i) => {
            const spec = i === 0 ? campeaCarry : aceitos[i - 1]!;
            if (t.metric !== 'brier-cal') return {} as Record<string, number>;
            return Object.fromEntries(t.targetQuestions.map((qid) => [qid, fitTemperature(fitPointsAcrossRuns(blockRuns, spec, ct.id, qid, calibCases))]));
          });
          const revealedCases = ids
            .slice(0, revealed)
            .map((id) => caseById.get(id))
            .filter((c): c is JevCase => Boolean(c));
          const porCt = cts.map((ct, i) => caseScoresAcrossRuns(blockRuns, i === 0 ? campeaCarry : aceitos[i - 1]!, ct.id, revealedCases, t.targetQuestions, temps[i]!));
          const valor = (m: Map<string, CaseScore>, id: string): number | null => {
            const sc = m.get(id);
            if (!sc) return null;
            return t.metric === 'accuracy' ? sc.acc : sc.score;
          };
          const ctrlVec = revealedCases.map((c) => valor(porCt[0]!, c.id));
          const varVecs = porCt.slice(1).map((m) => revealedCases.map((c) => valor(m, c.id)));
          const ctrlAcc = revealedCases.map((c) => porCt[0]!.get(c.id)?.acc ?? null);
          const varAcc = porCt.slice(1).map((m) => revealedCases.map((c) => m.get(c.id)?.acc ?? null));
          const guardFailures = [
            ...(driftNow ? ['snapshot do modelo mudou durante a sessão'] : []),
            ...(paradaNow ? [`run parada (${paradaNow}) — ciclo incompleto`] : []),
          ];
          const maxCost = t.maxCostIncreasePct;
          const bestGuards =
            maxCost === undefined
              ? undefined
              : (bestIdx: number): string[] => {
                  const a = meanTokensInRuns(blockRuns, cts[0]!.id);
                  const b = meanTokensInRuns(blockRuns, cts[bestIdx + 1]!.id);
                  return a && b && ((b - a) / a) * 100 > maxCost ? [`custo por request +${(((b - a) / a) * 100).toFixed(1)}% > ${maxCost}%`] : [];
                };
          const e = evaluateJevSequentialLook({
            control: ctrlVec,
            candidates: varVecs,
            controlAcc: ctrlAcc,
            candidateAcc: varAcc,
            stop,
            isFinal: s === stops.length - 1,
            minGainPp: t.minGainPp,
            maxAccuracyDropPp: t.maxAccuracyDropPp,
            ...(guardFailures.length ? { guardFailures } : {}),
            ...(bestGuards ? { bestGuards } : {}),
          });
          ev = e;
          if (e.tested) alphaSpent += stop.alpha;
          const lookBest = e.futility && e.futilityBestIndex !== undefined ? e.futilityBestIndex : e.bestIndex;
          const lookGain = e.futility
            ? e.futilityBestGainPp ?? null
            : e.bestIndex >= 0
              ? e.meanDiffPp[e.bestIndex] ?? null
              : null;
          const outcome: JevLookRecord['outcome'] =
            e.action === 'promote' ? 'promote' : e.futility ? 'no-gain' : e.action === 'continue' ? 'continue' : e.inconclusive ? 'inconclusive' : 'held';
          looks.push({
            look: s,
            nSelection: stop.n,
            t: stop.t,
            alpha: stop.alpha,
            alphaCumulative: stop.alphaCumulative,
            mcB: stop.mcB,
            futilityOnly: stop.futilityOnly,
            nRevealed: revealed,
            outcome,
            tested: e.tested,
            ...(e.futility ? { futility: true } : {}),
            ...(e.pAdjusted !== null ? { pAdjusted: e.pAdjusted } : {}),
            ...(lookGain !== null ? { gainPp: lookGain } : {}),
            ...(lookBest >= 0 && aceitos[lookBest] ? { bestSpecId: aceitos[lookBest]!.id } : {}),
            alphaSpent,
          });
          if (e.action === 'continue') continue;
          finalBlock = blockRuns[blockRuns.length - 1]!;
          finalCts = cts;
          finalRevealed = revealed;
          finalVectors = { control: ctrlVec, variants: varVecs };
          finalHeldBy = e.heldBy;
          fullEval = s === stops.length - 1;
          if (e.action === 'promote') {
            decision = 'promoted';
            promotedSpec = aceitos[e.bestIndex]!;
            promotedRun = { run: mergeRuns(blockRuns), ctId: cts[e.bestIndex + 1]!.id };
            eventGainPp = e.meanDiffPp[e.bestIndex] ?? null;
            eventPAdjusted = e.pAdjusted;
          } else {
            decision = e.inconclusive ? 'inconclusive' : 'held';
            if (finalHeldBy.length === 0) finalHeldBy = ['parada encerrou sem promoção'];
            eventGainPp = lookGain;
            eventPAdjusted = e.pAdjusted;
          }
          break;
        }
        const r = finalBlock ?? blockRuns[0]!;
        const evFinal = ev ?? ({
          action: 'stop',
          tested: false,
          futility: false,
          futilityOnly: false,
          inconclusive: false,
          bestIndex: -1,
          pAdjusted: null,
          pRaw: [],
          pAdjustedAll: [],
          meanDiffPp: [],
          nEf: [],
          accuracyDeltaPp: null,
          controlScorePp: null,
          bestScorePp: null,
          nPairs: 0,
          minGainPp: t.minGainPp,
          alpha: stops[0]!.alpha,
          alphaCumulative: stops[0]!.alphaCumulative,
          mcB: stops[0]!.mcB,
          heldBy: ['nenhuma parada produziu avaliação'],
        } as JevLookEvaluation);
        const wc = winnersCurseInflation(finalVectors.control, finalVectors.variants);
        const finalBest = evFinal.futility && evFinal.futilityBestIndex !== undefined ? -1 : evFinal.bestIndex;
        drift = snapshot0 !== undefined && blockRuns.some((x) => (x.resolvedModels[modelId] ?? []).some((m) => m !== snapshot0));
        paradaRun = blockRuns.map((x) => parada(x)).find(Boolean) as JevSessionRecord['stoppedReason'] | undefined;
        rec = {
          iteration: it,
          runId: r.id,
          controlSpecId: champion.id,
          candidates: candidatos,
          gate: {
            metric: t.metric,
            controlScorePp: evFinal.controlScorePp,
            ...(finalBest >= 0 && aceitos[finalBest] ? { bestSpecId: aceitos[finalBest]!.id, bestScorePp: evFinal.bestScorePp } : {}),
            meanDiffPp: evFinal.tested ? evFinal.meanDiffPp : [],
            pRaw: evFinal.tested ? evFinal.pRaw : [],
            pAdjusted: evFinal.tested ? evFinal.pAdjustedAll : [],
            minGainPp: evFinal.minGainPp,
            ...(evFinal.accuracyDeltaPp !== null ? { accuracyDeltaPp: evFinal.accuracyDeltaPp } : {}),
            winnersCurseInflationPp: Number((wc.inflation * 100).toFixed(3)),
            excludedExampleCaseIds: [...exemplosIter].sort(),
            nPairs: finalRevealed,
            decision,
            ...(finalHeldBy.length && decision !== 'promoted' ? { heldBy: finalHeldBy } : {}),
          },
          looks,
          costUsd: ledger.spentUsd - gastoAntes,
          ...(r.resolvedModels[modelId]?.[0] ? { resolvedModel: r.resolvedModels[modelId][0] } : {}),
        };
        if (decision !== 'promoted' && fullEval) keptRun = { run: mergeRuns(blockRuns), ctId: finalCts[0]!.id };
      }

      // Pós-decisão (comum aos dois gates): campeã, paciência, evento e save.
      session.iterations.push(rec);
      if (decision === 'promoted' && promotedSpec && promotedRun) {
        champion = { ...promotedSpec, label: `campea-c${it}` };
        championRun = promotedRun;
        session.championSpec = champion;
        streak = 0;
      } else {
        streak += 1;
        if (keptRun) championRun = keptRun;
      }
      deps.emit?.({
        type: 'jev.iteration.gated',
        sessionId,
        iteration: it,
        decision,
        gainPp: eventGainPp,
        pAdjusted: eventPAdjusted,
        costUsd: rec.costUsd,
      });
      await salvarSessao();
      if (drift) session.stoppedReason = 'snapshot-drift';
      else if (paradaRun) session.stoppedReason = paradaRun;
      else if (shouldStopForPatience(streak, t.patience)) {
        session.stoppedReason = 'patience';
        session.convergedAtIteration = it;
      }
    }
  } catch (err) {
    if (!isControlSignal(err)) {
      session.status = 'error';
      session.error = (err as Error).message ?? String(err);
      session.finishedAt = new Date(agora()).toISOString();
      await salvarSessao().catch(() => undefined);
      throw err;
    }
    session.stoppedReason = isBudgetSignal(err) ? 'budget' : 'cancelled';
  }

  // 6) Política final (T + limiares) no calib: campeã e original.
  const politicaDe = (alvo: { run: JevRunRecord; ctId: string } | null, spec: JevSpec): Record<string, JevQuestionPolicy> => {
    const out: Record<string, JevQuestionPolicy> = {};
    if (!alvo) return out;
    for (const qid of t.targetQuestions) {
      const q = spec.questions.find((x) => x.id === qid);
      if (!q) continue;
      const pol = fitQuestionPolicy(q, policyFor(spec, q, resolved.bands), fitPoints(alvo.run, spec, alvo.ctId, qid, calibCases), {
        targetPrecision: t.targetPrecision,
        split: calibIsTrain ? 'train' : 'calib',
        ...(snapshot0 ? { resolvedModel: snapshot0 } : {}),
      });
      const { fitted: _f, ...resto } = pol;
      out[qid] = resto;
    }
    return out;
  };
  const championSpecForRun = championRun ? championRun.run.specs.find((s) => s.id === champion.id) ?? champion : champion;
  session.policy = politicaDe(championRun, championSpecForRun);
  session.originalPolicy = politicaDe(originalRun, original);

  // 7) Holdout: original × campeã, TODAS as perguntas, com a política ajustada.
  const mudou = champion.id !== original.id;
  const cancelado = session.stoppedReason === 'cancelled' || Boolean(deps.signal?.aborted);
  if (!mudou) {
    session.holdout = {
      runId: '',
      n: holdoutCases.length,
      strength: holdoutStrength(holdoutCases.length),
      comparison: null,
      original: null,
      champion: null,
      regressed: false,
      text: 'sem mudança: a definição original seguiu campeã — holdout não rodado (nada a confirmar).',
    };
  } else if (!holdoutCases.length || cancelado || session.stoppedReason === 'budget') {
    session.holdout = {
      runId: '',
      n: holdoutCases.length,
      strength: holdoutStrength(holdoutCases.length),
      comparison: null,
      original: null,
      champion: null,
      regressed: false,
      text: holdoutCases.length
        ? `confirmação fraca: holdout (n=${holdoutCases.length} casos) pulado por ${cancelado ? 'cancelamento' : 'orçamento'} — sem confirmação contra sobreajuste`
        : 'confirmação fraca: sem casos de holdout — sem confirmação contra sobreajuste',
    };
  } else {
    try {
      const origH = { ...original, label: 'original-holdout' };
      const campH = { ...champion, label: 'campea-holdout' };
      const { run, cts } = await avaliar([origH, campH], t.iterations + 1, allQids, (c) => c.split === 'holdout');
      const fitted = {
        [cts[0].id]: session.originalPolicy ?? {},
        [cts[1].id]: session.policy,
      };
      const scored = scoreRun({
        specs: run.specs,
        contestants: run.contestants,
        cases: run.cases,
        cells: run.cells,
        questionIds: allQids,
        bands: resolved.bands,
        tolerance: resolved.scoreTolerance,
        repeats: t.repeats,
        incompleteCaseIds: new Set(run.incompleteCaseIds),
        fitted,
        calibratedCaseFilter: () => true,
      });
      const temps = (pol: Record<string, JevQuestionPolicy>): Record<string, number> =>
        Object.fromEntries(Object.entries(pol).map(([q, p]) => [q, p.temperature ?? 1]));
      const hCases = run.cases.filter((c) => !run.incompleteCaseIds.includes(c.id));
      const sO = caseScores(run, origH, cts[0].id, hCases, allQids, t.metric === 'brier-cal' ? temps(session.originalPolicy ?? {}) : {});
      const sC = caseScores(run, campH, cts[1].id, hCases, allQids, t.metric === 'brier-cal' ? temps(session.policy) : {});
      const ids = hCases.map((c) => c.id).sort();
      const pick = (m: Map<string, CaseScore>, id: string): number | null => (t.metric === 'accuracy' ? m.get(id)?.acc ?? null : m.get(id)?.score ?? null);
      const sig = pairedSignificance(ids.map((id) => pick(sO, id)), ids.map((id) => pick(sC, id)), { pOrigin: 'holdout' });
      const accPares = ids
        .map((id) => [sO.get(id)?.acc ?? null, sC.get(id)?.acc ?? null])
        .filter((p): p is [number, number] => p[0] !== null && p[1] !== null);
      const accDelta = accPares.length ? 100 * mean(accPares.map(([a, b]) => b - a)) : 0;
      let better = 0;
      let worse = 0;
      for (const [a, b] of accPares) {
        if (b > a) better += 1;
        else if (b < a) worse += 1;
      }
      const regressed = Boolean((sig && sig.meanDiffPp < 0 && sig.ci95Pp[1] < 0) || accDelta < -t.maxAccuracyDropPp);
      const n = ids.length;
      const forca = holdoutStrength(n);
      session.holdout = {
        runId: run.id,
        n,
        strength: forca,
        comparison: {
          contestantId: cts[1].id,
          controlId: cts[0].id,
          metric: t.metric === 'accuracy' ? 'accuracy' : 'brierScore',
          meanDiffPp: sig ? sig.meanDiffPp : null,
          ci95Pp: sig ? sig.ci95Pp : null,
          pValue: sig ? sig.pValue : null,
          nEfetivo: sig ? sig.nEfetivo : n,
          accuracyDiffPp: Number(accDelta.toFixed(3)),
          mcnemarP: null,
          discordant: { better, worse },
        },
        original: scored.metrics[cts[0].id] ?? null,
        champion: scored.metrics[cts[1].id] ?? null,
        regressed,
        text:
          forca === 'holdout'
            ? `validado em holdout intocado (n=${n} casos, α=0,05 unilateral${sig ? (sig.pValue < 0.001 ? ', p < 0,001' : `, p=${sig.pValue.toFixed(3).replace('.', ',')}`) : ''})${regressed ? ' — REGREDIU' : ''}`
            : `confirmação fraca: holdout com n=${n} < ${MIN_HOLDOUT_SCENARIOS} casos — sem confirmação contra sobreajuste`,
      };
      if (parada(run)) session.stoppedReason = session.stoppedReason ?? parada(run);
    } catch (err) {
      if (!isControlSignal(err)) throw err;
      session.stoppedReason = isBudgetSignal(err) ? 'budget' : 'cancelled';
    }
  }

  session.finishedAt = new Date(agora()).toISOString();
  if (session.stoppedReason === 'cancelled') session.status = 'aborted';
  else session.status = 'finished';
  if (session.stoppedReason === 'budget') session.budgetExhausted = true;
  if (session.resolvedModels.length > 1) session.warnings.push(`snapshot-drift: ${session.resolvedModels.join(', ')}`);
  await salvarSessao();
  deps.emit?.({ type: 'jev.session.finished', sessionId, status: session.status, verdict: sessionVerdict(session) });
  return session;
}

/** Veredito da sessão (as MESMAS regras do relatório LLM). */
export function sessionVerdict(s: Pick<JevSessionRecord, 'originalSpec' | 'championSpec' | 'holdout'>): 'melhorou' | 'piorou' | 'sem-diferenca' | 'inconclusivo' | 'sem-mudanca' {
  if (s.championSpec.id === s.originalSpec.id) return 'sem-mudanca';
  const h = s.holdout;
  if (!h || !h.comparison || h.strength !== 'holdout') return 'inconclusivo';
  if (h.regressed) return 'piorou';
  const c = h.comparison;
  if (c.meanDiffPp !== null && c.meanDiffPp > 0 && c.pValue !== null && c.pValue <= 0.05) return 'melhorou';
  return 'sem-diferenca';
}
