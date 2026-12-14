// J1 — CONTRATO DO JUIZ EXPLÍCITO: teste DOURADO do corpo da requisição.
//
// A trava da J3 (definição versionada): com a definição embutida, o corpo
// enviado ao endpoint de decisões NÃO MUDA. A fixture
// `test/fixtures/judge-body-golden.json` guarda o JSON EXATO (chaves, ordem,
// texto, modelo e estado projetado) dos três casos:
//   1. rubrica em checklist → `verdict` (choice) + `criterio_1..N` (noul);
//   2. sem rubrica → só `verdict`;
//   3. ordem de duelo → `vencedor` (choice) sobre `resposta_a`/`resposta_b`.
//
// Também trava `decisionJudgeContractText` e o hash do contrato (escala +
// modelo + bandas): mudar qualquer um quebra a comparação de sessões e o pin.
// Nada de rede: transporte falso (`fakeOpenRouter`).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGateway, getGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import {
  DECISION_JUDGE_BANDS_DEFAULT,
  DECISION_JUDGE_MODEL_DEFAULT,
  buildDecisionJudgeSpec,
  decisionJudgeContractText,
  judgeDuelOrderDecision,
  judgeStageReferenceDecision,
} from '../src/decisionJudge.js';
import { contentHash, sha256Hex } from '../src/engine/hash.js';
import { judgeContractHash } from '../src/engine/judgeCalibration.js';
import { fakeOpenRouter, noSleep } from './fakeOpenRouter.js';
import { answerFor } from './fakeDecisions.js';
import type { CompetitorResponse, Contestant, StageSpec } from '../src/types.js';

const KEY = 'sk-or-v1-fake-key-para-teste-j1-contrato-00';
const GATEWAY_INICIAL = getGateway();
const BANDS = { auto: DECISION_JUDGE_BANDS_DEFAULT.auto, hitl: DECISION_JUDGE_BANDS_DEFAULT.hitl };
const DJ = { decisionModelId: DECISION_JUDGE_MODEL_DEFAULT, autoBand: BANDS.auto, hitlBand: BANDS.hitl };

interface GoldenFixture {
  format: string;
  cases: {
    rubrica_com_checklist: Record<string, unknown>;
    sem_rubrica: Record<string, unknown>;
    ordem_de_duelo: Record<string, unknown>;
  };
}

const GOLDEN = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/judge-body-golden.json', import.meta.url)), 'utf8'),
) as GoldenFixture;

const STAGE_COM_RUBRICA: StageSpec = {
  question: 'Classifique o ticket e diga o time dono do caso.',
  productContext: 'Suporte de um e-commerce (pagamentos, frontend, outros).',
  maxTokens: 300,
  rubric:
    '- O ticket vai para o time que realmente é dono do caso.\n- Nenhum prazo ou valor é inventado.\nProsa que não vira critério.',
  reference: 'pagamentos — cobrança duplicada.',
};
const STAGE_SEM_RUBRICA: StageSpec = {
  question: 'Qual é o prazo para trocar um produto?',
  productContext: 'Trocas em até 30 dias, com nota fiscal.',
  maxTokens: 200,
  reference: 'Trinta dias, com nota fiscal.',
};

const resp = (id: string, text: string): CompetitorResponse => ({ contestantId: id, text, status: 'ok' });
const contestant = (id: string): Contestant => ({ id, label: id, modelId: 'fake/a' });

function useFake(decisions: Parameters<typeof fakeOpenRouter>[0]['decisions']): ReturnType<typeof fakeOpenRouter> {
  const fake = fakeOpenRouter({ decisions });
  setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }) as unknown as OpenRouterGateway);
  return fake;
}

/** Resposta determinística "tudo auto" para as perguntas conhecidas. */
function autoAnswers(req: { questions?: Record<string, unknown> }): { answers: Record<string, unknown> } {
  const answers: Record<string, unknown> = {};
  for (const [qid, raw] of Object.entries(req.questions ?? {})) {
    const q = raw as { type?: unknown; criteria?: unknown };
    if (qid === 'vencedor') answers[qid] = answerFor(q, 'a_melhor', 0.9, 0.95);
    else if (q.type === 'choice') answers[qid] = answerFor(q, 'resolve', 0.9, 0.95);
    else answers[qid] = answerFor(q, true, 0.9, 0.95);
  }
  return { answers };
}

const assertBody = (actual: Record<string, unknown> | null, expected: Record<string, unknown>, caso: string): void => {
  expect(actual, `${caso}: nenhum corpo de decisão enviado`).not.toBeNull();
  // Igualdade profunda para diff legível + serialização exata (ordem das chaves
  // e das perguntas também é contrato: o modelo lê o JSON como enviado).
  expect(actual).toEqual(expected);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
};

afterEach(() => {
  setDefaultGateway(GATEWAY_INICIAL);
  vi.restoreAllMocks();
});

describe('J1 — corpo dourado do juiz de decisão (idêntico ao de main nos 3 casos)', () => {
  it('caso 1: rubrica com checklist → verdict choice + criterio_N noul, estado com rubrica/referencia/resposta', async () => {
    const fake = useFake((req) => autoAnswers(req));
    await judgeStageReferenceDecision({
      stage: STAGE_COM_RUBRICA,
      responses: [resp('candidato-a', 'O time de pagamentos deve cuidar da cobrança duplicada.')],
      contestants: [contestant('candidato-a')],
      judgeModelIds: [],
      apiKey: KEY,
      decisionJudge: DJ,
    });
    const reqs = fake.decisionRequests();
    expect(reqs).toHaveLength(1);
    assertBody(reqs[0].body, GOLDEN.cases.rubrica_com_checklist, 'rubrica com checklist');
    expect(Object.keys((reqs[0].questions ?? {}) as object)).toEqual(['verdict', 'criterio_1', 'criterio_2']);
  });

  it('caso 2: sem rubrica → só verdict; estado sem rubrica e perguntas sem criterio_N', async () => {
    const fake = useFake((req) => autoAnswers(req));
    await judgeStageReferenceDecision({
      stage: STAGE_SEM_RUBRICA,
      responses: [resp('candidato-b', 'O prazo é de trinta dias, mediante nota fiscal.')],
      contestants: [contestant('candidato-b')],
      judgeModelIds: [],
      apiKey: KEY,
      decisionJudge: DJ,
    });
    const reqs = fake.decisionRequests();
    expect(reqs).toHaveLength(1);
    assertBody(reqs[0].body, GOLDEN.cases.sem_rubrica, 'sem rubrica');
    expect(Object.keys((reqs[0].questions ?? {}) as object)).toEqual(['verdict']);
  });

  it('caso 3: ordem de duelo → pergunta vencedor choice sobre resposta_a/resposta_b', async () => {
    const fake = useFake((req) => autoAnswers(req));
    const r = await judgeDuelOrderDecision({
      apiKey: KEY,
      stage: STAGE_COM_RUBRICA,
      reference: STAGE_COM_RUBRICA.reference ?? '',
      textA: 'Pagamentos — cobrança duplicada no cartão.',
      textB: 'Frontend — botão não muda de cor.',
      decisionJudge: DJ,
      fallback: async () => ({
        ok: false,
        calls: 0,
        error: { kind: 'judge_failed', message: 'fallback não deveria rodar' },
      }),
    });
    expect(r.ok).toBe(true);
    const reqs = fake.decisionRequests();
    expect(reqs).toHaveLength(1);
    assertBody(reqs[0].body, GOLDEN.cases.ordem_de_duelo, 'ordem de duelo');
    expect(Object.keys((reqs[0].questions ?? {}) as object)).toEqual(['vencedor']);
  });

  it('cenário com `expected` continua SEM chamada ao juiz (ground-truth antes de qualquer juiz)', async () => {
    const fake = useFake((req) => autoAnswers(req));
    const r = await judgeStageReferenceDecision({
      stage: { ...STAGE_SEM_RUBRICA, expected: 'trinta dias', labelSet: ['trinta dias', 'sete dias'] },
      responses: [resp('candidato-c', 'O prazo é de trinta dias, com nota fiscal.')],
      contestants: [contestant('candidato-c')],
      judgeModelIds: ['fake/judge'],
      apiKey: KEY,
      decisionJudge: DJ,
    });
    expect(r.judgeModelId).toBe('ground-truth');
    expect(r.verdictSourceByContestant['candidato-c']).toBe('ground-truth');
    expect(fake.decisionRequests()).toHaveLength(0);
    expect(fake.chatRequests()).toHaveLength(0);
  });
});

describe('J1 — texto e hash do contrato NÃO mudam', () => {
  // Valor de `main` (2026-12-14): a escala tipada + modelo default + bandas +
  // decomposição da rubrica. Trocar qualquer parte muda o hash do contrato.
  const CONTRACT_TEXT_GOLDEN =
    'Juiz de decisão (decisão tipada). Escala de veredito: resolve = a RESPOSTA CANDIDATA alcança plenamente o resultado e a intenção exigidos pela TAREFA; parcial = acerta o essencial mas está incompleto, impreciso ou falta parte; nao = errado, não respondeu o pedido ou fez outra coisa. A RUBRICA tem prioridade sobre a REFERÊNCIA (que é candidata e pode estar errada). Ignore redação/estilo salvo quando a rubrica pedir forma.\n' +
    'Modelo de decisão: liquid/d1.3-ultra · bandas auto 0.9 / hitl 0.5 · rubrica decomposta: sim.';
  const CONTRACT_SHA256_GOLDEN = '8c4a7fab7fb0360c085b23724cf556f0d0d2cf6851d7213982b0d580dd52a832';
  const CONTRACT_CONTENT_HASH_GOLDEN = 'sha256:8664d4ec5410e614660e70ae11c1a16a66b70447f9b1fccde16e79e5aee60415';
  const CONTRACT_FNV_HASH_GOLDEN = '2155afc4c479dda8164b41fad5c7f154';

  it('decisionJudgeContractText(undefined) é byte a byte o de main', () => {
    expect(decisionJudgeContractText(undefined)).toBe(CONTRACT_TEXT_GOLDEN);
    expect(decisionJudgeContractText(DJ)).toBe(CONTRACT_TEXT_GOLDEN);
  });

  it('o hash do contrato (sha256 e contentHash) é o de main', () => {
    const texto = decisionJudgeContractText(undefined);
    expect(sha256Hex(texto)).toBe(CONTRACT_SHA256_GOLDEN);
    expect(contentHash(texto)).toBe(CONTRACT_CONTENT_HASH_GOLDEN);
    // O hash FNV que vai no pin/record (`judgeDiagnostics.contract.hash`).
    expect(judgeContractHash(['acme/judge'], texto)).toBe(CONTRACT_FNV_HASH_GOLDEN);
  });

  it('não alterou o texto fixo do contrato nem o default do modelo/bandas', () => {
    expect(DECISION_JUDGE_MODEL_DEFAULT).toBe('liquid/d1.3-ultra');
    expect(DECISION_JUDGE_BANDS_DEFAULT).toEqual({ auto: 0.9, hitl: 0.5 });
    const { spec } = buildDecisionJudgeSpec({ stage: STAGE_COM_RUBRICA, candidate: 'x', decisionJudge: DJ });
    expect(spec.policy?.questions.verdict).toEqual({ auto: 0.9, hitl: 0.5, signal: 'confidence' });
  });
});
