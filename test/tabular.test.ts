// D1 — núcleo tabular compartilhado (`src/engine/tabular.ts`), extraído do
// dataset do JEV e usado TAMBÉM pela importação de dados reais da biblioteca.
//
// Contrato aqui (funções puras, sem fs/rede):
//   - CSV: aspas, aspas duplas, vírgula/quebra de linha dentro da célula,
//     CRLF, BOM e LINHA FÍSICA preservada (linha quebrada no meio do CSV);
//   - JSONL: linha quebrada vira erro POR LINHA (nunca derruba o arquivo);
//   - JSONL em FLUXO: chunks quebrados no meio da linha/CRLF são remontados e
//     o próximo chunk só é puxado quando a linha atual acaba (streaming real);
//   - detecção JSON × JSONL × CSV, caminho pontuado e sugestão de rótulo;
//   - o dataset do JEV continua com o MESMO comportamento depois da extração.

import { describe, expect, it } from 'vitest';
import {
  detectTabularFormat,
  editDistance,
  getFieldPath,
  jsonlLinesFromChunks,
  parseCsvRows,
  parseJsonlLine,
  parseJsonlText,
  setFieldPath,
  stripBom,
  suggestLabel,
} from '../src/engine/tabular.js';
import { parseJevDataset } from '../src/engine/jev/index.js';

describe('CSV — parseCsvRows', () => {
  it('aspas, aspas duplas, vírgula e quebra de linha dentro da célula; BOM; linha física', () => {
    const csv = [
      '\uFEFFpergunta,resposta',
      '"Qual, afinal?","Ele disse ""oi"""',
      '',
      '"linha 1',
      'linha 2",nao',
      'ultima,ok',
    ].join('\n');
    expect(stripBom(csv)).not.toMatch(/^\uFEFF/);
    const { rows, lines } = parseCsvRows(csv);
    expect(rows).toEqual([
      ['pergunta', 'resposta'],
      ['Qual, afinal?', 'Ele disse "oi"'],
      ['linha 1\nlinha 2', 'nao'],
      ['ultima', 'ok'],
    ]);
    // Linha 3 em branco foi descartada; o registro que ocupa 4–5 aponta a 4.
    expect(lines).toEqual([1, 2, 4, 6]);
  });

  it('CRLF, célula vazia e última linha sem terminador', () => {
    const { rows, lines } = parseCsvRows('a,b\r\n1,\r\n\r\n2,3\r\n4,5');
    expect(rows).toEqual([
      ['a', 'b'],
      ['1', ''],
      ['2', '3'],
      ['4', '5'],
    ]);
    expect(lines).toEqual([1, 2, 4, 5]);
  });

  it('CSV vazio devolve tabela vazia (quem chama decide o erro)', () => {
    expect(parseCsvRows('')).toEqual({ rows: [], lines: [] });
    expect(parseCsvRows('\n\n  \n')).toEqual({ rows: [], lines: [] });
  });
});

describe('detecção de formato', () => {
  it('array JSON, objeto JSON, JSONL e CSV', () => {
    expect(detectTabularFormat('  [{"state":"x"}]')).toBe('json');
    expect(detectTabularFormat('{"state":"x"}')).toBe('json');
    expect(detectTabularFormat('{"state":"x"}\n{"state":"y"}\n')).toBe('jsonl');
    // primeira linha quebrada → não é JSONL (vira JSON inválido para o JEV)
    expect(detectTabularFormat('{"state":\n{"state":"y"}')).toBe('json');
    expect(detectTabularFormat('pergunta,resposta\n1,2\n')).toBe('csv');
    expect(detectTabularFormat('\uFEFF[{"state":"x"}]')).toBe('json');
  });
});

describe('JSONL — parseJsonlLine / parseJsonlText', () => {
  it('linha quebrada e não-objeto viram erro com a linha física; linha em branco ignora', () => {
    const txt = ['{"id":"a"}', '', '{ quebrado', '[1,2]', 'null', '{"id":"b"}'].join('\n');
    const r = parseJsonlText(txt);
    expect(r.records).toEqual([
      { value: { id: 'a' }, line: 1 },
      { value: { id: 'b' }, line: 6 },
    ]);
    expect(r.errors.map((e) => e.line)).toEqual([3, 4, 5]);
    expect(r.errors[0].message).toMatch(/JSON inválido/);
    expect(r.errors[1].message).toMatch(/não é um objeto/);
  });

  it('parseJsonlLine aceita CRLF e BOM; valor primitivo é recusado', () => {
    expect(parseJsonlLine('\uFEFF{"a":1}\r')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonlLine('"texto"')).toMatchObject({ ok: false });
    expect(parseJsonlLine('42')).toMatchObject({ ok: false });
    expect(parseJsonlLine('null')).toMatchObject({ ok: false });
  });
});

describe('JSONL em FLUXO — jsonlLinesFromChunks', () => {
  it('remonta linha quebrada entre chunks, normaliza CRLF e emite a última sem terminador', async () => {
    const chunks = ['{"a":1}\r\n{"b"', ':2}\n{"c":3}'];
    const out: { line: number; text: string }[] = [];
    for await (const l of jsonlLinesFromChunks(chunks)) out.push(l);
    expect(out).toEqual([
      { line: 1, text: '{"a":1}' },
      { line: 2, text: '{"b":2}' },
      { line: 3, text: '{"c":3}' },
    ]);
  });

  it('consome os chunks SOB DEMANDA: só puxa o próximo depois de fechar a linha atual', async () => {
    const puxados: string[] = [];
    async function* fonte() {
      puxados.push('c1');
      yield '{"a":1}\n{"b"';
      puxados.push('c2');
      yield ':2}\n';
      puxados.push('c3');
      yield '{"c":3}';
    }
    const it = jsonlLinesFromChunks(fonte())[Symbol.asyncIterator]();
    const l1 = await it.next();
    expect(l1.value).toEqual({ line: 1, text: '{"a":1}' });
    // A linha 1 fechou no 1º chunk: o 2º ainda NÃO foi puxado.
    expect(puxados).toEqual(['c1']);
    const l2 = await it.next();
    expect(l2.value).toEqual({ line: 2, text: '{"b":2}' });
    expect(puxados).toEqual(['c1', 'c2']);
    const l3 = await it.next();
    expect(l3.value).toEqual({ line: 3, text: '{"c":3}' });
    expect(puxados).toEqual(['c1', 'c2', 'c3']);
    expect((await it.next()).done).toBe(true);
  });

  it('arquivo vazio ou só quebras de linha não emite linhas', async () => {
    const out: string[] = [];
    for await (const l of jsonlLinesFromChunks(['', '\n', '\r\n'])) out.push(l.text);
    expect(out).toEqual(['', '']);
    const vazio: string[] = [];
    for await (const l of jsonlLinesFromChunks([])) vazio.push(l.text);
    expect(vazio).toEqual([]);
  });
});

describe('caminhos e distância de edição', () => {
  it('getFieldPath: chave literal com ponto vence o caminho aninhado', () => {
    const obj = { 'a.b': 'literal', a: { b: 'aninhado' }, x: { y: { z: 3 } }, arr: [1, 2] };
    expect(getFieldPath(obj, 'a.b')).toBe('literal');
    expect(getFieldPath({ a: { b: 'aninhado' } }, 'a.b')).toBe('aninhado');
    expect(getFieldPath(obj, 'x.y.z')).toBe(3);
    expect(getFieldPath(obj, 'x.y.ausente')).toBeUndefined();
    expect(getFieldPath(obj, 'arr.0')).toBeUndefined();
    expect(getFieldPath(null, 'a')).toBeUndefined();
  });

  it('setFieldPath cria objetos intermediários e sobrescreve folha', () => {
    const obj: Record<string, unknown> = {};
    setFieldPath(obj, 'state.ticket.body', 'tela branca');
    expect(obj).toEqual({ state: { ticket: { body: 'tela branca' } } });
    setFieldPath(obj, 'state.ticket.body', 'outra');
    expect((obj.state as { ticket: { body: string } }).ticket.body).toBe('outra');
  });

  it('suggestLabel sugere o mais próximo dentro de 1/3 do tamanho', () => {
    expect(editDistance('paymnts', 'payments')).toBe(1);
    expect(suggestLabel('paymnts', ['payments', 'front', 'outro'])).toBe('payments');
    expect(suggestLabel('xyz', ['payments', 'front'])).toBeUndefined();
    expect(suggestLabel('FRONT', ['front', 'back'])).toBe('front');
  });
});

describe('o dataset do JEV continua usando o MESMO núcleo (extração sem regressão)', () => {
  it('JSONL do JEV: erro por linha com número físico e casos válidos preservados', () => {
    const txt = [
      JSON.stringify({ id: 'a', state: 'x', expected: { bug: true } }),
      '{ quebrado',
      JSON.stringify({ id: 'b', state: 'y', expected: { bug: false } }),
    ].join('\n');
    const r = parseJevDataset(txt, 'jsonl');
    expect(r.format).toBe('jsonl');
    expect(r.cases.map((c) => c.id)).toEqual(['a', 'b']);
    expect(r.issues).toEqual([
      expect.objectContaining({ code: 'dataset.invalid_json', line: 2, column: 1, message: expect.stringContaining('linha 2:') }),
    ]);
  });

  it('CSV do JEV: state.<caminho> vira objeto aninhado; sugestão de rótulo re-exportada', () => {
    const csv = 'id,state.ticket.body,expected.team\nc1,"tela, branca",front\nc2,cobrança,paymnts\n';
    const r = parseJevDataset(csv, 'csv');
    expect(r.cases[0]).toMatchObject({ id: 'c1', state: { ticket: { body: 'tela, branca' } }, expected: { team: 'front' } });
    // `suggestLabel` continua exportado pela superfície do JEV (re-export em dataset.ts).
    expect(suggestLabel('paymnts', ['payments', 'front', 'outro'])).toBe('payments');
  });
});
