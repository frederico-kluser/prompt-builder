// D2 — teto de cenários por origem, âncora acima de 50, coerência de
// `config.stages` e amostragem da biblioteca: contrato puro (`stageCount.ts`,
// `scenarioSample.ts`) + parsers reais (arena-config@1 e RunConfig) + motores.
//
// Cenários de teste da D2 cobertos aqui: #1 (amostragem estratificada), #6
// (lista inline de 200 com/sem sampling.maxScenarios) e #7 (limite da aba na
// W1: aceita o config ancorado >50 e recomenda o terminal; o motor recusa >200).
// Os cenários de execução (treino 400 + holdout, orçamento, resume, NDJSON) e
// a medição n=400/1000 ficam em `test/d2-scale.test.ts`.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  MAX_SCENARIOS_MAX,
  MAX_SCENARIOS_MIN,
  SCENARIO_COUNT_ABSOLUTE_MAX,
  STAGE_COUNT_MAX,
  arenaScenarioPlan,
  arenaStageCountIssues,
  configuredMaxScenarios,
  librarySelectionIssues,
  missingAnchorIds,
  normalizeStageCount,
  resolveStageCount,
  scenarioSampleIssues,
  spaStageLimitMessage,
  stageCountIssues,
  stageHasAnchor,
  withStageCountInRange,
} from '../src/engine/stageCount.js';
import { sampleScenarioItems } from '../src/engine/scenarioSample.js';
import { parseArenaConfig, CONFIG_DOC_ANNEXES } from '../src/configFile.js';
import { parseArenaConfig as parseArenaConfigWeb } from '../web/src/engine/configFile.js';
import { parseRunConfig } from '../src/runConfigSchema.js';
import { arenaConfigToRunConfig } from '../src/arenaConfig.js';

const ARENA: Record<string, unknown> = {
  format: 'arena-config@1',
  mode: 'compare',
  theme: 'cenários em escala',
  models: { datagen: 'fake/gen', judges: ['fake/judge'], competitors: ['fake/a', 'fake/b'] },
};

/** Cenário inline ancorado (id + pergunta + âncora). */
function cenario(i: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `c${i}`,
    question: `Pergunta ${i}?`,
    productContext: 'Contexto de teste.',
    expected: 'ok',
    labelSet: ['ok', 'falha'],
    ...over,
  };
}

function lista(n: number, over: (i: number) => Record<string, unknown> = () => ({})): Record<string, unknown>[] {
  return Array.from({ length: n }, (_, i) => cenario(i, over(i)));
}

const RUN: Record<string, unknown> = {
  mode: 'compare',
  theme: 'cenários em escala',
  stages: 3,
  datagenModelId: 'fake/gen',
  judgeModelIds: ['fake/judge'],
  competitorModelIds: ['fake/a', 'fake/b'],
};

function seedSpecs(n: number, over: (i: number) => Record<string, unknown> = () => ({})): Record<string, unknown>[] {
  return Array.from({ length: n }, (_, i) => ({
    question: `Pergunta ${i}?`,
    productContext: 'Contexto de teste.',
    maxTokens: 100,
    expected: 'ok',
    labelSet: ['ok', 'falha'],
    origin: 'import',
    ...over(i),
  }));
}

describe('D2 — teto por origem e coerência de config.stages (fonte única)', () => {
  it('constantes documentadas: sintético 50, maxScenarios 51..5000, absoluto 5000', () => {
    expect(STAGE_COUNT_MAX).toBe(50);
    expect(MAX_SCENARIOS_MIN).toBe(51);
    expect(MAX_SCENARIOS_MAX).toBe(5000);
    expect(SCENARIO_COUNT_ABSOLUTE_MAX).toBe(5000);
    expect(CONFIG_DOC_ANNEXES).toEqual(expect.arrayContaining(['agent-docs/judge.md', 'agent-docs/rigor.md']));
  });

  it('normalizeStageCount continua clampando o SINTÉTICO em 1..50', () => {
    expect([0, -3, 0.4, 1, 2.5, 2.49, 50, 51, 1e9, Infinity].map(normalizeStageCount)).toEqual([
      1, 1, 1, 1, 3, 2, 50, 50, 50, 50,
    ]);
    expect(normalizeStageCount(Number.NaN)).toBe(1);
  });

  it('withStageCountInRange: lista pinada/seed ditam o tamanho (sem corte 50); sintético mantém 1..50', () => {
    const pinned120 = { stages: 50, customStages: Array.from({ length: 120 }, (_, i) => cenario(i)) };
    expect(withStageCountInRange(pinned120 as never).stages).toBe(120);
    const pinnedIgual = { stages: 120, customStages: Array.from({ length: 120 }, (_, i) => cenario(i)) };
    expect(withStageCountInRange(pinnedIgual as never)).toBe(pinnedIgual);

    // opts.pinnedStages (fatia de treino/holdout) vence customStages inteiro.
    const sessao = { stages: 400, customStages: Array.from({ length: 400 }, (_, i) => cenario(i)) };
    expect(withStageCountInRange(sessao as never, { pinnedStages: Array.from({ length: 280 }, (_, i) => cenario(i)) }).stages).toBe(280);

    // seed cobrindo o alvo: stages = tamanho do seed (o motor rodaria o seed inteiro).
    expect(withStageCountInRange({ stages: 50, scenarioSeed: seedSpecs(60) } as never).stages).toBe(60);
    // seed parcial (não cobre): sintético; stages fica o pedido (≤50).
    expect(withStageCountInRange({ stages: 30, scenarioSeed: seedSpecs(20) } as never).stages).toBe(30);

    // sintético fora da faixa: clamp + aviso honesto (comportamento antigo).
    const sint80 = { stages: 80 };
    expect(withStageCountInRange(sint80 as never).stages).toBe(50);
    expect(resolveStageCount(sint80).warning).toMatch(/fora da faixa \(inteiro 1–50\): usando 50/u);
    expect(resolveStageCount({ stages: 120, customStages: Array.from({ length: 120 }, (_, i) => cenario(i)) }).warning).toBeUndefined();

    // acima do teto absoluto: corte de defesa + aviso (sem "usando 50").
    const abs = resolveStageCount({
      stages: 6000,
      customStages: Array.from({ length: 6000 }, (_, i) => cenario(i)),
    });
    expect(abs.stages).toBe(5000);
    expect(abs.warning).toMatch(/teto absoluto de 5000/u);
  });

  it('stageHasAnchor: expected, reference textual ou verify[] de agente', () => {
    expect(stageHasAnchor({ expected: 'ok' })).toBe(true);
    expect(stageHasAnchor({ reference: '  gabarito  ' })).toBe(true);
    expect(stageHasAnchor({ reference: '   ' })).toBe(false);
    expect(stageHasAnchor({ agentTask: { verify: [{ cmd: 'true' }] } })).toBe(true);
    expect(stageHasAnchor({})).toBe(false);
    expect(missingAnchorIds([{ id: 'a', expected: 'ok' }, { id: 'sem' }, { question: 'q3' }])).toEqual(['sem', '#3']);
  });
});

describe('D2 — recusas de teto/âncora (RunConfig e arena-config@1)', () => {
  it('sintético: 50 passa; 51/60 recusa com a mensagem do teto sintético (mesmo com sampling.maxScenarios)', () => {
    expect(stageCountIssues({ stages: 50 })).toEqual([]);
    const i51 = stageCountIssues({ stages: 51 });
    expect(i51[0]).toMatchObject({ code: 'config.synthetic_stage_cap', path: 'stages', count: 51, max: 50 });
    expect(i51[0]!.message).toMatch(/Teto sintético de 50/u);
    // `sampling.maxScenarios` NÃO sobe o teto sintético.
    const i60 = stageCountIssues({ stages: 60, sampling: { maxScenarios: 400 } });
    expect(i60[0]).toMatchObject({ code: 'config.synthetic_stage_cap', count: 60 });
    expect(i60[0]!.message).toContain('NÃO sobe com sampling.maxScenarios');
    // seed parcial + datagen: 20 ancorados + 40 gerados = 60 → teto sintético.
    const mista = stageCountIssues({ stages: 60, scenarioSeed: seedSpecs(20) });
    expect(mista[0]).toMatchObject({ code: 'config.synthetic_stage_cap', count: 60 });
    expect(mista[0]!.message).toContain('40 gerado(s) pelo datagen');
  });

  it('lista inline: 50 sem âncora passa; 51 com 1 sem âncora → config.scenarios_not_anchored com o id', () => {
    const semUma = lista(51, (i) => (i === 7 ? { expected: undefined, labelSet: undefined } : {}));
    expect(stageCountIssues({ stages: 50, customStages: semUma.slice(0, 50) })).toEqual([]);
    const issues = stageCountIssues({ stages: 51, customStages: semUma });
    expect(issues[0]).toMatchObject({ code: 'config.scenarios_not_anchored', ids: ['c7'], count: 51 });
    expect(issues[0]!.message).toContain('c7');
    // A âncora é checada ANTES do teto: sem o campo, o erro é o de âncora.
    expect(stageCountIssues({ stages: 51, customStages: semUma })[0]!.code).toBe('config.scenarios_not_anchored');
    // ScenarioSeed é o dialeto inline do RunConfig: mesmas regras e ids (#n).
    const seedSem = seedSpecs(51, (i) => (i === 3 ? { expected: undefined, labelSet: undefined } : {}));
    const sIssues = stageCountIssues({ stages: 51, scenarioSeed: seedSem });
    expect(sIssues[0]).toMatchObject({ code: 'config.scenarios_not_anchored', ids: ['#4'] });
  });

  it('lista inline ancorada >50: exige sampling.maxScenarios; o campo libera até o valor e recusa acima dele', () => {
    const semCampo = stageCountIssues({ stages: 51, customStages: lista(51) });
    expect(semCampo[0]).toMatchObject({ code: 'config.scenarios_cap', path: 'sampling.maxScenarios' });
    expect(semCampo[0]!.message).toContain('sampling.maxScenarios: 51');
    expect(stageCountIssues({ stages: 51, customStages: lista(51), sampling: { maxScenarios: 51 } })).toEqual([]);
    expect(stageCountIssues({ stages: 200, customStages: lista(200), sampling: { maxScenarios: 200 } })).toEqual([]);
    const excede = stageCountIssues({ stages: 200, customStages: lista(200), sampling: { maxScenarios: 100 } });
    expect(excede[0]).toMatchObject({ code: 'config.scenarios_cap', max: 100, count: 200 });
    expect(excede[0]!.message).toMatch(/excede sampling\.maxScenarios \(100\)/u);
    // scenarioSeed: mesma regra (cobre o alvo).
    expect(stageCountIssues({ stages: 51, scenarioSeed: seedSpecs(51) })[0]!.code).toBe('config.scenarios_cap');
    expect(stageCountIssues({ stages: 51, scenarioSeed: seedSpecs(51), sampling: { maxScenarios: 51 } })).toEqual([]);
  });

  it('maxScenarios inválido fica para o zod (não acusa "sem o campo")', () => {
    expect(configuredMaxScenarios({ maxScenarios: 40 })).toBeUndefined();
    expect(configuredMaxScenarios({ maxScenarios: 5001 })).toBeUndefined();
    expect(configuredMaxScenarios({ maxScenarios: 400 })).toBe(400);
    // Pinned 60 + maxScenarios inválido (40): a checagem de teto pula e o zod recusa o campo.
    const raw = { ...RUN, stages: 60, sampling: { maxScenarios: 40 }, scenarioSeed: seedSpecs(60) };
    const p = parseRunConfig(raw);
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.code).not.toBe('config.scenarios_cap');
    expect(p.ok ? '' : p.error).toMatch(/sampling|maxScenarios/u);
  });

  it('lista inline (arena): exige âncora acima de 50 e sampling.maxScenarios para liberar', () => {
    const semUma = lista(51, (i) => (i === 7 ? { expected: undefined, labelSet: undefined } : {}));
    const a = parseArenaConfig({ ...ARENA, scenarios: semUma });
    expect(a.ok).toBe(false);
    if (!a.ok) {
      expect(a.code).toBe('config.scenarios_not_anchored');
      expect(a.error).toContain('c7');
      expect(a.stageIssues?.[0]).toMatchObject({ ids: ['c7'], count: 51 });
    }
    const semCampo = parseArenaConfig({ ...ARENA, scenarios: lista(51) });
    expect(semCampo.ok).toBe(false);
    if (!semCampo.ok) {
      expect(semCampo.code).toBe('config.scenarios_cap');
      expect(semCampo.error).toContain('sampling.maxScenarios');
    }
    const comCampo = parseArenaConfig({ ...ARENA, scenarios: lista(200), sampling: { maxScenarios: 200 } });
    expect(comCampo.ok, comCampo.ok ? '' : comCampo.error).toBe(true);
    if (comCampo.ok) {
      const conv = arenaConfigToRunConfig(comCampo.config);
      expect(conv.ok, conv.ok ? '' : conv.error).toBe(true);
      if (conv.ok) {
        expect(conv.config.stages).toBe(200);
        expect(conv.config.scenarioSeed).toHaveLength(200);
        expect(conv.config.sampling).toEqual({ maxScenarios: 200 });
      }
    }
    const acima = parseArenaConfig({ ...ARENA, scenarios: lista(200), sampling: { maxScenarios: 199 } });
    expect(acima.ok).toBe(false);
    if (!acima.ok) expect(acima.code).toBe('config.scenarios_cap');
  });

  it('datagen pedindo 60: recusa com a mensagem do teto sintético (arena e RunConfig)', () => {
    const arena = parseArenaConfig({ ...ARENA, stages: 60 });
    expect(arena.ok).toBe(false);
    if (!arena.ok) {
      expect(arena.code).toBe('config.synthetic_stage_cap');
      expect(arena.error).toMatch(/Teto sintético de 50/u);
    }
    const run = parseRunConfig({ ...RUN, stages: 60 });
    expect(run.ok).toBe(false);
    if (!run.ok) {
      expect(run.code).toBe('config.synthetic_stage_cap');
      expect(run.error).toMatch(/Teto sintético de 50/u);
    }
    // Inline curto + stages 60 também é datagen acima do teto (40 gerados).
    const mista = parseArenaConfig({ ...ARENA, stages: 60, scenarios: lista(20) });
    expect(mista.ok).toBe(false);
    if (!mista.ok) {
      expect(mista.code).toBe('config.synthetic_stage_cap');
      expect(mista.error).toContain('40 gerado(s) pelo datagen');
    }
  });

  it('RunConfig cru: customStages 120 ancorados recusam sem o campo e passam com sampling.maxScenarios', () => {
    const custom = seedSpecs(120).map(({ origin: _o, ...rest }) => rest);
    const sem = parseRunConfig({ ...RUN, stages: 120, customStages: custom });
    expect(sem.ok).toBe(false);
    if (!sem.ok) expect(sem.code).toBe('config.scenarios_cap');
    const com = parseRunConfig({ ...RUN, stages: 120, customStages: custom, sampling: { maxScenarios: 120 } });
    expect(com.ok, com.ok ? '' : com.error).toBe(true);
    if (com.ok) expect(com.config.stages).toBe(120);
    // scenarioSeed cobrindo o alvo é coerente: stages = tamanho da lista.
    const seed = parseRunConfig({ ...RUN, stages: 50, scenarioSeed: seedSpecs(60), sampling: { maxScenarios: 60 } });
    expect(seed.ok, seed.ok ? '' : seed.error).toBe(true);
    if (seed.ok) expect(seed.config.stages).toBe(60);
  });

  it('biblioteca: seleção >50 roda sem o campo; com o campo não pode exceder; absoluto 5000; âncora acima de 50', () => {
    const sel = (n: number, semAncora = -1) =>
      Array.from({ length: n }, (_, i) => ({ id: `b${i}`, ...(i === semAncora ? {} : { expected: 'ok' }) }));
    expect(librarySelectionIssues({ selected: sel(50) })).toEqual([]);
    expect(librarySelectionIssues({ selected: sel(120) })).toEqual([]); // biblioteca = seleção inteira sem campo
    expect(librarySelectionIssues({ selected: sel(120), maxScenarios: 200 })).toEqual([]);
    const cap = librarySelectionIssues({ selected: sel(120), maxScenarios: 100 });
    expect(cap[0]).toMatchObject({ code: 'config.scenarios_cap', max: 100, count: 120 });
    expect(cap[0]!.message).toMatch(/seleção da biblioteca \(120/u);
    const abs = librarySelectionIssues({ selected: sel(5001) });
    expect(abs[0]).toMatchObject({ code: 'config.scenarios_cap', max: 5000 });
    const anchor = librarySelectionIssues({ selected: sel(51, 4) });
    expect(anchor[0]).toMatchObject({ code: 'config.scenarios_not_anchored', ids: ['b4'], count: 51 });
  });

  it('scenarios.sample: size 400 contra maxScenarios 200 (e absoluto 5000)', () => {
    expect(scenarioSampleIssues({ size: 400 }, undefined)).toEqual([]);
    expect(scenarioSampleIssues({ size: 400 }, 400)).toEqual([]);
    const cap = scenarioSampleIssues({ size: 400 }, 200);
    expect(cap[0]).toMatchObject({ code: 'config.scenarios_cap', count: 400, max: 200 });
    expect(cap[0]!.message).toMatch(/scenarios\.sample\.size \(400\)/u);
    expect(scenarioSampleIssues({ size: 5001 }, undefined)[0]!.code).toBe('config.scenarios_cap');
    // No parser: sample 400 com max 200 é recusado; sem o campo é aceito.
    const base = { ...ARENA, scenarios: { from: 'library', profile: 'p', sample: { size: 400 } } };
    expect(parseArenaConfig(base).ok).toBe(true);
    const comMax = parseArenaConfig({ ...base, sampling: { maxScenarios: 200 } });
    expect(comMax.ok).toBe(false);
    if (!comMax.ok) expect(comMax.code).toBe('config.scenarios_cap');
  });

  it('arenaScenarioPlan reconhece inline/biblioteca/sintético e a SPA aceita >50 com recomendação de terminal (W1)', () => {
    expect(arenaScenarioPlan({ mode: 'training' })).toMatchObject({ kind: 'synthetic', count: 10 });
    expect(arenaScenarioPlan({ mode: 'compare' })).toMatchObject({ kind: 'synthetic', count: 5 });
    expect(arenaScenarioPlan({ mode: 'compare', scenarios: lista(200) })).toMatchObject({ kind: 'inline', count: 200 });
    expect(arenaScenarioPlan({ mode: 'compare', scenarios: lista(20), stages: 60 })).toMatchObject({ kind: 'synthetic', count: 60 });
    expect(
      arenaScenarioPlan({ mode: 'compare', scenarios: { from: 'library', profile: 'p' }, sampling: { maxScenarios: 400 } }),
    ).toMatchObject({ kind: 'library', count: 400 });

    // W1: o config ancorado de 400 é VÁLIDO (o formulário aceita e recomenda o
    // terminal; a aba executa até 200 — quem recusa no navegador é o motor).
    const spa400 = parseArenaConfigWeb({ ...ARENA, scenarios: lista(400), sampling: { maxScenarios: 400 } });
    expect(spa400.ok).toBe(true);
    if (spa400.ok) {
      const aviso = (spa400.warnings ?? []).join('\n');
      expect(aviso).toMatch(/aba|navegador/u);
      expect(aviso).toContain('400');
      expect(aviso).toMatch(/terminal/u);
      expect(aviso).toContain('prompt-builder');
    }
    const spaLib = parseArenaConfigWeb({
      ...ARENA,
      scenarios: { from: 'library', profile: 'p', sample: { size: 400 } },
    });
    expect(spaLib.ok).toBe(true);
    if (spaLib.ok) {
      const aviso = (spaLib.warnings ?? []).join('\n');
      expect(aviso).toContain('400');
      expect(aviso).toMatch(/terminal/u);
    }
    // Acima do teto da aba o config continua válido; abaixo, segue como antes.
    expect(parseArenaConfigWeb({ ...ARENA, scenarios: lista(20) }).ok).toBe(true);
    expect(parseArenaConfigWeb({ ...ARENA, scenarios: lista(150), sampling: { maxScenarios: 150 } }).ok).toBe(true);
    // Recusas D2 seguem de pé na SPA: sintético 60 (datagen) e ancorado >50 sem
    // âncora são recusados antes de qualquer execução.
    const sint60 = parseArenaConfigWeb({ ...ARENA, stages: 60, scenarios: undefined });
    expect(sint60.ok).toBe(false);
    if (!sint60.ok) expect(sint60.error).toMatch(/Teto sintético de 50/u);
    const semAncora = parseArenaConfigWeb({
      ...ARENA,
      scenarios: lista(60, () => ({ expected: undefined, labelSet: undefined })),
      sampling: { maxScenarios: 60 },
    });
    expect(semAncora.ok).toBe(false);
    if (!semAncora.ok) expect(semAncora.code).toBe('config.scenarios_not_anchored');
    // O Node aceita os mesmos configs (é o caminho para centenas).
    expect(parseArenaConfig({ ...ARENA, scenarios: lista(400), sampling: { maxScenarios: 400 } }).ok).toBe(true);
    expect(spaStageLimitMessage(400)).toMatch(/aba|terminal/u);
  });
});

// ---------------------------------------------------------------------------
// Cenário 1 — biblioteca com 1.000 itens, sample.size 400, stratifyBy dimensionTags
// ---------------------------------------------------------------------------

function itensBiblioteca(): {
  id: string;
  expected: string;
  tier: string;
  dimensionTags: string[];
  reference: string;
  question: string;
  productContext: string;
  maxTokens: number;
}[] {
  const fatias: [string, number][] = [
    ['a', 400],
    ['b', 300],
    ['c', 200],
    ['d', 100],
  ];
  const out = [];
  let n = 0;
  for (const [tag, qtd] of fatias) {
    for (let k = 0; k < qtd; k += 1) {
      out.push({
        id: `item-${String(n).padStart(4, '0')}`,
        expected: 'ok',
        tier: 'mft',
        dimensionTags: [tag],
        reference: 'gabarito',
        question: `Pergunta ${n} [${tag}]`,
        productContext: 'Contexto.',
        maxTokens: 100,
      });
      n += 1;
    }
  }
  return out;
}

describe('D2 cenário 1 — scenarios.sample determinístico e estratificado', () => {
  const itens = itensBiblioteca();

  it('1.000 itens, size 400, stratifyBy dimensionTags: 400 itens e proporção por fatia preservada (±1)', () => {
    const r = sampleScenarioItems(itens, { size: 400, stratifyBy: 'dimensionTags', seed: 7 });
    expect(r.selected).toHaveLength(400);
    expect(r.population).toBe(1000);
    const porFatia = Object.fromEntries(r.strata.map((s) => [s.key, s.selected]));
    expect(porFatia).toEqual({ a: 160, b: 120, c: 80, d: 40 });
    for (const s of r.strata) {
      const esperado = (400 * s.population) / 1000;
      expect(Math.abs(s.selected - esperado), s.key).toBeLessThanOrEqual(1);
    }
    // Contagem real nos itens sorteados (não só no relatório).
    const contagem = Object.fromEntries(
      ['a', 'b', 'c', 'd'].map((t) => [t, r.selected.filter((x) => x.dimensionTags.includes(t)).length]),
    );
    expect(contagem).toEqual({ a: 160, b: 120, c: 80, d: 40 });
    // Determinações: mesma seed ⇒ mesmos ids E mesma ordem; outra seed ⇒ outra amostra.
    const a = sampleScenarioItems(itens, { size: 400, stratifyBy: 'dimensionTags', seed: 7 });
    const b = sampleScenarioItems(itens, { size: 400, stratifyBy: 'dimensionTags', seed: 7 });
    const c = sampleScenarioItems(itens, { size: 400, stratifyBy: 'dimensionTags', seed: 8 });
    expect(a.selected.map((x) => x.id)).toEqual(b.selected.map((x) => x.id));
    expect(new Set(a.selected.map((x) => x.id)).size).toBe(400);
    expect(a.selected.map((x) => x.id)).not.toEqual(c.selected.map((x) => x.id));
    // A amostra é um subconjunto (nunca inventa item) e não repete id.
    expect(new Set(a.selected.map((x) => x.id)).size).toBe(400);
    expect(a.selected.every((x) => itens.some((i) => i.id === x.id))).toBe(true);
    // População/ordem de entrada não muda o resultado (ordem canônica por id).
    const invertidos = [...itens].reverse();
    expect(sampleScenarioItems(invertidos, { size: 400, stratifyBy: 'dimensionTags', seed: 7 }).selected.map((x) => x.id)).toEqual(
      a.selected.map((x) => x.id),
    );
  });

  it("stratifyBy 'label' preserva a proporção de rótulos; 'tier' usa o tier; default é dimensionTags", () => {
    const comRotulos = itens.map((it, i) => ({ ...it, expected: i % 5 === 0 ? 'falha' : 'ok' }));
    const r = sampleScenarioItems(comRotulos, { size: 200, stratifyBy: 'label', seed: 3 });
    expect(r.selected).toHaveLength(200);
    // 200/1000 = 1/5 → 40 itens de 'falha' (cota exata 40; ±1).
    const falhas = r.selected.filter((x) => x.expected === 'falha').length;
    expect(Math.abs(falhas - 40)).toBeLessThanOrEqual(1);
    const porTier = sampleScenarioItems(itens, { size: 100, stratifyBy: 'tier', seed: 3 });
    expect(porTier.strata).toEqual([{ key: 'mft', population: 1000, selected: 100 }]);
    // Default = dimensionTags (mesma amostra que pedir dimensionTags explicitamente).
    const d1 = sampleScenarioItems(itens, { size: 50, seed: 9 });
    const d2 = sampleScenarioItems(itens, { size: 50, seed: 9, stratifyBy: 'dimensionTags' });
    expect(d1.selected.map((x) => x.id)).toEqual(d2.selected.map((x) => x.id));
    expect(d1.stratifyBy).toBe('dimensionTags');
  });

  it('size ≥ população devolve a biblioteca inteira (ordenada por id); size inválido lança', () => {
    const r = sampleScenarioItems(itens.slice(0, 10), { size: 400, seed: 1 });
    expect(r.selected.map((x) => x.id)).toEqual([...itens.slice(0, 10)].map((x) => x.id).sort());
    expect(() => sampleScenarioItems(itens, { size: 0 })).toThrow(RangeError);
    expect(() => sampleScenarioItems(itens, { size: 5001 })).toThrow(RangeError);
    expect(() => sampleScenarioItems(itens, { size: 10, stratifyBy: 'outro' as never })).toThrow(/stratifyBy/u);
  });
});

// ---------------------------------------------------------------------------
// Motores — coerência de config.stages com lista pinada (sem corte/aviso 50)
// ---------------------------------------------------------------------------

import { createGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import { runToCompletion as runNode } from '../src/orchestrator.js';
import { runToCompletion as runWeb } from '../web/src/engine/orchestrator.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { catalogItem, fakeOpenRouter, noSleep } from './fakeOpenRouter.js';
import type { RunConfig, RunRecord } from '../src/types.js';

vi.mock('../web/src/engine/storage', () => ({
  saveRun: async () => true,
  saveSession: async () => true,
  loadRun: async () => null,
  loadSession: async () => null,
  listRuns: async () => [],
  listSessions: async () => [],
}));

describe('D2 — config.stages coerente nos motores (lista pinada >50 sem "usando 50")', () => {
  let anterior: OpenRouterGateway | undefined;
  let dir = '';
  let dirAnterior = '';
  let silencio: Array<{ mockRestore(): void }> = [];
  const KEY = 'sk-or-v1-fake-key-para-teste-0000000000';
  const MODELOS = ['fake/gen', 'fake/judge', 'fake/ref', 'fake/a', 'fake/b'];

  beforeEach(() => {
    dirAnterior = getDataDir();
    dir = mkdtempSync(path.join(tmpdir(), 'pb-d2-coerencia-'));
    setDataDir(dir);
    silencio = (['log', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
  });
  afterEach(() => {
    if (anterior) setDefaultGateway(anterior);
    anterior = undefined;
    setDataDir(dirAnterior);
    rmSync(dir, { recursive: true, force: true });
    silencio.forEach((s) => s.mockRestore());
  });

  function comFake() {
    const f = fakeOpenRouter({ catalog: MODELOS.map((id) => catalogItem(id, 1e-9, 1e-9)) });
    anterior ??= setDefaultGateway(createGateway({ fetch: f.fetch, sleep: noSleep }));
    return f;
  }

  const custom120 = () =>
    Array.from({ length: 120 }, (_, i) => ({
      question: `Pergunta ${i}?`,
      productContext: 'Contexto.',
      maxTokens: 100,
      expected: 'ok',
      labelSet: ['ok', 'falha'],
      origin: 'import' as const,
    }));

  const cfgPinned: RunConfig = {
    mode: 'compare',
    theme: 'coerencia',
    stages: 50, // o número ERRADO que os leitores herdavam antes
    datagenModelId: 'fake/gen',
    judgeModelIds: ['fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: true,
    competitorModelIds: ['fake/a', 'fake/b'],
    customStages: custom120(),
    sampling: { maxScenarios: 120 },
  } as RunConfig;

  for (const [nome, run] of [
    ['Node', (c: RunConfig) => runNode(c, KEY, {}) as Promise<RunRecord>],
    ['SPA', (c: RunConfig) => runWeb(c as never, KEY, {}) as unknown as Promise<RunRecord>],
  ] as const) {
    it(`${nome}: lista pinada de 120 grava config.stages=120, 120 slots e NÃO avisa "usando 50"`, async () => {
      const f = comFake();
      const erros: string[] = [];
      const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
        erros.push(a.map(String).join(' '));
      });
      try {
        // Orçamento ínfimo corta na porta G1 (nada gasto) — slots e config já nasceram.
        const rec = await run({ ...cfgPinned, budgetUsd: 1e-9 });
        expect(rec.config.stages).toBe(120);
        expect(erros.join('\n')).not.toMatch(/usando 50/u);
        if (nome === 'SPA' && rec.status === 'error') {
          // D2 (até a W1): a SPA recusa >50 ANTES da rede, com erro claro e
          // zero chamadas. Se a W1 subir o teto da aba (≥120), cai no ramo
          // abaixo (mesmo caminho do Node); a W1 ajusta este assert.
          expect(rec.error ?? '').toMatch(/SPA|W1|mais de 50|cenários/u);
          expect(f.chatRequests()).toEqual([]);
        } else {
          expect(rec.stages).toHaveLength(120);
          expect(rec.stoppedReason).toBe('budget');
          expect(f.chatRequests()).toEqual([]);
        }
      } finally {
        spy.mockRestore();
      }
    });
  }

  it('sintético fora da faixa (80) continua clampando em 50 com aviso honesto (comportamento antigo)', async () => {
    comFake();
    const rec = await runNode(
      {
        mode: 'compare',
        theme: 'sintetico',
        stages: 80,
        datagenModelId: 'fake/gen',
        judgeModelIds: ['fake/judge'],
        referenceModelId: 'fake/ref',
        referenceJudging: true,
        competitorModelIds: ['fake/a', 'fake/b'],
        budgetUsd: 1e-9,
      } as RunConfig,
      KEY,
      {},
    );
    expect(rec.config.stages).toBe(50);
    expect(rec.stages).toHaveLength(50);
  });
});
