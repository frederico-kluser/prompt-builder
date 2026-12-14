// V2 — Primeiro caso real (ROADMAP §7 V2): contrato do harness SEM gasto real.
//
// Zero rede, zero key real, zero dado do usuário: a biblioteca vem da fixture
// SINTÉTICA `test/fixtures/real-case/biblioteca-sintetica.csv` (300 itens) e o
// gateway é o `fakeOpenRouter` com o modelo plantado do caso real
// (`plantedRealCase.ts`). O CLI roda IN-PROCESS (mesmos comandos `train`,
// `library`, `sessions`, `runs`, `config`), com `--data-dir` temporário.
//
// O que este contrato prova:
//   (1) sem G3 o harness para no portão (exit 10) e lista as decisões do dono;
//       G3 divergente (conjunto/modelo/prompt/área/revisor/orçamento) também
//       bloqueia; nada é gasto e o CLI nem é chamado;
//   (2) pré-requisitos: biblioteca com ≥ 200 itens ancorados/rotulados e
//       curadoria 100% aprovada; abaixo do piso ou sem aprovação → exit 3;
//   (3) `dry-run`: custo previsto (faixa) + chamadas, zero gasto;
//   (4) sem `--budget` fora de TTY, `train` sai 2 (`usage.budget_required`);
//   (5) área LGPD sensível: modelo sem rota ZDR é recusado no pré-voo (sem
//       gasto); com todos na allowlist sintética, TODA requisição sai com
//       `provider { zdr, data_collection:'deny', only, allow_fallbacks:false }`;
//   (6) `run` com sessão sem promoção e P(validar) ≥ 80% (F1, n=300, +15 pp,
//       K=3) fecha "sem ganho detectável acima de 15 pp", com replay exit 0 em
//       todas as runs, holdout não consultado (motivo `no-change`), custo real
//       capturado ao lado do previsto, relatório de ciclos e recap agregado;
//   (7) `run` com efeito plantado (+30 pp na marca `cot`) valida em holdout:
//       categoria "validado", holdout consultado UMA vez, replay exit 0 nas 4
//       runs (2 iterações + reavaliação + holdout), todas as requisições ZDR;
//   (8) orçamento aprovado abaixo do teto da faixa: `run` recusa ANTES de
//       gastar; `classifyOutcome`/`findRequiredN` cobrem "sem poder para
//       concluir"; `checkCost` cobre dentro/abaixo/acima;
//   (9) "nenhum dado do conjunto entra no git": dataset/data-dir fora do repo,
//       `git status` sem caminho do conjunto, recap sem texto de cenário e
//       relatório HTML/MD fora do repo; o template do recap existe e traz o
//       checklist/G3.
//
// Medição registrada (2026-12-14): com `effort: off` e respostas curtas, a
// faixa do `--dry-run` é [US$ 1,87; US$ 6,23] e o custo real fica ABAIXO do
// piso (a faixa prior do F6 assume teto de tokens por chamada). O harness
// registra `posicao: 'abaixo'` como aviso — não é estouro; `custo.ok` exige
// apenas real ≤ teto aprovado e real ≤ teto da faixa.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  analyzeLibrary,
  auditNoDatasetInGit,
  changedPathsFromPorcelain,
  checkCost,
  classifyOutcome,
  collectDatasetTexts,
  computePowerPlan,
  executeRealCase,
  findRequiredN,
  main,
  parseCliOutput,
  powerPlanFromRigor,
  recapLeaksDataset,
  REAL_CASE_G3_FORMAT,
  REAL_CASE_MIN_ITEMS,
  type CliResult,
  type CliRunner,
  type G3Approval,
  type PowerPlan,
} from '../scripts/real-case.js';
import {
  createPlantedRealCase,
  REAL_CASE_BASE_PROMPT,
  REAL_CASE_LABELS,
  REAL_CASE_MODELS,
  REAL_CASE_TECHNIQUES,
  REAL_CASE_ZDR_TAGS,
} from './fixtures/real-case/plantedRealCase.js';
import { createGateway, setDefaultGateway } from '../src/openrouter.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { listItems, saveProfile } from '../src/library.js';
import { computeContentHash } from '../src/engine/libraryCore.js';
import { EXIT, errorEnvelope, resetOutputState, toCliError } from '../src/cli/output.js';
import { cmdRun } from '../src/cli/commands/run.js';
import { cmdLibrary } from '../src/cli/commands/library.js';
import { cmdConfig, cmdRuns, cmdSessions } from '../src/cli/commands/misc.js';
import { buildAllowlistSnapshot, getLgpdData, overrideLgpdData, type LgpdData } from '../src/lgpd.js';
import { sessionConfirmationText } from '../src/engine/sessionDecision.js';
import type { LabCellResult, LabCellSpec } from '../src/engine/gateLab/index.js';
import type { RigorPlan, SessionRecord, TrainingConfig } from '../src/types.js';
import { noSleep } from './fakeOpenRouter.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE_CSV = path.join(ROOT, 'test', 'fixtures', 'real-case', 'biblioteca-sintetica.csv');
const TEMPLATE_MD = path.join(ROOT, 'recaps', 'caso-real-TEMPLATE.md');

const PROFILE = 'caso-real-v2';
const REVIEWER = 'Dona do Caso <dona@exemplo.invalid>';
const FAKE_KEY = `sk-or-v1-${'d'.repeat(48)}`;
const NOW = new Date('2026-12-14T18:00:00.000Z');
const TARGET_PP = 15;
const TARGET_POWER = 0.8;

// ---------------------------------------------------------------------------
// Fixture CSV (sintética) — 300 itens com pergunta/resposta/contexto/tags/data
// ---------------------------------------------------------------------------

interface FixtureRow {
  id: string;
  pergunta: string;
  resposta: string;
  contexto: string;
  tags: string;
  data: string;
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function parseFixtureCsv(text: string): FixtureRow[] {
  const lines = text.trim().split(/\r?\n/);
  const header = parseCsvLine(lines[0]!);
  return lines.slice(1).map((line) => {
    const cells = parseCsvLine(line);
    const row: Record<string, string> = {};
    header.forEach((h, i) => {
      row[h] = cells[i] ?? '';
    });
    return row as unknown as FixtureRow;
  });
}

function toCsv(rows: readonly FixtureRow[]): string {
  const header = ['id', 'pergunta', 'resposta', 'contexto', 'tags', 'data'];
  const esc = (v: string): string => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return `${header.join(',')}\n${rows.map((r) => header.map((h) => esc((r as unknown as Record<string, string>)[h] ?? '')).join(',')).join('\n')}\n`;
}

const FIXTURE_TEXT = readFileSync(FIXTURE_CSV, 'utf-8');
const FIXTURE_ROWS = parseFixtureCsv(FIXTURE_TEXT);
const EXPECTED_BY_INDEX = FIXTURE_ROWS.map((r) => r.resposta);

// ---------------------------------------------------------------------------
// Runner in-process do CLI (mesmos comandos; sem processo filho)
// ---------------------------------------------------------------------------

function createInProcessRunner(): CliRunner & { calls: string[][] } {
  const calls: string[][] = [];
  const runner = (async (args: string[]): Promise<CliResult> => {
    calls.push([...args]);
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
    const cmd = args[0];
    const rest = args.slice(1);
    try {
      let exit: number = EXIT.OK;
      if (cmd === 'train') exit = await cmdRun('training', rest);
      else if (cmd === 'library') exit = await cmdLibrary(rest);
      else if (cmd === 'sessions') exit = await cmdSessions(rest);
      else if (cmd === 'runs') exit = await cmdRuns(rest);
      else if (cmd === 'config') exit = await cmdConfig(rest);
      else throw new Error(`runner in-process: comando não suportado: ${String(cmd)}`);
      return parseCliOutput(args, exit, out.join(''), err.join(''));
    } catch (e) {
      const ce = toCliError(e);
      const env = errorEnvelope(cmd ?? '?', ce);
      const ndjson = args.includes('ndjson');
      const stdout = ndjson ? `${JSON.stringify({ type: 'result', ...env })}\n` : `${JSON.stringify(env)}\n`;
      return parseCliOutput(args, ce.code, stdout, err.join(''));
    } finally {
      so.mockRestore();
      se.mockRestore();
      resetOutputState();
    }
  }) as CliRunner & { calls: string[][] };
  runner.calls = calls;
  return runner;
}

// ---------------------------------------------------------------------------
// Setup: data-dir e repo temporários, biblioteca importada e aprovada (CLI)
// ---------------------------------------------------------------------------

let tmpRoot = '';
let datasetPath = '';
let dataDir = '';
let repoRoot = '';
let configLivre = '';
let configSaude = '';
let configCurto = '';
let configSemCuradoria = '';
let datasetSha = '';
const envSalvo: Record<string, string | undefined> = {};
let dataDirAnterior = '';
let realPowerPlan: PowerPlan;

function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const CONFIG_PROMPT = REAL_CASE_BASE_PROMPT;

function makeArenaConfig(over: {
  profile?: string;
  compliance?: { area: string; includeRessalvas: boolean };
  sample?: { size: number; seed?: number; stratifyBy?: string };
} = {}): Record<string, unknown> {
  return {
    format: 'arena-config@1',
    mode: 'training',
    theme: 'triagem sintética de suporte (caso real V2)',
    prompt: { text: CONFIG_PROMPT },
    models: {
      datagen: REAL_CASE_MODELS.datagen,
      judges: [REAL_CASE_MODELS.judge],
      reference: REAL_CASE_MODELS.reference,
      contestant: REAL_CASE_MODELS.contestant,
      rewriter: REAL_CASE_MODELS.optimizer,
    },
    variation: { optimize: true, techniques: [...REAL_CASE_TECHNIQUES] },
    judging: { engine: 'llm' },
    // `effort: off` alinha a faixa prior do F6 à ausência de raciocínio
    // (PRIOR_ANSWER_LOW = 0,3 em vez de 0,75).
    effort: { competitor: 'off', judge: 'off', rewriter: 'off', datagen: 'off' },
    training: { iterations: 2, holdoutRatio: 0.3 },
    duels: false,
    finalists: 0,
    scenarios: {
      from: 'library',
      profile: over.profile ?? PROFILE,
      ...(over.sample ? { sample: over.sample } : {}),
    },
    limits: { maxOutputTokens: 50 },
    ...(over.compliance ? { compliance: over.compliance } : {}),
  };
}

function writeJson(name: string, value: unknown): string {
  const file = path.join(tmpRoot, name);
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf-8');
  return file;
}

function writeG3(
  name: string,
  over: {
    dataset?: string;
    itens?: number;
    aprovados?: number;
    revisor?: string;
    areaLgpd?: string;
    /** Sobrescreve campos de topo do G3 (inválidos de propósito nos testes). */
    overrides?: Record<string, unknown>;
  } = {},
): string {
  const ds = over.dataset ?? datasetPath;
  const base: G3Approval = {
    format: REAL_CASE_G3_FORMAT,
    aprovadoPor: 'Dona do Caso <dona@exemplo.invalid>',
    aprovadoEm: '2026-12-14T17:00:00.000Z',
    areaLgpd: over.areaLgpd ?? 'livre',
    conjunto: {
      descricao: 'Triagem sintética de suporte (fixture de teste V2)',
      arquivo: ds,
      sha256: sha256File(ds),
      itens: over.itens ?? 300,
    },
    modelo: REAL_CASE_MODELS.contestant,
    promptInicial: CONFIG_PROMPT,
    ganhoAlvoPp: TARGET_PP,
    orcamentoUsd: 10,
    tetoDiarioUsd: 20,
    aprovacaoItens: {
      revisor: over.revisor ?? REVIEWER,
      aprovados: over.aprovados ?? 300,
      aprovadoEm: '2026-12-14T16:00:00.000Z',
    },
    idempotencyKey: `caso-real-teste-${name}`,
  };
  const merged = { ...base, ...(over.overrides ?? {}) };
  return writeJson(`g3-${name}.json`, merged);
}

function withFake<T>(
  planted: ReturnType<typeof createPlantedRealCase>,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = setDefaultGateway(createGateway({ fetch: planted.fake.fetch, sleep: noSleep }));
  return fn().finally(() => setDefaultGateway(prev));
}

function lgpdDataLiberando(ids: string[], omit: string[] = []): LgpdData {
  const base: LgpdData = { ...getLgpdData(), allowlist: null };
  const use = ids.filter((id) => !omit.includes(id));
  const snap = buildAllowlistSnapshot({
    models: { data: use.map((id) => ({ id, name: id })) },
    zdr: {
      data: use.map((id) => ({
        model_id: id,
        provider_name: id.startsWith('mistralai/') ? 'Mistral' : 'Amazon Bedrock',
        tag: REAL_CASE_ZDR_TAGS[id]!,
      })),
    },
    now: NOW.getTime(),
    fonte: 'teste-v2',
  });
  return { ...base, allowlist: snap };
}

const ALL_REAL_CASE_MODELS = [
  REAL_CASE_MODELS.contestant,
  REAL_CASE_MODELS.optimizer,
  REAL_CASE_MODELS.reference,
  REAL_CASE_MODELS.datagen,
  REAL_CASE_MODELS.judge,
];

const GIT_OK_SEM_GANHO = '?? recaps/caso-real-2026-12-14.md\n';
const GIT_OK_VALIDADO = '?? recaps/caso-real-2026-12-14-validado.md\n';

beforeAll(async () => {
  for (const k of ['CI', 'OPENROUTER_API_KEY', 'PROMPT_BUILDER_HOME', 'XDG_STATE_HOME', 'PROMPT_BUILDER_DAILY_CAP_USD', 'CLAUDECODE']) {
    envSalvo[k] = process.env[k];
  }
  process.env.CI = '1';
  process.env.OPENROUTER_API_KEY = FAKE_KEY;
  delete process.env.PROMPT_BUILDER_HOME;
  delete process.env.XDG_STATE_HOME;
  delete process.env.PROMPT_BUILDER_DAILY_CAP_USD;
  delete process.env.CLAUDECODE;

  dataDirAnterior = getDataDir();
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'pb-v2-real-case-'));
  dataDir = path.join(tmpRoot, 'data');
  repoRoot = path.join(tmpRoot, 'repo');
  mkdirSync(path.join(repoRoot, 'recaps'), { recursive: true });
  datasetPath = path.join(tmpRoot, 'dados-do-conjunto.csv');
  copyFileSync(FIXTURE_CSV, datasetPath);
  datasetSha = sha256File(datasetPath);
  setDataDir(dataDir);

  // Importa a fixture SINTÉTICA (300 itens) e aprova em lote como o dono faria.
  // (O harness NUNCA aprova; este setup é o ato do dono, simulado no teste.)
  await saveProfile({ id: PROFILE, name: PROFILE });
  const setupRunner = createInProcessRunner();
  const idsFile = path.join(tmpRoot, 'ids-caso-real.txt');
  writeFileSync(idsFile, `${FIXTURE_ROWS.map((r) => r.id).join('\n')}\n`, 'utf-8');
  const add = await setupRunner([
    'library', 'add', '--profile', PROFILE, '--file', datasetPath,
    '--map', 'question=pergunta,expected=resposta,context=contexto,tags=tags,id=id,observedAt=data',
    '--label-set-from-data', '--max-tokens', '200', '--origin', 'import',
    '--data-dir', dataDir, '--json',
  ]);
  if (add.exit !== 0) throw new Error(`library add falhou: ${add.stderr || add.stdout}`);
  const review = await setupRunner([
    'library', 'review', '--profile', PROFILE, '--approve-file', idsFile, '--reviewer', REVIEWER,
    '--data-dir', dataDir, '--json',
  ]);
  if (review.exit !== 0) throw new Error(`library review falhou: ${review.stderr || review.stdout}`);
  const itens = await listItems(PROFILE);
  if (itens.length !== 300 || itens.some((i) => i.state !== 'aprovado')) {
    throw new Error(`curadoria da fixture inesperada: ${itens.length} itens`);
  }

  // Perfil CURTO (20 itens aprovados) — cenário "biblioteca < 200".
  const curtoCsv = path.join(tmpRoot, 'dados-curto.csv');
  const curtoRows = FIXTURE_ROWS.slice(0, 20);
  writeFileSync(curtoCsv, toCsv(curtoRows), 'utf-8');
  await saveProfile({ id: 'caso-curto', name: 'caso-curto' });
  const curtoIds = path.join(tmpRoot, 'ids-curto.txt');
  writeFileSync(curtoIds, `${curtoRows.map((r) => r.id).join('\n')}\n`, 'utf-8');
  const addCurto = await setupRunner([
    'library', 'add', '--profile', 'caso-curto', '--file', curtoCsv,
    '--map', 'question=pergunta,expected=resposta,context=contexto,tags=tags,id=id,observedAt=data',
    '--label-set-from-data', '--max-tokens', '200', '--origin', 'import', '--data-dir', dataDir, '--json',
  ]);
  if (addCurto.exit !== 0) throw new Error(`library add curto falhou: ${addCurto.stderr || addCurto.stdout}`);
  const revCurto = await setupRunner([
    'library', 'review', '--profile', 'caso-curto', '--approve-file', curtoIds, '--reviewer', REVIEWER,
    '--data-dir', dataDir, '--json',
  ]);
  if (revCurto.exit !== 0) throw new Error(`library review curto falhou: ${revCurto.stderr || revCurto.stdout}`);

  // Perfil SEM CURADORIA (300 itens, ninguém aprovou) — cenário curadoria.
  await saveProfile({ id: 'caso-sem-curadoria', name: 'caso-sem-curadoria' });
  const addSem = await setupRunner([
    'library', 'add', '--profile', 'caso-sem-curadoria', '--file', datasetPath,
    '--map', 'question=pergunta,expected=resposta,context=contexto,tags=tags,id=id,observedAt=data',
    '--label-set-from-data', '--max-tokens', '200', '--origin', 'import', '--data-dir', dataDir, '--json',
  ]);
  if (addSem.exit !== 0) throw new Error(`library add sem-curadoria falhou: ${addSem.stderr || addSem.stdout}`);

  configLivre = writeJson('arena-livre.json', makeArenaConfig());
  configSaude = writeJson('arena-saude.json', makeArenaConfig({ compliance: { area: 'saude', includeRessalvas: true } }));
  configCurto = writeJson('arena-curto.json', makeArenaConfig({ profile: 'caso-curto' }));
  configSemCuradoria = writeJson('arena-sem-curadoria.json', makeArenaConfig({ profile: 'caso-sem-curadoria' }));

  // Plano de poder REAL pelo laboratório F1 (n=300, +15 pp, K=3, 100 ensaios).
  realPowerPlan = computePowerPlan({
    n: 300,
    targetDeltaPp: TARGET_PP,
    techniques: REAL_CASE_TECHNIQUES.length,
    trials: 100,
    seed: 20261214,
  });
}, 240_000);

afterAll(() => {
  setDataDir(dataDirAnterior);
  for (const [k, v] of Object.entries(envSalvo)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. Plano de poder (F1) e classificação
// ---------------------------------------------------------------------------

describe('V2 — plano de poder (F1) e classificação do resultado', () => {
  it('P(validar) do ganho-alvo +15 pp com n=300 e K=3 vem do laboratório F1 e atinge 80%', () => {
    expect(realPowerPlan.fonte).toBe('gate-lab/f1');
    expect(realPowerPlan.n).toBe(300);
    expect(realPowerPlan.targetDeltaPp).toBe(TARGET_PP);
    expect(realPowerPlan.techniques).toBe(REAL_CASE_TECHNIQUES.length);
    expect(realPowerPlan.trials).toBe(100);
    expect(realPowerPlan.pValidar).toBeGreaterThanOrEqual(TARGET_POWER);
    expect(realPowerPlan.certifiable).toBe(true);
    expect(realPowerPlan.metaPValidar).toBe(TARGET_POWER);
  });

  const baseConfig = {
    mode: 'training',
    stages: 200,
    iterations: 2,
    basePrompt: 'prompt-base',
    holdoutRatio: 0.3,
    techniqueIds: [...REAL_CASE_TECHNIQUES],
  } as unknown as TrainingConfig;

  function recordOf(over: Partial<SessionRecord> = {}): SessionRecord {
    return {
      id: 'sessao-teste',
      status: 'finished',
      config: baseConfig,
      runIds: ['r0', 'r1'],
      bestPromptByIteration: [],
      totalCostUsd: 0,
      startedAt: NOW.toISOString(),
      ...over,
    } as SessionRecord;
  }

  const runsOk = [
    { id: 'r0', sessionId: 'sessao-teste', iteration: 0, status: 'finished' },
    { id: 'r1', sessionId: 'sessao-teste', iteration: 1, status: 'finished' },
  ];

  function planOf(over: Partial<PowerPlan> = {}): PowerPlan {
    return {
      n: 200,
      targetDeltaPp: 15,
      techniques: 3,
      trials: 100,
      seed: 20261214,
      pValidar: 0.45,
      pValidarUpper95: 0.55,
      pGate: 0.9,
      metaPValidar: TARGET_POWER,
      certifiable: false,
      nNecessario: 400,
      faltam: 200,
      fonte: 'gate-lab/f1',
      nota: 'teste',
      ...over,
    };
  }

  it('sem validação e P(validar) ≥ 80% → "sem ganho detectável acima de X pp"', () => {
    const out = classifyOutcome({ record: recordOf(), runs: runsOk, plan: planOf({ pValidar: 0.85, certifiable: true, nNecessario: undefined, faltam: undefined }) });
    expect(out.categoria).toBe('sem-ganho-detectavel');
    expect(out.rotulo).toBe('sem ganho detectável acima de 15 pp');
    expect(out.evidencia).toMatchObject({ n: 200, targetDeltaPp: 15, pValidar: 0.85, metaPValidar: TARGET_POWER });
  });

  it('sem validação e P(validar) < 80% → "sem poder para concluir", com o n que faltaria', () => {
    const out = classifyOutcome({ record: recordOf(), runs: runsOk, plan: planOf({ pValidar: 0.45, certifiable: false, nNecessario: 400, faltam: 200 }) });
    expect(out.categoria).toBe('sem-poder-para-concluir');
    expect(out.rotulo).toBe('sem poder para concluir');
    expect(out.evidencia).toMatchObject({ nNecessario: 400, faltam: 200, pValidar: 0.45 });
  });

  it('holdout confirmado pela fonte única `sessionConfirmationText` → "validado"', () => {
    const record = recordOf({
      bestPromptByIteration: [{ iteration: 0, runId: 'r0', winnerContestantId: 'v2', systemPrompt: 'prompt-base + cot', score: 80, gate: { decision: 'promoted' } } as never],
      holdout: { n: 60, controlScore: 50, championScore: 72, gain: 22, regressed: false, nEfetivo: 60, excludedPairs: 0, completeness: 1 },
      significance: {
        n: 60,
        meanDiffPp: 22,
        ci95Pp: [8, 36],
        pValue: 0.0005,
        pValueTwoSided: 0.001,
        nEfetivo: 60,
        nNonZero: 40,
        pMinUnilateral: 1e-10,
        excludedPairs: 0,
        completeness: 1,
        method: 'exact',
        ciMethod: 'exact',
        signTest: { positive: 30, negative: 5, pValue: 0.0005, pValueTwoSided: 0.001 },
        pOrigin: 'holdout',
      } as never,
    });
    expect(sessionConfirmationText(record)).toContain('validado em holdout');
    const out = classifyOutcome({ record, runs: runsOk, plan: planOf({ pValidar: 0.85, certifiable: true }) });
    expect(out.categoria).toBe('validado');
    expect(out.rotulo).toBe('validado em holdout');
    expect(out.evidencia).toMatchObject({ holdoutN: 60, holdoutGainPp: 22, holdoutRegressed: false, fonte: 'sessionConfirmationText' });
  });

  const e1Plan = {
    schema: 'rigor-plan@1',
    active: true,
    profile: 'padrao',
    label: 'confirmatorio',
    targetDeltaPp: 15,
    certifiableDeltaPp: 15,
    certifiablePower: 0.82,
    certifiableMeetsTargetPower: true,
    totalScenarios: 300,
    selectionScenarios: 210,
    holdoutScenarios: 90,
    scenarios: { total: 300, selection: 210, holdout: 90, requested: 200, available: 300, synthetic: false, trimmed: false, source: 'dataset', holdoutRatio: 0.3 },
    stops: {},
    variants: {},
    variantsPerIteration: 3,
    judge: {},
    keys: [],
    pending: [],
    probability: {
      pValidated: 0.82,
      pGate: 0.99,
      trials: 100,
      seed: 20261214,
      targetDeltaPp: 15,
      targetPower: 0.8,
      n: 300,
      K: 3,
      baseAccuracy: 0.79,
      retestFlip: 0.064,
      neededScenarios: null,
    },
    noise: {},
    shortfall: null,
    issues: [],
    notes: [],
    warnings: [],
    apply: {},
  } as unknown as RigorPlan;

  it('E1 — plano de rigor/desfecho no record: usa sessionOutcomeText (fonte única), sem recálculo', () => {
    // Mesmo com um plano F1 injetado com P(validar) baixa, o desfecho do E1
    // (record.plan) manda: a sessão sem promoção fecha "sem ganho detectável".
    const record = recordOf({ plan: e1Plan });
    const out = classifyOutcome({ record, runs: runsOk, plan: planOf({ pValidar: 0.3, certifiable: false }) });
    expect(out.categoria).toBe('sem-ganho-detectavel');
    expect(out.rotulo).toContain('sem ganho detectável acima de 15 pp');
    expect(out.evidencia.fonte).toContain('E1');
    expect(out.evidencia.pValidar).toBe(0.82);
    expect(out.evidencia.texto).toContain('poder 80%');

    // Desfecho gravado `insufficient-power` vence a derivação; o shortfall do
    // plano vira `nNecessario`/`faltam` no texto do E1.
    const record2 = recordOf({
      outcome: 'insufficient-power',
      plan: {
        ...e1Plan,
        probability: { ...e1Plan.probability!, pValidated: 0.4, neededScenarios: 400 },
        shortfall: { neededScenarios: 400 },
      } as unknown as RigorPlan,
    });
    const out2 = classifyOutcome({ record: record2, runs: runsOk, plan: null });
    expect(out2.categoria).toBe('sem-poder-para-concluir');
    expect(out2.evidencia.nNecessario).toBe(400);
    expect(out2.evidencia.faltam).toBe(100);
    expect(out2.evidencia.texto).toContain('faltam 100 cenário');
  });

  it('powerPlanFromRigor converte o plano do E1 sem inventar número', () => {
    const p = powerPlanFromRigor(e1Plan);
    expect(p).toMatchObject({
      fonte: 'e1/rigor',
      n: 300,
      targetDeltaPp: 15,
      pValidar: 0.82,
      pGate: 0.99,
      trials: 100,
      seed: 20261214,
      techniques: 3,
      metaPValidar: 0.8,
      certifiable: true,
    });
    expect(p.nNecessario).toBeUndefined();
    expect(p.nota).toContain('perfil padrao');
  });

  it('sessão/runs sem integridade → "inconclusivo" (não fecha categoria honesta)', () => {
    const record = recordOf({ status: 'aborted', stoppedReason: 'budget', budgetExhausted: true });
    const out = classifyOutcome({ record, runs: [{ id: 'r0', sessionId: 'sessao-teste', iteration: 0, status: 'inconclusive' }], plan: planOf({ pValidar: 0.85, certifiable: true }) });
    expect(out.categoria).toBe('inconclusivo');
  });

  it('findRequiredN percorre a grade e devolve o primeiro n com P(validar) ≥ meta', () => {
    const vistos: number[] = [];
    const labCell = (spec: LabCellSpec): LabCellResult => {
      vistos.push(spec.n);
      const pValidated = spec.n >= 240 ? 0.85 : 0.7;
      return {
        n: spec.n,
        pValidated,
        pValidatedUpper95: pValidated + 0.05,
        pGate: 0.99,
      } as unknown as LabCellResult;
    };
    const r = findRequiredN({
      fromN: 200,
      targetDeltaPp: 15,
      techniques: 3,
      grid: [220, 240, 300],
      trials: 50,
      labCell,
    });
    expect(r.nNecessario).toBe(240);
    expect(r.faltam).toBe(40);
    expect(vistos).toEqual([220, 240]);
  });

  it('checkCost: dentro/abaixo/acima e teto aprovado', () => {
    expect(checkCost({ actual: 3, estimate: { low: 2, high: 6 }, budget: 10 })).toMatchObject({ posicao: 'dentro', ok: true });
    expect(checkCost({ actual: 1, estimate: { low: 2, high: 6 }, budget: 10 })).toMatchObject({ posicao: 'abaixo', ok: true });
    const acima = checkCost({ actual: 7, estimate: { low: 2, high: 6 }, budget: 10 });
    expect(acima).toMatchObject({ posicao: 'acima', ok: false });
    expect(acima.issues.join(' ')).toContain('teto da faixa prevista');
    const estouro = checkCost({ actual: 11, estimate: { low: 2, high: 6 }, budget: 10 });
    expect(estouro.ok).toBe(false);
    expect(estouro.issues.join(' ')).toContain('teto aprovado');
  });
});

// ---------------------------------------------------------------------------
// 2. Portão G3 e pré-requisitos (nada é gasto; o CLI nem é chamado)
// ---------------------------------------------------------------------------

describe('V2 — portão G3 e pré-requisitos (sem gasto)', () => {
  it('sem aprovação G3: exit 10, decisões do dono listadas, zero chamada ao CLI', async () => {
    const runner = createInProcessRunner();
    const { exit, report } = await executeRealCase(
      'plan',
      { configPath: configLivre, datasetPath, dataDir, repoRoot, powerPlan: realPowerPlan },
      { runner, gitStatus: () => '', now: () => NOW },
    );
    expect(exit).toBe(EXIT.GATE_BLOCKED);
    expect(report.g3.status).toBe('blocked');
    expect(report.g3.decisoesPendentes.length).toBeGreaterThanOrEqual(6);
    const todas = report.g3.decisoesPendentes.join(' | ');
    for (const termo of ['conjunto', 'área LGPD', 'prompt', 'modelo', 'orçamento', 'teto diário', 'aprovação em lote']) {
      expect(todas).toContain(termo);
    }
    expect(report.checks.find((c) => c.id === 'g3.aprovado')?.ok).toBe(false);
    expect(runner.calls).toHaveLength(0);

    // O binário do harness (main): exit 10, narração didática, payload JSON.
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(['plan', '--config', configLivre, '--data-dir', dataDir, '--repo', repoRoot], {
      runner,
      gitStatus: () => '',
      now: () => NOW,
      stdout: { write: (s: string) => (out.push(s), true) },
      stderr: { write: (s: string) => (err.push(s), true) },
    });
    expect(code).toBe(EXIT.GATE_BLOCKED);
    expect(err.join('')).toContain('G3 BLOQUEADO');
    expect(JSON.parse(out.join('')).g3.status).toBe('blocked');
    expect(runner.calls).toHaveLength(0);
  });

  it('G3 divergente/inválido (conjunto, modelo, prompt, área, revisor, orçamento, ganho) bloqueia com exit 10', async () => {
    const casos: Array<{ nome: string; over: Parameters<typeof writeG3>[1] }> = [
      { nome: 'modelo-errado', over: { overrides: { modelo: 'outro/modelo' } } },
      { nome: 'hash-errado', over: { overrides: { conjunto: { arquivo: datasetPath, sha256: '0'.repeat(64), itens: 300 } } } },
      { nome: 'prompt-errado', over: { overrides: { promptInicial: 'outro prompt de partida' } } },
      { nome: 'area-errada', over: { areaLgpd: 'saude' } },
      { nome: 'revisor-errado', over: { revisor: 'Outra Pessoa <outra@exemplo.invalid>' } },
      { nome: 'orcamento-acima-do-teto', over: { overrides: { orcamentoUsd: 100 } } },
      { nome: 'sem-orcamento', over: { overrides: { orcamentoUsd: undefined } } },
      { nome: 'ganho-invalido', over: { overrides: { ganhoAlvoPp: 0 } } },
    ];
    for (const c of casos) {
      const runner = createInProcessRunner();
      const g3 = writeG3(c.nome, c.over);
      const { exit, report } = await executeRealCase(
        'plan',
        { configPath: configLivre, g3Path: g3, datasetPath, dataDir, repoRoot, powerPlan: realPowerPlan },
        { runner, gitStatus: () => '', now: () => NOW },
      );
      expect(exit, c.nome).toBe(EXIT.GATE_BLOCKED);
      expect(report.g3.status, c.nome).toBe('blocked');
      expect(report.g3.issues.length, c.nome).toBeGreaterThan(0);
      expect(report.checks.find((x) => x.id === 'g3.aprovado')?.ok, c.nome).toBe(false);
      expect(runner.calls, c.nome).toHaveLength(0);
    }
  });

  it('biblioteca com < 200 itens (G3 coerente com 20) é recusada com exit 3', async () => {
    const curtoDataset = path.join(tmpRoot, 'dados-curto.csv');
    const runner = createInProcessRunner();
    const g3 = writeG3('curto', { dataset: curtoDataset, itens: 20, aprovados: 20 });
    const { exit, report } = await executeRealCase(
      'plan',
      { configPath: configCurto, g3Path: g3, datasetPath: curtoDataset, dataDir, repoRoot, powerPlan: realPowerPlan },
      { runner, gitStatus: () => '', now: () => NOW },
    );
    expect(exit).toBe(EXIT.CONFIG);
    expect(report.g3.status).toBe('aprovado');
    expect(report.library?.total).toBe(20);
    expect(report.library?.issues.join(' ')).toContain(`< ${REAL_CASE_MIN_ITEMS}`);
    expect(report.errors[0]?.code).toBe('realcase.pre_requisitos');
    expect(runner.calls).toHaveLength(0);
  });

  it('biblioteca sem aprovação de curadoria é recusada com exit 3 (library.unapproved_items)', async () => {
    const runner = createInProcessRunner();
    const g3 = writeG3('sem-curadoria');
    const { exit, report } = await executeRealCase(
      'plan',
      { configPath: configSemCuradoria, g3Path: g3, datasetPath, dataDir, repoRoot, powerPlan: realPowerPlan },
      { runner, gitStatus: () => '', now: () => NOW },
    );
    expect(exit).toBe(EXIT.CONFIG);
    expect(report.errors[0]?.code).toBe('library.unapproved_items');
    expect(report.errors[0]?.message).toMatch(/curadoria|aprovad/i);
    expect(runner.calls).toHaveLength(0);
  });

  it('verify sem state/sessão: recusa com exit 3 e aponta como rodar (sem gasto)', async () => {
    const runner = createInProcessRunner();
    const { exit, report } = await executeRealCase(
      'verify',
      { configPath: configLivre, dataDir, repoRoot, sessionId: 'sessao-que-nao-existe' },
      { runner, gitStatus: () => '', now: () => NOW },
    );
    expect(exit).toBe(EXIT.CONFIG);
    expect(report.errors[0]?.code).toBe('realcase.state_missing');
    expect(report.errors[0]?.message).toContain('rode `run` antes');
    expect(runner.calls).toHaveLength(0);
  });

  it('plan com G3 aprovado: pré-requisitos ok, plano de poder e zero rede/CLI', async () => {
    const runner = createInProcessRunner();
    const g3 = writeG3('plan-ok');
    const { exit, report } = await executeRealCase(
      'plan',
      { configPath: configLivre, g3Path: g3, datasetPath, dataDir, repoRoot, powerPlan: realPowerPlan },
      { runner, gitStatus: () => '', now: () => NOW },
    );
    expect(exit, JSON.stringify(report.errors)).toBe(EXIT.OK);
    expect(report.ok).toBe(true);
    expect(report.g3.status).toBe('aprovado');
    expect(report.g3.decisoesPendentes).toEqual([]);
    expect(report.library).toMatchObject({ total: 300, anchored: 300, approved: 300, selected: 300, selectedLabeled: 300, selectedApproved: 300 });
    expect(report.library?.labels.map((l) => l.label).sort()).toEqual([...REAL_CASE_LABELS].sort());
    expect(report.library?.slices.map((s) => s.slice).sort()).toEqual(['duvida', 'fiscal', 'urgente']);
    expect(report.lgpd).toMatchObject({ area: 'livre', sensivel: false });
    expect(report.budget).toMatchObject({ aprovadoUsd: 10, tetoDiarioUsd: 20, tetoDiarioMaquinaUsd: 20, restanteHojeUsd: 20 });
    expect(report.power?.pValidar).toBe(realPowerPlan.pValidar);
    expect(report.checks.filter((c) => c.severity === 'fail').every((c) => c.ok)).toBe(true);
    expect(runner.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 3. Cenário 1 (dry-run) e cenário 2 (sem --budget → exit 2)
// ---------------------------------------------------------------------------

describe('V2 — dry-run com faixa prevista e sem --budget', () => {
  it('cenário 1: dry-run mostra custo e chamadas, zero gasto', async () => {
    const planted = createPlantedRealCase({ expectedByIndex: EXPECTED_BY_INDEX, effectPp: 0 });
    const runner = createInProcessRunner();
    const g3 = writeG3('dry-run');
    const { exit, report } = await withFake(planted, () =>
      executeRealCase(
        'dry-run',
        { configPath: configLivre, g3Path: g3, datasetPath, dataDir, repoRoot, powerPlan: realPowerPlan },
        { runner, gitStatus: () => '', now: () => NOW },
      ),
    );
    expect(exit, JSON.stringify(report.errors)).toBe(EXIT.OK);
    expect(report.ok).toBe(true);
    expect(report.dryRun?.exit).toBe(0);
    expect(report.dryRun?.zeroSpend).toBe(true);
    const est = report.dryRun!.estimate!;
    expect(est.low).toBeGreaterThan(0);
    expect(est.high).toBeGreaterThanOrEqual(est.low);
    expect(report.dryRun?.calls?.total).toBeGreaterThan(0);
    expect(report.dryRun?.calls?.competidor).toBeGreaterThan(0);
    expect(report.dryRun?.calls?.gabarito).toBeGreaterThan(0);
    expect(report.dryRun?.wouldRefuse).toEqual([]);
    expect(report.dryRun?.curatedKofN).toBe('300 de 300 itens curados');
    // ZERO gasto: nenhuma chamada de chat ao gateway falso.
    expect(planted.fake.billedCalls()).toBe(0);
    expect(planted.fake.billedUsd()).toBe(0);
    expect(planted.counts().competitor).toBe(0);
    expect(planted.counts().total).toBe(0);
    // E o CLI chamado foi só o `train --dry-run --json` (sem NDJSON/run paga).
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]).toEqual(expect.arrayContaining(['train', '--dry-run', '--json']));
  });

  it('cenário 2: `train` sem --budget fora de TTY sai 2 (usage.budget_required), nada gasto', async () => {
    const planted = createPlantedRealCase({ expectedByIndex: EXPECTED_BY_INDEX });
    const runner = createInProcessRunner();
    const res = await withFake(planted, () =>
      runner(['train', '--config', configLivre, '--json', '--data-dir', dataDir], { dataDir }),
    );
    expect(res.exit).toBe(EXIT.USAGE);
    const err = (res.json as { error?: { code?: string; message?: string } } | undefined)?.error;
    expect(err?.code).toBe('usage.budget_required');
    expect(planted.fake.billedCalls()).toBe(0);
    expect(planted.fake.chatRequests()).toHaveLength(0);
  });

  it('orçamento aprovado abaixo do teto da faixa: `run` recusa ANTES de gastar', async () => {
    // K=3 + effort off → faixa ~[US$ 1,87; US$ 6,23]. US$ 2,50 cobre o piso
    // (o dry-run passa com --yes), mas não o teto: o run tem de parar antes.
    const planted = createPlantedRealCase({ expectedByIndex: EXPECTED_BY_INDEX, effectPp: 0 });
    const runner = createInProcessRunner();
    const g3 = writeG3('orcamento-baixo', { overrides: { orcamentoUsd: 2.5 } });
    const { exit, report } = await withFake(planted, () =>
      executeRealCase(
        'run',
        {
          configPath: configLivre,
          g3Path: g3,
          datasetPath,
          dataDir,
          repoRoot,
          powerPlan: realPowerPlan,
          idempotencyKey: 'caso-real-teste-orcamento-baixo',
        },
        { runner, gitStatus: () => '', now: () => NOW },
      ),
    );
    expect(exit).toBe(EXIT.CONFIG);
    expect(report.errors.some((e) => e.code === 'realcase.orcamento_insuficiente')).toBe(true);
    expect(report.dryRun?.estimate?.high).toBeGreaterThan(2.5);
    expect(report.dryRun?.estimate?.low).toBeLessThanOrEqual(2.5);
    expect(planted.counts().competitor).toBe(0);
    expect(planted.fake.billedCalls()).toBe(0);
    // Só o dry-run rodou; nenhuma run paga (NDJSON) foi disparada.
    expect(runner.calls.some((c) => c.includes('ndjson'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. Cenário 3 — área LGPD sensível: só ZDR; os demais são recusados
// ---------------------------------------------------------------------------

describe('V2 — área LGPD sensível (ZDR)', () => {
  it('cenário 3 (recusa): modelo sem rota ZDR é recusado no pré-voo, sem gasto', async () => {
    const restore = overrideLgpdData(lgpdDataLiberando(ALL_REAL_CASE_MODELS, [REAL_CASE_MODELS.optimizer]));
    try {
      const runner = createInProcessRunner();
      const g3 = writeG3('zdr-recusa', { areaLgpd: 'saude' });
      const { exit, report } = await executeRealCase(
        'plan',
        { configPath: configSaude, g3Path: g3, datasetPath, dataDir, repoRoot, powerPlan: realPowerPlan },
        { runner, gitStatus: () => '', now: () => NOW },
      );
      expect(exit).toBe(EXIT.CONFIG);
      expect(report.g3.status).toBe('aprovado');
      expect(report.lgpd?.sensivel).toBe(true);
      const issues = report.lgpd?.issues.join(' ') ?? '';
      expect(issues).toMatch(/reescritor|caso-opt/);
      const bloqueado = report.lgpd?.modelos.find((m) => m.modelId === REAL_CASE_MODELS.optimizer);
      expect(bloqueado?.motivo).toBeTruthy();
      expect(bloqueado?.rota).toBeUndefined();
      expect(report.errors[0]?.code).toBe('realcase.pre_requisitos');
      expect(runner.calls).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it('cenário 3 (rota liberada): só modelos com rota ZDR; TODA requisição leva os 4 campos de privacidade', async () => {
    const restore = overrideLgpdData(lgpdDataLiberando(ALL_REAL_CASE_MODELS));
    try {
      const planted = createPlantedRealCase({ expectedByIndex: EXPECTED_BY_INDEX, effectPp: 30 });
      const runner = createInProcessRunner();
      const g3 = writeG3('zdr-ok', { areaLgpd: 'saude' });
      const recapPath = path.join(repoRoot, 'recaps', 'caso-real-2026-12-14-validado.md');
      const { exit, report } = await withFake(planted, () =>
        executeRealCase(
          'run',
          {
            configPath: configSaude,
            g3Path: g3,
            datasetPath,
            dataDir,
            repoRoot,
            powerPlan: realPowerPlan,
            idempotencyKey: 'caso-real-teste-zdr-ok',
            recapPath,
          },
          { runner, gitStatus: () => GIT_OK_VALIDADO, now: () => NOW },
        ),
      );
      expect(exit, JSON.stringify(report.errors)).toBe(EXIT.OK);
      expect(report.g3.status).toBe('aprovado');
      expect(report.lgpd).toMatchObject({ area: 'saude', sensivel: true });
      expect(report.lgpd?.modelos.every((m) => Array.isArray(m.rota) && m.rota.length > 0)).toBe(true);

      // TODA requisição de chat do fake carregou os 4 campos e a tag do modelo.
      const chats = planted.fake.chatRequests();
      expect(chats.length).toBeGreaterThan(0);
      for (const req of chats) {
        const provider = req.body?.provider as { zdr?: unknown; data_collection?: unknown; allow_fallbacks?: unknown; only?: unknown } | undefined;
        expect(provider, `${req.model}: provider ausente`).toBeTruthy();
        expect(provider?.zdr).toBe(true);
        expect(provider?.data_collection).toBe('deny');
        expect(provider?.allow_fallbacks).toBe(false);
        expect(Array.isArray(provider?.only)).toBe(true);
        expect(provider?.only).toEqual([REAL_CASE_ZDR_TAGS[req.model]]);
      }
      // Nenhum pedido a modelo fora da allowlist (juiz/datagen não são chamados).
      expect(planted.counts().callsByModel[REAL_CASE_MODELS.judge]).toBeUndefined();
      expect(planted.counts().callsByModel[REAL_CASE_MODELS.datagen]).toBeUndefined();
    } finally {
      restore();
    }
  }, 240_000);
});

// ---------------------------------------------------------------------------
// 5. Cenário 5 — sessão sem promoção → categoria certa, com poder calculado
// ---------------------------------------------------------------------------

describe('V2 — primeiro caso real com fake (sem gasto real)', () => {
  it('sem promoção + poder 93%: "sem ganho detectável acima de 15 pp", replay exit 0, recap sem dado do conjunto', async () => {
    const planted = createPlantedRealCase({ expectedByIndex: EXPECTED_BY_INDEX, effectPp: 0 });
    const runner = createInProcessRunner();
    const g3 = writeG3('sem-ganho');
    const recapPath = path.join(repoRoot, 'recaps', 'caso-real-2026-12-14.md');
    const { exit, report } = await withFake(planted, () =>
      executeRealCase(
        'run',
        {
          configPath: configLivre,
          g3Path: g3,
          datasetPath,
          dataDir,
          repoRoot,
          powerPlan: realPowerPlan,
          idempotencyKey: 'caso-real-teste-sem-ganho',
          recapPath,
        },
        { runner, gitStatus: () => GIT_OK_SEM_GANHO, now: () => NOW },
      ),
    );
    expect(exit, JSON.stringify(report.errors)).toBe(EXIT.OK);
    expect(report.ok).toBe(true);

    // Categoria e evidência (poder calculado pelo F1, não recalculado no harness).
    expect(report.outcome?.categoria).toBe('sem-ganho-detectavel');
    expect(report.outcome?.rotulo).toBe('sem ganho detectável acima de 15 pp');
    expect(report.power?.pValidar).toBe(realPowerPlan.pValidar);
    expect(report.power?.pValidar).toBeGreaterThanOrEqual(TARGET_POWER);
    expect(report.outcome?.evidencia).toMatchObject({
      n: 300,
      targetDeltaPp: 15,
      pValidar: realPowerPlan.pValidar,
      metaPValidar: TARGET_POWER,
      promocoesNoGate: 0,
      championChanged: false,
      reportVerdict: 'sem-mudanca',
      holdoutSkipReason: 'no-change',
    });

    // Sessão: sem promoção, sem holdout, motivo gravado; 2 runs (iterações 0 e 1).
    expect(report.session?.status).toBe('finished');
    expect(report.session?.promotions).toBe(0);
    expect(report.session?.holdout).toBeNull();
    expect(report.session?.holdoutSkipReason).toBe('no-change');
    expect(report.holdout?.consultas).toBe(0);
    expect(report.holdout?.ok).toBe(true);
    expect(report.session?.runs).toHaveLength(2);
    expect(report.replay?.ok).toBe(true);
    expect(report.replay?.runs).toBe(2);
    for (const r of report.session!.runs) {
      expect(r.exit).toBe(0);
      expect(r.identical).toBe(true);
      expect(r.costUsd).toBe(0);
    }

    // Custo real capturado ao lado do previsto; o teto aprovado e o teto da
    // faixa são respeitados (o piso prior pode ficar acima do real: 'abaixo').
    expect(report.dryRun?.estimate?.low).toBeGreaterThan(0);
    expect(report.dryRun?.estimate?.high).toBeGreaterThan(report.dryRun!.estimate!.low);
    expect(report.cost?.ok).toBe(true);
    // Medido: com respostas curtas o real cai abaixo do piso da faixa prior
    // (conservadora); o harness registra 'abaixo' como aviso — nunca estouro.
    expect(['dentro', 'abaixo']).toContain(report.cost?.posicao);
    expect(report.cost?.real).toBeGreaterThan(0);
    expect(report.cost?.real).toBeLessThanOrEqual(report.cost!.teto!);
    expect(report.cost?.real).toBeLessThanOrEqual(report.cost!.previstoHigh!);
    expect(report.cost?.real).toBeCloseTo(report.session!.totalCostUsd, 8);

    // Relatório de ciclos e recap agregado.
    expect(report.session?.report?.verdict).toBe('sem-mudanca');
    expect(report.session?.report?.noChange).not.toBeNull();
    expect(['significance', 'min-gain', 'no-gain', 'power']).toContain((report.session?.report?.noChange as { cause?: string })?.cause);
    const recap = readFileSync(recapPath, 'utf-8');
    expect(recap).toContain('sem ganho detectável acima de 15 pp');
    expect(recap).toContain('P(validar)');
    expect(recap).toContain(report.session!.id);
    expect(recap).toContain('replay');
    expect(recap).toContain('## Checklist (V2 — §7)');
    // Nenhum dado do conjunto, nome ou resposta no recap/repo.
    expect(recap).not.toContain('PLANTADO-C');
    expect(recap).not.toContain('Contexto sintético');
    expect(recap).not.toContain('dona@exemplo.invalid');
    expect(recap).not.toContain('Dona do Caso');
    expect(recap).not.toContain(datasetPath);
    expect(report.git?.ok, JSON.stringify(report.git?.issues)).toBe(true);
    expect(report.checks.filter((c) => c.severity === 'fail').every((c) => c.ok)).toBe(true);

    // Papéis chamados no gateway falso: só competidor, reescritor e gabarito.
    const counts = planted.counts();
    expect(counts.competitor).toBeGreaterThan(0);
    expect(counts.rewriter).toBeGreaterThan(0);
    expect(counts.reference).toBeGreaterThan(0);
    expect(counts.callsByModel[REAL_CASE_MODELS.judge]).toBeUndefined();
    expect(counts.callsByModel[REAL_CASE_MODELS.datagen]).toBeUndefined();
    expect(counts.callsByModel[REAL_CASE_MODELS.contestant]).toBe(counts.competitor);
  }, 240_000);

  // -------------------------------------------------------------------------
  // 6. Categoria "validado": efeito plantado +30 pp na marca `cot`
  // -------------------------------------------------------------------------

  it('promoção validada em holdout: categoria "validado", holdout consultado UMA vez, replay exit 0', async () => {
    const planted = createPlantedRealCase({ expectedByIndex: EXPECTED_BY_INDEX, effectPp: 30 });
    const runner = createInProcessRunner();
    const g3 = writeG3('validado');
    const recapPath = path.join(repoRoot, 'recaps', 'caso-real-2026-12-14-validado.md');
    const { exit, report } = await withFake(planted, () =>
      executeRealCase(
        'run',
        {
          configPath: configLivre,
          g3Path: g3,
          datasetPath,
          dataDir,
          repoRoot,
          powerPlan: realPowerPlan,
          idempotencyKey: 'caso-real-teste-validado',
          recapPath,
        },
        { runner, gitStatus: () => GIT_OK_VALIDADO, now: () => NOW },
      ),
    );
    expect(exit, JSON.stringify(report.errors)).toBe(EXIT.OK);
    expect(report.ok).toBe(true);
    expect(report.outcome?.categoria).toBe('validado');
    expect(report.outcome?.rotulo).toBe('validado em holdout');
    expect(report.outcome?.evidencia).toMatchObject({ fonte: 'sessionConfirmationText', reportSource: 'holdout' });
    expect(report.session?.holdout).not.toBeNull();
    expect((report.session!.holdout as { gain?: number }).gain).toBeGreaterThan(0);
    expect((report.session!.holdout as { regressed?: boolean }).regressed).toBe(false);
    expect(report.session?.promotions).toBeGreaterThanOrEqual(1);
    expect(report.session?.championChanged).toBe(true);
    expect(report.session?.confirmation).toContain('validado em holdout');

    // Holdout consultado UMA única vez (run de iteração extra) e replay exit 0
    // nas 4 runs: 2 iterações + reavaliação limpa + holdout.
    expect(report.holdout?.consultas).toBe(1);
    expect(report.holdout?.ok).toBe(true);
    expect(report.replay?.ok).toBe(true);
    expect(report.replay?.runs).toBe(4);
    for (const r of report.session!.runs) {
      expect(r.exit, `replay ${r.id}`).toBe(0);
      expect(r.identical).toBe(true);
      expect(r.costUsd).toBe(0);
    }
    expect(report.session?.report?.verdict).toBe('melhorou');
    expect(report.cost?.ok).toBe(true);
    expect(report.cost?.real).toBeLessThanOrEqual(report.cost!.previstoHigh!);

    // Recap: categoria + números, sem dado do conjunto.
    const recap = readFileSync(recapPath, 'utf-8');
    expect(recap).toContain('validado em holdout');
    expect(recap).toContain('holdout');
    expect(recap).not.toContain('PLANTADO-C');
    expect(recap).not.toContain(datasetPath);
    expect(recap).not.toContain('Dona do Caso');
    expect(report.git?.ok, JSON.stringify(report.git?.issues)).toBe(true);
    expect(report.checks.filter((c) => c.severity === 'fail').every((c) => c.ok)).toBe(true);
  }, 240_000);
});

// ---------------------------------------------------------------------------
// 7. "Nenhum dado do conjunto entra no git" + template do recap
// ---------------------------------------------------------------------------

describe('V2 — dados do conjunto fora do git e template do recap', () => {
  it('changedPathsFromPorcelain entende ??, M, renomeações e espaços', () => {
    const status = ['?? recaps/caso-real-2026-12-14.md', ' M docs/guia.md', 'R  old.txt -> recaps/x.md', ''].join('\n');
    expect(changedPathsFromPorcelain(status)).toEqual(['recaps/caso-real-2026-12-14.md', 'docs/guia.md', 'recaps/x.md']);
  });

  it('auditNoDatasetInGit: dataset/data-dir dentro do repo, git status suspeito e recap com texto do conjunto', () => {
    const fakeRepo = path.join(tmpRoot, 'repo-audit');
    const fakeData = path.join(tmpRoot, 'data-audit');
    const fora = path.join(tmpRoot, 'dados-audit.csv');
    mkdirSync(fakeRepo, { recursive: true });
    mkdirSync(fakeData, { recursive: true });
    writeFileSync(fora, 'id,pergunta\n1,Qual o prazo?\n');
    const datasetTexts = collectDatasetTexts([
      {
        id: 'a',
        title: 't',
        tier: 'mft',
        question: 'Qual o prazo para trocar o produto com defeito?',
        productContext: 'Loja de eletrodomésticos; troca em até 30 dias com nota fiscal.',
        maxTokens: 100,
        origin: 'import',
        createdAt: NOW.toISOString(),
      } as never,
    ]);

    // Caminho limpo: dataset e data-dir fora; só o recap no status.
    const ok = auditNoDatasetInGit({
      repoRoot: fakeRepo,
      dataDir: fakeData,
      datasetPaths: [fora],
      recapPath: path.join(fakeRepo, 'recaps', 'caso-real-2026-12-14.md'),
      recapText: 'Números agregados: n=300, ganho +12,3 p.p.',
      datasetTexts,
      gitStatus: () => '?? recaps/caso-real-2026-12-14.md\n',
    });
    expect(ok.ok, JSON.stringify(ok.issues)).toBe(true);
    expect(ok.arquivosAlterados).toEqual(['recaps/caso-real-2026-12-14.md']);

    // Dataset dentro do repo → recusa.
    const dentro = path.join(fakeRepo, 'dados.csv');
    writeFileSync(dentro, 'id,pergunta\n1,x\n');
    const datasetNoRepo = auditNoDatasetInGit({
      repoRoot: fakeRepo,
      dataDir: fakeData,
      datasetPaths: [dentro],
      recapText: 'x',
      datasetTexts: [],
      gitStatus: () => '',
    });
    expect(datasetNoRepo.ok).toBe(false);
    expect(datasetNoRepo.issues.join(' ')).toMatch(/conjunto dentro do repositório/);

    // Data-dir dentro do repo → recusa.
    const dataNoRepo = auditNoDatasetInGit({
      repoRoot: fakeRepo,
      dataDir: path.join(fakeRepo, 'data'),
      datasetPaths: [fora],
      recapText: 'x',
      datasetTexts: [],
      gitStatus: () => '',
    });
    expect(dataNoRepo.ok).toBe(false);
    expect(dataNoRepo.issues.join(' ')).toMatch(/data-dir dentro do repositório/);

    // git status com caminho de dado → recusa.
    const statusSujo = auditNoDatasetInGit({
      repoRoot: fakeRepo,
      dataDir: fakeData,
      datasetPaths: [fora],
      recapText: 'x',
      datasetTexts: [],
      gitStatus: () => '?? data/casos-reais.csv\n M library/caso-real/item.json\n',
    });
    expect(statusSujo.ok).toBe(false);
    expect(statusSujo.issues.length).toBeGreaterThanOrEqual(2);

    // Recap contendo texto de cenário → recusa (sem vazar o texto no relatório).
    const leak = auditNoDatasetInGit({
      repoRoot: fakeRepo,
      dataDir: fakeData,
      datasetPaths: [fora],
      recapText: 'Resumo: Qual o prazo para trocar o produto com defeito? n=300',
      datasetTexts,
      gitStatus: () => '?? recaps/caso-real-2026-12-14.md\n',
    });
    expect(leak.ok).toBe(false);
    expect(leak.issues.join(' ')).toMatch(/recap contém texto do conjunto \(campo question/);
    expect(leak.issues.join(' ')).not.toContain('Qual o prazo');
  });

  it('recapLeaksDataset acusa só campos presentes no recap', () => {
    const texts = [
      { field: 'question', text: 'Pergunta sintética do conjunto com mais de vinte caracteres?' },
      { field: 'productContext', text: 'Contexto sintético do conjunto com mais de vinte caracteres.' },
    ];
    const recap = '## Resultado\nsem ganho detectável acima de 15 pp; n=300.';
    expect(recapLeaksDataset(recap, texts)).toEqual([]);
    const vazado = `${recap}\n${texts[0]!.text}`;
    expect(recapLeaksDataset(vazado, texts)).toEqual([{ field: 'question', length: texts[0]!.text.length }]);
  });

  it('analyzeLibrary: piso de 200, âncoras, rótulos, curadoria e duplicatas', () => {
    const item = (i: number) => {
      const base = {
        id: `x-${i}`,
        title: `t-${i}`,
        tier: 'mft',
        question: `Pergunta ${i}?`,
        productContext: 'ctx',
        maxTokens: 100,
        expected: REAL_CASE_LABELS[i % 3],
        labelSet: [...REAL_CASE_LABELS],
        origin: 'import' as const,
        createdAt: NOW.toISOString(),
      };
      return {
        ...base,
        state: 'aprovado' as const,
        reviewer: REVIEWER,
        contentHash: computeContentHash(base as never),
      } as never;
    };
    const itens = Array.from({ length: 25 }, (_, i) => item(i));
    const sel = itens.map((it) => ({ id: (it as { id: string }).id, expected: (it as { expected: string }).expected }));
    const ok = analyzeLibrary({ profile: 'p', items: itens, stages: sel });
    // Com 25 itens só as duas recusas de piso (< 200) aparecem; curadoria,
    // âncoras e rótulos estão OK.
    expect(ok.issues).toHaveLength(2);
    expect(ok.issues.every((i) => i.includes('< 200'))).toBe(true);
    expect(ok.report).toMatchObject({ total: 25, selected: 25, selectedApproved: 25, selectedLabeled: 25, anchored: 25 });
    expect(Object.fromEntries(ok.report.labels.map((l) => [l.label, l.count]))).toEqual({ sim: 9, nao: 8, parcial: 8 });

    const semAprov = analyzeLibrary({ profile: 'p', items: itens, stages: sel.slice(0, 20) });
    expect(semAprov.issues.join(' ')).toMatch(/< 200/);
    // Itens com `reference` (ancorados) mas sem `expected`: o F1 precisa do
    // rótulo; o harness recusa a seleção sem rótulo.
    const semRotulo = analyzeLibrary({
      profile: 'p',
      items: itens.map((it) => ({ ...(it as object), expected: undefined, reference: 'Resposta de referência.' })) as never[],
      stages: sel,
    });
    expect(semRotulo.issues.join(' ')).toMatch(/sem `expected`/);
    // curadoria: item sem contentHash atual não é aprovado de verdade.
    const semHash = itens.map((it) => ({ ...(it as object), contentHash: undefined })) as never[];
    const semCuradoria = analyzeLibrary({ profile: 'p', items: semHash, stages: sel });
    expect(semCuradoria.issues.join(' ')).toMatch(/curadoria:/);
    expect(semCuradoria.reviewers.size).toBe(0);
  });

  it('template recaps/caso-real-TEMPLATE.md existe com G3, checklist e as três categorias', () => {
    const md = readFileSync(TEMPLATE_MD, 'utf-8');
    for (const termo of [
      'caso-real-g3@1',
      'conjunto',
      'areaLgpd',
      'promptInicial',
      'ganhoAlvoPp',
      'orcamentoUsd',
      'tetoDiarioUsd',
      'aprovacaoItens',
      'validado',
      'sem ganho detectável acima de X pp',
      'sem poder para concluir',
      'holdout',
      'replay',
      'git status',
      '200',
      'G3',
    ]) {
      expect(md, `template sem "${termo}"`).toContain(termo);
    }
    // O template também é o checklist do dono: não pode mandar commitar dado.
    expect(md).toMatch(/não commit|Não commit/i);
  });
});
