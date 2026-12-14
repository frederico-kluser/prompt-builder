// V3 — RELATÓRIOS (ROADMAP §7 V3).
//
// O relatório de ciclos (`src/engine/sessionReport.ts` + `sessionReportHtml.ts`)
// passa a mostrar o que D/E/J passaram a medir, pela fonte única que já existe:
// plano de rigor (ganho-alvo, P(validar), paradas usadas, cenários avaliados e
// poupados), resultado (validado / validado em holdout reusado / sem ganho
// detectável acima de X pp / sem poder), custo previsto × cobrado por papel,
// holdout (consultas, p exigido, pinado), ruído (σd, troca, origem), juiz
// (spec/política/júri/escala/sombra com IC e matriz/custo), rótulos suspeitos,
// PPI++ e busca (origem + behaviorDelta).
//
// Contratos provados aqui:
//   • sessão de 2026-11 (formato antigo) gera relatório IDÊNTICO ao de antes
//     (goldens gravados ANTES da V3) — JSON, Markdown e HTML, e sem bloco novo;
//   • cada bloco novo some quando o dado não existe (sem `undefined` nem zero);
//   • paridade JSON × Markdown × HTML nos mesmos números;
//   • cenários 1–5 do roadmap;
//   • na run: ICC/empate/P(melhor) (E6) e auditoria da sombra (J8) no
//     `runs show`/`runs export`, com matriz no texto;
//   • HTML autocontido (sem rede) e tokens de veredito com contraste AA 13 px
//     medido nos dois temas.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RunRecord, SessionRecord } from '../src/types.js';
import {
  buildSessionReport,
  renderSessionReportMarkdown,
  OUTCOME_KIND_BADGE,
  OUTCOME_KIND_LABEL,
  judgeReportLines,
  type SessionReport,
} from '../src/engine/sessionReport.js';
import { renderSessionReportHtml } from '../src/engine/sessionReportHtml.js';
import * as webShim from '../web/src/engine/sessionReport.js';
import * as webShimHtml from '../web/src/engine/sessionReportHtml.js';
import { buildReproduceArtifact, buildRunArtifact } from '../src/runArtifact.js';
import { old202611Fixture } from './support/sessionReportOldFixture.js';
import {
  fullV3Fixture,
  runComSombra,
  scenarioHoldoutReusado,
  scenarioRigorPromovido,
  scenarioSemGanho,
} from './support/sessionReportV3Fixture.js';
import { contrastRatio, mixAlpha, oklchToRgb, type Rgb } from './uxHtml.js';
import { ROOT } from './support/cli.js';

const V3_KEYS = ['rigor', 'outcome', 'holdout', 'costForecast', 'noise', 'judge', 'labels', 'ppi', 'search'] as const;
const FIXTURES = path.join(ROOT, 'test', 'fixtures');
const GOLDEN = path.join(FIXTURES, 'session-report-2026-11.golden');
const FIXED_AT = '2026-11-18T14:07:00.000Z';

function build(
  session: SessionRecord,
  runs: readonly RunRecord[],
  opts: { generatedAt?: string; callsPerMonth?: number } = {},
): SessionReport {
  return buildSessionReport(session, runs, {
    generatedAt: opts.generatedAt ?? '2026-12-14T19:00:00.000Z',
    callsPerMonth: opts.callsPerMonth ?? 50_000,
  });
}

function presentKeys(r: SessionReport): string[] {
  return V3_KEYS.filter((k) => k in r);
}

// ---------------------------------------------------------------------------
// Cenário 5 — sessão de 2026-11: relatório IDÊNTICO ao de antes
// ---------------------------------------------------------------------------

describe('cenário 5 — sessão de 2026-11: relatório idêntico ao de antes', () => {
  const { session, runs } = old202611Fixture();
  const r = build(session, runs, { generatedAt: FIXED_AT, callsPerMonth: 50_000 });
  const goldenJson = readFileSync(`${GOLDEN}.json`, 'utf-8');
  const goldenMd = readFileSync(`${GOLDEN}.md`, 'utf-8');
  const goldenHtml = readFileSync(`${GOLDEN}.html`, 'utf-8');
  const md = renderSessionReportMarkdown(r);
  const html = renderSessionReportHtml(r);

  it('JSON byte a byte igual ao golden (chaves novas AUSENTES, não `undefined`)', () => {
    expect(JSON.stringify(r, null, 2) + '\n').toBe(goldenJson);
    for (const k of V3_KEYS) expect(k in r, `chave ${k} não pode existir na sessão antiga`).toBe(false);
  });

  it('Markdown idêntico ao golden (nenhuma seção nova)', () => {
    expect(md).toBe(goldenMd);
    for (const h of [
      '## Plano de rigor',
      '## Resultado',
      '## Holdout',
      '## Custo previsto × cobrado',
      '## Ruído',
      '## Juiz e auditoria da sombra',
      '## Rótulos suspeitos',
      '## Nota corrigida com ouro parcial (PPI++)',
      '## Busca: candidatos',
    ]) {
      expect(md, `seção "${h}" não pode aparecer`).not.toContain(h);
    }
  });

  it('HTML idêntico ao golden (sem seção nova, sem CSS novo, sem rede)', () => {
    expect(html).toBe(goldenHtml);
    for (const id of ['rigor', 'resultado', 'holdout', 'custo-previsto', 'ruido', 'juiz', 'rotulos', 'ppi', 'busca']) {
      expect(html, `id="${id}" não pode aparecer`).not.toContain(`id="${id}"`);
    }
    expect(html).not.toContain('v3-list');
    expect(html).not.toContain('--v-parcial-fill');
  });

  it('o record antigo com judgeDiagnostics de contrato/verbosidade NÃO liga o bloco de juiz', () => {
    // `old202611Fixture` traz contrato/contractAudit/verbosity (IMPL-049/052) e
    // nenhuma das marcas novas (spec/policy/panel/shadow/judgeAudit): o bloco
    // novo só nasce com dado novo.
    expect(r.judge).toBeUndefined();
  });

  it('os shims da SPA são a MESMA fonte (o relatório não é duplicado)', () => {
    expect(webShim.buildSessionReport).toBe(buildSessionReport);
    expect(webShimHtml.renderSessionReportHtml).toBe(renderSessionReportHtml);
  });
});

// ---------------------------------------------------------------------------
// Cada bloco some quando o dado não existe
// ---------------------------------------------------------------------------

describe('blocos novos só aparecem com o dado (sem `undefined`/zero inventado)', () => {
  it('cenário 3 (só D4 no holdout): só Resultado + Holdout; nenhum outro bloco', () => {
    const { session, runs } = scenarioHoldoutReusado();
    const r = build(session, runs);
    expect(presentKeys(r)).toEqual(['outcome', 'holdout']);
    const md = renderSessionReportMarkdown(r);
    const html = renderSessionReportHtml(r);
    expect(md).toContain('## Resultado');
    expect(md).toContain('## Holdout');
    for (const h of ['## Plano de rigor', '## Custo previsto × cobrado', '## Ruído', '## Juiz e auditoria da sombra', '## Rótulos suspeitos', '## Nota corrigida com ouro parcial (PPI++)', '## Busca: candidatos']) {
      expect(md).not.toContain(h);
    }
    for (const id of ['rigor', 'custo-previsto', 'ruido', 'juiz', 'rotulos', 'ppi', 'busca']) {
      expect(html).not.toContain(`id="${id}"`);
    }
  });

  it('cenário rigoroso (promovido): todos os blocos com dado entram; rótulos e PPI ficam fora (sem expected/ppi)', () => {
    const { session, runs } = scenarioRigorPromovido();
    const r = build(session, runs);
    expect(presentKeys(r)).toEqual(['rigor', 'outcome', 'holdout', 'costForecast', 'noise', 'judge', 'search']);
    expect(r.labels).toBeUndefined();
    expect(r.ppi).toBeUndefined();
    const md = renderSessionReportMarkdown(r);
    expect(md).not.toContain('## Rótulos suspeitos');
    expect(md).not.toContain('## Nota corrigida com ouro parcial');
  });

  it('cenário sem ganho SEM `plan.cost` e SEM holdout: `costForecast`/`holdout` não entram', () => {
    const { session, runs } = scenarioSemGanho();
    const r = build(session, runs);
    expect(presentKeys(r)).toEqual(['rigor', 'outcome', 'noise', 'judge', 'search']);
    expect(r.costForecast).toBeUndefined();
    expect(r.holdout).toBeUndefined();
    const md = renderSessionReportMarkdown(r);
    expect(md).not.toContain('## Custo previsto × cobrado');
    expect(md).not.toContain('## Holdout');
  });

  it('sessão completa: TODOS os 9 blocos novos presentes, sem `undefined`/`NaN` no texto', () => {
    const { session, runs } = fullV3Fixture();
    const r = build(session, runs);
    expect(presentKeys(r)).toEqual([...V3_KEYS]);
    const md = renderSessionReportMarkdown(r);
    const html = renderSessionReportHtml(r);
    for (const txt of [md, html]) {
      expect(txt).not.toMatch(/\bundefined\b/);
      expect(txt).not.toMatch(/\bNaN\b/);
    }
    // A fixture antiga (2026-09) também não ganha bloco nenhum.
    const old = old202611Fixture();
    const rOld = build(old.session, old.runs);
    expect(presentKeys(rOld)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Cenário 1 — rigoroso promovida na 2ª parada: 2 de 4; cenários poupados
// ---------------------------------------------------------------------------

describe('cenário 1 — sessão `rigoroso` promovida na 2ª parada', () => {
  const { session, runs } = scenarioRigorPromovido();
  const r = build(session, runs);
  const md = renderSessionReportMarkdown(r);
  const html = renderSessionReportHtml(r);

  it('paradas usadas 2 de 4 e cenários poupados (400 planejados → 190 avaliados, 210 poupados)', () => {
    expect(r.rigor).toMatchObject({
      profile: 'rigoroso',
      label: 'confirmatorio',
      targetDeltaPp: 10,
      variantsPerIteration: 8,
      stops: { enabled: true, countPerIteration: 4, planned: 4, used: 2, iterations: 1, scheme: 'obf', alpha: 0.05 },
      scenarios: {
        planned: { total: 400, selection: 280, holdout: 120 },
        evaluated: { total: 190, selection: 70, holdout: 120 },
        saved: 210,
      },
    });
    expect(r.rigor?.pValidated).toBeCloseTo(0.835, 3);
    expect(r.rigor?.targetPower).toBe(0.8);
    for (const saida of [md, html]) {
      expect(saida).toContain('2 de 4');
      expect(saida).toContain('210');
      expect(saida).toContain('poupado');
      expect(saida).toContain('83,5%');
      expect(saida).toContain('400 planejado');
    }
  });

  it('resultado "validado" e holdout intocado (1 consulta, p exigido ≤ 0,05, não pinado)', () => {
    expect(r.outcome).toMatchObject({ kind: 'validado', targetDeltaPp: 10, targetPower: 0.8 });
    expect(r.outcome?.text).toMatch(/^validado em holdout intocado \(n=120 cenários/);
    expect(r.holdout).toEqual({
      n: 120,
      looks: 1,
      reused: false,
      pRequired: 0.05,
      maxLooks: 5,
      strict: false,
      pinned: false,
      by: 'hash',
    });
    for (const saida of [md, html]) {
      expect(saida).toContain('validado em holdout intocado');
      expect(saida).toContain('consultas ao holdout: 1 de no máximo 5 — intocado');
      expect(saida).toContain('p exigido para validar: ≤ 0,05');
      expect(saida).toContain('split: não pinado (critério hash)');
    }
  });

  it('custo previsto × cobrado: dentro da faixa e por papel', () => {
    expect(r.costForecast).toMatchObject({ minUsd: 0.45, maxUsd: 2.4, chargedUsd: 1.3, relation: 'within' });
    expect(r.costForecast?.byRole.map((x) => x.role)).toEqual(['judge', 'competitor', 'rewriter', 'datagen']);
    for (const saida of [md, html]) {
      expect(saida).toContain('US$ 0,4500');
      expect(saida).toContain('US$ 2,40');
      expect(saida).toContain('dentro da faixa prevista');
      expect(saida).toContain('Juízes');
    }
  });
});

// ---------------------------------------------------------------------------
// Cenário 2 — sem ganho detectável: o texto com X e o poder
// ---------------------------------------------------------------------------

describe('cenário 2 — sessão sem ganho detectável: texto com X e poder', () => {
  const { session, runs } = scenarioSemGanho();
  const r = build(session, runs);
  const md = renderSessionReportMarkdown(r);
  const html = renderSessionReportHtml(r);

  it('resultado = "sem ganho detectável acima de 10 pp (poder 80%)" com X e poder no JSON/MD/HTML', () => {
    expect(r.outcome).toEqual({
      kind: 'sem-ganho-detectavel',
      text: 'sem ganho detectável acima de 10 pp (poder 80%)',
      targetDeltaPp: 10,
      targetPower: 0.8,
    });
    expect(r.outcome?.kind && OUTCOME_KIND_LABEL[r.outcome.kind]).toBe('Sem ganho detectável');
    for (const saida of [md, html]) {
      expect(saida).toContain('sem ganho detectável acima de 10 pp (poder 80%)');
      expect(saida).toContain('83,5%');
      expect(saida).toContain('poder-alvo 80,0%');
      expect(saida).not.toContain('validado em holdout');
    }
    expect(md).toContain('P(validar) 83,5%');
    expect(html).toContain('P(validar) planejada');
    // O plano tinha P(validar) ≥ 80% — por isso é "sem ganho", não "sem poder".
    expect(r.rigor?.pValidated).toBeCloseTo(0.835, 3);
    expect(r.rigor?.scenarios.saved).toBe(365);
  });

  it('rastreia a variante: P(validar) planejada < 80% → "sem poder para concluir", com quanto dado falta', () => {
    const { session, runs } = scenarioSemGanho();
    const plan = session.plan!;
    const s = {
      ...session,
      plan: {
        ...plan,
        probability: { ...plan.probability!, pValidated: 0.3, neededScenarios: 1200 },
      },
      outcome: 'insufficient-power' as const,
    } as unknown as SessionRecord;
    const rp = build(s, runs);
    expect(rp.outcome?.kind).toBe('sem-poder');
    expect(rp.outcome?.text).toMatch(/^sem poder para concluir: P\(validar\)=30% para \+10 pp \(abaixo de 80%\)/);
    expect(rp.outcome?.text).toContain('faltam 800 cenário(s) (N=1200 para 80% de poder)');
    const md = renderSessionReportMarkdown(rp);
    const html = renderSessionReportHtml(rp);
    for (const saida of [md, html]) {
      expect(saida).toContain('sem poder para concluir');
      expect(saida).toContain('30%');
      expect(saida).toContain('800');
      expect(saida).not.toContain('sem ganho detectável');
    }
  });

  it('ruído medido (perfil `noise`): origem e σd vêm do plano, não do renderizador', () => {
    const { session, runs } = scenarioRigorPromovido();
    const plan = session.plan!;
    const s = {
      ...session,
      plan: {
        ...plan,
        noise: {
          ...plan.noise,
          sigmaD: 0.3,
          retestFlip: 0.09,
          swapRate: 0.09,
          baseAccuracy: 0.8,
          source: 'measured' as const,
          origin: 'perfil `noise` medido (n=40; data: 2026-12-01)',
          pairs: 40,
          date: '2026-12-01T00:00:00.000Z',
          key: 'fake/a|padrao',
        },
      },
    } as unknown as SessionRecord;
    const rn = build(s, runs);
    expect(rn.noise).toMatchObject({ sigmaD: 0.3, retestFlip: 0.09, baseAccuracy: 0.8, source: 'measured', pairs: 40 });
    const md = renderSessionReportMarkdown(rn);
    const html = renderSessionReportHtml(rn);
    for (const saida of [md, html]) {
      expect(saida).toContain('σd 0,300');
      expect(saida).toContain('taxa de troca 9,0%');
      expect(saida).toContain('perfil `noise` medido');
      expect(saida).toContain('n=40 par(es)');
    }
  });
});

// ---------------------------------------------------------------------------
// Cenário 3 — holdout consultado 6 vezes → "validado em holdout reusado"
// ---------------------------------------------------------------------------

describe('cenário 3 — holdout consultado 6 vezes: "validado em holdout reusado"', () => {
  const { session, runs } = scenarioHoldoutReusado();
  const r = build(session, runs);
  const md = renderSessionReportMarkdown(r);
  const html = renderSessionReportHtml(r);

  it('resultado e bloco do holdout dizem reuso (6 consultas acima de maxLooks=5)', () => {
    expect(r.outcome?.kind).toBe('validado-reusado');
    expect(r.outcome?.text).toMatch(/^validado em holdout reusado/);
    expect(r.outcome?.text).toContain('consulta 6 acima de maxLooks=5');
    expect(r.holdout).toMatchObject({ n: 10, looks: 6, reused: true, maxLooks: 5, pRequired: 0.05, pinned: false, by: 'hash' });
    for (const saida of [md, html]) {
      expect(saida).toContain('validado em holdout reusado');
      expect(saida).toContain('consultas ao holdout: 6 de no máximo 5 — REUSADO (acima de maxLooks)');
      expect(saida).toContain('6');
      expect(saida).toContain('REUSADO');
    }
  });
});

// ---------------------------------------------------------------------------
// Paridade JSON × Markdown × HTML (sessão completa)
// ---------------------------------------------------------------------------

describe('paridade JSON × Markdown × HTML — sessão completa com todos os blocos', () => {
  const { session, runs } = fullV3Fixture();
  const r = build(session, runs);
  const md = renderSessionReportMarkdown(r);
  const html = renderSessionReportHtml(r);

  const both = (token: string): void => {
    expect(md, `Markdown deveria conter "${token}"`).toContain(token);
    expect(html, `HTML deveria conter "${token}"`).toContain(token);
  };

  it('HTML autocontido e com todas as seções novas na ordem', () => {
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/src="https?:/i);
    expect(html).not.toMatch(/@import/i);
    expect(html).toContain('prefers-color-scheme:dark');
    const ids = [...html.matchAll(/<section id="([\w-]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual([
      'qualidade',
      'rigor',
      'resultado',
      'holdout',
      'ciclos',
      'custo',
      'otimizacao',
      'custo-previsto',
      'ruido',
      'juiz',
      'rotulos',
      'ppi',
      'busca',
      'prompt',
      'ressalvas',
      'metodo',
    ]);
  });

  it('rigor: números do JSON aparecem formatados nos dois renderizadores', () => {
    expect(r.rigor?.stops).toMatchObject({ used: 2, planned: 4 });
    expect(r.rigor?.scenarios).toMatchObject({ saved: 210, evaluated: { selection: 70, holdout: 120, total: 190 } });
    expect(r.rigor?.pValidated).toBeCloseTo(0.835, 3);
    both('83,5%');
    both('2 de 4');
    both('210');
    both('400');
    both('280');
    both('190');
    both('70');
  });

  it('resultado, holdout e custo previsto × cobrado: mesmos números', () => {
    expect(r.outcome?.kind).toBe('validado');
    expect(r.holdout).toMatchObject({ looks: 1, reused: false, pRequired: 0.05, pinned: false, by: 'hash' });
    expect(r.costForecast).toMatchObject({ minUsd: 0.45, maxUsd: 2.4, chargedUsd: 1.3, relation: 'within' });
    both('validado em holdout intocado');
    both('consultas ao holdout: 1 de no máximo 5 — intocado');
    both('US$ 0,4500');
    both('US$ 2,40');
    both('US$ 1,30');
    both('dentro da faixa prevista');
    expect(r.costForecast?.byRole).toHaveLength(4);
  });

  it('ruído: σd, taxa de troca e origem iguais nos três', () => {
    expect(r.noise).toMatchObject({ sigmaD: 0.253, retestFlip: 0.064, baseAccuracy: 0.79, source: 'default' });
    expect(r.noise?.origin).toContain('padrão do laboratório');
    both('σd 0,253');
    both('taxa de troca 6,4%');
    both('acerto da base 79,0%');
    both('padrão do laboratório');
  });

  it('juiz: spec, política, júri, bandas, sombra (acordo+IC+matriz+AC2+escalada) e custo', () => {
    const j = r.judge!;
    expect(j.engine).toBe('decision');
    expect(j.definition).toMatchObject({ id: 'minha-spec@1', hash: 'sha256:spec-v3', embedded: false });
    expect(j.decisionModel).toBe('liquid/d1.3-ultra');
    expect(j.jury).toEqual({
      models: ['liquid/d1.3-ultra', 'fake/dec-2', 'fake/dec-3'],
      aggregation: 'majority',
      main: 'liquid/d1.3-ultra',
    });
    expect(j.bands).toEqual({ auto: 0.92, hitl: 0.55, autoDisabled: false, source: 'policy' });
    expect(j.policy).toMatchObject({ source: 'calibrated', applied: true, targetPrecision: 0.95, observed: { autoCells: 30, decisionCells: 40 } });
    expect(j.shadow).toMatchObject({
      runs: 1,
      mode: 'judge-only',
      n: 8,
      correct: 6,
      agreement: 0.75,
      escalated: 2,
      escalationRate: 0.25,
      costUsd: 0.004,
    });
    expect(j.shadow?.wilson).toMatchObject({ n: 8 });
    expect(j.shadow?.confusion.resolve).toEqual({ resolve: 1, parcial: 1, nao: 0, failed: 1 });
    expect(j.shadow?.confusion.nao).toEqual({ resolve: 0, parcial: 0, nao: 4, failed: 0 });
    expect(j.escalationRate).toBe(0.25);
    expect(j.judgeRole).toEqual({ usd: 0.6, calls: 700 });
    both('minha-spec@1');
    both('liquid/d1.3-ultra');
    both('júri (J6): 3 modelo(s)');
    both('agregação majority');
    both('bandas (escala): auto ≥ 0,92 · hitl ≥ 0,55 (política)');
    both('alvo 95,0%');
    both('cobertura auto observada 75,0% (30/40 célula(s))');
    both('n=8/8 célula(s)');
    both('acordo 75,0%');
    both('IC95% 40,9%–92,8%');
    both('escalada 25,0% (2/8)');
    both('custo US$ 0,00400 (8 juiz + 0 gabarito)');
    both('precisão por banda: auto 83,3% (5/6)');
    both('política × sombra: precisão auto 83,3% (5/6) · alvo 95,0% · DERIVA');
    // Matriz: MD em linhas; HTML em tabela — os MESMOS números.
    expect(md).toContain('resolve → resolve 1 · parcial 1 · nao 0 · failed 1');
    expect(md).toContain('nao → resolve 0 · parcial 0 · nao 4 · failed 0');
    expect(html).toContain('<tr><td>resolve</td><td>1</td><td>1</td><td>0</td><td>1</td></tr>');
    expect(html).toContain('<tr><td>nao</td><td>0</td><td>0</td><td>4</td><td>0</td></tr>');
  });

  it('rótulos suspeitos: 3 suspeitos FORTES (3 modelos, apoio 3 de 4) nos três formatos', () => {
    expect(r.labels).toMatchObject({ scenarios: 3, audited: 3, votes: 12, hedged: 0, ignored: 0 });
    expect(r.labels?.suspects).toHaveLength(3);
    const s = r.labels!.suspects[0]!;
    expect(s).toMatchObject({
      id: 'item-v3-67',
      label: 'B',
      consensus: 'C',
      support: { agree: 3, total: 4 },
      level: 'forte',
      models: ['fake/a', 'fake/b', 'fake/c'],
    });
    for (const saida of [md, html]) {
      expect(saida).toContain('rótulos suspeitos: 3 em 3 cenário(s) com expected');
      expect(saida).toContain('item-v3-67');
      expect(saida).toContain('3 de 4');
      expect(saida).toContain('3 modelos: fake/a, fake/b, fake/c');
    }
    expect(r.warnings.join(' ')).toContain('3 rótulo(s) suspeito(s)');
    expect(r.warnings.join(' ')).toContain('só leitura');
  });

  it('PPI++: nota clássica × corrigida, λ, n/N, ganho e acerto do juiz nos três formatos', () => {
    expect(r.ppi).toMatchObject({
      runId: 'run-v3-full-it0',
      estimator: 'ppi',
      status: 'ok',
      goldSampling: 'random',
      judgeAccuracy: 0.9,
      n: 60,
      N: 300,
    });
    const v1 = r.ppi?.contestants.find((c) => c.id === 'v1')!;
    expect(v1).toMatchObject({ classic: 78.5, corrected: 80.1, lambda: 0.42, sampleGain: 0.25, effectiveN: 75, n: 60, N: 300 });
    expect(r.ppi?.pairs?.[0]).toMatchObject({ a: 'original', b: 'v1', classic: 28, corrected: 28.9 });
    both('ouro parcial (PPI++): status ok (completo)');
    both('acerto do juiz 90,0% (mín. 85,0%)');
    both('n=60 de N=300');
    both('0,420');
    both('25,0%');
    both('+28,0 p.p.');
    both('+28,9 p.p.');
    expect(md).toContain('Persona sênior: clássica 78,5 IC95 [74,0; 83,0] → corrigida 80,1 IC95 [76,0; 84,2]');
    // HTML traz a tabela estruturada com os mesmos números.
    expect(html).toContain('<td>Persona sênior</td><td>78,5 [74,0; 83,0]</td><td>80,1 [76,0; 84,2]</td>');
    expect(html).toContain('<td>Original − Persona sênior</td>');
  });

  it('busca: origem de cada candidato + behaviorDelta (inclusive o gravado em candidateMeta)', () => {
    const it0 = r.search?.iterations[0]!;
    expect(it0).toMatchObject({ iteration: 0, runId: 'run-v3-full-it0', baseId: 'original' });
    const byId = Object.fromEntries(it0.candidates.map((c) => [c.id, c]));
    expect(byId.original).toMatchObject({ role: 'control', origin: 'control', behaviorDelta: 0 });
    // v0 traz `candidateMeta.behaviorDelta: 7` (gravado) — vence o calculado (3).
    expect(byId.v0).toMatchObject({ role: 'candidate', origin: 'techniques', techniqueId: 'cot', behaviorDelta: 7 });
    expect(byId.v1).toMatchObject({
      role: 'candidate',
      origin: 'failures',
      strategy: 'cirurgico',
      behaviorDelta: 67,
      winner: true,
      promoted: true,
    });
    expect(byId.v2).toMatchObject({ role: 'candidate', origin: 'demos', strategy: 'few-shot', behaviorDelta: 22 });
    expect(md).toContain('origem failures · estratégia cirurgico · behaviorDelta 67 · PROMOVIDO');
    expect(md).toContain('behaviorDelta 22');
    expect(md).toContain('behaviorDelta 7');
    both('failures');
    both('cirurgico');
    both('few-shot');
    both('PROMOVIDO');
    expect(html).toContain('<td>67</td>');
    expect(html).toContain('<td>22</td>');
    expect(html).toContain('<td>7</td>');
    expect(html).toContain('<td>Persona sênior (v1)</td><td>candidato</td><td>failures</td><td>cirurgico</td><td>67</td><td>PROMOVIDO</td>');
  });

  it('a SPA usa os MESMOS dados/formatadores (não recalcula no renderizador)', () => {
    expect(webShim.judgeReportLines).toBe(judgeReportLines);
    expect(OUTCOME_KIND_BADGE.validado).toBe('low');
    expect(OUTCOME_KIND_BADGE['validado-reusado']).toBe('med');
    expect(OUTCOME_KIND_LABEL['sem-ganho-detectavel']).toBe('Sem ganho detectável');
    const page = readFileSync(path.join(ROOT, 'web', 'src', 'pages', 'TrainingReport.tsx'), 'utf-8');
    // A página delega ao objeto do relatório (nada de recalcular p/block).
    expect(page).toContain('report.rigor');
    expect(page).toContain('report.outcome');
    expect(page).toContain('report.judge');
  });
});

// ---------------------------------------------------------------------------
// HTML — contraste AA 13 px nos dois temas (tokens de veredito + blocos novos)
// ---------------------------------------------------------------------------

/** Tokens `:root` efetivos (claro e escuro), aplicando os overrides do V3 na ordem. */
function effectiveTokens(css: string): { light: Record<string, Rgb>; dark: Record<string, Rgb> } {
  const marker = '@media (prefers-color-scheme:dark){';
  const darkBlocks: string[] = [];
  let base = css;
  let idx = base.indexOf(marker);
  while (idx >= 0) {
    let depth = 0;
    let i = idx + marker.length;
    const start = i;
    for (; i < base.length; i += 1) {
      if (base[i] === '{') depth += 1;
      else if (base[i] === '}') {
        if (depth === 0) break;
        depth -= 1;
      }
    }
    darkBlocks.push(base.slice(start, i));
    base = base.slice(0, idx) + base.slice(i + 1);
    idx = base.indexOf(marker);
  }
  const parse = (text: string): Record<string, Rgb> => {
    const out: Record<string, Rgb> = {};
    for (const m of text.matchAll(/--([\w-]+):\s*oklch\(([\d.]+)\s+([\d.]+)\s+([\d.]+)[^)]*\)/g)) {
      out[m[1]!] = oklchToRgb(+m[2]!, +m[3]!, +m[4]!);
    }
    return out;
  };
  const light = parse(base);
  const dark = { ...light };
  for (const b of darkBlocks) Object.assign(dark, parse(b));
  return { light, dark };
}

describe('HTML — contraste AA 13 px (4,5:1) nos dois temas', () => {
  const html = renderSessionReportHtml(build(fullV3Fixture().session, fullV3Fixture().runs));
  const css = html.match(/<style>([\s\S]*?)<\/style>/)![1]!;
  const tokens = effectiveTokens(css);

  it('tokens efetivos incluem os overrides V3 (warning/destructive/parcial)', () => {
    expect(css).toContain('--v-parcial-fill');
    expect(tokens.light.warning).toBeDefined();
    expect(tokens.dark.destructive).toBeDefined();
  });

  it('pares usados pelo relatório passam AA (4,5:1) em claro e escuro', () => {
    for (const mode of ['light', 'dark'] as const) {
      const t = tokens[mode];
      const aa = (label: string, fg: Rgb | undefined, bg: Rgb | undefined): void => {
        expect(fg, `${mode}: token ausente em ${label}`).toBeDefined();
        expect(bg, `${mode}: token ausente em ${label}`).toBeDefined();
        const c = contrastRatio(fg!, bg!);
        expect(c, `${mode} — ${label}: ${c.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      };
      const mix = (fg: Rgb, bg: Rgb, alpha: number): Rgb => mixAlpha(fg, bg, alpha);
      // Texto e superfícies base.
      aa('foreground/card', t.foreground, t.card);
      aa('muted-foreground/card', t['muted-foreground'], t.card);
      aa('muted-foreground/background', t['muted-foreground'], t.background);
      aa('muted-foreground/muted', t['muted-foreground'], t.muted);
      aa('primary/card', t.primary, t.card);
      aa('primary/muted', t.primary, t.muted);
      aa('primary em tag.highlight (12% sobre card)', t.primary, mix(t.primary!, t.card!, 0.12));
      aa('primary em tag.highlight (12% sobre background)', t.primary, mix(t.primary!, t.background!, 0.12));
      // Tokens de veredito (texto).
      for (const tok of ['success', 'warning', 'destructive'] as const) {
        aa(`${tok}/card`, t[tok], t.card);
        aa(`${tok}/muted`, t[tok], t.muted);
        // .badge.low/.med/.high e .tag.warn: token a 15% sobre card/background.
        aa(`${tok} em badge (15% sobre card)`, t[tok], mix(t[tok]!, t.card!, 0.15));
        aa(`${tok} em badge (15% sobre background)`, t[tok], mix(t[tok]!, t.background!, 0.15));
      }
      // Texto sobre preenchimentos de veredito.
      aa('primary-foreground/success', t['primary-foreground'], t.success);
      aa('primary-foreground/destructive', t['primary-foreground'], t.destructive);
      aa('primary-foreground/primary', t['primary-foreground'], t.primary);
      // .v-parcial.seg: tinta escura sobre --v-parcial-fill (claro 10,3:1; escuro 9,9:1).
      const parcialInk = mode === 'light' ? oklchToRgb(0.2, 0.02, 85) : oklchToRgb(0.18, 0.02, 260);
      aa('tinta do veredito parcial sobre --v-parcial-fill', parcialInk, t['v-parcial-fill']);
      // td.good / td.bad do HTML (texto sobre card).
      aa('td.good (success/card)', t.success, t.card);
      aa('td.bad (destructive/card)', t.destructive, t.card);
    }
  });
});

// ---------------------------------------------------------------------------
// Cenário 4 — run com sombra: `runs show` (acordo + IC + matriz) e `runs export`
// ---------------------------------------------------------------------------

const { cmd: TSX, entry: ENTRY } = { cmd: path.join(ROOT, 'node_modules', '.bin', 'tsx'), entry: path.join(ROOT, 'src', 'cli', 'index.ts') };
let home = '';
let work = '';
let workHtml = '';
let workMd = '';

function cli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PROMPT_BUILDER_HOME: home,
    OPENROUTER_BASE_URL: 'http://127.0.0.1:9/api/v1',
    CI: '1',
    NO_COLOR: '1',
  };
  delete env.OPENROUTER_API_KEY;
  const r = spawnSync(TSX, [ENTRY, ...args], { env, encoding: 'utf-8', timeout: 120_000, cwd: work });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function lastJson(stdout: string): { ok: boolean; data: Record<string, unknown>; error?: { message?: string } } {
  const line = stdout.trim().split('\n').at(-1) ?? '';
  return JSON.parse(line) as { ok: boolean; data: Record<string, unknown>; error?: { message?: string } };
}

function writeRecords(dir: string, session: SessionRecord, runs: readonly RunRecord[]): void {
  mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  mkdirSync(path.join(dir, 'runs'), { recursive: true });
  writeFileSync(path.join(dir, 'sessions', `${session.id}.json`), JSON.stringify(session));
  for (const r of runs) writeFileSync(path.join(dir, 'runs', `${r.id}.json`), JSON.stringify(r));
}

beforeAll(() => {
  home = mkdtempSync(path.join(tmpdir(), 'pb-v3-report-home-'));
  work = mkdtempSync(path.join(tmpdir(), 'pb-v3-report-work-'));
  workHtml = path.join(work, 'out', 'old.html');
  workMd = path.join(work, 'out', 'old.md');
  const old = old202611Fixture();
  writeRecords(home, old.session, old.runs);
  const full = fullV3Fixture();
  writeRecords(home, full.session, full.runs);
  const sombra = runComSombra();
  writeRecords(home, { ...old.session, id: 'sess-v3-sombra-placeholder', runIds: [sombra.id] } as SessionRecord, [sombra]);
});

afterAll(() => {
  for (const d of [home, work]) if (d) rmSync(d, { recursive: true, force: true });
});

describe('cenário 4 — run com sombra: `runs show` traz acordo com IC, matriz, incerteza e PPI', () => {
  it('texto: sombra (acordo + IC95 + AC2 + matriz), incerteza (IC/P(melhor)/empate) e PPI++', () => {
    const r = cli(['runs', 'show', 'run-v3-sombra']);
    expect(r.status, r.stderr.slice(0, 800)).toBe(0);
    const out = r.stdout;
    // J8 — acordo com intervalo e MATRIZ no texto.
    expect(out).toContain('sombra do juiz (judge-only): n=8/8 célula(s)');
    expect(out).toContain('acordo 87.5% (IC95% 52.9–97.8%)');
    expect(out).toContain('AC2 0.827');
    expect(out).toContain('matriz (rótulo esperado × veredito da sombra):');
    expect(out).toContain('resolve → resolve 4 · parcial 0 · nao 0 · failed 0');
    expect(out).toContain('nao → resolve 0 · parcial 1 · nao 3 · failed 0');
    expect(out).toContain('escalada 12.5%');
    // E6 — IC por competidor, P(melhor) e empate estatístico.
    expect(out).toContain('incerteza (IC95 do judge-score por competidor');
    expect(out).toContain('P(melhor)=');
    expect(out).toMatch(/líder Modelo A · empate estatístico com Modelo B/);
    // E5 — PPI++ em `classic_only` (sombra judge-only não qualifica o estimador).
    expect(out).toContain('ouro parcial (PPI++): status classic_only (só a clássica)');
    expect(out).toContain('Modelo A: clássica 80,0 IC95 [75,0; 85,0]');
  });

  it('--json: judgeAudit com matriz/IC, uncertainty (ci95/tieGroup/pBest) e ppi no topo', () => {
    const r = cli(['runs', 'show', 'run-v3-sombra', '--json']);
    expect(r.status, r.stderr.slice(0, 800)).toBe(0);
    const env = lastJson(r.stdout);
    expect(env.ok).toBe(true);
    const d = env.data as {
      judgeAudit: { n: number; agreement: number; wilson: { low: number; high: number }; confusion: Record<string, Record<string, number>>; escalationRate: number };
      uncertainty: { ci95: Record<string, { mean: number; ci95: [number, number] }>; pBest: Record<string, number>; tieGroup: string[]; separated: boolean };
      ci95: Record<string, unknown>;
      tieGroup: string[];
      separated: boolean;
      pBest: Record<string, number>;
      ppi: { status: string; n: number; N: number };
      labelAudit: { scenarios: number; suspects: unknown[] };
    };
    expect(d.judgeAudit.n).toBe(8);
    expect(d.judgeAudit.agreement).toBeCloseTo(0.875, 4);
    expect(d.judgeAudit.wilson).toMatchObject({ n: 8 });
    expect(d.judgeAudit.confusion.nao).toEqual({ resolve: 0, parcial: 1, nao: 3, failed: 0 });
    expect(d.judgeAudit.escalationRate).toBeCloseTo(0.125, 4);
    expect(Object.keys(d.uncertainty.ci95)).toEqual(['a', 'b']);
    expect(d.uncertainty.pBest.a).toBeGreaterThan(0.5);
    expect(d.tieGroup).toContain('a');
    expect(d.tieGroup).toContain('b');
    expect(d.separated).toBe(false);
    expect(d.ci95).toEqual(d.uncertainty.ci95);
    expect(d.ppi).toMatchObject({ status: 'classic_only', n: 60, N: 300 });
    expect(d.labelAudit).toMatchObject({ scenarios: 4, suspects: [] });
  });

  it('run antiga sem sombra/ppi: `runs show` não ganha matriz nem bloco PPI', () => {
    const r = cli(['runs', 'show', 'run-2026-11-18-it0']);
    expect(r.status, r.stderr.slice(0, 800)).toBe(0);
    expect(r.stdout).not.toContain('matriz (rótulo esperado');
    expect(r.stdout).not.toContain('ouro parcial (PPI++)');
    expect(r.stdout).toContain('incerteza (IC95 do judge-score por competidor');
  });

  it('runs export: bloco `audit` explícito com incerteza, sombra (resumo+matriz), PPI e rótulos', () => {
    const run = runComSombra();
    const art = buildRunArtifact(run, '2026-12-14T19:00:00.000Z');
    // E6 — incerteza no topo (contrato preservado) e no audit.
    expect(art.uncertainty.schema).toBe('run-uncertainty@1');
    expect(art.audit.uncertainty).toEqual(art.uncertainty);
    expect(art.audit.uncertaintyLines.join('\n')).toContain('P(melhor)=');
    // J8 — auditoria com resumo e matriz em texto + objeto completo.
    expect(art.audit.judgeAudit).toMatchObject({ mode: 'judge-only', n: 8, agreement: 0.875, escalationRate: 0.125 });
    expect(art.audit.judgeAuditLines[0]).toContain('acordo 87,5%');
    expect(art.audit.judgeAuditLines.join('\n')).toContain('nao → resolve 0 · parcial 1 · nao 3 · failed 0');
    // E5 — PPI++ (clássica; `classic_only` com motivo).
    expect(art.audit.ppi).toMatchObject({ status: 'classic_only', n: 60, N: 300 });
    expect(art.audit.ppiLines[0]).toContain('só a clássica');
    // D5 — rótulos auditados.
    expect(art.audit.labelAudit).toMatchObject({ scenarios: 4, suspects: [] });
    // Contrato antigo do audit segue igual.
    expect(art.audit.itemReviewQueue).toEqual([]);
    expect(art.audit.needsHumanReview).toEqual([]);
    // E5 (V3): `sampling.estimator` (e `repeats`, E4) sobrevivem ao `runs reproduce`
    // na vista arena; `libraryGold` é interno do RunConfig cru (não vai na vista).
    const repro = buildReproduceArtifact(run);
    expect(repro.arenaConfig.sampling).toMatchObject({ estimator: 'ppi' });
    expect(repro.config.sampling).toMatchObject({ estimator: 'ppi' });
  });
});

// ---------------------------------------------------------------------------
// CLI: `sessions report` (sessão antiga idêntica; completa com blocos) e
// `sessions show` (rótulos suspeitos no texto, fechando a D5)
// ---------------------------------------------------------------------------

describe('CLI — `sessions report` na sessão de 2026-11 é idêntico ao de antes', () => {
  it('--json: relatório igual ao golden (sem chaves novas), com generatedAt normalizado', () => {
    const r = cli(['sessions', 'report', 'sess-2026-11-18-old', '--json', '--calls-per-month', '50000']);
    expect(r.status, r.stderr.slice(0, 800)).toBe(0);
    const env = lastJson(r.stdout);
    expect(env.ok).toBe(true);
    const report = env.data.report as SessionReport;
    for (const k of V3_KEYS) expect(k in report).toBe(false);
    const normalizado = { ...report, generatedAt: FIXED_AT };
    expect(JSON.stringify(normalizado, null, 2) + '\n').toBe(readFileSync(`${GOLDEN}.json`, 'utf-8'));
  });

  it('--markdown e --html: arquivos idênticos aos goldens (só o `gerado em` do HTML é dinâmico)', () => {
    const r = cli([
      'sessions',
      'report',
      'sess-2026-11-18-old',
      '--markdown',
      workMd,
      '--html',
      workHtml,
      '--calls-per-month',
      '50000',
    ]);
    expect(r.status, r.stderr.slice(0, 800)).toBe(0);
    expect(readFileSync(workMd, 'utf-8')).toBe(readFileSync(`${GOLDEN}.md`, 'utf-8'));
    const html = readFileSync(workHtml, 'utf-8').replace(/gerado em [^<]+/, `gerado em ${FIXED_AT}`);
    expect(html).toBe(readFileSync(`${GOLDEN}.html`, 'utf-8'));
  });
});

describe('CLI — `sessions report` e `sessions show` na sessão completa (V3)', () => {
  it('report --json traz os blocos; Markdown e HTML saem com os mesmos números', () => {
    const htmlFile = path.join(work, 'out', 'full.html');
    const mdFile = path.join(work, 'out', 'full.md');
    const r = cli([
      'sessions',
      'report',
      'sess-v3-completa',
      '--json',
      '--markdown',
      mdFile,
      '--html',
      htmlFile,
      '--calls-per-month',
      '50000',
    ]);
    expect(r.status, r.stderr.slice(0, 800)).toBe(0);
    const env = lastJson(r.stdout);
    const report = env.data.report as SessionReport;
    expect(presentKeys(report)).toEqual([...V3_KEYS]);
    expect(report.rigor?.stops.used).toBe(2);
    expect(report.outcome?.kind).toBe('validado');
    const md = readFileSync(mdFile, 'utf-8');
    const html = readFileSync(htmlFile, 'utf-8');
    for (const token of ['83,5%', '2 de 4', '210', 'validado em holdout intocado', '0,420']) {
      expect(md).toContain(token);
      expect(html).toContain(token);
    }
    expect(md).toContain('behaviorDelta 67');
    expect(html).toContain('<td>67</td>');
    expect(html).toContain('id="juiz"');
    expect(html).toContain('id="rotulos"');
    expect(html).toContain('id="busca"');
  });

  it('sessions show (texto): rótulos suspeitos da sessão aparecem (D5 fechado pela V3) e o --json segue igual', () => {
    const r = cli(['sessions', 'show', 'sess-v3-completa']);
    expect(r.status, r.stderr.slice(0, 800)).toBe(0);
    expect(r.stdout).toContain('rótulos suspeitos: 3 em 3 cenário(s) com expected (3 auditado(s); 12 voto(s) computável(is))');
    expect(r.stdout).toContain('item-v3-67');
    expect(r.stdout).toContain('3 de 4');
    expect(r.stdout).toContain('auditoria só leitura');
    // Sessão antiga (sem `expected`) não ganha a linha.
    const antiga = cli(['sessions', 'show', 'sess-2026-11-18-old']);
    expect(antiga.status, antiga.stderr.slice(0, 800)).toBe(0);
    expect(antiga.stdout).not.toContain('rótulos suspeitos');
  });
});
