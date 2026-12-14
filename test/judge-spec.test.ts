// J3 — DEFINIÇÃO VERSIONADA DO JUIZ (`judge-spec@1`).
//
// Cobre os critérios e cenários da J3:
//   • `builtin@1` imutável, hash e contrato idênticos aos de `main` (trava da J1);
//   • validação zod PT-BR com caminhos (opção fora do keyMap, veredito
//     duplicado, checklist sem `{{item}}`, duelo, builtin@1 alterada);
//   • `deriveVerdict` forma `choice-keymap` (declarado > argmax, keyMap
//     remapeia veredito/probabilidades, recusa/inválida);
//   • `buildDecisionJudgeSpec` e a pergunta de duelo saem da spec; precedência
//     `rubricQuestions: false`; bandas continuam na config;
//   • `judging.decision.spec` (nome | { path } | objeto inline), CLI lê o
//     arquivo, SPA/API aceitam o objeto;
//   • record guarda id/hash (corpo só se não embutida), `runs reproduce`;
//   • comandos `judge spec show|validate|export` e `--judge-spec`;
//   • cenários 1–7 da task (gateway falso; zero rede/LLM real).

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGateway, getGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import { runToCompletion as runNode } from '../src/orchestrator.js';
import { runToCompletion as runWeb } from '../web/src/engine/orchestrator.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { normalizeRunRecord } from '../src/normalize.js';
import { buildReproduceArtifact, runConfigToArenaConfig } from '../src/runArtifact.js';
import { parseArenaConfig } from '../src/configFile.js';
import { parseArenaConfig as parseArenaConfigWeb } from '../web/src/engine/configFile.js';
import { arenaConfigToRunConfig } from '../src/arenaConfig.js';
import { parseRunConfig } from '../src/runConfigSchema.js';
import { buildFromFlags, readConfigFile } from '../src/cli/commands/run.js';
import {
  applyArenaConfigToForm,
  defaultArenaFormState,
  exportArenaConfig,
} from '../web/src/arenaForm.js';
import {
  BUILTIN_CONTRACT_TEXT,
  BUILTIN_JUDGE_SPEC,
  BUILTIN_SPEC_ID,
  deriveVerdict,
  embeddedJudgeSpec,
  hashJudgeSpec,
  resolveJudgeSpecRef,
  validateJudgeSpec,
  type JudgeSpec,
} from '../src/engine/judgeSpec/index.js';
import {
  DECISION_JUDGE_CONTRACT_TEXT,
  VERDICT_QID,
  buildDecisionJudgeSpec,
  decisionJudgeCellFrom,
  decisionJudgeContractText,
  decisionJudgeSpecIdentity,
  judgeDuelOrderDecision,
  judgeStageReferenceDecision,
} from '../src/decisionJudge.js';
import { buildDecisionJudgeSpec as buildDecisionJudgeSpecWeb } from '../web/src/engine/decisionJudge.js';
import { sha256Hex } from '../src/engine/hash.js';
import { EXIT } from '../src/cli/output.js';
import { catalogItem, fakeOpenRouter, noSleep, type FakeDecisionReply, type FakeRequest } from './fakeOpenRouter.js';
import { answerFor } from './fakeDecisions.js';
import type { CompetitorResponse, Contestant, RunConfig, RunRecord, StageSpec } from '../src/types.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const NODE = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const ENTRY = path.join(ROOT, 'src', 'cli', 'index.ts');
const DEAD_BASE = 'http://127.0.0.1:9/api/v1';
const KEY = 'sk-or-v1-fake-key-para-teste-j3-spec-000000';
const GATEWAY_INICIAL = getGateway();

// A SPA grava no IndexedDB; no teste o storage do navegador é vazio (a run
// roda de verdade no motor do navegador, só a persistência é no-op).
vi.mock('../web/src/engine/storage', () => ({
  saveRun: async () => undefined,
  saveSession: async () => undefined,
  loadRun: async () => null,
  loadSession: async () => null,
  listRuns: async () => [],
  listSessions: async () => [],
}));

const STAGE: StageSpec = {
  question: 'Classifique o ticket e diga o time dono do caso.',
  productContext: 'Suporte de um e-commerce (pagamentos, frontend, outros).',
  maxTokens: 300,
  rubric:
    '- O ticket vai para o time que realmente é dono do caso.\n- Nenhum prazo ou valor é inventado.\nProsa que não vira critério.',
  reference: 'pagamentos — cobrança duplicada.',
};

const resp = (id: string, text: string): CompetitorResponse => ({ contestantId: id, text, status: 'ok' });
const contestant = (id: string): Contestant => ({ id, label: id, modelId: `fake/${id}` });

const cloneSpec = (): JudgeSpec => JSON.parse(JSON.stringify(BUILTIN_JUDGE_SPEC)) as JudgeSpec;

/** `builtin@1` com as opções conceituais (H1): chaves novas + keyMap de volta. */
function renamedSpec(): JudgeSpec {
  const s = cloneSpec();
  s.id = 'renamed@1';
  const q = s.verdict.questions[0];
  if (q.type !== 'choice') throw new Error('builtin@1 não é choice');
  q.criteria = {
    atende_plenamente: { what: 'Atende plenamente o resultado.' },
    atende_em_parte: { what: 'Atende em parte.' },
    nao_atende: { what: 'Não atende.' },
  };
  q.keyMap = { atende_plenamente: 'resolve', atende_em_parte: 'parcial', nao_atende: 'nao' };
  return s;
}

function useGateway(fake: ReturnType<typeof fakeOpenRouter>): void {
  setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }) as unknown as OpenRouterGateway);
}

afterEach(() => {
  setDefaultGateway(GATEWAY_INICIAL);
});

// ---------------------------------------------------------------------------
// 1. builtin@1, hash e contrato (trava da J1)
// ---------------------------------------------------------------------------

describe('J3 — builtin@1 é imutável e mantém contrato/hash de main', () => {
  const CONTRACT_SHA256_GOLDEN = '8c4a7fab7fb0360c085b23724cf556f0d0d2cf6851d7213982b0d580dd52a832';

  it('builtin@1: formato, id, congelada e válida; registro embutido resolve pelo nome', () => {
    expect(BUILTIN_JUDGE_SPEC.format).toBe('judge-spec@1');
    expect(BUILTIN_JUDGE_SPEC.id).toBe(BUILTIN_SPEC_ID);
    expect(Object.isFrozen(BUILTIN_JUDGE_SPEC)).toBe(true);
    expect(Object.isFrozen(BUILTIN_JUDGE_SPEC.verdict)).toBe(true);
    expect(validateJudgeSpec(BUILTIN_JUDGE_SPEC)).toMatchObject({ ok: true });
    expect(embeddedJudgeSpec('builtin@1')).toBe(BUILTIN_JUDGE_SPEC);
    expect(embeddedJudgeSpec('nao-existe@1')).toBeUndefined();
    expect(hashJudgeSpec(BUILTIN_JUDGE_SPEC)).toMatch(/^sha256:[0-9a-f]{64}$/);
    // Cópia JSON (export → import) tem o MESMO hash da definição.
    expect(hashJudgeSpec(cloneSpec())).toBe(hashJudgeSpec(BUILTIN_JUDGE_SPEC));
  });

  it('a ORDEM das opções de um choice entra no hash (H3) — reordenar muda a definição', () => {
    const original = cloneSpec();
    original.id = 'ordem@1';
    const s = cloneSpec();
    s.id = 'ordem@1';
    const q = s.verdict.questions[0];
    if (q.type !== 'choice') throw new Error('builtin@1 não é choice');
    const c = q.criteria;
    q.criteria = { nao: c.nao, resolve: c.resolve, parcial: c.parcial };
    expect(validateJudgeSpec(original).ok).toBe(true);
    expect(validateJudgeSpec(s).ok).toBe(true);
    expect(hashJudgeSpec(s)).not.toBe(hashJudgeSpec(original));
  });

  it('decisionJudgeContractText com builtin@1/ausente é byte a byte o de main (mesmo sha256)', () => {
    expect(DECISION_JUDGE_CONTRACT_TEXT).toBe(BUILTIN_CONTRACT_TEXT);
    const texto = decisionJudgeContractText(undefined);
    expect(decisionJudgeContractText({ spec: 'builtin@1' })).toBe(texto);
    expect(texto).toContain(BUILTIN_CONTRACT_TEXT);
    expect(texto).toContain('Modelo de decisão: liquid/d1.3-ultra');
    expect(texto).toContain('bandas auto 0.9 / hitl 0.5');
    expect(sha256Hex(texto)).toBe(CONTRACT_SHA256_GOLDEN);
  });

  it('spec não embutida (objeto/arquivo) inclui id e hash no texto do contrato e muda o hash', () => {
    const s = renamedSpec();
    const texto = decisionJudgeContractText({ spec: s });
    expect(texto).toContain(s.contractText);
    expect(texto).toContain(`Definição do juiz: ${s.id} (hash ${hashJudgeSpec(s)}).`);
    expect(sha256Hex(texto)).not.toBe(CONTRACT_SHA256_GOLDEN);
    // A parte fixa (escala/modelo/bandas) continua presente.
    expect(texto).toContain('Modelo de decisão: liquid/d1.3-ultra · bandas auto 0.9 / hitl 0.5');
  });

  it('cópia exportada da builtin@1: mesmo corpo e mesmo hash de spec, mas contrato difere por vir de arquivo', () => {
    const exportada = cloneSpec(); // id builtin@1, conteúdo idêntico — mas NÃO é a embutida
    expect(validateJudgeSpec(exportada).ok).toBe(true);
    expect(hashJudgeSpec(exportada)).toBe(hashJudgeSpec(BUILTIN_JUDGE_SPEC));
    const embutida = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x', decisionJudge: { spec: 'builtin@1' } });
    const arquivo = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x', decisionJudge: { spec: exportada } });
    expect(JSON.stringify(arquivo.state)).toBe(JSON.stringify(embutida.state));
    expect(JSON.stringify(arquivo.questions)).toBe(JSON.stringify(embutida.questions));
    // O `JevSpec` interno tem = conteúdo (a ordem das chaves do objeto pode
    // diferir por a spec validada sair do zod; o corpo já foi comparado acima).
    expect(arquivo.spec).toEqual(embutida.spec);
    const tEmb = decisionJudgeContractText({ spec: 'builtin@1' });
    const tArq = decisionJudgeContractText({ spec: exportada });
    expect(tEmb).not.toBe(tArq);
    expect(tArq).toBe(
      `${tEmb}\nDefinição do juiz: builtin@1 (hash ${hashJudgeSpec(BUILTIN_JUDGE_SPEC)}).`,
    );
  });

  it('id builtin@1 com conteúdo alterado é recusado (imutável)', () => {
    const s = cloneSpec();
    s.contractText = `${s.contractText} Alterado.`;
    const r = validateJudgeSpec(s);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain('id');
    expect(r.error).toMatch(/imutável/u);
    expect(r.issues.some((i) => i.path === 'id')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Validação (cenários 3 e 4) — zod PT-BR com caminhos
// ---------------------------------------------------------------------------

describe('J3 — validação da spec: caminhos e regras semânticas', () => {
  const issuesOf = (input: unknown) => {
    const r = validateJudgeSpec(input);
    return r.ok ? [] : r.issues;
  };
  const errorOf = (input: unknown): string => {
    const r = validateJudgeSpec(input);
    return r.ok ? '' : r.error;
  };

  it('spec com uma opção FORA do keyMap → cita verdict.questions[0].keyMap', () => {
    const s = cloneSpec();
    const q = s.verdict.questions[0];
    if (q.type !== 'choice') throw new Error('choice');
    q.criteria.opcao_fora = { what: 'Sem mapa.' };
    const r = validateJudgeSpec(s);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const iss = r.issues.find((i) => i.path === 'verdict.questions[0].keyMap');
    expect(iss?.message).toContain('opcao_fora');
    expect(iss?.message).toContain('keyMap');
    expect(r.error).toContain('verdict.questions[0].keyMap');
  });

  it('duas chaves mapeadas para resolve → recusa: cada veredito tem exatamente uma opção', () => {
    const s = cloneSpec();
    const q = s.verdict.questions[0];
    if (q.type !== 'choice') throw new Error('choice');
    q.criteria.extra = { what: 'Também resolve.' };
    q.keyMap = { ...(q.keyMap ?? {}), extra: 'resolve' };
    const r = validateJudgeSpec(s);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain('verdict.questions[0].keyMap');
    expect(r.error).toContain('cada veredito precisa de exatamente uma opção');
    expect(r.error).toContain('"resolve" aparece 2 vezes');
    expect(r.issues.filter((i) => i.path === 'verdict.questions[0].keyMap')).toHaveLength(1);
  });

  it('mapeamentos inválidos: opção faltando, chave inexistente, alvo fora de resolve/parcial/nao', () => {
    const s = cloneSpec();
    const q = s.verdict.questions[0];
    if (q.type !== 'choice') throw new Error('choice');
    q.keyMap = { resolve: 'talvez', fantasma: 'parcial' };
    const err = errorOf(s);
    expect(err).toContain('verdict.questions[0].keyMap');
    expect(err).toMatch(/não é veredito interno/u);
    expect(err).toMatch(/não é opção do verdict/u);
    expect(err).toMatch(/falta "nao"/u);
    // A opção `parcial` e `nao` do criteria ficaram sem mapa.
    expect(err).toMatch(/opção "parcial" não tem entrada/u);
  });

  it('checklist sem {{item}} → cita criteria.instructions', () => {
    const s = cloneSpec();
    s.criteria.instructions = 'Critério {{i}} da rubrica: satisfeito?';
    const r = validateJudgeSpec(s);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain('criteria.instructions');
    expect(r.error).toContain('{{item}}');
  });

  it('duelo inválido (A duplicado/ausente) → cita duel.question.keyMap', () => {
    const s = cloneSpec();
    const dq = s.duel.question;
    if (dq.type !== 'choice') throw new Error('choice');
    dq.keyMap = { a_melhor: 'A', b_melhor: 'A', empate: 'tie' };
    const r = validateJudgeSpec(s);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain('duel.question.keyMap');
    expect(r.error).toMatch(/exatamente uma opção para cada vencedor/u);
    expect(r.error).toMatch(/"A" aparece 2/u);
  });

  it('id do veredito colidindo com criterio_N e ids repetidos são recusados', () => {
    const s = cloneSpec();
    s.verdict.questions[0].id = 'criterio_1';
    const r = validateJudgeSpec(s);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('criterio_1');
    const dup = cloneSpec();
    dup.verdict.questions.push(JSON.parse(JSON.stringify(dup.verdict.questions[0])) as never);
    // Com 2 perguntas a forma choice-keymap já recusa; o id repetido também aparece.
    const rd = validateJudgeSpec(dup);
    expect(rd.ok).toBe(false);
  });

  it('formato errado e forma desconhecida: mensagens PT-BR com caminho', () => {
    expect(errorOf({ ...cloneSpec(), format: 'judge-spec@2' })).toContain('format deve ser "judge-spec@1"');
    expect(errorOf(null)).toMatch(/objeto/u);
    const s = cloneSpec();
    // J4: `binary-pair` e `score-levels` passaram a ser implementadas; o que
    // segue sem suporte é uma forma desconhecida (recusada pelo enum do zod).
    s.verdict.form = 'unknown-form' as JudgeSpec['verdict']['form'];
    const r = validateJudgeSpec(s);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('verdict.form');
      expect(r.error).toMatch(/deve ser uma de/u);
    }
    // `deriveVerdict` também recusa forma não suportada (sem inventar veredito).
    const dv = deriveVerdict({ ...s, verdict: { ...s.verdict, form: 'unknown-form' as JudgeSpec['verdict']['form'] } }, {});
    expect(dv.ok).toBe(false);
    if (!dv.ok) expect(dv.invalid).toBe('verdict.form_unsupported');
  });
});

// ---------------------------------------------------------------------------
// 3. deriveVerdict / decisionJudgeCellFrom com keyMap
// ---------------------------------------------------------------------------

describe('J3 — deriveVerdict: choice-keymap, declarado > argmax, recusa', () => {
  const answer = (choice: string, probs: Record<string, number>, confidence?: number) => ({
    verdict: { type: 'choice', choice, probabilities: probs, ...(confidence !== undefined ? { confidence } : {}) },
  });

  it('builtin@1: veredito é o declarado; probabilidades remapeadas e arredondadas; sinal confidence ?? pTop', () => {
    const a = deriveVerdict(
      BUILTIN_JUDGE_SPEC,
      answer('resolve', { resolve: 0.3, parcial: 0.6, nao: 0.1 }, 0.95),
    );
    expect(a).toMatchObject({
      ok: true,
      verdict: 'resolve',
      declared: 'resolve',
      probabilities: { resolve: 0.3, parcial: 0.6, nao: 0.1 },
      apiConfidence: 0.95,
      confidence: 0.95,
    });
    // sem confidence: pTop arredondado (2 casas), como sempre foi.
    const sem = deriveVerdict(BUILTIN_JUDGE_SPEC, answer('nao', { resolve: 0.45, parcial: 0.45, nao: 0.1 }));
    expect(sem).toMatchObject({ ok: true, verdict: 'nao', confidence: 0.45 });
    expect('apiConfidence' in sem).toBe(false);
  });

  it('choice-keymap renomeado: chave nova → veredito interno; declaração NÃO vira argmax', () => {
    const s = renamedSpec();
    const a = deriveVerdict(s, answer('atende_em_parte', { atende_plenamente: 0.05, atende_em_parte: 0.9, nao_atende: 0.05 }, 0.92));
    expect(a).toMatchObject({
      ok: true,
      verdict: 'parcial',
      declared: 'atende_em_parte',
      probabilities: { resolve: 0.05, parcial: 0.9, nao: 0.05 },
      confidence: 0.92,
    });
    const b = deriveVerdict(s, answer('nao_atende', { atende_plenamente: 0.7, atende_em_parte: 0.2, nao_atende: 0.1 }, 0.8));
    expect(b).toMatchObject({ ok: true, verdict: 'nao', declared: 'nao_atende' });
  });

  it('recusa (refusal), resposta ausente e opção fora do contrato não viram veredito', () => {
    expect(deriveVerdict(BUILTIN_JUDGE_SPEC, { verdict: { type: 'refusal' } })).toMatchObject({
      ok: false,
      refused: true,
    });
    expect(deriveVerdict(BUILTIN_JUDGE_SPEC, {})).toMatchObject({ ok: false, invalid: 'answer.missing' });
    expect(
      deriveVerdict(BUILTIN_JUDGE_SPEC, { verdict: { type: 'choice', choice: 'opcao_inexistente' } }),
    ).toMatchObject({ ok: false, invalid: 'choice.not_in_criteria' });
    // Na spec renomeada, a chave antiga (`resolve`) não é opção do fio.
    expect(deriveVerdict(renamedSpec(), { verdict: { type: 'choice', choice: 'resolve' } })).toMatchObject({
      ok: false,
      invalid: 'choice.not_in_criteria',
    });
  });

  it('decisionJudgeCellFrom usa o keyMap da spec (3 args continuam valendo para builtin@1)', () => {
    const s = renamedSpec();
    const parts = buildDecisionJudgeSpec({
      stage: STAGE,
      reference: STAGE.reference,
      candidate: 'x',
      decisionJudge: { spec: s, autoBand: 0.9, hitlBand: 0.5 },
    });
    const cell = decisionJudgeCellFrom(
      {
        verdict: {
          type: 'choice',
          choice: 'atende_em_parte',
          probabilities: { atende_plenamente: 0.05, atende_em_parte: 0.9, nao_atende: 0.05 },
          confidence: 0.95,
        },
        criterio_1: { type: 'noul', noul: 0.9 },
        criterio_2: { type: 'noul', noul: 0.2 },
      },
      parts.questions,
      { auto: 0.9, hitl: 0.5 },
      s,
    );
    expect(cell).toMatchObject({
      verdict: 'parcial',
      band: 'auto',
      criteria: { criterio_1: true, criterio_2: false },
      source: 'decision',
      probabilities: { resolve: 0.05, parcial: 0.9, nao: 0.05 },
    });
    expect(cell.motivo).toContain('p(parcial)=0,90');
    // 3 argumentos = builtin@1 (compat com os testes/consumidores da J1).
    const built = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x' });
    expect(
      decisionJudgeCellFrom(
        { verdict: { type: 'choice', choice: 'resolve', probabilities: { resolve: 0.9, parcial: 0.05, nao: 0.05 }, confidence: 0.95 } },
        built.questions,
        { auto: 0.9, hitl: 0.5 },
      ),
    ).toMatchObject({ verdict: 'resolve', band: 'auto' });
  });
});

// ---------------------------------------------------------------------------
// 4. buildDecisionJudgeSpec, precedência e duelo (cenário 7)
// ---------------------------------------------------------------------------

describe('J3 — buildDecisionJudgeSpec/duelo saem da spec; precedência de rubricQuestions', () => {
  it('sem spec e com spec "builtin@1": corpo (estado + perguntas) idêntico', () => {
    const sem = buildDecisionJudgeSpec({ stage: STAGE, reference: STAGE.reference, candidate: 'candidato' });
    const com = buildDecisionJudgeSpec({
      stage: STAGE,
      reference: STAGE.reference,
      candidate: 'candidato',
      decisionJudge: { spec: 'builtin@1' },
    });
    expect(JSON.stringify(com.state)).toBe(JSON.stringify(sem.state));
    expect(JSON.stringify(com.questions)).toBe(JSON.stringify(sem.questions));
    expect(JSON.stringify(com.spec)).toBe(JSON.stringify(sem.spec));
    expect(com.criteriaQids).toEqual(['criterio_1', 'criterio_2']);
    expect(com.specIdentity.embedded).toBe(true);
    expect(com.specIdentity.id).toBe('builtin@1');
  });

  it('spec renomeada: o modelo recebe as chaves novas e nenhuma chave interna antiga', () => {
    const parts = buildDecisionJudgeSpec({
      stage: STAGE,
      candidate: 'x',
      decisionJudge: { spec: renamedSpec() },
    });
    const v = parts.questions[VERDICT_QID] as { criteria?: Record<string, unknown> };
    expect(Object.keys(v.criteria ?? {})).toEqual(['atende_plenamente', 'atende_em_parte', 'nao_atende']);
    expect(JSON.stringify(parts.questions)).not.toContain('"resolve"');
    // keyMap não vai ao fio: o corpo é só instructions/criteria.
    expect(JSON.stringify(parts.questions)).not.toContain('keyMap');
    expect(parts.specIdentity).toMatchObject({ id: 'renamed@1', embedded: false });
    expect(parts.specIdentity.hash).toBe(hashJudgeSpec(renamedSpec()));
  });

  it('rubricQuestions:false VENCE a spec (liga o checklist na spec) — requisição sem criterio_N', async () => {
    const fake = fakeOpenRouter({
      decisions: (req) => {
        const answers: Record<string, unknown> = {};
        for (const [qid, raw] of Object.entries((req.body?.questions ?? {}) as Record<string, unknown>)) {
          answers[qid] = answerFor(raw as { type?: unknown; criteria?: unknown }, qid === 'verdict' ? 'resolve' : true, 0.9, 0.95);
        }
        return { answers };
      },
    });
    useGateway(fake);
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('a', 'resposta')],
      contestants: [contestant('a')],
      judgeModelIds: [],
      apiKey: KEY,
      decisionJudge: { spec: 'builtin@1', rubricQuestions: false },
    });
    expect(r.verdictByContestant.a).toBe('resolve');
    const req = fake.decisionRequests()[0];
    expect(Object.keys((req.body?.questions ?? {}) as object)).toEqual(['verdict']);
    expect(JSON.stringify(req.body)).not.toContain('criterio_');
    // Contrato registra o efetivo.
    expect(decisionJudgeContractText({ spec: 'builtin@1', rubricQuestions: false })).toContain(
      'rubrica decomposta: não',
    );
  });

  it('spec com criteria.enabled:false desliga o checklist mesmo com rubricQuestions default (true)', () => {
    const s = cloneSpec();
    s.id = 'sem-checklist@1';
    s.criteria = { ...s.criteria, enabled: false };
    const parts = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x', decisionJudge: { spec: s } });
    expect(parts.criteriaQids).toEqual([]);
    expect(Object.keys(parts.questions)).toEqual(['verdict']);
    expect(decisionJudgeContractText({ spec: s })).toContain('rubrica decomposta: não');
  });

  it('a spec não carrega bandas: autoBand/hitlBand continuam vindo da config do juiz', () => {
    const s = renamedSpec();
    expect('autoBand' in (s as unknown as Record<string, unknown>)).toBe(false);
    const parts = buildDecisionJudgeSpec({
      stage: STAGE,
      candidate: 'x',
      decisionJudge: { spec: s, autoBand: 0.8, hitlBand: 0.4 },
    });
    expect(parts.spec.policy?.questions[VERDICT_QID]).toEqual({ auto: 0.8, hitl: 0.4, signal: 'confidence' });
  });

  it('duelo sai da spec: keyMap renomeado decide o vencedor e o corpo não leva keyMap', async () => {
    const s = renamedSpec();
    const dq = s.duel.question;
    if (dq.type !== 'choice') throw new Error('choice');
    dq.criteria = { x_melhor: 'X melhor.', y_melhor: 'Y melhor.', empate: 'Empate.' };
    dq.keyMap = { x_melhor: 'A', y_melhor: 'B', empate: 'tie' };
    const fake = fakeOpenRouter({
      decisions: (req) => ({
        answers: {
          vencedor: answerFor(
            (req.body?.questions as Record<string, { type?: unknown; criteria?: unknown }>)?.vencedor,
            'x_melhor',
            0.8,
            0.95,
          ),
        },
      }),
    });
    useGateway(fake);
    const r = await judgeDuelOrderDecision({
      apiKey: KEY,
      stage: STAGE,
      reference: STAGE.reference ?? '',
      textA: 'A melhor',
      textB: 'B pior',
      decisionJudge: { spec: s },
      fallback: async () => ({ ok: false as const, calls: 0, error: { kind: 'judge_failed' as const, message: 'não deveria' } }),
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.winner).toBe('A');
    const req = fake.decisionRequests()[0];
    const q = (req.body?.questions as Record<string, { criteria?: Record<string, unknown> }>)?.vencedor;
    expect(Object.keys(q?.criteria ?? {})).toEqual(['x_melhor', 'y_melhor', 'empate']);
    expect(JSON.stringify(req.body)).not.toContain('keyMap');
  });
});

// ---------------------------------------------------------------------------
// 5. Julgamento e record: cenários 1, 2 e 6 (gateway falso, Node × SPA)
// ---------------------------------------------------------------------------

const CATALOGO = ['fake/gen', 'fake/judge', 'fake/a', 'fake/b'].map((id) => catalogItem(id, 1e-6, 1e-6));

function fullRunConfig(extra: Record<string, unknown> = {}): RunConfig {
  return {
    mode: 'compare',
    theme: 'teste J3',
    stages: 1,
    datagenModelId: 'fake/gen',
    judgeModelIds: ['fake/judge'],
    referenceJudging: false,
    competitorModelIds: ['fake/a', 'fake/b'],
    customStages: [STAGE],
    finalists: 0,
    duels: false,
    judgeEngine: 'decision',
    timeoutMs: 5_000,
    ...extra,
  } as unknown as RunConfig;
}

/** Decisões falsas: `pick` escolhe a chave do veredito conforme o candidato. */
function decisionFakeFor(pick: (candidate: string) => string) {
  return (req: FakeRequest): FakeDecisionReply => {
    const state = (req.body?.state ?? {}) as Record<string, string>;
    const answers: Record<string, unknown> = {};
    for (const [qid, raw] of Object.entries((req.body?.questions ?? {}) as Record<string, unknown>)) {
      const q = raw as { type?: unknown; criteria?: unknown };
      if (qid === VERDICT_QID) answers[qid] = answerFor(q, pick(state.resposta_candidato ?? ''), 0.9, 0.95);
      else answers[qid] = answerFor(q, true, 0.9, 0.95);
    }
    return { answers };
  };
}

function makeRunFake(pick: (candidate: string) => string) {
  return fakeOpenRouter({
    catalog: CATALOGO,
    chat: (req) => ({ text: `resposta de ${req.model}` }),
    decisions: decisionFakeFor(pick),
  });
}

describe('J3 — julgamento com spec renomeada e record (Node × SPA)', () => {
  let tmp = '';
  let dirAnterior = '';
  let mudos: Array<{ mockRestore(): void }> = [];
  beforeAll(() => {
    tmp = mkdtempSync(path.join(tmpdir(), 'pb-j3-run-'));
    dirAnterior = getDataDir();
    setDataDir(tmp);
    mudos = (['log', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => undefined));
  });
  afterAll(() => {
    mudos.forEach((m) => m.mockRestore());
    setDataDir(dirAnterior);
    rmSync(tmp, { recursive: true, force: true });
  });

  it('cenário 2: modelo recebe chaves novas; veredito interno é resolve/parcial; record guarda a spec', async () => {
    const s = renamedSpec();
    const fake = fakeOpenRouter({
      catalog: CATALOGO,
      decisions: decisionFakeFor((cand) => (cand.includes('boa') ? 'atende_plenamente' : 'atende_em_parte')),
    });
    useGateway(fake);
    const r = await judgeStageReferenceDecision({
      stage: STAGE,
      responses: [resp('boa', 'boa resposta'), resp('meia', 'meia resposta')],
      contestants: [contestant('boa'), contestant('meia')],
      judgeModelIds: [],
      apiKey: KEY,
      decisionJudge: { spec: s },
    });
    expect(r.verdictByContestant).toEqual({ boa: 'resolve', meia: 'parcial' });
    expect(r.verdictSourceByContestant).toEqual({ boa: 'decision', meia: 'decision' });
    expect(r.decisionByContestant?.boa).toMatchObject({ verdict: 'resolve', band: 'auto' });
    expect(r.decisionByContestant?.meia).toMatchObject({ verdict: 'parcial', band: 'auto' });
    const reqs = fake.decisionRequests();
    expect(reqs).toHaveLength(2);
    for (const req of reqs) {
      const q = (req.body?.questions as Record<string, { criteria?: Record<string, unknown> }>)?.verdict;
      expect(Object.keys(q?.criteria ?? {})).toEqual(['atende_plenamente', 'atende_em_parte', 'nao_atende']);
    }
  });

  it('cenário 1: sem spec → record sem judgeDiagnostics.spec e corpo igual ao de builtin@1 explícita', async () => {
    const pickBuiltin = (cand: string) => (cand.includes('fake/a') ? 'resolve' : 'parcial');
    const fakeSem = makeRunFake(pickBuiltin);
    useGateway(fakeSem);
    const sem = await runNode(fullRunConfig({ decisionJudge: { autoBand: 0.9, hitlBand: 0.5 } }), KEY, {});
    expect((sem.config.decisionJudge as { spec?: unknown } | undefined)?.spec).toBeUndefined();
    expect(sem.judgeDiagnostics?.spec).toBeUndefined();

    const fakeCom = makeRunFake(pickBuiltin);
    useGateway(fakeCom);
    const com = await runNode(fullRunConfig({ decisionJudge: { spec: 'builtin@1', autoBand: 0.9, hitlBand: 0.5 } }), KEY, {});
    // Corpo idêntico (só a config/registro da spec difere).
    const bodies = (f: ReturnType<typeof makeRunFake>) => f.decisionRequests().map((r) => JSON.stringify(r.body));
    expect(bodies(fakeCom)).toEqual(bodies(fakeSem));
    expect(com.judgeDiagnostics?.spec).toEqual({
      id: 'builtin@1',
      hash: hashJudgeSpec(BUILTIN_JUDGE_SPEC),
      embedded: true,
    });
    // Contrato/hash do juiz inalterados com builtin@1.
    expect(com.judgeDiagnostics?.contract.hash).toBe(sem.judgeDiagnostics?.contract.hash);
  });

  it('cenário 6 + item 8: SPA com spec inline faz o MESMO corpo do Node e registra id/hash', async () => {
    const s = renamedSpec();
    const cfg = fullRunConfig({ decisionJudge: { spec: s, autoBand: 0.9, hitlBand: 0.5 } });
    const pick = (cand: string) => (cand.includes('fake/a') ? 'atende_plenamente' : 'atende_em_parte');
    const fakeNode = makeRunFake(pick);
    useGateway(fakeNode);
    const recN = await runNode(cfg, KEY, {});
    const fakeWeb = makeRunFake(pick);
    useGateway(fakeWeb);
    const recW = (await runWeb(cfg, KEY, {})) as unknown as RunRecord;

    const bodiesN = fakeNode.decisionRequests().map((r) => JSON.stringify(r.body));
    const bodiesW = fakeWeb.decisionRequests().map((r) => JSON.stringify(r.body));
    expect(bodiesW).toEqual(bodiesN);
    expect(bodiesN.length).toBeGreaterThan(0);
    for (const raw of bodiesN) {
      expect(raw).not.toContain('"resolve"');
      expect(raw).toContain('atende_plenamente');
    }

    const hash = hashJudgeSpec(s);
    const esperado = { id: 'renamed@1', hash, embedded: false };
    expect(recN.judgeDiagnostics?.spec).toEqual(esperado);
    expect(recW.judgeDiagnostics?.spec).toEqual(esperado);
    // O corpo da spec não-embutida vive no config; o record a preserva.
    expect((recN.config.decisionJudge?.spec as JudgeSpec).id).toBe('renamed@1');
    expect((recW.config.decisionJudge?.spec as JudgeSpec).id).toBe('renamed@1');
    // Vereditos gravados são os internos, não as chaves do fio.
    const vN = (recN.stages[0] as { judge?: { verdictByContestant?: Record<string, string> } }).judge?.verdictByContestant;
    expect(vN).toEqual({ 'fake/a': 'resolve', 'fake/b': 'parcial' });
    // O contrato pina a definição (id/hash no próprio texto) e o hash é o pin.
    expect(recN.judgeDiagnostics?.spec?.hash).toBe(hash);
    expect(recN.judgeDiagnostics?.contract.hash).toMatch(/^[0-9a-f]{32}$/);
  });

  it('record sem spec normaliza preservando; com spec preserva config e judgeDiagnostics.spec', () => {
    const s = renamedSpec();
    const cru = {
      id: 'run-j3',
      status: 'finished',
      mode: 'compare',
      config: { mode: 'compare', theme: 't', decisionJudge: { spec: s } },
      contestants: [],
      stages: [],
      scoreboard: {},
      totalCostUsd: 0,
      startedAt: '2026-12-14T00:00:00.000Z',
      finishedAt: '2026-12-14T00:00:01.000Z',
      judgeDiagnostics: { contract: { hash: 'h', modelIds: [], pinnedAt: 'x' }, spec: decisionJudgeSpecIdentity({ spec: s }) },
    };
    const rec = normalizeRunRecord(JSON.parse(JSON.stringify(cru)));
    expect((rec.config.decisionJudge?.spec as JudgeSpec).id).toBe('renamed@1');
    expect(rec.judgeDiagnostics?.spec).toEqual({ id: 'renamed@1', hash: hashJudgeSpec(s), embedded: false });
  });
});

// ---------------------------------------------------------------------------
// 6. `runs reproduce`, superfícies de config e SPA
// ---------------------------------------------------------------------------

describe('J3 — config (nome | {path} | objeto), reprodução e SPA', () => {
  const ARENA = {
    format: 'arena-config@1',
    mode: 'compare',
    theme: 'Classificação de chamados',
    stages: 2,
    models: { datagen: 'acme/gen', judges: ['acme/judge'], competitors: ['acme/alpha', 'acme/beta'] },
  };

  it('arena-config e RunConfig aceitam objeto inline e preservam no round-trip; vista arena do reproduce mantém a spec', () => {
    const s = renamedSpec();
    const raw = { ...ARENA, judging: { engine: 'decision', decision: { spec: s } } };
    const p = parseArenaConfig(raw as never);
    expect(p.ok, p.ok ? '' : p.error).toBe(true);
    if (!p.ok) return;
    const conv = arenaConfigToRunConfig(p.config);
    expect(conv.ok, conv.ok ? '' : conv.error).toBe(true);
    if (!conv.ok) return;
    expect(conv.config.decisionJudge?.spec).toEqual(s);

    // RunConfig cru (API) aceita o mesmo objeto inline.
    const run = parseRunConfig(conv.config as unknown);
    expect(run.ok, run.ok ? '' : run.error).toBe(true);
    if (run.ok) expect(run.config.decisionJudge?.spec).toEqual(s);

    // `runs reproduce`: config (lossless) e vista arena preservam a definição.
    const vista = runConfigToArenaConfig(conv.config);
    expect(vista.judging?.decision?.spec).toEqual(s);
    const rec = {
      id: 'run-j3-repro',
      status: 'finished',
      config: conv.config,
      contestants: [],
      stages: [],
      scoreboard: {},
      totalCostUsd: 0,
      startedAt: '2026-12-14T00:00:00.000Z',
    } as unknown as RunRecord;
    const art = buildReproduceArtifact(rec);
    expect(art.config.decisionJudge?.spec).toEqual(s);
    expect(art.arenaConfig.judging?.decision?.spec).toEqual(s);
    expect(art.suggestedCommand).toContain('compare --config');
  });

  it('RunConfig rejeita `{ path }` (API/aba) e nome embutido desconhecido; sem spec nada é adicionado', () => {
    const base = {
      mode: 'compare',
      theme: 'x',
      stages: 2,
      datagenModelId: 'acme/gen',
      judgeModelIds: ['acme/judge'],
      competitorModelIds: ['acme/a', 'acme/b'],
    };
    const pathRef = parseRunConfig({ ...base, decisionJudge: { spec: { path: 'spec.json' } } });
    expect(pathRef.ok).toBe(false);
    if (!pathRef.ok) expect(pathRef.error).toMatch(/só é lida pelo CLI/u);
    const nomeRuim = parseRunConfig({ ...base, decisionJudge: { spec: 'nao-existe@1' } });
    expect(nomeRuim.ok).toBe(false);
    if (!nomeRuim.ok) expect(nomeRuim.error).toMatch(/não é embutida/u);
    const sem = parseRunConfig(base);
    expect(sem.ok).toBe(true);
    if (sem.ok) expect(sem.config.decisionJudge).toBeUndefined();
    const embutida = parseRunConfig({ ...base, decisionJudge: { spec: 'builtin@1' } });
    expect(embutida.ok).toBe(true);
    if (embutida.ok) expect(embutida.config.decisionJudge?.spec).toBe('builtin@1');
  });

  it('spec inválida no arquivo/API é recusada citando o caminho (arena e RunConfig)', () => {
    const invalido = cloneSpec();
    const q = invalido.verdict.questions[0];
    if (q.type !== 'choice') throw new Error('choice');
    q.criteria.fora = { what: 'fora do mapa' };
    const arena = parseArenaConfig({ ...ARENA, judging: { decision: { spec: invalido } } } as never);
    expect(arena.ok).toBe(false);
    if (!arena.ok) {
      expect(arena.error).toContain('judging.decision.spec');
      expect(arena.error).toContain('keyMap');
    }
    const run = parseRunConfig({
      mode: 'compare',
      theme: 'x',
      stages: 2,
      datagenModelId: 'acme/gen',
      judgeModelIds: ['acme/judge'],
      competitorModelIds: ['acme/a', 'acme/b'],
      decisionJudge: { spec: invalido },
    });
    expect(run.ok).toBe(false);
    if (!run.ok) expect(run.error).toContain('keyMap');
  });

  it('SPA: parser web aceita objeto inline, formulário preserva e `{ path }` é avisado/descartado', () => {
    const s = renamedSpec();
    const raw = { ...ARENA, judging: { engine: 'decision', decision: { spec: s } } };
    const web = parseArenaConfigWeb(raw as never);
    expect(web.ok, web.ok ? '' : web.error).toBe(true);
    if (!web.ok) return;
    const { state, warnings } = applyArenaConfigToForm(defaultArenaFormState(), web.config, { raw, now: '2026-12-14T00:00:00.000Z' });
    expect(warnings).toEqual([]);
    expect(state.decisionJudge?.spec).toEqual(s);
    const exportado = exportArenaConfig(state).config;
    expect(exportado.judging?.decision?.spec).toEqual(s);
    // O mesmo corpo no motor do navegador (shim) e no Node.
    const nodeParts = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x', decisionJudge: { spec: s } });
    const webParts = buildDecisionJudgeSpecWeb({ stage: STAGE, candidate: 'x', decisionJudge: { spec: s } });
    expect(JSON.stringify(webParts.questions)).toBe(JSON.stringify(nodeParts.questions));
    expect(JSON.stringify(webParts.state)).toBe(JSON.stringify(nodeParts.state));

    // `{ path }` no arquivo importado: avisa e não vai para a run da aba.
    const comPath = {
      ...ARENA,
      judging: { engine: 'decision', decision: { spec: { path: 'spec.json' } } },
    };
    const webPath = parseArenaConfigWeb(comPath as never);
    expect(webPath.ok, webPath.ok ? '' : webPath.error).toBe(true);
    if (webPath.ok) {
      const r = applyArenaConfigToForm(defaultArenaFormState(), webPath.config, { raw: comPath });
      expect(r.warnings.some((w) => w.path === 'judging.decision.spec' && /path/u.test(w.message))).toBe(true);
      expect(r.state.decisionJudge?.spec).toBeUndefined();
    }
  });

  it('spec de arquivo (`{ path }`): CLI resolve para objeto, corpo é o mesmo, contrato difere só pela origem', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pb-j3-path-'));
    try {
      const specFile = path.join(dir, 'minha-spec.json');
      writeFileSync(specFile, `${JSON.stringify(renamedSpec(), null, 2)}\n`);
      const arenaFile = path.join(dir, 'arena.json');
      writeFileSync(
        arenaFile,
        JSON.stringify(
          { ...ARENA, judging: { engine: 'decision', decision: { spec: { path: 'minha-spec.json' } } } },
          null,
          2,
        ),
      );
      const cfg = await readConfigFile(arenaFile);
      const spec = cfg.decisionJudge?.spec as JudgeSpec;
      expect(spec.id).toBe('renamed@1');
      expect(spec.format).toBe('judge-spec@1');
      // Corpo: idêntico ao da spec inline equivalente.
      const viaArquivo = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x', decisionJudge: cfg.decisionJudge });
      const viaInline = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x', decisionJudge: { spec: renamedSpec() } });
      expect(JSON.stringify(viaArquivo.questions)).toBe(JSON.stringify(viaInline.questions));
      expect(JSON.stringify(viaArquivo.state)).toBe(JSON.stringify(viaInline.state));
      expect(decisionJudgeContractText({ spec }).startsWith(BUILTIN_CONTRACT_TEXT.slice(0, 20))).toBe(true);
      expect(decisionJudgeContractText({ spec })).not.toBe(decisionJudgeContractText({ spec: 'builtin@1' }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('precedência e config: spec seguida no `variationConfigFrom` do treino (não some em silêncio)', async () => {
    // O whitelist do treino repassa `decisionJudge` inteiro (spec inclusa);
    // garantir com um objeto de config de treino mínimo.
    const s = renamedSpec();
    const cfg = {
      mode: 'training',
      theme: 'x',
      stages: 10,
      datagenModelId: 'a/gen',
      judgeModelIds: ['a/judge'],
      contestantModelId: 'a/cont',
      basePrompt: 'p',
      judgeEngine: 'decision',
      decisionJudge: { spec: s },
    } as unknown as import('../src/types.js').TrainingConfig;
    // Import tardio para não acoplar o topo do teste ao módulo pesado do treino.
    const { variationConfigFrom } = (await import('../src/trainer.js')) as unknown as {
      variationConfigFrom: (c: unknown) => { decisionJudge?: { spec?: unknown } };
    };
    expect(variationConfigFrom(cfg).decisionJudge?.spec).toEqual(s);
  });
});

// ---------------------------------------------------------------------------
// 7. CLI: judge spec show|validate|export, config validate com {path}, --judge-spec
// ---------------------------------------------------------------------------

let base = '';
beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), 'pb-j3-cli-'));
});
afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true });
});

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

function cli(args: string[], opts: { home?: string; cwd?: string } = {}): CliRun {
  const home = opts.home ?? path.join(base, 'home');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PROMPT_BUILDER_HOME: path.join(home, '.prompt-builder'),
    OPENROUTER_BASE_URL: DEAD_BASE,
    NO_COLOR: '1',
    CLAUDECODE: '',
    CI: '',
  };
  delete env.OPENROUTER_API_KEY;
  delete env.OPENROUTER_KEY;
  delete env.PROMPT_BUILDER_TELEMETRY;
  const r = spawnSync(NODE, [ENTRY, ...args], { env, cwd: opts.cwd ?? base, encoding: 'utf-8', timeout: 60_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function envelope(r: CliRun): { ok: boolean; command: string; data: Record<string, unknown>; error?: { code?: string; message?: string; details?: Record<string, unknown> } } {
  const linhas = r.stdout.trim().split('\n').filter(Boolean);
  return JSON.parse(linhas.at(-1) ?? '{}') as ReturnType<typeof envelope>;
}

const writeSpec = (name: string, spec: unknown): string => {
  const file = path.join(base, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(spec, null, 2)}\n`);
  return file;
};
const writeArena = (name: string, specRef: unknown): string => {
  const file = path.join(base, name);
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        format: 'arena-config@1',
        mode: 'compare',
        theme: 'Classificação de chamados',
        stages: 2,
        models: { datagen: 'acme/gen', judges: ['acme/judge'], competitors: ['acme/alpha', 'acme/beta'] },
        judging: { engine: 'decision', decision: { spec: specRef } },
      },
      null,
      2,
    )}\n`,
  );
  return file;
};

describe('J3 — CLI: judge spec show|validate|export', () => {
  it('`judge spec show --json` devolve id, hash e a definição embutida', () => {
    const r = cli(['judge', 'spec', 'show', '--json']);
    expect(r.status, r.stderr).toBe(EXIT.OK);
    const env = envelope(r);
    expect(env).toMatchObject({ ok: true, command: 'judge.spec.show' });
    expect(env.data.id).toBe('builtin@1');
    expect(env.data.hash).toBe(hashJudgeSpec(BUILTIN_JUDGE_SPEC));
    expect((env.data.spec as JudgeSpec).format).toBe('judge-spec@1');
    expect(env.data.spec).toEqual(BUILTIN_JUDGE_SPEC);
  });

  it('`judge spec export --id builtin@1 -o` grava JSON reimportável; `validate` sai 0 (cenário 5)', () => {
    const file = path.join(base, 'export-builtin.json');
    const exp = cli(['judge', 'spec', 'export', '--id', 'builtin@1', '-o', file, '--json']);
    expect(exp.status, exp.stderr).toBe(EXIT.OK);
    const envExp = envelope(exp);
    expect(envExp.data.file).toBe(path.resolve(file));
    expect(envExp.data.hash).toBe(hashJudgeSpec(BUILTIN_JUDGE_SPEC));
    const gravado = JSON.parse(readFileSync(file, 'utf-8')) as JudgeSpec;
    expect(gravado).toEqual(BUILTIN_JUDGE_SPEC);
    const val = cli(['judge', 'spec', 'validate', file, '--json']);
    expect(val.status, val.stderr).toBe(EXIT.OK);
    const envVal = envelope(val);
    expect(envVal).toMatchObject({ ok: true, command: 'judge.spec.validate' });
    expect(envVal.data).toMatchObject({ valid: true, id: 'builtin@1', hash: hashJudgeSpec(BUILTIN_JUDGE_SPEC) });
  });

  it('cenário 3: opção fora do keyMap → exit 3 citando verdict.questions[0].keyMap', () => {
    const s = cloneSpec();
    const q = s.verdict.questions[0];
    if (q.type !== 'choice') throw new Error('choice');
    q.criteria.fora = { what: 'Sem mapa.' };
    const file = writeSpec('bad-option.json', s);
    const r = cli(['judge', 'spec', 'validate', file, '--json']);
    expect(r.status).toBe(EXIT.CONFIG);
    const env = envelope(r);
    expect(env.ok).toBe(false);
    expect(env.error?.code).toBe('judge_spec.invalid');
    expect(env.error?.message).toContain('verdict.questions[0].keyMap');
    const issues = (env.error?.details?.issues ?? []) as Array<{ path: string; message: string }>;
    expect(issues.some((i) => i.path === 'verdict.questions[0].keyMap')).toBe(true);
  });

  it('cenário 4: duas chaves mapeadas para resolve → exit 3 ("cada veredito tem exatamente uma opção")', () => {
    const s = cloneSpec();
    const q = s.verdict.questions[0];
    if (q.type !== 'choice') throw new Error('choice');
    q.criteria.extra = { what: 'Outro resolve.' };
    q.keyMap = { ...(q.keyMap ?? {}), extra: 'resolve' };
    const file = writeSpec('bad-dup.json', s);
    const r = cli(['judge', 'spec', 'validate', file, '--json']);
    expect(r.status).toBe(EXIT.CONFIG);
    const env = envelope(r);
    expect(env.error?.message).toMatch(/cada veredito precisa de exatamente uma opção/u);
    expect(env.error?.message).toContain('"resolve" aparece 2 vezes');
    expect(env.error?.message).toContain('verdict.questions[0].keyMap');
  });

  it('JSON inválido = exit 3; id embutido desconhecido em show/export = exit 2', () => {
    const file = path.join(base, 'nao-json.json');
    writeFileSync(file, '{ nao é json');
    const r = cli(['judge', 'spec', 'validate', file, '--json']);
    expect(r.status).toBe(EXIT.CONFIG);
    expect(envelope(r).error?.code).toBe('judge_spec.invalid_json');

    const show = cli(['judge', 'spec', 'show', '--id', 'nao-existe@1', '--json']);
    expect(show.status).toBe(EXIT.USAGE);
    expect(envelope(show).error?.code).toBe('usage.unknown_judge_spec');
    const exp = cli(['judge', 'spec', 'export', '--id', 'nao-existe@1', '--json']);
    expect(exp.status).toBe(EXIT.USAGE);
  });
});

describe('J3 — CLI: config validate resolve {path} e --judge-spec lê arquivo', () => {
  it('`config validate` com judging.decision.spec={path} lê o arquivo e devolve o objeto resolvido', () => {
    writeSpec('cli-spec.json', renamedSpec());
    const arena = writeArena('cli-arena.json', { path: 'cli-spec.json' });
    const r = cli(['config', 'validate', arena, '--json']);
    expect(r.status, r.stderr).toBe(EXIT.OK);
    const env = envelope(r);
    const cfg = env.data.config as { decisionJudge?: { spec?: JudgeSpec } };
    expect(cfg.decisionJudge?.spec?.format).toBe('judge-spec@1');
    expect(cfg.decisionJudge?.spec?.id).toBe('renamed@1');
  });

  it('`config validate` com spec de arquivo inválida → exit 3 citando o caminho do campo no config', () => {
    const s = cloneSpec();
    const q = s.verdict.questions[0];
    if (q.type !== 'choice') throw new Error('choice');
    q.criteria.fora = { what: 'Sem mapa.' };
    writeSpec('cli-bad-spec.json', s);
    const arena = writeArena('cli-bad-arena.json', { path: 'cli-bad-spec.json' });
    const r = cli(['config', 'validate', arena, '--json']);
    expect(r.status).toBe(EXIT.CONFIG);
    const env = envelope(r);
    expect(env.error?.code).toBe('judge_spec.invalid');
    expect(env.error?.message).toContain('judging.decision.spec.verdict.questions[0].keyMap');
    expect(env.error?.message).toContain('fora');
  });

  it('`--judge-spec minha.json` resolve o arquivo no `buildFromFlags` (e `builtin@1` fica embutido)', async () => {
    const file = writeSpec('flag-spec.json', renamedSpec());
    const cfg = await buildFromFlags('compare', {
      theme: 'suporte',
      judge: ['google/gemini-3.8-flash'],
      models: 'deepseek/deepseek-v4.1-flash,z-ai/glm-5.3-flash',
      'judge-spec': file,
    });
    const spec = cfg.decisionJudge?.spec as JudgeSpec;
    expect(spec.id).toBe('renamed@1');
    expect(spec.format).toBe('judge-spec@1');

    const embutida = await buildFromFlags('compare', {
      theme: 'suporte',
      judge: ['google/gemini-3.8-flash'],
      models: 'deepseek/deepseek-v4.1-flash,z-ai/glm-5.3-flash',
      'judge-spec': 'builtin@1',
    });
    expect(embutida.decisionJudge?.spec).toBe('builtin@1');
  });

  it('`--judge-spec` com arquivo inválido/ausente → exit 3 com o caminho do campo', async () => {
    const s = cloneSpec();
    const q = s.verdict.questions[0];
    if (q.type !== 'choice') throw new Error('choice');
    q.criteria.fora = { what: 'Sem mapa.' };
    const bad = writeSpec('flag-bad.json', s);
    await expect(
      buildFromFlags('compare', { theme: 't', judge: ['a/j'], models: 'a/x,a/y', 'judge-spec': bad }),
    ).rejects.toMatchObject({
      code: EXIT.CONFIG,
      errorCode: 'judge_spec.invalid',
    });
    await expect(
      buildFromFlags('compare', { theme: 't', judge: ['a/j'], models: 'a/x,a/y', 'judge-spec': path.join(base, 'nao-existe.json') }),
    ).rejects.toMatchObject({
      code: EXIT.CONFIG,
      errorCode: 'judge_spec.not_found',
    });
  });

  it('`compare --judge-spec spec.json --dry-run` (CLI real) resolve o arquivo e exibe a spec no config', () => {
    const home = path.join(base, 'home-catalog');
    mkdirSync(path.join(home, '.prompt-builder', 'cache'), { recursive: true });
    const fixture = JSON.parse(readFileSync(path.join(ROOT, 'test', 'fixtures', 'catalog-docs-examples.json'), 'utf-8')) as {
      data: unknown[];
    };
    writeFileSync(
      path.join(home, '.prompt-builder', 'cache', 'models-public.json'),
      JSON.stringify({ v: 2, fetchedAt: Date.now(), base: DEAD_BASE, count: fixture.data.length, data: fixture.data }),
    );
    writeSpec('dry-spec.json', renamedSpec());
    const r = cli(
      [
        'compare',
        '--theme',
        'suporte',
        '--models',
        'deepseek/deepseek-v4.1-flash,z-ai/glm-5.3-flash',
        '--judge',
        'google/gemini-3.8-flash',
        '--judge-spec',
        'dry-spec.json',
        '--budget',
        '5',
        '--dry-run',
        '--json',
      ],
      { home, cwd: base },
    );
    expect(r.status, r.stderr).toBe(EXIT.OK);
    const env = envelope(r);
    expect(env).toMatchObject({ ok: true, command: 'compare.dry-run' });
    const cfg = env.data.config as { decisionJudge?: { spec?: JudgeSpec } };
    expect(cfg.decisionJudge?.spec?.id).toBe('renamed@1');
    expect(cfg.decisionJudge?.spec?.format).toBe('judge-spec@1');
  });
});
