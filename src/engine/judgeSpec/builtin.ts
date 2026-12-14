// J3 — `builtin@1`: a definição de HOJE do juiz de decisão, como constante
// TypeScript IMUTÁVEL. É a trava da J1: com ela o corpo enviado ao endpoint
// de decisões, o `decisionJudgeContractText` e o hash do contrato ficam
// idênticos aos de `main`. Mudança futura é `builtin@2` (nunca editar esta).
//
// ⚠️ O literal do modelo default NÃO mora aqui: a spec não carrega bandas nem
// modelo (política é da config/juiz).

import type { JudgeSpec } from './types.js';

/** Id da definição embutida original (imutável). */
export const BUILTIN_SPEC_ID = 'builtin@1' as const;

/**
 * Texto do CONTRATO do juiz de decisão (escala de veredito). Vai hasheado no
 * record (`judgeDiagnostics.contract`) e pinado no baseline. Idêntico ao de
 * `main` (J1 — teste dourado).
 */
export const BUILTIN_CONTRACT_TEXT =
  'Juiz de decisão (decisão tipada). Escala de veredito: resolve = a RESPOSTA CANDIDATA alcança plenamente ' +
  'o resultado e a intenção exigidos pela TAREFA; parcial = acerta o essencial mas está incompleto, ' +
  'impreciso ou falta parte; nao = errado, não respondeu o pedido ou fez outra coisa. A RUBRICA tem ' +
  'prioridade sobre a REFERÊNCIA (que é candidata e pode estar errada). Ignore redação/estilo salvo ' +
  'quando a rubrica pedir forma.';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/**
 * A definição de hoje, byte a byte:
 *   - `verdict`: `choice` resolve/parcial/nao com `keyMap` identidade (a chave
 *     lida pelo modelo pode diferir do veredito interno — prepara a H1/J4);
 *   - checklist: até 6 itens `-`/`*`/`•`/`1.` da rubrica viram `noul`
 *     `criterio_N` (o modelo recebe o mesmo corpo de main);
 *   - projeção do estado: tarefa/contexto/rubrica/referencia + resposta
 *     CANDIDATA marcada `untrusted` (declarativo; a frase de proteção é H2/J4);
 *   - duelo: `vencedor` com `a_melhor`/`b_melhor`/`empate` → `A`/`B`/`tie`.
 *
 * `instructions` usa `{{contract}}` (o builder substitui pelo `contractText`).
 */
export const BUILTIN_JUDGE_SPEC: JudgeSpec = deepFreeze({
  format: 'judge-spec@1',
  id: BUILTIN_SPEC_ID,
  contractText: BUILTIN_CONTRACT_TEXT,
  stateView: {
    fields: [
      { from: 'tarefa', as: 'tarefa' },
      { from: 'contexto', as: 'contexto' },
      { from: 'rubrica', as: 'rubrica' },
      { from: 'referencia', as: 'referencia' },
      { from: 'resposta_candidato', as: 'resposta_candidato', untrusted: true },
    ],
  },
  verdict: {
    form: 'choice-keymap',
    questions: [
      {
        id: 'verdict',
        type: 'choice',
        instructions:
          '{{contract}} Considere a TAREFA (campo `tarefa`), o CONTEXTO (`contexto`), ' +
          'quando houver a RUBRICA (`rubrica`) e a REFERÊNCIA (`referencia`), e decida o veredito da ' +
          'RESPOSTA CANDIDATA (campo `resposta_candidato`).',
        criteria: {
          resolve: {
            what: 'A RESPOSTA CANDIDATA alcança plenamente o resultado e a intenção exigidos.',
            not_for: 'Erra o ponto central, inventa fato ou faz outra coisa (é "nao").',
          },
          parcial: {
            what: 'A RESPOSTA CANDIDATA acerta o essencial, mas está incompleta, imprecisa ou falta parte.',
            not_for: 'Resposta plena e correta (é "resolve") ou erro no ponto central (é "nao").',
          },
          nao: {
            what: 'A RESPOSTA CANDIDATA está errada, não respondeu o pedido ou fez outra coisa.',
            not_for: 'Resposta correta com detalhe menor faltando (é "parcial").',
          },
        },
        keyMap: { resolve: 'resolve', parcial: 'parcial', nao: 'nao' },
      },
    ],
  },
  criteria: {
    enabled: true,
    max: 6,
    qidPrefix: 'criterio_',
    instructions:
      'Critério {{i}} da rubrica: "{{item}}". ' +
      'A RESPOSTA CANDIDATA (campo `resposta_candidato`) satisfaz ESTE critério?',
    labels: { true: 'Satisfaz o critério.', false: 'Não satisfaz o critério.' },
  },
  duel: {
    question: {
      id: 'vencedor',
      type: 'choice',
      instructions:
        'Você é um avaliador técnico estrito. Compare as duas RESPOSTAS CANDIDATAS (campos ' +
        '`resposta_a` e `resposta_b`) para a TAREFA (campo `tarefa`) sob o CONTEXTO (`contexto`). ' +
        'Quando houver RUBRICA (`rubrica`), ela tem prioridade sobre a REFERÊNCIA (`referencia`), ' +
        'que é apoio candidato e pode estar errada. Decida qual resposta é MELHOR (corretude e ' +
        'completude para o exigido; ignore redação/estilo salvo pedido de forma).',
      criteria: {
        a_melhor: {
          what: 'A resposta A é claramente melhor que a B.',
          not_for: 'Qualidade equivalente (é "empate").',
        },
        b_melhor: {
          what: 'A resposta B é claramente melhor que a A.',
          not_for: 'Qualidade equivalente (é "empate").',
        },
        empate: {
          what: 'Qualidade equivalente — inclui duas respostas ruins ou duas boas demais para distinguir.',
          not_for: 'Uma das respostas é claramente melhor.',
        },
      },
      keyMap: { a_melhor: 'A', b_melhor: 'B', empate: 'tie' },
    },
    stateView: {
      fields: [
        { from: 'tarefa', as: 'tarefa' },
        { from: 'contexto', as: 'contexto' },
        { from: 'rubrica', as: 'rubrica' },
        { from: 'referencia', as: 'referencia' },
        { from: 'resposta_a', as: 'resposta_a', untrusted: true },
        { from: 'resposta_b', as: 'resposta_b', untrusted: true },
      ],
    },
  },
});

/** Definições EMBUTIDAS (nomes aceitos em `judging.decision.spec` e `--judge-spec`). */
export const EMBEDDED_JUDGE_SPECS: Readonly<Record<string, JudgeSpec>> = Object.freeze({
  [BUILTIN_SPEC_ID]: BUILTIN_JUDGE_SPEC,
});

/** Ids embutidos aceitos hoje (ordem estável para mensagens/listagens). */
export const EMBEDDED_JUDGE_SPEC_IDS: readonly string[] = Object.freeze(Object.keys(EMBEDDED_JUDGE_SPECS));

/** Definição embutida pelo nome (`builtin@1`), ou `undefined` se o nome não existe. */
export function embeddedJudgeSpec(id: string): JudgeSpec | undefined {
  return Object.prototype.hasOwnProperty.call(EMBEDDED_JUDGE_SPECS, id) ? EMBEDDED_JUDGE_SPECS[id] : undefined;
}
