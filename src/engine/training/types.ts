// F4 — COSTURAS DO TREINADOR: tipos puros (rodam igual no Node e no navegador).
//
// Duas costuras abrem o laço de treino para as trilhas seguintes sem mudar o
// comportamento de hoje:
//
//   • `CandidateSource` — DE ONDE VÊM OS CANDIDATOS. Recebe o campeão, as
//     lições, os itens rotulados de TREINO, o nº de vagas e a semente, e
//     devolve rascunhos de competidor. `techniques` embrulha o rodízio + o
//     reescritor atuais; P1 (`demos`) e P2 (`failures`) registram fontes novas
//     no registro (`registry.ts`) sem tocar no trainer.
//
//   • `SelectionPolicy` — COMO SE DECIDE A PROMOÇÃO. O plano é uma lista de
//     BLOCOS de cenários; a execução em blocos é a costura do orquestrador
//     (F5). Depois de cada bloco o laço chama `decide`, que devolve `continue`,
//     `promote` ou `stop` e pode listar candidatos a retirar (`drop`). A
//     política `fixed-n` embrulha o fluxo atual (bloco único → `pickWinner` →
//     reavaliação limpa); E2/E3 registram `sequential`/`race` aqui.
//
// As implementações recebem o gateway por injeção (`CandidateSourceInput.gateway`
// e as dependências da sessão) em vez de buscar estado global; o que é puro
// mora em `src/engine/training/` (fonte única) e só a cola que roda a sessão
// (storage, UUID, ledger) fica espelhada nos dois trainers.
//
// ⚠️ Campo novo em `SelectionDecision`/`SelectionEvidence` é ADITIVO: quem
// implementa uma política nova (E2/E3) pode ignorar os que não usa.

import type {
  Contestant,
  IterationGate,
  OpenRouterModel,
  ReasoningLevel,
  RunCtx,
  RunRecord,
  StageSpec,
  TrainingConfig,
  Verdict,
} from '../../types.js';
import type { OpenRouterGateway } from '../../openrouter.js';
import type { LabeledScenario, TargetModelInfo } from '../../techniques.js';
import type { BlockStageLike } from '../blockPolicy.js';
import type { HoldoutRoles } from '../holdoutPlan.js';

// ---------------------------------------------------------------------------
// Fonte de candidatos
// ---------------------------------------------------------------------------

/** Campeão corrente do treino (prompt + rótulo + id na última run). */
export interface CandidateChampion {
  contestantId: string;
  systemPrompt: string;
  label: string;
}

/**
 * Entrada de `CandidateSource.propose`. Contém o mínimo pedido pelo ROADMAP —
 * campeão, lições, itens rotulados de TREINO, nº de vagas e seed — mais o
 * contexto injetado para a fonte conseguir trabalhar (config, gateway, chave,
 * ledger, catálogo e cenários de treino).
 *
 * `seed` é a semente determinística da SESSÃO (deriva do id da sessão) e é a
 * mesma que o rodízio atual de técnicas usa: fontes que sorteiam algo devem
 * derivar por (seed, iteration, …) para continuarem reprodutíveis.
 */
export interface CandidateSourceInput {
  /** Iteração 0-based. */
  iteration: number;
  /** Total de iterações da sessão (informativo). */
  iterations: number;
  /** Vagas de candidato desta fonte nesta iteração (derivadas do teto de variantes). */
  slots: number;
  /** Semente determinística da sessão (a mesma do rodízio de técnicas). */
  seed: number;
  /** Campeão atual (ausente na iteração 0, antes de qualquer promoção). */
  champion?: CandidateChampion;
  /**
   * Base de DERIVAÇÃO das variantes: na iteração 0 é o `basePrompt` da sessão;
   * nas demais é o pai amostrado do pool (Pareto) ou o campeão. Para multi-prompt
   * é o texto do fragmento-alvo.
   */
  basePrompt?: string;
  /**
   * Se a iteração deve incluir o controle `original` (o `basePrompt` do usuário
   * rodando verbatim). A fonte `techniques` o embrulha junto com o `carry`; as
   * demais decidem o que devolver.
   */
  includeOriginal: boolean;
  /**
   * Lições da iteração (dossiê GEPA já renderizado; com reflexão LLM quando a
   * sessão pede e há dossiê). Vazio/ausente = sem lições nesta iteração.
   */
  lessons?: string;
  /**
   * Itens ROTULADOS de TREINO (âncora humana; holdout e guarda fora) — o mesmo
   * pool que a técnica `fewshot`/demos consome. Nunca contém cenário de holdout.
   */
  labeledScenarios: LabeledScenario[];
  /** Cenários de treino da iteração (specs pinadas; vazio na iteração 0 quando ainda não congelaram). */
  trainScenarios: StageSpec[];
  /** Run anterior (visão de seleção) — matéria-prima de falhas/lições das fontes. */
  previousRun?: RunRecord;
  /** Configuração da sessão. */
  config: TrainingConfig;
  /** Dependências injetadas: chave, gateway e sink/ledger da sessão. */
  apiKey: string;
  /** Gateway do motor (injetado; testes passam o falso por `setDefaultGateway`). */
  gateway: OpenRouterGateway;
  ctx?: RunCtx;
  /** Catálogo quente (preço/capacidades; já carregado pelo trainer). */
  catalog: OpenRouterModel[];
  /** Capacidades do modelo sob teste (catálogo; `reasoning.mandatory` etc.). */
  targetModel?: TargetModelInfo;
}

/**
 * Rascunho de candidato devolvido por uma fonte. O trainer completa `modelId`
 * e o que faltar (`id` automático `c0`, `c1`, …) e grava a origem (`source` e
 * `meta`) no competidor — exceto para a fonte `techniques`, que mantém o record
 * de hoje (`techniqueId` já é a origem).
 */
export interface CandidateDraft {
  /** Id explícito (ex.: `original`, `carry`, `v0`); ausente = o trainer atribui `c0`, `c1`, … */
  id?: string;
  label: string;
  systemPrompt: string;
  /** Multi-prompt: texto do fragmento evoluído (`systemPrompt` é a composição). */
  promptFragment?: string;
  /** Técnica da biblioteca que gerou o candidato (ausente = verbatim/controle). */
  techniqueId?: string;
  isOriginal?: boolean;
  parentContestantId?: string;
  temperature?: number;
  reasoningLevel?: ReasoningLevel;
  runner?: 'chat' | 'agent';
  /** Origem declarada pela fonte (default: id da fonte, para fontes ≠ `techniques`). */
  source?: string;
  /** Metadados livres da fonte (persistidos em `Contestant.candidateMeta`). */
  meta?: Record<string, unknown>;
}

/** Fonte de candidatos registrável (`techniques` é o default; P1/P2 registram as novas). */
export interface CandidateSource {
  readonly id: string;
  propose(input: CandidateSourceInput): Promise<CandidateDraft[]>;
}

// ---------------------------------------------------------------------------
// Política de seleção
// ---------------------------------------------------------------------------

/** Entrada de `SelectionPolicy.plan`. `stageCount` é o nº de etapas da run de seleção. */
export interface SelectionPlanInput {
  iteration: number;
  iterations: number;
  stageCount: number;
  /** Ids dos competidores da iteração, na ordem (inclui a régua, quando houver). */
  candidateIds: string[];
  /** Régua da iteração: `original` na iteração 0; `carry` nas demais. */
  controlId: string;
  config: TrainingConfig;
  /** Campeão corrente (ausente na iteração 0 sem base promovida). */
  champion?: CandidateChampion;
  /**
   * D4 — índices (na ordem das etapas da run) dos cenários de SELEÇÃO da
   * iteração 0 quando o split NÃO é o posicional (pinned/by:'date'). Sem o
   * campo, as políticas usam o `splitHoldout` de hoje.
   */
  selectionIndices?: readonly number[];
}

/**
 * Plano de avaliação: blocos de ÍNDICES de etapa (0..stageCount−1). A união
 * dos blocos tem de particionar todas as etapas exatamente uma vez (validação
 * em `validateBlockPlan` do orquestrador/F5). A ideia é que `fixed-n` devolva um
 * bloco só (`[todos]`) e a sequencial da E2 devolva as paradas.
 */
export interface SelectionPlan {
  blocks: number[][];
}

/** Decisão da política para UM bloco (fase `block`) ou para a run completa (fase `final`). */
export interface SelectionDecision {
  action: 'continue' | 'promote' | 'stop';
  /**
   * Ids de competidor que NÃO rodam nos blocos seguintes (eliminação). O
   * orquestrador (F5) aplica `drop` e marca as células seguintes como
   * `skipped: 'eliminated'`.
   */
  drop?: string[];
  /** Quando `promote`: id do candidato que passou no gate e será reavaliado. */
  candidateId?: string;
  /** Melhor candidato ranqueado (mesmo quando o gate segurou) — alimenta o platô/lições. */
  bestId?: string;
  /** Régua usada na comparação (informativo; o trainer usa a sua). */
  controlId?: string;
  /** Ganho BRUTO do melhor sobre a régua (p.p.; 0 sem par). */
  gain?: number;
  /** Gate auditável (`pickWinner`) — vai para `bestPromptByIteration[].gate`. */
  gate?: IterationGate;
  /** Motivo curto para log/record (ex.: `no-gain`, `futility`, `held`). */
  reason?: string;
  /** Metadados livres da política (E2 grava o estado das paradas; E3 a corrida). */
  meta?: Record<string, unknown>;
}

/**
 * Evidência entregue a `SelectionPolicy.decide`.
 *
 * `phase: 'block'` — chamada pelo adaptador de blocos do trainer DENTRO do
 * orquestrador (F5), depois de um bloco que ainda tem blocos seguintes. Nesta
 * fase os estágios futuros já têm `spec` mas ainda não têm veredito; os
 * `completedStages` dizem o que já foi revelado.
 *
 * `phase: 'final'` — chamada pelo trainer DEPOIS que a run de seleção termina
 * (inclusive as finais/duelos e os agregados da run). É a chamada que decide a
 * promoção; é a mesma evidência que o fluxo antigo via ao chamar `pickWinner`
 * (inclui `duels`/`placement` e o `judgeScoreByContestant` da run completa).
 */
export interface SelectionEvidence {
  phase: 'block' | 'final';
  blockIndex: number;
  blocksTotal: number;
  /** Índices das etapas do bloco que acabou de terminar. */
  blockStages: number[];
  /** Índices de todas as etapas COMPLETAS até aqui (ordem crescente). */
  completedStages: number[];
  /**
   * Estágios BRUTOS da run (ordem do record): na fase `final` é `run.stages`
   * inteiro (com `duels` e respostas); na fase `block` são os estágios vivos do
   * record até aqui. Inclui `responses`, `duels` e `security` (F5).
   * ⚠️ Na fase `block` são referências VIVAS do record: consuma na hora (é
   * síncrono) — não guarde para depois da run; snapshots devem ser copiados.
   */
  stages: readonly BlockStageLike[];
  /** Competidores da iteração (na ordem original; `eliminatedContestantIds` diz quem saiu). */
  contestants: readonly Contestant[];
  /** Notas por cenário (índice da etapa) e competidor das etapas completas. */
  verdictByScenario: Record<number, Record<string, Verdict>>;
  scoreByScenario: Record<number, Record<string, number>>;
  scoreByContestant: Record<string, number>;
  scenariosByContestant: Record<string, number>;
  eliminatedContestantIds: string[];
  spentUsd: number;
  /** Contexto da iteração/sessão. */
  iteration: number;
  controlId: string;
  config: TrainingConfig;
  minGain?: number;
  contractsActive: boolean;
  /** Plano de blocos da iteração (o mesmo que o orquestrador executou). */
  plan: SelectionPlan;
  /** Decisões já tomadas nos blocos anteriores (vazio na fase `final` de um bloco único). */
  decisions: readonly SelectionDecision[];
  /** Cenários pinados/treino já decididos (i>0; na i=0 a fase `final` traz o split calculado). */
  pinnedStages?: readonly StageSpec[];
  /** Fatia de holdout já decidida (na i=0 a fase `final` traz a fatia já sem demos). */
  holdoutStages?: readonly StageSpec[];
  /**
   * D4 — papéis do split pinado (mapa id→papel lido de `holdout-split.json`):
   * na i=0 o gate da parada recalcula o split com o MESMO mapa do treinador.
   */
  holdoutRoles?: HoldoutRoles;
  /** D4 — índices de seleção da iteração 0 (split pinado/por data; ausente = posicional). */
  selectionIndices?: readonly number[];
}

/** Política de seleção registrável (`fixed-n` é o default; E2/E3 registram as novas). */
export interface SelectionPolicy {
  readonly id: string;
  plan(input: SelectionPlanInput): SelectionPlan;
  decide(evidence: SelectionEvidence): SelectionDecision;
}

/** Config mínima que os seletores do registro leem (candidates/sampling/rigor). */
export type TrainingSeamConfig = Pick<TrainingConfig, 'candidates' | 'sampling' | 'rigor'> | undefined;

/** Registro de fonte: a fonte + seletor opcional (quando casa, entra no lugar da lista configurada). */
export interface CandidateSourceRegistration {
  source: CandidateSource;
  select?: (config: TrainingSeamConfig) => boolean;
}

/** Registro de política: a política + seletor opcional (default = sempre). */
export interface SelectionPolicyRegistration {
  policy: SelectionPolicy;
  select?: (config: TrainingSeamConfig) => boolean;
}
