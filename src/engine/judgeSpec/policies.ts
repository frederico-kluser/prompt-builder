// J7 — BANDAS CALIBRADAS POR MODELO E DEFINIÇÃO (`judge-bench-policy@1`).
//
// O `confidence` do modelo de decisão é opaco e definido por fornecedor: o
// mesmo limiar (0,90 / 0,50) significa coisas diferentes em modelos diferentes.
// Aqui os limiares deixam de ser um default único e passam a ser uma POLÍTICA
// ajustada em dados rotulados (split `calib`), por par de modelo, definição do
// juiz (`spec`) e agregação do júri, com uma garantia estatística declarada.
//
// Garantia (Trust or Escalate, arXiv 2407.18370): para cada limiar candidato
// (do mais alto para o mais baixo em sinal), calcula-se o limite superior de
// Clopper-Pearson do ERRO da banda `auto` no nível `delta` (confiança 1−delta).
// O limiar é aprovado quando esse limite fica ≤ 1−alvo. Os primeiros limiares
// (poucos pontos) costumam NÃO ter suporte estatístico e são pulados; parada no
// PRIMEIRO limiar que volta a furar o alvo depois de ter aprovado (caminhada
// fixa, sem espiar o split `holdout`). Sem nenhum aprovado, a banda `auto` fica
// DESLIGADA (tudo escala) — nunca se inventa um limiar.
//
// Tabela embutida (`JUDGE_POLICY_TABLE`): hoje VAZIA. A campanha paga da J5
// (portão G2) não foi executada e a regra é dura — NÃO invente linha na
// tabela; só entra linha MEDIDA na J5. Com `judging.decision.policy:
// 'calibrated'` e sem linha para o par, o pré-voo recusa (exit 3) dizendo o
// comando a rodar. O caminho `{ path }` aceita a política gerada por
// `judge bench fit` (e a inline pela API/aba).
//
// Puro (sem Node, sem disco, sem rede): o web re-exporta pelo shim
// `web/src/engine/judgeSpec.ts`. A leitura de `{ path }` é costura do CLI
// (`src/cli/judgePolicyIo.ts`).

import { z } from 'zod';
import { AUTO_OFF, MIN_FIT_POINTS, ceilThreshold } from '../jev/calibration.js';
import { isPlainObject } from '../jev/wire.js';
import { contentHash } from '../hash.js';

export { AUTO_OFF, MIN_FIT_POINTS };

/** Discriminador de versão do arquivo de política gerado por `judge bench fit`. */
export const JUDGE_POLICY_FORMAT = 'judge-bench-policy@1' as const;

/** Alvo e delta default do ajuste garantido (ROADMAP J7). */
export const FIT_TARGET_DEFAULT = 0.95;
export const FIT_DELTA_DEFAULT = 0.1;

/** `hitl` default do juiz (o auto calibrado pode rebaixá-lo, nunca subi-lo). */
export const JUDGE_POLICY_DEFAULT_HITL = 0.5;

/** Defaults de banda do juiz (o `decisionJudge` passa os dele; fallback puro). */
export const JUDGE_POLICY_DEFAULT_BANDS = { auto: 0.9, hitl: 0.5 } as const;

export type JudgePolicyAggregation = 'single' | 'unanimous' | 'majority';
export const JUDGE_POLICY_AGGREGATIONS: readonly JudgePolicyAggregation[] = [
  'single',
  'unanimous',
  'majority',
] as const;

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
const round4 = (v: number): number => Math.round((v + Number.EPSILON) * 1e4) / 1e4;
/** Arredonda para CIMA em 4 casas (limite superior conservador). */
const ceil4 = (v: number): number => Math.ceil(v * 1e4 - 1e-9) / 1e4;
const pct = (v: number): string => `${(v * 100).toFixed(1).replace('.', ',')}%`;

// ---------------------------------------------------------------------------
// Clopper-Pearson (binomial exato, uma cauda) — puro, sem dependências
// ---------------------------------------------------------------------------

const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
  1.5056327351493116e-7,
] as const;

/** log Γ(x) — aproximação de Lanczos (g = 7), a mesma de `src/stats.ts`. */
function logGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  let z = x - 1;
  let a = LANCZOS[0] as number;
  const t = z + 7.5;
  for (let i = 1; i < LANCZOS.length; i += 1) a += (LANCZOS[i] as number) / (z + i);
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}

/**
 * Função beta incompleta regularizada `I_x(a, b)` (fração contínua de Lentz,
 * Numerical Recipes). `a, b > 0`, `x ∈ [0,1]`.
 */
function regularizedBeta(a: number, b: number, x: number): number {
  if (!(x > 0)) return 0;
  if (x >= 1) return 1;
  const lnBeta = logGamma(a) + logGamma(b) - logGamma(a + b);
  const front = Math.exp(Math.log(x) * a + Math.log(1 - x) * b - lnBeta);
  const useCF = x < (a + 1) / (a + b + 2);
  const aa = useCF ? a : b;
  const bb = useCF ? b : a;
  const xx = useCF ? x : 1 - x;
  let c = 1;
  let d = 1 - ((aa + bb) * xx) / (aa + 1);
  if (Math.abs(d) < 1e-300) d = 1e-300;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m += 1) {
    const m2 = 2 * m;
    const num1 = (m * (bb - m) * xx) / ((aa + m2 - 1) * (aa + m2));
    d = 1 + num1 * d;
    if (Math.abs(d) < 1e-300) d = 1e-300;
    c = 1 + num1 / c;
    if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d;
    h *= d * c;
    const num2 = -((aa + m) * (aa + bb + m) * xx) / ((aa + m2) * (aa + m2 + 1));
    d = 1 + num2 * d;
    if (Math.abs(d) < 1e-300) d = 1e-300;
    c = 1 + num2 / c;
    if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-12) break;
  }
  const value = (front * h) / aa;
  return clamp01(useCF ? value : 1 - value);
}

/** P(Bin(n, p) ≤ k) para k ∈ [0, n] — exato (beta incompleta). */
function binomialCdfAtMost(k: number, n: number, p: number): number {
  if (k < 0) return 0;
  if (k >= n) return 1;
  return regularizedBeta(n - k, k + 1, 1 - p);
}

/**
 * Limite superior de Clopper-Pearson para a taxa de erro a partir de
 * `errors` erros em `n` observações, no nível `delta` (confiança 1−delta).
 * Resolve `P(Bin(n, p) ≤ errors) = delta` (uma cauda, exato).
 *
 * Propriedades: `errors = 0 ⇒ 1 − delta^(1/n)`; `errors ≥ n ⇒ 1`; cresce com
 * a taxa de erro e DIMINUI com `n`. `delta` fora de (0,1) devolve 1
 * (conservador: não aprova nada).
 */
export function clopperPearsonUpper(errors: number, n: number, delta: number): number {
  if (!(n > 0) || !Number.isFinite(n)) return 1;
  if (!(delta > 0 && delta < 1)) return 1;
  const k = Math.max(0, Math.min(Math.floor(n), Math.floor(errors)));
  if (k <= 0) return 1 - Math.pow(delta, 1 / n);
  if (k >= n) return 1;
  // F(p) = P(Bin(n,p) ≤ k) é decrescente em p; F(0)=1, F(1)=0.
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 80; i += 1) {
    const mid = (lo + hi) / 2;
    if (binomialCdfAtMost(k, n, mid) > delta) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

// ---------------------------------------------------------------------------
// Ajuste garantido (`fitThresholdsGuaranteed`)
// ---------------------------------------------------------------------------

/** Ponto do split `calib`: sinal lido pela banda (`confidence`) e se acertou o ouro. */
export interface FitThresholdPoint {
  signal: number;
  correct: boolean;
}

export interface FitThresholdsGuaranteedOptions {
  /** `hitl` default quando o auto é ligado (o efetivo é `min(defaultHitl, auto)`). */
  defaultHitl?: number;
}

export interface FitThresholdsGuaranteedOk {
  ok: true;
  /** Limiar `auto` (sinal ≥ auto decide sozinho) ou `null` quando desligado. */
  auto: number | null;
  /** `true` = nenhum limiar atingiu o alvo com garantia — tudo escala. */
  autoDisabled: boolean;
  /** Limiar `hitl` efetivo (`min(defaultHitl, auto)`; default quando auto desligado). */
  hitl: number;
  /** Fração dos pontos válidos cobertos pela banda `auto` (0 quando desligado). */
  coverage: number;
  /** Precisão EMPÍRICA da banda `auto` no split calib (null quando desligado). */
  precision: number | null;
  /** Limite superior de Clopper-Pearson do erro no limiar aprovado (null se desligado). */
  upperErrorLimit: number | null;
  /** Pontos válidos (sinal finito) usados no ajuste. */
  n: number;
  /** Pontos na banda `auto`. */
  nAuto: number;
  targetPrecision: number;
  delta: number;
  /** Explicação PT-BR determinística (relatório/CLI). */
  message: string;
}

export interface FitThresholdsGuaranteedRefusal {
  ok: false;
  reason: 'min-points' | 'invalid-params';
  n: number;
  minPoints: number;
  message: string;
}

export type FitThresholdsGuaranteedResult = FitThresholdsGuaranteedOk | FitThresholdsGuaranteedRefusal;

/**
 * Ajuste com GARANTIA estatística declarada (J7 item 1):
 *
 *   - percorre os limiares (valores distintos de `signal`) do MAIS ALTO para o
 *     MAIS BAIXO;
 *   - em cada limiar calcula o limite superior de Clopper-Pearson do ERRO da
 *     banda `auto` no nível `delta` (`clopperPearsonUpper`);
 *   - limiares sem suporte (limite > 1−alvo) são pulados enquanto NENHUM foi
 *     aprovado (é o começo da caminhada: poucos pontos, IC largo);
 *   - depois de aprovado, para no PRIMEIRO limiar em que o limite superior
 *     volta a passar de 1−alvo (caminhada fixa — nada de olhar o holdout ou
 *     continuar varrendo depois de furar a garantia);
 *   - devolve o ÚLTIMO aprovado (maior cobertura com a garantia), cobertura,
 *     precisão e limite; sem nenhum aprovado, `autoDisabled: true` (tudo
 *     escala) e a mensagem explica;
 *   - com menos de `MIN_FIT_POINTS` (20) pontos válidos, RECUSA (sem ajuste).
 *
 * O limiar devolvido é arredondado para CIMA em 4 casas (`ceilThreshold`):
 * arredondar para baixo poderia admitir um ponto logo abaixo do corte. Se o
 * arredondamento excluir o ponto de fronteira e piorar o IC, o limiar exato
 * do dado é mantido (a garantia nunca é trocada por causa de formatação).
 */
export function fitThresholdsGuaranteed(
  points: readonly FitThresholdPoint[],
  target: number,
  delta: number,
  opts: FitThresholdsGuaranteedOptions = {},
): FitThresholdsGuaranteedResult {
  const defaultHitl = clamp01(opts.defaultHitl ?? JUDGE_POLICY_DEFAULT_HITL);
  const valid = points
    .filter((p) => p && typeof p.signal === 'number' && Number.isFinite(p.signal))
    .map((p) => ({ signal: p.signal, correct: p.correct === true }))
    .sort((a, b) => b.signal - a.signal);
  const nTotal = valid.length;
  if (!(target > 0 && target <= 1) || !(delta > 0 && delta < 1)) {
    return {
      ok: false,
      reason: 'invalid-params',
      n: nTotal,
      minPoints: MIN_FIT_POINTS,
      message: `alvo (${target}) deve estar em (0, 1] e delta (${delta}) em (0, 1).`,
    };
  }
  if (nTotal < MIN_FIT_POINTS) {
    return {
      ok: false,
      reason: 'min-points',
      n: nTotal,
      minPoints: MIN_FIT_POINTS,
      message:
        `pontos insuficientes para ajustar a política: ${nTotal} ponto(s) válido(s) no split calib, mínimo de ` +
        `${MIN_FIT_POINTS} (MIN_FIT_POINTS) — não há ajuste com garantia.`,
    };
  }

  const targetError = 1 - target;
  let approved: { auto: number; nAuto: number; correctAuto: number; upper: number } | null = null;
  let i = 0;
  let correct = 0;
  while (i < nTotal) {
    const sig = valid[i]!.signal;
    // Fecha o grupo inteiro de empates ANTES de avaliar (sinal contínuo).
    while (i < nTotal && valid[i]!.signal === sig) {
      if (valid[i]!.correct) correct += 1;
      i += 1;
    }
    const n = i;
    const upper = clopperPearsonUpper(n - correct, n, delta);
    if (upper <= targetError + 1e-12) {
      const auto = ceilThreshold(sig);
      let nAuto = 0;
      let correctAuto = 0;
      for (const p of valid) {
        if (p.signal >= auto) {
          nAuto += 1;
          if (p.correct) correctAuto += 1;
        }
      }
      // O arredondamento pode excluir pontos de fronteira; se o IC do corte
      // efetivo piorar, mantém o sinal exato do dado (a garantia manda).
      const upperRounded = clopperPearsonUpper(nAuto - correctAuto, nAuto, delta);
      if (upperRounded <= targetError + 1e-12) {
        approved = { auto, nAuto, correctAuto, upper: upperRounded };
      } else {
        approved = { auto: sig, nAuto: n, correctAuto: correct, upper };
      }
    } else if (approved) {
      break;
    }
  }

  if (!approved) {
    return {
      ok: true,
      auto: null,
      autoDisabled: true,
      hitl: defaultHitl,
      coverage: 0,
      precision: null,
      upperErrorLimit: null,
      n: nTotal,
      nAuto: 0,
      targetPrecision: target,
      delta,
      message:
        `nenhum limiar atingiu o alvo ${target} com garantia (delta ${delta}): o limite superior de ` +
        `Clopper-Pearson do erro nunca ficou ≤ ${round4(targetError)} — banda auto DESLIGADA (tudo escala).`,
    };
  }

  const precision = round4(approved.correctAuto / approved.nAuto);
  const coverage = round4(approved.nAuto / nTotal);
  // Limite arredondado para CIMA em 4 casas — nunca abaixo do valor real; e
  // nunca acima de 1−alvo (o arredondamento pode somar < 1e-4 ao valor).
  const upperErrorLimit = Math.min(ceil4(approved.upper), targetError);
  const auto = approved.auto;
  const hitl = Math.min(defaultHitl, auto);
  return {
    ok: true,
    auto,
    autoDisabled: false,
    hitl,
    coverage,
    precision,
    upperErrorLimit,
    n: nTotal,
    nAuto: approved.nAuto,
    targetPrecision: target,
    delta,
    message:
      `limiar garantido: auto ${auto} (alvo ${target}, delta ${delta}); cobertura ${coverage} ` +
      `(${approved.nAuto}/${nTotal}), precisão ${precision}, limite superior do erro ${upperErrorLimit} ≤ ${round4(targetError)}.`,
  };
}

// ---------------------------------------------------------------------------
// Política (`judge-bench-policy@1`) e tabela embutida
// ---------------------------------------------------------------------------

/** Campos de uma política ajustada (arquivo, linha da tabela ou inline). */
export interface JudgePolicyFit {
  /** Modelo principal (ou único) para o qual os limiares foram ajustados. */
  model: string;
  /** Id da definição do juiz (`builtin@1`, `minha-spec@1`, …). */
  specId: string;
  /** Hash da DEFINIÇÃO (`hashJudgeSpec`), não o hash de identidade do banco. */
  specHash: string;
  /** `single` (sem júri) | `unanimous` | `majority`. */
  aggregation: JudgePolicyAggregation;
  /** Júri: confiança mínima do membro principal para a banda `auto` (além do acordo). */
  minMainConfidence?: number;
  /** Limiar `auto` (sinal ≥ auto decide sozinho); `null` = auto desligado. */
  auto: number | null;
  /** Limiar `hitl` (sinal ≥ hitl escala; abaixo abstém). */
  hitl: number;
  targetPrecision: number;
  delta: number;
  /** Pontos válidos do split `calib` usados no ajuste. */
  n: number;
  /** Cobertura e precisão empíricas da banda `auto` no split `calib`. */
  coverage: number;
  precision: number | null;
  /** Limite superior de Clopper-Pearson do erro no limiar aprovado. */
  upperErrorLimit: number | null;
  /** Hash do banco do juiz (`datasetHash`) em que a política foi medida. */
  benchHash: string;
  /** Hash de identidade do banco (J5) para a mesma spec — só proveniência. */
  benchSpecHash?: string;
  /** Data ISO do ajuste. */
  fittedAt: string;
}

/** Arquivo/inline `judge-bench-policy@1` (saída de `judge bench fit`). */
export interface JudgePolicy extends JudgePolicyFit {
  format: typeof JUDGE_POLICY_FORMAT;
  version: 1;
}

/** Linha da tabela embutida (sem `format`/`version`: o código é a origem). */
export type JudgePolicyRow = JudgePolicyFit;

/**
 * TABELA EMBUTIDA de políticas medidas — **VAZIA de propósito**.
 *
 * Só entra aqui linha MEDIDA na campanha da J5 (`scripts/judge-campaign.ts`,
 * `thresholds.json`, split `calib`) e ajustada com `judge bench fit`. A
 * campanha paga (portão G2) NÃO foi executada até o fechamento da J7; inventar
 * um limiar seria pior que não ter política. Enquanto vazia, `policy:
 * 'calibrated'` sem linha recusa no pré-voo (exit 3) com o comando a rodar, e
 * o caminho suportado é o arquivo gerado por `judge bench fit`
 * (`{ "path": "policy.json" }`) ou o objeto inline.
 *
 * Para acrescentar uma linha medida: rode a campanha, rode `judge bench fit`
 * e copie os campos de `JudgePolicyFit` (model, specId, specHash da DEFINIÇÃO,
 * aggregation, auto, hitl, targetPrecision, delta, n, coverage, precision,
 * upperErrorLimit, benchHash, fittedAt) para cá — nunca edite à mão um valor
 * que não saiu do ajuste.
 */
export const JUDGE_POLICY_TABLE: readonly JudgePolicyRow[] = Object.freeze([]);

/** Tipo aceito em `judging.decision.policy` (arena, RunConfig e inline). */
export type JudgePolicyRef = 'default' | 'calibrated' | { path: string } | JudgePolicy;

/** Hash canônico da política (conteúdo do ajuste; estável entre tabela e arquivo). */
export function policyHashOf(policy: JudgePolicyFit): string {
  return contentHash({
    model: policy.model,
    specId: policy.specId,
    specHash: policy.specHash,
    aggregation: policy.aggregation,
    ...(policy.minMainConfidence !== undefined ? { minMainConfidence: policy.minMainConfidence } : {}),
    auto: policy.auto,
    hitl: policy.hitl,
    targetPrecision: policy.targetPrecision,
    delta: policy.delta,
    n: policy.n,
    coverage: policy.coverage,
    precision: policy.precision,
    upperErrorLimit: policy.upperErrorLimit,
    benchHash: policy.benchHash,
    fittedAt: policy.fittedAt,
  });
}

// ---------------------------------------------------------------------------
// Validação da política (arquivo/inline)
// ---------------------------------------------------------------------------

export interface JudgePolicyIssue {
  path: string;
  message: string;
}

export type ValidateJudgePolicyResult =
  | { ok: true; policy: JudgePolicy }
  | { ok: false; issues: JudgePolicyIssue[]; error: string };

const policyFitShapeSchema = z.strictObject({
  model: z.string({ error: 'model deve ser texto' }).min(1, 'model não pode ser vazio'),
  specId: z.string({ error: 'specId deve ser texto' }).min(1, 'specId não pode ser vazio'),
  specHash: z
    .string({ error: 'specHash deve ser texto' })
    .regex(/^sha256:[0-9a-f]{64}$/u, 'specHash deve ser o hash da definição (sha256:<64 hex>)'),
  aggregation: z.enum(JUDGE_POLICY_AGGREGATIONS, "aggregation deve ser 'single', 'unanimous' ou 'majority'"),
  minMainConfidence: z
    .number({ error: 'minMainConfidence deve ser número' })
    .min(0, 'minMainConfidence mínimo 0')
    .max(1, 'minMainConfidence máximo 1')
    .optional(),
  auto: z
    .number({ error: 'auto deve ser número ou null' })
    .min(0, 'auto mínimo 0')
    .max(1, 'auto máximo 1')
    .nullable(),
  hitl: z.number({ error: 'hitl deve ser número' }).min(0, 'hitl mínimo 0').max(1, 'hitl máximo 1'),
  targetPrecision: z
    .number({ error: 'targetPrecision deve ser número' })
    .gt(0, 'targetPrecision deve ser > 0')
    .lte(1, 'targetPrecision deve ser ≤ 1'),
  delta: z.number({ error: 'delta deve ser número' }).gt(0, 'delta deve ser > 0').lt(1, 'delta deve ser < 1'),
  n: z
    .number({ error: 'n deve ser número inteiro' })
    .int('n deve ser número inteiro')
    .min(MIN_FIT_POINTS, `n deve ser ≥ ${MIN_FIT_POINTS} (MIN_FIT_POINTS)`),
  coverage: z.number({ error: 'coverage deve ser número' }).min(0, 'coverage mínimo 0').max(1, 'coverage máximo 1'),
  precision: z
    .number({ error: 'precision deve ser número ou null' })
    .min(0, 'precision mínimo 0')
    .max(1, 'precision máximo 1')
    .nullable(),
  upperErrorLimit: z
    .number({ error: 'upperErrorLimit deve ser número ou null' })
    .min(0, 'upperErrorLimit mínimo 0')
    .max(1, 'upperErrorLimit máximo 1')
    .nullable(),
  benchHash: z.string({ error: 'benchHash deve ser texto' }).min(1, 'benchHash não pode ser vazio'),
  benchSpecHash: z.string({ error: 'benchSpecHash deve ser texto' }).min(1, 'benchSpecHash não pode ser vazio').optional(),
  fittedAt: z.string({ error: 'fittedAt deve ser data ISO-8601' }).min(1, 'fittedAt não pode ser vazio'),
});

const judgePolicyShapeSchema = policyFitShapeSchema.extend({
  format: z.literal(JUDGE_POLICY_FORMAT, { error: `format deve ser "${JUDGE_POLICY_FORMAT}"` }),
  version: z.literal(1, { error: 'version deve ser 1' }),
});

function policySemanticIssues(fit: JudgePolicyFit): JudgePolicyIssue[] {
  const issues: JudgePolicyIssue[] = [];
  if (fit.aggregation === 'single' && fit.minMainConfidence !== undefined) {
    issues.push({
      path: 'minMainConfidence',
      message: 'minMainConfidence só vale com júri (aggregation "unanimous" ou "majority"); sem júri não há membro principal.',
    });
  }
  if (fit.auto !== null && fit.hitl > fit.auto + 1e-12) {
    issues.push({
      path: 'hitl',
      message: `hitl (${fit.hitl}) não pode ser maior que auto (${fit.auto}) — a banda hitl ficaria inalcançável.`,
    });
  }
  if (fit.auto === null) {
    if (fit.precision !== null) {
      issues.push({ path: 'precision', message: 'com auto desligado (auto: null), precision deve ser null.' });
    }
    if (fit.upperErrorLimit !== null) {
      issues.push({ path: 'upperErrorLimit', message: 'com auto desligado (auto: null), upperErrorLimit deve ser null.' });
    }
    if (fit.coverage !== 0) {
      issues.push({ path: 'coverage', message: 'com auto desligado (auto: null), coverage deve ser 0.' });
    }
  } else {
    if (fit.precision === null) {
      issues.push({ path: 'precision', message: 'com auto ligado, precision (empírica no split calib) é obrigatória.' });
    }
    if (fit.upperErrorLimit === null) {
      issues.push({
        path: 'upperErrorLimit',
        message: 'com auto ligado, upperErrorLimit (Clopper-Pearson) é obrigatório — a garantia tem de ser declarada.',
      });
    } else if (fit.upperErrorLimit > 1 - fit.targetPrecision + 1e-9) {
      issues.push({
        path: 'upperErrorLimit',
        message:
          `upperErrorLimit (${fit.upperErrorLimit}) é maior que 1 − alvo (${round4(1 - fit.targetPrecision)}): ` +
          'a banda auto declarada não tem a garantia do alvo.',
      });
    }
  }
  if (Number.isNaN(Date.parse(fit.fittedAt))) {
    issues.push({ path: 'fittedAt', message: 'fittedAt deve ser uma data ISO-8601 válida (ex.: 2026-12-14T12:00:00.000Z).' });
  }
  return issues;
}

function formatPolicyIssues(issues: readonly JudgePolicyIssue[]): string {
  return issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ');
}

/** Valida um objeto/arquivo `judge-bench-policy@1`. Nunca lança. */
export function validateJudgePolicy(input: unknown): ValidateJudgePolicyResult {
  if (!isPlainObject(input)) {
    const message = `política de bandas deve ser um objeto ${JUDGE_POLICY_FORMAT}.`;
    return { ok: false, issues: [{ path: '', message }], error: message };
  }
  const parsed = judgePolicyShapeSchema.safeParse(input);
  const issues: JudgePolicyIssue[] = [];
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      issues.push({ path: issue.path.map(String).join('.'), message: issue.message });
    }
  }
  if (issues.length === 0) {
    const policy = parsed.data as unknown as JudgePolicy;
    issues.push(...policySemanticIssues(policy));
    if (issues.length === 0) return { ok: true, policy };
  }
  return { ok: false, issues, error: formatPolicyIssues(issues) };
}

/** Valida uma linha da tabela embutida (mesmos campos, sem format/version). */
export function validateJudgePolicyRow(input: unknown): ValidateJudgePolicyResult {
  if (!isPlainObject(input)) {
    const message = 'linha da tabela de políticas deve ser um objeto.';
    return { ok: false, issues: [{ path: '', message }], error: message };
  }
  const parsed = policyFitShapeSchema.safeParse(input);
  const issues: JudgePolicyIssue[] = [];
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      issues.push({ path: issue.path.map(String).join('.'), message: issue.message });
    }
  }
  if (issues.length === 0) {
    const fit = parsed.data as unknown as JudgePolicyFit;
    issues.push(...policySemanticIssues(fit));
    if (issues.length === 0) {
      return { ok: true, policy: { format: JUDGE_POLICY_FORMAT, version: 1, ...fit } };
    }
  }
  return { ok: false, issues, error: formatPolicyIssues(issues) };
}

// ---------------------------------------------------------------------------
// Schema da referência em config (`judging.decision.policy`) — nome | { path } | objeto
// ---------------------------------------------------------------------------

const isPathRef = (v: unknown): v is { path: unknown } =>
  isPlainObject(v) && Object.prototype.hasOwnProperty.call(v, 'path') && !('format' in v);

/**
 * Schema zod do campo `judging.decision.policy` / `decisionJudge.policy`.
 * `allowPath` é `true` no `arena-config@1`/`arena-agent-config@1` (o CLI lê o
 * arquivo e troca pelo objeto antes do parse); `false` no `RunConfig` cru
 * (API/aba aceitam o objeto inline, não `{ path }`).
 */
export function makeJudgePolicyRefSchema(opts: { allowPath: boolean }): z.ZodType<JudgePolicyRef> {
  const strBranch = z.string({
    error: 'política de bandas deve ser "default", "calibrated", { path } ou objeto judge-bench-policy@1',
  });
  const pathBranch = z.strictObject(
    { path: z.string({ error: 'path deve ser texto' }).min(1, 'path não pode ser vazio') },
    'deve ser { path }',
  );
  const objectBranch = z.custom<JudgePolicy>(
    (v) => isPlainObject(v),
    'política de bandas deve ser "default", "calibrated", { path } ou objeto judge-bench-policy@1',
  );
  const union = opts.allowPath
    ? z.union([strBranch, pathBranch, objectBranch], {
        error: 'política de bandas deve ser "default", "calibrated", { path } ou objeto judge-bench-policy@1',
      })
    : z.union([strBranch, objectBranch], {
        error: 'política de bandas deve ser "default", "calibrated" ou objeto judge-bench-policy@1',
      });
  return union
    .superRefine((value, ctx) => {
      if (typeof value === 'string') {
        const v = value.trim();
        if (v === 'default' || v === 'calibrated') return;
        ctx.addIssue({
          code: 'custom',
          path: [],
          message:
            `valor inválido para judging.decision.policy: "${value}" — use "default", "calibrated", ` +
            '{ "path": "<arquivo.json>" } (CLI) ou o objeto judge-bench-policy@1 inline.',
        });
        return;
      }
      if (isPathRef(value)) {
        if (!opts.allowPath) {
          ctx.addIssue({
            code: 'custom',
            path: [],
            message:
              'policy { path } só é lida pelo CLI (--config/--judge-policy); na API e na aba passe o objeto ' +
              'judge-bench-policy@1 inline',
          });
          return;
        }
        if (typeof value.path !== 'string' || !value.path.trim()) {
          ctx.addIssue({ code: 'custom', path: ['path'], message: 'path da política de bandas não pode ser vazio' });
          return;
        }
        if (Object.keys(value).length > 1) {
          ctx.addIssue({
            code: 'custom',
            path: [],
            message: 'a referência { path } aceita só a chave "path"; para inline, passe o objeto judge-bench-policy@1',
          });
        }
        return;
      }
      const r = validateJudgePolicy(value);
      if (!r.ok) {
        for (const issue of r.issues) {
          ctx.addIssue({
            code: 'custom',
            path: issue.path ? issue.path.split('.') : [],
            message: issue.message,
          });
        }
      }
    }) as unknown as z.ZodType<JudgePolicyRef>;
}

/** Referência no `arena-config@1`/`arena-agent-config@1` (aceita `{ path }`). */
export const judgePolicyRefArenaSchema = makeJudgePolicyRefSchema({ allowPath: true });
/** Referência no `RunConfig` (API/aba aceitam objeto; `{ path }` é do CLI). */
export const judgePolicyRefRunSchema = makeJudgePolicyRefSchema({ allowPath: false });

// ---------------------------------------------------------------------------
// Resolução da política para a run (precedência × bandas explícitas)
// ---------------------------------------------------------------------------

export interface JudgePolicyRunContext {
  /** Modelo principal (painel[0] com júri; o modelo único fora dele). */
  model: string;
  specId: string;
  /** Hash da DEFINIÇÃO (`hashJudgeSpec`). */
  specHash: string;
  /** `single` sem júri; a agregação configurada com `panel`. */
  aggregation: JudgePolicyAggregation;
  /** `autoBand` explícito no config (vence a política). */
  autoBand?: number;
  /** `hitlBand` explícito no config (vence a política). */
  hitlBand?: number;
  /** Defaults de banda do juiz (`DECISION_JUDGE_BANDS_DEFAULT`). */
  defaults?: { auto: number; hitl: number };
}

export type JudgePolicyErrorCode =
  | 'judge_policy.invalid'
  | 'judge_policy.path_unresolved'
  | 'judge_policy.missing_row'
  | 'judge_policy.model_mismatch'
  | 'judge_policy.spec_mismatch'
  | 'judge_policy.aggregation_mismatch';

export interface JudgePolicyError {
  code: JudgePolicyErrorCode;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
}

/** Erro de política (carrega código/dica para o pré-voo virar CliError exit 3). */
export class JudgePolicyResolutionError extends Error {
  readonly code: JudgePolicyErrorCode;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;
  constructor(error: JudgePolicyError) {
    super(error.message);
    this.name = 'JudgePolicyResolutionError';
    this.code = error.code;
    this.hint = error.hint;
    this.details = error.details;
  }
}

export interface ResolvedJudgePolicy {
  /** `default` = bandas de hoje; `calibrated` = tabela; `policy` = arquivo/inline. */
  source: 'default' | 'calibrated' | 'policy';
  /** `true` = política efetivamente resolvida/aplicada (ao menos uma banda veio dela). */
  applied: boolean;
  model: string;
  specId: string;
  specHash: string;
  aggregation: JudgePolicyAggregation;
  /** Limiar efetivo; `AUTO_OFF` (1.01) quando a banda auto está desligada. */
  auto: number;
  autoDisabled: boolean;
  hitl: number;
  explicit: { autoBand?: number; hitlBand?: number };
  /** Bandas explícitas que venceram a política. */
  overridden: ('autoBand' | 'hitlBand')[];
  /** Avisos determinísticos (override explícito, hitl rebaixado, …). */
  warnings: string[];
  targetPrecision: number | null;
  delta: number | null;
  n: number | null;
  coverage: number | null;
  precision: number | null;
  upperErrorLimit: number | null;
  benchHash: string | null;
  benchSpecHash?: string;
  fittedAt: string | null;
  minMainConfidence?: number;
  policyHash: string | null;
  /** Política normalizada que foi aplicada (para contrato/record). */
  appliedPolicy?: JudgePolicy;
}

export type ResolveJudgePolicyResult =
  | { ok: true; resolved: ResolvedJudgePolicy }
  | { ok: false; error: JudgePolicyError };

export interface ResolveJudgePolicyInput {
  policy?: unknown;
  context: JudgePolicyRunContext;
  /** Tabela a consultar em `calibrated` (default `JUDGE_POLICY_TABLE`; testes injetam). */
  table?: readonly JudgePolicyRow[];
}

function fitCommandFor(model: string, specId: string, target: number, delta: number): string {
  return (
    `prompt-builder judge bench fit --bench <dir> --model "${model}" --spec "${specId}" ` +
    `--target ${target} --delta ${delta} -o policy.json`
  );
}

function errorResult(error: JudgePolicyError): ResolveJudgePolicyResult {
  return { ok: false, error };
}

function clampBands(autoBand: number | undefined, hitlBand: number | undefined, defaults: { auto: number; hitl: number }): {
  auto: number;
  hitl: number;
} {
  return {
    auto: clamp01(autoBand ?? defaults.auto),
    hitl: clamp01(hitlBand ?? defaults.hitl),
  };
}

/**
 * Resolve a política de bandas com a precedência declarada na J7:
 *
 *   1. `autoBand`/`hitlBand` ESCRITOS no config vencem SEMPRE (com aviso);
 *   2. `policy` ausente ou `'default'` → bandas default (0,90 / 0,50);
 *   3. `'calibrated'` → linha da tabela embutida (`JUDGE_POLICY_TABLE`) pelo
 *      par (modelo, spec definição, agregação); sem linha e sem todas as
 *      bandas explícitas → erro com o comando `judge bench fit` a rodar;
 *   4. `{ path }` já chega resolvida pelo CLI como objeto `judge-bench-policy@1`;
 *      modelo/spec/agregação diferentes da run → RECUSA (não se adapta um
 *      limiar ajustado para outro modelo/definição);
 *   5. política com `auto: null` → banda auto DESLIGADA (`AUTO_OFF`): tudo
 *      escala; `hitl` continua valendo;
 *   6. `minMainConfidence` (só com júri) vai junto na política e é aplicada na
 *      agregação (`aggregateJury`).
 *
 * Nunca lança: devolve `{ ok: false, error }` (o `decisionJudge` converte em
 * `JudgePolicyResolutionError`).
 */
export function resolveJudgePolicy(input: ResolveJudgePolicyInput): ResolveJudgePolicyResult {
  const { policy, context } = input;
  const table = input.table ?? JUDGE_POLICY_TABLE;
  const defaults = context.defaults ?? JUDGE_POLICY_DEFAULT_BANDS;
  const explicit: { autoBand?: number; hitlBand?: number } = {
    ...(context.autoBand !== undefined ? { autoBand: context.autoBand } : {}),
    ...(context.hitlBand !== undefined ? { hitlBand: context.hitlBand } : {}),
  };
  const hasExplicitAuto = context.autoBand !== undefined;
  const hasExplicitHitl = context.hitlBand !== undefined;
  const base = {
    model: context.model,
    specId: context.specId,
    specHash: context.specHash,
    aggregation: context.aggregation,
    explicit,
  };

  // ── default / ausente ────────────────────────────────────────────────────
  if (policy === undefined || policy === null || policy === 'default') {
    const bands = clampBands(context.autoBand, context.hitlBand, defaults);
    return {
      ok: true,
      resolved: {
        ...base,
        source: 'default',
        applied: false,
        auto: bands.auto,
        autoDisabled: false,
        hitl: bands.hitl,
        overridden: [],
        warnings: [],
        targetPrecision: null,
        delta: null,
        n: null,
        coverage: null,
        precision: null,
        upperErrorLimit: null,
        benchHash: null,
        fittedAt: null,
        policyHash: null,
      },
    };
  }

  // ── `{ path }` que não passou pelo CLI ───────────────────────────────────
  if (isPathRef(policy)) {
    return errorResult({
      code: 'judge_policy.path_unresolved',
      message:
        'policy { path } precisa ser resolvida pelo CLI antes do parse (ela não chega ao motor). ' +
        'Use `--judge-policy <arquivo.json>` ou `{ "path": "..." }` em `--config`; na API/aba, o objeto judge-bench-policy@1 inline.',
      hint: 'Gere a política com `prompt-builder judge bench fit … -o policy.json` e passe o objeto inline na API/aba.',
    });
  }

  let fit: JudgePolicyFit;
  let appliedPolicy: JudgePolicy;
  let source: 'calibrated' | 'policy';

  if (policy === 'calibrated') {
    source = 'calibrated';
    const row = table.find(
      (r) =>
        r.model === context.model &&
        r.specId === context.specId &&
        r.specHash === context.specHash &&
        r.aggregation === context.aggregation,
    );
    if (!row) {
      // Todas as bandas explícitas: a política não é necessária (venceu a
      // política) — resolve com aviso. Sem todas explícitas, falta dado: recusa.
      if (hasExplicitAuto && hasExplicitHitl) {
        const bands = clampBands(context.autoBand, context.hitlBand, defaults);
        const command = fitCommandFor(context.model, context.specId, FIT_TARGET_DEFAULT, FIT_DELTA_DEFAULT);
        const warnings = [
          `política 'calibrated' sem linha medida para modelo "${context.model}", spec "${context.specId}", agregação "${context.aggregation}": ` +
            'autoBand e hitlBand explícitos venceram a política.',
          `autoBand explícito ${context.autoBand} venceu a política.`,
          `hitlBand explícito ${context.hitlBand} venceu a política.`,
        ];
        return {
          ok: true,
          resolved: {
            ...base,
            source,
            applied: false,
            auto: bands.auto,
            autoDisabled: false,
            hitl: bands.hitl,
            overridden: ['autoBand', 'hitlBand'],
            warnings: [...warnings, `Para medir a linha: ${command}.`],
            targetPrecision: null,
            delta: null,
            n: null,
            coverage: null,
            precision: null,
            upperErrorLimit: null,
            benchHash: null,
            fittedAt: null,
            policyHash: null,
          },
        };
      }
      const command = fitCommandFor(
        context.model,
        context.specId,
        FIT_TARGET_DEFAULT,
        FIT_DELTA_DEFAULT,
      );
      const message =
        `Política de bandas 'calibrated' sem linha medida para modelo "${context.model}", spec "${context.specId}" ` +
        `(hash ${context.specHash}), agregação "${context.aggregation}". Nada foi executado. ` +
        `Rode: ${command} — e use judging.decision.policy: { "path": "policy.json" } ` +
        '(ou acrescente a linha medida à tabela embutida).';
      return errorResult({
        code: 'judge_policy.missing_row',
        message,
        hint:
          `Meça o par no split calib e gere a política: ${command}. ` +
          'A tabela embutida não tem linhas inventadas; só entra linha medida na campanha (J5).',
        details: {
          model: context.model,
          specId: context.specId,
          specHash: context.specHash,
          aggregation: context.aggregation,
          command,
          tableRows: table.length,
        },
      });
    }
    const valid = validateJudgePolicyRow(row);
    if (!valid.ok) {
      return errorResult({
        code: 'judge_policy.invalid',
        message: `Linha da tabela embutida de políticas inválida: ${valid.error}`,
        details: { issues: valid.issues },
      });
    }
    appliedPolicy = valid.policy;
    fit = appliedPolicy;
  } else if (isPlainObject(policy)) {
    source = 'policy';
    const valid = validateJudgePolicy(policy);
    if (!valid.ok) {
      return errorResult({
        code: 'judge_policy.invalid',
        message: `Política de bandas inválida: ${valid.error}`,
        hint:
          'Gere o arquivo com `prompt-builder judge bench fit --bench <dir> --model <id> --spec <id> ' +
          '--target 0.95 --delta 0.1 -o policy.json` e use `judging.decision.policy: { "path": "policy.json" }`.',
        details: { issues: valid.issues },
      });
    }
    appliedPolicy = valid.policy;
    fit = appliedPolicy;
  } else {
    return errorResult({
      code: 'judge_policy.invalid',
      message:
        'judging.decision.policy deve ser "default", "calibrated", { path } ou um objeto judge-bench-policy@1 ' +
        `(recebido ${JSON.stringify(policy)}).`,
      hint: 'Use `judge bench fit` para gerar um arquivo de política e aponte `{ "path": "policy.json" }`.',
    });
  }

  // ── validação de identidade (modelo × spec × agregação) ──────────────────
  if (fit.model !== context.model) {
    const command = fitCommandFor(context.model, context.specId, fit.targetPrecision, fit.delta);
    return errorResult({
      code: 'judge_policy.model_mismatch',
      message:
        `Política de bandas ajustada para o modelo "${fit.model}", mas a run usa "${context.model}" ` +
        '(modelo principal). Nada foi executado.',
      hint: `Gere uma política para o modelo da run: ${command}.`,
      details: { policyModel: fit.model, runModel: context.model, command },
    });
  }
  if (fit.specId !== context.specId || fit.specHash !== context.specHash) {
    const mesmoId = fit.specId === context.specId;
    const command = fitCommandFor(context.model, context.specId, fit.targetPrecision, fit.delta);
    return errorResult({
      code: 'judge_policy.spec_mismatch',
      message:
        `Política de bandas ajustada para a spec "${fit.specId}" (hash ${fit.specHash}), mas a run usa ` +
        `"${context.specId}" (hash ${context.specHash})${mesmoId ? ' — mesmo id, conteúdo diferente' : ''}. Nada foi executado.`,
      hint: `Gere uma política para a definição da run: ${command} (para spec de arquivo, passe o arquivo em --spec).`,
      details: {
        policySpecId: fit.specId,
        policySpecHash: fit.specHash,
        runSpecId: context.specId,
        runSpecHash: context.specHash,
        command,
      },
    });
  }
  if (fit.aggregation !== context.aggregation) {
    return errorResult({
      code: 'judge_policy.aggregation_mismatch',
      message:
        `Política de bandas ajustada para a agregação "${fit.aggregation}", mas a run usa "${context.aggregation}" ` +
        `(${context.aggregation === 'single' ? 'sem júri' : 'júri configurado'}). Nada foi executado.`,
      hint:
        'Gere a política com a mesma agregação da run (`judge bench fit --aggregation ' +
        `\`${context.aggregation}\`, com --min-main-confidence para júri) ou ajuste judging.decision.panel/aggregation.`,
      details: { policyAggregation: fit.aggregation, runAggregation: context.aggregation },
    });
  }

  // ── aplica a política; bandas explícitas vencem ──────────────────────────
  const warnings: string[] = [];
  const overridden: ('autoBand' | 'hitlBand')[] = [];
  if (hasExplicitAuto) {
    overridden.push('autoBand');
    warnings.push(
      `autoBand explícito ${context.autoBand} venceu a política (auto ${fit.auto === null ? 'desligado' : fit.auto}).`,
    );
  }
  if (hasExplicitHitl) {
    overridden.push('hitlBand');
    warnings.push(`hitlBand explícito ${context.hitlBand} venceu a política (hitl ${fit.hitl}).`);
  }

  const autoDisabled = !hasExplicitAuto && fit.auto === null;
  const auto = hasExplicitAuto ? clamp01(context.autoBand as number) : autoDisabled ? AUTO_OFF : clamp01(fit.auto as number);

  let hitl: number;
  if (hasExplicitHitl) {
    hitl = clamp01(context.hitlBand as number);
  } else if (autoDisabled) {
    hitl = clamp01(fit.hitl);
  } else {
    const policyHitl = clamp01(fit.hitl);
    hitl = Math.min(policyHitl, auto);
    if (policyHitl > auto + 1e-12) {
      warnings.push(
        `hitl da política (${policyHitl}) acima do auto efetivo (${auto}): hitl reduzido a ${hitl} para não ficar inalcançável.`,
      );
    }
  }

  return {
    ok: true,
    resolved: {
      ...base,
      source,
      applied: true,
      auto,
      autoDisabled,
      hitl,
      overridden,
      warnings,
      targetPrecision: fit.targetPrecision,
      delta: fit.delta,
      n: fit.n,
      coverage: fit.coverage,
      precision: fit.precision,
      upperErrorLimit: fit.upperErrorLimit,
      benchHash: fit.benchHash,
      ...(fit.benchSpecHash !== undefined ? { benchSpecHash: fit.benchSpecHash } : {}),
      fittedAt: fit.fittedAt,
      ...(fit.minMainConfidence !== undefined ? { minMainConfidence: fit.minMainConfidence } : {}),
      policyHash: policyHashOf(fit),
      appliedPolicy,
    },
  };
}

// ---------------------------------------------------------------------------
// Contrato do juiz, record e deriva da sombra
// ---------------------------------------------------------------------------

/**
 * Cláusula DETERMINÍSTICA da política para o `decisionJudgeContractText`.
 * Ausente quando nenhuma política foi aplicada → sem `policy`, o contrato e o
 * hash ficam idênticos aos de hoje (trava da J1). Inclui o `policyHash` (mudar
 * qualquer campo da política muda o hash do contrato), a spec, a agregação,
 * alvo/delta/n/banco/data, as bandas efetivas, a confiança mínima do júri e
 * cada banda explícita que venceu a política.
 */
export function policyContractClause(resolved: ResolvedJudgePolicy): string | null {
  if (!resolved.applied || !resolved.policyHash) return null;
  const parts: string[] = [];
  parts.push(
    `Política de bandas: ${resolved.source === 'calibrated' ? 'calibrada' : 'arquivo'} (${resolved.policyHash})`,
  );
  parts.push(`spec ${resolved.specId} @ ${resolved.specHash}`);
  parts.push(`agregação ${resolved.aggregation}`);
  parts.push(`alvo ${resolved.targetPrecision}`);
  parts.push(`delta ${resolved.delta}`);
  parts.push(`n ${resolved.n}`);
  parts.push(`banco ${resolved.benchHash}`);
  parts.push(`ajustada em ${resolved.fittedAt}`);
  parts.push(`auto ${resolved.autoDisabled ? 'desligado' : resolved.auto} / hitl ${resolved.hitl}`);
  if (resolved.minMainConfidence !== undefined) {
    parts.push(`confiança mínima do principal ${resolved.minMainConfidence}`);
  }
  for (const o of resolved.overridden) {
    const value = o === 'autoBand' ? resolved.explicit.autoBand : resolved.explicit.hitlBand;
    const fitted = o === 'autoBand' ? resolved.appliedPolicy?.auto ?? null : resolved.appliedPolicy?.hitl ?? null;
    const fittedText = o === 'autoBand' ? (fitted === null ? 'desligado' : String(fitted)) : String(fitted);
    parts.push(`${o} explícito ${value} venceu a política (${o === 'autoBand' ? 'auto' : 'hitl'} ajustado ${fittedText})`);
  }
  return `${parts.join(' · ')}.`;
}

/** Cobertura `auto` OBSERVADA na run (células julgadas pelo juiz de decisão). */
export interface AutoBandCoverage {
  autoCells: number;
  decisionCells: number;
  autoCoverage: number | null;
}

/** Conta a cobertura `auto` a partir das bandas das células do juiz de decisão. */
export function autoBandCoverageOf(bands: readonly (string | undefined | null)[]): AutoBandCoverage {
  let autoCells = 0;
  let decisionCells = 0;
  for (const b of bands) {
    if (!b) continue;
    if (b !== 'auto' && b !== 'hitl' && b !== 'abstain' && b !== 'failed') continue;
    decisionCells += 1;
    if (b === 'auto') autoCells += 1;
  }
  return {
    autoCells,
    decisionCells,
    autoCoverage: decisionCells > 0 ? round4(autoCells / decisionCells) : null,
  };
}

/** Deriva observada com a sombra (J8): precisão da banda `auto` × alvo da política. */
export interface JudgePolicyShadowObserved {
  mode: 'judge-only' | 'pipeline';
  autoPrecision: { n: number; correct: number; precision: number | null };
  targetPrecision: number;
  drift: boolean;
  warning: string | null;
}

/** Bloco aditivo `judgeAudit.policy` (J7 item 7): precisão auto e aviso de deriva. */
export interface JudgeAuditPolicy {
  source: 'calibrated' | 'policy';
  targetPrecision: number;
  autoBand: number | null;
  autoDisabled: boolean;
  autoPrecision: { n: number; correct: number; precision: number | null };
  drift: boolean;
  warning: string | null;
}

/**
 * Deriva da política medida na sombra: precisão da banda `auto` (células de
 * sombra com banda `auto`) abaixo do alvo da política. `null` quando a política
 * não foi aplicada ou não tem alvo (default), preservando o record sem política.
 */
export function judgeAuditPolicyOf(
  resolved: ResolvedJudgePolicy,
  autoPrecision: { n: number; correct: number; precision: number | null },
): JudgeAuditPolicy | null {
  if (!resolved.applied || resolved.targetPrecision === null) return null;
  const stats = {
    n: Math.max(0, Math.floor(autoPrecision.n)),
    correct: Math.max(0, Math.floor(autoPrecision.correct)),
    precision: autoPrecision.precision,
  };
  const drift =
    !resolved.autoDisabled &&
    stats.n > 0 &&
    stats.precision !== null &&
    stats.precision < resolved.targetPrecision - 1e-12;
  const warning = drift
    ? `deriva da política de bandas: precisão da banda auto na sombra = ${pct(stats.precision as number)} ` +
      `(${stats.correct}/${stats.n}), abaixo do alvo ${pct(resolved.targetPrecision)} — recalibre com ` +
      '`prompt-builder judge bench fit` e atualize a política.'
    : null;
  return {
    source: resolved.source === 'calibrated' ? 'calibrated' : 'policy',
    targetPrecision: resolved.targetPrecision,
    autoBand: resolved.autoDisabled ? null : resolved.auto,
    autoDisabled: resolved.autoDisabled,
    autoPrecision: stats,
    drift,
    warning,
  };
}

/** `judgeDiagnostics.policy`: política resolvida + cobertura `auto` observada. */
export interface JudgePolicyDiagnostics {
  source: 'calibrated' | 'policy';
  applied: boolean;
  model: string;
  specId: string;
  specHash: string;
  aggregation: JudgePolicyAggregation;
  /** Limiar auto efetivo (`null` = banda auto desligada). */
  auto: number | null;
  autoDisabled: boolean;
  hitl: number;
  targetPrecision: number | null;
  delta: number | null;
  n: number | null;
  coverage: number | null;
  precision: number | null;
  upperErrorLimit: number | null;
  benchHash: string | null;
  benchSpecHash?: string;
  fittedAt: string | null;
  minMainConfidence?: number;
  /** Bandas explícitas que venceram a política (cenário 7). */
  overridden: ('autoBand' | 'hitlBand')[];
  warnings: string[];
  policyHash: string | null;
  observed: AutoBandCoverage;
}

/** Monta o bloco do record (`judgeDiagnostics.policy`) — sem política, ausente. */
export function policyDiagnosticsOf(
  resolved: ResolvedJudgePolicy,
  observed: AutoBandCoverage,
): JudgePolicyDiagnostics {
  return {
    source: resolved.source === 'calibrated' ? 'calibrated' : 'policy',
    applied: resolved.applied,
    model: resolved.model,
    specId: resolved.specId,
    specHash: resolved.specHash,
    aggregation: resolved.aggregation,
    auto: resolved.autoDisabled ? null : resolved.auto,
    autoDisabled: resolved.autoDisabled,
    hitl: resolved.hitl,
    targetPrecision: resolved.targetPrecision,
    delta: resolved.delta,
    n: resolved.n,
    coverage: resolved.coverage,
    precision: resolved.precision,
    upperErrorLimit: resolved.upperErrorLimit,
    benchHash: resolved.benchHash,
    ...(resolved.benchSpecHash !== undefined ? { benchSpecHash: resolved.benchSpecHash } : {}),
    fittedAt: resolved.fittedAt,
    ...(resolved.minMainConfidence !== undefined ? { minMainConfidence: resolved.minMainConfidence } : {}),
    overridden: [...resolved.overridden],
    warnings: [...resolved.warnings],
    policyHash: resolved.policyHash,
    observed,
  };
}
