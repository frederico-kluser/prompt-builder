// J7 — BANDAS CALIBRADAS POR MODELO E DEFINIÇÃO: núcleo puro + integração.
//
// Cobre os critérios e cenários da J7:
//   - `fitThresholdsGuaranteed` (Clopper-Pearson, MIN_FIT_POINTS = 20) e a
//     simulação de 500 pontos (alvo 0,95 / delta 0,1) com a taxa do método
//     empírico atual ao lado;
//   - cenários 1 (auto ≈ 0,8 com cobertura/limite), 2 (auto desligado: tudo
//     escala), 3 (12 pontos → recusa), 4 (política de outro modelo/spec),
//     6 (júri com confiança mínima do principal), 7 (banda explícita vence a
//     política, com aviso no plano);
//   - política no contrato do juiz (sem política, texto/hash iguais aos de
//     antes), validação de arquivo (`judge-bench-policy@1`) e erros do pré-voo.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  autoBandCoverageOf,
  BUILTIN_JUDGE_SPEC,
  clopperPearsonUpper,
  fitThresholdsGuaranteed,
  FIT_DELTA_DEFAULT,
  FIT_TARGET_DEFAULT,
  hashJudgeSpec,
  JUDGE_POLICY_FORMAT,
  JUDGE_POLICY_TABLE,
  judgeAuditPolicyOf,
  JudgePolicyResolutionError,
  MIN_FIT_POINTS,
  policyContractClause,
  policyDiagnosticsOf,
  resolveJudgePolicy,
  validateJudgePolicy,
  type JudgePolicy,
  type JudgePolicyRow,
} from '../src/engine/judgeSpec/index.js';
import { AUTO_OFF, fitThresholds } from '../src/engine/jev/calibration.js';
import {
  buildDecisionJudgeSpec,
  DECISION_JUDGE_BANDS_DEFAULT,
  decisionJudgeCellFrom,
  decisionJudgeContractText,
  decisionJudgePlan,
  judgeDuelOrderDecision,
  judgeStageReferenceDecision,
} from '../src/decisionJudge.js';
import { aggregateJury } from '../src/engine/judgeJury.js';
import { runPreflight, type PreflightDeps } from '../src/cli/preflight.js';
import { EXIT } from '../src/cli/output.js';
import { createGateway, parseModelsPayload, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import { catalogItem, fakeOpenRouter, noSleep, type FakeDecisionReply, type FakeRequest } from './fakeOpenRouter.js';
import { answerFor } from './fakeDecisions.js';
import type {
  CompetitorResponse,
  Contestant,
  DecisionJudgeConfig,
  RunConfig,
  StageSpec,
  Verdict,
} from '../src/types.js';

const KEY = 'sk-or-v1-fake-key-para-teste-j7-bandas-000000000';
const LIQUID = 'liquid/d1.3-ultra';
const BISON = 'baseten/bison-1';
const CLEF2 = 'cloudflare/clef-2';
const SPEC_HASH = hashJudgeSpec(BUILTIN_JUDGE_SPEC);
const BENCH_HASH = `sha256:${'b'.repeat(64)}`;

/** Contexto de resolução usado nos testes (modelo único, `builtin@1`). */
const ctxBase = {
  model: LIQUID,
  specId: 'builtin@1',
  specHash: SPEC_HASH,
  aggregation: 'single' as const,
  defaults: { auto: DECISION_JUDGE_BANDS_DEFAULT.auto, hitl: DECISION_JUDGE_BANDS_DEFAULT.hitl },
};

/** Política válida e medida (fixture de teste; NÃO é linha da tabela embutida). */
function policyFor(over: Partial<JudgePolicy> = {}): JudgePolicy {
  return {
    format: JUDGE_POLICY_FORMAT,
    version: 1,
    model: LIQUID,
    specId: 'builtin@1',
    specHash: SPEC_HASH,
    aggregation: 'single',
    auto: 0.8,
    hitl: 0.5,
    targetPrecision: 0.95,
    delta: 0.1,
    n: 200,
    coverage: 0.6,
    precision: 0.97,
    upperErrorLimit: 0.04,
    benchHash: BENCH_HASH,
    fittedAt: '2026-12-14T12:00:00.000Z',
    ...over,
  };
}

function rowFor(over: Partial<JudgePolicyRow> = {}): JudgePolicyRow {
  const { format: _f, version: _v, ...row } = policyFor(over as Partial<JudgePolicy>);
  return row;
}

// ---------------------------------------------------------------------------
// Clopper-Pearson + ajuste garantido
// ---------------------------------------------------------------------------

describe('J7 — Clopper-Pearson (limite superior exato do erro)', () => {
  it('casos fechados: 0 erros = 1 − delta^(1/n); todos errados = 1; cresce com erros e diminui com n', () => {
    expect(clopperPearsonUpper(0, 10, 0.1)).toBeCloseTo(1 - Math.pow(0.1, 0.1), 12);
    expect(clopperPearsonUpper(10, 10, 0.1)).toBe(1);
    expect(clopperPearsonUpper(3, 100, 0.1)).toBeGreaterThan(clopperPearsonUpper(1, 100, 0.1));
    expect(clopperPearsonUpper(1, 100, 0.1)).toBeGreaterThan(clopperPearsonUpper(1, 200, 0.1));
    // Valores conhecidos (verificados por P(Bin(n,p) ≤ k) = delta).
    expect(clopperPearsonUpper(0, 10, 0.1)).toBeCloseTo(0.205672, 5);
    expect(clopperPearsonUpper(1, 100, 0.1)).toBeCloseTo(0.038339, 5);
    expect(clopperPearsonUpper(15, 500, 0.1)).toBeCloseTo(0.042316, 5);
  });
});

describe('J7 — fitThresholdsGuaranteed: cenários 1, 2 e 3', () => {
  /**
   * Cenário 1: 500 pontos; 465 acima de 0,8 com precisão real ~0,97 e 35
   * abaixo de 0,8 errados. O ajuste deve parar em auto ≈ 0,8, reportando
   * cobertura, precisão e o limite de Clopper-Pearson.
   */
  const cenario1 = (): { signal: number; correct: boolean }[] => {
    const pts: { signal: number; correct: boolean }[] = [];
    for (let i = 0; i < 465; i += 1) {
      const signal = Math.round((0.8 + (i % 20) * 0.01) * 100) / 100;
      pts.push({ signal, correct: i % 33 !== 0 }); // 15 erros em 465 ⇒ 0,9677
    }
    for (let i = 0; i < 35; i += 1) {
      const signal = Math.round((0.4 + (i % 15) * 0.01) * 100) / 100;
      pts.push({ signal, correct: false });
    }
    return pts;
  };

  it('cenário 1: auto ≈ 0,8, cobertura e limite reportados (e abaixo de 0,8 o limite fura)', () => {
    const pts = cenario1();
    const r = fitThresholdsGuaranteed(pts, FIT_TARGET_DEFAULT, FIT_DELTA_DEFAULT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.autoDisabled).toBe(false);
    expect(r.auto).toBeCloseTo(0.8, 6);
    expect(r.n).toBe(500);
    expect(r.nAuto).toBe(465);
    expect(r.coverage).toBeCloseTo(0.93, 4);
    expect(r.precision).toBeCloseTo(0.9677, 4);
    expect(r.upperErrorLimit).not.toBeNull();
    expect(r.upperErrorLimit as number).toBeLessThanOrEqual(1 - FIT_TARGET_DEFAULT);
    expect(r.upperErrorLimit as number).toBeCloseTo(0.0455, 3);
    expect(r.hitl).toBe(0.5);
    expect(r.message).toMatch(/auto 0\.8/);
    expect(r.message).toMatch(/cobertura 0\.93/);
    // O cenário 1 só para em 0,8 porque o grupo de 0,79 (errado) já fura.
    expect(pts.filter((p) => p.signal >= 0.79 && p.signal < 0.8 && p.correct)).toHaveLength(0);
  });

  it('cenário 2: nenhum limiar aprova → auto desligado (tudo escala), relatório explica', () => {
    // 500 pontos em que o erro é alto em todos os limiares (todos errados).
    const pts = Array.from({ length: 500 }, (_, i) => ({
      signal: Math.round((0.5 + (i % 50) * 0.01) * 100) / 100,
      correct: false,
    }));
    const r = fitThresholdsGuaranteed(pts, FIT_TARGET_DEFAULT, FIT_DELTA_DEFAULT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.autoDisabled).toBe(true);
    expect(r.auto).toBeNull();
    expect(r.hitl).toBe(0.5);
    expect(r.coverage).toBe(0);
    expect(r.precision).toBeNull();
    expect(r.upperErrorLimit).toBeNull();
    expect(r.nAuto).toBe(0);
    expect(r.message).toMatch(/auto DESLIGADA/);
    expect(r.message).toMatch(/tudo escala/);
    // Limiar desligado no motor = AUTO_OFF (1.01): sinal máximo (1.0) NÃO é auto.
    const { spec } = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x' });
    void spec;
    const questions = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x' }).questions;
    const cell = decisionJudgeCellFrom(
      {
        verdict: answerFor({ type: 'choice', criteria: { resolve: '', parcial: '', nao: '' } }, 'resolve', 0.99, 1),
      },
      questions,
      { auto: AUTO_OFF, hitl: 0.5 },
    );
    expect(cell.band).toBe('hitl');
  });

  it('cenário 3: 12 pontos → recusa com mínimo de 20 (MIN_FIT_POINTS)', () => {
    const pts = Array.from({ length: 12 }, (_, i) => ({ signal: 0.9, correct: i < 11 }));
    const r = fitThresholdsGuaranteed(pts, FIT_TARGET_DEFAULT, FIT_DELTA_DEFAULT);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('min-points');
    expect(r.minPoints).toBe(MIN_FIT_POINTS);
    expect(MIN_FIT_POINTS).toBe(20);
    expect(r.n).toBe(12);
    expect(r.message).toMatch(/mínimo de 20/);
  });

  it('ignora sinal não finito e valida alvo/delta', () => {
    const good = Array.from({ length: 20 }, (_, i) => ({ signal: 0.9 + (i % 5) * 0.01, correct: i !== 0 }));
    const comLixo = [...good, { signal: Number.NaN, correct: true }, { signal: Number.POSITIVE_INFINITY, correct: false }];
    const r = fitThresholdsGuaranteed(comLixo, 0.9, 0.1);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.n).toBe(20);
    expect(fitThresholdsGuaranteed(good, 0, 0.1)).toMatchObject({ ok: false, reason: 'invalid-params' });
    expect(fitThresholdsGuaranteed(good, 0.95, 0)).toMatchObject({ ok: false, reason: 'invalid-params' });
  });
});

// ---------------------------------------------------------------------------
// Simulação (critério de aceite): 500 pontos, alvo 0,95, delta 0,1
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('J7 — simulação: garantia vs método empírico atual (500 pontos, alvo 0,95, delta 0,1)', () => {
  it('banda auto com precisão real ≥ 0,95 em ≥ 90% das repetições; taxa do empírico ao lado', () => {
    const reps = 400;
    const rand = mulberry32(20261214);
    let gOk = 0;
    let gDisabled = 0;
    let eOk = 0;
    let eDisabled = 0;
    for (let r = 0; r < reps; r += 1) {
      // Precisão real cresce com o sinal: 0,89 + 0,11·s (média 0,945).
      const pts: { signal: number; correct: boolean; pTrue: number }[] = [];
      for (let i = 0; i < 500; i += 1) {
        const signal = Math.round(rand() * 100) / 100;
        const pTrue = 0.89 + 0.11 * signal;
        pts.push({ signal, pTrue, correct: rand() < pTrue });
      }
      const realPrecision = (auto: number): number => {
        const sel = pts.filter((p) => p.signal >= auto);
        return sel.reduce((s, p) => s + p.pTrue, 0) / sel.length;
      };
      const g = fitThresholdsGuaranteed(pts, 0.95, 0.1);
      if (g.ok) {
        if (g.autoDisabled) gDisabled += 1;
        else if (realPrecision(g.auto as number) >= 0.95 - 1e-12) gOk += 1;
      }
      // Método empírico ATUAL (fitThresholds com suporte mínimo de 5, sem margem).
      const e = fitThresholds(pts, 0.95, 0.5);
      if (e.auto > 1) eDisabled += 1;
      else if (realPrecision(e.auto) >= 0.95 - 1e-12) eOk += 1;
    }
    const gRate = gOk / reps;
    const eRate = eOk / reps;
    const resumo = `garantido=${(gRate * 100).toFixed(1)}% (desligados=${gDisabled}) · empírico=${(eRate * 100).toFixed(1)}% (desligados=${eDisabled})`;
    // Visível na saída do teste (além da mensagem das asserções): a taxa do
    // método empírico atual ao lado da taxa do ajuste garantido.
    console.log(`[J7 simulação 500 pontos · alvo 0,95 · delta 0,1 · ${reps} repetições] ${resumo}`);
    // Critério: ≥ 90% das repetições com a banda auto em 0,95 ou mais.
    expect(gRate, resumo).toBeGreaterThanOrEqual(0.9);
    // O método empírico (sem margem) fica bem abaixo — taxa mostrada ao lado.
    expect(eRate, resumo).toBeLessThan(0.9);
    expect(gRate - eRate, resumo).toBeGreaterThan(0.3);
    // Auto desligado é raro (mas honesto quando ocorre).
    expect(gDisabled / reps, resumo).toBeLessThan(0.05);
  });
});

// ---------------------------------------------------------------------------
// Validação do arquivo de política e tabela embutida
// ---------------------------------------------------------------------------

describe('J7 — judge-bench-policy@1: validação e tabela embutida', () => {
  it('a tabela embutida está VAZIA (nenhuma campanha paga da J5 foi executada; nada inventado)', () => {
    expect(JUDGE_POLICY_TABLE).toEqual([]);
  });

  it('aceita a política medida e recusa os campos inconsistentes', () => {
    expect(validateJudgePolicy(policyFor()).ok).toBe(true);
    const autoMaiorQueHitl = validateJudgePolicy(policyFor({ auto: 0.4, hitl: 0.5 }));
    expect(autoMaiorQueHitl.ok).toBe(false);
    if (!autoMaiorQueHitl.ok) expect(autoMaiorQueHitl.issues.some((i) => i.path === 'hitl')).toBe(true);

    const semPontos = validateJudgePolicy(policyFor({ n: 19 }));
    expect(semPontos.ok).toBe(false);
    if (!semPontos.ok) expect(semPontos.error).toMatch(/MIN_FIT_POINTS|≥ 20/);

    const minSemJuri = validateJudgePolicy(policyFor({ aggregation: 'single', minMainConfidence: 0.8 }));
    expect(minSemJuri.ok).toBe(false);
    if (!minSemJuri.ok) expect(minSemJuri.issues.some((i) => i.path === 'minMainConfidence')).toBe(true);

    const desligadoComPrecisao = validateJudgePolicy(
      policyFor({ auto: null, coverage: 0, precision: 0.9, upperErrorLimit: 0.03 }),
    );
    expect(desligadoComPrecisao.ok).toBe(false);

    const limiteAcimaDoAlvo = validateJudgePolicy(policyFor({ upperErrorLimit: 0.06 }));
    expect(limiteAcimaDoAlvo.ok).toBe(false);
    if (!limiteAcimaDoAlvo.ok) expect(limiteAcimaDoAlvo.issues.some((i) => i.path === 'upperErrorLimit')).toBe(true);

    const arquivoErrado = validateJudgePolicy({ ...policyFor(), format: 'outro@1' });
    expect(arquivoErrado.ok).toBe(false);
    expect(validateJudgePolicy('calibrated').ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Resolução: default, calibrada (tabela injetada), arquivo, overrides, erros
// ---------------------------------------------------------------------------

describe('J7 — resolveJudgePolicy: precedência, validação por modelo/spec/agregação e cenário 7', () => {
  it('sem policy (ou "default"): bandas 0,90/0,50 e contrato byte a byte igual ao de antes', () => {
    const semPolicy = resolveJudgePolicy({ policy: undefined, context: ctxBase });
    expect(semPolicy.ok).toBe(true);
    if (!semPolicy.ok) return;
    expect(semPolicy.resolved).toMatchObject({ source: 'default', applied: false, auto: 0.9, hitl: 0.5 });
    const comDefault = resolveJudgePolicy({ policy: 'default', context: ctxBase });
    expect(comDefault.ok && comDefault.resolved.auto).toBe(0.9);

    // Sem policy, o texto do contrato é o de main (J1 dourado) e nada de
    // política aparece no contrato/record.
    const contract = decisionJudgeContractText(undefined);
    expect(contract).not.toMatch(/Política de bandas/);
    expect(contract).toContain('bandas auto 0.9 / hitl 0.5');
    expect(decideContract(policyFor())).toContain('Política de bandas');
  });

  it('calibrated sem linha para o par → recusa com o comando judge bench fit (cenário/critério)', () => {
    const r = resolveJudgePolicy({ policy: 'calibrated', context: { ...ctxBase, model: BISON } });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('judge_policy.missing_row');
    expect(r.error.message).toMatch(/judge bench fit/);
    expect(r.error.message).toMatch(/--model "baseten\/bison-1"/);
    expect(r.error.hint).toMatch(/judge bench fit/);
    expect(r.error.details).toMatchObject({ model: BISON, specId: 'builtin@1', aggregation: 'single', tableRows: 0 });
  });

  it('calibrated com linha injetada (teste) aplica auto/hitl e a política entra no contrato', () => {
    const table: JudgePolicyRow[] = [rowFor()];
    const r = resolveJudgePolicy({ policy: 'calibrated', context: ctxBase, table });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.resolved).toMatchObject({ source: 'calibrated', applied: true, auto: 0.8, hitl: 0.5 });
    expect(r.resolved.policyHash).toBeTruthy();
    const clause = policyContractClause(r.resolved);
    expect(clause).toContain('Política de bandas: calibrada');
    expect(clause).toContain('alvo 0.95');
    expect(clause).toContain('n 200');
    expect(clause).toContain(`banco ${BENCH_HASH}`);
  });

  it('a chave da tabela inclui a agregação: single × unanimous escolhem linhas diferentes', () => {
    const table: JudgePolicyRow[] = [
      rowFor({ aggregation: 'single', auto: 0.8, hitl: 0.5 }),
      rowFor({ aggregation: 'unanimous', auto: 0.85, hitl: 0.55, minMainConfidence: 0.9, precision: 0.98, upperErrorLimit: 0.03, coverage: 0.7 }),
    ];
    const single = resolveJudgePolicy({ policy: 'calibrated', context: ctxBase, table });
    expect(single.ok && single.resolved).toMatchObject({ auto: 0.8, hitl: 0.5, aggregation: 'single' });
    const jury = resolveJudgePolicy({
      policy: 'calibrated',
      context: { ...ctxBase, aggregation: 'unanimous' },
      table,
    });
    expect(jury.ok && jury.resolved).toMatchObject({ auto: 0.85, hitl: 0.55, minMainConfidence: 0.9, aggregation: 'unanimous' });
  });

  it('cenário 7: policy calibrated + autoBand 0.8 → vale 0.8, aviso no plano e override no contrato', () => {
    const table: JudgePolicyRow[] = [rowFor({ auto: 0.85, hitl: 0.55, precision: 0.98, upperErrorLimit: 0.03 })];
    const cfg: DecisionJudgeConfig = { policy: 'calibrated', autoBand: 0.8 };
    const plan = decisionJudgePlan(cfg, { stages: [STAGE], hasGenerated: false, policyTable: table });
    expect(plan.policy.auto).toBe(0.8);
    expect(plan.policy.hitl).toBe(0.55);
    expect(plan.policy.overridden).toEqual(['autoBand']);
    expect(plan.warnings.join('\n')).toMatch(/autoBand explícito 0\.8 venceu a política \(auto 0\.85\)/);
    const contract = decisionJudgeContractTextFor(cfg, table);
    expect(contract).toContain('bandas auto 0.8 / hitl 0.55');
    expect(contract).toContain('autoBand explícito 0.8 venceu a política (auto ajustado 0.85)');
    // hitlBand explícito também vence.
    const r2 = resolveJudgePolicy({
      policy: policyFor({ aggregation: 'single' }),
      context: { ...ctxBase, hitlBand: 0.4 },
    });
    expect(r2.ok && r2.resolved).toMatchObject({ auto: 0.8, hitl: 0.4, overridden: ['hitlBand'] });
    expect(r2.ok && r2.resolved.warnings.join('\n')).toMatch(/hitlBand explícito 0\.4 venceu a política/);
  });

  it('cenário 4: política de outro modelo / outra spec / outra agregação é recusada', () => {
    const outroModelo = resolveJudgePolicy({
      policy: policyFor({ model: LIQUID }),
      context: { ...ctxBase, model: BISON },
    });
    expect(outroModelo.ok).toBe(false);
    if (!outroModelo.ok) {
      expect(outroModelo.error.code).toBe('judge_policy.model_mismatch');
      expect(outroModelo.error.message).toMatch(/liquid\/d1\.3-ultra/);
      expect(outroModelo.error.message).toMatch(/baseten\/bison-1/);
    }

    const outraSpec = resolveJudgePolicy({
      policy: policyFor({ specId: 'outra-spec@1', specHash: `sha256:${'c'.repeat(64)}` }),
      context: ctxBase,
    });
    expect(outraSpec.ok).toBe(false);
    if (!outraSpec.ok) {
      expect(outraSpec.error.code).toBe('judge_policy.spec_mismatch');
      expect(outraSpec.error.message).toMatch(/outra-spec@1/);
    }

    const mesmaIdOutroHash = resolveJudgePolicy({
      policy: policyFor({ specHash: `sha256:${'d'.repeat(64)}` }),
      context: ctxBase,
    });
    expect(mesmaIdOutroHash.ok).toBe(false);
    if (!mesmaIdOutroHash.ok) {
      expect(mesmaIdOutroHash.error.code).toBe('judge_policy.spec_mismatch');
      expect(mesmaIdOutroHash.error.message).toMatch(/mesmo id, conteúdo diferente/);
    }

    const outraAgregacao = resolveJudgePolicy({
      policy: policyFor({ aggregation: 'single' }),
      context: { ...ctxBase, aggregation: 'unanimous' },
    });
    expect(outraAgregacao.ok).toBe(false);
    if (!outraAgregacao.ok) expect(outraAgregacao.error.code).toBe('judge_policy.aggregation_mismatch');
  });

  it('política com auto desligado: AUTO_OFF no motor, tudo escala, hitl continua valendo', () => {
    const p = policyFor({ auto: null, coverage: 0, precision: null, upperErrorLimit: null });
    const r = resolveJudgePolicy({ policy: p, context: ctxBase });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.resolved.autoDisabled).toBe(true);
    expect(r.resolved.auto).toBe(AUTO_OFF);
    expect(r.resolved.hitl).toBe(0.5);
  });

  it('`{ path }` que chega ao motor é recusado (só o CLI lê arquivo)', () => {
    const r = resolveJudgePolicy({ policy: { path: 'policy.json' }, context: ctxBase });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('judge_policy.path_unresolved');
  });

  it('calibrated com as DUAS bandas explícitas resolve sem linha (vence a política) e avisa', () => {
    const r = resolveJudgePolicy({
      policy: 'calibrated',
      context: { ...ctxBase, autoBand: 0.8, hitlBand: 0.45 },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.resolved).toMatchObject({ applied: false, auto: 0.8, hitl: 0.45, overridden: ['autoBand', 'hitlBand'] });
    expect(r.resolved.warnings.join('\n')).toMatch(/explícitos venceram a política/);
  });
});

// Helper: contrato para uma config com tabela injetada (via decisão com policy
// de arquivo equivalente, já que `decisionJudgeContractText` usa a tabela real).
function decisionJudgeContractTextFor(cfg: DecisionJudgeConfig, table: JudgePolicyRow[]): string {
  // Injeta a linha numa cópia da tabela real não é possível (const); o teste
  // do contrato com a MESMA política usa a forma de arquivo (objeto inline),
  // que tem a mesma cláusula e os mesmos overrides.
  const row = table[0];
  if (!row) return decisionJudgeContractText(cfg);
  const policy: JudgePolicy = { format: JUDGE_POLICY_FORMAT, version: 1, ...row };
  return decisionJudgeContractText({ ...cfg, policy });
}

function decideContract(policy: JudgePolicy): string {
  return decisionJudgeContractText({ policy });
}

// ---------------------------------------------------------------------------
// Júri com confiança mínima do membro principal (cenário 6)
// ---------------------------------------------------------------------------

describe('J7 — júri: confiança mínima do membro principal (cenário 6)', () => {
  it('aggregateJury: unanimidade com principal abaixo do mínimo vira hitl; acima continua auto', () => {
    const votes = [{ verdict: 'resolve' }, { verdict: 'resolve' }, { verdict: 'resolve' }];
    const abaixo = aggregateJury(votes, 'unanimous', { minMainConfidence: 0.8, mainConfidence: 0.7 });
    expect(abaixo.band).toBe('hitl');
    expect(abaixo.verdict).toBe('resolve');
    expect(abaixo.motivo).toMatch(/confiança do principal 0\.7 < mínimo 0\.8/);
    expect(abaixo.motivo).toMatch(/auto barrado \(hitl\)/);

    const acima = aggregateJury(votes, 'unanimous', { minMainConfidence: 0.8, mainConfidence: 0.9 });
    expect(acima.band).toBe('auto');
    expect(acima.verdict).toBe('resolve');

    const ausente = aggregateJury(votes, 'unanimous', { minMainConfidence: 0.8 });
    expect(ausente.band).toBe('hitl');
    expect(ausente.motivo).toMatch(/confiança do principal ausente/);

    // Sem `minMainConfidence`, comportamento da J6 intacto.
    expect(aggregateJury(votes, 'unanimous').band).toBe('auto');
    // majority: maioria no auto também exige o principal.
    const maj = aggregateJury(
      [{ verdict: 'resolve' }, { verdict: 'resolve' }, { verdict: 'parcial' }],
      'majority',
      { minMainConfidence: 0.8, mainConfidence: 0.7 },
    );
    expect(maj.band).toBe('hitl');
    expect(maj.verdict).toBe('resolve');
  });

  it('julgamento real com júri de 3 e política de confiança mínima: principal 0,7 → hitl; 0,9 → auto', async () => {
    const policy = policyFor({
      aggregation: 'unanimous',
      auto: 0.8,
      hitl: 0.5,
      minMainConfidence: 0.8,
    });
    const member = (verdict: Verdict, confidence: number) => (req: FakeRequest): FakeDecisionReply => {
      const answers: Record<string, unknown> = {};
      for (const [qid, raw] of Object.entries((req.questions ?? {}) as Record<string, unknown>)) {
        const q = raw as { type?: unknown; criteria?: unknown };
        answers[qid] = qid === 'verdict' ? answerFor(q, verdict, 0.9, confidence) : answerFor(q, true, 0.9, confidence);
      }
      return { answers };
    };
    const run = async (principalConf: number) => {
      const fake = fakeOpenRouter({
        decisions: (req) => {
          if (req.model === LIQUID) return member('resolve', principalConf)(req);
          if (req.model === BISON || req.model === CLEF2) return member('resolve', 0.95)(req);
          return { status: 400, bodyText: `membro inesperado: ${req.model}` };
        },
      });
      const anterior = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }) as unknown as OpenRouterGateway);
      try {
        const r = await judgeStageReferenceDecision({
          stage: STAGE,
          responses: [resp('c1', 'pagamentos — cobrança duplicada.')],
          contestants: [contestant('c1')],
          judgeModelIds: [],
          apiKey: KEY,
          decisionJudge: {
            panel: [LIQUID, BISON, CLEF2],
            aggregation: 'unanimous',
            policy,
          },
        });
        return r;
      } finally {
        setDefaultGateway(anterior);
      }
    };

    const baixo = await run(0.7);
    expect(baixo.decisionByContestant?.c1?.band).toBe('hitl');
    expect(baixo.decisionByContestant?.c1?.verdict).toBe('resolve');
    expect(baixo.verdictByContestant.c1).toBe('resolve');
    expect(baixo.verdictSourceByContestant.c1).toBe('decision');
    expect(baixo.confidenceByContestant?.c1).toBe('media');

    const alto = await run(0.9);
    expect(alto.decisionByContestant?.c1?.band).toBe('auto');
    expect(alto.verdictByContestant.c1).toBe('resolve');
    expect(alto.verdictSourceByContestant.c1).toBe('decision');
    expect(alto.confidenceByContestant?.c1).toBe('alta');
  });

  it('ordem de duelo: unanimidade com principal abaixo do mínimo cai em hitl (e escala ao fallback)', async () => {
    const policy = policyFor({ aggregation: 'unanimous', auto: 0.8, hitl: 0.5, minMainConfidence: 0.8 });
    const duelVote = (choice: 'a_melhor' | 'b_melhor' | 'empate', confidence: number) => (req: FakeRequest): FakeDecisionReply => ({
      answers: {
        vencedor: answerFor(
          { type: 'choice', criteria: { a_melhor: '', b_melhor: '', empate: '' } },
          choice,
          0.9,
          confidence,
        ),
      },
    });
    const runDuel = async (principalConf: number) => {
      const fake = fakeOpenRouter({
        decisions: (req) => {
          if (req.model === LIQUID) return duelVote('a_melhor', principalConf)(req);
          if (req.model === BISON || req.model === CLEF2) return duelVote('a_melhor', 0.95)(req);
          return { status: 400, bodyText: `membro inesperado: ${req.model}` };
        },
      });
      const anterior = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }) as unknown as OpenRouterGateway);
      let fallbackCalls = 0;
      try {
        const r = await judgeDuelOrderDecision({
          apiKey: KEY,
          stage: STAGE,
          reference: STAGE.reference ?? '',
          textA: 'A',
          textB: 'B',
          decisionJudge: { panel: [LIQUID, BISON, CLEF2], aggregation: 'unanimous', policy },
          fallback: async () => {
            fallbackCalls += 1;
            return { ok: false, calls: 0, error: { kind: 'judge_failed', message: 'fallback fora do ar' } };
          },
        });
        return { r, fallbackCalls };
      } finally {
        setDefaultGateway(anterior);
      }
    };
    const baixo = await runDuel(0.7);
    expect(baixo.fallbackCalls).toBe(1);
    expect(baixo.r.ok).toBe(true);
    if (baixo.r.ok) {
      expect(baixo.r.value.winner).toBe('A');
      expect(baixo.r.value.confianca).toBe('media');
    }
    const alto = await runDuel(0.9);
    expect(alto.fallbackCalls).toBe(0);
    expect(alto.r.ok).toBe(true);
    if (alto.r.ok) {
      expect(alto.r.value.winner).toBe('A');
      expect(alto.r.value.confianca).toBe('alta');
    }
  });
});

// ---------------------------------------------------------------------------
// Pré-voo (exit 3) — critérios da J7
// ---------------------------------------------------------------------------

const CATALOG = parseModelsPayload({
  data: [
    catalogItem(LIQUID, 1e-6, 0),
    catalogItem(BISON, 1e-6, 0),
    catalogItem(CLEF2, 1e-6, 0),
    catalogItem('fake/a', 1e-6, 2e-6),
    catalogItem('fake/b', 1e-6, 2e-6),
    catalogItem('fake/judge', 3e-6, 1.5e-5),
    catalogItem('fake/ref', 1e-6, 2e-6),
  ],
});

const PREFLIGHT_DEPS: PreflightDeps = {
  loadCatalog: async () => ({
    models: CATALOG,
    catalogSource: 'disk' as const,
    catalogScope: 'key' as const,
    fetchedAt: Date.now(),
  }),
  checkKey: async () => ({ limitRemainingUsd: 1000 }),
  info: () => undefined,
  warn: () => undefined,
};

function preflightInput(cfg: Partial<RunConfig>) {
  return {
    config: {
      mode: 'compare',
      theme: 'suporte',
      stages: 1,
      customStages: [STAGE],
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      referenceJudging: true,
      competitorModelIds: ['fake/a', 'fake/b'],
      duels: false,
      finalists: 0,
      timeoutMs: 5_000,
      budgetUsd: 100,
      ...cfg,
    } as RunConfig,
    budget: { kind: 'usd' as const, usd: 100 },
    apiKey: KEY,
    yes: true,
    force: false,
    agentContext: false,
  };
}

function cliErrorOf(err: unknown): { code?: number; errorCode?: string; message?: string; hint?: string } {
  const e = err as { code?: number; errorCode?: string; message?: string; hint?: string; details?: unknown };
  // CliError guarda `code` (exit) e `errorCode`.
  return e;
}

describe('J7 — pré-voo: política de arquivo/calibrada e avisos do plano', () => {
  it('política para liquid/d1.3-ultra e run com baseten/bison-1 → exit 3 por modelo diferente (cenário 4)', async () => {
    const cfg = preflightInput({
      decisionJudge: { decisionModelId: BISON, policy: policyFor({ model: LIQUID }) },
    });
    let erro: ReturnType<typeof cliErrorOf> | undefined;
    try {
      await runPreflight(cfg, PREFLIGHT_DEPS, 'real');
    } catch (err) {
      erro = cliErrorOf(err);
    }
    expect(erro).toBeDefined();
    expect(erro?.code).toBe(EXIT.CONFIG);
    expect(erro?.errorCode).toBe('judge_policy.model_mismatch');
    expect(erro?.message).toMatch(/liquid\/d1\.3-ultra/);
    expect(erro?.message).toMatch(/baseten\/bison-1/);
  });

  it('política de outra spec → exit 3 por spec diferente', async () => {
    const cfg = preflightInput({
      decisionJudge: { decisionModelId: LIQUID, policy: policyFor({ specId: 'outra@1', specHash: `sha256:${'e'.repeat(64)}` }) },
    });
    await expect(runPreflight(cfg, PREFLIGHT_DEPS, 'real')).rejects.toMatchObject({
      code: EXIT.CONFIG,
      errorCode: 'judge_policy.spec_mismatch',
    });
  });

  it('policy: calibrated sem linha → exit 3 com o comando judge bench fit a rodar', async () => {
    const cfg = preflightInput({ decisionJudge: { decisionModelId: LIQUID, policy: 'calibrated' } });
    let erro: ReturnType<typeof cliErrorOf> | undefined;
    try {
      await runPreflight(cfg, PREFLIGHT_DEPS, 'real');
    } catch (err) {
      erro = cliErrorOf(err);
    }
    expect(erro?.code).toBe(EXIT.CONFIG);
    expect(erro?.errorCode).toBe('judge_policy.missing_row');
    expect(erro?.message).toMatch(/prompt-builder judge bench fit/);
    expect(erro?.hint).toMatch(/judge bench fit/);
  });

  it('cenário 7 no pré-voo: policy de arquivo + autoBand 0.8 → aviso "venceu a política" no plano', async () => {
    const cfg = preflightInput({
      decisionJudge: { decisionModelId: LIQUID, policy: policyFor(), autoBand: 0.8 },
    });
    const avisos: string[] = [];
    const deps: PreflightDeps = { ...PREFLIGHT_DEPS, warn: (m) => avisos.push(m) };
    const rep = await runPreflight(cfg, deps, 'dry-run');
    expect(rep.wouldRefuse).toEqual([]);
    expect(rep.warnings.join('\n')).toMatch(/autoBand explícito 0\.8 venceu a política/);
    expect(avisos.join('\n')).toMatch(/autoBand explícito 0\.8 venceu a política/);
  });
});

// ---------------------------------------------------------------------------
// Contrato e record (deriva da sombra) — puro
// ---------------------------------------------------------------------------

describe('J7 — contrato, cobertura observada e deriva da sombra', () => {
  it('contrato com política muda pelo hash da política e pelos overrides; sem política fica igual', () => {
    const base = decisionJudgeContractText(undefined);
    const p1 = decisionJudgeContractText({ policy: policyFor() });
    const p2 = decisionJudgeContractText({ policy: policyFor({ auto: 0.82, coverage: 0.7 }) });
    expect(p1).not.toBe(base);
    expect(p2).not.toBe(p1);
    expect(p1).toContain('bandas auto 0.8 / hitl 0.5');
    expect(p1).toContain('Política de bandas: arquivo');
    expect(p1).toMatch(/spec builtin@1 @ sha256:[0-9a-f]{64}/);
    // Sem política explícita e sem bandas explícitas: texto/hash de main.
    expect(decisionJudgeContractText({})).toBe(base);
    expect(decisionJudgeContractText({ autoBand: 0.9, hitlBand: 0.5 })).toBe(base);
  });

  it('cobertura auto observada e deriva da sombra (precisão 90% com alvo 95%)', () => {
    const cov = autoBandCoverageOf(['auto', 'auto', 'hitl', 'abstain', 'failed', undefined]);
    expect(cov).toEqual({ autoCells: 2, decisionCells: 5, autoCoverage: 0.4 });
    expect(autoBandCoverageOf([])).toEqual({ autoCells: 0, decisionCells: 0, autoCoverage: null });

    const r = resolveJudgePolicy({ policy: policyFor(), context: { ...ctxBase, defaults: DECISION_JUDGE_BANDS_DEFAULT } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const diag = policyDiagnosticsOf(r.resolved, cov);
    expect(diag).toMatchObject({
      source: 'policy',
      applied: true,
      auto: 0.8,
      autoDisabled: false,
      hitl: 0.5,
      targetPrecision: 0.95,
      observed: cov,
    });

    const semDeriva = judgeAuditPolicyOf(r.resolved, { n: 20, correct: 19, precision: 0.95 });
    expect(semDeriva).toMatchObject({ drift: false, warning: null, source: 'policy', targetPrecision: 0.95 });
    const deriva = judgeAuditPolicyOf(r.resolved, { n: 10, correct: 9, precision: 0.9 });
    expect(deriva?.drift).toBe(true);
    expect(deriva?.warning).toMatch(/deriva da política de bandas/);
    expect(deriva?.warning).toMatch(/90,0%/);
    expect(deriva?.warning).toMatch(/95,0%/);
    // Auto desligado não mede deriva.
    const off = resolveJudgePolicy({
      policy: policyFor({ auto: null, coverage: 0, precision: null, upperErrorLimit: null }),
      context: { ...ctxBase, defaults: DECISION_JUDGE_BANDS_DEFAULT },
    });
    expect(off.ok && judgeAuditPolicyOf(off.resolved, { n: 0, correct: 0, precision: null })?.drift).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Helpers de julgamento
// ---------------------------------------------------------------------------

const STAGE: StageSpec = {
  question: 'Classifique o ticket e diga o time dono do caso.',
  productContext: 'Suporte de um e-commerce (pagamentos, frontend, outros).',
  maxTokens: 300,
  rubric: '- O ticket vai para o time que realmente é dono do caso.\n- Nenhum prazo é inventado.',
  reference: 'pagamentos — cobrança duplicada.',
};

const resp = (id: string, text: string): CompetitorResponse => ({ contestantId: id, text, status: 'ok' });
const contestant = (id: string): Contestant => ({ id, label: id, modelId: 'fake/a' });

afterEach(() => {
  vi.restoreAllMocks();
});
