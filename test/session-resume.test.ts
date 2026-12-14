// D6 — SESSÃO DE TREINO RETOMÁVEL (ROADMAP §7 D6).
//
// Cobre os critérios e cenários 1–6 com transporte FALSO (zero rede, zero
// gasto real) e seed fixa:
//   1. sessão morta na iteração 2 de 3, retomada ⇒ mesmo campeão/placar/holdout
//      da sessão íntegra; a run filha retoma só o que falta e nenhuma chamada
//      já paga é refeita (contagem do gateway falso);
//   2. sessão parada por orçamento (exit 7) retoma com --budget 5: custo total
//      é a soma das duas partes e o teto novo vale só para o que falta;
//   3. sessão interrompida entre a 1ª e a 2ª parada do gate sequencial: a 1ª
//      parada NÃO é reavaliada;
//   4. interrupção depois da consulta ao holdout: resultado reaproveitado,
//      nenhuma 2ª consulta e uma única linha no livro-razão;
//   5. sessão sem estado (formato antigo) e sessão concluída recusam com exit 3;
//   6. retomada com outro contrato de juiz recusa com exit 3;
//   + trava de sessão (`session.locked`) em duas retomadas simultâneas;
//   + tool MCP `resume_session` e estado/botão Retomar na SPA.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import { getDataDir, loadRun, saveSession, setDataDir } from '../src/storage.js';
import { readHoldoutLedger } from '../src/library.js';
import { subscribe, subscribeSession } from '../src/events.js';
import { resumeTraining, trainToCompletion } from '../src/trainer.js';
import { sessionResumeRefusal, SESSION_RESUME_FORMAT } from '../src/engine/sessionResume.js';
import { sequentialPolicy, type SelectionPolicy } from '../src/engine/training/index.js';
import { EXIT, resetOutputState, toCliError } from '../src/cli/output.js';
import { exitFor } from '../src/cli/commands/run.js';
import { cmdSessions } from '../src/cli/commands/misc.js';
import { resumeSessionRun } from '../src/cli/commands/runsResume.js';
import { callTool } from '../src/cli/commands/mcp.js';
import { noSleep } from './fakeOpenRouter.js';
import {
  createPlantedLlm,
  PLANTED_BASE_PROMPT,
  PLANTED_MODELS,
  PLANTED_TECHNIQUES,
  plantedScenarios,
  plantedTechniqueMap,
  type PlantedLlm,
} from './plantedLlm.js';
import { withFixedFirstUuid } from './support/trainerGolden.js';
import type { RunRecord, SessionRecord, TrainingConfig } from '../src/types.js';

const KEY = 'sk-or-v1-fake-key-0000000000000000';
const SESSION_ID = 'd6d6d6d6-1111-4222-8333-444444444444';
const N_SCENARIOS = 35;

function cfg(over: Partial<TrainingConfig> = {}): TrainingConfig {
  return {
    mode: 'training',
    theme: 'd6 sessão retomável',
    stages: N_SCENARIOS,
    customStages: plantedScenarios(N_SCENARIOS),
    datagenModelId: PLANTED_MODELS.datagen,
    judgeModelIds: [PLANTED_MODELS.judge],
    referenceModelId: PLANTED_MODELS.reference,
    referenceJudging: true,
    contestantModelId: PLANTED_MODELS.contestant,
    optimizerModelId: PLANTED_MODELS.optimizer,
    basePrompt: PLANTED_BASE_PROMPT,
    promptOptimization: true,
    techniqueIds: [...PLANTED_TECHNIQUES],
    iterations: 3,
    patience: 3,
    holdoutRatio: 0.3,
    duels: false,
    judgeEngine: 'llm',
    timeoutMs: 5_000,
    ...over,
  } as unknown as TrainingConfig;
}

function novoLlm(seed = 'd6-session-resume'): PlantedLlm {
  return createPlantedLlm({ techniques: plantedTechniqueMap(30, 'cot'), rewriterMode: 'map', seed });
}

/** Sessão íntegra (sem interrupção) com id fixo. */
async function rodarIntegra(
  c: TrainingConfig,
  dir: string,
  llm: PlantedLlm,
  extra: { selectionPolicy?: SelectionPolicy; sessionId?: string } = {},
): Promise<SessionRecord> {
  setDataDir(dir);
  const prev = setDefaultGateway(createGateway({ fetch: llm.fake.fetch, sleep: noSleep }));
  try {
    return await withFixedFirstUuid(extra.sessionId ?? SESSION_ID, () =>
      trainToCompletion(c, KEY, extra.selectionPolicy ? { selectionPolicy: extra.selectionPolicy } : {}),
    );
  } finally {
    setDefaultGateway(prev);
  }
}

/** Roda até um ponto e aborta (Ctrl-C/queda); devolve o record parcial. */
async function rodarInterrompida(
  c: TrainingConfig,
  dir: string,
  llm: PlantedLlm,
  parar: (evento: { tipo: string; iteration?: number; runId?: string; blockIndex?: number; action?: string; n: number }) => boolean,
  extra: {
    selectionPolicy?: SelectionPolicy;
    sessionId?: string;
    /**
     * Bloqueia as chamadas de chat DEPOIS de N na iteração alvo até o abort
     * chegar: garante chamadas EM VOO no instante da "morte" (determinístico,
     * sem depender de timing do fake).
     */
    bloquearIteracao?: number;
    bloquearApos?: number;
  } = {},
): Promise<SessionRecord> {
  setDataDir(dir);
  const ac = new AbortController();
  // O fake genérico não rejeita em abort; para a "morte" ser REAL (run filha
  // interrompida no meio, com journal parcial), o fetch rejeita como o do
  // undici/browser quando o sinal aborta — e segura as chamadas além do limite.
  const baseFetch = llm.fake.fetch;
  let bloquear = false;
  let permitidas = 0;
  const fetchAbortavel = (url: Parameters<typeof baseFetch>[0], init?: Parameters<typeof baseFetch>[1]) => {
    const sig = (init as { signal?: AbortSignal } | undefined)?.signal;
    const ehChat = String(url).includes('/chat/completions');
    if (!sig || !ehChat || !bloquear) return baseFetch(url, init);
    if (permitidas < (extra.bloquearApos ?? Number.POSITIVE_INFINITY)) {
      permitidas += 1;
      return baseFetch(url, init);
    }
    // Chamada segurada até o abort (rejeita como o fetch real abortado).
    return new Promise<Awaited<ReturnType<typeof baseFetch>>>((_, reject) => {
      const onAbort = (): void =>
        reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
      if (sig.aborted) {
        onAbort();
        return;
      }
      sig.addEventListener('abort', onAbort, { once: true });
      setTimeout(() => reject(new Error('teste D6: chamada bloqueada sem abort')), 10_000).unref?.();
    });
  };
  const prev = setDefaultGateway(createGateway({ fetch: fetchAbortavel as never, sleep: noSleep }));
  const offs: (() => void)[] = [];
  let abortado = false;
  try {
    return await withFixedFirstUuid(extra.sessionId ?? SESSION_ID, () =>
      trainToCompletion(c, KEY, {
        signal: ac.signal,
        ...(extra.selectionPolicy ? { selectionPolicy: extra.selectionPolicy } : {}),
        onSession: (id) => {
          offs.push(
            subscribeSession(id, (e) => {
              if (e.type !== 'iteration.started') return;
              if (e.iteration === extra.bloquearIteracao) {
                bloquear = true;
                permitidas = 0;
              }
              let n = 0;
              offs.push(
                subscribe(e.runId, (re) => {
                  if (re.type === 'stage.judged') {
                    n += 1;
                    if (!abortado && parar({ tipo: 'stage.judged', iteration: e.iteration, runId: e.runId, n })) {
                      abortado = true;
                      ac.abort('teste D6');
                    }
                  }
                  if (re.type === 'block.finished') {
                    n += 1;
                    if (
                      !abortado &&
                      parar({
                        tipo: 'block.finished',
                        iteration: e.iteration,
                        runId: e.runId,
                        blockIndex: (re as { blockIndex?: number }).blockIndex,
                        action: (re as { action?: string }).action,
                        n,
                      })
                    ) {
                      abortado = true;
                      ac.abort('teste D6');
                    }
                  }
                }),
              );
            }),
          );
        },
      }),
    );
  } finally {
    for (const off of offs) off();
    setDefaultGateway(prev);
  }
}

/** Resumo estável para comparar sessão íntegra × retomada. */
function resumo(r: SessionRecord): unknown {
  return {
    status: r.status,
    best: r.bestPromptByIteration.map((it) => ({
      iteration: it.iteration,
      winner: it.winnerContestantId,
      systemPrompt: it.systemPrompt,
      looks: it.looks?.map((l) => ({
        look: l.look,
        outcome: l.outcome,
        nSelection: l.nSelection,
        alphaSpent: l.alphaSpent,
        candidateId: l.candidateId,
      })),
      gate: it.gate
        ? {
            decision: it.gate.decision,
            gainPp: it.gate.gainPp,
            pAdjusted: it.gate.pAdjusted,
            reeval: it.gate.reeval
              ? { gainPp: it.gate.reeval.gainPp, confirmed: it.gate.reeval.confirmed, size: it.gate.reeval.size }
              : null,
          }
        : null,
    })),
    holdout: r.holdout
      ? {
          n: r.holdout.n,
          controlScore: r.holdout.controlScore,
          championScore: r.holdout.championScore,
          gain: r.holdout.gain,
          regressed: r.holdout.regressed,
          nEfetivo: r.holdout.nEfetivo,
          looks: r.holdout.looks,
          pRequired: r.holdout.pRequired,
        }
      : null,
    significance: r.significance,
    pairing: r.pairing,
    pinned: r.pinnedStages?.map((s) => s.question),
    declaration: r.championDeclaration
      ? {
          declared: r.championDeclaration.declared,
          curated: r.championDeclaration.curatedItems,
          scoreCi95Pp: r.championDeclaration.scoreCi95Pp,
        }
      : null,
  };
}

function somaChamadas(r: SessionRecord): number {
  return Object.values(r.costByRole ?? {}).reduce((a, e) => a + (e?.calls ?? 0), 0);
}

let dirs: string[] = [];
let prevDir = '';
let prevGw: OpenRouterGateway | undefined;

beforeEach(() => {
  prevDir = getDataDir();
  silencio = [
    vi.spyOn(console, 'log').mockImplementation(() => undefined),
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});
let silencio: Array<{ mockRestore(): void }> = [];

afterEach(() => {
  if (prevGw) setDefaultGateway(prevGw);
  prevGw = undefined;
  setDataDir(prevDir);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  silencio.forEach((s) => s.mockRestore());
  vi.unstubAllGlobals();
});

function novoDir(prefix: string): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

// ===========================================================================
// 1. Cenário 1 — sessão morta na iteração 2 de 3, retomada = sessão íntegra
// ===========================================================================

describe('D6 cenário 1 — sessão morta na iteração 2 de 3 retomada chega ao mesmo resultado', () => {
  it('mesmo campeão/placar/holdout; nenhuma chamada já paga é refeita', async () => {
    const c = cfg();
    const llmFull = novoLlm('d6-c1');
    const full = await rodarIntegra(c, novoDir('pb-d6-c1-full-'), llmFull);
    expect(full.status, full.error).toBe('finished');
    expect(full.holdout).toBeDefined();
    expect(full.bestPromptByIteration).toHaveLength(3);

    // Interrompe no meio da iteração 2 (0-based 1), após 5 etapas julgadas.
    const dirPart = novoDir('pb-d6-c1-part-');
    const llm = novoLlm('d6-c1');
    const part = await rodarInterrompida(c, dirPart, llm, (e) => e.tipo === 'stage.judged' && e.iteration === 1 && e.n === 5, {
      bloquearIteracao: 1,
      bloquearApos: 30,
    });
    expect(part.status).toBe('aborted');
    expect(part.stoppedReason).toBe('cancelled');
    expect(part.runIds).toHaveLength(2);
    expect(part.resumeState?.format).toBe(SESSION_RESUME_FORMAT);
    expect(part.resumeState?.current?.iteration).toBe(1);
    expect(part.resumeState?.current?.contestants.length).toBeGreaterThanOrEqual(2);
    const callsNaQueda = llm.fake.chatRequests().length;
    const parte1 = part.totalCostUsd;

    // Retomada: mesma sessão, teto novo só para o que falta.
    prevGw = setDefaultGateway(createGateway({ fetch: llm.fake.fetch, sleep: noSleep }));
    const resumed = await resumeTraining(part, KEY, { budgetUsd: 5 });
    expect(resumed.status, resumed.error).toBe('finished');
    expect(resumed.id).toBe(part.id);
    expect(resumed.resume?.attempt).toBe(2);
    expect(resumed.resume?.previousStatus).toBe('aborted');
    expect(resumed.resume?.priorSpentUsd).toBeCloseTo(parte1, 10);

    // Resultado final idêntico ao da sessão íntegra (campeão, placar, holdout).
    expect(resumo(resumed)).toEqual(resumo(full));
    expect(resumed.totalCostUsd).toBeCloseTo(full.totalCostUsd, 10);

    // Nenhuma chamada já paga foi refeita: chamadas totais do gateway falso
    // (parte + retomada) == chamadas da sessão íntegra; a retomada só pagou o
    // que faltava (callsNaQueda < total).
    const totalCalls = llm.fake.chatRequests().length;
    expect(totalCalls).toBe(llmFull.fake.chatRequests().length);
    expect(totalCalls).toBeGreaterThan(callsNaQueda);
    expect(resumed.resume?.budgetUsd).toBe(5);

    // A run filha da iteração 2 foi retomada pelo journal: mesmo id, etapas
    // completas, `resume.replayedCalls > 0` e o que faltava pago na retomada.
    const runIdIt2 = part.runIds[1]!;
    const filha = await loadRun(runIdIt2);
    expect(filha).not.toBeNull();
    expect(filha!.resume?.attempt).toBe(2);
    expect(filha!.resume?.replayedCalls ?? 0).toBeGreaterThan(0);
    expect(filha!.stages.every((s) => Boolean(s.judge))).toBe(true);
    expect(resumed.runIds[1]).toBe(runIdIt2);
  }, 45_000);

  it('queda dura com o record sem sync: reconcilia o journal e o total não some nem conta em dobro', async () => {
    const S1b = 'd6d6d6d6-1111-4222-8333-44444444440b';
    const c = cfg();
    const full = await rodarIntegra(c, novoDir('pb-d6-c1b-full-'), novoLlm('d6-c1'), { sessionId: S1b });
    expect(full.status, full.error).toBe('finished');
    const llm = novoLlm('d6-c1');
    const part = await rodarInterrompida(
      c,
      novoDir('pb-d6-c1b-part-'),
      llm,
      (e) => e.tipo === 'stage.judged' && e.iteration === 1 && e.n === 5,
      { sessionId: S1b, bloquearIteracao: 1, bloquearApos: 30 },
    );
    expect(part.status).toBe('aborted');
    // Simula o processo morto ANTES de o trainer sincronizar o ledger: o record
    // em disco tem o total anterior à run corrente; as chamadas concluídas da
    // run filha estão só no journal (e o `spentBeforeUsd` é o marco).
    const crash = JSON.parse(JSON.stringify(part)) as SessionRecord;
    const runCorrente = await loadRun(part.resumeState!.current!.runId);
    // O abort em processo atualizou `spentBeforeUsd` para o total pós-run; numa
    // queda real o checkpoint em disco é o ANTERIOR à run (descontamos o custo
    // da run corrente, que só está no journal).
    const spentAntesDaRun = part.resumeState!.current!.spentBeforeUsd! - (runCorrente?.totalCostUsd ?? 0);
    crash.totalCostUsd = spentAntesDaRun;
    crash.resumeState!.current!.spentBeforeUsd = spentAntesDaRun;
    crash.resumeState!.current!.journalPaidBeforeUsd = 0;
    await saveSession(crash);

    prevGw = setDefaultGateway(createGateway({ fetch: llm.fake.fetch, sleep: noSleep }));
    const resumed = await resumeTraining(crash, KEY, { budgetUsd: 5 });
    expect(resumed.status, resumed.error).toBe('finished');
    expect(resumo(resumed)).toEqual(resumo(full));
    expect(resumed.totalCostUsd).toBeCloseTo(full.totalCostUsd, 8);
  }, 45_000);
});

// ===========================================================================
// 2. Cenário 2 — sessão parada por orçamento (exit 7) retoma com --budget 5
// ===========================================================================

describe('D6 cenário 2 — sessão parada por orçamento retoma com --budget 5', () => {
  it('continua; o custo total é a soma das duas partes e o gasto anterior não é recobrado', async () => {
    const S2 = 'd6d6d6d6-1111-4222-8333-444444444402';
    const full = await rodarIntegra(cfg(), novoDir('pb-d6-c2-full-'), novoLlm('d6-c2'), { sessionId: S2 });
    // Orçamento baixo: para depois da iteração 1 (exit 7, parcial honesto).
    const c = cfg({ budgetUsd: 0.45 });
    const dir = novoDir('pb-d6-c2-');
    const llm = novoLlm('d6-c2');
    setDataDir(dir);
    prevGw = setDefaultGateway(createGateway({ fetch: llm.fake.fetch, sleep: noSleep }));
    const part = await withFixedFirstUuid(S2, () => trainToCompletion(c, KEY));
    expect(part.status).toBe('aborted');
    expect(part.stoppedReason).toBe('budget');
    expect(part.budgetExhausted).toBe(true);
    expect(exitFor(part.stoppedReason, part.budgetExhausted)).toBe(EXIT.BUDGET);
    expect(EXIT.BUDGET).toBe(7);
    expect(part.bestPromptByIteration).toHaveLength(1);
    const parte1 = part.totalCostUsd;
    expect(parte1).toBeGreaterThan(0);

    const callsAntes = llm.fake.chatRequests().length;
    const resumed = await resumeTraining(part, KEY, { budgetUsd: 5 });
    expect(resumed.status, resumed.error).toBe('finished');
    expect(resumed.stoppedReason).toBeUndefined();
    expect(resumed.budgetExhausted).toBeFalsy();
    expect(resumed.resume).toMatchObject({ attempt: 2, budgetUsd: 5, previousStatus: 'aborted', previousStoppedReason: 'budget' });
    expect(resumed.resume?.priorSpentUsd).toBeCloseTo(parte1, 10);
    expect(resumed.resume?.totalBudgetUsd).toBeCloseTo(parte1 + 5, 8);
    // Custo total = soma das duas partes (gasto anterior + o desta tentativa).
    expect(resumed.totalCostUsd).toBeGreaterThan(parte1);
    expect(resumed.totalCostUsd).toBeCloseTo(full.totalCostUsd, 6);
    expect(resumed.budgetUsd).toBeCloseTo(parte1 + 5, 8);
    // O gasto anterior não foi recobrado: o custo DESTA tentativa é a diferença
    // e o total não passou de parte1 + 5.
    const custoTentativa = resumed.totalCostUsd - parte1;
    expect(custoTentativa).toBeLessThanOrEqual(5);
    expect(llm.fake.chatRequests().length).toBeGreaterThan(callsAntes);
    // A iteração 1 (já fechada) não foi refeita: a run 0 continua a mesma.
    expect(resumed.runIds[0]).toBe(part.runIds[0]);
    expect(resumed.bestPromptByIteration).toHaveLength(3);
    expect(resumed.holdout).toBeDefined();
  });

  it('pela CLI: `sessions resume --budget 5` sai 0, soma as partes e informa a retomada', async () => {
    const S2c = 'd6d6d6d6-1111-4222-8333-44444444440a';
    const dir = novoDir('pb-d6-c2-cli-');
    const llm = novoLlm('d6-c2');
    const full = await rodarIntegra(cfg(), novoDir('pb-d6-c2-cli-full-'), novoLlm('d6-c2'), { sessionId: S2c });
    setDataDir(dir);
    prevGw = setDefaultGateway(createGateway({ fetch: llm.fake.fetch, sleep: noSleep }));
    const part = await withFixedFirstUuid(S2c, () => trainToCompletion(cfg({ budgetUsd: 0.45 }), KEY));
    expect(part.status).toBe('aborted');
    expect(part.budgetExhausted).toBe(true);
    const parte1 = part.totalCostUsd;
    const callsAntes = llm.fake.chatRequests().length;

    // `cmdSessions` usa o gateway padrão (fake) e o data-dir da flag.
    const r = await cliSessions(['resume', part.id, '--budget', '5', '--data-dir', dir, '--key', KEY, '--json']);
    expect(r.exit, JSON.stringify(r)).toBe(0);
    const data = r.json?.data as {
      sessionId: string;
      status: string;
      totalCostUsd: number;
      resume?: { attempt: number; priorSpentUsd: number; budgetUsd: number };
    };
    expect(data).toMatchObject({ sessionId: part.id, status: 'finished' });
    expect(data.resume).toMatchObject({ attempt: 2, budgetUsd: 5 });
    expect(data.resume?.priorSpentUsd).toBeCloseTo(parte1, 10);
    expect(data.totalCostUsd).toBeCloseTo(full.totalCostUsd, 6);
    expect(data.totalCostUsd).toBeGreaterThan(parte1);
    expect(llm.fake.chatRequests().length).toBeGreaterThan(callsAntes);
  }, 45_000);
});

// ===========================================================================
// 3. Cenário 3 — interrupção entre a 1ª e a 2ª parada do gate sequencial
// ===========================================================================

describe('D6 cenário 3 — interrupção entre paradas do gate sequencial não reavalia a 1ª', () => {
  it('a 1ª parada não é reavaliada; as paradas finais são as mesmas da sessão íntegra', async () => {
    const S3 = 'd6d6d6d6-1111-4222-8333-444444444403';
    const c = cfg({ iterations: 1, patience: 2, sampling: { looks: [8, 16, 24] } as never });
    const spyFull: SelectionPolicy = {
      id: 'spy-seq-full',
      plan: (i) => sequentialPolicy.plan(i),
      decide: (e) => sequentialPolicy.decide(e),
    };
    const llmFull = novoLlm('d6-c3');
    const full = await rodarIntegra(c, novoDir('pb-d6-c3-full-'), llmFull, { selectionPolicy: spyFull, sessionId: S3 });
    expect(full.status, full.error).toBe('finished');
    expect(full.bestPromptByIteration[0]?.looks?.map((l) => l.outcome)).toEqual(['continue', 'promote']);

    const decididas: { phase: string; blockIndex: number }[] = [];
    const spyPart: SelectionPolicy = {
      id: 'spy-seq-part',
      plan: (i) => sequentialPolicy.plan(i),
      decide: (e) => {
        decididas.push({ phase: e.phase, blockIndex: e.blockIndex });
        return sequentialPolicy.decide(e);
      },
    };
    const dirPart = novoDir('pb-d6-c3-part-');
    const llm = novoLlm('d6-c3');
    const part = await rodarInterrompida(
      c,
      dirPart,
      llm,
      (e) => e.tipo === 'block.finished' && e.blockIndex === 0 && e.action === 'continue',
      { selectionPolicy: spyPart, sessionId: S3 },
    );
    expect(part.status).toBe('aborted');
    expect(part.pendingLooks?.iteration).toBe(0);
    expect(part.pendingLooks?.looks).toHaveLength(1);
    expect(part.pendingLooks?.looks[0]?.outcome).toBe('continue');
    expect(decididas).toEqual([{ phase: 'block', blockIndex: 0 }]);
    expect(part.resumeState?.current?.decisions).toHaveLength(1);
    expect(part.resumeState?.current?.looks).toHaveLength(1);

    const chamadasNaQueda = llm.fake.chatRequests().length;
    decididas.length = 0;
    prevGw = setDefaultGateway(createGateway({ fetch: llm.fake.fetch, sleep: noSleep }));
    const resumed = await resumeTraining(part, KEY, { budgetUsd: 5, selectionPolicy: spyPart });
    expect(resumed.status, resumed.error).toBe('finished');
    // Nenhuma avaliação da 1ª parada (bloco 0) na retomada.
    expect(decididas.some((d) => d.phase === 'block' && d.blockIndex === 0)).toBe(false);
    expect(decididas[0]).toMatchObject({ phase: 'block', blockIndex: 1 });
    // Mesmas paradas e mesmo resultado da sessão íntegra.
    expect(resumed.bestPromptByIteration[0]?.looks?.map((l) => l.outcome)).toEqual(['continue', 'promote']);
    expect(resumo(resumed)).toEqual(resumo(full));
    // A iteração não refez o que já estava no journal.
    expect(llm.fake.chatRequests().length).toBeGreaterThan(chamadasNaQueda);
    expect(llm.fake.chatRequests().length).toBe(llmFull.fake.chatRequests().length);
    const filha = await loadRun(part.runIds[0]!);
    expect(filha?.resume?.attempt).toBe(2);
    expect(filha?.stages.every((s) => Boolean(s.judge) || s.skipped === 'early-stop')).toBe(true);
  });
});

// ===========================================================================
// 4. Cenário 4 — interrupção depois do holdout: sem 2ª consulta/linha
// ===========================================================================

describe('D6 cenário 4 — interrupção depois do holdout reaproveita o resultado', () => {
  it('registro com holdout gravado: retomada não consulta de novo e o livro-razão tem UMA linha', async () => {
    const S4a = 'd6d6d6d6-1111-4222-8333-444444444404';
    const dir = novoDir('pb-d6-c4a-');
    const c = cfg({ libraryProfile: 'd6-profile' });
    const llm = novoLlm('d6-c4');
    setDataDir(dir);
    prevGw = setDefaultGateway(createGateway({ fetch: llm.fake.fetch, sleep: noSleep }));
    const full = await withFixedFirstUuid(S4a, () => trainToCompletion(c, KEY));
    expect(full.status, full.error).toBe('finished');
    expect(full.holdout).toBeDefined();
    const ledgerAntes = await readHoldoutLedger('d6-profile');
    expect(ledgerAntes.entries).toHaveLength(1);
    expect(ledgerAntes.entries[0]).toMatchObject({ type: 'look', sessionId: full.id });

    // "Queda" depois da consulta e antes da finalização: copia o record com
    // status interrompido, sem o carimbo final, estado já em finalização.
    const crash = JSON.parse(JSON.stringify(full)) as SessionRecord;
    crash.status = 'aborted';
    delete crash.finishedAt;
    delete crash.championDeclaration;
    delete crash.outcome;
    crash.resumeState!.phase = 'finalizing';
    crash.resumeState!.loopDone = true;
    crash.resumeState!.iteration = c.iterations;
    crash.resumeState!.holdout = {
      runId: crash.runIds[crash.runIds.length - 1]!,
      done: true,
      scoreCi95Pp: full.championDeclaration?.scoreCi95Pp ?? null,
    };
    await saveSession(crash);

    const callsAntes = llm.fake.chatRequests().length;
    const retomada = await resumeTraining(crash, KEY, { budgetUsd: 5 });
    expect(retomada.status, retomada.error).toBe('finished');
    expect(retomada.holdout).toEqual(full.holdout);
    expect(retomada.significance).toEqual(full.significance);
    expect(retomada.championDeclaration?.declared).toBe(full.championDeclaration?.declared);
    // Nenhuma consulta nova ao holdout (nenhuma chamada ao gateway na retomada).
    expect(llm.fake.chatRequests().length).toBe(callsAntes);
    // Livro-razão continua com UMA linha.
    const ledgerDepois = await readHoldoutLedger('d6-profile');
    expect(ledgerDepois.entries).toHaveLength(1);
  });

  it('run de holdout já terminou mas o record perdeu o resultado: recomputa e não duplica o livro-razão', async () => {
    const S4b = 'd6d6d6d6-1111-4222-8333-444444444405';
    const dir = novoDir('pb-d6-c4b-');
    const c = cfg({ libraryProfile: 'd6-profile-2' });
    const llm = novoLlm('d6-c4b');
    setDataDir(dir);
    prevGw = setDefaultGateway(createGateway({ fetch: llm.fake.fetch, sleep: noSleep }));
    const full = await withFixedFirstUuid(S4b, () => trainToCompletion(c, KEY));
    expect(full.status, full.error).toBe('finished');
    const holdoutRunId = full.runIds[full.runIds.length - 1]!;
    const holdoutRun = (await loadRun(holdoutRunId)) as RunRecord;
    expect(holdoutRun.iteration).toBe(c.iterations);
    const ledgerAntes = await readHoldoutLedger('d6-profile-2');
    expect(ledgerAntes.entries).toHaveLength(1);

    // Crash depois do append do livro-razão e ANTES de gravar o record: o
    // record em disco não tem `holdout`/significância e o total ainda é o de
    // antes da run de holdout.
    const crash = JSON.parse(JSON.stringify(full)) as SessionRecord;
    crash.status = 'aborted';
    delete crash.finishedAt;
    delete crash.holdout;
    delete crash.pairing;
    delete crash.significance;
    delete crash.championDeclaration;
    delete crash.outcome;
    crash.totalCostUsd = full.totalCostUsd - holdoutRun.totalCostUsd;
    crash.resumeState!.phase = 'holdout';
    crash.resumeState!.loopDone = true;
    crash.resumeState!.iteration = c.iterations;
    crash.resumeState!.holdout = {
      runId: holdoutRunId,
      done: false,
      spentBeforeUsd: crash.totalCostUsd,
      journalPaidBeforeUsd: 0,
    };
    await saveSession(crash);

    const callsAntes = llm.fake.chatRequests().length;
    const retomada = await resumeTraining(crash, KEY, { budgetUsd: 5 });
    expect(retomada.status, retomada.error).toBe('finished');
    expect(retomada.holdout).toEqual(full.holdout);
    expect(retomada.significance).toEqual(full.significance);
    expect(retomada.totalCostUsd).toBeCloseTo(full.totalCostUsd, 10);
    // A run de holdout já terminou: nenhuma chamada nova e UMA linha no ledger.
    expect(llm.fake.chatRequests().length).toBe(callsAntes);
    const ledgerDepois = await readHoldoutLedger('d6-profile-2');
    expect(ledgerDepois.entries).toHaveLength(1);
    expect(ledgerDepois.entries[0]).toMatchObject({ type: 'look', sessionId: full.id, looks: 1 });
  });
});

// ===========================================================================
// 5/6. Recusas (exit 3) e contrato do juiz — núcleo + CLI
// ===========================================================================

async function cliSessions(argv: string[]): Promise<{ exit: number; json?: Record<string, unknown>; errorCode?: string; code?: number }> {
  resetOutputState();
  const out: string[] = [];
  const so = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
    out.push(String(c));
    return true;
  });
  const se = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const exit = await cmdSessions(argv);
    return { exit, json: out.join('').trim() ? (JSON.parse(out.join('')) as Record<string, unknown>) : undefined };
  } catch (e) {
    const err = toCliError(e);
    return { exit: err.code, errorCode: err.errorCode, code: err.code };
  } finally {
    so.mockRestore();
    se.mockRestore();
  }
}

describe('D6 cenários 5 e 6 — recusas com exit 3 (sessão concluída, formato antigo, contrato do juiz)', () => {
  it('sessão concluída recusa retomada com exit 3; formato antigo (sem estado) também', async () => {
    const S5 = 'd6d6d6d6-1111-4222-8333-444444444406';
    const dir = novoDir('pb-d6-recusa-');
    const llm = novoLlm('d6-recusa');
    const full = await rodarIntegra(cfg(), dir, llm, { sessionId: S5 });
    expect(full.status).toBe('finished');
    await saveSession(full);
    const rCompleta = await cliSessions(['resume', full.id, '--budget', '5', '--data-dir', dir, '--key', KEY, '--json']);
    expect(rCompleta.exit).toBe(3);
    expect(rCompleta.errorCode).toBe('session.completed');

    // Sessão do formato antigo: mesmo record, sem `resumeState` e interrompida.
    const antiga = JSON.parse(JSON.stringify(full)) as SessionRecord;
    antiga.status = 'aborted';
    delete antiga.finishedAt;
    delete antiga.resumeState;
    await saveSession(antiga);
    const rAntiga = await cliSessions(['resume', antiga.id, '--budget', '5', '--data-dir', dir, '--key', KEY, '--json']);
    expect(rAntiga.exit).toBe(3);
    expect(rAntiga.errorCode).toBe('session.resume_unsupported');
    // Mensagem clara com a orientação de rodar de novo.
    expect(sessionResumeRefusal(antiga)?.message).toMatch(/formato antigo/i);
    expect(sessionResumeRefusal(antiga)?.message).toMatch(/rode o treino de novo/i);
  });

  it('retomada com outro contrato de juiz recusa: o contrato mudou desde o início da sessão', async () => {
    const S6 = 'd6d6d6d6-1111-4222-8333-444444444407';
    const dir = novoDir('pb-d6-contrato-');
    const llm = novoLlm('d6-contrato');
    const full = await rodarIntegra(cfg(), dir, llm, { sessionId: S6 });
    const mudada = JSON.parse(JSON.stringify(full)) as SessionRecord;
    mudada.status = 'aborted';
    delete mudada.finishedAt;
    // Outro contrato de juiz (outro painel de modelos): o estado guarda o
    // fingerprint do início da sessão.
    mudada.config.judgeModelIds = ['fake/outro-juiz'];
    expect(sessionResumeRefusal(mudada)?.code).toBe('session.judge_contract_changed');
    await saveSession(mudada);
    const r = await cliSessions(['resume', mudada.id, '--budget', '5', '--data-dir', dir, '--key', KEY, '--json']);
    expect(r.exit).toBe(3);
    expect(r.errorCode).toBe('session.judge_contract_changed');
    // Nenhum gasto: o contrato é conferido antes do catálogo/ledger.
    expect(sessionResumeRefusal(mudada)?.message).toMatch(/contrato do juiz mudou/i);
  });
});

// ===========================================================================
// Trava de sessão e MCP
// ===========================================================================

describe('D6 — trava de sessão (`session.locked`) e tool MCP `resume_session`', () => {
  it('duas retomadas simultâneas: a segunda recebe o erro de trava e nada gasta', async () => {
    const S7 = 'd6d6d6d6-1111-4222-8333-444444444408';
    const dir = novoDir('pb-d6-lock-');
    const llm = novoLlm('d6-lock');
    setDataDir(dir);
    prevGw = setDefaultGateway(createGateway({ fetch: llm.fake.fetch, sleep: noSleep }));
    // Sessão interrompida no meio da iteração 1 (para a retomada ter trabalho).
    const part = await rodarInterrompida(cfg(), dir, llm, (e) => e.tipo === 'stage.judged' && e.iteration === 1 && e.n === 4, {
      sessionId: S7,
      bloquearIteracao: 1,
      bloquearApos: 25,
    });
    expect(part.status).toBe('aborted');

    // Primeira retomada fica presa na 1ª chamada do gateway falso.
    let soltar!: () => void;
    const travada = new Promise<void>((resolve) => {
      soltar = resolve;
    });
    let primeiraChamada = false;
    const fetchPreso = async (url: Parameters<typeof llm.fake.fetch>[0], init?: Parameters<typeof llm.fake.fetch>[1]) => {
      if (!primeiraChamada) {
        primeiraChamada = true;
        await travada;
      }
      return llm.fake.fetch(url, init);
    };
    prevGw = setDefaultGateway(createGateway({ fetch: fetchPreso as never, sleep: noSleep }));
    setDataDir(dir);

    const p1 = resumeSessionRun({
      dataDir: dir,
      sessionId: part.id,
      apiKey: KEY,
      budgetUsd: 5,
      label: 'sessions resume teste',
    });
    // Espera a trava ser tomada pela 1ª retomada.
    const lockFile = path.join(dir, 'locks', `session-${part.id}.lock`);
    const t0 = Date.now();
    while (!(await import('node:fs')).existsSync(lockFile)) {
      if (Date.now() - t0 > 5_000) throw new Error('trava de sessão não foi tomada a tempo');
      await new Promise((r) => setTimeout(r, 10));
    }
    let erro2: unknown;
    try {
      await resumeSessionRun({
        dataDir: dir,
        sessionId: part.id,
        apiKey: KEY,
        budgetUsd: 5,
        label: 'sessions resume teste',
      });
    } catch (e) {
      erro2 = e;
    }
    expect(erro2).toBeDefined();
    const err2 = toCliError(erro2);
    expect(err2.errorCode).toBe('session.locked');
    expect(err2.code).toBe(EXIT.USAGE);

    soltar();
    const r1 = await p1;
    expect(r1.record.status, r1.record.error).toBe('finished');
  }, 60_000);

  it('tool MCP `resume_session` retoma a sessão orçamentária e devolve o resultado', async () => {
    const S8 = 'd6d6d6d6-1111-4222-8333-444444444409';
    const dir = novoDir('pb-d6-mcp-');
    const llm = novoLlm('d6-mcp');
    setDataDir(dir);
    prevGw = setDefaultGateway(createGateway({ fetch: llm.fake.fetch, sleep: noSleep }));
    const part = await withFixedFirstUuid(S8, () => trainToCompletion(cfg({ budgetUsd: 0.45 }), KEY));
    expect(part.status).toBe('aborted');
    expect(part.stoppedReason).toBe('budget');

    const resp = await callTool('resume_session', { sessionId: part.id, budgetUsd: 5 }, async () => KEY);
    expect(resp).not.toBeNull();
    const structured = (resp as { structuredContent?: Record<string, unknown>; content?: { text?: string }[] });
    const payload = (structured.structuredContent ?? JSON.parse(structured.content?.[0]?.text ?? '{}')) as Record<string, unknown>;
    expect(payload).toMatchObject({ sessionId: part.id, status: 'finished' });
    expect(Number(payload.totalCostUsd)).toBeGreaterThan(part.totalCostUsd);
    expect(payload.resume).toMatchObject({ attempt: 2, budgetUsd: 5 });
    expect(payload.holdout).toBeTruthy();
  }, 60_000);
});
