// P4 — ALOCAÇÃO ADAPTATIVA NO BANCO DA V1 COM 1 TÉCNICA ÚTIL ENTRE 19.
//
// Critério de aceite da P4 (ROADMAP §7):
//   • no banco da V1 com 1 técnica útil entre 19, a MEDIANA de iterações até a
//     descoberta com `allocation: 'adaptive'` é menor ou igual à do rodízio;
//   • a promoção falsa não muda (o gate é o mesmo; sob H0 as duas estratégias
//     ficam dentro do limite de 5% + margem de Monte Carlo e a diferença entre
//     elas cabe na margem);
//   • o record guarda sucessos/fracassos por técnica;
//   • mesma seed ⇒ mesma sequência de sorteios.
//
// O banco é o mesmo da V1 (`test/optimizerBenchHarness.ts` + `plantedLlm.ts`):
// cenários com `expected`+`labelSet` decidem por ground-truth, o competidor
// plantado segue base(cenário) + efeito das marcas e o reescritor devolve o
// prompt com a marca da técnica. A diferença é o CONJUNTO DE TÉCNICAS: as 19 da
// biblioteca (`TECHNIQUE_LIBRARY`), com efeito +30 p.p. plantado só em `cot`
// (as outras 18 têm marca neutra, efeito 0). Com 6 vagas, o rodízio leva 4
// iterações para cobrir as 19; o adaptativo reserva 1 vaga de Thompson e usa o
// histórico da seleção para re-testar quem rendeu.
//
// Seed fixa (`OPTIMIZER_BENCH_SEED`) e sessões determinísticas: os números
// abaixo são reproduzíveis byte a byte. A persistência é trocada por no-op
// (como no teste reduzido da V1) para caber em segundos; o laço é o real.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/storage.js')>();
  return { ...actual, saveRun: async () => undefined, saveSession: async () => undefined };
});

import { getDataDir, setDataDir } from '../src/storage.js';
import { TECHNIQUE_LIBRARY } from '../src/techniques.js';
import {
  OPTIMIZER_BENCH_SEED,
  aggregateCellMetrics,
  falsePromotionLimit,
  monteCarloMargin,
  runPlantedSession,
  type CellMetrics,
  type SessionMetrics,
} from './optimizerBenchHarness.js';
import { PLANTED_TARGET_TECHNIQUE, plantedTechniqueMap, type PlantedTechniqueMap } from './plantedLlm.js';
import { diffGolden } from './support/trainerGolden.js';
import type { SessionRecord } from '../src/types.js';

/** As 19 técnicas da biblioteca (1 útil: `cot`; as demais, marca neutra com efeito 0). */
const TECHS_19 = TECHNIQUE_LIBRARY.map((t) => t.id);
/** Sessões por braço (determinístico; a mesma seed reproduz tudo). */
const SESSOES = 12;
/** Célula do banco: n = 50 (35 de seleção + 15 de holdout), efeito +30 p.p. em `cot`. */
const N = 50;
const EFEITO_PP = 30;
const ITERACOES = 4;
const PACIENCIA = 2;

/** Mapa plantado com marca única para as 19 (só `cot` recebe o efeito). */
function map19(effectPp: number): PlantedTechniqueMap {
  const base = plantedTechniqueMap(effectPp, PLANTED_TARGET_TECHNIQUE);
  const out: PlantedTechniqueMap = { ...base };
  for (const id of TECHS_19) {
    if (!out[id]) out[id] = { text: `[MARCA:${id}] Instrução neutra de ${id}.`, effectPp: 0 };
  }
  return out;
}

function saltDe(arm: 'rotation' | 'adaptive', effectPp: number, sessionIndex: number): string {
  return `p4:${arm}:n${N}:e${effectPp}:i${ITERACOES}:p${PACIENCIA}:s${sessionIndex}`;
}

function configOverrides(arm: 'rotation' | 'adaptive') {
  return {
    techniqueIds: [...TECHS_19],
    candidates: { allocation: arm },
    iterations: ITERACOES,
    patience: PACIENCIA,
  };
}

interface BracoResultado {
  metrics: SessionMetrics[];
  agregado: CellMetrics;
  primeiro: SessionRecord;
}

let tempDir = '';
let prevDataDir = '';

async function rodarBraco(arm: 'rotation' | 'adaptive', effectPp: number): Promise<BracoResultado> {
  const metrics: SessionMetrics[] = [];
  let primeiro: SessionRecord | undefined;
  for (let i = 0; i < SESSOES; i += 1) {
    const r = await runPlantedSession({
      cell: { n: N, effectPp },
      sessionIndex: i,
      seed: OPTIMIZER_BENCH_SEED,
      salt: saltDe(arm, effectPp, i),
      techniques: map19(effectPp),
      configOverrides: configOverrides(arm),
      silent: true,
    });
    primeiro ??= r.record;
    metrics.push(r.metrics);
  }
  return {
    metrics,
    agregado: aggregateCellMetrics({ n: N, effectPp }, metrics),
    primeiro: primeiro!,
  };
}

let efeito: { rotation: BracoResultado; adaptive: BracoResultado };
let h0: { rotation: BracoResultado; adaptive: BracoResultado };

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'pb-p4-bench-'));
  prevDataDir = getDataDir();
  setDataDir(tempDir);
  // Célula de DESCOBERTA (+30 p.p. em `cot`) e célula H0 (efeito 0).
  efeito = { rotation: await rodarBraco('rotation', EFEITO_PP), adaptive: await rodarBraco('adaptive', EFEITO_PP) };
  h0 = { rotation: await rodarBraco('rotation', 0), adaptive: await rodarBraco('adaptive', 0) };
}, 300_000);

afterAll(() => {
  setDataDir(prevDataDir);
  rmSync(tempDir, { recursive: true, force: true });
});

describe('P4 — banco da V1 com 1 técnica útil entre 19 (n = 50, +30 p.p. em cot)', () => {
  it('mediana de iterações até a descoberta: adaptive ≤ rodízio; descoberta não cai', () => {
    const r = efeito.rotation.agregado;
    const a = efeito.adaptive.agregado;
    expect(r.sessions).toBe(SESSOES);
    expect(a.sessions).toBe(SESSOES);
    // Mediana entre as sessões que descobriram (1-based, dentro do laço).
    expect(r.iteracoesAteDescobertaMediana).not.toBeNull();
    expect(a.iteracoesAteDescobertaMediana).not.toBeNull();
    expect(
      a.iteracoesAteDescobertaMediana!,
      `mediana adaptive=${a.iteracoesAteDescobertaMediana} vs rodízio=${r.iteracoesAteDescobertaMediana} ` +
        `(descoberta adaptive=${a.descoberta} vs rodízio=${r.descoberta})`,
    ).toBeLessThanOrEqual(r.iteracoesAteDescobertaMediana!);
    // O adaptativo não piora a descoberta: no banco plantado ele iguala ou supera.
    expect(a.descoberta).toBeGreaterThanOrEqual(r.descoberta);
    // Promoção de variante NULA (sem a marca útil) não aumenta com o adaptativo.
    expect(a.promocaoNula).toBeLessThanOrEqual(r.promocaoNula + monteCarloMargin(0.05, SESSOES));
  });

  it('sob H0 (efeito 0), a promoção falsa não muda: ambas dentro do limite e a diferença cabe na margem', () => {
    const limite = falsePromotionLimit(SESSOES);
    const r = h0.rotation.agregado;
    const a = h0.adaptive.agregado;
    expect(r.descoberta).toBe(0);
    expect(a.descoberta).toBe(0);
    expect(r.promocaoFalsa).toBe(r.promocaoNula);
    expect(a.promocaoFalsa).toBe(a.promocaoNula);
    expect(r.promocaoFalsa, `rodízio H0 ${(r.promocaoFalsa * 100).toFixed(1)}% > limite`).toBeLessThanOrEqual(limite);
    expect(a.promocaoFalsa, `adaptive H0 ${(a.promocaoFalsa * 100).toFixed(1)}% > limite`).toBeLessThanOrEqual(limite);
    // "Não muda": a diferença entre as duas estratégias cabe na margem de Monte Carlo.
    expect(Math.abs(a.promocaoFalsa - r.promocaoFalsa)).toBeLessThanOrEqual(monteCarloMargin(0.05, SESSOES));
    // O gate é o mesmo: o adaptativo não inventa promoção onde o rodízio não faria.
    expect(a.promocaoFalsa).toBeLessThanOrEqual(limite);
  });

  it('o record guarda sucessos e fracassos por técnica (e o sorteio de cada iteração)', () => {
    for (const [nome, braco] of [
      ['rotation', efeito.rotation],
      ['adaptive', efeito.adaptive],
    ] as const) {
      const aloc = braco.primeiro.techniqueAllocation;
      expect(aloc, nome).toBeDefined();
      expect(aloc!.allocation, nome).toBe(nome);
      expect(aloc!.noise).toMatchObject({ sigmaD: 0.5, source: 'fallback' });
      expect(aloc!.perIteration.length, nome).toBeGreaterThan(0);
      for (const it of aloc!.perIteration) {
        expect(it.techniques.length, `${nome} it${it.iteration}`).toBeGreaterThan(0);
        for (const t of it.techniques) expect(TECHS_19, `${nome}: técnica desconhecida ${t}`).toContain(t);
        for (const o of it.outcomes ?? []) {
          expect(o.pairs).toBeGreaterThan(0);
          expect(o.success).toBe(o.gainPp > o.thresholdPp + 1e-9);
        }
      }
      // As contagens de `byTechnique` batem com os outcomes de cada braço.
      const outcomes = aloc!.perIteration.flatMap((it) => it.outcomes ?? []);
      for (const [arm, stats] of Object.entries(aloc!.byTechnique)) {
        const doArm = outcomes.filter((o) => o.arm === arm);
        expect(stats.successes, `${nome}.${arm}.successes`).toBe(doArm.filter((o) => o.success).length);
        expect(stats.failures, `${nome}.${arm}.failures`).toBe(doArm.filter((o) => !o.success).length);
      }
      // O adaptativo de fato re-testa técnicas (mais selections que técnicas
      // distintas) em 4 iterações de 6 vagas; o rodízio também (4 rodadas).
      const totalSelections = Object.values(aloc!.byTechnique).reduce((s, x) => s + (x.selections ?? 0), 0);
      expect(totalSelections, nome).toBeGreaterThanOrEqual(6);
    }
  });

  it('mesma seed ⇒ mesma sequência de sorteios (sessão adaptive repetida é idêntica)', async () => {
    const rodar = () =>
      runPlantedSession({
        cell: { n: N, effectPp: EFEITO_PP },
        sessionIndex: 0,
        seed: OPTIMIZER_BENCH_SEED,
        salt: saltDe('adaptive', EFEITO_PP, 0),
        techniques: map19(EFEITO_PP),
        configOverrides: configOverrides('adaptive'),
        silent: true,
      });
    const a = await rodar();
    const b = await rodar();
    expect(diffGolden(a.record.techniqueAllocation, b.record.techniqueAllocation)).toEqual([]);
    expect(a.record.techniqueAllocation!.perIteration.map((p) => p.techniques)).toEqual(
      b.record.techniqueAllocation!.perIteration.map((p) => p.techniques),
    );
    expect(a.metrics).toEqual(b.metrics);
  }, 120_000);

  it('sem o campo novo o record não ganha `techniqueAllocation` (paridade com main)', async () => {
    const r = await runPlantedSession({
      cell: { n: 20, effectPp: 0 },
      sessionIndex: 0,
      seed: OPTIMIZER_BENCH_SEED,
      salt: 'p4:default:sem-campo:s0',
      techniques: map19(0),
      silent: true,
    });
    expect(r.record.techniqueAllocation).toBeUndefined();
  }, 60_000);
});
