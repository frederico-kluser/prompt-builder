// J9 — ZDR para modelos de decisão.
//
// Critérios de aceite provados aqui (zero rede, zero gasto — transporte falso):
//   (1) o snapshot novo contém modelos de decisão com a modalidade marcada;
//   (2) em área sensível, com `liquid/d1.3-ultra`: o juiz de decisão roda (o
//       record NÃO tem `decisionFallback`) e o corpo leva o roteamento ZDR;
//   (3) em área sensível, com `google/gemini-decision-1` (sem ZDR):
//       `decisionFallback.reason = 'lgpd'`, como hoje;
//   (4) `models allowlist --check` reporta as duas modalidades;
//   (5) gerador × núcleo: divergência reprova (test/lgpd-allowlist.test.ts).
//
// Cenários: pré-voo de decisions libera modelo com rota ok (--dry-run), recusa
// modelo sem ZDR (exit 3, nada enviado), recusa estado com imagem, bloqueia
// snapshot vencido e classifica `safety_retention: true` com motivo próprio.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '../src/engine/lgpdCore.js';
import * as nodeLgpd from '../src/lgpd.js';
import { BudgetLedger } from '../src/budget.js';
import { createGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import { runToCompletion } from '../src/orchestrator.js';
import { sensitiveRoutingFor } from '../src/engine/sensitiveRouting.js';
import {
  DECISION_JUDGE_MODEL_DEFAULT,
  decisionBlockedByPolicy,
  judgeStageReferenceDecision,
} from '../src/decisionJudge.js';
import { cmdJev } from '../src/cli/commands/jev.js';
import { allowlistCheck } from '../src/cli/commands/models.js';
import { JEV_CONFIG_FORMAT, jevExample } from '../src/engine/jev/index.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { isCliError } from '../src/cli/output.js';
import { catalogItem, fakeOpenRouter, noSleep, type FakeOpenRouter, type FakeRequest } from './fakeOpenRouter.js';
import { answerFor, decisionCatalogItem } from './fakeDecisions.js';
import { duelReply, pointwiseReply } from './judgeReplies.js';
import { expectPipelineDone } from './runOutcome.js';
import type { CostSink, RunConfig } from '../src/types.js';

const KEY = 'sk-or-v1-fake-key-para-teste-j9-0000000000';
const DAY = 86_400_000;
const REAL = nodeLgpd.getLgpdData();

// ---------------------------------------------------------------------------
// Dados LGPD: snapshot REAL, com data de geração renovada (o teste não envelhece)
// ---------------------------------------------------------------------------

function comGeracao(diasAtras: number): core.LgpdData {
  const dia = new Date(Date.now() - diasAtras * DAY).toISOString().slice(0, 10);
  return { ...REAL, allowlist: { ...REAL.allowlist!, data_geracao: dia } };
}

// ---------------------------------------------------------------------------
// Respostas falsas
// ---------------------------------------------------------------------------

/** Modelos REAIS liberados em saúde no snapshot (criador + endpoint ZDR elegíveis). */
const MODELOS = {
  gen: 'amazon/nova-micro-v1',
  ref: 'amazon/nova-lite-v1',
  judge: 'openai/gpt-4o',
  a: 'mistralai/mistral-medium-3-5',
  b: 'meta-llama/llama-3.3-70b-instruct',
} as const;

const CENARIOS = [
  {
    question: 'Qual o prazo para remarcar uma consulta?',
    productContext: 'Politica: remarcacao gratuita ate 24h antes.',
    maxTokens: 300,
    rubric: 'Deve citar 24h.',
  },
  {
    question: 'Posso levar acompanhante no exame?',
    productContext: 'Um acompanhante por paciente.',
    maxTokens: 300,
    rubric: 'Deve citar um acompanhante.',
  },
];

/** Resposta de decisão "tudo auto": veredito declarado, duelos e critérios. */
function decisaoAuto(req: FakeRequest): { answers: Record<string, unknown> } {
  const answers: Record<string, unknown> = {};
  for (const [qid, raw] of Object.entries(req.questions ?? {})) {
    const q = raw as { type?: string; criteria?: Record<string, unknown> | string[] };
    if (qid === 'verdict') answers[qid] = answerFor(q, 'resolve', 0.98, 0.98);
    else if (qid === 'vencedor') answers[qid] = answerFor(q, 'a_melhor', 0.98, 0.98);
    else if (q.type === 'noul') answers[qid] = answerFor(q, true, 0.98, 0.98);
    else if (q.type === 'choice') answers[qid] = answerFor(q, Object.keys(q.criteria as object)[0], 0.98, 0.98);
  }
  return { answers };
}

function fakePipeline(opts: { decisao?: (req: FakeRequest, n: number) => { answers: Record<string, unknown> } } = {}): FakeOpenRouter {
  return fakeOpenRouter({
    catalog: Object.values(MODELOS).map((id) => catalogItem(id, 1e-6, 1e-6)),
    decisionCatalog: [decisionCatalogItem('liquid/d1.3-ultra'), decisionCatalogItem('google/gemini-decision-1')],
    decisions: (req, n) => (opts.decisao ?? decisaoAuto)(req, n),
    chat: (req) => {
      const usage = { prompt_tokens: 50, completion_tokens: 10, cost: 0.0001 };
      if (req.model === MODELOS.gen) return { text: JSON.stringify({ stages: CENARIOS }), usage };
      if (req.model === MODELOS.ref) return { text: `Gabarito: ${req.user.slice(0, 40)}`, usage };
      if (req.stream) return { text: `Resposta de ${req.model}`, usage };
      if (req.system.includes('DUELO')) return { text: duelReply(req, 'A', 'A melhor'), usage };
      return { text: pointwiseReply(req, 'resolve', 'confere'), usage };
    },
  });
}

const COMPARE_SAUDE = {
  mode: 'compare',
  theme: 'agendamento de exames',
  stages: 2,
  datagenModelId: MODELOS.gen,
  judgeModelIds: [MODELOS.judge],
  referenceModelId: MODELOS.ref,
  referenceJudging: true,
  competitorModelIds: [MODELOS.a, MODELOS.b],
  finalists: 2,
  timeoutMs: 5_000,
  compliance: { area: 'saude', includeRessalvas: true },
} as const;

// ---------------------------------------------------------------------------
// (1) snapshot real: decisões + modalidade
// ---------------------------------------------------------------------------

describe('J9 (1) — snapshot real cobre decisões com modalidade e allowlist --check mostra as duas', () => {
  it('o snapshot do pacote tem modelos de decisão marcados e o padrão do juiz liberado em saúde', () => {
    const snap = REAL.allowlist!;
    expect(snap.total_modelos_decisao).toBeGreaterThan(0);
    expect(snap.modalidades['liquid/d1.3-ultra']).toEqual(['decisao']);
    expect(DECISION_JUDGE_MODEL_DEFAULT).toBe('liquid/d1.3-ultra');
    expect(core.sensitiveRoute('liquid/d1.3-ultra', 'saude', comGeracao(0))).toMatchObject({ ok: true, only: ['liquid'] });
    // Modelo sem endpoint ZDR segue bloqueado (fail-closed).
    expect(core.sensitiveRoute('google/gemini-decision-1', 'saude', comGeracao(0))).toMatchObject({
      ok: false,
      motivo: 'sem_endpoint_zdr',
    });
    // safety_retention: true bloqueia com motivo próprio.
    expect(core.permissionOf('openai/gpt-6-luna-decisions', 'saude', comGeracao(0))).toMatchObject({
      status: 'não recomendado',
      motivo: 'retencao_seguranca',
    });
    // Limitação documentada: `cloudflare/clef-2` só tem endpoint Cloudflare,
    // provedor fora do mapa (classificá-lo liberaria 1 modelo de chat);
    // `clef`/`clef-flash` (DeepInfra) e `baseten/*`/`typesafe/*` entram.
    expect(core.sensitiveRoute('cloudflare/clef-2', 'saude', comGeracao(0))).toMatchObject({
      ok: false,
      motivo: 'sem_endpoint_zdr',
    });
    expect(core.sensitiveRoute('cloudflare/clef', 'saude', comGeracao(0))).toMatchObject({ ok: true });
    expect(core.sensitiveRoute('baseten/bison-1', 'saude', comGeracao(0))).toMatchObject({ ok: true, only: ['baseten'] });
    expect(core.sensitiveRoute('typesafe/jev-1.14', 'saude', comGeracao(0))).toMatchObject({ ok: true });
  });

  it('`models allowlist --check` reporta chat × decisões (texto e JSON)', () => {
    const r = allowlistCheck(REAL);
    expect(r.ok, r.failures.join('; ')).toBe(true);
    expect(r.lines.join('\n')).toMatch(/modalidades: chat=\d+ \(com ZDR=\d+\) · decisões=\d+ \(com ZDR=\d+\)/);
    expect(r.lines.join('\n')).toMatch(/saude\s+sensível.*\(chat=\d+ · decisões=\d+\)/);
    const mod = r.data.modalidades as Record<'chat' | 'decisao', { modelos: number; comZdr: number }>;
    expect(mod.chat.modelos).toBe(REAL.allowlist!.total_modelos_chat);
    expect(mod.decisao.modelos).toBe(REAL.allowlist!.total_modelos_decisao);
    expect(mod.decisao.comZdr).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// (2)+(3) juiz de decisão em área sensível: liberado roda; sem ZDR cai no painel
// ---------------------------------------------------------------------------

describe('J9 (2) — em área sensível, liquid/d1.3-ultra usa o juiz de decisão (sem decisionFallback)', () => {
  let fake: FakeOpenRouter;
  let dirAnterior: string;
  const restaurar: Array<() => void> = [];
  let silencio: Array<{ mockRestore(): void }> = [];

  beforeAll(() => {
    dirAnterior = getDataDir();
    silencio = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
    ];
  });
  afterEach(() => {
    while (restaurar.length) restaurar.pop()!();
  });
  afterAll(() => {
    silencio.forEach((s) => s.mockRestore());
  });

  function comDados(data: core.LgpdData, f: FakeOpenRouter): void {
    restaurar.push(nodeLgpd.overrideLgpdData(data));
    const anterior = setDefaultGateway(createGateway({ fetch: f.fetch, sleep: noSleep }));
    restaurar.push(() => setDefaultGateway(anterior));
  }

  it('a run sensível chama o endpoint de decisões com os 4 campos ZDR e NÃO grava decisionFallback', async () => {
    fake = fakePipeline();
    comDados(comGeracao(0), fake);
    const rec = await runToCompletion(COMPARE_SAUDE as unknown as RunConfig, KEY, {});
    expectPipelineDone(rec);
    const dec = fake.decisionRequests();
    expect(dec.length).toBeGreaterThan(0);
    for (const r of dec) {
      expect(r.body?.provider, r.model).toEqual({
        zdr: true,
        data_collection: 'deny',
        only: ['liquid'],
        allow_fallbacks: false,
      });
    }
    expect(rec.stages.length).toBeGreaterThan(0);
    for (const s of rec.stages) {
      expect(s.referenceJudge?.decisionFallback, `etapa ${s.index}`).toBeUndefined();
      expect(s.referenceJudge?.decisionByContestant, `etapa ${s.index}`).toBeDefined();
      expect(Object.values(s.referenceJudge?.verdictSourceByContestant ?? {})).toContain('decision');
    }
    expect(JSON.stringify(rec)).not.toContain('"decisionFallback"');
  });

  it('com google/gemini-decision-1 (sem ZDR) o record tem decisionFallback.reason = lgpd e o painel LLM decide', async () => {
    fake = fakePipeline();
    comDados(comGeracao(0), fake);
    const cfg = { ...COMPARE_SAUDE, decisionJudge: { decisionModelId: 'google/gemini-decision-1' } };
    const rec = await runToCompletion(cfg as unknown as RunConfig, KEY, {});
    expectPipelineDone(rec);
    expect(fake.decisionRequests()).toHaveLength(0);
    expect(fake.chatRequests().length).toBeGreaterThan(0);
    const fallbacks = rec.stages.map((s) => s.referenceJudge?.decisionFallback);
    expect(fallbacks.length).toBeGreaterThan(0);
    for (const f of fallbacks) {
      expect(f).toMatchObject({ reason: 'lgpd' });
      expect(f?.message).toMatch(/ZDR/);
    }
    for (const s of rec.stages) {
      expect(Object.values(s.referenceJudge?.verdictSourceByContestant ?? {})).toContain('judge');
    }
  });

  it('o corpo de buildDecisionBody leva o roteamento ZDR; imagem no estado é recusada ANTES do fetch', async () => {
    fake = fakePipeline();
    const g = createGateway({ fetch: fake.fetch, sleep: noSleep });
    const routing = sensitiveRoutingFor({ compliance: { area: 'saude', includeRessalvas: true } }, comGeracao(0));
    const ledger = new BudgetLedger({ budgetUsd: 1 });
    ledger.setSensitiveRouting(routing);
    const ledgerMock = ledger as unknown as CostSink;
    const questions = {
      verdict: {
        type: 'choice',
        instructions: 'Veredito?',
        criteria: { resolve: { what: 'sim', not_for: 'não' }, nao: { what: 'não', not_for: 'sim' } },
      },
    };
    await g.decide({
      apiKey: KEY,
      modelId: 'liquid/d1.3-ultra',
      state: { tarefa: 'teste', resposta: 'ok' },
      questions,
      role: 'judge',
      sink: ledgerMock,
    });
    const pedidos = fake.decisionRequests();
    expect(pedidos).toHaveLength(1);
    expect(pedidos[0].body?.provider).toEqual({
      zdr: true,
      data_collection: 'deny',
      only: ['liquid'],
      allow_fallbacks: false,
    });

    // Modelo sem ZDR: recusa de política, zero request novo.
    const negado = await g
      .decide({ apiKey: KEY, modelId: 'google/gemini-decision-1', state: { tarefa: 'x' }, questions, role: 'judge', sink: ledgerMock })
      .catch((e: unknown) => e);
    expect(core.isLgpdPolicyError(negado)).toBe(true);
    expect((negado as { violations?: Array<{ motivo?: string }> }).violations?.[0]?.motivo).toBe('sem_endpoint_zdr');
    expect(fake.decisionRequests()).toHaveLength(1);

    // Imagem no estado em área sensível: recusa ANTES do fetch (não varre mídia).
    const imagem = {
      tarefa: 'x',
      anexo: { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
    };
    const bloqueada = await g
      .decide({ apiKey: KEY, modelId: 'liquid/d1.3-ultra', state: imagem, questions, role: 'judge', sink: ledgerMock })
      .catch((e: unknown) => e);
    expect(core.isLgpdPolicyError(bloqueada)).toBe(true);
    expect((bloqueada as { violations?: Array<{ motivo?: string }> }).violations?.[0]?.motivo).toBe('midia_sensivel');
    expect(fake.decisionRequests()).toHaveLength(1);
  });

  it('decisionBlockedByPolicy: rota ok para liquid; sem rota para gemini → lgpd', () => {
    const routing = sensitiveRoutingFor({ compliance: { area: 'saude', includeRessalvas: true } }, comGeracao(0));
    const sink = { sensitiveRouting: () => routing } as unknown as CostSink;
    expect(decisionBlockedByPolicy({ sink }, 'liquid/d1.3-ultra')).toBeUndefined();
    expect(decisionBlockedByPolicy({ sink }, 'google/gemini-decision-1')).toMatchObject({ reason: 'lgpd' });
    expect(decisionBlockedByPolicy(undefined, 'liquid/d1.3-ultra')).toBeUndefined();
  });

  it('área sensível com snapshot vencido (>90 dias) bloqueia o juiz de decisão (fallback lgpd) e o pré-voo', async () => {
    const routing = sensitiveRoutingFor({ compliance: { area: 'saude', includeRessalvas: true } }, comGeracao(120));
    const sink = { sensitiveRouting: () => routing } as unknown as CostSink;
    expect(decisionBlockedByPolicy({ sink }, 'liquid/d1.3-ultra')).toMatchObject({ reason: 'lgpd' });
    expect(core.sensitiveRoute('liquid/d1.3-ultra', 'saude', comGeracao(120))).toMatchObject({
      ok: false,
      motivo: 'allowlist_vencida',
    });
  });
});

// ---------------------------------------------------------------------------
// (3) pré-voo do modo de decisões (`decisions run`): libera rota ok, recusa o resto
// ---------------------------------------------------------------------------

describe('J9 (3) — pré-voo de decisions: libera rota ok, recusa sem ZDR/imagem/vencido (exit 3, nada enviado)', () => {
  const dirAnterior = getDataDir();
  let tmp: string;
  let fake: FakeOpenRouter;
  let saida: string[] = [];
  const restaurar: Array<() => void> = [];
  let spies: Array<{ mockRestore(): void }> = [];

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'pb-j9-dec-'));
    spies = [
      vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
        saida.push(String(chunk));
        return true;
      }) as typeof process.stdout.write),
      vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write),
    ];
  });
  afterEach(() => {
    while (restaurar.length) restaurar.pop()!();
    setDataDir(dirAnterior);
    saida = [];
  });
  afterAll(() => {
    spies.forEach((s) => s.mockRestore());
    rmSync(tmp, { recursive: true, force: true });
  });

  function usar(f: FakeOpenRouter, data: core.LgpdData = comGeracao(0)): void {
    fake = f;
    restaurar.push(nodeLgpd.overrideLgpdData(data));
    const anterior = setDefaultGateway(createGateway({ fetch: f.fetch, sleep: noSleep }));
    restaurar.push(() => setDefaultGateway(anterior));
  }

  function escrever(nome: string, obj: unknown): string {
    const p = join(tmp, nome);
    writeFileSync(p, JSON.stringify(obj, null, 2));
    return p;
  }

  function configCom(modelo: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const base = jevExample('triagem', 'eval') as Record<string, unknown>;
    return {
      ...base,
      models: { decision: [modelo] },
      repeats: 1,
      budgetUsd: 0.05,
      compliance: { area: 'saude', includeRessalvas: true },
      ...extra,
    };
  }

  async function rodar(args: string[]): Promise<{ code?: number; erro?: unknown }> {
    try {
      return { code: await cmdJev(args) };
    } catch (erro) {
      return { erro };
    }
  }

  it('cenário 2: área sensível + liquid/d1.3-ultra permitido → `decisions run --dry-run` passa no pré-voo', async () => {
    fake = fakePipeline();
    usar(fake);
    const p = escrever('ok.json', configCom('liquid/d1.3-ultra'));
    const r = await rodar(['run', '-c', p, '--dry-run', '--budget', '0.05', '--key', KEY, '--data-dir', tmp, '--json', '--allow-concurrent']);
    expect(r.erro).toBeUndefined();
    expect(r.code).toBe(0);
    const env = JSON.parse(saida.join('')) as { ok: boolean; data: { dryRun: boolean; wouldRefuse: unknown[] } };
    expect(env.ok).toBe(true);
    expect(env.data.dryRun).toBe(true);
    expect(env.data.wouldRefuse).toEqual([]);
    expect(fake.decisionRequests()).toEqual([]);
    expect(fake.chatRequests()).toEqual([]);
  });

  it('cenário 3: área sensível + modelo sem ZDR → `decisions run` sai 3 (lgpd.refused) sem nenhuma decisão enviada', async () => {
    fake = fakePipeline();
    usar(fake);
    const p = escrever('sem-zdr.json', configCom('jaredpalmer/kev-4b'));
    const r = await rodar(['run', '-c', p, '--budget', '0.05', '--key', KEY, '--data-dir', tmp, '--json', '--allow-concurrent']);
    expect(r.code).toBeUndefined();
    expect(isCliError(r.erro)).toBe(true);
    const err = r.erro as { code: number; errorCode: string; hint?: string; message: string };
    expect(err.code).toBe(3);
    expect(err.errorCode).toBe('lgpd.refused');
    expect(err.message).toMatch(/jaredpalmer\/kev-4b/);
    expect(err.hint).toMatch(/endpoint ZDR elegível/);
    expect(err.hint).toContain('liquid/d1.3-ultra');
    expect(err.hint).not.toMatch(/indisponível na v1/);
    expect(fake.decisionRequests()).toEqual([]);
    expect(fake.chatRequests()).toEqual([]);
  });

  it('cenário 4: área sensível + estado com imagem → recusa antes do envio (exit 3, dica de mídia)', async () => {
    fake = fakePipeline();
    usar(fake);
    const png = (() => {
      const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      const ihdr = Buffer.alloc(25);
      ihdr.writeUInt32BE(13, 0);
      ihdr.write('IHDR', 4, 'ascii');
      ihdr.writeUInt32BE(1280, 8);
      ihdr.writeUInt32BE(720, 12);
      ihdr[16] = 8;
      ihdr[17] = 2;
      return `data:image/png;base64,${Buffer.concat([sig, ihdr]).toString('base64')}`;
    })();
    const cfg = {
      format: JEV_CONFIG_FORMAT,
      mode: 'eval',
      theme: 'triagem com anexo',
      language: 'pt-BR',
      spec: {
        label: 'original',
        questions: {
          team: {
            type: 'choice',
            instructions: 'Qual time deve assumir o ticket?',
            criteria: { pagamentos: 'Cobrança ou pagamento', outro: 'Demais assuntos' },
          },
        },
      },
      cases: [
        { id: 'img-1', state: ['Cliquei em Pagar e deu erro.', { type: 'image_url', image_url: { url: png } }], expected: { team: 'pagamentos' } },
        { id: 'img-2', state: ['Quero saber o horário.', { type: 'image_url', image_url: { url: png } }], expected: { team: 'outro' } },
      ],
      models: { decision: ['liquid/d1.3-ultra'] },
      repeats: 1,
      budgetUsd: 0.05,
      compliance: { area: 'saude', includeRessalvas: true },
    };
    const p = escrever('imagem.json', cfg);
    const r = await rodar(['run', '-c', p, '--budget', '0.05', '--key', KEY, '--data-dir', tmp, '--json', '--allow-concurrent']);
    expect(r.code).toBeUndefined();
    expect(isCliError(r.erro)).toBe(true);
    const err = r.erro as { code: number; errorCode: string; hint?: string; message: string };
    expect(err.code).toBe(3);
    expect(err.errorCode).toBe('lgpd.refused');
    expect(err.message).toMatch(/imagem|mídia/i);
    expect(err.hint).toMatch(/imagem\/vídeo/);
    expect(fake.decisionRequests()).toEqual([]);
    expect(fake.chatRequests()).toEqual([]);
  });

  it('cenário 5: snapshot com mais de 90 dias → pré-voo bloqueia total em área sensível', async () => {
    fake = fakePipeline();
    usar(fake, comGeracao(120));
    const p = escrever('vencido.json', configCom('liquid/d1.3-ultra'));
    const r = await rodar(['run', '-c', p, '--dry-run', '--budget', '0.05', '--key', KEY, '--data-dir', tmp, '--json', '--allow-concurrent']);
    expect(r.code).toBeUndefined();
    expect(isCliError(r.erro)).toBe(true);
    const err = r.erro as { code: number; errorCode: string; message: string };
    expect(err.code).toBe(3);
    expect(err.errorCode).toBe('lgpd.refused');
    expect(err.message).toMatch(/vencida/);
    expect(fake.decisionRequests()).toEqual([]);
    expect(fake.chatRequests()).toEqual([]);
  });

  it('cenário 5b: snapshot vencido também é inválido para o juiz de decisão (não libera por rota antiga)', () => {
    const routing = sensitiveRoutingFor({ compliance: { area: 'saude', includeRessalvas: true } }, comGeracao(120));
    expect(routing?.routeFor('liquid/d1.3-ultra')).toMatchObject({ ok: false, motivo: 'allowlist_vencida' });
  });
});
