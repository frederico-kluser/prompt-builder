// E3 — CORRIDA DE CANDIDATOS: núcleo puro, política `race`, configuração e CLI.
//
// Cobre a unidade da regra (limites de confiança, eliminação sem gastar α,
// max-T antes da 1ª eliminação e Bonferroni com o K ORIGINAL depois), a
// decisão de produção sobre evidência real de blocos (F4/F5), o seletor
// (K=6 desliga; >6 liga), `variantsCapFor`, a liberação do campo nos três
// parsers e a recusa de `perIteration > 6` sem a corrida (exit 3). As
// simulações H4/H5/H6 e os cenários 1–6 vivem em `test/e3-race.test.ts`.

import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CANDIDATES_PER_ITERATION,
  RACE_ENABLED,
  RACE_EVIDENCE_GATE,
  TECHNIQUES_PER_ITERATION,
  candidatesPerIterationIssue,
  variantsCapFor,
} from '../src/engine/trainingPolicy.js';
import {
  RACE_MIN_PER_ITERATION,
  RACE_POLICY_ID,
  assessRaceElimination,
  decideRace,
  pairedGainBoundsPp,
  planRace,
  planRaceLooks,
  raceAlphaForTest,
  racePolicy,
  raceTestMethod,
  resolveSelectionPolicy,
  selectionEvidenceFinal,
  selectionEvidenceFromBlock,
  selectsRace,
} from '../src/engine/training/index.js';
import { buildBlockEvidence, type BlockStageLike } from '../src/engine/blockPolicy.js';
import { parseArenaConfig } from '../src/configFile.js';
import { parseArenaConfig as parseArenaConfigWeb } from '../web/src/engine/configFile.js';
import { parseRunConfig } from '../src/runConfigSchema.js';
import { arenaConfigToRunConfig } from '../src/arenaConfig.js';
import { candidatesFlag, pendingFlagFields, RUN_OPTIONS } from '../src/cli/commands/run.js';
import { renderCommandHelp } from '../src/cli/help.js';
import type {
  Contestant,
  SelectionDecision,
  StageSpec,
  TrainingConfig,
  Verdict,
} from '../src/types.js';

// ---------------------------------------------------------------------------
// 1. Limites de confiança e regra de eliminação
// ---------------------------------------------------------------------------

describe('E3 — limites de confiança do ganho pareado', () => {
  it('calcula média e faixa unilateral de 95% sobre os pares completos', () => {
    // diff constante +0.5 em 10 pares: média 50pp, sem variância → faixa [50, 50].
    const control = Array(10).fill(0.5);
    const cand = Array(10).fill(1);
    const b = pairedGainBoundsPp(control, cand);
    expect(b.n).toBe(10);
    expect(b.gainPp).toBeCloseTo(50, 12);
    expect(b.lowerPp).toBeCloseTo(50, 12);
    expect(b.upperPp).toBeCloseTo(50, 12);
    // Pares ausentes saem dos DOIS lados; com menos de 2 não há conclusão.
    expect(pairedGainBoundsPp([0.5, 0.5, null], [1, null, 1]).n).toBe(1);
    expect(pairedGainBoundsPp([0.5, 0.5, null], [1, null, 1]).upperPp).toBe(Infinity);
    expect(pairedGainBoundsPp([null], [1]).lowerPp).toBe(-Infinity);
    // Faixa em torno da média: upper > gain > lower, com z = 1,645.
    const c2 = [0.5, 0.5, 0.5, 0.5];
    const v2 = [1, 1, 0, 0];
    const b2 = pairedGainBoundsPp(c2, v2);
    expect(b2.gainPp).toBeCloseTo(0, 12);
    expect(b2.upperPp).toBeGreaterThan(0);
    expect(b2.lowerPp).toBeLessThan(0);
    expect(b2.upperPp).toBeCloseTo(-b2.lowerPp!, 12);
  });
});

/** 40 cenários de controle 0.5 e candidatos com k acertos (1) — diff médio (k/40 − 0.5). */
function scoresFor(kAcertos: number, n = 40): { control: number[]; cand: number[] } {
  return {
    control: Array(n).fill(0.5),
    cand: Array.from({ length: n }, (_, i) => (i < kAcertos ? 1 : 0)),
  };
}

describe('E3 — regra de eliminação nas paradas (não gasta α)', () => {
  const mk = (acertos: Record<string, number>) => {
    const control = Array(40).fill(0.5);
    const scoresById: Record<string, (number | null)[]> = { ctl: control };
    for (const [id, k] of Object.entries(acertos)) scoresById[id] = scoresFor(k).cand;
    return { controlId: 'ctl', candidateIds: Object.keys(acertos), scoresById };
  };

  it('elimina quem fica abaixo do ganho mínimo ou abaixo do limite inferior do líder; o líder fica', () => {
    // A: 30/40 → Δ +25pp (líder); B: 25/40 → +12,5pp (sobrevive);
    // C: 10/40 → −25pp (abaixo do líder); D: 0/40 → −50pp (abaixo do mínimo).
    const a = assessRaceElimination(mk({ A: 30, B: 25, C: 10, D: 0 }));
    expect(a.leaderId).toBe('A');
    expect(a.leaderGainPp).toBeCloseTo(25, 10);
    expect(a.leaderLowerPp).toBeCloseTo(13.59, 1);
    expect(a.eliminated).toEqual(['C', 'D']);
    expect(a.survivors).toEqual(['A', 'B']);
    // O líder NUNCA cai pela regra do líder.
    expect(a.candidates.find((c) => c.id === 'A')!.eliminated).toBe(false);

    // Com ganho mínimo 30pp, B (upper 25,7pp) também sai pela regra do mínimo.
    const b = assessRaceElimination({ ...mk({ A: 30, B: 25, C: 10, D: 0 }), minGain: 30 });
    expect(b.eliminated).toEqual(['B', 'C', 'D']);
    expect(b.survivors).toEqual(['A']);
    // A: upper 38,2pp ≥ 30pp → sobrevive (e é o líder).
    expect(b.candidates.find((c) => c.id === 'A')!.belowMinGain).toBe(false);
  });

  it('sem 2 pares completos o candidato nunca é eliminado (conservador)', () => {
    const control = [0.5, 0.5, 0.5];
    const scoresById = {
      ctl: control,
      A: [1, 1, 1],
      B: [0, null, null], // só 1 par completo → upper Infinity
      C: [0, 0, 0],
    };
    const r = assessRaceElimination({ controlId: 'ctl', candidateIds: ['A', 'B', 'C'], scoresById, minGain: 99 });
    expect(r.eliminated).not.toContain('B');
    expect(r.candidates.find((c) => c.id === 'B')!.upperPp).toBe(Infinity);
    expect(r.eliminated).toContain('C');
  });

  it('sem candidatos devolve lista vazia (sem líder)', () => {
    const r = assessRaceElimination({ controlId: 'ctl', candidateIds: [], scoresById: { ctl: [] } });
    expect(r).toMatchObject({ eliminated: [], survivors: [], candidates: [] });
    expect(r.leaderId).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 2. Método do teste e α: max-T antes da 1ª eliminação; Bonferroni depois
// ---------------------------------------------------------------------------

describe('E3 — max-T × Bonferroni com o K ORIGINAL', () => {
  it('antes de qualquer eliminação usa max-T; depois (ou com drop na parada) usa Bonferroni', () => {
    expect(raceTestMethod([], [])).toBe('max-t');
    expect(raceTestMethod([], ['v1'])).toBe('bonferroni');
    expect(raceTestMethod(['v1'], [])).toBe('bonferroni');
    expect(raceTestMethod(['v1'], ['v2'])).toBe('bonferroni');
  });

  it('α do teste: α_k no max-T; α_k · m / K_orig na Bonferroni (⇒ pRaw ≤ α_k/K_orig via Holm)', () => {
    expect(raceAlphaForTest('max-t', 0.0095, 12, 5)).toBeCloseTo(0.0095, 12);
    expect(raceAlphaForTest('bonferroni', 0.0095, 12, 5)).toBeCloseTo((0.0095 * 5) / 12, 12);
    // Sobrevivente único: α_k / K_orig.
    expect(raceAlphaForTest('bonferroni', 0.04, 12, 1)).toBeCloseTo(0.04 / 12, 12);
    expect(raceAlphaForTest('bonferroni', 0.04, 12, 0)).toBe(0);
  });

  it('o plano da corrida usa a partição de Boole: Σα_k = 0,05 e 1ª parada ≥ 20', () => {
    const p3 = planRaceLooks(280, { candidates: { perIteration: 12 } });
    expect(p3.boundary).toBe('boole');
    expect(p3.stops.map((s) => s.n)).toEqual([70, 140, 280]);
    expect(p3.stops.reduce((a, s) => a + s.alpha, 0)).toBeCloseTo(0.05, 12);
    expect(p3.stops[0]!.n).toBeGreaterThanOrEqual(20);
    // Perfil rigoroso/exaustivo: 4 paradas, 1ª = ceil(n/8) (piso 20).
    const p4 = planRaceLooks(1120, { candidates: { perIteration: 24 }, rigor: 'rigoroso' });
    expect(p4.stops.map((s) => s.n)).toEqual([140, 280, 560, 1120]);
    expect(p4.stops[0]!.n).toBeGreaterThanOrEqual(20);
    expect(p4.stops.reduce((a, s) => a + s.alpha, 0)).toBeCloseTo(0.05, 12);
    // Lista explícita é validada e respeitada (capada em n, última em n).
    const exp = planRaceLooks(100, { candidates: { perIteration: 8 }, sampling: { looks: [20, 50, 80] } });
    expect(exp.stops.map((s) => s.n)).toEqual([20, 50, 80, 100]);
    const bad = planRaceLooks(100, { candidates: { perIteration: 8 }, sampling: { looks: [50, 40] } });
    expect(bad.issues.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 3. Seleção da política e teto de variantes
// ---------------------------------------------------------------------------

describe('E3 — K=6 desliga a corrida; K>6 liga `race` (com `looks` ≠ off)', () => {
  it('selectsRace/resolveSelectionPolicy', () => {
    expect(RACE_ENABLED).toBe(true);
    expect(RACE_EVIDENCE_GATE.passed).toBe(true);
    expect(RACE_MIN_PER_ITERATION).toBe(TECHNIQUES_PER_ITERATION.max + 1);
    expect(selectsRace({ candidates: { perIteration: 6 }, sampling: { looks: 'auto' } })).toBe(false);
    expect(selectsRace({ candidates: { perIteration: 7 } })).toBe(true);
    expect(selectsRace({ candidates: { perIteration: 12 }, sampling: { looks: 'off' } })).toBe(false);
    expect(selectsRace(undefined)).toBe(false);

    // K=6: comportamento da E2 — sequential com looks; fixed-n sem looks.
    expect(resolveSelectionPolicy({ candidates: { perIteration: 6 }, sampling: { looks: 'auto' } }).id).toBe('sequential');
    expect(resolveSelectionPolicy({ candidates: { perIteration: 6 } }).id).toBe('fixed-n');
    // K>6: race; looks off desliga (fixed-n; config é recusado antes de rodar).
    expect(resolveSelectionPolicy({ candidates: { perIteration: 8 } }).id).toBe(RACE_POLICY_ID);
    expect(resolveSelectionPolicy({ candidates: { perIteration: 12 }, sampling: { looks: 'auto' } }).id).toBe(RACE_POLICY_ID);
    expect(resolveSelectionPolicy({ candidates: { perIteration: 12 }, sampling: { looks: 'off' } }).id).toBe('fixed-n');
    // Sem candidates: E2 de sempre.
    expect(resolveSelectionPolicy({ sampling: { looks: 'auto' } }).id).toBe('sequential');
    expect(resolveSelectionPolicy({}).id).toBe('fixed-n');
    expect(racePolicy.id).toBe(RACE_POLICY_ID);
  });

  it('variantsCapFor lê o campo (1..24) e nunca passa do teto', () => {
    expect(CANDIDATES_PER_ITERATION).toMatchObject({ min: 1, max: 24, raceMin: 7 });
    expect(variantsCapFor(undefined)).toBe(6);
    expect(variantsCapFor({})).toBe(6);
    expect(variantsCapFor({ candidates: { perIteration: 3 } })).toBe(3);
    expect(variantsCapFor({ candidates: { perIteration: 6 } })).toBe(6);
    expect(variantsCapFor({ candidates: { perIteration: 8 } })).toBe(8);
    expect(variantsCapFor({ candidates: { perIteration: 12 } })).toBe(12);
    expect(variantsCapFor({ candidates: { perIteration: 24 } })).toBe(24);
    expect(variantsCapFor({ candidates: { perIteration: 99 } })).toBe(24);
    expect(variantsCapFor({ candidates: { perIteration: 0 } })).toBe(1);
    // looks: 'off' desliga a corrida: defensiva fica no teto da E2.
    expect(variantsCapFor({ candidates: { perIteration: 12 }, sampling: { looks: 'off' } })).toBe(6);
  });

  it('candidatesPerIterationIssue: só training; >6 exige a corrida ligada', () => {
    expect(candidatesPerIterationIssue('training', { perIteration: 6 })).toBeUndefined();
    expect(candidatesPerIterationIssue('training', { perIteration: 12 })).toBeUndefined();
    expect(candidatesPerIterationIssue('training', { perIteration: 12 }, { looks: 'auto' })).toBeUndefined();
    expect(candidatesPerIterationIssue('training', { perIteration: 12 }, { looks: 'off' })?.code).toBe(
      'config.candidates_race_required',
    );
    expect(candidatesPerIterationIssue('compare', { perIteration: 8 })?.code).toBe('config.candidates_training_only');
    expect(candidatesPerIterationIssue('training', undefined)).toBeUndefined();
    // Faixa/forma: o zod é quem recusa (não a regra semântica).
    expect(candidatesPerIterationIssue('training', { perIteration: 25 })).toBeUndefined();
    // Cenário 6 (corrida REPROVADA no portão): >6 é recusado até com looks auto;
    // 1..6 continua valendo (comportamento da E2).
    const reprovada = candidatesPerIterationIssue(
      'training',
      { perIteration: 12 },
      { looks: 'auto' },
      { raceEnabled: false },
    );
    expect(reprovada?.code).toBe('config.candidates_race_required');
    expect(reprovada?.message ?? '').toMatch(/acima de 6 só com a corrida/u);
    expect(reprovada?.message ?? '').toMatch(/portão de evidência/u);
    expect(candidatesPerIterationIssue('training', { perIteration: 6 }, { looks: 'auto' }, { raceEnabled: false })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 4. Configuração: 1..24 liberado; >6 sem corrida = exit 3
// ---------------------------------------------------------------------------

const ARENA_TRAIN = {
  format: 'arena-config@1',
  mode: 'training',
  theme: 'suporte',
  stages: 10,
  prompt: { text: 'Você é um assistente de suporte.' },
  models: {
    datagen: 'openai/gpt-5-mini',
    judges: ['anthropic/claude-sonnet-5'],
    contestant: 'openai/gpt-5-mini',
    reference: 'openai/gpt-5-nano',
  },
  variation: { optimize: true, techniques: ['persona', 'cot'] },
};

const RUN_TRAIN = {
  mode: 'training',
  theme: 'suporte',
  stages: 10,
  datagenModelId: 'a/datagen',
  judgeModelIds: ['a/judge'],
  contestantModelId: 'a/contestant',
  referenceModelId: 'a/ref',
  techniqueIds: ['persona', 'cot'],
  iterations: 2,
};

describe('E3 — `training.candidates.perIteration` nos parsers (arena, web e RunConfig)', () => {
  it('aceita 12 em arena (Node e web), converte para o RunConfig e preserva no schema', () => {
    for (const [lado, parse] of [
      ['src', parseArenaConfig],
      ['web', parseArenaConfigWeb],
    ] as const) {
      const r = parse({ ...ARENA_TRAIN, training: { iterations: 3, candidates: { perIteration: 12 } } } as never);
      expect(r.ok, `${lado}: ${r.ok ? '' : r.error}`).toBe(true);
      if (!r.ok) continue;
      expect(r.config.training?.candidates?.perIteration).toBe(12);
      const conv = arenaConfigToRunConfig(r.config);
      expect(conv.ok, lado).toBe(true);
      if (conv.ok) expect((conv.config as TrainingConfig).candidates?.perIteration).toBe(12);
    }
    const raw = parseRunConfig({ ...RUN_TRAIN, candidates: { perIteration: 12 } });
    expect(raw.ok).toBe(true);
    if (raw.ok) expect((raw.config as TrainingConfig).candidates?.perIteration).toBe(12);
  });

  it('aceita 1..6 sem corrida (K=6 = comportamento da E2)', () => {
    for (const per of [1, 4, 6]) {
      const r = parseArenaConfig({ ...ARENA_TRAIN, training: { iterations: 3, candidates: { perIteration: per } } } as never);
      expect(r.ok, `perIteration=${per}`).toBe(true);
      const raw = parseRunConfig({ ...RUN_TRAIN, candidates: { perIteration: per } });
      expect(raw.ok, `run perIteration=${per}`).toBe(true);
    }
  });

  it('recusa 12 com `sampling.looks: "off"` (corrida desligada) em todos os parsers', () => {
    const arena = { ...ARENA_TRAIN, sampling: { looks: 'off' }, training: { iterations: 3, candidates: { perIteration: 12 } } };
    for (const [lado, parse] of [
      ['src', parseArenaConfig],
      ['web', parseArenaConfigWeb],
    ] as const) {
      const r = parse(arena as never);
      expect(r.ok, lado).toBe(false);
      if (!r.ok) {
        expect(r.code, lado).toBe('config.candidates_race_required');
        expect(r.error, lado).toMatch(/acima de 6 só com a corrida/u);
      }
    }
    const raw = parseRunConfig({ ...RUN_TRAIN, sampling: { looks: 'off' }, candidates: { perIteration: 12 } });
    expect(raw.ok).toBe(false);
    if (!raw.ok) {
      expect(raw.code).toBe('config.candidates_race_required');
      expect(raw.error).toMatch(/acima de 6 só com a corrida/u);
    }
  });

  it('recusa fora da faixa (25) e `candidates` fora do treino no RunConfig cru', () => {
    expect(parseArenaConfig({ ...ARENA_TRAIN, training: { candidates: { perIteration: 25 } } } as never).ok).toBe(false);
    expect(parseRunConfig({ ...RUN_TRAIN, candidates: { perIteration: 25 } }).ok).toBe(false);
    const compare = parseRunConfig({
      mode: 'compare',
      theme: 't',
      stages: 2,
      datagenModelId: 'a/d',
      judgeModelIds: ['a/j'],
      competitorModelIds: ['a/c1', 'a/c2'],
      candidates: { perIteration: 12 },
    });
    expect(compare.ok).toBe(false);
    if (!compare.ok) expect(compare.code).toBe('config.candidates_training_only');
  });
});

// ---------------------------------------------------------------------------
// 5. CLI: flag `--candidates`, help e exit 3 no cenário 6
// ---------------------------------------------------------------------------

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const NODE = join(ROOT, 'node_modules', '.bin', 'tsx');
const ENTRY = join(ROOT, 'src', 'cli', 'index.ts');
const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function tmpArena(content: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'pb-e3-cli-'));
  tmpDirs.push(dir);
  const file = join(dir, 'arena.json');
  writeFileSync(file, JSON.stringify(content));
  return file;
}

function cli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(NODE, [ENTRY, ...args], { encoding: 'utf8', env: { ...process.env, OPENROUTER_API_KEY: '' } });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('E3 — CLI `--candidates` e cenário 6 (perIteration 12 sem corrida = exit 3)', () => {
  it('a flag existe, valida uso (exit 2) e é visível só no help do train', () => {
    expect(Object.hasOwn(RUN_OPTIONS, 'candidates')).toBe(true);
    expect(() => candidatesFlag('12')).not.toThrow();
    expect(candidatesFlag('12')).toBe(12);
    expect(() => candidatesFlag('0')).toThrow(/1 e 24/u);
    expect(() => candidatesFlag('1.5')).toThrow(/1 e 24/u);
    expect(() => candidatesFlag('abc')).toThrow(/1 e 24/u);
    expect(pendingFlagFields({ candidates: '12' })).toEqual({ candidates: { perIteration: 12 } });
    // Preserva o outro subcampo de `candidates` (P4) quando as duas flags vêm juntas.
    expect(pendingFlagFields({ candidates: '12', 'technique-stats': 's.json' })).toEqual({
      candidates: { perIteration: 12, techniqueStats: { path: 's.json' } },
    });
    expect(renderCommandHelp('train')).toContain('--candidates');
    for (const cmd of ['compare', 'vary']) expect(renderCommandHelp(cmd)).not.toContain('--candidates');
  });

  it('cenário 6: `perIteration: 12` com `sampling.looks: "off"` (corrida desligada) → exit 3 citando a corrida', () => {
    const file = tmpArena({
      ...ARENA_TRAIN,
      sampling: { looks: 'off' },
      training: { iterations: 3, candidates: { perIteration: 12 } },
    });
    const dir = mkdtempSync(join(tmpdir(), 'pb-e3-data-'));
    tmpDirs.push(dir);
    const r = cli(['config', 'validate', file, '--json', '--data-dir', dir]);
    expect(r.status, r.stderr).toBe(3);
    const env = JSON.parse(r.stdout.trim().split('\n').pop()!) as { ok: boolean; error?: { code?: string; message?: string } };
    expect(env.ok).toBe(false);
    expect(env.error?.code).toBe('config.candidates_race_required');
    expect(env.error?.message ?? '').toMatch(/acima de 6 só com a corrida/u);
  });

  it('com a corrida ligada (looks auto), `perIteration: 12` passa no config validate (exit 0)', () => {
    const file = tmpArena({
      ...ARENA_TRAIN,
      sampling: { looks: 'auto' },
      training: { iterations: 3, candidates: { perIteration: 12 } },
    });
    const dir = mkdtempSync(join(tmpdir(), 'pb-e3-data-'));
    tmpDirs.push(dir);
    const r = cli(['config', 'validate', file, '--json', '--data-dir', dir]);
    expect(r.status, r.stderr).toBe(0);
    const env = JSON.parse(r.stdout.trim().split('\n').pop()!) as { ok: boolean };
    expect(env.ok).toBe(true);
  });

  it('`--candidates 12` com `--config` sobrescreve `training.candidates.perIteration` antes do parse', async () => {
    const { configFromJson } = await import('../src/cli/commands/run.js');
    const arena = {
      ...ARENA_TRAIN,
      sampling: { looks: 'auto' },
      training: { iterations: 3 },
    };
    const cfg = await configFromJson(arena, {}, { candidatesPerIteration: 12 });
    expect((cfg as TrainingConfig).candidates?.perIteration).toBe(12);
    // Com `looks: 'off'` a corrida está desligada: a mesma flag é recusada (exit 3 na CLI).
    await expect(
      configFromJson({ ...arena, sampling: { looks: 'off' } }, {}, { candidatesPerIteration: 12 }),
    ).rejects.toMatchObject({ errorCode: 'config.candidates_race_required', code: 3 });
  });
});

// ---------------------------------------------------------------------------
// 6. Decisão de produção sobre evidência real de blocos (F4/F5)
// ---------------------------------------------------------------------------

const BASE_CFG: TrainingConfig = {
  mode: 'training',
  theme: 'suporte',
  stages: 120,
  datagenModelId: 'a/datagen',
  judgeModelIds: ['a/judge'],
  contestantModelId: 'a/contestant',
  iterations: 3,
  holdoutRatio: 0,
  candidates: { perIteration: 8 },
  sampling: { looks: 'auto' },
  basePrompt: 'BASE',
  promptOptimization: true,
  techniqueIds: ['cot', 'constraints', 'format', 'persona', 'stepback', 'specificity', 'role', 'x'],
} as TrainingConfig;

const CONTROL_ID = 'carry';
const CANDIDATE_IDS = ['v0', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'];

function makeContestants(): Contestant[] {
  return [
    { id: CONTROL_ID, label: 'Controle', modelId: 'a/contestant', systemPrompt: 'BASE' },
    ...CANDIDATE_IDS.map((id) => ({ id, label: id, modelId: 'a/contestant', systemPrompt: `PROMPT-${id}` })),
  ];
}

const STAGE_SPEC = (i: number): StageSpec => ({
  question: `pergunta-${i}`,
  productContext: 'contexto do produto',
  maxTokens: 100,
  reference: `gabarito-${i}`,
});

function makeStages(
  n: number,
  verdictOf: (scenario: number, contestantId: string) => Verdict | undefined,
): BlockStageLike[] {
  return Array.from({ length: n }, (_, i) => {
    const verdictByContestant: Record<string, Verdict> = {};
    const explanationByContestant: Record<string, string> = {};
    for (const id of [CONTROL_ID, ...CANDIDATE_IDS]) {
      const v = verdictOf(i, id);
      if (v) verdictByContestant[id] = v;
      explanationByContestant[id] = `explicacao-${id}-${i}`;
    }
    const hasVerdict = Object.keys(verdictByContestant).length > 0;
    return {
      index: i,
      spec: STAGE_SPEC(i),
      responses: [],
      security: undefined,
      ...(hasVerdict
        ? {
            judge: { verdictByContestant, explanationByContestant, judgeModelId: 'a/judge' },
            referenceJudge: { verdictByContestant, explanationByContestant, judgeModelId: 'a/judge' },
          }
        : {}),
    } as unknown as BlockStageLike;
  });
}

const PLAN_INPUT = {
  iteration: 1,
  iterations: 3,
  stageCount: BASE_CFG.stages,
  candidateIds: [CONTROL_ID, ...CANDIDATE_IDS],
  controlId: CONTROL_ID,
  config: BASE_CFG,
};

/** Evidência de bloco (fase `block`) com as notas das etapas já reveladas. */
function blockEvidence(
  stages: BlockStageLike[],
  plan: { blocks: number[][] },
  blockIndex: number,
  eliminated: string[] = [],
  decisions: SelectionDecision[] = [],
) {
  const contestants = makeContestants();
  const planObj = plan as { blocks: number[][] };
  const ev = buildBlockEvidence({
    blockIndex,
    blocksTotal: planObj.blocks.length,
    blockStages: planObj.blocks[blockIndex] ?? [],
    stages,
    contestantIds: contestants.map((c) => c.id),
    eliminatedContestantIds: eliminated,
    spentUsd: 0,
  });
  return selectionEvidenceFromBlock(ev, {
    iteration: 1,
    controlId: CONTROL_ID,
    config: BASE_CFG,
    minGain: 1,
    contractsActive: false,
    contestants,
    plan: plan as never,
    decisions,
  });
}

describe('E3 — `decideRace` em fluxo de blocos (max-T → Bonferroni → promoção)', () => {
  it('elimina os que não podem vencer na 1ª parada, testa sob Bonferroni e promove o bom', () => {
    const plan = planRace(PLAN_INPUT);
    expect(plan.blocks.map((b) => b.length)).toEqual([30, 30, 60]);
    const stages = makeStages(BASE_CFG.stages, (i, id) => {
      if (i >= 30) return undefined; // só o 1º bloco foi revelado
      if (id === 'v0') return 'resolve';
      if (id === CONTROL_ID) return 'parcial';
      return 'parcial';
    });
    const ev = blockEvidence(stages, plan, 0);
    const dec = decideRace(ev);
    expect(dec.action).toBe('promote');
    expect(dec.candidateId).toBe('v0');
    expect(dec.bestId).toBe('v0');
    expect(dec.drop).toEqual(CANDIDATE_IDS.slice(1));
    expect(dec.reason).toBe('promoted');
    expect(dec.meta?.gainFromReeval).toBe(true);
    const look = dec.meta?.look as {
      look: number;
      outcome: string;
      tested: boolean;
      race: {
        method: string;
        kOriginal: number;
        dropped: string[];
        activeCount: number;
        alphaTested: number;
        gainSource: string;
      };
    };
    expect(look.look).toBe(0);
    expect(look.outcome).toBe('promote');
    expect(look.tested).toBe(true);
    expect(look.race.method).toBe('bonferroni');
    expect(look.race.kOriginal).toBe(8);
    expect(look.race.dropped).toEqual(CANDIDATE_IDS.slice(1));
    expect(look.race.activeCount).toBe(1);
    expect(look.race.gainSource).toBe('reeval');
    // α do teste = α_0 (Boole, t=1/4) · 1 / 8 — não é o α_k cheio.
    expect(look.race.alphaTested).toBeLessThan(0.001);
    expect(look.race.alphaTested).toBeGreaterThan(0);
  });

  it('sem eliminação usa max-T (não Bonferroni) e segue (não promove com ganho zero)', () => {
    const plan = planRace(PLAN_INPUT);
    // Todos os candidatos com o MESMO ganho moderado (+8,33pp: 5 resolve em 30):
    // ninguém atinge o limite do líder (limites idênticos) e o max-T não rejeita.
    const stages = makeStages(BASE_CFG.stages, (i, id) => {
      if (i >= 30) return undefined;
      if (id === CONTROL_ID) return 'parcial';
      return i < 5 ? 'resolve' : 'parcial';
    });
    const dec = decideRace(blockEvidence(stages, plan, 0));
    expect(dec.action).toBe('continue');
    expect(dec.drop).toBeUndefined();
    expect(dec.bestId).toBeDefined();
    const look = dec.meta?.look as { race: { method: string; kOriginal: number; dropped: string[]; activeCount: number; alphaTested: number } };
    expect(look.race.method).toBe('max-t');
    expect(look.race.kOriginal).toBe(8);
    expect(look.race.dropped).toEqual([]);
    expect(look.race.activeCount).toBe(8);
    expect(look.race.alphaTested).toBeGreaterThan(0.0004);
  });

  it('futilidade encerra `no-gain` sem testar e sem gastar α', () => {
    const plan = planRace(PLAN_INPUT);
    const stages = makeStages(BASE_CFG.stages, (i) => {
      if (i >= 30) return undefined;
      return 'parcial';
    });
    const ev = { ...blockEvidence(stages, plan, 0), minGain: 40 };
    const dec = decideRace(ev);
    expect(dec.action).toBe('stop');
    expect(dec.reason).toBe('no-gain');
    expect(dec.meta?.futility).toBe(true);
    const look = dec.meta?.look as { tested: boolean; futility: boolean; outcome: string; alphaSpent: number; race: { method: string; dropped: string[] } };
    expect(look.tested).toBe(false);
    expect(look.futility).toBe(true);
    expect(look.outcome).toBe('no-gain');
    expect(look.alphaSpent).toBe(0);
    expect(look.race.method).toBe('none');
    expect(look.race.dropped).toEqual([]);
  });

  it('na fase final: reaproveita decisão terminal anterior sem duplicar o look', () => {
    const plan = planRace(PLAN_INPUT);
    const stages = makeStages(BASE_CFG.stages, (i, id) => {
      if (id === 'v0') return 'resolve';
      return 'parcial';
    });
    // Bloco 0 (só os 30 primeiros cenários revelados) promoveu v0; a fase
    // final deve devolver a MESMA decisão sem novo look.
    const blockStages = makeStages(BASE_CFG.stages, (i, id) => {
      if (i >= 30) return undefined;
      if (id === 'v0') return 'resolve';
      return 'parcial';
    });
    const dec0 = decideRace(blockEvidence(blockStages, plan, 0));
    expect(dec0.action).toBe('promote');
    const final = selectionEvidenceFinal(
      { stages, contestants: makeContestants() },
      {
        iteration: 1,
        controlId: CONTROL_ID,
        config: BASE_CFG,
        minGain: 1,
        contractsActive: false,
        contestants: makeContestants(),
        plan,
        decisions: [dec0],
        spentUsd: 0,
      },
    );
    const reused = decideRace(final);
    expect(reused.action).toBe('promote');
    expect(reused.candidateId).toBe('v0');
    expect(reused.meta?.look).toBeUndefined();
    expect(reused.meta?.race).toEqual(dec0.meta?.race);
    expect(reused.meta?.gainFromReeval).toBe(true);
  });

  it('na fase final (última parada) com eliminados anteriores: Bonferroni com o K ORIGINAL', () => {
    const plan = planRace(PLAN_INPUT);
    const stages = makeStages(BASE_CFG.stages, (i, id) => {
      if (id === 'v0') return 'resolve';
      if (id === CONTROL_ID) return 'parcial';
      return 'parcial';
    });
    // Bloco 0 não promoveu (todos com o mesmo ganho moderado, sem eliminação);
    // a final decide a 3ª parada já com 7 eliminados de uma parada anterior.
    const blockStages = makeStages(BASE_CFG.stages, (i, id) => {
      if (i >= 30) return undefined;
      if (id === CONTROL_ID) return 'parcial';
      return i < 5 ? 'resolve' : 'parcial';
    });
    const dec0 = decideRace(blockEvidence(blockStages, plan, 0));
    expect(dec0.action).toBe('continue');
    const final = selectionEvidenceFinal(
      { stages, contestants: makeContestants() },
      {
        iteration: 1,
        controlId: CONTROL_ID,
        config: BASE_CFG,
        minGain: 1,
        contractsActive: false,
        contestants: makeContestants(),
        plan,
        decisions: [dec0],
        spentUsd: 0,
        eliminatedContestantIds: CANDIDATE_IDS.slice(1),
      },
    );
    const dec = decideRace(final);
    expect(dec.action).toBe('promote');
    expect(dec.candidateId).toBe('v0');
    const look = dec.meta?.look as {
      look: number;
      race: { method: string; kOriginal: number; eliminatedBefore: string[]; dropped: string[]; activeCount: number; alphaTested: number };
    };
    expect(look.look).toBe(2);
    expect(look.race.method).toBe('bonferroni');
    expect(look.race.kOriginal).toBe(8);
    expect(look.race.eliminatedBefore).toEqual(CANDIDATE_IDS.slice(1));
    expect(look.race.activeCount).toBe(1);
    expect(look.race.alphaTested).toBeLessThan(0.005);
    // Sobrevivente único com α_k/8: pRaw 2^-120 passa com folga.
    expect(look.race.dropped).toEqual([]);
  });

  it('K=6 não seleciona a corrida: `selectsRace` falso e o registro devolve sequential/fixed-n', () => {
    expect(selectsRace({ candidates: { perIteration: 6 }, sampling: { looks: 'auto' } })).toBe(false);
    expect(selectsRace({ candidates: { perIteration: 6 }, sampling: { looks: 'off' } })).toBe(false);
  });
});
