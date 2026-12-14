// D6 — SPA: estado de retomada no IndexedDB + botão "Retomar" na tela da sessão.
//
// O espelho web do trainer retoma uma sessão interrompida (run filha volta do
// journal do IndexedDB, estado `session-resume@1` persiste no record) e a
// TrainingView só oferece "Retomar" quando `sessionResumeRefusal` permite.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { startTraining, resumeTraining } from '../web/src/engine/trainer.js';
import { subscribeRun, subscribeSession } from '../web/src/engine/events.js';
import { loadSession, loadRun } from '../web/src/engine/storage.js';
import { isHeldHere } from '../web/src/engine/runLocks.js';
import { setIdbFactory } from '../web/src/idb.js';
import { resetStorageHealth } from '../web/src/storageHealth.js';
import { FakeIdb } from './fakeIndexedDb.js';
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
import type { SessionRecord, TrainingConfig } from '../src/types.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const KEY = 'sk-or-v1-fake-key-0000000000000000';
const SID = 'd6d6d6d6-aaaa-4bbb-8ccc-dddddddddddd';

function cfg(over: Partial<TrainingConfig> = {}): TrainingConfig {
  return {
    mode: 'training',
    theme: 'd6 spa retomável',
    stages: 35,
    customStages: plantedScenarios(35),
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

const llm = (seed = 'd6-web') =>
  createPlantedLlm({ techniques: plantedTechniqueMap(30, 'cot'), rewriterMode: 'map', seed });

let prevGw: OpenRouterGateway | undefined;
let prevDir = '';
let silencio: Array<{ mockRestore(): void }> = [];

beforeEach(() => {
  prevDir = getDataDir();
  silencio = [
    vi.spyOn(console, 'log').mockImplementation(() => undefined),
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});
afterEach(() => {
  if (prevGw) setDefaultGateway(prevGw);
  prevGw = undefined;
  setDataDir(prevDir);
  setIdbFactory(undefined);
  silencio.forEach((s) => s.mockRestore());
});

function novaSessaoWeb(c: TrainingConfig, fake: PlantedLlm, opts: { signal?: AbortSignal; bloquearApos?: number } = {}) {
  const baseFetch = fake.fake.fetch;
  let bloquear = false;
  let permitidas = 0;
  const fetchAbortavel = (url: Parameters<typeof baseFetch>[0], init?: Parameters<typeof baseFetch>[1]) => {
    const sig = (init as { signal?: AbortSignal } | undefined)?.signal;
    const ehChat = String(url).includes('/chat/completions');
    if (!sig || !ehChat || !bloquear) return baseFetch(url, init);
    if (permitidas < (opts.bloquearApos ?? Number.POSITIVE_INFINITY)) {
      permitidas += 1;
      return baseFetch(url, init);
    }
    return new Promise<Awaited<ReturnType<typeof baseFetch>>>((_, reject) => {
      const onAbort = (): void =>
        reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
      if (sig.aborted) onAbort();
      else sig.addEventListener('abort', onAbort, { once: true });
      setTimeout(() => reject(new Error('teste D6 web: bloqueado sem abort')), 10_000).unref?.();
    });
  };
  const gateway = createGateway({ fetch: fetchAbortavel as never, sleep: noSleep });
  setIdbFactory(new FakeIdb().factory);
  resetStorageHealth();
  return {
    gateway,
    ativarBloqueio: () => {
      bloquear = true;
      permitidas = 0;
    },
  };
}

async function esperarLockLivre(id: string, ms = 5_000): Promise<void> {
  const t0 = Date.now();
  while (isHeldHere('session', id)) {
    if (Date.now() - t0 > ms) throw new Error('lock da sessão não foi solto a tempo');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function esperarFim(sessionId: string, ms = 30_000): Promise<SessionRecord> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('sessão web não terminou')), ms);
    const unsub = subscribeSession(sessionId, (e) => {
      if (e.type === 'session.finished' || e.type === 'session.error') {
        clearTimeout(t);
        unsub();
        resolve(e.type === 'session.finished' ? e.record : (e as { record?: SessionRecord }).record ?? ({} as SessionRecord));
      }
    });
  });
}

describe('D6 SPA — estado no IndexedDB e retomada no trainer web', () => {
  it('sessão interrompida no meio da iteração 2 é retomada e chega ao mesmo resultado da íntegra', async () => {
    // Referência: sessão web íntegra com id fixo.
    const fullLlm = llm('d6-web');
    novaSessaoWeb(cfg(), fullLlm);
    prevGw = setDefaultGateway(createGateway({ fetch: fullLlm.fake.fetch, sleep: noSleep }));
    const fimFull = esperarFim(SID);
    const iniciada = await withFixedFirstUuid(SID, () => startTraining(cfg(), KEY));
    expect(iniciada.sessionId).toBe(SID);
    const full = await fimFull;
    expect(full.status, full.error).toBe('finished');
    expect(full.holdout).toBeDefined();
    await esperarLockLivre(SID);

    // Sessão interrompida no meio da iteração 2 (0-based 1).
    const partLlm = llm('d6-web');
    const ctl = novaSessaoWeb(cfg(), partLlm, { bloquearApos: 30 });
    // O gateway abortável (com bloqueio) também é o default: o child run o vê.
    setDefaultGateway(ctl.gateway);
    const ac = new AbortController();
    const offs: (() => void)[] = [];
    let abortado = false;
    offs.push(
      subscribeSession(SID, (e) => {
        if (e.type !== 'iteration.started') return;
        if (e.iteration === 1) ctl.ativarBloqueio();
        let n = 0;
        offs.push(
          subscribeRun(e.runId, (re) => {
            if (e.iteration === 1 && re.type === 'stage.judged') {
              n += 1;
              if (n === 5 && !abortado) {
                abortado = true;
                ac.abort('teste D6 web');
              }
            }
          }),
        );
      }),
    );
    // A sessão já nasce "running"; o startTraining espera a gravação inicial e
    // devolve; o sinal externo aborta a raiz no meio da iteração 1.
    const fimParte = esperarFim(SID);
    await withFixedFirstUuid(SID, () => startTraining(cfg(), KEY, { signal: ac.signal }));
    const parte = await fimParte;
    for (const o of offs) o();
    expect(parte.status).toBe('aborted');
    await esperarLockLivre(SID);

    // O estado de retomada foi para o IndexedDB.
    const gravada = await loadSession(SID);
    expect(gravada?.resumeState?.format).toBe('session-resume@1');
    expect(gravada?.resumeState?.current?.iteration).toBe(1);
    const runIdIt2 = gravada!.resumeState!.current!.runId;
    expect((await loadRun(runIdIt2))?.status).toBe('aborted');

    // Retomada na mesma aba: run filha volta do journal do IndexedDB.
    // O abort-aware wrapper segura as chamadas além do limite até o abort.
    // O MESMO fake da parte (como no Node): a sequência de chamadas
    // parte+retomada é a da sessão íntegra, então o conteúdo determinístico
    // das respostas (competidor/juiz) bate com a referência.
    const baseFetchR = partLlm.fake.fetch;
    // Sem bloqueio nesta etapa: a run retomada precisa terminar normalmente.
    setDefaultGateway(createGateway({ fetch: baseFetchR, sleep: noSleep }));
    const fimRetomada = esperarFim(SID, 30_000);
    await resumeTraining(gravada!, KEY, { budgetUsd: 5 });
    const retomada = await fimRetomada;
    expect(retomada.status, retomada.error).toBe('finished');
    expect(retomada.id).toBe(SID);
    expect(retomada.resume?.attempt).toBe(2);
    expect(retomada.resume?.previousStatus).toBe('aborted');
    expect(retomada.bestPromptByIteration).toHaveLength(3);
    expect(retomada.holdout).toBeDefined();

    // Mesmo resultado da íntegra (campeão/placar/holdout).
    const resumo = (r: SessionRecord) => ({
      status: r.status,
      best: r.bestPromptByIteration.map((it) => ({ iteration: it.iteration, winner: it.winnerContestantId, systemPrompt: it.systemPrompt })),
      holdout: r.holdout
        ? { n: r.holdout.n, controlScore: r.holdout.controlScore, championScore: r.holdout.championScore, gain: r.holdout.gain, regressed: r.holdout.regressed }
        : null,
    });
    expect(resumo(retomada)).toEqual(resumo(full));
    const filha = await loadRun(runIdIt2);
    expect(filha?.resume?.attempt).toBe(2);
    expect(filha?.resume?.replayedCalls ?? 0).toBeGreaterThan(0);

    // Persistiu no IndexedDB o estado final (retomada concluída).
    const finalIdb = await loadSession(SID);
    expect(finalIdb?.status).toBe('finished');
    expect(finalIdb?.resumeState?.format).toBe('session-resume@1');
    expect(finalIdb?.resumeState?.holdout?.done).toBe(true);
  }, 90_000);
});

describe('D6 SPA — TrainingView recebe o estado e oferece "Retomar"', () => {
  it('a tela usa a regra única de recusa, o botão Retomar e chama resumeSession', () => {
    const view = readFileSync(join(ROOT, 'web/src/pages/TrainingView.tsx'), 'utf8');
    expect(view).toContain('sessionResumeRefusal');
    expect(view).toContain("data-testid=\"session-resume\"");
    expect(view).toContain('Retomar');
    expect(view).toContain('resumeSession(session.id');
    expect(view).toContain('Teto da retomada');
    const api = readFileSync(join(ROOT, 'web/src/api.ts'), 'utf8');
    expect(api).toContain('export async function resumeSession');
    expect(api).toContain('sessionResumeRefusal');
    expect(api).toContain('sessionResumeBudgetUsd');
    // O fake do harness de browser exporta o botão (senão a tela quebraria no e2e).
    const fake = readFileSync(join(ROOT, 'test/support/trainingViewFakeApi.ts'), 'utf8');
    expect(fake).toContain('export function resumeSession');
    expect(fake).toContain('resumeCalls');
  });
});
