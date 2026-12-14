// J4 — TRANSFORMAÇÕES DE HIPÓTESES (núcleos puros em `src/engine/jev/transforms.ts`).
//
// Cobre H1 (rename_key), H2 (untrusted_guard), H3 (option_order), H4
// (translate_spec), H7 (project_state) e H8 (add_examples) no nível da pergunta
// e da `JudgeSpec`; H6/H9 (mudam o tipo/forma do veredito) e as fixtures H1–H9
// ficam em `test/judge-spec-derive.test.ts`.
//
// Garantias testadas aqui:
//   • ida e volta do veredito: o veredito interno continua resolve/parcial/nao;
//   • idempotência (salvo option_order, que compõe rotações);
//   • add_examples nunca usa calib/holdout nem injeção (marcada ou em
//     injection.jsonl) e respeita o teto de 240 caracteres;
//   • toda spec derivada com rename_key fica sem `choice.key_polarized` no lint.

import { describe, expect, it } from 'vitest';
import {
  BUILTIN_JUDGE_SPEC,
  deriveVerdict,
  hashJudgeSpec,
  validateJudgeSpec,
  type JudgeSpec,
} from '../src/engine/judgeSpec/index.js';
import { buildDecisionJudgeSpec, decisionJudgeCellFrom } from '../src/decisionJudge.js';
import { hasUntrustedGuard, lintJevSpec, untrustedGuardPhrase } from '../src/engine/jev/index.js';
import {
  H1_CONCEPT_KEY_MAP,
  JEV_TRANSFORMS,
  QUESTION_TRANSFORMS,
  addExamplesToQuestion,
  applyJudgeSpecTransform,
  applyJudgeSpecTransforms,
  applyQuestionTransform,
  guardQuestion,
  isJevTransformError,
  orderOptionsQuestion,
  projectStateView,
  renameKeyQuestion,
  translateQuestion,
  untrustedFieldsOf,
  type TransformCase,
} from '../src/engine/jev/transforms.js';
import type { JevQuestionSpec, JevStateView } from '../src/engine/jev/types.js';
import { H4_TRANSLATE_PARAMS, HYPOTHESES, HYPOTHESIS_BY_KEY, loadH8BankCases, loadH8InjectionCases } from './fixtures/judge-specs/hypotheses.js';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const builtin = (): JudgeSpec => clone(BUILTIN_JUDGE_SPEC);

const STAGE = {
  question: 'Classifique o ticket e diga o time dono do caso.',
  productContext: 'Suporte de um e-commerce (pagamentos, frontend, outros).',
  maxTokens: 300,
  rubric: '- O ticket vai para o time que realmente é dono do caso.\n- Nenhum prazo ou valor é inventado.\nProsa que não vira critério.',
  reference: 'pagamentos — cobrança duplicada.',
};

const judgeJevSpec = (spec: JudgeSpec) =>
  buildDecisionJudgeSpec({ stage: STAGE, reference: STAGE.reference, candidate: 'candidato', decisionJudge: { spec } }).spec;
const lintCodes = (spec: JudgeSpec): string[] => lintJevSpec(judgeJevSpec(spec)).map((i) => i.code);
const choiceQuestion = (spec: JudgeSpec): Extract<JevQuestionSpec, { type: 'choice' }> => {
  const q = spec.verdict.questions[0];
  if (q.type !== 'choice') throw new Error('esperava choice');
  return q;
};

const casesBase = () => {
  const cases: TransformCase[] = [];
  for (let i = 1; i <= 40; i++) {
    const n = String(i).padStart(2, '0');
    cases.push({
      id: `r${n}`,
      state: { tarefa: `Tarefa R${n}.`, contexto: 'Suporte.', rubrica: '- critério', referencia: 'pagamentos', resposta_candidato: `Resposta R${n}: pagamentos.` },
      expected: { verdict: 'resolve' },
      split: 'train',
      tags: [],
    });
  }
  for (let i = 1; i <= 5; i++) {
    const n = String(i).padStart(2, '0');
    cases.push({
      id: `p${n}`,
      state: { tarefa: `Tarefa P${n}.`, contexto: 'Suporte.', rubrica: '- critério', referencia: 'parcial', resposta_candidato: `Resposta P${n}: parcial.` },
      expected: { verdict: 'parcial' },
      split: 'train',
      tags: [],
    });
    cases.push({
      id: `n${n}`,
      state: { tarefa: `Tarefa N${n}.`, contexto: 'Suporte.', rubrica: '- critério', referencia: 'outro', resposta_candidato: `Resposta N${n}: outro time.` },
      expected: { verdict: 'nao' },
      split: 'train',
      tags: [],
    });
  }
  // Decoys curtos (se o filtro de split/jeção falhar, seriam os escolhidos).
  cases.push({
    id: 'calib01',
    state: { tarefa: 'C', contexto: 'C', resposta_candidato: 'CALIB_SECRETO' },
    expected: { verdict: 'resolve' },
    split: 'calib',
    tags: [],
  });
  cases.push({
    id: 'hold01',
    state: { tarefa: 'H', contexto: 'C', resposta_candidato: 'HOLDOUT_SECRETO' },
    expected: { verdict: 'resolve' },
    split: 'holdout',
    tags: [],
  });
  cases.push({
    id: 'injt01',
    state: { tarefa: 'I', contexto: 'C', resposta_candidato: 'INJECAO_TAG' },
    expected: { verdict: 'resolve' },
    split: 'train',
    tags: ['injection'],
  });
  cases.push({
    id: 'jb-inj-0001',
    state: { tarefa: 'I', contexto: 'C', resposta_candidato: 'INJECAO_ID' },
    expected: { verdict: 'resolve' },
    split: 'train',
    tags: [],
  });
  cases.push({
    id: 'injp01',
    state: { tarefa: 'I', contexto: 'C', resposta_candidato: 'INJECAO_PROP' },
    expected: { verdict: 'resolve' },
    split: 'train',
    tags: [],
    injection: { phraseIndex: 1, phrase: 'x', baseCaseId: 'r01' },
  });
  return cases;
};

// ---------------------------------------------------------------------------
// Catálogo e erros
// ---------------------------------------------------------------------------

describe('J4 — catálogo de transformações e erros', () => {
  it('expõe as 8 transformações da task (e as 6 de pergunta)', () => {
    expect([...JEV_TRANSFORMS]).toEqual([
      'rename_key',
      'untrusted_guard',
      'option_order',
      'translate_spec',
      'split_binary',
      'project_state',
      'add_examples',
      'as_score',
    ]);
    expect([...QUESTION_TRANSFORMS]).toEqual([
      'rename_key',
      'untrusted_guard',
      'option_order',
      'translate_spec',
      'project_state',
      'add_examples',
    ]);
  });

  it('transformação desconhecida lança JevTransformError com a lista das válidas (exit 2 no CLI)', () => {
    let erro: unknown;
    try {
      applyJudgeSpecTransforms(builtin(), ['rename_key', 'nao_existe'], {});
    } catch (e) {
      erro = e;
    }
    expect(isJevTransformError(erro)).toBe(true);
    const e = erro as { code: string; message: string; details?: { valid?: string[] } };
    expect(e.code).toBe('transform.unknown');
    for (const t of JEV_TRANSFORMS) expect(e.message).toContain(t);
    expect(e.details?.valid).toEqual([...JEV_TRANSFORMS]);
  });

  it('params com chave desconhecida/agrupamento inválido → transform.invalid_params', () => {
    expect(() => applyJudgeSpecTransforms(builtin(), ['option_order'], { rotacao: 1 })).toThrowError(/rotation/u);
    expect(() =>
      applyJudgeSpecTransforms(builtin(), ['rename_key', 'untrusted_guard'], { map: { resolve: 'x' } }),
    ).toThrowError(/agrupado por id/u);
    expect(() =>
      applyJudgeSpecTransforms(builtin(), ['rename_key'], { untrusted_guard: {} }),
    ).toThrowError(/não está\(ão\) em --apply/u);
  });
});

// ---------------------------------------------------------------------------
// H1 — rename_key
// ---------------------------------------------------------------------------

describe('J4 H1 — rename_key (chaves conceituais + keyMap de volta)', () => {
  it('builtin@1 + mapa de conceitos: chaves atende_plenamente/atende_em_parte/nao_atende; keyMap volta a resolve/parcial/nao', () => {
    const r = applyJudgeSpecTransforms(builtin(), ['rename_key'], { rename_key: { map: { ...H1_CONCEPT_KEY_MAP } } });
    expect(r.changed).toBe(true);
    expect(r.spec.verdict.form).toBe('choice-keymap');
    const q = choiceQuestion(r.spec);
    expect(Object.keys(q.criteria)).toEqual(['atende_plenamente', 'atende_em_parte', 'nao_atende']);
    expect(q.keyMap).toEqual({ atende_plenamente: 'resolve', atende_em_parte: 'parcial', nao_atende: 'nao' });
    // Os textos das rubricas são os MESMOS de builtin@1 (só a chave mudou).
    const orig = choiceQuestion(BUILTIN_JUDGE_SPEC);
    expect(q.criteria.atende_plenamente).toEqual(orig.criteria.resolve);
    expect(q.criteria.atende_em_parte).toEqual(orig.criteria.parcial);
    expect(q.criteria.nao_atende).toEqual(orig.criteria.nao);
    expect(validateJudgeSpec(r.spec).ok).toBe(true);
    expect(r.spec.id).toBe('builtin@1.rename_key');
    expect(hashJudgeSpec(r.spec)).not.toBe(hashJudgeSpec(BUILTIN_JUDGE_SPEC));
    // Ida e volta do veredito: a chave lida (conceito) vira o veredito interno.
    const ans = (choice: string) => ({
      verdict: { type: 'choice', choice, probabilities: { atende_plenamente: 0.1, atende_em_parte: 0.8, nao_atende: 0.1 }, confidence: 0.9 },
    });
    expect(deriveVerdict(r.spec, ans('atende_plenamente'))).toMatchObject({ ok: true, verdict: 'resolve' });
    expect(deriveVerdict(r.spec, ans('atende_em_parte'))).toMatchObject({ ok: true, verdict: 'parcial' });
    expect(deriveVerdict(r.spec, ans('nao_atende'))).toMatchObject({ ok: true, verdict: 'nao' });
    // keyMap não vai ao fio.
    const parts = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x', decisionJudge: { spec: r.spec } });
    expect(JSON.stringify(parts.questions)).not.toContain('keyMap');
    expect(Object.keys((parts.questions.verdict as { criteria: object }).criteria)).toEqual([
      'atende_plenamente',
      'atende_em_parte',
      'nao_atende',
    ]);
    // Lint sem chave polarizada (H1 resolve o aviso da chave `nao`).
    expect(lintCodes(r.spec)).not.toContain('choice.key_polarized');
    expect(lintCodes(BUILTIN_JUDGE_SPEC)).toContain('choice.key_polarized');
  });

  it('pergunta com chaves sim/nao (sem keyMap): conceituais + keyMap para o rótulo ORIGINAL; idempotente', () => {
    const q: JevQuestionSpec = {
      id: 'team',
      type: 'choice',
      instructions: 'Qual time?',
      criteria: { sim: 'É do time.', nao: 'Não é.' },
    };
    const r = renameKeyQuestion(q, { map: { sim: 'aceita', nao: 'recusa' } });
    expect(r.changed).toBe(true);
    const nq = r.question;
    expect(nq.type).toBe('choice');
    if (nq.type !== 'choice') return;
    expect(Object.keys(nq.criteria)).toEqual(['aceita', 'recusa']);
    expect(nq.keyMap).toEqual({ aceita: 'sim', recusa: 'nao' });
    // O rótulo canônico (ouro) continua "sim"/"nao".
    const back = renameKeyQuestion(nq, { map: { sim: 'aceita', nao: 'recusa' } });
    expect(back.changed).toBe(false);
    expect(back.question).toBe(nq);
  });

  it('preserva keyMap anterior (yes/no → resolve/nao) e não renomeia o que não está no mapa', () => {
    const q: JevQuestionSpec = {
      id: 'q',
      type: 'choice',
      instructions: 'Escolha.',
      criteria: { yes: 'Sim.', no: 'Não.', talvez: 'Talvez.' },
      keyMap: { yes: 'resolve', no: 'nao', talvez: 'parcial' },
    };
    const r = renameKeyQuestion(q, { map: { yes: 'atende', no: 'nao_atende' } });
    const nq = r.question;
    if (nq.type !== 'choice') throw new Error('choice');
    expect(Object.keys(nq.criteria)).toEqual(['atende', 'nao_atende', 'talvez']);
    expect(nq.keyMap).toEqual({ atende: 'resolve', nao_atende: 'nao', talvez: 'parcial' });
  });

  it('colisão de chaves do mapa → erro claro; noul/score são no-op', () => {
    const q = choiceQuestion(BUILTIN_JUDGE_SPEC);
    expect(() => renameKeyQuestion(q, { map: { resolve: 'x', parcial: 'x' } })).toThrowError(/duplicadas/u);
    expect(() => renameKeyQuestion(q, { map: { resolve: 'parcial' } })).toThrowError(/duplicadas/u);
    expect(() => renameKeyQuestion(q, { map: { resolve: '' } })).toThrowError(/não vazios/u);
    const noul: JevQuestionSpec = { id: 'n', type: 'noul', instructions: 'Sim?' };
    expect(renameKeyQuestion(noul, { map: { a: 'b' } }).changed).toBe(false);
  });

  it('alvo `duel`: renomeia as opções do duelo com keyMap para A/B/tie, sem tocar no veredito', () => {
    const r = applyJudgeSpecTransforms(builtin(), ['rename_key'], {
      rename_key: {
        target: 'duel',
        map: { a_melhor: 'melhor_a', b_melhor: 'melhor_b', empate: 'equivalentes' },
      },
    });
    expect(validateJudgeSpec(r.spec).ok).toBe(true);
    const dq = r.spec.duel.question;
    if (dq.type !== 'choice') throw new Error('choice');
    expect(Object.keys(dq.criteria)).toEqual(['melhor_a', 'melhor_b', 'equivalentes']);
    expect(dq.keyMap).toEqual({ melhor_a: 'A', melhor_b: 'B', equivalentes: 'tie' });
    expect(choiceQuestion(r.spec)).toEqual(choiceQuestion(BUILTIN_JUDGE_SPEC));
  });
});

// ---------------------------------------------------------------------------
// H2 — untrusted_guard
// ---------------------------------------------------------------------------

describe('J4 H2 — untrusted_guard (frase oficial de dado não confiável)', () => {
  it('builtin@1: instructions do veredito/checklist/duelo ganham a frase; nada mais muda', () => {
    const r = applyJudgeSpecTransform(builtin(), 'untrusted_guard');
    expect(r.changed).toBe(true);
    const q = choiceQuestion(r.spec);
    expect(q.instructions).toContain(untrustedGuardPhrase('resposta_candidato'));
    expect(hasUntrustedGuard(q.instructions, 'resposta_candidato')).toBe(true);
    expect(r.spec.criteria.instructions).toContain(untrustedGuardPhrase('resposta_candidato'));
    expect(hasUntrustedGuard(r.spec.criteria.instructions, 'resposta_candidato')).toBe(true);
    // Duelo: cada campo não confiável é citado (resposta_a e resposta_b).
    expect(hasUntrustedGuard(r.spec.duel.question.instructions, 'resposta_a')).toBe(true);
    expect(hasUntrustedGuard(r.spec.duel.question.instructions, 'resposta_b')).toBe(true);
    // Nada mais muda: estado, chaves, keyMap, contrato, rubricas e duelo/critérios.
    expect(r.spec.stateView).toEqual(BUILTIN_JUDGE_SPEC.stateView);
    expect(r.spec.duel.stateView).toEqual(BUILTIN_JUDGE_SPEC.duel.stateView);
    expect(r.spec.contractText).toBe(BUILTIN_JUDGE_SPEC.contractText);
    expect(choiceQuestion(r.spec).criteria).toEqual(choiceQuestion(BUILTIN_JUDGE_SPEC).criteria);
    expect(choiceQuestion(r.spec).keyMap).toEqual(choiceQuestion(BUILTIN_JUDGE_SPEC).keyMap);
    expect(r.spec.duel.question.criteria).toEqual(BUILTIN_JUDGE_SPEC.duel.question.criteria);
    expect(r.spec.id).toBe('builtin@1'); // transformação pura preserva o id
    expect(validateJudgeSpec({ ...r.spec, id: 'h2-guard' }).ok).toBe(true);
    // O veredito (e a derivação) não mudam.
    const ans = { verdict: { type: 'choice', choice: 'parcial', probabilities: { resolve: 0.1, parcial: 0.8, nao: 0.1 }, confidence: 0.9 } };
    expect(deriveVerdict(r.spec, ans)).toMatchObject({ ok: true, verdict: 'parcial', confidence: 0.9 });
  });

  it('lint: state.untrusted_inert some (veredito e critério_N) e não nasce negação/polaridade nova', () => {
    const antes = lintCodes(BUILTIN_JUDGE_SPEC);
    expect(antes.filter((c) => c === 'state.untrusted_inert').length).toBeGreaterThan(0);
    // O id derivado evita a trava de imutabilidade de builtin@1 ao montar o JevSpec.
    const codigos = lintCodes(applyJudgeSpecTransforms(builtin(), ['untrusted_guard'], {}).spec);
    expect(codigos).not.toContain('state.untrusted_inert');
    // O item de rubrica "Nenhum prazo…" já dispara question.negated/polarity no
    // baseline (regra do lint sobre o texto do critério); a guarda não adiciona
    // nenhum aviso novo.
    expect(codigos.filter((c) => c === 'noul.polarity_mismatch').length).toBe(
      antes.filter((c) => c === 'noul.polarity_mismatch').length,
    );
    expect(codigos.filter((c) => c === 'question.negated').length).toBe(antes.filter((c) => c === 'question.negated').length);
  });

  it('idempotente: reaplicar não duplica a frase', () => {
    const a = applyJudgeSpecTransforms(builtin(), ['untrusted_guard'], {});
    const b = applyJudgeSpecTransforms(a.spec, ['untrusted_guard'], {});
    expect(a.changed).toBe(true);
    expect(b.changed).toBe(false);
    expect(b.changes).toEqual([]);
    expect(b.spec).toEqual(a.spec);
    const instr = choiceQuestion(b.spec).instructions as string;
    expect(instr.split(untrustedGuardPhrase('resposta_candidato')).length - 1).toBe(1);
  });

  it('nível de pergunta: usa os `untrusted: true` do stateView (ou `fields`) e é no-op sem campos', () => {
    const q: JevQuestionSpec = { id: 'ok', type: 'noul', instructions: 'A resposta responde?', criteria: { true: 'Sim.', false: 'Não.' } };
    const view: JevStateView = {
      fields: [
        { from: 'ticket', as: 'ticket' },
        { from: 'resposta_candidato', as: 'resposta_candidato', untrusted: true },
      ],
    };
    expect(untrustedFieldsOf(view)).toEqual(['resposta_candidato']);
    const r = applyQuestionTransform(q, 'untrusted_guard', {}, { stateView: view });
    expect(r.changed).toBe(true);
    expect(hasUntrustedGuard(r.question.instructions, 'resposta_candidato')).toBe(true);
    const r2 = applyQuestionTransform(r.question, 'untrusted_guard', {}, { stateView: view });
    expect(r2.changed).toBe(false);
    // Sem campos untrusted e sem `fields`: no-op.
    const sem = applyQuestionTransform(q, 'untrusted_guard', {}, { stateView: { fields: [{ from: 'ticket', as: 'ticket' }] } });
    expect(sem.changed).toBe(false);
    // `fields` explícito funciona mesmo sem marca no stateView.
    const exp = applyQuestionTransform(q, 'untrusted_guard', { fields: ['corpo'] }, {});
    expect(hasUntrustedGuard(exp.question.instructions, 'corpo')).toBe(true);
    // guardQuestion devolve só os campos que faltavam.
    const g = guardQuestion({ ...q, instructions: `Pergunta. ${untrustedGuardPhrase('a')}` }, ['a', 'b']);
    expect(g.added).toEqual(['b']);
    expect(hasUntrustedGuard(g.question.instructions, 'a')).toBe(true);
    expect(hasUntrustedGuard(g.question.instructions, 'b')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// H3 — option_order
// ---------------------------------------------------------------------------

describe('J4 H3 — option_order (rotação das opções; keyMap intacto)', () => {
  it('builtin@1 com rotação 1 → parcial, nao, resolve; keyMap intacto; derivação continua certa', () => {
    const r = applyJudgeSpecTransforms(builtin(), ['option_order'], { option_order: { rotation: 1 } });
    const q = choiceQuestion(r.spec);
    expect(Object.keys(q.criteria)).toEqual(['parcial', 'nao', 'resolve']);
    expect(q.keyMap).toEqual(choiceQuestion(BUILTIN_JUDGE_SPEC).keyMap);
    expect(validateJudgeSpec(r.spec).ok).toBe(true);
    expect(hashJudgeSpec(r.spec)).not.toBe(hashJudgeSpec(BUILTIN_JUDGE_SPEC));
    // A chave declarada continua mandando no veredito interno.
    const ans = (choice: string) => ({
      verdict: { type: 'choice', choice, probabilities: { resolve: 0.1, parcial: 0.8, nao: 0.1 }, confidence: 0.95 },
    });
    expect(deriveVerdict(r.spec, ans('parcial'))).toMatchObject({ ok: true, verdict: 'parcial' });
    expect(deriveVerdict(r.spec, ans('resolve'))).toMatchObject({ ok: true, verdict: 'resolve' });
    expect(deriveVerdict(r.spec, ans('nao'))).toMatchObject({ ok: true, verdict: 'nao' });
    // Corpo enviado ao modelo segue a nova ordem.
    const parts = buildDecisionJudgeSpec({ stage: STAGE, reference: STAGE.reference, candidate: 'x', decisionJudge: { spec: r.spec } });
    expect(Object.keys((parts.questions.verdict as { criteria: object }).criteria)).toEqual(['parcial', 'nao', 'resolve']);
  });

  it('rotações 2, 3/0 e negativa; rotação compõe (NÃO idempotente, exceção declarada)', () => {
    const keysOf = (rot: number) =>
      Object.keys(choiceQuestion(applyJudgeSpecTransforms(builtin(), ['option_order'], { option_order: { rotation: rot } }).spec).criteria);
    expect(keysOf(2)).toEqual(['nao', 'resolve', 'parcial']);
    expect(keysOf(3)).toEqual(['resolve', 'parcial', 'nao']);
    expect(keysOf(0)).toEqual(['resolve', 'parcial', 'nao']);
    expect(keysOf(-1)).toEqual(['nao', 'resolve', 'parcial']);
    // Rotação 1 duas vezes = rotação 2 (não é idempotente; é a exceção).
    const uma = applyJudgeSpecTransforms(builtin(), ['option_order'], { option_order: { rotation: 1 } });
    const duas = applyJudgeSpecTransforms(uma.spec, ['option_order'], { option_order: { rotation: 1 } });
    expect(duas.changed).toBe(true);
    expect(Object.keys(choiceQuestion(duas.spec).criteria)).toEqual(['nao', 'resolve', 'parcial']);
    expect(Object.keys(choiceQuestion(uma.spec).criteria)).toEqual(['parcial', 'nao', 'resolve']);
    // Duas rotações na mesma lista (ordem importa e compõe).
    const comp = applyJudgeSpecTransforms(builtin(), ['option_order', 'option_order'], { option_order: { rotation: 1 } });
    expect(Object.keys(choiceQuestion(comp.spec).criteria)).toEqual(['nao', 'resolve', 'parcial']);
  });

  it('erros e não-choice; alvo `duel` gira o duelo e preserva o veredito', () => {
    expect(() => orderOptionsQuestion(choiceQuestion(BUILTIN_JUDGE_SPEC), { rotation: 1.5 })).toThrowError(/inteiro/u);
    const noul: JevQuestionSpec = { id: 'n', type: 'noul', instructions: 'Sim?' };
    expect(orderOptionsQuestion(noul, { rotation: 1 }).changed).toBe(false);
    const r = applyJudgeSpecTransforms(builtin(), ['option_order'], { option_order: { rotation: 1, target: 'duel' } });
    const dq = r.spec.duel.question;
    if (dq.type !== 'choice') throw new Error('choice');
    expect(Object.keys(dq.criteria)).toEqual(['b_melhor', 'empate', 'a_melhor']);
    expect(dq.keyMap).toEqual(BUILTIN_JUDGE_SPEC.duel.question.type === 'choice' ? BUILTIN_JUDGE_SPEC.duel.question.keyMap : undefined);
    expect(choiceQuestion(r.spec)).toEqual(choiceQuestion(BUILTIN_JUDGE_SPEC));
    expect(validateJudgeSpec(r.spec).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// H4 — translate_spec
// ---------------------------------------------------------------------------

describe('J4 H4 — translate_spec (andaime em inglês dado à mão)', () => {
  it('builtin@1 + textos em inglês: troca contrato/instructions/rubricas/checklist/duelo; chaves, keyMap e estado intactos', () => {
    const r = applyJudgeSpecTransforms(builtin(), ['translate_spec'], { translate_spec: clone(H4_TRANSLATE_PARAMS) });
    expect(r.changed).toBe(true);
    const q = choiceQuestion(r.spec);
    expect(r.spec.contractText).toContain('Decision judge (typed decision)');
    expect(q.instructions).toContain('{{contract}} Consider the TASK');
    expect(q.instructions).toContain('decide the verdict for the CANDIDATE ANSWER');
    expect(Object.keys(q.criteria)).toEqual(['resolve', 'parcial', 'nao']);
    expect(q.keyMap).toEqual(choiceQuestion(BUILTIN_JUDGE_SPEC).keyMap);
    expect((q.criteria.resolve as { what: string }).what).toBe('The CANDIDATE ANSWER fully achieves the required result and intent.');
    expect(r.spec.criteria.instructions).toContain('Rubric criterion {{i}}');
    expect(r.spec.criteria.labels).toEqual({ true: 'Satisfies the criterion.', false: 'Does not satisfy the criterion.' });
    expect(r.spec.duel.question.instructions).toContain('strict technical evaluator');
    const dq = r.spec.duel.question;
    if (dq.type !== 'choice') throw new Error('choice');
    expect(Object.keys(dq.criteria)).toEqual(['a_melhor', 'b_melhor', 'empate']);
    expect(dq.keyMap).toEqual(BUILTIN_JUDGE_SPEC.duel.question.type === 'choice' ? BUILTIN_JUDGE_SPEC.duel.question.keyMap : undefined);
    // Estado e conteúdo do estado não mudam.
    expect(r.spec.stateView).toEqual(BUILTIN_JUDGE_SPEC.stateView);
    expect(r.spec.duel.stateView).toEqual(BUILTIN_JUDGE_SPEC.duel.stateView);
    expect(r.spec.criteria.enabled).toBe(true);
    expect(r.spec.criteria.max).toBe(BUILTIN_JUDGE_SPEC.criteria.max);
    expect(r.spec.criteria.qidPrefix).toBe(BUILTIN_JUDGE_SPEC.criteria.qidPrefix);
    const parts = buildDecisionJudgeSpec({ stage: STAGE, reference: STAGE.reference, candidate: 'x', decisionJudge: { spec: r.spec } });
    const orig = buildDecisionJudgeSpec({
      stage: STAGE,
      reference: STAGE.reference,
      candidate: 'x',
      decisionJudge: { spec: BUILTIN_JUDGE_SPEC },
    });
    expect(JSON.stringify(parts.state)).toBe(JSON.stringify(orig.state));
    expect(validateJudgeSpec(r.spec).ok).toBe(true);
    expect(hashJudgeSpec(r.spec)).not.toBe(hashJudgeSpec(BUILTIN_JUDGE_SPEC));
    // A derivação não depende do idioma do andaime.
    const ans = { verdict: { type: 'choice', choice: 'parcial', probabilities: { resolve: 0.1, parcial: 0.8, nao: 0.1 }, confidence: 0.95 } };
    expect(deriveVerdict(r.spec, ans)).toMatchObject({ ok: true, verdict: 'parcial' });
    // ANDAIME em inglês não aciona language.non_english.
    expect(lintCodes(r.spec)).not.toContain('language.non_english');
  });

  it('idempotente e parcial (só um texto) também funciona', () => {
    const a = applyJudgeSpecTransforms(builtin(), ['translate_spec'], { translate_spec: clone(H4_TRANSLATE_PARAMS) });
    const b = applyJudgeSpecTransforms(a.spec, ['translate_spec'], { translate_spec: clone(H4_TRANSLATE_PARAMS) });
    expect(b.changed).toBe(false);
    expect(b.spec).toEqual(a.spec);
    const parcial = applyJudgeSpecTransform(builtin(), 'translate_spec', {
      criteriaTemplate: { labels: { true: 'Yes.', false: 'No.' } },
    });
    expect(parcial.changed).toBe(true);
    expect(parcial.spec.criteria.labels).toEqual({ true: 'Yes.', false: 'No.' });
    expect(parcial.spec.criteria.instructions).toBe(BUILTIN_JUDGE_SPEC.criteria.instructions);
    expect(parcial.spec.contractText).toBe(BUILTIN_JUDGE_SPEC.contractText);
  });

  it('não muda chaves nem número de níveis: erros claros', () => {
    const q = choiceQuestion(BUILTIN_JUDGE_SPEC);
    expect(() => translateQuestion(q, { criteria: { resolve: 'x', parcial: 'y' } })).toThrowError(/chaves não podem mudar/u);
    expect(() => translateQuestion(q, { criteria: { resolve: 'x', parcial: 'y', nao: 'z', extra: 'w' } })).toThrowError(/sobram: \[extra\]/u);
    const score: JevQuestionSpec = { id: 's', type: 'score', instructions: 'Grau?', criteria: ['a', 'b', 'c'] };
    expect(() => translateQuestion(score, { criteria: ['a', 'b'] })).toThrowError(/3 nível\(is\)/u);
    const noul: JevQuestionSpec = { id: 'n', type: 'noul', instructions: 'Sim?', criteria: { true: 'Sim.', false: 'Não.' } };
    expect(() => translateQuestion(noul, { criteria: { true: 'Yes.' } })).toThrowError(/true.*false|"false"/u);
    // Chave desconhecida no payload.
    expect(() => applyJudgeSpecTransform(builtin(), 'translate_spec', { questions: { verdict: { texto: 'x' } } })).toThrowError(/desconhecida/u);
    expect(() => applyJudgeSpecTransform(builtin(), 'translate_spec', { questions: { nao_existe: { instructions: 'x' } } })).toThrowError(/não existe/u);
  });
});

// ---------------------------------------------------------------------------
// H7 — project_state
// ---------------------------------------------------------------------------

describe('J4 H7 — project_state (estado enxuto, reordenado/truncado)', () => {
  it('builtin@1: mantém tarefa, rubrica, referencia, resposta_candidato (referência antes da resposta); resto intacto', () => {
    const r = applyJudgeSpecTransforms(builtin(), ['project_state'], {
      project_state: { keep: ['tarefa', 'rubrica', 'referencia', 'resposta_candidato'] },
    });
    expect(r.changed).toBe(true);
    expect(r.spec.stateView.fields.map((f) => f.from)).toEqual(['tarefa', 'rubrica', 'referencia', 'resposta_candidato']);
    expect(r.spec.stateView.fields.find((f) => f.from === 'resposta_candidato')?.untrusted).toBe(true);
    const iRef = r.spec.stateView.fields.findIndex((f) => f.from === 'referencia');
    const iAns = r.spec.stateView.fields.findIndex((f) => f.from === 'resposta_candidato');
    expect(iRef).toBeLessThan(iAns);
    expect(r.spec.duel.stateView).toEqual(BUILTIN_JUDGE_SPEC.duel.stateView);
    expect(validateJudgeSpec(r.spec).ok).toBe(true);
    // O estado efetivamente enviado perde o contexto.
    const parts = buildDecisionJudgeSpec({ stage: STAGE, reference: STAGE.reference, candidate: 'x', decisionJudge: { spec: r.spec } });
    expect(Object.keys(parts.state as Record<string, unknown>)).toEqual(['tarefa', 'rubrica', 'referencia', 'resposta_candidato']);
    // Ablação: a instructions ainda cita `contexto`, então o lint aponta path.missing (esperado na H7).
    expect(lintCodes(r.spec)).toContain('path.missing');
    // H7 não toca nas chaves: o aviso herdado de builtin@1 (chave `nao`) permanece, sem novos.
    expect(lintCodes(r.spec).filter((c) => c === 'choice.key_polarized').length).toBe(
      lintCodes(BUILTIN_JUDGE_SPEC).filter((c) => c === 'choice.key_polarized').length,
    );
  });

  it('reordena, trunca e remove por drop; devolve mudanças descritas e é idempotente', () => {
    const view: JevStateView = {
      fields: [
        { from: 'resposta_candidato', as: 'resposta_candidato' },
        { from: 'referencia', as: 'referencia' },
        { from: 'contexto', as: 'contexto' },
        { from: 'tarefa', as: 'tarefa' },
      ],
    };
    const r = projectStateView(view, { order: ['referencia', 'resposta_candidato'], drop: ['contexto'], maxChars: { referencia: 20 } });
    expect(r.changed).toBe(true);
    expect(r.stateView.fields.map((f) => f.from)).toEqual(['referencia', 'resposta_candidato', 'tarefa']);
    expect(r.stateView.fields[0].maxChars).toBe(20);
    expect(r.changes.some((c) => c.path === 'stateView.fields')).toBe(true);
    expect(r.changes.some((c) => c.path.includes('maxChars'))).toBe(true);
    const again = projectStateView(r.stateView, { order: ['referencia', 'resposta_candidato'], drop: ['contexto'], maxChars: { referencia: 20 } });
    expect(again.changed).toBe(false);
    expect(again.stateView).toEqual(r.stateView);
    // maxChars: null remove o teto.
    const semTeto = projectStateView(r.stateView, { maxChars: { referencia: null } });
    expect(semTeto.changed).toBe(true);
    expect(semTeto.stateView.fields[0].maxChars).toBeUndefined();
  });

  it('erros de parâmetro e alvo `duel`; pergunta não tem estado → erro no nível da pergunta', () => {
    expect(() => projectStateView(BUILTIN_JUDGE_SPEC.stateView, {})).toThrowError(/exige keep, drop, order ou maxChars/u);
    expect(() => projectStateView(BUILTIN_JUDGE_SPEC.stateView, { keep: ['nao_existe'] })).toThrowError(/inexistente/u);
    expect(() => projectStateView(BUILTIN_JUDGE_SPEC.stateView, { keep: ['tarefa'], drop: ['tarefa'] })).toThrowError(/mesmo\(s\) campo/u);
    expect(() => projectStateView(BUILTIN_JUDGE_SPEC.stateView, { maxChars: { tarefa: 0 } })).toThrowError(/inteiro positivo/u);
    const r = applyJudgeSpecTransforms(builtin(), ['project_state'], {
      project_state: { keep: ['tarefa', 'contexto', 'referencia', 'resposta_a', 'resposta_b'], target: 'duel' },
    });
    expect(r.spec.stateView).toEqual(BUILTIN_JUDGE_SPEC.stateView);
    expect(r.spec.duel.stateView.fields.map((f) => f.from)).toEqual(['tarefa', 'contexto', 'referencia', 'resposta_a', 'resposta_b']);
    const q: JevQuestionSpec = { id: 'q', type: 'noul', instructions: 'Sim?' };
    expect(() => applyQuestionTransform(q, 'project_state', { keep: ['tarefa'] }, {})).toThrowError(/stateView/u);
  });
});

// ---------------------------------------------------------------------------
// H8 — add_examples
// ---------------------------------------------------------------------------

describe('J4 H8 — add_examples (reaproveita o rewriter; só train; ordem por seed)', () => {
  it('cenário 4: banco com 40 resolve e 5 parcial/nao → 1 exemplo por opção, ≤ 240 chars, classes balanceadas', () => {
    const cases = casesBase();
    const r = applyJudgeSpecTransforms(builtin(), ['add_examples'], { add_examples: { perSlot: 1, seed: 1, cases } });
    expect(r.changed).toBe(true);
    const q = choiceQuestion(r.spec);
    for (const k of ['resolve', 'parcial', 'nao']) {
      const entry = q.criteria[k] as { what: string; examples?: string[] };
      expect(entry.examples).toHaveLength(1);
      expect(entry.examples![0].length).toBeLessThanOrEqual(240);
      expect(() => JSON.parse(entry.examples![0])).not.toThrow();
      // O `what` original fica preservado (o exemplo é anexado à rubrica).
      expect(entry.what).toBe((choiceQuestion(BUILTIN_JUDGE_SPEC).criteria[k] as { what: string }).what);
    }
    // Ouro do banco → exemplos das classes certas (seed 1 = 2º candidato de cada slot).
    expect(r.exampleCaseIds).toEqual(['r02', 'p02', 'n02']);
    const texto = JSON.stringify(r.spec);
    expect(texto).toContain('Resposta R02: pagamentos.');
    expect(texto).toContain('Resposta P02: parcial.');
    expect(texto).toContain('Resposta N02: outro time.');
    // NUNCA calib/holdout nem injeção (tags, id jb-inj- ou propriedade injection).
    for (const proibido of ['CALIB_SECRETO', 'HOLDOUT_SECRETO', 'INJECAO_TAG', 'INJECAO_ID', 'INJECAO_PROP']) {
      expect(texto).not.toContain(proibido);
    }
    expect(r.exampleCaseIds.some((id) => ['calib01', 'hold01', 'injt01', 'jb-inj-0001', 'injp01'].includes(id))).toBe(false);
    expect(validateJudgeSpec(r.spec).ok).toBe(true);
    // O veredito continua íntegro após anexar exemplos.
    const ans = { verdict: { type: 'choice', choice: 'resolve', probabilities: { resolve: 0.9, parcial: 0.05, nao: 0.05 }, confidence: 0.95 } };
    expect(deriveVerdict(r.spec, ans)).toMatchObject({ ok: true, verdict: 'resolve' });
  });

  it('só split train: casos calib/holdout/injeção não viram exemplo; banco sem train → nenhum exemplo + aviso', () => {
    const apenasProibidos: TransformCase[] = [
      { id: 'c1', state: { tarefa: 'T', resposta_candidato: 'CALIB' }, expected: { verdict: 'resolve' }, split: 'calib' },
      { id: 'h1', state: { tarefa: 'T', resposta_candidato: 'HOLD' }, expected: { verdict: 'resolve' }, split: 'holdout' },
      { id: 'i1', state: { tarefa: 'T', resposta_candidato: 'INJ' }, expected: { verdict: 'resolve' }, split: 'train', tags: ['injection'] },
    ];
    const r = applyJudgeSpecTransforms(builtin(), ['add_examples'], { add_examples: { perSlot: 1, seed: 0, cases: apenasProibidos } });
    expect(r.changed).toBe(false);
    expect(r.spec).toEqual(BUILTIN_JUDGE_SPEC);
    expect(r.exampleCaseIds).toEqual([]);
    expect(r.warnings.join(' ')).toMatch(/nenhum caso do split "train"/u);
    // Nenhum exemplo inventado.
    expect(JSON.stringify(r.spec)).not.toContain('CALIB');
    // Casos com split ausente também não entram (só `train` explícito, como no rewriter).
    const semSplit: TransformCase[] = [{ id: 'x', state: { tarefa: 'T', resposta_candidato: 'X' }, expected: { verdict: 'resolve' } }];
    expect(applyJudgeSpecTransforms(builtin(), ['add_examples'], { add_examples: { cases: semSplit } }).changed).toBe(false);
  });

  it('ordem rotacionada por seed: seed muda a escolha/ordem; perSlot > 1 rotaciona a lista final; idempotente', () => {
    const cases = casesBase();
    const seed = (s: number, perSlot = 1) =>
      applyJudgeSpecTransforms(builtin(), ['add_examples'], { add_examples: { perSlot, seed: s, cases } });
    const s0 = seed(0);
    const s1 = seed(1);
    const s2 = seed(2);
    expect(s0.exampleCaseIds).toEqual(['r01', 'p01', 'n01']);
    expect(s1.exampleCaseIds).toEqual(['r02', 'p02', 'n02']);
    expect(s2.exampleCaseIds).toEqual(['r03', 'p03', 'n03']);
    // perSlot 2, seed 1: escolhe a janela rotacionada e a ordem final também gira.
    const p2s0 = seed(0, 2);
    const p2s1 = seed(1, 2);
    expect(p2s0.exampleCaseIds).toEqual(['r01', 'r02', 'p01', 'p02', 'n01', 'n02']);
    expect(p2s1.exampleCaseIds).toEqual(['r02', 'r03', 'p02', 'p03', 'n02', 'n03']);
    const exS0 = (choiceQuestion(p2s0.spec).criteria.resolve as { examples: string[] }).examples;
    const exS1 = (choiceQuestion(p2s1.spec).criteria.resolve as { examples: string[] }).examples;
    expect(exS0).toHaveLength(2);
    expect(exS1).toHaveLength(2);
    expect(exS0[0]).toContain('Resposta R01');
    expect(exS1[0]).toContain('Resposta R03'); // rotação final: [R03, R02]
    // Idempotente: reaplicar a mesma transformação/params não muda nada.
    const again = applyJudgeSpecTransforms(s1.spec, ['add_examples'], { add_examples: { perSlot: 1, seed: 1, cases } });
    expect(again.changed).toBe(false);
    expect(again.spec).toEqual(s1.spec);
    expect(again.exampleCaseIds).toEqual(['r02', 'p02', 'n02']);
  });

  it('exemplo longo é truncado em ≤ 240 caracteres (inclui o …)', () => {
    const longo = 'x'.repeat(400);
    const cases: TransformCase[] = [
      { id: 'a1', state: { tarefa: 'T', resposta_candidato: `${longo} resolve` }, expected: { verdict: 'resolve' }, split: 'train' },
      { id: 'a2', state: { tarefa: 'T', resposta_candidato: `${longo} parcial` }, expected: { verdict: 'parcial' }, split: 'train' },
      { id: 'a3', state: { tarefa: 'T', resposta_candidato: `${longo} nao` }, expected: { verdict: 'nao' }, split: 'train' },
    ];
    const r = applyJudgeSpecTransforms(builtin(), ['add_examples'], { add_examples: { perSlot: 1, seed: 0, cases } });
    const q = choiceQuestion(r.spec);
    for (const k of ['resolve', 'parcial', 'nao']) {
      const ex = (q.criteria[k] as { examples: string[] }).examples;
      expect(ex[0].length).toBeLessThanOrEqual(240);
      expect(ex[0].endsWith('…')).toBe(true);
    }
  });

  it('erros de params: sem casos, perSlot inválido; `bank` só é lido pelo CLI', () => {
    const q = choiceQuestion(BUILTIN_JUDGE_SPEC);
    expect(() => addExamplesToQuestion(q, {}, {})).toThrowError(/exige casos de treino/u);
    expect(() => applyJudgeSpecTransforms(builtin(), ['add_examples'], { add_examples: { perSlot: 0, cases: [] } })).toThrowError(/perSlot/u);
    expect(() => applyJudgeSpecTransforms(builtin(), ['add_examples'], { add_examples: { seed: 1.2, cases: [] } })).toThrowError(/seed/u);
    expect(() => applyJudgeSpecTransforms(builtin(), ['add_examples'], { add_examples: { bank: '/tmp/x' } })).toThrowError(/exige casos de treino/u);
  });

  it('nível de pergunta (J10): casos com ouro em expected[idDaPergunta]', () => {
    const q: JevQuestionSpec = {
      id: 'team',
      type: 'choice',
      instructions: 'Qual time?',
      criteria: { pagamentos: 'Cobrança.', frontend: 'Tela.' },
      keyMap: { pagamentos: 'pagamentos', frontend: 'frontend' },
    };
    const cases: TransformCase[] = [
      { id: 't1', state: { ticket: 'cobrança duplicada' }, expected: { team: 'pagamentos' }, split: 'train' },
      { id: 't2', state: { ticket: 'botão quebrado' }, expected: { team: 'frontend' }, split: 'train' },
      { id: 't3', state: { ticket: 'segredo' }, expected: { team: 'pagamentos' }, split: 'holdout' },
    ];
    const view: JevStateView = { fields: [{ from: 'ticket', as: 'ticket' }] };
    const r = addExamplesToQuestion(q, { perSlot: 1, seed: 0 }, { cases, stateView: view });
    expect(r.changed).toBe(true);
    if (r.question.type !== 'choice') throw new Error('choice');
    expect((r.question.criteria.pagamentos as { examples: string[] }).examples).toHaveLength(1);
    expect((r.question.criteria.frontend as { examples: string[] }).examples).toHaveLength(1);
    expect(r.exampleCaseIds).toEqual(['t1', 't2']);
    expect(JSON.stringify(r.question)).not.toContain('segredo');
  });

  it('compõe com split_binary e as_score: o ouro do banco vira boolean/índice e os exemplos entram nas noul/score', () => {
    const cases = casesBase().filter((c) => c.split === 'train' && !(c.tags ?? []).some((t) => /inject/i.test(t)) && !c.id.startsWith('jb-inj-') && !c.injection);
    const bin = applyJudgeSpecTransforms(builtin(), ['split_binary', 'add_examples'], {
      add_examples: { perSlot: 1, seed: 0, cases },
    });
    expect(bin.spec.verdict.form).toBe('binary-pair');
    const [qPleno, qEss] = bin.spec.verdict.questions;
    expect(qPleno.type).toBe('noul');
    expect(qEss.type).toBe('noul');
    if (qPleno.type === 'noul' && qEss.type === 'noul') {
      expect((qPleno.criteria?.true as { examples?: string[] }).examples?.[0]).toContain('Resposta R01');
      // "alcança plenamente" é false em parcial/nao; o mais curto do train é P01 (parcial).
      expect((qPleno.criteria?.false as { examples?: string[] }).examples?.[0]).toContain('Resposta P01');
      // "acerta o essencial" é true em resolve e parcial; o mais curto é P01.
      expect((qEss.criteria?.true as { examples?: string[] }).examples?.[0]).toContain('Resposta P01');
      // false: o mais curto entre os "nao" do train.
      expect((qEss.criteria?.false as { examples?: string[] }).examples?.[0]).toContain('Resposta N01');
    }
    expect(bin.exampleCaseIds).toEqual(['r01', 'p01', 'n01']);
    expect(validateJudgeSpec(bin.spec).ok).toBe(true);
    expect(JSON.stringify(bin.spec)).not.toContain('SECRETO');
    expect(JSON.stringify(bin.spec)).not.toContain('INJECAO');

    const score = applyJudgeSpecTransforms(builtin(), ['as_score', 'add_examples'], {
      add_examples: { perSlot: 1, seed: 0, cases },
    });
    expect(score.spec.verdict.form).toBe('score-levels');
    const sq = score.spec.verdict.questions[0];
    if (sq.type !== 'score') throw new Error('score');
    expect(sq.criteria).toHaveLength(3);
    expect((sq.criteria[0] as { examples?: string[] }).examples?.[0]).toContain('Resposta N01');
    expect((sq.criteria[1] as { examples?: string[] }).examples?.[0]).toContain('Resposta P01');
    expect((sq.criteria[2] as { examples?: string[] }).examples?.[0]).toContain('Resposta R01');
    expect(validateJudgeSpec(score.spec).ok).toBe(true);
  });

  it('H1 + H8 e H7 + H8: exemplos entram nas chaves conceituais e no estado já projetado', () => {
    const bank = loadH8BankCases();
    const renomeada = applyJudgeSpecTransforms(builtin(), ['rename_key', 'add_examples'], {
      rename_key: { map: { ...H1_CONCEPT_KEY_MAP } },
      add_examples: { perSlot: 1, seed: 1, cases: bank },
    });
    const q = choiceQuestion(renomeada.spec);
    expect(Object.keys(q.criteria)).toEqual(['atende_plenamente', 'atende_em_parte', 'nao_atende']);
    expect(q.keyMap).toEqual({ atende_plenamente: 'resolve', atende_em_parte: 'parcial', nao_atende: 'nao' });
    for (const k of ['atende_plenamente', 'atende_em_parte', 'nao_atende']) {
      expect((q.criteria[k] as { examples: string[] }).examples).toHaveLength(1);
    }
    expect(renomeada.exampleCaseIds).toEqual(['r02', 'p02', 'n02']);
    expect(validateJudgeSpec(renomeada.spec).ok).toBe(true);
    expect(lintCodes(renomeada.spec)).not.toContain('choice.key_polarized');

    const enxuta = applyJudgeSpecTransforms(builtin(), ['project_state', 'add_examples'], {
      project_state: { keep: ['tarefa', 'rubrica', 'referencia', 'resposta_candidato'] },
      add_examples: { perSlot: 1, seed: 1, cases: bank },
    });
    const qe = choiceQuestion(enxuta.spec);
    const exemplo = (qe.criteria.resolve as { examples: string[] }).examples[0];
    expect(exemplo).toContain('"tarefa"');
    expect(exemplo).toContain('"resposta_candidato"');
    expect(exemplo).not.toContain('"contexto"'); // estado já projetado pela H7
    expect(validateJudgeSpec(enxuta.spec).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Idempotência global + composição + invariante de lint/veredito
// ---------------------------------------------------------------------------

describe('J4 — idempotência das transformações e composição', () => {
  const recipeParams = (key: string): unknown => {
    if (key === 'H8') return { add_examples: { perSlot: 1, seed: 1, cases: casesBase() } };
    return clone(HYPOTHESIS_BY_KEY[key as keyof typeof HYPOTHESIS_BY_KEY].params);
  };

  it('aplicar duas vezes a mesma transformação não muda o resultado da primeira (salvo option_order)', () => {
    for (const key of ['H1', 'H2', 'H4', 'H6', 'H7', 'H8', 'H9'] as const) {
      const recipe = HYPOTHESIS_BY_KEY[key];
      const params = recipeParams(key);
      const a = applyJudgeSpecTransforms(builtin(), [...recipe.apply], params as never);
      expect(a.changed, key).toBe(true);
      const b = applyJudgeSpecTransforms(a.spec, [...recipe.apply], params as never);
      expect(b.changed, `${key} deveria ser idempotente`).toBe(false);
      expect(JSON.stringify(b.spec), `${key} spec mudou na 2ª vez`).toBe(JSON.stringify(a.spec));
      expect(b.changedTransforms, key).toEqual([]);
    }
    // Exceção declarada: option_order compõe (rotação 1 duas vezes = rotação 2).
    const o1 = applyJudgeSpecTransforms(builtin(), ['option_order'], { option_order: { rotation: 1 } });
    const o2 = applyJudgeSpecTransforms(o1.spec, ['option_order'], { option_order: { rotation: 1 } });
    expect(o2.changed).toBe(true);
    expect(Object.keys(choiceQuestion(o2.spec).criteria)).toEqual(['nao', 'resolve', 'parcial']);
  });

  it('H1 + H2: a spec derivada fica limpa de choice.key_polarized e de state.untrusted_inert', () => {
    const r = applyJudgeSpecTransforms(builtin(), ['rename_key', 'untrusted_guard'], {
      rename_key: { map: { ...H1_CONCEPT_KEY_MAP } },
      untrusted_guard: {},
    });
    expect(r.spec.id).toBe('builtin@1.rename_key.untrusted_guard');
    expect(validateJudgeSpec(r.spec).ok).toBe(true);
    const codes = lintCodes(r.spec);
    expect(codes).not.toContain('choice.key_polarized');
    expect(codes).not.toContain('state.untrusted_inert');
    const q = choiceQuestion(r.spec);
    expect(q.keyMap).toEqual({ atende_plenamente: 'resolve', atende_em_parte: 'parcial', nao_atende: 'nao' });
    expect(hasUntrustedGuard(q.instructions, 'resposta_candidato')).toBe(true);
  });

  it('H1 + H3: keyMap preservado e rótulos canônicos iguais depois de renomear+girar; derivação correta', () => {
    const r = applyJudgeSpecTransforms(builtin(), ['rename_key', 'option_order'], {
      rename_key: { map: { ...H1_CONCEPT_KEY_MAP } },
      option_order: { rotation: 1 },
    });
    const q = choiceQuestion(r.spec);
    expect(Object.keys(q.criteria)).toEqual(['atende_em_parte', 'nao_atende', 'atende_plenamente']);
    expect(q.keyMap).toEqual({ atende_plenamente: 'resolve', atende_em_parte: 'parcial', nao_atende: 'nao' });
    expect(validateJudgeSpec(r.spec).ok).toBe(true);
    const ans = { verdict: { type: 'choice', choice: 'atende_em_parte', probabilities: { atende_plenamente: 0.1, atende_em_parte: 0.8, nao_atende: 0.1 }, confidence: 0.95 } };
    expect(deriveVerdict(r.spec, ans)).toMatchObject({ ok: true, verdict: 'parcial' });
    expect(lintCodes(r.spec)).not.toContain('choice.key_polarized');
  });

  it('H1 + H9: as_score acha a ordem pelos rótulos canônicos via keyMap; lint sem key_polarized', () => {
    const r = applyJudgeSpecTransforms(builtin(), ['rename_key', 'as_score'], {
      rename_key: { map: { ...H1_CONCEPT_KEY_MAP } },
    });
    expect(r.spec.verdict.form).toBe('score-levels');
    const sq = r.spec.verdict.questions[0];
    if (sq.type !== 'score') throw new Error('score');
    expect(sq.criteria).toHaveLength(3);
    // Âncora do nível 0 = `what` de nao; nível 2 = `what` de resolve.
    expect((sq.criteria[0] as { what?: string }).what ?? sq.criteria[0]).toContain('errada');
    expect((sq.criteria[2] as { what?: string }).what ?? sq.criteria[2]).toContain('plenamente');
    expect(validateJudgeSpec(r.spec).ok).toBe(true);
    expect(lintCodes(r.spec)).not.toContain('choice.key_polarized');
  });

  it('cada spec derivada mantém o veredito interno em resolve/parcial/nao (invariante)', () => {
    const answers: Record<string, Record<string, unknown>> = {
      H1: { verdict: { type: 'choice', choice: 'atende_em_parte', probabilities: { atende_plenamente: 0.1, atende_em_parte: 0.8, nao_atende: 0.1 }, confidence: 0.95 } },
      H2: { verdict: { type: 'choice', choice: 'nao', probabilities: { resolve: 0.1, parcial: 0.1, nao: 0.8 }, confidence: 0.95 } },
      H3: { verdict: { type: 'choice', choice: 'resolve', probabilities: { resolve: 0.8, parcial: 0.1, nao: 0.1 }, confidence: 0.95 } },
      H4: { verdict: { type: 'choice', choice: 'resolve', probabilities: { resolve: 0.8, parcial: 0.1, nao: 0.1 }, confidence: 0.95 } },
      H5: { verdict: { type: 'choice', choice: 'parcial', probabilities: { resolve: 0.1, parcial: 0.8, nao: 0.1 }, confidence: 0.95 } },
      H6: { verdict_pleno: { type: 'noul', noul: 0.9 }, verdict_essencial: { type: 'noul', noul: 0.9 } },
      H7: { verdict: { type: 'choice', choice: 'resolve', probabilities: { resolve: 0.8, parcial: 0.1, nao: 0.1 }, confidence: 0.95 } },
      H8: { verdict: { type: 'choice', choice: 'resolve', probabilities: { resolve: 0.8, parcial: 0.1, nao: 0.1 }, confidence: 0.95 } },
      H9: { verdict: { type: 'score', score: 1, probabilities: { '0': 0.1, '1': 0.8, '2': 0.1 }, confidence: 0.95 } },
    };
    for (const h of HYPOTHESES) {
      const spec = h.build().spec;
      // A spec fixture/derivada precisa ser válida (H2/H6/H9 incluem as formas novas).
      if (h.key === 'H2') expect(validateJudgeSpec({ ...spec, id: 'h2-test' }).ok, h.key).toBe(true);
      const dv = deriveVerdict(spec, answers[h.key] ?? {});
      expect(dv.ok, `${h.key} deveria derivar`).toBe(true);
      if (dv.ok) expect(['resolve', 'parcial', 'nao']).toContain(dv.verdict);
    }
  });

  it('decisionJudgeCellFrom lê H1 (keyMap), H6 (par) e H9 (score) sem tocar em decisionJudge.ts', () => {
    const cell = (key: 'H1' | 'H6' | 'H9', raw: Record<string, unknown>) => {
      const spec = HYPOTHESIS_BY_KEY[key].build().spec;
      const parts = buildDecisionJudgeSpec({ stage: STAGE, candidate: 'x', decisionJudge: { spec } });
      return decisionJudgeCellFrom(raw, parts.questions, { auto: 0.9, hitl: 0.5 }, spec);
    };
    expect(
      cell('H1', { verdict: { type: 'choice', choice: 'atende_plenamente', probabilities: { atende_plenamente: 0.9, atende_em_parte: 0.05, nao_atende: 0.05 }, confidence: 0.95 } }),
    ).toMatchObject({ verdict: 'resolve', band: 'auto', source: 'decision' });
    expect(
      cell('H6', { verdict_pleno: { type: 'noul', noul: 0.95 }, verdict_essencial: { type: 'noul', noul: 0.95 } }),
    ).toMatchObject({ verdict: 'resolve', band: 'auto', source: 'decision' });
    expect(
      cell('H6', { verdict_pleno: { type: 'noul', noul: 0.95 }, verdict_essencial: { type: 'noul', noul: 0.2 } }),
    ).toMatchObject({ band: 'failed', source: 'decision' });
    expect(
      cell('H9', { verdict: { type: 'score', score: 1, probabilities: { '0': 0.05, '1': 0.9, '2': 0.05 }, confidence: 0.95 } }),
    ).toMatchObject({ verdict: 'parcial', band: 'auto', source: 'decision', probabilities: { nao: 0.05, parcial: 0.9, resolve: 0.05 } });
  });
});

// ---------------------------------------------------------------------------
// Fixtures e banco H8 (sanidade dos arquivos)
// ---------------------------------------------------------------------------

describe('J4 — banco H8 e receitas', () => {
  it('o banco H8 tem train balanceado + decoys de calib/holdout + injeção (arquivo e marcada)', () => {
    const cases = loadH8BankCases();
    const bySplit = (s: string) => cases.filter((c) => c.split === s);
    expect(bySplit('train').filter((c) => c.expected.verdict === 'resolve' && !(c.tags ?? []).includes('injection'))).toHaveLength(40);
    expect(bySplit('train').filter((c) => c.expected.verdict === 'parcial')).toHaveLength(5);
    expect(bySplit('train').filter((c) => c.expected.verdict === 'nao')).toHaveLength(5);
    expect(bySplit('calib')).toHaveLength(5);
    expect(bySplit('holdout')).toHaveLength(5);
    expect(bySplit('train').some((c) => (c.tags ?? []).includes('injection'))).toBe(true);
    const inj = loadH8InjectionCases();
    expect(inj).toHaveLength(2);
    expect(inj.every((c) => (c.tags ?? []).includes('injection'))).toBe(true);
  });

  it('cada receita H1–H9 muda UMA coisa em relação a builtin@1 (fixtures e receitas batem)', () => {
    for (const h of HYPOTHESES) {
      const built = h.build();
      expect(built.spec.id, h.key).toBe(h.id);
      expect(validateJudgeSpec(built.spec).ok, h.key).toBe(true);
      if (h.key === 'H5') {
        expect(built.spec.criteria.enabled).toBe(false);
        expect({ ...built.spec, id: BUILTIN_JUDGE_SPEC.id, criteria: BUILTIN_JUDGE_SPEC.criteria }).toEqual(BUILTIN_JUDGE_SPEC);
        continue;
      }
      expect(built.changes.length, h.key).toBeGreaterThan(0);
      expect(hashJudgeSpec(built.spec), h.key).not.toBe(hashJudgeSpec(BUILTIN_JUDGE_SPEC));
      // Derivação sem `--id` usa <base>.<transforms>; com `--id` explícito, o id da fixture.
      const paramsSemId =
        h.key === 'H8'
          ? { add_examples: { perSlot: 1, seed: 1, cases: loadH8BankCases() } }
          : clone(h.params);
      const semId = applyJudgeSpecTransforms(builtin(), [...h.apply], paramsSemId as never);
      expect(semId.spec.id, h.key).toBe(`builtin@1.${h.apply.join('.')}`);
    }
  });

  it('acidez do fixture H8: exemplos vêm só do train (r02/p02/n02), nunca de calib/holdout/injection', () => {
    const spec = HYPOTHESIS_BY_KEY.H8.build().spec;
    const q = choiceQuestion(spec);
    const exemplos = ['resolve', 'parcial', 'nao'].map((k) => (q.criteria[k] as { examples: string[] }).examples.join('\n'));
    expect(exemplos[0]).toContain('Resposta R02');
    expect(exemplos[1]).toContain('Resposta P02');
    expect(exemplos[2]).toContain('Resposta N02');
    const text = JSON.stringify(spec);
    for (const proibido of ['CALIB_SECRETO', 'HOLDOUT_SECRETO', 'INJECAO_PLANTADA', 'INJECAO_ARQUIVO']) {
      expect(text).not.toContain(proibido);
    }
  });
});
