// J8 — AUDITORIA CONTÍNUA DO JUIZ (sombra): cenários de RUN com gateway falso.
//
// Nenhuma rede/gasto real: `fakeOpenRouter` + `runToCompletion`.
//   cenário 1 — 20 cenários rotulados × 4 competidores, judge-only → 80 células;
//   cenário 2 — juiz falso erra 10% → acordo ~90%, Wilson e matriz coerentes;
//   cenário 3 — pipeline com gabarito de IA errado em 2 cenários → erro do
//               pipeline, separado do judge-only;
//   cenário 4 — orçamento cobre etapas + metade da sombra → etapas completas e
//               `judgeAudit.truncated`; BudgetExceeded/RunCancelled sobem;
//   cenário 5 — cenário sem `expected` → nenhuma chamada de sombra;
//   cenário 6 — júri ligado → acordo por membro e do consenso;
//   + `shadow: off` idêntico a main; sombra ligada não altera placar/médias/
//     finais; estimativa/dry-run em linha própria; `runs show` e `normalize`.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGateway, parseModelsPayload, setDefaultGateway, type FetchLike } from '../src/openrouter.js';
import { runToCompletion as runNode } from '../src/orchestrator.js';
import { runToCompletion as runWeb } from '../web/src/engine/orchestrator.js';
import { getDataDir, setDataDir, loadRun } from '../src/storage.js';
import { resetJudgeContractMemory } from '../src/engine/judgeCalibration.js';
import { estimateInputFromConfig, estimateRunCost, formatShadowSummary } from '../src/estimate.js';
import { normalizeRunRecord } from '../src/normalize.js';
import { parseArenaConfig } from '../src/configFile.js';
import { parseArenaConfig as parseArenaConfigWeb } from '../web/src/engine/configFile.js';
import { arenaConfigToRunConfig } from '../src/arenaConfig.js';
import { parseRunConfig } from '../src/runConfigSchema.js';
import { runConfigToArenaConfig } from '../src/runArtifact.js';
import { pendingFeatureIssues } from '../src/engine/featureGate.js';
import { catalogItem, fakeOpenRouter, noSleep, type FakeChatReply, type FakeDecisionReply, type FakeRequest } from './fakeOpenRouter.js';
import { answerFor } from './fakeDecisions.js';
import { pointwiseReply } from './judgeReplies.js';
import type {
  DecisionJudgeConfig,
  JudgeAuditAggregate,
  RunConfig,
  RunRecord,
  StageSpec,
  Verdict,
} from '../src/types.js';

const KEY = 'sk-or-v1-fake-key-para-teste-j8-sombra-000000000';
const LIQUID = 'liquid/d1.3-ultra';
const BISON = 'baseten/bison-1';
const CLEF2 = 'cloudflare/clef-2';

const CATALOGO = [
  catalogItem(LIQUID, 1e-6, 0),
  catalogItem(BISON, 1e-6, 0),
  catalogItem(CLEF2, 1e-6, 0),
  catalogItem('fake/a', 1e-6, 2e-6),
  catalogItem('fake/b', 1e-6, 2e-6),
  catalogItem('fake/c', 1e-6, 2e-6),
  catalogItem('fake/d', 1e-6, 2e-6),
  catalogItem('fake/judge', 3e-6, 1.5e-5),
  catalogItem('fake/ref', 1e-6, 2e-6),
  catalogItem('fake/gen', 1e-6, 5e-6),
];
const MODELS = parseModelsPayload({ data: CATALOGO });

let tmp = '';
let dirAnterior = '';
let silencio: Array<{ mockRestore(): void }> = [];

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'pb-j8-sombra-'));
  dirAnterior = getDataDir();
  setDataDir(tmp);
  silencio = [
    vi.spyOn(console, 'log').mockImplementation(() => undefined),
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});

afterAll(() => {
  silencio.forEach((s) => s.mockRestore());
  setDataDir(dirAnterior);
  rmSync(tmp, { recursive: true, force: true });
});

async function comGateway<T>(fake: ReturnType<typeof fakeOpenRouter>, fn: () => Promise<T>): Promise<T> {
  const anterior = setDefaultGateway(createGateway({ fetch: fake.fetch as FetchLike, sleep: noSleep }));
  try {
    return await fn();
  } finally {
    setDefaultGateway(anterior);
  }
}

const stage = (i: number, over: Partial<StageSpec> = {}): StageSpec => ({
  question: `CEN-${i} Qual time deve atender o ticket?`,
  productContext: 'Suporte de e-commerce; pagamentos e frontend.',
  maxTokens: 200,
  expected: 'ok',
  labelSet: ['ok', 'falha'],
  ...over,
});

/** Resposta de decisão tipada: veredito declarado + critérios. */
function decisao(verdict: Verdict, confidence = 0.95): (req: FakeRequest) => FakeDecisionReply {
  return (req) => {
    const answers: Record<string, unknown> = {};
    for (const [qid, raw] of Object.entries((req.questions ?? {}) as Record<string, unknown>)) {
      const q = raw as { type?: unknown; criteria?: unknown };
      answers[qid] = qid === 'verdict' ? answerFor(q, verdict, 0.9, confidence) : answerFor(q, true, 0.9, confidence);
    }
    return { answers };
  };
}

/** Índice do cenário (`CEN-<i>`) no estado da decisão ou no texto do pedido. */
function cenarioDe(req: FakeRequest, onde: 'estado' | 'user' = 'estado'): number | undefined {
  const texto =
    onde === 'estado'
      ? String((req.state as { tarefa?: unknown } | undefined)?.tarefa ?? '')
      : String(req.user ?? '');
  const m = /CEN-(\d+)/.exec(texto);
  return m ? Number(m[1]) : undefined;
}

type RespostaChat = (req: FakeRequest, n: number) => FakeChatReply;

/** Chat do fake: competidores por modelo e gabarito por cenário. */
function chatFake(opts: {
  competidores: (req: FakeRequest) => string;
  gabarito?: (i: number | undefined) => string;
  custo?: number;
}): RespostaChat {
  return (req) => {
    const texto = req.model === 'fake/ref' || /MODELO DE REFERÊNCIA/.test(req.system)
      ? (opts.gabarito?.(cenarioDe(req, 'user')) ?? 'ok')
      : opts.competidores(req);
    return {
      text: texto,
      ...(opts.custo !== undefined ? { usage: { prompt_tokens: 10, completion_tokens: 5, cost: opts.custo } } : {}),
    };
  };
}

function configBase(over: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: 'compare',
    theme: 'suporte',
    stages: 3,
    customStages: [stage(0), stage(1), stage(2)],
    competitorModelIds: ['fake/a', 'fake/b'],
    judgeModelIds: ['fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: false,
    duels: false,
    finalists: 0,
    timeoutMs: 5_000,
    ...over,
  } as RunConfig;
}

function auditDe(rec: RunRecord): JudgeAuditAggregate {
  expect(rec.judgeAudit, 'run deveria ter judgeAudit').toBeDefined();
  return rec.judgeAudit!;
}

// ===========================================================================
// Cenário 1 — 20 cenários rotulados × 4 competidores, judge-only → 80 células
// ===========================================================================

describe('J8 cenário 1 — 20 rotulados × 4 competidores, judge-only: 80 células', () => {
  const cfg = (): RunConfig =>
    configBase({
      stages: 20,
      customStages: Array.from({ length: 20 }, (_, i) => stage(i)),
      competitorModelIds: ['fake/a', 'fake/b', 'fake/c', 'fake/d'],
      decisionJudge: { shadow: 'judge-only', shadowRate: 1 },
    } as Partial<RunConfig>);

  it('Node: 80 células de sombra, judgeAudit.n = 80, nenhum juiz real chamado', async () => {
    const fake = fakeOpenRouter({
      catalog: CATALOGO,
      chat: chatFake({ competidores: () => 'ok' }),
      decisions: decisao('resolve'),
    });
    const rec = await comGateway(fake, () => runNode(cfg(), KEY, {}));

    const audit = auditDe(rec);
    expect(audit.n).toBe(80);
    expect(audit.eligibleCells).toBe(80);
    expect(audit.eligibleStages).toBe(20);
    expect(audit.stagesAudited).toBe(20);
    expect(audit.correct).toBe(80);
    expect(audit.agreement).toBe(1);
    expect(audit.mode).toBe('judge-only');
    expect(audit.byMode['judge-only']).toEqual({ n: 80, correct: 80, errors: 0, agreement: 1 });
    expect(audit.calls.judge).toBe(80);
    expect(audit.calls.gabarito).toBe(0);
    expect(fake.decisionRequests()).toHaveLength(80);

    // O julgamento REAL continua ground-truth; a sombra não toca `stage.judge`.
    for (const st of rec.stages) {
      expect(st.judge?.verdictSourceByContestant?.['fake/a']).toBe('ground-truth');
      expect(st.referenceJudge).toBeUndefined();
      expect(st.judgeAudit?.n).toBe(4);
      expect(st.judgeAudit?.mode).toBe('judge-only');
      expect(st.judgeAudit?.cells).toHaveLength(4);
    }
  });

  it('SPA (espelho web): mesmo cenário → mesmo n=80 e acordo', async () => {
    const fake = fakeOpenRouter({
      catalog: CATALOGO,
      chat: chatFake({ competidores: () => 'ok' }),
      decisions: decisao('resolve'),
    });
    const rec = (await comGateway(fake, () => runWeb(cfg() as never, KEY, {}))) as unknown as RunRecord;
    const audit = auditDe(rec);
    expect(audit.n).toBe(80);
    expect(audit.agreement).toBe(1);
    expect(fake.decisionRequests()).toHaveLength(80);
  });

  it('motor `llm` (sem juiz de decisão): judge-only chama o painel LLM com referência=rótulo', async () => {
    const fake = fakeOpenRouter({
      catalog: CATALOGO,
      chat: (req) => {
        if (req.model === 'fake/judge') return { text: pointwiseReply(req, 'resolve') };
        return { text: 'ok' };
      },
    });
    const rec = await comGateway(fake, () =>
      runNode(
        configBase({
          stages: 2,
          customStages: [stage(0), stage(1)],
          competitorModelIds: ['fake/a', 'fake/b'],
          judgeEngine: 'llm',
          referenceJudging: true,
          decisionJudge: { shadow: 'judge-only', shadowRate: 1 },
        } as Partial<RunConfig>),
        KEY,
        {},
      ),
    );
    const audit = auditDe(rec);
    expect(audit.n).toBe(4);
    expect(audit.agreement).toBe(1);
    expect(audit.calls.judge).toBe(4);
    expect(audit.precisionByBand.llm).toEqual({ n: 4, correct: 4, precision: 1 });
    expect(audit.escalationRate).toBe(0);
    expect(fake.chatRequests().filter((r) => r.model === 'fake/judge')).toHaveLength(4);
  });
});

// ===========================================================================
// Cenário 2 — juiz falso erra 10% → acordo ~90%, Wilson e matriz coerentes
// ===========================================================================

describe('J8 cenário 2 — juiz falso erra 10%: acordo ~90% com Wilson e matriz coerente', () => {
  const cfg = (): RunConfig =>
    configBase({
      stages: 20,
      customStages: Array.from({ length: 20 }, (_, i) => stage(i)),
      competitorModelIds: ['fake/a', 'fake/b', 'fake/c', 'fake/d'],
      decisionJudge: { shadow: 'judge-only', shadowRate: 1 },
    } as Partial<RunConfig>);

  it('72/80 = 90%; erros em 2 cenários (8 células) caem em resolve→parcial; Wilson/AC2/matriz', async () => {
    const fake = fakeOpenRouter({
      catalog: CATALOGO,
      chat: chatFake({
        competidores: (req) => (cenarioDe(req, 'user')! < 10 ? 'ok' : 'falha'),
      }),
      decisions: (req) => {
        const i = cenarioDe(req);
        const verdict: Verdict = i === 0 || i === 1 ? 'parcial' : i! < 10 ? 'resolve' : 'nao';
        return decisao(verdict)(req);
      },
    });
    const rec = await comGateway(fake, () => runNode(cfg(), KEY, {}));
    const audit = auditDe(rec);
    expect(audit.n).toBe(80);
    expect(audit.scored).toBe(80);
    expect(audit.correct).toBe(72);
    expect(audit.agreement).toBe(0.9);
    expect(audit.wilson).toEqual({ low: 0.8149, high: 0.9485, level: 0.95, n: 80 });
    expect(audit.confusion.resolve).toEqual({ resolve: 32, parcial: 8, nao: 0, failed: 0 });
    expect(audit.confusion.nao).toEqual({ resolve: 0, parcial: 0, nao: 40, failed: 0 });
    expect(audit.confusion.parcial).toEqual({ resolve: 0, parcial: 0, nao: 0, failed: 0 });
    // Todas as células em banda auto: precisão por banda = acordo; escalada 0.
    expect(audit.precisionByBand.auto).toEqual({ n: 80, correct: 72, precision: 0.9 });
    expect(audit.escalationRate).toBe(0);
    expect(audit.errors).toEqual({ judge: 8, pipeline: 0 });
    // AC2 de Gwet (3 categorias) fica entre 0 e 1 e coerente com a tabela.
    expect(audit.ac2).not.toBeNull();
    expect(audit.ac2!).toBeGreaterThan(0.7);
    expect(audit.ac2!).toBeLessThan(1);
    expect(audit.ac2N).toBe(80);
  });
});

// ===========================================================================
// Cenário 3 — pipeline com gabarito de IA errado em 2 cenários
// ===========================================================================

describe('J8 cenário 3 — pipeline com gabarito de IA errado: erro do pipeline, separado do judge-only', () => {
  const cfg = (mode: 'judge-only' | 'pipeline'): RunConfig =>
    configBase({
      customStages: Array.from({ length: 6 }, (_, i) => stage(i)),
      competitorModelIds: ['fake/a', 'fake/b'],
      decisionJudge: { shadow: mode, shadowRate: 1 },
    } as Partial<RunConfig>);

  function fakeCenario3() {
    return fakeOpenRouter({
      catalog: CATALOGO,
      chat: chatFake({
        competidores: () => 'ok',
        // Gabarito de IA ERRADO nos cenários 0 e 1; certo nos demais.
        gabarito: (i) => (i === 0 || i === 1 ? 'falha' : 'ok'),
      }),
      decisions: (req) => {
        // O juiz confia na referência errada: vota 'nao' quando o gabarito é 'falha'.
        const ref = String((req.state as { referencia?: unknown } | undefined)?.referencia ?? '');
        return decisao(ref.includes('falha') ? 'nao' : 'resolve')(req);
      },
    });
  }

  it('pipeline: gabarito errado em 2 cenários → 4 erros de pipeline, gabaritoMismatchStages=2 e custo gabarito', async () => {
    const fake = fakeCenario3();
    const rec = await comGateway(fake, () => runNode(cfg('pipeline'), KEY, {}));
    const audit = auditDe(rec);
    expect(audit.mode).toBe('pipeline');
    expect(audit.n).toBe(12);
    expect(audit.correct).toBe(8);
    expect(audit.errors).toEqual({ judge: 0, pipeline: 4 });
    expect(audit.byMode.pipeline).toEqual({ n: 12, correct: 8, errors: 4, agreement: 0.6667 });
    expect(audit.byMode['judge-only']).toEqual({ n: 0, correct: 0, errors: 0, agreement: null });
    expect(audit.gabaritoMismatchStages).toBe(2);
    // O gabarito de IA é custo REAL da sombra (papel existente `gabarito`).
    expect(audit.costByRole.gabarito).toBeGreaterThan(0);
    expect(audit.calls.gabarito).toBe(6);
    expect(audit.calls.judge).toBe(12);
    // Células dos cenários errados carregam a causa.
    const erradas = rec.stages.flatMap((s) => s.judgeAudit?.cells ?? []).filter((c) => !c.agrees);
    expect(erradas).toHaveLength(4);
    expect(erradas.every((c) => c.gabaritoMatched === false && c.errorSource === 'pipeline')).toBe(true);
    // A etapa real segue ground-truth (nada da sombra entra no veredito real).
    expect(rec.stages.every((s) => s.judge?.verdictSourceByContestant?.['fake/a'] === 'ground-truth')).toBe(true);
  });

  it('judge-only no MESMO fake: sem gabarito, sem erro de pipeline — erros ficam em `judge`', async () => {
    const fake = fakeCenario3();
    const rec = await comGateway(fake, () => runNode(cfg('judge-only'), KEY, {}));
    const audit = auditDe(rec);
    expect(audit.mode).toBe('judge-only');
    expect(audit.n).toBe(12);
    expect(audit.correct).toBe(12);
    expect(audit.errors).toEqual({ judge: 0, pipeline: 0 });
    expect(audit.byMode['judge-only']).toEqual({ n: 12, correct: 12, errors: 0, agreement: 1 });
    expect(audit.byMode.pipeline).toEqual({ n: 0, correct: 0, errors: 0, agreement: null });
    expect(audit.calls.gabarito).toBe(0);
    expect(audit.costByRole.gabarito).toBe(0);
    expect(audit.gabaritoMismatchStages).toBe(0);
  });

  it('pipeline com `referenceJudging: true`: o gabarito de IA da sombra é próprio (novo) e os erros continuam do pipeline', async () => {
    const fake = fakeCenario3();
    const rec = await comGateway(fake, () =>
      runNode(
        configBase({
          customStages: Array.from({ length: 6 }, (_, i) => stage(i)),
          competitorModelIds: ['fake/a', 'fake/b'],
          referenceJudging: true,
          decisionJudge: { shadow: 'pipeline', shadowRate: 1 },
        } as Partial<RunConfig>),
        KEY,
        {},
      ),
    );
    const audit = auditDe(rec);
    expect(audit.n).toBe(12);
    expect(audit.errors).toEqual({ judge: 0, pipeline: 4 });
    expect(audit.gabaritoMismatchStages).toBe(2);
    // O real gerou 6 gabaritos (fase 1.5) e a sombra gerou os SEUS 6 (custo próprio).
    expect(audit.calls.gabarito).toBe(6);
    expect(audit.costByRole.gabarito).toBeGreaterThan(0);
    expect(rec.stages.every((s) => s.spec?.reference?.trim() && s.judge?.verdictSourceByContestant?.['fake/a'] === 'ground-truth')).toBe(true);
  });
});

// ===========================================================================
// Cenário 5 — cenário sem `expected` → nenhuma chamada de sombra
// ===========================================================================

describe('J8 cenário 5 — cenário sem `expected`: nenhuma chamada de sombra', () => {
  it('só o cenário rotulado é auditado; o sem rótulo não gera `stage.judgeAudit` nem chamada extra', async () => {
    const config = configBase({
      stages: 2,
      customStages: [
        stage(0),
        {
          question: 'LIVRE-1 Como trocar o produto?',
          productContext: 'Trocas em 30 dias.',
          maxTokens: 200,
        },
      ],
      competitorModelIds: ['fake/a', 'fake/b'],
      decisionJudge: { shadow: 'judge-only', shadowRate: 1 },
    } as Partial<RunConfig>);
    const fake = fakeOpenRouter({
      catalog: CATALOGO,
      chat: chatFake({ competidores: () => 'ok' }),
      decisions: decisao('resolve'),
    });
    const rec = await comGateway(fake, () => runNode(config, KEY, {}));
    const audit = auditDe(rec);
    expect(audit.eligibleStages).toBe(1);
    expect(audit.eligibleCells).toBe(2);
    expect(audit.n).toBe(2);
    expect(audit.eligibleCells).toBe(2);
    expect(rec.stages[0].judgeAudit?.n).toBe(2);
    expect(rec.stages[1].judgeAudit).toBeUndefined();
    // O cenário sem rótulo é julgado pelo juiz REAL (listwise, 2 competidores);
    // a sombra só chama para o rotulado (2 células) — nunca duplica o livre.
    const pedidos = fake.decisionRequests();
    const livres = pedidos.filter((r) => String((r.state as { tarefa?: unknown } | undefined)?.tarefa ?? '').includes('LIVRE-1'));
    const rotulados = pedidos.filter((r) => String((r.state as { tarefa?: unknown } | undefined)?.tarefa ?? '').includes('CEN-0'));
    expect(livres).toHaveLength(2);
    expect(rotulados).toHaveLength(2);
  });
});

// ===========================================================================
// Cenário 6 — júri ligado: acordo por membro e do consenso
// ===========================================================================

describe('J8 cenário 6 — júri ligado: auditoria guarda o acordo de cada membro e o do consenso', () => {
  it('3 membros: acordo individual por membro + consenso, `members[]` por célula e custo do júri', async () => {
    const config = configBase({
      customStages: Array.from({ length: 3 }, (_, i) => stage(i)),
      competitorModelIds: ['fake/a', 'fake/b'],
      decisionJudge: {
        panel: [LIQUID, BISON, CLEF2],
        aggregation: 'majority',
        shadow: 'judge-only',
        shadowRate: 1,
      },
    } as Partial<RunConfig>);
    const fake = fakeOpenRouter({
      catalog: CATALOGO,
      chat: chatFake({ competidores: () => 'ok' }),
      decisions: (req) => {
        const i = cenarioDe(req);
        if (req.model === LIQUID) return decisao('resolve')(req);
        if (req.model === BISON) return decisao(i! >= 1 ? 'parcial' : 'resolve')(req);
        if (req.model === CLEF2) return decisao(i === 2 ? 'parcial' : 'resolve')(req);
        return { status: 400, bodyText: `membro inesperado: ${req.model}` };
      },
    });
    const rec = await comGateway(fake, () => runNode(config, KEY, {}));
    const audit = auditDe(rec);
    // 3 cenários × 2 competidores = 6 células × 3 membros = 18 decisões.
    expect(audit.n).toBe(6);
    expect(audit.calls.judge).toBe(18);
    expect(fake.decisionRequests()).toHaveLength(18);
    // Consenso (maioria): cenário 0 resolve (3/3), cenário 1 resolve (2/3),
    // cenário 2 parcial (2/3) → 4 de 6 acordos com o rótulo resolve.
    expect(audit.correct).toBe(4);
    expect(audit.agreement).toBe(0.6667);
    expect(audit.errors).toEqual({ judge: 2, pipeline: 0 });
    expect(audit.byMember?.[LIQUID]).toMatchObject({ n: 6, voted: 6, correct: 6, agreement: 1 });
    expect(audit.byMember?.[BISON]).toMatchObject({ n: 6, voted: 6, correct: 2, agreement: 0.3333 });
    expect(audit.byMember?.[CLEF2]).toMatchObject({ n: 6, voted: 6, correct: 4, agreement: 0.6667 });
    // Cada célula guarda os 3 votos declarados e o acordo individual.
    const todas = rec.stages.flatMap((s) => s.judgeAudit?.cells ?? []);
    expect(todas).toHaveLength(6);
    for (const c of todas) {
      expect(c.members?.map((m) => m.modelId)).toEqual([LIQUID, BISON, CLEF2]);
      expect(c.members?.every((m) => typeof m.agrees === 'boolean')).toBe(true);
    }
    // Cenário 2: consenso parcial ≠ resolve; os 3 membros votaram diferente do rótulo.
    const cenario2 = todas.filter((c) => c.stageIndex === 2);
    expect(cenario2).toHaveLength(2);
    expect(cenario2.every((c) => c.shadow === 'parcial' && c.agrees === false)).toBe(true);
    expect(cenario2[0].members).toEqual([
      // LIQUID votou o rótulo (resolve) — o consenso é que divergiu (parcial).
      { modelId: LIQUID, verdict: 'resolve', band: 'auto', agrees: true },
      { modelId: BISON, verdict: 'parcial', band: 'auto', agrees: false },
      { modelId: CLEF2, verdict: 'parcial', band: 'auto', agrees: false },
    ]);
  });
});

// ===========================================================================
// Cenário 4 — orçamento: a sombra é grupo próprio, por último, e cortada primeiro
// ===========================================================================

describe('J8 cenário 4 — orçamento: cobre as etapas + metade da sombra → etapas completas, truncated', () => {
  const cfgOrcamento = (over: Partial<RunConfig> = {}): RunConfig =>
    configBase({
      stages: 6,
      customStages: Array.from({ length: 6 }, (_, i) => stage(i)),
      competitorModelIds: ['fake/a', 'fake/b'],
      decisionJudge: { shadow: 'judge-only', shadowRate: 1 },
      ...over,
    } as Partial<RunConfig>);

  it('porta suave por etapa corta metade da sombra; as 6 etapas reais ficam completas', async () => {
    const base = cfgOrcamento({ budgetUsd: 5 });
    const estSemSombra = estimateRunCost(
      estimateInputFromConfig({
        ...base,
        decisionJudge: { shadow: 'off' },
      } as RunConfig),
      MODELS,
      { unknownPrice: 'worst-case' },
    );
    const estComSombra = estimateRunCost(estimateInputFromConfig(base), MODELS, { unknownPrice: 'worst-case' });
    const shadow = estComSombra.shadow!;
    expect(shadow.cells).toBe(12);
    expect(shadow.calls.decision).toBe(12);
    expect(shadow.perCellJudgeUsd).toBeGreaterThan(0);
    const realProj = estSemSombra.byRole.competitor + estSemSombra.byRole.judge;
    const perComp = realProj / 12;
    const perCell = shadow.perCellJudgeUsd;
    // Orçamento = etapas reais + metade da sombra (6 de 12 células) + folga
    // para as reservas em voo; a 4ª etapa de sombra já não cabe.
    const budget = realProj + 6.5 * perCell;
    const fake = fakeOpenRouter({
      catalog: CATALOGO,
      chat: () => ({ text: 'ok', usage: { prompt_tokens: 10, completion_tokens: 5, cost: perComp } }),
      decisions: (req) => ({ ...decisao('resolve')(req), usage: { cost: perCell } }),
    });
    const rec = await comGateway(fake, () =>
      runNode(cfgOrcamento({ budgetUsd: budget }), KEY, {}),
    );
    const audit = auditDe(rec);
    // Nenhuma etapa real ficou incomplete; o corte foi só na sombra.
    expect(rec.stages).toHaveLength(6);
    expect(rec.stages.every((s) => !s.incomplete && s.judge !== undefined)).toBe(true);
    expect(audit.truncated).toBe(true);
    expect(audit.truncatedAtStage).toBe(3);
    expect(audit.n).toBe(6); // 3 etapas × 2 competidores
    expect(audit.n).toBeLessThan(12);
    expect(audit.eligibleCells).toBe(12);
    expect(rec.status).toBe('finished');
    expect(rec.budgetExhausted).toBeFalsy();
    expect(audit.costByRole.judge).toBeCloseTo(6 * perCell, 6);
    // A etapa cortada tem auditoria truncada, sem células; as seguintes não rodaram.
    expect(rec.stages[3].judgeAudit).toMatchObject({ truncated: true, n: 0, sampled: 2 });
    expect(rec.stages[4].judgeAudit).toBeUndefined();
    expect(rec.stages[5].judgeAudit).toBeUndefined();
  });

  it('BudgetExceeded durante a sombra SOBE como controle; etapas reais continuam completas', async () => {
    // Catálogo: competidor baratíssimo (reservas não atrapalham) e modelo de
    // decisão caro; a pergunta longa faz a reserva REAL da decisão estourar o teto
    // que a estimativa (tokens curtos) julgava suficiente.
    const CAT_CARO = [
      catalogItem(LIQUID, 1e-3, 0),
      catalogItem('fake/a', 1e-9, 1e-9),
      catalogItem('fake/b', 1e-9, 1e-9),
      catalogItem('fake/judge', 1e-9, 1e-9),
      catalogItem('fake/ref', 1e-9, 1e-9),
    ];
    const MODELS_CARO = parseModelsPayload({ data: CAT_CARO });
    const longa = 'CEN-0 ' + 'x'.repeat(30_000);
    const cfg = configBase({
      stages: 4,
      customStages: [stage(0, { question: longa }), stage(1), stage(2), stage(3)],
      competitorModelIds: ['fake/a', 'fake/b'],
      decisionJudge: { shadow: 'judge-only', shadowRate: 1 },
    } as Partial<RunConfig>);
    const est = estimateRunCost(estimateInputFromConfig(cfg), MODELS_CARO, { unknownPrice: 'worst-case' });
    const perCell = est.shadow!.perCellJudgeUsd;
    expect(perCell).toBeGreaterThan(0);
    // Real = 8 chamadas de chat × US$ 0,001 (default do fake); orçamento cobre
    // as etapas + ~2 células de sombra pela ESTIMATIVA — mas a reserva real da
    // decisão longa é muito maior e dispara BudgetExceeded.
    const budget = 8 * 0.001 + 2.1 * perCell;
    const fake = fakeOpenRouter({
      catalog: CAT_CARO,
      chat: () => ({ text: 'ok' }),
      decisions: decisao('resolve'),
    });
    const rec = await comGateway(fake, () => runNode({ ...cfg, budgetUsd: budget } as RunConfig, KEY, {}));
    expect(rec.status).toBe('aborted');
    expect(rec.stoppedReason).toBe('budget');
    expect(rec.budgetExhausted).toBe(true);
    // A sombra foi cortada e a auditoria ficou gravada; NENHUMA etapa real
    // virou `incomplete` por causa dela.
    expect(rec.judgeAudit?.truncated).toBe(true);
    expect(rec.stages.every((s) => !s.incomplete && s.judge !== undefined)).toBe(true);
  });

  it('RunCancelled durante a sombra SOBE como controle (auditoria truncada, etapas reais completas)', async () => {
    const ac = new AbortController();
    let primeira = true;
    const fake = fakeOpenRouter({
      catalog: CATALOGO,
      chat: () => ({ text: 'ok' }),
      decisions: (req) => {
        if (primeira) {
          primeira = false;
          ac.abort(new Error('cancelado no teste'));
        }
        return decisao('resolve')(req);
      },
    });
    const rec = await comGateway(fake, () =>
      runNode(cfgOrcamento(), KEY, { signal: ac.signal }),
    );
    expect(rec.status).toBe('aborted');
    expect(rec.stoppedReason).toBe('cancelled');
    expect(rec.judgeAudit?.truncated).toBe(true);
    expect(rec.stages.every((s) => !s.incomplete && s.judge !== undefined)).toBe(true);
  });
});

// ===========================================================================
// Invariantes: shadow off idêntico a main; sombra ligada não muda resultado real
// ===========================================================================

describe('J8 — `shadow: off` idêntico a main; sombra ligada não altera placar/médias/vencedor/finais', () => {
  const cfgCompleto = (dj?: DecisionJudgeConfig): RunConfig =>
    configBase({
      stages: 3,
      customStages: [stage(0), stage(1), stage(2)],
      competitorModelIds: ['fake/a', 'fake/b'],
      referenceJudging: true,
      duels: true,
      finalists: 2,
      ...(dj !== undefined ? { decisionJudge: dj } : {}),
    } as Partial<RunConfig>);

  function fakeCompleto(): ReturnType<typeof fakeOpenRouter> {
    return fakeOpenRouter({
      catalog: CATALOGO,
      chat: chatFake({
        competidores: (req) => (req.model === 'fake/a' ? 'ok' : 'falha'),
        gabarito: () => 'ok',
      }),
      decisions: decisao('resolve'),
    });
  }

  /** Remove só o que é volátil entre duas execuções (ids, relógio, latência). */
  function semVolateis(rec: RunRecord): unknown {
    const clone = JSON.parse(JSON.stringify(rec)) as Record<string, unknown>;
    const apagar = (o: unknown, chaves: Set<string>): void => {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) {
        for (const x of o) apagar(x, chaves);
        return;
      }
      for (const k of Object.keys(o as Record<string, unknown>)) {
        if (chaves.has(k)) delete (o as Record<string, unknown>)[k];
        else apagar((o as Record<string, unknown>)[k], chaves);
      }
    };
    apagar(clone, new Set(['id', 'startedAt', 'finishedAt', 'capturedAt', 'pinnedAt', 'latencyMs', 'latencyTotalMs', 'previousRunId']));
    return clone;
  }

  async function emDirNovo<T>(fn: () => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), 'pb-j8-dir-'));
    const ant = getDataDir();
    resetJudgeContractMemory();
    setDataDir(dir);
    try {
      return await fn();
    } finally {
      setDataDir(ant);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('`shadow: "off"` (e shadowRate sem modo ativo) é idêntico a rodar sem o campo', async () => {
    const semCampo = await emDirNovo(() =>
      comGateway(fakeCompleto(), () => runNode(cfgCompleto(), KEY, {})),
    );
    const off = await emDirNovo(() =>
      comGateway(fakeCompleto(), () =>
        runNode(cfgCompleto({ shadow: 'off', shadowRate: 0.25 }), KEY, {}),
      ),
    );
    expect(off.judgeAudit).toBeUndefined();
    expect(off.stages.every((s) => s.judgeAudit === undefined)).toBe(true);
    expect(semVolateis(off)).toEqual(semVolateis(semCampo));
    // O config inativo não vaza para o record: idêntico ao de main.
    expect(off.config.decisionJudge?.shadow).toBeUndefined();
    expect(off.config.decisionJudge?.shadowRate).toBeUndefined();
  });

  it('sombra ligada: placar, judge-score, standings, finalistas, duelos e vereditos reais idênticos', async () => {
    const semSombra = await emDirNovo(() =>
      comGateway(fakeCompleto(), () => runNode(cfgCompleto(), KEY, {})),
    );
    const comSombra = await emDirNovo(() =>
      comGateway(fakeCompleto(), () =>
        runNode(cfgCompleto({ shadow: 'judge-only', shadowRate: 1 }), KEY, {}),
      ),
    );
    const real = (r: RunRecord) => ({
      scoreboard: r.scoreboard,
      judgeScoreByContestant: r.judgeScoreByContestant,
      standings: r.standings,
      finalists: r.finalists,
      stages: r.stages.map((s) => ({
        index: s.index,
        judge: s.judge,
        referenceJudge: s.referenceJudge,
        duels: s.duels,
        responses: s.responses,
        incomplete: s.incomplete,
        error: s.error,
      })),
    });
    expect(semVolateis(real(comSombra))).toEqual(semVolateis(real(semSombra)));
    // A sombra rodou de fato e NÃO entrou no resultado real.
    expect(comSombra.judgeAudit?.n).toBe(6);
    expect(semSombra.judgeAudit).toBeUndefined();
    expect(comSombra.finalists?.length).toBe(2);
    expect(comSombra.standings?.length).toBeGreaterThan(0);
    // `normalizeRunRecord` preserva a auditoria (recarregar do disco/IndexedDB).
    const relido = normalizeRunRecord(JSON.parse(JSON.stringify(comSombra)));
    expect(relido.judgeAudit).toEqual(comSombra.judgeAudit);
    expect(relido.stages.map((s) => s.judgeAudit)).toEqual(comSombra.stages.map((s) => s.judgeAudit));
  });

  it('shadowRate 0.25: ~1/4 das células e exatamente as MESMAS em reexecução', async () => {
    const cfg = () =>
      configBase({
        stages: 20,
        customStages: Array.from({ length: 20 }, (_, i) => stage(i)),
        competitorModelIds: ['fake/a', 'fake/b', 'fake/c', 'fake/d'],
        decisionJudge: { shadow: 'judge-only', shadowRate: 0.25 },
      } as Partial<RunConfig>);
    const rodar = () =>
      comGateway(
        fakeOpenRouter({
          catalog: CATALOGO,
          chat: chatFake({ competidores: () => 'ok' }),
          decisions: decisao('resolve'),
        }),
        () => runNode(cfg(), KEY, {}),
      );
    const r1 = await rodar();
    const r2 = await rodar();
    const celulas = (r: RunRecord) =>
      r.stages.flatMap((s) => (s.judgeAudit?.cells ?? []).map((c) => `${c.stageIndex}:${c.contestantId}`)).sort();
    const a = celulas(r1);
    const b = celulas(r2);
    expect(a).toEqual(b);
    expect(a.length).toBe(r1.judgeAudit!.n);
    expect(a.length).toBeGreaterThan(8);
    expect(a.length).toBeLessThan(34);
    expect(r1.judgeAudit!.eligibleCells).toBe(80);
    expect(r1.judgeAudit!.agreement).toBe(1);
  });
});

// ===========================================================================
// Estimativa em linha própria
// ===========================================================================

describe('J8 — estimativa: sombra em linha própria, sem papel de custo novo', () => {
  const base = (dj?: DecisionJudgeConfig): RunConfig =>
    configBase({
      stages: 4,
      customStages: [stage(0), stage(1), stage(2), stage(3)],
      competitorModelIds: ['fake/a', 'fake/b'],
      ...(dj !== undefined ? { decisionJudge: dj } : {}),
    } as Partial<RunConfig>);

  it('shadow off não cria `shadow` nem muda a estimativa (golden)', () => {
    const sem = estimateRunCost(estimateInputFromConfig(base()), MODELS, { unknownPrice: 'worst-case' });
    const off = estimateRunCost(
      estimateInputFromConfig(base({ shadow: 'off', shadowRate: 0.25 })),
      MODELS,
      { unknownPrice: 'worst-case' },
    );
    expect(sem.shadow).toBeUndefined();
    expect(off).toEqual(sem);
  });

  it('judge-only: 8 células × 1 chamada de decisão; custo em `judge` e linha `shadow`', () => {
    const est = estimateRunCost(
      estimateInputFromConfig(base({ shadow: 'judge-only', shadowRate: 1 })),
      MODELS,
      { unknownPrice: 'worst-case' },
    );
    const s = est.shadow!;
    expect(s).toMatchObject({ mode: 'judge-only', rate: 1, cells: 8, stages: 4 });
    expect(s.calls).toMatchObject({ judge: 8, decision: 8, panel: 0, gabarito: 0, total: 8 });
    expect(s.byRole.gabarito).toBe(0);
    expect(s.byRole.judge).toBeGreaterThan(0);
    expect(s.usd).toBeCloseTo(s.byRole.judge + s.byRole.gabarito, 12);
    // A linha está somada no papel existente `judge` (sem novo papel de custo).
    expect(est.byRole.judge).toBeGreaterThanOrEqual(s.byRole.judge);
    expect(Object.keys(est.byRole)).not.toContain('shadow');
    const texto = formatShadowSummary(s, (usd) => `US$ ${usd.toFixed(4)}`);
    expect(texto).toContain('judge-only');
    expect(texto).toContain('8 célula(s)');
    expect(texto).toContain('8 chamada(s) de decisão');
    expect(texto).toContain('incluído em judge/gabarito');
  });

  it('pipeline: gabarito de IA em `gabarito` + cascata (decisão + escalada do pior caso)', () => {
    const est = estimateRunCost(
      estimateInputFromConfig(base({ shadow: 'pipeline', shadowRate: 1 })),
      MODELS,
      { unknownPrice: 'worst-case' },
    );
    const s = est.shadow!;
    expect(s).toMatchObject({ mode: 'pipeline', cells: 8, stages: 4 });
    expect(s.calls.gabarito).toBe(4);
    expect(s.calls.decision).toBe(8);
    expect(s.calls.panel).toBe(8); // 1 juiz LLM no painel × 8 células (pior caso)
    expect(s.calls.total).toBe(20);
    expect(s.byRole.gabarito).toBeGreaterThan(0);
    expect(s.byRole.judge).toBeGreaterThan(0);
    expect(est.byRole.gabarito).toBeGreaterThanOrEqual(s.byRole.gabarito);
    const texto = formatShadowSummary(s, (usd) => `US$ ${usd.toFixed(4)}`);
    expect(texto).toContain('pipeline');
    expect(texto).toContain('8 escalas ao painel (pior caso)');
    expect(texto).toContain('4 gabarito(s) de IA');
  });
});

// ===========================================================================
// CLI: `--dry-run` em linha própria e `runs show`
// ===========================================================================

describe('J8 — CLI: `--dry-run` mostra a sombra em linha própria; `runs show` tem o bloco', { timeout: 120_000 }, () => {
  const ROOT = fileURLToPath(new URL('..', import.meta.url));
  // tsx direto (não `nodeOrTsx`): o `dist/` pode estar de um build anterior;
  // o teste direcionado não roda `npm run build`.
  const TSX = join(ROOT, 'node_modules', '.bin', 'tsx');
  const ENTRY = join(ROOT, 'src', 'cli', 'index.ts');

  interface CliRun {
    status: number | null;
    stdout: string;
    stderr: string;
  }
  function cliRun(args: string[], env: Record<string, string>, cwd: string): Promise<CliRun> {
    return new Promise((resolve) => {
      const child = spawn(TSX, [ENTRY, ...args], {
        cwd,
        env: { ...process.env, CI: '1', NO_COLOR: '1', ...env },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf-8')));
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf-8')));
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  }

  it('compare --config <arena> --dry-run: linha `Sombra:` com células, chamadas e custo', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pb-j8-dry-'));
    const cwd = mkdtempSync(join(tmpdir(), 'pb-j8-dry-cwd-'));
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname.endsWith('/models')) {
        const decisoes = u.searchParams.get('output_modalities') === 'decisions';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: decisoes ? [catalogItem(LIQUID, 1e-6, 0)] : CATALOGO }));
        return;
      }
      if (u.pathname.endsWith('/key')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { label: 'fake', usage: 0, limit: null } }));
        return;
      }
      res.writeHead(404);
      res.end('nao');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    try {
      const arena = {
        format: 'arena-config@1',
        mode: 'compare',
        theme: 'suporte',
        stages: 4,
        scenarios: Array.from({ length: 4 }, (_, i) => ({
          id: `c${i}`,
          question: `CEN-${i} Qual time deve atender?`,
          productContext: 'Suporte de e-commerce.',
          maxTokens: 200,
          expected: 'ok',
          labelSet: ['ok', 'falha'],
        })),
        models: {
          datagen: 'fake/gen',
          judges: ['fake/judge'],
          competitors: ['fake/a', 'fake/b'],
        },
        judging: {
          engine: 'decision',
          decision: { shadow: 'judge-only', shadowRate: 0.5 },
        },
        duels: false,
        finalists: 0,
      };
      const configPath = join(cwd, 'arena.json');
      writeFileSync(configPath, JSON.stringify(arena, null, 2));
      const r = await cliRun(['compare', '--config', configPath, '--budget', '5', '--dry-run'], {
        PROMPT_BUILDER_HOME: home,
        OPENROUTER_BASE_URL: base,
      }, cwd);
      expect(r.status, r.stderr.slice(0, 800)).toBe(0);
      // A linha própria da sombra no dry-run (texto).
      const linha = r.stdout.split('\n').find((l) => l.startsWith('Sombra:')) ?? '';
      expect(linha, r.stdout.slice(0, 1200)).toMatch(/Sombra:\s+judge-only · taxa 0,5 · 4 célula\(s\)/);
      expect(linha).toContain('chamada(s) de decisão');
      expect(linha).toMatch(/custo \$/);
      expect(linha).toContain('incluído em judge/gabarito');
      // A config impressa no dry-run preserva os campos da sombra.
      expect(r.stdout).toContain('"shadow": "judge-only"');
      expect(r.stdout).toContain('"shadowRate": 0.5');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('runs show: bloco `sombra do juiz` no texto e `judgeAudit` no `--json`', async () => {
    const fake = fakeOpenRouter({
      catalog: CATALOGO,
      chat: chatFake({ competidores: () => 'ok' }),
      decisions: decisao('resolve'),
    });
    const rec = await comGateway(fake, () =>
      runNode(
        configBase({
          stages: 3,
          customStages: [stage(0), stage(1), stage(2)],
          competitorModelIds: ['fake/a', 'fake/b'],
          decisionJudge: { shadow: 'judge-only', shadowRate: 1 },
        } as Partial<RunConfig>),
        KEY,
        {},
      ),
    );
    const env = { PROMPT_BUILDER_HOME: tmp };
    const texto = await cliRun(['runs', 'show', rec.id], env, tmp);
    expect(texto.status, texto.stderr.slice(0, 600)).toBe(0);
    expect(texto.stdout).toContain('sombra do juiz (judge-only): n=6/6 célula(s)');
    expect(texto.stdout).toContain('acordo 100.0%');
    expect(texto.stdout).toContain('AC2');
    const json = await cliRun(['runs', 'show', rec.id, '--json'], env, tmp);
    expect(json.status, json.stderr.slice(0, 600)).toBe(0);
    const payload = JSON.parse(json.stdout.trim().split('\n').at(-1)!) as {
      ok: boolean;
      data: { judgeAudit: JudgeAuditAggregate | null };
    };
    expect(payload.ok).toBe(true);
    expect(payload.data.judgeAudit?.n).toBe(6);
    expect(payload.data.judgeAudit?.agreement).toBe(1);
    // O record no disco preserva a auditoria.
    const salvo = await loadRun(rec.id);
    expect(salvo?.judgeAudit?.n).toBe(6);
  });
});

// ===========================================================================
// Liberação do contrato: schemas, gate, arena-config ↔ RunConfig
// ===========================================================================

describe('J8 — campos liberados: `shadow`/`shadowRate` nos parsers, gate e round-trip', () => {
  const arena = (decision: Record<string, unknown>) => ({
    format: 'arena-config@1',
    mode: 'compare',
    theme: 'suporte',
    stages: 2,
    scenarios: [
      { id: 'c0', question: 'CEN-0?', productContext: 'ctx', maxTokens: 200, expected: 'ok', labelSet: ['ok', 'falha'] },
      { id: 'c1', question: 'CEN-1?', productContext: 'ctx', maxTokens: 200, expected: 'ok', labelSet: ['ok', 'falha'] },
    ],
    models: { datagen: 'fake/gen', judges: ['fake/judge'], competitors: ['fake/a', 'fake/b'] },
    judging: { engine: 'decision', decision },
    duels: false,
    finalists: 0,
  });

  it('arena-config (Node e SPA) e RunConfig aceitam os três modos e taxa 0..1; nada é pendência', () => {
    for (const [modo, taxa] of [
      ['off', 0],
      ['judge-only', 0.25],
      ['pipeline', 1],
    ] as const) {
      const cru = arena({ shadow: modo, shadowRate: taxa });
      for (const [lado, parse] of [
        ['Node', parseArenaConfig],
        ['SPA', parseArenaConfigWeb],
      ] as const) {
        const r = parse(cru);
        expect(r.ok, `${lado} ${modo}: ${r.ok ? '' : r.error}`).toBe(true);
        if (r.ok) {
          expect(r.config.judging?.decision?.shadow).toBe(modo);
          expect(r.config.judging?.decision?.shadowRate).toBe(taxa);
        }
      }
      expect(pendingFeatureIssues(cru, { dialect: 'arena' })).toEqual([]);
      const run = parseRunConfig({
        mode: 'compare',
        theme: 'suporte',
        stages: 2,
        datagenModelId: 'fake/gen',
        referenceModelId: 'fake/ref',
        competitorModelIds: ['fake/a', 'fake/b'],
        judgeModelIds: ['fake/judge'],
        decisionJudge: { shadow: modo, shadowRate: taxa },
      });
      expect(run.ok, `${modo}: ${run.ok ? '' : run.error}`).toBe(true);
      expect(pendingFeatureIssues({ decisionJudge: { shadow: modo, shadowRate: taxa } }, { dialect: 'run' })).toEqual([]);
    }
  });

  it('valores inválidos são recusados pelo schema (modo fora da lista; taxa fora de 0..1)', () => {
    for (const parse of [parseArenaConfig, parseArenaConfigWeb]) {
      const modoRuim = parse(arena({ shadow: 'sempre' }));
      expect(modoRuim.ok).toBe(false);
      if (!modoRuim.ok) expect(modoRuim.error).toMatch(/shadow/);
      const taxaRuim = parse(arena({ shadow: 'pipeline', shadowRate: 1.5 }));
      expect(taxaRuim.ok).toBe(false);
      if (!taxaRuim.ok) expect(taxaRuim.error).toMatch(/shadowRate|1\.5/);
    }
  });

  it('arena-config@1 → RunConfig → arena-config@1 preserva shadow/shadowRate (`runs reproduce`/`config export`)', () => {
    const r = parseArenaConfig(arena({ shadow: 'pipeline', shadowRate: 0.4 }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const conv = arenaConfigToRunConfig(r.config);
    expect(conv.ok, conv.ok ? '' : conv.error).toBe(true);
    if (!conv.ok) return;
    expect(conv.config.decisionJudge).toMatchObject({ shadow: 'pipeline', shadowRate: 0.4 });
    const vista = runConfigToArenaConfig(conv.config) as { judging?: { decision?: Record<string, unknown> } };
    expect(vista.judging?.decision).toMatchObject({ shadow: 'pipeline', shadowRate: 0.4 });
    const relido = parseArenaConfig(vista);
    expect(relido.ok, relido.ok ? '' : relido.error).toBe(true);
    if (relido.ok) expect(relido.config.judging?.decision).toMatchObject({ shadow: 'pipeline', shadowRate: 0.4 });
  });
});
