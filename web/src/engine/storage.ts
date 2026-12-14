// Versão BROWSER da persistência (substitui o filesystem do Node por IndexedDB).
// O orchestrator/trainer chamam saveRun/saveSession; a UI lê via load/list.
// Mesma assinatura do storage do backend (mirror de src/storage.ts), então o
// engine portado roda sem mudança.
//
// IMPL-022 (R-09:REC-6) — diferenças de seam em relação ao Node, de propósito:
//  • record + resumo vão na MESMA transação (o Node não tem store de resumo: a
//    lista lê os próprios arquivos). Grava os dois ou nenhum — antes eram dois
//    `idbPut` independentes e um podia ficar sem o outro.
//  • `saveRun`/`saveSession` NUNCA rejeitam por falha de gravação: a falha vira
//    EVENTO no barramento da run/sessão (`storage.quota_exceeded` /
//    `storage.write_failed`) + registro em `storageHealth` (aviso na UI, guarda
//    de fechar a aba). Rejeitar derrubaria como `error` uma run paga e correta
//    só porque o disco encheu; engolir (o comportamento antigo) a perdia calada.
//    Devolvem `true` quando gravaram.
//  • `durability: 'strict'` por default (checkpoint). A batida periódica do
//    throttle passa 'relaxed' — a próxima a sobrescreve (R-10:DEC-2).
//
// D3 (ROADMAP §7) — runs GRANDES (> 200 etapas):
//  • os textos das respostas (e explicações/motivos) moram na store nova
//    `runResponses` (IndexedDB v5), uma entrada por run com o MESMO NDJSON do
//    sidecar do Node (`run-responses@1`); o record em `runs` fica enxuto
//    (veredito, hashes e métricas), reidratado de forma transparente no
//    `loadRun`/`loadRunDetailed` pelo mesmo núcleo (`./runSidecar`).
//  • `saveRun` grava `runs` + `runSummaries` + `runResponses` na MESMA
//    transação: tudo ou nada. O `onProgress` opcional existe para a importação
//    de record grande mostrar progresso (chunks ao montar o sidecar).
//  • Sidecar ausente/corrompido ⇒ `loadRun` devolve o record SEM textos (nunca
//    meio-texto) e `loadRunDetailed` diz `missing`/`corrupt` com o código
//    `run.responses_missing`.

import { idbGet, idbGetAll, idbGetStrict, idbWrite, type IdbDurability, type IdbWriteOp } from '../idb';
import { reportWriteFailure, reportWriteSuccess } from '../storageHealth';
import { emitEvent, emitSessionEvent } from './events';
import { normalizeRunRecord, normalizeSessionRecord } from './normalize';
import {
  RUN_RESPONSES_FORMAT,
  RUN_RESPONSES_STORE,
  hasSidecarMarker,
  rehydrateRunFromSidecar,
  responsesStatusInfo,
  serializeRunCellLines,
  sidecarTextsComplete,
  stripRunForSidecar,
  stripRunForSidecarAsync,
  usesResponseSidecar,
  type RehydrateOutcome,
  type StripOutcome,
} from './runSidecar';
import type { RunRecord, SessionRecord } from './types';
import type { RunRecord as CanonRunRecord } from '../../../src/types.js';

/** Os tipos do web e do Node divergem em campos opcionais; o núcleo do sidecar é fonte única. */
const canon = (r: RunRecord): CanonRunRecord => r as unknown as CanonRunRecord;

export interface SaveOpts {
  /** 'strict' (default) = checkpoint; 'relaxed' = batida periódica do throttle. */
  durability?: IdbDurability;
  /**
   * D3 — progresso opcional (importação de record grande). Em run > 200 etapas
   * é chamado em blocos de etapas enquanto o sidecar é montado; `phase:'record'`
   * antes de entregar a transação ao IndexedDB.
   */
  onProgress?: (p: { done: number; total: number; phase?: 'responses' | 'record' }) => void;
}

/** Entrada da store `runResponses` (IndexedDB v5): NDJSON do sidecar de UMA run. */
export interface RunResponsesRow {
  id: string;
  format: typeof RUN_RESPONSES_FORMAT;
  ndjson: string;
  count: number;
  stageCount: number;
}

/** Estado de leitura das respostas (D3) — `inline` em runs pequenas/antigas. */
export type RunResponsesInfo = ReturnType<typeof responsesStatusInfo>;

/** Resultado da leitura detalhada: record + estado do sidecar de respostas. */
export interface LoadedRun {
  record: RunRecord | null;
  responses: RunResponsesInfo;
}

export function runSummary(r: RunRecord) {
  const cfg = r.config as { theme?: string; stages?: number; competitorModelIds?: string[]; mode?: string };
  const n = r.contestants?.length ?? cfg?.competitorModelIds?.length ?? 0;
  return {
    id: r.id,
    status: r.status,
    mode: r.mode ?? cfg?.mode ?? 'compare',
    theme: cfg?.theme ?? '',
    stages: cfg?.stages ?? r.stages?.length ?? 0,
    contestants: n,
    competitors: n,
    totalCostUsd: r.totalCostUsd ?? 0,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    sessionId: r.sessionId,
    iteration: r.iteration,
  };
}

export function sessionSummary(s: SessionRecord) {
  return {
    id: s.id,
    status: s.status,
    theme: s.config?.theme ?? '',
    iterationsPlanned: s.config?.iterations ?? 0,
    iterationsDone: s.bestPromptByIteration?.length ?? 0,
    totalCostUsd: s.totalCostUsd ?? 0,
    startedAt: s.startedAt,
    finishedAt: s.finishedAt,
  };
}

function warn(subject: string, id: string, message: string): void {
  console.warn(`[storage] ${subject} ${id} NÃO foi salva no navegador: ${message}`);
}

/** Chama o `onProgress` sem deixar callback de UI derrubar a gravação. */
function safeProgress(opts: SaveOpts, p: { done: number; total: number; phase?: 'responses' | 'record' }): void {
  try {
    opts.onProgress?.(p);
  } catch {
    // callback é da UI: nunca deve impedir o checkpoint
    void 0;
  }
}

/**
 * Monta as operações da run (record + resumo + sidecar quando >200 etapas).
 * Função pura de I/O: quem chama abre a transação.
 */
async function runWriteOps(record: RunRecord, opts: SaveOpts): Promise<IdbWriteOp[]> {
  const preserveStripped = hasSidecarMarker(record) && !sidecarTextsComplete(canon(record));
  let stripped: StripOutcome | null = null;
  if (!preserveStripped && (usesResponseSidecar(canon(record)) || hasSidecarMarker(record))) {
    const target = { store: RUN_RESPONSES_STORE };
    const onProgress = opts.onProgress
      ? (done: number, total: number) => safeProgress(opts, { done, total, phase: 'responses' })
      : undefined;
    stripped = onProgress
      ? await stripRunForSidecarAsync(canon(record), target, { onProgress })
      : stripRunForSidecar(canon(record), target);
  }
  const ops: IdbWriteOp[] = [];
  const usaSidecar = Boolean(stripped?.stripped && stripped.lines.length > 0);
  if (usaSidecar && stripped) {
    const row: RunResponsesRow = {
      id: record.id,
      format: RUN_RESPONSES_FORMAT,
      ndjson: serializeRunCellLines(stripped.lines),
      count: stripped.lines.length,
      stageCount: stripped.record.stages?.length ?? 0,
    };
    ops.push({ store: 'runs', put: stripped.record as unknown as { id: string } });
    ops.push({ store: 'runSummaries', put: runSummary(record) });
    ops.push({ store: 'runResponses', put: row as unknown as { id: string } });
  } else {
    ops.push({ store: 'runs', put: record as unknown as { id: string } });
    ops.push({ store: 'runSummaries', put: runSummary(record) });
  }
  safeProgress(opts, { done: 1, total: 1, phase: 'record' });
  return ops;
}

/** Grava record + resumo (+ sidecar de respostas em run grande) numa transação só. Nunca rejeita (ver topo). */
export async function saveRun(record: RunRecord, opts: SaveOpts = {}): Promise<boolean> {
  try {
    const ops = await runWriteOps(record, opts);
    await idbWrite(ops, { durability: opts.durability ?? 'strict' });
  } catch (err) {
    const { issue, isNew } = reportWriteFailure('run', record.id, err);
    if (isNew) {
      warn('run', record.id, issue.error);
      emitEvent(
        issue.kind === 'quota'
          ? { type: 'storage.quota_exceeded', runId: record.id, kind: 'quota', error: issue.error }
          : { type: 'storage.write_failed', runId: record.id, kind: issue.kind, error: issue.error },
      );
    }
    return false;
  }
  reportWriteSuccess('run', record.id);
  return true;
}

/** Grava record + resumo da sessão numa transação só. Nunca rejeita (ver topo). */
export async function saveSession(record: SessionRecord, opts: SaveOpts = {}): Promise<boolean> {
  try {
    await idbWrite(
      [
        { store: 'sessions', put: record as unknown as { id: string } },
        { store: 'sessionSummaries', put: sessionSummary(record) },
      ],
      { durability: opts.durability ?? 'strict' },
    );
  } catch (err) {
    const { issue, isNew } = reportWriteFailure('session', record.id, err);
    if (isNew) {
      warn('sessão', record.id, issue.error);
      emitSessionEvent(
        issue.kind === 'quota'
          ? { type: 'storage.quota_exceeded', sessionId: record.id, kind: 'quota', error: issue.error }
          : { type: 'storage.write_failed', sessionId: record.id, kind: issue.kind, error: issue.error },
      );
    }
    return false;
  }
  reportWriteSuccess('session', record.id);
  return true;
}

async function readRunResponsesRow(runId: string): Promise<{ row: RunResponsesRow | null; error?: string }> {
  try {
    const row = await idbGetStrict<RunResponsesRow>(RUN_RESPONSES_STORE, runId);
    if (row === undefined || row === null) return { row: null };
    if (typeof row.ndjson !== 'string' || row.format !== RUN_RESPONSES_FORMAT) {
      return { row: null, error: 'entrada do sidecar de respostas em formato inválido' };
    }
    return { row };
  } catch (err) {
    return { row: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Leitura TRANSPARENTE (D3): reidrata os textos do sidecar (`runResponses`),
 * specs por `specIndex`, judge sintetizado e `itemSaturation` derivado. Com
 * sidecar ausente/corrompido devolve o record SEM textos (nunca meio-texto) e
 * `responses.state` diz qual foi o problema (`run.responses_missing`).
 */
export async function loadRunDetailed(id: string): Promise<LoadedRun> {
  const raw = await idbGet<RunRecord>('runs', id);
  // As entradas do journal de chamadas (IMPL-081, `./callJournal`) moram na
  // mesma store sob `journal:<runId>:…` — nunca são um record.
  if (!raw || (raw as { t?: unknown }).t === 'call') return { record: null, responses: { state: 'inline' } };
  let record: RunRecord = normalizeRunRecord(raw) as unknown as RunRecord;
  let outcome: RehydrateOutcome = { record: canon(record), status: 'inline', missingCells: 0, corruptLines: 0 };
  if (hasSidecarMarker(record)) {
    const lido = await readRunResponsesRow(id);
    const sidecar = lido.row ? { ndjson: lido.row.ndjson } : null;
    outcome = rehydrateRunFromSidecar(canon(record), sidecar);
    record = outcome.record as unknown as RunRecord;
    if (lido.error && outcome.status === 'ok') {
      outcome = { ...outcome, status: 'corrupt', detail: `não consegui ler o sidecar de respostas: ${lido.error}` };
    } else if (lido.error && sidecar === null) {
      outcome = { ...outcome, status: 'corrupt', detail: `não consegui ler o sidecar de respostas: ${lido.error}` };
    }
  }
  return {
    record,
    responses: responsesStatusInfo(outcome.status, record.responsesSidecar, outcome.detail),
  };
}

export async function loadRun(id: string): Promise<RunRecord | null> {
  return (await loadRunDetailed(id)).record;
}

export async function loadSession(id: string): Promise<SessionRecord | null> {
  const s = (await idbGet<SessionRecord>('sessions', id)) ?? null;
  // Sessão gravada quando o juiz se chamava JEV + D6 (`resumeState`/`resume`
  // preservados na releitura — espelho de src/storage.ts).
  return s ? normalizeSessionRecord(s) : null;
}

export async function listRuns<T = unknown>(): Promise<T[]> {
  return idbGetAll<T>('runSummaries');
}

export async function listSessions<T = unknown>(): Promise<T[]> {
  return idbGetAll<T>('sessionSummaries');
}

// Journal de chamadas (IMPL-081): o adaptador IndexedDB mora em
// `./callJournal` (junto do núcleo re-exportado de src/engine/callJournal.ts).
