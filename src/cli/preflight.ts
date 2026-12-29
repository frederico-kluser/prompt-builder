// Pré-voo das runs de chat (`compare` | `vary` | `train`) — UM avaliador para a
// execução real E para o `--dry-run` (IMPL-029, R-12:REC-4).
//
// O furo medido: o dry-run devolvia ANTES do pré-voo, e as recusas reais
// (modelo fora do catálogo, teto de preço, saldo, faixa duvidosa sem --yes)
// só apareciam na execução. O dry-run aprovava com exit 0 o que a run recusava
// — um falso gate de segurança orçamentária para o agente que confia nele.
//
// A paridade aqui é POR CONSTRUÇÃO: as duas rotas percorrem a MESMA sequência
// de checagens. Na real, a primeira recusa é lançada (e nada depois dela roda —
// nem a rede); no dry-run, todas são coletadas em `wouldRefuse`, na mesma
// ordem, e a primeira vira o `error.code`/exit do envelope. Logo o código de
// recusa do dry-run é, sempre, o da execução real com a mesma config e o mesmo
// ambiente.
//
// A ÚNICA diferença é a key (critério de aceite da REC-4): sem key o dry-run
// não recusa — lista em `requires` o que a execução exigiria (a key e o saldo
// que só ela deixa ver), com o `code` que a real devolveria. Para isso a
// checagem da key é a ÚLTIMA: toda recusa de config sai igual com ou sem key.
// Leituras de rede do pré-voo são só as sem efeito e gratuitas: catálogo
// público (`GET /models`) e, com key, `GET /key` (validade + saldo).

import { estimateInputFromConfig, estimateRunCost, toPerMTok, type CostEstimate } from '../estimate.js';
import { plannedHoldoutStages } from '../engine/costConfirmation.js';
import type { RepeatsNoiseInput } from '../engine/repeats.js';
import { isKnownPrice } from '../engine/pricing.js';
import { ignoredReasoningLevels } from '../modelCaps.js';
import { plannedTrainingStages, selectionMinibatchSize, trainingPromotionPower } from '../engine/trainingPolicy.js';
import { decisionJudgePlan, type DecisionJudgePlan } from '../decisionJudge.js';
import {
  effectiveJuryFor,
  judgeQuestionLimitIssues,
  juryPanelIssues,
  juryRemovedNotice,
} from '../engine/judgeJury.js';
import { sensitiveRoutingFor } from '../engine/sensitiveRouting.js';
import { JudgePolicyResolutionError } from '../engine/judgeSpec/index.js';
import { getLgpdData } from '../lgpd.js';
import type { KeyInfo } from '../openrouter.js';
import type { OpenRouterModel, RunConfig } from '../types.js';
import { CliError, EXIT, fmtUsd, isCliError, kindForExit, type ErrorKind } from './output.js';
import { keyMissingError, type LoadedCatalog } from './context.js';
import type { DailySnapshot } from './spendLedger.js';

/** Como o orçamento chegou na linha de comando. */
export type BudgetChoice =
  /** `--budget <usd>` */
  | { kind: 'usd'; usd: number }
  /** `--budget none`: sem teto, assumido explicitamente. */
  | { kind: 'none' }
  /** Sem flag num terminal interativo: roda sem teto (com aviso). */
  | { kind: 'unset' }
  /** Sem flag fora de TTY: a execução recusa (`usage.budget_required`). */
  | { kind: 'missing' };

export function budgetUsdOf(b: BudgetChoice): number | undefined {
  return b.kind === 'usd' ? b.usd : undefined;
}

/** Uma recusa: exatamente o `error` do envelope que a execução real emitiria. */
export interface Refusal {
  code: string;
  kind: ErrorKind;
  exit: number;
  message: string;
  hint: string | null;
  details: unknown;
}

/** Pré-condição que o dry-run NÃO conseguiu confirmar (só com a key). */
export interface Requirement {
  /** O `error.code` com que a execução real recusaria se ela faltar. */
  code: string;
  what: 'key' | 'credit';
  message: string;
  hint: string | null;
  details: unknown;
}

export interface PreflightChecks {
  catalog: { source: LoadedCatalog['catalogSource']; scope: LoadedCatalog['catalogScope']; models: number } | null;
  /** `unchecked` = o `GET /key` falhou por rede (a key pode estar boa). */
  key: 'ok' | 'missing' | 'invalid' | 'unchecked';
  /** Saldo da key (null = sem limite; ausente = não consultado). */
  creditRemainingUsd?: number | null;
  /** Lock da MESMA config (IMPL-031): `skipped` = `--allow-concurrent`. Ausente = sem guarda. */
  lock?: 'free' | 'held' | 'skipped';
  /** Teto diário da máquina, somando processos (IMPL-031). Ausente = sem guarda. */
  daily?: {
    capUsd: number | null;
    source: DailySnapshot['capSource'];
    spentUsd: number;
    pendingUsd: number;
    remainingUsd: number | null;
    resetsAt: string;
  };
}

export interface PreflightReport {
  estimate: CostEstimate;
  /** Recusas, NA ORDEM da execução real: `[0]` é o que ela lançaria. */
  wouldRefuse: Refusal[];
  requires: Requirement[];
  warnings: string[];
  checks: PreflightChecks;
  /** Catálogo carregado (a execução real segue com ele). */
  catalog: LoadedCatalog | null;
}

export interface PreflightInput {
  /** Config já com `budgetUsd` quando há teto. */
  config: RunConfig;
  /** E4 — ruído da F3 (perfil/histórico/piloto) para `sampling.repeats: 'auto'`. */
  repeatsNoise?: RepeatsNoiseInput;
  budget: BudgetChoice;
  apiKey: string | null;
  yes: boolean;
  force: boolean;
  /** Fora de TTY (agente/CI): a faixa duvidosa recusa em vez de só avisar. */
  agentContext: boolean;
}

/**
 * Estado da MÁQUINA que também recusa (IMPL-031, anti-gasto-N×). Só leitura:
 * o dry-run consulta sem efeito; a execução real toma o lock depois do pré-voo
 * (e a tomada atômica recusa com o MESMO `run.locked` se alguém chegar antes).
 */
export interface PreflightGuard {
  /** Recusa `run.locked` se outro processo VIVO roda a mesma config; `null` = livre. `undefined` = não checado. */
  lockRefusal?(): CliError | null;
  /** Teto diário e gasto de hoje (todos os processos). */
  daily(): DailySnapshot;
}

/** I/O do pré-voo — injetado para os testes rodarem sem rede. */
export interface PreflightDeps {
  /** Perfil sem validação remota gratuita. A presença da chave não comprova autorização. */
  localCredentials?: { missing?: CliError };
  loadCatalog(apiKey: string | null): Promise<LoadedCatalog>;
  /** Lança CliError `auth.key_invalid` quando o OpenRouter recusa a key. */
  checkKey(apiKey: string): Promise<KeyInfo>;
  info(msg: string): void;
  warn(msg: string): void;
  /** Ausente = sem lock/teto diário (chamadores antigos e testes de unidade). */
  guard?: PreflightGuard;
}

export type PreflightMode = 'real' | 'dry-run';

export function toRefusal(err: CliError): Refusal {
  return {
    code: err.errorCode,
    kind: kindForExit(err.code),
    exit: err.code,
    message: err.message,
    hint: err.hint ?? null,
    details: err.details ?? null,
  };
}

/** O CliError que a execução real lança para esta recusa (mesmo code/exit/hint). */
export function refusalToError(r: Refusal): CliError {
  return new CliError(r.message, r.exit, r.details ?? undefined, { code: r.code, hint: r.hint ?? undefined });
}

// --- modelos que a run chama -------------------------------------------------

/**
 * Variantes DINÂMICAS de roteamento do OpenRouter: valem para qualquer modelo
 * e não aparecem no catálogo (`:free`/`:extended` aparecem como ids próprios).
 * `x:nitro` é conhecido se `x` é — mas segue SEM preço exato no catálogo.
 */
const ROUTING_SUFFIXES = new Set(['nitro', 'floor', 'online', 'exacto']);

export function isKnownModel(id: string, byId: ReadonlySet<string>): boolean {
  if (byId.has(id)) return true;
  const i = id.lastIndexOf(':');
  return i > 0 && ROUTING_SUFFIXES.has(id.slice(i + 1)) && byId.has(id.slice(0, i));
}

/**
 * Ids que a run vai CHAMAR, na ordem do pipeline. Só entra o que é chamado de
 * fato (datagen só quando há cenário a gerar; gabarito só com julgamento por
 * referência; reescritor só fora do compare) — um id configurado mas nunca
 * usado não pode virar recusa.
 */
export function modelIdsCalledBy(config: RunConfig): string[] {
  const inp = estimateInputFromConfig(config);
  const ids = [
    ...inp.contestantModelIds,
    ...inp.judgeModelIds,
    ...(inp.datagenModelId ? [inp.datagenModelId] : []),
    ...(inp.referenceJudging && !inp.turing && inp.referenceModelId ? [inp.referenceModelId] : []),
    ...(config.mode !== 'compare' && inp.optimizerModelId ? [inp.optimizerModelId] : []),
  ];
  return [...new Set(ids.filter(Boolean))];
}

/**
 * Preço variável/desconhecido no catálogo (ex.: `openrouter/auto` = "-1", que o
 * parser já normaliza para `null` — IMPL-018): sem estimativa exata possível.
 */
function hasVariablePrice(m: OpenRouterModel): boolean {
  return !isKnownPrice(m.pricing.prompt) || !isKnownPrice(m.pricing.completion);
}

// --- J6: júri do juiz de decisão -------------------------------------------

interface DecisionJudgePreflight {
  warnings: string[];
  refusals: CliError[];
  /**
   * Painel EFETIVO para a estimativa: ausente = default do config; `[]` = juiz
   * de decisão indisponível (fallback ao painel LLM, zero chamadas de decisão).
   */
  decisionPanel?: readonly string[];
}

/**
 * Pré-voo do JÚRI (J6), no mesmo passo dos demais checks de config (antes de
 * qualquer rede/gasto):
 *   1. contrato do painel (defensivo — o schema já recusa alias/repetido/fora
 *      de 2–5; o `runPreflight` direto também ganha a recusa);
 *   2. LGPD: em área sensível, membro sem rota ZDR SAI do júri com AVISO; com
 *      menos de 2 membros liberados, o júri é cancelado e vale o caminho atual
 *      (juiz único; ou `decisionFallback` se o principal também estiver sem ZDR);
 *   3. limite de perguntas por fornecedor contra `veredito + critérios`:
 *      recusa citando o modelo e o limite do perfil (`config.judge_question_limit`);
 *   4. devolve o painel EFETIVO para a estimativa multiplicar as chamadas pelo
 *      tamanho do júri que de fato vai rodar.
 */
function decisionJudgePreflight(config: RunConfig): DecisionJudgePreflight {
  const warnings: string[] = [];
  const refusals: CliError[] = [];
  const cfg = config.decisionJudge;
  if ((config.judgeEngine ?? 'decision') !== 'decision') {
    // J7 — motor `llm` não usa o juiz de decisão: a política não é aplicada.
    if (cfg?.policy !== undefined && cfg.policy !== 'default') {
      warnings.push(
        'judging.decision.policy é ignorada com judging.engine: "llm" (o painel LLM puro não usa bandas do modelo de decisão).',
      );
    }
    return { warnings, refusals };
  }
  if (!cfg) return { warnings, refusals };

  // 1. Contrato do painel (o schema dos parsers já recusa; aqui é backstop).
  if (cfg.panel !== undefined) {
    const issues = juryPanelIssues(cfg.panel);
    if (issues.length > 0) {
      refusals.push(
        new CliError(
          `Júri do juiz de decisão inválido: ${issues.map((i) => i.message).join(' ')}`,
          EXIT.CONFIG,
          { panel: cfg.panel, issues },
          {
            // O schema dos parsers já recusa o painel inválido como config
            // inválida; aqui é o backstop do `runPreflight` direto (mesmo code).
            code: 'config.invalid',
            hint:
              'Informe 2 a 5 ids de SNAPSHOT distintos (sem `~`/`-latest`) em `judging.decision.panel` ' +
              'ou `--judge-panel id1,id2`; o primeiro id é o modelo principal.',
          },
        ),
      );
      return { warnings, refusals };
    }
  } else if (cfg.aggregation !== undefined) {
    warnings.push(
      'judging.decision.aggregation é ignorada sem judging.decision.panel (não há júri configurado).',
    );
  }

  // 2. Plano (spec efetiva + pior caso de perguntas por célula).
  const pinned = config.customStages?.length ?? 0;
  const seed = config.scenarioSeed?.length ?? 0;
  const hasGenerated = pinned === 0 && seed < (config.stages ?? 0);
  let plan: DecisionJudgePlan;
  try {
    plan = decisionJudgePlan(cfg, {
      stages: config.customStages ?? config.scenarioSeed ?? [],
      hasGenerated,
    });
  } catch (err) {
    // J7 — política de bandas: erro estruturado (modelo/spec/agregação
    // diferente, `calibrated` sem linha, política inválida) → exit 3 com o
    // código e a dica da própria política (o comando `judge bench fit` a rodar).
    if (err instanceof JudgePolicyResolutionError) {
      refusals.push(
        new CliError(err.message, EXIT.CONFIG, err.details, {
          code: err.code,
          ...(err.hint ? { hint: err.hint } : {}),
        }),
      );
      return { warnings, refusals };
    }
    refusals.push(
      new CliError(
        `Juiz de decisão inválido: ${err instanceof Error ? err.message : String(err)}`,
        EXIT.CONFIG,
        undefined,
        {
          code: 'config.invalid',
          hint: 'Confira `judging.decision` (spec/modelo/painel) com `prompt-builder config validate <arq>`.',
        },
      ),
    );
    return { warnings, refusals };
  }
  // J7 — avisos do plano (ex.: `autoBand`/`hitlBand` explícitos venceram a
  // política calibrada — cenário 7). O plano é o mesmo do `--dry-run`.
  for (const w of plan.warnings) warnings.push(w);
  if (
    cfg.panel &&
    typeof cfg.decisionModelId === 'string' &&
    cfg.decisionModelId.trim() &&
    cfg.decisionModelId.trim() !== plan.primary
  ) {
    warnings.push(
      `judging.decision.model ("${cfg.decisionModelId.trim()}") é ignorado com judging.decision.panel: ` +
        `o modelo principal é o primeiro do painel ("${plan.primary}").`,
    );
  }

  // 3. LGPD: membro sem rota ZDR sai do júri; < 2 liberados = caminho atual.
  let effectivePanel: readonly string[] | undefined;
  let effectiveModels: string[];
  if (plan.panel) {
    let routing: ReturnType<typeof sensitiveRoutingFor>;
    try {
      routing = sensitiveRoutingFor(config, getLgpdData());
    } catch {
      routing = undefined;
    }
    const eff = effectiveJuryFor(plan.panel, routing);
    if (eff.removed.length > 0) {
      const aviso = juryRemovedNotice(eff.removed, routing?.area);
      if (eff.active) {
        warnings.push(`${aviso}. Júri efetivo: ${eff.members.length} membros (${eff.members.join(', ')}).`);
        effectiveModels = eff.members;
        effectivePanel = eff.members;
      } else {
        const primarioLiberado = effectiveJuryFor([plan.primary], routing).allowed.length > 0;
        warnings.push(
          `${aviso}. Com menos de 2 membros liberados, o júri é cancelado e vale o caminho atual ` +
            (primarioLiberado
              ? `(juiz único "${plan.primary}").`
              : `— o modelo principal "${plan.primary}" também não tem rota ZDR; a run cai no painel LLM (decisionFallback).`),
        );
        if (primarioLiberado) {
          effectiveModels = [plan.primary];
          effectivePanel = [plan.primary];
        } else {
          effectiveModels = [];
          effectivePanel = [];
        }
      }
    } else {
      effectiveModels = eff.members;
      effectivePanel = eff.members;
    }
  } else {
    effectiveModels = [plan.primary];
  }

  // 4. Limite de perguntas por fornecedor: recusa citando modelo/limite.
  const limitIssues = judgeQuestionLimitIssues(effectiveModels, plan.neededQuestions, {
    label: plan.panel ? 'júri do juiz de decisão' : 'juiz de decisão',
    azure: config.azure,
  });
  if (limitIssues.length > 0) {
    refusals.push(
      new CliError(
        limitIssues.map((i) => i.message).join(' '),
        EXIT.CONFIG,
        {
          issues: limitIssues,
          specId: plan.specId,
          verdictQuestions: plan.verdictQuestions,
          criteriaUsed: plan.criteriaUsed,
          neededQuestions: plan.neededQuestions,
        },
        {
          code: 'config.judge_question_limit',
          hint: cfg.turing
            ? 'Reduza o número de perguntas no contrato --turing. Todas seguem na mesma chamada.'
            : 'Cada requisição envia `veredito + critérios`: reduza `judging.decision.spec.criteria.max`, ' +
              'desligue o checklist (`rubricQuestions: false`) ou troque o(s) membro(s) do painel.',
        },
      ),
    );
  }

  return {
    warnings,
    refusals,
    ...(effectivePanel !== undefined ? { decisionPanel: effectivePanel } : {}),
  };
}

// --- a sequência ------------------------------------------------------------

/**
 * Roda o pré-voo. `real`: lança a PRIMEIRA recusa (nada depois roda). `dry-run`:
 * coleta todas em `wouldRefuse` e segue, sem gastar nada. A ordem abaixo É o
 * contrato de paridade — mude-a só aqui.
 */
export async function runPreflight(
  input: PreflightInput,
  deps: PreflightDeps,
  mode: PreflightMode,
): Promise<PreflightReport> {
  const { config, budget, apiKey } = input;
  const budgetUsd = budgetUsdOf(budget);
  const wouldRefuse: Refusal[] = [];
  const requires: Requirement[] = [];
  const warnings: string[] = [];
  const checks: PreflightChecks = { catalog: null, key: apiKey ? 'ok' : 'missing' };

  const refuse = (err: CliError): void => {
    if (mode === 'real') throw err;
    wouldRefuse.push(toRefusal(err));
  };
  const warn = (msg: string): void => {
    warnings.push(msg);
    deps.warn(msg);
  };

  // 0. Lock da MESMA config (IMPL-031): outro processo vivo já roda este
  //    experimento — a repetição gastaria em dobro. Primeiro de tudo: é grátis
  //    (só disco) e é o que um agente em laço de retentativa precisa ouvir.
  if (deps.guard) {
    if (deps.guard.lockRefusal) {
      const travado = deps.guard.lockRefusal();
      checks.lock = travado ? 'held' : 'free';
      if (travado) refuse(travado);
    } else {
      checks.lock = 'skipped';
    }
  }

  // 1. Orçamento explícito fora de TTY. Na execução real sai antes de qualquer
  //    rede (nada foi gasto, nem uma leitura).
  if (budget.kind === 'missing') refuse(budgetRequiredError());

  // 1b. Poder do gate de promoção (web-live#5): o gate da melhor de K é exato
  //     — com poucos cenários de SELEÇÃO o treino não consegue promover nada
  //     (ou só sem nenhum empate). Aviso, não recusa: a config é válida, mas
  //     ninguém deve pagar a sessão achando que ela pode evoluir o prompt.
  if (config.mode === 'training') {
    const poder = trainingPromotionPower({
      stages: plannedTrainingStages(config),
      holdoutRatio: config.holdoutRatio,
      techniques: config.techniqueIds?.length,
    });
    if (poder.message) warn(`poder do gate: ${poder.message}`);
  }

  // 1c. J6 — júri do juiz de decisão: contrato do painel, LGPD (aviso; membro
  //     sem rota ZDR sai do júri) e limite de perguntas por fornecedor. Roda
  //     antes da estimativa: o painel EFETIVO multiplica as chamadas de decisão.
  const djPreflight = decisionJudgePreflight(config);
  for (const w of djPreflight.warnings) warn(w);
  for (const r of djPreflight.refusals) refuse(r);

  // 2. Catálogo (público sem key). Sem ele não há o que conferir nem estimar.
  let catalog: LoadedCatalog | null = null;
  try {
    catalog = await deps.loadCatalog(apiKey);
    checks.catalog = { source: catalog.catalogSource, scope: catalog.catalogScope, models: catalog.models.length };
  } catch (err) {
    if (!isCliError(err)) throw err;
    refuse(err);
  }
  const models = catalog?.models ?? [];
  const estInput = estimateInputFromConfig(config, {
    ...(djPreflight.decisionPanel !== undefined ? { decisionPanel: djPreflight.decisionPanel } : {}),
    ...(input.repeatsNoise !== undefined ? { repeatsNoise: input.repeatsNoise } : {}),
  });
  if (catalog?.catalogSource === 'azure') {
    // Iteração inicial com todos os casos, demais só com a seleção.
    // Na validação final, apenas candidato e controle rodam o holdout.
    const holdout = plannedHoldoutStages(config);
    estInput.plannedStages -= holdout;
    estInput.holdoutStages = holdout;
    if (holdout > 0) {
      estInput.initialHoldoutContestants = Math.max(1, estInput.contestantModelIds.length - 1);
      estInput.reevalStages = selectionMinibatchSize(estInput.plannedStages);
      deps.info(`Treino com até ${estInput.plannedStages} cenários de seleção e ${holdout} reservados. A estimativa inclui a rodada inicial completa e a possível validação final.`);
    }
    warn('Azure usa preços estimados de catálogo e o tamanho dos prompts conhecidos. O topo da faixa inclui todo o limite de saída, inclusive raciocínio. Novas tentativas e mudanças de prompt podem elevar o custo.');
  }
  const est = estimateRunCost(estInput, models);
  // Estimativa do ORÇAMENTO: igual à reportada, salvo preço variável com teto
  // de preço nos dois lados — aí vai pelo pior caso (IMPL-018, passo 4).
  let estOrcamento = est;

  if (catalog) {
    const byId = new Set(models.map((m) => m.id));
    const chamados = modelIdsCalledBy(config);

    // 3. Id que não existe: a run gastaria em datagen/juiz e o competidor
    //    tomaria 400 — vira veredito degradado, não resultado.
    const desconhecidos = chamados.filter((id) => !isKnownModel(id, byId));
    if (desconhecidos.length) refuse(unknownModelError(desconhecidos, catalog));

    // cli#2: nível de raciocínio pedido a modelo SEM raciocínio — o gateway
    // não envia nada; avisa em vez de o esforço sumir em silêncio.
    for (const i of ignoredReasoningLevels(config as Parameters<typeof ignoredReasoningLevels>[0], models)) {
      warn(`"${i.modelId}" não aceita raciocínio: o nível "${i.level}" (${i.role}) será ignorado — nada vai no fio.`);
    }

    // 4. Sem preço exato. Duas naturezas:
    //    (a) sem entrada no catálogo (variante de roteamento `:nitro`…): com
    //        teto, orçamento sobre custo desconhecido não é orçamento → recusa.
    //    (b) preço VARIÁVEL no catálogo (IMPL-018: roteadores, "-1"): fica fora
    //        da estimativa REPORTADA (nunca negativo nem "grátis"); com teto, a
    //        conta do orçamento vai pelo PIOR CASO dos endpoints elegíveis — só
    //        limitável com teto de preço nos DOIS lados. Sem ele: recusa.
    const variaveis = [
      ...new Set([
        ...est.unknownPriceModelIds,
        ...chamados.filter((id) => {
          const m = models.find((x) => x.id === id);
          return m ? hasVariablePrice(m) : false;
        }),
      ]),
    ].filter((id) => !desconhecidos.includes(id));
    const semPreco = est.unpricedModelIds.filter((id) => !desconhecidos.includes(id) && !variaveis.includes(id));
    if (semPreco.length) {
      if (budgetUsd !== undefined) refuse(unpricedModelsError(semPreco));
      else warn(`modelos sem preço exato no catálogo (custo contado como zero): ${semPreco.join(', ')}`);
    }
    if (variaveis.length) {
      const msg = `preço variável no catálogo: ${variaveis.join(', ')}`;
      if (budgetUsd !== undefined) {
        const teto = config.maxPricePerMTok;
        if (teto?.prompt === undefined || teto?.completion === undefined) {
          refuse(variablePriceError(variaveis));
        } else {
          estOrcamento = estimateRunCost(estInput, models, { unknownPrice: 'worst-case' });
          warn(
            `${msg} — o orçamento é conferido pelo pior caso limitado pelo teto ` +
              `(${fmtUsd(estOrcamento.low)} – ${fmtUsd(estOrcamento.high)}).`,
          );
        }
      } else {
        warn(`${msg} — fora da estimativa; o custo real será maior.`);
      }
    }

    deps.info(
      `Custo estimado: ${fmtUsd(est.low)} – ${fmtUsd(est.high)}` +
        (est.unknownPriceModelIds.length > 0 ? ' + variável ' : ' ') +
        `(${est.assumptions.stages} cenários × ${est.assumptions.contestants} participantes` +
        (est.assumptions.iterations > 1 ? ` × até ${est.assumptions.iterations} iterações` : '') +
        ')',
    );

    // 5. Teto por requisição: apertado demais vira 404 "No allowed providers"
    //    em runtime — que NÃO é sinal de controle e viraria veredito 'parcial'.
    const cap = config.maxPricePerMTok;
    if (cap) {
      const usados = new Set<string>([
        ...(config.mode === 'compare'
          ? (config.competitorConfigs?.map((c) => c.modelId) ?? config.competitorModelIds ?? [])
          : [config.contestantModelId]),
        ...config.judgeModelIds,
        config.datagenModelId,
      ]);
      for (const id of usados) {
        const m = models.find((x) => x.id === id);
        if (!m) continue;
        // Preço desconhecido (roteador): o teto vai no pedido, mas não dá para
        // conferir aqui — avisa em vez de comparar com um -1 (que sempre "cabia").
        if (
          (cap.prompt !== undefined && !isKnownPrice(m.pricing.prompt)) ||
          (cap.completion !== undefined && !isKnownPrice(m.pricing.completion))
        ) {
          warn(`"${id}" tem preço variável: o teto por requisição não pode ser conferido antes da run.`);
        }
        const erro = priceCapError(id, m, cap);
        if (erro) refuse(erro);
      }
    }

    // 6. Orçamento × faixa estimada (a do ORÇAMENTO: pior caso p/ preço variável).
    if (budgetUsd !== undefined && estOrcamento.high > budgetUsd) {
      const abaixoDoPiso = estOrcamento.low > budgetUsd;
      if (abaixoDoPiso && !input.force) {
        refuse(budgetBelowEstimateError(budgetUsd, estOrcamento, input.agentContext === true && !input.yes));
      } else if (!input.yes && input.agentContext) {
        // cli#17: com --force abaixo do piso, fora de um terminal ainda falta o
        // --yes — a mensagem diz ABAIXO do piso (não "dentro da faixa").
        refuse(confirmationRequiredError(budgetUsd, estOrcamento, abaixoDoPiso));
      } else {
        warn(
          `orçamento ${fmtUsd(budgetUsd)} pode não cobrir o teto (${fmtUsd(estOrcamento.high)}) — ` +
            'a run pode parar cedo (parcial por orçamento, exit 7).',
        );
      }
    }
  }

  // 6b. Teto DIÁRIO da máquina (IMPL-031): soma o gasto de hoje (UTC) de todos
  //     os processos. Esgotado recusa sempre; abaixo do piso estimado recusa
  //     salvo --force (a porta dura segue armada durante a run).
  if (deps.guard) {
    const dia = deps.guard.daily();
    checks.daily = {
      capUsd: dia.capUsd,
      source: dia.capSource,
      spentUsd: dia.spentUsd,
      pendingUsd: dia.pendingUsd,
      remainingUsd: dia.remainingUsd,
      resetsAt: dia.resetsAt,
    };
    const resta = dia.remainingUsd;
    if (resta !== null) {
      if (resta <= 0) refuse(dailyCapError(dia, catalog ? est : null));
      else if (catalog && est.low > resta && !input.force) refuse(dailyCapError(dia, est));
      else if (catalog && est.high > resta) {
        warn(`teto diário da máquina: restam ${fmtUsd(resta)} hoje (UTC) — a run pode parar cedo.`);
      } else if (budgetUsd === undefined || budgetUsd > resta) {
        warn(`teto real desta run: ${fmtUsd(resta)} (o que resta do teto diário da máquina hoje).`);
      }
    }
  }

  // 7. Key — por ÚLTIMO, para toda recusa de config sair igual com e sem key.
  if (deps.localCredentials) {
    const missing = deps.localCredentials.missing;
    checks.key = missing ? 'missing' : 'unchecked';
    if (missing) {
      if (mode === 'real') throw missing;
      requires.push({ code: missing.errorCode, what: 'key', message: missing.message, hint: missing.hint ?? null, details: null });
    }
  } else if (!apiKey) {
    if (mode === 'real') throw keyMissingError();
    requires.push(keyRequirement());
    if (catalog && est.low > 0) {
      requires.push({
        code: 'credit.insufficient',
        what: 'credit',
        message: `Saldo não verificado (sem key): a execução exige pelo menos ${fmtUsd(est.low)} disponíveis na key.`,
        hint: 'Com a key configurada, o mesmo --dry-run consulta o saldo (GET /key, sem custo).',
        details: { minUsd: est.low, estimateHighUsd: est.high },
      });
    }
  } else {
    let info: KeyInfo | null = null;
    try {
      info = await deps.checkKey(apiKey);
    } catch (err) {
      if (!isCliError(err)) throw err;
      checks.key = err.code === EXIT.NETWORK ? 'unchecked' : 'invalid';
      refuse(err);
    }

    // 8. Saldo (só com a estimativa, que depende do catálogo).
    if (info) {
      const saldo = info.limitRemainingUsd;
      checks.creditRemainingUsd = saldo ?? null;
      if (catalog && typeof saldo === 'number') {
        if (saldo < est.low) {
          refuse(
            new CliError(
              `A key tem ${fmtUsd(saldo)} disponíveis e a run custa pelo menos ${fmtUsd(est.low)}. ` +
                'Adicione créditos ou reduza --stages/--iterations.',
              EXIT.NO_CREDIT,
              { remainingUsd: saldo, estimateLowUsd: est.low, estimateHighUsd: est.high },
              { code: 'credit.insufficient' },
            ),
          );
        } else if (saldo < est.high) {
          warn(`saldo da key (${fmtUsd(saldo)}) pode não cobrir o teto estimado.`);
        }
        if (budgetUsd !== undefined && budgetUsd > saldo) {
          warn(`orçamento ${fmtUsd(budgetUsd)} maior que o saldo da key — teto real: ${fmtUsd(saldo)}.`);
        }
      }
    }
  }

  return { estimate: est, wouldRefuse, requires, warnings, checks, catalog };
}

// --- as recusas (mensagem/código/dica num lugar só) --------------------------

/** Teto diário da máquina (IMPL-031) — esgotado, ou sem espaço para o piso estimado. */
export function dailyCapError(dia: DailySnapshot, est: CostEstimate | null): CliError {
  const cap = dia.capUsd ?? 0;
  const resta = dia.remainingUsd ?? 0;
  const esgotado = resta <= 0;
  return new CliError(
    esgotado
      ? `Teto diário da máquina esgotado: ${fmtUsd(dia.spentUsd + dia.pendingUsd)} de ${fmtUsd(cap)} hoje (UTC), ` +
          `somando todos os processos. Nada foi gasto; o teto zera em ${dia.resetsAt}.`
      : `Restam ${fmtUsd(resta)} do teto diário da máquina (${fmtUsd(cap)}) e a run custa pelo menos ` +
          `${fmtUsd(est?.low ?? 0)}. Nada foi gasto.`,
    EXIT.BUDGET,
    {
      day: dia.day,
      capUsd: dia.capUsd,
      capSource: dia.capSource,
      spentTodayUsd: dia.spentUsd,
      pendingUsd: dia.pendingUsd,
      remainingUsd: dia.remainingUsd,
      resetsAt: dia.resetsAt,
      estimateLowUsd: est?.low ?? null,
    },
    {
      code: 'control.daily_cap_reached',
      hint:
        'O teto diário vale para TODOS os processos desta máquina (defesa contra gasto N×). Espere o reset ' +
        '(00:00 UTC) ou, por decisão humana, `prompt-builder limits set --daily <usd>`' +
        (esgotado ? '' : '; `--force` roda mesmo assim até o teto') +
        '. `prompt-builder limits show` mostra quem gastou.',
    },
  );
}

/** A key como pré-condição (`requires`) — o mesmo erro que a execução lançaria. */
export function keyRequirement(): Requirement {
  const k = keyMissingError();
  return { code: k.errorCode, what: 'key', message: k.message, hint: k.hint ?? null, details: k.details ?? null };
}

export function budgetRequiredError(): CliError {
  return new CliError(
    'Faltou definir orçamento. Escolha explicitamente:\n' +
      '  --budget 5      teto de US$ 5 para esta execução\n' +
      '  --budget none   sem teto (assumindo o custo)\n' +
      '(a exigência vale fora de um terminal interativo — nada foi gasto)',
    EXIT.USAGE,
    undefined,
    {
      code: 'usage.budget_required',
      hint:
        'Repita o comando com `--budget <usd>` (teto) ou `--budget none`; `--dry-run` estima o custo ' +
        'sem gastar (a estimativa sai em details.estimate).',
    },
  );
}

function unknownModelError(ids: string[], catalog: LoadedCatalog): CliError {
  const velho = catalog.catalogSource === 'stale';
  return new CliError(
    `Modelo(s) fora do catálogo do OpenRouter: ${ids.join(', ')}. ` +
      'A run chamaria um id inexistente (HTTP 400) depois de já ter gasto em datagen/gabaritos.',
    EXIT.CONFIG,
    {
      unknownModelIds: ids,
      catalogSource: catalog.catalogSource,
      catalogModels: catalog.models.length,
    },
    {
      code: 'config.unknown_model',
      hint:
        `Confira os ids com \`prompt-builder models list --search ${ids[0].split('/').pop()?.split(':')[0] ?? ''} --json\`` +
        (velho
          ? '; o catálogo veio de um cache VENCIDO (offline) — `--refresh-models` força recarregar.'
          : ' (ou `--refresh-models` se o modelo acabou de sair).'),
    },
  );
}

function unpricedModelsError(ids: string[]): CliError {
  return new CliError(
    `Não dá para respeitar um orçamento com modelos sem preço exato no catálogo ` +
      `(custo contado como zero): ${ids.join(', ')}.`,
    EXIT.CONFIG,
    { unpricedModelIds: ids },
    {
      code: 'config.unpriced_models',
      hint:
        'Use o id base do modelo (sem variante de roteamento como `:nitro`/`:online`; ' +
        '`prompt-builder models list --search <nome> --json`) ou rode com `--budget none`.',
    },
  );
}

/** Preço variável com orçamento e SEM teto de preço nos dois lados (IMPL-018). */
function variablePriceError(ids: string[]): CliError {
  return new CliError(
    `Não dá para garantir um orçamento com preço variável no catálogo: ${ids.join(', ')}. ` +
      'Passe --max-price-in e --max-price-out (USD por MILHÃO — limitam o pior caso) ou escolha ' +
      'modelos com preço fixo (`models list --max-prompt-price N` já os exclui).',
    EXIT.CONFIG,
    { unpricedModelIds: ids, variablePrice: true },
    {
      // Mesma família de `unpricedModelsError` (sem preço exato => sem orçamento
      // garantido); o `variablePrice` dos details e a dica dizem a saída: teto.
      code: 'config.unpriced_models',
      hint: 'Repita com `--max-price-in <usd/M> --max-price-out <usd/M>`, troque o modelo ou rode com `--budget none`.',
    },
  );
}

function priceCapError(
  id: string,
  m: OpenRouterModel,
  cap: { prompt?: number; completion?: number },
): CliError | null {
  const { prompt, completion } = m.pricing;
  if (cap.prompt !== undefined && isKnownPrice(prompt) && toPerMTok(prompt) > cap.prompt) {
    return new CliError(
      `--max-price-in ${cap.prompt} está abaixo do preço de "${id}" ` +
        `(${toPerMTok(prompt).toFixed(2)} por 1M). Lembre: a flag é USD por MILHÃO de tokens.`,
      EXIT.CONFIG,
      { modelId: id, capPerMTok: cap.prompt, pricePerMTok: toPerMTok(prompt) },
      { code: 'config.price_cap_below_model', hint: 'Suba --max-price-in ou troque o modelo.' },
    );
  }
  if (cap.completion !== undefined && isKnownPrice(completion) && toPerMTok(completion) > cap.completion) {
    return new CliError(
      `--max-price-out ${cap.completion} está abaixo do preço de "${id}" ` +
        `(${toPerMTok(completion).toFixed(2)} por 1M). A flag é USD por MILHÃO de tokens.`,
      EXIT.CONFIG,
      { modelId: id, capPerMTok: cap.completion, pricePerMTok: toPerMTok(completion) },
      { code: 'config.price_cap_below_model', hint: 'Suba --max-price-out ou troque o modelo.' },
    );
  }
  return null;
}

function budgetBelowEstimateError(budgetUsd: number, est: CostEstimate, agentContext = false): CliError {
  // cli#17: fora de um terminal o --force sozinho não basta (a confirmação
  // também é exigida) — a dica já nomeia as DUAS flags, sem um 2º tropeço.
  const forcar = agentContext ? '--force --yes' : '--force';
  return new CliError(
    `Orçamento ${fmtUsd(budgetUsd)} abaixo do piso estimado ${fmtUsd(est.low)}.\n` +
      'Reduza --stages, desligue as finais (--no-duels), use menos juízes, ' +
      `ou passe ${forcar} para rodar mesmo assim (as portas de orçamento seguem armadas).`,
    EXIT.USAGE,
    { budgetUsd, estimateLowUsd: est.low, estimateHighUsd: est.high, requiredFlags: forcar.split(' ') },
    {
      code: 'usage.budget_below_estimate',
      hint: `Suba --budget, reduza --stages/--no-duels/juízes, ou passe ${forcar} para rodar mesmo assim.`,
    },
  );
}

function confirmationRequiredError(budgetUsd: number, est: CostEstimate, belowFloor = false): CliError {
  const faixa = `${fmtUsd(est.low)} – ${fmtUsd(est.high)}`;
  return new CliError(
    belowFloor
      ? `Orçamento ${fmtUsd(budgetUsd)} está ABAIXO do piso estimado ${fmtUsd(est.low)} (faixa ${faixa}): ` +
          '--force aceito, mas fora de um terminal a run também exige --yes.'
      : `Orçamento ${fmtUsd(budgetUsd)} está dentro da faixa estimada (${faixa}), ` +
          'então a run pode parar no meio. Confirme com --yes.',
    EXIT.USAGE,
    { budgetUsd, estimateLowUsd: est.low, estimateHighUsd: est.high, belowFloor },
    {
      code: 'usage.confirmation_required',
      hint: belowFloor
        ? 'Repita o mesmo comando com `--force --yes` (ou suba --budget).'
        : 'Repita o mesmo comando com `--yes` (ou suba --budget acima do teto estimado).',
    },
  );
}
