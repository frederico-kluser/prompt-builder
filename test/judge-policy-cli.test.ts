// J7 — CLI: `judge bench fit` e a costura de disco da política.
//
// Cobre:
//   - `judge bench fit` lendo `thresholds.json` da campanha (com `points`) e
//     as saídas de `judge bench run --split calib --out` (sem thresholds);
//   - geração de `judge-bench-policy@1` (`-o policy.json`) com auto/hitl,
//     cobertura, precisão, limite de Clopper-Pearson e proveniência;
//   - recusa com < 20 pontos (exit 3, `judge_policy.min_points`) e par ausente;
//   - `--aggregation`/`--min-main-confidence` (júri);
//   - `{ path }` da política: leitura pelo CLI (`resolveJudgePolicyRefsInConfig`)
//     e `--judge-policy` (default/calibrated/arquivo).
// Zero rede, zero gasto: o ajuste só lê arquivos.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cmdJudge } from '../src/cli/commands/judge.js';
import { cmdConfig } from '../src/cli/commands/misc.js';
import { EXIT, isCliError, resetOutputState } from '../src/cli/output.js';
import { resolveJudgePolicyFlag, resolveJudgePolicyRefsInConfig } from '../src/cli/judgePolicyIo.js';
import { buildFromFlags } from '../src/cli/commands/run.js';
import { runConfigToArenaConfig } from '../src/runArtifact.js';
import { parseArenaConfig } from '../src/configFile.js';
import { hashJudgeSpec, BUILTIN_JUDGE_SPEC, JUDGE_POLICY_FORMAT } from '../src/engine/judgeSpec/index.js';
import { judgeSpecIdentity } from '../src/engine/judgeBench/index.js';
import { pendingFeatureIssues } from '../src/engine/featureGate.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import type { RunConfig } from '../src/types.js';

const LIQUID = 'liquid/d1.3-ultra';
const BENCH_HASH = `sha256:${'b'.repeat(64)}`;
const SPEC_HASH = hashJudgeSpec(BUILTIN_JUDGE_SPEC);
const IDENTITY = judgeSpecIdentity({ decisionModelId: LIQUID, spec: 'builtin@1' });

interface CmdResult {
  code: number;
  data?: Record<string, unknown>;
  error?: { code: number; errorCode: string; message: string; details?: unknown; hint?: string };
  stdout: string;
  stderr: string;
}

let stdout: string[] = [];
let stderr: string[] = [];
let raiz = '';
let dataDirAnterior = '';

beforeEach(() => {
  raiz = mkdtempSync(path.join(tmpdir(), 'pb-j7-policy-'));
  dataDirAnterior = getDataDir();
  setDataDir(raiz);
  stdout = [];
  stderr = [];
  resetOutputState();
  vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
    stdout.push(String(c));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => {
    stderr.push(String(c));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetOutputState();
  setDataDir(dataDirAnterior);
  rmSync(raiz, { recursive: true, force: true });
});

function resultOf(text: string): Record<string, unknown> | undefined {
  const linha = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .pop();
  if (!linha) return undefined;
  try {
    return JSON.parse(linha) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function judge(args: string[]): Promise<CmdResult> {
  stdout = [];
  stderr = [];
  resetOutputState();
  try {
    const code = await cmdJudge(args);
    return { code, stdout: stdout.join(''), stderr: stderr.join(''), data: resultOf(stdout.join(''))?.data as Record<string, unknown> | undefined };
  } catch (err) {
    if (isCliError(err)) {
      return {
        code: err.code,
        error: { code: err.code, errorCode: err.errorCode, message: err.message, details: err.details, hint: err.hint },
        stdout: stdout.join(''),
        stderr: stderr.join(''),
      };
    }
    throw err;
  }
}

/** Os 500 pontos do cenário 1 (auto ≈ 0,8; precisão ~0,97). */
function cenario1Points(): { signal: number; correct: boolean }[] {
  const pts: { signal: number; correct: boolean }[] = [];
  for (let i = 0; i < 465; i += 1) {
    pts.push({ signal: Math.round((0.8 + (i % 20) * 0.01) * 100) / 100, correct: i % 33 !== 0 });
  }
  for (let i = 0; i < 35; i += 1) {
    pts.push({ signal: Math.round((0.4 + (i % 15) * 0.01) * 100) / 100, correct: false });
  }
  return pts;
}

function thresholdsFixture(points: { signal: number; correct: boolean }[], extra: Record<string, unknown> = {}) {
  return {
    format: 'judge-bench-thresholds@1',
    generatedAt: '2026-12-14T12:00:00.000Z',
    targetPrecision: 0.95,
    delta: 0.1,
    method: 'empirical-fitThresholds',
    note: 'fixture',
    planHash: `sha256:${'p'.repeat(64)}`,
    datasetHash: BENCH_HASH,
    rows: [
      {
        model: LIQUID,
        specId: 'builtin@1',
        specHash: IDENTITY.specHash,
        status: 'measured',
        n: points.length,
        missing: 0,
        targetPrecision: 0.95,
        delta: 0.1,
        auto: 0.8,
        autoDisabled: false,
        hitl: 0.5,
        coverage: 0.93,
        precision: 0.9677,
        precisionCi95: [0.94, 0.98],
        nAuto: 465,
        points: points.map((p, i) => ({ caseId: `c${i}`, signal: p.signal, correct: p.correct })),
        method: 'empirical-fitThresholds',
        note: 'fixture',
        ...extra,
      },
    ],
  };
}

describe('J7 — judge bench fit (thresholds da campanha)', () => {
  it('lê thresholds.json, ajusta com Clopper-Pearson e grava judge-bench-policy@1', async () => {
    const benchDir = path.join(raiz, 'bench');
    const outFile = path.join(raiz, 'policy.json');
    const points = cenario1Points();
    const { mkdirSync } = await import('node:fs');
    mkdirSync(benchDir, { recursive: true });
    writeFileSync(path.join(benchDir, 'thresholds.json'), JSON.stringify(thresholdsFixture(points)));

    const r = await judge([
      'bench',
      'fit',
      '--bench',
      benchDir,
      '--model',
      LIQUID,
      '--spec',
      'builtin@1',
      '--target',
      '0.95',
      '--delta',
      '0.1',
      '-o',
      outFile,
      '--json',
    ]);
    expect(r.code, r.stderr).toBe(EXIT.OK);
    expect(existsSync(outFile)).toBe(true);
    const policy = JSON.parse(readFileSync(outFile, 'utf-8')) as Record<string, unknown>;
    expect(policy).toMatchObject({
      format: JUDGE_POLICY_FORMAT,
      version: 1,
      model: LIQUID,
      specId: 'builtin@1',
      specHash: SPEC_HASH,
      aggregation: 'single',
      auto: 0.8,
      hitl: 0.5,
      targetPrecision: 0.95,
      delta: 0.1,
      n: 500,
      coverage: 0.93,
      precision: 0.9677,
      upperErrorLimit: 0.0455,
      benchHash: BENCH_HASH,
      benchSpecHash: IDENTITY.specHash,
    });
    expect(typeof policy.fittedAt).toBe('string');
    expect(Number.isNaN(Date.parse(String(policy.fittedAt)))).toBe(false);
    const data = r.data as { policy?: Record<string, unknown>; input?: Record<string, unknown> };
    expect(data.policy?.auto).toBe(0.8);
    expect(data.input?.source).toMatchObject({ kind: 'thresholds' });
    // Sem `--json` o texto também lista auto/cobertura/limite (aqui só o stderr).
  });

  it('aceita report.json da campanha (report.thresholds.rows com points)', async () => {
    const benchDir = path.join(raiz, 'campanha');
    const outFile = path.join(raiz, 'policy-campanha.json');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(benchDir, { recursive: true });
    const points = cenario1Points();
    writeFileSync(
      path.join(benchDir, 'report.json'),
      JSON.stringify({
        format: 'judge-bench-campaign-report@1',
        bench: { datasetHash: BENCH_HASH },
        thresholds: {
          format: 'judge-bench-thresholds@1',
          targetPrecision: 0.95,
          delta: 0.1,
          rows: thresholdsFixture(points).rows,
        },
      }),
    );
    const r = await judge([
      'bench',
      'fit',
      '--bench',
      benchDir,
      '--model',
      LIQUID,
      '--spec',
      'builtin@1',
      '-o',
      outFile,
      '--json',
    ]);
    expect(r.code, r.stderr).toBe(EXIT.OK);
    const policy = JSON.parse(readFileSync(outFile, 'utf-8')) as Record<string, unknown>;
    expect(policy.auto).toBe(0.8);
    expect(policy.benchHash).toBe(BENCH_HASH);
    expect((r.data as { input?: { source?: { kind?: string } } }).input?.source?.kind).toBe('campaign-report');
  });

  it('modo texto: imprime auto/cobertura/limite + caminho; sem -o, imprime o JSON da política', async () => {
    const benchDir = path.join(raiz, 'bench-texto');
    const outFile = path.join(raiz, 'policy-texto.json');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(benchDir, { recursive: true });
    writeFileSync(path.join(benchDir, 'thresholds.json'), JSON.stringify(thresholdsFixture(cenario1Points())));
    const comOut = await judge([
      'bench',
      'fit',
      '--bench',
      benchDir,
      '--model',
      LIQUID,
      '--spec',
      'builtin@1',
      '-o',
      outFile,
    ]);
    expect(comOut.code, comOut.stderr).toBe(EXIT.OK);
    expect(comOut.stdout).toMatch(/política do juiz\s+modelo liquid\/d1\.3-ultra/);
    expect(comOut.stdout).toMatch(/auto 0\.8 \/ hitl 0\.5/);
    expect(comOut.stdout).toMatch(/cobertura 93\.0% \(465\/500\)/);
    expect(comOut.stdout).toMatch(/limite superior do erro 0\.0455/);
    expect(comOut.stdout).toMatch(/política gravada em/);

    const semOut = await judge(['bench', 'fit', '--bench', benchDir, '--model', LIQUID, '--spec', 'builtin@1']);
    expect(semOut.code, semOut.stderr).toBe(EXIT.OK);
    expect(semOut.stdout).toMatch(/"format": "judge-bench-policy@1"/);
    expect(semOut.stdout).toMatch(/"auto": 0\.8/);
  });
});

describe('J7 — judge bench fit (saídas de judge bench run --split calib)', () => {
  it('sem thresholds.json: pontos extraídos de cases[] do relatório do split calib', async () => {
    const benchDir = path.join(raiz, 'bench-run');
    const outFile = path.join(raiz, 'policy-run.json');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(benchDir, { recursive: true });
    const points = cenario1Points();
    writeFileSync(path.join(benchDir, 'manifest.json'), JSON.stringify({ hashes: { datasetHash: BENCH_HASH } }));
    writeFileSync(
      path.join(benchDir, 'calib.json'),
      JSON.stringify({
        format: 'judge-bench-run@1',
        benchDir,
        split: 'calib',
        model: LIQUID,
        spec: IDENTITY,
        startedAt: '2026-12-14T11:00:00.000Z',
        finishedAt: '2026-12-14T11:05:00.000Z',
        cases: points.map((p, i) => ({
          caseId: `c${i}`,
          // O ponto vale `declared === gold` (o mesmo critério da J5): o ouro é
          // sempre `resolve`; o declarado erra quando `correct: false`.
          gold: 'resolve',
          declared: p.correct ? 'resolve' : 'nao',
          confidence: p.signal,
        })),
      }),
    );
    const r = await judge([
      'bench',
      'fit',
      '--bench',
      benchDir,
      '--model',
      LIQUID,
      '--spec',
      'builtin@1',
      '-o',
      outFile,
      '--json',
    ]);
    expect(r.code, r.stderr).toBe(EXIT.OK);
    const policy = JSON.parse(readFileSync(outFile, 'utf-8')) as Record<string, unknown>;
    expect(policy).toMatchObject({
      format: JUDGE_POLICY_FORMAT,
      auto: 0.8,
      coverage: 0.93,
      precision: 0.9677,
      n: 500,
      benchHash: BENCH_HASH,
    });
    expect((r.data as { input?: { source?: { kind?: string } } }).input?.source?.kind).toBe('bench-run');
  });

  it('relatório de holdout NÃO entra no ajuste (sem pontos do calib → recusa)', async () => {
    const benchDir = path.join(raiz, 'bench-holdout');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(benchDir, { recursive: true });
    writeFileSync(
      path.join(benchDir, 'holdout.json'),
      JSON.stringify({
        format: 'judge-bench-run@1',
        split: 'holdout',
        model: LIQUID,
        spec: IDENTITY,
        cases: [{ gold: 'resolve', declared: 'resolve', confidence: 0.95 }],
      }),
    );
    const r = await judge(['bench', 'fit', '--bench', benchDir, '--model', LIQUID, '--spec', 'builtin@1', '--json']);
    expect(r.code).toBe(EXIT.CONFIG);
    expect(r.error?.errorCode).toBe('judge_policy.no_data');
    expect(r.error?.hint).toMatch(/--split calib|holdout/);
  });
});

describe('J7 — judge bench fit: recusas e opções de júri', () => {
  it('< 20 pontos válidos → exit 3 judge_policy.min_points, sem gravar arquivo', async () => {
    const benchDir = path.join(raiz, 'bench-poucos');
    const outFile = path.join(raiz, 'policy-nao.json');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(benchDir, { recursive: true });
    const pts = cenario1Points().slice(0, 12);
    writeFileSync(path.join(benchDir, 'thresholds.json'), JSON.stringify(thresholdsFixture(pts)));
    const r = await judge([
      'bench',
      'fit',
      '--bench',
      benchDir,
      '--model',
      LIQUID,
      '--spec',
      'builtin@1',
      '-o',
      outFile,
      '--json',
    ]);
    expect(r.code).toBe(EXIT.CONFIG);
    expect(r.error?.errorCode).toBe('judge_policy.min_points');
    expect(r.error?.message).toMatch(/mínimo de 20/);
    expect(r.error?.details).toMatchObject({ n: 12, minPoints: 20 });
    expect(existsSync(outFile)).toBe(false);
  });

  it('par ausente no thresholds → exit 3 judge_policy.no_data com os pares disponíveis', async () => {
    const benchDir = path.join(raiz, 'bench-sem-par');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(benchDir, { recursive: true });
    writeFileSync(path.join(benchDir, 'thresholds.json'), JSON.stringify(thresholdsFixture(cenario1Points())));
    const r = await judge([
      'bench',
      'fit',
      '--bench',
      benchDir,
      '--model',
      'baseten/bison-1',
      '--spec',
      'builtin@1',
      '--json',
    ]);
    expect(r.code).toBe(EXIT.CONFIG);
    expect(r.error?.errorCode).toBe('judge_policy.no_data');
    expect(r.error?.details).toMatchObject({ model: 'baseten/bison-1' });
  });

  it('linha de thresholds de outra definição (specHash diferente) é recusada', async () => {
    const benchDir = path.join(raiz, 'bench-outra-spec');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(benchDir, { recursive: true });
    const fixture = thresholdsFixture(cenario1Points(), { specHash: `sha256:${'f'.repeat(64)}` });
    writeFileSync(path.join(benchDir, 'thresholds.json'), JSON.stringify(fixture));
    const r = await judge(['bench', 'fit', '--bench', benchDir, '--model', LIQUID, '--spec', 'builtin@1', '--json']);
    expect(r.code).toBe(EXIT.CONFIG);
    expect(r.error?.errorCode).toBe('judge_policy.spec_mismatch');
  });

  it('--aggregation unanimous --min-main-confidence 0.8 grava a política do júri; single com mínimo = exit 2', async () => {
    const benchDir = path.join(raiz, 'bench-juri');
    const outFile = path.join(raiz, 'policy-juri.json');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(benchDir, { recursive: true });
    writeFileSync(path.join(benchDir, 'thresholds.json'), JSON.stringify(thresholdsFixture(cenario1Points())));
    const ok = await judge([
      'bench',
      'fit',
      '--bench',
      benchDir,
      '--model',
      LIQUID,
      '--spec',
      'builtin@1',
      '--aggregation',
      'unanimous',
      '--min-main-confidence',
      '0.8',
      '-o',
      outFile,
      '--json',
    ]);
    expect(ok.code, ok.stderr).toBe(EXIT.OK);
    const policy = JSON.parse(readFileSync(outFile, 'utf-8')) as Record<string, unknown>;
    expect(policy).toMatchObject({ aggregation: 'unanimous', minMainConfidence: 0.8, auto: 0.8 });

    const bad = await judge([
      'bench',
      'fit',
      '--bench',
      benchDir,
      '--model',
      LIQUID,
      '--spec',
      'builtin@1',
      '--min-main-confidence',
      '0.8',
      '--json',
    ]);
    expect(bad.code).toBe(EXIT.USAGE);
    expect(bad.error?.errorCode).toBe('usage.invalid_flag_value');
  });
});

describe('J7 — costura de disco: { path } e --judge-policy', () => {
  it('resolveJudgePolicyRefsInConfig troca { path } pelo objeto inline (arena-config)', async () => {
    const { mkdirSync } = await import('node:fs');
    const dir = path.join(raiz, 'cfg');
    mkdirSync(dir, { recursive: true });
    const policy = {
      format: JUDGE_POLICY_FORMAT,
      version: 1,
      model: LIQUID,
      specId: 'builtin@1',
      specHash: SPEC_HASH,
      aggregation: 'single',
      auto: 0.8,
      hitl: 0.5,
      targetPrecision: 0.95,
      delta: 0.1,
      n: 200,
      coverage: 0.6,
      precision: 0.97,
      upperErrorLimit: 0.04,
      benchHash: BENCH_HASH,
      fittedAt: '2026-12-14T12:00:00.000Z',
    };
    writeFileSync(path.join(dir, 'policy.json'), JSON.stringify(policy));
    const arena = {
      format: 'arena-config@1',
      mode: 'compare',
      theme: 'suporte',
      stages: 1,
      scenarios: [{ question: 'Q?', productContext: 'ctx', reference: 'r', expected: 'ok', labelSet: ['ok', 'falha'] }],
      models: { datagen: 'fake/gen', judges: ['fake/judge'], competitors: ['fake/a', 'fake/b'] },
      judging: { decision: { model: LIQUID, policy: { path: 'policy.json' } } },
    };
    const resolved = (await resolveJudgePolicyRefsInConfig(arena, { baseDir: dir })) as Record<string, unknown>;
    const decisao = (resolved.judging as { decision: { policy: Record<string, unknown> } }).decision;
    expect(decisao.policy).toEqual(policy);
    const parsed = parseArenaConfig(resolved);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.config.judging?.decision?.policy).toEqual(policy);
    }
  });

  it('`judging.decision.policy` está liberado do gate F2 e `config validate` resolve `{ path }`', async () => {
    expect(pendingFeatureIssues({ format: 'arena-config@1', judging: { decision: { policy: 'calibrated' } } })).toEqual([]);
    expect(pendingFeatureIssues({ decisionJudge: { policy: 'calibrated' } })).toEqual([]);
    expect(
      pendingFeatureIssues({
        format: 'arena-config@1',
        judging: { decision: { policy: { path: 'policy.json' } } },
      }),
    ).toEqual([]);

    const { mkdirSync } = await import('node:fs');
    const dir = path.join(raiz, 'cfg-validate');
    mkdirSync(dir, { recursive: true });
    const policy = {
      format: JUDGE_POLICY_FORMAT,
      version: 1,
      model: LIQUID,
      specId: 'builtin@1',
      specHash: SPEC_HASH,
      aggregation: 'single',
      auto: 0.8,
      hitl: 0.5,
      targetPrecision: 0.95,
      delta: 0.1,
      n: 200,
      coverage: 0.6,
      precision: 0.97,
      upperErrorLimit: 0.04,
      benchHash: BENCH_HASH,
      fittedAt: '2026-12-14T12:00:00.000Z',
    };
    writeFileSync(path.join(dir, 'policy.json'), JSON.stringify(policy));
    const arena = {
      format: 'arena-config@1',
      mode: 'compare',
      theme: 'suporte',
      stages: 1,
      scenarios: [{ question: 'Q?', productContext: 'ctx', reference: 'r', expected: 'ok', labelSet: ['ok', 'falha'] }],
      models: { datagen: 'fake/gen', judges: ['fake/judge'], competitors: ['fake/a', 'fake/b'] },
      judging: { decision: { model: LIQUID, policy: { path: 'policy.json' } } },
    };
    const arenaFile = path.join(dir, 'arena.json');
    writeFileSync(arenaFile, JSON.stringify(arena));
    stdout = [];
    resetOutputState();
    const code = await cmdConfig(['validate', arenaFile, '--json']);
    expect(code).toBe(EXIT.OK);
    const payload = resultOf(stdout.join('')) as { data?: { config?: { decisionJudge?: { policy?: unknown } } } } | undefined;
    expect(payload?.data?.config?.decisionJudge?.policy).toEqual(policy);
  });

  it('--judge-policy: default/calibrated passam como nome; arquivo vira objeto validado; inválido = exit 3', async () => {
    expect(await resolveJudgePolicyFlag('default')).toBe('default');
    expect(await resolveJudgePolicyFlag('calibrated')).toBe('calibrated');
    const file = path.join(raiz, 'policy.json');
    const policy = {
      format: JUDGE_POLICY_FORMAT,
      version: 1,
      model: LIQUID,
      specId: 'builtin@1',
      specHash: SPEC_HASH,
      aggregation: 'single',
      auto: 0.8,
      hitl: 0.5,
      targetPrecision: 0.95,
      delta: 0.1,
      n: 200,
      coverage: 0.6,
      precision: 0.97,
      upperErrorLimit: 0.04,
      benchHash: BENCH_HASH,
      fittedAt: '2026-12-14T12:00:00.000Z',
    };
    writeFileSync(file, JSON.stringify(policy));
    expect(await resolveJudgePolicyFlag(file)).toEqual(policy);

    const badFile = path.join(raiz, 'bad-policy.json');
    writeFileSync(badFile, JSON.stringify({ ...policy, auto: 0.9, hitl: 0.9, precision: 0.9, upperErrorLimit: 0.5 }));
    await expect(resolveJudgePolicyFlag(badFile)).rejects.toMatchObject({ errorCode: 'judge_policy.invalid' });
    await expect(resolveJudgePolicyFlag(path.join(raiz, 'nao-existe.json'))).rejects.toMatchObject({
      errorCode: 'judge_policy.not_found',
    });
  });

  it('--judge-policy no buildFromFlags e no round-trip arena (runs reproduce/config export)', async () => {
    const file = path.join(raiz, 'policy-flag.json');
    const policy = {
      format: JUDGE_POLICY_FORMAT,
      version: 1,
      model: LIQUID,
      specId: 'builtin@1',
      specHash: SPEC_HASH,
      aggregation: 'single',
      auto: 0.8,
      hitl: 0.5,
      targetPrecision: 0.95,
      delta: 0.1,
      n: 200,
      coverage: 0.6,
      precision: 0.97,
      upperErrorLimit: 0.04,
      benchHash: BENCH_HASH,
      fittedAt: '2026-12-14T12:00:00.000Z',
    };
    writeFileSync(file, JSON.stringify(policy));
    const cfg = await buildFromFlags('compare', {
      theme: 'suporte',
      judge: ['google/gemini-3.8-flash'],
      models: 'deepseek/deepseek-v4.1-flash,z-ai/glm-5.3-flash',
      'judge-policy': file,
    });
    expect(cfg.decisionJudge?.policy).toEqual(policy);
    const calib = await buildFromFlags('compare', {
      theme: 'suporte',
      judge: ['google/gemini-3.8-flash'],
      models: 'deepseek/deepseek-v4.1-flash,z-ai/glm-5.3-flash',
      'judge-policy': 'calibrated',
    });
    expect(calib.decisionJudge?.policy).toBe('calibrated');
    // Vista arena (runs reproduce/config export) preserva a política resolvida.
    const arena = runConfigToArenaConfig({ ...cfg, decisionJudge: { ...cfg.decisionJudge, policy } } as RunConfig);
    expect(arena.judging?.decision?.policy).toEqual(policy);
  });
});
