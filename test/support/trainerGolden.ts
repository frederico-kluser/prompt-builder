// F4 — suporte ao TESTE DOURADO do treinador (antes × depois) nos dois motores.
//
// Roda uma sessão REAL de treino (trainer → variator → orchestrator) contra o
// gateway falso plantado (`test/plantedLlm.ts`), com seed fixa, e devolve o
// artefato normalizado: record da sessão, records das runs (seleção + holdout +
// reavaliação) e a sequência de eventos da sessão.
//
// Normalização (o que NÃO é determinístico): UUIDs viram `<uuid:N>` na ordem em
// que aparecem; datas ISO viram `<ts>`; tempos medidos (latência/duração) viram
// `<ms>`; o `judgeDiagnostics.contractAudit` compara com a memória do PROCESSO
// (a run anterior de outro motor no mesmo teste) e vira `<contract-audit>`.
// Tudo o mais — decisões, notas, gates, custos, textos e ordem de eventos — é
// comparado com tolerância de ponto flutuante (1e-9), igual ao dourado da F5.
//
// A semente que importa para o comportamento é o id da SESSÃO (ele semeia o
// rodízio de técnicas e o minibatch da reavaliação limpa): o helper fixa o
// PRIMEIRO `randomUUID()` dos dois motores no mesmo id. Os demais ids podem
// diferir (o storage Node gasta UUIDs em arquivos temporários), por isso a
// normalização por ordem de aparição.

import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway, setDefaultGateway } from '../../src/openrouter.js';
import { getDataDir, loadRun as loadNodeRun, setDataDir } from '../../src/storage.js';
import { trainToCompletion } from '../../src/trainer.js';
import { subscribeSession as subscribeNode } from '../../src/events.js';
import { startTraining as startWebTraining } from '../../web/src/engine/trainer.js';
import { subscribeSession as subscribeWeb } from '../../web/src/engine/events.js';
import { loadRun as loadWebRun } from '../../web/src/engine/storage.js';
import { setIdbFactory } from '../../web/src/idb.js';
import { resetStorageHealth } from '../../web/src/storageHealth.js';
import { FakeIdb } from '../fakeIndexedDb.js';
import { noSleep } from '../fakeOpenRouter.js';
import {
  createPlantedLlm,
  PLANTED_BASE_PROMPT,
  PLANTED_MODELS,
  PLANTED_TECHNIQUES,
  plantedScenarios,
  plantedTechniqueMap,
  type PlantedLlm,
} from '../plantedLlm.js';
import type { RunRecord, SessionRecord, TrainingConfig } from '../../src/types.js';
import type { CandidateSource, SelectionPolicy } from '../../src/engine/training/index.js';
import type { OpenRouterGateway } from '../../src/openrouter.js';

/** Id fixo da sessão (semeia rodízio + minibatch); `8-4-4-4-12` válido. */
export const GOLDEN_SESSION_ID = '11111111-2222-4333-8444-555555555555';
/** Salt do LLM plantado (PRNG do competidor) — determinístico. */
export const GOLDEN_SALT = 'f4-golden-v1';
/** Quantas iterações a sessão dourada roda. */
export const GOLDEN_ITERATIONS = 3;
/** Cenários da sessão dourada (abaixo de 20 => holdout fraco, split em tudo). */
export const GOLDEN_STAGES = 10;
/** Efeito plantado (p.p.) na marca da técnica `cot`: promove na iteração 0. */
export const GOLDEN_EFFECT_PP = 30;

export type GoldenEngine = 'node' | 'web';

/** Config da sessão dourada: 3 iterações, 10 cenários, seed fixa, sem finais. */
export function goldenTrainingConfig(): TrainingConfig {
  return {
    mode: 'training',
    theme: 'classificacao plantada do otimizador',
    stages: GOLDEN_STAGES,
    customStages: plantedScenarios(GOLDEN_STAGES),
    datagenModelId: PLANTED_MODELS.datagen,
    judgeModelIds: [PLANTED_MODELS.judge],
    referenceModelId: PLANTED_MODELS.reference,
    referenceJudging: true,
    contestantModelId: PLANTED_MODELS.contestant,
    optimizerModelId: PLANTED_MODELS.optimizer,
    basePrompt: PLANTED_BASE_PROMPT,
    promptOptimization: true,
    techniqueIds: [...PLANTED_TECHNIQUES],
    iterations: GOLDEN_ITERATIONS,
    patience: 2,
    holdoutRatio: 0.3,
    // Finais fora: o banco só mede competidor/reescritor e a decisão não muda.
    duels: false,
    // `expected`+`labelSet` decidem sem juiz de decisão; nada de rede.
    judgeEngine: 'llm',
    timeoutMs: 5_000,
  } as unknown as TrainingConfig;
}

/** Gateway falso plantado da sessão dourada (efeito +30 p.p. na técnica `cot`). */
export function goldenLlm(): PlantedLlm {
  return createPlantedLlm({
    techniques: plantedTechniqueMap(GOLDEN_EFFECT_PP, 'cot'),
    rewriterMode: 'map',
    seed: GOLDEN_SALT,
  });
}

type CryptoModule = typeof import('node:crypto');
type ModuleBuiltin = typeof import('node:module');
const requireNode = createRequire(import.meta.url);

/**
 * Executa `fn` com o PRIMEIRO `randomUUID()` (node:crypto e `globalThis.crypto`,
 * este último usado pelo trainer do web) devolvendo `id`; as chamadas seguintes
 * voltam ao gerador original. Assim Node e web recebem o MESMO id de sessão e o
 * mesmo comportamento semeado, sem depender do nº de UUIDs internos do storage.
 */
export async function withFixedFirstUuid<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const nodeCrypto = requireNode('node:crypto') as CryptoModule;
  const moduleBuiltin = requireNode('node:module') as ModuleBuiltin;
  const original = nodeCrypto.randomUUID;
  const originalGlobal = Object.getOwnPropertyDescriptor(globalThis.crypto, 'randomUUID');
  let used = false;
  const next = (): string => {
    if (!used) {
      used = true;
      return id;
    }
    return original();
  };
  nodeCrypto.randomUUID = next as CryptoModule['randomUUID'];
  moduleBuiltin.syncBuiltinESMExports();
  Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: next });
  try {
    return await fn();
  } finally {
    nodeCrypto.randomUUID = original;
    moduleBuiltin.syncBuiltinESMExports();
    if (originalGlobal) Object.defineProperty(globalThis.crypto, 'randomUUID', originalGlobal);
    else delete (globalThis.crypto as unknown as Record<string, unknown>).randomUUID;
  }
}

/** Artefato normalizado (comparável byte a byte, com tolerância de float). */
export interface GoldenArtifact {
  sessao: unknown;
  runs: unknown[];
  eventos: unknown[];
}

/** Roda a sessão dourada no motor pedido e devolve o artefato normalizado. */
export async function runGoldenSession(engine: GoldenEngine): Promise<GoldenArtifact> {
  const raw = await runGoldenRaw(engine);
  return normalizeGoldenArtifact(raw);
}

/** Roda a sessão dourada SEM normalizar (para inspeções dos testes de costura). */
export async function runGoldenRaw(
  engine: GoldenEngine,
  opts: {
    config?: TrainingConfig;
    llm?: PlantedLlm;
    fixedSessionId?: string | false;
    /** F4: injeção direta por `StartTrainingOpts` (sem registro). */
    candidateSources?: CandidateSource[];
    selectionPolicy?: SelectionPolicy;
    gateway?: OpenRouterGateway;
  } = {},
): Promise<{ record: SessionRecord; events: unknown[]; runs: RunRecord[] }> {
  const cfg = opts.config ?? goldenTrainingConfig();
  const llm = opts.llm ?? goldenLlm();
  const gateway = createGateway({ fetch: llm.fake.fetch, sleep: noSleep });
  const prevGateway = setDefaultGateway(gateway);
  const dir = mkdtempSync(join(tmpdir(), 'pb-f4-golden-'));
  const prevDataDir = getDataDir();
  const idb = new FakeIdb();
  if (engine === 'web') {
    setIdbFactory(idb.factory);
    resetStorageHealth();
  } else {
    setDataDir(dir);
  }
  const origConsole = { log: console.log, warn: console.warn, error: console.error };
  console.log = () => undefined;
  console.warn = () => undefined;
  console.error = () => undefined;
  const body = async (): Promise<{ record: SessionRecord; events: unknown[]; runs: RunRecord[] }> => {
    if (engine === 'node') {
      const events: unknown[] = [];
      const record = await trainToCompletion(cfg, 'sk-or-v1-fake-key-0000000000000000', {
        onSession: (id) => {
          subscribeNode(id, (e) => events.push(JSON.parse(JSON.stringify(e))));
        },
        ...(opts.candidateSources ? { candidateSources: opts.candidateSources } : {}),
        ...(opts.selectionPolicy ? { selectionPolicy: opts.selectionPolicy } : {}),
        ...(opts.gateway ? { gateway: opts.gateway } : {}),
      });
      const clone = JSON.parse(JSON.stringify(record)) as SessionRecord;
      const runs: RunRecord[] = [];
      for (const rid of [...clone.runIds, ...(clone.reevalRunIds ?? [])]) {
        const run = await loadNodeRun(rid);
        if (!run) throw new Error(`golden: run ${rid} não encontrada no data-dir`);
        runs.push(run);
      }
      return { record: clone, events, runs };
    }
    const events: unknown[] = [];
    const { sessionId, record } = await startWebTraining(cfg as never, 'sk-or-v1-fake-key-0000000000000000', {
      ...(opts.candidateSources ? { candidateSources: opts.candidateSources } : {}),
      ...(opts.selectionPolicy ? { selectionPolicy: opts.selectionPolicy } : {}),
      ...(opts.gateway ? { gateway: opts.gateway } : {}),
    } as never);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('golden: sessão web não terminou')), 20_000);
      const unsub = subscribeWeb(sessionId, (e) => {
        events.push(JSON.parse(JSON.stringify(e)));
        if (e.type === 'session.finished' || e.type === 'session.error') {
          clearTimeout(t);
          unsub();
          resolve();
        }
      });
      if (record.status !== 'running') {
        clearTimeout(t);
        unsub();
        resolve();
      }
    });
    const clone = JSON.parse(JSON.stringify(record)) as SessionRecord;
    const runs: RunRecord[] = [];
    for (const rid of [...clone.runIds, ...(clone.reevalRunIds ?? [])]) {
      const run = await loadWebRun(rid);
      if (!run) throw new Error(`golden: run ${rid} não encontrada no IndexedDB`);
      runs.push(run);
    }
    return { record: clone, events, runs };
  };
  try {
    if (opts.fixedSessionId === false) return await body();
    return await withFixedFirstUuid(opts.fixedSessionId ?? GOLDEN_SESSION_ID, body);
  } finally {
    setDefaultGateway(prevGateway);
    setDataDir(prevDataDir);
    setIdbFactory(undefined);
    console.log = origConsole.log;
    console.warn = origConsole.warn;
    console.error = origConsole.error;
    rmSync(dir, { recursive: true, force: true });
  }
}

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12,}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
/** Chaves cujo valor é tempo medido (não determinístico). */
const MS_KEYS = /^(latencyMs|latencyTotalMs|durationMs|elapsedMs|wallMs|totalMs|idleMs)$/i;
/** Campos do `contractAudit` que dependem da memória do processo, não da run. */
const CONTRACT_AUDIT_VOLATILE = new Set(['previousHash', 'line', 'detail']);

/**
 * Normaliza o artefato bruto: UUIDs por ordem de aparição, datas, tempos medidos
 * e a auditoria de contrato que olha a run anterior do processo.
 */
export function normalizeGoldenArtifact(raw: {
  record: SessionRecord;
  events: unknown[];
  runs: RunRecord[];
}): GoldenArtifact {
  const seen = new Map<string, string>();
  let n = 0;
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === 'string') {
      if (UUID_RE.test(v)) {
        if (!seen.has(v)) {
          n += 1;
          seen.set(v, `<uuid:${n}>`);
        }
        return seen.get(v);
      }
      if (ISO_DATE_RE.test(v)) return '<ts>';
      return v;
    }
    if (typeof v === 'number') {
      if (key && MS_KEYS.test(key)) return '<ms>';
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, undefined));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>)) {
        // D6 — `resumeState` é estado OPERACIONAL de retomada gravado no record
        // da sessão (formato `session-resume@1`); o artefato dourado mede o
        // comportamento do treino (decisões, placar, custos, eventos), que não
        // muda. A retomada tem testes próprios (`test/session-resume.test.ts`).
        if (k === 'resumeState') continue;
        if (key === 'contractAudit' && CONTRACT_AUDIT_VOLATILE.has(k)) {
          out[k] = '<contract-audit>';
          continue;
        }
        out[k] = walk((v as Record<string, unknown>)[k], k);
      }
      if (key === 'contractAudit') {
        // Presente nos dois lados mesmo quando a run anterior não existia.
        for (const k of [...CONTRACT_AUDIT_VOLATILE].sort()) if (!(k in out)) out[k] = '<contract-audit>';
      }
      return out;
    }
    return v;
  };
  return walk({
    sessao: raw.record,
    runs: raw.runs,
    eventos: raw.events,
  }) as GoldenArtifact;
}

/** Compara dois artefatos normalizados; devolve a lista de diferenças (vazia = iguais). */
export function diffGolden(a: unknown, b: unknown, path = '$', out: string[] = []): string[] {
  if (out.length >= 60) return out;
  if (a === b) return out;
  if (typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b)) {
    if (Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))) return out;
    out.push(`${path}: ${a} != ${b}`);
    return out;
  }
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    out.push(`${path}: ${JSON.stringify(a)?.slice(0, 160)} != ${JSON.stringify(b)?.slice(0, 160)}`);
    return out;
  }
  const aa = a as Record<string, unknown>;
  const bb = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(aa), ...Object.keys(bb)]);
  for (const k of keys) diffGolden(aa[k], bb[k], `${path}.${k}`, out);
  return out;
}
