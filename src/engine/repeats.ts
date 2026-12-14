// E4 — REPETIÇÕES POR CENÁRIO EM `train` E `vary` (ROADMAP.md §7 E4).
//
// Dois blocos puros, sem Node, sem I/O (o web recebe por shim):
//
// 1. PLANEJADOR (`planRepeats`): resolve `sampling.repeats` (1..5 | 'auto') no
//    m efetivo e mostra a CONTA. Para `'auto'`, usa o ruído da F3 para separar
//    a variância da diferença pareada em duas parcelas:
//      • DENTRO do cenário — ruído de reamostragem do modelo (σd² da F3; a
//        troca teste-reteste 6,4% do §1 ⇒ σd ≈ 0,25). Repetir m vezes divide
//        essa parcela por m;
//      • ENTRE cenários — heterogeneidade do efeito entre cenários, que
//        repetição NÃO reduz. Sem medição própria, usa o share conservador
//        `AUTO_BETWEEN_SHARE_OF_WITHIN` (0,25 × dentro ⇒ 80% da dispersão
//        pareada é ruído de amostragem, como diz §1).
//    A redução prevista do desvio é `1 − sqrt((entre + dentro/m)/(entre + dentro))`.
//    O planejador escolhe o menor m que atinge `AUTO_TARGET_STD_REDUCTION` (35%)
//    e respeita o custo/teto quando informado (`perRepeatUsd` × (m−1) cabe em
//    `maxExtraUsd` ou `budgetUsd − baseUsd`). Ruído dentro do cenário
//    desprezível (≤ 1e-4 de variância ou < 5% do total) ⇒ m = 1, explicado: a
//    nota do cenário já não tem ruído de amostragem para repetir.
//
// 2. AGREGAÇÃO (`aggregateRepVerdicts`, `aggregateReferenceJudgeReps`,
//    `aggregateJudgeResults`): cada resposta recebe seu veredito; os vereditos
//    válidos das m repetições vão para `verdictsByRep` (a MESMA forma do modo
//    agente); `repIncomplete` conta as reps sem veredito (erro de infra/juiz);
//    a NOTA DO CENÁRIO é a MÉDIA das reps válidas, gravada em
//    `meanScoreByContestant` (escala 0–1 de `VERDICT_SCORE`). O veredito
//    categórico agregado (`verdictByContestant`, mediana inferior/maioria) fica
//    só como compatibilidade: quem decide nota/gate usa a média.
//
// O teste estatístico NUNCA conta m amostras como m cenários: o par analítico é
// o cenário (n pares = n cenários), e `meanScoreByContestant` já entrega a média
// por cenário para `stats.ts`/gate/holdout. `runs show` reporta ICC e n efetivo.

import { z } from 'zod';
import { aggregateVerdicts } from './verdictAggregate.js';
import { standingsFromDuels } from './duelCore.js';
import { VERDICT_SCORE } from '../stats.js';
import type {
  CompetitorResponse,
  DecisionJudgeCell,
  DuelFailure,
  DuelOutcome,
  JudgeConfidence,
  JudgeResult,
  JudgeVote,
  ReferenceJudgeResult,
  StageDuels,
  Verdict,
  VerdictError,
  VerdictSource,
} from '../types.js';

// ---------------------------------------------------------------------------
// Contrato do campo
// ---------------------------------------------------------------------------

/** Schema do plano de repetições (vai no record/`--dry-run` quando há repeats). */
export const REPEATS_PLAN_SCHEMA = 'repeats-plan@1';
export const SAMPLING_REPEATS_MIN = 1;
export const SAMPLING_REPEATS_MAX = 5;
/** `sampling.repeats`: inteiro 1..5 (train/vary) ou `'auto'`. */
export type SamplingRepeats = number | 'auto';

/**
 * Schema zod de `sampling.repeats` — FONTE ÚNICA para os dois parsers de
 * arquivo, o `RunConfig` cru e o espelho web: inteiro 1..5 ou `'auto'`.
 */
export const samplingRepeatsSchema = z.union(
  [
    z
      .number(`sampling.repeats deve ser inteiro de ${SAMPLING_REPEATS_MIN} a ${SAMPLING_REPEATS_MAX} ou "auto"`)
      .int(`sampling.repeats deve ser inteiro de ${SAMPLING_REPEATS_MIN} a ${SAMPLING_REPEATS_MAX} ou "auto"`)
      .min(SAMPLING_REPEATS_MIN, `sampling.repeats deve ser ao menos ${SAMPLING_REPEATS_MIN}`)
      .max(SAMPLING_REPEATS_MAX, `sampling.repeats não pode passar de ${SAMPLING_REPEATS_MAX}`),
    z.literal('auto', 'sampling.repeats deve ser inteiro de 1 a 5 ou "auto"'),
  ],
  `sampling.repeats deve ser inteiro de ${SAMPLING_REPEATS_MIN} a ${SAMPLING_REPEATS_MAX} ou "auto"`,
);

/** `true` se o valor é uma forma válida de `sampling.repeats`. */
export function isSamplingRepeats(v: unknown): v is SamplingRepeats {
  if (v === 'auto') return true;
  return (
    typeof v === 'number' &&
    Number.isInteger(v) &&
    v >= SAMPLING_REPEATS_MIN &&
    v <= SAMPLING_REPEATS_MAX
  );
}

/** Mensagem PT-BR de valor inválido (usada pelos schemas/validadores). */
export function samplingRepeatsValueIssue(v: unknown): string | undefined {
  if (isSamplingRepeats(v)) return undefined;
  return `deve ser um inteiro de ${SAMPLING_REPEATS_MIN} a ${SAMPLING_REPEATS_MAX} ou "auto" (recebeu ${JSON.stringify(v)})`;
}

/**
 * Clamp defensivo para número (fora do schema): 1..5; `'auto'` cai em 1 — quem
 * precisa do plano do `'auto'` usa `planRepeats`. Nunca lança.
 */
export function clampSamplingRepeats(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 1;
  return Math.min(SAMPLING_REPEATS_MAX, Math.max(SAMPLING_REPEATS_MIN, Math.round(v)));
}

// Recusas de configuração (código estável + mensagem única no CLI/MCP/HTTP/SPA).
export const SAMPLING_REPEATS_COMPARE_CODE = 'config.sampling_repeats_compare';
export const SAMPLING_REPEATS_COMPARE_MESSAGE =
  '"sampling.repeats" não vale no modo compare: o compare já tem o campo "repeats" (1..3) no topo do config — ' +
  'use "repeats": N; os dois juntos nunca valem.';
export const SAMPLING_REPEATS_AGENT_CODE = 'config.sampling_repeats_agent';
export const SAMPLING_REPEATS_AGENT_MESSAGE =
  '"sampling.repeats" é para competidor de chat; no modo agente as repetições já são "agent.repetitions" ' +
  '(1..10, gravadas em verdictsByRep) — remova sampling.repeats ou agent.';

/** Recusa de `sampling.repeats` em contexto incompatível (compare ou agente). */
export function samplingRepeatsConfigIssue(input: {
  mode: string;
  repeats?: unknown;
  /** `agent` do config (presença = modo agente). */
  agent?: unknown;
}): { code: string; message: string; hint: string } | undefined {
  if (input.repeats === undefined) return undefined;
  if (input.mode === 'compare') {
    return {
      code: SAMPLING_REPEATS_COMPARE_CODE,
      message: SAMPLING_REPEATS_COMPARE_MESSAGE,
      hint: 'No compare use "repeats": 1|2|3; em train/vary use sampling.repeats (1..5 ou "auto").',
    };
  }
  // `repeats: 1` com agente é no-op (não pede repetição nenhuma): aceito.
  if (input.agent !== undefined && input.agent !== null && input.repeats !== 1) {
    return {
      code: SAMPLING_REPEATS_AGENT_CODE,
      message: SAMPLING_REPEATS_AGENT_MESSAGE,
      hint: 'Com agent use agent.repetitions; em train/vary de chat use sampling.repeats.',
    };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Ruído (F3) → variância dentro × entre cenários
// ---------------------------------------------------------------------------

/** Troca teste-reteste padrão do §1/ROADMAP (6,4%); σd = √troca ≈ 0,253. */
export const REPEATS_DEFAULT_RETEST_FLIP = 0.064;
/** Acerto médio da base no laboratório (§1) — só informativo/validação. */
export const REPEATS_DEFAULT_BASE_ACCURACY = 0.79;
/**
 * Share conservador da variância ENTRE cenários em relação à de DENTRO:
 * 0,25 × dentro ⇒ 80% da dispersão pareada é ruído de reamostragem (§1:
 * "a dispersão observada é quase toda ruído de reamostragem"). Só se aplica
 * quando o chamador não traz uma medição própria (`betweenVariance`).
 */
export const AUTO_BETWEEN_SHARE_OF_WITHIN = 0.25;
/** Redução alvo do DESVIO da diferença pareada para `'auto'` (35%). */
export const AUTO_TARGET_STD_REDUCTION = 0.35;
/**
 * Piso absoluto de ruído "dentro" para o `'auto'` considerar que repetir não
 * ajuda: variância ≤ 1e-4 (σd ≤ 0,01 = 1 p.p. de score). Abaixo disso, m = 1.
 */
export const AUTO_NEGLIGIBLE_WITHIN_VARIANCE = 1e-4;
/** Share mínimo de variância "dentro" para repetir valer a pena (5%). */
export const AUTO_MIN_WITHIN_SHARE = 0.05;

/** Origem do ruído que o planejador aceita (a mesma da F3). */
export type RepeatsNoiseSource = 'measured' | 'history' | 'pilot' | 'fallback' | 'default';

/** Entrada de ruído da F3 (medido/histórico/piloto) para o planejador. */
export interface RepeatsNoiseInput {
  /** σd medido (desvio da diferença pareada entre duas execuções do MESMO prompt). */
  sigmaD?: number;
  /** Taxa de troca teste-reteste (alternativa a σd; binário: σd² = troca). */
  swapRate?: number;
  /** Acerto médio da base (0–1; default 0,79). */
  baseAccuracy?: number;
  /**
   * Variância ENTRE cenários da diferença pareada (opcional, medida). Ausente =
   * prior `AUTO_BETWEEN_SHARE_OF_WITHIN × dentro` (80% ruído de amostragem).
   */
  betweenVariance?: number;
  source?: RepeatsNoiseSource;
  date?: string;
  /** Pares efetivos que sustentaram o ruído. */
  n?: number;
  key?: string;
}

/** Variância resolvida do estimador de repetição (escala 0–1, par analítico = cenário). */
export interface ResolvedRepeatsVariance {
  /** Variância da diferença pareada atribuída ao ruído de amostragem (em m = 1). */
  withinVariance: number;
  /** Variância da diferença pareada ENTRE cenários (não reduz com repetição). */
  betweenVariance: number;
  totalAtM1: number;
  /** Fração da variância em m = 1 que é ruído de amostragem (0..1). */
  withinShare: number;
  sigmaD: number;
  retestFlip: number;
  baseAccuracy: number;
  source: RepeatsNoiseSource;
  origin: string;
  warnings: string[];
}

const isFiniteNonNeg = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;

const ORIGIN_LABEL: Record<RepeatsNoiseSource, string> = {
  measured: 'perfil `noise` medido',
  history: 'histórico de sessões com a mesma chave',
  pilot: 'run-piloto (limite superior do IC)',
  fallback: 'tabela σd da F3 (sem perfil/histórico)',
  default: 'padrão do laboratório (§1: troca 6,4%, base 79%)',
};

/**
 * Converte o ruído da F3 na decomposição dentro × entre cenários.
 *
 * Para o MESMO prompt, a variância da diferença pareada entre duas execuções é
 * `retestFlip` (binário) = σd²; é exatamente a parcela DENTRO do cenário que
 * repetição divide por m. A parcela ENTRE cenários é o que sobra (efeito
 * verdadeiro heterogêneo entre cenários); sem medição própria, usa o share
 * conservador de 20% da dispersão total.
 */
export function resolveRepeatsVariance(noise?: RepeatsNoiseInput | null): ResolvedRepeatsVariance {
  const warnings: string[] = [];
  const source: RepeatsNoiseSource =
    noise?.source && noise.source in ORIGIN_LABEL ? noise.source : noise ? 'measured' : 'default';
  const baseAccuracy =
    typeof noise?.baseAccuracy === 'number' &&
    Number.isFinite(noise.baseAccuracy) &&
    noise.baseAccuracy > 0 &&
    noise.baseAccuracy < 1
      ? noise.baseAccuracy
      : REPEATS_DEFAULT_BASE_ACCURACY;

  let withinVariance: number;
  let retestFlip: number;
  let sigmaD: number;
  let usouMedido = false;
  if (isFiniteNonNeg(noise?.sigmaD)) {
    sigmaD = Math.min(1, noise!.sigmaD as number);
    withinVariance = sigmaD * sigmaD;
    retestFlip = Math.min(0.5, withinVariance);
    usouMedido = true;
  } else if (isFiniteNonNeg(noise?.swapRate)) {
    retestFlip = Math.min(0.5, noise!.swapRate as number);
    withinVariance = retestFlip;
    sigmaD = Math.sqrt(retestFlip);
    usouMedido = true;
  } else {
    retestFlip = REPEATS_DEFAULT_RETEST_FLIP;
    withinVariance = retestFlip;
    sigmaD = Math.sqrt(retestFlip);
  }
  if (!usouMedido && noise) {
    warnings.push('ruído sem sigmaD/swapRate utilizável — usando o padrão do laboratório (§1).');
  } else if (!noise) {
    // Sem perfil/histórico: o plano usa o padrão do laboratório (§1), que é o
    // ruído com que a tabela de perfis foi calibrada.
  }

  let betweenVariance: number;
  if (isFiniteNonNeg(noise?.betweenVariance)) {
    betweenVariance = noise!.betweenVariance as number;
  } else {
    betweenVariance = withinVariance * AUTO_BETWEEN_SHARE_OF_WITHIN;
  }
  const totalAtM1 = withinVariance + betweenVariance;
  const withinShare = totalAtM1 > 0 ? withinVariance / totalAtM1 : 0;
  const origemBase = ORIGIN_LABEL[source];
  const detalhes: string[] = [];
  if (noise?.n !== undefined && Number.isFinite(noise.n)) detalhes.push(`n=${noise.n}`);
  if (noise?.date) detalhes.push(`data: ${noise.date.slice(0, 10)}`);
  const origin = usouMedido || source !== 'default'
    ? `${origemBase}${detalhes.length ? ` (${detalhes.join('; ')})` : ''}`
    : origemBase;
  return {
    withinVariance,
    betweenVariance,
    totalAtM1,
    withinShare,
    sigmaD,
    retestFlip,
    baseAccuracy,
    source: usouMedido ? source : 'default',
    origin,
    warnings,
  };
}

/** Desvio-padrão previsto da diferença pareada com m repetições por cenário. */
export function predictedPairedStd(
  m: number,
  withinVariance: number,
  betweenVariance: number,
): number {
  const mm = Math.max(1, Math.floor(m));
  const w = Math.max(0, withinVariance);
  const b = Math.max(0, betweenVariance);
  return Math.sqrt(b + w / mm);
}

/** Redução prevista (0..1) do desvio da diferença pareada com m repetições. */
export function predictedStdReduction(
  m: number,
  withinVariance: number,
  betweenVariance: number,
): number {
  const total1 = Math.max(0, withinVariance) + Math.max(0, betweenVariance);
  if (!(total1 > 0)) return 0;
  return Math.max(0, 1 - predictedPairedStd(m, withinVariance, betweenVariance) / Math.sqrt(total1));
}

// ---------------------------------------------------------------------------
// Plano: `sampling.repeats` → m efetivo + conta visível
// ---------------------------------------------------------------------------

export interface RepeatsCostInput {
  /** Custo estimado do run com m = 1 (USD). */
  baseUsd?: number;
  /** Custo extra de +1 repetição por cenário (competidor + juiz/duelo sem rótulo). */
  perRepeatUsd?: number;
  /** Teto da run (USD) — o extra disponível é `budgetUsd − baseUsd`. */
  budgetUsd?: number;
  /** Teto explícito para o gasto extra com repetições (USD). */
  maxExtraUsd?: number;
}

export interface RepeatsCostPlan {
  baseUsd?: number;
  perRepeatUsd?: number;
  extraUsd?: number;
  budgetUsd?: number;
  maxExtraUsd?: number;
  /** Teto efetivo do gasto extra (o menor entre `maxExtraUsd` e `budgetUsd − baseUsd`). */
  extraCapUsd?: number;
  fitsBudget?: boolean;
}

export interface RepeatsVariancePlan {
  within: number;
  between: number;
  withinShare: number;
  totalAtM1: number;
  totalAtM: number;
  stdReduction: number;
  sigmaD: number;
  retestFlip: number;
  baseAccuracy: number;
  source: RepeatsNoiseSource;
  origin: string;
}

export interface RepeatsCandidate {
  m: number;
  stdReduction: number;
  extraUsd?: number;
  withinBudget?: boolean;
  chosen: boolean;
}

/** Plano resolvido de repetições (auditoria/`--dry-run`/estimativa). */
export interface RepeatsPlan {
  schema: typeof REPEATS_PLAN_SCHEMA;
  requested: SamplingRepeats | null;
  m: number;
  source: 'explicit' | 'auto' | 'default';
  mode: string;
  /** Cenários (o par analítico). */
  scenarios: number;
  /** Pares analíticos = cenários — NUNCA cenários × m. */
  pairs: number;
  /** Observações = cenários × m. */
  observations: number;
  variance: RepeatsVariancePlan;
  targetReduction: number | null;
  cost?: RepeatsCostPlan;
  candidates: RepeatsCandidate[];
  notes: string[];
  warnings: string[];
}

export interface RepeatsPlanInput {
  mode: string;
  scenarios: number;
  repeats?: SamplingRepeats;
  noise?: RepeatsNoiseInput | null;
  cost?: RepeatsCostInput;
}

const round6 = (x: number): number => Number(x.toFixed(6)) + 0;
const round4 = (x: number): number => Number(x.toFixed(4)) + 0;
const pctText = (x: number): string => `${(x * 100).toFixed(1).replace('.', ',')}%`;
const usdText = (x: number): string => {
  if (x === 0) return '$0';
  if (Math.abs(x) < 0.0001) return '<$0.0001';
  // Valores em centavos redondos saem com 2 casas ($0.20); os demais, 4.
  if (Math.abs(x) < 1) {
    const centavos = Math.round(x * 100);
    return Math.abs(x * 100 - centavos) < 1e-9 ? `$${x.toFixed(2)}` : `$${x.toFixed(4)}`;
  }
  return `$${x.toFixed(2)}`;
};

/**
 * Resolve `sampling.repeats` no plano de repetições.
 *
 * - `undefined`: m = 1, `source: 'default'` (comportamento de main; o plano não
 *   é anexado aos records/estimativas);
 * - número 1..5: m explícito (`source: 'explicit'`), m = 1 é no-op;
 * - `'auto'`: escolhe m pelo ruído (F3) e pelo custo/teto, com a conta em
 *   `variance`/`candidates`/`notes`.
 */
export function planRepeats(input: RepeatsPlanInput): RepeatsPlan {
  const scenarios = Math.max(0, Math.floor(Number.isFinite(input.scenarios) ? input.scenarios : 0));
  const variance = resolveRepeatsVariance(input.noise);
  const warnings = [...variance.warnings];
  const notes: string[] = [];
  const requested = input.repeats === undefined ? null : input.repeats;
  const validRequested = requested === null || isSamplingRepeats(requested);
  if (requested !== null && !validRequested) {
    warnings.push(`sampling.repeats inválido (${JSON.stringify(requested)}): usando m = 1.`);
  }

  // Custo/teto: o teto do extra é o menor entre o explícito e o que sobra do
  // orçamento depois do custo base (m = 1).
  const baseUsd = isFiniteNonNeg(input.cost?.baseUsd) ? input.cost!.baseUsd : undefined;
  const perRepeatUsd = isFiniteNonNeg(input.cost?.perRepeatUsd) ? input.cost!.perRepeatUsd : undefined;
  const budgetUsd = isFiniteNonNeg(input.cost?.budgetUsd) ? input.cost!.budgetUsd : undefined;
  const maxExtraUsd = isFiniteNonNeg(input.cost?.maxExtraUsd) ? input.cost!.maxExtraUsd : undefined;
  const caps: number[] = [];
  if (maxExtraUsd !== undefined) caps.push(maxExtraUsd);
  if (budgetUsd !== undefined && baseUsd !== undefined) caps.push(Math.max(0, budgetUsd - baseUsd));
  const extraCapUsd = caps.length > 0 ? Math.min(...caps) : undefined;
  const extraUsdFor = (m: number): number | undefined =>
    perRepeatUsd !== undefined ? round6(Math.max(0, m - 1) * perRepeatUsd) : undefined;
  const withinBudgetFor = (m: number): boolean | undefined => {
    const extra = extraUsdFor(m);
    if (extra === undefined || extraCapUsd === undefined) return undefined;
    return extra <= extraCapUsd + 1e-12;
  };

  // Escolha do m.
  let m = 1;
  let source: RepeatsPlan['source'] = 'default';
  let targetReduction: number | null = null;
  if (requested === null || !validRequested) {
    m = 1;
    source = 'default';
    if (requested === null) notes.push('sem sampling.repeats: m=1 (comportamento de main; record idêntico)');
  } else if (requested === 'auto') {
    source = 'auto';
    targetReduction = AUTO_TARGET_STD_REDUCTION;
    const dentroDesprezivel =
      variance.withinVariance <= AUTO_NEGLIGIBLE_WITHIN_VARIANCE ||
      variance.withinShare < AUTO_MIN_WITHIN_SHARE;
    if (dentroDesprezivel) {
      m = 1;
      notes.push(
        `ruído dentro do cenário desprezível (σd=${variance.sigmaD.toFixed(3)}; ` +
          `${pctText(variance.withinShare)} da variância pareada) — repetir não reduz a dispersão; ` +
          'm=1 (competidor e juiz seguem 1× por cenário)',
      );
    } else {
      let escolhidoPorRuido = SAMPLING_REPEATS_MAX;
      for (let cand = SAMPLING_REPEATS_MIN; cand <= SAMPLING_REPEATS_MAX; cand += 1) {
        if (
          predictedStdReduction(cand, variance.withinVariance, variance.betweenVariance) + 1e-12 >=
          AUTO_TARGET_STD_REDUCTION
        ) {
          escolhidoPorRuido = cand;
          break;
        }
      }
      const maxReducao = predictedStdReduction(
        SAMPLING_REPEATS_MAX,
        variance.withinVariance,
        variance.betweenVariance,
      );
      if (maxReducao + 1e-12 < AUTO_TARGET_STD_REDUCTION) {
        notes.push(
          `alvo de redução de ${pctText(AUTO_TARGET_STD_REDUCTION)} não é alcançável com m≤${SAMPLING_REPEATS_MAX} ` +
            `(máximo ${pctText(maxReducao)}); usando m=${SAMPLING_REPEATS_MAX}`,
        );
      }
      m = escolhidoPorRuido;
      // Custo/teto: se o m do ruído não cabe, desce até caber (mínimo 1).
      if (perRepeatUsd !== undefined && extraCapUsd !== undefined) {
        if (perRepeatUsd <= 0) {
          // Custo zero por repetição: nada a cortar.
        } else {
          const maxAcessivel = Math.max(
            SAMPLING_REPEATS_MIN,
            Math.min(SAMPLING_REPEATS_MAX, 1 + Math.floor((extraCapUsd + 1e-12) / perRepeatUsd)),
          );
          if (maxAcessivel < m) {
            const extraAlvo = (m - 1) * perRepeatUsd;
            warnings.push(
              `custo: m reduzido de ${m} para ${maxAcessivel} para caber no teto extra de ${usdText(extraCapUsd)} ` +
                `(m=${m} custaria +${usdText(extraAlvo)})`,
            );
            notes.push(
              `custo: m reduzido de ${m} para ${maxAcessivel} (teto extra ${usdText(extraCapUsd)}; ` +
                `m=${m} custaria +${usdText(extraAlvo)})`,
            );
            m = maxAcessivel;
          }
        }
      } else if (perRepeatUsd !== undefined && extraCapUsd === undefined) {
        notes.push('custo: sem teto informado ao planejador — m escolhido só pelo ruído');
      } else {
        notes.push('custo: não informado ao planejador — a estimativa mostra o custo extra de m');
      }
    }
  } else {
    source = 'explicit';
    m = clampSamplingRepeats(requested);
    if (m === 1) notes.push('m=1 explícito = sem repetição; record idêntico ao default');
  }

  const reductionAt = (cand: number): number =>
    predictedStdReduction(cand, variance.withinVariance, variance.betweenVariance);
  const totalAtM = variance.betweenVariance + variance.withinVariance / m;
  const stdReduction = reductionAt(m);
  const extraUsd = extraUsdFor(m);
  const fitsBudget = withinBudgetFor(m);
  const costFields: RepeatsCostPlan = {
    ...(baseUsd !== undefined ? { baseUsd } : {}),
    ...(perRepeatUsd !== undefined ? { perRepeatUsd } : {}),
    ...(extraUsd !== undefined ? { extraUsd } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    ...(maxExtraUsd !== undefined ? { maxExtraUsd } : {}),
    ...(extraCapUsd !== undefined ? { extraCapUsd } : {}),
    ...(fitsBudget !== undefined ? { fitsBudget } : {}),
  };
  const candidates: RepeatsCandidate[] = [];
  for (let cand = SAMPLING_REPEATS_MIN; cand <= SAMPLING_REPEATS_MAX; cand += 1) {
    const extra = extraUsdFor(cand);
    const within = withinBudgetFor(cand);
    candidates.push({
      m: cand,
      stdReduction: round4(reductionAt(cand)),
      ...(extra !== undefined ? { extraUsd: extra } : {}),
      ...(within !== undefined ? { withinBudget: within } : {}),
      chosen: cand === m,
    });
  }

  return {
    schema: REPEATS_PLAN_SCHEMA,
    requested,
    m,
    source,
    mode: input.mode,
    scenarios,
    pairs: scenarios,
    observations: scenarios * m,
    variance: {
      within: round6(variance.withinVariance),
      between: round6(variance.betweenVariance),
      withinShare: round4(variance.withinShare),
      totalAtM1: round6(variance.totalAtM1),
      totalAtM: round6(totalAtM),
      stdReduction: round4(stdReduction),
      sigmaD: round4(variance.sigmaD),
      retestFlip: round4(variance.retestFlip),
      baseAccuracy: round4(variance.baseAccuracy),
      source: variance.source,
      origin: variance.origin,
    },
    targetReduction,
    ...(Object.keys(costFields).length > 0 ? { cost: costFields } : {}),
    candidates,
    notes,
    warnings,
  };
}

/**
 * Texto PT-BR da conta do plano (o mesmo no `--dry-run`, `estimate` e
 * `runs show`/relatório). Vazio quando não há `sampling.repeats` (default m=1)
 * — nesse caso o output tem de ser o de main, byte a byte.
 */
export function formatRepeatsPlanLines(plan: RepeatsPlan | null | undefined): string[] {
  if (!plan || plan.source === 'default') return [];
  const lines: string[] = [];
  const origem =
    plan.source === 'auto' ? 'auto' : plan.source === 'explicit' ? 'explícito' : 'padrão';
  lines.push(
    `repetições por cenário: m=${plan.m} (${origem}) — ${plan.pairs} cenário(s) = ${plan.pairs} par(es) analítico(s); ` +
      `${plan.observations} observação(ões); repetição ≠ cenário`,
  );
  const v = plan.variance;
  lines.push(
    `  ruído (F3): σd=${String(v.sigmaD).replace('.', ',')} (troca ${pctText(v.retestFlip)}) · ` +
      `dentro do cenário ${pctText(v.withinShare)} da variância · entre cenários ${pctText(1 - v.withinShare)} · origem: ${v.origin}`,
  );
  lines.push(
    `  redução prevista do desvio da diferença pareada: ${pctText(v.stdReduction)}` +
      (plan.targetReduction !== null ? ` (alvo ${pctText(plan.targetReduction)})` : ''),
  );
  const perRepeatUsd = plan.cost?.perRepeatUsd;
  if (plan.cost && perRepeatUsd !== undefined) {
    const c = plan.cost;
    const partes: string[] = [];
    if (c.extraUsd !== undefined && plan.m > 1) {
      partes.push(
        `+${usdText(perRepeatUsd)}/repetição × ${plan.m - 1} = ${usdText(c.extraUsd)} de custo extra`,
      );
    } else if (plan.m === 1) {
      partes.push(`sem custo extra (m=1; +${usdText(perRepeatUsd)}/repetição se repetir)`);
    }
    if (c.budgetUsd !== undefined) {
      partes.push(
        `teto ${usdText(c.budgetUsd)}` +
          (c.baseUsd !== undefined ? ` (base ${usdText(c.baseUsd)} + extra ${usdText(c.extraUsd ?? 0)})` : '') +
          (c.fitsBudget === true ? ': cabe' : c.fitsBudget === false ? ': NÃO cabe' : ''),
      );
    } else if (c.maxExtraUsd !== undefined) {
      partes.push(
        `teto extra ${usdText(c.maxExtraUsd)}` +
          (c.fitsBudget === true ? ': cabe' : c.fitsBudget === false ? ': NÃO cabe' : ''),
      );
    }
    if (partes.length > 0) lines.push(`  custo: ${partes.join(' · ')}`);
  }
  for (const n of plan.notes) lines.push(`  nota: ${n}`);
  for (const w of plan.warnings) lines.push(`  ! ${w}`);
  return lines;
}

// ---------------------------------------------------------------------------
// Agregação das repetições (média por cenário; verdictsByRep na forma do agente)
// ---------------------------------------------------------------------------

const isVerdict = (v: unknown): v is Verdict => v === 'resolve' || v === 'parcial' || v === 'nao';

/** Nota 0–1 de um veredito (a mesma escala de `VERDICT_SCORE`). */
export function verdictScoreOf(v: Verdict): number {
  return VERDICT_SCORE[v];
}

/**
 * Média das notas das repetições válidas (0–1). `undefined` = nenhuma
 * observação (cenário sem nota — nunca imputa 'nao'). Arredonda a 6 casas.
 */
export function meanVerdictScore(verdicts: readonly (Verdict | undefined)[]): number | undefined {
  const valid = verdicts.filter(isVerdict);
  if (valid.length === 0) return undefined;
  const soma = valid.reduce((s, v) => s + VERDICT_SCORE[v], 0);
  return round6(soma / valid.length);
}

export interface RepVerdictAggregate {
  /** Veredito agregado (mediana inferior/maioria) — compatibilidade/UI. */
  verdictByContestant: Record<string, Verdict>;
  /** Vereditos VÁLIDOS por repetição, na ordem das reps (forma do agente). */
  verdictsByRep: Record<string, Verdict[]>;
  /** Reps SEM veredito por contestant (erro de infra/juiz) — só > 0. */
  repIncomplete: Record<string, number>;
  /** Nota do cenário = média das reps válidas (escala 0–1). */
  meanScoreByContestant: Record<string, number>;
  /** Motivo apenas para contestant SEM nenhuma rep válida. */
  verdictErrorByContestant: Record<string, VerdictError>;
}

const VERDICT_SOURCE_ORDER: readonly VerdictSource[] = ['degraded', 'judge', 'ground-truth', 'auto'];

/** Prioridade da origem quando as reps discordam (pior fonte primeiro, como no agente). */
function pickVerdictSource(sources: readonly (VerdictSource | undefined)[]): VerdictSource | undefined {
  const set = new Set(sources.filter((s): s is VerdictSource => s !== undefined));
  return VERDICT_SOURCE_ORDER.find((s) => set.has(s));
}

const CONFIDENCE_ORDER: readonly JudgeConfidence[] = ['baixa', 'media', 'alta'];
/** Menor confiança entre as reps (triagem humana pelo lado seguro). */
function minConfidenceOf(values: readonly (JudgeConfidence | undefined)[]): JudgeConfidence | undefined {
  const set = new Set(values.filter((c): c is JudgeConfidence => c !== undefined));
  for (const c of CONFIDENCE_ORDER) if (set.has(c)) return c;
  return undefined;
}

/**
 * Agrega vereditos POR REPETIÇÃO em veredito agregado + vetor válido +
 * contagem de reps sem veredito + MÉDIA do cenário. Puro: é o núcleo dos
 * cenários 1 e 2 da E4 (m=3 resolve/nao/resolve → média 0,667 e 3 entradas em
 * `verdictsByRep`; uma rep com erro de infra → média das válidas e `repIncomplete`).
 *
 * `byRep[contestantId]` tem uma posição por repetição; `undefined` = rep sem
 * veredito (erro de infraestrutura, bloqueio, juiz falhou). `errorsByRep` é
 * opcional e só alimenta `verdictErrorByContestant` quando TODAS falharam.
 */
export function aggregateRepVerdicts(
  byRep: Readonly<Record<string, readonly (Verdict | undefined)[]>>,
  opts: { errorsByRep?: Readonly<Record<string, readonly (VerdictError | undefined)[]>> } = {},
): RepVerdictAggregate {
  const out: RepVerdictAggregate = {
    verdictByContestant: {},
    verdictsByRep: {},
    repIncomplete: {},
    meanScoreByContestant: {},
    verdictErrorByContestant: {},
  };
  for (const [cid, reps] of Object.entries(byRep)) {
    const lista = Array.isArray(reps) ? reps : [];
    const valid = lista.filter(isVerdict);
    const faltando = lista.length - valid.length;
    if (valid.length > 0) {
      const agg = aggregateVerdicts(valid);
      if (agg) out.verdictByContestant[cid] = agg.verdict;
      out.verdictsByRep[cid] = valid;
      out.meanScoreByContestant[cid] = round6(
        valid.reduce((s, v) => s + VERDICT_SCORE[v], 0) / valid.length,
      );
      if (faltando > 0) out.repIncomplete[cid] = faltando;
    } else {
      if (lista.length > 0) out.repIncomplete[cid] = lista.length;
      const erros = opts.errorsByRep?.[cid] ?? [];
      const primeiro = erros.find((e): e is VerdictError => e !== undefined);
      out.verdictErrorByContestant[cid] = primeiro ?? {
        kind: 'invalid_output',
        message: lista.length > 0
          ? `Nenhuma das ${lista.length} repetição(ões) teve veredito.`
          : 'Sem repetição observada.',
      };
    }
  }
  return out;
}

/** Nota de uma célula de decisão do juiz (banda) — `auto` é a única sem escalada. */
const BAND_RANK: Record<string, number> = { auto: 0, hitl: 1, abstain: 2, failed: 3 };

/**
 * Célula de decisão representativa das m repetições: a de PIOR banda (se
 * qualquer rep escalou, guarda a escalada — o histórico de escalada da F6 não
 * subestima o custo). Sem banda conhecida, a primeira célula.
 */
function pickDecisionCell(
  cells: readonly (DecisionJudgeCell | undefined)[],
): DecisionJudgeCell | undefined {
  const validas = cells.filter((c): c is DecisionJudgeCell => Boolean(c));
  if (validas.length === 0) return undefined;
  let melhor = validas[0];
  let rank = BAND_RANK[melhor.band] ?? -1;
  for (const c of validas.slice(1)) {
    const r = BAND_RANK[c.band] ?? -1;
    if (r > rank) {
      melhor = c;
      rank = r;
    }
  }
  return melhor;
}

/**
 * Agrega os resultados ponto-a-ponto das m repetições num único
 * `ReferenceJudgeResult` de cenário. Preserva o formato do agente
 * (`verdictsByRep`, `repIncomplete`) e acrescenta `meanScoreByContestant` — a
 * nota do cenário usada por gate/reavaliação/holdout. `m=1` NÃO passa por aqui
 * (o record tem de ficar idêntico ao de main).
 */
export function aggregateReferenceJudgeReps(
  repJudges: readonly ReferenceJudgeResult[],
  contestants: readonly string[],
): ReferenceJudgeResult {
  const m = repJudges.length;
  const ids = [...new Set([...contestants, ...repJudges.flatMap((r) => Object.keys(r.verdictByContestant ?? {}))])];
  const byRep: Record<string, (Verdict | undefined)[]> = {};
  const errorsByRep: Record<string, (VerdictError | undefined)[]> = {};
  for (const cid of ids) {
    byRep[cid] = repJudges.map((r) => r.verdictByContestant?.[cid]);
    errorsByRep[cid] = repJudges.map((r) => r.verdictErrorByContestant?.[cid]);
  }
  const agg = aggregateRepVerdicts(byRep, { errorsByRep });

  const explanationByContestant: Record<string, string> = {};
  const verdictSourceByContestant: Record<string, VerdictSource> = {};
  const confidenceByContestant: Record<string, JudgeConfidence> = {};
  const canaryByContestant: Record<string, string[]> = {};
  const judgeVotesByContestant: Record<string, JudgeVote[]> = {};
  const verdictTieByContestant: Record<string, Verdict[]> = {};
  const limitCutByContestant: Record<string, number> = {};
  const judgeErrorByContestant: Record<string, number> = {};
  const unscoredRepsByContestant: Record<string, number> = {};
  const decisionByContestant: Record<string, DecisionJudgeCell> = {};

  for (const cid of ids) {
    const valid = agg.verdictsByRep[cid];
    const alvo = agg.verdictByContestant[cid];
    if (valid && valid.length > 0 && alvo !== undefined) {
      // Rep representativa: a primeira que votou o veredito agregado (nunca a
      // de voto mais alto num empate).
      const idx = repJudges.findIndex((r) => r.verdictByContestant?.[cid] === alvo);
      const pos = idx >= 0 ? idx : 0;
      const rep = repJudges[pos];
      if (rep?.explanationByContestant?.[cid] !== undefined) {
        explanationByContestant[cid] = rep.explanationByContestant[cid];
      }
      const fonte = pickVerdictSource(repJudges.map((r) => r.verdictSourceByContestant?.[cid]));
      if (fonte) verdictSourceByContestant[cid] = fonte;
      const conf = minConfidenceOf(repJudges.map((r) => r.confidenceByContestant?.[cid]));
      if (conf) confidenceByContestant[cid] = conf;
      if (rep?.canaryByContestant?.[cid]) canaryByContestant[cid] = rep.canaryByContestant[cid];
      if (rep?.judgeVotesByContestant?.[cid]) judgeVotesByContestant[cid] = rep.judgeVotesByContestant[cid];
      if (rep?.verdictTieByContestant?.[cid]) verdictTieByContestant[cid] = rep.verdictTieByContestant[cid];
    }
    const cortes = repJudges.reduce((s, r) => s + (r.limitCutByContestant?.[cid] ?? 0), 0);
    if (cortes > 0) limitCutByContestant[cid] = cortes;
    const jErros = repJudges.reduce((s, r) => s + (r.judgeErrorByContestant?.[cid] ?? 0), 0);
    if (jErros > 0) judgeErrorByContestant[cid] = jErros;
    const naoJulgadas = repJudges.reduce((s, r) => s + (r.unscoredRepsByContestant?.[cid] ?? 0), 0);
    if (naoJulgadas > 0) unscoredRepsByContestant[cid] = naoJulgadas;
    const cell = pickDecisionCell(repJudges.map((r) => r.decisionByContestant?.[cid]));
    if (cell) decisionByContestant[cid] = cell;
  }

  const fallback = repJudges.find((r) => r.decisionFallback)?.decisionFallback;
  const cascade = repJudges.find((r) => r.cascade)?.cascade;
  const judgeModelId = repJudges.find((r) => r.judgeModelId)?.judgeModelId ?? '';
  const todasInconclusivas =
    repJudges.length > 0 &&
    repJudges.every((r) => r.inconclusive === true) &&
    Object.keys(agg.verdictByContestant).length === 0;

  return {
    ...(cascade ? { cascade } : {}),
    verdictByContestant: agg.verdictByContestant,
    explanationByContestant,
    verdictSourceByContestant,
    verdictErrorByContestant: agg.verdictErrorByContestant,
    ...(Object.keys(verdictTieByContestant).length > 0 ? { verdictTieByContestant } : {}),
    ...(Object.keys(canaryByContestant).length > 0 ? { canaryByContestant } : {}),
    ...(Object.keys(confidenceByContestant).length > 0 ? { confidenceByContestant } : {}),
    ...(Object.keys(judgeVotesByContestant).length > 0 ? { judgeVotesByContestant } : {}),
    judgeModelId,
    ...(Object.keys(decisionByContestant).length > 0 ? { decisionByContestant } : {}),
    ...(fallback ? { decisionFallback: fallback } : {}),
    verdictsByRep: agg.verdictsByRep,
    ...(Object.keys(agg.repIncomplete).length > 0 ? { repIncomplete: agg.repIncomplete } : {}),
    meanScoreByContestant: agg.meanScoreByContestant,
    ...(Object.keys(limitCutByContestant).length > 0 ? { limitCutByContestant } : {}),
    ...(Object.keys(judgeErrorByContestant).length > 0 ? { judgeErrorByContestant } : {}),
    ...(Object.keys(unscoredRepsByContestant).length > 0 ? { unscoredRepsByContestant } : {}),
    ...(todasInconclusivas ? { inconclusive: true } : {}),
    ...(m === 0 ? { inconclusive: true } : {}),
  };
}

/**
 * Agrega os resultados LISTWISE das m repetições (fallback sem gabarito) num
 * único `JudgeResult` de cenário: vereditos médios + `verdictsByRep` +
 * `meanScoreByContestant`; ranking pelo score médio (tie: colocação média nas
 * reps). `judges`/`rawJudgeText`/`blindMap` vêm da 1ª rep (diagnóstico); a
 * decisão de nota/gate usa os vereditos médios.
 */
export function aggregateJudgeResults(
  repJudges: readonly JudgeResult[],
  contestants: readonly string[],
): JudgeResult {
  const ids = [...new Set([...contestants, ...repJudges.flatMap((r) => Object.keys(r.verdictByContestant ?? {}))])];
  const byRep: Record<string, (Verdict | undefined)[]> = {};
  const errorsByRep: Record<string, (VerdictError | undefined)[]> = {};
  for (const cid of ids) {
    byRep[cid] = repJudges.map((r) => r.verdictByContestant?.[cid]);
    errorsByRep[cid] = repJudges.map((r) => r.verdictErrorByContestant?.[cid]);
  }
  const agg = aggregateRepVerdicts(byRep, { errorsByRep });

  const verdictSourceByContestant: Record<string, VerdictSource> = {};
  const verdictTieByContestant: Record<string, Verdict[]> = {};
  const acceptableByContestant: Record<string, boolean> = {};
  const decisionByContestant: Record<string, DecisionJudgeCell> = {};
  const placements = new Map<string, number[]>();
  repJudges.forEach((r) => {
    r.rankedContestantIds.forEach((cid, idx) => {
      const arr = placements.get(cid) ?? [];
      arr.push(idx);
      placements.set(cid, arr);
    });
  });
  for (const cid of ids) {
    const alvo = agg.verdictByContestant[cid];
    if (alvo !== undefined) {
      acceptableByContestant[cid] = alvo !== 'nao';
      const rep = repJudges.find((r) => r.verdictByContestant?.[cid] === alvo);
      const fonte = pickVerdictSource(repJudges.map((r) => r.verdictSourceByContestant?.[cid]));
      if (fonte) verdictSourceByContestant[cid] = fonte;
      if (rep?.verdictTieByContestant?.[cid]) verdictTieByContestant[cid] = rep.verdictTieByContestant[cid];
    }
    const cell = pickDecisionCell(repJudges.map((r) => r.decisionByContestant?.[cid]));
    if (cell) decisionByContestant[cid] = cell;
  }
  const meanPlacement = (cid: string): number => {
    const arr = placements.get(cid) ?? [];
    return arr.length > 0 ? arr.reduce((s, x) => s + x, 0) / arr.length : Number.POSITIVE_INFINITY;
  };
  const rankedContestantIds = Object.keys(agg.meanScoreByContestant).sort((a, b) => {
    const d = (agg.meanScoreByContestant[b] ?? 0) - (agg.meanScoreByContestant[a] ?? 0);
    if (d !== 0) return d;
    const dp = meanPlacement(a) - meanPlacement(b);
    if (Number.isFinite(dp) && dp !== 0) return dp;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const primeira = repJudges[0];
  const fallback = repJudges.find((r) => r.decisionFallback)?.decisionFallback;
  const cascade = repJudges.find((r) => r.cascade)?.cascade;
  const todasInconclusivas =
    repJudges.length > 0 &&
    repJudges.every((r) => r.inconclusive === true) &&
    Object.keys(agg.verdictByContestant).length === 0;
  return {
    ...(cascade ? { cascade } : {}),
    rankedContestantIds,
    acceptableByContestant,
    verdictByContestant: agg.verdictByContestant,
    verdictSourceByContestant,
    verdictErrorByContestant: agg.verdictErrorByContestant,
    ...(Object.keys(verdictTieByContestant).length > 0 ? { verdictTieByContestant } : {}),
    judges: primeira?.judges ?? [],
    blindMap: primeira?.blindMap ?? {},
    rawJudgeText: primeira?.rawJudgeText ?? '',
    ...(Object.keys(decisionByContestant).length > 0 ? { decisionByContestant } : {}),
    ...(fallback ? { decisionFallback: fallback } : {}),
    verdictsByRep: agg.verdictsByRep,
    ...(Object.keys(agg.repIncomplete).length > 0 ? { repIncomplete: agg.repIncomplete } : {}),
    meanScoreByContestant: agg.meanScoreByContestant,
    ...(todasInconclusivas ? { inconclusive: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Duelos/finais com repetições: cada round = uma repetição (mesmos finalistas)
// ---------------------------------------------------------------------------

const flipDuelOutcome = (o: 'a' | 'b' | 'tie'): 'a' | 'b' | 'tie' =>
  o === 'a' ? 'b' : o === 'b' ? 'a' : 'tie';

const pairKeyOf = (a: string, b: string): string => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/**
 * Agrega os duelos das m repetições de um cenário num único `StageDuels`: por
 * PAR de finalistas, o resultado é a MAIORIA dos rounds (empate de contagem ou
 * rounds divididos ⇒ empate). Fica UM duelo por par por cenário — o par
 * analítico continua sendo o cenário, nunca n×m. `winRate`/colocação saem da
 * mesma matemática (`standingsFromDuels`). `rounds.length === 1` devolve o
 * próprio objeto (m=1 idêntico).
 */
export function aggregateStageDuels(rounds: readonly StageDuels[]): StageDuels {
  if (rounds.length === 0) {
    return { placementByContestant: {}, order: [], winRate: {}, duels: [], topK: 0 };
  }
  if (rounds.length === 1) return rounds[0]!;

  interface Par {
    a: string;
    b: string;
    outcomes: DuelOutcome[];
    failures: DuelFailure[];
  }
  const pares = new Map<string, Par>();
  const ordemPares: string[] = [];
  for (const round of rounds) {
    for (const d of round.duels ?? []) {
      const k = pairKeyOf(d.a, d.b);
      let p = pares.get(k);
      if (!p) {
        p = { a: d.a, b: d.b, outcomes: [], failures: [] };
        pares.set(k, p);
        ordemPares.push(k);
      }
      p.outcomes.push(d);
    }
    for (const f of round.failedDuels ?? []) {
      const k = pairKeyOf(f.a, f.b);
      let p = pares.get(k);
      if (!p) {
        p = { a: f.a, b: f.b, outcomes: [], failures: [] };
        pares.set(k, p);
        ordemPares.push(k);
      }
      p.failures.push(f);
    }
  }

  const normalizar = (d: DuelOutcome, p: Par): DuelOutcome => {
    if (d.a === p.a) return d;
    return {
      ...d,
      a: d.b,
      b: d.a,
      outcome: flipDuelOutcome(d.outcome),
      order1: d.order2,
      order2: d.order1,
    };
  };
  const duels: DuelOutcome[] = [];
  const failedDuels: DuelFailure[] = [];
  for (const k of ordemPares) {
    const p = pares.get(k)!;
    if (p.outcomes.length === 0) {
      const f = p.failures[0]!;
      const alinhado: DuelFailure =
        f.a === p.a
          ? f
          : {
              ...f,
              a: f.b,
              b: f.a,
              ...(f.order1 ? { order1: f.order2 } : {}),
              ...(f.order2 ? { order2: f.order1 } : {}),
            };
      failedDuels.push(alinhado);
      continue;
    }
    const norm = p.outcomes.map((d) => normalizar(d, p));
    const contagem = { a: 0, b: 0, tie: 0 };
    for (const d of norm) contagem[d.outcome] += 1;
    let agregado: 'a' | 'b' | 'tie';
    if (contagem.a > contagem.b && contagem.a > contagem.tie) agregado = 'a';
    else if (contagem.b > contagem.a && contagem.b > contagem.tie) agregado = 'b';
    else agregado = 'tie';
    const representante = norm.find((d) => d.outcome === agregado) ?? norm[0]!;
    duels.push({ ...representante, outcome: agregado });
  }

  const ids = [
    ...new Set([
      ...rounds.flatMap((r) => [...(r.order ?? []), ...Object.keys(r.placementByContestant ?? {}), ...Object.keys(r.winRate ?? {})]),
      ...duels.flatMap((d) => [d.a, d.b]),
      ...failedDuels.flatMap((d) => [d.a, d.b]),
    ]),
  ];
  const { winRate, placementById, order } = standingsFromDuels(ids, duels);
  return {
    placementByContestant: placementById,
    order,
    winRate,
    duels,
    ...(failedDuels.length > 0 ? { failedDuels } : {}),
    topK: rounds[0]!.topK,
  };
}

// ---------------------------------------------------------------------------
// Diversos: respostas repetidas
// ---------------------------------------------------------------------------

/** `true` quando a resposta pertence à repetição `rep` (ausente = rep 0). */
export function responseRep(r: Pick<CompetitorResponse, 'rep'>): number {
  return typeof r.rep === 'number' && Number.isFinite(r.rep) && r.rep >= 0 ? Math.floor(r.rep) : 0;
}

/**
 * Respostas de UMA repetição, na ordem dos contestants (uma por contestant).
 * Usada para julgar/duelar cada repetição como um "round" independente com os
 * mesmos participantes. Sem `rep` na resposta, o índice é 0.
 */
export function responsesOfRep(
  responses: readonly CompetitorResponse[],
  rep: number,
  contestantIds: readonly string[],
): CompetitorResponse[] {
  const porId = new Map<string, CompetitorResponse>();
  for (const r of responses) {
    if (responseRep(r) !== rep) continue;
    if (!porId.has(r.contestantId)) porId.set(r.contestantId, r);
  }
  const out: CompetitorResponse[] = [];
  for (const id of contestantIds) {
    const r = porId.get(id);
    if (r) out.push(r);
  }
  return out;
}
