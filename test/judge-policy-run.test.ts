// J7 — INTEGRAÇÃO NA RUN: cenário 5 (sombra mede precisão auto 0,90 com alvo
// 0,95 → aviso de deriva gravado no record) + cobertura auto observada +
// `runs show` + record inalterado sem política.
//
// Gateway falso (`fakeOpenRouter`), sem rede e sem gasto real:
//   - 20 cenários com `expected` (ground-truth no julgamento real; sombra
//     `judge-only` com o júri de decisão) × 4 competidores = 80 células de
//     sombra; o juiz falso erra 2 cenários (8 células) com confiança 0,95 →
//     banda auto com precisão 0,90 abaixo do alvo 0,95;
//   - 1 cenário sem `expected`: o julgamento REAL usa o juiz de decisão
//     (confiança 0,95 → banda auto), registrando a cobertura observada 4/4;
//   - com política, `judgeDiagnostics.policy` + `judgeAudit.policy` (drift=true
//     e aviso); sem política, o record é o de antes (nenhum campo novo).

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway, setDefaultGateway, type FetchLike } from '../src/openrouter.js';
import { runToCompletion as runNode } from '../src/orchestrator.js';
import { getDataDir, saveRun, setDataDir } from '../src/storage.js';
import { resetJudgeContractMemory } from '../src/engine/judgeCalibration.js';
import { normalizeRunRecord } from '../src/normalize.js';
import { BUILTIN_JUDGE_SPEC, hashJudgeSpec, JUDGE_POLICY_FORMAT, type JudgePolicy } from '../src/engine/judgeSpec/index.js';
import { cmdRuns } from '../src/cli/commands/misc.js';
import { resetOutputState } from '../src/cli/output.js';
import { catalogItem, fakeOpenRouter, noSleep, type FakeChatReply, type FakeDecisionReply, type FakeRequest } from './fakeOpenRouter.js';
import { answerFor } from './fakeDecisions.js';
import type { DecisionJudgeConfig, RunConfig, RunRecord, StageSpec, Verdict } from '../src/types.js';

const KEY = 'sk-or-v1-fake-key-para-teste-j7-run-000000000000';
const LIQUID = 'liquid/d1.3-ultra';
const SPEC_HASH = hashJudgeSpec(BUILTIN_JUDGE_SPEC);
const BENCH_HASH = `sha256:${'b'.repeat(64)}`;

const CATALOGO = [
  catalogItem(LIQUID, 1e-6, 0),
  catalogItem('fake/a', 1e-6, 2e-6),
  catalogItem('fake/b', 1e-6, 2e-6),
  catalogItem('fake/c', 1e-6, 2e-6),
  catalogItem('fake/d', 1e-6, 2e-6),
  catalogItem('fake/judge', 3e-6, 1.5e-5),
  catalogItem('fake/ref', 1e-6, 2e-6),
];

let tmp = '';
let dirAnterior = '';
let silencio: Array<{ mockRestore(): void }> = [];
let stdout: string[] = [];

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'pb-j7-run-'));
  dirAnterior = getDataDir();
  setDataDir(tmp);
  silencio = [
    vi.spyOn(console, 'log').mockImplementation(() => undefined),
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});

afterAll(() => {
  silencio.forEach((s) => s.mockRestore());
  setDataDir(dirAnterior);
  rmSync(tmp, { recursive: true, force: true });
});

async function comGateway<T>(fake: ReturnType<typeof fakeOpenRouter>, fn: () => Promise<T>): Promise<T> {
  const anterior = setDefaultGateway(createGateway({ fetch: fake.fetch as FetchLike, sleep: noSleep }));
  try {
    return await fn();
  } finally {
    setDefaultGateway(anterior);
  }
}

const stage = (i: number, over: Partial<StageSpec> = {}): StageSpec => ({
  question: `CEN-${i} Qual time deve atender o ticket?`,
  productContext: 'Suporte de e-commerce; pagamentos e frontend.',
  maxTokens: 200,
  expected: 'ok',
  labelSet: ['ok', 'falha'],
  ...over,
});

const stageSemRotulo = (): StageSpec => ({
  question: 'CEN-20 Qual time deve atender o ticket?',
  productContext: 'Suporte de e-commerce; pagamentos e frontend.',
  maxTokens: 200,
});

/** Resposta de decisão tipada (veredito declarado + critérios). */
function decisao(verdict: Verdict, confidence = 0.95): (req: FakeRequest) => FakeDecisionReply {
  return (req) => {
    const answers: Record<string, unknown> = {};
    for (const [qid, raw] of Object.entries((req.questions ?? {}) as Record<string, unknown>)) {
      const q = raw as { type?: unknown; criteria?: unknown };
      answers[qid] = qid === 'verdict' ? answerFor(q, verdict, 0.9, confidence) : answerFor(q, true, 0.9, confidence);
    }
    return { answers };
  };
}

function cenarioDe(req: FakeRequest): number | undefined {
  const texto = String((req.state as { tarefa?: unknown } | undefined)?.tarefa ?? '');
  const m = /CEN-(\d+)/.exec(texto);
  return m ? Number(m[1]) : undefined;
}

/** O juiz falso erra 2 dos 20 cenários rotulados (0 e 1: 'parcial' em vez de 'resolve'). */
function juizFalso(req: FakeRequest): FakeDecisionReply {
  const i = cenarioDe(req);
  if (i === 20) return decisao('resolve', 0.95)(req);
  return decisao(i === 0 || i === 1 ? 'parcial' : 'resolve', 0.95)(req);
}

const chatFake = (): ((req: FakeRequest) => FakeChatReply) => (req) => {
  // Competidores respondem 'ok' (casa `expected: 'ok'` no ground-truth).
  if (req.model === 'fake/ref' || /MODELO DE REFERÊNCIA/.test(req.system)) return { text: 'ok' };
  return { text: 'ok' };
};

function policyFor(): JudgePolicy {
  return {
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
}

function configBase(decisionJudge: DecisionJudgeConfig): RunConfig {
  return {
    mode: 'compare',
    theme: 'suporte',
    stages: 21,
    customStages: [
      ...Array.from({ length: 20 }, (_, i) => stage(i)),
      stageSemRotulo(),
    ],
    competitorModelIds: ['fake/a', 'fake/b', 'fake/c', 'fake/d'],
    judgeModelIds: ['fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: false,
    duels: false,
    finalists: 0,
    timeoutMs: 5_000,
    decisionJudge,
  } as RunConfig;
}

async function correRun(decisionJudge: DecisionJudgeConfig): Promise<{ rec: RunRecord; fake: ReturnType<typeof fakeOpenRouter> }> {
  resetJudgeContractMemory();
  const fake = fakeOpenRouter({
    catalog: CATALOGO,
    chat: chatFake(),
    decisions: juizFalso,
  });
  const rec = await comGateway(fake, () => runNode(configBase(decisionJudge), KEY, {}));
  return { rec, fake };
}

describe('J7 cenário 5 — sombra mede precisão auto 0,90 com alvo 0,95 → deriva gravada', () => {
  it('com política: cobertura auto observada 4/4, precisão auto da sombra 72/80 = 0,90, drift=true + aviso', async () => {
    const { rec } = await correRun({ shadow: 'judge-only', shadowRate: 1, policy: policyFor() });

    // Cobertura auto OBSERVADA na run real (etapa sem rótulo julgada pelo juiz
    // de decisão: 4 células, todas auto).
    expect(rec.judgeDiagnostics?.policy).toMatchObject({
      source: 'policy',
      applied: true,
      model: LIQUID,
      specId: 'builtin@1',
      specHash: SPEC_HASH,
      aggregation: 'single',
      auto: 0.8,
      autoDisabled: false,
      hitl: 0.5,
      targetPrecision: 0.95,
      observed: { autoCells: 4, decisionCells: 4, autoCoverage: 1 },
    });
    expect(rec.judgeDiagnostics?.policy?.policyHash).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Sombra: 80 células (20 cenários × 4), 72 acertos, banda auto 0,90 < 0,95.
    expect(rec.judgeAudit?.n).toBe(80);
    expect(rec.judgeAudit?.agreement).toBe(0.9);
    expect(rec.judgeAudit?.precisionByBand.auto).toEqual({ n: 80, correct: 72, precision: 0.9 });
    expect(rec.judgeAudit?.policy).toMatchObject({
      source: 'policy',
      targetPrecision: 0.95,
      autoBand: 0.8,
      autoDisabled: false,
      drift: true,
    });
    expect(rec.judgeAudit?.policy?.autoPrecision).toEqual({ n: 80, correct: 72, precision: 0.9 });
    expect(rec.judgeAudit?.policy?.warning).toMatch(/deriva da política de bandas/);
    expect(rec.judgeAudit?.policy?.warning).toMatch(/90,0%/);
    expect(rec.judgeAudit?.policy?.warning).toMatch(/95,0%/);
    // O re-read (normalizeRunRecord) preserva a política e a deriva no record.
    const normalizado = normalizeRunRecord(JSON.parse(JSON.stringify(rec)) as RunRecord);
    expect(normalizado.judgeDiagnostics?.policy).toEqual(rec.judgeDiagnostics?.policy);
    expect(normalizado.judgeAudit?.policy).toEqual(rec.judgeAudit?.policy);
    // O aviso também entra no log (log do motor vai para o stderr).
  });

  it('sem política: nenhum campo novo no record (judgeDiagnostics.policy e judgeAudit.policy ausentes)', async () => {
    const { rec } = await correRun({ shadow: 'judge-only', shadowRate: 1 });
    expect(rec.judgeDiagnostics?.policy).toBeUndefined();
    expect(rec.judgeAudit?.policy).toBeUndefined();
    expect(rec.judgeAudit?.n).toBe(80);
    expect(rec.judgeAudit?.agreement).toBe(0.9);
  });

  it('runs show imprime a política, a cobertura observada e o aviso de deriva', async () => {
    const { rec } = await correRun({ shadow: 'judge-only', shadowRate: 1, policy: policyFor() });
    await saveRun(rec);
    const anteriorOut = process.stdout.write;
    stdout = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
      stdout.push(String(c));
      return true;
    });
    resetOutputState();
    try {
      const code = await cmdRuns(['show', rec.id, '--data-dir', tmp]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = anteriorOut;
    }
    const texto = stdout.join('');
    expect(texto).toMatch(/política de bandas \(policy\): auto 0\.8 \/ hitl 0\.5/);
    expect(texto).toMatch(/cobertura auto observada 100\.0% \(4\/4 célula\(s\)\)/);
    expect(texto).toMatch(/precisão auto na sombra 90\.0% \(72\/80\) · alvo 95\.0% · DERIVA/);
    expect(texto).toMatch(/deriva da política de bandas/);
  });
});
