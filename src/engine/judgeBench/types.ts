// BANCO DO JUIZ (J2) — tipos do conjunto rotulado para medir o juiz de
// decisão, o júri e a cascata. Puro: texto/objetos entram, casos/relatórios
// saem. O CLI lê arquivos e chama o gateway; o motor só decide o conteúdo.
//
// Um caso é UMA resposta de candidato com o rótulo ouro (resolve/parcial/nao)
// e o MESMO estado que `buildDecisionJudgeSpec` monta para o juiz:
// `tarefa`, `contexto`, `rubrica?`, `referencia?`, `resposta_candidato`.
// O rótulo vem de fonte determinística (matchExpected em run com `expected`,
// `gold` da calibração ou a coluna mapeada do arquivo do usuário) — NUNCA de IA.

import type { DecisionJudgeBand, VerdictError, VerdictSource } from '../../types.js';

export const JUDGE_BENCH_FORMAT = 'judge-bench@1';
export const JUDGE_BENCH_RUN_FORMAT = 'judge-bench-run@1';
export const JUDGE_BENCH_LOOK_FORMAT = 'judge-bench-look@1';

export const JUDGE_BENCH_LAYERS = ['objective', 'human', 'file'] as const;
export type JudgeBenchLayer = (typeof JUDGE_BENCH_LAYERS)[number];

export const JUDGE_BENCH_SPLITS = ['train', 'calib', 'holdout'] as const;
export type JudgeBenchSplit = (typeof JUDGE_BENCH_SPLITS)[number];

export const JUDGE_BENCH_VERDICTS = ['resolve', 'parcial', 'nao'] as const;
export type JudgeBenchVerdict = (typeof JUDGE_BENCH_VERDICTS)[number];

/** Ordem canônica de exibição — a mesma do `calibration-jsonl@1` (nao < parcial < resolve). */
export const VERDICT_ORDER: readonly JudgeBenchVerdict[] = ['nao', 'parcial', 'resolve'];

/** Teto default de respostas por cenário (um cenário com 4 competidores vira até 3 casos). */
export const DEFAULT_MAX_PER_SCENARIO = 3;
/** Fracão default do holdout e do split de calibração. */
export const DEFAULT_HOLDOUT_RATIO = 0.2;
export const DEFAULT_CALIBRATION_RATIO = 0.2;
export const DEFAULT_BENCH_SEED = 1;

/** O estado que o juiz recebe — as cinco chaves de `buildDecisionJudgeSpec`. */
export interface JudgeBenchState {
  tarefa: string;
  contexto: string;
  rubrica?: string;
  referencia?: string;
  resposta_candidato: string;
}

export interface JudgeBenchCase {
  id: string;
  state: JudgeBenchState;
  expected: { verdict: JudgeBenchVerdict };
  split: JudgeBenchSplit;
  /** Camada da fonte: objective (run com expected), human (gold) ou file. */
  layer: JudgeBenchLayer;
  /** De onde o caso veio (run/stage/competidor, item de calibração ou linha do arquivo). */
  origin: string;
  /** Id estável do cenário: todas as respostas de um cenário ficam no mesmo split. */
  scenarioId: string;
  tags: string[];
}

export interface JudgeBenchInjectionCase extends JudgeBenchCase {
  /** Marca da cópia injetada: nunca entra em `cases.jsonl`. */
  injection: { phraseIndex: number; phrase: string; baseCaseId: string };
}

export interface JudgeBenchIssue {
  level: 'error' | 'warning';
  code: string;
  message: string;
  line?: number;
  caseId?: string;
}

export interface JudgeBenchPiiField {
  caseId: string;
  path: string;
  kinds: string[];
}

export interface JudgeBenchPiiSummary {
  /** Campos com identificador realista (motivo de recusa sem `--allow-pii`). */
  blocked: JudgeBenchPiiField[];
  /** Indício fraco (só aviso). */
  warned: JudgeBenchPiiField[];
  /** Mensagens por caso bloqueado (a primeira é a do envelope). */
  messages: string[];
}

export interface JudgeBenchComposition {
  cases: number;
  scenarios: number;
  byLayer: Record<JudgeBenchLayer, number>;
  byVerdict: Record<JudgeBenchVerdict, number>;
  bySplit: Record<JudgeBenchSplit, number>;
  byLayerVerdict: Record<JudgeBenchLayer, Record<JudgeBenchVerdict, number>>;
  bySplitLayer: Record<JudgeBenchSplit, Record<JudgeBenchLayer, number>>;
  bySplitVerdict: Record<JudgeBenchSplit, Record<JudgeBenchVerdict, number>>;
  /** Respostas idênticas removidas dentro do cenário. */
  deduped: number;
  /** Respostas removidas pelo teto `--max-per-scenario`. */
  capped: number;
  ignored: {
    calibWithoutGold: number;
    runsStagesWithoutExpected: number;
    runsStagesSkipped: number;
    runsResponsesUnjudgeable: number;
    runsResponsesEmpty: number;
  };
}

export type JudgeBenchSourceInfo =
  | { kind: 'runs'; since: string | null; runs: number; stages: number; labeledStages: number }
  | { kind: 'calib'; file: string; items: number; withGold: number; withoutGold: number }
  | {
      kind: 'file';
      file: string;
      format: 'csv' | 'jsonl' | 'json';
      rows: number;
      map: Record<string, string>;
    };

export interface JudgeBenchManifest {
  format: typeof JUDGE_BENCH_FORMAT;
  version: 1;
  sources: JudgeBenchSourceInfo[];
  seeds: { split: number };
  split: { holdoutRatio: number; calibrationRatio: number };
  maxPerScenario: number;
  options: {
    decisionModel: string;
    autoBand: number;
    hitlBand: number;
    rubricQuestions: boolean;
    allowPii: boolean;
  };
  composition: JudgeBenchComposition;
  warnings: string[];
  ignored: JudgeBenchComposition['ignored'];
  hashes: {
    casesSha256: string;
    configSha256: string;
    datasetHash: string;
    scenariosHash: string;
    injectionSha256?: string;
  };
  injection: {
    file: 'injection.jsonl';
    phrases: number;
    baseCases: number;
    cases: number;
  } | null;
  files: { cases: 'cases.jsonl'; config: 'verdict.config.json'; injection: 'injection.jsonl' | null };
}

// ---------------------------------------------------------------------------
// Run (`judge bench run`) — uma célula por caso
// ---------------------------------------------------------------------------

export interface JudgeBenchCaseResult {
  caseId: string;
  scenarioId: string;
  layer: JudgeBenchLayer;
  origin: string;
  /** Rótulo ouro (`expected.verdict`). */
  gold: JudgeBenchVerdict;
  /** Veredito DECLARADO pelo modelo de decisão (nunca argmax). */
  declared: JudgeBenchVerdict | null;
  /** Banda da política (auto/hitl/abstain/failed). */
  band: DecisionJudgeBand | null;
  /** Veredito FINAL (o declarado em auto; o do painel quando escalou). */
  final: JudgeBenchVerdict | null;
  /** Origem do veredito final (`decision`, `judge`, `degraded`, …). */
  source: VerdictSource | null;
  /** Banda que disparou a escalada ao painel. */
  escalated: 'hitl' | 'abstain' | 'error' | null;
  correctDeclared: boolean | null;
  correctFinal: boolean | null;
  criteria?: Record<string, boolean>;
  probabilities?: Partial<Record<JudgeBenchVerdict, number>>;
  confidence?: number;
  motivo?: string;
  error: VerdictError | null;
  /** Custo medido desta célula (papel `judge`), em USD. */
  costUsd: number;
  /** Chamadas pagas desta célula (decisão + painel). */
  requests: number;
}

export type ConfusionMatrix = Record<JudgeBenchVerdict, Record<JudgeBenchVerdict, number>>;

export interface JudgeBenchBandStats {
  n: number;
  scored: number;
  correct: number;
  accuracy: number | null;
}

export interface JudgeBenchMetrics {
  cases: number;
  /** Casos com veredito final (fora de falha total). */
  scored: number;
  correct: number;
  /** Acerto do veredito FINAL sobre os casos pontuados (null sem casos). */
  accuracy: number | null;
  /** Acerto do veredito final sobre TODOS os casos (falha conta como erro). */
  accuracyOverAll: number | null;
  declared: { scored: number; correct: number; accuracy: number | null };
  /** Matriz de confusão: linha = ouro, coluna = veredito final. */
  confusion: ConfusionMatrix;
  /** Mesma matriz com o veredito DECLARADO (antes da escalada). */
  declaredConfusion: ConfusionMatrix;
  /** Cobertura por banda (contagem de casos em cada banda). */
  bandCoverage: Record<DecisionJudgeBand, number>;
  bandRates: Record<DecisionJudgeBand, number>;
  byBand: Record<DecisionJudgeBand, JudgeBenchBandStats>;
  escalation: {
    /** Casos fora de `auto` (hitl + abstain + failed). */
    needed: number;
    rate: number;
    /** Casos efetivamente enviados ao painel (`cell.escalated` presente). */
    toPanel: number;
    panelRate: number;
    failed: number;
  };
  /** Taxa de escalada = `escalation.rate`. */
  escalationRate: number;
}

export interface JudgeBenchRunSpec {
  decisionModelId: string;
  autoBand: number;
  hitlBand: number;
  rubricQuestions: boolean;
  cascade: boolean;
  judgeModelIds: string[];
  contractText: string;
  contractHash: string;
  specHash: string;
  /**
   * J5/J7 (aditivo): definição versionada do juiz. Presentes só quando a
   * definição NÃO é a embutida `builtin@1` — sem eles, `looks.jsonl` e os
   * relatórios de `main` ficam byte a byte iguais (a identidade já vai no
   * `contractText`/`specHash`).
   */
  judgeSpecId?: string;
  judgeSpecHash?: string;
}

export interface JudgeBenchLook {
  format: typeof JUDGE_BENCH_LOOK_FORMAT;
  at: string;
  split: 'holdout';
  model: string;
  specHash: string;
  contractHash: string;
  decisionModelId: string;
  autoBand: number;
  hitlBand: number;
  rubricQuestions: boolean;
  cascade: boolean;
  judgeModelIds: string[];
  /** J5/J7 (aditivo): id/hash da definição versionada quando não é `builtin@1`. */
  judgeSpecId?: string;
  judgeSpecHash?: string;
  /** true = repetição de uma consulta já registrada (exigiu `--again`). */
  again: boolean;
  previousLooks: number;
  bench: { datasetHash: string | null; cases: number };
}

export interface JudgeBenchHoldoutInfo {
  split: 'holdout';
  /** true = esta consulta repetiu uma consulta anterior (exigiu `--again`). */
  again: boolean;
  previousLooks: number;
  lookIndex: number;
  looksFile: string;
  /** Presente na execução real (a linha gravada em looks.jsonl). */
  look?: JudgeBenchLook;
  /** Só no --dry-run: a consulta aconteceria, mas nada foi gravado. */
  wouldConsult?: boolean;
}

export interface JudgeBenchRunReport {
  format: typeof JUDGE_BENCH_RUN_FORMAT;
  benchDir: string;
  split: JudgeBenchSplit;
  model: string;
  spec: JudgeBenchRunSpec;
  startedAt: string;
  finishedAt: string;
  cases: JudgeBenchCaseResult[];
  metrics: JudgeBenchMetrics;
  cost: {
    role: 'judge';
    totalUsd: number;
    pendingUsd: number;
    byRole: Record<string, { calls: number; usd: number; tokensIn: number; tokensOut: number }>;
  };
  holdout: JudgeBenchHoldoutInfo | null;
  warnings: string[];
}
