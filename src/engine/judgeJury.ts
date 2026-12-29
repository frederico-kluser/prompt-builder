// J6 — JÚRI DE MODELOS DE DECISÃO (puro, sem Node, sem disco, sem rede).
//
// Até a J6 o juiz de decisão era UM modelo (`liquid/d1.3-ultra` por default).
// Com o júri, 2 a 5 modelos de decisão recebem a MESMA requisição (mesma spec,
// mesmo estado, mesmas perguntas) em paralelo, cada um com o papel de custo do
// caminho (`judge` no pointwise/listwise; `duel` nas ordens de duelo), e o
// ACORDO entre os vereditos DECLARADOS decide:
//
//   - menos de 2 votos válidos (membro falhou/recusou não vota) → `failed`;
//   - `unanimous` (default): todos os votos válidos iguais → `auto`;
//     maioria estrita sem unanimidade → `hitl`; sem maioria → `abstain`;
//   - `majority`: maioria estrita → `auto`; sem maioria → `abstain`.
//
// J7 — CONFIANÇA MÍNIMA DO MEMBRO PRINCIPAL: com uma política calibrada, a
// banda `auto` só vale se, além do acordo, o membro principal (`panel[0]`)
// tiver `confidence ≥ minMainConfidence`; abaixo do mínimo (ou confiança
// ausente) a célula vira `hitl` (o veredito do consenso/maioria continua, para
// a escalada e o fallback). Sem `minMainConfidence` nada muda.
//
// Fora de `auto`, a célula escala para o painel LLM (`judgeModelIds`) como
// hoje; se a escalada falhar, fica o veredito da MAIORIA (quando há) — senão,
// erro honesto. Nunca se agrega por probabilidade nem por argmax: só o
// veredito DECLARADO entra na conta.
//
// O módulo também concentra o contrato do painel (2–5 ids distintos, sem alias
// `~`/`-latest`; o primeiro é o principal), a escolha da agregação
// (`unanimous`/`majority`), o filtro de membros por rota ZDR (LGPD) e a tabela
// de LIMITE DE PERGUNTAS por fornecedor, validada no pré-voo contra
// `veredito + critérios`.
//
// É importado pelo Node (`src/decisionJudge.ts`, `src/cli/preflight.ts`, os
// parsers de config) e pela SPA pelo shim `web/src/engine/judgeJury.ts`
// (classificado em `test/engine-sync.test.ts`).

import { z } from 'zod';
import type { DecisionJudgeBand } from '../types.js';

/** Agregações aceitas do júri. Default: `unanimous`. */
export const JURY_AGGREGATIONS = ['unanimous', 'majority'] as const;
export type JuryAggregation = (typeof JURY_AGGREGATIONS)[number];
export const JURY_AGGREGATION_DEFAULT: JuryAggregation = 'unanimous';

/** Tamanho mínimo e máximo do painel de modelos de decisão. */
export const JURY_PANEL_MIN = 2;
export const JURY_PANEL_MAX = 5;

// ---------------------------------------------------------------------------
// Contrato do painel
// ---------------------------------------------------------------------------

/** Problema de contrato do painel (posição 0-based quando o problema é de um id). */
export interface JuryPanelIssue {
  index?: number;
  message: string;
}

/**
 * Alias móvel (`~…` ou `…-latest`)? O júri só aceita ids de SNAPSHOT — um
 * alias muda de modelo por baixo e invalida a comparação/calibração. Mesma
 * regra `isAliasModel` do modo de decisões (`src/engine/jev/lint.ts`), repetida
 * aqui para o módulo ficar sem arrastar o lint do `jev` inteiro.
 */
export function isJuryAlias(modelId: string): boolean {
  const id = modelId.trim();
  return id.startsWith('~') || /-latest$/i.test(id);
}

/**
 * Valida o painel: 2 a 5 ids de snapshot, distintos, sem alias móvel.
 * Devolve TODOS os problemas encontrados (o zod dos parsers usa cada um com o
 * caminho do campo; o pré-voo usa a lista para citar tudo de uma vez).
 */
export function juryPanelIssues(panel: unknown): JuryPanelIssue[] {
  if (!Array.isArray(panel)) {
    return [{ message: 'o júri precisa ser uma lista de ids de modelos de decisão.' }];
  }
  const issues: JuryPanelIssue[] = [];
  const ids = panel.map((v) => (typeof v === 'string' ? v.trim() : ''));
  if (ids.length < JURY_PANEL_MIN || ids.length > JURY_PANEL_MAX) {
    issues.push({
      message: `o júri precisa de ${JURY_PANEL_MIN} a ${JURY_PANEL_MAX} modelos de decisão (recebido ${ids.length}).`,
    });
  }
  const vistos = new Map<string, number>();
  ids.forEach((id, i) => {
    if (typeof panel[i] !== 'string' || id.length === 0) {
      issues.push({
        index: i,
        message: `o membro ${i + 1} do júri está vazio — informe o id do modelo de decisão.`,
      });
      return;
    }
    if (isJuryAlias(id)) {
      issues.push({
        index: i,
        message:
          `"${id}" é alias móvel (prefixo "~" ou sufixo "-latest"): use o id de snapshot do modelo de decisão ` +
          '(o júri precisa de ids fixos para a comparação valer).',
      });
    }
    const anterior = vistos.get(id);
    if (anterior !== undefined) {
      issues.push({
        index: i,
        message:
          `"${id}" aparece mais de uma vez no júri (membros ${anterior + 1} e ${i + 1}) — ` +
          'os membros do painel precisam ser distintos.',
      });
    } else {
      vistos.set(id, i);
    }
  });
  return issues;
}

/** Mensagem única do problema de agregação (ou `undefined` se válida/ausente). */
export function juryAggregationIssue(aggregation: unknown): string | undefined {
  if (aggregation === undefined) return undefined;
  if (aggregation === 'unanimous' || aggregation === 'majority') return undefined;
  return `a agregação do júri deve ser "unanimous" ou "majority" (recebido ${JSON.stringify(aggregation)}).`;
}

/**
 * Schema zod do painel — FONTE ÚNICA do contrato (2–5 ids de snapshot
 * distintos), usado pelos schemas dos parsers de arquivo (src/web) e do
 * RunConfig. As mensagens são as mesmas de `juryPanelIssues`, com o caminho do
 * membro quando o problema é de um id (`panel.0`).
 */
export const juryPanelSchema = z
  .array(
    z.string('deve ser texto').min(1, 'não pode ser vazio'),
    'deve ser uma lista de ids de modelos de decisão',
  )
  .superRefine((ids, ctx) => {
    for (const issue of juryPanelIssues(ids)) {
      ctx.addIssue({
        code: 'custom',
        ...(issue.index !== undefined ? { path: [issue.index] } : {}),
        message: issue.message,
      });
    }
  });

/** Schema zod da agregação do júri (`unanimous` default | `majority`). */
export const juryAggregationSchema = z.enum(
  ['unanimous', 'majority'],
  "deve ser 'unanimous' ou 'majority'",
);

/** Plano do júri resolvido (painel + agregação + principal). */
export interface JuryPlan {
  /** `true` = há júri (painel com 2–5 membros válidos). */
  enabled: boolean;
  /** Membros do júri, na ordem configurada (vazio sem júri). */
  members: string[];
  /** Modelo principal: `members[0]` no júri; o modelo único fora dele. */
  primary: string;
  aggregation: JuryAggregation;
}

export type ResolveJuryPlanResult = { ok: true; plan: JuryPlan } | { ok: false; error: string };

/**
 * Resolve painel + agregação + principal. `panel` ausente = juiz único (sem
 * júri; `aggregation` é aceita e ignorada). Painel presente com qualquer
 * problema (contagem, alias, repetido, vazio) recusa com a mensagem PT-BR.
 */
export function resolveJuryPlan(input: {
  panel?: readonly string[];
  aggregation?: unknown;
  decisionModelId?: string;
  defaultModelId: string;
}): ResolveJuryPlanResult {
  const aggregationIssue = juryAggregationIssue(input.aggregation);
  if (aggregationIssue) return { ok: false, error: aggregationIssue };
  const aggregation = (input.aggregation ?? JURY_AGGREGATION_DEFAULT) as JuryAggregation;
  const modeloUnico = (input.decisionModelId ?? '').trim() || input.defaultModelId;
  if (input.panel === undefined) {
    return { ok: true, plan: { enabled: false, members: [], primary: modeloUnico, aggregation } };
  }
  const issues = juryPanelIssues(input.panel);
  if (issues.length > 0) return { ok: false, error: issues.map((i) => i.message).join(' ') };
  const members = input.panel.map((id) => id.trim());
  return {
    ok: true,
    plan: { enabled: true, members, primary: members[0]!, aggregation },
  };
}

// ---------------------------------------------------------------------------
// Limite de perguntas por fornecedor (validado no pré-voo)
// ---------------------------------------------------------------------------

/**
 * Limite de PERGUNTAS por requisição do adaptador/fornecedor. O juiz envia
 * `veredito + critérios` (1 a 7 no `builtin@1`; specs próprias podem ter mais).
 * Valores documentados no ROADMAP §4.5 (catálogo de 2026-12-14): Drex 16,
 * Clef 64, Liquid 128, Google 1.000. `generic` é o fallback CONSERVADOR (16: o
 * menor limite documentado) até existir dado do provedor — é melhor recusar no
 * pré-voo do que gastar e tomar 422 no meio da run.
 */
export interface JudgeQuestionProfile {
  id: string;
  maxQuestions: number;
  source: string;
}

export const JUDGE_QUESTION_PROFILES: Readonly<Record<string, JudgeQuestionProfile>> = Object.freeze({
  liquid: { id: 'liquid', maxQuestions: 128, source: 'Liquid d1.x (128 perguntas por requisição)' },
  clef: { id: 'clef', maxQuestions: 64, source: 'Clef 2 (64 perguntas por requisição)' },
  google: { id: 'google', maxQuestions: 1000, source: 'Google Gemini Decision (1.000 perguntas por requisição)' },
  drex: { id: 'drex', maxQuestions: 16, source: 'Drex Max (16 perguntas por requisição)' },
  azureDecision11: {
    id: 'azure-decision-1.1',
    maxQuestions: 17,
    source: 'Microsoft Decision 1.1 (17 perguntas verificadas em uma chamada)',
  },
  generic: {
    id: 'generic',
    maxQuestions: 16,
    source: 'perfil genérico (conservador: menor limite documentado, 16)',
  },
});

/** Perfil de limite de perguntas do modelo (mesmo padrão de `mediaProfileFor`). */
export function questionProfileFor(modelId?: string): JudgeQuestionProfile {
  const id = (modelId ?? '').trim().toLowerCase();
  if (id === 'azure/microsoft-decision-1.1') return JUDGE_QUESTION_PROFILES.azureDecision11;
  if (/^liquid\//.test(id)) return JUDGE_QUESTION_PROFILES.liquid;
  if (/drex/.test(id)) return JUDGE_QUESTION_PROFILES.drex;
  if (/clef/.test(id)) return JUDGE_QUESTION_PROFILES.clef;
  if (/^(?:google\/)?gemini[\w.-]*decision/.test(id) || /^google\//.test(id)) {
    return JUDGE_QUESTION_PROFILES.google;
  }
  return JUDGE_QUESTION_PROFILES.generic;
}

/** Uma recusa de limite de perguntas (modelo + limite + perguntas necessárias). */
export interface JudgeQuestionLimitIssue {
  modelId: string;
  profileId: string;
  limit: number;
  needed: number;
  message: string;
}

/**
 * Confere `needed` perguntas contra o perfil de CADA modelo. Devolve os
 * problemas (vazio = cabe). `opts.label` entra na mensagem (`júri do juiz de
 * decisão` / `juiz de decisão`).
 */
export function judgeQuestionLimitIssues(
  modelIds: readonly string[],
  needed: number,
  opts: { label?: string } = {},
): JudgeQuestionLimitIssue[] {
  const label = opts.label ?? 'júri do juiz de decisão';
  const out: JudgeQuestionLimitIssue[] = [];
  for (const modelId of [...new Set(modelIds.map((m) => m.trim()).filter(Boolean))]) {
    const perfil = questionProfileFor(modelId);
    if (needed <= perfil.maxQuestions) continue;
    out.push({
      modelId,
      profileId: perfil.id,
      limit: perfil.maxQuestions,
      needed,
      message:
        `${label}: "${modelId}" aceita até ${perfil.maxQuestions} perguntas por requisição ` +
        `(perfil "${perfil.id}" — ${perfil.source}), e o juiz enviaria ${needed}. ` +
        'Reduza `judging.decision.spec.criteria.max`, desligue o checklist (`rubricQuestions: false`) ' +
        'ou tire o modelo do painel.',
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// LGPD — filtro de membros por rota ZDR
// ---------------------------------------------------------------------------

/** Membro removido do júri pela política (sem rota ZDR). */
export interface JuryRouteRemoval {
  modelId: string;
  /** Motivo do núcleo LGPD (`sem_endpoint_zdr`, snapshot vencido, ...). */
  motivo: string;
}

export interface EffectiveJury {
  /** `true` = júri ativo (pelo menos 2 membros liberados). */
  active: boolean;
  /** Membros que VÃO ser chamados (vazio quando o júri cai no caminho único). */
  members: string[];
  /** Todos os membros liberados pela rota, mesmo com < 2 (para o pré-voo). */
  allowed: string[];
  /** Membros removidos pela política (ficam fora do júri). */
  removed: JuryRouteRemoval[];
}

/**
 * Filtra o painel pela rota ZDR: membro sem rota elegível SAI do júri (com o
 * motivo para o aviso/registro). Com menos de 2 liberados, o júri NÃO fica
 * ativo (`active: false`) e vale o caminho atual (juiz único ou `decisionFallback`).
 */
export function effectiveJuryFor(
  panel: readonly string[],
  routing: { routeFor(modelId: string): { ok: true } | { ok: false; motivo: string } } | undefined,
): EffectiveJury {
  if (!routing) return { active: panel.length >= 2, members: [...panel], allowed: [...panel], removed: [] };
  const allowed: string[] = [];
  const removed: JuryRouteRemoval[] = [];
  for (const modelId of panel) {
    const rota = routing.routeFor(modelId);
    if (rota.ok) allowed.push(modelId);
    else removed.push({ modelId, motivo: rota.motivo });
  }
  const active = allowed.length >= 2;
  return { active, members: active ? allowed : [], allowed, removed };
}

/** Aviso determinístico dos membros que saíram do júri pela política LGPD. */
export function juryRemovedNotice(removed: readonly JuryRouteRemoval[], area?: string): string {
  if (removed.length === 0) return '';
  const onde = area ? ` em área sensível LGPD ("${area}")` : ' em área sensível LGPD';
  const lista = removed.map((r) => `${r.modelId} (${r.motivo})`).join(', ');
  return `membro(s) do júri sem rota ZDR${onde}: ${lista} — fica(m) fora do júri`;
}

// ---------------------------------------------------------------------------
// Agregação dos vereditos DECLARADOS
// ---------------------------------------------------------------------------

/**
 * Voto de um membro para a agregação: só o rótulo DECLARADO importa. `failure`
 * presente (falha/recusa/exclusão) = membro não vota. Genérico no rótulo para
 * que o pointwise/listwise (`resolve`/`parcial`/`nao`) e o duelo
 * (`A`/`B`/`tie`) usem o MESMO agregador.
 */
export interface JuryVote<T extends string = string> {
  verdict?: T;
  failure?: string;
}

/** Resultado determinístico da agregação do júri. */
export interface JuryAggregate<T extends string = string> {
  mode: JuryAggregation;
  /** Banda agregada: `auto`, `hitl`, `abstain` ou `failed` (< 2 votos válidos). */
  band: DecisionJudgeBand;
  /** Veredito do consenso/maioria; ausente em `abstain`/`failed`. */
  verdict?: T;
  /** Votos válidos (veredito declarado e sem falha). */
  validVotes: number;
  /** Total de membros efetivos do júri (inclui os que falharam). */
  totalMembers: number;
  /** Contagem por rótulo declarado (na ordem de primeira aparição). */
  counts: Record<string, number>;
  /** Maioria estrita, quando existe (inclusive na banda `hitl` do `unanimous`). */
  majority?: { verdict: T; count: number };
  /** Placar em texto determinístico ("3 de 3: resolve"; "2 de 3: resolve · 1 de 3: parcial"). */
  score: string;
  /** Motivo determinístico do agregado (cita o placar, a regra e a banda). */
  motivo: string;
}

/** J7 — opções da agregação do júri (confiança mínima do membro principal). */
export interface JuryAggregationOptions {
  /**
   * Confiança mínima do membro principal para a banda `auto` (política
   * calibrada). `undefined` = sem exigência (comportamento da J6).
   */
  minMainConfidence?: number;
  /** `confidence` do membro principal na célula; ausente/NaN = abaixo do mínimo. */
  mainConfidence?: number;
}

/**
 * Agrega os vereditos DECLARADOS dos membros do júri.
 *
 * Regras (J6 item 3):
 *   - membro que falha ou recusa não vota; menos de 2 votos válidos → `failed`;
 *   - `unanimous`: todos os votos válidos iguais → `auto`; maioria estrita sem
 *     unanimidade → `hitl`; sem maioria → `abstain`;
 *   - `majority`: maioria estrita → `auto`; sem maioria → `abstain`.
 *
 * O placar usa o total de membros efetivos no denominador (`2 de 3: resolve ·
 * 1 falha`), o mesmo formato do `panelAgreement` do painel LLM. Nunca olha
 * probabilidades nem argmax: o voto é o `verdict` declarado.
 *
 * J7: `opts.minMainConfidence` exige, além do acordo, `mainConfidence` do
 * membro principal ≥ mínimo; abaixo disso a banda `auto` é rebaixada a `hitl`
 * (o veredito do consenso/maioria é mantido para a escalada/fallback).
 */
export function aggregateJury<T extends string = string>(
  votes: readonly JuryVote<T>[],
  mode: JuryAggregation,
  opts: JuryAggregationOptions = {},
): JuryAggregate<T> {
  const total = votes.length;
  const valid = votes.filter(
    (v): v is JuryVote<T> & { verdict: T } => v.failure === undefined && v.verdict !== undefined,
  );
  const validVotes = valid.length;
  const counts: Record<string, number> = {};
  const ordem: string[] = [];
  for (const v of valid) {
    if (!Object.hasOwn(counts, v.verdict)) {
      counts[v.verdict] = 0;
      ordem.push(v.verdict);
    }
    counts[v.verdict] += 1;
  }
  const falhas = total - validVotes;
  const partes = ordem.map((label) => `${counts[label]} de ${total}: ${label}`);
  const score =
    ordem.length === 0
      ? total === 0
        ? '0 de 0: sem votos'
        : `0 de ${total}: sem votos válidos (${falhas} ${falhas === 1 ? 'falha' : 'falhas'})`
      : `${partes.join(' · ')}${falhas > 0 ? ` · ${falhas} ${falhas === 1 ? 'falha' : 'falhas'}` : ''}`;

  // Maioria ESTRITA entre os votos válidos (count > valid/2). Só uma pode existir.
  let estrita: { label: string; count: number } | undefined;
  for (const label of ordem) {
    const count = counts[label]!;
    if (count * 2 > validVotes && (!estrita || count > estrita.count)) estrita = { label, count };
  }

  let band: DecisionJudgeBand;
  let verdict: T | undefined;
  let majority: { verdict: T; count: number } | undefined;
  let detalhe: string;
  if (validVotes < 2) {
    band = 'failed';
    detalhe = `votos válidos ${validVotes} (< 2) — sem veredito do júri`;
  } else if (mode === 'unanimous') {
    if (estrita && estrita.count === validVotes) {
      band = 'auto';
      verdict = estrita.label as T;
      majority = { verdict, count: estrita.count };
      detalhe = 'unanimidade';
    } else if (estrita) {
      band = 'hitl';
      verdict = estrita.label as T;
      majority = { verdict, count: estrita.count };
      detalhe = 'maioria estrita sem unanimidade';
    } else {
      band = 'abstain';
      detalhe = 'sem maioria';
    }
  } else {
    if (estrita) {
      band = 'auto';
      verdict = estrita.label as T;
      majority = { verdict, count: estrita.count };
      detalhe = 'maioria estrita';
    } else {
      band = 'abstain';
      detalhe = 'sem maioria';
    }
  }

  // J7 — confiança mínima do membro principal: só vale para a banda `auto`.
  if (band === 'auto' && opts.minMainConfidence !== undefined) {
    const minimo = opts.minMainConfidence;
    const mc = opts.mainConfidence;
    if (mc === undefined || !Number.isFinite(mc) || mc + 1e-12 < minimo) {
      band = 'hitl';
      const textoConf = mc === undefined || !Number.isFinite(mc) ? 'ausente' : String(mc);
      detalhe = `${detalhe} · confiança do principal ${textoConf} < mínimo ${minimo} — auto barrado (hitl)`;
    }
  }

  return {
    mode,
    band,
    ...(verdict !== undefined ? { verdict } : {}),
    validVotes,
    totalMembers: total,
    counts: { ...counts },
    ...(majority ? { majority } : {}),
    score,
    motivo: `Júri (${mode}): ${score} · ${detalhe} · banda ${band}`,
  };
}
