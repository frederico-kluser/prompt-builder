// J1 — RECUSA (`type: "refusal"`) COMO ESTADO PRÓPRIO.
//
// A doc oficial das Decisions devolve `type: "refusal"` por pergunta quando o
// modelo se recusa. Aqui ele deixa de ser "inválida genérica":
//   • o parser (`validateDecisionsResponse`) o reconhece por pergunta
//     (`refused`), sem deixar de contar como inválida nas métricas;
//   • no juiz vira célula `band: 'failed'` + `failure: 'refusal'`, com escalada
//     como hoje — sem painel, o erro honesto `judge_failed`, nunca veredito;
//   • no modo de decisões, `nRefused` é contado à parte (placar, show, NDJSON)
//     e TODAS as métricas continuam idênticas às de uma inválida genérica.
//
// Também cobre `BudgetExceeded` dentro de `decide()` (sobe como controle) e a
// leitura de record antigo sem `failure`. Tudo contra o fake — zero rede/gasto.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway, getGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import {
  buildDecisionJudgeSpec,
  decisionJudgeCellFrom,
  judgeDuelOrderDecision,
  judgeStageReferenceDecision,
} from '../src/decisionJudge.js';
import { BudgetLedger, isControlSignal } from '../src/budget.js';
import { normalizeRunRecord } from '../src/normalize.js';
import {
  REFUSAL_INVALID_CODE,
  jevExample,
  parseJevConfig,
  resolveJevConfig,
  runJev,
  summarizeJevRun,
  validateDecisionsResponse,
  type JevEvent,
  type JevRunRecord,
  type ResolvedJevConfig,
} from '../src/engine/jev/index.js';
import { cmdJev } from '../src/cli/commands/jev.js';
import { resetOutputState } from '../src/cli/output.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { fakeOpenRouter, noSleep, type FakeDecisionReply, type FakeRequest } from './fakeOpenRouter.js';
import { answerFor, decisionCatalogItem } from './fakeDecisions.js';
import { pointwiseReply } from './judgeReplies.js';
import type { CompetitorResponse, Contestant, StageSpec } from '../src/types.js';

const KEY = 'sk-or-v1-fake-key-para-teste-j1-recusa-00';
const GATEWAY_INICIAL = getGateway();

const STAGE: StageSpec = {
  question: 'Classifique o ticket e diga o time dono do caso.',
  productContext: 'Suporte de um e-commerce (pagamentos, frontend, outros).',
  maxTokens: 300,
  rubric: '- O ticket vai para o time que realmente é dono do caso.\n- Nenhum prazo ou valor é inventado.',
  reference: 'pagamentos — cobrança duplicada.',
};
const resp = (id: string, text: string): CompetitorResponse => ({ contestantId: id, text, status: 'ok' });
const contestant = (id: string): Contestant => ({ id, label: id, modelId: 'fake/a' });
const DJ = { decisionModelId: 'liquid/d1.3-ultra', autoBand: 0.9, hitlBand: 0.5 };

function useFake(opts: Parameters<typeof fakeOpenRouter>[0]): ReturnType<typeof fakeOpenRouter> {
  const fake = fakeOpenRouter(opts);
  setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }) as unknown as OpenRouterGateway);
  return fake;
}

afterEach(() => {
  setDefaultGateway(GATEWAY_INICIAL);
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// (1) Parser: `type: "refusal"` é estado próprio; continua inválida na métrica
// ---------------------------------------------------------------------------

describe('J1 — parser reconhece `type: "refusal"` por pergunta', () => {
  const questions = {
    verdict: { type: 'choice' as const, instructions: 'x', criteria: { resolve: 'a', parcial: 'b', nao: 'c' } },
    criterio_1: { type: 'noul' as const, instructions: 'x' },
    criterio_2: { type: 'noul' as const, instructions: 'x' },
  };

  it('marca `refused`, registra `answer.refusal` em `invalid` e não devolve answer para a recusa', () => {
    const v = validateDecisionsResponse(questions, {
      verdict: { type: 'refusal' },
      criterio_1: { type: 'noul', noul: 0.9 },
      criterio_2: { type: 'refusal', reason: 'não posso julgar isso' },
    });
    expect(v.refused).toEqual({ verdict: true, criterio_2: true });
    expect(v.invalid).toEqual({ verdict: REFUSAL_INVALID_CODE, criterio_2: REFUSAL_INVALID_CODE });
    expect(v.answers).toEqual({ criterio_1: { type: 'noul', noul: 0.9 } });
    expect(REFUSAL_INVALID_CODE).toBe('answer.refusal');
  });

  it('sem recusa, `refused` fica vazio; recusa extra (fora das perguntas) segue como `answer.extra`', () => {
    const ok = validateDecisionsResponse(questions, {
      verdict: { type: 'choice', choice: 'resolve', probabilities: { resolve: 0.9, parcial: 0.05, nao: 0.05 } },
      criterio_1: { type: 'noul', noul: 0.9 },
      criterio_2: { type: 'noul', noul: 0.1 },
    });
    expect(ok.refused).toEqual({});
    expect(ok.invalid).toEqual({});
    const extra = validateDecisionsResponse(questions, {
      verdict: { type: 'choice', choice: 'resolve', probabilities: { resolve: 0.9, parcial: 0.05, nao: 0.05 } },
      criterio_1: { type: 'noul', noul: 0.9 },
      criterio_2: { type: 'noul', noul: 0.1 },
      otra: { type: 'refusal' },
    });
    expect(extra.notes.map((n) => n.code)).toContain('answer.extra');
  });
});

// ---------------------------------------------------------------------------
// (2) Juiz: célula `failed` + `failure: 'refusal'` (e critério recusado ausente)
// ---------------------------------------------------------------------------

describe('J1 — `decisionJudgeCellFrom`: recusa vira falha explícita, nunca veredito', () => {
  const parts = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x' });
  const questions = parts.questions;
  const bands = { auto: 0.9, hitl: 0.5 };

  it('cenário 1: verdict `{ type: "refusal" }` → band failed, failure refusal, sem verdict', () => {
    const cell = decisionJudgeCellFrom({ verdict: { type: 'refusal' } }, questions, bands);
    expect(cell).toMatchObject({ band: 'failed', failure: 'refusal', source: 'decision' });
    expect(cell.verdict).toBeUndefined();
    expect(cell.motivo).toMatch(/refusal|recusou/i);
  });

  it('cenário 2: verdict válido + `criterio_2` recusado → veredito vale; critério fica ausente no diagnóstico', () => {
    const cell = decisionJudgeCellFrom(
      {
        verdict: {
          type: 'choice',
          choice: 'resolve',
          probabilities: { resolve: 0.95, parcial: 0.04, nao: 0.01 },
          confidence: 0.95,
        },
        criterio_1: { type: 'noul', noul: 0.9 },
        criterio_2: { type: 'refusal' },
      },
      questions,
      bands,
    );
    expect(cell).toMatchObject({ verdict: 'resolve', band: 'auto', source: 'decision' });
    expect(cell.failure).toBeUndefined();
    expect(cell.criteria).toEqual({ criterio_1: true });
    expect(cell.criteria).not.toHaveProperty('criterio_2');
    expect(cell.motivo).toContain('critérios 1/1');
  });

  it('falha genérica (fora do contrato / ausente) NÃO ganha `failure: "refusal"`', () => {
    expect(decisionJudgeCellFrom({}, questions, bands).failure).toBeUndefined();
    expect(
      decisionJudgeCellFrom({ verdict: { type: 'choice', choice: 'opcao_inexistente' } }, questions, bands).failure,
    ).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// (3) Escalada e regras de origem
// ---------------------------------------------------------------------------

describe('J1 — recusa no julgamento: escala como falha; sem painel, erro honesto', () => {
  /** O modelo de decisão recusa o veredito de quem tem "VERDICT_RECUSA"; decide o resto. */
  const decisions = (req: FakeRequest): FakeDecisionReply => {
    const state = req.body!.state as Record<string, string>;
    const cand = state.resposta_candidato ?? '';
    const answers: Record<string, unknown> = {};
    for (const [qid, raw] of Object.entries((req.body!.questions ?? {}) as Record<string, unknown>)) {
      const q = raw as { type?: unknown; criteria?: unknown };
      if (qid === 'verdict') {
        if (cand.includes('VERDICT_RECUSA')) answers[qid] = { type: 'refusal' };
        else if (cand.includes('CRITERIO_RECUSADO')) answers[qid] = answerFor(q, 'resolve', 0.9, 0.95);
        else answers[qid] = answerFor(q, 'resolve', 0.9, 0.95);
      } else if (qid === 'criterio_2' && cand.includes('CRITERIO_RECUSADO')) {
        answers[qid] = { type: 'refusal' };
      } else {
        answers[qid] = answerFor(q, true, 0.9, 0.95);
      }
    }
    return { answers };
  };

  it('cenário 1: verdict recusado + painel → band failed, failure refusal, escalated error; painel decide', async () => {
    const fake = useFake({ decisions, chat: (req) => ({ text: pointwiseReply(req, 'parcial') }) });
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('recusado', 'VERDICT_RECUSA julgar este ticket')],
      contestants: [contestant('recusado')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ,
    });
    expect(r.decisionByContestant?.recusado).toMatchObject({
      band: 'failed',
      failure: 'refusal',
      escalated: 'error',
      source: 'judge',
    });
    expect(r.decisionByContestant?.recusado?.verdict).toBeUndefined();
    expect(r.verdictByContestant.recusado).toBe('parcial');
    expect(r.verdictSourceByContestant.recusado).toBe('judge');
    expect(fake.decisionRequests()).toHaveLength(1);
    expect(fake.chatRequests()).toHaveLength(1);
  });

  it('cenário 2 (integração): verdict auto válido + critério recusado → não escala e o critério fica ausente', async () => {
    const fake = useFake({ decisions, chat: () => ({ text: 'não deveria escalar' }) });
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('criterio', 'CRITERIO_RECUSADO na resposta')],
      contestants: [contestant('criterio')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ,
    });
    expect(r.verdictByContestant.criterio).toBe('resolve');
    expect(r.verdictSourceByContestant.criterio).toBe('decision');
    expect(r.decisionByContestant?.criterio).toMatchObject({ band: 'auto', criteria: { criterio_1: true } });
    expect(r.decisionByContestant?.criterio?.criteria).not.toHaveProperty('criterio_2');
    expect(r.decisionByContestant?.criterio?.failure).toBeUndefined();
    expect(fake.chatRequests()).toHaveLength(0);
  });

  it('cenário 3: recusa e painel LLM VAZIO → verdictErrorByContestant judge_failed; nenhuma chave em verdictByContestant', async () => {
    const fake = useFake({ decisions });
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('recusado', 'VERDICT_RECUSA julgar este ticket')],
      contestants: [contestant('recusado')],
      judgeModelIds: [],
      apiKey: KEY,
      decisionJudge: DJ,
    });
    expect(r.verdictByContestant).not.toHaveProperty('recusado');
    expect(r.verdictErrorByContestant?.recusado).toMatchObject({ kind: 'judge_failed' });
    expect(r.verdictErrorByContestant?.recusado?.message).toMatch(/refusal|recusou/i);
    expect(r.decisionByContestant?.recusado).toMatchObject({ band: 'failed', failure: 'refusal' });
    expect(r.confidenceByContestant).toBeUndefined();
    expect(fake.decisionRequests()).toHaveLength(1);
    expect(fake.chatRequests()).toHaveLength(0);
  });

  it('listwise: recusa sem painel também é erro honesto (judge_failed), nunca nota inventada', async () => {
    useFake({ decisions });
    const { judgeStageListwiseDecision } = await import('../src/decisionJudge.js');
    const r = await judgeStageListwiseDecision({
      stage: { ...STAGE, reference: undefined },
      responses: [resp('recusado', 'VERDICT_RECUSA julgar este ticket')],
      contestants: [contestant('recusado')],
      judgeModelIds: [],
      apiKey: KEY,
      decisionJudge: DJ,
    });
    expect(r.verdictByContestant).not.toHaveProperty('recusado');
    expect(r.verdictErrorByContestant.recusado).toMatchObject({ kind: 'judge_failed' });
    expect(r.verdictErrorByContestant.recusado.message).toMatch(/refusal|recusou/i);
  });

  it('cenário 6: BudgetExceeded dentro de decide() SOBE como controle (não vira failed/escalada)', async () => {
    const fake = useFake({ decisions, chat: () => ({ text: 'não deveria chamar o painel' }) });
    const ledger = new BudgetLedger({ budgetUsd: 0, estimateCall: () => 0.01 });
    let erro: unknown;
    try {
      await judgeStageReferenceDecision({
        stage: STAGE,
        responses: [resp('a', 'resposta qualquer')],
        contestants: [contestant('a')],
        judgeModelIds: ['fake/judge'],
        apiKey: KEY,
        decisionJudge: DJ,
        ctx: { sink: ledger },
      });
    } catch (e) {
      erro = e;
    }
    expect(isControlSignal(erro)).toBe(true);
    expect((erro as { benchControl?: string }).benchControl).toBe('budget');
    expect(fake.decisionRequests()).toHaveLength(0);
    expect(fake.chatRequests()).toHaveLength(0);

    // Duelo: o mesmo controle sobe e o fallback LLM NÃO é chamado.
    const ledgerDuel = new BudgetLedger({ budgetUsd: 0, estimateCall: () => 0.01 });
    const fallback = vi.fn(async () => ({
      ok: true as const,
      calls: 1,
      value: { winner: 'tie' as const, explanation: 'llm', canary: 'c' },
    }));
    let erroDuelo: unknown;
    try {
      await judgeDuelOrderDecision({
        apiKey: KEY,
        stage: STAGE,
        reference: STAGE.reference ?? '',
        textA: 'a',
        textB: 'b',
        decisionJudge: DJ,
        ctx: { sink: ledgerDuel },
        fallback,
      });
    } catch (e) {
      erroDuelo = e;
    }
    expect(isControlSignal(erroDuelo)).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// (4) Modo de decisões: nRefused à parte, métricas idênticas às de inválida
// ---------------------------------------------------------------------------

const EVAL_CFG = {
  format: 'jev-config@1',
  mode: 'eval',
  theme: 'J1 recusa',
  fit: false,
  repeats: 1,
  spec: {
    label: 'time',
    questions: {
      team: {
        type: 'choice',
        instructions: 'Qual time deve assumir o ticket descrito em `ticket`?',
        criteria: {
          pagamentos: 'Cobrança, pagamento recusado ou estorno.',
          frontend: 'Tela, layout ou erro visual sem falha de pagamento.',
          outro: 'Nenhum dos times acima.',
        },
      },
    },
  },
  models: { decision: ['liquid/d1.3-ultra'] },
  cases: Array.from({ length: 10 }, (_, i) => ({
    id: `c${String(i + 1).padStart(2, '0')}`,
    state: { ticket: `ticket-${String(i + 1).padStart(2, '0')}` },
    expected: { team: 'pagamentos' },
  })),
  budgetUsd: 0.05,
} as const;

function resolvedFrom(cfg: unknown): ResolvedJevConfig {
  const p = parseJevConfig(cfg);
  if (!p.ok) throw new Error(p.error);
  const r = resolveJevConfig(p.config);
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.resolved;
}

/** 8 acertos + 2 falhas (recusa OU inválida genérica) conforme `modo`. */
function fakeTen(modo: 'refusal' | 'invalida') {
  return fakeOpenRouter({
    decisionCatalog: [decisionCatalogItem('liquid/d1.3-ultra')],
    decisions: (req) => {
      const ticket = String((req.body?.state as { ticket?: unknown } | undefined)?.ticket ?? '');
      const alvo = ['ticket-09', 'ticket-10'].includes(ticket);
      const team = (req.questions ?? {}).team as { type?: unknown; criteria?: unknown };
      if (!alvo) return { answers: { team: answerFor(team, 'pagamentos', 0.95, 0.95) } };
      return {
        answers: {
          team: modo === 'refusal' ? { type: 'refusal' } : { type: 'noul', noul: 0.9 },
        },
      };
    },
  });
}

async function runTen(modo: 'refusal' | 'invalida'): Promise<{ rec: JevRunRecord; events: JevEvent[] }> {
  const fake = fakeTen(modo);
  const events: JevEvent[] = [];
  const rec = await runJev(resolvedFrom(EVAL_CFG), {
    apiKey: KEY,
    runId: `run-j1-${modo}`,
    gateway: createGateway({ fetch: fake.fetch, sleep: noSleep }) as unknown as OpenRouterGateway,
    client: 'node',
    skipCompliance: true,
    emit: (e) => events.push(e),
  });
  return { rec, events };
}

/** Métricas que NÃO dependem de relógio (para comparar recusa × inválida genérica). */
const METRICAS_COMPARAVEIS = [
  'n',
  'nScored',
  'nInvalid',
  'nNoScore',
  'accuracy',
  'brier',
  'brierScore',
  'brierWorstCase',
  'logLoss',
  'ece',
  'eceAdaptive',
  'bands',
  'precisionAtAuto',
  'coverageAtAuto',
  'wrongAuto',
  'aurc',
  'auroc',
  'flipRate',
  'requests',
  'totalCostUsd',
  'costExact',
] as const;

describe('J1 — decisions: nRefused contado à parte sem mudar métrica nenhuma', () => {
  it('2 recusas em 10 casos: nRefused=2, nInvalid=2, acurácia 0,8 e métricas iguais às de inválida genérica', async () => {
    const ref = await runTen('refusal');
    const inv = await runTen('invalida');
    const id = ref.rec.contestants[0].id;
    const mRef = ref.rec.metrics[id];
    const mInv = inv.rec.metrics[id];

    expect(mRef.nScored).toBe(10);
    expect(mRef.nInvalid).toBe(2);
    expect(mRef.nRefused).toBe(2);
    expect(mRef.accuracy).toBeCloseTo(0.8, 10);
    expect(mInv.nInvalid).toBe(2);
    expect(mInv.nRefused).toBeUndefined();

    const pick = (m: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(METRICAS_COMPARAVEIS.filter((k) => k in m).map((k) => [k, m[k]]));
    expect(pick(mRef as unknown as Record<string, unknown>)).toEqual(pick(mInv as unknown as Record<string, unknown>));
    // A recusa entra como inválida no pior caso: o Brier médio sobe (8 acertos + 2× Brier 1).
    expect(mRef.brier).toBeCloseTo(0.2015, 4);
  });

  it('placar/show (summarizeJevRun) expõe `refused` e `nRefused`; eventos levam `nRefused`', async () => {
    const ref = await runTen('refusal');
    const resumo = summarizeJevRun(ref.rec) as {
      refused?: number;
      contestants: { nRefused?: number }[];
    };
    expect(resumo.refused).toBe(2);
    expect(resumo.contestants[0].nRefused).toBe(2);
    const evento = ref.events.filter((e) => e.type === 'jev.contestant.done');
    expect(evento).toHaveLength(1);
    expect((evento[0].metrics as { nRefused?: number }).nRefused).toBe(2);

    const inv = await runTen('invalida');
    const resumoInv = summarizeJevRun(inv.rec) as { refused?: number; contestants: { nRefused?: number }[] };
    expect(resumoInv.refused).toBeUndefined();
    expect(resumoInv.contestants[0].nRefused).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// (5) Record antigo sem `failure` normaliza sem erro
// ---------------------------------------------------------------------------

describe('J1 — cenário 5: record antigo sem `failure` normaliza sem erro', () => {
  const base = {
    id: 'run-j1-antigo',
    status: 'finished',
    config: { mode: 'compare', theme: 't', stages: 1, competitorModelIds: ['a', 'b'], judgeModelIds: ['j'] },
    stages: [
      {
        spec: STAGE,
        responses: [],
        judge: {
          verdictByContestant: { a: 'resolve' },
          explanationByContestant: { a: 'x' },
          verdictSourceByContestant: { a: 'decision' },
          decisionByContestant: { a: { verdict: 'resolve', band: 'auto', motivo: 'x', source: 'decision' } },
          judgeModelId: 'j',
          judges: [],
          blindMap: {},
          rawJudgeText: '',
        },
      },
    ],
  };

  it('célula sem `failure` é preservada como está (ausente ≠ null; nenhum campo inventado)', () => {
    const r = normalizeRunRecord(base) as unknown as { stages: { judge?: { decisionByContestant?: Record<string, Record<string, unknown>> } }[] };
    const cell = r.stages[0].judge!.decisionByContestant!.a;
    expect(cell).toEqual({ verdict: 'resolve', band: 'auto', motivo: 'x', source: 'decision' });
    expect(cell).not.toHaveProperty('failure');
  });

  it('célula nova com `failure: "refusal"` e `escalated: "error"` sobrevive à normalização', () => {
    const novo = {
      ...base,
      stages: [
        {
          spec: STAGE,
          responses: [],
          judge: {
            verdictByContestant: {},
            explanationByContestant: {},
            verdictSourceByContestant: {},
            verdictErrorByContestant: { a: { kind: 'judge_failed', message: 'recusou' } },
            decisionByContestant: {
              a: { band: 'failed', failure: 'refusal', motivo: 'recusou', source: 'decision', escalated: 'error' },
            },
            judgeModelId: 'j',
            judges: [],
            blindMap: {},
            rawJudgeText: '',
          },
        },
      ],
    };
    const r = normalizeRunRecord(novo) as unknown as { stages: { judge?: { decisionByContestant?: Record<string, Record<string, unknown>> } }[] };
    expect(r.stages[0].judge!.decisionByContestant!.a).toMatchObject({
      band: 'failed',
      failure: 'refusal',
      escalated: 'error',
    });
  });
});

// ---------------------------------------------------------------------------
// (6) CLI: `decisions run` (NDJSON) e `decisions show` mostram refused/nRefused
// ---------------------------------------------------------------------------

describe('J1 — CLI: run (NDJSON) e show exibem refused/nRefused', () => {
  let tmp = '';
  let saida: string[] = [];
  let spies: Array<{ mockRestore(): void }> = [];
  let anterior: ReturnType<typeof setDefaultGateway> | undefined;
  let dataDirAnterior = '';

  function capturar() {
    tmp = mkdtempSync(join(tmpdir(), 'pb-j1-recusa-'));
    dataDirAnterior = getDataDir();
    saida = [];
    spies = [
      vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
        saida.push(String(chunk));
        return true;
      }) as typeof process.stdout.write),
      vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write),
    ];
  }

  function soltar() {
    spies.forEach((s) => s.mockRestore());
    spies = [];
    resetOutputState();
    if (anterior) setDefaultGateway(anterior);
    anterior = undefined;
    if (dataDirAnterior) setDataDir(dataDirAnterior);
    dataDirAnterior = '';
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = '';
  }

  it('run --output-format ndjson mostra refused: 2 no result e nRefused: 2 no contestant; show --json/text idem', async () => {
    capturar();
    try {
      const fake = fakeTen('refusal');
      anterior = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }) as unknown as OpenRouterGateway);
      const cfgPath = join(tmp, 'cfg.json');
      writeFileSync(cfgPath, JSON.stringify(EVAL_CFG));

      resetOutputState();
      saida = [];
      const code = await cmdJev([
        'run',
        '-c',
        cfgPath,
        '--budget',
        '0.05',
        '--key',
        KEY,
        '--data-dir',
        tmp,
        '--allow-concurrent',
        '--output-format',
        'ndjson',
      ]);
      expect(code).toBe(0);
      const linhas = saida
        .join('')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const contestantLine = linhas.find((l) => l.type === 'jev.contestant');
      expect(contestantLine).toMatchObject({ nRefused: 2 });
      const resultLine = linhas.at(-1)!;
      expect(resultLine).toMatchObject({ type: 'result', ok: true, refused: 2 });
      expect((resultLine.contestants as { nRefused?: number }[])[0].nRefused).toBe(2);
      // NDJSON segue enxuto: nada de estado/rubrica.
      const bruto = saida.join('');
      expect(bruto).not.toContain('ticket-01');
      expect(bruto).not.toContain('"state"');

      // `decisions show --json` (placar/resumo) e texto.
      const runId = String(resultLine.runId);
      resetOutputState();
      saida = [];
      const showJson = await cmdJev(['show', runId, '--json', '--data-dir', tmp]);
      expect(showJson).toBe(0);
      const env = JSON.parse(saida.join('')) as {
        ok: boolean;
        data: { refused?: number; contestants: { nRefused?: number }[] };
      };
      expect(env.ok).toBe(true);
      expect(env.data.refused).toBe(2);
      expect(env.data.contestants[0].nRefused).toBe(2);

      resetOutputState();
      saida = [];
      const showText = await cmdJev(['show', runId, '--output-format', 'text', '--data-dir', tmp]);
      expect(showText).toBe(0);
      expect(saida.join('')).toMatch(/2 resposta\(s\) recusada\(s\) pelo modelo/);
    } finally {
      soltar();
    }
  });
});
