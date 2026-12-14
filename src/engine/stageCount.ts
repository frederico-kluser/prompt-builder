// Nº de cenários de uma run — FONTE ÚNICA do teto por origem e da coerência de
// `config.stages` (D2, ROADMAP.md §7).
//
// Regra (D2):
//   • SINTÉTICO (datagen / seed gerada) para em 50 — como antes. O teto
//     sintético NÃO sobe com `sampling.maxScenarios`.
//   • ANCORADO (`expected` ou `reference` — ou `agentTask.verify[]`, oráculo)
//     vai até `sampling.maxScenarios` (51..5000), com teto absoluto de 5000.
//     Sem o campo, LISTA INLINE segue em 50; a BIBLIOTECA (`from:'library'`)
//     segue rodando a seleção inteira — como hoje — até o teto absoluto.
//   • Acima de 50 cenários, TODO cenário precisa de âncora: faltou em algum →
//     `config.scenarios_not_anchored` com os ids.
//   • Com lista pinada (`customStages` / `opts.pinnedStages`) ou seed que cobre
//     o alvo, `config.stages` é o tamanho da lista — sem corte de 50 e sem o
//     aviso enganoso "usando 50". O aviso de faixa (1–50) fica só para o caso
//     sintético, que ainda faz clamp de defesa em profundidade.
//
// Puro (sem Node, sem CLI, sem disco): é importado pelo Node (schemas,
// orquestrador, trainer, CLI), pela SPA (shim implícito via caminho relativo em
// `web/src/engine/`) e pelos testes. Nada aqui importa outro módulo do motor
// para não criar ciclo.

export const STAGE_COUNT_MIN = 1;
/** Teto SINTÉTICO (datagen / seed gerada). Também é o teto de lista inline sem
 * `sampling.maxScenarios`. NÃO sobe com `sampling.maxScenarios`. */
export const STAGE_COUNT_MAX = 50;
/** Teto absoluto do ancorado (listas inline e seleção da biblioteca). */
export const SCENARIO_COUNT_ABSOLUTE_MAX = 5000;
/** Faixa válida de `sampling.maxScenarios` (51..5000). */
export const MAX_SCENARIOS_MIN = 51;
export const MAX_SCENARIOS_MAX = SCENARIO_COUNT_ABSOLUTE_MAX;
/** Faixa válida de `scenarios.sample.size`. */
export const SCENARIO_SAMPLE_SIZE_MIN = 1;
export const SCENARIO_SAMPLE_SIZE_MAX = SCENARIO_COUNT_ABSOLUTE_MAX;
/**
 * Teto da ABA (SPA client-side) — W1. Acima disto o formulário recomenda o
 * terminal e o motor do navegador recusa antes de qualquer chamada.
 *
 * LIMITE MEDIDO (registrado em `test/web-w1.test.ts`): a 200 cenários × 7
 * competidores o record tem ~1,9 MB (JSON.stringify ~4,5 ms; parse ~2,9 ms),
 * `heatRows` fica abaixo de 1 ms e o heatmap transposto virtualizado pinta
 * ~190 células em ~9 ms (constante em n). Acima de 200 o record passa de 2 MB
 * e entra o sidecar de respostas (`run-responses@1`, D3: corte `> 200` etapas);
 * a 400 × 7 são ~3,9 MB e ~2.800 chamadas — território do terminal. O teto
 * sintético (`STAGE_COUNT_MAX = 50`) NÃO muda: o formulário continua recusando
 * datagen acima de 50.
 */
export const SPA_STAGE_COUNT_MAX = 200;

/** Códigos estáveis das recusas de contagem/âncora (exit 3 no CLI; 400 na API). */
export type StageCountIssueCode =
  | 'config.scenarios_not_anchored'
  | 'config.synthetic_stage_cap'
  | 'config.scenarios_cap';

/** Forma mínima de um cenário para as checagens de âncora/ids. */
export interface StageAnchorLike {
  id?: unknown;
  expected?: unknown;
  reference?: unknown;
  agentTask?: { verify?: unknown } | null;
}

/** O cenário tem âncora? `expected` (ground-truth), `reference` (gabarito
 * textual, inclusive referência humana) ou oráculo executável de agente
 * (`agentTask.verify[]`, que decide sem juiz LLM). */
export function stageHasAnchor(s: StageAnchorLike | null | undefined): boolean {
  if (!s || typeof s !== 'object') return false;
  if (s.expected !== undefined) return true;
  if (typeof s.reference === 'string' && s.reference.trim().length > 0) return true;
  const verify = s.agentTask && typeof s.agentTask === 'object' ? s.agentTask.verify : undefined;
  return Array.isArray(verify) && verify.length > 0;
}

/** Ids dos cenários SEM âncora (`id` quando há; senão `#n`, 1-based). */
export function missingAnchorIds(stages: readonly (StageAnchorLike | null | undefined)[]): string[] {
  const out: string[] = [];
  stages.forEach((s, i) => {
    if (stageHasAnchor(s)) return;
    const id = s && typeof s === 'object' && typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `#${i + 1}`;
    out.push(id);
  });
  return out;
}

function idList(ids: readonly string[], max = 20): string {
  const mostrados = ids.slice(0, max).join(', ');
  return ids.length > max ? `${mostrados} (+${ids.length - max})` : mostrados;
}

/** `maxScenarios` efetivo de `sampling` (só a faixa documentada 51..5000). */
export function configuredMaxScenarios(sampling: unknown): number | undefined {
  if (!sampling || typeof sampling !== 'object' || Array.isArray(sampling)) return undefined;
  const raw = (sampling as { maxScenarios?: unknown }).maxScenarios;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const n = Math.round(raw);
  return n >= MAX_SCENARIOS_MIN && n <= MAX_SCENARIOS_MAX ? n : undefined;
}

/**
 * `sampling.maxScenarios` foi informado (mesmo que inválido)? Quando o valor
 * está fora da faixa 51..5000, o ZOD é quem recusa (mensagem do campo) — as
 * checagens de teto daqui pulam o confronto para não citar "sem o campo"
 * quando o campo existe com valor errado.
 */
export function maxScenariosProvided(sampling: unknown): boolean {
  if (!sampling || typeof sampling !== 'object' || Array.isArray(sampling)) return false;
  const raw = (sampling as { maxScenarios?: unknown }).maxScenarios;
  return raw !== undefined && raw !== null;
}

/** Uma recusa concreta de contagem/âncora (consumida por schemas e parsers). */
export interface StageCountIssue {
  code: StageCountIssueCode;
  message: string;
  /** Caminho canônico (arena-config ou RunConfig) para o `details`/UI. */
  path: string;
  /** Quantidade efetiva de cenários que disparou a recusa. */
  count?: number;
  /** Teto aplicável (50, `sampling.maxScenarios` ou 5000). */
  max?: number;
  /** Ids dos cenários sem âncora, quando for o caso. */
  ids?: string[];
  /** Sugestão de correção (CLI/MCP). */
  hint?: string;
}

function syntheticCapIssue(count: number, seedCount = 0): StageCountIssue {
  const gerados = Math.max(1, count - seedCount);
  return {
    code: 'config.synthetic_stage_cap',
    path: 'stages',
    count,
    max: STAGE_COUNT_MAX,
    message:
      `Teto sintético de ${STAGE_COUNT_MAX} cenários: ${count} cenário(s) ` +
      `(${gerados} gerado(s) pelo datagen${seedCount > 0 ? ` a partir de ${seedCount} seed(s)` : ''}) excedem o teto. ` +
      `O teto sintético NÃO sobe com sampling.maxScenarios; para mais de ${STAGE_COUNT_MAX}, ` +
      `use cenários ancorados (reference/expected) com sampling.maxScenarios (51..${MAX_SCENARIOS_MAX}) ` +
      `ou a biblioteca (scenarios.from: 'library').`,
    hint:
      `Reduza para até ${STAGE_COUNT_MAX} cenários sintéticos, ou use uma lista ancorada/biblioteca ` +
      `(acima de ${STAGE_COUNT_MAX} exige sampling.maxScenarios).`,
  };
}

function absoluteCapIssue(count: number): StageCountIssue {
  return {
    code: 'config.scenarios_cap',
    path: 'sampling.maxScenarios',
    count,
    max: SCENARIO_COUNT_ABSOLUTE_MAX,
    message:
      `Teto absoluto de ${SCENARIO_COUNT_ABSOLUTE_MAX} cenários excedido (${count}). ` +
      `Reduza a seleção (ex.: scenarios.sample.size ou scenarios.ids); o teto absoluto vale mesmo com sampling.maxScenarios.`,
    hint: `Use no máximo ${SCENARIO_COUNT_ABSOLUTE_MAX} cenários por run (ex.: scenarios.sample.size ≤ ${SCENARIO_COUNT_ABSOLUTE_MAX}).`,
  };
}

function anchorIssue(
  missing: readonly string[],
  count: number,
  path: string,
): StageCountIssue {
  return {
    code: 'config.scenarios_not_anchored',
    path,
    count,
    ids: [...missing],
    message:
      `Cenários acima de ${STAGE_COUNT_MAX} precisam de âncora (expected ou reference): ` +
      `${missing.length} sem âncora em ${count} — ${idList(missing)}. ` +
      `Preencha o gabarito/rótulo de todos ou reduza para ${STAGE_COUNT_MAX}.`,
    hint:
      'Acima de 50 cenários, todos precisam de `expected` ou `reference` (ou `agentTask.verify[]` no modo agente). ' +
      '`prompt-builder library review --profile <id>` mostra os itens sem gabarito.',
  };
}

function inlineCapIssue(count: number, maxScenarios: number | undefined): StageCountIssue {
  if (maxScenarios === undefined) {
    return {
      code: 'config.scenarios_cap',
      path: 'sampling.maxScenarios',
      count,
      max: STAGE_COUNT_MAX,
      message:
        `Lista inline com ${count} cenários excede o teto de ${STAGE_COUNT_MAX} sem sampling.maxScenarios. ` +
        `Informe sampling.maxScenarios: ${Math.max(MAX_SCENARIOS_MIN, count)} (51..${MAX_SCENARIOS_MAX}) para liberar a lista ancorada acima de ${STAGE_COUNT_MAX}.`,
      hint: `Adicione \`sampling\`: { maxScenarios: ${Math.max(MAX_SCENARIOS_MIN, count)} } (ou use \`--max-scenarios ${Math.max(MAX_SCENARIOS_MIN, count)}\`).`,
    };
  }
  return {
    code: 'config.scenarios_cap',
    path: 'sampling.maxScenarios',
    count,
    max: maxScenarios,
    message:
      `Lista com ${count} cenários excede sampling.maxScenarios (${maxScenarios}). ` +
      `Reduza a lista, amostre a biblioteca (scenarios.sample) ou aumente sampling.maxScenarios (até ${MAX_SCENARIOS_MAX}).`,
    hint: `Ajuste sampling.maxScenarios ≥ ${count} (máximo ${MAX_SCENARIOS_MAX}) ou reduza a lista.`,
  };
}

/**
 * Recusas de `scenarios.sample` frente ao teto: `size` acima do teto absoluto
 * ou de `sampling.maxScenarios` (quando o campo está presente).
 */
export function scenarioSampleIssues(
  sample: { size?: unknown } | null | undefined,
  maxScenarios: number | undefined,
): StageCountIssue[] {
  if (!sample || typeof sample !== 'object') return [];
  const raw = sample.size;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return [];
  const size = Math.round(raw);
  if (size > SCENARIO_COUNT_ABSOLUTE_MAX) return [absoluteCapIssue(size)];
  if (maxScenarios !== undefined && size > maxScenarios) {
    return [
      {
        code: 'config.scenarios_cap',
        path: 'scenarios.sample.size',
        count: size,
        max: maxScenarios,
        message:
          `scenarios.sample.size (${size}) excede sampling.maxScenarios (${maxScenarios}). ` +
          `Ajuste sample.size para ≤ ${maxScenarios} ou aumente sampling.maxScenarios (até ${MAX_SCENARIOS_MAX}).`,
        hint: `Use sample.size ≤ ${maxScenarios} ou sampling.maxScenarios ≥ ${size}.`,
      },
    ];
  }
  return [];
}

export interface RunStageCountInput {
  stages?: number;
  customStages?: readonly (StageAnchorLike | null | undefined)[];
  scenarioSeed?: readonly (StageAnchorLike | null | undefined)[];
  sampling?: unknown;
  scenarioSample?: { size?: unknown } | null;
}

/**
 * Recusas de contagem/âncora para um RunConfig (cru ou já parseado).
 *
 * Precedência de origem (a mesma do orquestrador): `customStages` pinado >
 * `scenarioSeed` que cobre `stages` > sintético (datagen).
 */
export function stageCountIssues(cfg: RunStageCountInput | null | undefined): StageCountIssue[] {
  if (!cfg || typeof cfg !== 'object') return [];
  const maxScenarios = configuredMaxScenarios(cfg.sampling);
  // Valor inválido de maxScenarios fica para o zod (não acusa "sem o campo").
  const capCheckable = !maxScenariosProvided(cfg.sampling) || maxScenarios !== undefined;
  const issues: StageCountIssue[] = [];
  // `scenarios.sample` (RunConfig cru): size contra teto/absoluto.
  issues.push(...scenarioSampleIssues(cfg.scenarioSample, maxScenarios));

  const pinned = Array.isArray(cfg.customStages) ? cfg.customStages : [];
  if (pinned.length > 0) {
    const count = pinned.length;
    if (count > SCENARIO_COUNT_ABSOLUTE_MAX) return [...issues, absoluteCapIssue(count)];
    if (count > STAGE_COUNT_MAX) {
      const missing = missingAnchorIds(pinned);
      if (missing.length > 0) return [...issues, anchorIssue(missing, count, 'customStages')];
    }
    if (capCheckable && count > (maxScenarios ?? STAGE_COUNT_MAX)) {
      return [...issues, inlineCapIssue(count, maxScenarios)];
    }
    return issues;
  }

  const seed = Array.isArray(cfg.scenarioSeed) ? cfg.scenarioSeed : [];
  const requested =
    typeof cfg.stages === 'number' && Number.isFinite(cfg.stages) ? Math.round(cfg.stages) : undefined;

  if (seed.length > 0 && requested !== undefined && seed.length >= requested) {
    const count = seed.length;
    if (count > SCENARIO_COUNT_ABSOLUTE_MAX) return [...issues, absoluteCapIssue(count)];
    if (count > STAGE_COUNT_MAX) {
      const missing = missingAnchorIds(seed);
      if (missing.length > 0) return [...issues, anchorIssue(missing, count, 'scenarioSeed')];
    }
    if (capCheckable && count > (maxScenarios ?? STAGE_COUNT_MAX)) {
      return [...issues, inlineCapIssue(count, maxScenarios)];
    }
    return issues;
  }

  // Sintético (datagen; seed parcial ou ausente). O teto de 50 NÃO sobe.
  if (requested !== undefined && requested > STAGE_COUNT_MAX) {
    return [...issues, syntheticCapIssue(requested, seed.length)];
  }
  return issues;
}

/** Forma mínima do arena-config@1 para as checagens de contagem. */
export interface ArenaStageCountInput {
  mode?: string;
  stages?: number;
  scenarios?:
    | readonly (StageAnchorLike | null | undefined)[]
    | {
        from?: string;
        ids?: readonly string[];
        sample?: { size?: unknown; stratifyBy?: unknown; seed?: unknown } | null;
      }
    | null;
  sampling?: unknown;
}

export interface ArenaScenarioPlan {
  kind: 'synthetic' | 'inline' | 'library';
  /** Cenários que a config pede (inline: max(stages, lista); sintético: stages;
   * biblioteca: max(stages, sample.size, sampling.maxScenarios)). */
  count: number;
  /** Itens da lista inline (0 quando não há lista). */
  listCount: number;
  /** Tamanho pedido em `scenarios.sample`, se houver. */
  sampleSize?: number;
  /** `sampling.maxScenarios` efetivo, se válido. */
  maxScenarios?: number;
}

/**
 * O que a config do arquivo declara em número de cenários — fonte única para o
 * teto/aconselhamento do Node e para o limite/recomendação da aba (W1).
 */
export function arenaScenarioPlan(
  file: ArenaStageCountInput | null | undefined,
  opts: { defaultStages?: number; trainingDefaultStages?: number } = {},
): ArenaScenarioPlan {
  const defaultStages =
    file?.mode === 'training' ? (opts.trainingDefaultStages ?? 10) : (opts.defaultStages ?? 5);
  const requestedRaw = file?.stages;
  const requested =
    typeof requestedRaw === 'number' && Number.isFinite(requestedRaw) && requestedRaw >= 1
      ? Math.round(requestedRaw)
      : defaultStages;
  const maxScenarios = configuredMaxScenarios(file?.sampling);
  const scenarios = file?.scenarios;

  if (Array.isArray(scenarios)) {
    const listCount = scenarios.length;
    if (listCount > 0 && listCount >= requested) {
      return { kind: 'inline', count: listCount, listCount, ...(maxScenarios !== undefined ? { maxScenarios } : {}) };
    }
    return { kind: 'synthetic', count: requested, listCount, ...(maxScenarios !== undefined ? { maxScenarios } : {}) };
  }
  const bib = !Array.isArray(scenarios) && scenarios && typeof scenarios === 'object'
    ? (scenarios as { from?: string; sample?: { size?: unknown } | null })
    : undefined;
  if (bib && bib.from === 'library') {
    const rawSize = bib.sample && typeof bib.sample === 'object' ? bib.sample.size : undefined;
    const sampleSize = typeof rawSize === 'number' && Number.isFinite(rawSize) ? Math.round(rawSize) : undefined;
    const count = Math.max(requested, sampleSize ?? 0, maxScenarios ?? 0);
    return {
      kind: 'library',
      count,
      listCount: 0,
      ...(sampleSize !== undefined ? { sampleSize } : {}),
      ...(maxScenarios !== undefined ? { maxScenarios } : {}),
    };
  }
  return { kind: 'synthetic', count: requested, listCount: 0, ...(maxScenarios !== undefined ? { maxScenarios } : {}) };
}

/**
 * Recusas de contagem/âncora para o dialeto arena-config@1 (lista inline e
 * `scenarios.sample`; a seleção da biblioteca é checada depois de resolvida,
 * em `resolveArenaLibrary`, porque só lá se conhece o conjunto).
 */
export function arenaStageCountIssues(
  file: ArenaStageCountInput | null | undefined,
  opts: { defaultStages?: number; trainingDefaultStages?: number } = {},
): StageCountIssue[] {
  const plan = arenaScenarioPlan(file, opts);
  const capCheckable = !maxScenariosProvided(file?.sampling) || plan.maxScenarios !== undefined;
  if (plan.kind === 'library') {
    const scenarios = file?.scenarios as { sample?: { size?: unknown } | null } | null | undefined;
    const issues = capCheckable ? scenarioSampleIssues(scenarios?.sample, plan.maxScenarios) : [];
    if (plan.sampleSize !== undefined && plan.sampleSize > SCENARIO_COUNT_ABSOLUTE_MAX && issues.length === 0) {
      issues.push(absoluteCapIssue(plan.sampleSize));
    }
    return issues;
  }
  if (plan.kind === 'synthetic') {
    if (plan.count > STAGE_COUNT_MAX) return [syntheticCapIssue(plan.count, plan.listCount)];
    return [];
  }
  // inline ancorado
  const list = file?.scenarios as readonly (StageAnchorLike | null | undefined)[];
  if (plan.count > SCENARIO_COUNT_ABSOLUTE_MAX) return [absoluteCapIssue(plan.count)];
  if (plan.count > STAGE_COUNT_MAX) {
    const missing = missingAnchorIds(list);
    if (missing.length > 0) return [anchorIssue(missing, plan.count, 'scenarios')];
  }
  if (capCheckable && plan.count > (plan.maxScenarios ?? STAGE_COUNT_MAX)) {
    return [inlineCapIssue(plan.count, plan.maxScenarios)];
  }
  return [];
}

/**
 * Recusas de uma seleção JÁ RESOLVIDA da biblioteca (itens com id). A
 * biblioteca não exige `sampling.maxScenarios` para passar de 50 (segue a
 * seleção inteira), mas acima de 50 todo item precisa de âncora e o teto
 * absoluto (5000) e o `sampling.maxScenarios` explícito, se houver, valem.
 */
export function librarySelectionIssues(opts: {
  selected: readonly (StageAnchorLike | null | undefined)[];
  maxScenarios?: number;
}): StageCountIssue[] {
  const count = opts.selected.length;
  if (count > SCENARIO_COUNT_ABSOLUTE_MAX) return [absoluteCapIssue(count)];
  if (count > STAGE_COUNT_MAX) {
    const missing = missingAnchorIds(opts.selected);
    if (missing.length > 0) return [anchorIssue(missing, count, 'scenarios')];
  }
  if (opts.maxScenarios !== undefined && count > opts.maxScenarios) {
    return [
      {
        code: 'config.scenarios_cap',
        path: 'sampling.maxScenarios',
        count,
        max: opts.maxScenarios,
        message:
          `A seleção da biblioteca (${count} cenários) excede sampling.maxScenarios (${opts.maxScenarios}). ` +
          `Use scenarios.sample.size ≤ ${opts.maxScenarios} para amostrar ou aumente sampling.maxScenarios (até ${MAX_SCENARIOS_MAX}).`,
        hint: `Reduza com scenarios.sample.size ou aumente sampling.maxScenarios ≥ ${count}.`,
      },
    ];
  }
  return [];
}

/** Mensagem única (PT-BR) para uma lista de issues de contagem/âncora. */
export function stageCountMessage(issues: readonly StageCountIssue[]): string {
  if (issues.length === 0) return '';
  return issues.slice(0, 3).map((i) => i.message).join(' ');
}

/** Modo do formulário/CLI (`compare` | `variation` | `training`). */
export type SpaTerminalMode = 'compare' | 'variation' | 'training';

function cliVerb(mode: SpaTerminalMode | undefined): 'compare' | 'vary' | 'train' {
  if (mode === 'training') return 'train';
  if (mode === 'variation') return 'vary';
  return 'compare';
}

/** Nome do arquivo que o botão «Exportar JSON» baixa para cada modo. */
export function spaTerminalConfigFile(mode: SpaTerminalMode | undefined): string {
  return `arena-config-${mode === 'training' ? 'training' : mode === 'variation' ? 'variation' : 'compare'}.json`;
}

/**
 * Comando do terminal para rodar um config que passa do limite da aba — FONTE
 * ÚNICA do texto usado na recusa do motor e na recomendação do formulário.
 * Fora de TTY o `--budget` é obrigatório; sem teto informado, o comando mostra
 * `<usd>` para o usuário substituir (nunca inventa um valor).
 */
export function spaTerminalCommand(
  opts: { mode?: SpaTerminalMode; configFile?: string; budgetUsd?: number } = {},
): string {
  const arquivo = opts.configFile ?? spaTerminalConfigFile(opts.mode);
  const budget =
    typeof opts.budgetUsd === 'number' && Number.isFinite(opts.budgetUsd) && opts.budgetUsd > 0
      ? String(opts.budgetUsd)
      : '<usd>';
  return `prompt-builder ${cliVerb(opts.mode)} --config ${arquivo} --budget ${budget}`;
}

/**
 * Recusa/recomendação de um config que passa do teto da ABA (W1): a aba roda
 * até `SPA_STAGE_COUNT_MAX`; acima disso o caminho é o terminal, com o config
 * exportado e o `--budget`. Usada pelo motor do navegador (defesa antes de
 * qualquer chamada) e pelo formulário (recomendação visível).
 */
export function spaStageLimitMessage(
  count: number,
  opts: { mode?: SpaTerminalMode; configFile?: string; budgetUsd?: number } = {},
): string {
  const comando = spaTerminalCommand(opts);
  return (
    `A aba (navegador) executa até ${SPA_STAGE_COUNT_MAX} cenários; este config pede ${count}. ` +
    `Exporte o config (Exportar JSON) e rode pelo terminal: \`${comando}\` ` +
    `(fora de TTY o --budget é obrigatório; ex.: --budget 5).`
  );
}

// ----------------------------------------------------------------------------
// Coerência de `config.stages` (orquestradores, trainer e schema)
// ----------------------------------------------------------------------------

export interface StageCountCoherence {
  /** `config.stages` coerente com o que a run vai EXECUTAR. */
  stages: number;
  /** Origem que ditou a contagem. */
  origin: 'pinned' | 'inline' | 'synthetic';
  /** Aviso honesto (só quando houve corte de defesa: sintético fora da faixa
   * 1–50, ou lista acima do teto absoluto). Ausente = nada a avisar. */
  warning?: string;
}

export interface StageCountCoherenceInput extends RunStageCountInput {
  stages?: number;
}

/**
 * Resolve o `stages` coerente da run:
 *   • lista pinada (`opts.pinnedStages` — fatia de treino/holdout — ou
 *     `config.customStages`): tamanho da lista (até o teto absoluto);
 *   • `scenarioSeed` cobrindo o alvo (`seed.length >= stages`): tamanho do seed;
 *   • sintético: inteiro 1–50 (clamp de defesa, com aviso quando mudou).
 *
 * ⚠️ `opts.pinnedStages` vence `config.customStages`: no treino, a iteração ≥1
 * e o holdout passam a fatia pinada (ex.: 280/120) enquanto o config da sessão
 * ainda carrega a lista inteira (400).
 */
export function resolveStageCount(
  cfg: StageCountCoherenceInput | null | undefined,
  opts: { pinnedStages?: readonly unknown[] } = {},
): StageCountCoherence {
  const pinnedOpt = Array.isArray(opts.pinnedStages) ? opts.pinnedStages.length : 0;
  const pinnedCfg = cfg && Array.isArray(cfg.customStages) ? cfg.customStages.length : 0;
  const pinned = pinnedOpt > 0 ? pinnedOpt : pinnedCfg;
  if (pinned > 0) {
    if (pinned > SCENARIO_COUNT_ABSOLUTE_MAX) {
      return {
        stages: SCENARIO_COUNT_ABSOLUTE_MAX,
        origin: 'pinned',
        warning: `lista pinada com ${pinned} cenários excede o teto absoluto de ${SCENARIO_COUNT_ABSOLUTE_MAX}: usando ${SCENARIO_COUNT_ABSOLUTE_MAX}`,
      };
    }
    return { stages: pinned, origin: 'pinned' };
  }
  const seedLen = cfg && Array.isArray(cfg.scenarioSeed) ? cfg.scenarioSeed.length : 0;
  const raw = cfg && typeof cfg.stages === 'number' && Number.isFinite(cfg.stages) ? cfg.stages : undefined;
  if (seedLen > 0 && raw !== undefined && seedLen >= raw) {
    if (seedLen > SCENARIO_COUNT_ABSOLUTE_MAX) {
      return {
        stages: SCENARIO_COUNT_ABSOLUTE_MAX,
        origin: 'inline',
        warning: `seed inline com ${seedLen} cenários excede o teto absoluto de ${SCENARIO_COUNT_ABSOLUTE_MAX}: usando ${SCENARIO_COUNT_ABSOLUTE_MAX}`,
      };
    }
    return { stages: seedLen, origin: 'inline' };
  }
  const n = normalizeStageCount(raw);
  return n === raw
    ? { stages: n, origin: 'synthetic' }
    : {
        stages: n,
        origin: 'synthetic',
        warning: `stages ${String(raw)} fora da faixa (inteiro ${STAGE_COUNT_MIN}–${STAGE_COUNT_MAX}): usando ${n}`,
      };
}

/**
 * `true` quando a config tem uma origem ANCORADA que cobre o alvo (lista
 * pinada ou seed que cobre `stages`) — usada para não emitir o aviso sintético
 * "fora da faixa 1–50" em lista ancorada longa.
 */
export function hasAnchoredOrigin(
  cfg: StageCountCoherenceInput | null | undefined,
  opts: { pinnedStages?: readonly unknown[] } = {},
): boolean {
  const pinnedOpt = Array.isArray(opts.pinnedStages) ? opts.pinnedStages.length : 0;
  const pinnedCfg = cfg && Array.isArray(cfg.customStages) ? cfg.customStages.length : 0;
  if (pinnedOpt > 0 || pinnedCfg > 0) return true;
  const seedLen = cfg && Array.isArray(cfg.scenarioSeed) ? cfg.scenarioSeed.length : 0;
  const raw = cfg && typeof cfg.stages === 'number' && Number.isFinite(cfg.stages) ? cfg.stages : undefined;
  return seedLen > 0 && raw !== undefined && seedLen >= raw;
}

/** Inteiro em [1, 50] (teto SINTÉTICO); não-número/NaN => 1. */
export function normalizeStageCount(stages: unknown): number {
  if (typeof stages !== 'number' || Number.isNaN(stages)) return STAGE_COUNT_MIN;
  return Math.max(STAGE_COUNT_MIN, Math.min(STAGE_COUNT_MAX, Math.round(stages)));
}

/**
 * A config com `stages` coerente (mesma referência quando já estava).
 *
 * Com lista pinada (`opts.pinnedStages` ou `customStages`) ou seed que cobre o
 * alvo, `stages` passa a ser o tamanho da lista — SEM corte em 50 (D2). Sem
 * lista, continua aplicando a faixa sintética 1–50 (defesa em profundidade).
 * `stages` ausente e sem lista fica ausente.
 */
export function withStageCountInRange<T extends StageCountCoherenceInput>(
  cfg: T,
  opts: { pinnedStages?: readonly unknown[] } = {},
): T {
  const pinnedOpt = Array.isArray(opts.pinnedStages) ? opts.pinnedStages.length : 0;
  const pinnedCfg = Array.isArray(cfg.customStages) ? cfg.customStages.length : 0;
  const hasSeed = Array.isArray(cfg.scenarioSeed) && cfg.scenarioSeed.length > 0;
  if (cfg.stages === undefined && pinnedOpt === 0 && pinnedCfg === 0 && !hasSeed) return cfg;
  if (cfg.stages === undefined && hasSeed && pinnedOpt === 0 && pinnedCfg === 0) {
    // Só seed, sem stages: não inventa contagem (o schema exige `stages`).
    return cfg;
  }
  const coerente = resolveStageCount(cfg, opts);
  return coerente.stages === cfg.stages ? cfg : { ...cfg, stages: coerente.stages };
}
