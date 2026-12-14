// P4 — ALOCAÇÃO ADAPTATIVA DE TÉCNICAS (ROADMAP §7, task P4).
//
// OBJETIVO. Gastar as vagas de cada iteração nas técnicas e fontes que mais
// rendem para aquele modelo e aquela tarefa, em vez de rodar todas em rodízio.
//
// COMO. Thompson sampling com Beta(1 + sucessos, 1 + fracassos) por braço —
// técnica (id da biblioteca) ou fonte (`source:<id>` quando o candidato vem de
// uma fonte sem técnica, ex.: `demos`/`failures`). O sorteio é PURO e
// determinístico: mesma seed + mesmas contagens ⇒ a mesma sequência de
// técnicas. A recompensa é DEMAIS densa que "promoveu ou não" (promoção é
// rara): o sucesso de um candidato é ter **ganho pontual acima do ruído medido
// (F3)** na avaliação de SELEÇÃO — o ganho pareado contra a régua (p.p.) fica
// acima de `100·σd/√n_pares` (o erro-padrão do ganho médio, em p.p.), com σd
// vindo do perfil `noise` (F3) e, sem ele, da tabela (`DEFAULT_SIGMA_D = 0,5`).
// A alocação NÃO decide promoção: o gate e a reavaliação limpa seguem
// intocados; o estado só orienta o sorteio da PRÓXIMA iteração.
//
// EXPLORAÇÃO MÍNIMA. Toda técnica habilitada é sorteada ao menos uma vez em
// cada `W` iterações, com as NUNCA testadas na frente. Cada iteração reserva
// `vagas - vagasExploração` para a explotação Thompson (1 de 6; 2 de 12) e usa
// o resto para as técnicas mais antigas; `W = max(N, ceil(n / vagasExploração))`
// (N = {@link ALLOCATION_EXPLORATION_WINDOW} = 3): com 6 vagas, 3 iterações
// até 18 técnicas (5 de exploração até 15; 6 em 16–18), 4 para 19–24 — nunca
// pior que o rodízio — ver
// {@link explorationWindowFor}. A fila é por "última iteração sorteada" (o
// estado do arquivo entre sessões é só de contagens; a janela recomeça em cada
// sessão).
//
// `allocation: 'rotation'` (DEFAULT) mantém exatamente o rodízio de
// `techniquesForIteration` (`trainingPolicy.ts`) — o caminho de `main`, byte a
// byte. Só `allocation: 'adaptive'` chama o sorteio daqui.
//
// ESTADO ENTRE SESSÕES. Opcional, em `training.candidates.techniqueStats:
// { path }` (`--technique-stats <arquivo>`): arquivo JSON `technique-stats@1`
// com um registro por chave **modelo + perfil de biblioteca**
// ({@link techniqueStatsKey}). A sessão lê o registro da SUA chave e grava o
// estado atualizado no fim; registro de outro modelo/perfil (ou arquivo
// inválido) é IGNORADO com aviso — nunca contaminado com as contagens de quem
// não é o modelo sob teste. O estado da sessão também vai para o record
// (`SessionRecord.techniqueAllocation`, opcional).
//
// PURO de propósito (sem node:*): o I/O do arquivo mora no trainer Node
// (`src/trainer.ts`); a SPA não tem filesystem e mantém só o estado da sessão.
// Fonte única: o web recebe por shim (`web/src/engine/training.ts`).

import { DEFAULT_SIGMA_D, mulberry32 } from '../../stats.js';

// ---------------------------------------------------------------------------
// Constantes e tipos
// ---------------------------------------------------------------------------

/** Estratégias de alocação das vagas de candidato (`training.candidates.allocation`). */
export const ALLOCATION_MODES = ['rotation', 'adaptive'] as const;
export type AllocationMode = (typeof ALLOCATION_MODES)[number];
/** Default de `training.candidates.allocation`: o rodízio de sempre. */
export const ALLOCATION_DEFAULT: AllocationMode = 'rotation';
/** N iterações da exploração mínima (toda técnica habilitada ao menos 1× a cada N). */
export const ALLOCATION_EXPLORATION_WINDOW = 3;
/** Formato do arquivo de `training.candidates.techniqueStats`. */
export const TECHNIQUE_STATS_FORMAT = 'technique-stats@1';

/** σd da tabela (F3 sem perfil medido/histórico): a mesma `DEFAULT_SIGMA_D` do planejador. */
export const ALLOCATION_FALLBACK_SIGMA_D = DEFAULT_SIGMA_D;

/** Ruído (F3) usado como limiar de sucesso, com a origem da evidência. */
export interface TechniqueAllocationNoise {
  /** σd (escala 0–1) — desvio-padrão das diferenças pareadas (limite superior IC95% na F3). */
  sigmaD: number;
  /** `measured` = perfil `noise`; `history` = sessões gravadas; `fallback` = tabela. */
  source: 'measured' | 'history' | 'fallback';
  /** Data ISO da evidência (perfil/sessão), quando houver. */
  date?: string;
  /** Pares efetivos do perfil/histórico, quando conhecidos. */
  pairs?: number;
  /** Chave do perfil `noise`, quando medido/histórico. */
  key?: string;
}

/** Contagens de um braço (técnica ou fonte) na alocação. */
export interface TechniqueAllocationArm {
  /** Sucessos: ganho pontual ACIMA do ruído medido na seleção. */
  successes: number;
  /** Fracassos: ganho pontual ≤ ruído (inclusive regressão). */
  failures: number;
  /** Vezes em que o braço foi sorteado nesta sessão (auditoria). */
  selections?: number;
  /** Última iteração (0-based) em que o braço foi sorteado nesta sessão. */
  lastIteration?: number;
}

/** Resultado de UM candidato na avaliação de seleção (recompensa da alocação). */
export interface TechniqueAllocationOutcome {
  /** Técnica (id) ou `source:<id>` da fonte. */
  arm: string;
  /** Ganho pontual do candidato sobre a régua (p.p.; pareado). */
  gainPp: number;
  /** Pares efetivos (cenários com veredito nos DOIS lados). */
  pairs: number;
  /** Limiar de sucesso (p.p.) = `100·σd/√pares` (0 quando não há par). */
  thresholdPp: number;
  /** `true` = ganho estritamente acima do limiar (com par efetivo). */
  success: boolean;
}

/** Escolhas e recompensas de UMA iteração (auditoria/determinismo no record). */
export interface TechniqueAllocationIteration {
  /** Iteração 0-based. */
  iteration: number;
  /** Técnicas sorteadas (ordem = ordem das variantes). */
  techniques: string[];
  /** Vagas por fonte (presente só com mais de uma fonte). */
  sourceSlots?: Record<string, number>;
  /** Resultado observado de cada candidato na seleção. */
  outcomes?: TechniqueAllocationOutcome[];
}

/** Origem/estado do arquivo opcional entre sessões (`--technique-stats`). */
export interface TechniqueAllocationStatsInfo {
  /** Caminho do arquivo (como configurado). */
  path?: string;
  /** Chave modelo+perfil (`modelo::perfil`). */
  key?: string;
  /** O registro da chave foi lido e aplicado. */
  loaded?: boolean;
  /** O estado da sessão foi gravado no arquivo. */
  saved?: boolean;
  /** Por que o arquivo não foi usado: outro modelo/perfil, inválido ou SPA sem fs. */
  ignored?: 'other-model' | 'invalid' | 'no-filesystem';
  /** Aviso PT-BR (também vai para o log do treino). */
  warning?: string;
  /** Erro de leitura/escrita (a sessão segue; o arquivo é opcional). */
  error?: string;
}

/**
 * Estado da alocação de técnicas (também gravado no record da sessão em
 * `SessionRecord.techniqueAllocation`). Presente só quando o campo novo foi
 * configurado (`candidates.allocation` ou `candidates.techniqueStats`): sem
 * eles o record é o de `main`, byte a byte.
 */
export interface TechniqueAllocationRecord {
  /** Estratégia em vigor (`rotation` default | `adaptive`). */
  allocation: AllocationMode;
  /** Ruído (F3) que define o limiar de sucesso. */
  noise: TechniqueAllocationNoise;
  /** Sucessos/fracassos por técnica (id) ou fonte (`source:<id>`). */
  byTechnique: Record<string, TechniqueAllocationArm>;
  /** Escolhas e resultados por iteração. */
  perIteration: TechniqueAllocationIteration[];
  /** Estado do arquivo entre sessões (`--technique-stats`). */
  stats?: TechniqueAllocationStatsInfo;
}

/** Braço do arquivo entre sessões (só contagens; a janela recomeça na sessão). */
export interface TechniqueStatsArm {
  successes: number;
  failures: number;
}

/** Registro de UM modelo+perfil no arquivo `technique-stats@1`. */
export interface TechniqueStatsEntry {
  modelId: string;
  profile: string;
  byTechnique: Record<string, TechniqueStatsArm>;
  updatedAt?: string;
  /** Sessões acumuladas (informativo). */
  sessions?: number;
}

/** Arquivo `technique-stats@1`: um registro por chave modelo+perfil. */
export interface TechniqueStatsFile {
  format: typeof TECHNIQUE_STATS_FORMAT;
  entries: Record<string, TechniqueStatsEntry>;
}

/** Identidade do modelo sob teste + perfil de biblioteca (chave do arquivo). */
export interface TechniqueStatsParts {
  modelId: string;
  profile?: string | null;
}

// ---------------------------------------------------------------------------
// Chave modelo+perfil e arquivo `technique-stats@1`
// ---------------------------------------------------------------------------

const clean = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Chave legível e estável do registro: `modelo::perfil` (`perfil` vazio quando não há biblioteca). */
export function techniqueStatsKey(parts: TechniqueStatsParts): string {
  return `${clean(parts.modelId)}::${clean(parts.profile)}`;
}

/** Componentes da chave a partir da config de treino (modelo sob teste + perfil da biblioteca). */
export function techniqueStatsPartsForConfig(cfg: {
  contestantModelId?: string | null;
  libraryProfile?: string | null;
}): TechniqueStatsParts {
  return { modelId: clean(cfg.contestantModelId), profile: clean(cfg.libraryProfile) };
}

const nonNegInt = (v: unknown): number | undefined => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return undefined;
  return Math.floor(v);
};

function parseArm(raw: unknown): TechniqueStatsArm | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const successes = nonNegInt(o.successes);
  const failures = nonNegInt(o.failures);
  // Campos ausentes contam 0; presentes e inválidos invalidam o braço.
  if (o.successes !== undefined && successes === undefined) return undefined;
  if (o.failures !== undefined && failures === undefined) return undefined;
  return { successes: successes ?? 0, failures: failures ?? 0 };
}

function parseEntry(raw: unknown, fallbackKey?: string): TechniqueStatsEntry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (!o.byTechnique || typeof o.byTechnique !== 'object' || Array.isArray(o.byTechnique)) return undefined;
  const bruto = o.byTechnique as Record<string, unknown>;
  const byTechnique: Record<string, TechniqueStatsArm> = {};
  for (const [arm, v] of Object.entries(bruto)) {
    const parsed = parseArm(v);
    if (!parsed) return undefined;
    if (!arm.trim()) continue;
    byTechnique[arm.trim()] = parsed;
  }
  // A chave de fallback (`modelo::perfil`) preenche o que o registro não traz.
  const [keyModel, ...keyRest] = (fallbackKey ?? '').split('::');
  const modelId = clean(o.modelId) || clean(keyModel);
  const profile = o.profile !== undefined ? clean(o.profile) : clean(keyRest.join('::'));
  const updatedAt = clean(o.updatedAt);
  const sessions = nonNegInt(o.sessions);
  return {
    modelId,
    profile,
    byTechnique,
    ...(updatedAt ? { updatedAt } : {}),
    ...(sessions !== undefined ? { sessions } : {}),
  };
}

/**
 * Lê um JSON cru como arquivo `technique-stats@1`.
 *
 * Aceita o formato canônico `{ format, entries: { "<modelo>::<perfil>": entry } }`
 * e, por conveniência, um arquivo de UM registro só (`{ modelId, profile?,
 * byTechnique }`, sem `format`/`entries`). Devolve `undefined` quando a forma
 * não é reconhecível (o chamador avisa e ignora — estado opcional).
 */
export function parseTechniqueStatsFile(raw: unknown): TechniqueStatsFile | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (o.format !== undefined && o.format !== TECHNIQUE_STATS_FORMAT) return undefined;
  const entries: Record<string, TechniqueStatsEntry> = {};
  if (o.entries !== undefined) {
    if (!o.entries || typeof o.entries !== 'object' || Array.isArray(o.entries)) return undefined;
    const bruto = o.entries as Record<string, unknown>;
    for (const [key, v] of Object.entries(bruto)) {
      const entry = parseEntry(v, key);
      if (!entry) continue;
      // A chave canônica sai de modelId/profile do próprio registro (quando
      // presentes); senão, preserva a chave lida.
      const keyFinal = entry.modelId || entry.profile ? techniqueStatsKey(entry) : key;
      entries[keyFinal] = entry;
    }
    return { format: TECHNIQUE_STATS_FORMAT, entries };
  }
  // Formato de um registro só (sem `entries`).
  const unico = parseEntry(o);
  if (!unico) return undefined;
  if (!unico.modelId && !unico.profile) return undefined;
  return { format: TECHNIQUE_STATS_FORMAT, entries: { [techniqueStatsKey(unico)]: unico } };
}

/** Serialização estável do arquivo (chaves ordenadas; trailing newline). */
export function serializeTechniqueStatsFile(file: TechniqueStatsFile): string {
  const entries: Record<string, TechniqueStatsEntry> = {};
  for (const key of Object.keys(file.entries).sort()) {
    const e = file.entries[key];
    const byTechnique: Record<string, TechniqueStatsArm> = {};
    for (const arm of Object.keys(e.byTechnique).sort()) {
      const a = e.byTechnique[arm];
      byTechnique[arm] = { successes: a.successes, failures: a.failures };
    }
    entries[key] = {
      modelId: e.modelId,
      profile: e.profile,
      byTechnique,
      ...(e.updatedAt ? { updatedAt: e.updatedAt } : {}),
      ...(e.sessions !== undefined ? { sessions: e.sessions } : {}),
    };
  }
  return `${JSON.stringify({ format: TECHNIQUE_STATS_FORMAT, entries }, null, 2)}\n`;
}

/** Resultado de resolver o registro de uma chave num arquivo lido. */
export interface ResolvedTechniqueStats {
  /** Registro da chave desta sessão (ausente quando ignorado). */
  entry?: TechniqueStatsEntry;
  /** `other-model` = o arquivo tem registro(s), mas de outro modelo/perfil. */
  ignored?: 'other-model' | 'invalid';
  /** Aviso PT-BR pronto para o log (ausente quando casou). */
  warning?: string;
}

/**
 * Resolve o registro do modelo+perfil desta sessão dentro do arquivo lido.
 * Chave diferente ⇒ IGNORADO com aviso (nunca mistura as contagens de outro
 * modelo); forma inválida ⇒ ignorado como `invalid` com aviso.
 */
export function resolveTechniqueStats(raw: unknown, parts: TechniqueStatsParts): ResolvedTechniqueStats {
  const key = techniqueStatsKey(parts);
  const file = parseTechniqueStatsFile(raw);
  if (!file) {
    return {
      ignored: 'invalid',
      warning:
        `estatísticas de técnicas ignoradas: o arquivo não está no formato ${TECHNIQUE_STATS_FORMAT} — ` +
        'seguindo só com o estado desta sessão (Beta(1,1) na primeira iteração).',
    };
  }
  const porChave = file.entries[key];
  let entry: TechniqueStatsEntry | undefined = porChave;
  // Defensiva: registro cujo modelId/profile casam mesmo com chave fora do padrão.
  if (!entry) {
    entry = Object.values(file.entries).find(
      (e) => clean(e.modelId) === clean(parts.modelId) && clean(e.profile) === clean(parts.profile),
    );
  }
  if (entry) return { entry };
  const outros = Object.entries(file.entries)
    .map(([k, e]) => `${clean(e.modelId) || k.split('::')[0] || k}${clean(e.profile) ? `/${clean(e.profile)}` : ''}`)
    .slice(0, 5);
  return {
    ignored: 'other-model',
    warning:
      `estatísticas de técnicas ignoradas: o arquivo é de outro modelo/perfil (${outros.join(', ') || '?'}); ` +
      `esta sessão é ${clean(parts.modelId) || '?'}${clean(parts.profile) ? `/${clean(parts.profile)}` : ''} — ` +
      'seguindo só com o estado desta sessão.',
  };
}

/** Monta o registro da sessão para o arquivo (só contagens; a janela recomeça). */
export function buildTechniqueStatsEntry(
  state: Pick<TechniqueAllocationRecord, 'byTechnique'>,
  parts: TechniqueStatsParts,
  opts: { updatedAt?: string; sessions?: number } = {},
): TechniqueStatsEntry {
  const byTechnique: Record<string, TechniqueStatsArm> = {};
  for (const arm of Object.keys(state.byTechnique).sort()) {
    const a = state.byTechnique[arm];
    const successes = Math.max(0, Math.floor(a.successes ?? 0));
    const failures = Math.max(0, Math.floor(a.failures ?? 0));
    if (successes === 0 && failures === 0) continue;
    byTechnique[arm] = { successes, failures };
  }
  return {
    modelId: clean(parts.modelId),
    profile: clean(parts.profile),
    byTechnique,
    ...(opts.updatedAt ? { updatedAt: opts.updatedAt } : {}),
    ...(opts.sessions !== undefined ? { sessions: Math.max(0, Math.floor(opts.sessions)) } : {}),
  };
}

/** Insere/substitui o registro de uma chave no arquivo, preservando os demais. */
export function upsertTechniqueStatsEntry(
  file: TechniqueStatsFile | undefined,
  entry: TechniqueStatsEntry,
): TechniqueStatsFile {
  const entries: Record<string, TechniqueStatsEntry> = { ...(file?.entries ?? {}) };
  entries[techniqueStatsKey(entry)] = entry;
  return { format: TECHNIQUE_STATS_FORMAT, entries };
}

/** Sessões anteriores registradas para a chave (para o contador informativo). */
export function priorSessionsOf(entry: TechniqueStatsEntry | undefined): number {
  return entry?.sessions !== undefined ? Math.max(0, Math.floor(entry.sessions)) : 0;
}

// ---------------------------------------------------------------------------
// Ruído medido (F3) → limiar de sucesso (p.p.)
// ---------------------------------------------------------------------------

/** σd válido (0..1); ausente/inválido cai na tabela (`DEFAULT_SIGMA_D`). */
export function validAllocationSigmaD(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return ALLOCATION_FALLBACK_SIGMA_D;
  return Math.min(1, raw);
}

/** Ruído default (tabela): σd = 0,5, origem `fallback` (a mesma ordem do `estimate`). */
export function defaultAllocationNoise(): TechniqueAllocationNoise {
  return { sigmaD: ALLOCATION_FALLBACK_SIGMA_D, source: 'fallback' };
}

/**
 * Limiar de sucesso (p.p.) para um candidato com `pairs` pares efetivos:
 * `100·σd/√pares` — o erro-padrão do ganho médio pareado na escala 0–100.
 * É o "ganho pontual acima do ruído medido (F3) na avaliação de seleção":
 * ruído por unidade (σd) dividido pela raiz do nº de cenários pareados que a
 * seleção realmente revelou. Sem par (n ≤ 0) não há evidência → `Infinity`.
 */
export function noiseThresholdPp(sigmaD: number, pairs: number): number {
  const n = Math.floor(pairs);
  if (!(n > 0)) return Number.POSITIVE_INFINITY;
  return (100 * validAllocationSigmaD(sigmaD)) / Math.sqrt(n);
}

const round2 = (x: number): number => Math.round((x + Number.EPSILON) * 100) / 100;

/** Evidência crua de um candidato (antes de virar sucesso/fracasso). */
export interface RawAllocationOutcome {
  /** Técnica (id) ou `source:<id>` da fonte. */
  arm: string;
  /** Ganho pontual vs régua (p.p.). */
  gainPp: number;
  /** Pares efetivos (0 = sem evidência; não conta sucesso nem fracasso). */
  pairs: number;
}

/** Converte a evidência crua em `TechniqueAllocationOutcome` sob o ruído da sessão. */
export function outcomeFromEvidence(
  raw: RawAllocationOutcome,
  noise: Pick<TechniqueAllocationNoise, 'sigmaD'>,
): TechniqueAllocationOutcome | undefined {
  const arm = clean(raw.arm);
  if (!arm) return undefined;
  const pairs = Number.isFinite(raw.pairs) ? Math.max(0, Math.floor(raw.pairs)) : 0;
  if (pairs === 0) return undefined; // sem par não há evidência nem recompensa
  const gainPp = round2(Number.isFinite(raw.gainPp) ? raw.gainPp : 0);
  const limiarRaw = noiseThresholdPp(noise.sigmaD, pairs);
  // Guarda o limiar arredondado (como no record) e decide pelo MESMO valor
  // exibido: `success` é auditável a partir de `gainPp`/`thresholdPp`.
  const thresholdPp = Number.isFinite(limiarRaw) ? round2(limiarRaw) : 0;
  const success = Number.isFinite(limiarRaw) && gainPp > thresholdPp + 1e-9;
  return { arm, gainPp, pairs, thresholdPp, success };
}

// ---------------------------------------------------------------------------
// PRNG e Thompson sampling (Beta(1+sucessos, 1+fracassos))
// ---------------------------------------------------------------------------

/** Semente 32-bit determinística de (seed da sessão, iteração). */
function allocationRngSeed(seed: number, iteration: number): number {
  const base = Number.isFinite(seed) ? Math.floor(seed) >>> 0 : 0;
  const it = Math.max(0, Math.floor(Number.isFinite(iteration) ? iteration : 0));
  let h = (base ^ Math.imul(it + 1, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** Normal padrão por Box-Muller (sem cache de estado: determinístico pela sequência do rng). */
function normalDraw(rng: () => number): number {
  const u1 = Math.max(1e-12, 1 - rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Sorteio Gamma(shape, 1) por Marsaglia–Tsang (2000). `shape = 1 + sucessos ≥ 1`
 * (o caso shape < 1 é só defesa para chamadas diretas).
 */
function gammaDraw(shape: number, rng: () => number): number {
  if (!(shape > 0)) return 0;
  if (shape < 1) {
    const u = Math.max(1e-12, rng());
    return gammaDraw(shape + 1, rng) * u ** (1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let i = 0; i < 1024; i += 1) {
    const x = normalDraw(rng);
    const v0 = 1 + c * x;
    if (v0 <= 0) continue;
    const v = v0 * v0 * v0;
    const u = rng();
    if (u < 1 - 0.0331 * x ** 4) return d * v;
    if (Math.log(Math.max(1e-300, u)) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  return d;
}

/** Um sorteio Beta(alpha, beta) a partir do PRNG (alpha = 1+sucessos, beta = 1+fracassos). */
export function betaDraw(successes: number, failures: number, rng: () => number): number {
  const a = 1 + Math.max(0, Math.floor(Number.isFinite(successes) ? successes : 0));
  const b = 1 + Math.max(0, Math.floor(Number.isFinite(failures) ? failures : 0));
  const x = gammaDraw(a, rng);
  const y = gammaDraw(b, rng);
  const soma = x + y;
  return soma > 0 ? x / soma : 0.5;
}

/**
 * Sorteios Thompson dos braços (na ordem de `arms`), determinísticos por
 * (`seed`, `iteration`). O MESMO par seed/iteração e as MESMAS contagens dão
 * exatamente os mesmos valores — é o que garante "mesma seed, mesma sequência".
 */
export function thompsonDraws(
  arms: readonly { arm: string; successes: number; failures: number }[],
  seed: number,
  iteration: number,
): Record<string, number> {
  const rng = mulberry32(allocationRngSeed(seed, iteration));
  const out: Record<string, number> = {};
  for (const a of arms) out[a.arm] = betaDraw(a.successes, a.failures, rng);
  return out;
}

// ---------------------------------------------------------------------------
// Exploração mínima
// ---------------------------------------------------------------------------

/**
 * Vagas de EXPLORAÇÃO por iteração: as vagas totais menos uma reserva pequena
 * para a explotação Thompson (o "fill" — é o que deixa o adaptativo re-testar
 * quem rende antes de cobrir tudo). Com 6 vagas (default): 5 de exploração e 1
 * de Thompson; com 12: 10 e 2; com 1: só exploração.
 *
 * Com muitas técnicas (`techniqueCount`), a reserva encolhe o necessário para
 * a cobertura não ficar PIOR que o rodízio: 16–18 técnicas com 6 vagas ⇒ 6 de
 * exploração (cobre tudo em 3 iterações, igual ao rodízio); 24 ⇒ 6 (4
 * iterações); 19 ⇒ 5 + 1 de Thompson (4 iterações, como o rodízio).
 */
export function explorationSlotsFor(slots: number, techniqueCount?: number): number {
  const cap = Math.max(1, Math.floor(Number.isFinite(slots) ? slots : 1));
  if (cap <= 1) return 1;
  const reserva = Math.min(2, Math.max(1, Math.floor(cap / 6)));
  const base = Math.max(1, cap - reserva);
  if (techniqueCount === undefined || !(techniqueCount > cap)) return base;
  const wRot = Math.max(ALLOCATION_EXPLORATION_WINDOW, Math.ceil(techniqueCount / cap));
  return Math.min(cap, Math.max(base, Math.ceil(techniqueCount / wRot)));
}

/**
 * Janela efetiva da exploração mínima: toda técnica habilitada é sorteada ao
 * menos uma vez a cada `W` iterações, com `W = max(N, ceil(n / vagasExploração))`.
 * Com N = 3 e vagas = 6: até 15 técnicas ⇒ 3 iterações (5 de exploração + 1
 * de Thompson); 16–18 ⇒ 3 iterações (6 de exploração); 19 ⇒ 4 iterações
 * (`ceil(19/5)`, como o rodízio); 24 ⇒ 4 iterações (6 de exploração). A
 * janela nunca é pior que a do rodízio (`ceil(n/vagas)`, mínimo 3).
 */
export function explorationWindowFor(
  techniqueCount: number,
  slots: number,
  window: number = ALLOCATION_EXPLORATION_WINDOW,
): number {
  const n = Math.max(1, Math.floor(techniqueCount));
  const base = Math.max(1, Math.floor(Number.isFinite(window) ? window : ALLOCATION_EXPLORATION_WINDOW));
  return Math.max(base, Math.ceil(n / explorationSlotsFor(slots, n)));
}

/** Entrada do sorteio adaptativo de técnicas. */
export interface AdaptiveTechniquesInput {
  /** Técnicas habilitadas na sessão (`cfg.techniqueIds`). */
  techniqueIds: readonly string[];
  /** Iteração 0-based. */
  iteration: number;
  /** Semente da sessão (`seedFromId('techniques:<sessionId>')`). */
  seed: number;
  /** Vagas da fonte `techniques` nesta iteração. */
  slots: number;
  /** Estado corrente (contagens por técnica; a janela de exploração é da sessão). */
  state: Pick<TechniqueAllocationRecord, 'byTechnique'>;
  /** Janela N da exploração mínima (default {@link ALLOCATION_EXPLORATION_WINDOW} = 3). */
  explorationWindow?: number;
}

/** Resultado do sorteio adaptativo. */
export interface AdaptiveTechniquesResult {
  /** Técnicas escolhidas (ordem = ordem das variantes) — no máximo `slots`. */
  techniques: string[];
  /** Sorteios Thompson por técnica (auditoria; vazio quando tudo cabe em `slots`). */
  draws: Record<string, number>;
  /** Técnicas que entraram pela exploração mínima (nunca testadas / vencidas). */
  mandatory: string[];
}

/**
 * Sorteia as técnicas da iteração por Thompson sampling com exploração mínima.
 *
 * - `n ≤ slots`: todas entram (mesma lista habilitada, ordem original) — não há
 *   decisão de alocação a tomar; é o mesmo que o rodízio faz.
 * - `n > slots`: primeiro as `vagasExploração` técnicas "mais antigas"
 *   (`explorationSlotsFor`, ex.: 5 de 6), com as NUNCA testadas na frente,
 *   depois as há mais tempo sem sorteio (e o sorteio Thompson/ordem como
 *   desempate) — é o que garante a exploração mínima (toda técnica em até
 *   `explorationWindowFor(n, slots)` iterações); depois completa as vagas
 *   restantes com os maiores sorteios Thompson (a explotação).
 *
 * Puro e determinístico: mesma seed + mesmas contagens ⇒ mesma sequência.
 */
export function selectAdaptiveTechniques(input: AdaptiveTechniquesInput): AdaptiveTechniquesResult {
  const ids: string[] = [];
  const vistos = new Set<string>();
  for (const raw of input.techniqueIds ?? []) {
    const id = clean(raw);
    if (!id || vistos.has(id)) continue;
    vistos.add(id);
    ids.push(id);
  }
  const slots = Math.max(1, Math.floor(Number.isFinite(input.slots) ? input.slots : 1));
  if (ids.length === 0) return { techniques: [], draws: {}, mandatory: [] };
  if (ids.length <= slots) return { techniques: ids, draws: {}, mandatory: [...ids] };

  const order = new Map(ids.map((id, i) => [id, i]));
  const armOf = (id: string): TechniqueAllocationArm | undefined => input.state.byTechnique?.[id];
  const draws = thompsonDraws(
    ids.map((id) => ({
      arm: id,
      successes: armOf(id)?.successes ?? 0,
      failures: armOf(id)?.failures ?? 0,
    })),
    input.seed,
    input.iteration,
  );
  const vagasExploracao = explorationSlotsFor(slots, ids.length);
  const ultima = (id: string): number => {
    const l = armOf(id)?.lastIteration;
    return typeof l === 'number' && Number.isFinite(l) ? l : -1;
  };
  const nuncaTestada = (id: string): boolean => {
    const a = armOf(id);
    const obs = (a?.successes ?? 0) + (a?.failures ?? 0);
    return obs === 0 && (a?.selections ?? 0) === 0;
  };
  // Exploração mínima: as `vagasExploracao` mais antigas (nunca testada →
  // última seleção mais antiga → maior Thompson → ordem original). A fila por
  // "mais antiga" (nunca testada primeiro) garante a cobertura em todo
  // intervalo de `explorationWindowFor(n, slots)` iterações.
  const fila = [...ids].sort((a, b) => {
    const ua = nuncaTestada(a) ? 0 : 1;
    const ub = nuncaTestada(b) ? 0 : 1;
    if (ua !== ub) return ua - ub;
    const la = ultima(a);
    const lb = ultima(b);
    if (la !== lb) return la - lb;
    const da = draws[a] ?? 0;
    const db = draws[b] ?? 0;
    if (da !== db) return db - da;
    return (order.get(a) ?? 0) - (order.get(b) ?? 0);
  });
  const escolhidas = fila.slice(0, Math.min(slots, vagasExploracao));
  const obrigatorias = [...escolhidas];
  if (escolhidas.length < slots) {
    const resto = ids
      .filter((id) => !escolhidas.includes(id))
      .sort((a, b) => {
        const da = draws[a] ?? 0;
        const db = draws[b] ?? 0;
        if (da !== db) return db - da;
        return (order.get(a) ?? 0) - (order.get(b) ?? 0);
      });
    escolhidas.push(...resto.slice(0, slots - escolhidas.length));
  }
  return { techniques: escolhidas, draws, mandatory: obrigatorias };
}

// ---------------------------------------------------------------------------
// Alocação de vagas entre FONTES (multi-fonte com `adaptive`)
// ---------------------------------------------------------------------------

/** Chave do braço de uma fonte (candidato sem técnica). */
export function sourceArmKey(sourceId: string): string {
  return `source:${clean(sourceId)}`;
}

/** Braço de alocação de um candidato: `techniqueId` ou `source:<fonte>`. */
export function allocationArmKey(candidate: {
  techniqueId?: string | null;
  candidateSource?: string | null;
}): string | undefined {
  const t = clean(candidate.techniqueId);
  if (t) return t;
  const s = clean(candidate.candidateSource);
  if (s) return sourceArmKey(s);
  return undefined;
}

/** Entrada da divisão adaptativa das vagas entre fontes. */
export interface AdaptiveSourceSlotsInput {
  /** Ids das fontes resolvidas, na ordem (`techniques`, `demos`, …). */
  sourceIds: readonly string[];
  /** Vagas totais da iteração (`variantsCapFor`). */
  totalSlots: number;
  iteration: number;
  seed: number;
  state: Pick<TechniqueAllocationRecord, 'byTechnique'>;
}

/**
 * Vírgula as vagas totais entre as fontes quando `allocation: 'adaptive'` e há
 * mais de uma fonte: 1 vaga mínima para cada fonte (exploração) e o resto por
 * Thompson sobre os braços `source:<id>`; a cada vaga extra, o maior sorteio
 * leva (determinístico pela seed/iteração). Com 1 fonte devolve todas as vagas
 * (igual a `slotsForSources`); com vagas < fontes, as primeiras recebem 1.
 */
export function allocateSourceSlots(input: AdaptiveSourceSlotsInput): Record<string, number> {
  const ids: string[] = [];
  for (const raw of input.sourceIds ?? []) {
    const id = clean(raw);
    if (id && !ids.includes(id)) ids.push(id);
  }
  const total = Math.max(0, Math.floor(Number.isFinite(input.totalSlots) ? input.totalSlots : 0));
  const out: Record<string, number> = {};
  if (ids.length === 0) return out;
  if (total === 0) return Object.fromEntries(ids.map((id) => [id, 0]));
  if (ids.length === 1) return { [ids[0]]: total };
  if (total <= ids.length) {
    ids.forEach((id, i) => {
      out[id] = i < total ? 1 : 0;
    });
    return out;
  }
  for (const id of ids) out[id] = 1;
  let restante = total - ids.length;
  const rng = mulberry32(allocationRngSeed(input.seed, input.iteration));
  while (restante > 0) {
    let melhor = ids[0];
    let melhorDraw = -1;
    for (const id of ids) {
      const arm = input.state.byTechnique?.[sourceArmKey(id)];
      const d = betaDraw(arm?.successes ?? 0, arm?.failures ?? 0, rng);
      if (d > melhorDraw) {
        melhorDraw = d;
        melhor = id;
      }
    }
    out[melhor] += 1;
    restante -= 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Estado: criação, seleção, recompensas
// ---------------------------------------------------------------------------

function cloneArms(src: Record<string, TechniqueAllocationArm> | undefined): Record<string, TechniqueAllocationArm> {
  const out: Record<string, TechniqueAllocationArm> = {};
  for (const [k, a] of Object.entries(src ?? {})) {
    out[k] = { ...a };
  }
  return out;
}

const normalArm = (a: TechniqueAllocationArm | undefined): TechniqueAllocationArm => ({
  successes: Math.max(0, Math.floor(a?.successes ?? 0)),
  failures: Math.max(0, Math.floor(a?.failures ?? 0)),
  selections: Math.max(0, Math.floor(a?.selections ?? 0)),
  ...(typeof a?.lastIteration === 'number' && Number.isFinite(a.lastIteration) ? { lastIteration: a.lastIteration } : {}),
});

/** Cria o estado inicial da sessão a partir do ruído (F3), das contagens carregadas e do arquivo. */
export function emptyAllocationState(input: {
  allocation?: AllocationMode;
  noise?: Partial<TechniqueAllocationNoise> | null;
  byTechnique?: Record<string, TechniqueAllocationArm> | null;
  /** Contagens carregadas do arquivo entre sessões (só sucessos/fracassos). */
  prior?: Record<string, TechniqueStatsArm> | null;
  stats?: TechniqueAllocationStatsInfo;
} = {}): TechniqueAllocationRecord {
  const ruido = input.noise ?? undefined;
  const pairsRaw = ruido?.pairs;
  const paresRuido =
    typeof pairsRaw === 'number' && Number.isFinite(pairsRaw) ? Math.max(0, Math.floor(pairsRaw)) : undefined;
  const dataRuido = clean(ruido?.date);
  const chaveRuido = clean(ruido?.key);
  const noise: TechniqueAllocationNoise = {
    sigmaD: validAllocationSigmaD(ruido?.sigmaD),
    source: ruido?.source === 'measured' || ruido?.source === 'history' ? ruido.source : 'fallback',
    ...(dataRuido ? { date: dataRuido } : {}),
    ...(paresRuido !== undefined ? { pairs: paresRuido } : {}),
    ...(chaveRuido ? { key: chaveRuido } : {}),
  };
  const byTechnique = cloneArms(input.byTechnique ?? undefined);
  // Contagens do arquivo: entram como sucessos/fracassos; `selections` e a
  // janela de exploração recomeçam na sessão (o arquivo não guarda iteração).
  for (const [arm, conta] of Object.entries(input.prior ?? {})) {
    const atual = byTechnique[arm] ?? { successes: 0, failures: 0 };
    byTechnique[arm] = normalArm({
      successes: atual.successes + Math.max(0, Math.floor(conta.successes ?? 0)),
      failures: atual.failures + Math.max(0, Math.floor(conta.failures ?? 0)),
      selections: atual.selections ?? 0,
      ...(atual.lastIteration !== undefined ? { lastIteration: atual.lastIteration } : {}),
    });
  }
  for (const key of Object.keys(byTechnique)) byTechnique[key] = normalArm(byTechnique[key]);
  return {
    allocation: input.allocation === 'adaptive' ? 'adaptive' : 'rotation',
    noise,
    byTechnique,
    perIteration: [],
    ...(input.stats && Object.keys(input.stats).length > 0 ? { stats: { ...input.stats } } : {}),
  };
}

/** Registra o sorteio de uma iteração (contadores de seleção + escolha no record). */
export function markAllocationSelection(
  state: TechniqueAllocationRecord,
  input: {
    iteration: number;
    techniques: readonly string[];
    sourceSlots?: Record<string, number>;
  },
): TechniqueAllocationRecord {
  const byTechnique = cloneArms(state.byTechnique);
  const it = Math.max(0, Math.floor(input.iteration));
  for (const raw of input.techniques ?? []) {
    const id = clean(raw);
    if (!id) continue;
    const arm = normalArm(byTechnique[id]);
    arm.selections = (arm.selections ?? 0) + 1;
    arm.lastIteration = Math.max(arm.lastIteration ?? -1, it);
    byTechnique[id] = arm;
  }
  if (input.sourceSlots) {
    for (const [sourceId, slots] of Object.entries(input.sourceSlots)) {
      if (!(slots > 0)) continue;
      const key = sourceArmKey(sourceId);
      const arm = normalArm(byTechnique[key]);
      arm.selections = (arm.selections ?? 0) + 1;
      arm.lastIteration = Math.max(arm.lastIteration ?? -1, it);
      byTechnique[key] = arm;
    }
  }
  const entry: TechniqueAllocationIteration = {
    iteration: it,
    techniques: (input.techniques ?? []).map(clean).filter(Boolean),
    ...(input.sourceSlots && Object.keys(input.sourceSlots).length > 0
      ? { sourceSlots: { ...input.sourceSlots } }
      : {}),
  };
  const idx = state.perIteration.findIndex((p) => p.iteration === it);
  const perIteration =
    idx >= 0
      ? state.perIteration.map((p, k) => (k === idx ? { ...p, ...entry } : p))
      : [...state.perIteration, entry].sort((a, b) => a.iteration - b.iteration);
  return { ...state, byTechnique, perIteration };
}

/**
 * Aplica as recompensas da avaliação de seleção: cada candidato com par
 * efetivo vira 1 sucesso (ganho > ruído medido) ou 1 fracasso no seu braço.
 * Sem par (n = 0) a evidência é descartada — nem sucesso nem fracasso. O
 * mesmo braço pode receber mais de um candidato por iteração (fontes com
 * vários candidatos). Devolve um estado NOVO (puro).
 */
export function applyAllocationOutcomes(
  state: TechniqueAllocationRecord,
  iteration: number,
  raw: readonly RawAllocationOutcome[],
): TechniqueAllocationRecord {
  const it = Math.max(0, Math.floor(iteration));
  const outcomes: TechniqueAllocationOutcome[] = [];
  for (const r of raw ?? []) {
    const o = outcomeFromEvidence(r, state.noise);
    if (o) outcomes.push(o);
  }
  if (outcomes.length === 0) return state;
  const byTechnique = cloneArms(state.byTechnique);
  for (const o of outcomes) {
    const arm = normalArm(byTechnique[o.arm]);
    if (o.success) arm.successes += 1;
    else arm.failures += 1;
    byTechnique[o.arm] = arm;
  }
  const entryAtual = state.perIteration.find((p) => p.iteration === it);
  const base: TechniqueAllocationIteration = entryAtual ?? { iteration: it, techniques: [] };
  const entrada: TechniqueAllocationIteration = {
    ...base,
    outcomes: [...(base.outcomes ?? []), ...outcomes],
  };
  const perIteration = entryAtual
    ? state.perIteration.map((p) => (p.iteration === it ? entrada : p))
    : [...state.perIteration, entrada].sort((a, b) => a.iteration - b.iteration);
  return { ...state, byTechnique, perIteration };
}

/** Atualiza o bloco `stats` do estado (arquivo entre sessões) de forma imutável. */
export function withAllocationStats(
  state: TechniqueAllocationRecord,
  stats: TechniqueAllocationStatsInfo,
): TechniqueAllocationRecord {
  return { ...state, stats: { ...(state.stats ?? {}), ...stats } };
}
