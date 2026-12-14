// BANCO DO JUIZ — livro de consultas ao holdout (`looks.jsonl`).
//
// Protocolo: cada `judge bench run --split holdout` registra UMA linha; a
// segunda consulta com o mesmo modelo e a mesma spec exige `--again` e fica
// marcada como repetição. O holdout é a única medida limpa do juiz — olhar
// duas vezes sem declarar invalida o teste.
//
// Puro: o CLI lê/grava o arquivo; aqui só se interpreta e decide quem já olhou.

import {
  JUDGE_BENCH_LOOK_FORMAT,
  type JudgeBenchLook,
  type JudgeBenchRunSpec,
} from './types.js';

export interface ParsedLooks {
  looks: JudgeBenchLook[];
  errors: { line: number; message: string }[];
}

function asNumber(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function asBool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

/** Lê `looks.jsonl`: uma linha JSON por consulta; linha malformada vira erro com linha. */
export function parseLooksJsonl(text: string): ParsedLooks {
  const looks: JudgeBenchLook[] = [];
  const errors: ParsedLooks['errors'] = [];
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
    if (o.split !== 'holdout') {
      errors.push({ line, message: `split "${String(o.split)}" inválido em looks.jsonl (esperado holdout)` });
      return;
    }
    if (typeof o.model !== 'string' || !o.model.trim() || typeof o.specHash !== 'string' || !o.specHash.trim()) {
      errors.push({ line, message: 'linha sem model/specHash' });
      return;
    }
    looks.push({
      format: JUDGE_BENCH_LOOK_FORMAT,
      at: typeof o.at === 'string' ? o.at : '',
      split: 'holdout',
      model: o.model.trim(),
      specHash: o.specHash.trim(),
      contractHash: typeof o.contractHash === 'string' ? o.contractHash : '',
      decisionModelId: typeof o.decisionModelId === 'string' ? o.decisionModelId : o.model.trim(),
      autoBand: asNumber(o.autoBand, 0.9),
      hitlBand: asNumber(o.hitlBand, 0.5),
      rubricQuestions: asBool(o.rubricQuestions, true),
      cascade: asBool(o.cascade, false),
      judgeModelIds: Array.isArray(o.judgeModelIds) ? o.judgeModelIds.filter((x): x is string => typeof x === 'string') : [],
      ...(typeof o.judgeSpecId === 'string' && o.judgeSpecId.trim() ? { judgeSpecId: o.judgeSpecId.trim() } : {}),
      ...(typeof o.judgeSpecHash === 'string' && o.judgeSpecHash.trim() ? { judgeSpecHash: o.judgeSpecHash.trim() } : {}),
      again: asBool(o.again, false),
      previousLooks: asNumber(o.previousLooks, 0),
      bench: {
        datasetHash:
          o.bench && typeof o.bench === 'object' && typeof (o.bench as { datasetHash?: unknown }).datasetHash === 'string'
            ? (o.bench as { datasetHash: string }).datasetHash
            : null,
        cases:
          o.bench && typeof o.bench === 'object' && typeof (o.bench as { cases?: unknown }).cases === 'number'
            ? (o.bench as { cases: number }).cases
            : 0,
      },
    });
  });
  return { looks, errors };
}

/** Consultas anteriores ao holdout com o MESMO modelo e a MESMA spec. */
export function previousHoldoutLooks(
  looks: readonly JudgeBenchLook[],
  spec: Pick<JudgeBenchRunSpec, 'decisionModelId' | 'specHash'>,
): JudgeBenchLook[] {
  return looks.filter((l) => l.split === 'holdout' && l.model === spec.decisionModelId && l.specHash === spec.specHash);
}

/** Linha a acrescentar em `looks.jsonl` para esta consulta. */
export function makeLookEntry(opts: {
  at: string;
  spec: JudgeBenchRunSpec;
  bench: { datasetHash: string | null; cases: number };
  previousLooks: number;
}): JudgeBenchLook {
  return {
    format: JUDGE_BENCH_LOOK_FORMAT,
    at: opts.at,
    split: 'holdout',
    model: opts.spec.decisionModelId,
    specHash: opts.spec.specHash,
    contractHash: opts.spec.contractHash,
    decisionModelId: opts.spec.decisionModelId,
    autoBand: opts.spec.autoBand,
    hitlBand: opts.spec.hitlBand,
    rubricQuestions: opts.spec.rubricQuestions,
    cascade: opts.spec.cascade,
    judgeModelIds: [...opts.spec.judgeModelIds],
    ...(opts.spec.judgeSpecId ? { judgeSpecId: opts.spec.judgeSpecId } : {}),
    ...(opts.spec.judgeSpecHash ? { judgeSpecHash: opts.spec.judgeSpecHash } : {}),
    again: opts.previousLooks > 0,
    previousLooks: opts.previousLooks,
    bench: { datasetHash: opts.bench.datasetHash, cases: opts.bench.cases },
  };
}

/** Texto de uma linha de `looks.jsonl` (JSON compacto + `\n`). */
export function lookLine(look: JudgeBenchLook): string {
  return `${JSON.stringify(look)}\n`;
}
