// Estimativa de custo ANTES de gastar.
//
// Portado do estimador que vivia dentro de um componente React
// (web/src/pages/NewRun.tsx), com quatro correcoes que faltavam la:
//
//   1. O REESCRITOR nao era contado. `generateOneVariant` roda uma vez por
//      tecnica por iteracao, com um prompt inteiro entrando e outro saindo —
//      dinheiro real, invisivel na conta.
//   2. Datagen e em LOTE, nao por etapa. A UI cobrava uma chamada por cenario;
//      `generateStages` faz `batchCountFor(count)` lotes. Erro de ~4x.
//   3. `high` era ficticio (`high = point`). Agora sai dos tetos que o codigo
//      realmente envia — importados de `engine/callCaps.ts`, a MESMA constante
//      que vai no corpo e na reserva da porta dura (gabarito, juiz pointwise e
//      listwise e duelo re-exportam `ROLE_MAX_TOKENS` de roleLimits.ts, IMPL-016,
//      com sala p/ raciocinio; reescritor e datagen, IMPL-017) e, no
//      competidor, do MESMO teto que a porta dura reserva: resposta
//      (`maxOutputTokens`) + folga de raciocinio do degrau EFETIVO
//      (`competitorMaxTokens`). Numero copiado aqui fazia a porta suave aprovar
//      uma fase que a porta dura cortava no meio (revisoes IMPL-016/017).
//      E pior caso por construcao; prever os reasoning_tokens reais por
//      esforco x familia e o R-08:DEC-5.
//   4. O HOLDOUT do treino nao era contado (uma run extra de N cenarios x 2).
//
// A faixa `low..high` e, desde o IMPL-113 (R-08:REC-8), QUANTIS EMPÍRICOS POR
// PAPEL (p10/p50/p90 da razão real/estimado do ledger) + predição CONFORMAL
// (cobertura alvo 90%). O antigo `LOW_FACTOR = 0.45` (fator fixo publicado)
// ficou para trás: sem amostras a faixa usa o PRIOR documentado abaixo (ponto e
// topo = teto por construção; piso pela previsão de raciocínio por esforço x
// família) e, com amostras, os quantis do papel substituem tudo. Quem consome
// deve olhar `assumptions.range` (fonte por papel: 'empirico' | 'pool' |
// 'prior') e `assumptions`, nao tratar `point` como promessa.
//
// Preco DESCONHECIDO (IMPL-018 / R-07b:REC-7): modelo com preco "-1" no
// catalogo (roteadores — preco variavel) sai SEMPRE listado em
// `unknownPriceModelIds` e nunca vira numero negativo nem "gratis". Duas
// politicas, escolhidas por quem consome:
//   - `exclude` (default; o que se REPORTA ao humano): fica fora da soma, com
//     aviso de que o total real e maior;
//   - `worst-case` (o que as PORTAS de orcamento usam): cada lado desconhecido
//     vira o pior caso dos endpoints elegiveis (`worstCasePricing`: o preco
//     mais alto do catalogo, limitado pelo `maxPricePerMTok` da run quando ha).
//     `/models/{id}/endpoints` de roteador vem vazio, entao sem teto o
//     "elegivel" e o catalogo inteiro. Projetar de menos estoura o orcamento;
//     projetar de mais so corta cedo.
// A reserva da porta dura (`makeCallEstimator`) e sempre `worst-case`.

import { batchCountFor } from './datagen.js';
import { CANARY_MAX_TOKENS, JUDGE_MAX_TOKENS } from './contractGate.js';
import {
  DATAGEN_PROMPT_TOKENS,
  MAX_TOKENS_DATAGEN_BATCH,
  MAX_TOKENS_DUEL,
  MAX_TOKENS_GABARITO,
  MAX_TOKENS_JUDGE_LISTWISE,
  MAX_TOKENS_REF_JUDGE,
  rewriterMaxTokens,
  REWRITER_PROMPT_TOKENS,
} from './engine/callCaps.js';
import {
  priceTokens,
  priceTokensOrWorst,
  worstCasePricing,
  type PriceCapPerMTok,
} from './engine/pricing.js';
import { selectionMinibatchSize, variantsCapFor } from './engine/trainingPolicy.js';
import { DECISION_MODEL_DEFAULT } from './engine/judgeEngine.js';
import {
  planRepeats,
  type RepeatsNoiseInput,
  type RepeatsPlan,
} from './engine/repeats.js';
import { turingState } from './engine/decisionTuring.js';
import { buildCaseInput } from './engine/caseInput.js';
import { competitorModelHint } from './competitor.js';
import { competitorMaxTokens } from './roleLimits.js';
import {
  DECISION_REQUEST_OVERHEAD_TOKENS,
  countTextTokens,
  guessPromptTokens,
  RESERVE_TOKEN_MARGIN,
  modelFamilyOf,
  takeCostSamples,
  type CostCalibrationSample,
} from './openrouter.js';
import { normalizeRunRecord } from './normalize.js';
import { COST_ROLES } from './types.js';
import type {
  CostRole,
  DecisionJudgeCell,
  JudgeEngine,
  JudgeShadowAuditMode,
  OpenRouterModel,
  OpenRouterModelPricing,
  ReasoningLevel,
  RigorPlan,
  RunConfig,
  RunMode,
  TokenPrice,
} from './types.js';

/** USD por token -> USD por milhao. A conversao 1e6 mora SO aqui e em toPerToken. */
export const PER_MTOK = 1_000_000;
export const toPerMTok = (usdPerToken: number): number => usdPerToken * PER_MTOK;
export const toPerToken = (usdPerMTok: number): number => usdPerMTok / PER_MTOK;

// Tetos reais que o pipeline envia: `engine/callCaps.ts` (fonte unica).
/** Contexto de entrada assumido por cenario (pergunta + productContext). */
const DEFAULT_CTX_IN = 500;
/** Entrada do juiz do contrato: instrucoes + invariantes + base + reescrita + diff. */
const CONTRACT_JUDGE_IN = 3600;
/**
 * Tamanho do gabarito como ENTRADA do juiz/duelo. Nao e o teto do papel: o
 * teto (IMPL-016) inclui o raciocinio, que nao volta no texto da referencia.
 */
const REFERENCE_TEXT_TOKENS = 1500;

/**
 * F6 — preço de ENTRADA do modelo de decisão quando ele não está no catálogo
 * de chat recebido por `estimateRunCost`. O `/models` puro do OpenRouter não
 * lista os modelos de decisão (`output_modalities=decisions` vivem noutro
 * catálogo; ver `publicCatalog.ts`), então o default `liquid/d1.3-ultra` cairia
 * sempre em "sem preço" — e o pré-voo recusaria toda run default. O valor é o
 * medido do `liquid/d1.3-ultra` (0,042 US$/Mtok), o MESMO fallback documentado
 * em `engine/jev/estimate.ts`; a saída é cobrada a zero nesses modelos. Se o
 * catálogo recebido TIVER o modelo de decisão, o preço dele manda.
 */
export const DECISION_FALLBACK_PROMPT_PRICE = 0.042e-6;

/**
 * F6 — tokens de ENTRADA das PERGUNTAS do juiz de decisão (JSON do contrato:
 * pergunta `verdict` + critérios `noul` da rubrica). Medido com o tokenizer do
 * gateway: ~349 tokens sem rubrica, ~506 com 2 critérios e ~829 com 6 (o teto
 * de `rubricCriteriaOf`). Usamos o topo para a estimativa ficar do lado seguro.
 */
export const DECISION_JUDGE_QUESTIONS_TOKENS = 850;

/** F6 — tokens de ENTRADA da pergunta `vencedor` das ordens de duelo (~258 medidos). */
export const DECISION_DUEL_QUESTIONS_TOKENS = 300;

export interface EstimateInput {
  mode: RunMode;
  plannedStages: number;
  /**
   * Repeticoes por cenario (so compare, 1..3 — `config.repeats`). Multiplica
   * competidores, juiz e finais; gabarito e datagen continuam 1x por cenario
   * (os clones compartilham a referencia, como no orchestrator).
   */
  repeats?: number;
  /**
   * E4 — `sampling.repeats` (train/vary): inteiro 1..5 ou `'auto'`. Multiplica
   * por m as chamadas de competidor e de juiz/duelo dos cenários SEM rótulo
   * (e a reavaliação/holdout do treino); gabarito e datagen ficam 1x por
   * cenário. Compare usa `repeats` (acima) — os dois nunca valem juntos.
   */
  samplingRepeats?: number | 'auto';
  /** E4 — ruído da F3 para o planejador `'auto'` (ausente = padrão do §1). */
  repeatsNoise?: RepeatsNoiseInput;
  /** E4 — teto da run (USD) para o `'auto'` respeitar o custo. */
  budgetUsd?: number;
  /** 1 fora de training. Em training e um TETO (o laco pode convergir antes). */
  iterations: number;
  /** Um id por contestant (variantes repetem o mesmo modelo). */
  contestantModelIds: string[];
  /**
   * Degrau de raciocinio de cada contestant (alinhado a `contestantModelIds`;
   * ja com a prioridade contestant ?? `reasoning.competitor`). Ausente = padrao
   * do modelo. Dimensiona a folga do teto do competidor (IMPL-016).
   */
  contestantReasoningLevels?: Array<ReasoningLevel | undefined>;
  /** Ausente = nada a gerar (tudo pinado/seed). */
  datagenModelId?: string;
  /** Modelo do gabarito. Ausente = sem julgamento por referencia. */
  referenceModelId?: string;
  judgeModelIds: string[];
  referenceJudging: boolean;
  duels: boolean;
  finalists: number;
  maxOutputTokens: number;
  judgePasses: 1 | 2;
  /** Meta-modelo que reescreve as variantes (variation/training). */
  optimizerModelId?: string;
  /** Quantas variantes o reescritor produz por iteracao. */
  variantsPerIteration?: number;
  /** Cenarios reservados para o holdout (training). */
  holdoutStages?: number;
  /** Participantes na rodada inicial, anterior ao congelamento do holdout.
   * Usado se a seleção já tiver sido descontada de plannedStages. */
  initialHoldoutContestants?: number;
  /**
   * Contrato never-break (IMPL-011): verificar cada variante custa chamadas
   * alem da reescrita — correcao, juiz do diff e canarios, todas lancadas no
   * papel `rewriter` do ledger (`contractGate.ts`). Ausente = sem contrato.
   */
  contract?: {
    /** Camada 2 ligada (ha `neverBreak` e `judgeDiff !== false`). */
    judgeDiff: boolean;
    /** Juiz do diff. Ausente = o reescritor. */
    judgeModelId?: string;
    /** Teto de saida de cada canario ativo (vazio = sem camada 3). */
    canaryMaxTokens: number[];
  };
  /**
   * IMPL-113: degrau efetivo do juiz (`reasoning.judge`) — ancora a previsão de
   * `reasoning_tokens` por esforço x família dos papéis de juízo (pointwise,
   * listwise, duelo e gabarito). Ausente = padrão do modelo.
   */
  judgeReasoningLevel?: ReasoningLevel;
  /** IMPL-113: degrau do datagen (`reasoning.datagen`). */
  datagenReasoningLevel?: ReasoningLevel;
  /** IMPL-113: degrau do reescritor (`reasoning.rewriter`). */
  optimizerReasoningLevel?: ReasoningLevel;
  /**
   * IMPL-013 (training): cenarios do minibatch de RE-AVALIACAO LIMPA por
   * iteracao — candidato + regua respondem e sao julgados de novo, sem finais.
   * Entra em `perIteration` (e na porta de orcamento pre-iteracao) como teto:
   * so roda quando o gate da melhor de K promove, mas pode rodar em toda.
   */
  reevalStages?: number;
  ctxInTokens?: number;
  /** Tamanho do prompt original quando a reescrita tem teto adaptativo. */
  rewriterBaseTokens?: number;
  /** Tamanho da entrada serializada do juiz Turing, sem o texto candidato. */
  turing?: { questions: number; questionTokens: number; envelopeTokens: number };
  /**
   * Modo agente — numero de execucoes de agente planejadas
   * (= contestants x stages x repetitions). >0 liga o papel `agent`.
   */
  agentRuns?: number;
  /** Teto de gasto POR execucao de agente (USD). Vindo de `agent.limits.maxCostUsd`. */
  agentMaxCostUsd?: number;
  /**
   * Cenarios que usam gabarito textual (fase 1.5) e duelo LLM nas finais.
   * Ausente = todos. Etapa de agente com `verify[]` fica de fora: o oraculo
   * decide veredito e finais sem gabarito (IMPL-034).
   */
  referenceStages?: number;
  /**
   * Teto de preco por requisicao (USD por MILHAO; `RunConfig.maxPricePerMTok`).
   * So limita o PIOR CASO de modelo de preco desconhecido (IMPL-018): endpoint
   * acima do teto nao e elegivel. Preco conhecido nao e afetado.
   */
  maxPricePerMTok?: PriceCapPerMTok;
  /**
   * F6 — cenarios planejados com rotulo esperado (`stage.expected`). Neles o
   * veredito e deterministico (`ground-truth`) e as finais saem do oraculo:
   * ZERO chamada de juiz (decisao ou painel) e ZERO duelo LLM. Ausente = 0.
   */
  labeledStages?: number;
  /**
   * F6 — motor de julgamento efetivo. `decision` (default do produto, inclusive
   * quando a config omite o campo) = uma chamada ao modelo de decisao + escalada
   * ao painel com fracao p; `llm` = painel puro (a estimativa fica igual a de
   * `main` quando nao ha rotulo).
   */
  judgeEngine?: JudgeEngine;
  /** F6 — modelo de decisao efetivo (`decisionJudge.decisionModelId` ou o default). */
  decisionModelId?: string;
  /**
   * J6 — membros do júri de decisão, na ordem configurada (o primeiro é o
   * principal). Ausente = junta NÃO configurada (juiz único, `decisionModelId`).
   * Lista de 1 = juiz único efetivo (ex.: júri reduzido a 1 membro pela LGPD).
   * Lista VAZIA = juiz de decisão indisponível (fallback ao painel LLM: ZERO
   * chamadas de decisão; a estimativa vira a do painel puro).
   */
  decisionPanel?: readonly string[];
  /**
   * J8 — sombra do juiz (auditoria contínua). Ausente = `off` (estimativa
   * idêntica à de `main`). `judge-only` cobra só o juiz; `pipeline` cobra o
   * gabarito de IA (papel `gabarito`) + a cascata inteira (decisão + pior caso
   * de escalada ao painel).
   */
  shadow?: { mode: JudgeShadowAuditMode; rate?: number };
}

/**
 * J8 — recorte do custo da sombra do juiz na estimativa. `usd` é a soma base
 * (teto de preço, sem banda de calibração) dos papéis existentes; `byRole`
 * espelha o que foi somado em `byRole.{judge,gabarito}`; `perCellJudgeUsd` e
 * `perStageGabaritoUsd` são as unidades que o orquestrador usa na porta suave
 * por etapa da sombra. Em `training`, como `byRole`, os valores são POR
 * ITERAÇÃO (o total da sessão multiplica por `assumptions.iterations`).
 */
export interface ShadowCostEstimate {
  mode: JudgeShadowAuditMode;
  rate: number;
  /** Células de sombra estimadas (cenários rotulados × competidores × taxa). */
  cells: number;
  /** Cenários rotulados amostrados (gabarito no modo `pipeline`). */
  stages: number;
  calls: {
    /** Chamadas de juiz (decisão + painel/escalada do pior caso). */
    judge: number;
    /** Chamadas ao modelo de decisão (júri multiplica). */
    decision: number;
    /** Chamadas ao painel LLM (juiz `llm` ou escalada do pior caso). */
    panel: number;
    /** Gabaritos de IA (só `pipeline`). */
    gabarito: number;
    total: number;
  };
  byRole: { judge: number; gabarito: number };
  usd: number;
  perCellJudgeUsd: number;
  perStageGabaritoUsd: number;
}

/**
 * Como tratar modelo de preco desconhecido/variavel (IMPL-018). `exclude` =
 * fora da soma, com aviso (reportar); `worst-case` = pior caso dos endpoints
 * elegiveis (portas de orcamento).
 */
export type UnknownPricePolicy = 'exclude' | 'worst-case';

export interface EstimateOptions {
  /** Default `exclude`. */
  unknownPrice?: UnknownPricePolicy;
  /**
   * IMPL-113: calibração estimado × real do ledger (quantis por papel). Ausente
   * = PRIOR documentado (ver `CostCalibration`): ponto/topo = teto, piso pela
   * previsão de raciocínio. Passar `CostCalibration.live()` consome as amostras
   * registadas pelo gateway (`recordCostSample` em openrouter.ts).
   */
  calibration?: CostCalibration;
  /**
   * F6 — registros de runs (crus ou normalizados) para derivar a taxa de
   * escalada do juiz de decisão. Ausente = provedor padrão do ponto de entrada
   * Node (CLI); no navegador/testes sem provedor = prior (p = 1, o teto).
   * Passar `[]` aqui desliga explicitamente o histórico.
   */
  decisionHistory?: readonly unknown[];
  /**
   * F6 — taxa de escalada já resolvida (prevalece sobre `decisionHistory` e o
   * provedor padrão). Útil para chamadores que já leram o histórico.
   */
  escalationRate?: EscalationRate;
}

/**
 * F6 — taxa de escalada do juiz de decisão ao painel LLM.
 * `origin: 'history'` = medida em runs gravadas do usuário para o MESMO modelo
 * de decisão e o MESMO painel (`decisionByContestant`, records antigos migrados
 * na leitura); `origin: 'prior'` = sem histórico, `value = 1` (o teto).
 */
export interface EscalationRate {
  /** Fração (0..1) de células que precisaram de escalada ao painel. */
  value: number;
  origin: 'history' | 'prior';
  /** Células de decisão observadas no histórico (0 no prior). */
  n: number;
  /** Execuções gravadas que contribuíram com células (0 no prior). */
  runs: number;
}

/** F6 — escopo do histórico de escalada: mesmo modelo de decisão e mesmo painel. */
export interface DecisionHistoryQuery {
  decisionModelId: string;
  panelModelIds: readonly string[];
  /**
   * J6 — membros do júri do record (quando o júri está configurado). Ausente =
   * histórico de juiz único (exclui runs com júri); presente = só runs com o
   * MESMO júri (ordem/conjunto canônico). O piloto de escalada de um júri não
   * se mistura com o de um juiz único.
   */
  juryModelIds?: readonly string[];
}

/** F6 — provedor injetável (ponto de entrada Node registra; SPA não tem). */
export type DecisionHistoryProvider = (query: DecisionHistoryQuery) => EscalationRate | undefined;

export interface CostEstimate {
  /**
   * IMPL-113: centro da faixa = razão p50 real/estimado por papel (sem amostras
   * = o teto de tokens, pior caso por construção). ⚠️ `byRole`/`perIteration`
   * continuam o TETO (base de tokens) — é o que as portas comparam (a porta
   * suave nunca pode ficar abaixo da reserva); a faixa calibrada serve para
   * REPORTAR, nunca para afrouxar as portas.
   * F6: no juiz de decisão, `point` = decisão + p_hist × painel (sem histórico,
   * p = 1 = o teto).
   */
  point: number;
  /**
   * Piso da faixa: p10 por papel − margem conformal (prior sem amostras).
   * F6: no juiz de decisão, p = 0 — só a chamada de decisão, sem escalada.
   */
  low: number;
  /** Topo da faixa: p90 por papel + margem conformal (= o teto sem amostras). */
  high: number;
  byRole: Record<CostRole, number>;
  /** Custo de UMA iteracao (training); igual a `point` nos outros modos. */
  perIteration: number;
  /** Modelos que nao estao no catalogo — ficam FORA da soma (nao sao "gratis"). */
  unpricedModelIds: string[];
  /**
   * Modelos NO catalogo com preco desconhecido/variavel ("-1", ex.: roteadores).
   * Ficam FORA da soma: `point/low/high` sao so a parte precificavel e quem
   * consome precisa avisar que o total real e maior (nunca "custou zero").
   */
  unknownPriceModelIds: string[];
  /**
   * J8 — sombra do juiz em LINHA PRÓPRIA (só quando `judging.decision.shadow`
   * !== `off`): células amostradas, chamadas e custo por papel existente
   * (`judge`/`gabarito`). O custo JÁ está somado em `byRole`/`point`/`high` —
   * esta linha é o recorte da auditoria, nunca um papel de custo novo.
   */
  shadow?: ShadowCostEstimate;
  assumptions: {
    /** Politica aplicada a `unknownPriceModelIds` (IMPL-018). */
    unknownPrice: UnknownPricePolicy;
    ctxInTokens: number;
    turing?: NonNullable<EstimateInput['turing']> & { perCallTokens: number };
    maxOutputTokens: number;
    stages: number;
    /**
     * Multiplicador efetivo de repetições por cenário: `repeats` do compare
     * (1..3) ou `sampling.repeats` resolvido em train/vary (1..5); 1 sem
     * repetição. Etapas executadas = stages × repeats (o par analítico segue
     * sendo o cenário).
     */
    repeats: number;
    /**
     * E4 — plano resolvido de `sampling.repeats` (presente quando o campo foi
     * pedido — explícito ou `'auto'` — em train/vary; ausente no compare e sem
     * o campo). `runs show`/`--dry-run` mostram a conta daqui.
     */
    repeatsPlan?: RepeatsPlan;
    iterations: number;
    contestants: number;
    judges: number;
    datagenBatches: number;
    duelPairs: number;
    /** IMPL-013: cenarios da re-avaliacao limpa por iteracao (0 fora de training). */
    reevalStages: number;
    /** F6: cenários planejados com `expected` (zero juiz/duelo LLM neles). */
    labeledStages: number;
    /** F6: chamadas ao modelo de decisão planejadas no run inteiro (0 com `llm`/tudo rotulado). */
    decisionCalls: number;
    /**
     * F6: fração de escalada ao painel usada no `point` — com origem (`history`
     * ou `prior`), n (# células observadas) e runs que a sustentaram.
     */
    escalationRate: EscalationRate;
    /**
     * IMPL-113: como a faixa foi construída — fonte por papel ('empirico' =
     * quantis do próprio papel; 'pool' = quantis de todas as amostras; 'prior' =
     * sem amostras, ver `CostCalibration`), a margem conformal aplicada e o n.
     */
    range: {
      /** Cobertura alvo do intervalo (predição conformal). */
      coverage: number;
      /** Amostras estimado × real disponíveis na calibração. */
      n: number;
      perRole: Partial<
        Record<
          CostRole,
          {
            low: number;
            point: number;
            high: number;
            n: number;
            source: RatioSource;
            /** Margem conformal (≥ 0) somada/subtraída aos quantis p90/p10. */
            conformal: number;
            /** Previsão de `reasoning_tokens` do papel (esforço × família). */
            predictedReasoningTokens: number;
          }
        >
      >;
    };
  };
}

// ---------------------------------------------------------------------------
// Estimativa v2 (IMPL-113 / R-08:REC-8) — quantis empíricos por papel e
// predição CONFORMAL da faixa.
//
// A faixa publicada sai da distribuição real/estimado do LEDGER: cada chamada
// medida regista o par (estimado do catálogo, real cobrado) em
// `recordCostSample` (openrouter.ts) e daqui saem os quantis p10/p50/p90 POR
// PAPEL (com fallback no pool e recorte por célula esforço × família). O
// intervalo [low, high] ainda leva a margem CONFORMAL (CQR: score = distância
// do quantil-base; margem = quantil finito `ceil((n+1)·cobertura)/n`) — é ela
// que sustenta cobertura ≥ 90% em amostras trocáveis, com correção de amostra
// finita (nunca "90% porque dissemos").
//
// SEM amostras (ou com célula fina) vem o PRIOR documentado:
//   - ponto e topo = 1,0 (o teto de tokens é pior caso por construção — sem
//     dados, assumir o teto é o único número honesto);
//   - piso = fração do teto que o real raramente fica abaixo, COM a previsão de
//     `reasoning_tokens` por esforço × família (família empírica > budget
//     declarado do provedor > referências effort↔budget 1.024/8.192/16.384):
//     raciocínio quase sempre gasta o budget previsto, resposta raramente usa o
//     teto — as constantes abaixo reproduzem o piso histórico 0,45 do custo
//     total (R-08) quando o raciocínio ocupa ~1/3 do teto.
// O prior NUNCA é o que se publica com dados: `assumptions.range` diz, papel a
// papel, de onde veio cada número ('empirico' | 'pool' | 'prior'). E a faixa é
// sempre POR PAPEL — não existe fator fixo multiplicando o total publicado.
// ---------------------------------------------------------------------------

/** Cobertura alvo do intervalo conformal (R-08:REC-8: "cobertura >= 90%"). */
export const CALIBRATION_TARGET_COVERAGE = 0.9;

/** Piso de amostras numa célula para falar em "empírico" (abaixo disso: pool/prior). */
export const MIN_CELL_SAMPLES = 5;

/** Amostras mínimas de `reasoning_tokens` numa célula para prever por ela. */
export const MIN_REASONING_SAMPLES = 3;

/** De onde veio o número de uma célula da faixa. */
export type RatioSource = 'empirico' | 'pool' | 'prior';

/** Quantis da razão real/estimado de uma célula. */
export interface RatioQuantiles {
  p10: number;
  p50: number;
  p90: number;
  n: number;
  source: RatioSource;
}

/** Faixa de razão publicada por papel (quantis + margem conformal). */
export interface RatioBand extends RatioQuantiles {
  /** Extremos finais (p10 − margem; clamp ≥ 0) multiplicados pelo teto do papel. */
  low: number;
  point: number;
  /** Extremos finais (p90 + margem). */
  high: number;
  /** Margem conformal aplicada (≥ 0). */
  conformal: number;
}

/** Célula da faixa/previsão: esforço × família de um papel. */
export interface CalibrationCell {
  /** Degrau efetivo no fio (`reasoning.effort`). */
  effort?: ReasoningLevel | string;
  /** Família do modelo (`modelFamilyOf` do gateway). */
  family?: string;
  /** Teto de saída do papel (`max_tokens`) — ancora o prior pela previsão. */
  capTokens?: number;
  /** Budget de raciocínio declarado pelo provedor (2º fallback da previsão). */
  declaredReasoningBudget?: number;
}

/** Resultado da previsão de `reasoning_tokens` (esforço × família). */
export interface ReasoningPrediction {
  tokens: number;
  source: 'empirico' | 'declarado' | 'referencia';
  /** Amostras por trás da previsão empírica (0 quando não é empírica). */
  n: number;
}

/**
 * Referências esforço ↔ budget de raciocínio (R-08:REC-8): low = 1.024,
 * medium = 8.192, high = 16.384 — as âncoras que os provedores usam como
 * budget. Os degraus intermédios interpolam/extrapolam a partir delas.
 */
export const REASONING_BUDGET_REF: Readonly<Record<'low' | 'medium' | 'high', number>> = Object.freeze({
  low: 1024,
  medium: 8192,
  high: 16384,
});

/** Previsão de raciocínio SEM dados: budget por degrau (âncoras acima). */
export const REASONING_BUDGET_BY_EFFORT: Readonly<Record<ReasoningLevel, number>> = Object.freeze({
  off: 0,
  minimal: 512, // interpolação (low / 2)
  low: REASONING_BUDGET_REF.low,
  medium: REASONING_BUDGET_REF.medium,
  high: REASONING_BUDGET_REF.high,
  xhigh: 24576, // extrapolação (high x 1,5)
  max: 32768, // extrapolação (high x 2)
});

/** Budget de referência de um degrau (desconhecido => `medium`). */
export function reasoningBudgetRef(effort?: string): number {
  const key = (effort ?? 'medium') as ReasoningLevel;
  return REASONING_BUDGET_BY_EFFORT[key] ?? REASONING_BUDGET_BY_EFFORT.medium;
}

/**
 * PRIOR do piso (sem amostras), pela fatia de raciocínio do teto. Calibrado no
 * piso histórico 0,45 (R-08): com raciocínio em ~1/3 do teto, 0,30 + 0,45/3 =
 * 0,45. Raciocínio no teto inteiro => 0,75 (quase tudo é budget previsto);
 * sem raciocínio => 0,30 (resposta raramente usa o teto).
 */
const PRIOR_ANSWER_LOW = 0.3;
const PRIOR_REASONING_LOW = 0.75;

/** Quantil empírico (interpolação linear sobre os valores ordenados). */
export function quantile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const xs = [...values].sort((a, b) => a - b);
  if (xs.length === 1) return xs[0];
  const pos = Math.min(1, Math.max(0, p)) * (xs.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo);
}

/**
 * Margem CONFORMAL (conformalized quantile regression): score de cada amostra =
 * distância para fora do intervalo-base [p10, p90]; a margem é o quantil
 * `ceil((n+1)·cobertura)/n` dos scores (correção de amostra finita). Com
 * amostras trocáveis, [p10 − margem, p90 + margem] cobre ≥ `cobertura` do
 * real. n < 2 = sem margem (não há score que sustente).
 */
export function conformalMargin(
  ratios: readonly number[],
  p10: number,
  p90: number,
  coverage = CALIBRATION_TARGET_COVERAGE,
): number {
  const n = ratios.length;
  if (n < 2) return 0;
  const scores = ratios.map((r) => Math.max(p10 - r, r - p90, 0));
  const nivel = Math.min(1, Math.ceil((n + 1) * coverage) / n);
  return quantile(scores, nivel);
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/**
 * Calibração estimado × real do ledger (IMPL-113): quantis por papel, faixa
 * conformal e previsão de `reasoning_tokens` por esforço × família.
 */
/**
 * Amostra estimado × real PERSISTIDA (JSONL do Node, `pb.costSamples` da SPA)
 * só é aceita com a forma certa — papel conhecido, modelo, estimado > 0 e real
 * ≥ 0, ambos finitos. Fonte ÚNICA dos dois leitores: o da SPA aceitava qualquer
 * objeto, e amostra velha/corrompida (estimado 0 ou ausente, modelo ausente)
 * virava razão Infinity/NaN — ou derrubava o `modelFamilyOf` na carga.
 */
export function isCostCalibrationSample(v: unknown): v is CostCalibrationSample {
  if (!v || typeof v !== 'object') return false;
  const s = v as Record<string, unknown>;
  return (
    typeof s.role === 'string' &&
    (COST_ROLES as readonly string[]).includes(s.role) &&
    typeof s.modelId === 'string' &&
    s.modelId.length > 0 &&
    typeof s.estimatedUsd === 'number' &&
    Number.isFinite(s.estimatedUsd) &&
    s.estimatedUsd > 0 &&
    typeof s.actualUsd === 'number' &&
    Number.isFinite(s.actualUsd) &&
    s.actualUsd >= 0
  );
}

export class CostCalibration {
  private readonly items: CostCalibrationSample[] = [];

  constructor(samples: Iterable<CostCalibrationSample> = []) {
    for (const s of samples) this.add(s);
  }

  /**
   * Calibração viva: consome o buffer de amostras registadas pelo gateway
   * (`recordCostSample`, uma por chamada medida). O buffer é anel (as últimas
   * bastam para quantis); quem quer histórico acumula `toJSON()` por run.
   */
  static live(): CostCalibration {
    return new CostCalibration(takeCostSamples());
  }

  /**
   * Aceita só amostra com estimado > 0 e real medido ≥ 0 — razão não existe sem
   * isto, e preço desconhecido ("-1", IMPL-018) NUNCA entra como valor
   * negativo (também não entra como zero: simplesmente não é amostra).
   */
  add(s: CostCalibrationSample): void {
    // A MESMA régua dos leitores persistidos: nada de razão Infinity/NaN.
    if (!isCostCalibrationSample(s)) return;
    this.items.push({ ...s, family: s.family || modelFamilyOf(s.modelId) });
  }

  get size(): number {
    return this.items.length;
  }

  all(): readonly CostCalibrationSample[] {
    return this.items;
  }

  /** Serialização para persistir a calibração por run/sessão (costAccuracy). */
  toJSON(): CostCalibrationSample[] {
    return this.items.map((s) => ({ ...s }));
  }

  static fromJSON(samples: Iterable<CostCalibrationSample>): CostCalibration {
    return new CostCalibration(samples);
  }

  private ratios(pred: (s: CostCalibrationSample) => boolean): number[] {
    const out: number[] = [];
    for (const s of this.items) {
      if (pred(s)) out.push(s.actualUsd / s.estimatedUsd);
    }
    return out;
  }

  /** Cadeia de fallback: célula (esforço × família) => papel => pool => prior. */
  private ratiosFor(role: CostRole, cell: CalibrationCell): { ratios: number[]; source: RatioSource } {
    const mesmaCelula = (s: CostCalibrationSample): boolean =>
      s.role === role &&
      (!cell.effort || s.effort === cell.effort) &&
      (!cell.family || s.family === cell.family);
    const mesmoPapel = (s: CostCalibrationSample): boolean => s.role === role;
    const cadeia: Array<{ pred: (s: CostCalibrationSample) => boolean; source: RatioSource }> = [
      { pred: mesmaCelula, source: 'empirico' },
      { pred: mesmoPapel, source: 'empirico' },
      { pred: () => true, source: 'pool' },
    ];
    for (const { pred, source } of cadeia) {
      const rs = this.ratios(pred);
      if (rs.length >= MIN_CELL_SAMPLES) return { ratios: rs, source };
    }
    return { ratios: [], source: 'prior' };
  }

  /** Quantis p10/p50/p90 da razão real/estimado da célula do papel. */
  quantilesFor(role: CostRole, cell: CalibrationCell = {}): RatioQuantiles {
    const { ratios, source } = this.ratiosFor(role, cell);
    if (ratios.length === 0) {
      return { p10: this.priorLowRatio(cell), p50: 1, p90: 1, n: 0, source: 'prior' };
    }
    return {
      p10: quantile(ratios, 0.1),
      p50: quantile(ratios, 0.5),
      p90: quantile(ratios, 0.9),
      n: ratios.length,
      source,
    };
  }

  /** Faixa publicada do papel: quantis conformalizados (cobertura alvo 90%). */
  bandFor(role: CostRole, cell: CalibrationCell = {}): RatioBand {
    const q = this.quantilesFor(role, cell);
    if (q.source === 'prior' || q.n < 2) {
      return { ...q, low: q.p10, point: q.p50, high: q.p90, conformal: 0 };
    }
    const { ratios } = this.ratiosFor(role, cell);
    const margem = conformalMargin(ratios, q.p10, q.p90, CALIBRATION_TARGET_COVERAGE);
    return {
      ...q,
      low: Math.max(0, q.p10 - margem),
      point: q.p50,
      high: q.p90 + margem,
      conformal: margem,
    };
  }

  /**
   * Previsão de `reasoning_tokens` por esforço × família (IMPL-113), em ordem:
   * mediana empírica da célula (esforço × família, n ≥ 3) > budget declarado do
   * provedor > referências effort↔budget (`REASONING_BUDGET_REF`). Família NÃO
   * vaza para família: os budgets de raciocínio são do provedor — sem amostras
   * da célula, o declarado/referência é mais honesto que a mediana alheia.
   * Nunca negativa.
   */
  reasoningTokensFor(effort?: string, family?: string, declaredBudget?: number): ReasoningPrediction {
    const norm = (v: string | undefined): string => v ?? 'default';
    const mesmaCelula = this.items.filter(
      (s) => typeof s.reasoningTokens === 'number' && norm(s.effort) === norm(effort) && (!family || s.family === family),
    );
    if (mesmaCelula.length >= MIN_REASONING_SAMPLES) {
      return {
        tokens: Math.max(0, quantile(mesmaCelula.map((s) => s.reasoningTokens!), 0.5)),
        source: 'empirico',
        n: mesmaCelula.length,
      };
    }
    if (typeof declaredBudget === 'number' && Number.isFinite(declaredBudget) && declaredBudget >= 0) {
      return { tokens: declaredBudget, source: 'declarado', n: 0 };
    }
    return { tokens: Math.max(0, reasoningBudgetRef(effort)), source: 'referencia', n: 0 };
  }

  /** Piso prior: fatia de raciocínio do teto pela previsão (ver `PRIOR_*`). */
  private priorLowRatio(cell: CalibrationCell): number {
    const cap = cell.capTokens ?? 0;
    const previsto = this.reasoningTokensFor(cell.effort, cell.family, cell.declaredReasoningBudget).tokens;
    const fatiaRaciocinio = cap > 0 ? Math.min(previsto, cap) / cap : 0;
    return clamp01(PRIOR_ANSWER_LOW + (PRIOR_REASONING_LOW - PRIOR_ANSWER_LOW) * fatiaRaciocinio);
  }
}

/**
 * IMPL-113 — PROVEDOR da calibração padrão: quem persiste as amostras
 * estimado × real (CLI: `src/costSamplesStore.ts`; SPA: o shim do gateway)
 * registra aqui a função que devolve a calibração acumulada. `estimateRunCost`
 * sem `calibration` explícita usa ela — é o que faz a faixa publicada sair dos
 * quantis empíricos em vez do prior. `undefined` desliga (volta ao prior).
 * ⚠️ Só a FAIXA reportada muda: `byRole`/`perIteration` (o que as portas de
 * orçamento comparam) continuam o teto — calibração nunca afrouxa porta.
 */
let calibrationProvider: (() => CostCalibration | undefined) | undefined;

export function setCostCalibrationProvider(provider: (() => CostCalibration | undefined) | undefined): void {
  calibrationProvider = provider;
}

/** A calibração do provedor registrado (ou `undefined`: sem provedor/sem amostras). */
export function defaultCostCalibration(): CostCalibration | undefined {
  try {
    const cal = calibrationProvider?.();
    return cal && cal.size > 0 ? cal : undefined;
  } catch {
    return undefined; // provedor quebrado nunca derruba a estimativa
  }
}

// ---------------------------------------------------------------------------
// F6 — HISTÓRICO DE ESCALADA do juiz de decisão.
//
// O juiz de decisão (`judgeEngine` default) só paga o painel LLM nas células
// que saem da banda `auto`. A fração real de escalada fica gravada nas runs do
// usuário (`referenceJudge`/`judge` -> `decisionByContestant[id].band`); o
// estimador usa essa fração para o `point` e mantém `low`/`high` nos extremos
// p = 0 e p = 1. Sem histórico (ou sem provedor), `point = high` (`prior`).
//
// O estimador é puro/isomórfico (a SPA é shim): o acesso ao disco mora no
// ponto de entrada Node, que registra um provedor (ver `costSamplesStore.ts`).
// A função `decisionEscalationRateFromRecords` é pura e normaliza records
// antigos por `normalizeRunRecord` (JEV -> decisão, `jevByContestant` ->
// `decisionByContestant`) — nada é reescrito em disco.
// ---------------------------------------------------------------------------

/** Chave canônica do painel: conjunto de ids (ordem/duplicatas não importam). */
function panelKeyOf(ids: readonly string[] | undefined): string {
  return [...new Set((ids ?? []).map((id) => String(id).trim()).filter(Boolean))].sort().join('+');
}

/** J6 — painel do júri no config (lista de ids válidos; vazio = sem júri). */
function decisionPanelOfConfig(config: RunConfig | undefined): string[] {
  const raw = (config as { decisionJudge?: { panel?: unknown } } | undefined)?.decisionJudge?.panel;
  if (!Array.isArray(raw)) return [];
  return raw.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean);
}

/**
 * Modelo de decisão efetivo do config: `panel[0]` quando há júri (o primeiro é
 * o principal); senão `decisionModelId`; senão o default.
 */
function decisionModelOfConfig(config: RunConfig | undefined): string {
  const painel = decisionPanelOfConfig(config);
  if (painel.length > 0) return painel[0]!;
  const raw = (config as { decisionJudge?: { decisionModelId?: unknown } } | undefined)?.decisionJudge?.decisionModelId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : DECISION_MODEL_DEFAULT;
}

/** Células de decisão de um resultado de julgamento (`referenceJudge` ou `judge`), se houver. */
function decisionCellsOf(judge: unknown): Record<string, DecisionJudgeCell> | undefined {
  if (!judge || typeof judge !== 'object') return undefined;
  const cells = (judge as { decisionByContestant?: unknown }).decisionByContestant;
  return cells && typeof cells === 'object' && !Array.isArray(cells)
    ? (cells as Record<string, DecisionJudgeCell>)
    : undefined;
}

/** Taxa PRIOR (sem histórico): p = 1 (o teto) — nunca se inventa fração de escalada. */
export function priorEscalationRate(): EscalationRate {
  return { value: 1, origin: 'prior', n: 0, runs: 0 };
}

/**
 * Marcadores de record ANTIGO do JEV (o motor anterior): `judgeEngine: 'jev'`,
 * `jevJudge` ou células `jevByContestant`. Sem modelo explícito nesses records,
 * o motor era o default do JEV — NÃO o `liquid/d1.3-ultra` de hoje; tratá-lo
 * como o default novo contaminaria o histórico com a taxa de outro modelo.
 * Devolve também o modelo explícito (`decisionJudge`/`jevJudge.model`), quando
 * houver, para o record antigo ainda casar se declarou o MESMO modelo.
 */
function legacyJevInfo(raw: unknown): { legacy: boolean; explicitModel?: string } {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
  const cfg = r?.config && typeof r.config === 'object' ? (r.config as Record<string, unknown>) : undefined;
  const jevJudge =
    cfg?.jevJudge && typeof cfg.jevJudge === 'object' ? (cfg.jevJudge as Record<string, unknown>) : undefined;
  const decisionJudge =
    cfg?.decisionJudge && typeof cfg.decisionJudge === 'object'
      ? (cfg.decisionJudge as Record<string, unknown>)
      : undefined;
  const texto = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const explicitModel =
    texto(decisionJudge?.decisionModelId) ?? texto(jevJudge?.decisionModelId) ?? texto(jevJudge?.model);
  const stages = Array.isArray(r?.stages) ? r.stages : [];
  const celulaLegada = stages.some((st) => {
    const s = st && typeof st === 'object' ? (st as Record<string, unknown>) : undefined;
    const juiz = (s?.referenceJudge ?? s?.judge) as Record<string, unknown> | undefined;
    return Boolean(juiz && ('jevByContestant' in juiz || 'jevFallback' in juiz));
  });
  const legacy = cfg?.judgeEngine === 'jev' || jevJudge !== undefined || celulaLegada;
  return { legacy, ...(explicitModel ? { explicitModel } : {}) };
}

/**
 * F6 — taxa de escalada medida em runs gravadas (records crus ou já
 * normalizados) para o MESMO modelo de decisão e o MESMO painel.
 *
 * Conta células de `decisionByContestant`: escaladas = banda `hitl`, `abstain`
 * ou `failed` (qualquer banda ≠ `auto`, a mesma regra de `needsEscalation`);
 * `auto` não escala. Records antigos do JEV passam por `normalizeRunRecord`
 * (que migra `judgeEngine: 'jev'`/`jevByContestant` na leitura). Run sem
 * células de decisão (ex.: LGPD caiu no painel) não entra no denominador.
 * Sem células observadas devolve o prior (`origin: 'prior'`, n = 0).
 */
export function decisionEscalationRateFromRecords(
  records: readonly unknown[],
  query: DecisionHistoryQuery,
): EscalationRate {
  const alvoModelo = (query.decisionModelId ?? '').trim() || DECISION_MODEL_DEFAULT;
  const alvoPainel = panelKeyOf(query.panelModelIds);
  // J6: sem `juryModelIds` o histórico é de juiz único (exclui runs com júri);
  // com ele, só runs do MESMO júri (conjunto canônico, ordem não importa).
  const alvoJuri = query.juryModelIds !== undefined ? panelKeyOf(query.juryModelIds) : undefined;
  let cells = 0;
  let escalated = 0;
  let runs = 0;
  for (const raw of records ?? []) {
    // Record antigo do JEV SEM modelo explícito: pertence ao motor anterior
    // (default do JEV), não ao default de hoje — fica fora do histórico.
    const legado = legacyJevInfo(raw);
    if (legado.legacy && !legado.explicitModel) continue;
    let rec: ReturnType<typeof normalizeRunRecord>;
    try {
      // `normalizeRunRecord` migra a config NO LUGAR (`judgeEngine: 'jev'` →
      // `'decision'`, `jevJudge` → `decisionJudge`). Copiamos a config para a
      // leitura não mutar os records de quem chamou (o provedor os reusa).
      const base = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
      const cfg = base?.config && typeof base.config === 'object' ? (base.config as Record<string, unknown>) : undefined;
      rec = normalizeRunRecord(cfg ? { ...base, config: { ...cfg } } : raw);
    } catch {
      continue; // record corrompido: ignora só ele
    }
    const config = rec.config as RunConfig | undefined;
    if (!config || config.judgeEngine === 'llm') continue;
    if (decisionModelOfConfig(config) !== alvoModelo) continue;
    if (panelKeyOf(config.judgeModelIds) !== alvoPainel) continue;
    const juriDoRecord = panelKeyOf(decisionPanelOfConfig(config));
    if (alvoJuri !== undefined) {
      if (juriDoRecord !== alvoJuri) continue;
    } else if (juriDoRecord !== '') {
      continue;
    }
    let runCells = 0;
    let runEscalated = 0;
    for (const stage of rec.stages ?? []) {
      // `referenceJudge` (pointwise) carrega as células; quando o juiz foi
      // listwise, elas vivem em `judge`. Preferir referenceJudge evita contar
      // duas vezes o `judge` sintetizado do caminho pointwise.
      const celulas = decisionCellsOf(stage.referenceJudge) ?? decisionCellsOf(stage.judge);
      if (!celulas) continue;
      for (const cell of Object.values(celulas)) {
        const band = (cell as { band?: unknown } | undefined)?.band;
        if (band !== 'auto' && band !== 'hitl' && band !== 'abstain' && band !== 'failed') continue;
        runCells += 1;
        if (band !== 'auto') runEscalated += 1;
      }
    }
    if (runCells > 0) {
      cells += runCells;
      escalated += runEscalated;
      runs += 1;
    }
  }
  if (cells === 0) return priorEscalationRate();
  return { value: escalated / cells, origin: 'history', n: cells, runs };
}

let decisionHistoryProvider: DecisionHistoryProvider | undefined;

/**
 * F6 — registra o provedor padrão do histórico de escalada (o CLI o instala
 * no arranque, ao lado da calibração de custo). `undefined` desliga (volta ao
 * prior). O provedor pode devolver `undefined` = sem histórico para a query.
 */
export function setDecisionHistoryProvider(provider: DecisionHistoryProvider | undefined): void {
  decisionHistoryProvider = provider;
}

/** Taxa do provedor padrão, quando registrado (falha do provedor = prior). */
export function defaultDecisionEscalationRate(query: DecisionHistoryQuery): EscalationRate | undefined {
  try {
    return decisionHistoryProvider?.(query);
  } catch {
    return undefined; // histórico indisponível nunca derruba a estimativa
  }
}

// ---------------------------------------------------------------------------
// Precificação com variantes de lote (IMPL-113): o slug `:batch` (lote, 0,5x do
// preço do modelo base) não vem no catálogo — resolve pelo id base AO VIVO e
// precifica pela metade. Slug desconhecido continua imprecificável (nunca 0
// silencioso, nunca negativo).
// ---------------------------------------------------------------------------

const BATCH_SUFFIX = ':batch';
/** Preço da variante `:batch` (lote) como fração do preço do modelo base. */
export const BATCH_PRICE_FACTOR = 0.5;

function halfPrice(v: TokenPrice): TokenPrice {
  return typeof v === 'number' && Number.isFinite(v) ? v * BATCH_PRICE_FACTOR : v;
}

/** Resolve um id contra o índice do catálogo, com a variante `:batch` (0,5x). */
export function resolveModel(
  idx: Map<string, OpenRouterModel>,
  id: string,
): OpenRouterModel | undefined {
  const direto = idx.get(id);
  if (direto) return direto;
  const slug = id.trim();
  if (!slug.toLowerCase().endsWith(BATCH_SUFFIX)) return undefined;
  const base = idx.get(slug.slice(0, -BATCH_SUFFIX.length));
  if (!base) return undefined;
  const p: OpenRouterModelPricing = {
    prompt: halfPrice(base.pricing.prompt),
    completion: halfPrice(base.pricing.completion),
    ...(base.pricing.overrides
      ? {
          overrides: base.pricing.overrides.map((t) => ({
            ...t,
            prompt: halfPrice(t.prompt),
            completion: halfPrice(t.completion),
          })),
        }
      : {}),
  };
  return { ...base, id: slug, pricing: p };
}

/**
 * Custo de UMA chamada, pelo catalogo, respeitando as faixas de preco.
 * `null` = impossivel precificar (fora do catalogo ou preco desconhecido) —
 * nunca 0 "por omissao" e nunca negativo.
 */
export function priceCall(
  model: OpenRouterModel | undefined,
  promptTokens: number,
  completionTokens: number,
): number | null {
  if (!model) return null;
  return priceTokens(model.pricing, promptTokens, completionTokens);
}

function indexModels(models: OpenRouterModel[]): Map<string, OpenRouterModel> {
  return new Map(models.map((m) => [m.id, m]));
}

/** Pares de um round-robin de k finalistas. */
function pares(k: number): number {
  return k >= 2 ? (k * (k - 1)) / 2 : 0;
}

/** Mesmo clamp do orchestrator: `max(1, min(3, round(repeats ?? 1)))`. */
export function clampRepeats(repeats: number | undefined): number {
  const r = Math.round(repeats ?? 1);
  return Number.isFinite(r) ? Math.max(1, Math.min(3, r)) : 1;
}

/**
 * Custo com um multiplicador de repetições JÁ RESOLVIDO (internal): `repeats`
 * do compare (1..3) × `samplingRepeatsN` (E4, train/vary; 1 fora dele). O
 * wrapper público `estimateRunCost` resolve `sampling.repeats: 'auto'` e o
 * plano antes de chamar esta função.
 */
function estimateRunCostCore(
  input: EstimateInput,
  models: OpenRouterModel[],
  opts: EstimateOptions = {},
  samplingRepeatsN = 1,
): CostEstimate {
  const idx = indexModels(models);
  const politica: UnknownPricePolicy = opts.unknownPrice ?? 'exclude';
  // Pior caso so e calculado quando a politica pede (varre o catalogo inteiro).
  const pior = politica === 'worst-case' ? worstCasePricing(models, input.maxPricePerMTok) : null;
  const ctxIn = input.ctxInTokens ?? DEFAULT_CTX_IN;
  const primary = idx.get(input.contestantModelIds[0]);
  const integrated = primary?.reasoning?.limitIncludesReasoning === true;
  const rewriterCap = rewriterMaxTokens(input.rewriterBaseTokens ?? 0, integrated);
  const stages = Math.max(0, input.plannedStages);
  // REPEATS (F2 §7.9): o orchestrator roda alvo x repeats etapas (so compare,
  // clamp 1..3). Sem isto a estimativa (e o portao de confirmacao de custo)
  // subcontava competidores+juiz ate 3x (IMPL-045).
  const repeats = input.mode === 'compare' ? clampRepeats(input.repeats) : 1;
  // E4 — `sampling.repeats` (train/vary): m respostas por cenário. Multiplica
  // competidor e juiz/duelo dos cenários SEM rótulo; gabarito e datagen 1x.
  const samplingM = Math.max(1, Math.floor(samplingRepeatsN));
  const runStages = stages * repeats * samplingM;
  const iterations = input.mode === 'training' ? Math.max(1, input.iterations) : 1;
  const nContestants = Math.max(1, input.contestantModelIds.length);
  const judges = input.judgeModelIds.length;
  const maxOut = Math.max(1, input.maxOutputTokens);

  // F6 — cenários com rótulo esperado (`expected`): veredito determinístico e
  // finais pelo oráculo. Zero juiz (decisão ou painel) e zero duelo LLM neles.
  const labeledStages = Math.min(stages, Math.max(0, Math.floor(input.labeledStages ?? 0)));
  const unlabeledBaseStages = Math.max(0, stages - labeledStages);
  const unlabeledRunStages = unlabeledBaseStages * repeats * samplingM;
  const unlabeledFraction = stages > 0 ? unlabeledBaseStages / stages : 0;
  const refStages = Math.min(stages, Math.max(0, input.referenceStages ?? stages));
  // Duelo LLM/decidido só nas etapas SEM rótulo (as com `expected` saem do oráculo).
  const unlabeledDuelBaseStages = Math.max(0, refStages - Math.min(labeledStages, refStages));
  const unlabeledDuelRunStages = unlabeledDuelBaseStages * repeats * samplingM;

  // F6 — motor do juiz: `decision` é o default do produto (inclusive quando a
  // config omite `judgeEngine`); `llm` é o painel puro e mantém a estimativa
  // idêntica à de `main` quando não há rótulo.
  const judgeEngine: JudgeEngine = input.judgeEngine ?? 'decision';
  // J6 — júri: lista de membros configurados/efetivos (principal = 1º). Lista
  // vazia = juiz de decisão indisponível (fallback ao painel: zero chamadas de
  // decisão). Ausente = juiz único (`decisionModelId`).
  const decisionMembers =
    input.decisionPanel !== undefined
      ? input.decisionPanel.map((id) => id.trim()).filter(Boolean)
      : [];
  const decisionDisabled =
    judgeEngine === 'decision' && input.decisionPanel !== undefined && decisionMembers.length === 0;
  const decisionMode = judgeEngine === 'decision' && !decisionDisabled;
  const decisionModelId =
    (decisionMembers[0] ?? input.decisionModelId ?? DECISION_MODEL_DEFAULT).trim() || DECISION_MODEL_DEFAULT;
  const jurySize = decisionMembers.length > 0 ? decisionMembers.length : 1;
  const decisionJury = input.decisionPanel !== undefined && decisionMembers.length > 0 ? decisionMembers : undefined;
  let judgeDecisionIterUsd = 0;
  let duelDecisionIterUsd = 0;
  let judgeDecisionHoldoutUsd = 0;
  let judgeDecisionCallsIter = 0;
  let duelDecisionCallsIter = 0;
  let judgeDecisionCallsHoldout = 0;

  const unpriced = new Set<string>();
  const unknownPrice = new Set<string>();
  const model = (id?: string): OpenRouterModel | undefined => {
    if (!id) return undefined;
    // IMPL-113: slug vivo — a variante `:batch` (0,5x) resolve pelo id base.
    const m = resolveModel(idx, id);
    if (!m) unpriced.add(id);
    return m;
  };
  /**
   * Preco de uma chamada para a SOMA. Desconhecido vai SEMPRE para
   * `unknownPriceModelIds`; na soma entra pelo pior caso (`worst-case`) ou
   * fica de fora (`exclude` — o total e declarado incompleto, nao zerado).
   * Fora do catalogo ja foi para `unpricedModelIds` em `model()`.
   */
  const price = (m: OpenRouterModel | undefined, promptTokens: number, completionTokens: number): number => {
    const v = priceCall(m, promptTokens, completionTokens);
    if (v !== null) return v;
    if (!m) return 0;
    unknownPrice.add(m.id);
    return priceTokensOrWorst(m.pricing, promptTokens, completionTokens, pior) ?? 0;
  };

  // F6 — custo unitário de UMA chamada ao modelo de decisão: entrada = estado +
  // perguntas (+ overhead medido do request), saída 0 (completion grátis nos
  // modelos de decisão). Preço do catálogo quando o modelo está nele; senão o
  // fallback documentado (`DECISION_FALLBACK_PROMPT_PRICE`) — nunca zero e
  // nunca vira `unpricedModelIds` (o `/models` de chat não lista decisões).
  // J6: com júri, o custo unitário é a SOMA dos membros (preços podem diferir).
  const decisionCallCost = (tokensIn: number): number => {
    const membros = decisionMembers.length > 0 ? decisionMembers : [decisionModelId];
    return membros.reduce((soma, id) => {
      const dm = resolveModel(idx, id);
      const v = dm ? priceCall(dm, tokensIn, 0) : null;
      return soma + (v !== null ? v : tokensIn * DECISION_FALLBACK_PROMPT_PRICE);
    }, 0);
  };
  const refInputTokens = ctxIn + maxOut + REFERENCE_TEXT_TOKENS;
  // Estado do juiz: tarefa+contexto, candidato, referência (quando houver) e as
  // perguntas tipadas; o overhead de request é o mesmo do `decide()`.
  const decisionJudgeInputTokens = input.turing
    ? Math.ceil((input.turing.envelopeTokens + maxOut + DECISION_REQUEST_OVERHEAD_TOKENS) * RESERVE_TOKEN_MARGIN)
    : ctxIn + maxOut + (input.referenceJudging ? REFERENCE_TEXT_TOKENS : 0) +
      DECISION_JUDGE_QUESTIONS_TOKENS + DECISION_REQUEST_OVERHEAD_TOKENS;
  // Duelo: estado com as DUAS respostas + pergunta `vencedor`.
  const decisionDuelInputTokens =
    ctxIn +
    2 * maxOut +
    REFERENCE_TEXT_TOKENS +
    DECISION_DUEL_QUESTIONS_TOKENS +
    DECISION_REQUEST_OVERHEAD_TOKENS;
  const decisionJudgeUnit = decisionMode ? decisionCallCost(decisionJudgeInputTokens) : 0;
  const decisionDuelUnit = decisionMode ? decisionCallCost(decisionDuelInputTokens) : 0;

  // F6 — taxa de escalada p: histórico do MESMO modelo de decisão + painel
  // (`decisionByContestant`), ou prior (p = 1, o teto) quando não há histórico.
  const prior = priorEscalationRate();
  let escalation = prior;
  if (decisionMode) {
    const query: DecisionHistoryQuery = {
      decisionModelId,
      panelModelIds: input.judgeModelIds,
      ...(decisionJury ? { juryModelIds: decisionJury } : {}),
    };
    const dado =
      opts.escalationRate ??
      (opts.decisionHistory !== undefined
        ? decisionEscalationRateFromRecords(opts.decisionHistory, query)
        : defaultDecisionEscalationRate(query));
    if (dado) {
      const valor = Number.isFinite(dado.value) ? Math.min(1, Math.max(0, dado.value)) : 1;
      const origem = dado.origin === 'history' ? 'history' : 'prior';
      escalation = {
        value: origem === 'history' ? valor : 1,
        origin: origem,
        n: Math.max(0, Math.floor(Number.isFinite(dado.n) ? dado.n : 0)),
        runs: Math.max(0, Math.floor(Number.isFinite(dado.runs) ? dado.runs : 0)),
      };
    }
  }
  const pEscalada = escalation.origin === 'history' ? escalation.value : 1;

  // Um acumulador por papel, para "point" (teto de tokens) e "low" (piso).
  const byRole: Record<CostRole, number> = {
    datagen: 0,
    gabarito: 0,
    competitor: 0,
    judge: 0,
    duel: 0,
    rewriter: 0,
    // Onda 4 (estimativa de agente) computa o valor real — aqui só satisfaz o Record.
    agent: 0,
  };

  // --- datagen: LOTES, nao um por cenario ---
  const datagenBatches = input.datagenModelId && stages > 0 ? batchCountFor(stages) : 0;
  if (datagenBatches > 0) {
    const m = model(input.datagenModelId);
    byRole.datagen += datagenBatches * price(m, DATAGEN_PROMPT_TOKENS, MAX_TOKENS_DATAGEN_BATCH);
  }

  // --- gabaritos: um por cenario que usa regua textual (IMPL-034) ---
  if (input.referenceJudging && refStages > 0) {
    const m = model(input.referenceModelId ?? input.judgeModelIds[0]);
    byRole.gabarito += refStages * price(m, ctxIn + 200, MAX_TOKENS_GABARITO);
  }

  // --- reescritor: uma chamada por variante por iteracao ---
  const variantes = input.variantsPerIteration ?? 0;
  if (variantes > 0 && input.optimizerModelId) {
    const m = model(input.optimizerModelId);
    byRole.rewriter += variantes * price(m, REWRITER_PROMPT_TOKENS + (integrated ? ctxIn : 0), rewriterCap);
    // Mesmo sem contrato explícito o gate local pode pedir uma correção.
    if (integrated) byRole.rewriter += variantes * price(m, REWRITER_PROMPT_TOKENS + 2 * ctxIn, rewriterCap);
  }

  // --- contrato never-break: verificar cada variante (IMPL-011) ---
  // Pior caso por variante: 1 correcao do reescritor + 2 checagens (a 1a e a
  // pos-correcao), cada uma com o juiz do diff (ate 2 tentativas) e cada
  // canario (ate 2 confirmacoes); + a baseline dos canarios no base, 1x por
  // lote. Tetos de saida SEM a folga de raciocinio (como o refJudge acima).
  const contrato = input.contract;
  if (contrato && variantes > 0 && input.optimizerModelId) {
    const checagens = 2;
    if (!integrated) byRole.rewriter += variantes * price(model(input.optimizerModelId), 2600, 1200);
    if (contrato.judgeDiff) {
      const mJuiz = model(contrato.judgeModelId ?? input.optimizerModelId);
      byRole.rewriter +=
        variantes * checagens * 2 * price(mJuiz, CONTRACT_JUDGE_IN, JUDGE_MAX_TOKENS);
    }
    const mAlvo = model(input.contestantModelIds[0]);
    for (const teto of contrato.canaryMaxTokens) {
      byRole.rewriter += (variantes * checagens * 2 + 1) * price(mAlvo, 1300, teto);
    }
  }

  // --- competidores: cada contestant responde cada cenario ---
  // Teto = o que a porta dura RESERVA (resposta + folga do degrau efetivo);
  // a ENTRADA do juiz segue so `maxOut` (o raciocinio nao volta no texto).
  const competitorCap = (m: OpenRouterModel | undefined, i: number): number =>
    competitorMaxTokens(maxOut, input.contestantReasoningLevels?.[i], competitorModelHint(m, ctxIn));
  input.contestantModelIds.forEach((id, i) => {
    const m = model(id);
    byRole.competitor += runStages * price(m, ctxIn, competitorCap(m, i));
  });

  // --- julgamento (F6: cenário com `expected` não chama juiz nenhum) ---
  if (input.referenceJudging) {
    // pointwise: uma chamada por (juiz x contestant x cenario sem rótulo)
    const celulas = unlabeledRunStages * nContestants;
    if (decisionMode) {
      judgeDecisionCallsIter += celulas * jurySize;
      judgeDecisionIterUsd += celulas * decisionJudgeUnit;
    }
    for (const jid of input.judgeModelIds) {
      const m = model(jid);
      byRole.judge += unlabeledRunStages * nContestants * price(m, refInputTokens, MAX_TOKENS_REF_JUDGE);
    }
  } else {
    // listwise: uma decisão por célula; o painel LLM é uma chamada por
    // (juiz x passe x cenario) com TODAS as respostas, só na escalada.
    const celulas = unlabeledRunStages * nContestants;
    if (decisionMode) {
      judgeDecisionCallsIter += celulas * jurySize;
      judgeDecisionIterUsd += celulas * decisionJudgeUnit;
    }
    for (const jid of input.judgeModelIds) {
      const m = model(jid);
      // Listwise envia o teto do juiz (IMPL-016/017); antes ia sem teto e aqui se supunha 800.
      byRole.judge +=
        unlabeledRunStages * input.judgePasses * price(m, ctxIn + nContestants * maxOut, MAX_TOKENS_JUDGE_LISTWISE);
    }
  }

  // --- finais: C(k,2) pares x 2 ordens x cenarios sem rótulo ---
  const k = input.duels ? Math.min(input.finalists, nContestants) : 0;
  const duelPairs = pares(k);
  if (duelPairs > 0 && input.referenceJudging) {
    // Finais só nos cenários com gabarito e SEM `expected` (os rotulados são
    // decididos pelo oráculo, sem chamada LLM nem de decisão).
    const ordens = unlabeledDuelRunStages * duelPairs * 2;
    if (decisionMode) {
      duelDecisionCallsIter += ordens * jurySize;
      duelDecisionIterUsd += ordens * decisionDuelUnit;
    }
    const m = model(input.judgeModelIds[0]);
    byRole.duel += ordens * price(m, ctxIn + 2 * maxOut + REFERENCE_TEXT_TOKENS, MAX_TOKENS_DUEL);
  }

  // --- re-avaliacao limpa (IMPL-013, training): 2 contestants x m cenarios ---
  // Avaliacao EXTRA da iteracao: sem ela a porta pre-iteracao deixava passar
  // uma iteracao que o orcamento nao cobre. Gabarito nao conta (os cenarios sao
  // os pinados, ja com referencia) e nao ha finais (duels: false).
  // F6: cenários rotulados também não pagam juiz/duelo aqui; nos mistos, a
  // fração não rotulada do treino estima as células julgadas.
  const reevalStages =
    input.mode === 'training' ? Math.max(0, Math.floor(input.reevalStages ?? 0)) : 0;
  if (reevalStages > 0) {
    const reevalUnlabeled = Math.round(reevalStages * unlabeledFraction);
    const mComp = model(input.contestantModelIds[0]);
    // `price` (IMPL-018): preço desconhecido vai para unknownPriceModelIds /
    // pior caso, nunca soma null nem "grátis".
    // Mesmo teto do competidor que a porta dura reserva (IMPL-016).
    // E4: a reavaliação limpa também roda com m respostas por cenário.
    byRole.competitor += reevalStages * 2 * samplingM * price(mComp, ctxIn, competitorCap(mComp, 0));
    if (decisionMode && reevalUnlabeled > 0) {
      const celulas = reevalUnlabeled * 2 * samplingM;
      judgeDecisionCallsIter += celulas * jurySize;
      judgeDecisionIterUsd += celulas * decisionJudgeUnit;
    }
    for (const jid of input.judgeModelIds) {
      const m = model(jid);
      byRole.judge += input.referenceJudging
        ? reevalUnlabeled * 2 * samplingM * price(m, refInputTokens, MAX_TOKENS_REF_JUDGE)
        : reevalUnlabeled * input.judgePasses * samplingM * price(m, ctxIn + 2 * maxOut, MAX_TOKENS_JUDGE_LISTWISE);
    }
  }

  // F6: a parte de DECISÃO entra no teto por papel (`byRole`) junto do painel
  // (pior caso p = 1) — é o que as portas de orçamento comparam. A faixa
  // publicada separa as duas partes para o `low` (p = 0) e o `point` (p = hist).
  if (decisionMode) {
    byRole.judge += judgeDecisionIterUsd;
    byRole.duel += duelDecisionIterUsd;
  }

  // --- agente: custo declarado por construção (§20.1) ---
  // O agente NAO e precificado por tokens aqui: `maxCostUsd` e um TETO por
  // execucao, entao `agentRuns * maxCostUsd` e o limite superior da faixa e e
  // EXATO por construcao (o executor mata no teto). Entra em `byRole.agent`,
  // soma ao ponto e a `perIteration`. `unpricedModelIds` fica intocado: o
  // agente nao consulta o catalogo por tokens — nada a marcar como imprecificavel.
  const agentRuns = input.agentRuns ?? 0;
  const agentMaxCostUsd = input.agentMaxCostUsd ?? 0;
  if (agentRuns > 0 && agentMaxCostUsd > 0) {
    byRole.agent = agentRuns * agentMaxCostUsd;
  }

  // --- J8: sombra do juiz (auditoria contínua) — LINHA PRÓPRIA ---
  // Custo com os papéis EXISTENTES: `judge` (decisão/júri + escalada do pior
  // caso) e `gabarito` (gabarito de IA do modo `pipeline`). Entra em `byRole`
  // como qualquer outro gasto real (o teto da run precisa cobri-lo); o recorte
  // da sombra sai em `shadow` (linha própria da estimativa/`--dry-run`). Os
  // orquestradores excluem essa parte das portas do trabalho REAL — a sombra é
  // o primeiro grupo cortado quando o teto aperta.
  let shadow: ShadowCostEstimate | undefined;
  if (input.shadow) {
    const shadowRate =
      typeof input.shadow.rate === 'number' && Number.isFinite(input.shadow.rate)
        ? Math.min(1, Math.max(0, input.shadow.rate))
        : 1;
    // E4: a sombra audita UMA célula por (cenário × contestant) — a 1ª rep da
    // etapa (planShadowStage deduplica por contestant); não multiplica por m.
    const labeledRunStages = labeledStages * repeats;
    const eligibleCells = labeledRunStages * nContestants;
    const cells =
      shadowRate <= 0 ? 0 : shadowRate >= 1 ? eligibleCells : Math.round(eligibleCells * shadowRate);
    let stages = 0;
    if (cells > 0) {
      if (shadowRate >= 1) stages = labeledRunStages;
      else {
        // P(etapa com ao menos uma célula amostrada) = 1 − (1 − taxa)^competidores.
        const pAlguma = 1 - Math.pow(1 - shadowRate, nContestants);
        stages = Math.min(labeledRunStages, Math.max(1, Math.ceil(labeledRunStages * pAlguma)));
      }
    }
    const panelRefCellUsd = input.judgeModelIds.reduce(
      (soma, jid) => soma + price(model(jid), refInputTokens, MAX_TOKENS_REF_JUDGE),
      0,
    );
    const gabaritoUnitUsd =
      input.shadow.mode === 'pipeline'
        ? price(model(input.referenceModelId ?? input.judgeModelIds[0]), ctxIn + 200, MAX_TOKENS_GABARITO)
        : 0;
    const decisionCalls = decisionMode ? cells * jurySize : 0;
    const panelCalls = input.shadow.mode === 'judge-only' && decisionMode ? 0 : cells * judges;
    const judgeCalls = decisionCalls + panelCalls;
    const gabaritoCalls = input.shadow.mode === 'pipeline' ? stages : 0;
    const decisionUsd = decisionMode ? cells * decisionJudgeUnit : 0;
    const panelUsd = panelCalls * panelRefCellUsd;
    const gabaritoUsd = gabaritoCalls * gabaritoUnitUsd;
    const judgeUsd = decisionUsd + panelUsd;
    byRole.judge += judgeUsd;
    byRole.gabarito += gabaritoUsd;
    if (decisionMode) {
      judgeDecisionCallsIter += decisionCalls;
      judgeDecisionIterUsd += decisionUsd;
    }
    const perCellJudgeUsd =
      input.shadow.mode === 'pipeline'
        ? decisionJudgeUnit + panelRefCellUsd
        : decisionMode
          ? decisionJudgeUnit
          : panelRefCellUsd;
    shadow = {
      mode: input.shadow.mode,
      rate: shadowRate,
      cells,
      stages,
      calls: {
        judge: judgeCalls,
        decision: decisionCalls,
        panel: panelCalls,
        gabarito: gabaritoCalls,
        total: judgeCalls + gabaritoCalls,
      },
      byRole: { judge: judgeUsd, gabarito: gabaritoUsd },
      usd: judgeUsd + gabaritoUsd,
      perCellJudgeUsd,
      perStageGabaritoUsd: gabaritoUnitUsd,
    };
  }

  // Base POR PAPEL da faixa: iterações + holdout. O `byRole` publicado continua
  // como sempre (por iteração + holdout somado): é o que os drivers e as portas
  // comparam — a faixa calibrada serve para REPORTAR, nunca para afrouxar porta.
  const iterShare: Record<CostRole, number> = { ...byRole };
  const holdoutShare: Partial<Record<CostRole, number>> = {};
  const perIteration = Object.values(byRole).reduce((a, b) => a + b, 0);

  // --- holdout (training): uma run extra, 2 contestants, sem finais ---
  const holdoutStages = input.mode === 'training' ? (input.holdoutStages ?? 0) : 0;
  if (holdoutStages > 0) {
    // A rodada 0 pode executar os itens antes do split. Sua nota não
    // entra na seleção, mas as chamadas também são cobradas.
    const holdoutCandidates = 2 + (input.initialHoldoutContestants ?? 0);
    // F6: cenários rotulados do holdout também não chamam juiz/decisão.
    const holdoutUnlabeled = Math.round(holdoutStages * unlabeledFraction);
    const mComp = model(input.contestantModelIds[0]);
    // E4: holdout do treino roda com o mesmo m de repetições por cenário.
    const holdoutComp = holdoutStages * holdoutCandidates * samplingM * price(mComp, ctxIn, competitorCap(mComp, 0));
    let holdoutPanel = 0;
    for (const jid of input.judgeModelIds) {
      holdoutPanel +=
        holdoutUnlabeled * holdoutCandidates * samplingM * price(model(jid), refInputTokens, MAX_TOKENS_REF_JUDGE);
    }
    if (decisionMode && holdoutUnlabeled > 0) {
      judgeDecisionCallsHoldout += holdoutUnlabeled * holdoutCandidates * samplingM * jurySize;
      judgeDecisionHoldoutUsd = holdoutUnlabeled * holdoutCandidates * samplingM * decisionJudgeUnit;
    }
    const holdoutJudge = judgeDecisionHoldoutUsd + holdoutPanel;
    byRole.competitor += holdoutComp;
    byRole.judge += holdoutJudge;
    holdoutShare.competitor = holdoutComp;
    holdoutShare.judge = holdoutJudge;
  }

  // --- faixa v2 (IMPL-113): quantis por papel + predição conformal ---
  // Cada papel multiplica o seu teto pela banda da SUA distribuição
  // real/estimado (p10 − margem, p50, p90 + margem); sem amostras vem o prior
  // documentado em `CostCalibration`. Sem fator fixo sobre o total publicado.
  // IMPL-113: sem calibração explícita, a do PROVEDOR registrado pelo ponto de
  // entrada (CLI: amostras persistidas no diretório de dados; SPA: no
  // navegador) — antes nenhum chamador passava `calibration` e a faixa
  // publicada era SEMPRE o prior. Sem provedor/amostras = prior (como antes).
  // O histórico comum inclui saídas de outros provedores com folga de
  // raciocínio à parte. Misturá-las com um teto total derruba a faixa toda.
  // Neste perfil, publique o custo por catálogo sem a calibração cruzada.
  const cal = integrated ? new CostCalibration() : opts.calibration ?? defaultCostCalibration() ?? new CostCalibration();
  const familiaDe = (id?: string): string | undefined => (id && id.trim() ? modelFamilyOf(id) : undefined);
  const compId = input.contestantModelIds[0];
  const juizId = input.judgeModelIds[0];
  const refId = input.referenceModelId ?? juizId;
  const celulas: Record<CostRole, CalibrationCell> = {
    datagen: {
      ...(input.datagenReasoningLevel ? { effort: input.datagenReasoningLevel } : {}),
      family: familiaDe(input.datagenModelId),
      capTokens: MAX_TOKENS_DATAGEN_BATCH,
    },
    gabarito: {
      ...(input.judgeReasoningLevel ? { effort: input.judgeReasoningLevel } : {}),
      family: familiaDe(refId),
      capTokens: MAX_TOKENS_GABARITO,
    },
    competitor: {
      ...(input.contestantReasoningLevels?.[0] ? { effort: input.contestantReasoningLevels[0] } : {}),
      family: familiaDe(compId),
      capTokens: competitorCap(idx.get(compId ?? ''), 0),
    },
    judge: {
      ...(input.judgeReasoningLevel ? { effort: input.judgeReasoningLevel } : {}),
      family: familiaDe(juizId),
      capTokens: input.referenceJudging ? MAX_TOKENS_REF_JUDGE : MAX_TOKENS_JUDGE_LISTWISE,
    },
    duel: {
      ...(input.judgeReasoningLevel ? { effort: input.judgeReasoningLevel } : {}),
      family: familiaDe(juizId),
      capTokens: MAX_TOKENS_DUEL,
    },
    rewriter: {
      ...(input.optimizerReasoningLevel ? { effort: input.optimizerReasoningLevel } : {}),
      family: familiaDe(input.optimizerModelId),
      capTokens: rewriterCap,
    },
    // Agente: custo declarado por construção (§20.1) — sem esforço/família a
    // prever; entra pelo prior puro.
    agent: {},
  };
  let low = 0;
  let point = 0;
  let high = 0;
  const perRole: NonNullable<CostEstimate['assumptions']['range']['perRole']> = {};
  // F6 — quanto de cada papel de julgamento/duelo é chamada de DECISÃO vs painel
  // (só no motor `decision`; `llm` fica exatamente como antes).
  const decisionUsdIterByRole: Partial<Record<CostRole, number>> = decisionMode
    ? { judge: judgeDecisionIterUsd, duel: duelDecisionIterUsd }
    : {};
  const decisionUsdHoldoutByRole: Partial<Record<CostRole, number>> = decisionMode
    ? { judge: judgeDecisionHoldoutUsd }
    : {};
  const decisionCallsIterByRole: Partial<Record<CostRole, number>> = decisionMode
    ? { judge: judgeDecisionCallsIter, duel: duelDecisionCallsIter }
    : {};
  const decisionCallsHoldoutByRole: Partial<Record<CostRole, number>> = decisionMode
    ? { judge: judgeDecisionCallsHoldout }
    : {};
  const decisionCalls = decisionMode
    ? Math.round((judgeDecisionCallsIter + duelDecisionCallsIter) * iterations + judgeDecisionCallsHoldout)
    : 0;
  for (const role of COST_ROLES) {
    const total = (iterShare[role] ?? 0) * iterations + (holdoutShare[role] ?? 0);
    if (!(total > 0)) continue;
    const celula = celulas[role];
    const band = cal.bandFor(role, celula);
    if (integrated && (role === 'competitor' || role === 'rewriter')) {
      // Raciocínio adaptativo pode consumir de zero ao teto inteiro. Na
      // estimativa inferior só conte a entrada. A superior inclui a saída
      // inteira uma única vez, mesmo com histórico de respostas breves.
      const modelRole = role === 'competitor' ? primary : model(input.optimizerModelId);
      const tokensIn = ctxIn + (role === 'rewriter' ? REWRITER_PROMPT_TOKENS : 0);
      const full = price(modelRole, tokensIn, celula.capTokens ?? 0);
      band.low = full > 0 ? price(modelRole, tokensIn, 0) / full : 0;
      celula.declaredReasoningBudget = celula.capTokens;
    } else if (integrated && role === 'judge') {
      celula.declaredReasoningBudget = 0;
    }
    const decisionUsdTotal =
      (decisionUsdIterByRole[role] ?? 0) * iterations + (decisionUsdHoldoutByRole[role] ?? 0);
    const decisionCallsTotal =
      (decisionCallsIterByRole[role] ?? 0) * iterations + (decisionCallsHoldoutByRole[role] ?? 0);
    // F6: com chamadas de DECISÃO, `low` = p = 0 (só decisão), `high` = p = 1
    // (decisão + painel inteiro) e `point` = decisão + p×painel (p do
    // histórico, ou 1 no prior). Sem decisão (LLM puro) a faixa é a de sempre.
    const baseLow = decisionCallsTotal > 0 ? decisionUsdTotal : total;
    const basePoint =
      decisionCallsTotal > 0
        ? decisionUsdTotal + pEscalada * Math.max(0, total - decisionUsdTotal)
        : total;
    low += band.low * baseLow;
    point += band.point * basePoint;
    high += band.high * total;
    perRole[role] = {
      low: band.low * (baseLow / total),
      point: band.point * (basePoint / total),
      high: band.high,
      n: band.n,
      source: band.source,
      conformal: band.conformal,
      predictedReasoningTokens: cal.reasoningTokensFor(
        celula.effort,
        celula.family,
        celula.declaredReasoningBudget,
      ).tokens,
    };
  }

  return {
    point,
    low,
    high,
    byRole,
    perIteration,
    unpricedModelIds: [...unpriced],
    unknownPriceModelIds: [...unknownPrice],
    ...(shadow ? { shadow } : {}),
    assumptions: {
      unknownPrice: politica,
      ctxInTokens: ctxIn,
      ...(input.turing ? { turing: { ...input.turing, perCallTokens: decisionJudgeInputTokens } } : {}),
      maxOutputTokens: maxOut,
      stages,
      // E4: multiplicador efetivo (compare `repeats` ou `sampling.repeats` em
      // train/vary); o par analítico continua sendo o cenário.
      repeats: repeats * samplingM,
      iterations,
      contestants: nContestants,
      judges,
      datagenBatches,
      duelPairs,
      reevalStages,
      labeledStages,
      decisionCalls,
      escalationRate: escalation,
      range: {
        coverage: CALIBRATION_TARGET_COVERAGE,
        n: cal.size,
        perRole,
      },
    },
  };
}

/**
 * Estimativa pública de custo. Em train/vary com `samplingRepeats` (E4) resolve
 * o plano ANTES de precificar: `'auto'` escolhe m pelo ruído da F3 e pelo
 * custo/teto (`planRepeats`), e o `assumptions.repeatsPlan` fica na saída para
 * `--dry-run`/`estimate` mostrarem a conta. Sem o campo (ou no compare), a
 * saída é exatamente a de sempre — a conta é a única a mudar.
 */
export function estimateRunCost(
  input: EstimateInput,
  models: OpenRouterModel[],
  opts: EstimateOptions = {},
): CostEstimate {
  const requested = input.mode === 'compare' ? undefined : input.samplingRepeats;
  if (requested === undefined) return estimateRunCostCore(input, models, opts, 1);
  // Custo base (m=1) e marginal de +1 repetição: o planejador `'auto'` precisa
  // do custo para respeitar o teto; o cálculo é puro (sem rede) e a mesma conta
  // de `estimateRunCostCore` — nada de fórmula duplicada.
  const base = estimateRunCostCore(input, models, opts, 1);
  const oneMore = estimateRunCostCore(input, models, opts, 2);
  const perRepeatUsd = Math.max(0, oneMore.point - base.point);
  const plan = planRepeats({
    mode: input.mode,
    scenarios: input.plannedStages,
    repeats: requested,
    ...(input.repeatsNoise !== undefined ? { noise: input.repeatsNoise } : {}),
    cost: {
      baseUsd: base.point,
      perRepeatUsd,
      ...(input.budgetUsd !== undefined ? { budgetUsd: input.budgetUsd } : {}),
    },
  });
  const est = plan.m === 1 ? base : estimateRunCostCore(input, models, opts, plan.m);
  return {
    ...est,
    assumptions: {
      ...est.assumptions,
      repeats: plan.m,
      ...(plan.source !== 'default' ? { repeatsPlan: plan } : {}),
    },
  };
}

/**
 * cli#11 — linhas "Por papel" da estimativa para humanos. Em TRAINING o
 * `byRole` é o teto de UMA iteração (a soma dele = `perIteration`, e o total
 * publicado = iterações × isso, + holdout): o rótulo diz isso e cada linha
 * mostra também o valor × iterações — antes as linhas somavam ~1/N do total
 * sem aviso nenhum. `fmt` formata dólar (o CLI passa o seu `fmtUsd`).
 */
export function formatRoleBreakdown(
  est: Pick<CostEstimate, 'byRole' | 'perIteration' | 'assumptions'>,
  mode: RunMode,
  fmt: (usd: number) => string,
): string[] {
  const treino = mode === 'training';
  const iters = Math.max(1, est.assumptions.iterations);
  const linhas = [treino ? `Por papel (teto por iteração; × ${iters} iterações):` : 'Por papel (no teto):'];
  for (const [role, usd] of Object.entries(est.byRole).sort((a, b) => b[1] - a[1])) {
    if (!(usd > 0)) continue;
    linhas.push(`  ${role.padEnd(12)} ${fmt(usd)}${treino ? `  (× ${iters} = ${fmt(usd * iters)})` : ''}`);
  }
  if (treino) linhas.push(`  ${'por iteração'.padEnd(12)} ${fmt(est.perIteration)}`);
  return linhas;
}

/**
 * J8 — linha descritiva da sombra do juiz (custo + chamadas), usada pelo
 * `estimate` e pelo `--dry-run` para mostrar a auditoria em LINHA PRÓPRIA.
 */
export function formatShadowSummary(shadow: ShadowCostEstimate, fmt: (usd: number) => string): string {
  const taxa = String(shadow.rate).replace('.', ',');
  const partes: string[] = [
    shadow.mode,
    `taxa ${taxa}`,
    `${shadow.cells} célula(s) em ${shadow.stages} etapa(s)`,
  ];
  if (shadow.calls.decision > 0) partes.push(`${shadow.calls.decision} chamada(s) de decisão`);
  if (shadow.calls.panel > 0) {
    partes.push(
      shadow.mode === 'pipeline' && shadow.calls.decision > 0
        ? `${shadow.calls.panel} escalas ao painel (pior caso)`
        : `${shadow.calls.panel} chamada(s) de juiz LLM`,
    );
  }
  if (shadow.calls.gabarito > 0) partes.push(`${shadow.calls.gabarito} gabarito(s) de IA`);
  partes.push(`custo ${fmt(shadow.usd)} (incluído em judge/gabarito)`);
  return partes.join(' · ');
}

/**
 * cli#11 — linhas "Premissas" (chave × valor). O objeto `range` (IMPL-113) sai
 * resumido — cobertura, n e a FONTE da faixa por papel (empirico/pool/prior) —
 * em vez do `[object Object]` que a interpolação crua imprimia.
 */
export function formatAssumptions(assumptions: CostEstimate['assumptions']): string[] {
  const linhas: string[] = [];
  for (const [k, v] of Object.entries(assumptions)) {
    // E4: o plano completo (variance/candidates/notes) sai em
    // `formatRepeatsPlanLines`, não como JSON cru nas premissas.
    if (k === 'repeatsPlan') continue;
    if (k === 'range') {
      const r = assumptions.range;
      const fontes = Object.entries(r.perRole)
        .map(([papel, b]) => `${papel}:${b!.source}`)
        .join(' ');
      linhas.push(`  ${'faixa'.padEnd(18)} cobertura ${(r.coverage * 100).toFixed(0)}% · n=${r.n}${fontes ? ` · ${fontes}` : ''}`);
      continue;
    }
    if (k === 'escalationRate') {
      const e = assumptions.escalationRate;
      linhas.push(
        `  ${'escalationRate'.padEnd(18)} p=${e.value.toFixed(3)} · origem ${e.origin} · n=${e.n}` +
          (e.runs > 0 ? ` · runs=${e.runs}` : ''),
      );
      continue;
    }
    linhas.push(`  ${k.padEnd(18)} ${typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}`);
  }
  return linhas;
}

/**
 * Deriva o input do estimador a partir de um RunConfig ja validado. `contestants`
 * so e conhecido depois de gerar as variantes; ate la, use `variantsPerIteration`
 * como aproximacao (tecnicas + base).
 */
export function estimateInputFromConfig(
  config: RunConfig,
  opts: {
    contestantIds?: string[];
    holdoutStages?: number;
    /** Degrau efetivo de cada contestant real (alinhado a `contestantIds`). */
    contestantReasoningLevels?: Array<ReasoningLevel | undefined>;
    /**
     * J6 — painel EFETIVO do júri (ex.: após filtrar membros sem rota ZDR no
     * pré-voo). Ausente = usa `config.decisionJudge.panel`; `[]` = juiz de
     * decisão indisponível (fallback ao painel; zero chamadas de decisão).
     */
    decisionPanel?: readonly string[];
    /** E4 — ruído da F3 para o planejador `sampling.repeats: 'auto'`. */
    repeatsNoise?: RepeatsNoiseInput;
  } = {},
): EstimateInput {
  const judgeModelIds = config.judgeModelIds ?? [];
  const referenceJudging =
    config.referenceJudging ??
    (config.mode !== 'compare' || Boolean(config.competitorConfigs?.length));

  let contestantModelIds: string[];
  let contestantReasoningLevels: Array<ReasoningLevel | undefined>;
  let variantsPerIteration = 0;
  // Mesma prioridade do orquestrador: contestant.reasoningLevel ?? reasoning.competitor.
  const nivelRun = config.reasoning?.competitor;
  if (config.mode === 'compare') {
    contestantModelIds =
      config.competitorConfigs?.map((c) => c.modelId) ?? config.competitorModelIds ?? [];
    contestantReasoningLevels =
      config.competitorConfigs?.map((c) => c.reasoningLevel ?? nivelRun) ??
      contestantModelIds.map(() => nivelRun);
  } else {
    const base = config.basePrompt?.trim() ? 1 : 0;
    const training = config.mode === 'training';
    // IMPL-013: no treino, no maximo 6 tecnicas por iteracao (as demais rodam
    // nas iteracoes seguintes — ver `techniquesForIteration`).
    const tecnicas = Math.min(
      config.techniqueIds?.length ?? 0,
      training ? variantsCapFor(config) : Infinity,
    );
    const manuais = (config.manualVariants ?? []).length;
    // O carry (campeao re-testado verbatim) e um contestant EXTRA em toda
    // iteracao a partir da 2a — a porta pre-iteracao so age nelas.
    const carry = training ? 1 : 0;
    const n =
      opts.contestantIds?.length ??
      Math.max(2, (config.promptOptimization !== false ? tecnicas : manuais) + base) + carry;
    contestantModelIds = Array.from({ length: n }, () => config.contestantModelId);
    contestantReasoningLevels = contestantModelIds.map(() => nivelRun);
    variantsPerIteration = config.promptOptimization !== false ? tecnicas : 0;
  }

  const pinned = config.customStages?.length ?? 0;
  const seed = config.scenarioSeed?.length ?? 0;
  const foundry = config.mode !== 'compare' && config.contestantModelId?.startsWith('azure/');
  const plannedStages = pinned > 0 ? (foundry ? Math.min(pinned, config.stages) : pinned) : Math.max(config.stages, seed);
  // Foundry exige cenários fixos. Dimensione pela maior entrada conhecida
  // (contexto + pergunta e system), com a margem usada na reserva por chamada.
  let ctxInTokens: number | undefined;
  if (foundry && pinned > 0) {
    const system = [config.basePrompt ?? '', ...(config.manualVariants ?? []).map(v => v.systemPrompt)]
      .reduce((max, text) => Math.max(max, guessPromptTokens([{ role: 'system', content: text }])), 0);
    const scenario = config.customStages!.reduce((max, stage) => Math.max(max, guessPromptTokens(buildCaseInput(stage))), 0);
    ctxInTokens = Math.max(DEFAULT_CTX_IN, Math.ceil((system + scenario) * RESERVE_TOKEN_MARGIN));
  }
  let turing: EstimateInput['turing'];
  if (config.decisionJudge?.turing) {
    // O corpo da reserva em decide() inclui state como STRING JSON e o
    // conjunto de perguntas uma vez, independentemente do número de checks.
    const { questions } = config.decisionJudge.turing;
    const blank = countTextTokens(JSON.stringify({ state: '', questions }));
    const maxState = config.customStages?.reduce((max, stage) => Math.max(max,
      countTextTokens(JSON.stringify(turingState(stage.question, '')))), 0) || DEFAULT_CTX_IN;
    turing = {
      questions: Object.keys(questions).length,
      questionTokens: countTextTokens(JSON.stringify(questions)),
      envelopeTokens: blank + maxState,
    };
  }
  // F6 — cenários com rótulo esperado (`expected`): lista pinada, seed ou
  // biblioteca já resolvida em `customStages` pelo comando. Neles o motor não
  // chama juiz nem duelo LLM (ground-truth + oráculo).
  const labeledStages =
    pinned > 0
      ? config.customStages!.filter((s) => s.expected !== undefined).length
      : Math.min(plannedStages, (config.scenarioSeed ?? []).filter((s) => s.expected !== undefined).length);
  // IMPL-013: minibatch sobre TODOS os cenarios planejados (o de treino e menor
  // depois do holdout — teto conservador).
  const reevalStages = config.mode === 'training' ? selectionMinibatchSize(plannedStages) : 0;
  // Datagen so e chamado se o seed nao cobre o alvo e nao ha etapas pinadas.
  const precisaGerar = pinned === 0 && seed < config.stages;

  // Modo agente: numero de execucoes planejadas = contestants x cenarios x
  // repeticoes; teto por execucao = `agent.limits.maxCostUsd` (o schema ja exige
  // o campo em modo agente, entao aqui `undefined` = config invalida / nao caiu
  // por schema).
  const repetitions = config.agent?.repetitions ?? 1;
  // IMPL-013: a re-avaliacao limpa do treino tambem executa o agente (2 x m).
  const agentRuns = config.agent
    ? (contestantModelIds.length * plannedStages + 2 * reevalStages) * repetitions
    : 0;
  const agentMaxCostUsd = config.agent?.limits?.maxCostUsd;
  // IMPL-034: em modo agente (todo contestant e agente), etapa com verify[] nao
  // gera gabarito nem duelo LLM — o oraculo decide.
  const referenceStages =
    config.agent && pinned > 0
      ? config.customStages!.filter((s) => !(s.agentTask?.verify?.length ?? 0)).length
      : undefined;
  // F6 — motor do juiz efetivo (ausente = `decision`, default do produto);
  // `decisionModelId` só importa no motor de decisão.
  const judgeEngine: JudgeEngine = config.judgeEngine === 'llm' ? 'llm' : 'decision';
  // J6 — júri: o painel EFETIVO (`opts.decisionPanel`, ex. pós-LGPD) vence o
  // configurado; `panel[0]` é o modelo principal (o `model` só vale sem júri).
  const painelEfetivo = opts.decisionPanel ?? config.decisionJudge?.panel;
  const painelMembros = painelEfetivo?.map((id) => id.trim()).filter(Boolean);
  const decisionModelId =
    (painelMembros && painelMembros.length > 0 ? painelMembros[0] : config.decisionJudge?.decisionModelId) ??
    DECISION_MODEL_DEFAULT;
  const decisionModelIdFinal = decisionModelId.trim() || DECISION_MODEL_DEFAULT;
  // J8 — sombra do juiz: só entra na estimativa quando o modo é ativo; `off`
  // (default) não cria chave nenhuma e a estimativa fica idêntica à de `main`.
  const shadowMode = config.decisionJudge?.shadow;
  const shadow =
    shadowMode === 'judge-only' || shadowMode === 'pipeline'
      ? {
          mode: shadowMode,
          ...(typeof config.decisionJudge?.shadowRate === 'number'
            ? { rate: config.decisionJudge.shadowRate }
            : {}),
        }
      : undefined;

  return {
    mode: config.mode,
    plannedStages,
    ...(turing ? { turing } : {}),
    ...(ctxInTokens !== undefined && config.mode !== 'compare' ? { ctxInTokens, rewriterBaseTokens: countTextTokens(config.basePrompt ?? '') } : {}),
    ...(config.mode === 'compare' && config.repeats !== undefined ? { repeats: config.repeats } : {}),
    // E4 — `sampling.repeats` em train/vary (compare usa `repeats` e é recusado
    // no parser). O estimador resolve `'auto'` no plano antes de precificar.
    ...(config.mode !== 'compare' && config.sampling?.repeats !== undefined
      ? { samplingRepeats: config.sampling.repeats }
      : {}),
    ...(opts.repeatsNoise !== undefined ? { repeatsNoise: opts.repeatsNoise } : {}),
    ...(typeof config.budgetUsd === 'number' ? { budgetUsd: config.budgetUsd } : {}),
    iterations: config.mode === 'training' ? config.iterations : 1,
    contestantModelIds,
    contestantReasoningLevels: opts.contestantReasoningLevels ?? contestantReasoningLevels,
    datagenModelId: precisaGerar ? config.datagenModelId : undefined,
    referenceModelId: config.referenceModelId ?? judgeModelIds[0],
    judgeModelIds: judgeEngine === 'decision' && referenceJudging
      ? judgeModelIds.filter(id => id !== decisionModelIdFinal)
      : judgeModelIds,
    referenceJudging,
    duels: config.duels !== false,
    finalists: config.finalists ?? 3,
    maxOutputTokens: config.maxOutputTokens ?? 1000,
    judgePasses: config.judgePasses ?? 1,
    optimizerModelId: config.optimizerModelId ?? config.datagenModelId,
    variantsPerIteration,
    holdoutStages: opts.holdoutStages,
    contract: contractEstimateFrom(config, variantsPerIteration),
    // IMPL-113: degraus por papel (previsão de raciocínio da faixa).
    judgeReasoningLevel: config.reasoning?.judge,
    datagenReasoningLevel: config.reasoning?.datagen,
    optimizerReasoningLevel: config.reasoning?.rewriter,
    ...(reevalStages > 0 ? { reevalStages } : {}),
    ...(config.agent ? { agentRuns, agentMaxCostUsd } : {}),
    ...(referenceStages !== undefined ? { referenceStages } : {}),
    ...(config.maxPricePerMTok ? { maxPricePerMTok: config.maxPricePerMTok } : {}),
    labeledStages,
    judgeEngine,
    ...(shadow ? { shadow } : {}),
    ...(judgeEngine === 'decision'
      ? {
          decisionModelId: decisionModelIdFinal,
          ...(painelEfetivo !== undefined
            ? { decisionPanel: painelMembros && painelEfetivo.length > 0 ? painelMembros : [] }
            : {}),
        }
      : {}),
  };
}

/** O que o contrato never-break vai cobrar de cada variante (ver `EstimateInput.contract`). */
function contractEstimateFrom(config: RunConfig, variants: number): EstimateInput['contract'] {
  const c = config.contracts;
  if (!c || variants === 0 || config.mode === 'compare') return undefined;
  const temInvariante = (c.neverBreak ?? []).some((s) => typeof s === 'string' && s.trim());
  // Canario e teste de chat: run de agente pula a camada 3 (contractGate.ts).
  const canarios = config.agent ? [] : (c.canaries ?? []);
  const judgeDiff = temInvariante && c.judgeDiff !== false;
  if (!judgeDiff && canarios.length === 0) {
    // So a camada 1 (local, gratis) — mas a correcao do reescritor ainda pode rodar.
    return { judgeDiff: false, canaryMaxTokens: [] };
  }
  return {
    judgeDiff,
    judgeModelId: config.judgeModelIds?.[0],
    canaryMaxTokens: canarios.map((k) => k.maxTokens ?? CANARY_MAX_TOKENS),
  };
}

/**
 * Estimativa de UMA chamada avulsa, usada pela reserva otimista da porta dura.
 * Grosseira de proposito: so dimensiona o quanto reservar, nunca o que reportar.
 *
 * Preco desconhecido (roteador, "-1") reserva pelo PIOR CASO dos endpoints
 * elegiveis (`worstCasePricing`, limitado por `maxPricePerMTok` quando a run tem
 * teto): antes o -1 entrava direto e a reserva saia NEGATIVA — cada chamada
 * afrouxava a porta dura em vez de aperta-la. Reservar de mais so limita quantas
 * chamadas cabem em voo; o valor real (`usage.cost`) substitui a reserva quando
 * a resposta chega. Fora do catalogo segue 0 (o pre-voo do CLI recusa orcamento
 * com modelo fora do catalogo). Nunca negativo.
 */
export function makeCallEstimator(
  models: OpenRouterModel[],
  opts: { maxPricePerMTok?: PriceCapPerMTok } = {},
): (modelId: string, promptTokens: number, maxTokens: number) => number {
  const idx = indexModels(models);
  let pior: { prompt: number; completion: number } | null | undefined; // preguicoso: so com roteador
  return (modelId, promptTokens, maxTokens) => {
    // IMPL-113: slug vivo — `:batch` (lote, 0,5x) resolve pelo id base.
    const m = resolveModel(idx, modelId);
    if (!m) return 0;
    const v = priceCall(m, promptTokens, maxTokens);
    if (v !== null) return v;
    if (pior === undefined) pior = worstCasePricing(models, opts.maxPricePerMTok);
    return priceTokensOrWorst(m.pricing, promptTokens, maxTokens, pior) ?? 0;
  };
}


// ---------------------------------------------------------------------------
// E1 — custo do plano de rigor (mínimo na 1ª parada × máximo do perfil)
// ---------------------------------------------------------------------------

function fmtUsdRigor(v: number): string {
  if (v === 0) return '$0';
  if (Math.abs(v) < 0.0001) return '<$0.0001';
  if (Math.abs(v) < 1) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

/**
 * Anexa ao plano de rigor o custo MÍNIMO (se a run parar na 1ª parada) e o
 * MÁXIMO (teto do perfil, com as iterações configuradas + holdout), usando o
 * MESMO estimador do pré-voo (`estimateRunCost`). O config deve ser o já
 * RESOLVIDO (`applyRigorPlan`): a estimativa lê cenários/versões/paradas dele.
 *
 * O mínimo usa 1 iteração e o primeiro bloco de seleção (sem reavaliação, que
 * só roda depois do gate passar), mantendo datagen e holdout — é o piso
 * honesto de "para na 1ª parada". O máximo é o teto do perfil completo.
 *
 * Quando `dailyCapUsd` é informado e o máximo passa do teto diário da máquina,
 * o aviso cita o valor do teto e o comando humano `limits set --daily` (subir
 * o teto nunca é automático).
 */
export function attachRigorCost(
  plan: RigorPlan,
  config: RunConfig,
  models: readonly OpenRouterModel[],
  opts: { dailyCapUsd?: number | null } = {},
): RigorPlan {
  if (!plan.active) return plan;
  const holdoutStages = plan.scenarios.holdout;
  const baseInput = estimateInputFromConfig(config, { holdoutStages });
  const maxEst = estimateRunCost(baseInput, models as OpenRouterModel[]);
  const maxUsd = Number(maxEst.high.toFixed(4));

  const firstStop =
    plan.stops.enabled && plan.stops.selection.length > 0
      ? plan.stops.selection[0]!
      : plan.scenarios.selection;
  const minStages = Math.max(1, Math.min(plan.scenarios.total, firstStop));
  const total = Math.max(1, plan.scenarios.total);
  const labeledRatio = Math.max(0, Math.min(1, (baseInput.labeledStages ?? 0) / total));
  const minInput: EstimateInput = {
    ...baseInput,
    plannedStages: minStages,
    iterations: 1,
    ...(baseInput.mode === 'training' ? { reevalStages: 0 } : {}),
    labeledStages: Math.round(minStages * labeledRatio),
    holdoutStages,
  };
  const minEst = estimateRunCost(minInput, models as OpenRouterModel[]);
  const minUsd = Number(minEst.low.toFixed(4));

  const cap = typeof opts.dailyCapUsd === 'number' && Number.isFinite(opts.dailyCapUsd) ? opts.dailyCapUsd : undefined;
  const exceeds = cap !== undefined && maxUsd > cap;
  const warning = exceeds
    ? `o custo máximo do plano (${fmtUsdRigor(maxUsd)}) passa do teto diário da máquina (${fmtUsdRigor(cap!)}); ` +
      'suba o teto com `prompt-builder limits set --daily <usd>` (decisão humana) ou reduza o perfil/escopo'
    : undefined;
  const unpriced = [...new Set([...maxEst.unpricedModelIds, ...minEst.unpricedModelIds])];
  const unknown = [...new Set([...maxEst.unknownPriceModelIds, ...minEst.unknownPriceModelIds])];
  return {
    ...plan,
    cost: {
      minUsd,
      maxUsd,
      ...(cap !== undefined ? { dailyCapUsd: cap } : {}),
      ...(exceeds ? { exceedsDailyCap: true } : {}),
      ...(warning ? { warning } : {}),
      ...(unpriced.length > 0 ? { unpricedModelIds: unpriced } : {}),
      ...(unknown.length > 0 ? { unknownPriceModelIds: unknown } : {}),
    },
  };
}
