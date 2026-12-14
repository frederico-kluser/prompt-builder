// D4 — plano de holdout puro (`src/engine/holdoutPlan.ts`).
//
// Cobre a fonte única dos quatro lugares: sem `training.holdout` o split é o de
// hoje (byte a byte); com `pinned` estratifica por rótulo × fatia, antigos nunca
// mudam e item novo mantém a proporção; quase-duplicatas de fronteira ficam do
// mesmo lado com aviso; `by:'date'` usa observedAt; `strict` muda o p exigido; e
// a rotação devolve o holdout antigo à seleção e recusa sem itens livres.

import { describe, expect, it } from 'vitest';
import { splitHoldout, HOLDOUT_RATIO_DEFAULT } from '../src/holdout.js';
import { selectionSplitView } from '../src/engine/training/selection.js';
import { plannedHoldoutIds } from '../src/engine/costConfirmation.js';
import type { RunConfig } from '../src/types.js';
import {
  HOLDOUT_MAX_LOOKS_DEFAULT,
  HoldoutPlanError,
  dateHoldoutIndices,
  findNearDuplicatePairs,
  hamiltonAllocation,
  holdoutLedgerLine,
  holdoutLooksUsed,
  holdoutLookResult,
  holdoutMaxLooks,
  holdoutPRequired,
  holdoutSpecIssues,
  nextHoldoutLook,
  parseHoldoutLedger,
  resolveHoldoutPlan,
  rotateHoldoutRoles,
  stratifiedHoldoutIndices,
  type HoldoutStageLike,
} from '../src/engine/holdoutPlan.js';

interface Cenario extends HoldoutStageLike {
  id: string;
  question: string;
  productContext?: string;
  expected?: never;
  dimensionTags?: string[];
  tier?: string;
  observedAt?: string;
}

const item = (id: string, extra: Partial<Cenario> = {}): Cenario => ({
  id,
  question: `Pergunta ${id}: como resolver o caso ${id} dentro do procedimento padrão?`,
  productContext: `Contexto do caso ${id}.`,
  tier: 'mft',
  dimensionTags: ['geral'],
  ...extra,
});

const cenario = (n: number, extra: (i: number) => Partial<Cenario> = () => ({})): Cenario[] =>
  Array.from({ length: n }, (_, i) => {
    const over = extra(i);
    const id = over.id ?? `c-${String(i).padStart(4, '0')}`;
    // Pergunta/contexto derivam do id final: item com id novo não herda a
    // pergunta do antigo (senão viraria duplicata exata no teste).
    return {
      ...item(id, over),
      question: over.question ?? `Pergunta ${id}: como resolver o caso ${id} dentro do procedimento padrão?`,
      productContext: over.productContext ?? `Contexto do caso ${id}.`,
    };
  });

describe('D4 — sem training.holdout o split é o de hoje, byte a byte', () => {
  it('mesmos selection/holdout/reserved/strength de splitHoldout em 40, 19 (fraca) e ratio 0', () => {
    for (const [n, ratio] of [
      [40, HOLDOUT_RATIO_DEFAULT],
      [19, 0.5],
      [40, 0],
      [400, 0.3],
    ] as const) {
      const stages = cenario(n);
      const esperado = splitHoldout(stages, ratio);
      const plano = resolveHoldoutPlan(stages, { holdoutRatio: ratio });
      expect(plano.selection).toEqual(esperado.train);
      expect(plano.holdout).toEqual(esperado.holdout);
      expect(plano.reserved).toEqual(esperado.reserved);
      expect(plano.strength).toBe(esperado.strength);
      expect(plano.pinned).toBe(false);
      expect(plano.by).toBe('hash');
      expect(plano.warnings).toEqual([]);
    }
  });

  it('default de holdoutRatio (ausente) é 0,3 — o mesmo de splitHoldout', () => {
    const stages = cenario(40);
    const plano = resolveHoldoutPlan(stages, {});
    expect(plano.holdout).toHaveLength(splitHoldout(stages, HOLDOUT_RATIO_DEFAULT).holdout.length);
  });

  it('seleção + holdout efetivo particionam a lista (nenhum item some ou duplica)', () => {
    const stages = cenario(40);
    const plano = resolveHoldoutPlan(stages, {});
    const ids = [...plano.selection, ...plano.holdout].map((s) => s.id).sort();
    expect(ids).toEqual(stages.map((s) => s.id).sort());
  });
});

describe('D4 — os quatro lugares concordam nos ids de holdout (pinned)', () => {
  it('treinador (selectionSplitView), pré-voo (resolveHoldoutPlan) e estimativa (plannedHoldoutIds) dão os mesmos ids', () => {
    const stages = cenario(50, (i) => ({
      question: `Caso único ${i * 53 + 9}: como proceder?`,
      dimensionTags: [i % 2 === 0 ? 'a' : 'b'],
      expected: (i % 2 === 0 ? 'ok' : 'falha') as never,
    }));
    const cfg = {
      mode: 'training',
      stages: stages.length,
      holdoutRatio: 0.3,
      holdout: { pinned: true },
      customStages: stages,
      libraryProfile: 'perfil-d4',
    } as unknown as RunConfig;
    // pré-voo de curadoria (`resolveArenaLibrary` usa resolveHoldoutPlan sobre os itens).
    const prevoo = resolveHoldoutPlan(stages, cfg).holdout.map((s) => s.id);
    // estimativa (`plannedHoldoutStages`/`estimateLaunchCost`).
    const estimativa = plannedHoldoutIds(cfg);
    // treinador (`selectionSplitView` sobre as specs da run).
    const split = selectionSplitView(
      { stages: stages.map((spec, index) => ({ index, spec })), contestants: [] },
      { iteration: 0, holdoutRatio: cfg.holdoutRatio, holdout: cfg.holdout },
    );
    const treinador = (split.holdoutPlan?.holdout ?? []).map((s) => s.id);
    expect(prevoo).toHaveLength(15);
    expect(estimativa).toEqual(prevoo);
    expect(treinador).toEqual(prevoo);
    expect(split.holdoutStages.map((s) => s.id)).toEqual(prevoo);
    // Com papéis já gravados (sessão seguinte): os três continuam de acordo.
    const roles = split.holdoutPlan!.roles;
    const estimativa2 = plannedHoldoutIds(cfg, roles);
    const treinador2 = selectionSplitView(
      { stages: stages.map((spec, index) => ({ index, spec })), contestants: [] },
      { iteration: 0, holdoutRatio: cfg.holdoutRatio, holdout: cfg.holdout, holdoutRoles: roles },
    ).holdoutStages.map((s) => s.id);
    expect(estimativa2).toEqual(prevoo);
    expect(treinador2).toEqual(prevoo);
  });
});

describe('D4 — pinned: estratificação, proporção e estabilidade (cenário 1)', () => {
  const misto = (n: number): Cenario[] =>
    Array.from({ length: n }, (_, i) => {
      const rotulo = i % 3 === 0 ? 'sim' : i % 3 === 1 ? 'nao' : 'talvez';
      const fatia = i % 2 === 0 ? 'extracao' : 'recusa';
      return item(`m-${String(i).padStart(4, '0')}`, {
        question: `Caso ${i} (${rotulo}/${fatia}): o que fazer?`,
        expected: rotulo as never,
        dimensionTags: [fatia],
      });
    });

  it('primeira sessão: todos ganham papel; holdout ≈ ratio; estratos a ±1 da proporção', () => {
    const stages = misto(200);
    const plano = resolveHoldoutPlan(stages, { holdoutRatio: 0.3, holdout: { pinned: true } });
    expect(plano.pinned).toBe(true);
    expect(plano.rolesChanged).toBe(true);
    expect(plano.holdout).toHaveLength(60);
    expect(plano.selection).toHaveLength(140);
    expect(Object.keys(plano.roles)).toHaveLength(200);
    // Estrato = rótulo × fatia (6 combinações): |holdout - 0.3 * total| ≤ 1.
    const porEstrato = new Map<string, { total: number; holdout: number }>();
    for (const s of stages) {
      const k = `${s.expected}|${s.dimensionTags!.join('+')}`;
      const e = porEstrato.get(k) ?? { total: 0, holdout: 0 };
      e.total += 1;
      if (plano.roles[s.id] === 'holdout') e.holdout += 1;
      porEstrato.set(k, e);
    }
    expect(porEstrato.size).toBe(6);
    for (const [k, e] of porEstrato) {
      expect(Math.abs(e.holdout - 0.3 * e.total), `estrato ${k}`).toBeLessThanOrEqual(1);
    }
  });

  it('cenário 1: 400 → 500; os 400 antigos mantêm o papel e os 100 novos mantêm a proporção', () => {
    const antigos = cenario(400);
    const p1 = resolveHoldoutPlan(antigos, { holdoutRatio: 0.3, holdout: { pinned: true } });
    expect(p1.holdout).toHaveLength(120);
    const novos = cenario(100, (i) => ({ id: `n-${String(i).padStart(4, '0')}` }));
    const todos = [...antigos, ...novos];
    const p2 = resolveHoldoutPlan(todos, { holdoutRatio: 0.3, holdout: { pinned: true } }, p1.roles);
    // Os 400 antigos nunca mudam de papel.
    for (const s of antigos) expect(p2.roles[s.id], s.id).toBe(p1.roles[s.id]);
    // 500 × 0,3 = 150; 100 novos contribuem com 30 (mantêm a proporção).
    expect(p2.holdout).toHaveLength(150);
    const novosHoldout = novos.filter((s) => p2.roles[s.id] === 'holdout');
    expect(novosHoldout).toHaveLength(30);
    expect(p2.rolesChanged).toBe(true);
  });

  it('idempotente: reler os mesmos papéis não muda nada nem marca rolesChanged', () => {
    const stages = misto(200);
    const p1 = resolveHoldoutPlan(stages, { holdoutRatio: 0.3, holdout: { pinned: true } });
    const p2 = resolveHoldoutPlan(stages, { holdoutRatio: 0.3, holdout: { pinned: true } }, p1.roles);
    expect(p2.roles).toEqual(p1.roles);
    expect(p2.rolesChanged).toBe(false);
    expect(p2.holdout.map((s) => s.id)).toEqual(p1.holdout.map((s) => s.id));
  });

  it('papéis de itens fora da seleção atual são preservados (scenarios.ids/sample)', () => {
    const todos = cenario(100);
    const p1 = resolveHoldoutPlan(todos, { holdoutRatio: 0.3, holdout: { pinned: true } });
    const sub = todos.slice(0, 60);
    const p2 = resolveHoldoutPlan(sub, { holdoutRatio: 0.3, holdout: { pinned: true } }, p1.roles);
    // Nenhum item removido perde o papel no mapa devolvido.
    for (const s of todos) expect(p2.roles[s.id], s.id).toBe(p1.roles[s.id]);
  });

  it('fatia fraca (<10 holdout): tudo treina, papéis reservados ficam gravados p/ a próxima sessão', () => {
    const estagios = cenario(15);
    const p = resolveHoldoutPlan(estagios, { holdoutRatio: 0.3, holdout: { pinned: true } });
    expect(p.strength).toBe('confirmacao-fraca');
    expect(p.holdout).toEqual([]);
    expect(p.selection).toHaveLength(15);
    expect(p.reserved.length).toBeGreaterThan(0);
    expect(p.reserved.length).toBeLessThan(10);
    // Papéis reservados: quando a base crescer, os antigos mantêm e os novos
    // completam o piso de 10.
    const mais = [...estagios, ...cenario(10, (i) => ({ id: `x-${i}` }))];
    const p2 = resolveHoldoutPlan(mais, { holdoutRatio: 0.3, holdout: { pinned: true } }, p.roles);
    expect(p2.strength).toBe('holdout');
    expect(p2.holdout).toHaveLength(10);
    for (const s of estagios) expect(p2.roles[s.id]).toBe(p.roles[s.id]);
  });
});

describe('D4 — pinned exige cenários com id (cenário 8)', () => {
  it('inline sem id recusa citando "pinar exige cenários com id"', () => {
    const semId = [
      { question: 'Pergunta 1?', productContext: 'c' },
      { question: 'Pergunta 2?', productContext: 'c' },
    ];
    const issues = holdoutSpecIssues(semId, { holdoutRatio: 0.3, holdout: { pinned: true } });
    expect(issues).toHaveLength(1);
    expect(issues[0]!.code).toBe('holdout.pinned_requires_id');
    expect(issues[0]!.message).toMatch(/pinar exige cenários com id/u);
    expect(issues[0]!.ids).toEqual(['#1', '#2']);
    expect(() => resolveHoldoutPlan(semId, { holdoutRatio: 0.3, holdout: { pinned: true } })).toThrow(HoldoutPlanError);
  });

  it('ids duplicados recusam', () => {
    const dup = [item('a'), item('a')];
    const issues = holdoutSpecIssues(dup, { holdoutRatio: 0.3, holdout: { pinned: true } });
    expect(issues[0]!.code).toBe('holdout.duplicate_id');
  });

  it('pinned sem lista exata (datagen) recusa com requires_exact_list', () => {
    const issues = holdoutSpecIssues(undefined, { holdoutRatio: 0.3, holdout: { pinned: true } });
    expect(issues[0]!.code).toBe('holdout.requires_exact_list');
    expect(issues[0]!.message).toContain('pinar exige cenários com id');
  });

  it('pinned com holdoutRatio 0 não recusa (holdout desligado)', () => {
    const semId = [{ question: 'Pergunta 1?', productContext: 'c' }];
    expect(holdoutSpecIssues(semId, { holdoutRatio: 0, holdout: { pinned: true } })).toEqual([]);
  });
});

describe('D4 — quase-duplicatas ficam do mesmo lado, com aviso (cenário 2)', () => {
  const parQuase = (): Cenario[] => {
    const lista = cenario(40);
    // Substitui as perguntas de c-0000 e c-0001 por quase idênticas.
    lista[0] = { ...lista[0]!, question: 'Como emitir a segunda via do boleto vencido no aplicativo?' };
    lista[1] = { ...lista[1]!, question: 'Como emitir a segunda via do boleto vencido no aplicativo?' };
    return lista;
  };

  it('by hash com training.holdout: o par que cruzava a fronteira fica junto e gera aviso', () => {
    const stages = parQuase();
    const base = splitHoldout(stages, 0.3);
    // O par quase idêntico é colocado nos índices 2 e 3 (o 3 é holdout no
    // split posicional de 40 × 0,3; o 2 é seleção) — cruza a fronteira.
    stages[2] = { ...stages[2]!, question: 'Como emitir a segunda via do boleto vencido no aplicativo?' };
    stages[3] = { ...stages[3]!, question: 'Como emitir a segunda via do boleto vencido no aplicativo?' };
    const base2 = splitHoldout(stages, 0.3);
    expect(base2.reserved.includes(stages[3]!)).toBe(true);
    expect(base2.reserved.includes(stages[2]!)).toBe(false);
    const plano = resolveHoldoutPlan(stages, { holdoutRatio: 0.3, holdout: { maxLooks: 5 } });
    expect(plano.roles[stages[2]!.id]).toBe(plano.roles[stages[3]!.id]);
    expect(plano.roles[stages[2]!.id]).toBe('holdout');
    expect(plano.warnings.some((w) => /quase-duplicata/u.test(w))).toBe(true);
    void base;
  });

  it('by date: par com um recente e outro antigo vai junto para o holdout', () => {
    const stages = cenario(40, (i) => ({
      observedAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
      question: `Caso ${i}: como resolver o procedimento ${i}?`,
    }));
    // Par quase idêntico: o recente (último) e um antigo (primeiro).
    stages[0] = { ...stages[0]!, question: 'Como cancelar o plano premium pelo site?' };
    stages[39] = { ...stages[39]!, question: 'Como cancelar o plano premium pelo site?' };
    const plano = resolveHoldoutPlan(stages, { holdoutRatio: 0.3, holdout: { by: 'date' } });
    expect(plano.roles[stages[0]!.id]).toBe('holdout');
    expect(plano.roles[stages[39]!.id]).toBe('holdout');
    expect(plano.warnings.some((w) => /quase-duplicata/u.test(w))).toBe(true);
  });

  it('pinned com item novo quase-duplicata de holdout antigo: o novo vai para o holdout', () => {
    const antigos = cenario(40, (i) => ({
      question: `Caso ${i}: como resolver o procedimento ${i}?`,
    }));
    const p1 = resolveHoldoutPlan(antigos, { holdoutRatio: 0.3, holdout: { pinned: true } });
    const alvo = antigos.find((s) => p1.roles[s.id] === 'holdout')!;
    const novo: Cenario = {
      id: 'novo-quase',
      question: alvo.question,
      productContext: 'novo',
    };
    const p2 = resolveHoldoutPlan([...antigos, novo], { holdoutRatio: 0.3, holdout: { pinned: true } }, p1.roles);
    expect(p2.roles[novo.id]).toBe('holdout');
    expect(p2.warnings.some((w) => /quase-duplicata/u.test(w))).toBe(true);
  });

  it('sem training.holdout não há correção de quase-duplicata (split de hoje intacto)', () => {
    const stages = parQuase();
    const base = splitHoldout(stages, 0.3);
    const plano = resolveHoldoutPlan(stages, { holdoutRatio: 0.3 });
    expect(plano.roles[stages[0]!.id]).toBe(base.reserved.includes(stages[0]!) ? 'holdout' : 'selection');
    expect(plano.roles[stages[1]!.id]).toBe(base.reserved.includes(stages[1]!) ? 'holdout' : 'selection');
    expect(plano.warnings).toEqual([]);
  });

  it('findNearDuplicatePairs acha exatos e quase, e não confunde perguntas distintas', () => {
    const lista: HoldoutStageLike[] = [
      { id: 'a', question: 'Como emitir a segunda via do boleto?', productContext: 'x' },
      { id: 'b', question: 'Como emitir a segunda via do boleto?', productContext: 'y' },
      { id: 'c', question: 'Qual o prazo de entrega para o CEP 01001-000?' },
      { id: 'd', question: 'Qual o prazo de entrega para o CEP 20040-020?' },
    ];
    const pares = findNearDuplicatePairs(lista);
    expect(pares.some((p) => p.a === 0 && p.b === 1)).toBe(true);
    expect(pares.some((p) => p.a === 2 && p.b === 3)).toBe(false);
  });
});

describe('D4 — by: date (cenários 6 e 7)', () => {
  const datados = (n: number, recentes: number): Cenario[] =>
    cenario(n, (i) => ({
      question: `Caso ${i}: procedimento distinto número ${i * 37 + 11}?`,
      observedAt: new Date(
        Date.UTC(2026, 0, 1) + (i < n - recentes ? i * 86_400_000 : 1_000_000_000 + i * 86_400_000),
      ).toISOString(),
    }));

  it('cenário 6: holdout é o bloco mais recente; a seleção não tem item posterior a ele', () => {
    const stages = datados(100, 30);
    const plano = resolveHoldoutPlan(stages, { holdoutRatio: 0.3, holdout: { by: 'date' } });
    expect(plano.holdout).toHaveLength(30);
    expect(plano.selection).toHaveLength(70);
    const recentes = new Set(stages.slice(70).map((s) => s.id));
    expect(new Set(plano.holdout.map((s) => s.id))).toEqual(recentes);
    const minHoldout = Math.min(...plano.holdout.map((s) => Date.parse(s.observedAt!)));
    const maxSelecao = Math.max(...plano.selection.map((s) => Date.parse(s.observedAt!)));
    expect(maxSelecao).toBeLessThanOrEqual(minHoldout);
    expect(plano.by).toBe('date');
    expect(plano.pinned).toBe(false);
  });

  it('cnário 7: itens sem observedAt → holdoutSpecIssues devolve os ids; resolve lança com os ids', () => {
    const stages = datados(30, 30);
    stages[3] = { ...stages[3]!, observedAt: undefined };
    stages[7] = { ...stages[7]!, observedAt: '' };
    const issues = holdoutSpecIssues(stages, { holdoutRatio: 0.3, holdout: { by: 'date' } });
    expect(issues).toHaveLength(1);
    expect(issues[0]!.code).toBe('holdout.missing_observed_at');
    expect(issues[0]!.ids).toEqual([stages[3]!.id, stages[7]!.id]);
    expect(issues[0]!.message).toContain(stages[3]!.id);
    expect(issues[0]!.message).toContain(stages[7]!.id);
    let erro: unknown;
    try {
      resolveHoldoutPlan(stages, { holdoutRatio: 0.3, holdout: { by: 'date' } });
    } catch (e) {
      erro = e;
    }
    expect(erro).toBeInstanceOf(HoldoutPlanError);
    expect((erro as HoldoutPlanError).ids).toEqual([stages[3]!.id, stages[7]!.id]);
  });

  it('pinned + by date persiste os papéis do bloco recente e itens novos recentes entram no holdout', () => {
    const antigos = datados(40, 12);
    const p1 = resolveHoldoutPlan(antigos, { holdoutRatio: 0.3, holdout: { pinned: true, by: 'date' } });
    expect(p1.holdout).toHaveLength(12);
    const novos = cenario(10, (i) => ({
      id: `n-${i}`,
      question: `Caso novo ${i}: procedimento novo ${i * 13 + 3}?`,
      observedAt: new Date(Date.UTC(2026, 6, 1 + i)).toISOString(),
    }));
    const p2 = resolveHoldoutPlan([...antigos, ...novos], { holdoutRatio: 0.3, holdout: { pinned: true, by: 'date' } }, p1.roles);
    // 50 × 0,3 = 15; antigos holdout 12 + 3 novos (os mais recentes).
    expect(p2.holdout).toHaveLength(15);
    for (const s of antigos) expect(p2.roles[s.id]).toBe(p1.roles[s.id]);
    const novosHoldout = novos.filter((s) => p2.roles[s.id] === 'holdout');
    expect(novosHoldout).toHaveLength(3);
    expect(novosHoldout.map((s) => s.id)).toEqual(['n-7', 'n-8', 'n-9']);
  });
});

describe('D4 — maxLooks, strict e livro-razão', () => {
  it('maxLooks default 5 e strict default false; strict exige p ≤ 0,05/maxLooks (0,01)', () => {
    expect(HOLDOUT_MAX_LOOKS_DEFAULT).toBe(5);
    expect(holdoutMaxLooks({})).toBe(5);
    expect(holdoutPRequired({})).toBeCloseTo(0.05);
    expect(holdoutPRequired({ holdout: { strict: true } })).toBeCloseTo(0.01);
    expect(holdoutPRequired({ holdout: { strict: true, maxLooks: 2 } })).toBeCloseTo(0.025);
  });

  it('cenário 3: 6ª consulta com maxLooks 5 → looks 6 e reused true', () => {
    const entradas = Array.from({ length: 5 }, (_, i) => ({
      type: 'look' as const,
      at: `2026-01-0${i + 1}T00:00:00.000Z`,
      sessionId: `s${i + 1}`,
      championHash: 'h',
      n: 30,
      p: 0.001,
      result: 'validado' as const,
      looks: i + 1,
      pRequired: 0.05,
      reused: false,
      pinned: true,
      by: 'hash' as const,
    }));
    expect(holdoutLooksUsed(entradas)).toBe(5);
    const info = nextHoldoutLook(entradas, { holdout: { maxLooks: 5 } });
    expect(info.look).toBe(6);
    expect(info.reused).toBe(true);
    // 5ª consulta ainda não é reuso.
    expect(nextHoldoutLook(entradas.slice(0, 4), { holdout: { maxLooks: 5 } })).toMatchObject({ look: 5, reused: false });
  });

  it('parse do livro-razão ignora linha malformada e conta desde a última rotação', () => {
    const linhas = [
      holdoutLedgerLine({
        type: 'look',
        at: '2026-01-01T00:00:00.000Z',
        sessionId: 's1',
        championHash: 'h1',
        n: 30,
        p: 0.01,
        result: 'validado',
        looks: 1,
        pRequired: 0.05,
        reused: false,
        pinned: true,
        by: 'hash',
      }),
      '{ linha quebrada',
      holdoutLedgerLine({ type: 'rotate', at: '2026-01-02T00:00:00.000Z', epoch: 1, n: 30 }),
      holdoutLedgerLine({
        type: 'look',
        at: '2026-01-03T00:00:00.000Z',
        sessionId: 's2',
        championHash: 'h2',
        n: 30,
        p: null,
        result: 'sem-p',
        looks: 1,
        pRequired: 0.05,
        reused: false,
        pinned: true,
        by: 'hash',
      }),
    ].join('\n');
    const parsed = parseHoldoutLedger(linhas);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.entries).toHaveLength(3);
    expect(holdoutLooksUsed(parsed.entries)).toBe(1);
    expect(nextHoldoutLook(parsed.entries, {}).look).toBe(2);
  });

  it('resultado da consulta: validado só sem regressão e p ≤ exigido; strict reprova p=0,03 com p exigido 0,01', () => {
    expect(holdoutLookResult({ regressed: false, gainPp: 10, pValue: 0.03, pOrigin: 'holdout', pRequired: 0.05 })).toBe(
      'validado',
    );
    expect(holdoutLookResult({ regressed: false, gainPp: 10, pValue: 0.03, pOrigin: 'holdout', pRequired: 0.01 })).toBe(
      'nao-confirmado',
    );
    expect(holdoutLookResult({ regressed: true, gainPp: -2, pValue: 0.001, pOrigin: 'holdout' })).toBe('regrediu');
    expect(holdoutLookResult({ regressed: false, gainPp: 10, pValue: null, pOrigin: 'holdout' })).toBe('sem-p');
    expect(holdoutLookResult({ regressed: false, gainPp: 10, pValue: 0.01, pOrigin: 'selecao' })).toBe('sem-p');
  });
});

describe('D4 — rotate (cenário 5) e helpers', () => {
  it('sem itens livres suficientes → recusa com a contagem do que falta', () => {
    const itens = cenario(400);
    const p = resolveHoldoutPlan(itens, { holdoutRatio: 0.3, holdout: { pinned: true } });
    const r = rotateHoldoutRoles(itens, p.roles, { ratio: 0.3, seed: 1 });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('library.holdout_no_free_items');
      expect(r.free).toBe(0);
      expect(r.needed).toBe(120);
      expect(r.missing).toBe(120);
      expect(r.message).toContain('faltam 120');
    }
  });

  it('com itens livres: holdout novo sai dos livres, antigo volta à seleção, livres restantes sobram', () => {
    const antigos = cenario(400);
    const p = resolveHoldoutPlan(antigos, { holdoutRatio: 0.3, holdout: { pinned: true } });
    const livres = cenario(120, (i) => ({ id: `livre-${String(i).padStart(3, '0')}` }));
    const todos = [...antigos, ...livres];
    const r = rotateHoldoutRoles(todos, p.roles, { ratio: 0.3, seed: 2 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.holdoutIds).toHaveLength(120);
    // Todos os escolhidos vêm dos livres (nunca usados em seleção).
    for (const id of r.holdoutIds) expect(id.startsWith('livre-')).toBe(true);
    // Todos os antigos holdout voltaram para a seleção.
    for (const s of antigos) {
      if (p.roles[s.id] === 'holdout') expect(r.roles[s.id]).toBe('selection');
    }
    expect(r.demotedIds).toHaveLength(120);
    expect(r.remainingFreeIds).toHaveLength(0);
    // A era/seed muda o sorteio: com 200 livres e 120 necessários, seeds
    // diferentes tendem a conjuntos diferentes (determinismo por seed).
    const maisLivres = cenario(200, (i) => ({ id: `livre2-${String(i).padStart(3, '0')}` }));
    const a = rotateHoldoutRoles([...antigos, ...maisLivres], p.roles, { ratio: 0.3, seed: 1 });
    const b = rotateHoldoutRoles([...antigos, ...maisLivres], p.roles, { ratio: 0.3, seed: 2 });
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) expect(a.holdoutIds).not.toEqual(b.holdoutIds);
  });

  it('perfil vazio recusa com library.holdout_empty', () => {
    const r = rotateHoldoutRoles([], {}, { ratio: 0.3 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('library.holdout_empty');
  });

  it('hamiltonAllocation: maior resto, cada cota floor/ceil e soma = size', () => {
    const counts = new Map([
      ['a', 10],
      ['b', 10],
      ['c', 5],
    ]);
    const cotas = hamiltonAllocation(counts, 10);
    expect([...cotas.values()].reduce((x, y) => x + y, 0)).toBe(10);
    expect(cotas.get('c')).toBe(2); // 10*5/25 = 2 exato
    expect(cotas.get('a')! + cotas.get('b')!).toBe(8);
    expect([...cotas.values()].every((v) => Number.isInteger(v))).toBe(true);
  });

  it('stratifiedHoldoutIndices e dateHoldoutIndices são determinísticos e independentes da ordem', () => {
    const a = cenario(60, (i) => ({
      question: `Pergunta única ${i * 41 + 7}?`,
      dimensionTags: [i % 2 ? 'x' : 'y'],
      observedAt: new Date(Date.UTC(2026, 0, 1 + (i % 20))).toISOString(),
    }));
    const i1 = stratifiedHoldoutIndices(a as never, 18);
    const invertido = [...a].reverse();
    const i2 = stratifiedHoldoutIndices(invertido as never, 18).map((idx) => a.length - 1 - idx).sort((x, y) => x - y);
    expect(i1).toEqual(i2);
    const d1 = dateHoldoutIndices(a, 18);
    expect(d1).toHaveLength(18);
    // Todos os escolhidos por data estão entre os 18 mais recentes brutos.
    const top = [...a]
      .sort((x, y) => Date.parse(y.observedAt!) - Date.parse(x.observedAt!))
      .slice(0, 18)
      .map((s) => s.id)
      .sort();
    expect(d1.map((i) => a[i]!.id).sort()).toEqual(top);
  });
});
