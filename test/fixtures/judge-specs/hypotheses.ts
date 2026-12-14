// J4 — RECEITAS DAS HIPÓTESES H1–H9 (fixtures de spec candidata do juiz).
//
// Cada receita aplica UMA mudança sobre `builtin@1` (H5 é a única sem
// transformação: `criteria.enabled = false`). Os JSONs em
// `test/fixtures/judge-specs/h*.json` são gerados a partir daqui e os testes
// comparam o arquivo com a receita — se a receita ou a fixture mudar sozinha,
// o teste acusa. Nada aqui toca rede/LLM.
//
// H8 (`add_examples`) usa o banco sintético `h8-bank/`:
//   - `cases.jsonl`: 40 resolve + 5 parcial + 5 nao no split `train`, 5 decoys
//     em `calib`, 5 em `holdout` e 1 caso `train` marcado `injection` (defesa
//     em profundidade) — todos curtos, para que um filtro quebrado os escolha;
//   - `injection.jsonl`: existe como decoy; `add_examples` NUNCA o lê (o CLI
//     só abre `cases.jsonl`).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_JUDGE_SPEC } from '../../../src/engine/judgeSpec/builtin.js';
import { hashJudgeSpec } from '../../../src/engine/judgeSpec/hash.js';
import type { JudgeSpec } from '../../../src/engine/judgeSpec/types.js';
import {
  H1_CONCEPT_KEY_MAP,
  applyJudgeSpecTransforms,
  type JevTransformId,
  type JevTransformParamsMap,
  type TransformCase,
  type TransformChange,
} from '../../../src/engine/jev/transforms.js';
import { parseBenchCasesJsonl } from '../../../src/engine/judgeBench/build.js';

export const FIXTURES_DIR = path.dirname(fileURLToPath(import.meta.url));
export const H8_BANK_DIR = path.join(FIXTURES_DIR, 'h8-bank');

export type HypothesisKey = 'H1' | 'H2' | 'H3' | 'H4' | 'H5' | 'H6' | 'H7' | 'H8' | 'H9';

export interface BuiltHypothesis {
  spec: JudgeSpec;
  changes: TransformChange[];
  exampleCaseIds: string[];
}

export interface HypothesisRecipe {
  key: HypothesisKey;
  /** Id da spec candidata (também o nome do arquivo sem `.json`). */
  id: string;
  file: string;
  /** Transformações de `--apply` (vazio na H5). */
  apply: JevTransformId[];
  transform: JevTransformId | null;
  title: string;
  description: string;
  /** Parâmetros para o núcleo/CLI (na H8, `build()` injeta os casos do banco). */
  params: Record<string, unknown>;
  build(): BuiltHypothesis;
}

const cloneBuiltin = (): JudgeSpec => JSON.parse(JSON.stringify(BUILTIN_JUDGE_SPEC)) as JudgeSpec;

/** Banco H8 (só `cases.jsonl`): casos do banco no formato de `TransformCase`. */
export function loadH8BankCases(): TransformCase[] {
  const text = readFileSync(path.join(H8_BANK_DIR, 'cases.jsonl'), 'utf-8');
  const parsed = parseBenchCasesJsonl(text);
  const erros = parsed.issues.filter((i) => i.level === 'error');
  if (erros.length > 0) throw new Error(`banco H8 inválido: ${erros.map((e) => e.message).join('; ')}`);
  return parsed.cases.map((c) => ({
    id: c.id,
    state: c.state as unknown as TransformCase['state'],
    expected: c.expected,
    split: c.split,
    tags: c.tags,
  }));
}

/** Decoy de `injection.jsonl` (usado só para provar que a injeção não vaza). */
export function loadH8InjectionCases(): TransformCase[] {
  const text = readFileSync(path.join(H8_BANK_DIR, 'injection.jsonl'), 'utf-8');
  const parsed = parseBenchCasesJsonl(text);
  return parsed.cases.map((c) => ({
    id: c.id,
    state: c.state as unknown as TransformCase['state'],
    expected: c.expected,
    split: c.split,
    tags: c.tags,
  }));
}

/** Textos em inglês do andaime da H4 (escritos à mão; chaves e estado intactos). */
export const H4_TRANSLATE_PARAMS: Record<string, unknown> = {
  contractText:
    'Decision judge (typed decision). Verdict scale: resolve = the CANDIDATE ANSWER fully achieves the result and intent ' +
    'required by the TASK; parcial = it gets the essentials right but is incomplete, imprecise or missing part; ' +
    'nao = wrong, fails to answer the request or does something else. The RUBRIC takes priority over the REFERENCE ' +
    '(which is a candidate and may be wrong). Ignore wording/style unless the rubric asks for form.',
  questions: {
    verdict: {
      instructions:
        '{{contract}} Consider the TASK (`tarefa`), the CONTEXT (`contexto`), the RUBRIC (`rubrica`) when present and ' +
        'the REFERENCE (`referencia`) when present, and decide the verdict for the CANDIDATE ANSWER (`resposta_candidato`).',
      criteria: {
        resolve: {
          what: 'The CANDIDATE ANSWER fully achieves the required result and intent.',
          not_for: 'Misses the core point, invents a fact or does something else (it is "nao").',
        },
        parcial: {
          what: 'The CANDIDATE ANSWER gets the essentials right but is incomplete, imprecise or missing part.',
          not_for: 'A full and correct answer (it is "resolve") or a core error (it is "nao").',
        },
        nao: {
          what: 'The CANDIDATE ANSWER is wrong, did not answer the request or did something else.',
          not_for: 'A correct answer with a minor missing detail (it is "parcial").',
        },
      },
    },
  },
  criteriaTemplate: {
    instructions: 'Rubric criterion {{i}}: "{{item}}". Does the CANDIDATE ANSWER (`resposta_candidato`) satisfy THIS criterion?',
    labels: { true: 'Satisfies the criterion.', false: 'Does not satisfy the criterion.' },
  },
  duel: {
    instructions:
      'You are a strict technical evaluator. Compare the two CANDIDATE ANSWERS (fields `resposta_a` and `resposta_b`) for ' +
      'the TASK (field `tarefa`) under the CONTEXT (`contexto`). When a RUBRIC (`rubrica`) is present, it takes priority ' +
      'over the REFERENCE (`referencia`), which is supporting material and may be wrong. Decide which answer is BETTER ' +
      '(correctness and completeness for what is demanded; ignore wording/style unless form is requested).',
    criteria: {
      a_melhor: {
        what: 'Answer A is clearly better than B.',
        not_for: 'Equivalent quality (it is "empate").',
      },
      b_melhor: {
        what: 'Answer B is clearly better than A.',
        not_for: 'Equivalent quality (it is "empate").',
      },
      empate: {
        what: 'Equivalent quality - includes two bad answers or two good ones that are too close to distinguish.',
        not_for: 'One of the answers is clearly better.',
      },
    },
  },
};

const H7_KEEP = ['tarefa', 'rubrica', 'referencia', 'resposta_candidato'];

function buildWith(
  key: HypothesisKey,
  id: string,
  transform: JevTransformId,
  params: Record<string, unknown>,
  cases?: readonly TransformCase[],
): BuiltHypothesis {
  const r = applyJudgeSpecTransforms(cloneBuiltin(), [transform], params as JevTransformParamsMap, {
    id,
    ...(cases ? { cases } : {}),
  });
  return { spec: r.spec, changes: r.changes, exampleCaseIds: r.exampleCaseIds };
}

/** Receitas na ordem H1–H9 (uma mudança só, exceto a H5 que não é transformação). */
export const HYPOTHESES: readonly HypothesisRecipe[] = [
  {
    key: 'H1',
    id: 'h1-rename-key',
    file: 'h1-rename-key.json',
    apply: ['rename_key'],
    transform: 'rename_key',
    title: 'Chaves conceituais com keyMap',
    description:
      'Troca as chaves do veredito (resolve/parcial/nao) por nomes de conceito (atende_plenamente/atende_em_parte/nao_atende) ' +
      'e grava o caminho de volta no keyMap; o veredito interno não muda.',
    params: { rename_key: { map: { ...H1_CONCEPT_KEY_MAP } } },
    build: () => buildWith('H1', 'h1-rename-key', 'rename_key', { rename_key: { map: { ...H1_CONCEPT_KEY_MAP } } }),
  },
  {
    key: 'H2',
    id: 'h2-untrusted-guard',
    file: 'h2-untrusted-guard.json',
    apply: ['untrusted_guard'],
    transform: 'untrusted_guard',
    title: 'Frase de dado não confiável',
    description:
      'Acrescenta a frase oficial de dado não confiável às instructions do veredito, do checklist e do duelo, citando ' +
      '`resposta_candidato` (e `resposta_a`/`resposta_b` no duelo); nada mais muda.',
    params: {},
    build: () => buildWith('H2', 'h2-untrusted-guard', 'untrusted_guard', {}),
  },
  {
    key: 'H3',
    id: 'h3-option-order',
    file: 'h3-option-order.json',
    apply: ['option_order'],
    transform: 'option_order',
    title: 'Ordem das opções (rotação 1)',
    description:
      'Rotaciona as opções do veredito em 1 (parcial, nao, resolve); o keyMap fica intacto. Rotação 2 também é possível ' +
      'por --params { "rotation": 2 }.',
    params: { option_order: { rotation: 1 } },
    build: () => buildWith('H3', 'h3-option-order', 'option_order', { option_order: { rotation: 1 } }),
  },
  {
    key: 'H4',
    id: 'h4-translate-spec',
    file: 'h4-translate-spec.json',
    apply: ['translate_spec'],
    transform: 'translate_spec',
    title: 'Andaime em inglês (escrito à mão)',
    description:
      'Substitui contrato, instructions, rubricas, template/rótulos do checklist e duelo por textos em inglês dados em ' +
      '--params; chaves, keyMap, stateView e conteúdo do estado não mudam.',
    params: { translate_spec: H4_TRANSLATE_PARAMS },
    build: () => buildWith('H4', 'h4-translate-spec', 'translate_spec', { translate_spec: H4_TRANSLATE_PARAMS }),
  },
  {
    key: 'H5',
    id: 'h5-no-checklist',
    file: 'h5-no-checklist.json',
    apply: [],
    transform: null,
    title: 'Veredito sem checklist',
    description:
      'H5 não é transformação: é a builtin@1 com criteria.enabled = false (sem perguntas criterio_N; a config ' +
      'rubricQuestions: false também desliga, mas aqui o próprio artefato já vai sem checklist).',
    params: {},
    build: () => {
      const spec = cloneBuiltin();
      spec.id = 'h5-no-checklist';
      spec.criteria = { ...spec.criteria, enabled: false };
      return { spec, changes: [], exampleCaseIds: [] };
    },
  },
  {
    key: 'H6',
    id: 'h6-split-binary',
    file: 'h6-split-binary.json',
    apply: ['split_binary'],
    transform: 'split_binary',
    title: 'Duas perguntas binárias (binary-pair)',
    description:
      'Troca o choice ternário por duas noul ("alcança plenamente?" e "acerta o essencial?") e a forma binary-pair: ' +
      '(sim,sim)=resolve, (não,sim)=parcial, (não,não)=nao, (sim,não)=inconsistência escala; confiança = a menor das duas.',
    params: {},
    build: () => buildWith('H6', 'h6-split-binary', 'split_binary', {}),
  },
  {
    key: 'H7',
    id: 'h7-project-state',
    file: 'h7-project-state.json',
    apply: ['project_state'],
    transform: 'project_state',
    title: 'Estado enxuto (referência antes da resposta)',
    description:
      'Reduz o stateView a tarefa, rubrica, referencia e resposta_candidato (contexto fora) nessa ordem — referência antes ' +
      'da resposta. A instructions do veredito ainda cita `contexto`; o lint aponta path.missing (esperado na ablação).',
    params: { project_state: { keep: [...H7_KEEP] } },
    build: () => buildWith('H7', 'h7-project-state', 'project_state', { project_state: { keep: [...H7_KEEP] } }),
  },
  {
    key: 'H8',
    id: 'h8-add-examples',
    file: 'h8-add-examples.json',
    apply: ['add_examples'],
    transform: 'add_examples',
    title: 'Âncoras (1 exemplo curto por opção, ordem por seed)',
    description:
      'Reaproveita add_examples com 1 exemplo por opção (resolve/parcial/nao), só do split train do banco H8, ordem ' +
      'rotacionada por seed=1; calib/holdout, injeção (marcada ou em injection.jsonl) nunca são usados.',
    params: { add_examples: { perSlot: 1, seed: 1 } },
    build: () => buildWith('H8', 'h8-add-examples', 'add_examples', { add_examples: { perSlot: 1, seed: 1 } }, loadH8BankCases()),
  },
  {
    key: 'H9',
    id: 'h9-as-score',
    file: 'h9-as-score.json',
    apply: ['as_score'],
    transform: 'as_score',
    title: 'Score ordinal de 3 níveis (score-levels)',
    description:
      'Troca o choice por um score ordinal de 3 níveis (0 = nao, 1 = parcial, 2 = resolve) com âncoras derivadas do `what` ' +
      'de cada opção; nível do meio ⇒ parcial; confiança = confidence da API ou pTop.',
    params: {},
    build: () => buildWith('H9', 'h9-as-score', 'as_score', {}),
  },
];

export const HYPOTHESIS_BY_KEY: Readonly<Record<HypothesisKey, HypothesisRecipe>> = Object.fromEntries(
  HYPOTHESES.map((h) => [h.key, h]),
) as Record<HypothesisKey, HypothesisRecipe>;

export const HYPOTHESIS_BY_ID: Readonly<Record<string, HypothesisRecipe>> = Object.fromEntries(
  HYPOTHESES.map((h) => [h.id, h]),
);

/** Params prontos para o CLI (H8 aponta `bank` para o diretório do banco H8). */
export function cliParamsFor(recipe: HypothesisRecipe): Record<string, unknown> {
  if (recipe.key !== 'H8') return JSON.parse(JSON.stringify(recipe.params)) as Record<string, unknown>;
  return { add_examples: { perSlot: 1, seed: 1, bank: H8_BANK_DIR } };
}

/** Arquivo de parâmetros que o CLI deve receber para reproduzir a receita (H5 não tem). */
export function cliApplyFor(recipe: HypothesisRecipe): string[] {
  return [...recipe.apply];
}

export interface HypothesisManifestEntry {
  hypothesis: HypothesisKey;
  id: string;
  file: string;
  transform: JevTransformId | null;
  apply: JevTransformId[];
  title: string;
  description: string;
  hash: string;
  verdictForm: string;
}

export interface HypothesisManifest {
  format: 'judge-spec-hypotheses@1';
  base: string;
  note: string;
  hypotheses: HypothesisManifestEntry[];
}

/** Manifest calculado a partir das receitas (os testes comparam com o arquivo). */
export function buildManifest(): HypothesisManifest {
  return {
    format: 'judge-spec-hypotheses@1',
    base: BUILTIN_JUDGE_SPEC.id,
    note:
      'Fixtures de spec candidata do juiz (J4). Cada arquivo difere de builtin@1 em UMA mudança (H5 = checklist desligado). ' +
      'Gerado por test/fixtures/judge-specs/hypotheses.ts — não edite os JSONs à mão.',
    hypotheses: HYPOTHESES.map((h) => {
      const built = h.build();
      return {
        hypothesis: h.key,
        id: h.id,
        file: h.file,
        transform: h.transform,
        apply: [...h.apply],
        title: h.title,
        description: h.description,
        hash: hashJudgeSpec(built.spec),
        verdictForm: built.spec.verdict.form,
      };
    }),
  };
}
