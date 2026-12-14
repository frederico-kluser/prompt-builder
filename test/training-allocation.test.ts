// P4 — ALOCAÇÃO ADAPTATIVA DE TÉCNICAS (ROADMAP §7, task P4).
//
// Cobre os critérios de aceite e cenários de teste da P4:
//   1. técnica `T` com 4 sucessos em 5 e as demais com 0 em 3 ⇒ `T` entra na
//      MAIORIA dos sorteios de 6 vagas;
//   2. técnica nunca testada aparece pelo menos uma vez em 3 iterações
//      (exploração mínima; 19 técnicas × 6 vagas ⇒ todas em 4 iterações);
//   3. `allocation: 'rotation'` ⇒ sequência idêntica à de `main`
//      (`techniquesForIteration`), com a mesma seed/iteração/vagas;
//   4. arquivo de estatísticas de outro modelo/perfil ⇒ ignorado, com aviso;
//   • mesma seed ⇒ mesma sequência de sorteios; contagens carregadas entram no
//     Beta; sucesso = ganho pontual acima do ruído medido (F3);
//   • record guarda sucessos/fracassos por técnica;
//   • arquivo `technique-stats@1` por chave modelo+perfil (parse/serialize,
//     merge preservando outros registros).
//
// Testes PUROS do módulo `src/engine/training/allocation.ts` + política de
// escolha em `trainingPolicy.ts`. A sessão real (trainer → gate) está em
// `test/optimizer-bench-p4.test.ts` (banco da V1 com 1 técnica útil entre 19).

import { describe, expect, it } from 'vitest';
import {
  ALLOCATION_DEFAULT,
  ALLOCATION_EXPLORATION_WINDOW,
  ALLOCATION_FALLBACK_SIGMA_D,
  TECHNIQUE_STATS_FORMAT,
  allocateSourceSlots,
  allocationArmKey,
  applyAllocationOutcomes,
  betaDraw,
  buildTechniqueStatsEntry,
  emptyAllocationState,
  explorationSlotsFor,
  explorationWindowFor,
  markAllocationSelection,
  noiseThresholdPp,
  outcomeFromEvidence,
  parseTechniqueStatsFile,
  resolveTechniqueStats,
  selectAdaptiveTechniques,
  serializeTechniqueStatsFile,
  sourceArmKey,
  techniqueStatsKey,
  techniqueStatsPartsForConfig,
  thompsonDraws,
  upsertTechniqueStatsEntry,
  type TechniqueAllocationRecord,
} from '../src/engine/training/allocation.js';
import {
  allocationModeOf,
  allocationRecordEnabled,
  selectIterationTechniques,
  techniqueStatsPathOf,
  techniquesForIteration,
} from '../src/engine/trainingPolicy.js';

const SEM_RUIDO = { sigmaD: 0.5, source: 'fallback' as const };
const SEM_RUIDO_FINO = { sigmaD: 0.25, source: 'measured' as const };

/** Técnicas de teste com ids legíveis. */
function ids(n: number, prefixo = 't'): string[] {
  return Array.from({ length: n }, (_, i) => `${prefixo}${i}`);
}

function estadoCom(contas: Record<string, { successes: number; failures: number }>): TechniqueAllocationRecord {
  const byTechnique: TechniqueAllocationRecord['byTechnique'] = {};
  for (const [arm, c] of Object.entries(contas)) {
    byTechnique[arm] = { successes: c.successes, failures: c.failures, selections: 0 };
  }
  return emptyAllocationState({ allocation: 'adaptive', noise: SEM_RUIDO, byTechnique });
}

// ---------------------------------------------------------------------------
// 1. Sorteio Thompson: determinismo e cenário 1
// ---------------------------------------------------------------------------

describe('P4 — Thompson sampling determinístico por seed', () => {
  it('mesma seed/iteração e mesmas contagens ⇒ os MESMOS sorteios; seed diferente ⇒ outros', () => {
    const arms = [
      { arm: 'cot', successes: 2, failures: 1 },
      { arm: 'format', successes: 0, failures: 3 },
      { arm: 'persona', successes: 1, failures: 0 },
    ];
    const a = thompsonDraws(arms, 12345, 0);
    const b = thompsonDraws(arms, 12345, 0);
    expect(b).toEqual(a);
    const c = thompsonDraws(arms, 999, 0);
    expect(Object.keys(c)).toEqual(['cot', 'format', 'persona']);
    expect(c).not.toEqual(a);
    // Iteração diferente muda o fluxo do PRNG.
    expect(thompsonDraws(arms, 12345, 1)).not.toEqual(a);
    // Valores em (0, 1).
    for (const v of Object.values(a)) {
      expect(v).toBeGreaterThan(0);
      expect(v).toBeLessThan(1);
    }
  });

  it('betaDraw: Beta(1,1) é uniforme e Beta(alto,baixo) tende a 1', () => {
    let semente = 7;
    const rng = () => {
      semente = (semente * 1103515245 + 12345) % 2147483648;
      return semente / 2147483648;
    };
    const uniformes = Array.from({ length: 2000 }, () => betaDraw(0, 0, rng));
    const media = uniformes.reduce((s, x) => s + x, 0) / uniformes.length;
    expect(media).toBeGreaterThan(0.45);
    expect(media).toBeLessThan(0.55);
    const vitoriosos = Array.from({ length: 2000 }, () => betaDraw(9, 0, rng));
    const mediaVit = vitoriosos.reduce((s, x) => s + x, 0) / vitoriosos.length;
    expect(mediaVit).toBeGreaterThan(0.85);
    const derrotados = Array.from({ length: 2000 }, () => betaDraw(0, 9, rng));
    const mediaDer = derrotados.reduce((s, x) => s + x, 0) / derrotados.length;
    expect(mediaDer).toBeLessThan(0.15);
  });

  it('mesma seed ⇒ mesma sequência de sorteios em iterações sucessivas', () => {
    const tecnicas = ids(10);
    let s1 = estadoCom({});
    let s2 = estadoCom({});
    const seq1: string[][] = [];
    const seq2: string[][] = [];
    for (let i = 0; i < 3; i += 1) {
      const r1 = selectAdaptiveTechniques({ techniqueIds: tecnicas, iteration: i, seed: 42, slots: 4, state: s1 });
      const r2 = selectAdaptiveTechniques({ techniqueIds: tecnicas, iteration: i, seed: 42, slots: 4, state: s2 });
      expect(r2.techniques).toEqual(r1.techniques);
      seq1.push(r1.techniques);
      seq2.push(r2.techniques);
      s1 = applyAllocationOutcomes(markAllocationSelection(s1, { iteration: i, techniques: r1.techniques }), i, [
        { arm: r1.techniques[0], gainPp: 25, pairs: 30 },
        { arm: r1.techniques[1], gainPp: -5, pairs: 30 },
      ]);
      s2 = applyAllocationOutcomes(markAllocationSelection(s2, { iteration: i, techniques: r2.techniques }), i, [
        { arm: r2.techniques[0], gainPp: 25, pairs: 30 },
        { arm: r2.techniques[1], gainPp: -5, pairs: 30 },
      ]);
    }
    expect(seq2).toEqual(seq1);
  });
});

describe('P4 — cenário 1: técnica com 4 sucessos em 5 vs demais com 0 em 3', () => {
  it('`T` entra na MAIORIA dos sorteios de 6 vagas', () => {
    const tecnicas = ['T', ...ids(9, 'n')];
    const estado = estadoCom({
      T: { successes: 4, failures: 1 },
      ...Object.fromEntries(ids(9, 'n').map((id) => [id, { successes: 0, failures: 3 }])),
    });
    let comT = 0;
    const rodadas = 200;
    for (let seed = 1; seed <= rodadas; seed += 1) {
      const r = selectAdaptiveTechniques({ techniqueIds: tecnicas, iteration: 0, seed, slots: 6, state: estado });
      expect(r.techniques).toHaveLength(6);
      expect(new Set(r.techniques).size).toBe(6);
      if (r.techniques.includes('T')) comT += 1;
    }
    expect(comT / rodadas, `T entrou em ${comT}/${rodadas} sorteios`).toBeGreaterThan(0.5);
    // Com prior forte, T também domina o primeiro lugar do sorteio.
    let primeiro = 0;
    for (let seed = 1; seed <= rodadas; seed += 1) {
      const r = selectAdaptiveTechniques({ techniqueIds: tecnicas, iteration: 0, seed, slots: 6, state: estado });
      if (r.techniques[0] === 'T') primeiro += 1;
    }
    expect(primeiro / rodadas).toBeGreaterThan(0.5);
  });
});

// ---------------------------------------------------------------------------
// 2. Exploração mínima (cenário 2)
// ---------------------------------------------------------------------------

describe('P4 — cenário 2: exploração mínima', () => {
  it('técnica nunca testada aparece em até 3 iterações (janela N = 3)', () => {
    const testadas = ids(9, 'v');
    const tecnicas = [...testadas, 'nova'];
    let estado = estadoCom({
      ...Object.fromEntries(testadas.map((id) => [id, { successes: 2, failures: 0 }])),
      // a técnica nova não tem contagem alguma
    });
    const vistas = new Set<string>();
    for (let i = 0; i < ALLOCATION_EXPLORATION_WINDOW; i += 1) {
      const r = selectAdaptiveTechniques({ techniqueIds: tecnicas, iteration: i, seed: 7, slots: 6, state: estado });
      for (const t of r.techniques) vistas.add(t);
      estado = markAllocationSelection(estado, { iteration: i, techniques: r.techniques });
      // dá sucesso às testadas para reforçar o contraste
      estado = applyAllocationOutcomes(
        estado,
        i,
        r.techniques.map((arm) => ({ arm, gainPp: arm === 'nova' ? 0 : 30, pairs: 30 })),
      );
    }
    expect(vistas.has('nova')).toBe(true);
  });

  it('toda técnica habilitada é sorteada ao menos 1× em 3 iterações quando cabe (8 técnicas, 6 vagas)', () => {
    const tecnicas = ids(8);
    let estado = emptyAllocationState({ allocation: 'adaptive', noise: SEM_RUIDO });
    const vistas = new Set<string>();
    for (let i = 0; i < ALLOCATION_EXPLORATION_WINDOW; i += 1) {
      const r = selectAdaptiveTechniques({ techniqueIds: tecnicas, iteration: i, seed: 11, slots: 6, state: estado });
      for (const t of r.techniques) vistas.add(t);
      estado = markAllocationSelection(estado, { iteration: i, techniques: r.techniques });
    }
    expect([...vistas].sort()).toEqual([...tecnicas].sort());
  });

  it('19 técnicas × 6 vagas ⇒ todas em 4 iterações (= ceil(19/6); nunca pior que o rodízio)', () => {
    const tecnicas = ids(19);
    expect(explorationWindowFor(19, 6)).toBe(4);
    expect(explorationWindowFor(8, 6)).toBe(ALLOCATION_EXPLORATION_WINDOW);
    expect(explorationWindowFor(16, 6)).toBe(3);
    expect(explorationWindowFor(18, 6)).toBe(3);
    expect(explorationWindowFor(24, 6)).toBe(4);
    expect(explorationSlotsFor(6)).toBe(5);
    expect(explorationSlotsFor(6, 18)).toBe(6);
    expect(explorationSlotsFor(6, 19)).toBe(5);
    expect(explorationSlotsFor(6, 24)).toBe(6);
    expect(explorationSlotsFor(12)).toBe(10);
    expect(explorationSlotsFor(1)).toBe(1);
    let estado = emptyAllocationState({ allocation: 'adaptive', noise: SEM_RUIDO });
    const vistas = new Set<string>();
    for (let i = 0; i < 4; i += 1) {
      const r = selectAdaptiveTechniques({ techniqueIds: tecnicas, iteration: i, seed: 3, slots: 6, state: estado });
      for (const t of r.techniques) vistas.add(t);
      estado = markAllocationSelection(estado, { iteration: i, techniques: r.techniques });
    }
    expect([...vistas].sort()).toEqual([...tecnicas].sort());
  });

  it('garantia de janela: toda técnica aparece em TODO intervalo de W iterações (simulação semeada)', () => {
    const casos: Array<[number, number]> = [
      [8, 6],
      [10, 6],
      [15, 6],
      [18, 6],
      [19, 6],
      [24, 6],
      [9, 4],
      [19, 12],
    ];
    for (const [len, slots] of casos) {
      const W = explorationWindowFor(len, slots);
      const tecnicas = ids(len);
      for (const seed of [1, 2, 3, 4, 5]) {
        let estado = emptyAllocationState({ allocation: 'adaptive', noise: SEM_RUIDO });
        const hist: string[][] = [];
        for (let i = 0; i < W * 4; i += 1) {
          const r = selectAdaptiveTechniques({ techniqueIds: tecnicas, iteration: i, seed, slots, state: estado });
          expect(r.techniques).toHaveLength(slots);
          expect(new Set(r.techniques).size).toBe(slots);
          hist.push(r.techniques);
          estado = markAllocationSelection(estado, { iteration: i, techniques: r.techniques });
          // Recompensas pseudoaleatórias (algumas técnicas "boas") — o que importa
          // aqui é a COBERTURA: a exploração tem de segurar a janela mesmo com
          // o Thompson puxando sempre as mesmas vencedoras.
          const raw = r.techniques.map((arm, k) => {
            const bom = (Number(arm.slice(1)) + i * 3 + k) % 5 === 0;
            return { arm, gainPp: bom ? 30 : (i * 7 + k * 3 + seed) % 11, pairs: 25 };
          });
          estado = applyAllocationOutcomes(estado, i, raw);
        }
        for (let inicio = 0; inicio + W <= hist.length; inicio += 1) {
          const janela = new Set<string>();
          for (let k = inicio; k < inicio + W; k += 1) for (const t of hist[k]) janela.add(t);
          expect(janela.size, `len=${len} slots=${slots} W=${W} seed=${seed} janela@${inicio}`).toBe(len);
        }
      }
    }
  });

  it('nunca testada tem prioridade sobre as que já venceram a janela', () => {
    const tecnicas = ['velha', 'nova', ...ids(8, 'x')];
    const estado = estadoCom({
      velha: { successes: 5, failures: 0 },
      ...Object.fromEntries(ids(8, 'x').map((id) => [id, { successes: 1, failures: 0 }])),
    });
    // Aplica seleções em iterações anteriores (janela vencida para todas).
    let e = estado;
    for (let i = 0; i < 3; i += 1) e = markAllocationSelection(e, { iteration: i, techniques: ['velha', ...ids(8, 'x')] });
    const r = selectAdaptiveTechniques({ techniqueIds: tecnicas, iteration: 3, seed: 5, slots: 2, state: e });
    expect(r.techniques).toContain('nova');
    expect(r.mandatory).toContain('nova');
  });
});

// ---------------------------------------------------------------------------
// 3. Ruído medido (F3) → sucesso/fracasso
// ---------------------------------------------------------------------------

describe('P4 — sucesso = ganho pontual acima do ruído medido (F3)', () => {
  it('noiseThresholdPp = 100·σd/√pares; sem par não há limiar finito', () => {
    expect(noiseThresholdPp(0.5, 25)).toBeCloseTo(10, 12);
    expect(noiseThresholdPp(0.25, 100)).toBeCloseTo(2.5, 12);
    expect(noiseThresholdPp(0, 25)).toBe(0);
    expect(noiseThresholdPp(0.5, 0)).toBe(Number.POSITIVE_INFINITY);
    expect(noiseThresholdPp(0.5, -3)).toBe(Number.POSITIVE_INFINITY);
    // σd inválido cai na tabela (0,5).
    expect(noiseThresholdPp(Number.NaN, 25)).toBeCloseTo(10, 12);
    expect(ALLOCATION_FALLBACK_SIGMA_D).toBe(0.5);
  });

  it('outcomeFromEvidence: ganho > limiar = sucesso; igual/abaixo = fracasso; sem par = descartado', () => {
    const ruido = { sigmaD: 0.5 };
    // n = 25 ⇒ limiar 10 p.p.
    expect(outcomeFromEvidence({ arm: 'cot', gainPp: 10.5, pairs: 25 }, ruido)).toMatchObject({
      arm: 'cot',
      success: true,
      pairs: 25,
      thresholdPp: 10,
    });
    expect(outcomeFromEvidence({ arm: 'cot', gainPp: 10, pairs: 25 }, ruido)).toMatchObject({ success: false });
    expect(outcomeFromEvidence({ arm: 'cot', gainPp: 9.9, pairs: 25 }, ruido)).toMatchObject({ success: false });
    expect(outcomeFromEvidence({ arm: 'cot', gainPp: -20, pairs: 25 }, ruido)).toMatchObject({ success: false });
    expect(outcomeFromEvidence({ arm: 'cot', gainPp: 99, pairs: 0 }, ruido)).toBeUndefined();
    expect(outcomeFromEvidence({ arm: '  ', gainPp: 99, pairs: 25 }, ruido)).toBeUndefined();
    // σd medido (0,25) com n = 25 ⇒ limiar 5 p.p.: +7 p.p. passa a ser sucesso.
    expect(outcomeFromEvidence({ arm: 'cot', gainPp: 7, pairs: 25 }, { sigmaD: 0.25 })).toMatchObject({
      success: true,
      thresholdPp: 5,
    });
  });

  it('record guarda sucessos e fracassos por técnica (e por fonte)', () => {
    let estado = emptyAllocationState({ allocation: 'adaptive', noise: SEM_RUIDO });
    estado = markAllocationSelection(estado, { iteration: 0, techniques: ['cot', 'format'] });
    estado = applyAllocationOutcomes(estado, 0, [
      { arm: 'cot', gainPp: 25, pairs: 25 }, // > 10 p.p. ⇒ sucesso
      { arm: 'format', gainPp: 5, pairs: 25 }, // ≤ 10 p.p. ⇒ fracasso
      { arm: 'persona', gainPp: 50, pairs: 0 }, // sem par ⇒ não conta
      { arm: sourceArmKey('demos'), gainPp: 12, pairs: 25 }, // fonte: sucesso
    ]);
    expect(estado.byTechnique.cot).toMatchObject({ successes: 1, failures: 0, selections: 1, lastIteration: 0 });
    expect(estado.byTechnique.format).toMatchObject({ successes: 0, failures: 1, selections: 1, lastIteration: 0 });
    expect(estado.byTechnique.persona).toBeUndefined();
    expect(estado.byTechnique[sourceArmKey('demos')]).toMatchObject({ successes: 1, failures: 0 });
    expect(estado.perIteration[0].outcomes).toHaveLength(3);
    // 2ª iteração soma às contagens.
    estado = applyAllocationOutcomes(estado, 1, [
      { arm: 'cot', gainPp: 30, pairs: 25 },
      { arm: 'format', gainPp: 15, pairs: 25 },
    ]);
    expect(estado.byTechnique.cot).toMatchObject({ successes: 2, failures: 0 });
    expect(estado.byTechnique.format).toMatchObject({ successes: 1, failures: 1 });
    // O histórico de resultados são 2 entradas (iterações 0 e 1).
    expect(estado.perIteration).toHaveLength(2);
  });

  it('contagens carregadas (`prior`) entram no Beta e a janela recomeça na sessão', () => {
    const estado = emptyAllocationState({
      allocation: 'adaptive',
      noise: SEM_RUIDO_FINO,
      prior: { cot: { successes: 4, failures: 1 }, format: { successes: 0, failures: 3 } },
    });
    expect(estado.byTechnique.cot).toMatchObject({ successes: 4, failures: 1, selections: 0 });
    expect(estado.byTechnique.cot.lastIteration).toBeUndefined();
    expect(estado.noise).toMatchObject({ sigmaD: 0.25, source: 'measured' });
    // Após uma seleção, a janela conta a partir da sessão atual.
    const marcado = markAllocationSelection(estado, { iteration: 0, techniques: ['cot'] });
    expect(marcado.byTechnique.cot).toMatchObject({ selections: 1, lastIteration: 0, successes: 4 });
  });
});

// ---------------------------------------------------------------------------
// 4. Arquivo entre sessões (`technique-stats@1`, cenário 4)
// ---------------------------------------------------------------------------

describe('P4 — arquivo `technique-stats@1` por chave modelo+perfil', () => {
  const parts = { modelId: 'fake/a', profile: 'suporte' };

  it('chave = modelo::perfil', () => {
    expect(techniqueStatsKey({ modelId: ' fake/a ', profile: ' suporte ' })).toBe('fake/a::suporte');
    expect(techniqueStatsKey({ modelId: 'fake/a' })).toBe('fake/a::');
    expect(techniqueStatsKey(techniqueStatsPartsForConfig({ contestantModelId: 'fake/a', libraryProfile: undefined }))).toBe(
      'fake/a::',
    );
  });

  it('parse/serialize: round-trip estável e registro de um modelo só', () => {
    const arquivo = upsertTechniqueStatsEntry(undefined, {
      modelId: 'fake/a',
      profile: 'suporte',
      byTechnique: { cot: { successes: 4, failures: 1 }, format: { successes: 0, failures: 3 } },
      updatedAt: '2026-12-14T00:00:00.000Z',
      sessions: 2,
    });
    expect(arquivo.format).toBe(TECHNIQUE_STATS_FORMAT);
    const texto = serializeTechniqueStatsFile(arquivo);
    const relido = parseTechniqueStatsFile(JSON.parse(texto));
    expect(relido).toEqual(arquivo);
    // Serialização determinística (chaves ordenadas).
    expect(serializeTechniqueStatsFile(relido!)).toBe(texto);
    // Formato de um registro só (sem `entries`) também é aceito.
    const simples = parseTechniqueStatsFile({
      modelId: 'fake/a',
      profile: 'suporte',
      byTechnique: { cot: { successes: 2, failures: 0 } },
    });
    expect(simples?.entries['fake/a::suporte'].byTechnique.cot).toEqual({ successes: 2, failures: 0 });
  });

  it('cenário 4: arquivo de OUTRO modelo ⇒ ignorado, com aviso', () => {
    const arquivo = upsertTechniqueStatsEntry(undefined, {
      modelId: 'outro/modelo',
      profile: 'suporte',
      byTechnique: { cot: { successes: 9, failures: 0 } },
    });
    const r = resolveTechniqueStats(arquivo, parts);
    expect(r.entry).toBeUndefined();
    expect(r.ignored).toBe('other-model');
    expect(r.warning).toMatch(/ignoradas/u);
    expect(r.warning).toContain('outro/modelo');
    expect(r.warning).toContain('fake/a');
    // Mesmo modelo, outro perfil ⇒ também ignorado (a chave é modelo+perfil).
    const rPerfil = resolveTechniqueStats(arquivo, { modelId: 'outro/modelo', profile: 'outro' });
    expect(rPerfil.entry).toBeUndefined();
    expect(rPerfil.ignored).toBe('other-model');
  });

  it('arquivo do MESMO modelo+perfil ⇒ carregado; arquivo inválido ⇒ ignorado', () => {
    const arquivo = upsertTechniqueStatsEntry(undefined, {
      modelId: 'fake/a',
      profile: 'suporte',
      byTechnique: { cot: { successes: 4, failures: 1 } },
    });
    const r = resolveTechniqueStats(arquivo, parts);
    expect(r.entry?.byTechnique.cot).toEqual({ successes: 4, failures: 1 });
    expect(r.ignored).toBeUndefined();
    // Registro de outro modelo convivendo no mesmo arquivo: o nosso é escolhido.
    const misto = upsertTechniqueStatsEntry(arquivo, {
      modelId: 'outro/modelo',
      profile: 'suporte',
      byTechnique: { format: { successes: 1, failures: 2 } },
    });
    expect(resolveTechniqueStats(misto, parts).entry?.byTechnique.cot).toEqual({ successes: 4, failures: 1 });
    // Formas inválidas.
    for (const invalido of [null, 42, 'x', [], { format: 'outra-coisa@1', entries: {} }, { entries: [] }, { modelId: 'fake/a' }]) {
      const res = resolveTechniqueStats(invalido, parts);
      expect(res.entry).toBeUndefined();
      expect(res.ignored).toBe('invalid');
      expect(res.warning).toMatch(/ignoradas/u);
    }
  });

  it('upsert preserva outros registros e buildTechniqueStatsEntry grava só contagens', () => {
    const estado = estadoCom({ cot: { successes: 4, failures: 1 }, format: { successes: 0, failures: 3 } });
    const marcado = applyAllocationOutcomes(markAllocationSelection(estado, { iteration: 0, techniques: ['cot'] }), 0, [
      { arm: 'cot', gainPp: 30, pairs: 25 },
    ]);
    const entry = buildTechniqueStatsEntry(marcado, parts, { updatedAt: '2026-12-14T12:00:00.000Z', sessions: 3 });
    expect(entry.byTechnique.cot).toEqual({ successes: 5, failures: 1 });
    expect(entry.byTechnique.format).toEqual({ successes: 0, failures: 3 });
    // `selections`/`lastIteration` não vão para o arquivo (a janela recomeça).
    expect(Object.keys(entry.byTechnique.cot).sort()).toEqual(['failures', 'successes']);
    const base = upsertTechniqueStatsEntry(undefined, {
      modelId: 'outro/modelo',
      profile: '',
      byTechnique: { cot: { successes: 1, failures: 0 } },
    });
    const junto = upsertTechniqueStatsEntry(base, entry);
    expect(Object.keys(junto.entries).sort()).toEqual(['fake/a::suporte', 'outro/modelo::']);
    expect(junto.entries['outro/modelo::'].byTechnique.cot).toEqual({ successes: 1, failures: 0 });
  });
});

// ---------------------------------------------------------------------------
// 5. Política: rotação idêntica a main × adaptativo (cenário 3)
// ---------------------------------------------------------------------------

describe('P4 — cenário 3: `allocation: rotation` é a sequência de `main`', () => {
  it('selectIterationTechniques em rotation devolve EXATAMENTE techniquesForIteration', () => {
    const tecnicas = ids(19);
    for (let i = 0; i < 6; i += 1) {
      for (const cap of [1, 3, 6, 9, 24]) {
        const main = techniquesForIteration(tecnicas, i, 123456, cap);
        const sel = selectIterationTechniques({
          techniqueIds: tecnicas,
          iteration: i,
          seed: 123456,
          max: cap,
          allocation: 'rotation',
        });
        expect(sel.adaptive).toBe(false);
        expect(sel.techniques).toEqual(main);
      }
    }
  });

  it('a política lê `candidates.allocation`/`techniqueStats` da config', () => {
    expect(allocationModeOf(undefined)).toBe(ALLOCATION_DEFAULT);
    expect(allocationModeOf({})).toBe('rotation');
    expect(allocationModeOf({ candidates: { allocation: 'rotation' } })).toBe('rotation');
    expect(allocationModeOf({ candidates: { allocation: 'adaptive' } })).toBe('adaptive');
    expect(allocationRecordEnabled(undefined)).toBe(false);
    expect(allocationRecordEnabled({ candidates: {} })).toBe(false);
    expect(allocationRecordEnabled({ candidates: { sources: ['techniques'] } })).toBe(false);
    expect(allocationRecordEnabled({ candidates: { allocation: 'rotation' } })).toBe(true);
    expect(allocationRecordEnabled({ candidates: { techniqueStats: { path: 's.json' } } })).toBe(true);
    expect(techniqueStatsPathOf({ candidates: { techniqueStats: { path: ' s.json ' } } })).toBe('s.json');
    expect(techniqueStatsPathOf({ candidates: {} })).toBeUndefined();
  });

  it('adaptive com todas as técnicas cabendo nas vagas devolve a mesma lista habilitada', () => {
    const tecnicas = ['cot', 'format', 'persona'];
    const sel = selectIterationTechniques({
      techniqueIds: tecnicas,
      iteration: 0,
      seed: 99,
      max: 6,
      allocation: 'adaptive',
      state: emptyAllocationState({ allocation: 'adaptive' }),
    });
    expect(sel.adaptive).toBe(true);
    expect(sel.techniques).toEqual(tecnicas);
    const rot = selectIterationTechniques({ techniqueIds: tecnicas, iteration: 0, seed: 99, max: 6, allocation: 'rotation' });
    expect(sel.techniques).toEqual(rot.techniques);
  });

  it('adaptive sem techniqueIds cai no rodízio (undefined), sem inventar lista', () => {
    const sel = selectIterationTechniques({ techniqueIds: undefined, iteration: 0, seed: 1, max: 6, allocation: 'adaptive' });
    expect(sel.adaptive).toBe(false);
    expect(sel.techniques).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 6. Alocação de vagas entre fontes e braços
// ---------------------------------------------------------------------------

describe('P4 — braços de fonte e divisão adaptativa de vagas', () => {
  it('allocationArmKey: técnica quando há techniqueId; fonte quando não há', () => {
    expect(allocationArmKey({ techniqueId: 'cot' })).toBe('cot');
    expect(allocationArmKey({ techniqueId: 'cot', candidateSource: 'demos' })).toBe('cot');
    expect(allocationArmKey({ candidateSource: 'failures' })).toBe('source:failures');
    expect(allocationArmKey({})).toBeUndefined();
    expect(allocationArmKey({ techniqueId: ' ', candidateSource: '' })).toBeUndefined();
  });

  it('allocateSourceSlots: uma fonte = todas as vagas; várias fontes = mín 1 cada e soma total', () => {
    const vazio = emptyAllocationState({ allocation: 'adaptive' });
    expect(allocateSourceSlots({ sourceIds: ['techniques'], totalSlots: 6, iteration: 0, seed: 1, state: vazio })).toEqual({
      techniques: 6,
    });
    for (const seed of [1, 2, 3, 4, 5]) {
      const s = allocateSourceSlots({
        sourceIds: ['techniques', 'failures'],
        totalSlots: 6,
        iteration: 0,
        seed,
        state: vazio,
      });
      expect(s.techniques + s.failures).toBe(6);
      expect(s.techniques).toBeGreaterThanOrEqual(1);
      expect(s.failures).toBeGreaterThanOrEqual(1);
    }
    // Determinístico pela seed.
    const a = allocateSourceSlots({ sourceIds: ['a', 'b', 'c'], totalSlots: 8, iteration: 2, seed: 77, state: vazio });
    const b = allocateSourceSlots({ sourceIds: ['a', 'b', 'c'], totalSlots: 8, iteration: 2, seed: 77, state: vazio });
    expect(b).toEqual(a);
    expect(Object.values(a).reduce((x, y) => x + y, 0)).toBe(8);
    expect(Object.values(a).every((v) => v >= 1)).toBe(true);
    // Vagas menores que fontes: as primeiras recebem 1; nenhuma passa do total.
    const curto = allocateSourceSlots({ sourceIds: ['a', 'b', 'c'], totalSlots: 2, iteration: 0, seed: 1, state: vazio });
    expect(curto).toEqual({ a: 1, b: 1, c: 0 });
  });

  it('fonte com histórico positivo ganha mais vagas que a fracassada', () => {
    const estado = estadoCom({
      [sourceArmKey('demos')]: { successes: 8, failures: 1 },
      [sourceArmKey('failures')]: { successes: 0, failures: 8 },
    });
    let demos = 0;
    const rodadas = 100;
    for (let seed = 1; seed <= rodadas; seed += 1) {
      const s = allocateSourceSlots({
        sourceIds: ['demos', 'failures'],
        totalSlots: 6,
        iteration: 0,
        seed,
        state: estado,
      });
      expect(s.demos + s.failures).toBe(6);
      demos += s.demos;
    }
    // A fonte boa fica com a maior parte das vagas na média (base 1 + extras).
    expect(demos / rodadas).toBeGreaterThan(3.5);
  });
});
