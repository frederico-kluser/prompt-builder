// Tipos do laboratório do gate em escala (F1 do ROADMAP).
//
// O laboratório é o árbitro de toda regra estatística do roadmap: o gerador de
// sessão, o desenho do gate (`GateDesign`) e as métricas por célula vivem em
// `src/engine/gateLab/` — puro, sem dependência de teste — para o planejador da
// E1 (e as políticas da E2/E3) chamarem em tempo de execução.

import type { PairScore } from '../../stats.js';
import type { HoldoutStrength } from '../../holdout.js';

/** Escala de vereditos do gerador: binária (`resolve`/`nao`) ou ternária (+`parcial`). */
export type VerdictMode = 'binary' | 'ternary';

/**
 * Parâmetros explícitos do gerador de sessão. Ausentes = defaults do laboratório
 * (ver `session.ts`): K = 3, 1 variante com efeito, +10 p.p., base 79%,
 * troca teste-reteste 6,4%, holdout 0,3, vereditos binários.
 */
export interface LabSessionSpec {
  /** Total de cenários da sessão (SELEÇÃO + HOLDOUT), como em `splitHoldout`. */
  n: number;
  /** Nº de variantes (candidatas) por iteração, K. */
  K: number;
  /** Quantas das primeiras variantes têm o efeito real (`deltaPp`); 0 = H0. */
  effectVariants?: number;
  /** Efeito real em p.p. sobre o score esperado (hiato observado), ≥ 0. */
  deltaPp?: number;
  /** Acerto médio OBSERVADO da base (score médio, 0–1): 0,79 na grade §1. */
  baseAccuracy?: number;
  /**
   * Taxa de troca teste-reteste: fração de vereditos que MUDA entre duas
   * execuções do mesmo prompt (0,064 na grade §1). O ruído por execução é
   * derivado dela para que a discordância entre duas execuções seja exatamente
   * este valor.
   */
  retestFlip?: number;
  /** Fração reservada para holdout, com a mesma regra de `splitHoldout` (default 0,3). */
  holdoutRatio?: number;
  /** Vereditos binários (`resolve`/`nao`) ou ternários (`resolve`/`parcial`/`nao`). */
  verdicts?: VerdictMode;
  /** Semente explícita; ausente = derivada dos parâmetros da sessão. */
  seed?: number;
}

/** `LabSessionSpec` com defaults aplicados e validados. */
export interface ResolvedLabSessionSpec {
  n: number;
  K: number;
  effectVariants: number;
  deltaPp: number;
  baseAccuracy: number;
  retestFlip: number;
  holdoutRatio: number;
  verdicts: VerdictMode;
  seed: number;
}

/**
 * Notas reveladas de UM cenário numa execução. O desenho recebe as notas
 * cenário a cenário — controle e candidatas na ordem de `candidateIds`.
 */
export interface ScenarioReveal {
  /** Índice do cenário na sessão (0..n−1). */
  scenario: number;
  /** Score do controle (0–1) nesta execução. */
  control: PairScore;
  /** Score de cada candidata (mesma ordem de `candidateIds`). */
  candidates: readonly PairScore[];
}

/**
 * Fonte de notas reveladas. A execução dos cenários é sempre NOVA: cada chamada
 * de `reveal` redesenha o ruído de execução (teste-reteste) de controle e
 * candidatas; os vereditos latentes de cada prompt ficam fixos na sessão.
 */
export interface RevealSource {
  /** Total de cenários da sessão. */
  readonly n: number;
  readonly controlId: string;
  readonly candidateIds: readonly string[];
  /** Cenários de SELEÇÃO (fora do holdout), na ordem da sessão. */
  readonly selectionScenarios: readonly number[];
  /** Cenários de HOLDOUT (vazio quando abaixo do piso de 10 — `splitHoldout`). */
  readonly holdoutScenarios: readonly number[];
  /** Semente do ensaio (para desenhos que sorteiam cenários ou subconjuntos). */
  readonly seed: number;
  /**
   * Executa os cenários `indices` (uma execução NOVA, vereditos redesenhados) e
   * revela as notas cenário a cenário; devolve-as alinhadas aos índices.
   */
  reveal(indices: readonly number[], onReveal?: (reveal: ScenarioReveal) => void): ScenarioReveal[];
}

/** Decisão de um desenho de gate para UM ensaio. */
export interface GateDecision {
  /** `promote` = promoção (passou no gate e na re-avaliação); `hold` = fica o controle; `inconclusive`. */
  decision: 'promote' | 'hold' | 'inconclusive';
  /** Passou no gate estatístico (antes da re-avaliação limpa). Default: `decision === 'promote'`. */
  passedGate?: boolean;
  /** Passou na re-avaliação limpa (promoção confirmada). Default: `passedGate`. */
  passedReeval?: boolean;
  /** Validado em holdout intocado (o único que libera a palavra "validado"). Default: false. */
  validated?: boolean;
  /** Nº de cenários DISTINTOS consumidos pelo desenho neste ensaio. */
  nUsed: number;
  /** p reportado pelo desenho (unilateral); `null` quando não há p. */
  pReported: number | null;
  /** Candidata promovida (ausente/null = o controle permanece). */
  selectedId?: string | null;
  /**
   * Ganho reportado em p.p. pelo desenho (de dado que não participou da
   * escolha: re-avaliação/holdout). `null` = nenhum ganho reportado.
   */
  reportedGainPp?: number | null;
  /** Detalhes de auditoria (opcionais, não interpretados pelas métricas). */
  details?: Record<string, unknown>;
}

/**
 * Interface de um desenho de gate. Recebe as notas reveladas cenário a cenário
 * (`RevealSource`) e devolve decisão, n usado e p reportado.
 *
 * Implementações: `fixed-n` (o desenho de hoje, em `designs.ts`). Os desenhos
 * futuros (paradas sequenciais da E2, corrida de candidatos da E3) implementam
 * esta mesma interface — o laboratório e o planejador não mudam.
 */
export interface GateDesign {
  readonly id: string;
  run(source: RevealSource): GateDecision;
}

/** Sessão gerada: notas sob demanda + a partição de holdout + a verdade (só o harness lê). */
export interface LabSession extends RevealSource {
  readonly spec: ResolvedLabSessionSpec;
  readonly split: {
    selection: number[];
    holdout: number[];
    strength: HoldoutStrength;
  };
  /** Ganho verdadeiro esperado (p.p.) de cada participante (controle = 0). */
  readonly trueEffectPp: Readonly<Record<string, number>>;
}

/** Especificação de UMA célula da grade simulada. */
export interface LabCellSpec extends LabSessionSpec {
  /** Nº de ensaios independentes da célula. */
  trials: number;
}

/** Resultado de UM ensaio (auditoria e testes). */
export interface LabTrialResult {
  /** Decisão crua do desenho. */
  decision: GateDecision;
  passedGate: boolean;
  passedReeval: boolean;
  validated: boolean;
  nUsed: number;
  pReported: number | null;
  selectedId: string | null;
  /** Ganho reportado (p.p.) ou `null`. */
  reportedGainPp: number | null;
  /** Ganho verdadeiro (p.p.) da candidata selecionada (0 quando o controle permanece). */
  trueGainPp: number;
}

/** Métricas de UMA célula (determinísticas; sem tempo de execução no JSON). */
export interface LabCellResult {
  design: string;
  n: number;
  K: number;
  effectVariants: number;
  deltaPp: number;
  baseAccuracy: number;
  retestFlip: number;
  holdoutRatio: number;
  verdicts: VerdictMode;
  trials: number;
  /** Semente da célula (derivada dos parâmetros quando não explícita). */
  seed: number;
  /** `true` = H0 (nenhuma variante com efeito): as taxas são de promoção FALSA. */
  h0: boolean;
  gateCount: number;
  reevalCount: number;
  validatedCount: number;
  /** P(passa no gate). Sob H0: promoção falsa no gate. */
  pGate: number;
  /** Limite superior de Wilson 95% de `pGate`. */
  pGateUpper95: number;
  /** P(passa no gate E na re-avaliação limpa). */
  pReeval: number;
  /** P(validado em holdout intocado). */
  pValidated: number;
  /** Limite superior de Wilson 95% de `pValidated`. */
  pValidatedUpper95: number;
  /** Promoção falsa sob H0 (= `pGate` em célula H0; `null` em H1). */
  falsePromotionRate: number | null;
  /** Limite superior de Wilson 95% da promoção falsa no gate (só H0). */
  falsePromotionUpper95: number | null;
  /** Validado sob H0 (= `pValidated` em célula H0; `null` em H1). */
  falseValidatedRate: number | null;
  /** N médio usado pelo desenho (cenários distintos consumidos). */
  meanNUsed: number;
  /** Viés médio do ganho reportado (reportado − verdadeiro) nos ensaios com promoção; `null` sem promoção. */
  biasReportedPp: number | null;
  /** Erro-padrão Monte Carlo do viés acima (0 sem promoção). */
  biasReportedSe: number;
  /** Ganho médio reportado nos ensaios com promoção; `null` sem promoção. */
  meanReportedGainPp: number | null;
  /** Ganho verdadeiro médio da selecionada nos ensaios com promoção; `null` sem promoção. */
  meanTrueGainPp: number | null;
}
