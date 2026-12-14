// E1 — INTEGRAÇÃO: `rigor`/`--target-delta`, plano no `--dry-run`/`estimate`,
// biblioteca ancorada, teto diário, recusa sintética, record/`runs reproduce`
// e o desfecho de sessão sem promoção (com o treinador real e gateway falso).
//
// Sem rede/LLM real: `fakeOpenRouter` + `createGateway`, data-dir descartável.
// Os critérios de aceite da E1 (ROADMAP §7) cobertos aqui:
//   • `--rigor rigoroso --dry-run` em biblioteca de 400 itens: P(validar) para
//     +10 pp entre 75% e 90%;
//   • biblioteca de 120: usa 120, `shortfall` preenchido e "certifica ganhos de
//     N pp ou mais";
//   • `sampling.maxScenarios: 100` com rigoroso usa 100 e avisa;
//   • perfil confirmatório em cenário sintético: pré-voo recusa (exit 3);
//   • custo máximo acima do teto diário: aviso com valor e `limits set --daily`;
//   • record guarda plano; `runs reproduce` devolve config + plano;
//   • sessão sem promoção com P planejada 85% → `no-detectable-gain`; com 30%
//     → "sem poder para concluir" com o n que faltaria; exit 0 nos dois.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import { getDataDir, loadRun, setDataDir } from '../src/storage.js';
import { saveItems } from '../src/library.js';
import { cmdRun, exitFor } from '../src/cli/commands/run.js';
import { cmdConfig, cmdEstimate, cmdRuns } from '../src/cli/commands/misc.js';
import { EXIT, resetOutputState, toCliError } from '../src/cli/output.js';
import { buildReproduceArtifact } from '../src/runArtifact.js';
import { resolveRigor } from '../src/engine/rigor.js';
import { sessionOutcomeText } from '../src/engine/sessionDecision.js';
import { trainToCompletion } from '../src/trainer.js';
import { catalogItem, fakeOpenRouter, noSleep } from './fakeOpenRouter.js';
import {
  PLANTED_BASE_PROMPT,
  PLANTED_MODELS,
  PLANTED_TECHNIQUES,
  createPlantedLlm,
  plantedScenarios,
} from './plantedLlm.js';
import type { LibraryItem } from '../src/engine/libraryCore.js';
import type { RigorPlan, RunConfig, RunRecord, TrainingConfig } from '../src/types.js';

const KEY = 'sk-or-v1-fake-key-e1-00000000000000000000000';
const MODELS = ['fake/gen', 'fake/judge', 'fake/ref', 'fake/a', 'fake/opt'];
const CATALOG = MODELS.map((id) => catalogItem(id, 1e-6, 2e-6));

const tmpDirs: string[] = [];
const envSalvo: Record<string, string | undefined> = {};
let dataDirAnterior = '';
let gatewayAnterior: OpenRouterGateway | undefined;

function tmp(prefix: string): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function itensBiblioteca(n: number, prefix: string): LibraryItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${String(i).padStart(4, '0')}`,
    title: `Cenário ${i}`,
    tier: i % 2 === 0 ? 'mft' : 'edge',
    dimensionTags: [i % 2 === 0 ? 'a' : 'b'],
    question: `Pergunta ${i}: qual o procedimento correto?`,
    productContext: 'Contexto de teste com informação suficiente para responder com segurança.',
    maxTokens: 120,
    rubric: 'Responder de forma objetiva e verificável.',
    reference: 'Resposta de referência: siga o procedimento descrito no contexto e confirme os dados.',
    expected: 'ok',
    labelSet: ['ok', 'falha'],
    origin: 'manual',
    createdAt: '2026-01-01T00:00:00.000Z',
  }));
}

function arenaBiblioteca(profile: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: 'arena-config@1',
    mode: 'training',
    theme: 'suporte ao cliente',
    stages: 400,
    rigor: 'rigoroso',
    prompt: { text: 'Você é um assistente de suporte.' },
    variation: {
      optimize: true,
      techniques: ['cot', 'format', 'persona', 'constraints', 'fewshot', 'selfcritique'],
    },
    models: {
      datagen: 'fake/gen',
      judges: ['fake/judge'],
      reference: 'fake/ref',
      contestant: 'fake/a',
    },
    scenarios: { from: 'library', profile },
    training: { iterations: 3, holdoutRatio: 0.3 },
    limits: { maxOutputTokens: 200 },
    ...over,
  };
}

interface CliOutcome {
  exit: number;
  stdout: string;
  stderr: string;
  json?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  details?: unknown;
}

function envelopeOf(stdout: string): Record<string, unknown> | undefined {
  const linha = stdout.trim().split('\n').filter((l) => l.trim().startsWith('{')).at(-1);
  if (!linha) return undefined;
  try {
    return JSON.parse(linha) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function inProcess(fn: () => Promise<number>): Promise<CliOutcome> {
  resetOutputState();
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
    out.push(String(c));
    return true;
  });
  const se = vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => {
    err.push(String(c));
    return true;
  });
  try {
    const exit = await fn();
    return { exit, stdout: out.join(''), stderr: err.join(''), json: envelopeOf(out.join('')) };
  } catch (e) {
    const ce = toCliError(e);
    const stdout = out.join('');
    return {
      exit: ce.code,
      stdout,
      stderr: err.join(''),
      json: envelopeOf(stdout),
      errorCode: ce.errorCode,
      errorMessage: ce.message,
      details: ce.details,
    };
  } finally {
    so.mockRestore();
    se.mockRestore();
    resetOutputState();
  }
}

function setCap(v: string | undefined): void {
  if (v === undefined) delete process.env.PROMPT_BUILDER_DAILY_CAP_USD;
  else process.env.PROMPT_BUILDER_DAILY_CAP_USD = v;
}

beforeAll(async () => {
  for (const k of ['PROMPT_BUILDER_DAILY_CAP_USD', 'PROMPT_BUILDER_HOME', 'OPENROUTER_API_KEY', 'CI']) {
    envSalvo[k] = process.env[k];
  }
  process.env.CI = '1';
  delete process.env.PROMPT_BUILDER_HOME;
  delete process.env.OPENROUTER_API_KEY;
  setCap('none');
  dataDirAnterior = getDataDir();
  const dir = tmp('pb-e1-it-');
  setDataDir(dir);
  await saveItems('e1-400', itensBiblioteca(400, 'e1a'));
  await saveItems('e1-120', itensBiblioteca(120, 'e1b'));
  const fake = fakeOpenRouter({
    catalog: CATALOG,
    keyData: { label: 'fake', usage: 0, limit: null, limit_remaining: null },
    chat: () => ({ status: 500, bodyText: 'chat proibido em dry-run/estimate' }),
  });
  gatewayAnterior = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }));
});

afterAll(() => {
  for (const [k, v] of Object.entries(envSalvo)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (gatewayAnterior) setDefaultGateway(gatewayAnterior);
  setDataDir(dataDirAnterior);
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

let workDir = '';
beforeEach(() => {
  workDir = tmp('pb-e1-work-');
  setCap('none');
});

describe('E1 — CLI: `--dry-run` e `estimate` mostram o plano; biblioteca 400/120; teto diário', () => {
  it('`--rigor rigoroso --dry-run` em biblioteca de 400: P(validar) +10 pp entre 75–90% e config resolvida', async () => {
    const file = path.join(workDir, 'arena-400.json');
    writeFileSync(file, JSON.stringify(arenaBiblioteca('e1-400')));
    const r = await inProcess(() =>
      cmdRun('training', ['--config', file, '--budget', 'none', '--dry-run', '--json', '--data-dir', getDataDir()]),
    );
    expect(r.exit, r.stderr || r.stdout).toBe(EXIT.OK);
    const data = r.json!.data as Record<string, unknown>;
    const config = data.config as RunConfig;
    const plan = data.rigor as RigorPlan;
    expect(plan.active).toBe(true);
    expect(plan.profile).toBe('rigoroso');
    expect(plan.targetDeltaPp).toBe(10);
    expect(plan.totalScenarios).toBe(400);
    expect(plan.selectionScenarios).toBe(280);
    expect(plan.holdoutScenarios).toBe(120);
    expect(plan.probability!.trials).toBe(1000);
    expect(plan.probability!.pValidated).toBeGreaterThanOrEqual(0.75);
    expect(plan.probability!.pValidated).toBeLessThanOrEqual(0.9);
    // O patch resolvido é a config EFETIVA do dry-run/record.
    expect(config.rigor).toBe('rigoroso');
    expect(config.stages).toBe(400);
    expect(config.sampling).toMatchObject({ targetDeltaPp: 10, looks: 'auto' });
    expect(config.candidates).toMatchObject({ perIteration: 8 });
    expect(config.holdout).toMatchObject({ pinned: true });
    // Custo mínimo/máximo + teto diário desligado (sem aviso).
    expect(plan.cost).toBeDefined();
    expect(plan.cost!.maxUsd).toBeGreaterThan(plan.cost!.minUsd);
    expect(plan.cost!.warning).toBeUndefined();
  });

  it('biblioteca de 120: `--dry-run` em TEXTO mostra P(validar), "certifica ganhos de N pp ou mais" e shortfall', async () => {
    const file = path.join(workDir, 'arena-120.json');
    writeFileSync(file, JSON.stringify(arenaBiblioteca('e1-120', { stages: 120 })));
    const r = await inProcess(() =>
      cmdRun('training', ['--config', file, '--budget', 'none', '--dry-run', '--data-dir', getDataDir()]),
    );
    expect(r.exit, r.stderr).toBe(EXIT.OK);
    expect(r.stdout).toContain('Rigor (perfil e plano):');
    expect(r.stdout).toContain('perfil: rigoroso (confirmatorio)');
    expect(r.stdout).toMatch(/P\(validar\) para \+10 pp: \d+%/u);
    expect(r.stdout).toContain('cenários: 120 (seleção 84 + holdout 36)');
    expect(r.stdout).toMatch(/shortfall: com 120 cenário\(s\), certifica ganhos de \d+ pp ou mais/u);
    expect(r.stdout).toContain('exigiria');
  });

  it('`estimate -c` mostra P(validar) e o custo do plano; acima do teto diário avisa com `limits set --daily`', async () => {
    const file = path.join(workDir, 'arena-400.json');
    writeFileSync(file, JSON.stringify(arenaBiblioteca('e1-400')));
    setCap('10'); // teto diário baixo: o custo máximo do plano passa dele
    const r = await inProcess(() => cmdEstimate(['-c', file, '--json', '--data-dir', getDataDir()]));
    expect(r.exit, r.stderr || r.stdout).toBe(EXIT.OK);
    const data = r.json!.data as Record<string, unknown>;
    const plan = data.rigor as RigorPlan;
    expect(plan.profile).toBe('rigoroso');
    expect(plan.probability!.pValidated).toBeGreaterThanOrEqual(0.75);
    expect(plan.probability!.pValidated).toBeLessThanOrEqual(0.9);
    expect(plan.cost).toBeDefined();
    expect(plan.cost!.dailyCapUsd).toBe(10);
    expect(plan.cost!.maxUsd).toBeGreaterThan(10);
    expect(plan.cost!.exceedsDailyCap).toBe(true);
    expect(plan.cost!.warning).toContain('limits set --daily');
    expect(plan.cost!.warning).toContain('$10.00');
  });

  it('`estimate --rigor padrao --target-delta 12` sobrescreve o arquivo (campo explícito vence)', async () => {
    const file = path.join(workDir, 'arena-400.json');
    writeFileSync(file, JSON.stringify(arenaBiblioteca('e1-400')));
    setCap('none');
    const r = await inProcess(() =>
      cmdEstimate(['-c', file, '--rigor', 'padrao', '--target-delta', '12', '--json', '--data-dir', getDataDir()]),
    );
    expect(r.exit, r.stderr || r.stdout).toBe(EXIT.OK);
    const plan = (r.json!.data as Record<string, unknown>).rigor as RigorPlan;
    expect(plan.profile).toBe('padrao');
    expect(plan.targetDeltaPp).toBe(12);
    // padrao pede 200 (teto de cenários), mesmo com 400 disponíveis; corrida não se aplica.
    expect(plan.totalScenarios).toBe(200);
    expect(plan.variants.perIteration).toBe(6);
  });

  it('`sampling.maxScenarios: 100` com rigoroso usa 100 e avisa o que deixou de ser certificável', async () => {
    const file = path.join(workDir, 'arena-100.json');
    writeFileSync(file, JSON.stringify(arenaBiblioteca('e1-400', { sampling: { maxScenarios: 100 } })));
    setCap('none');
    const r = await inProcess(() =>
      cmdRun('training', ['--config', file, '--budget', 'none', '--dry-run', '--json', '--data-dir', getDataDir()]),
    );
    expect(r.exit, r.stderr || r.stdout).toBe(EXIT.OK);
    const data = r.json!.data as Record<string, unknown>;
    const plan = data.rigor as RigorPlan;
    const config = data.config as RunConfig;
    expect(plan.totalScenarios).toBe(100);
    expect(config.stages).toBe(100);
    expect(config.customStages?.length).toBe(100);
    expect(plan.shortfall).not.toBeNull();
    expect(plan.shortfall!.reason).toBe('both');
    expect(plan.shortfall!.message).toMatch(/certifica ganhos de \d+ pp ou mais/u);
    expect(plan.notes.some((n) => n.includes('maxScenarios=100'))).toBe(true);
  });

  it('--dry-run com custo máximo acima do teto diário avisa no texto e no detalhe (exit 7, nada gasto)', async () => {
    const file = path.join(workDir, 'arena-400.json');
    writeFileSync(file, JSON.stringify(arenaBiblioteca('e1-400')));
    setCap('5');
    const r = await inProcess(() =>
      cmdRun('training', ['--config', file, '--budget', 'none', '--dry-run', '--json', '--data-dir', getDataDir()]),
    );
    expect(r.exit).toBe(EXIT.BUDGET);
    // `cmdRun` lança o CliError com o resumo nos `details` (o envelope JSON é
    // renderizado pelo `main`; em processo o teste lê `toCliError`).
    expect(r.errorCode).toBe('control.daily_cap_reached');
    const plan = (r.details as { rigor?: RigorPlan } | undefined)?.rigor;
    expect(plan?.cost?.warning).toContain('limits set --daily');
    expect(plan?.cost?.dailyCapUsd).toBe(5);
  });
});

describe('E1 — perfil confirmatório sem âncora: pré-voo/validate recusam (não é erro de schema)', () => {
  it('`rigor: exaustivo` em cenário sintético: validate e dry-run saem 3 com config.synthetic_stage_cap', async () => {
    const file = path.join(workDir, 'sintetico.json');
    writeFileSync(
      file,
      JSON.stringify({
        format: 'arena-config@1',
        mode: 'training',
        theme: 'suporte',
        stages: 10,
        rigor: 'exaustivo',
        prompt: { text: 'Você é um assistente.' },
        variation: { optimize: true, techniques: ['cot', 'format'] },
        models: { datagen: 'fake/gen', judges: ['fake/judge'], reference: 'fake/ref', contestant: 'fake/a' },
      }),
    );
    const v = await inProcess(() => cmdConfig(['validate', file, '--json', '--data-dir', getDataDir()]));
    expect(v.exit).toBe(EXIT.CONFIG);
    expect(v.errorCode ?? (v.json as { error?: { code?: string } })?.error?.code).toBe('config.synthetic_stage_cap');
    const d = await inProcess(() =>
      cmdRun('training', ['--config', file, '--budget', 'none', '--dry-run', '--json', '--data-dir', getDataDir()]),
    );
    expect(d.exit).toBe(EXIT.CONFIG);
    expect(d.errorCode ?? (d.json as { error?: { code?: string } })?.error?.code).toBe('config.synthetic_stage_cap');
    expect(d.errorMessage ?? '').toMatch(/Teto sintético de 50/u);
  });
});

// ---------------------------------------------------------------------------
// Sessão real (treinador + gateway falso plantado): desfecho sem promoção
// ---------------------------------------------------------------------------

const KEY_TRAIN = 'sk-or-v1-fake-key-e1-train-0000000000000000';

function trainingConfig(): TrainingConfig {
  const stages = plantedScenarios(10).map((s, i) => ({ ...s, id: `s-${i}` }));
  return {
    mode: 'training',
    theme: 'suporte ao cliente',
    stages: 10,
    customStages: stages,
    iterations: 1,
    holdoutRatio: 0.3,
    patience: 1,
    minGain: 1,
    caseInput: undefined,
    promptOptimization: true,
    basePrompt: PLANTED_BASE_PROMPT,
    techniqueIds: [...PLANTED_TECHNIQUES],
    datagenModelId: PLANTED_MODELS.datagen,
    judgeModelIds: [PLANTED_MODELS.judge],
    referenceModelId: PLANTED_MODELS.reference,
    contestantModelId: PLANTED_MODELS.contestant,
    optimizerModelId: PLANTED_MODELS.optimizer,
    maxOutputTokens: 16,
    timeoutMs: 5000,
    budgetUsd: 5,
    duels: false,
    rigor: 'rigoroso',
    candidates: { perIteration: 4 },
    sampling: { looks: 'off' },
  } as TrainingConfig;
}

function planWithP(base: RigorPlan, pValidated: number, neededScenarios: number): RigorPlan {
  return {
    ...base,
    probability: {
      ...(base.probability ?? {
        trials: 1000,
        seed: 1,
        targetDeltaPp: 10,
        targetPower: 0.8,
        n: base.scenarios.total,
        K: 4,
        baseAccuracy: 0.79,
        retestFlip: 0.064,
        pGate: null,
      }),
      pValidated,
      pGate: null,
      neededScenarios,
    },
    shortfall:
      pValidated >= 0.8
        ? null
        : {
            reason: 'target',
            requestedDeltaPp: 10,
            certifiableDeltaPp: 17,
            certifiablePower: 0.6,
            certifiableMeetsTargetPower: false,
            pAtTarget: pValidated,
            availableScenarios: base.scenarios.total,
            requestedScenarios: 400,
            totalScenarios: base.scenarios.total,
            neededScenarios,
            message: `com ${base.scenarios.total} cenário(s), certifica ganhos de 17 pp ou mais`,
          },
  };
}

describe('E1 — sessão sem promoção: no-detectable-gain (P≥80%) vs sem poder (com n faltante); exit 0', () => {
  function setupPlanted() {
    const llm = createPlantedLlm({
      techniques: {
        cot: { text: '[MARCA:cot] Pense antes.', effectPp: 0 },
        constraints: { text: '[MARCA:constraints] Respeite.', effectPp: 0 },
        format: { text: '[MARCA:format] Linha única.', effectPp: 0 },
        persona: { text: '[MARCA:persona] Papel objetivo.', effectPp: 0 },
      },
      seed: 'e1-outcome',
    });
    const prev = setDefaultGateway(createGateway({ fetch: llm.fake.fetch, sleep: noSleep }));
    return () => setDefaultGateway(prev);
  }

  it('P(validar) planejada 85%: record.outcome = no-detectable-gain, texto e exit 0', async () => {
    const restore = setupPlanted();
    const prevData = getDataDir();
    try {
      const dir = tmp('pb-e1-session-');
      setDataDir(dir);
      const cfg = trainingConfig();
      const base = resolveRigor(cfg, undefined, 10, { skipSimulation: true });
      expect(base.targetDeltaPp).toBe(10);
      expect(base.apply.sampling?.targetDeltaPp).toBe(10);
      const plan = planWithP(base, 0.85, 10);
      const rec = await trainToCompletion(cfg, KEY_TRAIN, { rigorPlan: plan });
      expect(rec.status).toBe('finished');
      expect(rec.plan).toBeDefined();
      expect(rec.outcome).toBe('no-detectable-gain');
      expect(sessionOutcomeText(rec)).toBe('sem ganho detectável acima de 10 pp (poder 80%)');
      expect(exitFor(rec.stoppedReason, rec.budgetExhausted)).toBe(EXIT.OK);
      // O plano resolvedor foi aplicado na config do record (alvo explícito).
      expect(rec.config.rigor).toBe('rigoroso');
      expect(rec.config.sampling?.targetDeltaPp).toBe(10);

      // `runs reproduce`: config reconstruída + plano gravado; e a vista arena
      // carrega rigor/sampling. O plano é o MESMO objeto do record.
      const run = await loadRun(rec.runIds[0]!);
      expect(run).not.toBeNull();
      expect(run!.plan).toEqual(rec.plan);
      const rep = buildReproduceArtifact(run as RunRecord);
      expect(rep.plan).toEqual(rec.plan);
      expect(rep.config.rigor).toBe('rigoroso');
      expect(rep.config.sampling?.targetDeltaPp).toBe(10);
      expect(rep.arenaConfig.rigor).toBe('rigoroso');
      expect(rep.arenaConfig.sampling?.targetDeltaPp).toBe(10);
      // Re-resolver a config reconstruída com o ruído gravado reproduz o plano
      // (mesmos cenários/alvo/paradas; a P aqui foi fixada pelo teste).
      const re = resolveRigor(rep.config, rep.plan!.noise, 10, { skipSimulation: true });
      expect(re.targetDeltaPp).toBe(10);
      expect(re.totalScenarios).toBe(10);
      expect(re.stops.selection).toEqual(plan.stops.selection);

      // `runs reproduce` pela CLI devolve o plano no payload (--json).
      resetOutputState();
      const out: string[] = [];
      const so = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
        out.push(String(c));
        return true;
      });
      const se = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const exit = await cmdRuns(['reproduce', rec.runIds[0]!, '--json', '--data-dir', dir]);
        expect(exit).toBe(EXIT.OK);
        const env = envelopeOf(out.join('')) as { data?: { rigor?: RigorPlan; config?: RunConfig } };
        expect(env.data?.rigor).toEqual(rec.plan);
        expect(env.data?.config?.rigor).toBe('rigoroso');
      } finally {
        so.mockRestore();
        se.mockRestore();
        resetOutputState();
      }
    } finally {
      restore();
      setDataDir(prevData);
    }
  }, 60_000);

  it('P(validar) planejada 30%: "sem poder para concluir" com o n que faltaria; exit 0', async () => {
    const restore = setupPlanted();
    const prevData = getDataDir();
    try {
      const dir = tmp('pb-e1-session-low-');
      setDataDir(dir);
      const cfg = trainingConfig();
      const base = resolveRigor(cfg, undefined, 10, { skipSimulation: true });
      const plan = planWithP(base, 0.3, 377);
      const rec = await trainToCompletion(cfg, KEY_TRAIN, { rigorPlan: plan });
      expect(rec.status).toBe('finished');
      expect(rec.outcome).toBe('insufficient-power');
      const texto = sessionOutcomeText(rec)!;
      expect(texto).toContain('sem poder para concluir');
      expect(texto).toContain('P(validar)=30%');
      expect(texto).toContain('faltam 367 cenário(s)');
      expect(texto).toContain('N=377');
      expect(exitFor(rec.stoppedReason, rec.budgetExhausted)).toBe(EXIT.OK);
    } finally {
      restore();
      setDataDir(prevData);
    }
  }, 60_000);
});
