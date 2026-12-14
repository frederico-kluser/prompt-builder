// E1 — PERFIS DE RIGOR E PLANEJADOR (ROADMAP.md §3, §6 e §7 E1).
//
// O usuário não escolhe um número de rodadas: escolhe o **menor ganho que quer
// certificar** (`rigor`) e, se quiser, sobrepõe o alvo (`sampling.targetDeltaPp`).
// Este módulo PURO traduz isso no plano resolvido da sessão/run:
//
//   • perfil (`rapido` | `padrao` | `rigoroso` | `exaustivo`) e rótulo
//     (`exploratorio` | `confirmatorio`);
//   • cenários de SELEÇÃO e de HOLDOUT (o teto do perfil vence, menos dados
//     disponíveis ou `sampling.maxScenarios`; campo explícito vence o perfil);
//   • paradas pré-registradas (fala com `planLooks` da E2; `sampling.looks`
//     explícito vence; `'off'` = 1 parada/fixed-n);
//   • variantes por iteração (até 6; 8/12 com a corrida da E3 quando liberada e
//     aprovada no portão de evidência);
//   • juiz (único por default; júri só quando o painel está configurado ou a J5
//     mediu ganho + o painel da J6 está liberado);
//   • P(validar) do ganho-alvo: SIMULAÇÃO com o núcleo do laboratório da F1
//     (`src/engine/gateLab/`), semente fixa, 1.000 ensaios e o ruído do usuário
//     (F3). Para vereditos binários a dispersão da diferença cresce com o
//     próprio ganho — por isso simulamos em vez de usar σd fixo;
//   • custo mínimo (para na 1ª parada) e máximo (`attachRigorCost`, em
//     `estimate.ts`, para não arrastar o estimador para o bundle do web);
//   • aviso quando o custo máximo passa do teto diário da máquina;
//   • `shortfall` quando o dado disponível não paga o alvo (não é erro: o plano
//     diz o menor ganho certificável com o que existe);
//   • `pending`: chave que o perfil quer e ainda está em `PENDING_FEATURES` (ou
//     num portão de evidência) sai como "pendente (task X)" e NÃO é aplicada.
//
// A tabela de perfis é DADO (`RIGOR_PROFILES_TABLE`), uma linha por perfil. O
// resolvedor não conhece "rigoroso" por nome: lê a linha. Quando a task dona
// libera uma chave (sai de `PENDING_FEATURES`), o perfil passa a aplicá-la sem
// edição aqui — o teste com tabela de pendências falsa prova os dois lados.
//
// Sem `rigor` (e sem `sampling.targetDeltaPp`) o plano é INATIVO: patch vazio,
// sem simulação, sem custo, sem mudança de comportamento — record e saída de
// `main`, byte a byte. Com `rigor`, o patch resolvido (`plan.apply`) é o que o
// CLI e o treinador usam para rodar/estimar/reproduzir exatamente o plano.
//
// Puro (sem Node, sem CLI, sem disco): roda no Node e no bundle do navegador
// (shim `web/src/engine/rigor.ts`).

import { z } from 'zod';
import { bestOfKTest, GATE_ALPHA, resolveMinGain } from './bestOfK.js';
import {
  HOLDOUT_ALPHA,
  HOLDOUT_RATIO_DEFAULT,
  HOLDOUT_RATIO_MAX,
  MIN_HOLDOUT_SCENARIOS,
  splitHoldout,
} from '../holdout.js';
import { MIN_PAIRS, signFlipTest, type PairScore } from '../stats.js';
import {
  RACE_ENABLED,
  pickReevalMinibatch,
  reevalDecision,
  selectionMinibatchSize,
} from './trainingPolicy.js';
import { planLooks } from './training/sequentialPolicy.js';
import {
  createLabSessionFromResolved,
  mixSeed,
  resolveLabModel,
  resolveLabSessionSpec,
  trialSeedOf,
} from './gateLab/index.js';
import { PENDING_FEATURES } from './featureGate.js';
import { DECISION_MODEL_DEFAULT } from './judgeEngine.js';
import {
  STAGE_COUNT_MAX,
  configuredMaxScenarios,
  resolveStageCount,
  stageCountIssues,
  type StageCountIssue,
} from './stageCount.js';
import { SESSION_OUTCOME_POWER } from './sessionDecision.js';
import type {
  HoldoutPlanConfig,
  RigorProfile,
  RunConfig,
  RunMode,
  SamplingConfig,
  StageSpec,
  TrainingCandidatesConfig,
} from '../types.js';

// ---------------------------------------------------------------------------
// Tabela de perfis (§3 do ROADMAP) — DADO, uma linha por perfil
// ---------------------------------------------------------------------------

/** Rótulo que o resultado pode carregar: exploratório ou confirmatório. */
export type RigorLabel = 'exploratorio' | 'confirmatorio';

/** Chaves que um perfil deseja e que só valem quando a task dona libera. */
export type RigorDesiredKeyId =
  | 'looks'
  | 'holdout-pinned'
  | 'race'
  | 'jury'
  | 'shadow'
  | 'repeats';

/** Uma linha da tabela de perfis. */
export interface RigorProfileRow {
  profile: RigorProfile;
  label: RigorLabel;
  /**
   * Menor ganho que o perfil tenta certificar (p.p.). `null` = nenhum (o perfil
   * `rapido` roda o configurado, como hoje).
   */
  targetDeltaPp: number | null;
  /**
   * Teto de cenários ancorados do perfil. `null` = o configurado, como hoje.
   * Acima de 50 exige cenários ancorados (o teto sintético não sobe).
   */
  scenarios: number | null;
  /** Paradas pré-registradas do perfil (1 = fixed-n, sem paradas). */
  stops: number;
  /** Variantes por iteração: teto de hoje (6) e faixa com a corrida (E3). */
  variants: { default: number; min: number; max: number };
  /** Juiz do perfil: único ou júri (júri só com evidência/portão). */
  judge: 'single' | 'jury';
  /** Chaves que o perfil quer (aplicadas se liberadas; senão "pendente"). */
  keys: readonly RigorDesiredKeyId[];
}

/**
 * Tabela de perfis (§3 do ROADMAP) — UMA LINHA POR PERFIL.
 *
 * - `rapido`: exploratório; nenhum ganho-alvo; cenários do config; 1 parada;
 *   até 6 variantes; juiz único. É o default quando `rigor` está ausente.
 * - `padrao`: 15 pp, teto 200, 3 paradas, até 6 variantes, juiz único.
 * - `rigoroso`: 10 pp, teto 400, 4 paradas, 8–12 variantes COM corrida (até 6
 *   enquanto a E3 não libera/passa no portão), juiz único ou júri de 3 se a J5
 *   medir ganho.
 * - `exaustivo`: 5 pp, teto 1.600, 4 paradas, 12–24 variantes com corrida (até
 *   6 enquanto pendente), o de `rigoroso` + auditoria contínua do juiz (J8) e
 *   repetições (E4).
 *
 * "Variantes" do perfil: `default` é o que roda sem a corrida; `min`/`max` são
 * a faixa com a corrida (o perfil pede o mínimo da faixa — 8 / 12 — e o usuário
 * pode subir até `max` pelo campo explícito).
 */
export const RIGOR_PROFILES_TABLE: Readonly<Record<RigorProfile, RigorProfileRow>> = {
  rapido: {
    profile: 'rapido',
    label: 'exploratorio',
    targetDeltaPp: null,
    scenarios: null,
    stops: 1,
    variants: { default: 6, min: 6, max: 6 },
    judge: 'single',
    keys: [],
  },
  padrao: {
    profile: 'padrao',
    label: 'confirmatorio',
    targetDeltaPp: 15,
    scenarios: 200,
    stops: 3,
    variants: { default: 6, min: 6, max: 6 },
    judge: 'single',
    keys: ['looks', 'holdout-pinned'],
  },
  rigoroso: {
    profile: 'rigoroso',
    label: 'confirmatorio',
    targetDeltaPp: 10,
    scenarios: 400,
    stops: 4,
    variants: { default: 6, min: 8, max: 12 },
    judge: 'jury',
    keys: ['looks', 'holdout-pinned', 'race', 'jury'],
  },
  exaustivo: {
    profile: 'exaustivo',
    label: 'confirmatorio',
    targetDeltaPp: 5,
    scenarios: 1600,
    stops: 4,
    variants: { default: 6, min: 12, max: 24 },
    judge: 'jury',
    keys: ['looks', 'holdout-pinned', 'race', 'jury', 'shadow', 'repeats'],
  },
};

/** Perfis válidos (ordem canônica). */
export const RIGOR_PROFILES: readonly RigorProfile[] = ['rapido', 'padrao', 'rigoroso', 'exaustivo'];

/** Schema único de `rigor` (arena-config@1 e RunConfig cru). */
export const rigorProfileSchema = z.enum(
  ['rapido', 'padrao', 'rigoroso', 'exaustivo'],
  "deve ser 'rapido', 'padrao', 'rigoroso' ou 'exaustivo'",
);

/** Schema único de `sampling.targetDeltaPp` (ganho-alvo em p.p., 1..50). */
export const targetDeltaPpSchema = z
  .number('sampling.targetDeltaPp deve ser número')
  .min(1, 'sampling.targetDeltaPp deve ser ao menos 1')
  .max(50, 'sampling.targetDeltaPp não pode passar de 50');

/** `true` se o valor é um perfil de rigor conhecido. */
export function isRigorProfile(v: unknown): v is RigorProfile {
  return typeof v === 'string' && (RIGOR_PROFILES as readonly string[]).includes(v);
}

/** Rótulo do perfil (default `rapido` → exploratório). */
export function rigorLabelOf(profile: RigorProfile | undefined): RigorLabel {
  return (profile && RIGOR_PROFILES_TABLE[profile]?.label) || 'exploratorio';
}

/** Metadados de cada chave desejada: caminho no config, rótulo, task dona. */
export const RIGOR_KEY_META: Readonly<
  Record<RigorDesiredKeyId, { path: string; label: string; task: string }>
> = {
  looks: { path: 'sampling.looks', label: 'paradas pré-registradas', task: 'E2' },
  'holdout-pinned': { path: 'training.holdout', label: 'holdout pinado', task: 'D4' },
  race: { path: 'training.candidates.perIteration', label: 'corrida de candidatos', task: 'E3' },
  jury: { path: 'judging.decision.panel', label: 'júri', task: 'J6' },
  shadow: { path: 'judging.decision.shadow', label: 'auditoria contínua do juiz', task: 'J8' },
  repeats: { path: 'sampling.repeats', label: 'repetições por cenário', task: 'E4' },
};

/**
 * PORTÕES DE EVIDÊNCIA (ROADMAP §3): a corrida só liga se o laboratório da E3
 * mostrar ganho no regime novo; o júri só entra num perfil se a J5 medir ganho
 * sobre o juiz único. Enquanto `satisfied` for `false`, o perfil mostra a chave
 * como "pendente (task)" e roda SEM ela (até 6 variantes e juiz único).
 *
 * É o ÚNICO lugar que representa o resultado do portão; a liberação da chave em
 * `PENDING_FEATURES` (task dona) é verificada ANTES: se a chave ainda está
 * pendente, o plano cita a task da pendência (ex.: júri → "pendente (J6)").
 * Quando o portão aprovar, o dono marca `satisfied: true` (e, no júri, os
 * membros medidos em `members`).
 */
export interface RigorEvidenceGates {
  race: { task: string; satisfied: boolean };
  jury: { task: string; satisfied: boolean; members?: readonly string[] };
}

export const RIGOR_EVIDENCE_GATES: RigorEvidenceGates = {
  // E3 mediu H4/H5/H6/FWER no laboratório e aprovou a corrida (RACE_ENABLED).
  race: { task: 'E3', satisfied: RACE_ENABLED },
  // J5 (campanha do juiz) ainda não mediu ganho do júri sobre o juiz único;
  // o painel da J6 está liberado, mas o perfil só o usa quando a J5 aprovar
  // (e informar os membros medidos em `members`).
  jury: { task: 'J5', satisfied: false },
};

/** Tabela mínima de pendências que o resolvedor consulta (injetável em teste). */
export type RigorPendingTable = Readonly<Record<string, { task: string }>>;

// ---------------------------------------------------------------------------
// Ruído (F3) → parâmetros do laboratório
// ---------------------------------------------------------------------------

/** Ruído do usuário que o planejador recebe (F3/piloto); ausente = padrão. */
export interface RigorNoiseInput {
  /** σd com limite superior do IC (escala 0–1). */
  sigmaD?: number;
  /**
   * Taxa de troca teste-reteste medida (0–1). Quando presente vence o σd:
   * é exatamente o `retestFlip` do gerador do laboratório.
   */
  swapRate?: number;
  /** Origem da evidência (`fallback` = tabela antiga; `default` = padrão §1). */
  source?: 'pilot' | 'measured' | 'history' | 'fallback' | 'default';
  /** Data ISO da evidência (perfil/histórico/piloto). */
  date?: string;
  /** Pares efetivos que sustentaram o número. */
  pairs?: number;
  /** Chave do perfil `noise`, quando houver. */
  key?: string;
  /** Acerto médio observado da base no laboratório (default 0,79 — §1). */
  baseAccuracy?: number;
}

/** Ruído resolvido para a simulação. */
export interface ResolvedRigorNoise {
  /** σd usado (escala 0–1). */
  sigmaD: number;
  /** Taxa de troca teste-reteste (`retestFlip` do laboratório). */
  retestFlip: number;
  /**
   * A MESMA taxa de troca no vocabulário de entrada (`swapRate`): o plano a
   * grava em `plan.noise` para a re-resolução (`runs reproduce`) reproduzir a
   * simulação byte a byte sem depender de `sqrt(σd²)` voltar a `σd²`.
   */
  swapRate: number;
  /** Acerto médio observado da base (0–1). */
  baseAccuracy: number;
  /** Origem efetiva. */
  source: 'pilot' | 'measured' | 'history' | 'fallback' | 'default';
  /** Texto PT-BR da origem (para o plano). */
  origin: string;
  date?: string;
  pairs?: number;
  key?: string;
  /** Avisos da conversão (ex.: ruído acima do representável). */
  warnings: string[];
}

/** Ruído padrão do laboratório (§1): troca 6,4% (σd ≈ 0,25), base 79%. */
export const RIGOR_DEFAULT_BASE_ACCURACY = 0.79;
export const RIGOR_DEFAULT_RETEST_FLIP = 0.064;
export const RIGOR_DEFAULT_SIGMA_D = Math.sqrt(RIGOR_DEFAULT_RETEST_FLIP);

/**
 * Converte o ruído do usuário nos parâmetros do gerador do laboratório.
 *
 * Para vereditos binários, a variância da diferença pareada entre duas
 * execuções do MESMO prompt é exatamente a taxa de troca `r` (a diferença é
 * 0/±1; P(≠0) = r), logo `σd = √r` ⇔ `r = σd²`. É essa a ponte F3 → F1: o σd
 * medido do perfil `noise` vira a troca teste-reteste da simulação (e, quando o
 * chamador já tem a troca medida, ela é usada direto). Sem ruído medido, vale
 * o padrão do laboratório (§1) — que é o "ruído padrão" com que os tetos de
 * §3 foram calibrados (400/+10 → ~85%). O `fallback` σd = 0,5 da tabela
 * antiga NÃO é usado como padrão do planejador: ele foi explicitamente
 * substituído pelo medido (A9).
 */
export function resolveRigorNoise(input?: RigorNoiseInput | null): ResolvedRigorNoise {
  const warnings: string[] = [];
  const baseAccuracy =
    typeof input?.baseAccuracy === 'number' &&
    Number.isFinite(input.baseAccuracy) &&
    input.baseAccuracy > 0 &&
    input.baseAccuracy < 1
      ? input.baseAccuracy
      : RIGOR_DEFAULT_BASE_ACCURACY;
  // Limite físico do gerador binário: o acerto observado precisa estar em
  // [f, 1−f]. f_max = min(base, 1−base); a troca máxima é 2·f_max·(1−f_max).
  const fMax = Math.min(baseAccuracy, 1 - baseAccuracy);
  const flipMax = 2 * fMax * (1 - fMax);

  let source: ResolvedRigorNoise['source'] = 'default';
  let sigmaD = RIGOR_DEFAULT_SIGMA_D;
  let retestFlip = RIGOR_DEFAULT_RETEST_FLIP;
  let origin = 'padrão do laboratório (§1)';

  if (input) {
    const src = input.source ?? 'default';
    const hasSwap = typeof input.swapRate === 'number' && Number.isFinite(input.swapRate) && input.swapRate >= 0;
    const hasSigma = typeof input.sigmaD === 'number' && Number.isFinite(input.sigmaD) && input.sigmaD >= 0;
    if (hasSwap || hasSigma) {
      source = src;
      if (hasSwap) {
        retestFlip = Math.min(input.swapRate as number, 0.5);
        sigmaD = Math.sqrt(retestFlip);
      } else {
        sigmaD = Math.min(1, input.sigmaD as number);
        retestFlip = sigmaD * sigmaD;
      }
      const detalhes = [
        input.pairs !== undefined ? `n=${input.pairs}` : undefined,
        input.date ? `data: ${input.date.slice(0, 10)}` : undefined,
      ].filter((x): x is string => x !== undefined);
      const rotulo: Record<ResolvedRigorNoise['source'], string> = {
        pilot: 'run-piloto (limite superior do IC)',
        measured: 'perfil `noise` medido',
        history: 'histórico de sessões gravadas',
        fallback: 'tabela σd da F3 (sem perfil/histórico)',
        default: 'padrão do laboratório (§1)',
      };
      origin = source === 'default'
        ? 'padrão do laboratório (§1)'
        : `${rotulo[source]}${detalhes.length ? ` (${detalhes.join('; ')})` : ''}`;
    }
  }

  if (retestFlip > flipMax) {
    const antes = retestFlip;
    retestFlip = flipMax;
    sigmaD = Math.sqrt(retestFlip);
    warnings.push(
      `ruído medido acima do representável no laboratório binário (troca ${(antes * 100).toFixed(1)}% > ` +
        `${(flipMax * 100).toFixed(1)}% com base ${(baseAccuracy * 100).toFixed(0)}%): usando troca ${(retestFlip * 100).toFixed(1)}%`,
    );
  }
  return {
    sigmaD,
    retestFlip,
    swapRate: retestFlip,
    baseAccuracy,
    source,
    origin,
    ...(input?.date ? { date: input.date } : {}),
    ...(input?.pairs !== undefined ? { pairs: input.pairs } : {}),
    ...(input?.key ? { key: input.key } : {}),
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Simulação do gate (núcleo da F1) — P(validar) do ganho-alvo
// ---------------------------------------------------------------------------

/** Semente padrão do planejador (fixa: determinismo do plano). */
export const RIGOR_PLAN_SEED = 20261214;
/** Ensaios da simulação publicada no plano (critério da E1). */
export const RIGOR_PLAN_TRIALS = 1000;
/**
 * B do Monte Carlo do gate na simulação. O `fixedN` do laboratório usa 10.000
 * permutações (caro demais para 1.000 ensaios em tempo de execução); o
 * planejador usa 300 e FORÇA o caminho Monte Carlo (`exactCap: 0`) — a
 * enumeração exata do max-T pode visitar até 2^20 vetores por ensaio. O poder
 * observado reproduz a tabela §1 dentro de ~2 p.p. (400/+10 K=6: 85%).
 */
export const RIGOR_PLAN_MC_GATE = 150;
/** B do Monte Carlo do holdout (o p exato é usado quando o número de padrões cabe). */
export const RIGOR_PLAN_MC_HOLD = 100;
/** Sal da semente do minibatch de reavaliação (o mesmo do `fixedN`). */
const REEVAL_SEED_SALT = 0x52454556;

interface SimBase {
  n: number;
  K: number;
  retestFlip: number;
  baseAccuracy: number;
  holdoutRatio: number;
}

interface SimResult {
  pValidated: number;
  pGate: number;
  trials: number;
  seed: number;
  feasible: boolean;
}

const simKey = (b: SimBase, deltaPp: number, trials: number, mcGate: number): string =>
  `${b.n}|${b.K}|${deltaPp}|${b.retestFlip}|${b.baseAccuracy}|${b.holdoutRatio}|${trials}|${mcGate}`;

/**
 * B do Monte Carlo do gate conforme o n. Acima de 800 cenários o gate é quase
 * sempre 1 e 300 permutações × 1.000 ensaios custaria segundos de dry-run; 100
 * mantém o P(validar) dentro de ~1 p.p. do B=300 (medido em n=1.600/+5).
 */
function mcGateFor(n: number): number {
  if (n > 800) return 40;
  if (n > 400) return 70;
  return RIGOR_PLAN_MC_GATE;
}

/**
 * B do gate nas SONDAS (busca do certificável e do neededScenarios): menos
 * ensaios e menos permutações; o valor publicado de P(validar) continua com o
 * `mcGateFor(n)` cheio. A precisão de 1–2 p.p. basta para achar o delta/n.
 */
function probeMcGateFor(n: number): number {
  if (n > 800) return 40;
  if (n > 400) return 60;
  return 100;
}

const meanScorePp = (scores: readonly PairScore[]): number => {
  let sum = 0;
  let n = 0;
  for (const s of scores) {
    if (typeof s === 'number' && Number.isFinite(s)) {
      sum += s;
      n += 1;
    }
  }
  return n > 0 ? (sum / n) * 100 : 0;
};

/**
 * Um ensaio da simulação: a MESMA sequência do `fixedN` do laboratório
 * (seleção → gate max-T → reavaliação limpa → holdout), com o gate em Monte
 * Carlo de B fixo e o p do holdout pelo `signFlipTest` (exato quando cabe).
 */
function onePlanTrial(
  source: {
    selectionScenarios: readonly number[];
    holdoutScenarios: readonly number[];
    candidateIds: readonly string[];
    reveal: (
      indices: readonly number[],
      onReveal?: (r: { scenario: number; control: PairScore; candidates: readonly PairScore[] }) => void,
    ) => unknown;
    seed: number;
  },
  mcGate: number,
  mcHold: number,
): { gate: boolean; validated: boolean } {
  const selection = source.selectionScenarios;
  const candidates = source.candidateIds;
  const K = candidates.length;
  if (K < 1 || selection.length === 0) return { gate: false, validated: false };

  const control: PairScore[] = [];
  const cands: PairScore[][] = candidates.map(() => []);
  for (const scenario of selection) {
    const revs = source.reveal([scenario]) as { control: PairScore; candidates: readonly PairScore[] }[];
    const rev = revs[0];
    if (!rev) continue;
    control.push(rev.control);
    for (let k = 0; k < K; k += 1) cands[k]!.push(rev.candidates[k] ?? null);
  }

  // Melhor candidata pela média do judge-score (a mesma ordenação do gate).
  let bestIdx = 0;
  let bestScore = -Infinity;
  for (let k = 0; k < K; k += 1) {
    const s = meanScorePp(cands[k]!);
    if (s > bestScore) {
      bestScore = s;
      bestIdx = k;
    }
  }

  const test = bestOfKTest(control, cands, {
    iterations: mcGate,
    seed: source.seed,
    exactCap: 0,
  });
  const gainPp = (test.meanDiff[bestIdx] ?? Number.NaN) * 100; // 0–1 → p.p.
  const pAdj = test.pAdjusted[bestIdx] ?? 1;
  const nEf = test.nEfetivo[bestIdx] ?? 0;
  const minGain = resolveMinGain(undefined, nEf).minGain;
  const gate = nEf > 0 && Number.isFinite(gainPp) && gainPp >= minGain - 1e-9 && pAdj <= GATE_ALPHA;
  if (!gate) return { gate: false, validated: false };

  // Reavaliação limpa: minibatch de seleção com respostas NOVAS (strict gain).
  const minibatch = pickReevalMinibatch(selection, mixSeed(source.seed, REEVAL_SEED_SALT));
  const rc: PairScore[] = [];
  const rb: PairScore[] = [];
  for (const scenario of minibatch) {
    const revs = source.reveal([scenario]) as { control: PairScore; candidates: readonly PairScore[] }[];
    const rev = revs[0];
    if (!rev) continue;
    rc.push(rev.control);
    rb.push(rev.candidates[bestIdx] ?? null);
  }
  if (!reevalDecision(rc, rb).confirmed) return { gate: true, validated: false };

  // Holdout: o ÚNICO p que libera "validado".
  const holdout = source.holdoutScenarios;
  if (holdout.length < MIN_HOLDOUT_SCENARIOS) return { gate: true, validated: false };
  const hc: PairScore[] = [];
  const hb: PairScore[] = [];
  for (const scenario of holdout) {
    const revs = source.reveal([scenario]) as { control: PairScore; candidates: readonly PairScore[] }[];
    const rev = revs[0];
    if (!rev) continue;
    hc.push(rev.control);
    hb.push(rev.candidates[bestIdx] ?? null);
  }
  const diffs: number[] = [];
  let sum = 0;
  for (let i = 0; i < hc.length; i += 1) {
    const a = hc[i];
    const b = hb[i];
    if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) continue;
    diffs.push(b - a);
    sum += b - a;
  }
  if (diffs.length < MIN_PAIRS) return { gate: true, validated: false };
  const testHold = signFlipTest(diffs, { iterations: mcHold, seed: source.seed });
  return {
    gate: true,
    validated: testHold.pGreater <= HOLDOUT_ALPHA && sum / diffs.length > 0,
  };
}

/**
 * P(validar) para (n, K, delta, ruído, holdoutRatio) por simulação com semente
 * derivada dos parâmetros (determinística). `feasible: false` quando o ganho
 * pedido passa do máximo observável do canal (base + ruído) — o chamador trata
 * como P = 0, nunca como erro.
 */
function runSimulation(
  base: SimBase,
  deltaPp: number,
  trials: number,
  cache: Map<string, SimResult>,
  mcGateOverride?: number,
): SimResult {
  const mcGate = mcGateOverride ?? mcGateFor(base.n);
  const key = simKey(base, deltaPp, trials, mcGate);
  const cached = cache.get(key);
  if (cached) return cached;
  let spec: ReturnType<typeof resolveLabSessionSpec>;
  try {
    spec = resolveLabSessionSpec({
      n: base.n,
      K: base.K,
      effectVariants: 1,
      deltaPp,
      baseAccuracy: base.baseAccuracy,
      retestFlip: base.retestFlip,
      holdoutRatio: base.holdoutRatio,
      verdicts: 'binary',
    });
  } catch {
    const infeasible: SimResult = { pValidated: 0, pGate: 0, trials, seed: 0, feasible: false };
    cache.set(key, infeasible);
    return infeasible;
  }
  // Sem holdout (n < 20 ou holdoutRatio 0) nada é "validado" — e a simulação
  // não precisa rodar: a taxa é exatamente 0.
  if (spec.n < 20 || spec.holdoutRatio === 0) {
    const r: SimResult = { pValidated: 0, pGate: 0, trials, seed: spec.seed, feasible: true };
    cache.set(key, r);
    return r;
  }
  let validated = 0;
  let gate = 0;
  for (let t = 0; t < trials; t += 1) {
    const session = createLabSessionFromResolved(spec, trialSeedOf(spec.seed, t));
    const r = onePlanTrial(session, mcGate, RIGOR_PLAN_MC_HOLD);
    if (r.gate) gate += 1;
    if (r.validated) validated += 1;
  }
  const out: SimResult = {
    pValidated: trials > 0 ? validated / trials : 0,
    pGate: trials > 0 ? gate / trials : 0,
    trials,
    seed: spec.seed,
    feasible: true,
  };
  cache.set(key, out);
  return out;
}

/** Máximo Δ observável (p.p.) no canal binário com a base e a troca dadas. */
function maxObservableDeltaPp(baseAccuracy: number, retestFlip: number): number {
  try {
    const probe = resolveLabSessionSpec({
      n: 20,
      K: 1,
      effectVariants: 1,
      deltaPp: 0,
      baseAccuracy,
      retestFlip,
      holdoutRatio: 0,
      verdicts: 'binary',
    });
    return resolveLabModel(probe).maxDeltaPp;
  } catch {
    return 0;
  }
}

/** Exporta a simulação para testes/auditoria (determinística). */
export function simulateRigorValidation(args: {
  n: number;
  K: number;
  deltaPp: number;
  noise?: RigorNoiseInput | null;
  holdoutRatio?: number;
  trials?: number;
}): SimResult {
  const rn = resolveRigorNoise(args.noise);
  const base: SimBase = {
    n: Math.max(1, Math.floor(args.n)),
    K: Math.max(1, Math.floor(args.K)),
    retestFlip: rn.retestFlip,
    baseAccuracy: rn.baseAccuracy,
    holdoutRatio: clamp(args.holdoutRatio ?? HOLDOUT_RATIO_DEFAULT, 0, HOLDOUT_RATIO_MAX),
  };
  return runSimulation(base, args.deltaPp, Math.max(1, Math.floor(args.trials ?? RIGOR_PLAN_TRIALS)), new Map());
}

/** Trials dos sondamentos de busca (menos que os 1.000 do alvo publicado). */
function probeTrialsFor(n: number): number {
  if (n <= 120) return 100;
  if (n <= 400) return 80;
  if (n <= 800) return 50;
  return 30;
}

interface SearchOutcome {
  deltaPp: number | null;
  pValidated: number | null;
  meetsPower: boolean;
  neededScenarios: number | null;
}

/**
 * Acha o MENOR ganho certificável com o dado disponível:
 * - menor delta inteiro (1..50, limitado ao máximo observável) com P(validar)
 *   ≥ `targetPower` (80%);
 * - se nenhum delta alcança o poder-alvo (ex.: 120 cenários), devolve o maior
 *   delta observável com a sua P(validar) — e `meetsPower: false`;
 * - `neededScenarios`: quantos cenários o ALVO pediria para chegar a 80%
 *   (busca binária em n; `null` se nem 5.000 cenários bastam).
 *
 * A busca usa sondas com menos ensaios (`probeTrialsFor`) e reusa o resultado
 * completo no delta-alvo quando ele é inteiro — o valor publicado de P(validar)
 * continua sendo o de 1.000 ensaios.
 */
function searchCertifiable(
  base: SimBase,
  targetDeltaPp: number,
  targetPower: number,
  pAtTarget: number,
  maxObservable: number,
  cache: Map<string, SimResult>,
): SearchOutcome {
  const probeTrials = probeTrialsFor(base.n);
  const probeGate = probeMcGateFor(base.n);
  const probe = (deltaPp: number, trials = probeTrials): SimResult =>
    runSimulation(base, deltaPp, trials, cache, probeGate);

  // `neededScenarios` para o alvo (quando a P(validar) atual fica abaixo do alvo).
  let neededScenarios: number | null = base.n;
  if (!(pAtTarget >= targetPower)) {
    if (targetDeltaPp > maxObservable + 1e-9) {
      neededScenarios = null; // ganho acima do máximo observável em qualquer n
    } else {
      const neededTrials = 30;
      const probeN = (n: number): number =>
        runSimulation({ ...base, n }, targetDeltaPp, neededTrials, cache, probeMcGateFor(n)).pValidated;
      const MAX_N = 5000;
      let prevN = base.n;
      let hiN: number | null = null;
      for (let mult = 1.5; base.n * mult < MAX_N; mult *= 1.6) {
        const cand = Math.round(base.n * mult);
        if (cand <= prevN) continue;
        if (probeN(cand) >= targetPower) {
          hiN = cand;
          break;
        }
        prevN = cand;
      }
      if (hiN === null) {
        if (prevN < MAX_N && probeN(MAX_N) >= targetPower) hiN = MAX_N;
      }
      if (hiN === null) {
        neededScenarios = null;
      } else {
        let lo = prevN;
        let hi = hiN;
        while (lo + 1 < hi) {
          const mid = Math.floor((lo + hi) / 2);
          if (probeN(mid) >= targetPower) hi = mid;
          else lo = mid;
        }
        neededScenarios = hi;
      }
    }
  }

  if (base.n < 20 || base.holdoutRatio === 0 || !(maxObservable >= 1)) {
    return { deltaPp: null, pValidated: null, meetsPower: false, neededScenarios };
  }
  const hi = Math.min(50, Math.floor(maxObservable + 1e-9));
  if (hi < 1) return { deltaPp: null, pValidated: null, meetsPower: false, neededScenarios };

  const pAt = (d: number): number => {
    // O alvo inteiro tem medição completa (1.000 ensaios): usa ela.
    if (Number.isInteger(targetDeltaPp) && d === targetDeltaPp && d <= hi) return pAtTarget;
    return probe(d).pValidated;
  };

  // Caminho 1: o alvo (dentro do observável) já atinge o poder → certificável
  // é ≤ alvo; busca o menor delta em [1, alvo].
  if (targetDeltaPp <= hi && pAtTarget >= targetPower) {
    let lo = 1;
    let h = Math.min(hi, Math.floor(targetDeltaPp));
    if (h < 1) h = 1;
    while (lo < h) {
      const mid = Math.floor((lo + h) / 2);
      if (pAt(mid) >= targetPower) h = mid;
      else lo = mid + 1;
    }
    while (lo > 1 && pAt(lo - 1) >= targetPower) lo -= 1;
    return { deltaPp: lo, pValidated: pAt(lo), meetsPower: true, neededScenarios };
  }

  // Caminho 2: o alvo não atinge (ou está acima do observável). Se o máximo
  // observável alcança o poder, busca em [1, hi]; senão devolve o máximo
  // observável com a P que ele tem (não há ganho certificável a 80%).
  const pHi = pAt(hi);
  if (pHi < targetPower) {
    return { deltaPp: hi, pValidated: pHi, meetsPower: false, neededScenarios };
  }
  let lo = 1;
  let h = hi;
  while (lo < h) {
    const mid = Math.floor((lo + h) / 2);
    if (pAt(mid) >= targetPower) h = mid;
    else lo = mid + 1;
  }
  while (lo > 1 && pAt(lo - 1) >= targetPower) lo -= 1;
  return { deltaPp: lo, pValidated: pAt(lo), meetsPower: true, neededScenarios };
}

// ---------------------------------------------------------------------------
// Resolução do plano
// ---------------------------------------------------------------------------

/** Forma mínima do config que o resolvedor lê (RunConfig ou objeto de teste). */
export interface RigorConfigInput {
  mode?: RunMode;
  stages?: number;
  customStages?: readonly StageSpec[];
  scenarioSeed?: readonly StageSpec[];
  rigor?: RigorProfile;
  sampling?: SamplingConfig;
  holdoutRatio?: number;
  holdout?: HoldoutPlanConfig;
  candidates?: TrainingCandidatesConfig;
  decisionJudge?: {
    decisionModelId?: string;
    panel?: readonly string[];
    shadow?: string;
    shadowRate?: number;
  } | null;
  judgeEngine?: 'decision' | 'llm';
  judgeModelIds?: readonly string[];
  techniqueIds?: readonly string[];
  manualVariants?: readonly { label?: string; systemPrompt?: string }[];
  promptOptimization?: boolean;
  iterations?: number;
  competitorModelIds?: readonly string[];
  competitorConfigs?: readonly unknown[];
}

/** Opções do resolvedor (injeção de dependência para teste e CLI). */
export interface RigorResolveOptions {
  /** Tabela de pendências (default `PENDING_FEATURES`). Falsa no teste de chave pendente. */
  pending?: RigorPendingTable;
  /** Portões de evidência (default `RIGOR_EVIDENCE_GATES`). */
  evidence?: RigorEvidenceGates;
  /** Ensaios da simulação publicada (default 1.000). */
  trials?: number;
  /** Poder-alvo do planejamento (default 0,80). */
  targetPower?: number;
  /** Motivo extra para não simular (ex.: validação de config). */
  skipSimulation?: boolean;
}

/** Plano de cenários resolvido. */
export interface RigorScenariosPlan {
  total: number;
  selection: number;
  holdout: number;
  /** Pedido pelo perfil (ou o configurado no `rapido`). */
  requested: number;
  /** Cenários ancorados disponíveis (biblioteca/lista); `null` = sintético. */
  available: number | null;
  /** `sampling.maxScenarios` efetivo, quando presente. */
  maxScenarios?: number;
  synthetic: boolean;
  /** O patch corta a lista/seed pinada para caber no teto. */
  trimmed: boolean;
  /** De onde saiu o TOTAL efetivo. */
  source: 'config' | 'profile' | 'dataset' | 'maxScenarios';
  holdoutRatio: number;
}

/** Plano das paradas (fala com `planLooks` da E2). */
export interface RigorStopsPlan {
  count: number;
  /** Cenários de SELEÇÃO acumulados em cada parada (fixo/crescente). */
  selection: number[];
  scheme: 'obf' | 'pocock';
  boundary: 'joint' | 'boole';
  alpha: number;
  enabled: boolean;
  source: 'profile' | 'explicit' | 'off' | 'pending' | 'training-only';
  notes: string[];
}

/** Variantes por iteração (E3 quando disponível). */
export interface RigorVariantsPlan {
  perIteration: number;
  requested: number;
  capped: boolean;
  source: 'profile' | 'explicit' | 'race' | 'looks-off';
}

/** Juiz efetivo do perfil. */
export interface RigorJudgePlan {
  mode: 'single' | 'jury';
  model: string;
  panel?: string[];
  source: 'profile' | 'explicit';
}

export type RigorKeyStatusValue = 'applied' | 'explicit' | 'pending' | 'skipped';

export interface RigorKeyStatus {
  id: RigorDesiredKeyId;
  path: string;
  label: string;
  task: string;
  status: RigorKeyStatusValue;
  note?: string;
}

export interface RigorPendingItem {
  id: RigorDesiredKeyId;
  path: string;
  label: string;
  task: string;
  note?: string;
}

export interface RigorProbability {
  /** P(validado em holdout) para o ganho-alvo; `null` sem alvo/sem simulação. */
  pValidated: number | null;
  /** P(passar no gate) — diagnóstico. */
  pGate: number | null;
  trials: number;
  seed: number | null;
  targetDeltaPp: number | null;
  targetPower: number;
  n: number;
  K: number;
  baseAccuracy: number;
  retestFlip: number;
  /** Cenários que o alvo pediria para chegar ao poder-alvo (null = nem 5.000). */
  neededScenarios: number | null;
}

/** Dado insuficiente para certificar o alvo (NÃO é erro). */
export interface RigorShortfall {
  reason: 'data' | 'cap' | 'target' | 'both';
  requestedDeltaPp: number | null;
  certifiableDeltaPp: number | null;
  certifiablePower: number | null;
  certifiableMeetsTargetPower: boolean;
  pAtTarget: number | null;
  availableScenarios: number | null;
  requestedScenarios: number;
  totalScenarios: number;
  maxScenarios?: number;
  neededScenarios: number | null;
  /** Texto PT-BR da linha de shortfall (o que dá para certificar). */
  message: string;
}

/** Custo do plano (anexado por `attachRigorCost`, em `estimate.ts`). */
export interface RigorPlanCost {
  minUsd: number;
  maxUsd: number;
  dailyCapUsd?: number;
  exceedsDailyCap?: boolean;
  warning?: string;
  unpricedModelIds?: string[];
  unknownPriceModelIds?: string[];
}

/** Patch de config que aplica o plano (idempotente). */
export interface RigorConfigPatch {
  stages?: number;
  customStages?: StageSpec[];
  scenarioSeed?: StageSpec[];
  sampling?: Partial<SamplingConfig>;
  candidates?: Partial<TrainingCandidatesConfig>;
  holdout?: HoldoutPlanConfig;
  decisionJudge?: { panel?: string[]; shadow?: string; shadowRate?: number };
}

/** Plano resolvido de rigor (vai para o record e para o `--dry-run`/`estimate`). */
export interface RigorPlan {
  schema: 'rigor-plan@1';
  /** false = sem `rigor`/`targetDeltaPp`: nada muda (patch vazio, sem plano). */
  active: boolean;
  profile: RigorProfile;
  label: RigorLabel;
  targetDeltaPp: number | null;
  certifiableDeltaPp: number | null;
  certifiablePower: number | null;
  certifiableMeetsTargetPower: boolean;
  /** Atalhos planos (os mesmos números de `scenarios`). */
  totalScenarios: number;
  selectionScenarios: number;
  holdoutScenarios: number;
  scenarios: RigorScenariosPlan;
  stops: RigorStopsPlan;
  variants: RigorVariantsPlan;
  /** Atalho plano de `variants.perIteration`. */
  variantsPerIteration: number;
  judge: RigorJudgePlan;
  keys: RigorKeyStatus[];
  pending: RigorPendingItem[];
  probability: RigorProbability | null;
  noise: Omit<ResolvedRigorNoise, 'warnings'>;
  shortfall: RigorShortfall | null;
  cost?: RigorPlanCost;
  issues: StageCountIssue[];
  notes: string[];
  warnings: string[];
  apply: RigorConfigPatch;
}

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

function fmtPp(x: number): string {
  const r = Math.round(x * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1).replace('.', ',');
}
const fmtPct = (x: number): string => `${Math.round(x * 100)}%`;

/** Forma legível de um valor em USD no plano (mesma régua do `fmtUsd` do CLI). */
export function fmtUsdPlan(v: number): string {
  if (v === 0) return '$0';
  if (Math.abs(v) < 0.0001) return '<$0.0001';
  if (Math.abs(v) < 1) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

/** `true` quando o config pede o planejador (perfil ou alvo explícito). */
export function rigorActive(config: Pick<RigorConfigInput, 'rigor' | 'sampling'>): boolean {
  return config.rigor !== undefined || config.sampling?.targetDeltaPp !== undefined;
}

/** Cenários ancorados declarados pelo próprio config (lista/seed que cobre o alvo). */
function anchoredCountOf(config: RigorConfigInput): number {
  const custom = config.customStages?.length ?? 0;
  if (custom > 0) return custom;
  const seed = config.scenarioSeed?.length ?? 0;
  const stages = typeof config.stages === 'number' && Number.isFinite(config.stages) ? Math.round(config.stages) : 0;
  if (seed > 0 && seed >= stages) return seed;
  return 0;
}

/**
 * Recusas (código estável) que o perfil dispara já na resolução — hoje o teto
 * sintético: perfil confirmatório pede 200/400/1.600 cenários e cenário
 * sintético para em 50 ("acima de 50 só com âncora"). Puro e barato: não
 * simula nada (o `config validate` usa esta via).
 */
export function rigorConfigIssues(
  config: RigorConfigInput,
  datasetSize?: number,
  opts: { pending?: RigorPendingTable } = {},
): StageCountIssue[] {
  if (!rigorActive(config)) return [];
  const profile = config.rigor ?? 'rapido';
  const row = RIGOR_PROFILES_TABLE[profile];
  if (!row || row.scenarios === null) return [];
  const pending = opts.pending ?? PENDING_FEATURES;
  // Se a chave das paradas está pendente, o perfil não vira confirmatório?
  // Não: o teto de cenários é do perfil, não das paradas.
  void pending;
  const anchored = datasetSize !== undefined && datasetSize > 0 ? datasetSize : anchoredCountOf(config);
  if (anchored > 0) return [];
  const maxScenarios = configuredMaxScenarios(config.sampling);
  const effective = Math.min(row.scenarios, maxScenarios ?? Number.POSITIVE_INFINITY);
  if (effective > STAGE_COUNT_MAX) {
    return stageCountIssues({ stages: effective });
  }
  return [];
}

/**
 * Resolve o plano de rigor. Puro e determinístico: mesma config + mesmo ruído +
 * mesmo dataset ⇒ o mesmo plano byte a byte.
 *
 * `datasetSize` = número de cenários ANCORADOS disponíveis quando o chamador já
 * resolveu a biblioteca (ex.: 120 itens); ausente = deriva do config
 * (`customStages`/`scenarioSeed` que cobre `stages`). Sem âncora, o perfil
 * confirmatório recusa no teto sintético de 50.
 */
export function resolveRigor(
  config: RigorConfigInput,
  noise?: RigorNoiseInput | null,
  datasetSize?: number,
  opts: RigorResolveOptions = {},
): RigorPlan {
  const pendingTable = opts.pending ?? (PENDING_FEATURES as unknown as RigorPendingTable);
  const evidence = opts.evidence ?? RIGOR_EVIDENCE_GATES;
  const mode: RunMode = config.mode ?? 'training';
  const active = rigorActive(config);
  const profile: RigorProfile = config.rigor ?? 'rapido';
  const row = RIGOR_PROFILES_TABLE[profile] ?? RIGOR_PROFILES_TABLE.rapido;
  const targetPower = opts.targetPower ?? SESSION_OUTCOME_POWER;
  const trials = Math.max(1, Math.floor(opts.trials ?? RIGOR_PLAN_TRIALS));
  const resolvedNoise = resolveRigorNoise(noise);
  const warnings: string[] = [...resolvedNoise.warnings];
  const notes: string[] = [];

  // --- Alvo e cenários pedidos ---------------------------------------------
  const explicitTarget = config.sampling?.targetDeltaPp;
  if (explicitTarget !== undefined) {
    if (typeof explicitTarget !== 'number' || !Number.isFinite(explicitTarget) || explicitTarget < 1 || explicitTarget > 50) {
      throw new Error(`sampling.targetDeltaPp inválido: ${String(explicitTarget)} (número de 1 a 50 p.p.)`);
    }
  }
  const targetDeltaPp: number | null = explicitTarget ?? row.targetDeltaPp;

  const anchoredConfig = anchoredCountOf(config);
  const anchoredAvailable = datasetSize !== undefined && datasetSize > 0 ? Math.floor(datasetSize) : anchoredConfig;
  const synthetic = anchoredAvailable <= 0;
  const maxScenarios = configuredMaxScenarios(config.sampling);
  const holdoutRatio = clamp(
    typeof config.holdoutRatio === 'number' && Number.isFinite(config.holdoutRatio)
      ? config.holdoutRatio
      : HOLDOUT_RATIO_DEFAULT,
    0,
    HOLDOUT_RATIO_MAX,
  );

  let requested: number;
  if (!active || profile === 'rapido' || row.scenarios === null) {
    const coerente = resolveStageCount({
      ...(config.stages !== undefined ? { stages: config.stages } : {}),
      ...(config.customStages ? { customStages: config.customStages } : {}),
      ...(config.scenarioSeed ? { scenarioSeed: config.scenarioSeed } : {}),
      ...(config.sampling !== undefined ? { sampling: config.sampling } : {}),
    });
    requested = Math.max(1, coerente.stages);
  } else {
    requested = row.scenarios;
  }

  const issues: StageCountIssue[] = [];
  const confirmatory = active && profile !== 'rapido' && row.scenarios !== null;
  let total = requested;
  let source: RigorScenariosPlan['source'] = confirmatory ? 'profile' : 'config';
  if (confirmatory) {
    if (synthetic) {
      total = Math.min(requested, maxScenarios ?? Number.POSITIVE_INFINITY);
      const capIssues = total > STAGE_COUNT_MAX ? stageCountIssues({ stages: total }) : [];
      issues.push(...capIssues);
      source = 'profile';
    } else {
      total = Math.min(requested, anchoredAvailable);
      source = total === requested ? 'profile' : 'dataset';
      if (maxScenarios !== undefined && total > maxScenarios) {
        total = maxScenarios;
        source = 'maxScenarios';
      }
    }
  } else if (maxScenarios !== undefined && total > maxScenarios) {
    // `rapido` não sobrescreve o configurado; o teto explícito já é validado
    // pelo D2 — só registra a origem para o plano.
    source = 'config';
  }
  total = Math.max(1, Math.floor(total));
  const split = splitHoldout(Array.from({ length: total }, (_, i) => i), holdoutRatio);
  const selectionScenarios = split.train.length;
  const holdoutScenarios = split.holdout.length;
  const trimmed = confirmatory && !synthetic && anchoredAvailable > total;
  const scenarios: RigorScenariosPlan = {
    total,
    selection: selectionScenarios,
    holdout: holdoutScenarios,
    requested,
    available: synthetic ? null : anchoredAvailable,
    ...(maxScenarios !== undefined ? { maxScenarios } : {}),
    synthetic,
    trimmed,
    source,
    holdoutRatio,
  };
  if (trimmed) {
    notes.push(`cenários ancorados disponíveis (${anchoredAvailable}) acima do teto do perfil (${requested}): usando ${total}`);
  }
  if (maxScenarios !== undefined && confirmatory && total === maxScenarios && maxScenarios < requested) {
    notes.push(`sampling.maxScenarios=${maxScenarios} venceu o teto do perfil (${requested}): usando ${total}`);
  }
  if (synthetic && confirmatory) {
    notes.push(
      `perfil ${profile} pede ${requested} cenários ancorados; cenário sintético para em ${STAGE_COUNT_MAX} (use biblioteca/lista ancorada)`,
    );
  }

  // --- Chaves desejadas: pendências e portões de evidência -----------------
  const keys: RigorKeyStatus[] = [];
  const pending: RigorPendingItem[] = [];
  const keyMeta = (id: RigorDesiredKeyId) => RIGOR_KEY_META[id];
  const pendingTaskOf = (path: string): string | undefined => pendingTable[path]?.task;
  const desired = new Set<RigorDesiredKeyId>(active ? row.keys : []);
  const recordKey = (id: RigorDesiredKeyId, status: RigorKeyStatusValue, extra: { task?: string; note?: string } = {}) => {
    const meta = keyMeta(id);
    const task = extra.task ?? meta.task;
    const entry: RigorKeyStatus = {
      id,
      path: meta.path,
      label: meta.label,
      task,
      status,
      ...(extra.note ? { note: extra.note } : {}),
    };
    keys.push(entry);
    if (status === 'pending') pending.push({ id, path: meta.path, label: meta.label, task, ...(extra.note ? { note: extra.note } : {}) });
  };

  // --- Paradas (E2) ---------------------------------------------------------
  const looksExplicit = config.sampling?.looks;
  const spendingExplicit = config.sampling?.spending;
  const scheme: 'obf' | 'pocock' = spendingExplicit === 'pocock' ? 'pocock' : 'obf';
  let stopsPlan: RigorStopsPlan;
  let applyLooks: 'auto' | undefined;
  if (!active) {
    stopsPlan = {
      count: 1,
      selection: [Math.max(1, selectionScenarios)],
      scheme,
      boundary: 'joint',
      alpha: GATE_ALPHA,
      enabled: false,
      source: 'off',
      notes: [],
    };
  } else if (mode !== 'training') {
    // E6 — compare/vary: as paradas valem sobre os CENÁRIOS (sem holdout) e a
    // política de blocos para por separação do líder ou futilidade no teto. O
    // perfil confirmatório liga `'auto'` (o `resolveBlockPolicy` da E6 lê
    // `config.rigor` + `sampling.looks`); o parser ainda recusa `sampling.looks`
    // explícito em compare/vary, então o plano NÃO injeta a chave no config.
    const looksTask = pendingTaskOf('sampling.looks');
    const usesLooks = desired.has('looks') || looksExplicit !== undefined;
    if (usesLooks && looksExplicit !== 'off' && !(looksTask && looksExplicit === undefined)) {
      const lp = planLooks(total, {
        sampling: { looks: looksExplicit ?? 'auto', spending: scheme },
        rigor: profile,
      });
      stopsPlan = {
        count: Math.max(1, lp.stops.length),
        selection: lp.stops.map((st) => st.n),
        scheme: lp.scheme,
        boundary: lp.boundary,
        alpha: lp.alpha,
        enabled: lp.enabled,
        source: looksExplicit !== undefined ? 'explicit' : 'profile',
        notes: [...lp.notes, ...lp.issues].map((x) => String(x)),
      };
      if (desired.has('looks')) recordKey('looks', looksExplicit !== undefined ? 'explicit' : 'applied');
    } else if (usesLooks && looksTask) {
      stopsPlan = {
        count: 1,
        selection: [Math.max(1, total)],
        scheme,
        boundary: 'joint',
        alpha: GATE_ALPHA,
        enabled: false,
        source: 'pending',
        notes: [],
      };
      if (desired.has('looks')) recordKey('looks', 'pending', { task: looksTask });
    } else {
      stopsPlan = {
        count: 1,
        selection: [Math.max(1, total)],
        scheme,
        boundary: 'joint',
        alpha: GATE_ALPHA,
        enabled: false,
        source: 'off',
        notes: [],
      };
      if (desired.has('looks')) recordKey('looks', 'explicit', { note: 'off (fixed-n)' });
    }
  } else if (looksExplicit === 'off') {
    stopsPlan = {
      count: 1,
      selection: [Math.max(1, selectionScenarios)],
      scheme,
      boundary: 'joint',
      alpha: GATE_ALPHA,
      enabled: false,
      source: 'off',
      notes: ['sampling.looks=off: fixed-n, 1 parada'],
    };
    if (desired.has('looks')) recordKey('looks', 'explicit', { note: 'off (fixed-n)' });
  } else if (looksExplicit !== undefined) {
    // Lista explícita ou 'auto' do usuário: campo explícito vence o perfil.
    const lp = planLooks(selectionScenarios, { sampling: { looks: looksExplicit, spending: scheme }, rigor: profile });
    stopsPlan = {
      count: Math.max(1, lp.stops.length),
      selection: lp.stops.map((s) => s.n),
      scheme: lp.scheme,
      boundary: lp.boundary,
      alpha: lp.alpha,
      enabled: lp.enabled,
      source: 'explicit',
      notes: [...lp.notes, ...lp.issues].map((s) => String(s)),
    };
    if (desired.has('looks')) recordKey('looks', 'explicit');
  } else if (desired.has('looks')) {
    const looksPending = pendingTaskOf('sampling.looks');
    if (looksPending) {
      // Chave ainda reservada: o perfil NÃO aplica; roda fixed-n (1 parada).
      stopsPlan = {
        count: 1,
        selection: [Math.max(1, selectionScenarios)],
        scheme,
        boundary: 'joint',
        alpha: GATE_ALPHA,
        enabled: false,
        source: 'pending',
        notes: [],
      };
      recordKey('looks', 'pending', { task: looksPending });
    } else {
      const lp = planLooks(selectionScenarios, { sampling: { looks: 'auto', spending: scheme }, rigor: profile });
      stopsPlan = {
        count: Math.max(1, lp.stops.length),
        selection: lp.stops.map((s) => s.n),
        scheme: lp.scheme,
        boundary: lp.boundary,
        alpha: lp.alpha,
        enabled: lp.enabled,
        source: 'profile',
        notes: [...lp.notes, ...lp.issues].map((s) => String(s)),
      };
      applyLooks = 'auto';
      recordKey('looks', 'applied');
    }
  } else {
    stopsPlan = {
      count: 1,
      selection: [Math.max(1, selectionScenarios)],
      scheme,
      boundary: 'joint',
      alpha: GATE_ALPHA,
      enabled: false,
      source: 'off',
      notes: [],
    };
  }
  const looksEnabled = stopsPlan.enabled && stopsPlan.count > 0;

  // --- Variantes por iteração (E3) -----------------------------------------
  const explicitCandidates = config.candidates?.perIteration;
  const raceTask = pendingTaskOf('training.candidates.perIteration');
  const raceApplied = active && desired.has('race') && !raceTask && evidence.race.satisfied && mode === 'training' && looksExplicit !== 'off';
  let variants: RigorVariantsPlan;
  if (explicitCandidates !== undefined) {
    const per = Math.max(1, Math.floor(explicitCandidates));
    variants = { perIteration: per, requested: per, capped: false, source: 'explicit' };
    if (desired.has('race')) {
      recordKey('race', per > 6 ? 'explicit' : 'skipped', {
        ...(per > 6 ? {} : { note: 'K ≤ 6: corrida desligada (comportamento E2)' }),
      });
    }
  } else if (active && desired.has('race')) {
    const wants = mode === 'training' && looksExplicit !== 'off' ? row.variants.min : row.variants.default;
    if (raceTask) {
      variants = { perIteration: row.variants.default, requested: wants, capped: true, source: 'profile' };
      recordKey('race', 'pending', { task: raceTask });
    } else if (!evidence.race.satisfied) {
      variants = { perIteration: row.variants.default, requested: wants, capped: true, source: 'profile' };
      recordKey('race', 'pending', { task: evidence.race.task, note: 'portão de evidência do laboratório (E3)' });
    } else if (mode !== 'training') {
      variants = { perIteration: row.variants.default, requested: wants, capped: true, source: 'profile' };
      recordKey('race', 'skipped', { note: 'só no treino' });
    } else if (looksExplicit === 'off') {
      variants = { perIteration: row.variants.default, requested: wants, capped: true, source: 'looks-off' };
      recordKey('race', 'skipped', { note: 'corrida desligada com sampling.looks=off: variantes ≤ 6' });
      notes.push('sampling.looks=off: corrida desligada → variantes reduzidas para ≤ 6');
    } else if (!stopsPlan.enabled) {
      // Sem paradas (ex.: chave `sampling.looks` ainda pendente) a corrida não
      // tem onde eliminar candidatos: fica no teto de hoje (≤6).
      variants = { perIteration: row.variants.default, requested: wants, capped: true, source: 'profile' };
      recordKey('race', 'skipped', { note: 'corrida exige paradas pré-registradas (E2)' });
      notes.push('corrida não aplicada: paradas pré-registradas indisponíveis (E2) — variantes em ≤ 6');
    } else {
      variants = { perIteration: wants, requested: wants, capped: false, source: 'race' };
      recordKey('race', 'applied');
    }
  } else {
    variants = { perIteration: row.variants.default, requested: row.variants.default, capped: false, source: 'profile' };
  }
  if (!active) variants = { perIteration: row.variants.default, requested: row.variants.default, capped: false, source: 'profile' };
  // A corrida (E3) usa a partição de BOOLE (Σα_k=α) — a fronteira em que
  // trocar max-T por Bonferroni depois da 1ª eliminação preserva FWER ≤ 5%.
  // O plano reflete a fronteira que a política `race` vai executar — inclusive
  // quando `candidates.perIteration` veio explícito (config já resolvida).
  const raceActive =
    mode === 'training' &&
    variants.perIteration > 6 &&
    looksExplicit !== 'off' &&
    stopsPlan.enabled &&
    stopsPlan.source !== 'training-only';
  if (active && raceActive) {
    const lp = planLooks(selectionScenarios, {
      sampling: { looks: looksExplicit ?? 'auto', spending: scheme },
      rigor: profile,
      boundary: 'boole',
    });
    stopsPlan = {
      ...stopsPlan,
      count: Math.max(1, lp.stops.length),
      selection: lp.stops.map((st) => st.n),
      boundary: lp.boundary,
      alpha: lp.alpha,
      notes: [...lp.notes, ...lp.issues].map((x) => String(x)),
    };
  }

  // --- Juiz (J6 + evidência J5) --------------------------------------------
  const explicitPanel = (config.decisionJudge?.panel ?? []).map((x) => x.trim()).filter(Boolean);
  const juryTask = pendingTaskOf('judging.decision.panel');
  const juryWanted = active && desired.has('jury');
  let judge: RigorJudgePlan;
  const singleModel =
    config.decisionJudge?.decisionModelId?.trim() ||
    (config.judgeEngine === 'llm' ? config.judgeModelIds?.[0]?.trim() : undefined) ||
    DECISION_MODEL_DEFAULT;
  if (explicitPanel.length > 0) {
    judge = {
      mode: 'jury',
      model: explicitPanel[0]!,
      panel: explicitPanel,
      source: 'explicit',
    };
    if (juryWanted) recordKey('jury', 'explicit', { note: `painel definido no config (${explicitPanel.length})` });
  } else if (juryWanted) {
    if (juryTask) {
      judge = { mode: 'single', model: singleModel, source: 'profile' };
      recordKey('jury', 'pending', { task: juryTask });
    } else if (!evidence.jury.satisfied) {
      judge = { mode: 'single', model: singleModel, source: 'profile' };
      recordKey('jury', 'pending', { task: evidence.jury.task, note: 'portão de evidência (J5): só entra se medir ganho sobre o juiz único' });
    } else if (!evidence.jury.members || evidence.jury.members.length < 2) {
      judge = { mode: 'single', model: singleModel, source: 'profile' };
      recordKey('jury', 'pending', { task: evidence.jury.task, note: 'evidência satisfeita sem membros definidos no portão' });
    } else {
      const members = evidence.jury.members.map((x) => x.trim()).filter(Boolean);
      judge = { mode: 'jury', model: members[0]!, panel: members, source: 'profile' };
      recordKey('jury', 'applied', { note: `júri de ${members.length} membros (J5)` });
    }
  } else {
    judge = { mode: 'single', model: singleModel, source: 'profile' };
  }

  // --- Holdout pinado (D4) --------------------------------------------------
  let applyHoldoutPinned = false;
  let holdoutNote: string | undefined;
  if (active && desired.has('holdout-pinned')) {
    const explicitHoldout = config.holdout;
    if (explicitHoldout?.pinned === true) {
      recordKey('holdout-pinned', 'explicit');
    } else if (explicitHoldout !== undefined && explicitHoldout.pinned === false) {
      recordKey('holdout-pinned', 'explicit', { note: 'pinned: false no config' });
    } else if (mode !== 'training') {
      recordKey('holdout-pinned', 'skipped', { note: 'holdout é do treino' });
    } else {
      const holdTask = pendingTaskOf('training.holdout');
      if (holdTask) {
        recordKey('holdout-pinned', 'pending', { task: holdTask });
      } else {
        const specs = config.customStages?.length
          ? config.customStages
          : config.scenarioSeed?.length
            ? config.scenarioSeed
            : [];
        const totalSpecs = specs.length;
        const missing = specs.filter((s) => {
          const id = (s as { id?: unknown }).id;
          return !(typeof id === 'string' && id.trim());
        }).length;
        if (totalSpecs === 0) {
          holdoutNote = 'exige cenários com id (o config não traz a lista)';
          recordKey('holdout-pinned', 'skipped', { note: holdoutNote });
        } else if (missing > 0) {
          holdoutNote = `exige cenários com id (${missing} de ${totalSpecs} sem id)`;
          recordKey('holdout-pinned', 'skipped', { note: holdoutNote });
          notes.push(`holdout pinado não aplicado: ${holdoutNote}`);
        } else {
          applyHoldoutPinned = true;
          recordKey('holdout-pinned', 'applied');
        }
      }
    }
  }

  // --- Auditoria contínua do juiz (J8) e repetições (E4) -------------------
  let applyShadow = false;
  let applyRepeats = false;
  if (active && desired.has('shadow')) {
    const shadowExplicit = config.decisionJudge?.shadow;
    if (shadowExplicit !== undefined) recordKey('shadow', 'explicit');
    else {
      const shadowTask = pendingTaskOf('judging.decision.shadow');
      if (shadowTask) recordKey('shadow', 'pending', { task: shadowTask });
      else {
        applyShadow = true;
        recordKey('shadow', 'applied', { note: 'shadow judge-only (auditoria contínua)' });
      }
    }
  }
  if (active && desired.has('repeats')) {
    const repeatsExplicit = config.sampling?.repeats;
    if (repeatsExplicit !== undefined) recordKey('repeats', 'explicit');
    else if (mode !== 'training') recordKey('repeats', 'skipped', { note: 'repetições por cenário são do treino/vary (E4)' });
    else {
      const repeatsTask = pendingTaskOf('sampling.repeats');
      if (repeatsTask) recordKey('repeats', 'pending', { task: repeatsTask });
      else {
        applyRepeats = true;
        recordKey('repeats', 'applied', { note: 'auto (escolhe m pelo ruído e custo)' });
      }
    }
  }
  if (active && desired.has('looks') && stopsPlan.source === 'training-only') {
    // já registrado acima
  }

  // --- P(validar), certificável, shortfall ---------------------------------
  const maxObservable = maxObservableDeltaPp(resolvedNoise.baseAccuracy, resolvedNoise.retestFlip);
  const computePlanSim = active && targetDeltaPp !== null && !opts.skipSimulation && issues.length === 0;
  let pValidated: number | null = null;
  let pGate: number | null = null;
  let simSeed: number | null = null;
  let certifiableDeltaPp: number | null = null;
  let certifiablePower: number | null = null;
  let certifiableMeetsTargetPower = false;
  let neededScenarios: number | null = null;
  let simK = 1;

  if (active) {
    if (mode === 'training') {
      simK = variants.perIteration;
      if (config.promptOptimization === false) {
        const manuais = (config.manualVariants ?? []).filter((v) => (v.systemPrompt ?? '').trim()).length;
        if (manuais > 0) simK = Math.min(simK, manuais);
      } else if ((config.techniqueIds?.length ?? 0) > 0) {
        simK = Math.min(simK, config.techniqueIds!.length);
      }
      simK = Math.max(1, simK);
    } else if (config.competitorConfigs?.length) {
      simK = Math.max(1, config.competitorConfigs.length);
    } else if (config.competitorModelIds?.length) {
      simK = Math.max(1, config.competitorModelIds.length);
    } else if (config.manualVariants?.length) {
      simK = Math.max(1, config.manualVariants.length);
    } else {
      simK = 2;
    }
  }

  if (computePlanSim && targetDeltaPp !== null) {
    const base: SimBase = {
      n: total,
      K: simK,
      retestFlip: resolvedNoise.retestFlip,
      baseAccuracy: resolvedNoise.baseAccuracy,
      holdoutRatio,
    };
    const cache = new Map<string, SimResult>();
    if (targetDeltaPp > maxObservable + 1e-9) {
      pValidated = 0;
      pGate = 0;
      simSeed = null;
      notes.push(
        `ganho-alvo de ${fmtPp(targetDeltaPp)} pp acima do máximo observável com este ruído (${fmtPp(maxObservable)} pp): P(validar)=0`,
      );
    } else {
      const full = runSimulation(base, targetDeltaPp, trials, cache);
      pValidated = full.pValidated;
      pGate = full.pGate;
      simSeed = full.seed;
    }
    const search = searchCertifiable(
      base,
      targetDeltaPp,
      targetPower,
      pValidated ?? 0,
      maxObservable,
      cache,
    );
    certifiableDeltaPp = search.deltaPp;
    certifiablePower = search.pValidated;
    certifiableMeetsTargetPower = search.meetsPower;
    neededScenarios = search.neededScenarios;
  }

  // --- Shortfall ------------------------------------------------------------
  const dataLimited = confirmatory && total < requested;
  const targetLimited =
    targetDeltaPp !== null &&
    (targetDeltaPp > maxObservable + 1e-9 ||
      (pValidated !== null && pValidated < targetPower - 1e-12) ||
      (certifiableDeltaPp !== null && certifiableDeltaPp > targetDeltaPp));
  let shortfall: RigorShortfall | null = null;
  if (active && (dataLimited || targetLimited)) {
    const reasons: RigorShortfall['reason'][] = [];
    if (total < requested) {
      if (maxScenarios !== undefined && total === maxScenarios && maxScenarios < requested) reasons.push('cap');
      else reasons.push('data');
    }
    if (targetLimited) reasons.push('target');
    const reason: RigorShortfall['reason'] =
      reasons.includes('cap') && reasons.includes('target')
        ? 'both'
        : reasons.includes('cap')
          ? 'cap'
          : reasons.includes('data') && reasons.includes('target')
            ? 'both'
            : reasons.includes('data')
              ? 'data'
              : 'target';
    const pAtTarget = pValidated;
    const cert = certifiableDeltaPp;
    const pct = pAtTarget !== null ? fmtPct(pAtTarget) : '—';
    let message: string;
    if (cert !== null) {
      const powerTxt =
        certifiablePower !== null
          ? certifiableMeetsTargetPower
            ? `${fmtPct(certifiablePower)}`
            : `${fmtPct(certifiablePower)}, abaixo de ${fmtPct(targetPower)}`
          : '';
      message =
        `com ${total} cenário(s), certifica ganhos de ${fmtPp(cert)} pp ou mais` +
        `${powerTxt ? ` (P(validar)=${powerTxt})` : ''}` +
        (targetDeltaPp !== null
          ? `; o ganho-alvo de ${fmtPp(targetDeltaPp)} pp tem P(validar)=${pct}` +
            (neededScenarios !== null ? ` e exigiria ${neededScenarios} cenário(s) para ${fmtPct(targetPower)} de poder` : ' e não é certificável nem com 5.000 cenários')
          : '');
    } else {
      message =
        `com ${total} cenário(s) não há holdout (piso de 10 cenários; seleção precisa de ≥20) — nada é "validado"` +
        (targetDeltaPp !== null
          ? `; o ganho-alvo de ${fmtPp(targetDeltaPp)} pp tem P(validar)=${pct}` +
            (neededScenarios !== null ? ` e exigiria ${neededScenarios} cenário(s) para ${fmtPct(targetPower)} de poder` : '')
          : '');
    }
    shortfall = {
      reason,
      requestedDeltaPp: targetDeltaPp,
      certifiableDeltaPp: cert,
      certifiablePower,
      certifiableMeetsTargetPower,
      pAtTarget,
      availableScenarios: scenarios.available,
      requestedScenarios: requested,
      totalScenarios: total,
      ...(maxScenarios !== undefined ? { maxScenarios } : {}),
      neededScenarios,
      message,
    };
  }

  // --- Patch aplicado -------------------------------------------------------
  const apply: RigorConfigPatch = {};
  if (active) {
    if (confirmatory && total !== config.stages) apply.stages = total;
    if (trimmed) {
      if ((config.customStages?.length ?? 0) > total) apply.customStages = config.customStages!.slice(0, total);
      else if ((config.scenarioSeed?.length ?? 0) > total) apply.scenarioSeed = config.scenarioSeed!.slice(0, total);
    }
    const samplingPatch: Partial<SamplingConfig> = {};
    if (targetDeltaPp !== null && config.sampling?.targetDeltaPp === undefined) samplingPatch.targetDeltaPp = targetDeltaPp;
    if (applyLooks === 'auto' && looksExplicit === undefined) samplingPatch.looks = 'auto';
    if (applyRepeats && config.sampling?.repeats === undefined) samplingPatch.repeats = 'auto';
    if (Object.keys(samplingPatch).length > 0) apply.sampling = samplingPatch;
    if (raceApplied && explicitCandidates === undefined && variants.perIteration > 6) {
      apply.candidates = { perIteration: variants.perIteration };
    }
    if (applyHoldoutPinned) apply.holdout = { ...(config.holdout ?? {}), pinned: true };
    if (applyShadow || (judge.mode === 'jury' && judge.source === 'profile')) {
      const dj: { panel?: string[]; shadow?: string; shadowRate?: number } = {};
      if (judge.mode === 'jury' && judge.source === 'profile' && judge.panel) dj.panel = [...judge.panel];
      if (applyShadow) dj.shadow = 'judge-only';
      if (Object.keys(dj).length > 0) apply.decisionJudge = dj;
    }
  }

  // --- Notas de texto -------------------------------------------------------
  if (active && mode !== 'training') {
    notes.push(
      'compare/vary: paradas sobre os cenários (separação/futilidade — E6), sem holdout; a P(validar) simulada usa o gate de treino (holdout de 30%) como referência',
    );
  }
  if (active && targetDeltaPp === null) {
    notes.push('perfil exploratório sem ganho-alvo: o resultado não promete "validado"');
  }
  if (active && holdoutRatio === 0) {
    notes.push('holdoutRatio=0: sem holdout nada é "validado" (P(validar)=0)');
  }
  if (active && total < 20) {
    notes.push(`com ${total} cenários o split não forma holdout (piso de 10; seleção precisa de ≥20)`);
  }

  // P(validar) no plano também precisa refletir o patch de paradas/variantes?
  // A simulação usa `n` total, K variantes e o split seleção/holdout do config
  // (o gate roda na seleção inteira; as paradas apenas antecipam a decisão).

  const noiseOut: Omit<ResolvedRigorNoise, 'warnings'> = {
    sigmaD: resolvedNoise.sigmaD,
    retestFlip: resolvedNoise.retestFlip,
    swapRate: resolvedNoise.swapRate,
    baseAccuracy: resolvedNoise.baseAccuracy,
    source: resolvedNoise.source,
    origin: resolvedNoise.origin,
    ...(resolvedNoise.date ? { date: resolvedNoise.date } : {}),
    ...(resolvedNoise.pairs !== undefined ? { pairs: resolvedNoise.pairs } : {}),
    ...(resolvedNoise.key ? { key: resolvedNoise.key } : {}),
  };

  return {
    schema: 'rigor-plan@1',
    active,
    profile,
    label: active ? row.label : 'exploratorio',
    targetDeltaPp,
    certifiableDeltaPp,
    certifiablePower,
    certifiableMeetsTargetPower,
    totalScenarios: total,
    selectionScenarios,
    holdoutScenarios,
    scenarios,
    stops: stopsPlan,
    variants,
    variantsPerIteration: variants.perIteration,
    judge,
    keys,
    pending,
    probability:
      active && targetDeltaPp !== null
        ? {
            pValidated,
            pGate,
            trials,
            seed: simSeed,
            targetDeltaPp,
            targetPower,
            n: total,
            K: simK,
            baseAccuracy: resolvedNoise.baseAccuracy,
            retestFlip: resolvedNoise.retestFlip,
            neededScenarios,
          }
        : null,
    noise: noiseOut,
    shortfall,
    issues,
    notes,
    warnings,
    apply,
  };
}

/** Aplica o patch do plano sobre o config (idempotente: re-resolver dá o mesmo plano). */
export function applyRigorPlan<T extends RigorConfigInput>(config: T, plan: RigorPlan): T {
  const patch = plan.apply;
  if (!patch || Object.keys(patch).length === 0) return config;
  const out: Record<string, unknown> = { ...(config as unknown as Record<string, unknown>) };
  if (patch.stages !== undefined) out.stages = patch.stages;
  if (patch.customStages !== undefined) out.customStages = patch.customStages;
  if (patch.scenarioSeed !== undefined) out.scenarioSeed = patch.scenarioSeed;
  if (patch.sampling !== undefined) {
    out.sampling = { ...((config.sampling as Record<string, unknown> | undefined) ?? {}), ...patch.sampling };
  }
  if (patch.candidates !== undefined) {
    out.candidates = { ...((config.candidates as Record<string, unknown> | undefined) ?? {}), ...patch.candidates };
  }
  if (patch.holdout !== undefined) {
    out.holdout = { ...((config.holdout as Record<string, unknown> | undefined) ?? {}), ...patch.holdout };
  }
  if (patch.decisionJudge !== undefined) {
    out.decisionJudge = {
      ...((config.decisionJudge as Record<string, unknown> | undefined) ?? {}),
      ...patch.decisionJudge,
    };
  }
  return out as T;
}

/** `Aplica` o plano e devolve o config — alias legível para CLI/estimador. */
export function configWithRigor<T extends RigorConfigInput>(config: T, plan: RigorPlan): T {
  return applyRigorPlan(config, plan);
}

/** Linhas PT-BR do plano (texto do `--dry-run`/`estimate` e do log do treino). */
export function formatRigorPlan(plan: RigorPlan): string[] {
  if (!plan.active) return [];
  const lines: string[] = [];
  const pct = (x: number | null): string => (x === null ? '—' : fmtPct(x));
  lines.push(
    `perfil: ${plan.profile} (${plan.label})` +
      (plan.targetDeltaPp !== null ? ` — ganho-alvo +${fmtPp(plan.targetDeltaPp)} pp` : ' — sem ganho-alvo'),
  );
  if (plan.probability) {
    const p = plan.probability;
    lines.push(
      `P(validar) para +${fmtPp(p.targetDeltaPp ?? 0)} pp: ${pct(p.pValidated)} (${p.trials} ensaios, seed ${p.seed ?? '—'}, K=${p.K}, base ${fmtPct(p.baseAccuracy)}, troca ${fmtPct(p.retestFlip)})`,
    );
  }
  lines.push(
    `cenários: ${plan.scenarios.total} (seleção ${plan.scenarios.selection} + holdout ${plan.scenarios.holdout})` +
      ` — teto do perfil ${plan.scenarios.requested}` +
      (plan.scenarios.available !== null ? `, disponível ${plan.scenarios.available}` : ', sintético') +
      (plan.scenarios.maxScenarios !== undefined ? `, maxScenarios ${plan.scenarios.maxScenarios}` : ''),
  );
  if (plan.certifiableDeltaPp !== null) {
    lines.push(
      `menor ganho certificável: ${fmtPp(plan.certifiableDeltaPp)} pp ou mais` +
        (plan.certifiablePower !== null
          ? ` (P(validar)=${fmtPct(plan.certifiablePower)}${plan.certifiableMeetsTargetPower ? '' : ', abaixo do alvo'})`
          : ''),
    );
  }
  const stops = plan.stops;
  if (!stops.enabled) {
    lines.push(`paradas: ${stops.count} (fixed-n; ${stops.source === 'pending' ? 'paradas do perfil pendentes' : 'sampling.looks off'})`);
  } else {
    lines.push(
      `paradas: ${stops.count} (seleção em ${stops.selection.join(', ')}) — ${stops.source}, ${stops.scheme}, α=${stops.alpha}`,
    );
  }
  const racePending = plan.pending.find((p) => p.id === 'race');
  lines.push(
    `variantes/iteração: ${plan.variants.perIteration}` +
      (racePending
        ? ` (corrida de candidatos: pendente (${racePending.task}))`
        : plan.variants.source === 'race'
          ? ' (corrida de candidatos)'
          : ''),
  );
  const juryPending = plan.pending.find((p) => p.id === 'jury');
  lines.push(
    `juiz: ${plan.judge.mode === 'jury' ? `júri de ${plan.judge.panel?.length ?? 0} (${plan.judge.model})` : `único ${plan.judge.model}`}` +
      (juryPending ? ` (júri: pendente (${juryPending.task}))` : ''),
  );
  for (const k of plan.keys) {
    if (k.id === 'looks' || k.id === 'race' || k.id === 'jury') continue;
    const suf = k.status === 'pending' ? `pendente (${k.task})` : k.status === 'skipped' ? `não aplicado (${k.note ?? '—'})` : k.status;
    lines.push(`${k.label}: ${suf}`);
  }
  lines.push(`ruído: σd=${plan.noise.sigmaD.toFixed(2)} (troca ${fmtPct(plan.noise.retestFlip)}, base ${fmtPct(plan.noise.baseAccuracy)}) — origem: ${plan.noise.origin}`);
  if (plan.shortfall) {
    lines.push(`shortfall: ${plan.shortfall.message}`);
  } else if (plan.certifiableDeltaPp !== null) {
    lines.push(`certifica ganhos de ${fmtPp(plan.certifiableDeltaPp)} pp ou mais (poder ${fmtPct(plan.probability?.targetPower ?? SESSION_OUTCOME_POWER)})`);
  }
  if (plan.cost) {
    lines.push(
      `custo do plano: ${fmtUsdPlan(plan.cost.minUsd)} (para na 1ª parada) – ${fmtUsdPlan(plan.cost.maxUsd)} (teto)`,
    );
    if (plan.cost.warning) lines.push(`aviso de custo: ${plan.cost.warning}`);
  }
  if (plan.pending.length > 0) {
    lines.push(`pendências do perfil: ${plan.pending.map((p) => `${p.label} (${p.task})`).join(', ')}`);
  }
  for (const n of plan.notes) lines.push(`nota: ${n}`);
  for (const w of plan.warnings) lines.push(`aviso: ${w}`);
  return lines;
}

/** Texto de uma linha (para logs/eventos) do resultado de sessão sem promoção. */
export function rigorOutcomeTarget(plan: RigorPlan | null | undefined): number | null {
  return plan?.targetDeltaPp ?? null;
}
