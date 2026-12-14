// D4 — PLANO DE HOLDOUT (puro): splits pinados, split por data, quase-duplicatas
// de fronteira, livro-razão e o p exigido do `strict`.
//
// Fonte ÚNICA do split para os quatro lugares que precisam concordar:
//   • treinador (`src/trainer.ts` / espelho web) via `selectionSplitView`;
//   • pré-voo de curadoria (`holdoutCurationIssue`, `src/cli/commands/run.ts`);
//   • estimativa (`plannedHoldoutStages`, `src/engine/costConfirmation.ts`);
//   • leitura do split (políticas/look gates da E2).
//
// Sem `training.holdout` (ou com ele mas sem `pinned`/`by:'date'`), o split é o
// de HOJE, byte a byte: `splitHoldout` intercalado por posição (piso de 10,
// razão default 0,3, teto 0,5). Nada de novo no caminho default.
//
// Com `training.holdout`:
//   • `pinned: true` — o papel (seleção/holdout) de cada item fica gravado em
//     `library/<profile>/holdout-split.json`. A primeira sessão sorteia,
//     estratificando por rótulo (`expected`) e por fatia (`dimensionTags`,
//     senão `tier`); as seguintes leem. Item novo recebe papel mantendo a
//     proporção; item antigo NUNCA muda. Quase-duplicatas (`src/dedup.ts`)
//     ficam do mesmo lado, com aviso.
//   • `by: 'date'` — o holdout são os itens com `observedAt` mais recente
//     (bloco mais recente); item sem data recusa com os ids.
//   • `maxLooks` (default 5) e `strict` (default false) — livro-razão
//     `library/<profile>/holdout-ledger.jsonl` (append-only): a k-ésima consulta
//     acima de `maxLooks` marca `reused`; com `strict`, o p exigido é
//     `0,05 / maxLooks` em vez de `0,05`.
//
// Puro (sem Node, sem fs, sem relógio): a leitura/gravação dos arquivos mora em
// `src/library.ts`; o CLI e o trainer passam os papéis (`roles`) lidos do
// disco. A SPA (sem filesystem) chama com `pinned: false` e usa o split de hoje.

import {
  HOLDOUT_ALPHA,
  HOLDOUT_RATIO_DEFAULT,
  MIN_HOLDOUT_SCENARIOS,
  MIN_SCENARIOS_FOR_HOLDOUT,
  holdoutSplitSize,
  holdoutStrength,
  splitHoldout,
  type HoldoutStrength,
} from '../holdout.js';
import {
  DEFAULT_ECHO_THRESHOLD,
  entityConflict,
  exactPairKey,
  normPrompt,
  rougeL,
} from '../dedup.js';
import { sha256Hex } from './hash.js';
import { scenarioLabelKey, scenarioSliceKey } from './scenarioSample.js';
import type { ExpectedSpec } from './groundTruth.js';
import type { HoldoutPlanConfig, StageSpec } from '../types.js';

export const HOLDOUT_SPLIT_FORMAT = 'prompt-builder-holdout-split@1';
export const HOLDOUT_LEDGER_FORMAT = 'prompt-builder-holdout-ledger@1';
export const HOLDOUT_SPLIT_FILE = 'holdout-split.json';
export const HOLDOUT_LEDGER_FILE = 'holdout-ledger.jsonl';
/** Quantas consultas ao holdout o default tolera antes de marcar `reused`. */
export const HOLDOUT_MAX_LOOKS_DEFAULT = 5;
/** `by` default do split: intercalado por posição (o de hoje) / pinado por hash. */
export const HOLDOUT_BY_DEFAULT: HoldoutBy = 'hash';

export type HoldoutBy = 'hash' | 'date';
export type HoldoutRole = 'selection' | 'holdout';
/** Papel por id de cenário (o que `library/<profile>/holdout-split.json` grava). */
export type HoldoutRoles = Record<string, HoldoutRole>;

/** Config mínima que o plano lê (TrainingConfig/RunConfig satisfazem). */
export interface HoldoutPlanSettings {
  holdoutRatio?: number;
  holdout?: HoldoutPlanConfig;
  /** Perfil da biblioteca de origem (preenchido por `resolveArenaLibrary`). */
  libraryProfile?: string;
}

/** Cenário mínimo que o plano lê (StageSpec satisfaz; id/observedAt opcionais). */
export interface HoldoutStageLike {
  id?: string;
  question: string;
  productContext?: string;
  expected?: ExpectedSpec;
  dimensionTags?: string[];
  tier?: string;
  observedAt?: string;
}

/** Parâmetros efetivos de `training.holdout` (defaults aplicados). */
export interface HoldoutPolicy {
  active: boolean;
  pinned: boolean;
  by: HoldoutBy;
  maxLooks: number;
  strict: boolean;
}

// ---------------------------------------------------------------------------
// Política e validação (puras e reutilizáveis pelo pré-voo)
// ---------------------------------------------------------------------------

/** `maxLooks` normalizado (inteiro ≥ 1; default 5). */
export function holdoutMaxLooks(config: HoldoutPlanSettings): number {
  const raw = config.holdout?.maxLooks;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return HOLDOUT_MAX_LOOKS_DEFAULT;
  return Math.max(1, Math.floor(raw));
}

/** `by` efetivo (`hash` default; `date` quando pedido). */
export function holdoutByOf(config: HoldoutPlanSettings): HoldoutBy {
  return config.holdout?.by === 'date' ? 'date' : HOLDOUT_BY_DEFAULT;
}

/** Parâmetros efetivos do holdout desta sessão. */
export function holdoutPolicy(config: HoldoutPlanSettings): HoldoutPolicy {
  const by = holdoutByOf(config);
  return {
    active: config.holdoutRatio !== 0,
    pinned: config.holdout?.pinned === true,
    by,
    maxLooks: holdoutMaxLooks(config),
    strict: config.holdout?.strict === true,
  };
}

/**
 * p exigido para a consulta ao holdout: α=0,05 (default) ou α/maxLooks quando
 * `strict` (Bonferroni sobre as `maxLooks` consultas planejadas: 0,01 com o
 * default 5). Só muda a DECISÃO de "validado"; o teste estatístico do holdout
 * continua α=0,05 (não mexemos em `pairedSignificance`).
 */
export function holdoutPRequired(config: HoldoutPlanSettings): number {
  const policy = holdoutPolicy(config);
  return policy.strict ? HOLDOUT_ALPHA / policy.maxLooks : HOLDOUT_ALPHA;
}

/** p exigido formatado em PT-BR (0,01 / 0,05) — texto de decisão e relatório. */
export function formatPRequired(p: number): string {
  return p
    .toFixed(4)
    .replace(/0+$/u, '')
    .replace(/\.$/u, '')
    .replace('.', ',');
}

export type HoldoutPlanIssueCode =
  | 'holdout.pinned_requires_id'
  | 'holdout.duplicate_id'
  | 'holdout.missing_observed_at'
  | 'holdout.requires_exact_list'
  | 'holdout.only_training';

export interface HoldoutPlanIssue {
  code: HoldoutPlanIssueCode;
  message: string;
  /** Ids envolvidos (quando existem); para item sem id, o rótulo `#índice`. */
  ids: string[];
}

/** Erro de plano de holdout (pré-voo/CLI convertem em exit 3 citando ids). */
export class HoldoutPlanError extends Error {
  readonly code: HoldoutPlanIssueCode;
  readonly ids: string[];
  constructor(issue: HoldoutPlanIssue) {
    super(issue.message);
    this.name = 'HoldoutPlanError';
    this.code = issue.code;
    this.ids = [...issue.ids];
  }
}

/** É um `HoldoutPlanError`? (por `name`, nunca `instanceof` entre módulos). */
export function isHoldoutPlanError(err: unknown): err is HoldoutPlanError {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'HoldoutPlanError');
}

/**
 * Specs EXATAS da sessão quando elas são conhecidas antes do motor rodar:
 * `customStages` (biblioteca/custom) ou `scenarioSeed` cobrindo `stages`.
 * `undefined` = o datagen completa o que falta — cenário gerado não tem id nem
 * `observedAt` estável, então `pinned`/`by:'date'` recusam.
 */
export function exactHoldoutSpecs(config: {
  customStages?: readonly StageSpec[];
  scenarioSeed?: readonly StageSpec[];
  stages?: number;
}): StageSpec[] | undefined {
  if (config.customStages && config.customStages.length > 0) return [...config.customStages];
  const seed = config.scenarioSeed ?? [];
  if (seed.length > 0 && seed.length >= (config.stages ?? 0)) return [...seed];
  return undefined;
}

function observedAtMs(raw: string | undefined): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function stageLabel(stage: HoldoutStageLike, index: number): string {
  const id = typeof stage.id === 'string' && stage.id.trim() ? stage.id.trim() : '';
  return id || `#${index + 1}`;
}

/**
 * Valida os requisitos de `pinned`/`by:'date'` sobre as specs exatas de um
 * contrato. `specs === 'deferred'` para biblioteca (`scenarios.from:'library'`):
 * a checagem acontece depois de resolver a seleção (`resolveArenaLibrary`).
 */
export function holdoutSpecIssues(
  specs: readonly HoldoutStageLike[] | undefined | 'deferred',
  config: HoldoutPlanSettings,
): HoldoutPlanIssue[] {
  const policy = holdoutPolicy(config);
  if (!policy.active || specs === 'deferred') return [];
  if (!policy.pinned && policy.by !== 'date') return [];
  if (specs === undefined) {
    const what =
      policy.pinned && policy.by === 'date'
        ? "pinned e by:'date' exigem cenários com id e observedAt (lista exata)"
        : policy.pinned
          ? 'pinar exige cenários com id (lista exata)'
          : "by:'date' exige observedAt em todos os cenários (lista exata)";
    return [
      {
        code: 'holdout.requires_exact_list',
        message:
          `${what}: cenários gerados pelo datagen não têm id/data estável — use a biblioteca ` +
          '(`scenarios.from: "library"`), ou forneça `customStages`/`scenarioSeed` cobrindo `stages`.',
        ids: [],
      },
    ];
  }
  const issues: HoldoutPlanIssue[] = [];
  if (policy.pinned) {
    const semId: string[] = [];
    const vistos = new Map<string, number>();
    const duplicados: string[] = [];
    specs.forEach((s, i) => {
      const id = typeof s.id === 'string' ? s.id.trim() : '';
      if (!id) {
        semId.push(stageLabel(s, i));
        return;
      }
      const prev = vistos.get(id);
      if (prev !== undefined) duplicados.push(id);
      else vistos.set(id, i);
    });
    if (semId.length > 0) {
      issues.push({
        code: 'holdout.pinned_requires_id',
        message:
          `pinar exige cenários com id: ${semId.length} cenário(s) sem id (${semId.join(', ')}). ` +
          'A biblioteca (`scenarios.from: "library"`) carrega o id do item; no arquivo, dê `id` a cada cenário.',
        ids: semId,
      });
    }
    if (duplicados.length > 0) {
      const uniq = [...new Set(duplicados)];
      issues.push({
        code: 'holdout.duplicate_id',
        message: `pinned exige ids únicos: id(s) repetido(s) — ${uniq.join(', ')}.`,
        ids: uniq,
      });
    }
  }
  if (policy.by === 'date') {
    const semData: string[] = [];
    specs.forEach((s, i) => {
      if (observedAtMs(s.observedAt) === undefined) semData.push(stageLabel(s, i));
    });
    if (semData.length > 0) {
      issues.push({
        code: 'holdout.missing_observed_at',
        message:
          `by:'date' exige observedAt em todos os cenários: ${semData.length} sem data (${semData.join(', ')}). ` +
          'Importe casos reais com `observedAt` (`library add --map observedAt=coluna`) ou use `by: "hash"`.',
        ids: semData,
      });
    }
  }
  return issues;
}

/** Valida o plano inteiro (specs exatas) e lança o 1º problema. */
export function assertHoldoutSpecs(
  specs: readonly HoldoutStageLike[] | undefined | 'deferred',
  config: HoldoutPlanSettings,
): void {
  const issues = holdoutSpecIssues(specs, config);
  if (issues.length > 0) throw new HoldoutPlanError(issues[0]!);
}

/**
 * Valida `training.holdout` num arena-config@1 recém-parseado (antes da
 * biblioteca ser resolvida): só treino; `pinned`/`by:'date'` exigem specs com
 * id/data; `scenarios.from:'library'` adia a checagem para `resolveArenaLibrary`.
 */
export function holdoutArenaIssue(file: {
  mode?: string;
  stages?: number;
  scenarios?: unknown;
  training?: HoldoutPlanSettings;
}): HoldoutPlanIssue | undefined {
  const training = file.training;
  if (!training || training.holdout === undefined) return undefined;
  // Fora do treino o parser de ARQUIVO (arena) aceita para a SPA avisar
  // "não se aplica ao modo X — ignorado" (guarda de métrica 0 silencioso); a
  // conversão para RunConfig (`arenaConfigToRunConfig`) recusa.
  if (file.mode !== undefined && file.mode !== 'training') return undefined;
  let specs: HoldoutStageLike[] | undefined | 'deferred';
  if (Array.isArray(file.scenarios)) {
    specs = (file.scenarios as Array<Record<string, unknown>>).map((s) => ({
      ...(typeof s.id === 'string' ? { id: s.id } : {}),
      question: typeof s.question === 'string' ? s.question : '',
      ...(typeof s.observedAt === 'string' ? { observedAt: s.observedAt } : {}),
    }));
  } else if (file.scenarios && typeof file.scenarios === 'object') {
    specs = 'deferred'; // biblioteca: resolveArenaLibrary valida os itens reais
  } else {
    specs = undefined; // datagen: cenários gerados não têm id/data estável
  }
  return holdoutSpecIssues(specs, { ...training, ...(file.stages !== undefined ? { stages: file.stages } : {}) })[0];
}

// ---------------------------------------------------------------------------
// Estratificação / data / quase-duplicatas
// ---------------------------------------------------------------------------

function holdoutHash(id: string): string {
  return sha256Hex(`prompt-builder:holdout:${id}`);
}

/** Chave de estrato do item: rótulo × fatia (`dimensionTags` senão `tier`). */
export function holdoutStratumKey(stage: HoldoutStageLike): string {
  return `${scenarioLabelKey(stage)}\u0000${scenarioSliceKey(stage)}`;
}

/**
 * Alocação de Hamilton (maiores restos): cada estrato recebe floor ou ceil da
 * cota exata (`size * n_estrato / N`) — os estratos ficam dentro de ±1 item da
 * proporção pedida. Determinística (empate de resto: chave do estrato).
 */
export function hamiltonAllocation(counts: ReadonlyMap<string, number>, size: number): Map<string, number> {
  const out = new Map<string, number>();
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  const chaves = [...counts.keys()].sort();
  for (const k of chaves) out.set(k, 0);
  if (size <= 0 || total <= 0) return out;
  const alvo = Math.min(size, total);
  const restos: Array<{ key: string; base: number; resto: number }> = [];
  let somatorio = 0;
  for (const k of chaves) {
    const c = counts.get(k) ?? 0;
    const exato = (alvo * c) / total;
    const base = Math.floor(exato);
    out.set(k, base);
    somatorio += base;
    restos.push({ key: k, base, resto: exato - base });
  }
  let sobra = alvo - somatorio;
  restos.sort((a, b) => b.resto - a.resto || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const r of restos) {
    if (sobra <= 0) break;
    const c = counts.get(r.key) ?? 0;
    if ((out.get(r.key) ?? 0) < c) {
      out.set(r.key, (out.get(r.key) ?? 0) + 1);
      sobra -= 1;
    }
  }
  // Sobra residual (estratos esgotados): distribui em ordem de chave.
  for (const k of chaves) {
    if (sobra <= 0) break;
    const c = counts.get(k) ?? 0;
    const atual = out.get(k) ?? 0;
    if (atual < c) {
      out.set(k, atual + 1);
      sobra -= 1;
    }
  }
  return out;
}

/**
 * Papéis da PRIMEIRA sessão pinada, estratificados por rótulo e fatia: os
 * `size` itens de holdout são os primeiros (por hash do id) de cada estrato,
 * com cota de Hamilton (floor/ceil → ±1 item da proporção). Determinístico e
 * independente da ordem de entrada.
 */
export function stratifiedHoldoutIndices(
  stages: readonly (HoldoutStageLike & { id: string })[],
  size: number,
): number[] {
  const porEstrato = new Map<string, number[]>();
  stages.forEach((s, i) => {
    const k = holdoutStratumKey(s);
    const lista = porEstrato.get(k);
    if (lista) lista.push(i);
    else porEstrato.set(k, [i]);
  });
  const counts = new Map([...porEstrato.entries()].map(([k, v]) => [k, v.length]));
  const cotas = hamiltonAllocation(counts, size);
  const escolhidos: number[] = [];
  for (const [k, indices] of porEstrato) {
    const cota = Math.min(cotas.get(k) ?? 0, indices.length);
    const ordenados = [...indices].sort((a, b) => {
      const ha = holdoutHash(stages[a]!.id);
      const hb = holdoutHash(stages[b]!.id);
      return ha < hb ? -1 : ha > hb ? 1 : a - b;
    });
    escolhidos.push(...ordenados.slice(0, cota));
  }
  return escolhidos.sort((a, b) => a - b);
}

/**
 * Papéis por DATA: os `size` itens com `observedAt` mais recente são holdout
 * (bloco mais recente); empate desempata por hash do id (determinístico). A
 * seleção não tem item posterior ao holdout (fora de empates no corte).
 */
export function dateHoldoutIndices(
  stages: readonly HoldoutStageLike[],
  size: number,
): number[] {
  const comData = stages.map((s, i) => ({
    i,
    ms: observedAtMs(s.observedAt) ?? Number.NEGATIVE_INFINITY,
    key: holdoutHash(s.id?.trim() || s.question),
  }));
  comData.sort((a, b) => b.ms - a.ms || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) || a.i - b.i);
  return comData
    .slice(0, Math.max(0, size))
    .map((x) => x.i)
    .sort((a, b) => a - b);
}

/** Par de quase-duplicatas detectado (índices na lista de entrada). */
export interface NearDuplicatePair {
  a: number;
  b: number;
  similarity: number;
  exact: boolean;
}

const NEAR_DUP_FULL_PAIR_LIMIT = 200;
const NEAR_DUP_CANDIDATE_BUDGET = 50_000;

function shinglesOf(question: string): string[] {
  const tokens = normPrompt(question).split(' ').filter(Boolean);
  if (tokens.length <= 1) return tokens;
  const out: string[] = [];
  for (let i = 0; i < tokens.length - 1; i += 1) out.push(`${tokens[i]} ${tokens[i + 1]}`);
  return out;
}

/**
 * Quase-duplicatas entre cenários (fonte única `src/dedup.ts`): par EXATO
 * (pergunta+contexto normalizados) ou pergunta com ROUGE-L ≥
 * `DEFAULT_ECHO_THRESHOLD` (o mesmo limiar do eco de template/import). Para
 * listas grandes usa bloqueio por bigramas + orçamento de candidatos.
 *
 * VETO DE ENTIDADE (`entityConflict`): duas perguntas que divergem em entidades
 * salientes (números, códigos, nomes próprios) NUNCA são "a mesma pergunta" —
 * é o eco de template (mesmo modelo com outra entidade), não quase-duplicata.
 * Sem o veto, mover "Caso 1" junto com "Caso 0" colapsaria estratos inteiros.
 */
export function findNearDuplicatePairs(
  stages: readonly HoldoutStageLike[],
  opts: { echoThreshold?: number } = {},
): NearDuplicatePair[] {
  const echo = opts.echoThreshold ?? DEFAULT_ECHO_THRESHOLD;
  const n = stages.length;
  const out: NearDuplicatePair[] = [];
  const vistos = new Set<string>();
  const push = (a: number, b: number, similarity: number, exact: boolean): void => {
    const [i, j] = a <= b ? [a, b] : [b, a];
    const key = `${i}:${j}`;
    if (vistos.has(key)) return;
    vistos.add(key);
    out.push({ a: i, b: j, similarity, exact });
  };
  if (n < 2) return out;

  // Par exato (pergunta + contexto normalizados).
  const porPar = new Map<string, number>();
  stages.forEach((s, i) => {
    const key = exactPairKey(s);
    const prev = porPar.get(key);
    if (prev === undefined) porPar.set(key, i);
    else push(prev, i, 1, true);
  });

  if (n <= NEAR_DUP_FULL_PAIR_LIMIT) {
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        if (vistos.has(`${i}:${j}`)) continue;
        if (entityConflict(stages[i]!.question, stages[j]!.question)) continue;
        const sim = rougeL(stages[i]!.question, stages[j]!.question);
        if (sim >= echo) push(i, j, Number(sim.toFixed(3)), false);
      }
    }
    return out;
  }

  // Bloqueio por bigramas (mesmo desenho do relatório de importação).
  const shingles = stages.map((s) => [...new Set(shinglesOf(s.question))]);
  const index = new Map<string, number[]>();
  shingles.forEach((list, i) => {
    for (const s of list) {
      const bucket = index.get(s);
      if (bucket) bucket.push(i);
      else index.set(s, [i]);
    }
  });
  let evaluations = 0;
  let esgotou = false;
  for (let i = 0; i < n && !esgotou; i += 1) {
    const sharedCounts = new Map<number, number>();
    for (const s of shingles[i]!) {
      const bucket = index.get(s);
      if (!bucket || bucket.length < 2 || bucket.length > 128) continue;
      for (const j of bucket) {
        if (j !== i) sharedCounts.set(j, (sharedCounts.get(j) ?? 0) + 1);
      }
    }
    for (const [j, shared] of sharedCounts) {
      if (j <= i) continue;
      const maxSize = Math.max(shingles[i]!.length, shingles[j]!.length);
      if (maxSize === 0 || shared / maxSize < 0.5) continue;
      if (evaluations >= NEAR_DUP_CANDIDATE_BUDGET) {
        esgotou = true;
        break;
      }
      evaluations += 1;
      if (vistos.has(`${i}:${j}`)) continue;
      if (entityConflict(stages[i]!.question, stages[j]!.question)) continue;
      const sim = rougeL(stages[i]!.question, stages[j]!.question);
      if (sim >= echo) push(i, j, Number(sim.toFixed(3)), false);
    }
  }
  return out.sort((x, y) => x.a - y.a || x.b - y.b);
}

/** Componentes conexos (union-find) dos pares de quase-duplicatas. */
function nearDuplicateClusters(n: number, pairs: readonly NearDuplicatePair[]): number[][] {
  const pai = Array.from({ length: n }, (_, i) => i);
  const achar = (x: number): number => {
    let r = x;
    while (pai[r] !== r) r = pai[r]!;
    while (pai[x] !== r) {
      const prox = pai[x]!;
      pai[x] = r;
      x = prox;
    }
    return r;
  };
  for (const p of pairs) {
    const ra = achar(p.a);
    const rb = achar(p.b);
    if (ra !== rb) pai[Math.max(ra, rb)] = Math.min(ra, rb);
  }
  const grupos = new Map<number, number[]>();
  for (let i = 0; i < n; i += 1) {
    const r = achar(i);
    const g = grupos.get(r);
    if (g) g.push(i);
    else grupos.set(r, [i]);
  }
  return [...grupos.values()];
}

function pairWarning(
  stages: readonly HoldoutStageLike[],
  p: NearDuplicatePair,
  lado: 'holdout' | 'selection',
): string {
  const idA = stageLabel(stages[p.a]!, p.a);
  const idB = stageLabel(stages[p.b]!, p.b);
  const sim = p.exact ? 'par exato' : `ROUGE-L ${p.similarity.toFixed(2)}`;
  return `quase-duplicata entre ${idA} e ${idB} (${sim}) atravessava a fronteira — os dois ficaram do mesmo lado (${lado})`;
}

/**
 * Corrige os papéis para que quase-duplicatas fiquem do MESMO lado (anti-
 * vazamento: se um item do cluster é holdout, todos viram holdout). Só age em
 * clusters com membros dos dois lados; avisa por par cruzado.
 */
function applyNearDuplicateCorrection(
  stages: readonly HoldoutStageLike[],
  base: HoldoutRole[],
  pairs: readonly NearDuplicatePair[],
): { roles: HoldoutRole[]; warnings: string[] } {
  if (pairs.length === 0) return { roles: [...base], warnings: [] };
  const roles = [...base];
  const warnings: string[] = [];
  const clusters = nearDuplicateClusters(stages.length, pairs);
  for (const cluster of clusters) {
    if (cluster.length < 2) continue;
    const temHoldout = cluster.some((i) => base[i] === 'holdout');
    if (!temHoldout) continue;
    for (const i of cluster) {
      if (roles[i] === 'selection') {
        roles[i] = 'holdout';
      }
    }
  }
  for (const p of pairs) {
    if (base[p.a] !== base[p.b]) warnings.push(pairWarning(stages, p, 'holdout'));
  }
  return { roles, warnings };
}

// ---------------------------------------------------------------------------
// Plano resolvido
// ---------------------------------------------------------------------------

/** Resultado do plano: seleção, holdout e os metadados para gravar o split/ledger. */
export interface ResolvedHoldoutPlan<T = StageSpec> {
  /** Cenários de SELEÇÃO (treino) — na ordem original. */
  selection: T[];
  /** Alias de `selection` (o nome usado pelo `splitHoldout` de hoje). */
  train: T[];
  /** Holdout efetivo (vazio quando a fatia é fraca/desligada). */
  holdout: T[];
  /** Fatia reservada (mesmo fraca) — para a mensagem "confirmação fraca". */
  reserved: T[];
  /** Força da confirmação (`holdout` só com n ≥ 10). */
  strength: HoldoutStrength;
  /** Critério usado (`hash` ou `date`). */
  by: HoldoutBy;
  /** true só quando o papel veio/foi fixado por id (`pinned` ativo). */
  pinned: boolean;
  /** Razão efetiva do split (clamp [0, 0.5], default 0,3). */
  ratio: number;
  /** Papel de cada id (inclui os itens reservados mesmo quando a fatia é fraca). */
  roles: HoldoutRoles;
  /** true quando esse mapa difere do `roles` recebido (gravar o split). */
  rolesChanged: boolean;
  /** Avisos (quase-duplicatas etc.) para o log/pré-voo. */
  warnings: string[];
  /** Índices (na ordem de `stages`) de seleção e holdout efetivos. */
  selectionIndices: number[];
  holdoutIndices: number[];
  /** Ids que receberam papel novo nesta chamada (item novo/1ª sessão). */
  assignedNew: string[];
}

function ratioOf(config: HoldoutPlanSettings): number {
  const r = config.holdoutRatio;
  if (!Number.isFinite(r)) return HOLDOUT_RATIO_DEFAULT;
  return Math.min(Math.max(r as number, 0), 0.5);
}

function rolesFromArray(roles: readonly HoldoutRole[], stages: readonly HoldoutStageLike[]): HoldoutRoles {
  const out: HoldoutRoles = {};
  stages.forEach((s, i) => {
    const id = typeof s.id === 'string' ? s.id.trim() : '';
    if (id) out[id] = roles[i]!;
  });
  return out;
}

function normalizeProvidedRoles(
  roles: HoldoutRoles | { roles: HoldoutRoles } | null | undefined,
): HoldoutRoles {
  if (!roles || typeof roles !== 'object') return {};
  const cru = 'roles' in roles && roles.roles && typeof roles.roles === 'object' ? roles.roles : (roles as HoldoutRoles);
  const out: HoldoutRoles = {};
  for (const [id, role] of Object.entries(cru)) {
    if (role === 'selection' || role === 'holdout') out[id] = role;
  }
  return out;
}

function rolesEqual(a: HoldoutRoles, b: HoldoutRoles): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (a[k] !== b[k]) return false;
  return true;
}

/**
 * Resolve o split de holdout — fonte ÚNICA dos quatro lugares.
 *
 * @param stages  cenários da sessão (na ordem em que a run os executa)
 * @param config  `holdoutRatio` + `training.holdout` (+ `libraryProfile`, ignorado aqui)
 * @param roles   mapa id→papel lido de `library/<profile>/holdout-split.json`
 *                (ausente = primeira sessão pinada; ignorado sem `pinned`)
 */
export function resolveHoldoutPlan<T extends HoldoutStageLike>(
  stages: readonly T[],
  config: HoldoutPlanSettings,
  roles?: HoldoutRoles | { roles: HoldoutRoles } | null,
): ResolvedHoldoutPlan<T> {
  const list = Array.isArray(stages) ? [...stages] : [];
  const n = list.length;
  const policy = holdoutPolicy(config);
  const ratio = ratioOf(config);
  const provided = policy.pinned ? normalizeProvidedRoles(roles) : {};

  // Validação: pinned exige id; by:'date' exige observedAt em todos.
  assertHoldoutSpecs(list, config);

  if (!policy.active || n === 0) {
    return {
      selection: list,
      train: list,
      holdout: [],
      reserved: [],
      strength: 'nenhum',
      by: policy.by,
      pinned: false,
      ratio,
      roles: provided,
      rolesChanged: false,
      warnings: [],
      selectionIndices: list.map((_, i) => i),
      holdoutIndices: [],
      assignedNew: [],
    };
  }

  const size = holdoutSplitSize(n, ratio);
  const warnings: string[] = [];
  const assignedNew: string[] = [];
  let effectivePinned = false;
  let rolesOut: HoldoutRoles = { ...provided };
  let rolesChanged = false;
  let holdoutIdx: number[] = [];

  const allIdx = list.map((_, i) => i);
  const idsOf = (idxs: readonly number[]): string[] =>
    idxs.map((i) => {
      const id = list[i]!.id?.trim();
      return id || `#${i + 1}`;
    });

  if (policy.pinned) {
    effectivePinned = true;
    // O arquivo pode trazer papéis de itens que não estão nesta seleção
    // (ex.: `scenarios.ids`/`scenarios.sample`): preservamos esses papéis.
    const baseRoles: HoldoutRole[] = list.map((s) => {
      const id = (s.id ?? '').trim();
      const r = id ? provided[id] : undefined;
      return r === 'holdout' ? 'holdout' : 'selection';
    });
    const isOld = list.map((s) => {
      const id = (s.id ?? '').trim();
      return Boolean(id && provided[id] !== undefined);
    });
    const oldHoldout = baseRoles.filter((r) => r === 'holdout').length;
    const newIdx = allIdx.filter((i) => !isOld[i]);
    const newCount = newIdx.length;

    // Quase-duplicatas com itens ANTIGOS: o novo segue o lado do antigo
    // (holdout antigo ⇒ novo holdout; seleção antiga ⇒ novo seleção).
    const pairs = findNearDuplicatePairs(list);
    const clusters = nearDuplicateClusters(n, pairs);
    const forcedByOld = new Map<number, HoldoutRole>();
    for (const cluster of clusters) {
      const oldDoCluster = cluster.filter((i) => isOld[i]);
      if (oldDoCluster.length === 0) continue;
      const algumaOldHoldout = oldDoCluster.some((i) => baseRoles[i] === 'holdout');
      const algumaOldSelection = oldDoCluster.some((i) => baseRoles[i] === 'selection');
      for (const i of cluster) {
        if (isOld[i]) continue;
        if (algumaOldHoldout) forcedByOld.set(i, 'holdout');
        else if (algumaOldSelection) forcedByOld.set(i, 'selection');
      }
    }

    // Distribui os itens NOVOS mantendo a proporção (alvo total size; antigos
    // nunca mudam). `by:'date'` distribui por data; `hash` estratifica por
    // rótulo × fatia.
    const desiredNew = Math.max(0, Math.min(newCount, size - oldHoldout));
    const escolhidosNovos = new Set<number>();
    if (newCount > 0 && desiredNew > 0) {
      if (policy.by === 'date') {
        const ordenados = newIdx
          .map((i) => ({
            i,
            ms: observedAtMs(list[i]!.observedAt) ?? Number.NEGATIVE_INFINITY,
            key: holdoutHash(list[i]!.id ?? list[i]!.question),
          }))
          .sort((a, b) => b.ms - a.ms || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) || a.i - b.i);
        for (const x of ordenados.slice(0, desiredNew)) escolhidosNovos.add(x.i);
      } else {
        // Alvo por estrato sobre o TOTAL (antigos + novos) — Hamilton.
        const porEstrato = new Map<string, number[]>();
        list.forEach((s, i) => {
          const k = holdoutStratumKey(s);
          const l = porEstrato.get(k);
          if (l) l.push(i);
          else porEstrato.set(k, [i]);
        });
        const counts = new Map([...porEstrato.entries()].map(([k, v]) => [k, v.length]));
        const cotas = hamiltonAllocation(counts, size);
        let atribuidos = 0;
        for (const [k, indices] of porEstrato) {
          const novosEstrato = indices.filter((i) => !isOld[i]);
          if (novosEstrato.length === 0) continue;
          const antigosHoldout = indices.filter((i) => isOld[i] && baseRoles[i] === 'holdout').length;
          const precisa = Math.max(0, Math.min(novosEstrato.length, (cotas.get(k) ?? 0) - antigosHoldout));
          if (precisa === 0) continue;
          const ordenados = [...novosEstrato].sort((a, b) => {
            const ha = holdoutHash(list[a]!.id!);
            const hb = holdoutHash(list[b]!.id!);
            return ha < hb ? -1 : ha > hb ? 1 : a - b;
          });
          for (const i of ordenados.slice(0, precisa)) {
            escolhidosNovos.add(i);
            atribuidos += 1;
          }
        }
        // Sobra (estratos antigos já acima da cota) ou excesso: acerta o total
        // de novos no holdout para `desiredNew` (proporção global mantida).
        if (atribuidos < desiredNew) {
          const restantes = newIdx
            .filter((i) => !escolhidosNovos.has(i))
            .sort((a, b) => {
              const ha = holdoutHash(list[a]!.id!);
              const hb = holdoutHash(list[b]!.id!);
              return ha < hb ? -1 : ha > hb ? 1 : a - b;
            });
          for (const i of restantes) {
            if (atribuidos >= desiredNew) break;
            escolhidosNovos.add(i);
            atribuidos += 1;
          }
        } else if (atribuidos > desiredNew) {
          const escolhidosOrdenados = [...escolhidosNovos].sort((a, b) => {
            const ha = holdoutHash(list[a]!.id!);
            const hb = holdoutHash(list[b]!.id!);
            return ha < hb ? -1 : ha > hb ? 1 : a - b;
          });
          while (atribuidos > desiredNew && escolhidosOrdenados.length > 0) {
            const i = escolhidosOrdenados.pop()!;
            escolhidosNovos.delete(i);
            atribuidos -= 1;
          }
        }
      }
    }
    // Quase-duplicata com antigo tem prioridade sobre a proporção.
    // Guarda o papel "base" (só proporção) para avisar quando a correção
    // efetivamente mudou o lado do item novo.
    const baseNovoRole = new Map<number, HoldoutRole>();
    for (const i of newIdx) baseNovoRole.set(i, escolhidosNovos.has(i) ? 'holdout' : 'selection');
    for (const [i, role] of forcedByOld) {
      if (role === 'holdout') escolhidosNovos.add(i);
      else escolhidosNovos.delete(i);
    }

    const finalRoles: HoldoutRole[] = list.map((_s, i) => {
      if (isOld[i]) return baseRoles[i]!;
      return escolhidosNovos.has(i) ? 'holdout' : 'selection';
    });

    // Avisos de quase-duplicata: pares cruzados (base) e antigos em lados
    // opostos (papéis mantidos — antigos nunca mudam).
    for (const p of pairs) {
      const antigoA = isOld[p.a];
      const antigoB = isOld[p.b];
      const ladoA = finalRoles[p.a];
      const ladoB = finalRoles[p.b];
      if (!antigoA && !antigoB) {
        if (ladoA !== ladoB) {
          // Cluster com holdout: ambos viram holdout.
          finalRoles[p.a] = 'holdout';
          finalRoles[p.b] = 'holdout';
          warnings.push(pairWarning(list, p, 'holdout'));
        }
      } else if (antigoA && antigoB) {
        if (ladoA !== ladoB) {
          warnings.push(
            `quase-duplicata entre itens antigos ${stageLabel(list[p.a]!, p.a)} e ${stageLabel(list[p.b]!, p.b)} ` +
              'está em lados opostos — papéis mantidos (itens antigos nunca mudam)',
          );
        }
      } else {
        // Um antigo e um novo: o novo já foi forçado ao lado do antigo acima;
        // se o cluster tiver outro antigo do lado oposto, o holdout vence.
        const oldIdx = antigoA ? p.a : p.b;
        const newIdxLocal = antigoA ? p.b : p.a;
        if (finalRoles[newIdxLocal] !== finalRoles[oldIdx]) {
          if (finalRoles[oldIdx] === 'holdout') {
            finalRoles[newIdxLocal] = 'holdout';
            warnings.push(pairWarning(list, p, 'holdout'));
          } else {
            finalRoles[newIdxLocal] = 'selection';
            warnings.push(pairWarning(list, p, 'selection'));
          }
        } else if (baseNovoRole.get(newIdxLocal) !== finalRoles[oldIdx]) {
          warnings.push(pairWarning(list, p, finalRoles[oldIdx] === 'holdout' ? 'holdout' : 'selection'));
        }
      }
    }
    // Reaplica: cluster com QUALQUER holdout tem de ficar todo no holdout.
    for (const cluster of clusters) {
      if (!cluster.some((i) => finalRoles[i] === 'holdout')) continue;
      for (const i of cluster) {
        if (finalRoles[i] !== 'holdout') {
          finalRoles[i] = 'holdout';
        }
      }
    }

    holdoutIdx = allIdx.filter((i) => finalRoles[i] === 'holdout');
    rolesOut = { ...provided, ...rolesFromArray(finalRoles, list) };
    rolesChanged = !rolesEqual(rolesOut, provided);
    const novos = list.filter((s, i) => !isOld[i] && s.id);
    assignedNew.push(...novos.map((s) => s.id!.trim()));
  } else if (policy.by === 'date') {
    holdoutIdx = dateHoldoutIndices(list, size);
    const base: HoldoutRole[] = list.map((_s, i) => (holdoutIdx.includes(i) ? 'holdout' : 'selection'));
    const pairs = findNearDuplicatePairs(list);
    const corr = applyNearDuplicateCorrection(list, base, pairs);
    warnings.push(...corr.warnings);
    holdoutIdx = allIdx.filter((i) => corr.roles[i] === 'holdout');
    rolesOut = rolesFromArray(corr.roles, list);
    assignedNew.push(...list.map((s) => s.id?.trim()).filter((x): x is string => Boolean(x)));
  } else if (config.holdout !== undefined) {
    // `by:'hash'` com `training.holdout` (mas sem pinned): o split de hoje
    // (intercalado por posição) + correção de quase-duplicatas de fronteira.
    const s = splitHoldout(
      list.map((_, i) => i),
      ratio,
    );
    const base: HoldoutRole[] = list.map((_x, i) => (s.reserved.includes(i) ? 'holdout' : 'selection'));
    const pairs = findNearDuplicatePairs(list);
    const corr = applyNearDuplicateCorrection(list, base, pairs);
    warnings.push(...corr.warnings);
    holdoutIdx = allIdx.filter((i) => corr.roles[i] === 'holdout');
    rolesOut = rolesFromArray(corr.roles, list);
  } else {
    // Sem `training.holdout`: EXATAMENTE o split de hoje (byte a byte).
    const s = splitHoldout(list, ratio);
    const reserved = new Set(s.reserved);
    // Usa identidade dos próprios objetos devolvidos (o que o trainer espera).
    const selSet = new Set<unknown>(s.train);
    const hldSet = new Set<unknown>(s.holdout);
    const selIdx = allIdx.filter((i) => selSet.has(list[i]));
    const hldIdx = allIdx.filter((i) => hldSet.has(list[i]));
    return {
      selection: s.train,
      train: s.train,
      holdout: s.holdout,
      reserved: s.reserved,
      strength: s.strength,
      by: policy.by,
      pinned: false,
      ratio,
      roles: rolesFromArray(
        list.map((_s, i) => (reserved.has(list[i]!) ? 'holdout' : 'selection')),
        list,
      ),
      rolesChanged: false,
      warnings: [],
      selectionIndices: selIdx,
      holdoutIndices: hldIdx,
      assignedNew: [],
    };
  }

  // Efetivação: fatia fraca (< 10) NÃO é holdout — tudo treina e `strength`
  // marca `confirmacao-fraca` (o record marca `holdoutSkipped`). O mapa de
  // papéis segue com os reservados: quando a biblioteca crescer, os antigos
  // mantêm o papel reservado e os novos entram mantendo a proporção.
  const reservedIdx = [...holdoutIdx].sort((a, b) => a - b);
  const strength = holdoutStrength(reservedIdx.length);
  const effectiveHoldoutIdx = strength === 'holdout' ? reservedIdx : [];
  const effectiveHoldoutSet = new Set(effectiveHoldoutIdx);
  const effectiveSelectionIdx = allIdx.filter((i) => !effectiveHoldoutSet.has(i));

  const out: ResolvedHoldoutPlan<T> = {
    selection: effectiveSelectionIdx.map((i) => list[i]!),
    train: effectiveSelectionIdx.map((i) => list[i]!),
    holdout: effectiveHoldoutIdx.map((i) => list[i]!),
    reserved: reservedIdx.map((i) => list[i]!),
    strength,
    by: policy.by,
    pinned: effectivePinned,
    ratio,
    roles: rolesOut,
    rolesChanged,
    warnings,
    selectionIndices: effectiveSelectionIdx,
    holdoutIndices: effectiveHoldoutIdx,
    assignedNew,
  };
  return out;
}

// ---------------------------------------------------------------------------
// Livro-razão do holdout (`library/<profile>/holdout-ledger.jsonl`)
// ---------------------------------------------------------------------------

export type HoldoutLookResult = 'validado' | 'nao-confirmado' | 'regrediu' | 'sem-p';

/** Uma linha de consulta ao holdout (append-only). */
export interface HoldoutLookEntry {
  type: 'look';
  format?: string;
  /** Data ISO-8601 da consulta. */
  at: string;
  sessionId: string;
  /** Hash do campeão consultado (sha256 do prompt efetivo). */
  championHash: string;
  /** Tamanho nominal do holdout consultado. */
  n: number;
  /** p unilateral do holdout (null quando não há p válido). */
  p: number | null;
  result: HoldoutLookResult;
  /** Nº da consulta desde a última rotação (1-based). */
  looks: number;
  pRequired: number;
  reused: boolean;
  pinned: boolean;
  by: HoldoutBy;
}

/** Marcador de rotação: zera a contagem de consultas sem apagar o passado. */
export interface HoldoutRotateEntry {
  type: 'rotate';
  format?: string;
  at: string;
  /** Nº da rotação (1-based). */
  epoch: number;
  /** Tamanho do holdout novo. */
  n: number;
}

export type HoldoutLedgerEntry = HoldoutLookEntry | HoldoutRotateEntry;

/** Parser do livro-razão: linha malformada vira erro com número (nunca lança). */
export function parseHoldoutLedger(text: string): {
  entries: HoldoutLedgerEntry[];
  errors: { line: number; message: string }[];
} {
  const entries: HoldoutLedgerEntry[] = [];
  const errors: { line: number; message: string }[] = [];
  text.split(/\r?\n/).forEach((linha, i) => {
    const line = i + 1;
    if (!linha.trim()) return;
    let raw: unknown;
    try {
      raw = JSON.parse(linha);
    } catch (err) {
      errors.push({ line, message: `JSON inválido (${(err as Error).message})` });
      return;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push({ line, message: 'esperado um objeto JSON' });
      return;
    }
    const o = raw as Record<string, unknown>;
    if (o.type === 'rotate') {
      entries.push({
        type: 'rotate',
        ...(typeof o.format === 'string' ? { format: o.format } : {}),
        at: typeof o.at === 'string' ? o.at : '',
        epoch: typeof o.epoch === 'number' && Number.isFinite(o.epoch) ? o.epoch : 1,
        n: typeof o.n === 'number' && Number.isFinite(o.n) ? o.n : 0,
      });
      return;
    }
    if (o.type !== undefined && o.type !== 'look') {
      errors.push({ line, message: `type "${String(o.type)}" inválido (esperado look|rotate)` });
      return;
    }
    if (typeof o.sessionId !== 'string' || !o.sessionId.trim()) {
      entries.push({
        type: 'look',
        ...(typeof o.format === 'string' ? { format: o.format } : {}),
        at: typeof o.at === 'string' ? o.at : '',
        sessionId: typeof o.sessionId === 'string' ? o.sessionId : '',
        championHash: typeof o.championHash === 'string' ? o.championHash : '',
        n: typeof o.n === 'number' && Number.isFinite(o.n) ? o.n : 0,
        p: typeof o.p === 'number' && Number.isFinite(o.p) ? o.p : null,
        result: normalizeLookResult(o.result),
        looks: typeof o.looks === 'number' && Number.isFinite(o.looks) ? o.looks : 1,
        pRequired: typeof o.pRequired === 'number' && Number.isFinite(o.pRequired) ? o.pRequired : HOLDOUT_ALPHA,
        reused: o.reused === true,
        pinned: o.pinned === true,
        by: o.by === 'date' ? 'date' : 'hash',
      });
      errors.push({ line, message: 'linha de consulta sem sessionId' });
      return;
    }
    entries.push({
      type: 'look',
      ...(typeof o.format === 'string' ? { format: o.format } : {}),
      at: typeof o.at === 'string' ? o.at : '',
      sessionId: o.sessionId.trim(),
      championHash: typeof o.championHash === 'string' ? o.championHash : '',
      n: typeof o.n === 'number' && Number.isFinite(o.n) ? o.n : 0,
      p: typeof o.p === 'number' && Number.isFinite(o.p) ? o.p : null,
      result: normalizeLookResult(o.result),
      looks: typeof o.looks === 'number' && Number.isFinite(o.looks) ? o.looks : 1,
      pRequired: typeof o.pRequired === 'number' && Number.isFinite(o.pRequired) ? o.pRequired : HOLDOUT_ALPHA,
      reused: o.reused === true,
      pinned: o.pinned === true,
      by: o.by === 'date' ? 'date' : 'hash',
    });
  });
  return { entries, errors };
}

function normalizeLookResult(v: unknown): HoldoutLookResult {
  return v === 'validado' || v === 'nao-confirmado' || v === 'regrediu' || v === 'sem-p' ? v : 'sem-p';
}

/** Consultas desde a última rotação (o que o `maxLooks` conta). */
export function holdoutLooksUsed(entries: readonly HoldoutLedgerEntry[]): number {
  let n = 0;
  for (const e of entries) {
    if (e.type === 'rotate') n = 0;
    else n += 1;
  }
  return n;
}

/** Nº da próxima consulta (1-based), se `reused` e o p exigido. */
export function nextHoldoutLook(
  entries: readonly HoldoutLedgerEntry[],
  config: HoldoutPlanSettings,
): { look: number; reused: boolean; maxLooks: number; strict: boolean; pRequired: number } {
  const prior = holdoutLooksUsed(entries);
  const look = prior + 1;
  const policy = holdoutPolicy(config);
  return {
    look,
    reused: look > policy.maxLooks,
    maxLooks: policy.maxLooks,
    strict: policy.strict,
    pRequired: holdoutPRequired(config),
  };
}

/**
 * Resultado de uma consulta ao holdout (para o ledger): "validado" só sem
 * regressão e com p ≤ p exigido (0,05; 0,01 no strict).
 */
export function holdoutLookResult(outcome: {
  regressed?: boolean;
  gainPp?: number;
  pValue?: number | null;
  pOrigin?: string;
  pRequired?: number;
}): HoldoutLookResult {
  const pReq = outcome.pRequired ?? HOLDOUT_ALPHA;
  if (outcome.regressed || (typeof outcome.gainPp === 'number' && outcome.gainPp < 0)) return 'regrediu';
  if (typeof outcome.pValue !== 'number' || !Number.isFinite(outcome.pValue)) return 'sem-p';
  if (outcome.pOrigin !== undefined && outcome.pOrigin !== 'holdout') return 'sem-p';
  return outcome.pValue <= pReq ? 'validado' : 'nao-confirmado';
}

/** Linha a acrescentar no livro-razão (JSON compacto + \n). */
export function holdoutLedgerLine(entry: HoldoutLedgerEntry): string {
  return `${JSON.stringify(entry)}\n`;
}

// ---------------------------------------------------------------------------
// Split file (`library/<profile>/holdout-split.json`)
// ---------------------------------------------------------------------------

/** Conteúdo de `library/<profile>/holdout-split.json`. */
export interface HoldoutSplitFile {
  format: string;
  profile: string;
  ratio: number;
  by: HoldoutBy;
  /** Papel de cada id do perfil (itens fora da seleção da última sessão ficam). */
  roles: HoldoutRoles;
  /** Rotação: 0 = sorteio original; N = N rotações já feitas. */
  epoch: number;
  createdAt: string;
  updatedAt: string;
}

/** Lê o split file cru, preservando o que não reconhece (nunca lança). */
export function parseHoldoutSplitFile(
  raw: unknown,
  profile: string,
): { ok: true; split: HoldoutSplitFile } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'holdout-split.json inválido: esperado um objeto JSON' };
  }
  const o = raw as Record<string, unknown>;
  if (o.format !== undefined && o.format !== HOLDOUT_SPLIT_FORMAT) {
    return { ok: false, error: `holdout-split.json com formato desconhecido (${String(o.format)})` };
  }
  if (!o.roles || typeof o.roles !== 'object' || Array.isArray(o.roles)) {
    return { ok: false, error: 'holdout-split.json sem o mapa `roles`' };
  }
  const roles: HoldoutRoles = {};
  for (const [id, role] of Object.entries(o.roles as Record<string, unknown>)) {
    if (role === 'selection' || role === 'holdout') roles[id] = role;
  }
  const now = new Date(0).toISOString();
  return {
    ok: true,
    split: {
      format: HOLDOUT_SPLIT_FORMAT,
      profile: typeof o.profile === 'string' && o.profile.trim() ? o.profile.trim() : profile,
      ratio:
        typeof o.ratio === 'number' && Number.isFinite(o.ratio)
          ? Math.min(Math.max(o.ratio, 0), 0.5)
          : HOLDOUT_RATIO_DEFAULT,
      by: o.by === 'date' ? 'date' : 'hash',
      roles,
      epoch: typeof o.epoch === 'number' && Number.isFinite(o.epoch) ? Math.max(0, Math.floor(o.epoch)) : 0,
      createdAt: typeof o.createdAt === 'string' ? o.createdAt : now,
      updatedAt: typeof o.updatedAt === 'string' ? o.updatedAt : now,
    },
  };
}

/** Constrói o arquivo a gravar a partir do plano resolvido. */
export function holdoutSplitFromPlan(
  plan: Pick<ResolvedHoldoutPlan, 'roles' | 'ratio' | 'by'>,
  opts: { profile: string; now: string; previous?: HoldoutSplitFile },
): HoldoutSplitFile {
  return {
    format: HOLDOUT_SPLIT_FORMAT,
    profile: opts.profile,
    ratio: plan.ratio,
    by: plan.by,
    roles: { ...plan.roles },
    epoch: opts.previous?.epoch ?? 0,
    createdAt: opts.previous?.createdAt ?? opts.now,
    updatedAt: opts.now,
  };
}

// ---------------------------------------------------------------------------
// Rotação (`library holdout rotate --profile`)
// ---------------------------------------------------------------------------

export interface RotateHoldoutResult {
  /** Papéis novos (mapa id→papel). */
  roles: HoldoutRoles;
  holdoutIds: string[];
  selectionIds: string[];
  /** Itens livres consumidos (nunca usados em seleção antes). */
  usedFreeIds: string[];
  /** Itens que voltaram para a seleção (holdout antigo). */
  demotedIds: string[];
  /** Sobraram livres (sem papel) depois da rotação. */
  remainingFreeIds: string[];
}

export type RotateHoldoutOutcome =
  | ({ ok: true } & RotateHoldoutResult)
  | { ok: false; code: 'library.holdout_empty' | 'library.holdout_no_free_items'; message: string; free: number; needed: number; missing: number };

/**
 * Rotação do holdout: sorteia um holdout NOVO entre os itens LIVRES (sem papel
 * no split — nunca usados em seleção), devolve o holdout antigo à seleção e
 * zera a contagem (o chamador grava o split + marcador `rotate` no ledger).
 *
 * `free` = itens do perfil fora do mapa de papéis. `needed` = tamanho do
 * holdout novo: o tamanho do holdout atual (ou `holdoutSplitSize` quando não há
 * holdout). Sem livres suficientes → recusa com a contagem do que falta.
 */
export function rotateHoldoutRoles(
  items: readonly (HoldoutStageLike & { id: string })[],
  currentRoles: HoldoutRoles | undefined,
  opts: { ratio?: number; seed?: number } = {},
): RotateHoldoutOutcome {
  const roles: HoldoutRoles = {};
  for (const [id, role] of Object.entries(currentRoles ?? {})) {
    if (role === 'selection' || role === 'holdout') roles[id] = role;
  }
  // Papéis de itens que sumiram do perfil não contam para livres/ativo.
  const antigosHoldout = items.filter((i) => roles[i.id] === 'holdout').map((i) => i.id);
  const livres = items.filter((i) => roles[i.id] === undefined);
  const ratio = Math.min(Math.max(opts.ratio ?? HOLDOUT_RATIO_DEFAULT, 0), 0.5);
  const needed =
    antigosHoldout.length > 0
      ? Math.max(antigosHoldout.length, MIN_HOLDOUT_SCENARIOS)
      : holdoutSplitSize(items.length, ratio);
  if (items.length === 0) {
    return {
      ok: false,
      code: 'library.holdout_empty',
      message: 'Perfil vazio: não há cenários para sortear um holdout novo. Rode `library add/seed --profile <id>`.',
      free: 0,
      needed: MIN_HOLDOUT_SCENARIOS,
      missing: MIN_HOLDOUT_SCENARIOS,
    };
  }
  if (needed < MIN_HOLDOUT_SCENARIOS || holdoutSplitSize(items.length, ratio) < MIN_HOLDOUT_SCENARIOS) {
    const pisoTotal = MIN_SCENARIOS_FOR_HOLDOUT;
    const falta = Math.max(0, pisoTotal - items.length);
    return {
      ok: false,
      code: 'library.holdout_no_free_items',
      message:
        `Perfil pequeno demais para um holdout: ${items.length} item(ns); com o piso de ${MIN_HOLDOUT_SCENARIOS} ` +
        `cenários e o teto de metade da seleção, são necessários ${pisoTotal} — faltam ${falta}.`,
      free: livres.length,
      needed: pisoTotal,
      missing: falta,
    };
  }
  if (livres.length < needed) {
    const faltam = needed - livres.length;
    return {
      ok: false,
      code: 'library.holdout_no_free_items',
      message:
        `Sem itens livres para rotate: há ${livres.length} item(ns) nunca usados em seleção; o holdout novo precisa de ` +
        `${needed} — faltam ${faltam}. Adicione itens ao perfil ou rode uma sessão com seleção menor (ex.: ` +
        '`scenarios.sample`) para deixar itens livres.',
      free: livres.length,
      needed,
      missing: faltam,
    };
  }

  // Sorteio estratificado (rótulo × fatia) entre os livres; determinístico no
  // hash do id + época/seed (o chamador passa `seed` = epoch + 1).
  const seedKey = `prompt-builder:rotate:${opts.seed ?? 1}`;
  const ordenar = (lista: readonly (HoldoutStageLike & { id: string })[]): (HoldoutStageLike & { id: string })[] =>
    [...lista].sort((a, b) => {
      const ha = sha256Hex(`${seedKey}:${a.id}`);
      const hb = sha256Hex(`${seedKey}:${b.id}`);
      return ha < hb ? -1 : ha > hb ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  const porEstrato = new Map<string, (HoldoutStageLike & { id: string })[]>();
  for (const item of livres) {
    const k = holdoutStratumKey(item);
    const l = porEstrato.get(k);
    if (l) l.push(item);
    else porEstrato.set(k, [item]);
  }
  const counts = new Map([...porEstrato.entries()].map(([k, v]) => [k, v.length]));
  const cotas = hamiltonAllocation(counts, needed);
  const novosHoldout: string[] = [];
  for (const [k, lista] of porEstrato) {
    const cota = Math.min(cotas.get(k) ?? 0, lista.length);
    for (const item of ordenar(lista).slice(0, cota)) novosHoldout.push(item.id);
  }
  // Sobra (estratos pequenos/arredondamento): completa com os livres restantes.
  if (novosHoldout.length < needed) {
    const ja = new Set(novosHoldout);
    for (const item of ordenar(livres)) {
      if (novosHoldout.length >= needed) break;
      if (!ja.has(item.id)) {
        novosHoldout.push(item.id);
        ja.add(item.id);
      }
    }
  }
  const novosSet = new Set(novosHoldout);
  const outRoles: HoldoutRoles = { ...roles };
  // O holdout antigo volta para a seleção (passa a ser "usado em seleção");
  // os livres NÃO sorteados seguem livres (sem papel) para a próxima sessão/
  // rotação atribuir — só os escolhidos e os antigos mudam de papel.
  const antigosSet = new Set(antigosHoldout);
  const demotedIds: string[] = [];
  for (const id of antigosHoldout) {
    if (novosSet.has(id)) continue;
    outRoles[id] = 'selection';
    demotedIds.push(id);
  }
  for (const id of novosHoldout) outRoles[id] = 'holdout';
  const remainingFreeIds = items
    .filter((i) => !novosSet.has(i.id) && !antigosSet.has(i.id) && roles[i.id] === undefined)
    .map((i) => i.id);
  const holdoutIds = items.filter((i) => outRoles[i.id] === 'holdout').map((i) => i.id);
  const selectionIds = items.filter((i) => outRoles[i.id] === 'selection').map((i) => i.id);
  return {
    ok: true,
    roles: outRoles,
    holdoutIds,
    selectionIds,
    usedFreeIds: novosHoldout,
    demotedIds,
    remainingFreeIds,
  };
}
