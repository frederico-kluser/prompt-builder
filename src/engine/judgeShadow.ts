// J8 — AUDITORIA CONTÍNUA DO JUIZ (sombra) — núcleo PURO e determinístico.
//
// Em toda run com cenários rotulados (`expected`), o motor real resolve o
// veredito por `matchExpected` e NEM CHAMA o juiz. A sombra fecha essa lacuna:
// chama o juiz (ou o pipeline inteiro) às cegas, em paralelo ao resultado real,
// e mede a diferença para o rótulo.
//
//   - `judge-only`: o juiz de decisão (ou o júri) recebe a REFERÊNCIA igual ao
//     rótulo esperado e o veredito DECLARADO é comparado com `matchExpected`;
//   - `pipeline`: gera o gabarito de IA (quando a etapa não trouxe referência
//     humana) e roda a cascata completa (decisão → painel LLM), comparando o
//     veredito FINAL com o rótulo.
//
// Limite declarado: com referência perfeita e rótulo fechado, a sombra mede o
// TETO do acerto do juiz naquele tipo de item — não o acerto em tarefa aberta.
//
// O veredito de sombra NUNCA entra em placar, médias, gate, cache de vereditos
// ou finais: mora só em `stage.judgeAudit`/`record.judgeAudit`. Este módulo é
// puro (sem Node, sem disco, sem rede) e é a fonte única dos dois motores
// (Node e SPA) pelo shim `web/src/engine/judgeShadow.ts`.

import { matchExpected } from './groundTruth.js';
import { canonicalJson, sha256Hex } from './hash.js';
import type { ExpectedSpec } from './groundTruth.js';
import type {
  CompetitorResponse,
  DecisionJudgeMember,
  JudgeAuditAggregate,
  JudgeAuditBandPrecision,
  JudgeAuditCell,
  JudgeAuditMember,
  JudgeAuditMemberSummary,
  JudgeAuditModeSummary,
  JudgeAuditStage,
  JudgeAuditWilson,
  JudgeShadowAuditMode,
  JudgeShadowMode,
  ShadowBand,
  StageSpec,
  Verdict,
  VerdictSource,
} from '../types.js';

/** Modos válidos de `judging.decision.shadow`. */
export const SHADOW_MODES: readonly JudgeShadowMode[] = ['off', 'judge-only', 'pipeline'] as const;
/** Modos que de fato auditam (nunca `off`). */
export const SHADOW_AUDIT_MODES: readonly JudgeShadowAuditMode[] = ['judge-only', 'pipeline'] as const;
/** Taxa default da sombra (1 = todas as células rotuladas). */
export const SHADOW_RATE_DEFAULT = 1;

export const VERDICTS: readonly Verdict[] = ['resolve', 'parcial', 'nao'] as const;
export const SHADOW_BANDS: readonly ShadowBand[] = ['auto', 'hitl', 'abstain', 'failed', 'llm'] as const;
export const CONFUSION_OUTCOMES: readonly (Verdict | 'failed')[] = ['resolve', 'parcial', 'nao', 'failed'] as const;

const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** Normaliza o modo: qualquer valor fora de `judge-only`/`pipeline` é `off`. */
export function normalizeShadowMode(v: unknown): JudgeShadowMode {
  return v === 'judge-only' || v === 'pipeline' ? v : 'off';
}

/** Normaliza a taxa para 0..1 (ausente/NaN = default 1). */
export function normalizeShadowRate(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return SHADOW_RATE_DEFAULT;
  return clamp01(v);
}

/** Config da sombra resolvida (modo + taxa). */
export function shadowConfigOf(
  cfg: { shadow?: unknown; shadowRate?: unknown } | undefined,
): { mode: JudgeShadowMode; rate: number } {
  return { mode: normalizeShadowMode(cfg?.shadow), rate: normalizeShadowRate(cfg?.shadowRate) };
}

/**
 * Texto de referência para o `judge-only`: o RÓTULO ESPERADO da etapa.
 * String = o rótulo; lista = alternativas separadas por ` | `; objeto = JSON.
 * Mesmo formato de `expectedReferenceText` do banco do juiz (J2).
 */
export function expectedReferenceText(expected: ExpectedSpec): string {
  if (typeof expected === 'string') return expected.trim();
  if (Array.isArray(expected)) return expected.map((e) => String(e)).join(' | ').trim();
  try {
    return JSON.stringify(expected);
  } catch {
    return String(expected);
  }
}

/**
 * Chave ESTÁVEL do cenário para a amostragem: hash do conteúdo que define o
 * cenário (pergunta, contexto, rótulo e conjunto de rótulos). Reexecutar a
 * mesma config escolhe exatamente as mesmas células.
 */
export function shadowScenarioKey(
  stage: Pick<StageSpec, 'question' | 'productContext' | 'expected' | 'labelSet'>,
): string {
  return sha256Hex(
    canonicalJson({
      question: stage.question ?? '',
      productContext: stage.productContext ?? '',
      expected: stage.expected ?? null,
      labelSet: stage.labelSet ?? null,
    }),
  );
}

/** Uniforme [0,1) estável de (cenário, competidor) — independente de ordem/índice. */
export function shadowUniform(scenarioKey: string, contestantId: string): number {
  const h = sha256Hex(`${scenarioKey}\n${contestantId}`);
  return parseInt(h.slice(0, 8), 16) / 0x1_0000_0000;
}

/**
 * A célula (cenário × competidor) entra na amostra da sombra?
 * `rate <= 0` = nenhuma; `rate >= 1` = todas; entre 0 e 1, hash estável.
 */
export function shadowCellSelected(args: {
  scenarioKey: string;
  contestantId: string;
  rate: number;
}): boolean {
  const rate = normalizeShadowRate(args.rate);
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  return shadowUniform(args.scenarioKey, args.contestantId) < rate;
}

/** Veredito que o rótulo esperado atribui à resposta real (`matchExpected`). */
export function expectedVerdictOf(
  stage: Pick<StageSpec, 'expected' | 'labelSet'>,
  responseText: string,
): Verdict {
  if (stage.expected === undefined) return 'nao';
  return matchExpected(responseText, stage.expected, { labelSet: stage.labelSet }).verdict;
}

// ---------------------------------------------------------------------------
// Estatística (Wilson + AC2 de Gwet)
// ---------------------------------------------------------------------------

const Z_95 = 1.959963984540054;
const Z_BY_LEVEL: Readonly<Record<string, number>> = {
  '0.9': 1.6448536269514722,
  '0.95': Z_95,
  '0.99': 2.5758293035489004,
};

/**
 * Intervalo de Wilson para `correct/n` no nível pedido (0.95 default). Usa o
 * quantil normal tabelado para 90/95/99% (fora disso, 95% conservador).
 * Devolve `null` com n = 0.
 */
export function wilsonInterval(correct: number, n: number, level = 0.95): JudgeAuditWilson | null {
  const total = Math.max(0, Math.floor(n));
  if (total <= 0) return null;
  const ok = Math.min(total, Math.max(0, Math.floor(correct)));
  const z = Z_BY_LEVEL[String(level)] ?? Z_95;
  const p = ok / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return {
    low: round4(Math.max(0, center - half)),
    high: round4(Math.min(1, center + half)),
    level,
    n: total,
  };
}

/** AC2 de Gwet (nominal, 3 categorias) + n de pares com os dois vereditos. */
export interface GwetAc2Result {
  value: number | null;
  n: number;
}

/**
 * AC2 de Gwet para dois avaliadores (rótulo esperado × veredito da sombra) no
 * conjunto de 3 categorias (`resolve`/`parcial`/`nao`):
 *
 *   p_o = acordos / n
 *   π_k = (n_esperado,k + n_sombra,k) / (2n)
 *   p_e = (1/(q−1)) · Σ_k π_k(1 − π_k)     (q = 3)
 *   AC2 = (p_o − p_e) / (1 − p_e)
 *
 * Células sem veredito de sombra (falha) ficam fora (`n` só com os dois
 * vereditos). `1 − p_e = 0` (todos na mesma categoria) ⇒ `null` (indefinido).
 */
export function gwetAc2(
  pairs: ReadonlyArray<{ expected: Verdict; shadow?: Verdict }>,
): GwetAc2Result {
  const scored = pairs.filter(
    (p): p is { expected: Verdict; shadow: Verdict } =>
      p.shadow !== undefined && VERDICTS.includes(p.shadow),
  );
  const n = scored.length;
  if (n === 0) return { value: null, n: 0 };
  const eCount: Record<Verdict, number> = { resolve: 0, parcial: 0, nao: 0 };
  const sCount: Record<Verdict, number> = { resolve: 0, parcial: 0, nao: 0 };
  let agree = 0;
  for (const p of scored) {
    eCount[p.expected] += 1;
    sCount[p.shadow] += 1;
    if (p.expected === p.shadow) agree += 1;
  }
  const pObs = agree / n;
  let pExp = 0;
  for (const v of VERDICTS) {
    const pi = (eCount[v] + sCount[v]) / (2 * n);
    pExp += pi * (1 - pi);
  }
  pExp /= VERDICTS.length - 1;
  if (1 - pExp === 0) return { value: null, n };
  return { value: round4((pObs - pExp) / (1 - pExp)), n };
}

/** Matriz de confusão 3×4 (linhas = esperado; colunas = sombra ou `failed`), zerada. */
export function emptyConfusion(): Record<Verdict, Record<Verdict | 'failed', number>> {
  const out = {} as Record<Verdict, Record<Verdict | 'failed', number>>;
  for (const expected of VERDICTS) {
    out[expected] = { resolve: 0, parcial: 0, nao: 0, failed: 0 };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Plano de sombra por etapa
// ---------------------------------------------------------------------------

/** Uma célula amostrada para a sombra (competidor elegível com `expected`). */
export interface ShadowCellPlan {
  contestantId: string;
  response: CompetitorResponse;
  expected: Verdict;
}

/** Plano da sombra de UMA etapa com `expected`. */
export interface ShadowStagePlan {
  stageIndex: number;
  stage: StageSpec;
  scenarioKey: string;
  /** Todos os competidores elegíveis (veredito real veio de `ground-truth`). */
  eligibleContestantIds: string[];
  /** Subconjunto amostrado por `shadowRate` (hash estável). */
  cells: ShadowCellPlan[];
}

/**
 * Planeja a sombra de uma etapa: só cenários com `expected` e só respostas cujo
 * veredito real foi `ground-truth` (as que o juiz real NÃO julgou). Sem
 * `expected`, devolve `undefined` — a sombra nunca é chamada.
 */
export function planShadowStage(args: {
  stageIndex: number;
  stage: StageSpec;
  responses: readonly CompetitorResponse[];
  /** Origem do veredito real por contestant (`referenceJudge` ou `judge`). */
  verdictSources: Readonly<Record<string, VerdictSource | undefined>>;
  rate: number;
}): ShadowStagePlan | undefined {
  const { stageIndex, stage, responses, verdictSources } = args;
  if (stage.expected === undefined) return undefined;
  const scenarioKey = shadowScenarioKey(stage);
  const rate = normalizeShadowRate(args.rate);
  const vistos = new Set<string>();
  const eligible: ShadowCellPlan[] = [];
  for (const response of responses) {
    const id = response.contestantId;
    if (vistos.has(id)) continue;
    vistos.add(id);
    if (verdictSources[id] !== 'ground-truth') continue;
    eligible.push({ contestantId: id, response, expected: expectedVerdictOf(stage, response.text) });
  }
  if (eligible.length === 0) return undefined;
  const cells = eligible.filter((c) =>
    shadowCellSelected({ scenarioKey, contestantId: c.contestantId, rate }),
  );
  return {
    stageIndex,
    stage,
    scenarioKey,
    eligibleContestantIds: eligible.map((c) => c.contestantId),
    cells,
  };
}

/** Constrói UMA célula de auditoria (acordo, origem do erro e acordo dos membros). */
export function buildShadowCell(args: {
  stageIndex: number;
  contestantId: string;
  expected: Verdict;
  mode: JudgeShadowAuditMode;
  shadow?: Verdict;
  band?: ShadowBand;
  failure?: string;
  escalated?: boolean;
  members?: readonly DecisionJudgeMember[];
  gabaritoMatched?: boolean;
}): JudgeAuditCell {
  const agrees = args.shadow !== undefined && args.shadow === args.expected;
  const errorSource: JudgeAuditCell['errorSource'] | undefined = agrees
    ? undefined
    : args.mode === 'judge-only'
      ? 'judge'
      : 'pipeline';
  const members: JudgeAuditMember[] | undefined = args.members?.map((m) => ({
    modelId: m.modelId,
    ...(m.verdict !== undefined ? { verdict: m.verdict } : {}),
    ...(m.band !== undefined ? { band: m.band } : {}),
    ...(m.failure !== undefined ? { failure: m.failure } : {}),
    agrees: m.verdict !== undefined && m.verdict === args.expected,
  }));
  const escalated =
    args.escalated ?? (args.band !== undefined && args.band !== 'auto' && args.band !== 'llm');
  return {
    stageIndex: args.stageIndex,
    contestantId: args.contestantId,
    expected: args.expected,
    ...(args.shadow !== undefined ? { shadow: args.shadow } : {}),
    ...(args.band !== undefined ? { band: args.band } : {}),
    ...(escalated ? { escalated: true } : {}),
    agrees,
    ...(args.failure ? { failure: args.failure } : {}),
    ...(errorSource ? { errorSource } : {}),
    ...(args.gabaritoMatched !== undefined ? { gabaritoMatched: args.gabaritoMatched } : {}),
    ...(members && members.length > 0 ? { members } : {}),
  };
}

// ---------------------------------------------------------------------------
// Agregado da run
// ---------------------------------------------------------------------------

export interface AggregateShadowInput {
  mode: JudgeShadowAuditMode;
  rate: number;
  cells: readonly JudgeAuditCell[];
  eligibleCells: number;
  eligibleStages: number;
  stagesAudited: number;
  costUsd: number;
  costByRole: { judge: number; gabarito: number };
  calls: { judge: number; gabarito: number };
  truncated: boolean;
  truncatedAtStage?: number;
}

/**
 * Agrega as células da sombra da run no `JudgeAuditAggregate`:
 * n, acordo + Wilson, matriz de confusão, precisão por banda, escalada, AC2 de
 * Gwet, erros separados por origem (`judge` × `pipeline`), acordo por membro
 * do júri (quando houver) e custo medido.
 */
export function aggregateShadowAudit(input: AggregateShadowInput): JudgeAuditAggregate {
  const cells = input.cells;
  const n = cells.length;
  const scored = cells.filter((c) => c.shadow !== undefined).length;
  const correct = cells.filter((c) => c.agrees).length;
  const agreement = n > 0 ? round4(correct / n) : null;
  const wilson = wilsonInterval(correct, n);

  const confusion = emptyConfusion();
  for (const c of cells) {
    const row = confusion[c.expected] ?? (confusion[c.expected] = { resolve: 0, parcial: 0, nao: 0, failed: 0 });
    const col: Verdict | 'failed' =
      c.shadow !== undefined && VERDICTS.includes(c.shadow) ? c.shadow : 'failed';
    row[col] += 1;
  }

  const precisionByBand = {} as Record<ShadowBand, JudgeAuditBandPrecision>;
  for (const band of SHADOW_BANDS) precisionByBand[band] = { n: 0, correct: 0, precision: null };
  for (const c of cells) {
    const band: ShadowBand = c.band ?? 'failed';
    const slot = precisionByBand[band] ?? (precisionByBand[band] = { n: 0, correct: 0, precision: null });
    slot.n += 1;
    if (c.agrees) slot.correct += 1;
  }
  for (const band of SHADOW_BANDS) {
    const slot = precisionByBand[band];
    slot.precision = slot.n > 0 ? round4(slot.correct / slot.n) : null;
  }

  const escalated = cells.filter((c) => c.escalated === true).length;
  const escalationRate = n > 0 ? round4(escalated / n) : null;
  const ac2Res = gwetAc2(cells);

  let judgeErrors = 0;
  let pipelineErrors = 0;
  for (const c of cells) {
    if (c.agrees) continue;
    if (c.errorSource === 'pipeline') pipelineErrors += 1;
    else judgeErrors += 1;
  }
  const errors = { judge: judgeErrors, pipeline: pipelineErrors };

  const active: JudgeAuditModeSummary = {
    n,
    correct,
    errors: n - correct,
    agreement: n > 0 ? round4(correct / n) : null,
  };
  const vazio: JudgeAuditModeSummary = { n: 0, correct: 0, errors: 0, agreement: null };
  const byMode: Record<JudgeShadowAuditMode, JudgeAuditModeSummary> = {
    'judge-only': input.mode === 'judge-only' ? active : { ...vazio },
    pipeline: input.mode === 'pipeline' ? active : { ...vazio },
  };

  // Júri: acordo de cada membro EFETIVO com o rótulo (membro retirado por LGPD
  // não vota e não entra no denominador; membro que falhou/recusou entra como
  // não-acordo — o júri não teve o voto dele).
  const membros = new Map<string, { n: number; voted: number; correct: number }>();
  for (const c of cells) {
    for (const m of c.members ?? []) {
      if (m.failure === 'lgpd') continue;
      const rec = membros.get(m.modelId) ?? { n: 0, voted: 0, correct: 0 };
      rec.n += 1;
      if (m.verdict !== undefined) rec.voted += 1;
      if (m.agrees) rec.correct += 1;
      membros.set(m.modelId, rec);
    }
  }
  let byMember: Record<string, JudgeAuditMemberSummary> | undefined;
  if (membros.size > 0) {
    byMember = {};
    for (const [modelId, rec] of membros) {
      byMember[modelId] = {
        n: rec.n,
        voted: rec.voted,
        correct: rec.correct,
        agreement: rec.n > 0 ? round4(rec.correct / rec.n) : null,
        wilson: wilsonInterval(rec.correct, rec.n),
      };
    }
  }

  const mismatchStages = new Set<number>();
  for (const c of cells) if (c.gabaritoMatched === false) mismatchStages.add(c.stageIndex);

  return {
    mode: input.mode,
    rate: normalizeShadowRate(input.rate),
    eligibleCells: Math.max(0, Math.floor(input.eligibleCells)),
    eligibleStages: Math.max(0, Math.floor(input.eligibleStages)),
    n,
    scored,
    correct,
    agreement,
    wilson,
    confusion,
    precisionByBand,
    escalated,
    escalationRate,
    ac2: ac2Res.value,
    ac2N: ac2Res.n,
    errors,
    byMode,
    ...(byMember ? { byMember } : {}),
    gabaritoMismatchStages: mismatchStages.size,
    costUsd: input.costUsd,
    costByRole: { ...input.costByRole },
    calls: {
      judge: input.calls.judge,
      gabarito: input.calls.gabarito,
      total: input.calls.judge + input.calls.gabarito,
    },
    stagesAudited: Math.max(0, Math.floor(input.stagesAudited)),
    truncated: input.truncated,
    ...(input.truncatedAtStage !== undefined ? { truncatedAtStage: input.truncatedAtStage } : {}),
  };
}

/**
 * Auditoria de UMA etapa a partir das células já montadas (com custo/chamadas
 * medidos no fork do ledger). Usada pelos dois orquestradores.
 */
export function shadowStageAudit(args: {
  mode: JudgeShadowAuditMode;
  sampled: number;
  cells: readonly JudgeAuditCell[];
  costUsd: number;
  calls: number;
  gabaritoMatched?: boolean;
  truncated?: boolean;
}): JudgeAuditStage {
  return {
    mode: args.mode,
    sampled: Math.max(0, Math.floor(args.sampled)),
    cells: [...args.cells],
    n: args.cells.length,
    correct: args.cells.filter((c) => c.agrees).length,
    costUsd: args.costUsd,
    calls: Math.max(0, Math.floor(args.calls)),
    ...(args.truncated ? { truncated: true } : {}),
    ...(args.gabaritoMatched !== undefined ? { gabaritoMatched: args.gabaritoMatched } : {}),
  };
}
