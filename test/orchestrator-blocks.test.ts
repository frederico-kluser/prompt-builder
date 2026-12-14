// F5 — ORQUESTRADOR EM BLOCOS COM GANCHO DE PARADA (Node e SPA, espelhados).
//
// Cobre:
//   • teste dourado: single-block (default) com record e eventos IDÊNTICOS aos
//     de antes da refatoração, nos 3 modos (compare/variation/training), Node e web;
//   • stop após o 1º de 3 blocos => 4 completas, 8 `skipped: 'early-stop'`,
//     run `finished` (o "completed" do ROADMAP) com `stoppedAfterBlock: 0`;
//   • skipped fora de placar/médias/judgeScore/finais; finais só nas completas;
//   • drop de competidor => sem célula nos blocos seguintes (`skipped:
//     'eliminated'`), fora das finais, no placar como eliminado e com etapas rodadas;
//   • orçamento por bloco (porta suave e BudgetExceeded no 2º bloco => exit 7);
//   • cancelamento no 2º bloco => RunCancelled sobe, nada do bloco entra no placar;
//   • `runs resume`: retoma o bloco interrompido sem reexecutar etapa completa e
//     respeita `stoppedAfterBlock` já gravado;
//   • NDJSON (`block.started`/`block.finished`), `normalizeRunRecord` e artefato.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  planResume,
  resumeToCompletion,
  runToCompletion as runNode,
} from '../src/orchestrator.js';
import {
  cancelRun,
  resumeRun,
  runToCompletion as runWeb,
} from '../web/src/engine/orchestrator.js';
import { loadIdbCallJournal } from '../web/src/engine/callJournal.js';
import { subscribe as subscribeNode } from '../src/events.js';
import { subscribeRun as subscribeWeb } from '../web/src/engine/events.js';
import { getDataDir, loadCallJournal, loadRun, setDataDir } from '../src/storage.js';
import { FakeIdb } from './fakeIndexedDb.js';
import { setIdbFactory } from '../web/src/idb.js';
import { resetStorageHealth } from '../web/src/storageHealth.js';
import { RunCancelled } from '../src/budget.js';
import { exitFor } from '../src/cli/commands/run.js';
import { EXIT } from '../src/cli/output.js';
import { normalizeRunRecord } from '../src/normalize.js';
import { buildRunArtifact } from '../src/runArtifact.js';
import { emitRunEvent } from '../src/cli/ndjson.js';
import { estimateInputFromConfig, estimateRunCost } from '../src/estimate.js';
import { parseModelsPayload, type FetchLike } from '../src/openrouter.js';
import { catalogItem } from './fakeOpenRouter.js';
import type { BlockDecision, BlockEvidence, BlockPolicy } from '../src/engine/blockPolicy.js';
import type { RunConfig, RunEvent, RunRecord, StageRecord } from '../src/types.js';
import {
  BLOCK_KEY,
  FAKE_MODELS,
  GOLDEN_RUN_IDS,
  abortableFetch,
  blockFake,
  blockFakeHeld,
  blocksConfig,
  canonicalEvents,
  goldenModeSpec,
  goldenStartOpts,
  normalizeGolden,
  withFakeGateway,
} from './support/blockFixtures.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const GOLDEN = JSON.parse(readFileSync(join(ROOT, 'test', 'fixtures', 'orchestrator-blocks-golden.json'), 'utf8')) as Record<
  string,
  { record: unknown; events: unknown[]; eventTypes: string[] }
>;

type Engine = 'node' | 'web';
const ENGINES: ReadonlyArray<readonly [string, Engine]> = [
  ['Node', 'node'],
  ['SPA', 'web'],
];

let rootTmp: string;
let dirAnterior: string;
let silencio: Array<{ mockRestore(): void }> = [];

beforeAll(() => {
  rootTmp = mkdtempSync(join(tmpdir(), 'pb-f5-blocks-'));
  dirAnterior = getDataDir();
  setDataDir(rootTmp);
  silencio = [
    vi.spyOn(console, 'log').mockImplementation(() => undefined),
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});
afterAll(() => {
  silencio.forEach((s) => s.mockRestore());
  setDataDir(dirAnterior);
  rmSync(rootTmp, { recursive: true, force: true });
});
afterEach(() => {
  setIdbFactory(undefined);
});

function freshNodeDir(): string {
  const d = join(rootTmp, `node-${randomUUID()}`);
  mkdirSync(d, { recursive: true });
  setDataDir(d);
  return d;
}

function freshWebIdb(): FakeIdb {
  const idb = new FakeIdb();
  setIdbFactory(idb.factory);
  resetStorageHealth();
  return idb;
}

function firstDiff(a: unknown, b: unknown, path = '$'): string | null {
  if (a === b) return null;
  if (typeof a === 'number' && typeof b === 'number') {
    // Somas de custo em ponto flutuante variam nos últimos bits conforme a
    // ordem de término das chamadas paralelas; tolerância de 1e-9 relativa.
    return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))
      ? null
      : `${path}: ${a} != ${b}`;
  }
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return `${path}: ${JSON.stringify(a)?.slice(0, 240)} != ${JSON.stringify(b)?.slice(0, 240)}`;
  }
  const aa = a as Record<string, unknown>;
  const bb = b as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(aa), ...Object.keys(bb)])];
  for (const k of keys) {
    const d = firstDiff(aa[k], bb[k], `${path}.${k}`);
    if (d) return d;
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) {
    return `${path}.length: ${a.length} != ${b.length}`;
  }
  return null;
}

async function esperar(cond: () => boolean | Promise<boolean>, ms = 10_000, oque = 'condição'): Promise<void> {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error(`${oque} não chegou a tempo`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** Roda uma config no motor escolhido, com data-dir/IDB novos e captura os eventos. */
async function rodar(
  engine: Engine,
  cfg: RunConfig,
  opts: Record<string, unknown>,
  fetch: FetchLike,
  runId = randomUUID(),
): Promise<{ record: RunRecord; events: RunEvent[] }> {
  if (engine === 'node') freshNodeDir();
  else freshWebIdb();
  const events: RunEvent[] = [];
  const unsub =
    engine === 'node'
      ? subscribeNode(runId, (e) => events.push(JSON.parse(JSON.stringify(e))))
      : subscribeWeb(runId, (e) => events.push(JSON.parse(JSON.stringify(e))));
  try {
    const rec = await withFakeGateway(fetch, () =>
      engine === 'node'
        ? runNode(cfg, BLOCK_KEY, { runId, ...opts } as never)
        : (runWeb(cfg as never, BLOCK_KEY, { runId, ...opts } as never) as unknown as Promise<RunRecord>),
    );
    return { record: rec, events };
  } finally {
    unsub();
  }
}

function policy(
  blocks: number[][],
  after: (ev: BlockEvidence) => BlockDecision,
  id = 'teste-blocos',
): BlockPolicy {
  return { id, plan: () => blocks, afterBlock: after };
}

const BLOCOS_3x4 = [
  [0, 1, 2, 3],
  [4, 5, 6, 7],
  [8, 9, 10, 11],
];
const CONTINUAR_3x4 = policy(BLOCOS_3x4, () => ({ action: 'continue' }));
const PARAR_APOS_0 = policy(BLOCOS_3x4, (ev) => (ev.blockIndex === 0 ? { action: 'stop' } : { action: 'continue' }));

const BLOCK_EVENT_TYPES = (events: readonly RunEvent[]): string[] =>
  events.map((e) => e.type).filter((t) => t.startsWith('block.'));
const blocksOf = (events: readonly RunEvent[]): RunEvent[] => events.filter((e) => e.type.startsWith('block.'));
const judgedIndexes = (events: readonly RunEvent[]): number[] =>
  events.filter((e) => e.type === 'stage.judged').map((e) => (e as { stageIndex: number }).stageIndex);

// ===========================================================================
// 1. Teste dourado — single-block idêntico ao de antes da refatoração
// ===========================================================================

describe('F5 — teste dourado (single-block, 3 modos, Node e web)', () => {
  for (const mode of ['compare', 'variation', 'training'] as const) {
    for (const [nome, engine] of ENGINES) {
      it(`${mode}/${nome}: record e sequência de eventos idênticos ao dourado, sem eventos block.*`, async () => {
        const runId = GOLDEN_RUN_IDS[mode];
        if (engine === 'node') freshNodeDir();
        else freshWebIdb();
        const spec = goldenModeSpec(mode);
        const events: RunEvent[] = [];
        const unsub =
          engine === 'node'
            ? subscribeNode(runId, (e) => events.push(JSON.parse(JSON.stringify(e))))
            : subscribeWeb(runId, (e) => events.push(JSON.parse(JSON.stringify(e))));
        try {
          const fake = blockFake();
          const opts = goldenStartOpts(spec, runId);
          const rec = await withFakeGateway(fake.fetch, () =>
            engine === 'node'
              ? runNode(spec.config, BLOCK_KEY, opts as never)
              : (runWeb(spec.config as never, BLOCK_KEY, opts as never) as unknown as Promise<RunRecord>),
          );
          const got = normalizeGolden(rec, events);
          const exp = GOLDEN[`${mode}-${engine}`];
          expect(firstDiff(got.record, exp.record, '$.record')).toBeNull();
          // A ordem entre etapas irmãs (paralelas) varia com o agendador também
          // antes da refatoração; comparamos a sequência CANÔNICA (causal).
          expect(firstDiff(canonicalEvents(got.events), canonicalEvents(exp.events), '$.events')).toBeNull();
          expect(BLOCK_EVENT_TYPES(events)).toEqual([]);
          expect(exp.events.some((e) => (e as { type: string }).type.startsWith('block.'))).toBe(false);
        } finally {
          unsub();
        }
      });
    }
  }

  it('single-block explícito (10 etapas): 10 completas, afterBlock 1×, nenhum evento block.*', async () => {
    const evs: BlockEvidence[] = [];
    const pol = policy([[0, 1, 2, 3, 4, 5, 6, 7, 8, 9]], (ev) => {
      evs.push(ev);
      return { action: 'continue' };
    });
    const cfg = blocksConfig(10);
    const { record, events } = await rodar('node', cfg, { blockPolicy: pol }, blockFake().fetch);
    expect(record.status, record.error).toBe('finished');
    expect(record.stages).toHaveLength(10);
    for (const st of record.stages) {
      expect(st.referenceJudge, `etapa ${st.index}`).toBeDefined();
      expect(st.incomplete).toBeFalsy();
      expect(st.skipped).toBeUndefined();
    }
    expect(blocksOf(events)).toEqual([]);
    expect(evs).toHaveLength(1);
    expect(evs[0].blockIndex).toBe(0);
    expect(evs[0].blocksTotal).toBe(1);
    expect(evs[0].completedStages).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

// ===========================================================================
// 2. stop após o 1º bloco — 4 completas, 8 skipped, status terminal de sucesso
// ===========================================================================

describe('F5 — stop após o 1º de 3 blocos', () => {
  for (const [nome, engine] of ENGINES) {
    it(`${nome}: 4 etapas completas, 8 skipped, finished + stoppedAfterBlock 0; fora do placar/médias/finais`, async () => {
      const cfg = blocksConfig(12);
      const fake = blockFake();
      const { record, events } = await rodar(engine, cfg, { blockPolicy: PARAR_APOS_0 }, fake.fetch);
      expect(record.status, record.error).toBe('finished');
      expect(record.stoppedAfterBlock).toBe(0);

      // 4 completas (0..3) + 8 skipped (4..11)
      for (const i of [0, 1, 2, 3]) {
        const st = record.stages[i];
        expect(st.skipped, `etapa ${i}`).toBeUndefined();
        expect(st.incomplete, `etapa ${i}`).toBeFalsy();
        expect(st.responses).toHaveLength(2);
        expect(st.referenceJudge, `etapa ${i} sem veredito`).toBeDefined();
      }
      for (let i = 4; i < 12; i++) {
        const st = record.stages[i];
        expect(st.skipped, `etapa ${i}`).toBe('early-stop');
        expect(st.incomplete, `etapa ${i} não é incomplete`).toBeFalsy();
        expect(st.judge, `etapa ${i} não julgada`).toBeUndefined();
        expect(st.responses, `etapa ${i} sem resposta`).toEqual([]);
      }

      // Placar/médias só das 4 completas (fake/a resolve, fake/b parcial).
      expect(record.scoreboard).toEqual({ 'fake/a': 4, 'fake/b': 0 });
      expect(record.judgeScoreByContestant).toEqual({ 'fake/a': 100, 'fake/b': 50 });
      expect(record.completeness?.n).toBe(4);
      expect(record.completeness?.byContestant['fake/a']?.nEfetivo).toBe(4);
      expect(record.itemSaturation?.items).toHaveLength(4);
      // Piso de n (4 < 5) não rebaixa para inconclusive; integridade real é verificada.
      expect(record.verdictIntegrity?.reasons).toEqual([]);
      expect(record.verdictIntegrity?.minJudgedScenarios).toBe(0);
      expect(record.failureCountByRole).toMatchObject({ competitor: 0, judge: 0 });

      // Finais: só nas 4 etapas completas; skipped não duelam.
      expect(record.finalists).toEqual(['fake/a', 'fake/b']);
      expect(record.stages.filter((s) => s.duels).map((s) => s.index)).toEqual([0, 1, 2, 3]);
      for (let i = 4; i < 12; i++) expect(record.stages[i].duels).toBeUndefined();

      // Eventos: 1 block.started (0) + 1 block.finished (0, stop); nenhum dos blocos 1/2.
      expect(blocksOf(events)).toMatchObject([
        { type: 'block.started', blockIndex: 0, blockCount: 3, stageIndices: [0, 1, 2, 3] },
        { type: 'block.finished', blockIndex: 0, blockCount: 3, stageIndices: [0, 1, 2, 3], action: 'stop' },
      ]);
      expect(events.filter((e) => e.type === 'block.started')).toHaveLength(1);
      expect(events.filter((e) => e.type === 'block.finished')).toHaveLength(1);
      expect(judgedIndexes(events)).toEqual([0, 1, 2, 3]);
      const posBlockFim = events.findIndex((e) => e.type === 'block.finished');
      const posFinals = events.findIndex((e) => e.type === 'finals.started');
      expect(posBlockFim).toBeGreaterThanOrEqual(0);
      expect(posFinals).toBeGreaterThan(posBlockFim);
    });
  }

  it('evidência de afterBlock: notas por cenário/competidor das etapas completas', async () => {
    const evs: BlockEvidence[] = [];
    const pol = policy(BLOCOS_3x4, (ev) => {
      evs.push(ev);
      return ev.blockIndex === 0 ? { action: 'stop' } : { action: 'continue' };
    });
    const { record } = await rodar('node', blocksConfig(12), { blockPolicy: pol }, blockFake().fetch);
    expect(record.stoppedAfterBlock).toBe(0);
    expect(evs).toHaveLength(1);
    expect(evs[0].blockIndex).toBe(0);
    expect(evs[0].blocksTotal).toBe(3);
    expect(evs[0].blockStages).toEqual([0, 1, 2, 3]);
    expect(evs[0].completedStages).toEqual([0, 1, 2, 3]);
    expect(evs[0].verdictByScenario[0]).toEqual({ 'fake/a': 'resolve', 'fake/b': 'parcial' });
    expect(evs[0].scoreByScenario[0]).toEqual({ 'fake/a': 1, 'fake/b': 0.5 });
    expect(evs[0].scoreByContestant).toEqual({ 'fake/a': 1, 'fake/b': 0.5 });
    expect(evs[0].scenariosByContestant).toEqual({ 'fake/a': 4, 'fake/b': 4 });
    expect(evs[0].eliminatedContestantIds).toEqual([]);
  });
});

// ===========================================================================
// 3. 3 blocos sem stop => mesmo placar do bloco único com a mesma seed
// ===========================================================================

describe('F5 — 3 blocos sem stop equivalem ao bloco único', () => {
  for (const [nome, engine] of ENGINES) {
    it(`${nome}: mesmo scoreboard/judgeScore/finalistas/standings`, async () => {
      const runId = randomUUID();
      const umBloco = await rodar(engine, blocksConfig(12), {}, blockFake().fetch, runId);
      const tresBlocos = await rodar(engine, blocksConfig(12), { blockPolicy: CONTINUAR_3x4 }, blockFake().fetch, runId);
      expect(umBloco.record.status, umBloco.record.error).toBe('finished');
      expect(tresBlocos.record.status, tresBlocos.record.error).toBe('finished');
      expect(tresBlocos.record.scoreboard).toEqual(umBloco.record.scoreboard);
      expect(tresBlocos.record.judgeScoreByContestant).toEqual(umBloco.record.judgeScoreByContestant);
      expect(tresBlocos.record.finalists).toEqual(umBloco.record.finalists);
      expect(tresBlocos.record.standings).toEqual(umBloco.record.standings);
      expect(tresBlocos.record.stages.map((s) => s.referenceJudge?.verdictByContestant)).toEqual(
        umBloco.record.stages.map((s) => s.referenceJudge?.verdictByContestant),
      );
      expect(blocksOf(tresBlocos.events).length).toBe(6);
      expect(blocksOf(tresBlocos.events).filter((e) => e.type === 'block.started').map((e) => (e as { blockIndex: number }).blockIndex)).toEqual([0, 1, 2]);
      expect(blocksOf(umBloco.events)).toEqual([]);
      expect(tresBlocos.record.stoppedAfterBlock).toBeUndefined();
    });
  }
});

// ===========================================================================
// 6. finais com finalists: 3 após stop => duelos só nos cenários completos
// ===========================================================================

describe('F5 — finais com finalists: 3 após stop', () => {
  for (const [nome, engine] of ENGINES) {
    it(`${nome}: finalistas 3; duelos só nas 4 etapas completas`, async () => {
      const cfg = blocksConfig(12, {
        competitorModelIds: ['fake/a', 'fake/b', 'fake/c'],
        finalists: 3,
      });
      const { record, events } = await rodar(engine, cfg, { blockPolicy: PARAR_APOS_0 }, blockFake().fetch);
      expect(record.status, record.error).toBe('finished');
      expect(record.finalists).toEqual(['fake/a', 'fake/b', 'fake/c']);
      const comDuelos = record.stages.filter((s) => s.duels).map((s) => s.index);
      expect(comDuelos).toEqual([0, 1, 2, 3]);
      for (let i = 4; i < 12; i++) expect(record.stages[i].duels).toBeUndefined();
      const dueledEvents = events.filter((e) => e.type === 'stage.dueled') as Array<{ stageIndex: number }>;
      expect(dueledEvents.map((e) => e.stageIndex).sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
      const progresso = events.filter((e) => e.type === 'duel.progress') as Array<{ done: number; total: number }>;
      expect(progresso[0]).toMatchObject({ done: 0, total: 4 });
      expect(progresso.at(-1)).toMatchObject({ done: 4, total: 4 });
      // Todos os duelos só entre as 4 etapas completas (nenhum skipped).
      for (const st of record.stages.slice(4)) expect(st.duels).toBeUndefined();
    });
  }
});

// ===========================================================================
// 7. drop de 1 competidor após o 1º bloco
// ===========================================================================

describe('F5 — drop após o 1º bloco', () => {
  for (const [nome, engine] of ENGINES) {
    it(`${nome}: competidor sem célula nos blocos seguintes, fora das finais, eliminado no placar`, async () => {
      const evs: BlockEvidence[] = [];
      const pol = policy(BLOCOS_3x4, (ev) => {
        evs.push(ev);
        return ev.blockIndex === 0 ? { action: 'continue', drop: ['fake/b'] } : { action: 'continue' };
      });
      const cfg = blocksConfig(12, {
        competitorModelIds: ['fake/a', 'fake/b', 'fake/c'],
        finalists: 3,
      });
      const { record, events } = await rodar(engine, cfg, { blockPolicy: pol }, blockFake().fetch);
      expect(record.status, record.error).toBe('finished');
      expect(record.stoppedAfterBlock).toBeUndefined();
      expect(record.eliminatedContestants).toEqual(['fake/b']);

      // Evidência do 2º bloco já traz o eliminado e as etapas completas até ali.
      expect(evs).toHaveLength(3);
      expect(evs[0].eliminatedContestantIds).toEqual([]);
      expect(evs[1].eliminatedContestantIds).toEqual(['fake/b']);
      expect(evs[1].completedStages).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      expect(evs[1].verdictByScenario[4]).toEqual({ 'fake/a': 'resolve', 'fake/c': 'nao' });
      expect(evs[1].scenariosByContestant).toEqual({ 'fake/a': 8, 'fake/b': 4, 'fake/c': 8 });

      // 1º bloco: todas as células; blocos seguintes: fake/b eliminado.
      for (const i of [0, 1, 2, 3]) {
        const st = record.stages[i];
        expect(st.skipped).toBeUndefined();
        expect(st.skippedContestants).toBeUndefined();
        expect(st.responses.map((r) => r.contestantId).sort()).toEqual(['fake/a', 'fake/b', 'fake/c']);
        expect(Object.keys(st.referenceJudge?.verdictByContestant ?? {}).sort()).toEqual(['fake/a', 'fake/b', 'fake/c']);
      }
      for (let i = 4; i < 12; i++) {
        const st = record.stages[i];
        expect(st.skipped, `etapa ${i} não é skipped (vale para os demais)`).toBeUndefined();
        expect(st.incomplete, `etapa ${i}`).toBeFalsy();
        expect(st.skippedContestants, `etapa ${i}`).toEqual({ 'fake/b': 'eliminated' });
        expect(st.responses.map((r) => r.contestantId).sort()).toEqual(['fake/a', 'fake/c']);
        expect(st.responses.some((r) => r.contestantId === 'fake/b')).toBe(false);
        expect(st.referenceJudge?.verdictByContestant['fake/b']).toBeUndefined();
        expect(st.referenceJudge?.verdictByContestant['fake/a']).toBe('resolve');
        expect(st.referenceJudge?.verdictByContestant['fake/c']).toBe('nao');
        expect(st.judge?.rankedContestantIds).not.toContain('fake/b');
      }

      // Finais sem o eliminado; duelos só entre os ativos.
      expect(record.finalists).toEqual(['fake/a', 'fake/c']);
      expect(record.finalists).not.toContain('fake/b');
      for (const st of record.stages) {
        for (const d of st.duels?.duels ?? []) {
          expect(d.a).not.toBe('fake/b');
          expect(d.b).not.toBe('fake/b');
        }
      }

      // Placar: eliminado marcado + etapas rodadas; demais rodaram todas.
      const rowB = record.standings?.find((r) => r.id === 'fake/b');
      expect(rowB).toMatchObject({ eliminated: true, stagesRun: 4 });
      const rowA = record.standings?.find((r) => r.id === 'fake/a');
      const rowC = record.standings?.find((r) => r.id === 'fake/c');
      expect(rowA).toMatchObject({ stagesRun: 12 });
      expect(rowA?.eliminated).toBeUndefined();
      expect(rowC).toMatchObject({ stagesRun: 12 });
      expect(record.standings).toHaveLength(3);

      // Médias: fake/b só nas 4 etapas em que rodou; ativos nas 12.
      expect(record.judgeScoreByContestant).toEqual({ 'fake/a': 100, 'fake/b': 50, 'fake/c': 0 });
      expect(record.verdictIntegrity?.judgedScenariosByContestant).toEqual({ 'fake/a': 12, 'fake/b': 4, 'fake/c': 12 });
      expect(record.verdictIntegrity?.reasons).toEqual([]);

      // Eventos de bloco: 3 blocos; drop no fim do 1º.
      expect(blocksOf(events)).toMatchObject([
        { type: 'block.started', blockIndex: 0 },
        { type: 'block.finished', blockIndex: 0, action: 'continue', drop: ['fake/b'] },
        { type: 'block.started', blockIndex: 1 },
        { type: 'block.finished', blockIndex: 1, action: 'continue' },
        { type: 'block.started', blockIndex: 2 },
        { type: 'block.finished', blockIndex: 2, action: 'continue' },
      ]);
    });
  }
});

// ===========================================================================
// 4. orçamento por bloco: porta suave e BudgetExceeded no 2º bloco (exit 7)
// ===========================================================================

describe('F5 — orçamento por bloco', () => {
  for (const [nome, engine] of ENGINES) {
    it(`${nome}: BudgetExceeded no 2º bloco => 1º íntegro, 2º/3º incomplete, exit 7`, async () => {
      const cfg = blocksConfig(12, { budgetUsd: 0.9 });
      // Catálogo barato (projeção minúscula) × custo real alto: a porta suave
      // deixa o 2º bloco começar e o teto duro estoura no meio dele.
      const fake = blockFake({ cost: 0.05 });
      const { record, events } = await rodar(engine, cfg, { blockPolicy: CONTINUAR_3x4 }, fake.fetch);
      expect(record.status).toBe('aborted');
      expect(record.stoppedReason).toBe('budget');
      expect(record.budgetExhausted).toBe(true);
      expect(exitFor(record.stoppedReason, record.budgetExhausted, record.status)).toBe(EXIT.BUDGET);
      // 1º bloco íntegro no placar.
      for (const i of [0, 1, 2, 3]) {
        expect(record.stages[i].incomplete, `etapa ${i}`).toBeFalsy();
        expect(record.stages[i].referenceJudge, `etapa ${i}`).toBeDefined();
      }
      expect(record.scoreboard).toEqual({ 'fake/a': 4, 'fake/b': 0 });
      // 2º bloco cortado + 3º bloco não executado, ambos `incomplete: budget`.
      for (let i = 4; i < 12; i++) {
        expect(record.stages[i].incomplete, `etapa ${i}`).toBe(true);
        expect(record.stages[i].incompleteReason, `etapa ${i}`).toBe('budget');
        expect(record.stages[i].judge, `etapa ${i} sem veredito`).toBeUndefined();
      }
      // Eventos: bloco 2 começou e não terminou; bloco 3 nunca começou.
      const started = events.filter((e) => e.type === 'block.started') as Array<{ blockIndex: number }>;
      const finished = events.filter((e) => e.type === 'block.finished') as Array<{ blockIndex: number; action: string }>;
      expect(started.map((e) => e.blockIndex)).toEqual([0, 1]);
      expect(finished).toMatchObject([{ blockIndex: 0, action: 'continue' }]);
      expect(judgedIndexes(events)).toEqual([0, 1, 2, 3]);
    });

    it(`${nome}: porta suave do 2º bloco corta o bloco sem começar (incomplete budget, exit 7)`, async () => {
      const cfgBase = blocksConfig(12);
      const models = parseModelsPayload({ data: FAKE_MODELS.map((id) => catalogItem(id, 1e-6, 1e-6)) });
      const est = estimateRunCost(
        estimateInputFromConfig(cfgBase, { contestantIds: ['fake/a', 'fake/b'] }),
        models,
        { unknownPrice: 'worst-case' },
      );
      // Montagem: orçamento cobre o G1 estimado (gabaritos, ainda que as
      // referências já venham nas customStages) e a projeção do 1º bloco; o
      // gasto real do 1º bloco (0,0016) consome a folga e o 2º bloco não cabe.
      const g1 = est.byRole.datagen + est.byRole.gabarito;
      const g2 = est.byRole.competitor + est.byRole.judge;
      const projBloco = (g2 * 4) / 12; // 4 de 12 etapas no bloco
      const budgetUsd = Math.max(g1 + 0.0001, projBloco + 0.0005);
      expect(g1, 'G1 estimado cabe no orçamento').toBeLessThanOrEqual(budgetUsd);
      expect(budgetUsd - 0.0016, 'sobra após o 1º bloco < projeção do 2º').toBeLessThan(projBloco);
      const cfg = { ...cfgBase, budgetUsd } as RunConfig;
      const fake = blockFake();
      const { record, events } = await rodar(engine, cfg, { blockPolicy: CONTINUAR_3x4 }, fake.fetch);
      expect(record.status).toBe('aborted');
      expect(record.stoppedReason).toBe('budget');
      expect(record.budgetExhausted).toBe(true);
      expect(record.stoppedAtPhase).toBe('competitors');
      expect(exitFor(record.stoppedReason, record.budgetExhausted, record.status)).toBe(EXIT.BUDGET);
      expect(record.scoreboard).toEqual({ 'fake/a': 4, 'fake/b': 0 });
      for (let i = 4; i < 12; i++) {
        expect(record.stages[i]).toMatchObject({ incomplete: true, incompleteReason: 'budget' });
        expect(record.stages[i].responses).toEqual([]);
      }
      // O 2º bloco NEM começou (porta suave antes do block.started).
      const started = events.filter((e) => e.type === 'block.started') as Array<{ blockIndex: number }>;
      expect(started.map((e) => e.blockIndex)).toEqual([0]);
      expect(events.filter((e) => e.type === 'block.finished')).toMatchObject([{ blockIndex: 0, action: 'continue' }]);
      expect(judgedIndexes(events)).toEqual([0, 1, 2, 3]);
      const budgetEv = events.find((e) => e.type === 'run.budget') as { phase: string; decision: string } | undefined;
      expect(budgetEv).toMatchObject({ phase: 'competitors', decision: 'stop' });
    });
  }
});

// ===========================================================================
// 5. cancelamento durante o 2º bloco
// ===========================================================================

describe('F5 — cancelamento durante o 2º bloco', () => {
  for (const [nome, engine] of ENGINES) {
    it(`${nome}: RunCancelled sobe (aborted/cancelled); nada do 2º bloco entra no placar`, async () => {
      const cfg = blocksConfig(12);
      const segura = blockFakeHeld({
        hold: (req) => {
          const m = /CEN-(\d+)/.exec(req.user);
          return Boolean(m && Number(m[1]) >= 4);
        },
      });
      const fetchAbortavel = abortableFetch(segura.fake);
      const runId = randomUUID();
      const events: RunEvent[] = [];
      let abortado = false;
      const acNode = engine === 'node' ? new AbortController() : undefined;
      const unsub =
        engine === 'node'
          ? subscribeNode(runId, (e) => {
              events.push(JSON.parse(JSON.stringify(e)));
              if (e.type === 'block.started' && e.blockIndex === 1 && !abortado) {
                abortado = true;
                acNode!.abort(new RunCancelled('clique no 2º bloco'));
              }
            })
          : subscribeWeb(runId, (e) => {
              events.push(JSON.parse(JSON.stringify(e)));
              if (e.type === 'block.started' && e.blockIndex === 1 && !abortado) {
                abortado = true;
                cancelRun(runId);
              }
            });
      try {
        const rec = await withFakeGateway(fetchAbortavel, () => {
          // O abort precisa chegar pelo sinal da run: no Node, `ctx.signal` é o
          // mesmo objeto que o listener aborta.
          if (engine === 'node') {
            return runNode(cfg, BLOCK_KEY, {
              runId,
              blockPolicy: CONTINUAR_3x4,
              ctx: { signal: acNode!.signal },
            } as never);
          }
          return runWeb(cfg as never, BLOCK_KEY, { runId, blockPolicy: CONTINUAR_3x4 } as never) as unknown as Promise<RunRecord>;
        });
        expect(abortado, 'cancelou no início do 2º bloco').toBe(true);
        expect(rec.status).toBe('aborted');
        expect(rec.stoppedReason).toBe('cancelled');
        expect(rec.budgetExhausted).toBeFalsy();
        expect(rec.error).toBeUndefined();
        // 1º bloco íntegro; 2º/3º fora do placar.
        for (const i of [0, 1, 2, 3]) expect(rec.stages[i].referenceJudge, `etapa ${i}`).toBeDefined();
        expect(rec.scoreboard).toEqual({ 'fake/a': 4, 'fake/b': 0 });
        for (let i = 4; i < 12; i++) {
          expect(rec.stages[i].incomplete, `etapa ${i}`).toBe(true);
          expect(rec.stages[i].incompleteReason, `etapa ${i}`).toBe('cancelled');
          expect(rec.stages[i].judge, `etapa ${i}`).toBeUndefined();
        }
        expect(judgedIndexes(events)).toEqual([0, 1, 2, 3]);
        const started = events.filter((e) => e.type === 'block.started') as Array<{ blockIndex: number }>;
        expect(started.map((e) => e.blockIndex)).toEqual([0, 1]);
        const finished = events.filter((e) => e.type === 'block.finished') as Array<{ blockIndex: number }>;
        expect(finished.map((e) => e.blockIndex)).toEqual([0]);
        expect(events.some((e) => e.type === 'finals.started')).toBe(false);
        expect(events.some((e) => e.type === 'stage.failed')).toBe(false);
      } finally {
        unsub();
        segura.release();
      }
    });
  }
});

// ===========================================================================
// 6. runs resume — retoma o bloco interrompido e respeita parada já gravada
// ===========================================================================

function questaoDe(req: { user: string }): number | undefined {
  const m = /CEN-(\d+)/.exec(req.user);
  return m ? Number(m[1]) : undefined;
}

function ordem(xs: Array<number | undefined>): number[] {
  return xs.filter((x): x is number => typeof x === 'number').sort((a, b) => a - b);
}

describe('F5 — runs resume (Node)', () => {
  it('retoma o bloco interrompido sem reexecutar as etapas completas do 1º bloco', async () => {
    freshNodeDir();
    const runId = randomUUID();
    const cfg = blocksConfig(12);
    const segura = blockFakeHeld({
      hold: (req) => {
        const i = questaoDe(req);
        return i !== undefined && i >= 4;
      },
    });
    const ac = new AbortController();
    const eventos1: RunEvent[] = [];
    const unsub1 = subscribeNode(runId, (e) => {
      eventos1.push(JSON.parse(JSON.stringify(e)));
      if (e.type === 'block.started' && e.blockIndex === 1) ac.abort(new RunCancelled('corte entre blocos'));
    });
    let rec1: RunRecord;
    try {
      rec1 = await withFakeGateway(abortableFetch(segura.fake), () =>
        runNode(cfg, BLOCK_KEY, {
          runId,
          blockPolicy: CONTINUAR_3x4,
          ctx: { signal: ac.signal },
        } as never),
      );
    } finally {
      unsub1();
      segura.release();
    }
    expect(rec1.status).toBe('aborted');
    expect(rec1.stoppedReason).toBe('cancelled');
    for (const i of [0, 1, 2, 3]) expect(rec1.stages[i].referenceJudge, `bloco 1 etapa ${i}`).toBeDefined();
    for (let i = 4; i < 12; i++) expect(rec1.stages[i].judge, `etapa ${i}`).toBeUndefined();
    expect(rec1.scoreboard).toEqual({ 'fake/a': 4, 'fake/b': 0 });
    // O journal guarda as 16 chamadas do 1º bloco (4 etapas × 2 competidores + 2 juízes).
    await expect.poll(async () => (await loadCallJournal(runId)).length, { timeout: 5_000 }).toBe(16);

    const plano = await planResume(runId);
    expect(plano.ok, !plano.ok ? plano.reason : '').toBe(true);
    if (!plano.ok) return;
    expect(plano.plan.entries).toHaveLength(16);

    const eventos2: RunEvent[] = [];
    const unsub2 = subscribeNode(runId, (e) => eventos2.push(JSON.parse(JSON.stringify(e))));
    const fake2 = blockFake();
    let rec2: RunRecord;
    try {
      rec2 = await withFakeGateway(fake2.fetch, () =>
        resumeToCompletion(plano.plan, BLOCK_KEY, { blockPolicy: CONTINUAR_3x4 } as never),
      );
    } finally {
      unsub2();
    }
    expect(rec2.status, rec2.error).toBe('finished');
    expect(rec2.id).toBe(runId);
    expect(rec2.stages).toHaveLength(12);
    for (const st of rec2.stages) {
      expect(st.error).toBeUndefined();
      expect(st.referenceJudge, `etapa ${st.index} sem veredito`).toBeDefined();
    }
    // 1º bloco RESTAURADO: mesmas respostas/juiz/finishedAt; nada reexecutado.
    for (const i of [0, 1, 2, 3]) {
      expect(rec2.stages[i].responses).toEqual(rec1.stages[i].responses);
      expect(rec2.stages[i].referenceJudge).toEqual(rec1.stages[i].referenceJudge);
      expect(rec2.stages[i].finishedAt).toBe(rec1.stages[i].finishedAt);
    }
    // Nenhuma chamada de competidor/juiz para CEN-0..3 na retomada (só duelos
    // das finais, que rodam em TODAS as etapas completas).
    const reqs2 = fake2.chatRequests();
    const comp2 = reqs2.filter((r) => r.stream);
    const juiz2 = reqs2.filter((r) => r.model === 'fake/judge' && !r.system.includes('DUELO'));
    const duel2 = reqs2.filter((r) => r.system.includes('DUELO'));
    expect(ordem(comp2.map(questaoDe))).toEqual([4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11]);
    expect(ordem(juiz2.map(questaoDe))).toEqual([4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11]);
    expect(duel2).toHaveLength(24); // 12 etapas × 2 ordens (2 finalistas)
    expect(ordem(duel2.map(questaoDe))).toEqual(
      Array.from({ length: 12 }, (_, i) => [i, i]).flat(),
    );
    // Nada de replay do bloco 1: o journal foi USADO por restauração, não por replay.
    expect(rec2.resume).toMatchObject({ attempt: 2, previousStatus: 'aborted', replayedCalls: 0 });
    expect(rec2.totalCostUsd).toBeCloseTo((32 + 24) * 0.0001, 10); // 8 etapas novas (32) + 24 duelos
    // Eventos da retomada: bloco 0 não é reemitido; blocos 1 e 2 sim.
    expect(eventos2.filter((e) => e.type === 'block.started')).toMatchObject([
      { blockIndex: 1, blockCount: 3, stageIndices: [4, 5, 6, 7] },
      { blockIndex: 2, blockCount: 3, stageIndices: [8, 9, 10, 11] },
    ]);
    expect(eventos2.filter((e) => e.type === 'block.finished')).toMatchObject([
      { blockIndex: 1, action: 'continue' },
      { blockIndex: 2, action: 'continue' },
    ]);
    expect(judgedIndexes(eventos2)).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);
    expect(eventos2.some((e) => e.type === 'competitor.finished' && e.stageIndex <= 3)).toBe(false);
    // Run concluída: journal limpo.
    expect(await loadCallJournal(runId)).toEqual([]);
  });

  it('respeita stoppedAfterBlock já gravado: não roda os blocos seguintes nem reexecuta o 1º', async () => {
    freshNodeDir();
    const runId = randomUUID();
    const cfg = blocksConfig(12);
    const segura = blockFakeHeld({ hold: (req) => req.system.includes('DUELO') });
    const ac = new AbortController();
    const eventos1: RunEvent[] = [];
    const unsub1 = subscribeNode(runId, (e) => {
      eventos1.push(JSON.parse(JSON.stringify(e)));
      if (e.type === 'finals.started') ac.abort(new RunCancelled('corte nas finais'));
    });
    let rec1: RunRecord;
    try {
      rec1 = await withFakeGateway(abortableFetch(segura.fake), () =>
        runNode(cfg, BLOCK_KEY, {
          runId,
          blockPolicy: PARAR_APOS_0,
          ctx: { signal: ac.signal },
        } as never),
      );
    } finally {
      unsub1();
      segura.release();
    }
    expect(rec1.status).toBe('aborted');
    expect(rec1.stoppedReason).toBe('cancelled');
    expect(rec1.stoppedAfterBlock).toBe(0);
    for (let i = 4; i < 12; i++) expect(rec1.stages[i].skipped).toBe('early-stop');
    expect(rec1.finalists).toEqual(['fake/a', 'fake/b']); // decidido antes do corte

    const plano = await planResume(runId);
    expect(plano.ok, !plano.ok ? plano.reason : '').toBe(true);
    if (!plano.ok) return;
    // Retomada com política que CONTINUARIA se fosse consultada: a parada
    // gravada tem de prevalecer.
    const eventos2: RunEvent[] = [];
    const unsub2 = subscribeNode(runId, (e) => eventos2.push(JSON.parse(JSON.stringify(e))));
    const fake2 = blockFake();
    let rec2: RunRecord;
    try {
      rec2 = await withFakeGateway(fake2.fetch, () =>
        resumeToCompletion(plano.plan, BLOCK_KEY, { blockPolicy: CONTINUAR_3x4 } as never),
      );
    } finally {
      unsub2();
    }
    expect(rec2.status, rec2.error).toBe('finished');
    expect(rec2.stoppedAfterBlock).toBe(0);
    for (let i = 4; i < 12; i++) {
      expect(rec2.stages[i].skipped).toBe('early-stop');
      expect(rec2.stages[i].judge).toBeUndefined();
      expect(rec2.stages[i].responses).toEqual([]);
    }
    for (const i of [0, 1, 2, 3]) {
      expect(rec2.stages[i].responses).toEqual(rec1.stages[i].responses);
      expect(rec2.stages[i].referenceJudge).toEqual(rec1.stages[i].referenceJudge);
    }
    // Nenhum bloco executado na retomada (o 1º foi restaurado; os demais skipped).
    expect(eventos2.filter((e) => e.type.startsWith('block.'))).toEqual([]);
    expect(eventos2.some((e) => e.type === 'competitor.finished' || e.type === 'stage.judged')).toBe(false);
    // Só as finais: duelos apenas nas 4 etapas completas; nada de CEN-4..11.
    const reqs2 = fake2.chatRequests();
    expect(reqs2.every((r) => r.system.includes('DUELO'))).toBe(true);
    expect(reqs2).toHaveLength(8); // 4 etapas × 2 ordens
    expect(ordem(reqs2.map(questaoDe))).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
    expect(rec2.finalists).toEqual(['fake/a', 'fake/b']);
    expect(rec2.stages.filter((s) => s.duels).map((s) => s.index)).toEqual([0, 1, 2, 3]);
    expect(rec2.stages.filter((s) => s.duels).every((s) => s.duels!.duels.length > 0)).toBe(true);
    expect(rec2.judgeScoreByContestant).toEqual({ 'fake/a': 100, 'fake/b': 50 });
  });
});

describe('F5 — runs resume (SPA)', () => {
  it('retoma o bloco interrompido no IndexedDB sem reexecutar o 1º bloco', async () => {
    const idb = freshWebIdb();
    const runId = randomUUID();
    const cfg = blocksConfig(12);
    const segura = blockFakeHeld({
      hold: (req) => {
        const i = questaoDe(req);
        return i !== undefined && i >= 4;
      },
    });
    const eventos1: RunEvent[] = [];
    const unsub1 = subscribeWeb(runId, (e) => {
      eventos1.push(JSON.parse(JSON.stringify(e)));
      if (e.type === 'block.started' && e.blockIndex === 1) cancelRun(runId);
    });
    let rec1: RunRecord;
    try {
      rec1 = await withFakeGateway(abortableFetch(segura.fake), () =>
        runWeb(cfg as never, BLOCK_KEY, { runId, blockPolicy: CONTINUAR_3x4 } as never) as unknown as Promise<RunRecord>,
      );
    } finally {
      unsub1();
      segura.release();
    }
    expect(rec1.status).toBe('aborted');
    expect(rec1.stoppedReason).toBe('cancelled');
    for (const i of [0, 1, 2, 3]) expect(rec1.stages[i].referenceJudge, `etapa ${i}`).toBeDefined();
    for (let i = 4; i < 12; i++) expect(rec1.stages[i].judge).toBeUndefined();
    await esperar(async () => (await loadIdbCallJournal(runId)).length === 16, 10_000, 'journal web com 16 chamadas');

    const eventos2: RunEvent[] = [];
    let fim: RunRecord | undefined;
    const unsub2 = subscribeWeb(runId, (e) => {
      eventos2.push(JSON.parse(JSON.stringify(e)));
      if (e.type === 'run.finished') fim = JSON.parse(JSON.stringify(e.record)) as RunRecord;
    });
    const fake2 = blockFake();
    try {
      await withFakeGateway(fake2.fetch, async () => {
        await resumeRun(runId, BLOCK_KEY, { blockPolicy: CONTINUAR_3x4 } as never);
        await esperar(() => fim !== undefined, 10_000, 'run.finished da retomada web');
      });
    } finally {
      unsub2();
    }
    const rec2 = fim!;
    expect(rec2.status, rec2.error).toBe('finished');
    expect(rec2.stages).toHaveLength(12);
    for (const st of rec2.stages) expect(st.referenceJudge, `etapa ${st.index}`).toBeDefined();
    for (const i of [0, 1, 2, 3]) {
      expect(rec2.stages[i].responses).toEqual(rec1.stages[i].responses);
      expect(rec2.stages[i].referenceJudge).toEqual(rec1.stages[i].referenceJudge);
    }
    const reqs2 = fake2.chatRequests();
    const comp2 = reqs2.filter((r) => r.stream);
    const juiz2 = reqs2.filter((r) => r.model === 'fake/judge' && !r.system.includes('DUELO'));
    const duel2 = reqs2.filter((r) => r.system.includes('DUELO'));
    expect(ordem(comp2.map(questaoDe))).toEqual([4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11]);
    expect(ordem(juiz2.map(questaoDe))).toEqual([4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11]);
    expect(duel2).toHaveLength(24);
    expect(rec2.resume).toMatchObject({ attempt: 2, replayedCalls: 0 });
    expect(eventos2.some((e) => e.type === 'competitor.finished' && e.stageIndex <= 3)).toBe(false);
    expect(eventos2.filter((e) => e.type === 'block.started')).toMatchObject([
      { blockIndex: 1 },
      { blockIndex: 2 },
    ]);
    // IDB do teste FALSO: o journal some ao concluir.
    await esperar(async () => (await loadIdbCallJournal(runId)).length === 0, 5_000, 'journal web limpo');
    void idb;
  });

  it('respeita stoppedAfterBlock gravado na retomada (não roda blocos 2/3)', async () => {
    freshWebIdb();
    const runId = randomUUID();
    const cfg = blocksConfig(12);
    const segura = blockFakeHeld({ hold: (req) => req.system.includes('DUELO') });
    const unsub1 = subscribeWeb(runId, (e) => {
      if (e.type === 'finals.started') cancelRun(runId);
    });
    let rec1: RunRecord;
    try {
      rec1 = await withFakeGateway(abortableFetch(segura.fake), () =>
        runWeb(cfg as never, BLOCK_KEY, { runId, blockPolicy: PARAR_APOS_0 } as never) as unknown as Promise<RunRecord>,
      );
    } finally {
      unsub1();
      segura.release();
    }
    expect(rec1.status).toBe('aborted');
    expect(rec1.stoppedReason).toBe('cancelled');
    expect(rec1.stoppedAfterBlock).toBe(0);
    for (let i = 4; i < 12; i++) expect(rec1.stages[i].skipped).toBe('early-stop');

    const eventos2: RunEvent[] = [];
    let fim: RunRecord | undefined;
    const unsub2 = subscribeWeb(runId, (e) => {
      eventos2.push(JSON.parse(JSON.stringify(e)));
      if (e.type === 'run.finished') fim = JSON.parse(JSON.stringify(e.record)) as RunRecord;
    });
    const fake2 = blockFake();
    try {
      await withFakeGateway(fake2.fetch, async () => {
        await resumeRun(runId, BLOCK_KEY, { blockPolicy: CONTINUAR_3x4 } as never);
        await esperar(() => fim !== undefined, 10_000, 'run.finished da retomada web');
      });
    } finally {
      unsub2();
    }
    const rec2 = fim!;
    expect(rec2.status, rec2.error).toBe('finished');
    expect(rec2.stoppedAfterBlock).toBe(0);
    for (let i = 4; i < 12; i++) {
      expect(rec2.stages[i].skipped).toBe('early-stop');
      expect(rec2.stages[i].judge).toBeUndefined();
    }
    expect(eventos2.filter((e) => e.type.startsWith('block.'))).toEqual([]);
    expect(eventos2.some((e) => e.type === 'competitor.finished' || e.type === 'stage.judged')).toBe(false);
    const reqs2 = fake2.chatRequests();
    expect(reqs2.every((r) => r.system.includes('DUELO'))).toBe(true);
    expect(ordem(reqs2.map(questaoDe))).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
    expect(rec2.stages.filter((s) => s.duels).map((s) => s.index)).toEqual([0, 1, 2, 3]);
  });
});

// ===========================================================================
// 7. superfícies: normalização, artefato e NDJSON
// ===========================================================================

function ndjsonMock(): {
  out: Parameters<typeof emitRunEvent>[0];
  lines: Array<Record<string, unknown>>;
} {
  const lines: Array<Record<string, unknown>> = [];
  const out = {
    isNdjson: true,
    event: (type: string, payload: Record<string, unknown>) => {
      lines.push({ type, ...payload });
    },
  };
  return { out: out as unknown as Parameters<typeof emitRunEvent>[0], lines };
}

describe('F5 — superfícies (normalize, artefato, NDJSON)', () => {
  it('normalizeRunRecord preserva skipped/skippedContestants/stoppedAfterBlock/eliminados/standings', async () => {
    // Run real com stop E drop depois do 1º bloco (3 competidores).
    const pol = policy(BLOCOS_3x4, (ev) =>
      ev.blockIndex === 0 ? { action: 'stop', drop: ['fake/b'] } : { action: 'continue' },
    );
    const cfg = blocksConfig(12, { competitorModelIds: ['fake/a', 'fake/b', 'fake/c'], finalists: 3 });
    const { record } = await rodar('node', cfg, { blockPolicy: pol }, blockFake().fetch);
    const relido = normalizeRunRecord(JSON.parse(JSON.stringify(record)));
    expect(relido.stoppedAfterBlock).toBe(0);
    expect(relido.eliminatedContestants).toEqual(['fake/b']);
    expect(relido.stages[4].skipped).toBe('early-stop');
    expect(relido.stages[4].judge).toBeUndefined();
    const rowB = relido.standings?.find((r) => r.id === 'fake/b');
    expect(rowB).toMatchObject({ eliminated: true, stagesRun: 4 });
    // `skippedContestants` de uma run com drop que continua (blocos seguintes executam).
    const polDrop = policy(BLOCOS_3x4, (ev) =>
      ev.blockIndex === 0 ? { action: 'continue', drop: ['fake/b'] } : { action: 'continue' },
    );
    const { record: recDrop } = await rodar('node', cfg, { blockPolicy: polDrop }, blockFake().fetch);
    const relidoDrop = normalizeRunRecord(JSON.parse(JSON.stringify(recDrop)));
    expect(relidoDrop.stages[4].skippedContestants).toEqual({ 'fake/b': 'eliminated' });
    expect(relidoDrop.eliminatedContestants).toEqual(['fake/b']);
    expect(relidoDrop.stages[4].responses.some((r) => r.contestantId === 'fake/b')).toBe(false);
    // JSON de record com `skippedContestants` inválido não inventa valor.
    const sintetico = normalizeRunRecord({
      id: 'x',
      status: 'finished',
      config: { mode: 'compare', judgeModelIds: [] },
      stages: [
        { index: 0, responses: [], startedAt: '2026-01-01T00:00:00.000Z', skipped: 'early-stop', skippedContestants: { a: 'bogus' } },
      ],
      scoreboard: {},
      totalCostUsd: 0,
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(sintetico.stages[0].skipped).toBe('early-stop');
    expect(sintetico.stages[0].skippedContestants).toEqual({});
  });

  it('buildRunArtifact: etapas skipped fora das specs executadas; marcadores de bloco/eliminação legíveis', async () => {
    const cfg = blocksConfig(12, { competitorModelIds: ['fake/a', 'fake/b', 'fake/c'], finalists: 3 });
    // (a) stop + drop após o 1º bloco
    const polStop = policy(BLOCOS_3x4, (ev) =>
      ev.blockIndex === 0 ? { action: 'stop', drop: ['fake/b'] } : { action: 'continue' },
    );
    const { record: recStop } = await rodar('node', cfg, { blockPolicy: polStop }, blockFake().fetch);
    const artStop = buildRunArtifact(recStop, '2026-01-01T00:00:00.000Z');
    expect(artStop.stoppedAfterBlock).toBe(0);
    expect(artStop.eliminatedContestantIds).toEqual(['fake/b']);
    expect(artStop.stages).toHaveLength(4); // só as 4 etapas executadas
    expect(artStop.judge.verdictsPorEtapa).toHaveLength(12);
    expect(artStop.judge.verdictsPorEtapa[0].verdictByContestant).toEqual({
      'fake/a': 'resolve',
      'fake/b': 'parcial',
      'fake/c': 'nao',
    });
    for (let i = 4; i < 12; i++) {
      expect(artStop.judge.verdictsPorEtapa[i]).toMatchObject({ stageIndex: i, skipped: 'early-stop' });
      expect(artStop.judge.verdictsPorEtapa[i].verdictByContestant).toBeUndefined();
    }
    // (b) drop que continua: a etapa seguinte vale para os demais, com a célula
    // eliminada explícita por etapa.
    const polDrop = policy(BLOCOS_3x4, (ev) =>
      ev.blockIndex === 0 ? { action: 'continue', drop: ['fake/b'] } : { action: 'continue' },
    );
    const { record: recDrop } = await rodar('node', cfg, { blockPolicy: polDrop }, blockFake().fetch);
    const artDrop = buildRunArtifact(recDrop, '2026-01-01T00:00:00.000Z');
    expect(artDrop.stoppedAfterBlock).toBeUndefined();
    expect(artDrop.eliminatedContestantIds).toEqual(['fake/b']);
    expect(artDrop.stages).toHaveLength(12);
    expect(artDrop.judge.verdictsPorEtapa[4].eliminatedContestantIds).toEqual(['fake/b']);
    expect(artDrop.judge.verdictsPorEtapa[4].verdictByContestant).toEqual({ 'fake/a': 'resolve', 'fake/c': 'nao' });
  });

  it('NDJSON: block.started/block.finished e run.finished enxutos; single-block não emite block.*', async () => {
    const cfg = blocksConfig(12);
    const { record, events } = await rodar('node', cfg, { blockPolicy: PARAR_APOS_0 }, blockFake().fetch);
    const { out, lines } = ndjsonMock();
    for (const e of events) emitRunEvent(out, e);
    const evBlockStart = lines.find((l) => l.type === 'block.started');
    expect(evBlockStart).toMatchObject({
      scope: 'run',
      runId: record.id,
      blockIndex: 0,
      blockCount: 3,
      stageIndices: [0, 1, 2, 3],
    });
    const evBlockEnd = lines.find((l) => l.type === 'block.finished');
    expect(evBlockEnd).toMatchObject({ blockIndex: 0, blockCount: 3, action: 'stop' });
    const evFim = lines.find((l) => l.type === 'run.finished')!;
    expect(evFim).toMatchObject({
      status: 'finished',
      stages: 12,
      skippedStages: 8,
      stoppedAfterBlock: 0,
    });
    // Enxuto: nunca embute o record inteiro nem texto de resposta.
    const ser = JSON.stringify(lines);
    expect(ser).not.toContain('"record":');
    expect(ser).not.toContain('Resposta de fake/a');

    // drop: block.finished leva `drop`; run.finished leva eliminatedContestants.
    const cfg3 = blocksConfig(12, { competitorModelIds: ['fake/a', 'fake/b', 'fake/c'], finalists: 3 });
    const polDrop = policy(BLOCOS_3x4, (ev) =>
      ev.blockIndex === 0 ? { action: 'continue', drop: ['fake/b'] } : { action: 'continue' },
    );
    const dropRun = await rodar('node', cfg3, { blockPolicy: polDrop }, blockFake().fetch);
    const nd = ndjsonMock();
    for (const e of dropRun.events) emitRunEvent(nd.out, e);
    expect(nd.lines.find((l) => l.type === 'block.finished')).toMatchObject({
      blockIndex: 0,
      action: 'continue',
      drop: ['fake/b'],
    });
    expect(nd.lines.find((l) => l.type === 'run.finished')).toMatchObject({
      eliminatedContestants: ['fake/b'],
    });

    // Single-block: nenhuma linha block.* (dourado de main).
    const single = await rodar('node', blocksConfig(12), {}, blockFake().fetch);
    const ndSingle = ndjsonMock();
    for (const e of single.events) emitRunEvent(ndSingle.out, e);
    expect(ndSingle.lines.some((l) => String(l.type).startsWith('block.'))).toBe(false);
  });
});
