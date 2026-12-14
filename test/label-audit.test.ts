// D5 — auditoria de rótulos suspeitos (ROADMAP §7 D5).
//
// Unidade pura (`src/engine/labelAudit.ts`):
//   (a) 2+ MODELOS distintos com a mesma resposta extraída ≠ rótulo = `forte`;
//   (b) todos erram e ≥80% concordam = `fraco` quando é UM só modelo;
//   hedge ("B ou C") não conta voto; extração robusta (JSON/fence/prosa/md);
//   sem `expected` não há relatório; nada muda no record (só leitura).
// O cenário sintético é o critério de aceite: 5% de rótulos trocados, 3
// modelos com 85% de acerto → recupera ≥70% dos trocados com precisão ≥60%.

import { describe, expect, it } from 'vitest';
import {
  auditLabelSuspects,
  extractAuditAnswer,
  formatLabelSuspectLine,
  type LabelAuditRunInput,
  type LabelAuditSpecInput,
} from '../src/engine/labelAudit.js';
import type { ExpectedSpec } from '../src/engine/groundTruth.js';

const MODELOS = ['modelo/a', 'modelo/b', 'modelo/c'] as const;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

interface RespostaFixture {
  modelId: string;
  contestantId?: string;
  text: string;
  status?: 'ok' | 'error' | 'blocked' | 'refused';
}

interface CenarioFixture {
  id: string;
  question?: string;
  productContext?: string;
  expected?: ExpectedSpec;
  labelSet?: readonly string[];
  respostas: RespostaFixture[];
  contestants?: { id: string; modelId: string }[];
}

/** Monta uma run (input estrutural) com os cenários dados. */
function runDe(cenarios: CenarioFixture[]): LabelAuditRunInput {
  return {
    contestants: cenarios.flatMap(
      (c) =>
        c.contestants ??
        c.respostas.map((r) => ({
          id: r.contestantId ?? r.modelId,
          modelId: r.modelId,
        })),
    ),
    stages: cenarios.map((c, index) => ({
      index,
      spec: {
        id: c.id,
        question: c.question ?? `Pergunta ${c.id}?`,
        productContext: c.productContext ?? 'Contexto de teste.',
        ...(c.expected !== undefined ? { expected: c.expected } : {}),
        ...(c.labelSet !== undefined ? { labelSet: [...c.labelSet] } : {}),
      } satisfies LabelAuditSpecInput,
      responses: c.respostas.map((r) => ({
        contestantId: r.contestantId ?? r.modelId,
        modelId: r.modelId,
        text: r.text,
        ...(r.status !== undefined ? { status: r.status } : {}),
      })),
    })),
  };
}

const LABEL_SET_3 = ['A', 'B', 'C'];

// ----------------------------------------------------------------------------
// Cenários 1–4 da task
// ----------------------------------------------------------------------------

describe('cenário 1 — rótulo B; 3 modelos respondem C', () => {
  it('aponta suspeito FORTE, consenso C e apoio 3 de 3', () => {
    const run = runDe([
      {
        id: 'cen-1',
        expected: 'B',
        labelSet: LABEL_SET_3,
        respostas: MODELOS.map((m) => ({ modelId: m, text: 'C' })),
      },
    ]);
    const r = auditLabelSuspects(run);
    expect(r).toMatchObject({
      scenarios: 1,
      audited: 1,
      votes: 3,
      hedged: 0,
      ignored: 0,
      suspects: [
        {
          id: 'cen-1',
          label: 'B',
          consensus: 'C',
          support: { agree: 3, total: 3 },
          level: 'forte',
          models: [...MODELOS],
        },
      ],
    });
    // Formato de texto do bloco: nível, rótulo, consenso, apoio e modelos.
    expect(formatLabelSuspectLine(r!.suspects[0]!)).toBe(
      '[forte] cen-1 — rótulo "B" → consenso "C" (apoio 3 de 3; 3 modelos: modelo/a, modelo/b, modelo/c)',
    );
  });

  it('formatos diferentes da mesma resposta (JSON, prefixo, markdown, ponto) agrupam em C', () => {
    const run = runDe([
      {
        id: 'cen-fmt',
        expected: 'B',
        labelSet: LABEL_SET_3,
        respostas: [
          { modelId: 'modelo/a', text: 'C' },
          { modelId: 'modelo/b', text: 'Resposta: C' },
          { modelId: 'modelo/c', text: '```json\n{"label": "C"}\n```' },
        ],
      },
    ]);
    const r = auditLabelSuspects(run)!;
    expect(r.suspects).toHaveLength(1);
    expect(r.suspects[0]).toMatchObject({
      consensus: 'C',
      support: { agree: 3, total: 3 },
      level: 'forte',
    });
  });

  it('regra (a) literal: 2 modelos distintos concordam no erro mesmo com 1 acerto → forte, apoio 2 de 3', () => {
    const run = runDe([
      {
        id: 'cen-a',
        expected: 'B',
        labelSet: LABEL_SET_3,
        respostas: [
          { modelId: 'modelo/a', text: 'C' },
          { modelId: 'modelo/b', text: 'C' },
          { modelId: 'modelo/c', text: 'B' },
        ],
      },
    ]);
    const r = auditLabelSuspects(run)!;
    expect(r.suspects[0]).toMatchObject({
      consensus: 'C',
      support: { agree: 2, total: 3 },
      level: 'forte',
      models: ['modelo/a', 'modelo/b'],
    });
  });
});

describe('cenário 2 — 6 variantes do mesmo modelo respondem C', () => {
  const contestantIds = ['original', 'v0', 'v1', 'v2', 'v3', 'v4'];

  it('aponta suspeito FRACO (um só modelo), apoio 6 de 6', () => {
    const run = runDe([
      {
        id: 'cen-2',
        expected: 'B',
        labelSet: LABEL_SET_3,
        contestants: contestantIds.map((id) => ({ id, modelId: 'modelo/unico' })),
        respostas: contestantIds.map((id) => ({
          modelId: 'modelo/unico',
          contestantId: id,
          text: 'C',
        })),
      },
    ]);
    const r = auditLabelSuspects(run)!;
    expect(r.suspects).toHaveLength(1);
    expect(r.suspects[0]).toMatchObject({
      id: 'cen-2',
      level: 'fraco',
      consensus: 'C',
      support: { agree: 6, total: 6 },
      models: ['modelo/unico'],
    });
    expect(r.suspects[0]!.level).not.toBe('forte');
  });

  it('com um só modelo, NADA sai como forte — mesmo com 2+ modelos distintos de contestantId', () => {
    // Dois contestantIds, um único modelId: continua sendo um modelo só.
    const run = runDe([
      {
        id: 'cen-2b',
        expected: 'B',
        labelSet: LABEL_SET_3,
        contestants: [
          { id: 'variante-1', modelId: 'modelo/unico' },
          { id: 'variante-2', modelId: 'modelo/unico' },
        ],
        respostas: [
          { modelId: 'modelo/unico', contestantId: 'variante-1', text: 'C' },
          { modelId: 'modelo/unico', contestantId: 'variante-2', text: 'C' },
        ],
      },
    ]);
    const r = auditLabelSuspects(run)!;
    expect(r.suspects).toHaveLength(1);
    expect(r.suspects[0]!.level).toBe('fraco');
    // Um único voto não é concordância: não vira suspeito.
    const unico = auditLabelSuspects(
      runDe([
        {
          id: 'cen-2c',
          expected: 'B',
          labelSet: LABEL_SET_3,
          respostas: [{ modelId: 'modelo/unico', text: 'C' }],
        },
      ]),
    )!;
    expect(unico.suspects).toEqual([]);
  });

  it('2+ MODELOS distintos entre variantes já vira FORTE (não fraco)', () => {
    const run = runDe([
      {
        id: 'cen-2d',
        expected: 'B',
        labelSet: LABEL_SET_3,
        contestants: [
          { id: 'a-1', modelId: 'modelo/a' },
          { id: 'a-2', modelId: 'modelo/a' },
          { id: 'a-3', modelId: 'modelo/a' },
          { id: 'b-1', modelId: 'modelo/b' },
          { id: 'b-2', modelId: 'modelo/b' },
        ],
        respostas: [
          { modelId: 'modelo/a', contestantId: 'a-1', text: 'C' },
          { modelId: 'modelo/a', contestantId: 'a-2', text: 'C' },
          { modelId: 'modelo/a', contestantId: 'a-3', text: 'C' },
          { modelId: 'modelo/b', contestantId: 'b-1', text: 'C' },
          { modelId: 'modelo/b', contestantId: 'b-2', text: 'C' },
        ],
      },
    ]);
    const r = auditLabelSuspects(run)!;
    expect(r.suspects[0]).toMatchObject({
      level: 'forte',
      support: { agree: 5, total: 5 },
      models: ['modelo/a', 'modelo/b'],
    });
  });
});

describe('cenário 3 — respostas erradas e diferentes entre si', () => {
  it('não é suspeito (nenhum consenso)', () => {
    const run = runDe([
      {
        id: 'cen-3',
        expected: 'B',
        labelSet: LABEL_SET_3,
        respostas: [
          { modelId: 'modelo/a', text: 'D' },
          { modelId: 'modelo/b', text: 'E' },
          { modelId: 'modelo/c', text: 'F' },
        ],
      },
    ]);
    const r = auditLabelSuspects(run)!;
    expect(r).toMatchObject({ scenarios: 1, audited: 1, votes: 3, suspects: [] });
  });

  it('prosa errada e diferente (sem rótulo extraível) também não é suspeito', () => {
    const run = runDe([
      {
        id: 'cen-3b',
        expected: 'B',
        labelSet: LABEL_SET_3,
        respostas: [
          { modelId: 'modelo/a', text: 'Não posso afirmar isso com segurança.' },
          { modelId: 'modelo/b', text: 'Depende do contexto da compra.' },
          { modelId: 'modelo/c', text: 'Acho que isso varia de caso para caso.' },
        ],
      },
    ]);
    const r = auditLabelSuspects(run)!;
    expect(r.suspects).toEqual([]);
    expect(r.votes).toBe(0);
    expect(r.hedged).toBe(3);
  });

  it('regra (b) exige 80%: 5 de 6 concorda (83%) → fraco; 4 de 6 (67%) → não é suspeito', () => {
    const contestantIds = ['original', 'v0', 'v1', 'v2', 'v3', 'v4'];
    const base = (respostas: string[]) => ({
      id: 'cen-3c',
      expected: 'B',
      labelSet: ['A', 'B', 'C', 'D'],
      contestants: contestantIds.map((id) => ({ id, modelId: 'modelo/unico' })),
      respostas: respostas.map((text, i) => ({
        modelId: 'modelo/unico',
        contestantId: contestantIds[i]!,
        text,
      })),
    });
    const cinco = auditLabelSuspects(runDe([base(['C', 'C', 'C', 'C', 'C', 'D'])]))!;
    expect(cinco.suspects[0]).toMatchObject({
      level: 'fraco',
      consensus: 'C',
      support: { agree: 5, total: 6 },
    });
    const quatro = auditLabelSuspects(runDe([base(['C', 'C', 'C', 'C', 'D', 'D'])]))!;
    expect(quatro.suspects).toEqual([]);
  });
});

describe('cenário 4 — hedge ("B ou C") não conta como voto', () => {
  it('extração: hedge/ambiguidade vira null; rótulo puro vira voto', () => {
    for (const hedge of [
      'B ou C',
      'B/C',
      'B | C',
      'B vs C',
      'talvez C',
      'entre B e C',
      'C?',
      'Acho que C',
      'B, não é C',
    ]) {
      expect(extractAuditAnswer(hedge, 'B', ['B', 'C']), hedge).toBeNull();
    }
    expect(extractAuditAnswer('C', 'B', ['B', 'C'])).toEqual({ answer: 'C', key: 'c' });
    expect(extractAuditAnswer('B', 'B', ['B', 'C'])).toEqual({ answer: 'B', key: 'b' });
  });

  it('só respostas com hedge não geram voto nem suspeita', () => {
    const run = runDe([
      {
        id: 'cen-4',
        expected: 'B',
        labelSet: ['A', 'B', 'C'],
        respostas: [
          { modelId: 'modelo/a', text: 'B ou C' },
          { modelId: 'modelo/b', text: 'B ou C' },
          { modelId: 'modelo/c', text: 'Talvez B ou C' },
        ],
      },
    ]);
    const r = auditLabelSuspects(run)!;
    expect(r).toMatchObject({ scenarios: 1, audited: 0, votes: 0, hedged: 3, suspects: [] });
  });

  it('hedge fica FORA do denominador do apoio: 2 votos C + 1 hedge → apoio 2 de 2', () => {
    const run = runDe([
      {
        id: 'cen-4b',
        expected: 'B',
        labelSet: ['A', 'B', 'C'],
        respostas: [
          { modelId: 'modelo/a', text: 'C' },
          { modelId: 'modelo/b', text: 'C' },
          { modelId: 'modelo/c', text: 'B ou C' },
        ],
      },
    ]);
    const r = auditLabelSuspects(run)!;
    expect(r).toMatchObject({ votes: 2, hedged: 1 });
    expect(r.suspects[0]).toMatchObject({
      level: 'forte',
      consensus: 'C',
      support: { agree: 2, total: 2 },
    });
  });

  it('erro de infraestrutura/bloqueio e vazio são ignorados (não votam nem entram no apoio)', () => {
    const run = runDe([
      {
        id: 'cen-4c',
        expected: 'B',
        labelSet: ['A', 'B', 'C'],
        respostas: [
          { modelId: 'modelo/a', text: 'C' },
          { modelId: 'modelo/b', text: 'C' },
          { modelId: 'modelo/c', text: 'C', status: 'error' },
          { modelId: 'modelo/d', text: 'C', status: 'blocked' },
          { modelId: 'modelo/e', text: '   ' },
        ],
      },
    ]);
    const r = auditLabelSuspects(run)!;
    expect(r).toMatchObject({ votes: 2, ignored: 3 });
    expect(r.suspects[0]).toMatchObject({ support: { agree: 2, total: 2 }, level: 'forte' });
  });
});

// ----------------------------------------------------------------------------
// Extração robusta
// ----------------------------------------------------------------------------

describe('extração robusta de resposta', () => {
  const args: [ExpectedSpec, string[] | undefined] = ['B', ['A', 'B', 'C']];

  it('aceita JSON inteiro, em fence, embutido, prefixo, markdown e prosa com um rótulo', () => {
    const casos: [string, string][] = [
      ['C', 'C'],
      ['C.', 'C'],
      ['Resposta: C', 'C'],
      ['Classificação: C', 'C'],
      ['**C**', 'C'],
      ['```json\n{"label": "C"}\n```', 'C'],
      ['{"resultado": {"classificacao": "C"}}', 'C'],
      ['A resposta correta é: {"label": "C"}', 'C'],
      ['## Resultado\n\nC', 'C'],
      ['A resposta é C.', 'C'],
      ['C. Explicação breve do porquê.', 'C'],
      ['{"label":"C","explicacao":"porque sim"}', 'C'],
    ];
    for (const [texto, esperado] of casos) {
      expect(extractAuditAnswer(texto, ...args), texto).toEqual({ answer: esperado, key: esperado.toLowerCase() });
    }
  });

  it('JSON ambíguo/lista não vota (não cai para a prosa)', () => {
    for (const texto of [
      '{"label":"B","resposta":"C"}',
      '{"label":["B","C"]}',
      '{"label":"B ou C"}',
      '{"label":"C","explicacao":"não é C"}',
    ]) {
      expect(extractAuditAnswer(texto, ...args), texto).toBeNull();
    }
  });

  it('negação, pergunta, recusa e prosa longa sem rótulo não votam', () => {
    for (const texto of [
      'Não é C.',
      'C?',
      'Não posso ajudar com isso.',
      'A resposta depende de uma análise mais longa do contexto e não cabe aqui.',
      '',
      '   \n  ',
    ]) {
      expect(extractAuditAnswer(texto, ...args), texto).toBeNull();
    }
  });

  it('resposta curta fora do labelSet ainda vira voto (para agrupar erros iguais)', () => {
    expect(extractAuditAnswer('D', ...args)).toEqual({ answer: 'D', key: 'd' });
    expect(extractAuditAnswer('Urgente', 'Normal', ['Normal', 'Urgente'])).toEqual({
      answer: 'Urgente',
      key: 'urgente',
    });
  });

  it('expected campo→valor: campo único aceita JSON e prosa; múltiplos campos exigem JSON completo', () => {
    expect(extractAuditAnswer('{"sentimento":"positivo"}', { sentimento: 'negativo' })).toEqual({
      answer: 'positivo',
      key: 'positivo',
    });
    expect(extractAuditAnswer('A resposta é positivo.', { sentimento: 'negativo' }, ['negativo', 'positivo'])).toEqual({
      answer: 'positivo',
      key: 'positivo',
    });
    expect(
      extractAuditAnswer('{"prazo": 30, "moeda": "dias"}', { prazo: 30, moeda: 'dias' }),
    ).toEqual({ answer: '{"moeda":"dias","prazo":30}', key: '{"moeda":"dias","prazo":30}' });
    expect(extractAuditAnswer('{"prazo": 30}', { prazo: 30, moeda: 'dias' })).toBeNull();
  });

  it('respostas com o rótulo esperado em prosa (verificador parcial) não viram suspeita', () => {
    const run = runDe([
      {
        id: 'cen-prosa',
        expected: 'B',
        labelSet: LABEL_SET_3,
        respostas: MODELOS.map((m) => ({ modelId: m, text: 'A resposta correta é B.' })),
      },
    ]);
    const r = auditLabelSuspects(run)!;
    expect(r.suspects).toEqual([]);
  });
});

// ----------------------------------------------------------------------------
// Estrutura, agregação e read-only
// ----------------------------------------------------------------------------

describe('estrutura e agregação', () => {
  it('sem `expected` em nenhum cenário → relatório null (o bloco não aparece)', () => {
    const semExpected = runDe([
      { id: 's1', respostas: MODELOS.map((m) => ({ modelId: m, text: 'C' })) },
      { id: 's2', expected: undefined, respostas: [{ modelId: 'modelo/a', text: 'C' }] },
    ]);
    expect(auditLabelSuspects(semExpected)).toBeNull();
    expect(auditLabelSuspects(runDe([]))).toBeNull();
    expect(auditLabelSuspects({ stages: [], contestants: [] })).toBeNull();
  });

  it('com `expected` e sem respostas ainda devolve relatório (0 auditados, 0 suspeitos)', () => {
    const r = auditLabelSuspects(
      runDe([{ id: 'cen-vazio', expected: 'B', labelSet: LABEL_SET_3, respostas: [] }]),
    )!;
    expect(r).toMatchObject({
      scenarios: 1,
      audited: 0,
      votes: 0,
      hedged: 0,
      ignored: 0,
      suspects: [],
    });
  });

  it('agrega o MESMO cenário entre runs (sessão = runs[]): 1 modelo por run → 2 modelos = forte', () => {
    const run1 = runDe([
      { id: 'cen-sessao', expected: 'B', labelSet: LABEL_SET_3, respostas: [{ modelId: 'modelo/a', text: 'C' }] },
    ]);
    const run2 = runDe([
      { id: 'cen-sessao', expected: 'B', labelSet: LABEL_SET_3, respostas: [{ modelId: 'modelo/b', text: 'C' }] },
    ]);
    const r = auditLabelSuspects([run1, run2])!;
    expect(r).toMatchObject({ scenarios: 1, audited: 1, votes: 2 });
    expect(r.suspects[0]).toMatchObject({
      id: 'cen-sessao',
      level: 'forte',
      support: { agree: 2, total: 2 },
      models: ['modelo/a', 'modelo/b'],
    });
  });

  it('cenário sem `id` usa identidade de conteúdo (hash de pergunta+contexto)', () => {
    const semId: LabelAuditRunInput = {
      contestants: MODELOS.map((m) => ({ id: m, modelId: m })),
      stages: [
        {
          index: 0,
          spec: { question: 'Posso trocar?', productContext: 'Loja', expected: 'B', labelSet: LABEL_SET_3 },
          responses: MODELOS.map((m) => ({ contestantId: m, modelId: m, text: 'C', status: 'ok' })),
        },
      ],
    };
    const r = auditLabelSuspects(semId)!;
    expect(r.suspects).toHaveLength(1);
    expect(r.suspects[0]!.id).toMatch(/^q-[0-9a-f]{12}$/);
    expect(r.suspects[0]!.question).toBe('Posso trocar?');
  });

  it('expected com alternativas (array): resposta em qualquer alternativa é acerto; outra é suspeita', () => {
    const acerto = auditLabelSuspects(
      runDe([
        {
          id: 'cen-array-ok',
          expected: ['B', 'C'],
          labelSet: ['A', 'B', 'C'],
          respostas: MODELOS.map((m) => ({ modelId: m, text: 'C' })),
        },
      ]),
    )!;
    expect(acerto.suspects).toEqual([]);
    expect(acerto.votes).toBe(3);
    const erro = auditLabelSuspects(
      runDe([
        {
          id: 'cen-array-erro',
          expected: ['B', 'C'],
          labelSet: ['A', 'B', 'C'],
          respostas: MODELOS.map((m) => ({ modelId: m, text: 'A' })),
        },
      ]),
    )!;
    expect(erro.suspects[0]).toMatchObject({
      label: 'B | C',
      consensus: 'A',
      level: 'forte',
      support: { agree: 3, total: 3 },
    });
  });

  it('expected objeto campo→valor: consenso errado também vira suspeita', () => {
    const r = auditLabelSuspects(
      runDe([
        {
          id: 'cen-objeto',
          expected: { sentimento: 'negativo' },
          respostas: MODELOS.map((m) => ({ modelId: m, text: '{"sentimento":"positivo"}' })),
        },
      ]),
    )!;
    expect(r.suspects[0]).toMatchObject({
      label: 'negativo',
      consensus: 'positivo',
      level: 'forte',
      support: { agree: 3, total: 3 },
    });
  });

  it('é só leitura: input congelado não é mutado e o resultado é determinístico', () => {
    const run = deepFreeze(
      runDe([
        {
          id: 'cen-ro',
          expected: 'B',
          labelSet: LABEL_SET_3,
          respostas: MODELOS.map((m) => ({ modelId: m, text: 'C' })),
        },
      ]),
    );
    const antes = JSON.stringify(run);
    const a = auditLabelSuspects(run);
    const b = auditLabelSuspects(run);
    expect(JSON.stringify(run)).toBe(antes);
    expect(a).toEqual(b);
  });
});

// ----------------------------------------------------------------------------
// Critério de aceite: cenário sintético (seed)
// ----------------------------------------------------------------------------

/** PRNG determinístico (mulberry32), mesmo padrão dos outros testes do repo. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('critério de aceite — dado sintético (5% trocados, 3 modelos, 85% de acerto)', () => {
  it('recupera ≥70% dos rótulos trocados com precisão ≥60%', () => {
    const LABELS = ['A', 'B', 'C', 'D', 'E'] as const;
    const N = 1000;
    const ACURACIA = 0.85;
    const TAXA_TROCA = 0.05;
    // Seed fixa e reprodutível (o mesmo tipo de sorteio semeado dos outros
    // testes do repo). Números medidos com esta seed: 61 trocados em 1.000,
    // 59 recuperados (recall ~0,967), 20 falsos positivos → precisão ~0,747.
    const rng = mulberry32(20261214);
    const modelos = ['demo/a', 'demo/b', 'demo/c'];

    interface Caso {
      id: string;
      esperado: string;
      verdadeiro: string;
      trocado: boolean;
      idx: number;
    }
    const casos: Caso[] = [];
    for (let i = 0; i < N; i += 1) {
      const verdadeiro = LABELS[Math.floor(rng() * LABELS.length)]!;
      const trocado = rng() < TAXA_TROCA;
      let esperado = verdadeiro;
      if (trocado) {
        const outros = LABELS.filter((l) => l !== verdadeiro);
        esperado = outros[Math.floor(rng() * outros.length)]!;
      }
      casos.push({ id: `cen-${String(i).padStart(4, '0')}`, esperado, verdadeiro, trocado, idx: i });
    }
    const respostaDe = (caso: Caso, modeloIdx: number): string => {
      let rotulo: string;
      if (rng() < ACURACIA) {
        rotulo = caso.verdadeiro;
      } else {
        const outros = LABELS.filter((l) => l !== caso.verdadeiro);
        rotulo = outros[Math.floor(rng() * outros.length)]!;
      }
      // Formatos variados (determinísticos) para exercitar a extração sem
      // mudar o sinal: o rótulo é o mesmo nas quatro formas.
      switch ((caso.idx * 3 + modeloIdx) % 4) {
        case 0:
          return rotulo;
        case 1:
          return `Resposta: ${rotulo}`;
        case 2:
          return JSON.stringify({ label: rotulo });
        default:
          return `${rotulo}.`;
      }
    };

    const run: LabelAuditRunInput = {
      contestants: modelos.map((m) => ({ id: m, modelId: m })),
      stages: casos.map((caso) => ({
        index: caso.idx,
        spec: {
          id: caso.id,
          question: `Pergunta sintética ${caso.idx}?`,
          productContext: 'Contexto sintético.',
          expected: caso.esperado,
          labelSet: [...LABELS],
        },
        responses: modelos.map((m, mi) => ({
          contestantId: m,
          modelId: m,
          text: respostaDe(caso, mi),
          status: 'ok',
        })),
      })),
    };

    const report = auditLabelSuspects(run)!;
    expect(report.scenarios).toBe(N);
    expect(report.audited).toBe(N);

    const sinalados = new Set(report.suspects.map((s) => s.id));
    const trocados = new Set(casos.filter((c) => c.trocado).map((c) => c.id));
    let tp = 0;
    for (const id of sinalados) if (trocados.has(id)) tp += 1;
    const recall = tp / trocados.size;
    const precision = tp / sinalados.size;

    // Critério de aceite da D5: recall ≥ 70% e precisão ≥ 60%.
    expect(recall).toBeGreaterThanOrEqual(0.7);
    expect(precision).toBeGreaterThanOrEqual(0.6);
  });
});
