// D3 (ROADMAP §7) — armazenamento de runs GRANDES: o record principal fica
// enxuto (veredito, hashes e métricas) e os TEXTOS vão para um sidecar
// append-only `runs/<id>.responses.ndjson` (uma linha por etapa × competidor).
//
// Por que existe: `saveRun` regrava o record inteiro a cada progresso. Em
// n=2.000 × 7 o JSON passa de 20 MB — caro de serializar/gravar, e o arquivo
// vira o gargalo. Acima de `RUN_SIDECAR_MIN_STAGES` (200) etapas:
//
//   • `runs/<id>.responses.ndjson`: NDJSON append-only, 1 linha `t:'cell'` por
//     etapa × competidor com o texto da resposta (e os textos de veredito
//     daquela célula: explicação, votos do painel, motivo do juiz de decisão,
//     motivos listwise). A linha é acrescentada UMA vez (por hash); retomada
//     reusa as linhas já presentes e só acrescenta o que mudou.
//   • `runs/<id>.json`: record com `responsesSidecar: { format, file/store,
//     count, stageCount, omitted }`, `responses[].textHash` (SHA-256 truncado
//     em 128 bits) e os demais hashes por texto. O texto sai; veredito, hashes
//     e métricas ficam. Também ficam fora do record principal, reidratados na
//     leitura (transparente): `itemSaturation` (recalculado de `stages`),
//     `stages[].spec` quando é idêntico a `config.customStages[k]` (guardado
//     como `specIndex`) e o `judge` SINTETIZADO a partir de `referenceJudge`
//     (o mesmo objeto que o orquestrador monta; recalculado com a mesma seed).
//
// Leitura: `rehydrateRunFromSidecar` devolve o record inteiro (textos,
// explicações, especs, judge, itemSaturation) quando o sidecar está íntegro e
// TODOS os hashes batem. Sidecar ausente/corrompido ⇒ status `missing`/`corrupt`
// e record SEM textos (nunca meio-texto: "nunca placar parcial silencioso").
// Quem lê decide: `runs show` avisa e segue; `--replay`/export falham com
// `run.responses_missing`.
//
// Puro (sem Node, sem IndexedDB): o adaptador de arquivo mora em
// `src/storage.ts`; o do navegador (IndexedDB v5, store `runResponses`) em
// `web/src/engine/storage.ts`. Os dois usam ESTE módulo para serializar, fazer
// strip e reidratar — mesma regra nos dois lados.
//
// Default (sem o campo): runs ≤ 200 etapas continuam byte a byte como antes
// (nada aqui roda para elas).

import { sha256Hex } from './hash.js';
import { blindRankMap, seedFromId, VERDICT_SCORE } from './duelCore.js';
import { itemSaturationReport } from '../datagen.js';
import { responseRep } from './repeats.js';
import type {
  CompetitorResponse,
  DecisionJudgeCell,
  DecisionJudgeMember,
  JudgeResult,
  JudgeVerdict,
  JudgeVote,
  ReferenceJudgeResult,
  ResponsesSidecarRef,
  RunConfig,
  RunRecord,
  SidecarOmittedPart,
  StageRecord,
  StageSpec,
} from '../types.js';

/** Formato do sidecar (muda = sidecars antigos deixam de ser lidos). */
export const RUN_RESPONSES_FORMAT = 'run-responses@1';

/** Acima de 200 etapas (estritamente) o record grande usa sidecar. */
export const RUN_SIDECAR_MIN_STAGES = 200;

/** Store do IndexedDB v5 que guarda o sidecar no navegador. */
export const RUN_RESPONSES_STORE = 'runResponses';

/**
 * Comprimento do hash guardado no record/hashes e no sidecar: primeiros 32
 * hex do SHA-256 (128 bits). 64 bits colidiriam em escala; 128 bits basta para
 * integridade e economiza ~1 MB em 2.000 × 7 (14.000 respostas).
 */
export const SIDECAR_HASH_LEN = 32;

export type { ResponsesSidecarRef, SidecarOmittedPart };

/** Hash canônico de um texto no sidecar (SHA-256 truncado em 128 bits). */
export function sidecarHash(text: string): string {
  return sha256Hex(String(text ?? '')).slice(0, SIDECAR_HASH_LEN);
}

/** Hash de texto vazio (pré-computado: `ensureCell` cria milhares de células). */
const EMPTY_HASH = sidecarHash('');

/** Uma linha do sidecar: TODOS os textos de UMA célula (etapa × competidor). */
export interface RunCellSidecarLine {
  t: 'cell';
  /** Índice da etapa (0-based). */
  stage: number;
  /** Id do contestant (chave da célula). */
  cid: string;
  /**
   * E4 — repetição (0-based) quando o cenário tem m > 1 respostas do mesmo
   * contestant (`sampling.repeats` em train/vary). Ausente/0 = primeira (ou
   * única) resposta — sidecars antigos e m = 1 continuam idênticos.
   */
  rep?: number;
  /** Texto da resposta do competidor. */
  text: string;
  /** `sidecarHash(text)`. */
  hash: string;
  /** `referenceJudge.explanationByContestant[cid]` (quando houve). */
  explanation?: string;
  /** Explicações de cada voto do painel, na ordem de `judgeVotesByContestant[cid]`. */
  voteExplanations?: Array<string | null>;
  /** `referenceJudge.decisionByContestant[cid].motivo`. */
  decisionMotivo?: string;
  /** Motivos dos membros do júri (`decisionByContestant[cid].members[].motivo`). */
  decisionMembers?: Array<string | null>;
  /** `judge.decisionByContestant[cid].motivo` (quando o judge fica no record). */
  judgeDecisionMotivo?: string;
  /** Motivos dos membros do júri em `judge.decisionByContestant`. */
  judgeDecisionMembers?: Array<string | null>;
  /** `judge.judges[].verdicts[].motivo` por judgeModelId (listwise). */
  listwiseMotivos?: Record<string, string>;
}

/** O que `stripRunForSidecar` produz. */
export interface StripOutcome {
  /** Record a gravar (enxuto quando `stripped`; senão o original). */
  record: RunRecord;
  /** Células com textos (vazio = nada a escrever no sidecar). */
  lines: RunCellSidecarLine[];
  /** true = `record` é a forma enxuta (textos fora). */
  stripped: boolean;
  /** Partes derivadas omitidas (para o marcador). */
  omitted: SidecarOmittedPart[];
}

/** Resultado de reidratar um record a partir do sidecar. */
export interface RehydrateOutcome {
  record: RunRecord;
  /** `inline` = record pequeno/antigo (sem sidecar); `ok` = tudo reidratado. */
  status: 'inline' | 'ok' | 'missing' | 'corrupt';
  /** Células esperadas e não encontradas (quando `missing`). */
  missingCells: number;
  /** Linhas inválidas/hashes divergentes (quando `corrupt`). */
  corruptLines: number;
  /** Mensagem curta em PT-BR (para aviso do `runs show`). */
  detail?: string;
}

// ---------------------------------------------------------------------------
// Quando usar o sidecar
// ---------------------------------------------------------------------------

/**
 * Nº de etapas que a run vai ter/teve — para decidir o sidecar ANTES de o
 * record estar completo (o primeiro save de uma run de 400 etapas tem 0
 * etapas; a decisão tem de ser estável desde o começo). Conta lista pinada,
 * seed e clones de `repeats` do compare.
 */
export function runSidecarStageCount(record: Pick<RunRecord, 'stages' | 'config'>): number {
  const cfg = (record.config ?? {}) as Partial<RunConfig>;
  const reps = cfg.mode === 'compare' && typeof cfg.repeats === 'number' && cfg.repeats > 1 ? cfg.repeats : 1;
  const planejado = Math.max(
    typeof cfg.stages === 'number' && Number.isFinite(cfg.stages) ? Math.round(cfg.stages) : 0,
    Array.isArray(cfg.customStages) ? cfg.customStages.length : 0,
    Array.isArray(cfg.scenarioSeed) ? cfg.scenarioSeed.length : 0,
  );
  return Math.max(Array.isArray(record.stages) ? record.stages.length : 0, planejado * reps);
}

/** Run > 200 etapas ⇒ textos no sidecar (runs ≤ 200 mantêm o formato de hoje). */
export function usesResponseSidecar(record: Pick<RunRecord, 'stages' | 'config'>): boolean {
  return runSidecarStageCount(record) > RUN_SIDECAR_MIN_STAGES;
}

export function hasSidecarMarker(record: { responsesSidecar?: unknown } | null | undefined): boolean {
  return (record?.responsesSidecar as { format?: unknown } | undefined)?.format === RUN_RESPONSES_FORMAT;
}

// ---------------------------------------------------------------------------
// Strip: record cheio -> record enxuto + linhas do sidecar
// ---------------------------------------------------------------------------

interface StripCtx {
  config: RunConfig;
  specIndexByHash: Map<string, number>;
  customRaw: StageSpec[];
}

const stripCtxCache = new WeakMap<object, StripCtx>();

function buildStripCtx(record: RunRecord): StripCtx {
  const config = (record.config ?? {}) as RunConfig;
  const cached = stripCtxCache.get(config as object);
  if (cached) return cached;
  const specIndexByHash = new Map<string, number>();
  const custom = Array.isArray(config.customStages) ? config.customStages : [];
  custom.forEach((spec, i) => {
    if (spec && typeof spec === 'object') {
      const h = contentKey(spec);
      if (!specIndexByHash.has(h)) specIndexByHash.set(h, i);
    }
  });
  const ctx: StripCtx = { config, specIndexByHash, customRaw: custom };
  stripCtxCache.set(config as object, ctx);
  return ctx;
}

/**
 * Diff mínimo de `spec` contra um spec-base do config: chaves mudadas/novas
 * (`set`) e chaves removidas (`del`). `null` = idêntico. Permite guardar no
 * record grande só o que difere de `config.customStages[k]` (ex.: a `reference`
 * gerada pelo gabarito nesta run) em vez do spec inteiro.
 */
function specPatchOf(base: StageSpec, spec: StageSpec): { set?: Record<string, unknown>; del?: string[] } | null {
  const b = base as unknown as Record<string, unknown>;
  const s = spec as unknown as Record<string, unknown>;
  const set: Record<string, unknown> = {};
  const del: string[] = [];
  for (const k of Object.keys(s)) {
    if (!(k in b) || contentKey(b[k]) !== contentKey(s[k])) set[k] = s[k];
  }
  for (const k of Object.keys(b)) {
    if (!(k in s)) del.push(k);
  }
  if (Object.keys(set).length === 0 && del.length === 0) return null;
  return {
    ...(Object.keys(set).length ? { set } : {}),
    ...(del.length ? { del } : {}),
  };
}

const contentKeyCache = new WeakMap<object, string>();

/** Chave de igualdade de spec (JSON canônico simples: chaves ordenadas). */
function contentKey(value: unknown): string {
  if (value && typeof value === 'object') {
    const cache = contentKeyCache.get(value as object);
    if (cache !== undefined) return cache;
    const k = contentKeyUncached(value);
    contentKeyCache.set(value as object, k);
    return k;
  }
  return contentKeyUncached(value);
}

function contentKeyUncached(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(contentKey).join(',')}]`;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${contentKey(o[k])}`).join(',')}}`;
}

// Cache de hash por objeto: o orquestrador mantém os MESMOS objetos de
// resposta/etapa entre os saves, então só as células novas pagam SHA-256. Sem
// isto, cada save de uma run de 2.000 × 7 re-hashearia ~8 MB de texto.
const textHashCache = new WeakMap<object, Map<string, { text: string; hash: string }>>();

function cachedHash(owner: object, slot: string, text: string): string {
  if (text === '') return EMPTY_HASH;
  let m = textHashCache.get(owner);
  if (!m) {
    m = new Map();
    textHashCache.set(owner, m);
  }
  const c = m.get(slot);
  if (c && c.text === text) return c.hash;
  const h = sidecarHash(text);
  m.set(slot, { text, hash: h });
  return h;
}

/** Chave da célula no mapa do strip: `cid` para a rep 0, `cid\0repN` para N > 0. */
function cellKeyOf(cid: string, rep = 0): string {
  return rep > 0 ? `${cid}\u0000rep${rep}` : cid;
}

function ensureCell(
  cells: Map<string, RunCellSidecarLine>,
  stage: number,
  cid: string,
  rep = 0,
): RunCellSidecarLine {
  const key = cellKeyOf(cid, rep);
  let c = cells.get(key);
  if (!c) {
    c = { t: 'cell', stage, cid, ...(rep > 0 ? { rep } : {}), text: '', hash: EMPTY_HASH };
    cells.set(key, c);
  }
  return c;
}

/** Remove os textos de decisão de uma célula (motivo + membros) e devolve a cópia. */
function stripDecisionCells(
  cellsMap: Record<string, DecisionJudgeCell> | undefined,
  stage: number,
  cells: Map<string, RunCellSidecarLine>,
  motivoKey: 'decisionMotivo' | 'judgeDecisionMotivo',
  membersKey: 'decisionMembers' | 'judgeDecisionMembers',
): Record<string, DecisionJudgeCell> | undefined {
  if (!cellsMap || typeof cellsMap !== 'object') return cellsMap;
  const out: Record<string, DecisionJudgeCell> = {};
  for (const [cid, raw] of Object.entries(cellsMap)) {
    if (!raw || typeof raw !== 'object') {
      out[cid] = raw;
      continue;
    }
    const line = ensureCell(cells, stage, cid);
    const cell: DecisionJudgeCell = { ...raw };
    if (typeof raw.motivo === 'string') {
      line[motivoKey] = raw.motivo;
      (cell as { motivo?: string }).motivo = undefined;
      delete (cell as { motivo?: string }).motivo;
      cell.motivoHash = cachedHash(raw, 'motivo', raw.motivo);
    }
    if (Array.isArray(raw.members)) {
      const textos: Array<string | null> = [];
      let algum = false;
      cell.members = raw.members.map((m: DecisionJudgeMember, k: number) => {
        if (!m || typeof m !== 'object' || typeof m.motivo !== 'string') {
          textos.push(null);
          return m;
        }
        algum = true;
        textos.push(m.motivo);
        const copy: DecisionJudgeMember = { ...m, motivoHash: cachedHash(m, 'motivo', m.motivo) };
        delete copy.motivo;
        return copy;
      });
      if (algum) line[membersKey] = textos;
    }
    out[cid] = cell;
  }
  return out;
}

/** Remove os motivos de cada juiz listwise (`judge.judges[].verdicts[].motivo`). */
function stripListwiseJudge(
  judge: JudgeResult,
  stage: number,
  cells: Map<string, RunCellSidecarLine>,
): JudgeResult {
  if (!Array.isArray(judge.judges) || judge.judges.length === 0) return judge;
  const out: JudgeResult = {
    ...judge,
    judges: judge.judges.map((j) => ({
      ...j,
      verdicts: (j.verdicts ?? []).map((v: JudgeVerdict) => {
        if (typeof v?.motivo !== 'string') return v;
        const line = ensureCell(cells, stage, v.contestantId);
        line.listwiseMotivos = { ...(line.listwiseMotivos ?? {}), [j.judgeModelId]: v.motivo };
        const copy: JudgeVerdict = { ...v, motivoHash: cachedHash(v, 'motivo', v.motivo) };
        delete (copy as { motivo?: string }).motivo;
        return copy;
      }),
    })),
  };
  return out;
}

/** O `judge` desta etapa é o SINTETIZADO a partir de `referenceJudge`? */
export function isSynthesizedReferenceJudge(stage: StageRecord): boolean {
  const j = stage.judge;
  const rj = stage.referenceJudge;
  return Boolean(
    j &&
      rj &&
      Array.isArray(j.judges) &&
      j.judges.length === 0 &&
      j.rawJudgeText === 'Juiz de referência (gabarito)',
  );
}

function stripStage(ctx: StripCtx, stage: StageRecord): {
  stage: StageRecord;
  lines: RunCellSidecarLine[];
  synthesizedJudge: boolean;
  specIndexed: boolean;
} {
  const cells = new Map<string, RunCellSidecarLine>();
  const stored: Record<string, unknown> = { ...stage };
  let specIndexed = false;
  if (stage.spec && ctx.specIndexByHash.size > 0) {
    const idx = ctx.specIndexByHash.get(contentKey(stage.spec));
    if (idx !== undefined) {
      delete stored.spec;
      stored.specIndex = idx;
      specIndexed = true;
    }
  }
  // Spec igual ao config na MESMA posição, mas com diferenças (ex.: referência
  // gerada pelo gabarito): guarda `customStages[i]` + patch se ficar menor.
  if (stage.spec && !specIndexed) {
    const base = ctx.customRaw[stage.index];
    if (base && typeof base === 'object') {
      const patch = specPatchOf(base, stage.spec);
      if (
        patch &&
        JSON.stringify(patch).length < JSON.stringify(stage.spec).length
      ) {
        delete stored.spec;
        stored.specIndex = stage.index;
        stored.specPatch = patch;
        specIndexed = true;
      }
    }
  }

  const defMax = stage.spec?.maxTokens ?? ctx.config.maxOutputTokens;
  const responses = Array.isArray(stage.responses) ? stage.responses : [];
  stored.responses = responses.map((r: CompetitorResponse) => {
    const text = typeof r.text === 'string' ? r.text : '';
    // E4 — m respostas do mesmo contestant no mesmo cenário: cada repetição é
    // uma célula própria (`rep`), com o próprio texto/hash.
    const line = ensureCell(cells, stage.index, r.contestantId, responseRep(r));
    line.text = text;
    line.hash = cachedHash(r, 'text', text);
    const out: Record<string, unknown> = { ...r };
    delete out.text;
    out.textHash = line.hash;
    // Campos que a leitura restaura (defaults/deriváveis) saem do record:
    // `modelId` igual ao contestantId, `status:'ok'`, `truncated:false` e
    // `maxTokens` igual ao teto padrão da etapa.
    if (out.modelId === out.contestantId) delete out.modelId;
    if (out.status === 'ok') delete out.status;
    if (out.truncated === false) delete out.truncated;
    if (defMax !== undefined && out.maxTokens === defMax) delete out.maxTokens;
    return out;
  });

  if (stage.referenceJudge) {
    const rj: Record<string, unknown> = { ...stage.referenceJudge };
    const rjRaw = stage.referenceJudge;
    if (rjRaw.explanationByContestant && typeof rjRaw.explanationByContestant === 'object') {
      const hashes: Record<string, string> = {};
      for (const [cid, expl] of Object.entries(rjRaw.explanationByContestant)) {
        const s = typeof expl === 'string' ? expl : '';
        const line = ensureCell(cells, stage.index, cid);
        line.explanation = s;
        hashes[cid] = cachedHash(rjRaw, `expl:${cid}`, s);
      }
      rj.explanationHashByContestant = hashes;
      delete rj.explanationByContestant;
    }
    if (rjRaw.judgeVotesByContestant && typeof rjRaw.judgeVotesByContestant === 'object') {
      const votesOut: Record<string, JudgeVote[]> = {};
      for (const [cid, votes] of Object.entries(rjRaw.judgeVotesByContestant)) {
        const lista = Array.isArray(votes) ? votes : [];
        const line = ensureCell(cells, stage.index, cid);
        const textos: Array<string | null> = [];
        let algum = false;
        const outVotes = lista.map((v: JudgeVote) => {
          if (!v || typeof v !== 'object' || typeof v.explanation !== 'string') {
            textos.push(null);
            return v;
          }
          algum = true;
          textos.push(v.explanation);
          const copy: JudgeVote = { ...v, explanationHash: cachedHash(v, 'expl', v.explanation) };
          delete copy.explanation;
          return copy;
        });
        if (algum) line.voteExplanations = textos;
        votesOut[cid] = outVotes;
      }
      rj.judgeVotesByContestant = votesOut;
    }
    const dec = stripDecisionCells(
      rjRaw.decisionByContestant,
      stage.index,
      cells,
      'decisionMotivo',
      'decisionMembers',
    );
    if (dec) rj.decisionByContestant = dec;
    stored.referenceJudge = rj;
  }

  let synthesizedJudge = false;
  if (stage.judge) {
    if (isSynthesizedReferenceJudge(stage)) {
      // Derivado de referenceJudge: sai do record e é remontado na leitura com
      // a mesma seed (blindRankMap/seedFromId) e os mesmos vereditos.
      delete stored.judge;
      synthesizedJudge = true;
    } else {
      let j: JudgeResult = { ...stage.judge };
      j = stripListwiseJudge(j, stage.index, cells);
      const dec = stripDecisionCells(
        j.decisionByContestant,
        stage.index,
        cells,
        'judgeDecisionMotivo',
        'judgeDecisionMembers',
      );
      if (dec) j = { ...j, decisionByContestant: dec };
      stored.judge = j;
    }
  }

  // Ordem determinística das linhas: ordem das respostas, depois cids restantes.
  const ordered: RunCellSidecarLine[] = [];
  const vistos = new Set<string>();
  for (const r of responses) {
    const key = cellKeyOf(r.contestantId, responseRep(r));
    if (vistos.has(key)) continue;
    vistos.add(key);
    const line = cells.get(key);
    if (line) ordered.push(line);
  }
  for (const key of [...cells.keys()].sort()) {
    if (vistos.has(key)) continue;
    ordered.push(cells.get(key)!);
  }

  return {
    stage: stored as unknown as StageRecord,
    lines: ordered,
    synthesizedJudge,
    specIndexed,
  };
}

// Cache por OBJETO de etapa: numa run real o mesmo objeto de etapa é regravado
// a cada saveRun (com respostas/juiz sendo preenchidos ao longo do caminho).
// Re-strippar as 2.000 etapas a cada save custava ~50-90 ms; com o cache só as
// etapas que mudaram (novas respostas, juiz, duelo, `skipped`…) são refeitas.
interface StageStripCacheEntry {
  config: object;
  spec: unknown;
  responses: unknown;
  respLen: number;
  firstResp: unknown;
  lastResp: unknown;
  refJudge: unknown;
  judge: unknown;
  duels: unknown;
  security: unknown;
  gabaritoCall: unknown;
  live: unknown;
  skipped: unknown;
  skippedContestants: unknown;
  incomplete: unknown;
  incompleteReason: unknown;
  error: unknown;
  finishedAt: unknown;
  result: ReturnType<typeof stripStage>;
}

const stageStripCache = new WeakMap<StageRecord, StageStripCacheEntry>();

function stripStageCached(ctx: StripCtx, stage: StageRecord): ReturnType<typeof stripStage> {
  const rs = stage.responses ?? [];
  const c = stageStripCache.get(stage);
  if (
    c &&
    c.config === (ctx.config as object) &&
    c.spec === stage.spec &&
    c.responses === stage.responses &&
    c.respLen === rs.length &&
    c.firstResp === rs[0] &&
    c.lastResp === rs[rs.length - 1] &&
    c.refJudge === stage.referenceJudge &&
    c.judge === stage.judge &&
    c.duels === stage.duels &&
    c.security === stage.security &&
    c.gabaritoCall === stage.gabaritoCall &&
    c.live === stage.live &&
    c.skipped === stage.skipped &&
    c.skippedContestants === stage.skippedContestants &&
    c.incomplete === stage.incomplete &&
    c.incompleteReason === stage.incompleteReason &&
    c.error === stage.error &&
    c.finishedAt === stage.finishedAt
  ) {
    return c.result;
  }
  const result = stripStage(ctx, stage);
  stageStripCache.set(stage, {
    config: ctx.config as object,
    spec: stage.spec,
    responses: stage.responses,
    respLen: rs.length,
    firstResp: rs[0],
    lastResp: rs[rs.length - 1],
    refJudge: stage.referenceJudge,
    judge: stage.judge,
    duels: stage.duels,
    security: stage.security,
    gabaritoCall: stage.gabaritoCall,
    live: stage.live,
    skipped: stage.skipped,
    skippedContestants: stage.skippedContestants,
    incomplete: stage.incomplete,
    incompleteReason: stage.incompleteReason,
    error: stage.error,
    finishedAt: stage.finishedAt,
    result,
  });
  return result;
}

/** Serializa linhas no NDJSON do sidecar (uma JSON por linha, `\n` no fim). */
export function serializeRunCellLines(lines: readonly RunCellSidecarLine[]): string {
  return lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : '');
}

/**
 * Transforma o record cheio na forma enxuta + linhas do sidecar.
 *
 * Puro e NÃO muta o record recebido (o orquestrador segue com o record vivo,
 * eventos e `--json` continuam com os textos). Se a run não é grande (ou não
 * há texto nenhum a mover), devolve o próprio record (`stripped: false`).
 *
 * `target` diz para onde o sidecar vai: `{ file }` no Node, `{ store }` no
 * navegador — vira campo do marcador `responsesSidecar`.
 */
export function stripRunForSidecar(
  record: RunRecord,
  target: { file?: string; store?: string } = {},
): StripOutcome {
  if (!usesResponseSidecar(record)) {
    return { record, lines: [], stripped: false, omitted: [] };
  }
  // Record que já veio enxuto e sem os textos: não há como recompor as linhas
  // (ex.: leitura com sidecar ausente sendo regravada). Devolve como está.
  if (hasSidecarMarker(record) && !sidecarTextsComplete(record)) {
    return {
      record,
      lines: [],
      stripped: true,
      omitted: [...(record.responsesSidecar?.omitted ?? [])],
    };
  }
  return stripAlreadyChecked(record, target);
}

function stripAlreadyChecked(record: RunRecord, target: { file?: string; store?: string }): StripOutcome {
  const ctx = buildStripCtx(record);
  const results = (record.stages ?? []).map((stage) => stripStageCached(ctx, stage));
  return assembleStripped(record, target, results);
}

function assembleStripped(
  record: RunRecord,
  target: { file?: string; store?: string },
  results: Array<ReturnType<typeof stripStage>>,
): StripOutcome {
  const stages: StageRecord[] = [];
  const lines: RunCellSidecarLine[] = [];
  let anySynth = false;
  let anySpec = false;
  for (const r of results) {
    stages.push(r.stage);
    lines.push(...r.lines);
    anySynth ||= r.synthesizedJudge;
    anySpec ||= r.specIndexed;
  }
  if (lines.length === 0) {
    // Nada textual a mover (ex.: todas as etapas puladas): mantém o formato de hoje.
    return { record, lines: [], stripped: false, omitted: [] };
  }

  const omitted: SidecarOmittedPart[] = [];
  const stored: Record<string, unknown> = { ...record, stages };
  if (record.itemSaturation !== undefined) {
    delete stored.itemSaturation;
    omitted.push('itemSaturation');
  }
  if (anySynth) omitted.push('judge');
  if (anySpec) omitted.push('specs');
  const marker: ResponsesSidecarRef = {
    format: RUN_RESPONSES_FORMAT,
    ...(target.file ? { file: target.file } : {}),
    ...(target.store ? { store: target.store } : {}),
    count: lines.length,
    stageCount: stages.length,
    ...(omitted.length ? { omitted } : {}),
  };
  stored.responsesSidecar = marker;
  return {
    record: stored as unknown as RunRecord,
    lines,
    stripped: true,
    omitted,
  };
}

/**
 * Versão ASSÍNCRONA do strip (navegador/importação com progresso): mesma
 * regra do `stripRunForSidecar`, processando em blocos de `chunkSize` etapas e
 * chamando `onProgress(done,total)` entre blocos para a UI repintar. O Node
 * usa a síncrona (sem yield: o CLI não tem UI para pintar).
 */
export async function stripRunForSidecarAsync(
  record: RunRecord,
  target: { file?: string; store?: string } = {},
  opts: { chunkSize?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<StripOutcome> {
  if (!usesResponseSidecar(record)) {
    opts.onProgress?.(1, 1);
    return { record, lines: [], stripped: false, omitted: [] };
  }
  if (hasSidecarMarker(record) && !sidecarTextsComplete(record)) {
    opts.onProgress?.(1, 1);
    return {
      record,
      lines: [],
      stripped: true,
      omitted: [...(record.responsesSidecar?.omitted ?? [])],
    };
  }
  const ctx = buildStripCtx(record);
  const stages = record.stages ?? [];
  const total = stages.length;
  const chunk = Math.max(1, opts.chunkSize ?? 50);
  const results: Array<ReturnType<typeof stripStage>> = [];
  for (let i = 0; i < total; i += chunk) {
    for (let j = i; j < Math.min(total, i + chunk); j++) {
      results.push(stripStageCached(ctx, stages[j]));
    }
    opts.onProgress?.(Math.min(total, i + chunk), total);
    // Devolve o controle ao event loop (a UI pinta a barra de progresso).
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  if (total === 0) opts.onProgress?.(1, 1);
  return assembleStripped(record, target, results);
}

// ---------------------------------------------------------------------------
// Parse do NDJSON
// ---------------------------------------------------------------------------

export interface ParsedSidecar {
  lines: RunCellSidecarLine[];
  /** Linhas inválidas NO MEIO (corrupção real). */
  corruptLines: number;
  /** Fragmento final sem quebra de linha (kill no meio do append) — descartado. */
  tornTail: boolean;
  /** Mensagens curtas das linhas corruptas (para diagnóstico). */
  errors: string[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function validLine(v: unknown): v is RunCellSidecarLine {
  if (!isRecord(v)) return false;
  if (v.t !== 'cell') return false;
  if (typeof v.stage !== 'number' || !Number.isInteger(v.stage) || v.stage < 0) return false;
  if (typeof v.cid !== 'string' || !v.cid) return false;
  if (typeof v.text !== 'string') return false;
  if (typeof v.hash !== 'string' || !v.hash) return false;
  return true;
}

/**
 * Lê o NDJSON do sidecar. Linha final rasgada (sem `\n` e JSON inválido) é o
 * resultado esperado de um kill no meio do append — é descartada SEM contar
 * como corrupção. Linha inválida no meio (com `\n`) = corrupção.
 */
export function parseRunResponsesNdjson(text: string): ParsedSidecar {
  const out: ParsedSidecar = { lines: [], corruptLines: 0, tornTail: false, errors: [] };
  if (typeof text !== 'string' || text === '') return out;
  const terminaComNl = text.endsWith('\n');
  const partes = text.split('\n');
  // O último elemento depois do split pode ser '' (terminou com \n) ou o resto.
  for (let i = 0; i < partes.length; i++) {
    const linha = partes[i];
    if (!linha.trim()) continue;
    const ehUltimo = i === partes.length - 1;
    let raw: unknown;
    try {
      raw = JSON.parse(linha);
    } catch {
      if (ehUltimo && !terminaComNl) {
        out.tornTail = true;
        continue;
      }
      out.corruptLines += 1;
      if (out.errors.length < 5) out.errors.push(`linha ${i + 1}: JSON inválido`);
      continue;
    }
    if (!validLine(raw)) {
      out.corruptLines += 1;
      if (out.errors.length < 5) out.errors.push(`linha ${i + 1}: forma inválida`);
      continue;
    }
    out.lines.push(raw);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Síntese do judge derivado + itemSaturation (reidratação)
// ---------------------------------------------------------------------------

/**
 * Remonta o `JudgeResult` sintetizado a partir de `referenceJudge` — MESMA
 * regra do orquestrador (rank por VERDICT_SCORE, desempate pelo shuffle cego
 * semeado pela pergunta; aceitável = veredito != 'nao'). Só é usado para o
 * `judge` que o strip tirou do record.
 */
export function synthesizeReferenceJudge(record: RunRecord, stage: StageRecord): JudgeResult | undefined {
  const rj = stage.referenceJudge;
  if (!rj) return undefined;
  const eliminados = new Set<string>(
    Object.entries(stage.skippedContestants ?? {})
      .filter(([, motivo]) => motivo === 'eliminated')
      .map(([id]) => id),
  );
  const ativos = (record.contestants ?? []).filter((c) => !eliminados.has(c.id));
  const ordemCega = blindRankMap(
    ativos.map((c) => c.id),
    seedFromId(stage.spec?.question ?? ''),
  );
  const ranked = [...ativos]
    .filter((c) => rj.verdictByContestant[c.id] !== undefined)
    .sort(
      (a, b) =>
        VERDICT_SCORE[rj.verdictByContestant[b.id]] - VERDICT_SCORE[rj.verdictByContestant[a.id]] ||
        (ordemCega.get(a.id) ?? 0) - (ordemCega.get(b.id) ?? 0),
    )
    .map((c) => c.id);
  return {
    rankedContestantIds: ranked,
    acceptableByContestant: Object.fromEntries(
      Object.entries(rj.verdictByContestant).map(([id, v]) => [id, v !== 'nao']),
    ),
    verdictByContestant: { ...rj.verdictByContestant },
    ...(rj.verdictSourceByContestant ? { verdictSourceByContestant: { ...rj.verdictSourceByContestant } } : {}),
    ...(rj.verdictErrorByContestant ? { verdictErrorByContestant: { ...rj.verdictErrorByContestant } } : {}),
    judges: [],
    blindMap: {},
    rawJudgeText: 'Juiz de referência (gabarito)',
    ...(rj.inconclusive !== undefined ? { inconclusive: rj.inconclusive } : {}),
  };
}

/** Recalcula `itemSaturation` das etapas (mesma conta do orquestrador). */
export function recomputeItemSaturation(record: RunRecord): RunRecord['itemSaturation'] {
  const contaveis = (record.stages ?? []).filter((s) => !s.skipped && !s.incomplete && !s.error);
  return itemSaturationReport(contaveis as unknown as Parameters<typeof itemSaturationReport>[0]);
}

// ---------------------------------------------------------------------------
// Rehidratação (textos + derivados)
// ---------------------------------------------------------------------------

interface TextPlan {
  responses: Array<{ r: CompetitorResponse; text: string }>;
  explanations: Array<{ rj: ReferenceJudgeResult; cid: string; hash: string; text: string }>;
  votes: Array<{ vote: JudgeVote; explanation: string }>;
  decision: Array<{
    cell: DecisionJudgeCell;
    motivoKey: 'decisionMotivo' | 'judgeDecisionMotivo';
    membersKey: 'decisionMembers' | 'judgeDecisionMembers';
    motivo: string;
    members?: Array<{ member: DecisionJudgeMember; text: string }>;
  }>;
  listwise: Array<{ verdict: JudgeVerdict; text: string }>;
  missingCells: number;
  mismatches: number;
}

function expectedTextsPresent(record: RunRecord): boolean {
  // Verifica se TODOS os hashes do record batem com os textos presentes — é o
  // que distingue "record já hidratado" de "record enxuto sem textos".
  for (const st of record.stages ?? []) {
    for (const r of st.responses ?? []) {
      if (typeof r.textHash === 'string' && sidecarHash(r.text ?? '') !== r.textHash) return false;
    }
    const rj = st.referenceJudge;
    if (rj) {
      const exp = rj.explanationHashByContestant ?? {};
      for (const [cid, h] of Object.entries(exp)) {
        if (typeof rj.explanationByContestant?.[cid] !== 'string') return false;
        if (sidecarHash(rj.explanationByContestant[cid]) !== h) return false;
      }
      for (const votes of Object.values(rj.judgeVotesByContestant ?? {})) {
        for (const v of votes ?? []) {
          if (typeof v.explanationHash === 'string' && sidecarHash(v.explanation ?? '') !== v.explanationHash) {
            return false;
          }
        }
      }
      if (!decisionTextsPresent(rj.decisionByContestant)) return false;
    }
    if (st.judge) {
      if (!decisionTextsPresent(st.judge.decisionByContestant)) return false;
      for (const j of st.judge.judges ?? []) {
        for (const v of j.verdicts ?? []) {
          if (typeof v.motivoHash === 'string' && sidecarHash(v.motivo ?? '') !== v.motivoHash) return false;
        }
      }
    }
  }
  return true;
}

function decisionTextsPresent(cells: Record<string, DecisionJudgeCell> | undefined): boolean {
  if (!cells) return true;
  for (const cell of Object.values(cells)) {
    if (typeof cell.motivoHash === 'string') {
      if (typeof cell.motivo !== 'string' || sidecarHash(cell.motivo) !== cell.motivoHash) return false;
    }
    for (const m of cell.members ?? []) {
      if (typeof m.motivoHash === 'string') {
        if (typeof m.motivo !== 'string' || sidecarHash(m.motivo) !== m.motivoHash) return false;
      }
    }
  }
  return true;
}

/**
 * `true` quando TODOS os textos que o record declara como estando no sidecar
 * estão presentes e batem com os hashes gravados. Record sem marcador = true
 * (textos inline). Serve para export/import não emitirem record sem textos.
 */
export function sidecarTextsComplete(record: RunRecord): boolean {
  if (!hasSidecarMarker(record)) return true;
  const cache = completeCache.get(record);
  if (cache !== undefined) return cache;
  const ok = expectedTextsPresent(record);
  completeCache.set(record, ok);
  return ok;
}

// Cache de "record com sidecar está hidratado": validar todos os hashes custa
// ~1 hash por texto (2.000 × 7 ≈ 8 MB) — não pode rodar a cada saveRun nem a
// cada export. A reidratação grava o veredito; records novos (sem marcador)
// nem passam por aqui.
const completeCache = new WeakMap<object, boolean>();

function applyTextPlan(plan: TextPlan): void {
  for (const { r, text } of plan.responses) r.text = text;
  for (const { rj, cid, text } of plan.explanations) {
    (rj.explanationByContestant ??= {})[cid] = text;
  }
  for (const { vote, explanation } of plan.votes) vote.explanation = explanation;
  for (const { cell, motivo, members } of plan.decision) {
    cell.motivo = motivo;
    for (const { member, text } of members ?? []) member.motivo = text;
  }
  for (const { verdict, text } of plan.listwise) verdict.motivo = text;
}

/** Estado "sem textos": defaults restaurados e textos vazios (nunca meio-texto). */
function applyMissingTextState(record: RunRecord): void {
  for (const st of record.stages ?? []) {
    const defMax = st.spec?.maxTokens ?? record.config?.maxOutputTokens;
    for (const r of st.responses ?? []) {
      r.text = '';
      if (r.modelId === undefined) r.modelId = r.contestantId;
      if (r.status === undefined) r.status = 'ok';
      if (r.truncated === undefined && (r.status === 'ok' || r.status === 'refused')) r.truncated = false;
      if (r.maxTokens === undefined && (r.status === 'ok' || r.status === 'refused') && defMax !== undefined) {
        r.maxTokens = defMax;
      }
    }
    const rj = st.referenceJudge;
    if (rj) {
      rj.explanationByContestant = rj.explanationByContestant ?? {};
      for (const votes of Object.values(rj.judgeVotesByContestant ?? {})) {
        for (const v of votes ?? []) delete v.explanation;
      }
      if (rj.decisionByContestant) {
        for (const cell of Object.values(rj.decisionByContestant)) {
          cell.motivo = cell.motivo ?? '';
          for (const m of cell.members ?? []) delete m.motivo;
        }
      }
    }
    if (st.judge) {
      if (st.judge.decisionByContestant) {
        for (const cell of Object.values(st.judge.decisionByContestant)) {
          cell.motivo = cell.motivo ?? '';
          for (const m of cell.members ?? []) delete m.motivo;
        }
      }
      for (const j of st.judge.judges ?? []) {
        for (const v of j.verdicts ?? []) v.motivo = v.motivo ?? '';
      }
    }
  }
}

/** Preenche defaults que o strip tirou (sempre, com ou sem textos). */
function restoreResponseDefaults(record: RunRecord): void {
  for (const st of record.stages ?? []) {
    const defMax = st.spec?.maxTokens ?? record.config?.maxOutputTokens;
    for (const r of st.responses ?? []) {
      if (r.modelId === undefined) r.modelId = r.contestantId;
      if (r.status === undefined) r.status = 'ok';
      if (r.truncated === undefined && (r.status === 'ok' || r.status === 'refused')) r.truncated = false;
      if (r.maxTokens === undefined && (r.status === 'ok' || r.status === 'refused') && defMax !== undefined) {
        r.maxTokens = defMax;
      }
    }
  }
}

function buildTextPlan(record: RunRecord, parsed: ParsedSidecar): TextPlan {
  const plan: TextPlan = {
    responses: [],
    explanations: [],
    votes: [],
    decision: [],
    listwise: [],
    missingCells: 0,
    mismatches: 0,
  };
  const byKey = new Map<string, RunCellSidecarLine[]>();
  // E4 — células por (etapa, contestant, repetição): respostas do mesmo
  // contestant no mesmo cenário têm `rep` 0..m−1; explicações/decisões moram
  // na rep 0. Sidecars antigos/sem `rep` agrupam em rep 0.
  const byKeyRep = new Map<string, RunCellSidecarLine[]>();
  for (const l of parsed.lines) {
    const key = `${l.stage}\u0000${l.cid}`;
    const arr = byKey.get(key);
    if (arr) arr.push(l);
    else byKey.set(key, [l]);
    const keyRep = `${l.stage}\u0000${l.cid}\u0000${l.rep ?? 0}`;
    const arrRep = byKeyRep.get(keyRep);
    if (arrRep) arrRep.push(l);
    else byKeyRep.set(keyRep, [l]);
  }
  const achar = (
    stage: number,
    cid: string,
    match: (l: RunCellSidecarLine) => boolean,
  ): { line?: RunCellSidecarLine; hadAny: boolean } => {
    const arr = byKey.get(`${stage}\u0000${cid}`) ?? [];
    for (let i = arr.length - 1; i >= 0; i--) {
      if (match(arr[i])) return { line: arr[i], hadAny: arr.length > 0 };
    }
    return { hadAny: arr.length > 0 };
  };
  const falta = (hadAny: boolean): void => {
    if (hadAny) plan.mismatches += 1;
    else plan.missingCells += 1;
  };

  for (const st of record.stages ?? []) {
    for (const r of st.responses ?? []) {
      const rep = responseRep(r);
      const listaRep = byKeyRep.get(`${st.index}\u0000${r.contestantId}\u0000${rep}`) ?? [];
      const acharRep = (match: (l: RunCellSidecarLine) => boolean): RunCellSidecarLine | undefined => {
        for (let i = listaRep.length - 1; i >= 0; i--) {
          if (match(listaRep[i])) return listaRep[i];
        }
        return undefined;
      };
      const h = r.textHash;
      if (typeof h !== 'string') {
        falta(listaRep.length > 0);
        continue;
      }
      const linha = acharRep((l) => l.hash === h && sidecarHash(l.text) === h);
      if (!linha) {
        falta(listaRep.length > 0);
        continue;
      }
      plan.responses.push({ r, text: linha.text });
    }
    const rj = st.referenceJudge;
    if (rj) {
      for (const [cid, h] of Object.entries(rj.explanationHashByContestant ?? {})) {
        const achado = achar(
          st.index,
          cid,
          (l) => typeof l.explanation === 'string' && sidecarHash(l.explanation) === h,
        );
        if (!achado.line) {
          if (achado.hadAny || byKey.has(`${st.index}\u0000${cid}`)) plan.mismatches += 1;
          else plan.missingCells += 1;
          continue;
        }
        plan.explanations.push({ rj, cid, hash: h, text: achado.line.explanation! });
      }
      for (const [cid, votes] of Object.entries(rj.judgeVotesByContestant ?? {})) {
        (votes ?? []).forEach((v, k) => {
          if (typeof v.explanationHash !== 'string') return;
          const achado = achar(
            st.index,
            cid,
            (l) =>
              Array.isArray(l.voteExplanations) &&
              typeof l.voteExplanations[k] === 'string' &&
              sidecarHash(l.voteExplanations[k] as string) === v.explanationHash,
          );
          if (!achado.line) {
            if (achado.hadAny || byKey.has(`${st.index}\u0000${cid}`)) plan.mismatches += 1;
            else plan.missingCells += 1;
            return;
          }
          plan.votes.push({ vote: v, explanation: achado.line.voteExplanations![k] as string });
        });
      }
      collectDecisionPlan(st.index, rj.decisionByContestant, 'decisionMotivo', 'decisionMembers', achar, plan);
    }
    if (st.judge) {
      collectDecisionPlan(
        st.index,
        st.judge.decisionByContestant,
        'judgeDecisionMotivo',
        'judgeDecisionMembers',
        achar,
        plan,
      );
      for (const j of st.judge.judges ?? []) {
        for (const v of j.verdicts ?? []) {
          if (typeof v.motivoHash !== 'string') continue;
          const achado = achar(
            st.index,
            v.contestantId,
            (l) =>
              typeof l.listwiseMotivos?.[j.judgeModelId] === 'string' &&
              sidecarHash(l.listwiseMotivos[j.judgeModelId]) === v.motivoHash,
          );
          if (!achado.line) {
            if (achado.hadAny || byKey.has(`${st.index}\u0000${v.contestantId}`)) plan.mismatches += 1;
            else plan.missingCells += 1;
            continue;
          }
          plan.listwise.push({ verdict: v, text: achado.line.listwiseMotivos![j.judgeModelId] });
        }
      }
    }
  }
  return plan;
}

function collectDecisionPlan(
  stage: number,
  cells: Record<string, DecisionJudgeCell> | undefined,
  motivoKey: 'decisionMotivo' | 'judgeDecisionMotivo',
  membersKey: 'decisionMembers' | 'judgeDecisionMembers',
  achar: (
    stage: number,
    cid: string,
    match: (l: RunCellSidecarLine) => boolean,
  ) => { line?: RunCellSidecarLine; hadAny: boolean },
  plan: TextPlan,
): void {
  if (!cells) return;
  for (const [cid, cell] of Object.entries(cells)) {
    if (typeof cell.motivoHash !== 'string') continue;
    const achado = achar(stage, cid, (l) => {
      const t = l[motivoKey];
      return typeof t === 'string' && sidecarHash(t) === cell.motivoHash;
    });
    if (!achado.line) {
      if (achado.hadAny) plan.mismatches += 1;
      else plan.missingCells += 1;
      continue;
    }
    const members: Array<{ member: DecisionJudgeMember; text: string }> = [];
    let memberMissing = false;
    (cell.members ?? []).forEach((m, k) => {
      if (typeof m.motivoHash !== 'string') return;
      const texts = achado.line![membersKey];
      const t = Array.isArray(texts) ? texts[k] : undefined;
      if (typeof t !== 'string' || sidecarHash(t) !== m.motivoHash) {
        if (achado.hadAny) plan.mismatches += 1;
        else plan.missingCells += 1;
        memberMissing = true;
        return;
      }
      members.push({ member: m, text: t });
    });
    if (memberMissing) continue;
    plan.decision.push({
      cell,
      motivoKey,
      membersKey,
      motivo: achado.line[motivoKey] as string,
      ...(members.length ? { members } : {}),
    });
  }
}

/**
 * Reidrata o record (já normalizado) a partir do sidecar.
 *
 * `sidecar`: `null` = arquivo/entrada ausente; `{ ndjson }` = conteúdo lido.
 * Sem marcador `responsesSidecar` o record é devolvido como está (`inline`).
 *
 * Sempre reidrata o que NÃO depende do sidecar (specs por `specIndex`, judge
 * sintetizado, `itemSaturation`). Os textos só são aplicados se o sidecar
 * estiver íntegro E todos os hashes baterem — senão o record volta SEM textos
 * (nunca meio-texto) e o status diz `missing`/`corrupt`.
 */
export function rehydrateRunFromSidecar(
  record: RunRecord,
  sidecar: { ndjson: string } | null,
): RehydrateOutcome {
  const marker = record.responsesSidecar;
  if (!marker) {
    return { record, status: 'inline', missingCells: 0, corruptLines: 0 };
  }
  if (marker.format !== RUN_RESPONSES_FORMAT) {
    return {
      record,
      status: 'corrupt',
      missingCells: 0,
      corruptLines: 0,
      detail: `marcador de sidecar em formato desconhecido (${String((marker as { format?: unknown }).format)})`,
    };
  }

  // 1) specs por specIndex (config.customStages continua no record).
  const custom = Array.isArray(record.config?.customStages) ? record.config.customStages : [];
  for (const st of record.stages ?? []) {
    if (st.spec === undefined && typeof st.specIndex === 'number') {
      const spec = custom[st.specIndex];
      if (spec && typeof spec === 'object') {
        // Referência ao spec do config (read-only na leitura): clonar 2.000
        // specs com structuredClone custava ~150 ms por `loadRun`.
        if (st.specPatch) {
          const merged: Record<string, unknown> = {
            ...(spec as unknown as Record<string, unknown>),
            ...(st.specPatch.set ?? {}),
          };
          for (const k of st.specPatch.del ?? []) delete merged[k];
          st.spec = merged as unknown as StageSpec;
        } else {
          st.spec = spec as StageSpec;
        }
        delete st.specIndex;
        delete st.specPatch;
      }
    }
  }

  // 2) judge sintetizado (o strip só o tirou quando era derivado de referenceJudge).
  const omitted = new Set(marker.omitted ?? []);
  if (omitted.has('judge')) {
    for (const st of record.stages ?? []) {
      if (!st.judge && st.referenceJudge) {
        const synth = synthesizeReferenceJudge(record, st);
        if (synth) st.judge = synth;
      }
    }
  }

  // 3) textos do sidecar.
  let status: RehydrateOutcome['status'] = 'ok';
  let missingCells = 0;
  let corruptLines = 0;
  let detail: string | undefined;

  if (sidecar === null) {
    status = 'missing';
    detail =
      marker.file
        ? `sidecar de respostas ausente (runs/${marker.file})`
        : 'sidecar de respostas ausente no armazenamento local';
  } else {
    const parsed = parseRunResponsesNdjson(sidecar.ndjson);
    corruptLines = parsed.corruptLines;
    if (parsed.corruptLines > 0) {
      status = 'corrupt';
      detail = `sidecar de respostas corrompido (${parsed.corruptLines} linha(s) inválida(s)${parsed.errors[0] ? `: ${parsed.errors[0]}` : ''})`;
    } else {
      const plan = buildTextPlan(record, parsed);
      missingCells = plan.missingCells;
      if (plan.mismatches > 0) {
        status = 'corrupt';
        detail = `sidecar de respostas não bate com os hashes do record (${plan.mismatches} célula(s) divergente(s))`;
      } else if (plan.missingCells > 0) {
        status = 'missing';
        detail = `sidecar de respostas incompleto (${plan.missingCells} célula(s) sem texto)`;
      } else {
        status = 'ok';
        applyTextPlan(plan);
      }
    }
  }

  if (status !== 'ok') {
    // Nunca meio-texto: zera qualquer texto parcial e restaura defaults.
    for (const st of record.stages ?? []) {
      for (const r of st.responses ?? []) r.text = '';
      if (st.referenceJudge) {
        st.referenceJudge.explanationByContestant = {};
        for (const votes of Object.values(st.referenceJudge.judgeVotesByContestant ?? {})) {
          for (const v of votes ?? []) delete v.explanation;
        }
      }
      if (st.judge) {
        for (const j of st.judge.judges ?? []) {
          for (const v of j.verdicts ?? []) v.motivo = v.motivo ?? '';
        }
      }
    }
    applyMissingTextState(record);
  } else {
    restoreResponseDefaults(record);
  }

  // 4) itemSaturation derivado (recalculado de stages/specs/vereditos).
  if (omitted.has('itemSaturation') && record.itemSaturation === undefined) {
    record.itemSaturation = recomputeItemSaturation(record);
  }

  completeCache.set(record, status === 'ok');
  return { record, status, missingCells, corruptLines, ...(detail ? { detail } : {}) };
}

// ---------------------------------------------------------------------------
// Export/import: record completo e autocontido
// ---------------------------------------------------------------------------

/**
 * Cópia do record pronta para EXPORTAR (artefato `runs export`, exchange@1):
 * remove o marcador do sidecar e o `specIndex` (specs já vêm reidratadas no
 * record), mantendo textos/hashes. NÃO muta o original.
 */
export function exportableRunRecord(record: RunRecord): RunRecord {
  const temSpecIndex = (record.stages ?? []).some((st) => st.specIndex !== undefined);
  if (!hasSidecarMarker(record) && !temSpecIndex) return record;
  const out: RunRecord = { ...record, stages: (record.stages ?? []).map((st) => {
    if (st.specIndex === undefined) return st;
    const copy: StageRecord = { ...st };
    delete copy.specIndex;
    delete copy.specPatch;
    return copy;
  }) };
  delete out.responsesSidecar;
  return out;
}

function stripInternalFieldsDeep(record: RunRecord): RunRecord {
  const out = structuredClone(record) as RunRecord;
  delete out.responsesSidecar;
  delete (out as { importedAt?: string }).importedAt;
  for (const st of out.stages ?? []) {
    delete st.specIndex;
    delete st.specPatch;
    for (const r of st.responses ?? []) delete r.textHash;
    const rj = st.referenceJudge;
    if (rj) {
      delete rj.explanationHashByContestant;
      for (const votes of Object.values(rj.judgeVotesByContestant ?? {})) {
        for (const v of votes ?? []) delete v.explanationHash;
      }
      for (const cell of Object.values(rj.decisionByContestant ?? {})) {
        delete cell.motivoHash;
        for (const m of cell.members ?? []) delete m.motivoHash;
      }
    }
    if (st.judge) {
      for (const cell of Object.values(st.judge.decisionByContestant ?? {})) {
        delete cell.motivoHash;
        for (const m of cell.members ?? []) delete m.motivoHash;
      }
      for (const j of st.judge.judges ?? []) {
        for (const v of j.verdicts ?? []) delete v.motivoHash;
      }
    }
  }
  return out;
}

/**
 * Forma LÓGICA do record para comparar import/idempotência: remove os campos
 * internos do armazenamento grande (marcador, hashes, specIndex, importedAt).
 * Dois records iguais com representações diferentes (inline × sidecar) têm o
 * MESMO `contentHash(comparableRunRecord(r))`.
 */
export function comparableRunRecord(record: RunRecord): RunRecord {
  return stripInternalFieldsDeep(record);
}

/** Rótulo curto do estado de respostas para `runs show`/JSON. */
export function responsesStatusInfo(
  status: RehydrateOutcome['status'],
  marker: ResponsesSidecarRef | undefined,
  detail?: string,
): {
  state: RehydrateOutcome['status'];
  code?: 'run.responses_missing';
  message?: string;
  sidecar?: { format: string; file?: string; store?: string; count: number; stageCount: number };
} {
  const base = marker
    ? {
        sidecar: {
          format: marker.format,
          ...(marker.file ? { file: marker.file } : {}),
          ...(marker.store ? { store: marker.store } : {}),
          count: marker.count,
          stageCount: marker.stageCount,
        },
      }
    : {};
  if (status === 'missing' || status === 'corrupt') {
    return {
      state: status,
      code: 'run.responses_missing',
      message: detail ?? 'textos das respostas indisponíveis no sidecar',
      ...base,
    };
  }
  return { state: status, ...base };
}

/** Reconhece erro/aviso `run.responses_missing` por propriedade (nunca instanceof). */
export function isResponsesMissing(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'run.responses_missing');
}

/** Nome do arquivo do sidecar no Node (`runs/<id>.responses.ndjson`). */
export function sidecarFileName(runId: string): string {
  return `${runId}.responses.ndjson`;
}
