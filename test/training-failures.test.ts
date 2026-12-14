// P2 — FONTE `failures`: PROPONENTE SOBRE O CONJUNTO DE FALHAS (ROADMAP §7 P2).
//
// Cobre os cenários 2–6 e os critérios de aceite da P2:
//   2. 3 vagas ⇒ 2 cirúrgicos + 1 amplo, com a origem gravada;
//   3. lição que atrapalhou 3 vezes e ajudou 1 sai do dossiê seguinte;
//   4. campeão sem falhas no treino ⇒ só o candidato amplo;
//   5. proponente devolve prompt sem o formato de saída exigido ⇒ candidato
//      descartado ANTES de gastar avaliação;
//   6. proponente excede o timeout do papel ⇒ o candidato falha, a iteração
//      segue com os demais;
//   • holdout nunca aparece em prompt do proponente (inspeção das chamadas do
//     gateway falso);
//   • candidato com trecho de caso copiado é retido por `contamination` no gate;
//   • `BudgetExceeded` no proponente sobe como controle;
//   • banco P2 (efeito de grupo): `failures` descobre mais que técnicas sozinhas,
//     `behaviorDelta` mediano dos amplos > o das técnicas, H0 dentro de 5% —
//     números gravados na seção aditiva `falhas` do baseline da V1;
//   • `behaviorDelta` por candidato via `attachBehaviorDeltas` (costura de record).
//
// A persistência de runs/sessões é trocada por um mapa em memória (como o teste
// reduzido da V1 faz com `saveRun`/`saveSession`): o alvo medido é o laço
// trainer → fontes → orquestrador → competidor/proponente, não o fsync.

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { runStore } = vi.hoisted(() => ({ runStore: new Map<string, unknown>() }));

vi.mock('../src/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/storage.js')>();
  return {
    ...actual,
    // Guarda a REFERÊNCIA: `loadRun` só é chamado depois que a sessão termina,
    // quando o record da run já está final; clonar a cada save custava caro.
    saveRun: async (run: { id: string }) => {
      runStore.set(run.id, run);
    },
    saveSession: async () => undefined,
    loadRun: async (id: string) => (runStore.get(id) as never) ?? null,
  };
});

import { BudgetLedger, isBudgetSignal, isControlSignal } from '../src/budget.js';
import { createGateway, type ChatCompletionParams, type FetchLike, type OpenRouterGateway } from '../src/openrouter.js';
import { roleTimeoutMs } from '../src/roleLimits.js';
import { MAX_TOKENS_REWRITER } from '../src/engine/callCaps.js';
import { noSleep } from './fakeOpenRouter.js';
import {
  contestantsFromDrafts,
  registeredCandidateSourceIds,
  resolveCandidateSources,
} from '../src/engine/training/index.js';
import {
  FAILURES_SOURCE_ID,
  FAILURES_BROAD_CASES_PER_GROUP,
  FAILURES_BROAD_TOP_PAIRS,
  FAILURES_SURGICAL_CASES,
  failureLessonMemoryOf,
  failuresOwnsControl,
  failuresSource,
  installFailureLessonMemory,
  resetFailureLessonMemory,
} from '../src/engine/training/sources/failures.js';
import {
  type FailureRunLike,
  type FailureStageLike,
  type LessonMemoryState,
} from '../src/engine/training/failureClusters.js';
import { splitHoldout } from '../src/holdout.js';
import type { TrainingConfig, RunRecord, StageSpec, Verdict } from '../src/types.js';
import type { CandidateSourceInput } from '../src/engine/training/types.js';
import {
  createFailuresBankLlm,
  FAILURES_BANK_BASE_PROMPT,
  FAILURES_BANK_DEFAULT,
  FAILURES_BANK_TARGET_MARKER,
  aggregateFailuresArm,
  failuresBankConfig,
  failuresBankScenarios,
  runFailuresBankSession,
  runFailuresBench,
  sampleFromFailuresSession,
  serializeFailuresBench,
  type FailuresBankLlm,
  type FailuresBankMode,
} from './support/failuresBank.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASELINE_PATH = join(ROOT, 'test', 'fixtures', 'optimizer-bench-baseline.json');
const API_KEY = 'sk-or-v1-fake-key-p2-failures-0000000000';
const BASE_PROMPT = FAILURES_BANK_BASE_PROMPT;
const SYNTH_LABELS = ['A', 'B', 'C'];

// ---------------------------------------------------------------------------
// Helpers: config, run sintética, gateway e input da fonte
// ---------------------------------------------------------------------------

function configDe(
  sources: ('techniques' | 'demos' | 'failures')[],
  over: Partial<TrainingConfig> = {},
): TrainingConfig {
  return {
    mode: 'training',
    theme: 'classificação de suporte',
    stages: 30,
    basePrompt: BASE_PROMPT,
    promptOptimization: true,
    contestantModelId: 'fake/a',
    optimizerModelId: 'fake/opt',
    datagenModelId: 'fake/gen',
    judgeModelIds: ['fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: true,
    techniqueIds: ['cot', 'constraints', 'format', 'persona'],
    iterations: 4,
    patience: 4,
    holdoutRatio: 0,
    duels: false,
    judgeEngine: 'llm',
    timeoutMs: 5_000,
    candidates: { sources },
    ...over,
  } as unknown as TrainingConfig;
}

function gatewayDe(llm: FailuresBankLlm, fetch?: FetchLike, over: Record<string, unknown> = {}): OpenRouterGateway {
  return createGateway({
    fetch: fetch ?? llm.fake.fetch,
    sleep: noSleep,
    ...over,
  });
}

function synthSpec(question: string, over: Partial<StageSpec> = {}): StageSpec {
  return {
    question,
    productContext: `contexto de ${question}`,
    maxTokens: 16,
    expected: 'B',
    labelSet: [...SYNTH_LABELS],
    reference: 'B',
    language: 'pt-BR',
    ...over,
  };
}

function failureStage(
  index: number,
  spec: StageSpec,
  response: string,
  championId = 'original',
  verdict: Verdict = 'nao',
): FailureStageLike {
  return {
    index,
    spec,
    responses: [{ contestantId: championId, text: response, status: 'ok' }],
    referenceJudge: {
      verdictByContestant: { [championId]: verdict },
      explanationByContestant: { [championId]: `explicação do juiz para ${spec.question}` },
    },
  };
}

/** Run sintética de 30 falhas: 18 de B → C, 8 de A → B, 4 dispersas (4 pares de 1). */
function runTrintaFalhas(championId = 'original'): { run: FailureRunLike; specs: StageSpec[] } {
  const stages: FailureStageLike[] = [];
  const specs: StageSpec[] = [];
  let i = 0;
  for (let k = 0; k < 18; k += 1) {
    const s = synthSpec(`falha B→C nº ${k}`, { expected: 'B' });
    specs.push(s);
    stages.push(failureStage(i++, s, 'C', championId));
  }
  for (let k = 0; k < 8; k += 1) {
    const s = synthSpec(`falha A→B nº ${k}`, { expected: 'A' });
    specs.push(s);
    stages.push(failureStage(i++, s, 'B', championId));
  }
  for (const [q, exp, ans] of [
    ['dispersa C→A', 'C', 'A'],
    ['dispersa A→C', 'A', 'C'],
    ['dispersa C→B', 'C', 'B'],
    ['dispersa B→A', 'B', 'A'],
  ] as const) {
    const s = synthSpec(q, { expected: exp });
    specs.push(s);
    stages.push(failureStage(i++, s, ans, championId));
  }
  return { run: { stages }, specs };
}

function inputDe(llm: FailuresBankLlm, over: Partial<CandidateSourceInput> = {}): CandidateSourceInput {
  const sources = (over.config?.candidates?.sources ?? ['techniques', 'failures']) as ('techniques' | 'demos' | 'failures')[];
  return {
    iteration: 1,
    iterations: 4,
    slots: 3,
    seed: 4242,
    champion: { contestantId: 'original', systemPrompt: BASE_PROMPT, label: 'Original (controle)' },
    basePrompt: BASE_PROMPT,
    includeOriginal: false,
    lessons: '',
    labeledScenarios: [],
    trainScenarios: [],
    config: configDe(sources),
    apiKey: API_KEY,
    gateway: gatewayDe(llm),
    catalog: [],
    ...over,
  };
}

afterEach(() => {
  resetFailureLessonMemory();
});

// ===========================================================================
// 0. Registro, posse do controle e origem
// ===========================================================================

describe('P2 — registro da fonte e posse do controle', () => {
  it('a fonte `failures` está registrada e é resolvida por `candidates.sources`', () => {
    expect(registeredCandidateSourceIds()).toEqual(expect.arrayContaining(['techniques', 'demos', 'failures']));
    expect(
      resolveCandidateSources({ candidates: { sources: ['failures'] } }).map((s) => s.id),
    ).toEqual(['failures']);
    expect(
      resolveCandidateSources({ candidates: { sources: ['techniques', 'failures'] } }).map((s) => s.id),
    ).toEqual(['techniques', 'failures']);
  });

  it('posse do controle: só quando `techniques` não está na lista e `failures` é a 1ª não-técnica', () => {
    expect(failuresOwnsControl(configDe(['failures']))).toBe(true);
    expect(failuresOwnsControl(configDe(['failures', 'demos']))).toBe(true);
    expect(failuresOwnsControl(configDe(['techniques', 'failures']))).toBe(false);
    expect(failuresOwnsControl(configDe(['demos', 'failures']))).toBe(false);
    expect(failuresOwnsControl(configDe(['techniques']))).toBe(false);
    // Sem lista explícita (seletor de perfil): quem assume a régua é a `demos`
    // (convenção da P1); `failures` não tem seletor de perfil.
    expect(failuresOwnsControl({ candidates: undefined })).toBe(false);
  });

  it('emite `original`/`carry` (com `source: ""`, sem candidateSource) só quando é dona da régua', async () => {
    const llm = createFailuresBankLlm({ seed: 'controle', effectPp: 0 });
    const { run, specs } = runTrintaFalhas();
    // Dona: sources ['failures'], iteração 0 com includeOriginal.
    const iter0 = await failuresSource.propose(
      inputDe(llm, {
        seed: 11,
        iteration: 0,
        config: configDe(['failures']),
        includeOriginal: true,
        champion: undefined,
        previousRun: undefined,
        trainScenarios: [],
      }),
    );
    expect(iter0.map((d) => d.id)).toEqual(['original', 'f-amplo']);
    expect(iter0[0]).toMatchObject({ isOriginal: true, source: '', systemPrompt: BASE_PROMPT });
    const mapa0 = contestantsFromDrafts([iter0], [failuresSource], { modelId: 'fake/a' });
    expect(mapa0[0].candidateSource).toBeUndefined();
    expect(mapa0[0].isOriginal).toBe(true);
    // Dona: iteração > 0 emite carry com parentContestantId do campeão.
    const iter1 = await failuresSource.propose(
      inputDe(llm, {
        seed: 12,
        iteration: 1,
        config: configDe(['failures']),
        includeOriginal: false,
        previousRun: run as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    expect(iter1[0]).toMatchObject({ id: 'carry', label: 'Melhor it.1', parentContestantId: 'original', source: '' });
    expect(iter1[0].systemPrompt).toBe(BASE_PROMPT);
    const mapa1 = contestantsFromDrafts([iter1], [failuresSource], { modelId: 'fake/a' });
    expect(mapa1[0].candidateSource).toBeUndefined();
    // NÃO dona (techniques na lista): nenhum controle duplicado.
    const comTecnicas = await failuresSource.propose(
      inputDe(llm, {
        seed: 13,
        iteration: 1,
        config: configDe(['techniques', 'failures']),
        previousRun: run as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    expect(comTecnicas.some((d) => d.id === 'original' || d.id === 'carry')).toBe(false);
    expect(comTecnicas.map((d) => d.id)).toEqual(['f-s1', 'f-s2', 'f-amplo']);
  });
});

// ===========================================================================
// 1. Cenário 2 — 3 vagas ⇒ 2 cirúrgicos + 1 amplo, com origem gravada
// ===========================================================================

describe('P2 — cenário 2: 3 vagas ⇒ 2 cirúrgicos + 1 amplo', () => {
  it('propõe 2 cirúrgicos (maiores grupos, em ordem) + 1 amplo, com origem e dossiê dirigido', async () => {
    const llm = createFailuresBankLlm({ seed: 'senario2', effectPp: 0 });
    const ledger = new BudgetLedger();
    const { run, specs } = runTrintaFalhas();
    const drafts = await failuresSource.propose(
      inputDe(llm, {
        slots: 3,
        previousRun: run as unknown as RunRecord,
        trainScenarios: specs,
        ctx: { sink: ledger },
      }),
    );
    expect(drafts.map((d) => d.id)).toEqual(['f-s1', 'f-s2', 'f-amplo']);
    expect(drafts.every((d) => d.source === FAILURES_SOURCE_ID)).toBe(true);
    expect(drafts.map((d) => d.label)).toEqual([
      'Falhas: B → C',
      'Falhas: A → B',
      'Reescrita ampla (falhas)',
    ]);
    // Origem e metadados gravados por candidato.
    expect(drafts[0].meta).toMatchObject({
      strategy: 'cirurgico',
      origin: 'cirurgico',
      group: 'par:B → C',
      groupKind: 'par',
      expected: 'B',
      answered: 'C',
      size: 18,
      cases: 3,
    });
    expect(drafts[1].meta).toMatchObject({ strategy: 'cirurgico', group: 'par:A → B', size: 8, cases: 3 });
    expect(drafts[2].meta).toMatchObject({
      strategy: 'amplo',
      origin: 'amplo',
      groups: ['par:B → C', 'par:A → B'],
      cases: 4,
    });
    expect(drafts[2].meta?.pairs).toHaveLength(2);
    // Os rascunhos viram competidores com `candidateSource`/`candidateMeta` preservados.
    const contestants = contestantsFromDrafts([drafts], [failuresSource], { modelId: 'fake/a' });
    expect(contestants.map((c) => c.candidateSource)).toEqual(['failures', 'failures', 'failures']);
    expect(contestants[0].candidateMeta).toMatchObject({ strategy: 'cirurgico', group: 'par:B → C' });
    expect(contestants[2].candidateMeta).toMatchObject({ strategy: 'amplo' });
    expect(contestants.every((c) => c.parentContestantId === 'original')).toBe(true);
    // Proponente chamado uma vez por candidato, no papel `rewriter`.
    expect(llm.proponentCalls()).toBe(3);
    expect(llm.rewriterCalls()).toBe(0);
    expect(llm.competitorCalls()).toBe(0);
    expect(ledger.byRole.rewriter.calls).toBe(3);
    const users = llm.proponentUsers();
    expect(users.every((u) => u.includes('<payload_proponente_falhas versao="1"'))).toBe(true);
    // Cirúrgico: 3 casos do SEU grupo (não o conjunto inteiro de falhas).
    for (const u of users.slice(0, 2)) {
      expect(u).toContain('modo="cirurgico"');
      expect(u).toContain('<grupo_alvo');
      expect((u.match(/<caso /g) ?? []).length).toBe(FAILURES_SURGICAL_CASES);
      expect((u.match(/<grupo_alvo/g) ?? []).length).toBe(1);
    }
    expect(users[0]).toContain('esperado="B" respondido="C"');
    expect(users[0]).not.toContain('esperado="A" respondido="B"');
    // Amplo: 2 casos de CADA um dos 2 pares (não 30 falhas).
    const amplo = users[2];
    expect(amplo).toContain('modo="amplo"');
    expect(amplo).toContain('<dossie_pares>');
    expect((amplo.match(/<par_confundido/g) ?? []).length).toBe(2);
    // Só 2 grupos existem neste cenário ⇒ 2 × 2 = 4 casos (o teto é 3 × 2).
    expect((amplo.match(/<caso /g) ?? []).length).toBe(2 * FAILURES_BROAD_CASES_PER_GROUP);
    expect(FAILURES_BROAD_TOP_PAIRS).toBe(3);
    expect(amplo).toContain('esperado="B" respondido="C"');
    expect(amplo).toContain('esperado="A" respondido="B"');
    // Nenhum prompt leva o conjunto inteiro de falhas (18+8+4).
    expect(users.every((u) => (u.match(/<caso /g) ?? []).length <= 6)).toBe(true);
    // Restrições e prompt atual viajam no payload.
    expect(amplo).toContain('- rotulos validos: A, B, C');
    expect(amplo).toContain('<prompt_atual>');
    expect(amplo).toContain(BASE_PROMPT);
    // O proponente foi chamado com o meta-prompt do papel de proponente.
    const sysOpt = llm.requests().find((r) => r.user.includes('<payload_proponente_falhas'));
    expect(sysOpt?.system).toContain('proponente de correcoes');
  });

  it('slots = 1 ⇒ só o amplo; slots = 2 ⇒ 1 cirúrgico + 1 amplo', async () => {
    const llm = createFailuresBankLlm({ seed: 'senario2b', effectPp: 0 });
    const { run, specs } = runTrintaFalhas();
    const um = await failuresSource.propose(
      inputDe(llm, { seed: 21, slots: 1, previousRun: run as unknown as RunRecord, trainScenarios: specs }),
    );
    expect(um.map((d) => d.id)).toEqual(['f-amplo']);
    const dois = await failuresSource.propose(
      inputDe(llm, { seed: 22, slots: 2, iteration: 1, previousRun: run as unknown as RunRecord, trainScenarios: specs }),
    );
    expect(dois.map((d) => d.id)).toEqual(['f-s1', 'f-amplo']);
  });
});

// ===========================================================================
// 2. Cenário 4 — campeão sem falhas no treino ⇒ só o candidato amplo
// ===========================================================================

describe('P2 — cenário 4: sem falhas no treino ⇒ só o candidato amplo', () => {
  it('campeão que acertou tudo (0 falhas) ⇒ propose devolve só o amplo', async () => {
    const llm = createFailuresBankLlm({ seed: 'senario4', effectPp: 0 });
    const specs = Array.from({ length: 6 }, (_, i) => synthSpec(`sem falhas ${i}`));
    const run = { stages: specs.map((s, i) => failureStage(i, s, 'B', 'original', 'resolve')) };
    const drafts = await failuresSource.propose(
      inputDe(llm, {
        slots: 6,
        previousRun: run as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    expect(drafts.map((d) => d.id)).toEqual(['f-amplo']);
    expect(drafts[0].meta).toMatchObject({ strategy: 'amplo', groups: [] });
    expect(llm.proponentCalls()).toBe(1);
    const user = llm.proponentUsers()[0];
    expect(user).toContain('(sem falhas no treino para este modo)');
  });

  it('iteração 0 (sem run anterior) ⇒ só o amplo, sem dossiê de falhas', async () => {
    const llm = createFailuresBankLlm({ seed: 'senario4b', effectPp: 0 });
    const drafts = await failuresSource.propose(
      inputDe(llm, {
        iteration: 0,
        slots: 3,
        config: configDe(['techniques', 'failures']),
        champion: undefined,
        previousRun: undefined,
        trainScenarios: [],
      }),
    );
    expect(drafts.map((d) => d.id)).toEqual(['f-amplo']);
    expect(llm.proponentUsers()[0]).toContain('(sem falhas no treino para este modo)');
  });
});

// ===========================================================================
// 3. Cenário 5 — prompt sem o formato exigido é descartado antes de avaliar
// ===========================================================================

describe('P2 — cenário 5: sem o formato de saída exigido ⇒ descartado antes de gastar avaliação', () => {
  it('propose descarta o cirúrgico sem formato e mantém o amplo válido (0 chamadas de avaliação)', async () => {
    const llm = createFailuresBankLlm({ seed: 'senario5', effectPp: 0, mode: 'sem-formato' });
    const { run, specs } = runTrintaFalhas();
    const drafts = await failuresSource.propose(
      inputDe(llm, { slots: 3, previousRun: run as unknown as RunRecord, trainScenarios: specs }),
    );
    expect(llm.proponentCalls()).toBe(3); // 2 cirúrgicos + amplo foram pedidos
    expect(drafts.map((d) => d.id)).toEqual(['f-amplo']); // os 2 cirúrgicos inválidos caíram
    expect(llm.competitorCalls()).toBe(0);
    // O prompt inválido não aparece em nenhum lugar dos rascunhos.
    expect(drafts.every((d) => (d.systemPrompt ?? '').includes('sem explicação'))).toBe(true);
  });

  it('sessão real com `sem-formato`: candidatos inválidos não viram competidores nem gastam competidor', async () => {
    const session = await runFailuresBankSession({ arm: 'falhas', sessionIndex: 0, mode: 'sem-formato' });
    expect(session.record.status, session.record.error).toBe('finished');
    // Iteração 1: só carry + amplo (os 2 cirúrgicos foram descartados).
    const run1 = session.runs[1];
    expect(run1.contestants.map((c) => c.id)).toEqual(['carry', 'f-amplo']);
    // O prompt quebrado ("Classifique a mensagem do cliente." sem formato) nunca
    // foi enviado ao competidor.
    const promptsEnviados = session.llm
      .requests()
      .filter((r) => r.model === 'fake/a')
      .map((r) => r.system);
    expect(promptsEnviados.length).toBeGreaterThan(0);
    const quebrado = promptsEnviados.find(
      (p) => p.includes('Classifique a mensagem do cliente.') && !p.includes('sem explicação'),
    );
    expect(quebrado).toBeUndefined();
    expect(promptsEnviados.every((p) => p.includes('responda somente com um dos rótulos permitidos'))).toBe(true);
  });
});

// ===========================================================================
// 4. Cenário 6 — timeout do proponente: o candidato falha, a iteração segue
// ===========================================================================

/** Fetch que pendura o proponente cirúrgico do par `pair` até o abort/timeout. */
function hangingFetchFor(llm: FailuresBankLlm, pair: { expected: string; answered: string }): FetchLike {
  const needle = `esperado="${pair.expected}" respondido="${pair.answered}"`;
  return (url, init) => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { model?: string; messages?: { role: string; content: string }[] }) : null;
    if (body?.model === 'fake/opt') {
      const user = (body.messages ?? []).filter((m) => m.role === 'user').map((m) => m.content).join('\n');
      if (user.includes('<payload_proponente_falhas') && user.includes('modo="cirurgico"') && user.includes(needle)) {
        return new Promise<Response>((_, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) reject(signal.reason ?? new Error('aborted'));
          else signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
        });
      }
    }
    return llm.fake.fetch(url, init);
  };
}

describe('P2 — cenário 6: timeout do proponente (papel `rewriter`)', () => {
  it('propose: o candidato que estoura o timeout falha e os demais seguem', async () => {
    const llm = createFailuresBankLlm({ seed: 'senario6', effectPp: 0 });
    const { run, specs } = runTrintaFalhas();
    // Gateway com teto total de 1 s para o papel rewriter (o piso do papel é
    // 180 s; o gateway só ENCURTA): o cirúrgico do par A→B pendura e estoura.
    const gateway = gatewayDe(llm, hangingFetchFor(llm, { expected: 'A', answered: 'B' }), {
      roleTimeouts: { rewriter: { totalMs: 1_000 } },
    });
    const t0 = Date.now();
    const drafts = await failuresSource.propose(
      inputDe(llm, {
        slots: 3,
        seed: 909,
        gateway,
        previousRun: run as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    const ms = Date.now() - t0;
    // O cirúrgico de A→B (f-s2) estourou; f-s1 (B→C) e o amplo seguiram.
    expect(drafts.map((d) => d.id)).toEqual(['f-s1', 'f-amplo']);
    expect(drafts.every((d) => (d.systemPrompt ?? '').includes('sem explicação'))).toBe(true);
    expect(ms).toBeGreaterThanOrEqual(900); // o timeout REAL do papel/gateway disparou
    expect(ms).toBeLessThan(15_000);
    // A lição de A→B ainda foi testada pelo amplo (que a carregava); o pending
    // não registra o candidato que falhou.
    const mem = failureLessonMemoryOf(909);
    expect(mem?.pending?.map((p) => p.id)).toEqual(['f-s1', 'f-amplo']);
  });

  it('sessão real: um cirúrgico estoura o timeout, a iteração segue e promove o outro', async () => {
    const llm = createFailuresBankLlm({
      seed: `${FAILURES_BANK_DEFAULT.seed}|falhas|0000`,
      effectPp: FAILURES_BANK_DEFAULT.effectPp,
      decoyEffectPp: 0,
    });
    // Pendura o cirúrgico do grupo-isca (`gama → delta`): em i=1 ele é f-s2.
    const gateway = gatewayDe(llm, hangingFetchFor(llm, { expected: 'gama', answered: 'delta' }), {
      roleTimeouts: { rewriter: { totalMs: 1_000 } },
    });
    const session = await runFailuresBankSession({
      arm: 'falhas',
      sessionIndex: 0,
      llm,
      gateway,
    });
    expect(session.record.status, session.record.error).toBe('finished');
    const run1 = session.runs[1];
    expect(run1.contestants.map((c) => c.id)).toEqual(['carry', 'f-s1', 'f-amplo']);
    expect(session.record.bestPromptByIteration[1].gate?.decision).toBe('promoted');
    expect(session.record.bestPromptByIteration[1].winnerContestantId).toBe('f-s1');
  }, 60_000);
});

// ===========================================================================
// 5. Cenário 3 — memória de lições: crédito do gate e saldo negativo
// ===========================================================================

describe('P2 — cenário 3: memória de lições com contadores', () => {
  it('lição que atrapalhou 3 vezes e ajudou 1 sai do dossiê seguinte (fonte)', async () => {
    const seed = 888;
    const { run, specs } = runTrintaFalhas();
    // Estado instalado: B→C retida (ajudou 2, atrapalhou 1); A→B com saldo
    // NEGATIVO (ajudou 1, atrapalhou 3) ⇒ tem de sair do dossiê.
    const mem: LessonMemoryState = {
      lessons: {
        'par:B → C': {
          key: 'par:B → C',
          text: 'lição B→C (retida)',
          helped: 2,
          hurt: 1,
        },
        'par:A → B': {
          key: 'par:A → B',
          text: 'LIÇÃO-A-B-NEGATIVA',
          helped: 1,
          hurt: 3,
        },
      },
    };
    installFailureLessonMemory(seed, mem);
    const llm = createFailuresBankLlm({ seed: 'senario3', effectPp: 0 });
    const drafts = await failuresSource.propose(
      inputDe(llm, {
        seed,
        iteration: 2,
        slots: 3,
        previousRun: run as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    // Só o grupo retido (B→C) ganha cirúrgico; o amplo também não inclui A→B.
    expect(drafts.map((d) => d.id)).toEqual(['f-s1', 'f-amplo']);
    expect(drafts[0].meta).toMatchObject({ group: 'par:B → C' });
    const users = llm.proponentUsers();
    expect(users).toHaveLength(2);
    for (const u of users) {
      expect(u).not.toContain('LIÇÃO-A-B-NEGATIVA');
      expect(u).not.toContain('esperado="A" respondido="B"');
    }
    // A memória conserva os contadores (a lição saiu do dossiê, não da história).
    expect(failureLessonMemoryOf(seed)?.lessons['par:A → B']).toMatchObject({ helped: 1, hurt: 3 });
  });

  it('o resultado do gate credita a lição: promovido ⇒ ajudou; não promovido ⇒ atrapalhou; uma vez por iteração', async () => {
    const seed = 777;
    const llm = createFailuresBankLlm({ seed: 'senario3b', effectPp: 0 });
    const { run, specs } = runTrintaFalhas();
    // Iteração 1: 2 grupos descobertos (B→C, A→B); 2 cirúrgicos + amplo.
    await failuresSource.propose(
      inputDe(llm, {
        seed,
        iteration: 1,
        slots: 3,
        previousRun: run as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    let mem = failureLessonMemoryOf(seed)!;
    expect(mem.lessons['par:B → C']).toMatchObject({ helped: 0, hurt: 0 });
    expect(mem.lessons['par:A → B']).toMatchObject({ helped: 0, hurt: 0 });
    expect(mem.pending?.map((p) => p.id)).toEqual(['f-s1', 'f-s2', 'f-amplo']);
    // Iteração 2: o gate promoveu f-s1 (cirúrgico de B→C). f-s1 e o amplo
    // carregavam B→C ⇒ ajudou 1; f-s2 e o amplo carregavam A→B ⇒ atrapalhou 1.
    await failuresSource.propose(
      inputDe(llm, {
        seed,
        iteration: 2,
        slots: 3,
        champion: { contestantId: 'f-s1', systemPrompt: 'prompt vencedor', label: 'Falhas: B → C' },
        previousRun: run as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    mem = failureLessonMemoryOf(seed)!;
    expect(mem.lessons['par:B → C']).toMatchObject({ helped: 1, hurt: 0 });
    expect(mem.lessons['par:A → B']).toMatchObject({ helped: 0, hurt: 1 });
    // Iteração 3: champion continua f-s1, mas o gate da iteração 2 NÃO promoveu
    // (champion não é o candidato proposto na 2 — o pendente era só o amplo):
    // a iteração 3 credita o pendente anterior (amplo, que carregava B→C) como
    // atrapalhou; B→C fica em saldo 0 (1×1) e continua retida.
    await failuresSource.propose(
      inputDe(llm, {
        seed,
        iteration: 3,
        slots: 3,
        champion: { contestantId: 'f-s1', systemPrompt: 'prompt vencedor', label: 'Falhas: B → C' },
        previousRun: run as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    mem = failureLessonMemoryOf(seed)!;
    expect(mem.lessons['par:B → C']).toMatchObject({ helped: 1, hurt: 1 });
    // A→B já estava negativa e não entrou no dossiê da iteração 2 (nem no amplo):
    // não é testada de novo, logo o contador dela NÃO sobe.
    expect(mem.lessons['par:A → B']).toMatchObject({ helped: 0, hurt: 1 });
  });

  it('gate que não promove ninguém credita `atrapalhou` em todas as lições testadas; nova descoberta não zera contador', async () => {
    const seed = 555;
    const llm = createFailuresBankLlm({ seed: 'senario3c', effectPp: 0 });
    const { run, specs } = runTrintaFalhas();
    await failuresSource.propose(
      inputDe(llm, { seed, iteration: 1, slots: 3, previousRun: run as unknown as RunRecord, trainScenarios: specs }),
    );
    // Gate segurou (champion = carry): todas as lições testadas atrapalharam.
    await failuresSource.propose(
      inputDe(llm, {
        seed,
        iteration: 2,
        slots: 3,
        champion: { contestantId: 'carry', systemPrompt: BASE_PROMPT, label: 'Melhor it.2' },
        previousRun: run as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    const mem = failureLessonMemoryOf(seed)!;
    expect(mem.lessons['par:B → C']).toMatchObject({ helped: 0, hurt: 1 });
    expect(mem.lessons['par:A → B']).toMatchObject({ helped: 0, hurt: 1 });
    // Com saldo negativo, os grupos correspondentes saem do dossiê seguinte.
    expect(mem.lessons['par:B → C'].helped - mem.lessons['par:B → C'].hurt).toBeLessThan(0);
  });
});

// ===========================================================================
// 6. Guardas: holdout nunca no dossiê (inspeção das chamadas do gateway)
// ===========================================================================

describe('P2 — guarda de holdout (gateway falso inspecionado)', () => {
  it('nenhum id/pergunta de holdout aparece em prompt do proponente; casos são só de treino', async () => {
    const n = FAILURES_BANK_DEFAULT.n;
    const all = failuresBankScenarios(n);
    const split = splitHoldout(all, FAILURES_BANK_DEFAULT.holdoutRatio);
    const holdout = split.holdout;
    expect(holdout.length).toBeGreaterThan(0);
    expect(split.train.length).toBeGreaterThan(0);
    const holdoutIds = holdout.map((s) => /P2FALHA-C\d{2}/.exec(s.question)?.[0] ?? '');
    expect(holdoutIds.every(Boolean)).toBe(true);
    const session = await runFailuresBankSession({ arm: 'falhas', sessionIndex: 0 });
    expect(session.record.status, session.record.error).toBe('finished');
    const users = session.llm.proponentUsers();
    expect(users.length).toBeGreaterThanOrEqual(4); // i=0 (amplo) + i=1 (2 cirúrgicos + amplo)
    for (const u of users) {
      for (const h of holdout) {
        expect(u, `pergunta de holdout no prompt do proponente: ${h.question}`).not.toContain(h.question);
      }
      for (const id of holdoutIds) {
        expect(u, `id de holdout no prompt do proponente: ${id}`).not.toContain(id);
      }
    }
    // Prova positiva: os prompts TÊM casos de treino (o teste não é vazio).
    const trainIds = split.train.map((s) => /P2FALHA-C\d{2}/.exec(s.question)?.[0] ?? '');
    const todos = users.join('\n');
    expect(trainIds.some((id) => todos.includes(id))).toBe(true);
    // E os índices de caso do dossiê são de etapas de TREINO da run 0 (índices
    // originais 0..49 menos os reservados do holdout) — nunca um índice do split cego.
    const holdoutIndices = new Set(holdout.map((h) => all.indexOf(h)));
    const trainIndices = new Set(split.train.map((t) => all.indexOf(t)));
    expect(holdoutIndices.size).toBe(holdout.length);
    expect(trainIndices.size).toBe(split.train.length);
    let casosVistos = 0;
    for (const u of users) {
      for (const m of u.matchAll(/<caso indice="(\d+)"/g)) {
        const idx = Number(m[1]);
        casosVistos += 1;
        expect(trainIndices.has(idx), `caso de índice ${idx} não é de treino`).toBe(true);
        expect(holdoutIndices.has(idx), `caso de índice ${idx} é de holdout`).toBe(false);
      }
    }
    expect(casosVistos).toBeGreaterThan(0);
  }, 60_000);
});

// ===========================================================================
// 7. Guarda de contaminação: caso copiado para o prompt é retido no gate
// ===========================================================================

describe('P2 — contaminação: texto de caso copiado para o prompt é retido pelo gate', () => {
  it('candidato amplo que copia um caso do dossiê é o melhor pelo score, mas o gate segura por `contamination`', async () => {
    const session = await runFailuresBankSession({ arm: 'falhas', sessionIndex: 0, mode: 'contamina' });
    expect(session.record.status, session.record.error).toBe('finished');
    const run1 = session.runs[1];
    const amplo = run1.contestants.find((c) => c.id === 'f-amplo');
    expect(amplo?.systemPrompt).toContain('Cenário P2FALHA-C');
    expect(amplo?.systemPrompt).toContain('Exemplo de caso de treino:');
    const gate1 = session.record.bestPromptByIteration[1].gate;
    expect(gate1?.decision).toBe('held');
    expect(gate1?.heldBy).toContain('contamination');
    expect(gate1?.contamination?.blocked).toBe(true);
    expect(gate1?.contamination?.detail ?? '').toContain('span exato');
    // O candidato contaminado NÃO foi promovido: campeão segue a régua.
    expect(session.record.bestPromptByIteration[1].winnerContestantId).toBe('carry');
    expect(session.record.bestPromptByIteration.some((b) => b.gate?.decision === 'promoted')).toBe(false);
    // Sem o trecho copiado, o mesmo amplo (mesmas marcas) passaria pelo gate —
    // o teste do banco normal mostra a promoção de f-s1/amplo com a marca.
    const normal = await runFailuresBankSession({ arm: 'falhas', sessionIndex: 0 });
    expect(normal.record.bestPromptByIteration[1].gate?.decision).toBe('promoted');
    expect(normal.record.bestPromptByIteration[1].gate?.contamination?.blocked ?? false).toBe(false);
  }, 60_000);
});

// ===========================================================================
// 7b. Papel `rewriter`, timeout de roleTimeoutMs e guardas do dossiê na fonte
// ===========================================================================

describe('P2 — proponente no papel `rewriter`, com timeout de roleTimeoutMs', () => {
  it('envia role rewriter, modelo do otimizador, maxTokens do reescritor, timeout do papel e ctx', async () => {
    const llm = createFailuresBankLlm({ seed: 'papel', effectPp: 0 });
    const real = gatewayDe(llm);
    const captured: ChatCompletionParams[] = [];
    // Espião no gateway INJETADO (a fonte chama `input.gateway.chatCompletion`).
    const spy = {
      chatCompletion: (params: ChatCompletionParams) => {
        captured.push(params);
        return real.chatCompletion(params);
      },
    } as unknown as OpenRouterGateway;
    const { run, specs } = runTrintaFalhas();
    await failuresSource.propose(
      inputDe(llm, {
        seed: 501,
        slots: 2,
        gateway: spy,
        config: configDe(['techniques', 'failures'], { timeoutMs: 5_000 }),
        previousRun: run as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    expect(captured).toHaveLength(2);
    for (const p of captured) {
      expect(p.role).toBe('rewriter');
      expect(p.modelId).toBe('fake/opt');
      expect(p.maxTokens).toBe(MAX_TOKENS_REWRITER);
      // `config.timeoutMs=5000` não encurta o piso do papel (180 s).
      expect(p.timeoutMs).toBe(roleTimeoutMs('rewriter', 5_000));
      expect(p.timeoutMs).toBe(180_000);
      expect(p.messages[0]?.role).toBe('system');
      expect(p.messages[1]?.role).toBe('user');
    }
    // reasoning.rewriter = 'off' ⇒ piso de 120 s e degrau repassado ao corpo.
    const llm2 = createFailuresBankLlm({ seed: 'papel2', effectPp: 0 });
    const real2 = gatewayDe(llm2);
    const captured2: ChatCompletionParams[] = [];
    const spy2 = {
      chatCompletion: (params: ChatCompletionParams) => {
        captured2.push(params);
        return real2.chatCompletion(params);
      },
    } as unknown as OpenRouterGateway;
    await failuresSource.propose(
      inputDe(llm2, {
        seed: 502,
        slots: 1,
        gateway: spy2,
        config: configDe(['techniques', 'failures'], { timeoutMs: 5_000, reasoning: { rewriter: 'off' } }),
        previousRun: run as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    expect(captured2).toHaveLength(1);
    expect(captured2[0].reasoningLevel).toBe('off');
    expect(captured2[0].timeoutMs).toBe(roleTimeoutMs('rewriter', 5_000, 'off'));
    expect(captured2[0].timeoutMs).toBe(120_000);
    // `ctx.signal` e `ctx.sink` são repassados (cancelamento e custo no ponto único).
    const ac = new AbortController();
    const ledger = new BudgetLedger();
    const llm3 = createFailuresBankLlm({ seed: 'papel3', effectPp: 0 });
    const real3 = gatewayDe(llm3);
    const captured3: ChatCompletionParams[] = [];
    const spy3 = {
      chatCompletion: (params: ChatCompletionParams) => {
        captured3.push(params);
        return real3.chatCompletion(params);
      },
    } as unknown as OpenRouterGateway;
    await failuresSource.propose(
      inputDe(llm3, {
        seed: 503,
        slots: 1,
        gateway: spy3,
        ctx: { signal: ac.signal, sink: ledger },
        previousRun: run as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    expect(captured3[0].signal).toBe(ac.signal);
    expect(captured3[0].sink).toBe(ledger);
    expect(ledger.byRole.rewriter.calls).toBe(1);
  });
});

describe('P2 — guardas do dossiê na fonte: GEPA só no amplo, gabarito atrás da flag, teto de tokens', () => {
  it('lições GEPA vão só para o amplo; `lessonsIncludeReference` controla o `<gabarito>`; `maxLessonTokens` limita o material', async () => {
    const llm = createFailuresBankLlm({ seed: 'guardas', effectPp: 0 });
    const { run, specs } = runTrintaFalhas();
    const runRef: FailureRunLike = {
      stages: run.stages.map((st) => ({
        ...st,
        spec: { ...(st.spec as StageSpec), reference: 'GABARITO-P2-SECRETO' },
      })),
    };
    // lessonsIncludeReference default (false): gabarito fica de fora; GEPA só no amplo.
    await failuresSource.propose(
      inputDe(llm, {
        seed: 601,
        slots: 3,
        lessons: 'LIÇÃO-GEPA-DA-ITERACAO',
        previousRun: runRef as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    const users = llm.proponentUsers();
    expect(users).toHaveLength(3);
    expect(users[0]).not.toContain('LIÇÃO-GEPA-DA-ITERACAO');
    expect(users[1]).not.toContain('LIÇÃO-GEPA-DA-ITERACAO');
    expect(users[2]).toContain('LIÇÃO-GEPA-DA-ITERACAO');
    for (const u of users) {
      expect(u).not.toContain('GABARITO-P2-SECRETO');
      expect(u).toContain('<esperado>'); // o `expected` é a definição da falha: sempre presente
    }
    // lessonsIncludeReference = true: o gabarito entra nos casos.
    const llm2 = createFailuresBankLlm({ seed: 'guardas2', effectPp: 0 });
    await failuresSource.propose(
      inputDe(llm2, {
        seed: 602,
        slots: 3,
        config: configDe(['techniques', 'failures'], { lessonsIncludeReference: true }),
        previousRun: runRef as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    expect(llm2.proponentUsers().every((u) => u.includes('<gabarito>GABARITO-P2-SECRETO</gabarito>'))).toBe(true);
    // maxLessonTokens: textos gigantes são truncados no teto do dossiê (200 tokens = 800 chars).
    const gigante = 'Z'.repeat(4000);
    const runGigante: FailureRunLike = {
      stages: run.stages.map((st) => ({
        ...st,
        responses: [{ contestantId: 'original', text: gigante, status: 'ok' }],
        referenceJudge: {
          ...(st.referenceJudge ?? {}),
          explanationByContestant: { original: gigante },
        },
      })),
    };
    const llm3 = createFailuresBankLlm({ seed: 'guardas3', effectPp: 0 });
    await failuresSource.propose(
      inputDe(llm3, {
        seed: 603,
        slots: 3,
        config: configDe(['techniques', 'failures'], { maxLessonTokens: 200 }),
        previousRun: runGigante as unknown as RunRecord,
        trainScenarios: specs,
      }),
    );
    for (const u of llm3.proponentUsers()) {
      expect(u).not.toContain(gigante);
      // Base + instruções + material limitado a 800 chars: o prompt não estoura.
      expect(u.length).toBeLessThan(4_000);
    }
  });
});

// ===========================================================================
// 8. BudgetExceeded no proponente sobe como controle
// ===========================================================================

describe('P2 — BudgetExceeded no proponente sobe como controle', () => {
  it('propose rejeita com sinal de orçamento (nunca degrada para candidato faltando)', async () => {
    const llm = createFailuresBankLlm({ seed: 'budget', effectPp: 0 });
    const { run, specs } = runTrintaFalhas();
    // Ledger com teto mínimo e estimativa conhecida: `reserve` estoura ANTES
    // de qualquer chamada ao transporte.
    const ledger = new BudgetLedger({ budgetUsd: 0.001, estimateCall: () => 1 });
    let erro: unknown;
    try {
      await failuresSource.propose(
        inputDe(llm, {
          slots: 3,
          previousRun: run as unknown as RunRecord,
          trainScenarios: specs,
          ctx: { sink: ledger },
        }),
      );
    } catch (e) {
      erro = e;
    }
    expect(erro).toBeDefined();
    expect(isBudgetSignal(erro)).toBe(true);
    expect(isControlSignal(erro)).toBe(true);
    // Nada despachado ao gateway; sessão veria o controle (exit 7), não "concluída".
    expect(llm.proponentCalls()).toBe(0);
    expect(llm.fake.chatRequests()).toHaveLength(0);
    expect(ledger.spentUsd).toBe(0);
  });

  it('RunCancelled (abort externo) também sobe como controle', async () => {
    const llm = createFailuresBankLlm({ seed: 'cancel', effectPp: 0 });
    const { run, specs } = runTrintaFalhas();
    const ac = new AbortController();
    ac.abort(new Error('cancelado pelo usuário'));
    let erro: unknown;
    try {
      await failuresSource.propose(
        inputDe(llm, {
          slots: 3,
          previousRun: run as unknown as RunRecord,
          trainScenarios: specs,
          ctx: { signal: ac.signal },
        }),
      );
    } catch (e) {
      erro = e;
    }
    expect(isControlSignal(erro)).toBe(true);
  });
});

// ===========================================================================
// 9. Banco P2 com efeito de grupo (critérios de aceite 1 e 2)
// ===========================================================================

const SESSIONS = FAILURES_BANK_DEFAULT.sessions;
const H0_SESSIONS = FAILURES_BANK_DEFAULT.h0Sessions;

interface BaselineDoc {
  versao: number;
  celulas: unknown[];
  reduzido: unknown[];
  exemplos?: unknown;
  falhas?: unknown;
}

describe('P2 — banco do otimizador com efeito de grupo (números gravados)', () => {
  let bench: Awaited<ReturnType<typeof runFailuresBench>>;
  let baseline: BaselineDoc;
  let ms = 0;

  beforeAll(async () => {
    const t0 = performance.now();
    bench = await runFailuresBench({ sessions: SESSIONS, h0Sessions: H0_SESSIONS });
    ms = performance.now() - t0;
    // Geração da seção aditiva do fixture (opt-in; nunca roda no teste normal).
    // Preserva TODAS as chaves existentes (inclusive `exemplos`, da P1).
    if (process.env.PB_P2_WRITE_BASELINE === '1') {
      const atual = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Record<string, unknown>;
      atual.falhas = bench;
      writeFileSync(BASELINE_PATH, `${JSON.stringify(atual, null, 2)}\n`);
    }
    baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as BaselineDoc;
  }, 180_000);

  it('roda a grade em tempo razoável e é determinístico (mesma seed ⇒ mesmo JSON)', () => {
    expect(bench.sessoesPorBraco).toBe(SESSIONS);
    expect(bench.bracos.falhas.sessoes).toBe(SESSIONS);
    expect(bench.bracos.tecnicas.sessoes).toBe(SESSIONS);
    expect(bench.bracos.h0.sessoes).toBe(H0_SESSIONS);
    expect(ms, `banco P2 levou ${(ms / 1000).toFixed(1)}s`).toBeLessThan(120_000);
    expect(serializeFailuresBench(bench)).not.toContain('startedAt');
    expect(serializeFailuresBench(bench)).not.toContain('finishedAt');
  });

  it('critério 1 — no banco com efeito de grupo, `failures` descobre mais que técnicas sozinhas', () => {
    const falhas = bench.bracos.falhas;
    const tecnicas = bench.bracos.tecnicas;
    expect(falhas.descoberta).toBeGreaterThan(tecnicas.descoberta);
    expect(falhas.descoberta).toBeGreaterThanOrEqual(0.5);
    expect(tecnicas.descoberta).toBe(0);
    expect(falhas.campeaoFinalCerto).toBeGreaterThan(0);
    expect(falhas.promocaoFalsa).toBe(0);
    expect(tecnicas.promocaoFalsa).toBe(0);
    // A fonte `failures` é quem propõe (proponente), não o rewriter de técnicas.
    expect(falhas.chamadasProponente).toBeGreaterThan(0);
    expect(falhas.chamadasReescritor).toBe(0);
    expect(tecnicas.chamadasReescritor).toBeGreaterThan(0);
    expect(tecnicas.chamadasProponente).toBe(0);
  });

  it('critério 2 — mediana de `behaviorDelta` dos candidatos amplos > a das técnicas', () => {
    const amplo = bench.bracos.falhas.behaviorDelta.amplo;
    const cirurgico = bench.bracos.falhas.behaviorDelta.cirurgico;
    const tecnicas = bench.bracos.tecnicas.behaviorDelta.tecnicas;
    expect(amplo.n).toBeGreaterThan(0);
    expect(tecnicas.n).toBeGreaterThan(0);
    expect(amplo.mediana).not.toBeNull();
    expect(tecnicas.mediana).not.toBeNull();
    expect(amplo.mediana!).toBeGreaterThan(tecnicas.mediana!);
    expect(amplo.mediana!).toBeGreaterThan(0);
    // Técnicas neste banco não mudam p (marcas de grupo são o efeito plantado):
    // mediana 0 — o amplo muda o comportamento de verdade ao aplicar o par.
    expect(tecnicas.mediana).toBe(0);
    // O cirúrgico do grupo-alvo se comporta como o amplo; o do grupo-isca, não.
    expect(cirurgico.n).toBeGreaterThan(0);
    expect(cirurgico.mediana!).toBeGreaterThan(0);
    expect(amplo.mediana).toBeLessThanOrEqual(amplo.media! + 1e-9);
  });

  it('H0 (efeito 0) segue em 5% ou menos de promoção falsa e behaviorDelta 0', () => {
    const h0 = bench.bracos.h0;
    expect(h0.promocaoFalsa).toBeLessThanOrEqual(0.05);
    expect(h0.promocaoCerta).toBe(0);
    expect(h0.behaviorDelta.amplo.mediana).toBe(0);
    expect(h0.behaviorDelta.cirurgico.mediana).toBe(0);
    expect(h0.leitura).toContain('dentro de 5%');
  });

  it('números gravados: a seção `falhas` do baseline da V1 reproduz o resultado', () => {
    expect(baseline.falhas, 'seção `falhas` ausente no baseline (rode PB_P2_WRITE_BASELINE=1)').toBeDefined();
    expect(bench).toEqual(baseline.falhas);
    expect(baseline.falhas).toMatchObject({
      versao: 1,
      seed: FAILURES_BANK_DEFAULT.seed,
      n: FAILURES_BANK_DEFAULT.n,
      effectPp: FAILURES_BANK_DEFAULT.effectPp,
      sessoesPorBraco: SESSIONS,
      sessoesH0: H0_SESSIONS,
    });
    // A linha de base registra explicitamente a leitura dos três critérios.
    const leitura = (baseline.falhas as { leitura: string }).leitura;
    expect(leitura).toContain('OK');
    expect(leitura).not.toContain('FALHA');
    // O baseline da V1 (celulas/reduzido) segue intacto ao lado da seção nova.
    expect(Array.isArray(baseline.celulas)).toBe(true);
    expect(Array.isArray(baseline.reduzido)).toBe(true);
    expect(baseline.celulas.length).toBe(8);
    expect(baseline.reduzido.length).toBe(8);
  });

  it('`behaviorDelta` por candidato via costura de record (`attachBehaviorDeltas`)', async () => {
    const session = await runFailuresBankSession({ arm: 'falhas', sessionIndex: 0 });
    const run1 = session.runsWithDelta[1];
    const amplo = run1.contestants.find((c) => c.id === 'f-amplo');
    const s1 = run1.contestants.find((c) => c.id === 'f-s1');
    const s2 = run1.contestants.find((c) => c.id === 'f-s2');
    const carry = run1.contestants.find((c) => c.id === 'carry');
    // O amplo e o cirúrgico do grupo-alvo mudam o comportamento contra a régua;
    // o cirúrgico do grupo-isca (sem efeito) fica idêntico; a régua é 0.
    expect(amplo?.candidateMeta?.behaviorDelta).toBeGreaterThan(0);
    expect(s1?.candidateMeta?.behaviorDelta).toBeGreaterThan(0);
    expect(s2?.candidateMeta?.behaviorDelta).toBe(0);
    expect(carry?.candidateMeta?.behaviorDelta).toBe(0);
    // A amostra agregada bate com o que o banco mede (amostra única da sessão 0).
    const sample = sampleFromFailuresSession(session);
    expect(sample.deltas.amplo).toEqual([0, amplo?.candidateMeta?.behaviorDelta]);
    expect(sample.deltas.cirurgico).toEqual([s1?.candidateMeta?.behaviorDelta, s2?.candidateMeta?.behaviorDelta]);
    expect(sample.promocaoCerta).toBe(true);
    const arm = aggregateFailuresArm('falhas', [sample]);
    expect(arm.descoberta).toBe(1);
    expect(arm.behaviorDelta.amplo.mediana).toBe((amplo?.candidateMeta?.behaviorDelta as number) / 2);
  }, 60_000);
});

// ===========================================================================
// 10. Fundação: parte do banco é pura e a fonte funciona com `techniques` na lista
// ===========================================================================

describe('P2 — integração com `techniques` (sources: [techniques, failures])', () => {
  it('combina controle/reescritor de técnicas com 2 cirúrgicos + 1 amplo (sem id duplicado)', async () => {
    // Sessão real do banco com as duas fontes: techniques fica com as vagas
    // 1..3 e o controle; failures com 3 vagas (2 cirúrgicos + 1 amplo).
    const { runGoldenRaw } = await import('./support/trainerGolden.js');
    const cfg = failuresBankConfig({ source: 'failures' });
    (cfg as unknown as { candidates: { sources: string[] } }).candidates = { sources: ['techniques', 'failures'] };
    const llm = createFailuresBankLlm({
      seed: `${FAILURES_BANK_DEFAULT.seed}|combinado|0000`,
      effectPp: FAILURES_BANK_DEFAULT.effectPp,
    });
    const raw = await runGoldenRaw('node', {
      config: cfg,
      llm,
      fixedSessionId: '00000000-0000-4000-8000-000000090000',
    });
    expect(raw.record.status, raw.record.error).toBe('finished');
    // run 0: original + variantes de técnicas + amplo (failures ainda sem falhas).
    // run 1: carry + variantes de técnicas + 2 cirúrgicos + amplo.
    const runs = raw.runs.filter(
      (r) => raw.record.runIds.includes(r.id) && !r.contestants.some((c) => c.id.startsWith('holdout-')),
    );
    expect(runs).toHaveLength(2);
    const ids0 = runs[0].contestants.map((c) => c.id);
    expect(ids0).toContain('original');
    expect(ids0).toContain('f-amplo');
    expect(new Set(ids0).size).toBe(ids0.length); // sem id duplicado
    const ids1 = runs[1].contestants.map((c) => c.id);
    expect(ids1).toContain('carry');
    expect(ids1).toContain('f-s1');
    expect(ids1).toContain('f-s2');
    expect(ids1).toContain('f-amplo');
    expect(new Set(ids1).size).toBe(ids1.length);
    // O controle é da `techniques` (sem candidateSource); os de falhas têm origem.
    const carry = runs[1].contestants.find((c) => c.id === 'carry');
    expect(carry?.candidateSource).toBeUndefined();
    const falhas1 = runs[1].contestants.filter((c) => c.candidateSource === 'failures');
    expect(falhas1.map((c) => c.candidateMeta?.strategy)).toEqual(['cirurgico', 'cirurgico', 'amplo']);
    // A fonte failures descobriu o efeito de grupo também combinada.
    const marcas = raw.record.bestPromptByIteration.some(
      (b) => b.gate?.decision === 'promoted' && b.systemPrompt.includes(FAILURES_BANK_TARGET_MARKER),
    );
    expect(marcas).toBe(true);
    expect(llm.proponentCalls()).toBeGreaterThan(0);
    expect(llm.rewriterCalls()).toBeGreaterThan(0);
  }, 60_000);
});
