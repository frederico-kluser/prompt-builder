// Gerador de sessão do laboratório do gate (F1 do ROADMAP).
//
// Modelo de ruído (o mesmo espírito do harness N1, agora explícito nos dois
// parâmetros medidos em campo — §1 do ROADMAP):
//
// - Cada cenário tem um veredito LATENTE por prompt. A base acerta (resolve) o
//   cenário com probabilidade `latResolve`; as variantes nulas compartilham o
//   MESMO latente da base (dificuldade comum do cenário — só o ruído de
//   execução as separa). Cada variante com efeito tem seu latente "melhorado":
//   se o latente da base não é `resolve`, vira `resolve` com probabilidade `q`
//   (sorteada UMA vez por cenário, fixa entre execuções — o efeito é do prompt).
// - Cada EXECUÇÃO de um prompt aplica o ruído de teste-reteste com
//   probabilidade `f` por veredito. `f` é derivado de `retestFlip` para que
//   duas execuções do MESMO prompt discordem exatamente na taxa pedida:
//     · binário: discordam se exatamente uma executa o ruído → 2f(1−f).
//     · ternário: o ruído troca o veredito por um dos OUTROS dois (uniforme);
//       discordam se uma só troca (2f(1−f)) ou se as duas trocam para opções
//       diferentes (f²·½) → 2f − 1,5f².
// - `baseAccuracy` é o acerto médio OBSERVADO da base (score médio em 0–1).
//   Como o ruído atenua o latente, `latResolve` é calculado por inversão para
//   que a média observada bata exatamente com `baseAccuracy` (79% na §1).
// - `deltaPp` é o ganho real em p.p. sobre o score esperado OBSERVADO da base
//   (o mesmo Δ que o gate estima). A probabilidade de melhoria `q` é calculada
//   para que o efeito esperado seja exatamente `deltaPp`.
//
// Em vereditos binários o score é `resolve`=1 / `nao`=0. Em ternários,
// `resolve`=1 / `parcial`=0,5 / `nao`=0 (a régua do produto, `VERDICT_SCORE`);
// a base latente reparte o não-resolve na proporção legada 25:15
// (parcial:nao = 5:3), de modo que `baseAccuracy = 0,60` reproduz a marginal
// 60/25/15 do modelo antigo.
//
// O gerador é PURO e determinístico: mesma spec (com a mesma semente) → as
// mesmas notas na mesma ordem. A partição seleção × holdout é a REAL
// (`splitHoldout`), com o piso absoluto de 10 cenários do holdout.

import { HOLDOUT_RATIO_DEFAULT, splitHoldout } from '../../holdout.js';
import { mulberry32, type PairScore } from '../../stats.js';
import { fnv1a, mixSeed } from './primitives.js';
import type {
  LabSession,
  LabSessionSpec,
  ResolvedLabSessionSpec,
  ScenarioReveal,
  VerdictMode,
} from './types.js';

/** Defaults do gerador (os parâmetros da tabela §1 do ROADMAP). */
export const LAB_DEFAULT_K = 3;
export const LAB_DEFAULT_EFFECT_VARIANTS = 1;
export const LAB_DEFAULT_DELTA_PP = 10;
export const LAB_DEFAULT_BASE_ACCURACY = 0.79;
export const LAB_DEFAULT_RETEST_FLIP = 0.064;
export const LAB_DEFAULT_HOLDOUT_RATIO = HOLDOUT_RATIO_DEFAULT;
export const LAB_DEFAULT_VERDICTS: VerdictMode = 'binary';

/** Ids fixos do gerador: o controle e `v0..v{K-1}`. */
export const LAB_CONTROL_ID = 'ctl';
export const labCandidateId = (k: number): string => `v${k}`;

/** Fronteira do ruído ternário: 2f − 1,5f² chega a 2/3 em f = 2/3. */
const TERNARY_MAX_FLIP = 2 / 3;
const BINARY_MAX_FLIP = 0.5;

/** Probabilidade por execução do ruído de teste-reteste, derivada da taxa pairwise. */
export function perRunFlip(verdicts: VerdictMode, retestFlip: number): number {
  if (!(retestFlip >= 0)) throw new Error(`retestFlip inválido: ${retestFlip} (esperado ≥ 0)`);
  if (verdicts === 'binary') {
    if (retestFlip > BINARY_MAX_FLIP) {
      throw new Error(
        `retestFlip inválido para vereditos binários: ${retestFlip} (máximo ${BINARY_MAX_FLIP} — discordância pairwise entre duas execuções)`,
      );
    }
    return (1 - Math.sqrt(Math.max(0, 1 - 2 * retestFlip))) / 2;
  }
  if (retestFlip > TERNARY_MAX_FLIP) {
    throw new Error(
      `retestFlip inválido para vereditos ternários: ${retestFlip} (máximo ${TERNARY_MAX_FLIP})`,
    );
  }
  return (2 - Math.sqrt(Math.max(0, 4 - 6 * retestFlip))) / 3;
}

/** Reparte o não-resolve do latente ternário na proporção legada 25:15 (parcial:nao). */
const TERNARY_PARTIAL_SHARE = 25 / 40;
const TERNARY_NAO_SHARE = 15 / 40;

/** Média do score latente da base a partir da prob. de resolve latente. */
function latentMean(verdicts: VerdictMode, latResolve: number): number {
  if (verdicts === 'binary') return latResolve;
  // E[score] = 1·r + 0,5·p + 0·n, com p+n = 1−r e p = 0,625(1−r).
  return latResolve + 0.5 * TERNARY_PARTIAL_SHARE * (1 - latResolve);
}

/** Inverte `baseAccuracy` observado → resolve latente (ver cabeçalho). */
function invertLatentResolve(
  verdicts: VerdictMode,
  baseAccuracy: number,
  f: number,
  retestFlip: number,
): number {
  if (verdicts === 'binary') {
    // observado = f + (1−2f)·lat → lat = (obs − f)/(1−2f)
    if (baseAccuracy < f - 1e-12 || baseAccuracy > 1 - f + 1e-12) {
      throw new Error(
        `baseAccuracy=${baseAccuracy} inatingível com retestFlip=${retestFlip} em vereditos binários: ` +
          `com f=${f.toFixed(4)} o acerto observado precisa estar em [${f.toFixed(4)}, ${(1 - f).toFixed(4)}]`,
      );
    }
    return Math.min(1, Math.max(0, (baseAccuracy - f) / (1 - 2 * f)));
  }
  // Ternário: observado = 0,3125 + 0,28125f + r·(0,6875 − 1,03125f).
  const a = 0.5 * TERNARY_PARTIAL_SHARE + 0.75 * f * TERNARY_NAO_SHARE; // 0,3125 + 0,28125f
  const b = 1 - 0.75 * f - a; // 0,6875 − 1,03125f
  const r = b > 0 ? (baseAccuracy - a) / b : Number.NaN;
  if (!(r >= -1e-12 && r <= 1 + 1e-12)) {
    throw new Error(
      `baseAccuracy=${baseAccuracy} inatingível com retestFlip em vereditos ternários: ` +
        `o acerto observado precisa estar em [${a.toFixed(4)}, ${(a + b).toFixed(4)}]`,
    );
  }
  return Math.min(1, Math.max(0, r));
}

/** Parâmetros resolvidos do canal (latente + ruído + efeito). Uso interno do gerador. */
export interface LabModelParams {
  readonly spec: ResolvedLabSessionSpec;
  /** Ruído por execução (`f`). */
  readonly flip: number;
  /** Probabilidade latente de `resolve` na base. */
  readonly latResolve: number;
  /** Média do score latente da base. */
  readonly latentMean: number;
  /** Probabilidade de melhorar um latente não-resolve para resolve (variantes com efeito). */
  readonly upgradeQ: number;
  /** Ganho máximo atingível (p.p.) com `upgradeQ = 1`. */
  readonly maxDeltaPp: number;
}

/** Resolve os parâmetros do canal a partir da spec resolvida (valida o efeito). */
export function resolveLabModel(spec: ResolvedLabSessionSpec): LabModelParams {
  const flip = perRunFlip(spec.verdicts, spec.retestFlip);
  const latResolve = invertLatentResolve(spec.verdicts, spec.baseAccuracy, flip, spec.retestFlip);
  const mean = latentMean(spec.verdicts, latResolve);
  // Ganho observado de um upgrade latente→resolve: b·(1−E_lat), com b a
  // atenuação do ruído na média (1−2f binário; 1−1,5f ternário).
  const attenuation = spec.verdicts === 'binary' ? 1 - 2 * flip : 1 - 1.5 * flip;
  const maxDeltaPp = attenuation * (1 - mean) * 100;
  const delta = spec.deltaPp / 100;
  if (spec.effectVariants > 0 && delta > 0) {
    if (delta > maxDeltaPp / 100 + 1e-12) {
      throw new Error(
        `deltaPp=${spec.deltaPp} acima do máximo atingível (${maxDeltaPp.toFixed(2)} p.p.) ` +
          `com baseAccuracy=${spec.baseAccuracy} e retestFlip=${spec.retestFlip}`,
      );
    }
  }
  const upgradeQ = spec.effectVariants > 0 && delta > 0 ? delta / (maxDeltaPp / 100) : 0;
  return { spec, flip, latResolve, latentMean: mean, upgradeQ, maxDeltaPp };
}

/** Semente padrão de uma sessão/célula: derivada dos parâmetros (independe de ordem). */
export function labSessionSeed(spec: {
  n: number;
  K: number;
  effectVariants: number;
  deltaPp: number;
  baseAccuracy: number;
  retestFlip: number;
  holdoutRatio: number;
  verdicts: VerdictMode;
}): number {
  return fnv1a(
    `gate-lab|${spec.verdicts}|n=${spec.n}|K=${spec.K}|ev=${spec.effectVariants}|d=${spec.deltaPp}|` +
      `acc=${spec.baseAccuracy}|flip=${spec.retestFlip}|hol=${spec.holdoutRatio}`,
  );
}

const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x);

/**
 * Aplica defaults e valida a spec da sessão. Erros de parâmetro são `Error`
 * com mensagem em PT-BR explicando o valor aceito.
 */
export function resolveLabSessionSpec(input: LabSessionSpec): ResolvedLabSessionSpec {
  if (!input || typeof input !== 'object') throw new Error('spec da sessão ausente');
  const n = input.n;
  if (!isInt(n) || n < 1) throw new Error(`n inválido: ${String(n)} (inteiro ≥ 1)`);
  const K = input.K;
  if (!isInt(K) || K < 1) throw new Error(`K inválido: ${String(K)} (inteiro ≥ 1)`);
  const effectVariants = input.effectVariants ?? LAB_DEFAULT_EFFECT_VARIANTS;
  if (!isInt(effectVariants) || effectVariants < 0 || effectVariants > K) {
    throw new Error(`effectVariants inválido: ${String(effectVariants)} (inteiro em 0..${K})`);
  }
  const deltaPp = input.deltaPp ?? LAB_DEFAULT_DELTA_PP;
  if (typeof deltaPp !== 'number' || !Number.isFinite(deltaPp) || deltaPp < 0) {
    throw new Error(`deltaPp inválido: ${String(deltaPp)} (número ≥ 0)`);
  }
  const baseAccuracy = input.baseAccuracy ?? LAB_DEFAULT_BASE_ACCURACY;
  if (typeof baseAccuracy !== 'number' || !Number.isFinite(baseAccuracy) || baseAccuracy <= 0 || baseAccuracy >= 1) {
    throw new Error(`baseAccuracy inválido: ${String(baseAccuracy)} (número em (0; 1))`);
  }
  const retestFlip = input.retestFlip ?? LAB_DEFAULT_RETEST_FLIP;
  if (typeof retestFlip !== 'number' || !Number.isFinite(retestFlip) || retestFlip < 0) {
    throw new Error(`retestFlip inválido: ${String(retestFlip)} (número em [0; 1))`);
  }
  const holdoutRatio = input.holdoutRatio ?? LAB_DEFAULT_HOLDOUT_RATIO;
  if (
    typeof holdoutRatio !== 'number' ||
    !Number.isFinite(holdoutRatio) ||
    holdoutRatio < 0 ||
    holdoutRatio > 0.5
  ) {
    throw new Error(`holdoutRatio inválido: ${String(holdoutRatio)} (número em [0; 0,5])`);
  }
  const verdicts = input.verdicts ?? LAB_DEFAULT_VERDICTS;
  if (verdicts !== 'binary' && verdicts !== 'ternary') {
    throw new Error(`verdicts inválido: ${String(verdicts)} ('binary' ou 'ternary')`);
  }
  const base = {
    n,
    K,
    effectVariants,
    deltaPp,
    baseAccuracy,
    retestFlip,
    holdoutRatio,
    verdicts,
  } as const;
  let seed: number;
  if (input.seed === undefined) {
    seed = labSessionSeed(base);
  } else {
    if (typeof input.seed !== 'number' || !Number.isFinite(input.seed)) {
      throw new Error(`seed inválido: ${String(input.seed)}`);
    }
    seed = input.seed >>> 0;
  }
  // Valida canal/efeito já na resolução (falha cedo, com mensagem útil).
  const resolved: ResolvedLabSessionSpec = { ...base, seed };
  resolveLabModel(resolved);
  return resolved;
}

/** Sorteia o veredito latente da base para um cenário (binário ou ternário). */
function drawBaseLatent(verdicts: VerdictMode, latResolve: number, rng: () => number): number {
  if (verdicts === 'binary') return rng() < latResolve ? 1 : 0;
  const u = rng();
  if (u < latResolve) return 1;
  const resto = 1 - latResolve;
  if (resto <= 0) return 0;
  return u < latResolve + resto * TERNARY_PARTIAL_SHARE ? 0.5 : 0;
}

/**
 * Cria a sessão a partir de uma spec já resolvida (uso interno do runner: evita
 * revalidar a spec a cada ensaio).
 */
export function createLabSessionFromResolved(spec: ResolvedLabSessionSpec, seedOverride?: number): LabSession {
  const seed = seedOverride === undefined ? spec.seed : seedOverride >>> 0;
  const model = resolveLabModel(spec);
  const { flip, latResolve, upgradeQ } = model;
  const { n, K, verdicts } = spec;
  const candidateIds = Array.from({ length: K }, (_, k) => labCandidateId(k));
  const controlId = LAB_CONTROL_ID;

  // 1) Vereditos LATENTES: fixos por (prompt, cenário) durante todo o ensaio.
  const latentRng = mulberry32(seed);
  const baseLatent: number[] = Array.from({ length: n }, () => drawBaseLatent(verdicts, latResolve, latentRng));
  const latents: number[][] = [baseLatent];
  for (let k = 0; k < K; k += 1) {
    if (k < spec.effectVariants && upgradeQ > 0) {
      latents.push(
        baseLatent.map((b) => {
          if (b === 1) return b;
          return latentRng() < upgradeQ ? 1 : b;
        }),
      );
    } else {
      // Variante nula (ou sem efeito): MESMO latente da base (dificuldade comum).
      latents.push(baseLatent.slice());
    }
  }

  // 2) Ruído de execução: fluxo próprio, consumido na ordem em que `reveal` é chamado.
  const noiseRng = mulberry32(mixSeed(seed, 0x6e6f6973));
  const applyNoise = (latent: number): number => {
    if (noiseRng() >= flip) return latent;
    if (verdicts === 'binary') return latent === 1 ? 0 : 1;
    // Ternário: troca por um dos OUTROS dois, uniforme.
    let a: number;
    let b: number;
    if (latent === 1) {
      a = 0.5;
      b = 0;
    } else if (latent === 0.5) {
      a = 1;
      b = 0;
    } else {
      a = 1;
      b = 0.5;
    }
    return noiseRng() < 0.5 ? a : b;
  };

  const split = splitHoldout(
    Array.from({ length: n }, (_, i) => i),
    spec.holdoutRatio,
  );
  const trueEffectPp: Record<string, number> = { [controlId]: 0 };
  candidateIds.forEach((id, k) => {
    trueEffectPp[id] = k < spec.effectVariants && spec.deltaPp > 0 ? spec.deltaPp : 0;
  });

  const reveal = (indices: readonly number[], onReveal?: (r: ScenarioReveal) => void): ScenarioReveal[] => {
    const out: ScenarioReveal[] = [];
    for (const scenario of indices) {
      if (!isInt(scenario) || scenario < 0 || scenario >= n) {
        throw new RangeError(`cenário fora da sessão: ${String(scenario)} (0..${n - 1})`);
      }
      const rev: ScenarioReveal = {
        scenario,
        control: applyNoise(latents[0][scenario]) as PairScore,
        candidates: candidateIds.map((_, k) => applyNoise(latents[k + 1][scenario]) as PairScore),
      };
      out.push(rev);
      onReveal?.(rev);
    }
    return out;
  };

  return {
    spec,
    n,
    controlId,
    candidateIds,
    selectionScenarios: split.train,
    holdoutScenarios: split.holdout,
    split: { selection: split.train, holdout: split.holdout, strength: split.strength },
    seed,
    trueEffectPp,
    reveal,
  };
}

/** Cria uma sessão do laboratório (defaults aplicados e validados). */
export function createLabSession(spec: LabSessionSpec): LabSession {
  return createLabSessionFromResolved(resolveLabSessionSpec(spec));
}
