// J3 — hash da definição do juiz (`hashJudgeSpec`).
//
// Cobre TUDO o que o modelo lê e o que decide a derivação: format, id,
// contractText, projeção do estado, perguntas do veredito (na ordem), checklist
// (texto-modelo, máximo e condições), duelo (pergunta + projeção).
//
// ⚠️ A ORDEM das opções de um `choice` faz parte da definição (H3: o modelo
// tende à primeira opção), e o `contentHash` do repo ordena chaves de objeto
// (JCS). Por isso as opções entram como LISTA `[chave, descrição]` — reordenar
// as opções MUDA o hash, como tem de mudar.

import { contentHash } from '../hash.js';
import type { JevQuestionSpec } from '../jev/types.js';
import type { JudgeSpec } from './types.js';

function questionFingerprint(q: JevQuestionSpec): unknown {
  if (q.type !== 'choice') return q;
  const { criteria, ...rest } = q;
  return { ...rest, criteriaOrdered: Object.entries(criteria ?? {}) };
}

/**
 * Representação canônica da spec: hash estável entre Node e SPA (mesma função
 * e mesmo JSON canônico). `id` entra: duas definições diferentes com o mesmo
 * conteúdo e ids diferentes são definições diferentes.
 */
export function judgeSpecFingerprint(spec: JudgeSpec): unknown {
  return {
    format: spec.format,
    id: spec.id,
    contractText: spec.contractText,
    stateView: spec.stateView,
    verdict: {
      form: spec.verdict.form,
      questions: spec.verdict.questions.map(questionFingerprint),
    },
    criteria: spec.criteria,
    duel: {
      question: questionFingerprint(spec.duel.question),
      stateView: spec.duel.stateView,
    },
  };
}

/** `sha256:<hex>` do JSON canônico da definição (`id` incluso). */
export function hashJudgeSpec(spec: JudgeSpec): string {
  return contentHash(judgeSpecFingerprint(spec));
}
