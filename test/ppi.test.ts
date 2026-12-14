// E5 — ESTIMADOR COM OURO PARCIAL (PPI++): núcleo puro + relatório.
//
// Cobre os critérios de aceite e os cenários 1–4 da task:
//   • cenário 1 — N=1.000, n=100, juiz com 90% de acerto (+10 pp de viés):
//     intervalo corrigido ≥15% mais estreito que o clássico e cobre a verdade;
//     a nota só-juiz NÃO cobre;
//   • simulação de cobertura — 95% dos ICs cobrem a verdade em 93%–97% dos
//     ensaios, com juiz enviesado em +10 pp; a nota só-juiz não cobre;
//   • critério do λ — juiz sem correlação com o ouro ⇒ λ→0 e intervalo igual
//     ao clássico (±2%);
//   • cenário 2 — acerto do juiz 70% ⇒ relatório só com a clássica + motivo;
//   • cenário 3 — n=20 ⇒ relatório só com a clássica (mínimo 30);
//   • cenário 4 — diferença pareada com juiz que favorece respostas longas:
//     viés removido e IC corrigido cobre a verdade;
//   • ouro convenience / fora do sorteio / sorteio incompleto desliga o
//     estimador com motivo explícito;
//   • `train` + `ppi` é recusado (código estável) e as regras de âncora caem
//     SÓ com `ppi`.

import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../src/stats.js';
import {
  ESTIMATOR_TRAINING_CODE,
  PPI_MIN_JUDGE_ACCURACY,
  PPI_MIN_LABELED,
  buildPpiBlock,
  checkGoldSampling,
  estimatePpiDifference,
  estimatePpiScore,
  estimatorIssue,
  filterAnchorIssuesForPpi,
  ppiRequested,
  type PpiBlockInput,
  type PpiStageInput,
} from '../src/engine/ppi.js';
import type { Verdict } from '../src/types.js';

const RESOLVE: Verdict = 'resolve';
const NAO: Verdict = 'nao';

// ---------------------------------------------------------------------------
// Geradores determinísticos
// ---------------------------------------------------------------------------

/** Modelo de juiz binário com acerto `acc` e viés `bias` (em pontos de score). */
function judgeParams(acc: number, bias: number): { fp: number; fn: number } {
  // acerto = 1 − 0,5·(fp + fn); viés = 0,5·(fp − fn)  (Y ~ Bernoulli(0,5))
  const soma = 2 * (1 - acc);
  const diff = 2 * bias;
  const fp = Math.max(0, Math.min(1, (soma + diff) / 2));
  const fn = Math.max(0, Math.min(1, (soma - diff) / 2));
  return { fp, fn };
}

/** Um cenário com Y (ouro) e f (juiz) binários por competidor. */
function makeDataset(args: {
  N: number;
  n: number;
  seed: number;
  acc?: number;
  bias?: number;
  contestants: string[];
  theta?: number;
}): {
  gold: boolean[];
  y: Record<string, number[]>;
  f: Record<string, number[]>;
} {
  const { N, n, seed, contestants } = args;
  const theta = args.theta ?? 0.5;
  const { fp, fn } = judgeParams(args.acc ?? 0.9, args.bias ?? 0.1);
  const rng = mulberry32(seed);
  const gold = new Array<boolean>(N).fill(false);
  const idx = Array.from({ length: N }, (_, i) => i);
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(rng() * (N - i));
    [idx[i], idx[j]] = [idx[j]!, idx[i]!];
  }
  for (let i = 0; i < n; i++) gold[idx[i]!] = true;
  const y: Record<string, number[]> = {};
  const f: Record<string, number[]> = {};
  for (const c of contestants) {
    y[c] = [];
    f[c] = [];
    for (let i = 0; i < N; i++) {
      const yi = rng() < theta ? 1 : 0;
      // O juiz só erra onde o gênero de erro escolhido: fp em Y=0, fn em Y=1.
      const erro = yi === 1 ? rng() < fn : rng() < fp;
      const fi = erro ? 1 - yi : yi;
      y[c]!.push(yi);
      f[c]!.push(fi);
    }
  }
  return { gold, y, f };
}

/** Input do bloco a partir do dataset (ouro = primeiros n cenários sorteados). */
function blockInputFrom(args: {
  dataset: ReturnType<typeof makeDataset>;
  contestants: string[];
  acc: number;
  sampling?: 'random' | 'convenience';
  sampledIds?: string[];
}): PpiBlockInput {
  const { dataset, contestants, acc } = args;
  const N = dataset.gold.length;
  const stages: PpiStageInput[] = [];
  const goldIds: string[] = [];
  for (let i = 0; i < N; i++) {
    const id = `s-${String(i).padStart(4, '0')}`;
    if (dataset.gold[i]) {
      goldIds.push(id);
      const verdictByContestant: Record<string, Verdict> = {};
      const shadowByContestant: Record<string, Verdict> = {};
      for (const c of contestants) {
        verdictByContestant[c] = dataset.y[c]![i] === 1 ? RESOLVE : NAO;
        shadowByContestant[c] = dataset.f[c]![i] === 1 ? RESOLVE : NAO;
      }
      stages.push({ id, expected: 'ok', verdictByContestant, shadowByContestant });
    } else {
      const verdictByContestant: Record<string, Verdict> = {};
      for (const c of contestants) verdictByContestant[c] = dataset.f[c]![i] === 1 ? RESOLVE : NAO;
      stages.push({ id, verdictByContestant });
    }
  }
  const sampling = args.sampling ?? 'random';
  const n = dataset.gold.filter(Boolean).length;
  const cells = n * contestants.length;
  return {
    mode: 'compare',
    estimator: 'ppi',
    gold: {
      profile: 'perfil-teste',
      sampling,
      ...(sampling === 'random' ? { sampledIds: args.sampledIds ?? goldIds } : {}),
    },
    stages,
    contestants: contestants.map((id, i) => ({ id, ...(i === 0 ? { isOriginal: true } : {}) })),
    shadow: {
      mode: 'pipeline',
      rate: 1,
      truncated: false,
      agreement: acc,
      n: cells,
      correct: Math.round(acc * cells),
    },
    bootstrap: { resamples: 300, seed: 21 },
  };
}

// ---------------------------------------------------------------------------
// Cenário 1 + critério de cobertura — juiz enviesado em +10 pp
// ---------------------------------------------------------------------------

describe('E5 cenário 1 — N=1.000, n=100, juiz 90% de acerto: IC ≥15% mais estreito e cobre a verdade', () => {
  const dataset = makeDataset({ N: 1000, n: 100, seed: 7, acc: 0.9, bias: 0.1, contestants: ['a'] });
  const observations = Array.from({ length: 1000 }, (_, i) => ({
    ...(dataset.gold[i] ? { y: dataset.y.a![i] } : {}),
    f: dataset.f.a![i],
  }));
  const est = estimatePpiScore(observations, { resamples: 400, seed: 99 })!;

  it('nota corrigida cobre a verdade (0,5); só-juiz não cobre (viés +10 pp)', () => {
    expect(est.n).toBe(100);
    expect(est.N).toBe(1000);
    expect(est.lambda).toBeGreaterThan(0);
    // Verdade conhecida da simulação: θ = 0,5.
    expect(est.correctedInterval.low).toBeLessThanOrEqual(0.5);
    expect(est.correctedInterval.high).toBeGreaterThanOrEqual(0.5);
    // A nota só-juiz (média de f em todos os cenários) tem viés +10 pp e não cobre.
    expect(est.judgeOnly.estimate).toBeGreaterThan(0.57);
    expect(est.judgeOnly.interval.low > 0.5 || est.judgeOnly.interval.high < 0.5).toBe(true);
  });

  it('intervalo corrigido é ≥15% mais estreito que o clássico; gain de amostra efetiva > 0', () => {
    const wClassic = est.classicInterval.high - est.classicInterval.low;
    const wCorrected = est.correctedInterval.high - est.correctedInterval.low;
    expect(wCorrected / wClassic).toBeLessThanOrEqual(0.85);
    expect(est.effectiveN).toBeGreaterThan(est.n);
    expect(est.sampleGain).toBeGreaterThan(0.15);
  });
});

describe('E5 critério de cobertura — IC95% corrigido cobre a verdade em 93%–97% (juiz +10 pp)', () => {
  it('400 ensaios: cobertura corrigida em [93%, 97%]; só-juiz não cobre', () => {
    const REPS = 400;
    const N = 1000;
    const n = 100;
    const B = 200;
    const theta = 0.5;
    const { fp, fn } = judgeParams(0.9, 0.1);
    const rng = mulberry32(10);
    let covCorrigida = 0;
    let covSoJuiz = 0;
    for (let r = 0; r < REPS; r++) {
      const Y = new Uint8Array(N);
      const F = new Uint8Array(N);
      for (let i = 0; i < N; i++) {
        const y = rng() < theta ? 1 : 0;
        Y[i] = y;
        const erro = y === 1 ? rng() < fn : rng() < fp;
        F[i] = erro ? 1 - y : y;
      }
      const idx = Array.from({ length: N }, (_, i) => i);
      for (let i = 0; i < n; i++) {
        const j = i + Math.floor(rng() * (N - i));
        [idx[i], idx[j]] = [idx[j]!, idx[i]!];
      }
      const lab = new Uint8Array(N);
      for (let i = 0; i < n; i++) lab[idx[i]!] = 1;
      const obs: { y?: number; f: number }[] = [];
      for (let i = 0; i < N; i++) obs.push({ ...(lab[i] ? { y: Y[i]! } : {}), f: F[i]! });
      const est = estimatePpiScore(obs, { resamples: B, seed: 1000 + r })!;
      if (est.correctedInterval.low <= theta && theta <= est.correctedInterval.high) covCorrigida += 1;
      if (est.judgeOnly.interval.low <= theta && theta <= est.judgeOnly.interval.high) covSoJuiz += 1;
    }
    const cobertura = covCorrigida / REPS;
    expect(cobertura).toBeGreaterThanOrEqual(0.93);
    expect(cobertura).toBeLessThanOrEqual(0.97);
    // A nota só-juiz é enviesada em +10 pp: não cobre a verdade em nenhum ensaio.
    expect(covSoJuiz / REPS).toBeLessThan(0.05);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Critério do λ — juiz sem correlação com o ouro
// ---------------------------------------------------------------------------

describe('E5 critério do λ — juiz sem correlação: λ→0 e intervalo igual ao clássico (±2%)', () => {
  /** Y aleatório; f INDEPENDENTE de Y (moeda justa). A ORDEM dos sorteios é fixa
   * (primeiro Y/f de todos os cenários, depois a amostra rotulada) para o
   * cenário ser reproduzível byte a byte. */
  function semCorrelacao(seed: number): { y: number[]; f: number[]; gold: boolean[] } {
    const rng = mulberry32(seed);
    const N = 1000;
    const n = 100;
    const y: number[] = [];
    const f: number[] = [];
    for (let i = 0; i < N; i++) {
      y.push(rng() < 0.5 ? 1 : 0);
      f.push(rng() < 0.5 ? 1 : 0); // independente de Y
    }
    const gold = new Array<boolean>(N).fill(false);
    const idx = Array.from({ length: N }, (_, i) => i);
    for (let i = 0; i < n; i++) {
      const j = i + Math.floor(rng() * (N - i));
      [idx[i], idx[j]] = [idx[j]!, idx[i]!];
    }
    for (let i = 0; i < n; i++) gold[idx[i]!] = true;
    return { y, f, gold };
  }

  it('semente fixa: |λ| ≤ 0,05 e IC corrigido = clássico dentro de ±2%', () => {
    const { y, f, gold } = semCorrelacao(707);
    const obs = Array.from({ length: 1000 }, (_, i) => ({ ...(gold[i] ? { y: y[i]! } : {}), f: f[i]! }));
    const est = estimatePpiScore(obs, { resamples: 400, seed: 1 })!;
    const wClassic = est.classicInterval.high - est.classicInterval.low;
    expect(Math.abs(est.lambda)).toBeLessThanOrEqual(0.05);
    // Larguras e extremos: o estimador se reduz à média clássica.
    expect(Math.abs(est.correctedInterval.high - est.correctedInterval.low - wClassic) / wClassic).toBeLessThanOrEqual(0.02);
    expect(Math.abs(est.correctedInterval.low - est.classicInterval.low) / wClassic).toBeLessThanOrEqual(0.02);
    expect(Math.abs(est.correctedInterval.high - est.classicInterval.high) / wClassic).toBeLessThanOrEqual(0.02);
    expect(Math.abs(est.corrected - est.classic)).toBeLessThan(0.01);
  });

  it('em média (10 sementes independentes), o λ fica perto de 0 — o estimador não inventa correlação', () => {
    let somaAbs = 0;
    for (let s = 1; s <= 10; s++) {
      const { y, f, gold } = semCorrelacao(s * 101);
      const obs = Array.from({ length: 1000 }, (_, i) => ({ ...(gold[i] ? { y: y[i]! } : {}), f: f[i]! }));
      const est = estimatePpiScore(obs, { resamples: 200, seed: 1 })!;
      somaAbs += Math.abs(est.lambda);
    }
    expect(somaAbs / 10).toBeLessThan(0.12);
  });
});

// ---------------------------------------------------------------------------
// Cenário 4 — diferença pareada com juiz que favorece respostas longas
// ---------------------------------------------------------------------------

describe('E5 cenário 4 — diferença pareada: juiz que favorece respostas longas', () => {
  // A verdade: A=0,65 e B=0,55 ⇒ Δ = 0,10. O juiz favorece A (respostas
  // longas): P(f=1|Y=1)=0,95/P(f=1|Y=0)=0,35 para A; 0,85/0,10 para B.
  const rng = mulberry32(53);
  const N = 1000;
  const n = 100;
  const YA = new Uint8Array(N);
  const YB = new Uint8Array(N);
  const FA = new Uint8Array(N);
  const FB = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const ya = rng() < 0.65 ? 1 : 0;
    const yb = rng() < 0.55 ? 1 : 0;
    YA[i] = ya;
    YB[i] = yb;
    FA[i] = rng() < (ya === 1 ? 0.95 : 0.35) ? 1 : 0;
    FB[i] = rng() < (yb === 1 ? 0.85 : 0.1) ? 1 : 0;
  }
  const idx = Array.from({ length: N }, (_, i) => i);
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(rng() * (N - i));
    [idx[i], idx[j]] = [idx[j]!, idx[i]!];
  }
  const lab = new Uint8Array(N);
  for (let i = 0; i < n; i++) lab[idx[i]!] = 1;
  const obs = Array.from({ length: N }, (_, i) => ({
    ...(lab[i] ? { yA: YA[i]!, yB: YB[i]! } : {}),
    fA: FA[i]!,
    fB: FB[i]!,
  }));
  const est = estimatePpiDifference(obs, { resamples: 400, seed: 55 })!;
  const verdade = 0.1;

  it('viés do juiz (só-juiz ≈ +0,18) removido: corrigida perto da verdade e IC cobre Δ=0,10', () => {
    expect(est.n).toBe(100);
    expect(est.N).toBe(1000);
    expect(est.judgeOnly.estimate - verdade).toBeGreaterThan(0.05); // viés do juiz que favorece A
    expect(est.judgeOnly.interval.low > verdade || est.judgeOnly.interval.high < verdade).toBe(true);
    expect(est.correctedInterval.low).toBeLessThanOrEqual(verdade);
    expect(est.correctedInterval.high).toBeGreaterThanOrEqual(verdade);
    expect(Math.abs(est.corrected - verdade)).toBeLessThan(Math.abs(est.judgeOnly.estimate - verdade));
    expect(est.lambda).toBeGreaterThan(0.3);
    expect(est.lambda).toBeLessThan(0.9);
  });

  it('pares com só um lado presente ficam fora dos DOIS lados (nunca imputa)', () => {
    const parcial = [
      { yA: 1, fA: 1, fB: 0 },
      { yA: 0, yB: 0, fA: 0, fB: 0 },
      { fA: 1, fB: 1 },
    ];
    const e = estimatePpiDifference(parcial, { resamples: 20, seed: 1 })!;
    expect(e.n).toBe(1);
    expect(e.N).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Relatório: cenários 2 e 3 + ouro convenience + bloco ok
// ---------------------------------------------------------------------------

describe('E5 relatório — acerto baixo (70%) reporta só a clássica, com motivo', () => {
  const dataset = makeDataset({ N: 60, n: 40, seed: 11, acc: 0.7, bias: 0.1, contestants: ['a', 'b'] });
  const input = blockInputFrom({ dataset, contestants: ['a', 'b'], acc: 0.7 });
  const bloco = buildPpiBlock(input)!;

  it('status classic_only; motivo cita o acerto e o piso 0,85; corrigida/λ ausentes', () => {
    expect(bloco.estimator).toBe('ppi');
    expect(bloco.status).toBe('classic_only');
    expect(bloco.reason).toMatch(/70,0%/u);
    expect(bloco.reason).toMatch(/85,0%/u);
    expect(bloco.judgeAccuracy).toBeCloseTo(0.7, 4);
    expect(bloco.minJudgeAccuracy).toBe(PPI_MIN_JUDGE_ACCURACY);
    expect(bloco.n).toBe(40);
    expect(bloco.N).toBe(60);
    expect(bloco.contestants).toHaveLength(2);
    for (const c of bloco.contestants) {
      expect(typeof c.classic).toBe('number');
      expect(c.corrected).toBeUndefined();
      expect(c.lambda).toBeUndefined();
      expect(c.sampleGain).toBeUndefined();
      expect(c.judgeOnly).toBeUndefined();
    }
    expect(bloco.pairs).toBeUndefined();
  });
});

describe('E5 relatório — n=20 reporta só a clássica: mínimo 30', () => {
  const dataset = makeDataset({ N: 30, n: 20, seed: 13, acc: 0.95, bias: 0, contestants: ['a', 'b'] });
  const input = blockInputFrom({ dataset, contestants: ['a', 'b'], acc: 0.95 });
  const bloco = buildPpiBlock(input)!;

  it('status classic_only; motivo cita n=20 e mínimo 30', () => {
    expect(bloco.status).toBe('classic_only');
    expect(bloco.reason).toMatch(/n=20/u);
    expect(bloco.reason).toMatch(/mínimo 30/u);
    expect(bloco.minLabeled).toBe(PPI_MIN_LABELED);
    expect(bloco.n).toBe(20);
    expect(bloco.contestants).toHaveLength(2);
    expect(bloco.contestants[0]!.corrected).toBeUndefined();
    expect(bloco.pairs).toBeUndefined();
  });
});

describe('E5 relatório — ouro convenience / fora do sorteio / sorteio incompleto desligam o estimador', () => {
  const contestants = ['a', 'b'];
  const dataset = makeDataset({ N: 60, n: 40, seed: 17, acc: 0.95, bias: 0, contestants });

  it('convenience: status disabled, motivo explícito e só a clássica', () => {
    const bloco = buildPpiBlock(blockInputFrom({ dataset, contestants, acc: 0.95, sampling: 'convenience' }))!;
    expect(bloco.status).toBe('disabled');
    expect(bloco.goldSampling).toBe('convenience');
    expect(bloco.reason).toMatch(/convenience/u);
    expect(bloco.reason).toMatch(/library gold sample/u);
    expect(bloco.n).toBe(40);
    expect(bloco.contestants[0]!.classic).toBeGreaterThan(0);
    expect(bloco.contestants[0]!.corrected).toBeUndefined();
    expect(bloco.pairs).toBeUndefined();
  });

  it('sem perfil/sem sorteio: status disabled com motivo', () => {
    const input = blockInputFrom({ dataset, contestants, acc: 0.95 });
    delete (input as { gold?: unknown }).gold;
    const bloco = buildPpiBlock(input)!;
    expect(bloco.status).toBe('disabled');
    expect(bloco.goldSampling).toBe('none');
    expect(bloco.reason).toMatch(/sorteio aleatório/u);
    expect(bloco.contestants[0]!.corrected).toBeUndefined();
  });

  it('ouro fora do sorteio (item com expected não sorteado) → disabled', () => {
    const input = blockInputFrom({ dataset, contestants, acc: 0.95 });
    // Tira um id sorteado da lista gravada: o item com expected fica "fora".
    input.gold = { ...input.gold!, sampledIds: input.gold!.sampledIds!.slice(1) };
    const bloco = buildPpiBlock(input)!;
    expect(bloco.status).toBe('disabled');
    expect(bloco.reason).toMatch(/fora do sorteio/u);
  });

  it('sorteio incompleto (item sorteado na seleção sem expected) → disabled', () => {
    const input = blockInputFrom({ dataset, contestants, acc: 0.95 });
    // Inclui no sorteio um id que é sem ouro: o sorteio não foi rotulado todo.
    const semOuro = input.stages.find((s) => s.expected === undefined)!.id!;
    input.gold = { ...input.gold!, sampledIds: [...input.gold!.sampledIds!, semOuro] };
    const bloco = buildPpiBlock(input)!;
    expect(bloco.status).toBe('disabled');
    expect(bloco.reason).toMatch(/sorteio de ouro incompleto/u);
  });

  it('checkGoldSampling: random + sorteio completo é o único caso ok', () => {
    const stages = [
      { id: 'a', expected: 'ok' },
      { id: 'b' },
      { id: 'c', expected: 'ok' },
    ];
    expect(checkGoldSampling(stages, { sampling: 'random', sampledIds: ['a', 'c'] }).ok).toBe(true);
    expect(checkGoldSampling(stages, { sampling: 'convenience', sampledIds: ['a', 'c'] }).ok).toBe(false);
    expect(checkGoldSampling(stages, { sampling: 'random', sampledIds: ['a'] }).ok).toBe(false);
    expect(checkGoldSampling(stages, { sampling: 'random', sampledIds: ['a', 'b', 'c'] }).ok).toBe(false);
  });
});

describe('E5 relatório — bloco ok: clássica, corrigida, λ, n/N, ganho de amostra e acerto', () => {
  const contestants = ['a', 'b'];
  const dataset = makeDataset({ N: 300, n: 60, seed: 23, acc: 0.9, bias: 0.1, contestants });
  const input = blockInputFrom({ dataset, contestants, acc: 0.9 });
  const bloco = buildPpiBlock(input)!;

  it('status ok com n=60, N=300, acerto 0,9, λ e ganho — e a clássica confere com o ouro', () => {
    expect(bloco.status).toBe('ok');
    expect(bloco.reason).toBeUndefined();
    expect(bloco.goldSampling).toBe('random');
    expect(bloco.n).toBe(60);
    expect(bloco.N).toBe(300);
    expect(bloco.judgeAccuracy).toBeCloseTo(0.9, 4);
    expect(bloco.confidence).toBe(0.95);
    expect(bloco.contestants).toHaveLength(2);
    for (const c of bloco.contestants) {
      expect(c.corrected).toBeDefined();
      expect(c.correctedInterval).toBeDefined();
      expect(c.lambda).toBeDefined();
      expect(c.effectiveN).toBeDefined();
      expect(c.sampleGain).toBeDefined();
      expect(c.judgeOnly).toBeDefined();
      expect(c.n).toBe(60);
      expect(c.N).toBe(300);
      // IC coerente e na mesma escala 0..100 do judge-score.
      expect(c.classicInterval.low).toBeLessThanOrEqual(c.classic);
      expect(c.classicInterval.high).toBeGreaterThanOrEqual(c.classic);
      expect(c.correctedInterval!.low).toBeLessThanOrEqual(c.corrected!);
      expect(c.correctedInterval!.high).toBeGreaterThanOrEqual(c.corrected!);
      expect(c.classic).toBeGreaterThanOrEqual(0);
      expect(c.classic).toBeLessThanOrEqual(100);
    }
    // A clássica é a média de Y nos itens com ouro (independente do juiz).
    for (const [i, cId] of contestants.entries()) {
      const ys = dataset.y[cId]!.filter((_, i2) => dataset.gold[i2]);
      const media = (ys.reduce((s, v) => s + v, 0) / ys.length) * 100;
      expect(bloco.contestants[i]!.classic).toBeCloseTo(media, 1);
      // A corrigida é a fórmula do PPI++ aplicada aos mesmos dados.
      const goldF = dataset.f[cId]!.filter((_, i2) => dataset.gold[i2]);
      const allF = dataset.f[cId]!;
      const meanY = ys.reduce((s, v) => s + v, 0) / ys.length;
      const meanFG = goldF.reduce((s, v) => s + v, 0) / goldF.length;
      const meanF = allF.reduce((s, v) => s + v, 0) / allF.length;
      let cov = 0;
      let varF = 0;
      for (let j = 0; j < goldF.length; j++) {
        cov += (ys[j]! - meanY) * (goldF[j]! - meanFG);
        varF += (goldF[j]! - meanFG) ** 2;
      }
      cov /= goldF.length;
      varF /= goldF.length;
      const lambda = varF > 0 ? cov / ((1 + goldF.length / allF.length) * varF) : 0;
      const corrigida = meanY + lambda * (meanF - meanFG);
      expect(bloco.contestants[i]!.lambda).toBeCloseTo(lambda, 3);
      expect(bloco.contestants[i]!.corrected).toBeCloseTo(corrigida * 100, 1);
      expect(bloco.contestants[i]!.judgeOnly!.estimate).toBeCloseTo(meanF * 100, 1);
    }
  });

  it('traz a diferença pareada A−B (a = âncora) com média e IC na escala de pontos', () => {
    expect(bloco.pairs).toHaveLength(1);
    const par = bloco.pairs![0]!;
    expect(par.a).toBe('a');
    expect(par.b).toBe('b');
    expect(par.n).toBe(60);
    expect(par.N).toBe(300);
    expect(par.classicInterval.low).toBeLessThanOrEqual(par.classic);
    expect(par.classicInterval.high).toBeGreaterThanOrEqual(par.classic);
    expect(par.correctedInterval!.low).toBeLessThanOrEqual(par.corrected!);
    expect(par.lambda).toBeDefined();
    // A diferença clássica confere com a média de (Y_A − Y_B) no ouro.
    const gold = dataset.gold;
    const diffs: number[] = [];
    for (let i = 0; i < gold.length; i++) if (gold[i]) diffs.push(dataset.y.a![i]! - dataset.y.b![i]!);
    const media = (diffs.reduce((s, v) => s + v, 0) / diffs.length) * 100;
    expect(par.classic).toBeCloseTo(media, 1);
  });

  it('sombra fora do modo pipeline/taxa 1, truncada ou ausente → só a clássica com motivo', () => {
    for (const [rotulo, patch] of [
      ['judge-only', { shadow: { ...input.shadow!, mode: 'judge-only' } }],
      ['truncada', { shadow: { ...input.shadow!, truncated: true } }],
      ['taxa 0,5', { shadow: { ...input.shadow!, rate: 0.5 } }],
      ['sem sombra', { shadow: undefined }],
    ] as const) {
      const b = buildPpiBlock({ ...input, ...patch })!;
      expect(b.status, rotulo).toBe('classic_only');
      expect(b.reason, rotulo).toBeTruthy();
      expect(b.contestants[0]!.corrected, rotulo).toBeUndefined();
      expect(b.pairs, rotulo).toBeUndefined();
    }
  });

  it('estimator classic/training não produz bloco', () => {
    expect(buildPpiBlock({ ...input, estimator: 'classic' })).toBeUndefined();
    expect(buildPpiBlock({ ...input, mode: 'training' })).toBeUndefined();
  });

  it('repeats agrupa clones do MESMO cenário (n e N contam cenários, não etapas)', () => {
    const clones: PpiStageInput[] = [];
    for (let i = 0; i < 20; i++) {
      for (let r = 0; r < 2; r++) {
        clones.push({
          id: `rep-${i}`,
          expected: 'ok',
          verdictByContestant: { a: r === 0 ? RESOLVE : NAO },
          shadowByContestant: { a: RESOLVE },
        });
      }
    }
    const b = buildPpiBlock({
      mode: 'compare',
      estimator: 'ppi',
      gold: { profile: 'p', sampling: 'random', sampledIds: Array.from({ length: 20 }, (_, i) => `rep-${i}`) },
      stages: clones,
      contestants: [{ id: 'a' }],
      shadow: { mode: 'pipeline', rate: 1, truncated: false, agreement: 0.9, n: 20, correct: 18 },
      repeats: 2,
      bootstrap: { resamples: 50, seed: 1 },
    })!;
    expect(b.n).toBe(20); // 20 cenários (não 40 etapas)
    expect(b.N).toBe(20);
    // Média das duas repetições: (resolve+nao)/2 = 0,5 ⇒ clássica 50.
    expect(b.contestants[0]!.classic).toBeCloseTo(50, 1);
  });
});

// ---------------------------------------------------------------------------
// Regras de modo: train recusa ppi; âncora só cai com ppi
// ---------------------------------------------------------------------------

describe('E5 regras de modo — `train` recusa ppi (exit 3) e a âncora cai SÓ com ppi', () => {
  it('estimatorIssue: compare/vary aceitam ppi; training devolve código/mensagem/dica', () => {
    expect(estimatorIssue('compare', { estimator: 'ppi' })).toBeUndefined();
    expect(estimatorIssue('variation', { estimator: 'ppi' })).toBeUndefined();
    expect(estimatorIssue('training', { estimator: 'classic' })).toBeUndefined();
    expect(estimatorIssue('compare', { estimator: 'classic' })).toBeUndefined();
    const issue = estimatorIssue('training', { estimator: 'ppi' })!;
    expect(issue.code).toBe(ESTIMATOR_TRAINING_CODE);
    expect(issue.message).toMatch(/ppi/u);
    expect(issue.message).toMatch(/training|treino/u);
    expect(issue.hint).toMatch(/classic/u);
    expect(ppiRequested('compare', { estimator: 'ppi' })).toBe(true);
    expect(ppiRequested('training', { estimator: 'ppi' })).toBe(false);
  });

  it('filterAnchorIssuesForPpi: remove só config.scenarios_not_anchored, e só com ppi', () => {
    const issues = [
      { code: 'config.scenarios_not_anchored' },
      { code: 'config.scenarios_cap' },
    ];
    expect(filterAnchorIssuesForPpi('compare', { estimator: 'ppi' }, issues)).toEqual([{ code: 'config.scenarios_cap' }]);
    expect(filterAnchorIssuesForPpi('compare', {}, issues)).toEqual(issues);
    expect(filterAnchorIssuesForPpi('variation', { estimator: 'classic' }, issues)).toEqual(issues);
  });
});
