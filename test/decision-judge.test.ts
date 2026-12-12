// JUIZ DE DECISÃO — contrato do motor de julgamento por decisão tipada
// (`src/decisionJudge.ts`; default `liquid/d1.3-ultra` — o JEV saiu do produto)
// nos modos de benchmark. Tudo contra o FAKE: nenhuma rede, nenhum gasto.
//
//   (1) a definição do juiz: `verdict` (choice resolve/parcial/nao) + 1 `noul`
//       por critério de checklist da rubrica; a resposta do candidato vai como
//       conteúdo NÃO CONFIÁVEL; o PREVISTO é sempre o `choice` DECLARADO;
//   (2) bandas auto/hitl/abstain sobre o `confidence` opaco (pTop no lugar
//       quando ausente) decidem quem fica com o modelo de decisão e quem ESCALA;
//   (3) escalada: o painel LLM decide a célula (fonte 'judge'); escalada que
//       falha mantém o veredito DECLARADO do juiz de decisão com confiança da banda —
//       nunca nota inventada, nunca veredito imputado;
//   (4) LGPD: modelo de decisão fora da allowlist ZDR cai no painel LLM
//       (`decisionFallback.reason = 'lgpd'`) SEM nenhuma chamada ao endpoint;
//   (5) regras de origem preservadas: erro/bloqueio sem veredito, vazio =
//       'nao' automático, `expected` = ground-truth determinístico;
//   (6) duelo: choice a_melhor/b_melhor/empate, banda auto decide, resto cai
//       no juiz LLM do par (fallback);
//   (7) superfícies de config: `judging.engine` default `decision` em
//       arena-config@1 → RunConfig, round-trip da vista arena, RunConfig cru e
//       `variationConfigFrom` (whitelist do treino);
//   (8) o JEV removido falha ALTO (`judgeEngine: "jev"`, `jevJudge`,
//       `judging.jev`) com "— Solução:", e records antigos migram na leitura.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BudgetLedger } from '../src/budget.js';
import { createGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import {
  DECISION_JUDGE_BANDS_DEFAULT,
  DECISION_JUDGE_CONTRACT_TEXT,
  DECISION_JUDGE_MODEL_DEFAULT,
  VERDICT_QID,
  buildDecisionJudgeSpec,
  decisionBlockedByPolicy,
  decisionJudgeContractText,
  decisionConfidenceOf,
  decisionJudgeCellFrom,
  judgeDuelOrderDecision,
  judgeStageListwiseDecision,
  judgeStageReferenceDecision,
  rubricCriteriaOf,
} from '../src/decisionJudge.js';
import { DEFAULT_DECISION_MODEL, wireQuestionsOf } from '../src/engine/jev/index.js';
import { JEV_ENGINE_REMOVED_MESSAGE } from '../src/engine/judgeEngine.js';
import { unknownKeyIssues, unknownKeysMessage } from '../src/configKeys.js';
import { normalizeRunRecord } from '../src/normalize.js';
import { parseArenaConfig } from '../src/configFile.js';
import { arenaConfigToRunConfig } from '../src/arenaConfig.js';
import { runConfigToArenaConfig } from '../src/runArtifact.js';
import { parseRunConfig } from '../src/runConfigSchema.js';
import { variationConfigFrom } from '../src/trainer.js';
import { fakeOpenRouter, noSleep, type FakeDecisionReply, type FakeRequest } from './fakeOpenRouter.js';
import { answerFor } from './fakeDecisions.js';
import { pointwiseReply } from './judgeReplies.js';
import type { CompetitorResponse, Contestant, CostSink, StageSpec, TrainingConfig } from '../src/types.js';

const KEY = 'sk-or-v1-fake-key-para-teste-jev-juiz-00';
const DJ = { decisionModelId: 'liquid/d1.3-ultra', autoBand: 0.9, hitlBand: 0.5 };

const STAGE: StageSpec = {
  question: 'Classifique o ticket e diga o time dono do caso.',
  productContext: 'Suporte de um e-commerce (pagamentos, frontend, outros).',
  maxTokens: 300,
  rubric: '- O ticket vai para o time que realmente dono do caso.\n- Nenhum prazo ou valor é inventado.\nProsse pura não vira critério.',
  reference: 'pagamentos — cobrança duplicada.',
};

const resp = (id: string, text: string): CompetitorResponse => ({ contestantId: id, text, status: 'ok' });
const contestant = (id: string): Contestant => ({ id, label: id, modelId: 'fake/a' });

function useFake(opts: Parameters<typeof fakeOpenRouter>[0]): ReturnType<typeof fakeOpenRouter> {
  const fake = fakeOpenRouter(opts);
  setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }) as unknown as OpenRouterGateway);
  return fake;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// (1) A definição de decisão do juiz
// ---------------------------------------------------------------------------

describe('buildDecisionJudgeSpec — o "prompt" de decisão do juiz', () => {
  it('`verdict` choice resolve/parcial/nao + 1 noul por critério de checklist; resposta = não confiável', () => {
    const { spec, state, questions, criteriaQids } = buildDecisionJudgeSpec({
      stage: STAGE,
      reference: STAGE.reference,
      candidate: 'pagamentos',
    });
    const verdict = spec.questions[0];
    expect(verdict).toMatchObject({ id: VERDICT_QID, type: 'choice' });
    expect(Object.keys((verdict as { criteria: Record<string, unknown> }).criteria)).toEqual([
      'resolve',
      'parcial',
      'nao',
    ]);
    // 2 bullets úteis na rubrica (a "prosa" não decompõe).
    expect(criteriaQids).toEqual(['criterio_1', 'criterio_2']);
    for (const qid of criteriaQids) expect(questions[qid]).toMatchObject({ type: 'noul' });
    expect(state).toMatchObject({
      tarefa: STAGE.question,
      resposta_candidato: 'pagamentos',
      referencia: STAGE.reference,
      rubrica: STAGE.rubric,
    });
    const campo = spec.stateView?.fields.find((f) => f.as === 'resposta_candidato');
    expect(campo?.untrusted).toBe(true);
    expect(spec.id).toMatch(/^sha256:/);
    // A escala fixa do juiz é o contrato (vai hasheado no record).
    expect(DECISION_JUDGE_CONTRACT_TEXT).toMatch(/resolve =/);
  });

  it('rubrica em prosa não decompõe; rubricQuestions:false desliga a decomposição', () => {
    const prosa: StageSpec = { ...STAGE, rubric: 'A resposta deve ser correta e completa, sem inventar nada.' };
    expect(buildDecisionJudgeSpec({ stage: prosa, candidate: 'x' }).criteriaQids).toEqual([]);
    expect(buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x', decisionJudge: { rubricQuestions: false } }).criteriaQids).toEqual([]);
  });

  it('rubricCriteriaOf: só linhas de checklist, mínimo 8 chars, teto de 6', () => {
    const rubric = [
      ...Array.from({ length: 8 }, (_, i) => `- Critério número ${i + 1} bem descrito.`),
      'prosa qualquer',
      '- curto',
    ].join('\n');
    expect(rubricCriteriaOf(rubric)).toHaveLength(6);
  });
});

// ---------------------------------------------------------------------------
// (2) Resposta → célula (o PREVISTO é o DECLARADO; bandas decidem)
// ---------------------------------------------------------------------------

describe('decisionJudgeCellFrom — declared > argmax, bandas, motivo determinístico', () => {
  const specParts = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x' });
  const questions = specParts.questions;
  const bands = { auto: DECISION_JUDGE_BANDS_DEFAULT.auto, hitl: DECISION_JUDGE_BANDS_DEFAULT.hitl };

  const answerVerdict = (choice: string, probabilities: Record<string, number>, confidence?: number) => ({
    [VERDICT_QID]: {
      type: 'choice',
      choice,
      probabilities,
      ...(confidence !== undefined ? { confidence } : {}),
    },
  });

  it('o veredito é o choice DECLARADO, nunca o argmax das probabilidades', () => {
    const cell = decisionJudgeCellFrom(
      answerVerdict('resolve', { resolve: 0.3, parcial: 0.6, nao: 0.1 }, 0.95),
      questions,
      bands,
    );
    expect(cell.verdict).toBe('resolve'); // declarado — p(parcial) era maior
    expect(cell.probabilities).toEqual({ resolve: 0.3, parcial: 0.6, nao: 0.1 });
    expect(cell.band).toBe('auto');
    expect(cell.source).toBe('decision');
    expect(cell.motivo).toContain('p(resolve)=0,30');
  });

  it('bandas vêm do `confidence` opaco: auto/hitl/abstain; sem confidence cai em max(p)', () => {
    expect(decisionJudgeCellFrom(answerVerdict('nao', { resolve: 0.05, parcial: 0.05, nao: 0.9 }, 0.92), questions, bands).band).toBe('auto');
    expect(decisionJudgeCellFrom(answerVerdict('nao', { resolve: 0.2, parcial: 0.3, nao: 0.5 }, 0.7), questions, bands).band).toBe('hitl');
    expect(decisionJudgeCellFrom(answerVerdict('nao', { resolve: 0.2, parcial: 0.3, nao: 0.5 }, 0.4), questions, bands).band).toBe('abstain');
    // sem confidence: pTop 0,50 → hitl (>= 0,50); pTop 0,45 → abstain.
    expect(decisionJudgeCellFrom(answerVerdict('nao', { resolve: 0.1, parcial: 0.5, nao: 0.4 }), questions, bands).band).toBe('hitl');
    expect(decisionJudgeCellFrom(answerVerdict('nao', { resolve: 0.45, parcial: 0.45, nao: 0.1 }), questions, bands).band).toBe('abstain');
  });

  it('resposta fora do contrato = banda `failed`, SEM veredito (falha não é veredito)', () => {
    const cell = decisionJudgeCellFrom({}, questions, bands);
    expect(cell.band).toBe('failed');
    expect(cell.verdict).toBeUndefined();
    const errado = decisionJudgeCellFrom({ [VERDICT_QID]: { type: 'choice', choice: 'resolve_total' } }, questions, bands);
    expect(errado.band).toBe('failed');
  });

  it('critérios decompostos entram no diagnóstico e no motivo', () => {
    const cell = decisionJudgeCellFrom(
      {
        ...answerVerdict('resolve', { resolve: 0.95, parcial: 0.04, nao: 0.01 }, 0.95),
        criterio_1: { type: 'noul', noul: 0.85 },
        criterio_2: { type: 'noul', noul: 0.2 },
      },
      questions,
      bands,
    );
    expect(cell.criteria).toEqual({ criterio_1: true, criterio_2: false });
    expect(cell.motivo).toContain('critérios 1/2');
  });

  it('confiança declarada pela banda (triagem humana): auto=alta, hitl=média, abstain/failed=baixa', () => {
    expect(decisionConfidenceOf('auto')).toBe('alta');
    expect(decisionConfidenceOf('hitl')).toBe('media');
    expect(decisionConfidenceOf('abstain')).toBe('baixa');
    expect(decisionConfidenceOf('failed')).toBe('baixa');
  });
});

// ---------------------------------------------------------------------------
// (3)+(5) pointwise vs gabarito: cascata + regras de origem
// ---------------------------------------------------------------------------

describe('judgeStageReferenceDecision — cascata decisão → painel LLM', () => {
  const RESPONDED = [resp('boa', 'O dono é o time de pagamentos.'), resp('duvida', 'Talvez pagamentos?'), resp('quebrada', 'QUEBRADA sem contrato')];

  /** O modelo de decisão decide pelo texto do candidato: boa=auto, duvida=hitl, quebrada=fora do contrato. */
  function decisionsFake(req: FakeRequest): FakeDecisionReply {
    const state = req.body!.state as Record<string, string>;
    const cand = state.resposta_candidato ?? '';
    const answers: Record<string, unknown> = {};
    for (const [qid, raw] of Object.entries((req.body!.questions ?? {}) as Record<string, unknown>)) {
      const q = raw as { type?: unknown; criteria?: unknown };
      if (qid === VERDICT_QID) {
        if (cand.includes('QUEBRADA')) continue; // sem resposta → answer.missing
        const conf = cand.includes('Talvez') ? 0.7 : 0.95;
        answers[qid] = answerFor(q, 'resolve', 0.9, conf);
      } else {
        answers[qid] = answerFor(q, true, 0.9, 0.95);
      }
    }
    return { answers };
  }

  it('banda auto fica com o modelo de decisão; hitl/falha escalam ao painel; vazio = auto; nada de nota inventada', async () => {
    const fake = useFake({
      decisions: (req) => decisionsFake(req),
      // O painel LLM de escalada sempre diz 'parcial' (com canário válido).
      chat: (req) => ({ text: pointwiseReply(req, 'parcial') }),
    });
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [...RESPONDED, resp('vazia', '   ')],
      contestants: ['boa', 'duvida', 'quebrada', 'vazia'].map(contestant),
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ,
    });

    // Banda auto: veredito declarado do modelo de decisão (não o argmax), fonte 'decision'.
    expect(r.verdictByContestant.boa).toBe('resolve');
    expect(r.verdictSourceByContestant.boa).toBe('decision');
    expect(r.decisionByContestant?.boa).toMatchObject({ band: 'auto', verdict: 'resolve' });
    expect(r.confidenceByContestant?.boa).toBe('alta');
    expect(r.judgeVotesByContestant?.boa?.[0]).toMatchObject({ judgeModelId: DJ.decisionModelId, verdict: 'resolve' });

    // hitl escalou: o painel decidiu ('parcial', fonte 'judge').
    expect(r.verdictByContestant.duvida).toBe('parcial');
    expect(r.verdictSourceByContestant.duvida).toBe('judge');
    expect(r.decisionByContestant?.duvida).toMatchObject({ band: 'hitl', escalated: 'hitl', source: 'judge' });

    // Resposta fora do contrato escalou como erro e o painel decidiu.
    expect(r.verdictByContestant.quebrada).toBe('parcial');
    expect(r.decisionByContestant?.quebrada).toMatchObject({ band: 'failed', escalated: 'error' });

    // Resposta vazia: 'nao' AUTOMÁTICO, sem gastar juiz nenhum.
    expect(r.verdictByContestant.vazia).toBe('nao');
    expect(r.verdictSourceByContestant.vazia).toBe('auto');

    // Contabilidade de chamadas: 1 decisão por resposta julgável; o painel só
    // nas 2 células escaladas.
    expect(fake.decisionRequests()).toHaveLength(3);
    expect(fake.chatRequests()).toHaveLength(2);
    expect(r.decisionFallback).toBeUndefined();
    expect(r.judgeModelId).toContain(DJ.decisionModelId);
  });

  it('escalada que FALHA mantém o veredito declarado do juiz de decisão com confiança baixa (nunca nota inventada)', async () => {
    useFake({
      decisions: (req) => decisionsFake(req),
      chat: () => ({ status: 500, bodyText: 'boom' }),
    });
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('duvida', 'Talvez pagamentos?')],
      contestants: [contestant('duvida')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ,
    });
    // O juiz de decisão tinha veredito DECLARADO (resolve); a escalada falhou ⇒
    // fica ele, com a confiança da banda (media) e a fonte 'decision' — sem
    // veredito imputado.
    expect(r.verdictByContestant.duvida).toBe('resolve');
    expect(r.verdictSourceByContestant.duvida).toBe('decision');
    expect(r.confidenceByContestant?.duvida).toBe('media');
    expect(r.decisionByContestant?.duvida?.escalated).toBe('hitl');
  });

  it('`expected` = ground-truth determinístico ANTES de qualquer juiz (nenhuma decisão pedida)', async () => {
    const fake = useFake({ decisions: (req) => decisionsFake(req), chat: (req) => ({ text: pointwiseReply(req, 'resolve') }) });
    const r = await judgeStageReferenceDecision({
      stage: { ...STAGE, expected: 'pagamentos', labelSet: ['pagamentos', 'frontend', 'outro'] },
      responses: [resp('boa', 'pagamentos')],
      contestants: [contestant('boa')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ,
    });
    expect(r.judgeModelId).toBe('ground-truth');
    expect(r.verdictSourceByContestant.boa).toBe('ground-truth');
    expect(fake.decisionRequests()).toHaveLength(0);
    expect(fake.chatRequests()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// (4) LGPD fail-closed → fallback ao painel
// ---------------------------------------------------------------------------

describe('LGPD — modelo de decisão fora da allowlist ZDR cai no painel (fail-closed respeitado)', () => {
  it('decisionFallback "lgpd", ZERO chamadas ao endpoint de decisões, painel decide tudo', async () => {
    const fake = useFake({ chat: (req) => ({ text: pointwiseReply(req, 'resolve') }) });
    // Realista: a allowlist ZDR do produto não cobre o modelo de decisão
    // (`sem_endpoint_zdr`); o juiz LLM do painel tem rota ZDR e segue — o
    // fail-closed só recusa o que não é ZDR. O ledger REAL é o CostSink (reserve/note/admit).
    const ledger = new BudgetLedger({ budgetUsd: 10, estimateCall: () => 0.01 });
    ledger.setSensitiveRouting({
      area: 'saúde',
      routeFor: (modelId: string) =>
        modelId.startsWith('liquid/')
          ? { ok: false, motivo: 'sem_endpoint_zdr' }
          : { ok: true, only: ['zdr/fake'] },
    });
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('a', 'resposta a'), resp('b', 'resposta b')],
      contestants: [contestant('a'), contestant('b')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ,
      ctx: { sink: ledger },
    });
    expect(r.decisionFallback).toMatchObject({ reason: 'lgpd' });
    expect(r.decisionFallback?.message).toMatch(/ZDR/);
    expect(fake.decisionRequests()).toHaveLength(0);
    expect(fake.chatRequests()).toHaveLength(2);
    expect(r.verdictSourceByContestant.a).toBe('judge');
  });

  it('decisionBlockedByPolicy: sem política não há bloqueio; com política e rota ok, segue', () => {
    expect(decisionBlockedByPolicy(undefined, DJ.decisionModelId)).toBeUndefined();
    const livre = { sensitiveRouting: () => undefined } as unknown as CostSink;
    expect(decisionBlockedByPolicy({ sink: livre }, DJ.decisionModelId)).toBeUndefined();
    const ok = {
      sensitiveRouting: () => ({ area: 'geral', routeFor: () => ({ ok: true, only: ['zdr/x'] }) }),
    } as unknown as CostSink;
    expect(decisionBlockedByPolicy({ sink: ok }, DJ.decisionModelId)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// (6) Duelo: choice por ordem, banda auto decide, resto escala
// ---------------------------------------------------------------------------

describe('judgeDuelOrderDecision — ordem de duelo tipada', () => {
  const duelStatePick = (req: FakeRequest): FakeDecisionReply => {
    const state = req.body!.state as Record<string, string>;
    const conf = state.resposta_a.includes('MELHOR') ? 0.95 : 0.4;
    return {
      answers: {
        vencedor: answerFor({ type: 'choice', criteria: { a_melhor: '', b_melhor: '', empate: '' } }, 'a_melhor', 0.8, conf),
      },
    };
  };

  it('banda auto: o choice declarado decide e o fallback LLM NÃO é chamado', async () => {
    const fake = useFake({ decisions: (req) => duelStatePick(req) });
    const fallback = vi.fn(async () => ({ ok: false as const, calls: 0, error: { kind: 'judge_failed' as const, message: 'x' } }));
    const r = await judgeDuelOrderDecision({
      apiKey: KEY,
      stage: STAGE,
      reference: STAGE.reference ?? '',
      textA: 'MELHOR: pagamentos',
      textB: 'fraca',
      decisionJudge: DJ,
      fallback,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.winner).toBe('A');
      expect(r.value.confianca).toBe('alta');
    }
    expect(fallback).not.toHaveBeenCalled();
    expect(fake.decisionRequests()).toHaveLength(1);
  });

  it('banda hitl escala para o juiz LLM do par (fallback)', async () => {
    useFake({ decisions: (req) => duelStatePick(req) });
    const fallback = vi.fn(async () => ({
      ok: true as const,
      calls: 1,
      value: { winner: 'tie' as const, explanation: 'llm', canary: 'c1', confianca: 'media' as const },
    }));
    const r = await judgeDuelOrderDecision({
      apiKey: KEY,
      stage: STAGE,
      reference: STAGE.reference ?? '',
      textA: 'duvidosa',
      textB: 'outra',
      decisionJudge: DJ,
      fallback,
    });
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.winner).toBe('tie');
  });

  it('decisão que FALHA também escala (controle sobe: BudgetExceeded/RunCancelled)', async () => {
    useFake({ decisions: () => ({ status: 500, bodyText: 'boom' }) });
    const fallback = vi.fn(async () => ({
      ok: true as const,
      calls: 1,
      value: { winner: 'B' as const, explanation: 'llm', canary: 'c2' },
    }));
    const r = await judgeDuelOrderDecision({
      apiKey: KEY,
      stage: STAGE,
      reference: '',
      textA: 'a',
      textB: 'b',
      decisionJudge: DJ,
      fallback,
    });
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.winner).toBe('B');
  });
});

// ---------------------------------------------------------------------------
// (2b) listwise sem gabarito: score suave ordena, veredito primeiro
// ---------------------------------------------------------------------------

describe('judgeStageListwiseDecision — sem gabarito, ranking por veredito + score suave', () => {
  it('declara vereditos do juiz de decisão, ranqueia por veredito (desempate suave) e traz o modelo de decisão no painel', async () => {
    useFake({
      decisions: (req) => {
        const state = req.body!.state as Record<string, string>;
        const conf = 0.95;
        const pick = state.resposta_candidato.includes('certa') ? 'resolve' : 'nao';
        return {
          answers: Object.fromEntries(
            Object.entries((req.body!.questions ?? {}) as Record<string, unknown>).map(([qid, raw]) => [
              qid,
              qid === VERDICT_QID
                ? answerFor(raw as { type?: unknown; criteria?: unknown }, pick, 0.9, conf)
                : answerFor(raw as { type?: unknown; criteria?: unknown }, true, 0.9, conf),
            ]),
          ),
        };
      },
    });
    const r = await judgeStageListwiseDecision({
      stage: { ...STAGE, reference: undefined },
      responses: [resp('certa', 'resposta certa'), resp('errada', 'resposta errada')],
      contestants: [contestant('certa'), contestant('errada')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ,
    });
    expect(r.verdictByContestant).toEqual({ certa: 'resolve', errada: 'nao' });
    expect(r.rankedContestantIds).toEqual(['certa', 'errada']);
    expect(r.acceptableByContestant).toEqual({ certa: true, errada: false });
    expect(r.judges[0].judgeModelId).toBe(DJ.decisionModelId);
    expect(r.decisionByContestant?.certa?.band).toBe('auto');
  });
});

// ---------------------------------------------------------------------------
// (7) Superfícies de config: default `decision`, mapeamento e round-trip
// ---------------------------------------------------------------------------

describe('config — judgeEngine default `decision` + decisionJudge em todas as superfícies', () => {
  const ARENA = {
    format: 'arena-config@1',
    mode: 'compare',
    theme: 'Classificação de chamados',
    stages: 4,
    models: { datagen: 'acme/gen', judges: ['acme/judge-forte'], competitors: ['acme/alpha', 'acme/beta'] },
  };

  it('arena-config sem `judging.engine` ⇒ RunConfig COM judgeEngine "decision" (default sempre)', () => {
    const r = parseArenaConfig(ARENA as never);
    expect(r.ok, r.ok ? '' : r.error).toBe(true);
    if (!r.ok) return;
    const conv = arenaConfigToRunConfig(r.config);
    expect(conv.ok, conv.ok ? '' : conv.error).toBe(true);
    if (!conv.ok) return;
    expect(conv.config.judgeEngine).toBe('decision');
    expect(conv.config.decisionJudge).toBeUndefined();
  });

  it('`judging.engine: llm` escala para o RunConfig; `judging.decision` vira decisionJudge', () => {
    const r = parseArenaConfig({
      ...ARENA,
      judging: { engine: 'llm' },
    } as never);
    if (!r.ok) throw new Error(r.error);
    const conv = arenaConfigToRunConfig(r.config);
    if (!conv.ok) throw new Error(conv.error);
    expect(conv.config.judgeEngine).toBe('llm');

    const r2 = parseArenaConfig({
      ...ARENA,
      judging: { engine: 'decision', decision: { model: 'upstage/solar-decide', autoBand: 0.8, hitlBand: 0.4, rubricQuestions: false } },
    } as never);
    if (!r2.ok) throw new Error(r2.error);
    const conv2 = arenaConfigToRunConfig(r2.config);
    if (!conv2.ok) throw new Error(conv2.error);
    expect(conv2.config.decisionJudge).toEqual({
      decisionModelId: 'upstage/solar-decide',
      autoBand: 0.8,
      hitlBand: 0.4,
      rubricQuestions: false,
    });
  });

  it('vista arena do `runs reproduce` faz round-trip do motor/config do juiz de decisão', () => {
    const r = parseArenaConfig({
      ...ARENA,
      judging: { engine: 'decision', decision: { model: 'liquid/d1.2', autoBand: 0.85 } },
    } as never);
    if (!r.ok) throw new Error(r.error);
    const conv = arenaConfigToRunConfig(r.config);
    if (!conv.ok) throw new Error(conv.error);
    const vista = runConfigToArenaConfig(conv.config);
    expect(vista.judging?.engine).toBe('decision');
    expect(vista.judging?.decision).toEqual({ model: 'liquid/d1.2', autoBand: 0.85 });
    const volta = arenaConfigToRunConfig(vista);
    expect(volta.ok && volta.config.decisionJudge).toEqual({ decisionModelId: 'liquid/d1.2', autoBand: 0.85 });
  });

  it('RunConfig cru aceita judgeEngine/decisionJudge e recusa motor desconhecido', () => {
    const base = {
      mode: 'compare',
      theme: 'x',
      stages: 2,
      datagenModelId: 'acme/gen',
      judgeModelIds: ['acme/judge'],
      contestantModelId: 'acme/a',
      competitorModelIds: ['acme/a', 'acme/b'],
    };
    const ok = parseRunConfig({
      ...base,
      judgeEngine: 'llm',
      decisionJudge: { decisionModelId: 'liquid/d1.3-ultra', hitlBand: 0.4 },
    });
    expect(ok.ok, ok.ok ? '' : ok.error).toBe(true);
    const ruim = parseRunConfig({ ...base, judgeEngine: 'humano' });
    expect(ruim.ok).toBe(false);
  });

  it('variationConfigFrom (whitelist do treino) carrega judgeEngine/decisionJudge — nada é descartado em silêncio', () => {
    const cfg = {
      mode: 'training',
      theme: 'x',
      stages: 5,
      datagenModelId: 'acme/gen',
      judgeModelIds: ['acme/judge'],
      contestantModelId: 'acme/a',
      basePrompt: 'p',
      judgeEngine: 'llm' as const,
      decisionJudge: { decisionModelId: 'liquid/d1.3-ultra', autoBand: 0.8 },
    } as unknown as TrainingConfig;
    const v = variationConfigFrom(cfg);
    expect(v.judgeEngine).toBe('llm');
    expect(v.decisionJudge).toEqual({ decisionModelId: 'liquid/d1.3-ultra', autoBand: 0.8 });
  });

  it('defaults do juiz de decisão: liquid/d1.3-ultra fixado (nunca alias) e bandas 0,90/0,50', () => {
    expect(DECISION_JUDGE_MODEL_DEFAULT).toBe('liquid/d1.3-ultra');
    expect(DECISION_JUDGE_MODEL_DEFAULT).toBe(DEFAULT_DECISION_MODEL);
    expect(DECISION_JUDGE_MODEL_DEFAULT).not.toMatch(/^~|latest/);
    expect(DECISION_JUDGE_BANDS_DEFAULT).toEqual({ auto: 0.9, hitl: 0.5 });
    // buildDecisionJudgeSpec sem config usa os defaults.
    const { spec } = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x' });
    expect(spec.policy?.questions[VERDICT_QID]).toMatchObject({ auto: 0.9, hitl: 0.5, signal: 'confidence' });
  });
});

// ---------------------------------------------------------------------------
// (8) O JEV saiu do produto: nomes antigos falham ALTO, records antigos migram
// ---------------------------------------------------------------------------

describe('JEV removido — nomes antigos falham com "— Solução:", nunca em silêncio', () => {
  const ARENA = {
    format: 'arena-config@1',
    mode: 'compare',
    theme: 'Classificação de chamados',
    stages: 4,
    models: { datagen: 'acme/gen', judges: ['acme/judge-forte'], competitors: ['acme/alpha', 'acme/beta'] },
  };
  const RUN = {
    mode: 'compare',
    theme: 'x',
    stages: 2,
    datagenModelId: 'acme/gen',
    judgeModelIds: ['acme/judge'],
    contestantModelId: 'acme/a',
    competitorModelIds: ['acme/a', 'acme/b'],
  };

  it('RunConfig com judgeEngine "jev" é recusado com a troca (decision | llm)', () => {
    const r = parseRunConfig({ ...RUN, judgeEngine: 'jev' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain(JEV_ENGINE_REMOVED_MESSAGE);
    expect(r.error).toMatch(/o motor de juiz "jev" foi removido .* — Solução: use "decision"/);
    // Valor desconhecido qualquer continua com a mensagem genérica.
    const outro = parseRunConfig({ ...RUN, judgeEngine: 'humano' });
    expect(outro.ok).toBe(false);
    if (!outro.ok) expect(outro.error).toMatch(/'decision' ou 'llm'/);
  });

  it('arena-config com judging.engine "jev" é recusado com a troca', () => {
    const r = parseArenaConfig({ ...ARENA, judging: { engine: 'jev' } } as never);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/o motor de juiz "jev" foi removido .* — Solução: use "decision"/);
  });

  it('`jevJudge` (RunConfig) e `judging.jev` (arena) são chaves REMOVIDAS, com o novo nome', () => {
    const raw = { ...RUN, jevJudge: { decisionModelId: 'typesafe/jev-1.13' } };
    const p = parseRunConfig(raw);
    if (!p.ok) throw new Error(p.error);
    const issues = unknownKeyIssues(raw, p.config);
    const jj = issues.find((i) => i.path === 'jevJudge');
    expect(jj?.removed).toMatch(/renomeie para "decisionJudge"/);
    expect(unknownKeysMessage(issues)).toMatch(/^Chave\(s\) removida\(s\) no config \(o JEV saiu do produto\): "jevJudge" — Solução: jevJudge: renomeie para "decisionJudge"/);

    const rawA = { ...ARENA, judging: { jev: { model: 'typesafe/jev-1.13' } } };
    const pa = parseArenaConfig(rawA as never);
    if (!pa.ok) throw new Error(pa.error);
    const issuesA = unknownKeyIssues(rawA, pa.config);
    expect(issuesA.find((i) => i.path === 'judging.jev')?.removed).toMatch(/renomeie para "judging.decision"/);
    expect(unknownKeysMessage(issuesA)).toContain('liquid/d1.3-ultra');
  });

  it('record ANTIGO (judgeEngine "jev", jevJudge, jevByContestant) migra na leitura para os nomes novos', () => {
    const antigo = {
      id: 'run-antigo',
      config: { ...RUN, judgeEngine: 'jev', jevJudge: { decisionModelId: 'typesafe/jev-1.13', autoBand: 0.8 } },
      stages: [
        {
          spec: STAGE,
          responses: [],
          judge: {
            verdictByContestant: { a: 'resolve', b: 'parcial' },
            verdictSourceByContestant: { a: 'jev', b: 'judge' },
            jevByContestant: { a: { verdict: 'resolve', band: 'auto', source: 'jev' } },
            jevFallback: { reason: 'error', message: 'x' },
          },
        },
      ],
    };
    const r = normalizeRunRecord(antigo) as unknown as {
      config: Record<string, unknown>;
      stages: { judge?: Record<string, unknown> }[];
    };
    expect(r.config.judgeEngine).toBe('decision');
    expect(r.config.decisionJudge).toEqual({ decisionModelId: 'typesafe/jev-1.13', autoBand: 0.8 });
    expect(r.config).not.toHaveProperty('jevJudge');
    const j = r.stages[0].judge!;
    expect(j.verdictSourceByContestant).toEqual({ a: 'decision', b: 'judge' });
    expect(j.decisionByContestant).toEqual({ a: { verdict: 'resolve', band: 'auto', source: 'decision' } });
    expect(j.decisionFallback).toEqual({ reason: 'error', message: 'x' });
    expect(j).not.toHaveProperty('jevByContestant');
    expect(j).not.toHaveProperty('jevFallback');
  });

  it('o contrato do juiz de decisão traz modelo e bandas (trocar o modelo muda o hash do contrato)', () => {
    const padrao = decisionJudgeContractText(undefined);
    expect(padrao).toContain(DECISION_JUDGE_CONTRACT_TEXT);
    expect(padrao).toContain('Modelo de decisão: liquid/d1.3-ultra');
    expect(padrao).toContain('bandas auto 0.9 / hitl 0.5');
    expect(decisionJudgeContractText({ decisionModelId: 'liquid/d1.2' })).not.toBe(padrao);
    expect(decisionJudgeContractText({ autoBand: 0.8 })).not.toBe(padrao);
  });
});
