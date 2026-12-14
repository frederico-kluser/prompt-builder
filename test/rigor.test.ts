// E1 — PERFIS DE RIGOR E PLANEJADOR (ROADMAP §3, §6 e §7 E1).
//
// Testa o núcleo PURO (`src/engine/rigor.ts`):
//   • tabela de perfis (dado) e `resolveRigor(config, noise, datasetSize)`;
//   • P(validar) por simulação gateLab (1.000 ensaios, seed fixa, ruído padrão):
//     `rigoroso` 400/+10 fica entre 75% e 90%; determinismo;
//   • shortfall (120 cenários / maxScenarios 100), certificável e neededScenarios;
//   • perfil confirmatório sem âncora → `config.synthetic_stage_cap`;
//   • chaves pendentes (tabela FALSA) aparecem como "pendente (task)" e NÃO são
//     aplicadas; campo explícito vence o perfil; `looks: 'off'` reduz ≤6;
//   • ruído medido (F3) vira troca teste-reteste; σd alto → máximo observável;
//   • `applyRigorPlan` idempotente e custo min–max/teto diário (`attachRigorCost`);
//   • textos de sessão sem promoção (`sessionOutcomeOf`/`sessionOutcomeText`).

import { beforeAll, describe, expect, it } from 'vitest';
import {
  RIGOR_PROFILES_TABLE,
  applyRigorPlan,
  formatRigorPlan,
  resolveRigor,
  rigorActive,
  rigorConfigIssues,
  rigorLabelOf,
  type RigorConfigInput,
  type RigorPlan,
} from '../src/engine/rigor.js';
import { attachRigorCost } from '../src/estimate.js';
import {
  SESSION_OUTCOME_POWER,
  sessionOutcomeOf,
  sessionOutcomeText,
} from '../src/engine/sessionDecision.js';
import { catalogItem } from './fakeOpenRouter.js';
import type { OpenRouterModel, StageSpec } from '../src/types.js';

function anchors(n: number, opts: { id?: boolean; expected?: boolean } = {}): StageSpec[] {
  return Array.from({ length: n }, (_, i) => ({
    ...(opts.id !== false ? { id: `item-${i}` } : {}),
    question: `Pergunta ${i} sobre faturamento`,
    productContext: 'SaaS de faturamento',
    maxTokens: 100,
    ...(opts.expected !== false ? { expected: 'ok', labelSet: ['ok', 'nao'] } : {}),
  })) as StageSpec[];
}

function config(over: Partial<RigorConfigInput> & { n?: number } = {}): RigorConfigInput {
  const n = over.n ?? 400;
  const { n: _n, ...rest } = over;
  return {
    mode: 'training',
    stages: n,
    customStages: anchors(n),
    ...rest,
  };
}

const stripDynamic = (p: RigorPlan) => ({
  profile: p.profile,
  label: p.label,
  targetDeltaPp: p.targetDeltaPp,
  totalScenarios: p.totalScenarios,
  selectionScenarios: p.selectionScenarios,
  holdoutScenarios: p.holdoutScenarios,
  certifiableDeltaPp: p.certifiableDeltaPp,
  certifiablePower: p.certifiablePower,
  certifiableMeetsTargetPower: p.certifiableMeetsTargetPower,
  pValidated: p.probability?.pValidated ?? null,
  stops: p.stops.selection,
  variants: p.variants.perIteration,
  judge: p.judge.mode,
  pending: p.pending.map((x) => [x.id, x.task]),
});

describe('E1 — tabela de perfis (dado, uma linha por perfil)', () => {
  it('espelha §3: alvos, tetos, paradas, variantes e rótulos', () => {
    expect(Object.keys(RIGOR_PROFILES_TABLE)).toEqual(['rapido', 'padrao', 'rigoroso', 'exaustivo']);
    expect(RIGOR_PROFILES_TABLE.rapido).toMatchObject({ label: 'exploratorio', targetDeltaPp: null, scenarios: null, stops: 1 });
    expect(RIGOR_PROFILES_TABLE.padrao).toMatchObject({ label: 'confirmatorio', targetDeltaPp: 15, scenarios: 200, stops: 3 });
    expect(RIGOR_PROFILES_TABLE.rigoroso).toMatchObject({ label: 'confirmatorio', targetDeltaPp: 10, scenarios: 400, stops: 4 });
    expect(RIGOR_PROFILES_TABLE.exaustivo).toMatchObject({ label: 'confirmatorio', targetDeltaPp: 5, scenarios: 1600, stops: 4 });
    expect(RIGOR_PROFILES_TABLE.rigoroso.variants).toEqual({ default: 6, min: 8, max: 12 });
    expect(RIGOR_PROFILES_TABLE.exaustivo.variants).toEqual({ default: 6, min: 12, max: 24 });
    expect(rigorLabelOf('rigoroso')).toBe('confirmatorio');
    expect(rigorLabelOf(undefined)).toBe('exploratorio');
  });
});

describe('E1 — sem rigor nada muda; perfil rapido é exploratório', () => {
  it('ausente: plano inativo, patch vazio, sem P(validar), sem pendências', () => {
    const p = resolveRigor({ mode: 'training', stages: 10 });
    expect(p.active).toBe(false);
    expect(p.profile).toBe('rapido');
    expect(p.label).toBe('exploratorio');
    expect(p.apply).toEqual({});
    expect(p.probability).toBeNull();
    expect(p.pending).toEqual([]);
    expect(formatRigorPlan(p)).toEqual([]);
    expect(rigorActive({ mode: 'training', stages: 10 } as RigorConfigInput)).toBe(false);
  });

  it('`rigor: rapido` com config sintético: usa o configurado como hoje, sem alvo', () => {
    const p = resolveRigor({ mode: 'training', stages: 8, rigor: 'rapido' });
    expect(p.active).toBe(true);
    expect(p.totalScenarios).toBe(8);
    expect(p.targetDeltaPp).toBeNull();
    expect(p.probability).toBeNull();
    expect(p.shortfall).toBeNull();
    expect(p.apply).toEqual({});
  });

  it('`targetDeltaPp` sozinho liga o planejador no perfil rapido (campo explícito)', () => {
    const p = resolveRigor({ mode: 'training', stages: 8, sampling: { targetDeltaPp: 15 } }, undefined, undefined, { trials: 100 });
    expect(p.active).toBe(true);
    expect(p.profile).toBe('rapido');
    expect(p.targetDeltaPp).toBe(15);
    expect(p.probability).not.toBeNull();
    expect(p.shortfall).not.toBeNull(); // 8 cenários não formam holdout
  });
});

describe('E1 — rigoroso 400/+10: P(validar) 75–90% com ruído padrão, determinístico', () => {
  let p: RigorPlan;
  beforeAll(() => {
    p = resolveRigor(config({ rigor: 'rigoroso' }), undefined, 400);
  });

  it('resolve perfil, alvo, cenários, paradas, variantes (corrida) e holdout pinado', () => {
    expect(p.active).toBe(true);
    expect(p.profile).toBe('rigoroso');
    expect(p.label).toBe('confirmatorio');
    expect(p.targetDeltaPp).toBe(10);
    expect(p.totalScenarios).toBe(400);
    expect(p.selectionScenarios).toBe(280);
    expect(p.holdoutScenarios).toBe(120);
    expect(p.scenarios).toMatchObject({ requested: 400, available: 400, synthetic: false, trimmed: false });
    expect(p.stops).toMatchObject({ count: 4, enabled: true, boundary: 'boole', scheme: 'obf' });
    expect(p.stops.selection).toEqual([35, 70, 140, 280]); // 4 paradas auto (§3/E2)
    // E3 aprovada no portão: rigoroso pede 8 variantes com corrida (≤12).
    expect(p.variants).toMatchObject({ perIteration: 8, source: 'race', capped: false });
    expect(p.judge).toMatchObject({ mode: 'single', model: 'liquid/d1.3-ultra' });
    expect(p.keys.find((k) => k.id === 'race')?.status).toBe('applied');
    expect(p.keys.find((k) => k.id === 'looks')?.status).toBe('applied');
    expect(p.keys.find((k) => k.id === 'holdout-pinned')?.status).toBe('applied');
    // J5 ainda não mediu ganho do júri sobre o juiz único: pendente (J5).
    expect(p.pending.map((x) => [x.id, x.task])).toEqual([['jury', 'J5']]);
    expect(p.apply.sampling).toEqual({ targetDeltaPp: 10, looks: 'auto' });
    expect(p.apply.candidates).toEqual({ perIteration: 8 });
    expect(p.apply.holdout).toEqual({ pinned: true });
  });

  it('P(validar) para +10 pp entre 75% e 90% (1.000 ensaios, seed fixa, troca 6,4%, base 79%)', () => {
    expect(p.probability).not.toBeNull();
    const prob = p.probability!;
    expect(prob.trials).toBe(1000);
    expect(prob.targetDeltaPp).toBe(10);
    expect(prob.baseAccuracy).toBeCloseTo(0.79, 10);
    expect(prob.retestFlip).toBeCloseTo(0.064, 10);
    expect(prob.targetPower).toBe(SESSION_OUTCOME_POWER);
    expect(prob.seed).toBeGreaterThan(0);
    expect(prob.pValidated).toBeGreaterThanOrEqual(0.75);
    expect(prob.pValidated).toBeLessThanOrEqual(0.9);
    expect(p.certifiableDeltaPp).not.toBeNull();
    expect(p.certifiableDeltaPp!).toBeLessThanOrEqual(10);
    expect(p.certifiableMeetsTargetPower).toBe(true);
    expect(p.shortfall).toBeNull();
    expect(p.noise).toMatchObject({ source: 'default', baseAccuracy: 0.79, retestFlip: 0.064, swapRate: 0.064 });
    expect(p.noise.sigmaD).toBeCloseTo(Math.sqrt(0.064), 10);
  });

  it('é determinístico: mesma config + mesmo ruído + mesmo dataset ⇒ mesmo plano', () => {
    // 100 ensaios bastam para a igualdade byte a byte (a semente e a lógica são
    // as mesmas; o teste de 1.000 ensaios é o de P(validar) acima).
    const outra = resolveRigor(config({ rigor: 'rigoroso' }), undefined, 400, { trials: 100 });
    expect(outra).toEqual(resolveRigor(config({ rigor: 'rigoroso' }), undefined, 400, { trials: 100 }));
    expect(outra.totalScenarios).toBe(p.totalScenarios);
    expect(outra.certifiableDeltaPp).toBe(p.certifiableDeltaPp);
  });

  it('texto do plano mostra P(validar), certificável, paradas, juiz pendente e custo', () => {
    const linhas = formatRigorPlan(p).join('\n');
    expect(linhas).toContain('perfil: rigoroso (confirmatorio)');
    expect(linhas).toContain('P(validar) para +10 pp:');
    expect(linhas).toMatch(/P\(validar\) para \+10 pp: (?:7[5-9]|8\d|90)%/u);
    expect(linhas).toContain('paradas: 4 (seleção em 35, 70, 140, 280)');
    expect(linhas).toContain('variantes/iteração: 8 (corrida de candidatos)');
    expect(linhas).toContain('júri: pendente (J5)');
    expect(linhas).toContain('holdout pinado: applied');
    expect(linhas).toMatch(/certifica ganhos de \d+ pp ou mais \(poder 80%\)/u);
    expect(linhas).toContain('ruído: σd=0.25');
  });
});

describe('E1 — dado insuficiente não é erro: shortfall e menor ganho certificável', () => {
  it('biblioteca de 120 itens: usa 120, shortfall preenchido, "certifica ganhos de N pp ou mais"', () => {
    const p = resolveRigor(config({ n: 120, rigor: 'rigoroso' }), undefined, 120, { trials: 120 });
    expect(p.totalScenarios).toBe(120);
    expect(p.selectionScenarios).toBe(84);
    expect(p.holdoutScenarios).toBe(36);
    expect(p.scenarios).toMatchObject({ requested: 400, available: 120 });
    expect(p.shortfall).not.toBeNull();
    expect(p.shortfall!.totalScenarios).toBe(120);
    expect(p.shortfall!.requestedScenarios).toBe(400);
    expect(p.shortfall!.pAtTarget).toBe(p.probability!.pValidated);
    expect(p.shortfall!.certifiableDeltaPp).not.toBeNull();
    expect(p.shortfall!.neededScenarios).not.toBeNull();
    expect(p.shortfall!.neededScenarios!).toBeGreaterThan(120);
    expect(p.shortfall!.message).toMatch(/certifica ganhos de \d+ pp ou mais/u);
    expect(p.shortfall!.message).toContain('exigiria');
    expect(formatRigorPlan(p).join('\n')).toContain('shortfall: com 120 cenário(s), certifica ganhos de');
  });

  it('sampling.maxScenarios: 100 vence o perfil (400) e avisa o que deixou de ser certificável', () => {
    const cfg = config({ rigor: 'rigoroso', sampling: { maxScenarios: 100 } });
    const p = resolveRigor(cfg, undefined, 400, { trials: 120 });
    expect(p.totalScenarios).toBe(100);
    expect(p.scenarios.maxScenarios).toBe(100);
    expect(p.shortfall).not.toBeNull();
    expect(p.shortfall!.requestedScenarios).toBe(400);
    expect(p.shortfall!.totalScenarios).toBe(100);
    expect(p.shortfall!.certifiableDeltaPp).toBeGreaterThan(p.targetDeltaPp!);
    const texto = formatRigorPlan(p).join('\n');
    expect(texto).toContain('maxScenarios 100');
    expect(texto).toContain('shortfall:');
    expect(texto).toMatch(/certifica ganhos de \d+ pp ou mais/u);
  });

  it('teto sintético: perfil confirmatório sem âncora recusa `config.synthetic_stage_cap`', () => {
    const cfg: RigorConfigInput = { mode: 'training', stages: 10, rigor: 'exaustivo' };
    const issues = rigorConfigIssues(cfg);
    expect(issues.map((i) => i.code)).toEqual(['config.synthetic_stage_cap']);
    expect(issues[0]!.message).toMatch(/Teto sintético de 50/u);
    const p = resolveRigor(cfg);
    expect(p.issues.map((i) => i.code)).toEqual(['config.synthetic_stage_cap']);
    expect(p.probability?.pValidated).toBeNull(); // não simula antes de recusar
    expect(p.probability?.seed).toBeNull();
    expect(p.scenarios.synthetic).toBe(true);
    expect(p.scenarios.requested).toBe(1600);
    // `rapido` segue permitido em sintético (o configurado, como hoje).
    expect(rigorConfigIssues({ mode: 'training', stages: 10, rigor: 'rapido' })).toEqual([]);
  });
});

describe('E1 — campo explícito vence o perfil; looks: off reduz variantes; pendências não mudam comportamento', () => {
  it('alvo, paradas, variantes, painel e holdout explícitos vencem', () => {
    const p = resolveRigor(
      config({
        rigor: 'rigoroso',
        sampling: { targetDeltaPp: 12, looks: [40, 80, 160, 280] },
        candidates: { perIteration: 10 },
        holdout: { pinned: false },
        decisionJudge: { panel: ['a/1', 'a/2', 'a/3'] },
      }),
      undefined,
      400,
      { skipSimulation: true },
    );
    expect(p.targetDeltaPp).toBe(12);
    expect(p.probability!.targetDeltaPp).toBe(12);
    expect(p.stops).toMatchObject({ source: 'explicit', count: 4 });
    expect(p.stops.selection).toEqual([40, 80, 160, 280]);
    expect(p.variants).toMatchObject({ perIteration: 10, source: 'explicit' });
    expect(p.judge).toMatchObject({ mode: 'jury', panel: ['a/1', 'a/2', 'a/3'], source: 'explicit' });
    expect(p.apply.holdout).toBeUndefined();
    expect(p.apply.candidates).toBeUndefined(); // explícito já está no config
    expect(p.apply.sampling?.targetDeltaPp).toBeUndefined();
  });

  it('padrao + sampling.looks: off → 1 parada, 3 paradas do perfil não se aplicam', () => {
    const p = resolveRigor(
      config({ rigor: 'padrao', sampling: { looks: 'off' } }),
      undefined,
      200,
      { skipSimulation: true },
    );
    expect(p.stops).toMatchObject({ count: 1, enabled: false, source: 'off' });
    expect(p.stops.selection).toEqual([140]);
    expect(p.apply.sampling?.looks).toBeUndefined();
    expect(p.keys.find((k) => k.id === 'looks')?.status).toBe('explicit');
  });

  it('rigoroso + looks: off: corrida desligada e variantes reduzidas para ≤6 (config válida)', () => {
    const p = resolveRigor(
      config({ rigor: 'rigoroso', sampling: { looks: 'off' } }),
      undefined,
      400,
      { skipSimulation: true },
    );
    expect(p.variants).toMatchObject({ perIteration: 6, source: 'looks-off' });
    expect(p.keys.find((k) => k.id === 'race')?.status).toBe('skipped');
    expect(p.apply.candidates).toBeUndefined();
    expect(p.apply.sampling?.looks).toBeUndefined();
    expect(p.notes.some((n) => n.includes('sampling.looks=off'))).toBe(true);
  });

  it('chave pendente (tabela FALSA: júri→J6 e looks→E2) aparece como pendente e NÃO é aplicada', () => {
    const pendente = {
      'judging.decision.panel': { task: 'J6' },
      'sampling.looks': { task: 'E2' },
    };
    const p = resolveRigor(config({ rigor: 'rigoroso' }), undefined, 400, { pending: pendente, skipSimulation: true });
    expect(p.pending.map((x) => [x.id, x.task])).toEqual([
      ['looks', 'E2'],
      ['jury', 'J6'],
    ]);
    expect(p.stops).toMatchObject({ count: 1, enabled: false, source: 'pending' });
    expect(p.apply.sampling?.looks).toBeUndefined();
    expect(p.variants.perIteration).toBe(6); // sem paradas a corrida não tem onde eliminar
    expect(p.judge.mode).toBe('single');
    expect(p.apply.decisionJudge).toBeUndefined();
    const texto = formatRigorPlan(p).join('\n');
    expect(texto).toContain('júri: pendente (J6)');
    expect(texto).toContain('paradas: 1 (fixed-n; paradas do perfil pendentes)');
    expect(texto).toContain('variantes/iteração: 6');
    // Estrutura sem a pendência: mesmos cenários/paradas/holdout; só a chave
    // pendente não entra no patch (nada de comportamento muda por causa dela).
    const semPendencia = resolveRigor(config({ rigor: 'rigoroso' }), undefined, 400, { skipSimulation: true });
    expect(p.totalScenarios).toBe(semPendencia.totalScenarios);
    expect(p.judge.mode).toBe(semPendencia.judge.mode);
  });

  it('holdout pinado sem id nos cenários: não aplica e registra "exige cenários com id"', () => {
    const cfg = {
      mode: 'training' as const,
      stages: 200,
      customStages: anchors(200, { id: false }),
      rigor: 'padrao' as const,
    };
    const p = resolveRigor(cfg, undefined, 200, { skipSimulation: true });
    expect(p.apply.holdout).toBeUndefined();
    expect(p.keys.find((k) => k.id === 'holdout-pinned')?.status).toBe('skipped');
    expect(formatRigorPlan(p).join('\n')).toContain('exige cenários com id');
  });

  it('compare/vary (E6): perfil confirmatório liga paradas sobre os cenários, sem injetar sampling.looks', () => {
    const p = resolveRigor(
      { mode: 'compare', stages: 50, customStages: anchors(50), rigor: 'rigoroso' },
      undefined,
      50,
      { skipSimulation: true },
    );
    expect(p.stops).toMatchObject({ enabled: true, source: 'profile' });
    expect(p.stops.selection).toEqual([20, 25, 50]); // planLooks(total=50, rigoroso), sem holdout
    expect(p.keys.find((k) => k.id === 'looks')?.status).toBe('applied');
    // Parser ainda recusa `sampling.looks` explícito em compare/vary: o policy
    // da E6 lê `config.rigor`; o plano não injeta a chave no config.
    expect(p.apply.sampling?.looks).toBeUndefined();
    expect(p.notes.some((n) => n.includes('compare/vary'))).toBe(true);
    expect(formatRigorPlan(p).join('\n')).toContain('paradas: 3 (seleção em 20, 25, 50)');
    // `rapido` em compare segue sem paradas (fixed-n).
    const rapido = resolveRigor({ mode: 'compare', stages: 50, customStages: anchors(50), rigor: 'rapido' }, undefined, 50, {
      skipSimulation: true,
    });
    expect(rapido.stops).toMatchObject({ enabled: false, source: 'off', count: 1 });
  });

  it('exaustivo: corrida (12), auditoria contínua (J8) e repetições (E4) aplicadas; júri pendente (J5)', () => {
    const p = resolveRigor(config({ n: 1600, rigor: 'exaustivo' }), undefined, 1600, { skipSimulation: true });
    expect(p.variants.perIteration).toBe(12); // corrida aprovada: exaustivo pede 12
    expect(p.apply.candidates).toEqual({ perIteration: 12 });
    expect(p.apply.decisionJudge?.shadow).toBe('judge-only');
    // E4 liberou `sampling.repeats`: o perfil passa a aplicar 'auto' sem edição.
    expect(p.apply.sampling?.repeats).toBe('auto');
    expect(p.keys.find((k) => k.id === 'repeats')?.status).toBe('applied');
    // Só o júri segue atrás do portão de evidência da J5.
    expect(p.pending.map((x) => [x.id, x.task])).toEqual([['jury', 'J5']]);
  });
});

describe('E1 — ruído medido (F3): σd vira troca teste-reteste; alto → máximo observável', () => {
  it('σd=0,25 medido vira troca 6,25% e origem measured com data/pares', () => {
    const p = resolveRigor(
      config({ n: 200, rigor: 'padrao' }),
      { sigmaD: 0.25, source: 'measured', date: '2026-12-01', pairs: 40, key: 'k123' },
      200,
      { trials: 200 },
    );
    expect(p.noise).toMatchObject({
      sigmaD: 0.25,
      retestFlip: 0.0625,
      swapRate: 0.0625,
      baseAccuracy: 0.79,
      source: 'measured',
      date: '2026-12-01',
      pairs: 40,
      key: 'k123',
    });
    expect(p.noise.origin).toContain('perfil `noise` medido');
    expect(p.probability!.retestFlip).toBe(0.0625);
    expect(p.probability!.pValidated).toBeGreaterThanOrEqual(0.7);
    expect(p.probability!.pValidated).toBeLessThanOrEqual(0.95);
  });

  it('σd=0,5 (tabela antiga) limita o observável (~6,4 pp): alvo de 10 pp não é certificável', () => {
    const p = resolveRigor(
      config({ n: 120, rigor: 'rigoroso' }),
      { sigmaD: 0.5, source: 'fallback' },
      120,
    );
    expect(p.noise.retestFlip).toBeCloseTo(0.25, 10);
    expect(p.probability!.pValidated).toBe(0);
    expect(p.certifiableDeltaPp).not.toBeNull();
    expect(p.certifiableDeltaPp!).toBeLessThanOrEqual(7);
    expect(p.shortfall).not.toBeNull();
    expect(p.shortfall!.certifiableMeetsTargetPower).toBe(false);
    expect(p.notes.some((n) => n.includes('máximo observável'))).toBe(true);
    expect(formatRigorPlan(p).join('\n')).toMatch(/certifica ganhos de \d+ pp ou mais/u);
  });

  it('ruído acima do representável é limitado com aviso (nunca NaN/exceção)', () => {
    const p = resolveRigor(
      config({ n: 120, rigor: 'rigoroso' }),
      { sigmaD: 0.9, source: 'measured' },
      120,
    );
    expect(p.warnings.some((w) => w.includes('acima do representável'))).toBe(true);
    expect(p.probability!.pValidated).toBe(0);
  });
});

describe('E1 — patch idempotente, reparo (runs reproduce) e custo do plano', () => {
  it('applyRigorPlan + re-resolver com o ruído gravado reproduz P, cenários, paradas e variantes', () => {
    const base = config({ n: 400, rigor: 'rigoroso' });
    const p1 = resolveRigor(base, undefined, 400, { trials: 100 });
    const aplicado = applyRigorPlan(base, p1) as RigorConfigInput;
    expect(aplicado.stages).toBe(400);
    expect(aplicado.sampling).toMatchObject({ targetDeltaPp: 10, looks: 'auto' });
    expect(aplicado.candidates).toMatchObject({ perIteration: 8 });
    expect(aplicado.holdout).toMatchObject({ pinned: true });
    const p2 = resolveRigor(aplicado, p1.noise, 400, { trials: 100 });
    expect(stripDynamic(p2)).toEqual(stripDynamic(p1));
    expect(p2.probability!.seed).toBe(p1.probability!.seed);
    expect(p2.apply).toEqual({}); // idempotente: já está aplicado
  });

  it('custo mínimo (1ª parada) ≤ máximo (teto) e aviso do teto diário com `limits set --daily`', () => {
    const base = config({ n: 400, rigor: 'rigoroso' });
    const p = resolveRigor(base, undefined, 400, { skipSimulation: true });
    const aplicado = applyRigorPlan(base, p) as RigorConfigInput & Record<string, unknown>;
    const modelo = (id: string, prompt: number, completion: number): OpenRouterModel =>
      ({
        ...catalogItem(id, prompt, completion),
        // `catalogItem` traz os preços como TEXTO (como no /models cru); o
        // estimador consome USD/token NUMÉRICO (o catálogo normalizado).
        pricing: { prompt, completion },
      }) as unknown as OpenRouterModel;
    const models = [
      modelo('a/datagen', 1e-6, 2e-6),
      modelo('a/judge', 2e-6, 4e-6),
      modelo('a/ref', 2e-6, 4e-6),
      modelo('a/c', 1e-6, 2e-6),
      modelo('a/opt', 1e-6, 2e-6),
    ];
    const cfg = {
      ...aplicado,
      datagenModelId: 'a/datagen',
      judgeModelIds: ['a/judge'],
      referenceModelId: 'a/ref',
      contestantModelId: 'a/c',
      optimizerModelId: 'a/opt',
      iterations: 3,
      maxOutputTokens: 200,
    } as RigorConfigInput & Record<string, unknown>;
    const comCusto = attachRigorCost(p, cfg as never, models, { dailyCapUsd: 0.01 });
    expect(comCusto.cost).toBeDefined();
    expect(comCusto.cost!.minUsd).toBeGreaterThanOrEqual(0);
    expect(comCusto.cost!.maxUsd).toBeGreaterThan(comCusto.cost!.minUsd);
    expect(comCusto.cost!.exceedsDailyCap).toBe(true);
    expect(comCusto.cost!.dailyCapUsd).toBe(0.01);
    expect(comCusto.cost!.warning).toContain('limits set --daily');
    expect(formatRigorPlan(comCusto).join('\n')).toContain('aviso de custo:');
    // Sem teto diário / com teto alto: não avisa.
    const semAviso = attachRigorCost(p, cfg as never, models, { dailyCapUsd: 1e6 });
    expect(semAviso.cost!.exceedsDailyCap).toBeUndefined();
    expect(semAviso.cost!.warning).toBeUndefined();
    // Sem `rigor`: nada de custo de plano (não muda record/saída de main).
    const inativo = resolveRigor({ mode: 'training', stages: 10 });
    expect(attachRigorCost(inativo, cfg as never, models).cost).toBeUndefined();
  });
});

describe('E1 — desfecho de sessão sem promoção (sessionDecision)', () => {
  const plano = (pValidated: number, extra: Partial<RigorPlan> = {}): RigorPlan =>
    ({
      active: true,
      profile: 'rigoroso',
      label: 'confirmatorio',
      targetDeltaPp: 10,
      certifiableDeltaPp: 10,
      totalScenarios: 400,
      scenarios: { total: 400, selection: 280, holdout: 120 },
      probability: { pValidated, targetPower: 0.8, neededScenarios: 400, targetDeltaPp: 10, n: 400 },
      shortfall: null,
      ...extra,
    }) as unknown as RigorPlan;

  it('P(validar) ≥ 80% → "sem ganho detectável acima de 10 pp (poder 80%)"', () => {
    const s = { plan: plano(0.85), bestPromptByIteration: [{ gate: { decision: 'held' } }] };
    expect(sessionOutcomeOf(s)).toBe('no-detectable-gain');
    expect(sessionOutcomeText(s)).toBe('sem ganho detectável acima de 10 pp (poder 80%)');
  });

  it('P(validar) < 80% → "sem poder para concluir", com o n que faltaria', () => {
    const s = {
      plan: plano(0.3, {
        scenarios: { total: 120 } as never,
        probability: { pValidated: 0.3, targetPower: 0.8, neededScenarios: 377, targetDeltaPp: 10, n: 120 } as never,
        shortfall: { neededScenarios: 377 } as never,
      }),
    };
    expect(sessionOutcomeOf(s)).toBe('insufficient-power');
    const texto = sessionOutcomeText(s)!;
    expect(texto).toContain('sem poder para concluir');
    expect(texto).toContain('P(validar)=30%');
    expect(texto).toContain('faltam 257 cenário(s)');
    expect(texto).toContain('N=377');
  });

  it('sessão com promoção, sem plano ou sem alvo NÃO recebe desfecho novo (nada muda)', () => {
    expect(
      sessionOutcomeOf({ plan: plano(0.85), bestPromptByIteration: [{ gate: { decision: 'promoted' } }] }),
    ).toBeUndefined();
    expect(sessionOutcomeOf({ plan: plano(0.85), promoted: true })).toBeUndefined();
    expect(sessionOutcomeText({ plan: plano(0.85), promoted: true })).toBeUndefined();
    expect(sessionOutcomeOf({})).toBeUndefined();
    expect(sessionOutcomeOf({ plan: { ...plano(0.85), targetDeltaPp: null } as never })).toBeUndefined();
    // Sem promoção e sem plano, o texto de main segue intacto.
    expect(sessionOutcomeText({ bestPromptByIteration: [{ gate: { decision: 'held' } }] })).toBeUndefined();
  });

  it('`outcome` gravado tem prioridade sobre a derivação pela P planejada', () => {
    const s = { plan: plano(0.85), outcome: 'insufficient-power' as const };
    expect(sessionOutcomeOf(s)).toBe('insufficient-power');
    expect(sessionOutcomeText(s)).toContain('sem poder para concluir');
  });
});
