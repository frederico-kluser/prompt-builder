// E3 — CORRIDA DE CANDIDATOS (política `race`).
//
// Avalia MAIS candidatos por iteração (K de 8 a 24) sem pagar a avaliação
// completa de todos: a cada parada da E2 (`planLooks`), os candidatos que já
// não podem vencer são ELIMINADOS (`drop` da costura F4/F5) e não rodam os
// blocos seguintes. A base é a política sequencial da E2 — as mesmas paradas
// pré-registradas, o mesmo `assessStopFutility`, o mesmo `planLooks` e o mesmo
// `evaluateSelectionLookGate` (com as guardas de hoje: ganho mínimo,
// sensibilidade, contaminação e segurança).
//
// REGRAS DA CORRIDA (ROADMAP §7 E3):
//
// 1. **Eliminação nas paradas** (não gasta α): sai o candidato cujo limite
//    SUPERIOR de confiança (95% unilateral, `z = 1,645`) do ganho pareado
//    (candidato − régua) fica (a) abaixo do ganho mínimo aplicável ou (b)
//    abaixo do limite INFERIOR de confiança do líder (o candidato vivo com
//    maior ganho observado). O líder nunca é eliminado por (b); sem pares
//    completos no candidato a regra não elimina (conservadora).
// 2. **Ordem dentro da parada**: revela o bloco → futility da E2 (todos os
//    vivos com limite superior abaixo do ganho mínimo encerra `no-gain` sem
//    gastar α) → elimina (regra 1) → TESTA a promoção só entre os
//    sobreviventes. Como a eliminação já selecionou o conjunto, o teste desta
//    parada e de todas as seguintes é válido SOB SELEÇÃO:
//      • enquanto NENHUM candidato foi eliminado (nem antes nem nesta parada):
//        max-T sobre as K originais, com o α_k pré-registrado da parada;
//      • depois da PRIMEIRA eliminação: Bonferroni com o K ORIGINAL por
//        candidato — cada candidato vivo é testado no nível α_k / K_orig
//        (p marginal unilateral ≤ α_k / K_orig), com o MESMO α_k da parada.
//    A união das paradas continua limitada a 5%: a corrida usa a PARTIÇÃO DE
//    BOOLE (Σα_k = 0,05) do plano da E2, e não a fronteira conjunta (cuja soma
//    de α nominais — 0,0576 com 3 paradas — não garante FWER ≤ 5% quando as
//    paradas seguintes trocam max-T por Bonferroni). Antes da 1ª eliminação o
//    max-T sobre as K originais é exato; depois dela, a união de Bonferroni
//    sobre as K originais cobre qualquer subconjunto selecionado.
// 3. **O ganho do vencedor NÃO vem da corrida**: o `gainPp` da parada é
//    auditoria (`IterationLookRecord`, bruto); a promoção carrega
//    `meta.gainFromReeval: true` e o trainer publica o ganho da REAVALIAÇÃO
//    LIMPA (cenários de seleção ainda não revelados quando há; senão o
//    minibatch limpo de sempre) e do HOLDOUT — nunca as avaliações que
//    selecionaram/eliminaram. No laboratório (E3) o ganho reportado sai só de
//    cenários fora da corrida (holdout intocado ou cenários de seleção não
//    revelados).
// 4. **K = 6 desliga a corrida**: `selectsRace` exige
//    `candidates.perIteration > 6` (TECHNIQUES_PER_ITERATION.max). Com K ≤ 6 a
//    política `race` nem é escolhida: vale a E2 (`sequential`/`fixed-n`).
//
// Puro (sem Node): roda igual no Node e na SPA. O estado da corrida vai em
// `meta.look.race` (e em `meta.race`), persistido em `IterationLookRecord` e
// emitido em `iteration.look` como o da E2.

import { GATE_ALPHA, GATE_SEED, resolveMinGain } from '../bestOfK.js';
import { stageScoresByContestant, type PairScore } from '../../stats.js';
import type { IterationLookRecord, IterationRaceLook, RigorProfile } from '../../types.js';
import {
  LOOKS_FUTILITY_Z,
  LOOKS_MC_B_MIN,
  assessStopFutility,
  buildSequentialLayout,
  decideSequential,
  planLooks,
  planSequential,
  type BoundaryKind,
  type FutilityAssessment,
  type LookPlan,
  type LookStop,
  type LooksPlanConfig,
  type SequentialConfig,
  type SequentialLayout,
  type SpendingScheme,
} from './sequentialPolicy.js';
import { evaluateSelectionLookGate, revealedSelectionStages } from './selection.js';
import type {
  SelectionDecision,
  SelectionEvidence,
  SelectionPlan,
  SelectionPlanInput,
  SelectionPolicy,
  TrainingSeamConfig,
} from './types.js';
import { TECHNIQUES_PER_ITERATION } from '../trainingPolicy.js';

export const RACE_POLICY_ID = 'race';

/**
 * A corrida usa a PARTIÇÃO DE BOOLE (Σα_k = α exato): é a única fronteira da
 * E2 em que trocar max-T por Bonferroni nas paradas pós-eliminação preserva
 * FWER ≤ 5% pela desigualdade de Boole. A fronteira conjunta (`joint`) fica
 * disponível para medição no laboratório (`opts.boundary`).
 */
export const RACE_BOUNDARY: BoundaryKind = 'boole';

/** K mínimo da corrida: acima do teto de técnicas (6) da E2. */
export const RACE_MIN_PER_ITERATION = TECHNIQUES_PER_ITERATION.max + 1;

/** z unilateral de 95% dos limites de confiança do ganho (o mesmo da futilidade da E2). */
export const RACE_Z = LOOKS_FUTILITY_Z;

const EPS = 1e-9;

// ---------------------------------------------------------------------------
// Seleção da política
// ---------------------------------------------------------------------------

/** Config mínima que o seletor lê (perIteration + sampling). */
export interface RaceSelectConfig {
  candidates?: { perIteration?: number };
  sampling?: { looks?: number[] | 'auto' | 'off'; spending?: SpendingScheme };
  rigor?: RigorProfile;
  holdoutRatio?: number;
}

/**
 * `true` quando a config pede a corrida: `candidates.perIteration > 6` e
 * `sampling.looks` diferente de `'off'`. Sem `sampling.looks`, a corrida usa
 * `'auto'` (3 paradas; 4 com perfil rigoroso/exaustivo); `'off'` desliga as
 * paradas e, portanto, a corrida.
 */
export function selectsRace(cfg?: TrainingSeamConfig | RaceSelectConfig | null): boolean {
  const per = cfg?.candidates?.perIteration;
  const looks = cfg?.sampling?.looks;
  return typeof per === 'number' && Number.isFinite(per) && per > TECHNIQUES_PER_ITERATION.max && looks !== 'off';
}

/**
 * Config resolvida de paradas da corrida: `sampling.looks` explícito ou
 * `'auto'` quando ausente; fronteira de Boole (ver cabeçalho).
 */
export function raceLooksConfig(cfg?: RaceSelectConfig | null): SequentialConfig {
  const sampling = cfg?.sampling ?? {};
  return {
    sampling: { ...sampling, looks: sampling.looks ?? 'auto' },
    ...(cfg?.rigor !== undefined ? { rigor: cfg.rigor } : {}),
    ...(cfg?.holdoutRatio !== undefined ? { holdoutRatio: cfg.holdoutRatio } : {}),
    boundary: RACE_BOUNDARY,
  };
}

/** Plano de paradas da corrida (Boole) para `nSelecao` cenários de seleção. */
export function planRaceLooks(
  nSelecao: number,
  cfg?: RaceSelectConfig | null,
): LookPlan {
  const resolved = raceLooksConfig(cfg);
  return planLooks(nSelecao, resolved as LooksPlanConfig);
}

// ---------------------------------------------------------------------------
// Limites de confiança do ganho pareado (candidato − régua)
// ---------------------------------------------------------------------------

export interface GainBounds {
  /** Pares completos (candidato e régua observados). */
  n: number;
  /** Δ médio observado (p.p.). */
  gainPp: number;
  /** Limite superior unilateral de 95% (p.p.); Infinity sem pares suficientes. */
  upperPp: number;
  /** Limite inferior unilateral de 95% (p.p.); -Infinity sem pares suficientes. */
  lowerPp: number;
}

const isNum = (v: PairScore): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Faixa de confiança (95% unilateral, normal) do ganho pareado candidato −
 * régua, em p.p., sobre os pares completos. Sem 2 pares completos não há como
 * concluir nada: [−Infinity, +Infinity]. A mesma conta de `pairedGainUpperPp`
 * da E2 (`z = 1,645`), agora com os DOIS lados para a regra de eliminação.
 */
export function pairedGainBoundsPp(
  control: readonly PairScore[],
  candidate: readonly PairScore[],
  z: number = RACE_Z,
): GainBounds {
  let n = 0;
  let soma = 0;
  let soma2 = 0;
  const total = Math.min(control.length, candidate.length);
  for (let i = 0; i < total; i += 1) {
    const c = control[i];
    const v = candidate[i];
    if (!isNum(c) || !isNum(v)) continue;
    const d = v - c;
    n += 1;
    soma += d;
    soma2 += d * d;
  }
  if (n < 2) return { n, gainPp: n > 0 ? (soma / n) * 100 : 0, upperPp: Infinity, lowerPp: -Infinity };
  const media = soma / n;
  const variancia = Math.max(0, (soma2 - n * media * media) / (n - 1));
  const ep = Math.sqrt(variancia / n);
  return {
    n,
    gainPp: media * 100,
    upperPp: (media + z * ep) * 100,
    lowerPp: (media - z * ep) * 100,
  };
}

// ---------------------------------------------------------------------------
// Regra de eliminação
// ---------------------------------------------------------------------------

export interface RaceCandidateBound extends GainBounds {
  id: string;
  /** Ganho mínimo aplicável a este candidato (config ou default max(1; 50/n)). */
  minGain: number;
  /** true = limite superior abaixo do ganho mínimo (não alcança mais o alvo). */
  belowMinGain: boolean;
  /** true = limite superior abaixo do limite inferior do líder (não alcança o líder). */
  belowLeaderLower: boolean;
  eliminated: boolean;
}

export interface RaceEliminationAssessment {
  /** Ids eliminados nesta parada (nunca o líder; regra 1 do cabeçalho). */
  eliminated: string[];
  /** Ids que seguem na disputa. */
  survivors: string[];
  /** Líder observado (maior Δ médio entre os candidatos vivos); ausente sem candidatos. */
  leaderId?: string;
  leaderGainPp?: number;
  leaderLowerPp?: number;
  /** Ganho mínimo do líder (auditoria). */
  leaderMinGain?: number;
  /** Auditoria por candidato, na ordem de `candidateIds`. */
  candidates: RaceCandidateBound[];
}

/**
 * Avalia a regra de eliminação da parada: um candidato vivo sai quando o
 * limite SUPERIOR de 95% do seu ganho pareado fica abaixo do ganho mínimo
 * aplicável OU abaixo do limite INFERIOR de 95% do ganho do líder (o vivo de
 * maior ganho médio). Eliminar é determinístico e NÃO gasta α.
 *
 * Conservador por construção: candidato sem 2 pares completos tem
 * upper = +Infinity e nunca é eliminado; o líder nunca cai pela regra (b).
 */
export function assessRaceElimination(input: {
  controlId: string;
  candidateIds: readonly string[];
  scoresById: Readonly<Record<string, readonly PairScore[] | undefined>>;
  minGain?: number;
  z?: number;
}): RaceEliminationAssessment {
  const control = input.scoresById[input.controlId] ?? [];
  const ids = [...input.candidateIds];
  const base = ids.map((id) => {
    const b = pairedGainBoundsPp(control, input.scoresById[id] ?? [], input.z);
    const minGain = resolveMinGain(input.minGain, b.n).minGain;
    return { id, ...b, minGain, belowMinGain: b.n >= 2 && b.upperPp < minGain - EPS, belowLeaderLower: false, eliminated: false };
  });
  if (base.length === 0) return { eliminated: [], survivors: [], candidates: [] };
  // Líder = maior Δ médio observado (empate: o primeiro na ordem do elenco).
  let leaderIdx = 0;
  for (let i = 1; i < base.length; i += 1) {
    if (base[i]!.gainPp > base[leaderIdx]!.gainPp + EPS) leaderIdx = i;
  }
  const leader = base[leaderIdx]!;
  for (let i = 0; i < base.length; i += 1) {
    const c = base[i]!;
    if (i === leaderIdx) continue;
    c.belowLeaderLower = c.n >= 2 && leader.n >= 2 && c.upperPp < leader.lowerPp - EPS;
    c.eliminated = c.belowMinGain || c.belowLeaderLower;
  }
  const eliminated = base.filter((c) => c.eliminated).map((c) => c.id);
  const survivors = base.filter((c) => !c.eliminated).map((c) => c.id);
  return {
    eliminated,
    survivors,
    leaderId: leader.id,
    leaderGainPp: leader.gainPp,
    leaderLowerPp: leader.lowerPp,
    leaderMinGain: leader.minGain,
    candidates: base,
  };
}

// ---------------------------------------------------------------------------
// Teste da parada sob corrida: max-T antes da 1ª eliminação; Bonferroni com o
// K ORIGINAL depois dela
// ---------------------------------------------------------------------------

export type RaceTestMethod = 'max-t' | 'bonferroni';

/**
 * Método do teste da parada: Bonferroni com o K ORIGINAL assim que QUALQUER
 * eliminação existe (antes ou nesta parada); max-T sobre as K originais
 * enquanto ninguém saiu. A eliminação desta parada é aplicada ANTES do teste
 * (ver cabeçalho), então a 1ª parada que elimina já testa sob seleção.
 */
export function raceTestMethod(
  eliminatedBefore: readonly string[],
  droppedNow: readonly string[],
): RaceTestMethod {
  return eliminatedBefore.length > 0 || droppedNow.length > 0 ? 'bonferroni' : 'max-t';
}

/**
 * α a passar ao `pickWinner` para implementar Bonferroni com o K ORIGINAL:
 * com Holm sobre os `activeCount` sobreviventes, `pAdj = m·pRaw`; usando
 * `alpha' = α_k · m / K_orig`, a condição `pAdj ≤ alpha'` equivale a
 * `pRaw ≤ α_k / K_orig` (o nível de Bonferroni por candidato). Em max-T,
 * devolve o α_k do plano. `alphaTested` 0 quando não há sobrevivente.
 */
export function raceAlphaForTest(
  method: RaceTestMethod,
  stopAlpha: number,
  kOriginal: number,
  activeCount: number,
): number {
  if (method === 'max-t') return stopAlpha;
  if (!(activeCount > 0) || !(kOriginal > 0)) return 0;
  return (stopAlpha * activeCount) / kOriginal;
}

// ---------------------------------------------------------------------------
// Look / decisão
// ---------------------------------------------------------------------------

/** Auditoria da corrida em uma parada — gravada em `look.race` / `meta.race`. */
export type RaceLookInfo = IterationRaceLook;

/** `IterationLookRecord` (já com o campo opcional `race` da E3). */
export type RaceLookRecord = IterationLookRecord;

/** `LookStop` efetivo: plano desligado vira uma única parada em t = 1. */
function effectiveRaceStops(layout: SequentialLayout): LookStop[] {
  if (layout.plan.stops.length > 0) return layout.plan.stops;
  if (layout.nSelection <= 0) return [];
  return [
    {
      index: 0,
      n: layout.nSelection,
      t: 1,
      alpha: GATE_ALPHA,
      alphaCumulative: GATE_ALPHA,
      mcB: LOOKS_MC_B_MIN,
      futilityOnly: false,
    },
  ];
}

function raceLayoutForEvidence(evidence: SelectionEvidence): SequentialLayout {
  return buildSequentialLayout(evidence.stages.length, evidence.iteration, raceLooksConfig(evidence.config) as SequentialConfig);
}

function terminalDecision(decisions: readonly SelectionDecision[]): SelectionDecision | undefined {
  for (let i = decisions.length - 1; i >= 0; i -= 1) {
    const d = decisions[i]!;
    if (d.action === 'promote' || d.action === 'stop') return d;
  }
  return undefined;
}

/** Reaproveita a decisão terminal de um bloco na fase `final`, sem o `look` já emitido. */
function reuseTerminal(decision: SelectionDecision): SelectionDecision {
  const meta = decision.meta;
  if (!meta) return decision;
  const { look: _look, ...rest } = meta;
  const { meta: _m, ...base } = decision;
  return Object.keys(rest).length > 0 ? { ...base, meta: rest } : base;
}

function alphaSpentBefore(evidence: SelectionEvidence): number {
  let soma = 0;
  for (const d of evidence.decisions) {
    const look = d.meta?.look as IterationLookRecord | undefined;
    if (look && typeof look.alphaSpent === 'number') soma = Math.max(soma, look.alphaSpent);
  }
  return soma;
}

const RACE_GAIN_META = { gainFromReeval: true } as const;
const round2 = (x: number): number => Number(x.toFixed(2)) + 0;

function decideRaceAtStop(
  evidence: SelectionEvidence,
  stop: LookStop,
  layout: SequentialLayout,
  blockIndex: number,
): SelectionDecision {
  const controlId = evidence.controlId;
  const isFinal = evidence.phase === 'final';
  const revelados = revealedSelectionStages(evidence);
  const eliminatedBefore = [...new Set(evidence.eliminatedContestantIds)];
  const elimBeforeSet = new Set(eliminatedBefore);
  const candidates = evidence.contestants
    .filter((c) => c.id !== controlId && !elimBeforeSet.has(c.id))
    .map((c) => c.id);
  const kOriginal = evidence.contestants.filter((c) => c.id !== controlId).length;
  const scoresById = stageScoresByContestant(revelados.stages, [controlId, ...candidates]);
  const minGainInput = evidence.minGain;

  const baseLook = {
    look: stop.index,
    blockIndex,
    stageIndices: [...evidence.blockStages],
    nSelection: stop.n,
    t: stop.t,
    alpha: stop.alpha,
    alphaCumulative: stop.alphaCumulative,
    mcB: stop.mcB,
    futilityOnly: stop.futilityOnly,
    nRevealed: revelados.stages.length,
    ...(typeof evidence.spentUsd === 'number' ? { spentUsd: evidence.spentUsd } : {}),
  };
  const alphaAntes = alphaSpentBefore(evidence);

  // Candidatos vazios (defensivo): nada a promover.
  if (candidates.length === 0) {
    const look: RaceLookRecord = {
      ...baseLook,
      outcome: 'no-gain',
      tested: false,
      futility: true,
      alphaSpent: alphaAntes,
      race: {
        method: 'none',
        kOriginal,
        eliminatedBefore,
        dropped: [],
        activeCount: 0,
        alphaTested: 0,
        gainSource: 'reeval',
      },
    };
    return {
      action: 'stop',
      controlId,
      reason: 'no-gain',
      meta: { ...RACE_GAIN_META, futility: true, look, race: look.race },
    };
  }

  // 1) FUTILIDADE da E2 (não gasta α, não elimina): se TODO vivo tem o limite
  //    superior abaixo do ganho mínimo, a iteração encerra `no-gain`.
  const fut: FutilityAssessment = assessStopFutility({
    controlId,
    candidateIds: candidates,
    scoresById,
    ...(minGainInput !== undefined ? { minGain: minGainInput } : {}),
  });
  if (fut.futile) {
    const race: RaceLookInfo = {
      method: 'none',
      kOriginal,
      eliminatedBefore,
      dropped: [],
      activeCount: candidates.length,
      alphaTested: 0,
      ...(fut.bestId ? { leaderId: fut.bestId } : {}),
      ...(fut.bestGainPp !== undefined ? { leaderGainPp: round2(fut.bestGainPp) } : {}),
      gainSource: 'reeval',
    };
    const look: RaceLookRecord = {
      ...baseLook,
      outcome: 'no-gain',
      tested: false,
      futility: true,
      alphaSpent: alphaAntes,
      ...(fut.bestId ? { bestId: fut.bestId } : {}),
      ...(fut.bestGainPp !== undefined ? { gainPp: round2(fut.bestGainPp) } : {}),
      race,
    };
    return {
      action: 'stop',
      controlId,
      ...(fut.bestId ? { bestId: fut.bestId } : {}),
      ...(fut.bestGainPp !== undefined ? { gain: round2(fut.bestGainPp) } : {}),
      reason: 'no-gain',
      meta: { ...RACE_GAIN_META, futility: true, look, race },
    };
  }

  // 2) ELIMINAÇÃO (regra 1) — aplicada ANTES do teste: os eliminados não
  //    entram no teste desta parada nem nos blocos seguintes. Não gasta α.
  const raceElim = assessRaceElimination({
    controlId,
    candidateIds: candidates,
    scoresById,
    ...(minGainInput !== undefined ? { minGain: minGainInput } : {}),
  });
  const dropped = raceElim.eliminated;
  const dropSet = new Set(dropped);
  const active = candidates.filter((id) => !dropSet.has(id));
  const method = raceTestMethod(eliminatedBefore, dropped);

  const baseRace: Omit<RaceLookInfo, 'method' | 'activeCount' | 'alphaTested'> = {
    kOriginal,
    eliminatedBefore,
    dropped: [...dropped],
    ...(raceElim.leaderId ? { leaderId: raceElim.leaderId } : {}),
    ...(raceElim.leaderGainPp !== undefined ? { leaderGainPp: round2(raceElim.leaderGainPp) } : {}),
    ...(raceElim.leaderLowerPp !== undefined ? { leaderLowerPp: round2(raceElim.leaderLowerPp) } : {}),
    ...(raceElim.leaderMinGain !== undefined ? { minGain: round2(raceElim.leaderMinGain) } : {}),
    gainSource: 'reeval',
  };
  const dropFields = dropped.length > 0 ? { drop: [...dropped] } : {};

  // 3) PARADA "SÓ FUTILIDADE" — α inalcançável: não tenta rejeitar (não gasta α),
  //    mas a eliminação acima vale para os blocos seguintes.
  if (stop.futilityOnly || active.length === 0) {
    const race: RaceLookInfo = {
      ...baseRace,
      method: 'none',
      activeCount: active.length,
      alphaTested: 0,
    };
    const outcome: IterationLookRecord['outcome'] = isFinal ? 'held' : 'continue';
    const look: RaceLookRecord = {
      ...baseLook,
      outcome,
      tested: false,
      alphaSpent: alphaAntes,
      ...(raceElim.leaderId ? { bestId: raceElim.leaderId } : {}),
      ...(raceElim.leaderGainPp !== undefined ? { gainPp: round2(raceElim.leaderGainPp) } : {}),
      race,
    };
    if (!isFinal) {
      return {
        action: 'continue',
        controlId,
        ...(raceElim.leaderId ? { bestId: raceElim.leaderId } : {}),
        reason: 'futility-only',
        ...dropFields,
        meta: { ...RACE_GAIN_META, look, race },
      };
    }
    return {
      action: 'stop',
      controlId,
      ...(raceElim.leaderId ? { bestId: raceElim.leaderId } : {}),
      ...(raceElim.leaderGainPp !== undefined ? { gain: round2(raceElim.leaderGainPp) } : {}),
      reason: 'futility-only',
      ...dropFields,
      meta: { ...RACE_GAIN_META, look, race },
    };
  }

  // 4) TESTE da parada entre os sobreviventes, com o α do método:
  //    max-T (α_k do plano) ou Bonferroni K ORIGINAL (α_k · m / K_orig via Holm).
  const alphaTested = raceAlphaForTest(method, stop.alpha, kOriginal, active.length);
  const gate = evaluateSelectionLookGate(evidence, {
    excludeContestantIds: [...eliminatedBefore, ...dropped],
    alpha: alphaTested,
    multiplicity: method === 'bonferroni' ? 'holm' : 'max-t',
    iterations: stop.mcB,
    seed: GATE_SEED + stop.index,
  });
  const pick = gate.pick;
  const pAdjusted = pick.gate?.test?.pAdjusted;
  const pRaw = pick.gate?.test?.pRaw;
  const bestId = pick.best?.id;
  const gainPp = pick.gate ? pick.gate.gainPp : round2(pick.gain);
  // Bonferroni estrito com o K ORIGINAL: o `alpha` passado ao `pickWinner`
  // (`α_k · m / K_orig` com Holm) equivale a `pRaw ≤ α_k/K_orig` para a
  // candidata mais forte; com pares ausentes a "melhor por score" pode não ser
  // a de menor p. Confere o p marginal do promovido no nível de Bonferroni
  // (se outro candidato passar, a união continua válida; não promovemos quem
  // não passou).
  let isWinner = pick.isWinner && Boolean(pick.best);
  let gateOut = pick.gate;
  if (method === 'bonferroni' && isWinner && bestId && gateOut?.test) {
    const pRawBest = gateOut.test.byContestant?.[bestId]?.pRaw;
    if (typeof pRawBest === 'number' && pRawBest > stop.alpha / kOriginal + 1e-12) {
      isWinner = false;
      gateOut = {
        ...gateOut,
        decision: gateOut.decision === 'inconclusive' ? 'inconclusive' : 'held',
        heldBy: [...(gateOut.heldBy ?? []), 'significance'],
      };
    }
  }
  const alphaSpent = alphaAntes + stop.alpha;
  const race: RaceLookInfo = { ...baseRace, method, activeCount: active.length, alphaTested };
  const baseGateLook = {
    ...baseLook,
    tested: true,
    ...(pAdjusted !== undefined ? { pAdjusted } : {}),
    ...(bestId ? { bestId } : {}),
    gainPp: round2(gainPp),
    alphaSpent,
  };

  if (isWinner && pick.best) {
    const look: RaceLookRecord = {
      ...baseGateLook,
      outcome: 'promote',
      candidateId: pick.best.id,
      race,
    };
    return {
      action: 'promote',
      candidateId: pick.best.id,
      controlId,
      bestId: pick.best.id,
      gain: gainPp,
      ...(gateOut ? { gate: gateOut } : {}),
      reason: 'promoted',
      ...dropFields,
      meta: { ...RACE_GAIN_META, look, race },
    };
  }

  if (!isFinal) {
    const look: RaceLookRecord = { ...baseGateLook, outcome: 'continue', race };
    return {
      action: 'continue',
      controlId,
      ...(bestId ? { bestId } : {}),
      gain: gainPp,
      reason: 'look',
      ...dropFields,
      meta: { ...RACE_GAIN_META, look, race },
    };
  }

  const inconclusive = pick.gate?.decision === 'inconclusive';
  const outcome: IterationLookRecord['outcome'] = inconclusive ? 'inconclusive' : 'held';
  const look: RaceLookRecord = { ...baseGateLook, outcome, race };
  return {
    action: 'stop',
    controlId,
    ...(bestId ? { bestId } : {}),
    gain: gainPp,
    ...(gateOut ? { gate: gateOut } : {}),
    reason: inconclusive ? 'inconclusive' : 'held',
    ...dropFields,
    meta: { ...RACE_GAIN_META, look, race },
  };
}

/**
 * Decide uma parada (fase `block`) ou a última parada / reaproveitamento de uma
 * parada terminal anterior (fase `final`). Mesmo contrato de blocos da E2: o
 * último bloco é adiado para a fase `final`; uma decisão terminal anterior é
 * reaproveitada sem emitir `look` duplicado.
 */
export function decideRace(evidence: SelectionEvidence): SelectionDecision {
  // K efetivo ≤ 6: a corrida NÃO é escolhida (ROADMAP §7 E3: "K = 6 desliga a
  // corrida") — devolve exatamente o comportamento da E2. O seletor já evita
  // a política com `perIteration ≤ 6`; isto cobre a fonte que devolveu menos
  // candidatos que o teto configurado.
  const kEfetivo = evidence.contestants.filter((c) => c.id !== evidence.controlId).length;
  if (kEfetivo <= TECHNIQUES_PER_ITERATION.max) return decideSequential(evidence);
  const layout = raceLayoutForEvidence(evidence);
  if (layout.plan.issues.length > 0) {
    throw new Error(`sampling.looks inválido (corrida): ${layout.plan.issues.join('; ')}`);
  }
  const stops = effectiveRaceStops(layout);
  if (stops.length === 0) {
    return { action: 'stop', controlId: evidence.controlId, reason: 'no-scenarios' };
  }
  if (evidence.phase === 'final') {
    const terminal = terminalDecision(evidence.decisions);
    if (terminal) return reuseTerminal(terminal);
  }
  const blockIndex = evidence.phase === 'final' ? stops.length - 1 : evidence.blockIndex;
  const stop = stops[blockIndex];
  if (!stop) {
    if (evidence.phase === 'block') return { action: 'continue', controlId: evidence.controlId };
    return decideRaceAtStop(evidence, stops[stops.length - 1]!, layout, stops.length - 1);
  }
  return decideRaceAtStop(evidence, stop, layout, blockIndex);
}

/** Plano de blocos da política de corrida (partição exata de 0..stageCount−1). */
export function planRace(input: SelectionPlanInput): SelectionPlan {
  // K efetivo ≤ 6 → plano da E2 (os blocos são os mesmos; só o α difere).
  if (input.candidateIds.filter((id) => id !== input.controlId).length <= TECHNIQUES_PER_ITERATION.max) {
    return planSequential(input);
  }
  const layout = buildSequentialLayout(
    input.stageCount,
    input.iteration,
    raceLooksConfig(input.config) as SequentialConfig,
  );
  if (layout.plan.issues.length > 0) {
    throw new Error(`sampling.looks inválido (corrida): ${layout.plan.issues.join('; ')}`);
  }
  return { blocks: layout.blocks };
}

/** Política `race` (registrada em `policies/index.ts`; K > 6 e looks ≠ off). */
export const racePolicy: SelectionPolicy = {
  id: RACE_POLICY_ID,
  plan: planRace,
  decide: decideRace,
};

// Reexports de conveniência para o laboratório (gateLab/race.ts) e testes.
export {
  assessStopFutility,
  buildSequentialLayout,
  planLooks,
  type FutilityAssessment,
  type LookPlan,
  type LookStop,
  type SequentialLayout,
};
