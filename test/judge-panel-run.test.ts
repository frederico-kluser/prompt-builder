// J6 — JÚRI DE MODELOS DE DECISÃO: cenários 1–8 e critérios de aceite.
//
// Tudo contra o gateway FALSO (nenhuma rede, nenhum gasto): o juiz de decisão
// recebe membros pelo `panel` (2–5 ids de snapshot distintos; o primeiro é o
// principal), todos recebem a MESMA requisição/spec em paralelo, o acordo entre
// os vereditos DECLARADOS decide e só a divergência escala ao painel LLM.
//
// Cenários da J6 (ROADMAP §7):
//   1. 3 membros declaram resolve → unanimous → auto, sem painel LLM;
//   2. 2 resolve + 1 parcial → unanimous → hitl; escala; se o painel falhar, fica resolve;
//   3. 2 resolve + 1 parcial → majority → auto resolve;
//   4. resolve/parcial/nao → abstain nos dois modos; escala; sem painel = verdictError;
//   5. 1 membro falha e 2 concordam → auto com 2 válidos; a falha fica no record;
//   6. 2 membros falham → failed; escala (e sem painel = erro honesto);
//   7. área sensível + 1 membro sem ZDR em júri de 3 → júri de 2 com aviso;
//   8. spec com 20 critérios + membro de limite 16 → recusa no pré-voo.
//
// Critérios de aceite também provados: ledger soma o custo dos membros (papel
// `judge`/`duel`), `BudgetExceeded` sobe como controle, listwise e duelo usam o
// mesmo agregador, contrato/hash incluem painel+agregação e sem painel não
// muda nada (sem `members[]`).

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BudgetLedger, isControlSignal } from '../src/budget.js';
import { createGateway, parseModelsPayload, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import {
  decisionJudgeContractText,
  decisionJudgePlan,
  judgeDuelOrderDecision,
  judgeStageListwiseDecision,
  judgeStageReferenceDecision,
} from '../src/decisionJudge.js';
import { BUILTIN_JUDGE_SPEC, type JudgeSpec } from '../src/engine/judgeSpec/index.js';
import { parseArenaConfig } from '../src/configFile.js';
import { parseArenaConfig as parseArenaConfigWeb } from '../web/src/engine/configFile.js';
import { arenaConfigToRunConfig } from '../src/arenaConfig.js';
import { parseRunConfig } from '../src/runConfigSchema.js';
import { runConfigToArenaConfig } from '../src/runArtifact.js';
import { buildFromFlags } from '../src/cli/commands/run.js';
import { runPreflight, type PreflightDeps } from '../src/cli/preflight.js';
import { EXIT } from '../src/cli/output.js';
import {
  CostCalibration,
  decisionEscalationRateFromRecords,
  estimateInputFromConfig,
  estimateRunCost,
} from '../src/estimate.js';
import { catalogItem, fakeOpenRouter, noSleep, type FakeDecisionReply, type FakeRequest } from './fakeOpenRouter.js';
import { answerFor } from './fakeDecisions.js';
import { pointwiseReply } from './judgeReplies.js';
import type {
  CompetitorResponse,
  Contestant,
  CostSink,
  DecisionJudgeConfig,
  RunConfig,
  StageSpec,
  Verdict,
} from '../src/types.js';

const KEY = 'sk-or-v1-fake-key-para-teste-j6-juri-000000';
const LIQUID = 'liquid/d1.3-ultra';
const BISON = 'baseten/bison-1';
const CLEF2 = 'cloudflare/clef-2';
const DREX = 'nace-ai/drex-max';
const GOOGLE = 'google/gemini-decision-1';
const PANEL3 = [LIQUID, BISON, CLEF2];
const PANEL2 = [LIQUID, BISON];

const STAGE: StageSpec = {
  question: 'Classifique o ticket e diga o time dono do caso.',
  productContext: 'Suporte de um e-commerce (pagamentos, frontend, outros).',
  maxTokens: 300,
  rubric:
    '- O ticket vai para o time que realmente é dono do caso.\n' +
    '- Nenhum prazo ou valor é inventado.\n' +
    'Prosa pura não vira critério.',
  reference: 'pagamentos — cobrança duplicada.',
};

const resp = (id: string, text: string): CompetitorResponse => ({ contestantId: id, text, status: 'ok' });
const contestant = (id: string): Contestant => ({ id, label: id, modelId: 'fake/a' });

const DJ3 = (over: Partial<DecisionJudgeConfig> = {}): DecisionJudgeConfig => ({
  panel: PANEL3,
  aggregation: 'unanimous',
  autoBand: 0.9,
  hitlBand: 0.5,
  ...over,
});

function useFake(opts: Parameters<typeof fakeOpenRouter>[0]): ReturnType<typeof fakeOpenRouter> {
  const fake = fakeOpenRouter(opts);
  setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }) as unknown as OpenRouterGateway);
  return fake;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Helpers do fake de decisões
// ---------------------------------------------------------------------------

/** Resposta padrão de UM membro para UMA requisição de veredito (critérios = true). */
function memberReply(
  verdict: Verdict,
  opts: { confidence?: number; refusal?: boolean; omitVerdict?: boolean; omitCriteria?: boolean } = {},
): (req: FakeRequest) => FakeDecisionReply {
  return (req) => {
    const answers: Record<string, unknown> = {};
    for (const [qid, raw] of Object.entries((req.body?.questions ?? {}) as Record<string, unknown>)) {
      const q = raw as { type?: unknown; criteria?: unknown };
      if (qid === 'verdict') {
        if (opts.refusal) {
          answers[qid] = { type: 'refusal' };
          continue;
        }
        if (opts.omitVerdict) continue;
        answers[qid] = answerFor(q, verdict, 0.9, opts.confidence ?? 0.95);
      } else if (!opts.omitCriteria) {
        answers[qid] = answerFor(q, true, 0.9, opts.confidence ?? 0.95);
      }
    }
    return { answers };
  };
}

/** Falha de transporte do membro (HTTP 400: não dispara retry de 5xx). */
const membroFalha = (): FakeDecisionReply => ({ status: 400, bodyText: 'membro fora do ar' });

/** Roteia a resposta de decisão pelo `model` do membro (o mesmo spec/estado para todos). */
function juryDecider(
  byModel: Record<string, (req: FakeRequest) => FakeDecisionReply>,
): (req: FakeRequest) => FakeDecisionReply {
  return (req) => {
    const fn = byModel[req.model];
    if (!fn) return { status: 400, bodyText: `membro inesperado: ${req.model}` };
    return fn(req);
  };
}

const panelFake = (
  votes: Record<string, (req: FakeRequest) => FakeDecisionReply>,
  chat?: Parameters<typeof fakeOpenRouter>[0]['chat'],
): ReturnType<typeof fakeOpenRouter> =>
  useFake({
    decisions: juryDecider(votes),
    ...(chat ? { chat } : {}),
  });

/** Decisão do fake quando o veredito deve ser diferente por candidato (lê o estado). */
function replyByCandidate(
  pick: (texto: string) => Verdict,
  opts: { confidence?: number } = {},
): (req: FakeRequest) => FakeDecisionReply {
  return (req) => {
    const state = (req.body?.state ?? {}) as Record<string, unknown>;
    const texto = String(state.resposta_candidato ?? '');
    return memberReply(pick(texto), opts)(req);
  };
}

/** Voto de um membro do júri numa ordem de duelo (`choice` vencedor → A/B/tie). */
function duelVote(choice: 'a_melhor' | 'b_melhor' | 'empate', confidence = 0.95): FakeDecisionReply {
  return {
    answers: {
      vencedor: answerFor(
        { type: 'choice', criteria: { a_melhor: '', b_melhor: '', empate: '' } },
        choice,
        0.9,
        confidence,
      ),
    },
  };
}

// ===========================================================================
// Cenário 1 — 3 membros declaram resolve: unanimous → auto, sem painel LLM
// ===========================================================================

describe('J6 cenário 1 — unanimidade decide sozinha (sem painel LLM)', () => {
  it('3 membros resolvem → auto resolve; mesma requisição/spec; nenhuma chamada ao LLM', async () => {
    const fake = panelFake(
      {
        [LIQUID]: memberReply('resolve'),
        [BISON]: memberReply('resolve'),
        [CLEF2]: memberReply('resolve'),
      },
      (req) => ({ text: pointwiseReply(req, 'parcial') }),
    );
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'pagamentos — cobrança duplicada.')],
      contestants: [contestant('c1')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ3(),
    });

    // Veredito DECLARADO do consenso, banda auto, fonte decision.
    expect(r.verdictByContestant.c1).toBe('resolve');
    expect(r.verdictSourceByContestant.c1).toBe('decision');
    expect(r.confidenceByContestant?.c1).toBe('alta');
    const cell = r.decisionByContestant!.c1!;
    expect(cell).toMatchObject({ band: 'auto', verdict: 'resolve', source: 'decision' });
    expect(cell.escalated).toBeUndefined();
    expect(cell.motivo).toContain('3 de 3: resolve');
    expect(cell.motivo).toContain('unanimidade');
    expect(cell.motivo).toContain('banda auto');
    // members[]: um por membro configurado, na ordem.
    expect(cell.members?.map((m) => m.modelId)).toEqual(PANEL3);
    for (const m of cell.members ?? []) {
      expect(m.verdict).toBe('resolve');
      expect(m.confidence).toBe(0.95);
      expect(m.failure).toBeUndefined();
      expect(m.band).toBe('auto');
      expect(m.motivo).toContain('p(resolve)');
    }
    // Votos para a UI: 3 (concordância "3 de 3").
    expect(r.judgeVotesByContestant?.c1?.map((v) => v.judgeModelId)).toEqual(PANEL3);
    expect(r.judgeVotesByContestant?.c1?.every((v) => v.verdict === 'resolve')).toBe(true);
    expect(r.judgeModelId).toBe([...PANEL3, 'fake/judge'].join('+'));

    // 3 chamadas de decisão (uma por membro), SÓ ao endpoint de decisões.
    const ds = fake.decisionRequests();
    expect(ds.map((d) => d.model)).toEqual(PANEL3);
    expect(fake.chatRequests()).toHaveLength(0);
    // A MESMA requisição/spec: estado e perguntas idênticos entre os membros.
    for (const d of ds) {
      expect(d.body?.state).toEqual(ds[0]!.body?.state);
      expect(d.body?.questions).toEqual(ds[0]!.body?.questions);
    }
    expect(Object.keys((ds[0]!.body?.questions ?? {}) as Record<string, unknown>)).toEqual([
      'verdict',
      'criterio_1',
      'criterio_2',
    ]);
  });
});

// ===========================================================================
// Cenário 2 — 2 resolve + 1 parcial: unanimous → hitl; escala; falha mantém maioria
// ===========================================================================

describe('J6 cenário 2 — maioria sem unanimidade escala; falha da escalada mantém a maioria', () => {
  const votes = {
    [LIQUID]: memberReply('resolve'),
    [BISON]: memberReply('resolve'),
    [CLEF2]: memberReply('parcial'),
  };

  it('unanimous → hitl, escala ao painel LLM; painel falha → fica o veredito da maioria (resolve, confiança media)', async () => {
    const fake = panelFake(votes, () => ({ status: 400, bodyText: 'painel fora do ar' }));
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'boa resposta')],
      contestants: [contestant('c1')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ3(),
    });
    expect(r.verdictByContestant.c1).toBe('resolve'); // maioria
    expect(r.verdictSourceByContestant.c1).toBe('decision');
    expect(r.confidenceByContestant?.c1).toBe('media'); // confiança da banda hitl
    const cell = r.decisionByContestant!.c1!;
    expect(cell).toMatchObject({ band: 'hitl', verdict: 'resolve', escalated: 'hitl' });
    expect(cell.motivo).toContain('2 de 3: resolve · 1 de 3: parcial');
    expect(cell.motivo).toContain('maioria estrita sem unanimidade');
    expect(cell.members?.map((m) => m.verdict)).toEqual(['resolve', 'resolve', 'parcial']);
    expect(fake.decisionRequests().map((d) => d.model)).toEqual(PANEL3);
    expect(fake.chatRequests().length).toBeGreaterThanOrEqual(1); // a escalada foi tentada
  });

  it('unanimous → hitl e o painel LLM responde: o painel decide (fonte judge)', async () => {
    const fake = panelFake(votes, (req) => ({ text: pointwiseReply(req, 'parcial') }));
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'boa resposta')],
      contestants: [contestant('c1')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ3(),
    });
    expect(r.verdictByContestant.c1).toBe('parcial');
    expect(r.verdictSourceByContestant.c1).toBe('judge');
    const cell = r.decisionByContestant!.c1!;
    expect(cell).toMatchObject({ band: 'hitl', escalated: 'hitl', source: 'judge' });
    expect(fake.decisionRequests()).toHaveLength(3);
    expect(fake.chatRequests().length).toBeGreaterThanOrEqual(1);
    // Sem painel configurado (judgeModelIds vazio) a maioria é mantida (hitl).
    const fake2 = panelFake(votes);
    const r2 = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'boa resposta')],
      contestants: [contestant('c1')],
      judgeModelIds: [],
      apiKey: KEY,
      decisionJudge: DJ3(),
    });
    expect(r2.verdictByContestant.c1).toBe('resolve');
    // Sem painel LLM configurado não houve escalada (mesmo comportamento do juiz único).
    expect(r2.decisionByContestant!.c1!).toMatchObject({ band: 'hitl', verdict: 'resolve' });
    expect(r2.decisionByContestant!.c1!.escalated).toBeUndefined();
    expect(fake2.chatRequests()).toHaveLength(0);
  });
});

// ===========================================================================
// Cenário 3 — 2 resolve + 1 parcial: majority → auto resolve
// ===========================================================================

describe('J6 cenário 3 — majority: maioria estrita decide sozinha', () => {
  it('2 resolve + 1 parcial → auto resolve, sem painel LLM', async () => {
    const fake = panelFake(
      {
        [LIQUID]: memberReply('resolve'),
        [BISON]: memberReply('resolve'),
        [CLEF2]: memberReply('parcial'),
      },
      (req) => ({ text: pointwiseReply(req, 'parcial') }),
    );
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'boa resposta')],
      contestants: [contestant('c1')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ3({ aggregation: 'majority' }),
    });
    expect(r.verdictByContestant.c1).toBe('resolve');
    expect(r.verdictSourceByContestant.c1).toBe('decision');
    expect(r.confidenceByContestant?.c1).toBe('alta');
    const cell = r.decisionByContestant!.c1!;
    expect(cell).toMatchObject({ band: 'auto', verdict: 'resolve' });
    expect(cell.motivo).toContain('2 de 3: resolve · 1 de 3: parcial');
    expect(cell.motivo).toContain('maioria estrita');
    expect(cell.motivo).toContain('banda auto');
    expect(fake.decisionRequests()).toHaveLength(3);
    expect(fake.chatRequests()).toHaveLength(0);
  });
});

// ===========================================================================
// Cenário 4 — resolve, parcial, nao: abstain nos dois modos; escala; sem painel = erro
// ===========================================================================

describe('J6 cenário 4 — sem maioria (resolve/parcial/nao): abstain, escala e, sem painel, erro honesto', () => {
  const votes = {
    [LIQUID]: memberReply('resolve'),
    [BISON]: memberReply('parcial'),
    [CLEF2]: memberReply('nao'),
  };

  for (const aggregation of ['unanimous', 'majority'] as const) {
    it(`${aggregation}: abstain; sem judgeModelIds → verdictErrorByContestant, sem veredito`, async () => {
      const fake = panelFake(votes);
      const r = await judgeStageReferenceDecision({
        stage: STAGE,
        responses: [resp('c1', 'resposta em dúvida')],
        contestants: [contestant('c1')],
        judgeModelIds: [],
        apiKey: KEY,
        decisionJudge: DJ3({ aggregation }),
      });
      const cell = r.decisionByContestant!.c1!;
      expect(cell.band).toBe('abstain');
      expect(cell.escalated).toBeUndefined(); // sem painel LLM, não há escalada
      expect(cell.verdict).toBeUndefined();
      expect(cell.motivo).toContain('1 de 3: resolve · 1 de 3: parcial · 1 de 3: nao');
      expect(cell.motivo).toContain('sem maioria');
      expect(r.verdictByContestant.c1).toBeUndefined();
      expect(r.verdictSourceByContestant.c1).toBeUndefined();
      expect(r.verdictErrorByContestant.c1).toMatchObject({ kind: 'judge_failed' });
      expect(r.verdictErrorByContestant.c1!.message).toMatch(/abstain|júri|sem veredito/i);
      expect(cell.members).toHaveLength(3);
      expect(fake.decisionRequests()).toHaveLength(3);
      expect(fake.chatRequests()).toHaveLength(0);
    });
  }

  it('com judgeModelIds o painel LLM é chamado; se ele falhar, o erro da escalada fica no verdictError (nunca veredito inventado)', async () => {
    const fake = panelFake(votes, () => ({ status: 400, bodyText: 'painel fora do ar' }));
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'resposta em dúvida')],
      contestants: [contestant('c1')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ3(),
    });
    expect(r.verdictByContestant.c1).toBeUndefined();
    expect(r.verdictErrorByContestant.c1).toBeDefined();
    expect(r.verdictErrorByContestant.c1!.kind).toBe('judge_failed');
    expect(r.decisionByContestant!.c1!).toMatchObject({ band: 'abstain', escalated: 'abstain' });
    expect(fake.decisionRequests()).toHaveLength(3);
    expect(fake.chatRequests().length).toBeGreaterThanOrEqual(1);
  });
});

// ===========================================================================
// Cenário 5 — 1 membro falha e 2 concordam: auto com 2 votos válidos; falha no record
// ===========================================================================

describe('J6 cenário 5 — um membro falha/recusa não vota; falha fica no record', () => {
  it('membro com erro de transporte: 2 concordam → auto com 2 votos válidos', async () => {
    const fake = panelFake({
      [LIQUID]: memberReply('resolve'),
      [BISON]: membroFalha,
      [CLEF2]: memberReply('resolve'),
    });
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'boa resposta')],
      contestants: [contestant('c1')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ3(),
    });
    expect(r.verdictByContestant.c1).toBe('resolve');
    expect(r.verdictSourceByContestant.c1).toBe('decision');
    const cell = r.decisionByContestant!.c1!;
    expect(cell).toMatchObject({ band: 'auto', verdict: 'resolve' });
    expect(cell.motivo).toContain('2 de 3: resolve');
    expect(cell.motivo).toContain('1 falha');
    expect(cell.members?.map((m) => m.modelId)).toEqual(PANEL3);
    expect(cell.members?.map((m) => m.verdict)).toEqual(['resolve', undefined, 'resolve']);
    const falhou = cell.members!.find((m) => m.modelId === BISON)!;
    expect(falhou.failure).toBe('judge_failed');
    expect(falhou.motivo).toMatch(/Decisão falhou/);
    // O voto para a UI inclui a falha no denominador (2 de 3).
    expect(r.judgeVotesByContestant?.c1).toHaveLength(3);
    expect(r.judgeVotesByContestant?.c1?.find((v) => v.judgeModelId === BISON)?.error).toMatchObject({
      kind: 'judge_failed',
    });
    expect(fake.decisionRequests()).toHaveLength(3);
    expect(fake.chatRequests()).toHaveLength(0);
  });

  it('membro que RECUSA (refusal) também não vota; a recusa fica no record', async () => {
    panelFake({
      [LIQUID]: memberReply('resolve'),
      [BISON]: memberReply('resolve', { refusal: true }),
      [CLEF2]: memberReply('resolve'),
    });
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'boa resposta')],
      contestants: [contestant('c1')],
      judgeModelIds: [],
      apiKey: KEY,
      decisionJudge: DJ3(),
    });
    const cell = r.decisionByContestant!.c1!;
    expect(cell).toMatchObject({ band: 'auto', verdict: 'resolve' });
    expect(cell.members!.find((m) => m.modelId === BISON)?.failure).toBe('refusal');
    expect(cell.motivo).toContain('2 de 3: resolve');
  });

  it('membro que devolve resposta fora do contrato (invalid_output) não vota', async () => {
    panelFake({
      [LIQUID]: memberReply('resolve'),
      [BISON]: memberReply('resolve', { omitVerdict: true }),
      [CLEF2]: memberReply('resolve'),
    });
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'boa resposta')],
      contestants: [contestant('c1')],
      judgeModelIds: [],
      apiKey: KEY,
      decisionJudge: DJ3(),
    });
    const cell = r.decisionByContestant!.c1!;
    expect(cell).toMatchObject({ band: 'auto', verdict: 'resolve' });
    expect(cell.members!.find((m) => m.modelId === BISON)?.failure).toBe('invalid_output');
  });
});

// ===========================================================================
// Cenário 6 — 2 membros falham: failed; escala
// ===========================================================================

describe('J6 cenário 6 — menos de 2 votos válidos: failed e escalada', () => {
  const votes = {
    [LIQUID]: memberReply('resolve'),
    [BISON]: membroFalha,
    [CLEF2]: membroFalha,
  };

  for (const aggregation of ['unanimous', 'majority'] as const) {
    it(`${aggregation}: 2 falham → failed; sem painel = erro honesto (nunca veredito)`, async () => {
      const fake = panelFake(votes);
      const r = await judgeStageReferenceDecision({
        stage: STAGE,
        responses: [resp('c1', 'qualquer')],
        contestants: [contestant('c1')],
        judgeModelIds: [],
        apiKey: KEY,
        decisionJudge: DJ3({ aggregation }),
      });
      const cell = r.decisionByContestant!.c1!;
      expect(cell.band).toBe('failed');
      expect(cell.verdict).toBeUndefined();
      expect(cell.escalated).toBeUndefined(); // sem painel LLM, não há escalada
      expect(cell.members?.filter((m) => m.failure === 'judge_failed')).toHaveLength(2);
      expect(cell.motivo).toContain('votos válidos 1 (< 2)');
      expect(r.verdictByContestant.c1).toBeUndefined();
      expect(r.verdictErrorByContestant.c1).toBeDefined();
      expect(fake.decisionRequests()).toHaveLength(3);
      expect(fake.chatRequests()).toHaveLength(0);
    });
  }

  it('failed escala ao painel LLM; com painel respondendo, ele decide a célula', async () => {
    const fake = panelFake(votes, (req) => ({ text: pointwiseReply(req, 'parcial') }));
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'qualquer')],
      contestants: [contestant('c1')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ3(),
    });
    expect(r.verdictByContestant.c1).toBe('parcial');
    expect(r.verdictSourceByContestant.c1).toBe('judge');
    expect(r.decisionByContestant!.c1!).toMatchObject({ band: 'failed', escalated: 'error', source: 'judge' });
    expect(fake.decisionRequests()).toHaveLength(3);
    expect(fake.chatRequests().length).toBeGreaterThanOrEqual(1);
  });
});

// ===========================================================================
// Cenário 7 — LGPD: membro sem ZDR sai do júri (com aviso); <2 = caminho atual
// ===========================================================================

describe('J6 cenário 7 — LGPD: membro sem rota ZDR sai do júri com aviso', () => {
  const routingSaude = (bloqueados: string[]) => ({
    area: 'saude',
    routeFor: (id: string) =>
      bloqueados.includes(id)
        ? ({ ok: false as const, motivo: 'sem_endpoint_zdr' })
        : ({ ok: true as const, only: ['zdr/fake'] }),
  });

  it('runtime: júri de 3 com clef-2 sem ZDR → só 2 membros chamados, membro LGPD no record e aviso no motivo', async () => {
    const fake = panelFake({
      [LIQUID]: memberReply('resolve'),
      [BISON]: memberReply('resolve'),
      [CLEF2]: memberReply('resolve'),
    });
    const ledger = new BudgetLedger({ budgetUsd: 100 });
    ledger.setSensitiveRouting(routingSaude([CLEF2]));
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'boa resposta')],
      contestants: [contestant('c1')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ3(),
      ctx: { sink: ledger },
    });
    // Só os membros com rota ZDR foram chamados.
    expect(fake.decisionRequests().map((d) => d.model)).toEqual([LIQUID, BISON]);
    const cell = r.decisionByContestant!.c1!;
    expect(cell).toMatchObject({ band: 'auto', verdict: 'resolve' });
    expect(cell.motivo).toContain('2 de 2: resolve');
    expect(cell.motivo).toContain('fora do júri');
    expect(cell.motivo).toContain('sem_endpoint_zdr');
    expect(cell.motivo).toContain(CLEF2);
    expect(cell.members?.map((m) => m.modelId)).toEqual(PANEL3);
    expect(cell.members!.find((m) => m.modelId === CLEF2)).toMatchObject({
      failure: 'lgpd',
      motivo: expect.stringMatching(/fora do júri \(LGPD: sem_endpoint_zdr\)/),
    });
    // O voto/concordância da UI é do júri EFETIVO (2).
    expect(r.judgeVotesByContestant?.c1?.map((v) => v.judgeModelId)).toEqual([LIQUID, BISON]);
  });

  it('runtime: com <2 membros liberados o júri é cancelado e vale o caminho atual (decisionFallback se o principal não tem ZDR)', async () => {
    // Painel [GOOGLE (sem ZDR), LIQUID (ok)]: 1 liberado, principal bloqueado → fallback ao painel LLM.
    const fake = panelFake(
      {
        [LIQUID]: memberReply('resolve'),
        [BISON]: memberReply('resolve'),
        [CLEF2]: memberReply('resolve'),
        [GOOGLE]: memberReply('resolve'),
      },
      (req) => ({ text: pointwiseReply(req, 'parcial') }),
    );
    const ledger = new BudgetLedger({ budgetUsd: 100 });
    ledger.setSensitiveRouting(routingSaude([GOOGLE]));
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'boa resposta')],
      contestants: [contestant('c1')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: { panel: [GOOGLE, LIQUID], aggregation: 'unanimous', autoBand: 0.9, hitlBand: 0.5 },
      ctx: { sink: ledger },
    });
    expect(fake.decisionRequests()).toHaveLength(0);
    expect(fake.chatRequests().length).toBeGreaterThanOrEqual(1);
    expect(r.decisionFallback).toMatchObject({ reason: 'lgpd' });
    expect(r.verdictByContestant.c1).toBe('parcial');
    expect(r.verdictSourceByContestant.c1).toBe('judge');
  });

  it('pré-voo: área sensível com 1 membro sem ZDR em júri de 3 → aviso e estimativa com júri de 2', async () => {
    const rep = await preflight(`j6-lgpd`, {
      mode: 'compare',
      theme: 'saude',
      stages: 1,
      customStages: [STAGE],
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      referenceJudging: true,
      competitorModelIds: ['fake/a', 'fake/b'],
      duels: false,
      finalists: 0,
      compliance: { area: 'saude', includeRessalvas: true },
      decisionJudge: DJ3(),
    });
    expect(rep.wouldRefuse).toEqual([]);
    expect(rep.warnings.join('\n')).toMatch(/cloudflare\/clef-2/);
    expect(rep.warnings.join('\n')).toMatch(/Júri efetivo: 2 membros \(liquid\/d1\.3-ultra, baseten\/bison-1\)/);
    // 1 cenário × 2 competidores = 2 células; júri efetivo de 2 → 4 chamadas de decisão.
    expect(rep.estimate.assumptions.decisionCalls).toBe(2 * 2);
  });

  it('pré-voo: <2 membros liberados avisa que o júri cancela e o principal bloqueado cai no decisionFallback', async () => {
    const rep = await preflight(`j6-lgpd-fallback`, {
      mode: 'compare',
      theme: 'saude',
      stages: 1,
      customStages: [STAGE],
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      referenceJudging: true,
      competitorModelIds: ['fake/a', 'fake/b'],
      duels: false,
      finalists: 0,
      compliance: { area: 'saude', includeRessalvas: true },
      decisionJudge: { panel: [GOOGLE, LIQUID], aggregation: 'unanimous', autoBand: 0.9, hitlBand: 0.5 },
    });
    expect(rep.warnings.join('\n')).toMatch(/menos de 2 membros liberados/);
    expect(rep.warnings.join('\n')).toMatch(/decisionFallback/);
    // Sem chamadas de decisão (fallback): a estimativa vira a do painel LLM.
    expect(rep.estimate.assumptions.decisionCalls).toBe(0);
  });
});

// ===========================================================================
// Cenário 8 — limite de perguntas por fornecedor validado no pré-voo
// ===========================================================================

const RUBRIC20 = Array.from({ length: 20 }, (_, i) => `- Critério número ${i + 1} bem descrito e verificável.`).join('\n');
const STAGE20: StageSpec = { ...STAGE, rubric: RUBRIC20 };
const SPEC20: JudgeSpec = {
  ...BUILTIN_JUDGE_SPEC,
  id: `j6-20crit@1`,
  criteria: { ...BUILTIN_JUDGE_SPEC.criteria, max: 20 },
};

describe('J6 cenário 8 — limite de perguntas por fornecedor: 20 critérios + membro de limite 16 → recusa no pré-voo', () => {
  it('spec com 20 critérios (21 perguntas) e `nace-ai/drex-max` (limite 16) → exit 3 citando o limite', async () => {
    const cfg: Partial<RunConfig> = {
      mode: 'compare',
      theme: 'limite de perguntas',
      stages: 1,
      customStages: [STAGE20],
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      referenceJudging: true,
      competitorModelIds: ['fake/a', 'fake/b'],
      duels: false,
      finalists: 0,
      decisionJudge: { panel: [DREX, LIQUID], aggregation: 'unanimous', autoBand: 0.9, hitlBand: 0.5, spec: SPEC20 },
    };
    // Plano puro: 1 veredito + 20 critérios = 21.
    const plano = decisionJudgePlan(cfg.decisionJudge, { stages: [STAGE20], hasGenerated: false });
    expect(plano).toMatchObject({ verdictQuestions: 1, criteriaUsed: 20, neededQuestions: 21, criteriaMax: 20 });
    // Pré-voo dry-run: coleta a recusa com code estável.
    const rep = await preflight('j6-limite-drex', cfg);
    expect(rep.wouldRefuse.map((r) => r.code)).toContain('config.judge_question_limit');
    const recusa = rep.wouldRefuse.find((r) => r.code === 'config.judge_question_limit')!;
    expect(recusa.exit).toBe(EXIT.CONFIG);
    expect(recusa.message).toContain(DREX);
    expect(recusa.message).toMatch(/até 16 perguntas/);
    expect(recusa.message).toContain('21');
    expect(recusa.message).toContain('perfil "drex"');
    // Pré-voo real: a MESMA recusa é lançada (exit 3) antes de qualquer gasto.
    await expect(preflightReal('j6-limite-drex', cfg)).rejects.toMatchObject({
      errorCode: 'config.judge_question_limit',
      code: EXIT.CONFIG,
    });
  });

  it('o mesmo modelo com `rubricQuestions: false` (só o veredito) ou Liquid (128) passa no limite', async () => {
    const semChecklist = await preflight('j6-limite-off', {
      mode: 'compare',
      theme: 'limite',
      stages: 1,
      customStages: [STAGE20],
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      referenceJudging: true,
      competitorModelIds: ['fake/a', 'fake/b'],
      duels: false,
      finalists: 0,
      decisionJudge: {
        panel: [DREX, LIQUID],
        aggregation: 'unanimous',
        autoBand: 0.9,
        hitlBand: 0.5,
        rubricQuestions: false,
        spec: SPEC20,
      },
    });
    expect(semChecklist.wouldRefuse.map((r) => r.code)).not.toContain('config.judge_question_limit');
    expect(semChecklist.estimate.assumptions.decisionCalls).toBe(2 * 2); // 2 células × 2 membros

    const liquid = await preflight('j6-limite-liquid', {
      mode: 'compare',
      theme: 'limite',
      stages: 1,
      customStages: [STAGE20],
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      referenceJudging: true,
      competitorModelIds: ['fake/a', 'fake/b'],
      duels: false,
      finalists: 0,
      decisionJudge: { panel: [LIQUID, CLEF2], aggregation: 'unanimous', autoBand: 0.9, hitlBand: 0.5, spec: SPEC20 },
    });
    expect(liquid.wouldRefuse.map((r) => r.code)).not.toContain('config.judge_question_limit');
  });

  it('cenário gerado (sem rubrica pinada) usa o pior caso `criteria.max`: 20 critérios + Drex recusa', async () => {
    const rep = await preflight('j6-limite-gerado', {
      mode: 'compare',
      theme: 'limite gerado',
      stages: 2,
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      referenceJudging: true,
      competitorModelIds: ['fake/a', 'fake/b'],
      duels: false,
      finalists: 0,
      decisionJudge: { panel: [DREX, LIQUID], aggregation: 'unanimous', autoBand: 0.9, hitlBand: 0.5, spec: SPEC20 },
    });
    const recusa = rep.wouldRefuse.find((r) => r.code === 'config.judge_question_limit');
    expect(recusa).toBeDefined();
    expect(recusa!.message).toContain(DREX);
    expect(recusa!.message).toContain('21');
  });
});

describe('J6 — pré-voo direto: painel com alias ou id repetido é recusado antes de gastar (config.invalid)', () => {
  const base = {
    mode: 'compare',
    theme: 'painel inválido',
    stages: 1,
    customStages: [STAGE],
    judgeModelIds: ['fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: true,
    competitorModelIds: ['fake/a', 'fake/b'],
    duels: false,
    finalists: 0,
  } as const;

  it('alias `~` → config.invalid (exit 3), citando o membro', async () => {
    const rep = await preflight('j6-panel-alias', {
      ...base,
      decisionJudge: { panel: ['~liquid/d1-latest', BISON] },
    });
    const recusa = rep.wouldRefuse.find((r) => r.code === 'config.invalid');
    expect(recusa).toBeDefined();
    expect(recusa!.exit).toBe(EXIT.CONFIG);
    expect(recusa!.message).toMatch(/alias móvel/);
    expect(recusa!.message).toContain('~liquid/d1-latest');
    await expect(
      preflightReal('j6-panel-alias', { ...base, decisionJudge: { panel: ['~liquid/d1-latest', BISON] } }),
    ).rejects.toMatchObject({ errorCode: 'config.invalid', code: EXIT.CONFIG });
  });

  it('id repetido e painel fora de 2–5 → config.invalid', async () => {
    const dup = await preflight('j6-panel-dup', { ...base, decisionJudge: { panel: [LIQUID, LIQUID] } });
    expect(dup.wouldRefuse.find((r) => r.code === 'config.invalid')?.message).toMatch(
      /mais de uma vez/,
    );
    const um = await preflight('j6-panel-um', { ...base, decisionJudge: { panel: [LIQUID] } });
    expect(um.wouldRefuse.find((r) => r.code === 'config.invalid')?.message).toMatch(/2 a 5/);
  });
});

// ===========================================================================
// Critérios de aceite extras: contrato, sem júri, ledger, BudgetExceeded,
// listwise e duelo com o MESMO agregador.
// ===========================================================================

describe('J6 — contrato: painel/agregação no `decisionJudgeContractText`; sem júri fica igual', () => {
  it('sem painel não há "Júri:" (texto/hash de main); com painel/agregação o texto muda', () => {
    const base = decisionJudgeContractText(undefined);
    expect(base).not.toContain('Júri:');
    expect(decisionJudgeContractText({})).toBe(base);
    expect(decisionJudgeContractText({ aggregation: 'majority' })).toBe(base); // agregação sem júri é ignorada
    const u = decisionJudgeContractText({ panel: PANEL3, aggregation: 'unanimous' });
    expect(u).toContain(`Júri: ${PANEL3.join(' + ')} · agregação: unanimous.`);
    expect(u).toContain('Modelo de decisão: liquid/d1.3-ultra');
    expect(u).not.toBe(base);
    const m = decisionJudgeContractText({ panel: PANEL3, aggregation: 'majority' });
    expect(m).toContain('agregação: majority');
    expect(m).not.toBe(u); // trocar a agregação muda o contrato/hash
    const ordem = decisionJudgeContractText({ panel: [BISON, LIQUID, CLEF2], aggregation: 'unanimous' });
    expect(ordem).not.toBe(u); // ordem/principal fazem parte do contrato
    const membro = decisionJudgeContractText({ panel: [LIQUID, BISON, DREX], aggregation: 'unanimous' });
    expect(membro).not.toBe(u); // trocar um membro muda o contrato
  });

  it('sem `panel` o record/corpo continuam os de antes: célula sem `members`, 1 voto, 1 chamada por resposta', async () => {
    const fake = useFake({
      decisions: (req) => memberReply('resolve')(req),
      chat: (req) => ({ text: pointwiseReply(req, 'parcial') }),
    });
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'boa resposta')],
      contestants: [contestant('c1')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      // Sem panel (mesmo com decisionModelId explícito): caminho de hoje.
      decisionJudge: { decisionModelId: LIQUID, autoBand: 0.9, hitlBand: 0.5 },
    });
    const cell = r.decisionByContestant!.c1!;
    expect(cell.band).toBe('auto');
    expect(cell.members).toBeUndefined();
    expect(r.judgeVotesByContestant?.c1).toHaveLength(1);
    expect(r.judgeVotesByContestant?.c1?.[0]?.judgeModelId).toBe(LIQUID);
    expect(fake.decisionRequests()).toHaveLength(1);
    expect(fake.chatRequests()).toHaveLength(0);
    expect(r.judgeModelId).toBe(`${LIQUID}+fake/judge`);
  });
});

describe('J6 — custo: soma dos membros bate com o ledger (papel judge/duel)', () => {
  it('2 candidatos × 3 membros = 6 chamadas no papel `judge`; custo = soma dos membros', async () => {
    const fake = panelFake({
      [LIQUID]: memberReply('resolve'),
      [BISON]: memberReply('resolve'),
      [CLEF2]: memberReply('parcial'),
    });
    const ledger = new BudgetLedger({ budgetUsd: 100 });
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('c1', 'boa'), resp('c2', 'outra')],
      contestants: [contestant('c1'), contestant('c2')],
      judgeModelIds: [],
      apiKey: KEY,
      decisionJudge: DJ3({ aggregation: 'majority' }),
      ctx: { sink: ledger },
    });
    expect(r.verdictByContestant).toEqual({ c1: 'resolve', c2: 'resolve' });
    expect(fake.decisionRequests()).toHaveLength(6);
    expect(fake.chatRequests()).toHaveLength(0);
    const snap = ledger.snapshot();
    expect(snap.byRole.judge.calls).toBe(6);
    expect(snap.byRole.judge.usd).toBeCloseTo(fake.billedUsd(), 12);
    const porModelo = new Map<string, number>();
    for (const c of ledger.callLog()) {
      expect(c.role).toBe('judge');
      porModelo.set(c.modelId, (porModelo.get(c.modelId) ?? 0) + 1);
    }
    expect(porModelo).toEqual(new Map([[LIQUID, 2], [BISON, 2], [CLEF2, 2]]));
  });

  it('duelo com júri usa o papel `duel` (mesma contabilidade das ordens de duelo)', async () => {
    const fake = useFake({
      decisions: juryDecider({
        [LIQUID]: () => duelVote('a_melhor'),
        [BISON]: () => duelVote('a_melhor'),
        [CLEF2]: () => duelVote('a_melhor'),
      }),
    });
    const ledger = new BudgetLedger({ budgetUsd: 100 });
    const fallback = vi.fn(async () => ({
      ok: true as const,
      calls: 1,
      value: { winner: 'tie' as const, explanation: 'llm', canary: 'c' },
    }));
    const r = await judgeDuelOrderDecision({
      apiKey: KEY,
      stage: STAGE,
      reference: STAGE.reference ?? '',
      textA: 'MELHOR',
      textB: 'pior',
      decisionJudge: DJ3({ aggregation: 'majority' }),
      ctx: { sink: ledger },
      fallback,
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.winner).toBe('A');
    expect(fallback).not.toHaveBeenCalled();
    expect(fake.decisionRequests()).toHaveLength(3);
    expect(ledger.snapshot().byRole.duel.calls).toBe(3);
    expect(ledger.snapshot().byRole.duel.usd).toBeCloseTo(fake.billedUsd(), 12);
    expect(ledger.snapshot().byRole.judge.calls).toBe(0);
  });
});

describe('J6 — estimativa: chamadas de decisão multiplicadas pelo júri nos três caminhos', () => {
  const base = (over: Partial<RunConfig> = {}): RunConfig =>
    ({
      mode: 'compare',
      theme: 'custo do júri',
      stages: 2,
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      referenceJudging: true,
      competitorModelIds: ['fake/a', 'fake/b'],
      duels: true,
      finalists: 2,
      maxOutputTokens: 1000,
      reasoning: { competitor: 'off', judge: 'off', rewriter: 'off' },
      ...over,
    }) as RunConfig;
  const est = (cfg: RunConfig, panel?: readonly string[]) =>
    estimateRunCost(
      estimateInputFromConfig(cfg, panel !== undefined ? { decisionPanel: panel } : {}),
      CATALOG,
      { calibration: new CostCalibration(), decisionHistory: [] },
    );

  it('pointwise + duelo: 2 cenários × 2 competidores = 4 células × 3 membros; duelos 4 ordens × 3', () => {
    const cfg = base({ decisionJudge: { panel: PANEL3, aggregation: 'unanimous' } });
    const e = est(cfg);
    // 4 células de julgamento × 3 membros = 12; 4 ordens de duelo × 3 = 12.
    expect(e.assumptions.decisionCalls).toBe(4 * 3 + 4 * 3);
    const semJuri = est(base({ decisionJudge: { decisionModelId: LIQUID } }));
    expect(semJuri.assumptions.decisionCalls).toBe(4 + 4);
    // O teto do papel `judge` sobe com as chamadas extras do júri.
    expect(e.byRole.judge).toBeGreaterThan(semJuri.byRole.judge);
    expect(e.byRole.duel).toBeGreaterThan(semJuri.byRole.duel);
    // A faixa cobre decisão (low) e decisão + painel (high).
    expect(e.high).toBeGreaterThan(e.low);
  });

  it('listwise: 2 cenários × 2 competidores = 4 células × 3 membros', () => {
    const cfg = base({
      referenceJudging: false,
      decisionJudge: { panel: PANEL3, aggregation: 'majority' },
    });
    const e = est(cfg);
    expect(e.assumptions.decisionCalls).toBe(4 * 3);
    const semJuri = est(base({ referenceJudging: false, decisionJudge: { decisionModelId: LIQUID } }));
    expect(semJuri.assumptions.decisionCalls).toBe(4);
  });

  it('painel EFETIVO (pós-LGPD) menor: 3 configurados, 2 efetivos → 2 chamadas por célula', () => {
    const cfg = base({ decisionJudge: { panel: PANEL3, aggregation: 'unanimous' } });
    const e = est(cfg, [LIQUID, BISON]);
    expect(e.assumptions.decisionCalls).toBe(4 * 2 + 4 * 2);
  });

  it('painel vazio (juiz de decisão indisponível): zero chamadas de decisão (custo vira painel puro)', () => {
    const cfg = base({ decisionJudge: { panel: PANEL3, aggregation: 'unanimous' } });
    const e = est(cfg, []);
    expect(e.assumptions.decisionCalls).toBe(0);
    const puro = est(base({ judgeEngine: 'llm' }));
    expect(e.byRole.judge).toBeCloseTo(puro.byRole.judge, 12);
    expect(e.byRole.duel).toBeCloseTo(puro.byRole.duel, 12);
    expect(e.point).toBeCloseTo(e.high, 12);
  });

  it('histórico de escalada separa juiz único × júri (mesmo júri/principal)', () => {
    const rec = {
      id: 'run-juri',
      config: {
        mode: 'compare',
        judgeEngine: 'decision',
        decisionJudge: { panel: PANEL2 },
        judgeModelIds: ['fake/judge'],
      },
      stages: [
        {
          index: 0,
          spec: STAGE,
          responses: [],
          referenceJudge: {
            verdictByContestant: {},
            explanationByContestant: {},
            judgeModelId: PANEL2.join('+'),
            decisionByContestant: {
              a: { band: 'auto', verdict: 'resolve', source: 'decision' },
              b: { band: 'hitl', verdict: 'parcial', source: 'decision', escalated: 'hitl' },
            },
          },
        },
      ],
    };
    const queryJuri = { decisionModelId: LIQUID, panelModelIds: ['fake/judge'], juryModelIds: PANEL2 };
    const comJuri = decisionEscalationRateFromRecords([rec], queryJuri);
    expect(comJuri).toMatchObject({ origin: 'history', n: 2, runs: 1, value: 0.5 });
    // Sem `juryModelIds` a consulta é de juiz único: o record com júri NÃO entra.
    expect(decisionEscalationRateFromRecords([rec], { decisionModelId: LIQUID, panelModelIds: ['fake/judge'] })).toMatchObject({
      origin: 'prior',
      n: 0,
    });
    // Outro júri também não casa.
    expect(
      decisionEscalationRateFromRecords([rec], {
        decisionModelId: LIQUID,
        panelModelIds: ['fake/judge'],
        juryModelIds: [LIQUID, CLEF2],
      }),
    ).toMatchObject({ origin: 'prior', n: 0 });
  });
});

describe('J6 — BudgetExceeded sobe como controle (não vira failed/escalada)', () => {
  it('júri pointwise: BudgetExceeded no membro propaga; nenhum fallback/painel é chamado', async () => {
    const fake = panelFake(
      {
        [LIQUID]: memberReply('resolve'),
        [BISON]: memberReply('resolve'),
        [CLEF2]: memberReply('resolve'),
      },
      () => ({ text: 'não deveria chamar o painel LLM' }),
    );
    const ledger = new BudgetLedger({ budgetUsd: 0, estimateCall: () => 0.01 });
    let erro: unknown;
    try {
      await judgeStageReferenceDecision({
        stage: STAGE,
        responses: [resp('c1', 'qualquer')],
        contestants: [contestant('c1')],
        judgeModelIds: ['fake/judge'],
        apiKey: KEY,
        decisionJudge: DJ3(),
        ctx: { sink: ledger },
      });
    } catch (e) {
      erro = e;
    }
    expect(isControlSignal(erro)).toBe(true);
    expect((erro as { benchControl?: string }).benchControl).toBe('budget');
    expect(fake.decisionRequests()).toHaveLength(0);
    expect(fake.chatRequests()).toHaveLength(0);
  });

  it('júri no duelo: BudgetExceeded no membro propaga e o fallback LLM NÃO é chamado', async () => {
    const fake = useFake({
      decisions: juryDecider({
        [LIQUID]: (req) =>
          answerFor({ type: 'choice', criteria: { a_melhor: '', b_melhor: '', empate: '' } }, 'a_melhor', 0.9, 0.95),
        [BISON]: (req) =>
          answerFor({ type: 'choice', criteria: { a_melhor: '', b_melhor: '', empate: '' } }, 'a_melhor', 0.9, 0.95),
      }),
    });
    const ledger = new BudgetLedger({ budgetUsd: 0, estimateCall: () => 0.01 });
    const fallback = vi.fn(async () => ({
      ok: true as const,
      calls: 1,
      value: { winner: 'tie' as const, explanation: 'llm', canary: 'c' },
    }));
    let erro: unknown;
    try {
      await judgeDuelOrderDecision({
        apiKey: KEY,
        stage: STAGE,
        reference: STAGE.reference ?? '',
        textA: 'a',
        textB: 'b',
        decisionJudge: DJ3({ panel: PANEL2 }),
        ctx: { sink: ledger },
        fallback,
      });
    } catch (e) {
      erro = e;
    }
    expect(isControlSignal(erro)).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
    expect(fake.decisionRequests()).toHaveLength(0);
    expect(fake.chatRequests()).toHaveLength(0);
  });
});

describe('J6 — listwise e duelo usam o mesmo agregador', () => {
  it('listwise: 2 resolve + 1 parcial em majority → auto resolve; judges[0] é o rótulo do painel', async () => {
    const fake = panelFake({
      [LIQUID]: replyByCandidate((texto) => (texto.includes('certa') ? 'resolve' : 'nao')),
      [BISON]: replyByCandidate((texto) => (texto.includes('certa') ? 'resolve' : 'nao')),
      [CLEF2]: replyByCandidate((texto) => (texto.includes('certa') ? 'parcial' : 'nao')),
    });
    const r = await judgeStageListwiseDecision({
      stage: { ...STAGE, reference: undefined },
      responses: [resp('certa', 'resposta certa'), resp('errada', 'resposta errada')],
      contestants: [contestant('certa'), contestant('errada')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ3({ aggregation: 'majority' }),
    });
    expect(r.verdictByContestant).toEqual({ certa: 'resolve', errada: 'nao' });
    expect(r.rankedContestantIds).toEqual(['certa', 'errada']);
    expect(r.judges[0]?.judgeModelId).toBe(PANEL3.join('+'));
    expect(r.decisionByContestant?.certa).toMatchObject({
      band: 'auto',
      verdict: 'resolve',
      members: expect.any(Array),
    });
    expect(r.decisionByContestant?.certa?.members).toHaveLength(3);
    expect(r.decisionByContestant?.certa?.motivo).toContain('2 de 3: resolve · 1 de 3: parcial');
    expect(fake.decisionRequests()).toHaveLength(6); // 2 respostas × 3 membros
    expect(fake.chatRequests()).toHaveLength(0);
  });

  it('listwise: unanimidade rompida (hitl) escala; se a escalada falhar, fica a MAIORIA', async () => {
    const fake = panelFake(
      {
        [LIQUID]: replyByCandidate(() => 'resolve'),
        [BISON]: replyByCandidate(() => 'resolve'),
        [CLEF2]: replyByCandidate(() => 'parcial'),
      },
      () => ({ status: 400, bodyText: 'painel fora do ar' }),
    );
    const r = await judgeStageListwiseDecision({
      stage: { ...STAGE, reference: undefined },
      responses: [resp('c1', 'resposta')],
      contestants: [contestant('c1')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ3({ aggregation: 'unanimous' }),
    });
    expect(r.verdictByContestant.c1).toBe('resolve');
    expect(r.verdictSourceByContestant.c1).toBe('decision');
    expect(r.decisionByContestant!.c1).toMatchObject({ band: 'hitl', verdict: 'resolve', escalated: 'hitl' });
    expect(fake.decisionRequests()).toHaveLength(3);
    expect(fake.chatRequests().length).toBeGreaterThanOrEqual(1);
  });

  it('duelo: unanimous com 2 A + 1 B → hitl; fallback falha → fica a MAIORIA (A, confiança media, cita o placar)', async () => {
    const fake = useFake({
      decisions: juryDecider({
        [LIQUID]: () => duelVote('a_melhor'),
        [BISON]: () => duelVote('a_melhor'),
        [CLEF2]: () => duelVote('b_melhor'),
      }),
    });
    const fallback = vi.fn(async () => ({
      ok: false as const,
      calls: 1,
      error: { kind: 'judge_failed' as const, message: 'painel LLM fora do ar' },
    }));
    const r = await judgeDuelOrderDecision({
      apiKey: KEY,
      stage: STAGE,
      reference: STAGE.reference ?? '',
      textA: 'boa A',
      textB: 'boa B',
      decisionJudge: DJ3({ aggregation: 'unanimous' }),
      fallback,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.winner).toBe('A');
      expect(r.value.confianca).toBe('media');
      expect(r.value.explanation).toContain('2 de 3: A · 1 de 3: B');
      expect(r.value.explanation).toMatch(/maioria do júri/);
    }
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fake.decisionRequests()).toHaveLength(3);
    expect(r.calls).toBe(4); // 3 membros + 1 do fallback
  });

  it('duelo: sem maioria (A/B/tie) → abstain; fallback falha → erro honesto (sem veredito inventado)', async () => {
    const fake = useFake({
      decisions: juryDecider({
        [LIQUID]: () => duelVote('a_melhor'),
        [BISON]: () => duelVote('b_melhor'),
        [CLEF2]: () => duelVote('empate'),
      }),
    });
    const fallback = vi.fn(async () => ({
      ok: false as const,
      calls: 1,
      error: { kind: 'judge_failed' as const, message: 'painel LLM fora do ar' },
    }));
    const r = await judgeDuelOrderDecision({
      apiKey: KEY,
      stage: STAGE,
      reference: STAGE.reference ?? '',
      textA: 'A',
      textB: 'B',
      decisionJudge: DJ3({ aggregation: 'unanimous' }),
      fallback,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe('judge_failed');
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fake.decisionRequests()).toHaveLength(3);
  });
});

// ===========================================================================
// Superfícies de config: arena (src/web), RunConfig, round-trip e flags
// ===========================================================================

describe('J6 — config: `judging.decision.panel`/`aggregation` nas superfícies', () => {
  const ARENA = {
    format: 'arena-config@1',
    mode: 'compare',
    theme: 'júri de decisão',
    stages: 2,
    models: { datagen: 'acme/gen', judges: ['acme/judge-forte'], competitors: ['acme/alpha', 'acme/beta'] },
  };
  const RUN = {
    mode: 'compare',
    theme: 'júri',
    stages: 2,
    datagenModelId: 'acme/gen',
    judgeModelIds: ['acme/judge'],
    contestantModelId: 'acme/a',
    competitorModelIds: ['acme/a', 'acme/b'],
  };

  it('arena-config@1 (Node e web) aceita painel/agregação e mapeia ao RunConfig; round-trip preserva', () => {
    const raw = {
      ...ARENA,
      judging: { engine: 'decision', decision: { panel: PANEL3, aggregation: 'majority' } },
    };
    const parsed = parseArenaConfig(raw as never);
    expect(parsed.ok, parsed.ok ? '' : parsed.error).toBe(true);
    const web = parseArenaConfigWeb(raw as never);
    expect(web.ok, web.ok ? '' : web.error).toBe(true);
    if (!parsed.ok) return;
    const conv = arenaConfigToRunConfig(parsed.config);
    expect(conv.ok, conv.ok ? '' : conv.error).toBe(true);
    if (!conv.ok) return;
    expect(conv.config.decisionJudge).toEqual({ panel: PANEL3, aggregation: 'majority' });
    // `runs reproduce` / config export: vista arena acompanha o júri.
    const vista = runConfigToArenaConfig(conv.config);
    expect(vista.judging?.decision).toMatchObject({ panel: PANEL3, aggregation: 'majority' });
    const volta = arenaConfigToRunConfig(vista);
    expect(volta.ok && volta.config.decisionJudge).toEqual({ panel: PANEL3, aggregation: 'majority' });
  });

  it('painel inválido (alias, repetido, 1 ou 6 membros) é recusado nos dois parsers citando o campo', () => {
    const casos: Array<{ panel: string[]; msg: RegExp }> = [
      { panel: ['~liquid/d1-latest', BISON], msg: /alias móvel/ },
      { panel: [LIQUID, LIQUID], msg: /mais de uma vez/ },
      { panel: [LIQUID], msg: /2 a 5/ },
      { panel: [LIQUID, BISON, CLEF2, DREX, GOOGLE, 'x/y'], msg: /2 a 5/ },
    ];
    for (const c of casos) {
      const raw = { ...ARENA, judging: { decision: { panel: c.panel } } };
      const node = parseArenaConfig(raw as never);
      expect(node.ok, c.panel.join(',')).toBe(false);
      if (!node.ok) {
        expect(node.error).toContain('judging.decision.panel');
        expect(node.error).toMatch(c.msg);
      }
      const web = parseArenaConfigWeb(raw as never);
      expect(web.ok).toBe(false);
      if (!web.ok) expect(web.error).toContain('judging.decision.panel');
      const run = parseRunConfig({ ...RUN, decisionJudge: { panel: c.panel } });
      expect(run.ok).toBe(false);
      if (!run.ok) {
        // `parseRunConfig` agrupa os erros aninhados na chave de topo; o caminho
        // completo fica no schema do arquivo (acima) e o erro cita o campo.
        expect(run.error).toContain('decisionJudge');
        expect(run.error).toMatch(c.msg);
      }
    }
    // Agregação fora do contrato é recusada pelo schema.
    const agg = parseRunConfig({ ...RUN, decisionJudge: { panel: PANEL2, aggregation: 'plurality' } });
    expect(agg.ok).toBe(false);
    if (!agg.ok) expect(agg.error).toMatch(/unanimous.*majority/);
  });

  it('RunConfig cru aceita painel/agregação + spec e o parser preserva os campos', () => {
    const ok = parseRunConfig({
      ...RUN,
      decisionJudge: { panel: PANEL2, aggregation: 'majority', autoBand: 0.85, spec: SPEC20 },
    });
    expect(ok.ok, ok.ok ? '' : ok.error).toBe(true);
    if (ok.ok) {
      expect(ok.config.decisionJudge).toMatchObject({
        panel: PANEL2,
        aggregation: 'majority',
        autoBand: 0.85,
      });
    }
  });

  it('flags `--judge-panel`/`--judge-aggregation` preenchem `decisionJudge`; alias/repetido sai exit 3', async () => {
    const cfg = await buildFromFlags('compare', {
      theme: 'flags do júri',
      models: 'acme/a,acme/b',
      judge: ['acme/judge'],
      'judge-panel': `${LIQUID},${BISON}`,
      'judge-aggregation': 'majority',
    });
    expect(cfg.decisionJudge).toEqual({ panel: [LIQUID, BISON], aggregation: 'majority' });
    await expect(
      buildFromFlags('compare', {
        theme: 'flags do júri',
        models: 'acme/a,acme/b',
        judge: ['acme/judge'],
        'judge-panel': `${LIQUID},~liquid/d1-latest`,
      }),
    ).rejects.toMatchObject({ code: EXIT.CONFIG });
    await expect(
      buildFromFlags('compare', {
        theme: 'flags do júri',
        models: 'acme/a,acme/b',
        judge: ['acme/judge'],
        'judge-panel': `${LIQUID},${LIQUID}`,
      }),
    ).rejects.toMatchObject({ code: EXIT.CONFIG });
  });
});

// ===========================================================================
// Infra de pré-voo (catálogo congelado, sem rede)
// ===========================================================================

const CATALOG = parseModelsPayload({
  data: [
    catalogItem('fake/a', 1e-7, 2e-6),
    catalogItem('fake/b', 1e-7, 2e-6),
    catalogItem('fake/judge', 1e-7, 2e-6),
    catalogItem('fake/ref', 1e-7, 2e-6),
    catalogItem('fake/gen', 1e-7, 2e-6),
  ],
});

const PREFLIGHT_DEPS: PreflightDeps = {
  loadCatalog: async () => ({
    models: CATALOG,
    catalogSource: 'disk' as const,
    catalogScope: 'key' as const,
    fetchedAt: Date.now(),
  }),
  checkKey: async () => ({ limitRemainingUsd: 1000 }),
  info: () => undefined,
  warn: () => undefined,
};

function preflightInput(cfg: Partial<RunConfig>) {
  return {
    config: { ...cfg, budgetUsd: 100 } as RunConfig,
    budget: { kind: 'usd' as const, usd: 100 },
    apiKey: KEY,
    yes: true,
    force: false,
    agentContext: false,
  };
}

async function preflight(_label: string, cfg: Partial<RunConfig>) {
  return runPreflight(preflightInput(cfg), PREFLIGHT_DEPS, 'dry-run');
}

async function preflightReal(_label: string, cfg: Partial<RunConfig>) {
  return runPreflight(preflightInput(cfg), PREFLIGHT_DEPS, 'real');
}
