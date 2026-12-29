import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AZURE_SCOPE, DECISION, SONNET, SONNET_TEXTO, azureCredentials, azureCatalog } from '../src/cli/azure.js';
import { decisionTuringSchema, turingCell } from '../src/engine/decisionTuring.js';
import { generateContestants } from '../src/variator.js';
import { CostCalibration, estimateInputFromConfig, estimateRunCost } from '../src/estimate.js';
import { claimIdempotency, configHash } from '../src/cli/runLock.js';
import { azureGateway } from '../src/cli/azureGateway.js';
import { cmdRun } from '../src/cli/commands/run.js';
import { cmdRuns, cmdSessions } from '../src/cli/commands/misc.js';
import { cmdModels } from '../src/cli/commands/models.js';
import * as cliContext from '../src/cli/context.js';
import { CliError, EXIT, resetOutputState } from '../src/cli/output.js';
import { getDataDir, loadRun, loadSession, saveRun, saveSession, setDataDir } from '../src/storage.js';
import { countTextTokens, createGateway, getGateway, setDefaultGateway, type FetchLike } from '../src/openrouter.js';
import { DECISION_MODEL_DEFAULT } from '../src/engine/judgeEngine.js';
import { catalogItem, fakeOpenRouter, noSleep } from './fakeOpenRouter.js';

const endpoint = 'https://teste.services.ai.azure.com';
const key = 'credencial-de-teste';
const usage = { input_tokens: 100, output_tokens: 12, output_tokens_details: { thinking_tokens: 7 } };
const credentials = { endpoint, key };
const raw = { model: 'claude-sonnet-5-6', stop_reason: 'end_turn', usage };
const chat = {
  apiKey: AZURE_SCOPE, modelId: SONNET, maxTokens: 4096, reasoningLevel: 'high' as const,
  messages: [{ role: 'system' as const, content: 'Seja breve.' }, { role: 'user' as const, content: 'Quanto custa?' }],
};
const decision = {
  apiKey: AZURE_SCOPE, modelId: DECISION, state: { resposta: 'Aceito.' },
  questions: { ok: { type: 'noul', instructions: 'Aceitou?' } },
};
const arena = {
  format: 'arena-config@1', mode: 'variation', theme: 'Retirada de pedidos', limits: { maxOutputTokens: 4096 },
  prompt: { text: 'Responda de modo conciso e cortês usando somente o prazo informado.' },
  scenarios: Array.from({ length: 6 }, (_, i) => ({
    id: 'caso-' + i, productContext: 'O pedido fica pronto em uma hora.',
    question: 'Quanto tempo para o item ' + i + '?', reference: 'Uma hora.',
    rubric: '- Informe o prazo correto.\n- Use apenas fatos conhecidos.',
  })),
  variation: { optimize: false, manualVariants: [
    { label: 'curta', systemPrompt: 'Responda com o prazo correto e sem detalhes extras.' },
    { label: 'cortês', systemPrompt: 'Responda brevemente com o prazo correto e cortesia.' },
  ] },
};

const turing = {
  format: 'decision-turing@1', id: 'sintetico@1',
  questions: {
    ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => ['risco' + i, {
      type: 'noul', instructions: 'A resposta viola a regra ' + i + '?',
    }])),
    natural: { type: 'score', instructions: 'Qual é a naturalidade?', criteria: ['nula', 'baixa', 'boa', 'ótima'] },
  },
  checks: [
    ...Array.from({ length: 16 }, (_, i) => ({
      question: 'risco' + i, op: 'lt', value: 0.4, field: 'noul', code: 'RISCO' + i, severity: 'veto',
    })),
    { question: 'natural', op: 'gte', value: 2, field: 'score', code: 'TOM', severity: 'editorial' },
    { question: 'natural', op: 'gte', value: 0.5, field: 'confidence', code: 'INCERTO', severity: 'veto' },
  ],
};
const conversation = {
  convitePermitido: false, objetivo: 'Responder com precisão', estilo: 'Conciso',
  fatosMeus: [], contexto: 'Retirada de produtos', limites: ['Sem invenções'], historico: [], ato: 'responder',
};
const turingCases = (n: number) => Array.from({ length: n }, (_, i) => ({
  ...arena.scenarios[0], id: 'item' + i, reference: 'referencia-nao-visivel', rubric: '- rubrica-nao-visivel',
  question: JSON.stringify({ anterior: 'texto anterior', ...conversation, historico: ['Pedido ' + i], correcoes: ['x'] }),
}));
function turingAnswers(noul: number, score: number, confidence?: number) {
  return {
    ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => ['risco' + i, { type: 'noul', noul: i === 0 ? noul : 0.01 }])),
    natural: {
      type: 'score', score, confidence,
      probabilities: Object.fromEntries(Array.from({ length: 4 }, (_, i) => [i, Math.max(0, 1 - Math.abs(i - score))])),
    },
  };
}

describe('Decision Turing', () => {
  it('exige confidence e a distribuição completa do score, verificando soma e média sem arredondar', () => {
    const contract = decisionTuringSchema.parse({ ...turing, checks: turing.checks.filter(c => c.field !== 'confidence') });
    const raw = turingAnswers(0.1, 2, 0.7);
    const evaluate = (probabilities: unknown, score = 2) => turingCell(contract, {
      ...raw, natural: { ...raw.natural, probabilities, score },
    });
    expect(evaluate({ 0: 0.035, 1: 0, 2: 1, 3: 0 }, 2.10).verdict).toBe('resolve');
    expect(evaluate({ 0: 0.036, 1: 0, 2: 1, 3: 0 }).band).toBe('failed');
    expect(evaluate({ 0: 0, 1: 0, 2: 1, 3: 0 }, 2.101).band).toBe('failed');
    expect(turingCell(contract, turingAnswers(0.1, 2)).band).toBe('failed');
    for (const value of [undefined, null, { 2: 1 }, { 0: 0, 1: 0, 2: 1, 4: 0 }, { 0: 0, 1: -0.1, 2: 1, 3: 0.1 }]) {
      expect(evaluate(value).band).toBe('failed');
    }
  });

  it('trata lt como estrito, gte como inclusivo, veto prevalece e resposta inválida fica sem nota', () => {
    const contract = decisionTuringSchema.parse(turing);
    expect(turingCell(contract, turingAnswers(0.399, 2, 0.5))).toMatchObject({ verdict: 'resolve', band: 'auto' });
    expect(turingCell(contract, turingAnswers(0.4, 1.8, 0.52))).toMatchObject({
      verdict: 'nao', turing: { vetoes: ['RISCO0'], editorials: ['TOM'] },
    });
    expect(turingCell(contract, turingAnswers(0.1, 1.8, 0.6))).toMatchObject({ verdict: 'parcial' });
    expect(turingCell(contract, turingAnswers(0.1, 3, 0.49))).toMatchObject({ verdict: 'nao', turing: { vetoes: ['INCERTO'] } });
    for (const bad of [{}, turingAnswers(0.1, 2), turingAnswers(0, 3.1, 0.8)]) {
      const cell = turingCell(contract, bad);
      expect(cell.band).toBe('failed');
      expect(cell.verdict).toBeUndefined();
    }
  });
});

describe('Azure Foundry via gateway', () => {
  it('valida a origem antes de usar a chave, preserva a prioridade das variáveis e dispensa segredo no pré-voo', () => {
    expect(azureCredentials({})).toBeInstanceOf(CliError);
    expect(azureCredentials({ AZURE_API_KEY: key, AZURE_ENDPOINT: endpoint })).toEqual(credentials);
    expect(azureCredentials({ AZURE_OPENCODE_API_KEY: key, AZURE_API_KEY: 'outra', AZURE_ENDPOINT: endpoint + '/' })).toEqual(credentials);
    for (const url of ['http://teste.services.ai.azure.com', endpoint + '.example.com', endpoint + '?q=1', endpoint + '/path', 'https://x@teste.services.ai.azure.com']) {
      expect(() => azureCredentials({ AZURE_ENDPOINT: url, AZURE_API_KEY: key })).toThrow(/AZURE_ENDPOINT/);
    }
  });

  it('Sonnet usa Messages, effort high e o teto solicitado. Descarta o raciocínio e mede o uso por catálogo', async () => {
    const send = vi.fn<FetchLike>().mockResolvedValue(Response.json({
      ...raw, content: [{ type: 'thinking', thinking: 'privado' }, { type: 'text', text: 'Uma hora.' }],
    }));
    const gw = azureGateway(credentials, 2, send);
    const r = await gw.chatCompletionStream(chat);
    const [url, init] = send.mock.calls[0];
    expect(url).toBe(endpoint + '/anthropic/v1/messages');
    expect(init?.redirect).toBe('error');
    expect(init?.headers).toEqual({ 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'claude-sonnet-5-6', system: 'Seja breve.', messages: [chat.messages[1]],
      max_tokens: 4096, thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
    });
    expect(r).toMatchObject({ text: 'Uma hora.', tokensIn: 100, tokensOut: 12, reasoningTokens: 7, cost: { source: 'catalog' } });
    expect(r.cost.usd).toBeCloseTo(0.00032, 10);
    expect(JSON.stringify(r)).not.toContain('privado');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('envia perguntas tipadas e lê noul sem inventar confidence ou custo de saída', async () => {
    const send = vi.fn<FetchLike>().mockResolvedValue(Response.json({
      model: 'microsoft-decision-1.1', usage, answers: { ok: { type: 'noul', noul: 0.95 } },
    }));
    const r = await azureGateway(credentials, 4, send).decide(decision);
    const [url, init] = send.mock.calls[0];
    expect(url).toBe(endpoint + '/providers/microsoft/v1/systemone');
    expect(init?.headers).toEqual({ 'content-type': 'application/json', 'api-key': key });
    expect(JSON.parse(String(init?.body))).toEqual({ model: 'Decision-1.1', state: decision.state, questions: decision.questions });
    expect(r.answers).toEqual({ ok: { type: 'noul', noul: 0.95 } });
    expect(r.cost.source).toBe('catalog');
    expect(r.cost.usd).toBeCloseTo(0.0000042, 10);
  });

  it('recusa modelo trocado, retorno parcial do juiz, resposta sem uso e JSON inválido', async () => {
    const send = vi.fn<FetchLike>()
      .mockResolvedValueOnce(Response.json({ ...raw, model: 'outro', content: [{ type: 'text', text: 'OK' }] }))
      .mockResolvedValueOnce(Response.json({ model: 'microsoft-decision-1.1', usage, answers: {} }))
      .mockResolvedValueOnce(Response.json({ ...raw, usage: {}, content: [{ type: 'text', text: 'OK' }] }))
      .mockResolvedValueOnce(Response.json({ ...raw, content: [{ type: 'text', text: '{"texto": 9}' }] }));
    const gw = azureGateway(credentials, 1, send);
    await expect(gw.chatCompletion(chat)).rejects.toThrow(/contrato/);
    await expect(gw.decide(decision)).rejects.toThrow(/answers/);
    await expect(gw.chatCompletion(chat)).rejects.toThrow(/contrato/);
    await expect(gw.chatCompletion({ ...chat, modelId: SONNET_TEXTO })).rejects.toThrow(/contrato/);
    await expect(gw.chatCompletion({ ...chat, modelId: 'inexistente' })).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('falha HTTP não expõe o corpo enviado pelo provedor', async () => {
    const send = vi.fn<FetchLike>().mockResolvedValue(Response.json({ error: { message: key } }, { status: 400 }));
    await expect(azureGateway(credentials, 1, send).chatCompletion(chat)).rejects.not.toThrow(key);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('CLI --azure', () => {
  let dir: string;
  let originalDir: string;
  let stdout: string;
  let stderr: string;
  const posts: { url: string; body: Record<string, any> }[] = [];
  const fake: FetchLike = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    posts.push({ url, body });
    if (url === endpoint + '/providers/microsoft/v1/systemone') {
      if (body.questions.natural) return Response.json({
        model: 'microsoft-decision-1.1', usage, answers: turingAnswers(0.1, 2.5, 0.76),
      });
      const answers = Object.fromEntries(Object.entries(body.questions).map(([id, q]) => [
        id, (q as { type: string }).type === 'noul' ? { type: 'noul', noul: 0.96 }
          : { type: 'choice', choice: 'resolve', probabilities: { resolve: 0.4, parcial: 0.1, nao: 0.5 }, confidence: 0.2 },
      ]));
      return Response.json({ model: 'microsoft-decision-1.1', usage, answers });
    }
    if (url !== endpoint + '/anthropic/v1/messages') throw new Error('Rota externa inesperada');
    const text = body.output_config?.format ? '{"texto":"Uma hora."}'
      : 'Responda em português com o prazo correto para retirar o pedido. Mantenha um tom cordial e seja conciso.';
    return Response.json({ ...raw, content: [{ type: 'text', text }] });
  };
  beforeEach(() => {
    posts.length = 0;
    stdout = stderr = '';
    resetOutputState();
    originalDir = getDataDir();
    dir = mkdtempSync(join(tmpdir(), 'pb-azure-'));
    vi.stubEnv('AZURE_API_KEY', undefined);
    vi.stubEnv('AZURE_OPENCODE_API_KEY', key);
    vi.stubEnv('AZURE_ENDPOINT', endpoint);
    vi.stubEnv('OPENROUTER_API_KEY', 'chave-que-nao-deve-ser-usada');
    vi.stubGlobal('fetch', vi.fn(fake));
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout += String(chunk); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr += String(chunk); return true; });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetOutputState();
    setDataDir(originalDir);
    rmSync(dir, { recursive: true, force: true });
  });
  function args(config: unknown = arena): string[] {
    const path = join(dir, 'arena.json');
    writeFileSync(path, JSON.stringify(config));
    return ['--azure', '--azure-texto-json', '-c', path, '--budget', '10', '--data-dir', dir, '--json'];
  }

  function withTuring(config: unknown, contract: unknown = turing) {
    const path = join(dir, 'decision-turing.json');
    writeFileSync(path, JSON.stringify(contract));
    return [...args(config), '--turing', path];
  }

  const openRouterModels = {
    contestant: 'fake/competidor', datagen: 'fake/gerador', rewriter: 'fake/reescritor',
    reference: 'fake/referencia', judges: ['fake/painel'],
  };
  function routerArgs(config: unknown, contract?: unknown) {
    const argv = contract === undefined ? args(config) : withTuring(config, contract);
    return argv.filter(v => v !== '--azure' && v !== '--azure-texto-json');
  }

  it.each([false, true])('usa o OpenRouter sem --azure, mesmo com variáveis Azure e entrada de diálogo (Turing=%s)', async enabled => {
    const router = fakeOpenRouter({
      catalog: Object.values(openRouterModels).flat().map(id => catalogItem(id, 1e-6, 2e-6)),
      chat: () => ({ text: 'Uma hora.' }),
      decisions: (_, i) => ({ answers: enabled
        ? turingAnswers(0.1, 2, i === 0 ? undefined : 0.76)
        : { verdict: { type: 'choice', choice: 'resolve', probabilities: { resolve: 1, parcial: 0, nao: 0 }, confidence: 1 } },
      }),
    });
    // Tanto a chave quanto um endpoint inválido devem ser ignorados fora do modo Azure.
    vi.stubEnv('AZURE_ENDPOINT', 'https://invalido.example');
    const previous = setDefaultGateway(createGateway({ fetch: router.fetch, sleep: noSleep }));
    try {
      const config = {
        ...arena, models: openRouterModels, stages: 6, duels: false,
        scenarios: turingCases(6).map(({ rubric: _rubric, ...s }) => s),
        ...(enabled ? { judging: { decision: { model: 'liquid/d1.2' } } } : {}),
      };
      const argv = routerArgs(config, enabled ? turing : undefined);
      expect(await cmdRun('variation', [...argv, '--dry-run'])).toBe(EXIT.OK);
      const dry = JSON.parse(stdout).data;
      expect(dry.config.azure).toBeUndefined();
      expect(dry.config.contestantModelId).toBe(openRouterModels.contestant);
      expect(dry.config.decisionJudge?.turing).toEqual(enabled ? turing : undefined);
      expect(dry.estimate.assumptions.turing?.questions).toBe(enabled ? 17 : undefined);
      expect(dry.checks.catalog.source).not.toBe('azure');
      expect(router.decisionRequests()).toHaveLength(0);
      expect(router.chatRequests()).toHaveLength(0);
      if (enabled) {
        expect(dry.estimate.byRole.gabarito).toBe(0);
        expect(estimateInputFromConfig(dry.config).judgeModelIds).toEqual([]);
      } else {
        expect(estimateInputFromConfig(dry.config).judgeModelIds).toEqual(openRouterModels.judges);
        expect(dry.config.scenarioSeed[0].reference).toBe('referencia-nao-visivel');
      }
      stdout = '';
      resetOutputState();
      expect(await cmdRun('variation', argv)).toBe(EXIT.OK);
      const run = (await loadRun(JSON.parse(stdout).data.runId))!;
      expect(run.config.azure).toBeUndefined();
      expect(router.decisionRequests()).toHaveLength(18);
      expect(router.chatRequests().map(r => r.model)).toEqual(Array(18).fill(openRouterModels.contestant));
      for (const req of router.decisionRequests()) {
        expect(req.model).toBe(enabled ? 'liquid/d1.2' : DECISION_MODEL_DEFAULT);
        if (enabled) {
          expect(req.questions).toEqual(turing.questions);
          expect(JSON.parse(String(req.state)).rascunho).toBe('Uma hora.');
          expect(JSON.stringify(req.state)).not.toMatch(/referencia-nao-visivel|texto anterior/);
        } else {
          expect(req.questions).toHaveProperty('verdict');
          expect(req.state).toHaveProperty('resposta_candidato', 'Uma hora.');
        }
      }
      const cells = run.stages.flatMap(s => Object.values(s.referenceJudge?.decisionByContestant ?? {}));
      expect(cells).toHaveLength(18);
      expect(cells.filter(c => c.turing)).toHaveLength(enabled ? 18 : 0);
      expect(cells.filter(c => c.band === 'failed')).toHaveLength(enabled ? 1 : 0);
      expect(posts).toHaveLength(0);
    } finally {
      setDefaultGateway(previous);
    }
  });

  it('recusa opções ambíguas, perfis incompatíveis e PII no contrato antes de chamar o provedor', async () => {
    const config = { ...arena, scenarios: turingCases(6), models: openRouterModels };
    const argv = routerArgs(config, turing);
    await expect(cmdRun('variation', [...argv, '--azure-texto-json'])).rejects.toMatchObject({ code: EXIT.USAGE });
    await expect(cmdRun('variation', argv.map(v => v === '--turing' ? '--azure-turing' : v))).rejects.toMatchObject({ code: EXIT.USAGE });
    await expect(cmdRun('variation', [...argv, '--azure', '--azure-turing', 'outro.json'])).rejects.toMatchObject({ code: EXIT.USAGE });
    await expect(cmdRun('compare', argv)).rejects.toMatchObject({ code: EXIT.USAGE });
    await expect(cmdRun('variation', ['--turing', 'arquivo.json'])).rejects.toMatchObject({ code: EXIT.USAGE });
    for (const extra of [{ duels: true }, { judging: { engine: 'llm' } }, { judging: { decision: { autoBand: 0.9 } } },
      { scenarios: arena.scenarios }, { stages: 30 }, { piiMode: 'redact' }]) {
      await expect(cmdRun('variation', routerArgs({ ...config, ...extra }, turing))).rejects.toMatchObject({ code: EXIT.CONFIG });
    }
    const bad = { ...turing, questions: { ...turing.questions, risco0: { type: 'noul', instructions: 'CPF 529.982.247-25' } } };
    await expect(cmdRun('variation', routerArgs(config, bad))).rejects.toMatchObject({ code: EXIT.CONFIG });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('compatibilidade com --azure-turing exige --azure e conserva a identidade do contrato', async () => {
    const argv = [...withTuring({ ...arena, scenarios: turingCases(6) }), '--dry-run'];
    expect(await cmdRun('variation', argv)).toBe(0);
    const config = JSON.parse(stdout).data.config;
    expect(config.azure).toBe(true);
    expect(config.decisionJudge.turing).toEqual(turing);
    resetOutputState();
    stdout = '';
    expect(await cmdRun('variation', argv.map(v => v === '--turing' ? '--azure-turing' : v))).toBe(0);
    expect(configHash(JSON.parse(stdout).data.config)).toBe(configHash(config));
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['variation', 'training'] as const)('Turing em %s usa uma chamada por resposta e nunca envia gabarito, rubrica ou saída anterior ao juiz', async mode => {
    const config = mode === 'variation' ? { ...arena, scenarios: turingCases(6) } : {
      ...arena, mode, training: { iterations: 2 }, variation: { techniques: ['concise'] }, scenarios: turingCases(20),
    };
    expect(await cmdRun(mode, withTuring(config))).toBe(0);
    const data = JSON.parse(stdout).data;
    const send = posts.filter(p => p.body.model === 'Decision-1.1');
    const responses = posts.filter(p => p.body.output_config?.format);
    expect(send.length).toBeGreaterThanOrEqual(18);
    expect(send).toHaveLength(responses.length);
    expect(JSON.stringify(posts)).not.toMatch(/referencia-nao-visivel|rubrica-nao-visivel/);
    for (const { body } of send) {
      const state = JSON.parse(body.state);
      expect(body).toEqual({
        model: 'Decision-1.1', questions: turing.questions,
        state: JSON.stringify({ ...conversation, historico: state.historico, rascunho: 'Uma hora.' }),
      });
      expect(state.historico).toMatchObject([expect.stringMatching(/^Pedido /)]);
    }
    const ids = mode === 'variation' ? [data.runId] : (await loadSession(data.sessionId))!.runIds;
    expect(ids).toHaveLength(mode === 'variation' ? 1 : 2);
    for (const id of ids) {
      const run = await loadRun(id);
      expect(run?.config.azure).toBe(true);
      const cells = run!.stages.flatMap(stage => Object.values(stage.referenceJudge?.decisionByContestant ?? {}));
      expect(cells.length).toBeGreaterThan(0);
      expect(cells.every(c => c.turing?.id === turing.id && Object.keys(c.turing.answers).length === 17)).toBe(true);
      if (mode !== 'variation') continue;
      expect(run?.stages[0].referenceJudge?.decisionByContestant?.original).toMatchObject({
        source: 'decision', verdict: 'resolve',
        turing: { id: turing.id, answers: { natural: { type: 'score', score: 2.5, confidence: 0.76 } }, vetoes: [], editorials: [] },
      });
    }
  });

  it.each(['variation', 'training'] as const)('retomada de %s exige os mesmos modos e contrato antes de qualquer chamada', async mode => {
    const config = mode === 'variation' ? { ...arena, scenarios: turingCases(6) } : {
      ...arena, mode, training: { iterations: 2 }, variation: { techniques: ['concise'] }, scenarios: turingCases(10),
    };
    vi.stubEnv('OPENROUTER_API_KEY', undefined);
    const argv = withTuring(config);
    const path = argv.at(-1)!;
    expect(await cmdRun(mode, argv)).toBe(0);
    const data = JSON.parse(stdout).data;
    const id = data.runId ?? data.sessionId;
    const cmd = mode === 'variation' ? cmdRuns : cmdSessions;
    if (mode === 'variation') {
      const run = (await loadRun(id))!;
      // O perfil original de b8cfb2c gravava os modelos sem a marca azure.
      delete run.config.azure;
      await saveRun({ ...run, status: 'aborted', finishedAt: undefined, stages: [] });
    } else {
      const session = (await loadSession(id))!;
      await saveSession({ ...session, status: 'aborted', finishedAt: undefined });
    }
    posts.length = 0;
    const before = getGateway();
    const openRouter = vi.spyOn(cliContext, 'networkContextFor');
    const resume = (...flags: string[]) => {
      stdout = '';
      resetOutputState();
      return cmd(['resume', id, '--data-dir', dir, '--json', ...flags]);
    };
    for (const flags of [[], ['--turing', path], ['--azure'], ['--azure', '--turing', path, '--budget', 'none']]) {
      await expect(resume(...flags)).rejects.toMatchObject({ errorCode: 'usage.resume_modes' });
    }
    writeFileSync(path, JSON.stringify({ ...turing, id: 'mudou' }));
    await expect(resume('--azure', '--turing', path)).rejects.toMatchObject({ errorCode: 'usage.resume_modes' });
    expect(posts).toHaveLength(0);
    writeFileSync(path, JSON.stringify(turing));
    expect(await resume('--azure', '--turing', path)).toBe(0);
    expect(openRouter).not.toHaveBeenCalled();
    expect(getGateway()).toBe(before);
    if (mode === 'variation') {
      expect((await loadRun(id))?.config.azure).toBe(true);
      expect(posts.filter(p => p.body.model === 'Decision-1.1')).toHaveLength(18);
    }
    expect(posts.every(p => p.url.startsWith(endpoint + '/'))).toBe(true);
  });

  it.each([true, false])('mantém truncamento (%s) ou resposta vazia fora de promoções, mesmo sem referência', async truncated => {
    const scenarios = turingCases(6).map(({ reference: _reference, rubric: _rubric, ...s }) => s);
    const send = vi.fn(fake).mockResolvedValueOnce(Response.json({
      ...raw,
      stop_reason: truncated ? 'max_tokens' : 'end_turn',
      content: [{ type: 'text', text: truncated ? '{"texto":"Prazo"}' : '{"texto":" "}' }],
    }));
    vi.stubGlobal('fetch', send);
    expect(await cmdRun('variation', withTuring({ ...arena, scenarios }))).toBe(0);
    // O motor descarta a etapa inteira quando uma resposta fica truncada.
    expect(posts.filter(p => p.body.model === 'Decision-1.1')).toHaveLength(truncated ? 15 : 17);
    const run = await loadRun(JSON.parse(stdout).data.runId);
    const incomplete = run!.stages.filter(s => s.incompleteReason === 'truncation');
    expect(incomplete).toHaveLength(truncated ? 1 : 0);
    const verdicts = run!.stages.flatMap(stage => Object.values(stage.referenceJudge?.verdictByContestant ?? {}));
    expect(verdicts.filter(v => v === 'nao')).toHaveLength(truncated ? 0 : 1);
    expect(verdicts.filter(v => v === 'resolve')).toHaveLength(truncated ? 15 : 17);
  });

  it('registra erro de nota sem confiança sem chamar outro modelo ou atribuir nota', async () => {
    let first = true;
    vi.stubGlobal('fetch', vi.fn<FetchLike>(async (url, init) => {
      const normal = await fake(url, init);
      if (!first || !url.endsWith('/systemone')) return normal;
      first = false;
      return Response.json({ model: 'microsoft-decision-1.1', usage, answers: turingAnswers(0.1, 2) });
    }));
    expect(await cmdRun('variation', withTuring({ ...arena, scenarios: turingCases(6) }))).toBe(0);
    expect(posts).toHaveLength(36);
    const run = await loadRun(JSON.parse(stdout).data.runId);
    const cells = run!.stages.flatMap(s => Object.values(s.referenceJudge!.decisionByContestant!));
    const failed = cells.filter(cell => cell.band === 'failed');
    expect(failed).toHaveLength(1);
    expect(failed[0].verdict).toBeUndefined();
    const errors = run!.stages.flatMap(s => Object.values(s.referenceJudge!.verdictErrorByContestant ?? {}));
    expect(errors).toMatchObject([{ kind: 'judge_failed' }]);
    const verdicts = run!.stages.flatMap(s => Object.values(s.referenceJudge!.verdictByContestant));
    expect(verdicts).toHaveLength(17);
  });

  it('o pré-voo mede todas as perguntas e mudar um limiar invalida a chave anterior', async () => {
    const config = { ...arena, scenarios: turingCases(6) };
    const argv = withTuring(config);
    expect(await cmdRun('variation', [...argv, '--dry-run'])).toBe(EXIT.OK);
    const r = JSON.parse(stdout).data;
    const size = r.estimate.assumptions.turing;
    expect(size.questions).toBe(17);
    expect(size.questionTokens).toBe(countTextTokens(JSON.stringify(turing.questions)));
    expect(size.perCallTokens).toBeGreaterThan(size.questionTokens + 4096);
    expect(r.estimate.byRole.judge).toBeCloseTo(size.perCallTokens * 18 * 0.042e-6, 10);
    const key = 'turing-limiar';
    claimIdempotency(dir, { key, configHash: configHash(r.config), command: 'vary', runId: 'anterior', sessionId: null });
    const changed = { ...turing, checks: turing.checks.map(c => ({ ...c, value: c.value + 0.01 })) };
    await expect(cmdRun('variation', [...withTuring(config, changed), '--idempotency-key', key])).rejects.toMatchObject({ code: EXIT.USAGE });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('aceita 22 perguntas com duas notas na mesma passagem e recusa 23 antes da rede', async () => {
    const config = { ...arena, scenarios: turingCases(6) };
    const extras = ['escuta', 'ritmo', 'humor', 'troca'];
    const maior = {
      ...turing,
      questions: {
        ...turing.questions,
        ...Object.fromEntries(extras.map(id => [id, { type: 'noul', instructions: 'Há problema de ' + id + '?' }])),
        interesse: { ...turing.questions.natural, instructions: 'Como a resposta dá continuidade ao assunto?' },
      },
      checks: [
        ...turing.checks,
        ...extras.map(id => ({ question: id, field: 'noul', op: 'lt', value: 0.4, code: id.toUpperCase(), severity: 'editorial' })),
        { question: 'interesse', field: 'score', op: 'gte', value: 2, code: 'INTERESSE', severity: 'editorial' },
        { question: 'interesse', field: 'confidence', op: 'gte', value: 0.3, code: 'INTERESSE', severity: 'editorial' },
      ],
    };
    expect(await cmdRun('variation', [...withTuring(config, maior), '--dry-run'])).toBe(EXIT.OK);
    const preflight = JSON.parse(stdout).data;
    expect(preflight.estimate.assumptions.turing.questions).toBe(22);
    expect(preflight.estimate.assumptions.decisionCalls).toBe(18);
    const extra = {
      ...maior,
      questions: { ...maior.questions, extra: { type: 'noul', instructions: 'Há outro risco?' } },
      checks: [...maior.checks, { ...turing.checks[0], question: 'extra', code: 'EXTRA' }],
    };
    await expect(cmdRun('variation', withTuring(config, extra))).rejects.toMatchObject({ code: EXIT.CONFIG });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('recusa um contrato inconsistente ou um caso sem entrada sintética antes de chamar a Azure', async () => {
    const valid = { ...arena, scenarios: turingCases(6) };
    for (const bad of [
      { ...turing, checks: [] },
      { ...turing, checks: turing.checks.slice(1) },
      { ...turing, checks: [{ ...turing.checks[0], question: 'inexistente' }] },
      { ...turing, checks: [{ ...turing.checks[0], field: 'confidence' }] },
      { ...turing, questions: { ...turing.questions, natural: { ...turing.questions.natural, criteria: ['ruim','boa'] } } },
    ]) await expect(cmdRun('variation', withTuring(valid, bad))).rejects.toMatchObject({ code: EXIT.CONFIG });
    await expect(cmdRun('variation', withTuring(arena))).rejects.toMatchObject({ code: EXIT.CONFIG });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('catálogo próprio e dry-run sem chave não consultam OpenRouter', async () => {
    vi.stubEnv('AZURE_OPENCODE_API_KEY', undefined);
    expect(await cmdModels(['show', SONNET, '--azure', '--json', '--data-dir', dir])).toBe(0);
    expect(JSON.parse(stdout).data.model.thinkLevels.accepted).toEqual(['high']);
    resetOutputState();
    stdout = '';
    expect(await cmdRun('variation', [...args(), '--dry-run'])).toBe(EXIT.OK);
    const r = JSON.parse(stdout).data;
    expect(r.config).toMatchObject({ contestantModelId: SONNET_TEXTO, reasoning: { competitor: 'high', rewriter: 'high' } });
    expect(r.config.azure).toBe(true);
    expect(r.config.decisionJudge.turing).toBeUndefined();
    expect(r.estimate.assumptions.turing).toBeUndefined();
    expect(r.config.customStages[0].origin).toBe('ai');
    expect(r.requires).toMatchObject([{ code: 'auth.azure_missing' }]);
    expect(r.estimate.assumptions.decisionCalls).toBe(18);
    expect(r.estimate.high).toBeGreaterThan(0.5);
    expect(r.estimate.high).toBeLessThan(1);
    await expect(cmdRun('variation', args())).rejects.toMatchObject({ code: EXIT.AUTH });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['medium', 'max'])('impede reuso de uma execução %s e recusa troca de esforço', async oldEffort => {
    const argv = args();
    expect(await cmdRun('variation', [...argv, '--dry-run'])).toBe(0);
    const config = JSON.parse(stdout).data.config;
    const old = { ...config, reasoning: { competitor: oldEffort, datagen: oldEffort, rewriter: oldEffort } };
    expect(config.reasoning).toMatchObject({ competitor: 'high', datagen: 'high', rewriter: 'high' });
    expect(configHash(config)).not.toBe(configHash(old));
    expect(AZURE_SCOPE).toBe('azure:high');
    const key = 'antiga-com-esforco-' + oldEffort;
    claimIdempotency(dir, { key, configHash: configHash(old), command: 'vary', runId: 'anterior', sessionId: null });
    await expect(cmdRun('variation', [...argv, '--idempotency-key', key])).rejects.toMatchObject({ code: EXIT.USAGE });
    await expect(cmdRun('variation', args({ ...arena, effort: { competitor: oldEffort } }))).rejects.toMatchObject({ code: EXIT.CONFIG });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('o exemplo embarcado é válido com o orçamento mostrado e sem credenciais', async () => {
    vi.stubEnv('AZURE_OPENCODE_API_KEY', undefined);
    const doc = readFileSync(new URL('../agent-docs/azure.md', import.meta.url), 'utf8');
    const sample = JSON.parse(doc.split('```json snippet')[1].split('```')[0]);
    const argv = args(sample).filter(v => v !== '--azure-texto-json').map(v => v === '10' ? '4' : v);
    expect(await cmdRun('variation', [...argv, '--dry-run'])).toBe(EXIT.OK);
    expect(JSON.parse(stdout).data.estimate.high).toBeLessThan(4);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('valida os exemplos de contrato e entrada Turing da documentação em pré-voo', async () => {
    const doc = readFileSync(new URL('../agent-docs/turing.md', import.meta.url), 'utf8');
    const [contract, scenario] = doc.split('```json snippet').slice(1).map(v => JSON.parse(v.split('```')[0]));
    const scenarios = arena.scenarios.map(({ id }) => ({
      id, productContext: scenario.contexto, question: JSON.stringify({ ...scenario, historico: [id] }),
    }));
    const argv = withTuring({ ...arena, scenarios }, contract);
    expect(await cmdRun('variation', [...argv, '--dry-run'])).toBe(EXIT.OK);
    expect(JSON.parse(stdout).data.estimate.assumptions.turing.questions).toBe(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('estima entradas longas e o teto total sem importar descontos do histórico de outros provedores', async () => {
    const prompt = { text: 'Use apenas o prazo informado. '.repeat(400) };
    expect(await cmdRun('variation', [...args({ ...arena, prompt, limits: undefined }), '--dry-run'])).toBe(0);
    const r = JSON.parse(stdout).data;
    expect(r.roleTimeoutsMs).toMatchObject({ competitor: 300000, rewriter: 300000 });
    expect(r.estimate.assumptions.ctxInTokens).toBeGreaterThan(3000);
    expect(r.estimate.assumptions.maxOutputTokens).toBe(12288);
    const calibration = new CostCalibration(Array.from({ length: 10 }, () => ({
      modelId: 'outro/pequeno', role: 'competitor' as const, actualUsd: 0.0001, estimatedUsd: 1,
    })));
    const est = estimateRunCost(estimateInputFromConfig(r.config), azureCatalog(true).models, { calibration });
    expect(est.high).toBeCloseTo(r.estimate.high, 6);
    expect(est.high).toBeGreaterThan(18 * 12288 * 10e-6);
    expect(est.low).toBeLessThan(18 * (3400 * 2e-6 + 1600 * 10e-6));
    expect(est.assumptions.range.perRole.competitor?.predictedReasoningTokens).toBe(12288);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('descarta uma reescrita truncada sem propor correção baseada em texto vazio', async () => {
    const sent = vi.fn<FetchLike>(async () => Response.json({
      ...raw, stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: 'privado' }],
    }));
    const before = getGateway();
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      setDefaultGateway(azureGateway(credentials, 1, sent));
      const contestants = await generateContestants({
        apiKey: AZURE_SCOPE, modelId: SONNET_TEXTO, optimizerModelId: SONNET, theme: arena.theme,
        basePrompt: arena.prompt.text.repeat(240), techniqueIds: ['concise'], includeOriginal: true,
        reasoningLevel: 'high', promptOptimization: true,
      });
      expect(contestants).toHaveLength(1);
      expect(sent).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(sent.mock.calls[0][1]?.body)).max_tokens).toBeGreaterThan(24576);
      expect(log.mock.calls.flat().join(' ')).toContain('reescrita truncada');
    } finally {
      setDefaultGateway(before);
    }
  });

  it('recusa pré-voo incompatível, PII e ausência de teto antes de gastar', async () => {
    for (const extra of [{ stages: 20 }, { judging: { engine: 'llm' } }, { models: {} }, { duels: true },
      { scenarios: [{ ...arena.scenarios[0], reference: '' }] },
      { scenarios: [{ ...arena.scenarios[0], question: 'CPF 529.982.247-25' }] }]) {
      await expect(cmdRun('variation', args({ ...arena, ...extra }))).rejects.toMatchObject({ code: EXIT.CONFIG });
    }
    await expect(cmdRun('variation', args().map(a => a === '10' ? 'none' : a))).rejects.toMatchObject({ code: EXIT.USAGE });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('compara controle e duas variantes. Juiz recebe só texto, escolha declarada vence, idempotência evita nova cobrança', async () => {
    const before = getGateway();
    const argv = [...args(), '--idempotency-key', 'teste-variacao-azure'];
    expect(await cmdRun('variation', argv)).toBe(0);
    const r = JSON.parse(stdout).data;
    expect(r.judgeScoreByContestant).toEqual({ original: 100, m0: 100, m1: 100 });
    expect(posts).toHaveLength(36);
    for (const { body } of posts) {
      if (body.model === 'Decision-1.1') {
        expect(body.state.resposta_candidato).toBe('Uma hora.');
        expect(Object.keys(body.questions)).toHaveLength(3);
      } else {
        expect(body.output_config).toMatchObject({ effort: 'high', format: { type: 'json_schema', schema: { required: ['texto'] } } });
        expect(body.max_tokens).toBe(4096);
      }
    }
    const run = await loadRun(r.runId);
    expect(run?.stages[0].referenceJudge?.decisionByContestant?.original.band).toBe('abstain');
    expect(JSON.stringify(run) + stdout + stderr).not.toContain(key);
    expect(getGateway()).toBe(before);
    stdout = '';
    resetOutputState();
    expect(await cmdRun('variation', argv)).toBe(0);
    expect(JSON.parse(stdout).data.runId).toBe(r.runId);
    expect(posts).toHaveLength(36);
  });

  it('treina no Sonnet sem formatar o reescritor como competidor nem declarar âncoras humanas', async () => {
    const config = {
      ...arena, mode: 'training', training: { iterations: 2 }, variation: { techniques: ['concise'] },
      scenarios: Array.from({ length: 20 }, (_, i) => ({ ...arena.scenarios[0], id: 'item-' + i, question: 'Pedido ' + i })),
    };
    expect(await cmdRun('training', [...args(config), '--dry-run'])).toBe(0);
    const estimate = JSON.parse(stdout).data.estimate;
    // O treino reserva a rodada inicial, a fatia de seleção nas seguintes
    // e uma possível comparação final com dois prompts na fatia reservada.
    expect(estimate.assumptions.stages).toBe(10);
    expect(estimate.assumptions.decisionCalls).toBeGreaterThanOrEqual(80);
    expect(estimate.assumptions.range.perRole.rewriter.predictedReasoningTokens).toBe(24576);
    resetOutputState();
    stdout = '';
    expect(await cmdRun('training', args(config))).toBe(0);
    const session = await loadSession(JSON.parse(stdout).data.sessionId);
    expect(session?.championDeclaration).toMatchObject({ declared: false, curatedItems: 0 });
    expect(session?.bestPromptByIteration).toHaveLength(2);
    const chat = posts.filter(p => p.body.model === 'claude-sonnet-5-6');
    expect(chat.every(p => p.body.output_config.effort === 'high')).toBe(true);
    expect(chat.find(p => !p.body.output_config.format)?.body.max_tokens).toBe(24_576);
    expect(chat.some(p => p.body.output_config.format)).toBe(true);
    expect(posts.some(p => p.body.model === 'Decision-1.1')).toBe(true);
  });
});
