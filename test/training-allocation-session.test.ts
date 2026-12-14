// P4 — ALOCAÇÃO ADAPTATIVA DE TÉCNICAS: sessões reais (trainer → gate).
//
// Complementa `test/training-allocation.test.ts` (puro) e o banco da V1 com 19
// técnicas (`test/optimizer-bench-p4.test.ts`). Aqui, sessões REAIS com o
// gateway falso plantado (sem rede/LLM real):
//   • cenário 3 — `allocation: 'rotation'` mantém a sequência de técnicas de
//     `main` (default sem o campo): mesmos prompts/gates/linhagem, e o record
//     só ganha `techniqueAllocation` quando o campo novo é configurado;
//   • adaptativo Node × web: mesmo record normalizado; mesma seed ⇒ mesma
//     sequência de sorteios; o sorteio adaptativo difere do rodízio;
//   • record guarda sucessos/fracassos por técnica (e o ruído F3 usado);
//   • `--technique-stats`: arquivo `technique-stats@1` do MESMO modelo+perfil é
//     carregado (contagens entram no Beta) e regravado; arquivo de OUTRO
//     modelo/perfil é ignorado com aviso (e preservado); arquivo inválido é
//     ignorado com aviso e NÃO sobrescrito.

import { beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedFromId } from '../src/engine/duelCore.js';
import { techniquesForIteration } from '../src/engine/trainingPolicy.js';
import {
  TECHNIQUE_STATS_FORMAT,
  parseTechniqueStatsFile,
  serializeTechniqueStatsFile,
  techniqueStatsKey,
  upsertTechniqueStatsEntry,
  type TechniqueStatsFile,
} from '../src/engine/training/allocation.js';
import {
  GOLDEN_SALT,
  GOLDEN_SESSION_ID,
  diffGolden,
  goldenTrainingConfig,
  normalizeGoldenArtifact,
  runGoldenRaw,
} from './support/trainerGolden.js';
import {
  PLANTED_MODELS,
  createPlantedLlm,
  plantedTechniqueMap,
  type PlantedLlm,
  type PlantedTechniqueMap,
} from './plantedLlm.js';
import { createGateway, setDefaultGateway } from '../src/openrouter.js';
import { getDataDir, loadSession, setDataDir } from '../src/storage.js';
import { trainToCompletion } from '../src/trainer.js';
import { noSleep } from './fakeOpenRouter.js';
import type { TrainingConfig } from '../src/types.js';

/** 10 técnicas (as 4 do plantado + 6 da biblioteca) — passa das 6 vagas. */
const TECHS_10 = [
  'persona',
  'cot',
  'fewshot',
  'format',
  'constraints',
  'decompose',
  'selfcritique',
  'specificity',
  'concise',
  'emphasis',
] as const;

/** Mapa plantado com marca única para as 10 (só `cot` tem efeito). */
function map10(effectPp = 30): PlantedTechniqueMap {
  const base = plantedTechniqueMap(effectPp, 'cot');
  const out: PlantedTechniqueMap = { ...base };
  for (const id of TECHS_10) {
    if (!out[id]) out[id] = { text: `[MARCA:${id}] Instrução neutra de ${id}.`, effectPp: 0 };
  }
  return out;
}

function llm10(): PlantedLlm {
  return createPlantedLlm({ techniques: map10(30), rewriterMode: 'map', seed: GOLDEN_SALT });
}

/** Config de sessão: a dourada, com 10 técnicas e os ajustes do cenário. */
function sessaoConfig(over: Partial<TrainingConfig> = {}): TrainingConfig {
  return {
    ...goldenTrainingConfig(),
    techniqueIds: [...TECHS_10],
    ...over,
  };
}

/** Técnicas usadas por iteração nos runs (ordem dos `techniqueId` dos competidores). */
function tecnicasDosRuns(runs: readonly { contestants: { techniqueId?: string }[] }[]): string[][] {
  return runs.map((r) => r.contestants.map((c) => c.techniqueId).filter((x): x is string => Boolean(x)));
}

let base = '';
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'pb-p4-session-'));
});

/**
 * Remove o que LEGITIMAMENTE difere entre `rotation` e `main`: o bloco novo do
 * record (`techniqueAllocation`) e o próprio campo `config.candidates` (é a
 * config que pedimos). Todo o resto — linhagem, gates, runs e eventos — tem de
 * ser idêntico.
 */
function semAlocacao(v: unknown, pai?: string): unknown {
  if (Array.isArray(v)) return v.map((x) => semAlocacao(x));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'techniqueAllocation') continue;
      if (pai === 'config' && k === 'candidates') continue;
      out[k] = semAlocacao(x, k);
    }
    return out;
  }
  return v;
}

/**
 * Remove campos de outra task ainda em integração (D6 — `resumeState`, presente
 * no Node e ainda não espelhado no web na hora deste teste) para comparar o que
 * a P4 controla. Quando o D6 espelhar, a comparação sem isto também passa.
 */
function semResumeState(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(semResumeState);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'resumeState') continue;
      out[k] = semResumeState(x);
    }
    return out;
  }
  return v;
}

/**
 * Compara sessão + runs (sem a lista de eventos): o barramento de sessão do
 * Node apaga o bus 5 s depois de `session.finished`, e estes testes rodam
 * várias sessões com o MESMO id fixo (para semear o sorteio) — a captura de
 * eventos fica sujeita a esse timer. A paridade de eventos é do dourado do F4;
 * aqui o que importa é o record e as runs (prompts, gates, `techniqueAllocation`).
 */
function semEventos(norm: unknown): unknown {
  const o = norm as { sessao?: unknown; runs?: unknown };
  return { sessao: o.sessao, runs: o.runs };
}

describe('P4 — cenário 3: `rotation` é a sequência de `main`', () => {
  it('default (sem o campo) e `allocation: rotation` produzem a MESMA sessão (prompts, gates, linhagem)', async () => {
    // O listener de eventos do bus é global por sessionId: normaliza cada sessão
    // IMEDIATAMENTE após rodar (antes da próxima com o mesmo id fixo).
    const main = await runGoldenRaw('node', { config: sessaoConfig(), llm: llm10() });
    const mainNorm = normalizeGoldenArtifact(main);
    const rot = await runGoldenRaw('node', {
      config: sessaoConfig({ candidates: { allocation: 'rotation' } }),
      llm: llm10(),
    });
    const rotNorm = normalizeGoldenArtifact(rot);
    // `main` não ganha campo novo nenhum: o record é o de antes.
    expect(main.record.techniqueAllocation).toBeUndefined();
    // `rotation` registra o estado (sucessos/fracassos) sem mudar o laço.
    const aloc = rot.record.techniqueAllocation!;
    expect(aloc.allocation).toBe('rotation');
    expect(aloc.noise).toMatchObject({ sigmaD: 0.5, source: 'fallback' });

    // Mesma linhagem, mesmos gates e mesmos eventos (a única diferença é o bloco
    // novo do record — retirado dos dois lados antes do diff).
    expect(diffGolden(semAlocacao(semEventos(rotNorm)), semAlocacao(semEventos(mainNorm)))).toEqual([]);
    // Mesmos competidores/técnicas em cada run de iteração.
    expect(tecnicasDosRuns(rot.runs)).toEqual(tecnicasDosRuns(main.runs));
    expect(rot.runs.map((r) => r.contestants.map((c) => c.id))).toEqual(main.runs.map((r) => r.contestants.map((c) => c.id)));

    // A sequência registrada é EXATAMENTE a de `techniquesForIteration` (main).
    const seed = seedFromId(`techniques:${GOLDEN_SESSION_ID}`);
    const slots = 6;
    for (let i = 0; i < main.record.bestPromptByIteration.length; i += 1) {
      const esperado = techniquesForIteration([...TECHS_10], i, seed, slots);
      expect(aloc.perIteration[i]?.iteration).toBe(i);
      expect(aloc.perIteration[i]?.techniques).toEqual(esperado);
    }
  }, 120_000);

  it('`rotation` no motor web também é a sequência de `main` (techniquesForIteration)', async () => {
    const web = await runGoldenRaw('web', {
      config: sessaoConfig({ candidates: { allocation: 'rotation' } }),
      llm: llm10(),
    });
    const seed = seedFromId(`techniques:${GOLDEN_SESSION_ID}`);
    const iters = web.record.bestPromptByIteration.length;
    for (let i = 0; i < iters; i += 1) {
      expect(web.record.techniqueAllocation?.perIteration[i]?.techniques).toEqual(
        techniquesForIteration([...TECHS_10], i, seed, 6),
      );
    }
  }, 120_000);
});

describe('P4 — adaptativo: determinismo, paridade Node × web e record', () => {
  const cfgAdapt = (): TrainingConfig => sessaoConfig({ candidates: { allocation: 'adaptive' } });

  it('mesma seed ⇒ mesma sequência; Node × web dão o MESMO artefato normalizado', async () => {
    const node1 = await runGoldenRaw('node', { config: cfgAdapt(), llm: llm10() });
    const node1Norm = normalizeGoldenArtifact(node1);
    const node2 = await runGoldenRaw('node', { config: cfgAdapt(), llm: llm10() });
    const node2Norm = normalizeGoldenArtifact(node2);
    const web = await runGoldenRaw('web', { config: cfgAdapt(), llm: llm10() });
    const webNorm = normalizeGoldenArtifact(web);

    // Determinismo: duas execuções Node com o mesmo id de sessão/seed coincidem.
    expect(diffGolden(semEventos(node1Norm), semEventos(node2Norm))).toEqual([]);
    // Paridade Node × web (a SPA usa o mesmo módulo puro; ruído fallback = tabela).
    // `resumeState` (D6, em integração no Node) fica fora desta comparação.
    expect(diffGolden(semResumeState(semEventos(node1Norm)), semResumeState(semEventos(webNorm)))).toEqual([]);

    // O sorteio adaptativo NÃO é o rodízio: a sequência difere da de `rotation`.
    const seed = seedFromId(`techniques:${GOLDEN_SESSION_ID}`);
    const seqRot = Array.from({ length: node1.record.bestPromptByIteration.length }, (_, i) =>
      techniquesForIteration([...TECHS_10], i, seed, 6),
    );
    const seqAdap = node1.record.techniqueAllocation!.perIteration.map((p) => p.techniques);
    expect(seqAdap).not.toEqual(seqRot);
    // Toda iteração sorteia exatamente 6 técnicas distintas das 10 habilitadas.
    for (const seq of seqAdap) {
      expect(seq).toHaveLength(6);
      expect(new Set(seq).size).toBe(6);
      for (const t of seq) expect(TECHS_10).toContain(t);
    }
  }, 180_000);

  it('record guarda sucessos/fracassos por técnica e o ruído F3 que definiu o limiar', async () => {
    // 4 técnicas ≤ 6 vagas: todas entram em toda iteração (sorteio = lista
    // habilitada), então há recompensa para as 4 e o estado fica auditável.
    const four = ['persona', 'cot', 'format', 'constraints'];
    const map4 = plantedTechniqueMap(30, 'cot');
    const llm = createPlantedLlm({ techniques: map4, rewriterMode: 'map', seed: GOLDEN_SALT });
    const { record } = await runGoldenRaw('node', {
      config: sessaoConfig({ techniqueIds: four, candidates: { allocation: 'adaptive' } }),
      llm,
    });
    const aloc = record.techniqueAllocation!;
    expect(aloc.allocation).toBe('adaptive');
    expect(aloc.noise).toMatchObject({ sigmaD: 0.5, source: 'fallback' });
    expect(aloc.perIteration.length).toBe(record.bestPromptByIteration.length);
    // Cada iteração registra as 4 técnicas e um outcome por candidato (com par).
    for (const it of aloc.perIteration) {
      expect(it.techniques).toEqual(four);
      expect(it.outcomes?.length).toBe(4);
      for (const o of it.outcomes!) {
        expect(o.pairs).toBeGreaterThan(0);
        expect(o.thresholdPp).toBeCloseTo((100 * 0.5) / Math.sqrt(o.pairs), 2);
        expect(o.success).toBe(o.gainPp > o.thresholdPp + 1e-9);
        expect(o.arm).toMatch(/^(persona|cot|format|constraints)$/u);
      }
    }
    // `byTechnique` guarda sucessos/fracassos (e selections/lastIteration) por técnica.
    for (const t of four) {
      const arm = aloc.byTechnique[t];
      expect(arm, t).toBeDefined();
      expect(arm.selections).toBe(aloc.perIteration.length);
      expect(arm.successes + arm.failures).toBe(aloc.perIteration.length);
      expect(arm.lastIteration).toBe(aloc.perIteration.length - 1);
      const outcomes = aloc.perIteration.flatMap((it) => it.outcomes ?? []).filter((o) => o.arm === t);
      expect(arm.successes).toBe(outcomes.filter((o) => o.success).length);
      expect(arm.failures).toBe(outcomes.filter((o) => !o.success).length);
    }
  }, 120_000);

  it('o record gravado preserva `techniqueAllocation` na releitura do storage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pb-p4-reload-'));
    const prevDir = getDataDir();
    const four = ['persona', 'cot', 'format', 'constraints'];
    const llm = createPlantedLlm({ techniques: plantedTechniqueMap(30, 'cot'), rewriterMode: 'map', seed: GOLDEN_SALT });
    const gateway = createGateway({ fetch: llm.fake.fetch, sleep: noSleep });
    const prevGateway = setDefaultGateway(gateway);
    setDataDir(dir);
    try {
      const cfg = sessaoConfig({
        techniqueIds: four,
        candidates: { allocation: 'adaptive' },
        iterations: 2,
      });
      const record = await trainToCompletion(cfg, 'sk-or-v1-fake-key-0000000000000000', {});
      expect(record.techniqueAllocation?.byTechnique.cot).toBeDefined();
      const salvo = await loadSession(record.id);
      expect(salvo?.techniqueAllocation).toEqual(record.techniqueAllocation);
    } finally {
      setDefaultGateway(prevGateway);
      setDataDir(prevDir);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('P4 — `--technique-stats`: arquivo entre sessões por chave modelo+perfil', () => {
  const statsFile = (): string => join(base, `stats-${Math.random().toString(36).slice(2)}.json`);
  const key = techniqueStatsKey({ modelId: PLANTED_MODELS.contestant, profile: 'suporte' });

  it('arquivo do MESMO modelo+perfil é carregado (contagens entram no Beta) e regravado', async () => {
    const path = statsFile();
    const inicial: TechniqueStatsFile = {
      format: TECHNIQUE_STATS_FORMAT,
      entries: {
        [key]: {
          modelId: PLANTED_MODELS.contestant,
          profile: 'suporte',
          byTechnique: {
            cot: { successes: 4, failures: 1 },
            format: { successes: 0, failures: 3 },
          },
          sessions: 2,
        },
      },
    };
    writeFileSync(path, serializeTechniqueStatsFile(inicial), 'utf-8');

    const { record } = await runGoldenRaw('node', {
      config: sessaoConfig({
        libraryProfile: 'suporte',
        candidates: { allocation: 'adaptive', techniqueStats: { path } },
      }),
      llm: llm10(),
    });
    const aloc = record.techniqueAllocation!;
    expect(aloc.stats).toMatchObject({ path, key, loaded: true, saved: true });
    // As contagens carregadas entram no estado (prior acumulado + sessão).
    expect(aloc.byTechnique.cot.successes).toBeGreaterThanOrEqual(4);
    expect(aloc.byTechnique.cot.failures).toBeGreaterThanOrEqual(1);
    expect(aloc.byTechnique.format.failures).toBeGreaterThanOrEqual(3);
    // `selections` da sessão: selecionada em toda iteração (10 técnicas, 6 vagas
    // — não necessariamente; o que importa é que o prior foi somado).
    const gravado = parseTechniqueStatsFile(JSON.parse(readFileSync(path, 'utf-8')))!;
    const entry = gravado.entries[key];
    expect(entry).toBeDefined();
    expect(entry.modelId).toBe(PLANTED_MODELS.contestant);
    expect(entry.profile).toBe('suporte');
    expect(entry.sessions).toBe(3);
    expect(entry.byTechnique.cot.successes).toBe(aloc.byTechnique.cot.successes);
    expect(entry.byTechnique.format.failures).toBe(aloc.byTechnique.format.failures);
  }, 120_000);

  it('cenário 4: arquivo de OUTRO modelo/perfil é ignorado, com aviso, e preservado no merge', async () => {
    const path = statsFile();
    const outro: TechniqueStatsFile = upsertTechniqueStatsEntry(undefined, {
      modelId: 'outro/modelo',
      profile: 'suporte',
      byTechnique: { cot: { successes: 9, failures: 0 }, format: { successes: 8, failures: 1 } },
      sessions: 7,
    });
    writeFileSync(path, serializeTechniqueStatsFile(outro), 'utf-8');

    const { record } = await runGoldenRaw('node', {
      config: sessaoConfig({
        libraryProfile: 'suporte',
        candidates: { allocation: 'adaptive', techniqueStats: { path } },
      }),
      llm: llm10(),
    });
    const aloc = record.techniqueAllocation!;
    expect(aloc.stats?.ignored).toBe('other-model');
    expect(aloc.stats?.loaded).not.toBe(true);
    expect(aloc.stats?.saved).toBe(true);
    expect(aloc.stats?.warning).toMatch(/ignoradas/u);
    expect(aloc.stats?.warning).toContain('outro/modelo');
    // O prior do outro modelo NÃO contaminou o estado desta sessão.
    expect(aloc.byTechnique.cot?.successes ?? 0).toBeLessThan(9);
    // O registro do outro modelo foi preservado; o desta sessão foi acrescentado.
    const depois = parseTechniqueStatsFile(JSON.parse(readFileSync(path, 'utf-8')))!;
    expect(depois.entries[techniqueStatsKey({ modelId: 'outro/modelo', profile: 'suporte' })].byTechnique.cot).toEqual({
      successes: 9,
      failures: 0,
    });
    expect(depois.entries[key]).toBeDefined();
    expect(depois.entries[key].byTechnique).toEqual(
      Object.fromEntries(
        Object.entries(aloc.byTechnique)
          .filter(([, a]) => a.successes + a.failures > 0)
          .map(([t, a]) => [t, { successes: a.successes, failures: a.failures }]),
      ),
    );
  }, 120_000);

  it('arquivo inválido é ignorado com aviso e NÃO é sobrescrito', async () => {
    const path = statsFile();
    const lixo = '{ isso não é JSON';
    writeFileSync(path, lixo, 'utf-8');
    const { record } = await runGoldenRaw('node', {
      config: sessaoConfig({
        libraryProfile: 'suporte',
        candidates: { allocation: 'adaptive', techniqueStats: { path } },
      }),
      llm: llm10(),
    });
    const aloc = record.techniqueAllocation!;
    expect(aloc.stats?.ignored).toBe('invalid');
    expect(aloc.stats?.saved).toBe(false);
    expect(aloc.stats?.warning).toMatch(/ignoradas/u);
    expect(aloc.stats?.error).toMatch(/não sobrescrito/u);
    // O arquivo original permanece intacto (não destrói estado que o usuário
    // possa querer consertar).
    expect(readFileSync(path, 'utf-8')).toBe(lixo);
  }, 120_000);
});
