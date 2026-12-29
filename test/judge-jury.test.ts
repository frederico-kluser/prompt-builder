// J6 — JÚRI DE MODELOS DE DECISÃO: contrato puro (`src/engine/judgeJury.ts`).
//
// Provas:
//   (1) contrato do painel: 2–5 ids de snapshot distintos, sem alias `~`/`-latest`;
//       `unanimous` (default) | `majority`; principal = primeiro id;
//   (2) `aggregateJury` usa SÓ vereditos DECLARADOS: menos de 2 votos válidos →
//       `failed`; `unanimous` (todos iguais → auto, maioria estrita sem
//       unanimidade → hitl, sem maioria → abstain); `majority` (maioria estrita
//       → auto, senão abstain). Tabela para 2, 3 e 5 membros nos dois modos;
//   (3) motivo determinístico cita o placar ("3 de 3: resolve") e membro que
//       falha/recusa não vota;
//   (4) perfis de limite de perguntas por fornecedor (padrão `mediaProfileFor`):
//       Liquid 128, Clef 64, Drex 16, Google 1.000, genérico 16;
//   (5) LGPD: membro sem rota ZDR sai do júri (com aviso); < 2 liberados = júri
//       inativo (caminho atual).

import { describe, expect, it } from 'vitest';
import {
  JURY_AGGREGATION_DEFAULT,
  JURY_PANEL_MAX,
  JURY_PANEL_MIN,
  JUDGE_QUESTION_PROFILES,
  aggregateJury,
  effectiveJuryFor,
  isJuryAlias,
  judgeQuestionLimitIssues,
  juryAggregationIssue,
  juryAggregationSchema,
  juryPanelIssues,
  juryPanelSchema,
  juryRemovedNotice,
  questionProfileFor,
  resolveJuryPlan,
  type JuryAggregate,
  type JuryVote,
} from '../src/engine/judgeJury.js';
import type { Verdict } from '../src/types.js';

const R: Verdict = 'resolve';
const P: Verdict = 'parcial';
const N: Verdict = 'nao';
const F = 'judge_failed';
const FAIL: JuryVote<Verdict> = { failure: F };
const v = (verdict: Verdict): JuryVote<Verdict> => ({ verdict });
const votes = (...vs: Verdict[]): JuryVote<Verdict>[] => vs.map(v);

const LIQUID = 'liquid/d1.3-ultra';
const BISON = 'baseten/bison-1';
const CLEF2 = 'cloudflare/clef-2';
const DREX = 'nace-ai/drex-max';
const GOOGLE = 'google/gemini-decision-1';

// ---------------------------------------------------------------------------
// (1) Contrato do painel
// ---------------------------------------------------------------------------

describe('J6 — contrato do painel (`judging.decision.panel`) e agregação', () => {
  it('aceita 2, 3 e 5 ids de snapshot distintos; principal é o primeiro', () => {
    for (const panel of [[LIQUID, BISON], [LIQUID, BISON, CLEF2], [LIQUID, BISON, CLEF2, DREX, GOOGLE]]) {
      expect(juryPanelIssues(panel), panel.join(',')).toEqual([]);
      const r = resolveJuryPlan({ panel, defaultModelId: LIQUID });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.plan).toEqual({
          enabled: true,
          members: panel,
          primary: panel[0],
          aggregation: 'unanimous',
        });
      }
    }
    expect(JURY_PANEL_MIN).toBe(2);
    expect(JURY_PANEL_MAX).toBe(5);
    expect(JURY_AGGREGATION_DEFAULT).toBe('unanimous');
  });

  it('recusa 1 ou 6 membros, id vazio, alias `~`/`-latest` e repetido (inclusive após trim)', () => {
    expect(juryPanelIssues([LIQUID])[0]!.message).toMatch(/2 a 5/);
    expect(juryPanelIssues([LIQUID, BISON, CLEF2, DREX, GOOGLE, 'x/y'])[0]!.message).toMatch(/2 a 5/);
    expect(juryPanelIssues([LIQUID, '   ']).map((i) => i.message).join(' ')).toMatch(/membro 2 do júri está vazio/);
    const alias = juryPanelIssues(['~liquid/d1-latest', BISON]);
    expect(alias.some((i) => i.message.includes('alias móvel'))).toBe(true);
    expect(alias[0]!.index).toBe(0);
    const latest = juryPanelIssues([LIQUID, 'baseten/bison-1-latest']);
    expect(latest.some((i) => i.message.includes('alias móvel'))).toBe(true);
    const dup = juryPanelIssues([LIQUID, BISON, ` ${LIQUID} `]);
    expect(dup.some((i) => i.message.includes('mais de uma vez'))).toBe(true);
    expect(dup.find((i) => i.message.includes('mais de uma vez'))?.index).toBe(2);
    expect(isJuryAlias('~x/y')).toBe(true);
    expect(isJuryAlias('x/y-latest')).toBe(true);
    expect(isJuryAlias('liquid/d1.3-ultra')).toBe(false);
    // Não-array (defensivo).
    expect(juryPanelIssues('liquid/d1.3-ultra' as unknown)[0]!.message).toMatch(/lista de ids/);
  });

  it('o schema zod dos parsers reproduz o contrato (caminho do membro no issue)', () => {
    expect(juryPanelSchema.safeParse([LIQUID, BISON]).success).toBe(true);
    const um = juryPanelSchema.safeParse([LIQUID]);
    expect(um.success).toBe(false);
    if (!um.success) {
      expect(um.error.issues[0]!.message).toMatch(/2 a 5/);
      expect(um.error.issues[0]!.path).toEqual([]);
    }
    const alias = juryPanelSchema.safeParse(['~x/y-latest', BISON]);
    expect(alias.success).toBe(false);
    if (!alias.success) {
      expect(alias.error.issues[0]!.path).toEqual([0]);
      expect(alias.error.issues[0]!.message).toMatch(/alias móvel/);
    }
    const dup = juryPanelSchema.safeParse([LIQUID, LIQUID]);
    expect(dup.success).toBe(false);
    if (!dup.success) expect(dup.error.issues[0]!.path).toEqual([1]);
    expect(juryAggregationSchema.safeParse('unanimous').success).toBe(true);
    expect(juryAggregationSchema.safeParse('majority').success).toBe(true);
    expect(juryAggregationSchema.safeParse('plurality').success).toBe(false);
  });

  it('agregação inválida recusa; ausente = default; sem painel é juiz único (agregação ignorada)', () => {
    expect(juryAggregationIssue(undefined)).toBeUndefined();
    expect(juryAggregationIssue('unanimous')).toBeUndefined();
    expect(juryAggregationIssue('majority')).toBeUndefined();
    expect(juryAggregationIssue('plurality')).toMatch(/unanimous.*majority/);
    expect(resolveJuryPlan({ aggregation: 'plurality', defaultModelId: LIQUID }).ok).toBe(false);
    const unico = resolveJuryPlan({ decisionModelId: 'liquid/d1.2', defaultModelId: LIQUID });
    expect(unico.ok).toBe(true);
    if (unico.ok) expect(unico.plan).toEqual({ enabled: false, members: [], primary: 'liquid/d1.2', aggregation: 'unanimous' });
    const unicoAgg = resolveJuryPlan({ decisionModelId: 'liquid/d1.2', aggregation: 'majority', defaultModelId: LIQUID });
    expect(unicoAgg.ok && unicoAgg.plan.enabled).toBe(false);
    // Sem `decisionModelId` cai no default.
    const fallback = resolveJuryPlan({ defaultModelId: LIQUID });
    expect(fallback.ok && fallback.plan.primary).toBe(LIQUID);
  });
});

// ---------------------------------------------------------------------------
// (2) Tabela de agregação — 2, 3 e 5 membros nos dois modos
// ---------------------------------------------------------------------------

type Row = {
  nome: string;
  votos: JuryVote<Verdict>[];
  unanimous: { band: JuryAggregate['band']; verdict?: Verdict; majority?: { verdict: Verdict; count: number }; score: string };
  majority: { band: JuryAggregate['band']; verdict?: Verdict; majority?: { verdict: Verdict; count: number }; score: string };
};

const TABELA: Row[] = [
  // ── 2 membros ────────────────────────────────────────────────────────────
  {
    nome: '2 · R,R',
    votos: votes(R, R),
    unanimous: { band: 'auto', verdict: R, majority: { verdict: R, count: 2 }, score: '2 de 2: resolve' },
    majority: { band: 'auto', verdict: R, majority: { verdict: R, count: 2 }, score: '2 de 2: resolve' },
  },
  {
    nome: '2 · R,P (empate: sem maioria estrita)',
    votos: votes(R, P),
    unanimous: { band: 'abstain', score: '1 de 2: resolve · 1 de 2: parcial' },
    majority: { band: 'abstain', score: '1 de 2: resolve · 1 de 2: parcial' },
  },
  {
    nome: '2 · R,falha (1 voto válido)',
    votos: [v(R), FAIL],
    unanimous: { band: 'failed', score: '1 de 2: resolve · 1 falha' },
    majority: { band: 'failed', score: '1 de 2: resolve · 1 falha' },
  },
  {
    nome: '2 · falha,falha',
    votos: [FAIL, FAIL],
    unanimous: { band: 'failed', score: '0 de 2: sem votos válidos (2 falhas)' },
    majority: { band: 'failed', score: '0 de 2: sem votos válidos (2 falhas)' },
  },
  // ── 3 membros ────────────────────────────────────────────────────────────
  {
    nome: '3 · R,R,R',
    votos: votes(R, R, R),
    unanimous: { band: 'auto', verdict: R, majority: { verdict: R, count: 3 }, score: '3 de 3: resolve' },
    majority: { band: 'auto', verdict: R, majority: { verdict: R, count: 3 }, score: '3 de 3: resolve' },
  },
  {
    nome: '3 · R,R,P',
    votos: votes(R, R, P),
    unanimous: { band: 'hitl', verdict: R, majority: { verdict: R, count: 2 }, score: '2 de 3: resolve · 1 de 3: parcial' },
    majority: { band: 'auto', verdict: R, majority: { verdict: R, count: 2 }, score: '2 de 3: resolve · 1 de 3: parcial' },
  },
  {
    nome: '3 · R,P,N',
    votos: votes(R, P, N),
    unanimous: { band: 'abstain', score: '1 de 3: resolve · 1 de 3: parcial · 1 de 3: nao' },
    majority: { band: 'abstain', score: '1 de 3: resolve · 1 de 3: parcial · 1 de 3: nao' },
  },
  {
    nome: '3 · R,R,falha (unanimidade dos válidos)',
    votos: [v(R), v(R), FAIL],
    unanimous: { band: 'auto', verdict: R, majority: { verdict: R, count: 2 }, score: '2 de 3: resolve · 1 falha' },
    majority: { band: 'auto', verdict: R, majority: { verdict: R, count: 2 }, score: '2 de 3: resolve · 1 falha' },
  },
  {
    nome: '3 · R,P,falha (2 válidos discordam)',
    votos: [v(R), v(P), FAIL],
    unanimous: { band: 'abstain', score: '1 de 3: resolve · 1 de 3: parcial · 1 falha' },
    majority: { band: 'abstain', score: '1 de 3: resolve · 1 de 3: parcial · 1 falha' },
  },
  {
    nome: '3 · R,falha,falha (1 voto válido)',
    votos: [v(R), FAIL, FAIL],
    unanimous: { band: 'failed', score: '1 de 3: resolve · 2 falhas' },
    majority: { band: 'failed', score: '1 de 3: resolve · 2 falhas' },
  },
  // ── 5 membros ────────────────────────────────────────────────────────────
  {
    nome: '5 · R,R,R,R,R',
    votos: votes(R, R, R, R, R),
    unanimous: { band: 'auto', verdict: R, majority: { verdict: R, count: 5 }, score: '5 de 5: resolve' },
    majority: { band: 'auto', verdict: R, majority: { verdict: R, count: 5 }, score: '5 de 5: resolve' },
  },
  {
    nome: '5 · R,R,R,R,P',
    votos: votes(R, R, R, R, P),
    unanimous: { band: 'hitl', verdict: R, majority: { verdict: R, count: 4 }, score: '4 de 5: resolve · 1 de 5: parcial' },
    majority: { band: 'auto', verdict: R, majority: { verdict: R, count: 4 }, score: '4 de 5: resolve · 1 de 5: parcial' },
  },
  {
    nome: '5 · R,R,R,P,P (maioria estrita 3/5)',
    votos: votes(R, R, R, P, P),
    unanimous: { band: 'hitl', verdict: R, majority: { verdict: R, count: 3 }, score: '3 de 5: resolve · 2 de 5: parcial' },
    majority: { band: 'auto', verdict: R, majority: { verdict: R, count: 3 }, score: '3 de 5: resolve · 2 de 5: parcial' },
  },
  {
    nome: '5 · R,R,P,P,N (sem maioria)',
    votos: votes(R, R, P, P, N),
    unanimous: { band: 'abstain', score: '2 de 5: resolve · 2 de 5: parcial · 1 de 5: nao' },
    majority: { band: 'abstain', score: '2 de 5: resolve · 2 de 5: parcial · 1 de 5: nao' },
  },
  {
    nome: '5 · R,R,R,P,falha (3/4 válidos)',
    votos: [v(R), v(R), v(R), v(P), FAIL],
    unanimous: { band: 'hitl', verdict: R, majority: { verdict: R, count: 3 }, score: '3 de 5: resolve · 1 de 5: parcial · 1 falha' },
    majority: { band: 'auto', verdict: R, majority: { verdict: R, count: 3 }, score: '3 de 5: resolve · 1 de 5: parcial · 1 falha' },
  },
  {
    nome: '5 · R,R,falha,falha,falha (2 válidos iguais)',
    votos: [v(R), v(R), FAIL, FAIL, FAIL],
    unanimous: { band: 'auto', verdict: R, majority: { verdict: R, count: 2 }, score: '2 de 5: resolve · 3 falhas' },
    majority: { band: 'auto', verdict: R, majority: { verdict: R, count: 2 }, score: '2 de 5: resolve · 3 falhas' },
  },
  {
    nome: '5 · R,P,N,falha,falha (3 válidos distintos)',
    votos: [v(R), v(P), v(N), FAIL, FAIL],
    unanimous: { band: 'abstain', score: '1 de 5: resolve · 1 de 5: parcial · 1 de 5: nao · 2 falhas' },
    majority: { band: 'abstain', score: '1 de 5: resolve · 1 de 5: parcial · 1 de 5: nao · 2 falhas' },
  },
  {
    nome: '5 · R,falha,falha,falha,falha (1 voto válido)',
    votos: [v(R), FAIL, FAIL, FAIL, FAIL],
    unanimous: { band: 'failed', score: '1 de 5: resolve · 4 falhas' },
    majority: { band: 'failed', score: '1 de 5: resolve · 4 falhas' },
  },
];

describe('J6 — aggregateJury: tabela de 2, 3 e 5 membros nos dois modos', () => {
  for (const row of TABELA) {
    it(`${row.nome} · unanimous`, () => {
      const a = aggregateJury(row.votos, 'unanimous');
      expect(a.mode).toBe('unanimous');
      expect(a.band).toBe(row.unanimous.band);
      expect(a.verdict).toBe(row.unanimous.verdict);
      expect(a.majority).toEqual(row.unanimous.majority);
      expect(a.score).toBe(row.unanimous.score);
      expect(a.motivo).toContain(row.unanimous.score);
      expect(a.motivo).toMatch(new RegExp(`banda ${row.unanimous.band}$`));
      expect(a.totalMembers).toBe(row.votos.length);
      expect(a.validVotes).toBe(row.votos.filter((x) => x.verdict !== undefined && x.failure === undefined).length);
    });
    it(`${row.nome} · majority`, () => {
      const a = aggregateJury(row.votos, 'majority');
      expect(a.mode).toBe('majority');
      expect(a.band).toBe(row.majority.band);
      expect(a.verdict).toBe(row.majority.verdict);
      expect(a.majority).toEqual(row.majority.majority);
      expect(a.score).toBe(row.majority.score);
      expect(a.motivo).toContain(row.majority.score);
      expect(a.motivo).toMatch(new RegExp(`banda ${row.majority.band}$`));
    });
  }

  it('o placar cita o formato pedido ("3 de 3: resolve") e o motivo é determinístico', () => {
    const a = aggregateJury(votes(R, R, R), 'unanimous');
    expect(a.motivo).toBe('Júri (unanimous): 3 de 3: resolve · unanimidade · banda auto');
    expect(aggregateJury(votes(R, R, R), 'unanimous').motivo).toBe(a.motivo);
    const b = aggregateJury(votes(R, R, P), 'unanimous');
    expect(b.motivo).toBe(
      'Júri (unanimous): 2 de 3: resolve · 1 de 3: parcial · maioria estrita sem unanimidade · banda hitl',
    );
    const c = aggregateJury(votes(R, P, N), 'majority');
    expect(c.motivo).toBe(
      'Júri (majority): 1 de 3: resolve · 1 de 3: parcial · 1 de 3: nao · sem maioria · banda abstain',
    );
  });

  it('membro que falha ou recusa NÃO vota; o voto é o DECLARADO (nunca argmax/banda)', () => {
    // Contagens e veredito: 2 votos válidos iguais; falha não vota.
    const a = aggregateJury([v(R), v(R), { failure: 'refusal' }, { failure: 'lgpd' }], 'unanimous');
    expect(a.validVotes).toBe(2);
    expect(a.totalMembers).toBe(4);
    expect(a.band).toBe('auto');
    expect(a.verdict).toBe(R);
    expect(a.score).toBe('2 de 4: resolve · 2 falhas');
    // Mesmo que um "voto" tenha probabilidade/banda, o agregador só lê `verdict`.
    const comRuido = aggregateJury(
      [
        { verdict: R, probabilities: { resolve: 0.1, parcial: 0.9 }, band: 'hitl' },
        { verdict: P, probabilities: { resolve: 0.9, parcial: 0.1 }, band: 'auto' },
        { verdict: P },
      ] as unknown as JuryVote<Verdict>[],
      'majority',
    );
    expect(comRuido.verdict).toBe(P);
    expect(comRuido.band).toBe('auto');
    expect(comRuido.score).toBe('1 de 3: resolve · 2 de 3: parcial');
  });

  it('genérico também agrega o duelo (A/B/tie) com as mesmas regras', () => {
    type W = 'A' | 'B' | 'tie';
    const auto = aggregateJury<W>([{ verdict: 'A' }, { verdict: 'A' }, { verdict: 'B' }], 'majority');
    expect(auto).toMatchObject({ band: 'auto', verdict: 'A', majority: { verdict: 'A', count: 2 } });
    const hitl = aggregateJury<W>([{ verdict: 'A' }, { verdict: 'A' }, { verdict: 'B' }], 'unanimous');
    expect(hitl).toMatchObject({ band: 'hitl', verdict: 'A' });
    const abstain = aggregateJury<W>([{ verdict: 'A' }, { verdict: 'B' }, { verdict: 'tie' }], 'unanimous');
    expect(abstain).toMatchObject({ band: 'abstain' });
    expect(abstain.verdict).toBeUndefined();
    const failed = aggregateJury<W>([{ verdict: 'A' }, { failure: 'judge_failed' }], 'majority');
    expect(failed).toMatchObject({ band: 'failed' });
    expect(failed.verdict).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// (4) Limite de perguntas por fornecedor
// ---------------------------------------------------------------------------

describe('J6 — perfis de limite de perguntas por fornecedor (`questionProfileFor`)', () => {
  it('tabela de perfis (padrão de `mediaProfileFor`) e fallback conservador', () => {
    expect(questionProfileFor(LIQUID)).toMatchObject({ id: 'liquid', maxQuestions: 128 });
    expect(questionProfileFor('cloudflare/clef-2')).toMatchObject({ id: 'clef', maxQuestions: 64 });
    expect(questionProfileFor(DREX)).toMatchObject({ id: 'drex', maxQuestions: 16 });
    expect(questionProfileFor(GOOGLE)).toMatchObject({ id: 'google', maxQuestions: 1000 });
    expect(questionProfileFor('outro/modelo-decisao')).toMatchObject({ id: 'generic', maxQuestions: 16 });
    expect(questionProfileFor(undefined)).toMatchObject({ id: 'generic', maxQuestions: 16 });
    expect(JUDGE_QUESTION_PROFILES.liquid.maxQuestions).toBe(128);
    expect(JUDGE_QUESTION_PROFILES.drex.maxQuestions).toBe(16);
  });

  it('aplica a capacidade do Decision 1.1 somente ao perfil Azure explícito', () => {
    const modelos = ['azure/microsoft-decision-1.1'];
    expect(judgeQuestionLimitIssues(modelos, 22, { azure: true })).toEqual([]);
    expect(judgeQuestionLimitIssues(modelos, 23, { azure: true })).toMatchObject([
      { profileId: 'azure-decision-1.1', limit: 22, needed: 23 },
    ]);
    for (const azure of [undefined, false]) {
      expect(judgeQuestionLimitIssues(modelos, 17, { azure })).toMatchObject([
        { profileId: 'generic', limit: 16, needed: 17 },
      ]);
      expect(judgeQuestionLimitIssues([LIQUID, CLEF2, GOOGLE], 23, { azure })).toEqual([]);
      expect(judgeQuestionLimitIssues([DREX], 17, { azure })).toMatchObject([
        { profileId: 'drex', limit: 16, needed: 17 },
      ]);
    }
  });

  it('`judgeQuestionLimitIssues` cita o modelo e o limite quando `veredito + critérios` excede o perfil', () => {
    // 1 veredito + 20 critérios = 21 perguntas.
    const drex = judgeQuestionLimitIssues([DREX, LIQUID], 21);
    expect(drex).toHaveLength(1);
    expect(drex[0]).toMatchObject({ modelId: DREX, profileId: 'drex', limit: 16, needed: 21 });
    expect(drex[0]!.message).toContain(DREX);
    expect(drex[0]!.message).toMatch(/até 16 perguntas/);
    expect(drex[0]!.message).toContain('21');
    // Liquid (128) comporta 21; Clef (64) comporta; 16 não.
    expect(judgeQuestionLimitIssues([LIQUID, CLEF2], 21)).toEqual([]);
    expect(judgeQuestionLimitIssues([DREX], 17)).toHaveLength(1);
    expect(judgeQuestionLimitIssues([DREX], 16)).toEqual([]);
    // O rótulo entra na mensagem (juiz único × júri).
    expect(judgeQuestionLimitIssues([DREX], 21, { label: 'juiz de decisão' })[0]!.message).toMatch(/^juiz de decisão:/);
    expect(judgeQuestionLimitIssues([DREX], 21)[0]!.message).toMatch(/^júri do juiz de decisão:/);
  });
});

// ---------------------------------------------------------------------------
// (5) LGPD — filtro de membros por rota ZDR
// ---------------------------------------------------------------------------

describe('J6 — LGPD: membro sem rota ZDR sai do júri (com aviso)', () => {
  const routeFor = (blocked: string[]): ((id: string) => { ok: true } | { ok: false; motivo: string }) => {
    return (id) => (blocked.includes(id) ? { ok: false, motivo: 'sem_endpoint_zdr' } : { ok: true });
  };

  it('sem rota sensível o júri fica inteiro; com 1 bloqueado em 3 fica com 2 (ativo)', () => {
    expect(effectiveJuryFor([LIQUID, BISON, CLEF2], undefined)).toEqual({
      active: true,
      members: [LIQUID, BISON, CLEF2],
      allowed: [LIQUID, BISON, CLEF2],
      removed: [],
    });
    const eff = effectiveJuryFor([LIQUID, BISON, CLEF2], { routeFor: routeFor([CLEF2]) });
    expect(eff.active).toBe(true);
    expect(eff.members).toEqual([LIQUID, BISON]);
    expect(eff.removed).toEqual([{ modelId: CLEF2, motivo: 'sem_endpoint_zdr' }]);
    const aviso = juryRemovedNotice(eff.removed, 'saude');
    expect(aviso).toContain(CLEF2);
    expect(aviso).toContain('sem_endpoint_zdr');
    expect(aviso).toMatch(/fora do júri/);
    expect(aviso).toMatch(/área sensível LGPD \("saude"\)/);
  });

  it('com 2 de 3 bloqueados (<2 liberados) o júri NÃO fica ativo; lista o que sobrou', () => {
    const eff = effectiveJuryFor([LIQUID, BISON, CLEF2], { routeFor: routeFor([BISON, CLEF2]) });
    expect(eff.active).toBe(false);
    expect(eff.members).toEqual([]);
    expect(eff.allowed).toEqual([LIQUID]);
    expect(eff.removed.map((r) => r.modelId)).toEqual([BISON, CLEF2]);
    const nenhum = effectiveJuryFor([LIQUID, BISON], { routeFor: routeFor([LIQUID, BISON]) });
    expect(nenhum.active).toBe(false);
    expect(nenhum.allowed).toEqual([]);
    expect(nenhum.removed).toHaveLength(2);
  });
});
