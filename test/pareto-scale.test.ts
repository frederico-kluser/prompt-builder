// P3 — POOL DE PARETO EM ESCALA (ROADMAP §7 P3).
//
// Cobre os critérios de aceite e os cenários da P3:
//   • comparação em escala gravada em fixture (`test/fixtures/pareto-pool-baseline.json`):
//     `paretoPool` 1/3/5 × cobertura desligada/ligada, regimes dois-efeitos /
//     um-efeito / H0, n = 200/400 — descoberta, promoção falsa e custo;
//   • decisão citando os números (NÃO ligar: nenhum arranjo ganhou ≥ 5 p.p.);
//   • H0 ≤ 5% em TODOS os arranjos testados;
//   • sem `rigor`, o default de `paretoPool` não muda (nada foi ligado na
//     tabela de perfis; sem rigor o plano é inativo e o patch é vazio);
//   • cenário 1: n = 400, dois efeitos em grupos disjuntos, pool 3 com
//     cobertura — os dois candidatos ficam no pool (unidade com a matriz de
//     400 cenários + sessão real);
//   • cenário 2: n = 400, um efeito — pool 1 e pool 3 têm descoberta parecida e
//     o custo do pool 3 fica registrado;
//   • cenário 3: H0 com pool 5 — promoção falsa até 5%.
// Os cenários 4 (fatia única = elitismo explícito) e 5 (n = 15 com 3 fatias:
// pool ativo, cobertura desligada e alerta de ruído) estão em
// `test/pareto-scale-pool.test.ts` (stubs determinísticos do trainer).
//
// O teste roda o PREFIXO REDUZIDO (as 2 primeiras sessões de cada célula) numa
// amostra de células e compara byte a byte com a seção `reduzido` do fixture; a
// grade completa (16 sessões/célula; 40 sob H0) é reproduzida por
// `npx tsx scripts/pareto-scale-bench.ts`.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../src/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/storage.js')>();
  return { ...actual, saveRun: async () => undefined, saveSession: async () => undefined };
});

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  addToPool,
  coverageWins,
  dominates,
  PARETO_MIN_N,
  paretoDiagnostics,
  pickParentByCoverage,
  sliceScores,
  type ParetoEntry,
} from '../src/engine/pareto.js';
import { RIGOR_KEY_META, RIGOR_PROFILES_TABLE, resolveRigor } from '../src/engine/rigor.js';
import {
  PARETO_BANK_COVERAGE,
  PARETO_BANK_EFFECT_PP,
  PARETO_BANK_FALSE_PROMOTION_LIMIT,
  PARETO_BANK_FULL_SESSIONS,
  PARETO_BANK_FULL_SESSIONS_H0,
  PARETO_BANK_NS,
  PARETO_BANK_POOLS,
  PARETO_BANK_REDUCED_SESSIONS,
  PARETO_BANK_REGIMES,
  PARETO_BANK_SEED,
  paretoBenchGrid,
  paretoCellKey,
  runParetoBankSession,
  runParetoBench,
  serializeParetoBenchResult,
  type ParetoBaselineDoc,
  type ParetoCell,
  type ParetoCellMetrics,
} from './support/paretoBank.js';

const BASELINE_PATH = fileURLToPath(new URL('./fixtures/pareto-pool-baseline.json', import.meta.url));

/** Células cujo prefixo reduzido o teste reproduz (as 2 primeiras sessões). */
const REPRODUZIDAS: ParetoCell[] = [
  { regime: 'dois-efeitos', n: 400, pool: 1, coverage: false },
  { regime: 'dois-efeitos', n: 400, pool: 3, coverage: true },
  { regime: 'dois-efeitos', n: 200, pool: 3, coverage: true },
  { regime: 'um-efeito', n: 400, pool: 1, coverage: false },
  { regime: 'um-efeito', n: 400, pool: 3, coverage: true },
  { regime: 'h0', n: 400, pool: 5, coverage: true },
  { regime: 'h0', n: 200, pool: 5, coverage: true },
];

let baseline: ParetoBaselineDoc;
let reduced: ParetoCellMetrics[];
let reducedMs = 0;

function findCell(cells: readonly ParetoCellMetrics[], regime: ParetoCell['regime'], n: number, pool: number, coverage: boolean): ParetoCellMetrics {
  const c = cells.find((x) => x.regime === regime && x.n === n && x.pool === pool && x.coverage === coverage);
  if (!c) throw new Error(`célula P3 ausente no fixture: ${regime}/n=${n}/pool=${pool}/${coverage}`);
  return c;
}

beforeAll(async () => {
  baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf-8')) as ParetoBaselineDoc;
  const t0 = performance.now();
  // 2 sessões/célula nas células escolhidas = o MESMO prefixo `reduzido` do
  // fixture (mesma seed, mesmos índices de sessão, sem depender do arranjo).
  const result = await runParetoBench({
    cells: REPRODUZIDAS,
    sessionsPerCell: PARETO_BANK_REDUCED_SESSIONS,
    sessionsH0: PARETO_BANK_REDUCED_SESSIONS,
    reducedSessions: PARETO_BANK_REDUCED_SESSIONS,
  });
  reduced = result.cells;
  reducedMs = performance.now() - t0;
}, 240_000);

afterAll(() => {
  // sem estado global para limpar: o storage está stubado e o data-dir é
  // temporário (criado/removido por `runParetoBench`).
});

// ---------------------------------------------------------------------------
// 1. Grade e fixture
// ---------------------------------------------------------------------------

describe('P3 — grade do pool de Pareto em escala (fixture)', () => {
  it('grava a grade completa: 3 regimes × n 200/400 × pool 1/3/5 × cobertura on/off', () => {
    expect(baseline.versao).toBe(1);
    expect(baseline.seed).toBe(PARETO_BANK_SEED);
    expect(baseline.efeitoPorGrupoPp).toBe(PARETO_BANK_EFFECT_PP);
    expect(baseline.grade).toEqual({
      regimes: [...PARETO_BANK_REGIMES],
      n: [...PARETO_BANK_NS],
      pool: [...PARETO_BANK_POOLS],
      cobertura: [...PARETO_BANK_COVERAGE],
      sessoesPorCelula: PARETO_BANK_FULL_SESSIONS,
      sessoesH0: PARETO_BANK_FULL_SESSIONS_H0,
      sessoesReduzido: PARETO_BANK_REDUCED_SESSIONS,
    });
    const grid = paretoBenchGrid();
    expect(baseline.celulas.map(paretoCellKey).sort()).toEqual(grid.map(paretoCellKey).sort());
    expect(baseline.reduzido.map(paretoCellKey).sort()).toEqual(grid.map(paretoCellKey).sort());
    expect(baseline.celulas.every((c) => c.sessions === (c.regime === 'h0' ? PARETO_BANK_FULL_SESSIONS_H0 : PARETO_BANK_FULL_SESSIONS))).toBe(true);
    expect(baseline.reduzido.every((c) => c.sessions === PARETO_BANK_REDUCED_SESSIONS)).toBe(true);
    // Cada célula traz a leitura determinística com descoberta/promoção falsa/custo.
    for (const c of baseline.celulas) {
      expect(c.leitura).toMatch(/descoberta|H0/);
      expect(c.leitura).toMatch(/custo/);
      expect(c.chamadas).toBeGreaterThan(0);
    }
  });

  it('é determinístico: o prefixo reduzido reproduz o fixture (mesma seed ⇒ mesmos números)', () => {
    expect(reduced).toHaveLength(REPRODUZIDAS.length);
    for (const cell of reduced) {
      const esperado = findCell(baseline.reduzido, cell.regime, cell.n, cell.pool, cell.coverage);
      expect(cell, `${paretoCellKey(cell)} divergiu do fixture`).toEqual(esperado);
    }
    // A serialização não carrega timestamps/duração (reprodutível byte a byte).
    const txt = serializeParetoBenchResult({
      seed: baseline.seed,
      sessionsPerCell: baseline.grade.sessoesPorCelula,
      sessionsH0: baseline.grade.sessoesH0,
      reducedSessions: baseline.grade.sessoesReduzido,
      cells: baseline.celulas,
      reduced: baseline.reduzido,
    });
    expect(txt).not.toContain('startedAt');
    expect(txt).not.toContain('finishedAt');
    expect(reducedMs, `prefixo reduzido levou ${(reducedMs / 1000).toFixed(1)}s`).toBeLessThan(180_000);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// 2. Critério: H0 ≤ 5% em TODOS os arranjos
// ---------------------------------------------------------------------------

describe('P3 — H0: promoção falsa ≤ 5% em todos os arranjos testados', () => {
  it('as 12 células H0 (n 200/400 × pool 1/3/5 × cobertura) ficam em ≤ 5%, sem descoberta', () => {
    const h0 = baseline.celulas.filter((c) => c.regime === 'h0');
    expect(h0).toHaveLength(12);
    for (const c of h0) {
      expect(c.descoberta, `${paretoCellKey(c)}: H0 não pode descobrir`).toBe(0);
      expect(c.descobertaParcial, `${paretoCellKey(c)}`).toBe(0);
      expect(
        c.promocaoFalsa,
        `${paretoCellKey(c)}: promoção falsa ${(c.promocaoFalsa * 100).toFixed(1)}% > 5%`,
      ).toBeLessThanOrEqual(PARETO_BANK_FALSE_PROMOTION_LIMIT);
      expect(c.leitura, `${paretoCellKey(c)}`).toContain('≤ 5%');
    }
    // O critério também está na decisão gravada (H0 máximo medido citado).
    expect(baseline.decisao.motivo).toContain('H0: promoção falsa máxima');
    expect(baseline.decisao.motivo).toContain('limite 5%');
  });

  it('cenário 3 — H0 com pool 5: a promoção falsa medida fica em ≤ 5% (n = 200 e 400)', () => {
    for (const n of PARETO_BANK_NS) {
      const c = findCell(baseline.celulas, 'h0', n, 5, true);
      expect(c.sessions).toBe(PARETO_BANK_FULL_SESSIONS_H0);
      expect(c.promocaoFalsa, `H0 pool 5 n=${n}`).toBeLessThanOrEqual(PARETO_BANK_FALSE_PROMOTION_LIMIT);
      expect(c.leitura).toContain('H0: promoção falsa');
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Cenário 1 — n = 400, dois efeitos em grupos disjuntos, pool 3 + cobertura
// ---------------------------------------------------------------------------

const e = (id: string, bySlice: Record<string, number>): ParetoEntry => ({ id, bySlice });

/** LCG determinístico (mesma régua de `test/pareto.test.ts`). */
const lcg = (seed: number): (() => number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
};

describe('P3 cenário 1 — n = 400, dois efeitos em grupos disjuntos, pool 3 com cobertura', () => {
  it('unidade: dois especialistas (cada um vence um grupo) ficam os DOIS no pool 3', () => {
    // Matriz candidato × cenário com n = 400 (200 por grupo): A vence o grupo A;
    // B vence o grupo B; C é medíocre nos dois (dominado).
    const nGrupo = 200;
    const matriz: Record<string, number[]> = {
      A: [...Array(nGrupo).fill(1), ...Array(nGrupo).fill(0)],
      B: [...Array(nGrupo).fill(0), ...Array(nGrupo).fill(1)],
    };
    expect(coverageWins(matriz)).toEqual({ A: nGrupo, B: nGrupo });
    const obsA = matriz.A.map((score, i) => ({ slice: i < nGrupo ? 'grupoA' : 'grupoB', score }));
    const obsB = matriz.B.map((score, i) => ({ slice: i < nGrupo ? 'grupoA' : 'grupoB', score }));
    const A = e('A', sliceScores(obsA));
    const B = e('B', sliceScores(obsB));
    expect(A.bySlice).toEqual({ grupoA: 100, grupoB: 0 });
    expect(B.bySlice).toEqual({ grupoA: 0, grupoB: 100 });
    expect(dominates(A.bySlice, B.bySlice)).toBe(false);
    expect(dominates(B.bySlice, A.bySlice)).toBe(false);

    let pool = addToPool([], A, { maxSize: 3 });
    pool = addToPool(pool, B, { maxSize: 3 });
    // Um terceiro candidato sem vitória (0 nos dois grupos) é dominado pelos
    // dois e não entra; os dois especialistas ficam.
    pool = addToPool(pool, e('C', { grupoA: 0, grupoB: 0 }), { maxSize: 3 });
    expect(pool.map((x) => x.id).sort()).toEqual(['A', 'B']);
    expect(pool).toHaveLength(2);

    // Cobertura: ambos são escolhidos como pai (o pool é uma população, não um topo).
    const rng = lcg(20261214);
    const cont: Record<string, number> = { A: 0, B: 0 };
    const wins = coverageWins(matriz);
    for (let i = 0; i < 400; i += 1) cont[pickParentByCoverage(pool, wins, rng)!.id] += 1;
    expect(cont.A).toBeGreaterThan(0);
    expect(cont.B).toBeGreaterThan(0);
    expect(Math.abs(cont.A - cont.B)).toBeLessThan(80);

    // Diagnóstico com n = 400: front 2, pares não dominados 100%, sem alerta de ruído.
    const d = paretoDiagnostics(pool, 400);
    expect(d).toMatchObject({ n: 400, frontSize: 2, nonDominatedPairFraction: 1, noiseAlert: false });
  });

  it('sessão real n = 400: pool 3 + cobertura guarda o especialista E o combinado (2 entradas, os dois grupos)', async () => {
    // Sessão 0 do banco (mesma seed do fixture): it-0 promove um especialista
    // (marca de um grupo); it-1 promove o combinado (marcas dos dois grupos).
    const r = await runParetoBankSession({
      regime: 'dois-efeitos',
      n: 400,
      pool: 3,
      coverage: true,
      sessionIndex: 0,
    });
    expect(r.record.status, r.record.error).toBe('finished');
    expect(r.metrics.poolTamanho).toBeGreaterThanOrEqual(2);
    expect(r.metrics.poolIds).toEqual(expect.arrayContaining(['it-0', 'it-1']));
    // Os dois candidatos (o especialista de it-0 e o combinado de it-1) ficam no
    // pool, e a união das marcas cobre os DOIS grupos do efeito plantado.
    const uniao = new Set(r.metrics.poolMarks.flat());
    expect(uniao.has('grupoA')).toBe(true);
    expect(uniao.has('grupoB')).toBe(true);
    expect(r.metrics.poolDoisCandidatos).toBe(true);
    expect(r.metrics.paretoMode).toBe('pareto');
    // n = 400 configurado ⇒ 280 cenários de SELEÇÃO (holdout 120 fora da matriz);
    // 280 ≥ PARETO_MIN_N (20), então a cobertura está elegível a agir.
    expect(r.metrics.paretoN).toBe(280);
    expect(r.metrics.paretoN).toBeGreaterThanOrEqual(PARETO_MIN_N);
    expect(r.metrics.paretoFront).toBeGreaterThanOrEqual(1);
    // Memória do record: `record.pool` guarda só id/label/fatia — nunca o texto
    // do prompt (que fica no PoolMember em memória da sessão, no máximo maxSize).
    expect(r.record.pool).toHaveLength(2);
    for (const entrada of r.record.pool!) {
      expect(Object.keys(entrada).sort()).toEqual(['bySlice', 'id', 'label']);
      expect(entrada).not.toHaveProperty('text');
    }
    // Contraste com pool 1 (elitismo): no fixture o pool 1 não guarda população
    // (`poolMedio` 0, `poolDoisCandidatos` 0) e o modo é 'elitismo' por desenho.
  }, 60_000);

  it('fixture: no n = 400 com dois efeitos, o pool 3 com cobertura guarda os dois candidatos na taxa medida', () => {
    const c = findCell(baseline.celulas, 'dois-efeitos', 400, 3, true);
    expect(c.poolMedio).toBeGreaterThan(1);
    // Quando o combinado é descoberto (it-0 especialista + it-1 combinado), o
    // pool 3 mantém os dois; a taxa de sessões com pool cobrindo os dois grupos
    // acompanha a descoberta medida.
    expect(c.poolDoisCandidatos).toBeGreaterThanOrEqual(0.5);
    expect(c.poolDoisCandidatos).toBeCloseTo(c.descoberta, 10);
    // Sem pool (pool 1), nada disso é registrado.
    const c1 = findCell(baseline.celulas, 'dois-efeitos', 400, 1, false);
    expect(c1.poolMedio).toBe(0);
    expect(c1.poolDoisCandidatos).toBe(0);
    // O contraste do pool 1 (elitismo) é o próprio default: ele não aparece
    // no record; o stub de `test/pareto-scale-pool.test.ts` cobre o modo
    // 'elitismo' explícito no record.
  });
});

// ---------------------------------------------------------------------------
// 4. Cenário 2 — n = 400, um efeito só: pool 1 × pool 3
// ---------------------------------------------------------------------------

describe('P3 cenário 2 — n = 400, um efeito só: pool 1 e pool 3 têm descoberta parecida', () => {
  it('descoberta parecidas e o custo do pool 3 registrado (chamadas por sessão)', () => {
    const p1 = findCell(baseline.celulas, 'um-efeito', 400, 1, false);
    const p3 = findCell(baseline.celulas, 'um-efeito', 400, 3, true);
    expect(p1.sessions).toBe(PARETO_BANK_FULL_SESSIONS);
    expect(p3.sessions).toBe(PARETO_BANK_FULL_SESSIONS);
    // "Descoberta parecida": diferença dentro de 5 p.p. (o limiar de decisão).
    expect(p3.descoberta - p1.descoberta).toBeLessThan(0.05);
    expect(p1.descoberta - p3.descoberta).toBeLessThan(0.05);
    expect(p3.descobertaParcial - p1.descobertaParcial).toBeLessThan(0.05);
    // Custo do pool 3 fica registrado (chamadas totais e por papel).
    for (const c of [p1, p3]) {
      expect(c.chamadas).toBeGreaterThan(0);
      expect(c.chamadasReescritor).toBeGreaterThan(0);
      expect(c.chamadasCompetidor).toBeGreaterThan(0);
      expect(c.leitura).toContain('custo');
      expect(c.leitura).toMatch(/chamadas\/sessão/);
    }
    // O custo do pool 3 não explode contra o pool 1 (mesmo laço/iterações).
    expect(p3.chamadas).toBeLessThanOrEqual(p1.chamadas * 1.1);
    // A decisão gravada carrega a comparação com os números das duas células.
    const comp = baseline.decisao.comparacoes.find(
      (x) => x.regime === 'um-efeito' && x.n === 400 && x.pool === 3 && x.coverage,
    );
    expect(comp).toBeDefined();
    expect(comp!.baseChamadas).toBe(p1.chamadas);
    expect(comp!.chamadas).toBe(p3.chamadas);
    expect(Math.abs(comp!.deltaDescobertaPp)).toBeLessThan(5);
  });
});

// ---------------------------------------------------------------------------
// 5. Decisão e default
// ---------------------------------------------------------------------------

describe('P3 — decisão com números e default preservado', () => {
  it('nenhum arranjo ganhou ≥ 5 p.p. sem elevar promoção falsa ⇒ NÃO ligar (default pool 1)', () => {
    const decisao = baseline.decisao;
    expect(decisao.ligar).toBe(false);
    expect(decisao.arranjo).toBeNull();
    expect(decisao.comparacoes.length).toBe(20); // (2 regimes × 2 n) × (5 arranjos além do default)
    expect(decisao.comparacoes.every((c) => c.elegivel === false)).toBe(true);
    const ganhoMax = Math.max(...decisao.comparacoes.map((c) => c.deltaDescobertaPp));
    expect(ganhoMax).toBeLessThan(5);
    // A decisão cita os números: baseline, maior ganho, H0 e custo.
    expect(decisao.motivo).toContain('NÃO ligar');
    expect(decisao.motivo).toContain('default pool 1');
    expect(decisao.motivo).toContain('descoberta');
    expect(decisao.motivo).toContain('chamadas/sessão');
    expect(decisao.motivo).toContain('H0');
    expect(baseline.leitura).toBe(decisao.motivo);
    // O critério pré-registrado está gravado no fixture.
    expect(decisao.criterio).toContain('≥ 5 p.p.');
    expect(decisao.criterio).toContain('H0 ≤ 5%');
  });

  it('sem rigor o default de paretoPool não muda: nenhum perfil liga o pool e o plano sem rigor é inativo', () => {
    // A decisão NÃO ligar deixou `src/engine/rigor.ts` intocado: nenhuma chave
    // de perfil aponta para o pool de Pareto.
    for (const meta of Object.values(RIGOR_KEY_META)) {
      expect(meta.path).not.toMatch(/pareto/i);
      expect(meta.label).not.toMatch(/pareto/i);
    }
    for (const profile of ['rapido', 'padrao', 'rigoroso', 'exaustivo'] as const) {
      expect(RIGOR_PROFILES_TABLE[profile].keys.some((k) => /pareto/i.test(k))).toBe(false);
    }
    // Sem `rigor` (e sem targetDeltaPp) o plano é inativo e o patch é vazio.
    const semRigor = resolveRigor({ mode: 'training', stages: 50 });
    expect(semRigor.active).toBe(false);
    expect(semRigor.apply).toEqual({});
  });

  it('o H0 máximo e a promoção falsa das células com efeito sustentam a decisão', () => {
    // Promoção falsa (variante nula) nos regimes com efeito também é ≤ 5%.
    for (const c of baseline.celulas) {
      expect(c.promocaoFalsa, paretoCellKey(c)).toBeLessThanOrEqual(PARETO_BANK_FALSE_PROMOTION_LIMIT);
    }
    // A maior descoberta entre arranjos, por (regime, n), empata com a do default.
    for (const regime of ['dois-efeitos', 'um-efeito'] as const) {
      for (const n of PARETO_BANK_NS) {
        const base = findCell(baseline.celulas, regime, n, 1, false);
        for (const pool of PARETO_BANK_POOLS) {
          for (const coverage of PARETO_BANK_COVERAGE) {
            const c = findCell(baseline.celulas, regime, n, pool, coverage);
            expect(Math.abs(c.descoberta - base.descoberta), paretoCellKey(c)).toBeLessThan(0.05);
          }
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Unidade do pool: amostragem por cobertura e alerta de ruído (n < 20)
// ---------------------------------------------------------------------------

describe('P3 — pool: cobertura exige n ≥ 20 e alerta de ruído do front', () => {
  it('n = 15 com 3 fatias: front de 2 especialistas incomparáveis é ruído (> 60% dos pares, n < 20)', () => {
    const entradas = [
      e('A', { A: 100, B: 50, C: 50 }),
      e('B', { A: 50, B: 100, C: 50 }),
    ];
    const d15 = paretoDiagnostics(entradas, 15);
    expect(d15).toMatchObject({ n: 15, frontSize: 2, nonDominatedPairFraction: 1, noiseAlert: true });
    expect(d15.n).toBeLessThan(PARETO_MIN_N);
    // Com n ≥ 20 o mesmo front não alerta (a amostra sustenta o front).
    expect(paretoDiagnostics(entradas, 25)).toMatchObject({ n: 25, noiseAlert: false });
    // Um front dominado (fração ≤ 60%) nunca alerta, mesmo com n < 20.
    const dominado = paretoDiagnostics(
      [e('topo', { A: 90, B: 90, C: 90 }), e('x', { A: 40, B: 10, C: 10 }), e('y', { A: 10, B: 40, C: 10 })],
      15,
    );
    expect(dominado.noiseAlert).toBe(false);
  });

  it('cobertura com empate no topo conta vitória para todos e nunca deixa o pai sumir', () => {
    const wins = coverageWins({ A: [1, 1, 0], B: [1, 1, 1] });
    expect(wins).toEqual({ A: 2, B: 3 });
    const pool = [e('A', { g: 10 }), e('B', { g: 10 })];
    const rng = lcg(7);
    for (let i = 0; i < 200; i += 1) {
      expect(['A', 'B']).toContain(pickParentByCoverage(pool, wins, rng)!.id);
    }
    // Sem vitória alguma: amostragem uniforme, o pai nunca some.
    const cont: Record<string, number> = { A: 0, B: 0 };
    for (let i = 0; i < 400; i += 1) cont[pickParentByCoverage(pool, {}, rng)!.id] += 1;
    expect(cont.A).toBeGreaterThan(100);
    expect(cont.B).toBeGreaterThan(100);
  });
});
