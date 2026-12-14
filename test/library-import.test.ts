// D1 — importação de dados reais na biblioteca (`library add --file CSV/JSONL`).
//
// Cobre os critérios e cenários da task D1 (ROADMAP §7):
//   1. CSV `pergunta,resposta_certa` + `--label-set-from-data` → N itens,
//      `labelSet` = valores distintos, `origin: 'import'`, `tier: 'mft'`,
//      sem `state`;
//   2. JSONL com 3 linhas quebradas em 1.000 + `--allow-partial` → 997 aceitos
//      e 3 em `rejected[]` com o nº da linha (e exit 3 sem `--allow-partial`,
//      nada gravado);
//   3. 2 idênticas + 2 quase idênticas → 1 duplicata exata removida; a quase
//      só gera aviso;
//   4. CPF válido no texto sem `--allow-pii` → exit 3, nada gravado;
//   5. reimportar o mesmo arquivo → `added: 0` (idempotente por hash/id);
//   6. `--map question=inexistente` → exit 2 com as colunas disponíveis;
//   7. `area` com `fiscal|urgente` + `--map tags=area` → `dimensionTags`;
//   8. `--approve-file` sem `--reviewer` fora de TTY → exit 2
//      (`usage.reviewer_required`) está em `test/library-review.test.ts`;
//   + `observedAt` chega ao cenário da run; item antigo sem o campo valida;
//   + rótulo curto sem labelSet tem a MESMA mensagem do `library verify`;
//   + formatos antigos de `library add` seguem intactos;
//   + CSV e JSONL de 5.000 linhas importam em < 10 s;
//   + relatório de qualidade no `--json` e no stderr;
//   + `--semantic-dedup` só roda com a flag (embeddings falsos, sem rede real).
//
// Zero rede: o único teste com gateway é o de `--semantic-dedup`, com
// `test/fakeOpenRouter.ts`. Nenhum arquivo do usuário (`~/.prompt-builder`) é
// lido — tudo em `--data-dir` temporário.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, promises as nodeFsPromises, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cmdLibrary } from '../src/cli/commands/library.js';
import { EXIT, resetOutputState, type CliError } from '../src/cli/output.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import {
  importContentId,
  importTabularFile,
  listItems,
  parseColumnMap,
  saveProfile,
  tabularFileKind,
  TABULAR_COLUMN_KEYS,
} from '../src/library.js';
import {
  labelIssue,
  normalizeLibraryItem,
  parseObservedAt,
  toStageSpec,
  type LibraryTier,
} from '../src/engine/libraryCore.js';
import { labelSetIssue } from '../src/engine/groundTruth.js';
import { readConfigFile } from '../src/cli/commands/run.js';
import { renderCommandHelp } from '../src/cli/help.js';
import { createGateway, setDefaultGateway, type FetchLike } from '../src/openrouter.js';
import { catalogItem, fakeOpenRouter, noSleep } from './fakeOpenRouter.js';
import { DEFAULT_DEDUP_EMBED_MODEL } from '../src/embeddings.js';

const CTX = 'Loja ACME: trocas em 30 dias.';
const KEY = 'sk-or-v1-fake-key-para-teste-0000000000';

let raiz = '';
let dataDir = '';
let dataDirAnterior = '';
let stdout: string[] = [];
let stderr: string[] = [];
let gatewayAnterior: ReturnType<typeof setDefaultGateway> | undefined;

beforeEach(async () => {
  raiz = mkdtempSync(path.join(tmpdir(), 'pb-d1-'));
  dataDir = path.join(raiz, 'data');
  dataDirAnterior = getDataDir();
  setDataDir(dataDir);
  stdout = [];
  stderr = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
    stdout.push(String(c));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => {
    stderr.push(String(c));
    return true;
  });
  await saveProfile({ id: 'acme', name: 'acme' });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (gatewayAnterior) setDefaultGateway(gatewayAnterior);
  gatewayAnterior = undefined;
  setDataDir(dataDirAnterior);
  rmSync(raiz, { recursive: true, force: true });
});

function csvPath(name: string, content: string): string {
  const file = path.join(raiz, name);
  writeFileSync(file, content, 'utf-8');
  return file;
}

function jsonlPath(name: string, lines: readonly string[]): string {
  const file = path.join(raiz, name);
  writeFileSync(file, `${lines.join('\n')}\n`, 'utf-8');
  return file;
}

/** Uma invocação do CLI em processo (`--json` + `--data-dir` temporário). */
async function lib(
  args: string[],
): Promise<
  | { ok: true; data: Record<string, unknown>; stderr: string; stdout: string[] }
  | { ok: false; err: CliError; stderr: string }
> {
  resetOutputState();
  stdout = [];
  stderr = [];
  try {
    const code = await cmdLibrary([...args, '--data-dir', dataDir, '--json']);
    expect(code).toBe(EXIT.OK);
    const envelope = JSON.parse(
      stdout.filter((l) => l.trimStart().startsWith('{')).pop()!,
    ) as { ok: boolean; data: Record<string, unknown> };
    return { ok: true, data: envelope.data, stderr: stderr.join(''), stdout: [...stdout] };
  } catch (e) {
    return { ok: false, err: e as CliError, stderr: stderr.join('') };
  }
}

function ok(r: Awaited<ReturnType<typeof lib>>): Record<string, unknown> {
  if (!r.ok) throw new Error(`esperava sucesso: ${r.err.message}`);
  return r.data;
}

function fail(r: Awaited<ReturnType<typeof lib>>): CliError {
  if (r.ok) throw new Error('esperava recusa');
  return r.err;
}

const mapBase = (extra: Record<string, string> = {}): string => {
  const entries: Record<string, string> = {
    question: 'pergunta',
    expected: 'resposta',
    context: 'contexto',
    ...extra,
  };
  return Object.entries(entries)
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
};

describe('mapa de colunas e detecção de formato', () => {
  it('parseColumnMap valida chaves, exige question e recusa repetição/vazio', () => {
    expect(parseColumnMap('question=pergunta,expected=resposta,context=contexto')).toEqual({
      ok: true,
      mapping: { question: 'pergunta', expected: 'resposta', context: 'contexto' },
    });
    expect(parseColumnMap('expected=resposta')).toMatchObject({ ok: false, key: 'question' });
    const desconhecida = parseColumnMap('question=pergunta,resposta=resposta');
    expect(desconhecida).toMatchObject({ ok: false, key: 'resposta' });
    expect((desconhecida as { error: string }).error).toContain(TABULAR_COLUMN_KEYS.join(', '));
    expect(parseColumnMap('question=pergunta,question=outra')).toMatchObject({ ok: false, key: 'question' });
    expect(parseColumnMap('question=')).toMatchObject({ ok: false, key: 'question' });
    expect(parseColumnMap('  ')).toMatchObject({ ok: false });
  });

  it('tabularFileKind decide pelo sufixo (.csv/.jsonl/.ndjson) e devolve undefined p/ JSON', () => {
    expect(tabularFileKind('dados.csv')).toBe('csv');
    expect(tabularFileKind('DADOS.CSV')).toBe('csv');
    expect(tabularFileKind('dados.jsonl')).toBe('jsonl');
    expect(tabularFileKind('dados.ndjson')).toBe('jsonl');
    expect(tabularFileKind('itens.json')).toBeUndefined();
    expect(tabularFileKind('pacote')).toBeUndefined();
  });

  it('importContentId é estável pelo conteúdo e muda quando o conteúdo muda', () => {
    const base = { question: 'P?', productContext: CTX, tier: 'mft' as LibraryTier };
    expect(importContentId(base)).toMatch(/^imp-[0-9a-f]{16}$/);
    expect(importContentId({ ...base })).toBe(importContentId(base));
    expect(importContentId({ ...base, expected: 'sim' })).not.toBe(importContentId(base));
    expect(importContentId({ ...base, observedAt: '2026-01-15T00:00:00.000Z' })).not.toBe(importContentId(base));
  });
});

describe('cenário 1 — CSV pergunta,resposta_certa + --label-set-from-data', () => {
  it('N itens, labelSet = valores distintos, origin import, tier mft, sem state; relatório no JSON e stderr', async () => {
    const file = csvPath(
      'dados.csv',
      [
        'pergunta,resposta_certa',
        'Qual o prazo para trocar um tênis comprado na loja online?,sim',
        'Posso trocar sem a nota fiscal?,nao',
        'O frete é grátis para todo o Brasil?,sim',
        'A troca vale para produto com defeito?,parcial',
      ].join('\n'),
    );
    const r = await lib([
      'add', '--profile', 'acme', '--file', file,
      '--map', 'question=pergunta,expected=resposta_certa',
      '--label-set-from-data', '--max-tokens', '200',
      '--product-context', CTX, '--origin', 'import',
    ]);
    const data = ok(r);
    expect(data).toMatchObject({ added: 4, updated: 0, read: 4, accepted: 4, skipped: 0, format: 'csv', persisted: true });
    expect(data.rejected).toEqual([]);
    expect(data.labels).toEqual([
      { label: 'sim', count: 2 },
      { label: 'nao', count: 1 },
      { label: 'parcial', count: 1 },
    ]);
    expect(data.slices).toEqual([{ slice: 'mft', count: 4 }]);

    const itens = await listItems('acme');
    expect(itens).toHaveLength(4);
    for (const item of itens) {
      expect(item.origin).toBe('import');
      expect(item.tier).toBe('mft');
      expect(item.state).toBeUndefined();
      expect(item.labelSet).toEqual(['sim', 'nao', 'parcial']);
      expect(item.productContext).toBe(CTX);
      expect(item.maxTokens).toBe(200);
      expect(item.title).toBe(item.question.slice(0, 80));
      expect(item.id).toMatch(/^imp-[0-9a-f]{16}$/);
    }
    expect(itens.map((i) => i.expected).sort()).toEqual(['nao', 'parcial', 'sim', 'sim']);
    // Relatório no stderr: lidos/aceitos/recusados, rótulos e fatias.
    expect(r.stderr).toMatch(/4 lidos · 4 aceitos · 0 recusados/);
    expect(r.stderr).toMatch(/rótulos: sim=2, nao=1, parcial=1/);
    expect(r.stderr).toMatch(/fatias: mft=4/);
  });
});

describe('cenário 2 — JSONL com linhas quebradas (1.000 linhas, 3 quebradas)', () => {
  it('com --allow-partial: 997 aceitos e 3 em rejected[] com o nº da linha', async () => {
    const quebradas = new Set([7, 501, 999]);
    const linhas: string[] = [];
    for (let i = 1; i <= 1000; i++) {
      if (quebradas.has(i)) linhas.push('{ quebrado');
      else {
        linhas.push(
          JSON.stringify({
            pergunta: `Pergunta real ${i} sobre o pedido ${i}?`,
            resposta: i % 2 ? 'sim' : 'nao',
            contexto: CTX,
          }),
        );
      }
    }
    const file = jsonlPath('dados.jsonl', linhas);
    const r = await lib([
      'add', '--profile', 'acme', '--file', file,
      '--map', mapBase(), '--label-set', 'sim,nao', '--max-tokens', '200',
      '--allow-partial',
    ]);
    const data = ok(r);
    expect(data).toMatchObject({ added: 997, accepted: 997, read: 1000, rejected: expect.any(Array), persisted: true });
    const rejected = data.rejected as { line: number; reason: string }[];
    expect(rejected).toHaveLength(3);
    expect(rejected.map((x) => x.line)).toEqual([7, 501, 999]);
    for (const rej of rejected) expect(rej.reason).toMatch(/JSON inválido/);
    expect((await listItems('acme')).length).toBe(997);
    expect(r.stderr).toMatch(/1000 lidos · 997 aceitos · 3 recusados/);
    expect(r.stderr).toMatch(/linha 7:/);
    expect(r.stderr).toMatch(/linha 999:/);
  });

  it('sem --allow-partial: linha inválida recusa o LOTE INTEIRO (exit 3, nada gravado)', async () => {
    const file = csvPath(
      'parcial.csv',
      ['pergunta,resposta,contexto', 'Pergunta boa?,sim,Loja', ',nao,Loja', 'Outra boa?,nao,Loja'].join('\n'),
    );
    const r = await lib([
      'add', '--profile', 'acme', '--file', file,
      '--map', mapBase(), '--label-set', 'sim,nao', '--max-tokens', '200',
    ]);
    const err = fail(r);
    expect(err.code).toBe(EXIT.CONFIG);
    expect(err.errorCode).toBe('library.items_rejected');
    const details = err.details as Record<string, unknown>;
    expect(details).toMatchObject({ added: 0, updated: 0, accepted: 2, persisted: false });
    expect((details.rejected as { line: number; column?: string; reason: string }[])).toEqual([
      expect.objectContaining({ line: 3, column: 'pergunta', reason: 'question obrigatória' }),
    ]);
    expect(await listItems('acme')).toEqual([]);

    // Com --allow-partial as válidas entram e a recusada fica no relatório.
    const okPartial = ok(
      await lib([
        'add', '--profile', 'acme', '--file', file,
        '--map', mapBase(), '--label-set', 'sim,nao', '--max-tokens', '200',
        '--allow-partial',
      ]),
    );
    expect(okPartial).toMatchObject({ added: 2, accepted: 2, read: 3, persisted: true });
    expect((okPartial.rejected as unknown[]).length).toBe(1);
    expect((await listItems('acme')).length).toBe(2);
  });
});

describe('cenário 3 — duplicatas exatas e quase-duplicatas', () => {
  it('1 duplicata exata removida; a quase-duplicata só gera aviso (não é removida)', async () => {
    const q1 = 'Qual o prazo para trocar um tênis comprado na loja online?';
    const q3 = 'Como faço para pedir o reembolso do frete interestadual?';
    const q4 = 'Como faço para pedir o reembolso do frete internacional?';
    const file = csvPath(
      'dups.csv',
      [
        'pergunta,resposta,contexto',
        `${q1},sim,${CTX}`,
        `${q1},sim,${CTX}`, // idêntica à linha 2 (par pergunta+contexto)
        `${q3},nao,${CTX}`,
        `${q4},nao,${CTX}`, // quase idêntica à linha 4 (ROUGE-L ≥ 0,85)
      ].join('\n'),
    );
    const r = await lib([
      'add', '--profile', 'acme', '--file', file,
      '--map', mapBase(), '--label-set', 'sim,nao', '--max-tokens', '200',
    ]);
    const data = ok(r);
    expect(data).toMatchObject({ added: 3, accepted: 3, read: 4, skipped: 0, persisted: true });
    expect(data.rejected).toEqual([]);
    // Cabeçalho é a linha 1: q1 ocupa as linhas 2 e 3; q3/q4 são 4 e 5.
    expect(data.exactDuplicates).toEqual([{ line: 3, duplicateOf: 2, question: q1 }]);
    const near = data.nearDuplicates as { line: number; similarTo: number; similarity: number; question: string }[];
    expect(near).toHaveLength(1);
    expect(near[0]).toMatchObject({ line: 5, similarTo: 4, question: q4 });
    expect(near[0].similarity).toBeGreaterThanOrEqual(0.85);
    expect(r.stderr).toMatch(/quase-duplicata \(aviso\): linha 5 ~ linha 4/);
    expect(r.stderr).toMatch(/duplicata exata removida: linha 3 = linha 2/);
    const itens = await listItems('acme');
    expect(itens.map((i) => i.question).sort()).toEqual([q1, q3, q4].sort());
  });
});

describe('cenário 4 — dado pessoal de aparência real (LGPD)', () => {
  const CPF = '529.982.247-25';
  const cabecalho = 'pergunta,referencia';

  it('CPF válido no texto sem --allow-pii → exit 3, nada gravado', async () => {
    const file = csvPath(
      'pii.csv',
      [cabecalho, `Meu CPF é ${CPF}, qual o prazo da troca?,A troca sai em 30 dias.`].join('\n'),
    );
    const r = await lib([
      'add', '--profile', 'acme', '--file', file,
      '--map', 'question=pergunta,reference=referencia', '--max-tokens', '200',
      '--product-context', CTX,
    ]);
    const err = fail(r);
    expect(err.code).toBe(EXIT.CONFIG);
    expect(err.errorCode).toBe('library.items_rejected');
    const details = err.details as Record<string, unknown>;
    expect(details).toMatchObject({ added: 0, persisted: false });
    const rejected = details.rejected as { line: number; column?: string; reason: string }[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0].line).toBe(2);
    expect(rejected[0].reason).toMatch(/Importação bloqueada \(LGPD\)/);
    expect(rejected[0].reason).toContain('CPF');
    const pii = details.pii as { blocked: { line: number; field: string; kinds: string[] }[]; allowed: boolean };
    expect(pii.allowed).toBe(false);
    expect(pii.blocked.some((b) => b.line === 2 && b.kinds.includes('cpf'))).toBe(true);
    expect(await listItems('acme')).toEqual([]);
    expect(r.stderr).toMatch(/dado pessoal \(LGPD\): linha 2/);
  });

  it('--allow-pii libera e o texto segue idêntico (nada corrigido em silêncio)', async () => {
    const file = csvPath(
      'pii.csv',
      [cabecalho, `Meu CPF é ${CPF}, qual o prazo da troca?,A troca sai em 30 dias.`].join('\n'),
    );
    const r = await lib([
      'add', '--profile', 'acme', '--file', file,
      '--map', 'question=pergunta,reference=referencia', '--max-tokens', '200',
      '--product-context', CTX, '--allow-pii',
    ]);
    const data = ok(r);
    expect(data).toMatchObject({ added: 1, persisted: true });
    const pii = data.pii as { allowed: boolean; blocked: unknown[] };
    expect(pii.allowed).toBe(true);
    expect(pii.blocked.length).toBeGreaterThan(0);
    const [item] = await listItems('acme');
    expect(item.question).toContain(CPF);
    expect(r.stderr).toMatch(/permitido por --allow-pii/);
  });

  it('com --allow-partial (sem --allow-pii): a linha com CPF é recusada e a limpa entra', async () => {
    const file = csvPath(
      'pii-misto.csv',
      [
        cabecalho,
        `Meu CPF é ${CPF}, qual o prazo da troca?,A troca sai em 30 dias.`,
        'Qual o horário do atendimento?,Das 8h às 18h.',
      ].join('\n'),
    );
    const data = ok(
      await lib([
        'add', '--profile', 'acme', '--file', file,
        '--map', 'question=pergunta,reference=referencia', '--max-tokens', '200',
        '--product-context', CTX, '--allow-partial',
      ]),
    );
    expect(data).toMatchObject({ added: 1, accepted: 1, read: 2, persisted: true });
    expect((data.rejected as { line: number }[]).map((x) => x.line)).toEqual([2]);
    const itens = await listItems('acme');
    expect(itens).toHaveLength(1);
    expect(itens[0].question).not.toContain(CPF);
  });
});

describe('cenário 5 — idempotência (reimportar acrescenta 0)', () => {
  it('sem coluna id: hash do conteúdo; reimport não sobrescreve aprovação humana', async () => {
    const file = csvPath(
      'idem.csv',
      [
        'pergunta,resposta,contexto',
        'Qual o prazo de troca?,sim,Loja ACME',
        'Tem frete grátis?,nao,Loja ACME',
        'Aceita boleto?,sim,Loja ACME',
      ].join('\n'),
    );
    const args = [
      'add', '--profile', 'acme', '--file', file,
      '--map', mapBase(), '--label-set', 'sim,nao', '--max-tokens', '200',
    ];
    const primeira = ok(await lib(args));
    expect(primeira).toMatchObject({ added: 3, skipped: 0, read: 3, accepted: 3 });
    const itens = await listItems('acme');
    const alvo = itens[0];
    const aprov = ok(
      await lib(['review', '--profile', 'acme', '--approve', alvo.id, '--reviewer', 'Ana Revisora <ana@exemplo.pt>']),
    );
    expect(aprov).toMatchObject({ mode: 'review', curated: 1, total: 3 });

    const segunda = ok(await lib(args));
    expect(segunda).toMatchObject({ added: 0, updated: 0, skipped: 3, read: 3, accepted: 0, persisted: true });
    expect(segunda.exactDuplicates).toEqual([]);
    expect((await listItems('acme')).length).toBe(3);
    const depois = (await listItems('acme')).find((i) => i.id === alvo.id)!;
    expect(depois.state).toBe('aprovado');
    expect(depois.reviewer).toBe('Ana Revisora <ana@exemplo.pt>');

    // Mudar um parâmetro do lote (--max-tokens) NÃO muda a identidade do caso:
    // reimportar com outro teto continua sendo idempotente (não duplica).
    const outroTeto = ok(await lib([...args.slice(0, -1), '300']));
    expect(outroTeto).toMatchObject({ added: 0, skipped: 3 });
    expect((await listItems('acme')).length).toBe(3);
    expect((await listItems('acme')).every((i) => i.maxTokens === 200)).toBe(true);
  });

  it('--label-set-from-data: acrescentar um rótulo novo ao arquivo não re-identifica as linhas antigas', async () => {
    const file1 = csvPath(
      'cresce.csv',
      [
        'pergunta,resposta,contexto',
        'Qual o prazo de troca?,sim,Loja ACME',
        'Tem frete grátis?,nao,Loja ACME',
      ].join('\n'),
    );
    const args = (file: string) => [
      'add', '--profile', 'cresce', '--file', file,
      '--map', mapBase(), '--label-set-from-data', '--max-tokens', '200',
    ];
    expect(ok(await lib(args(file1)))).toMatchObject({ added: 2, skipped: 0 });
    // O MESMO arquivo + uma linha com rótulo novo: labelSet passa de 2 p/ 3
    // rótulos, mas as 2 linhas antigas mantêm o mesmo id (são puladas) e só a
    // linha nova entra.
    const file2 = csvPath(
      'cresce.csv',
      [
        'pergunta,resposta,contexto',
        'Qual o prazo de troca?,sim,Loja ACME',
        'Tem frete grátis?,nao,Loja ACME',
        'Aceita boleto?,parcial,Loja ACME',
      ].join('\n'),
    );
    const segunda = ok(await lib(args(file2)));
    expect(segunda).toMatchObject({ added: 1, skipped: 2, read: 3, accepted: 1 });
    expect((await listItems('cresce')).length).toBe(3);
  });

  it('com coluna id: usa o id mapeado; id inseguro é recusado na linha', async () => {
    const file = csvPath(
      'com-id.csv',
      [
        'id,pergunta,resposta,contexto',
        'wf-001,Qual o prazo de troca?,sim,Loja ACME',
        'wf-002,Tem frete grátis?,nao,Loja ACME',
      ].join('\n'),
    );
    const args = [
      'add', '--profile', 'acme', '--file', file,
      '--map', mapBase({ id: 'id' }), '--label-set', 'sim,nao', '--max-tokens', '200',
    ];
    expect(ok(await lib(args))).toMatchObject({ added: 2, skipped: 0 });
    expect((await listItems('acme')).map((i) => i.id).sort()).toEqual(['wf-001', 'wf-002']);
    expect(ok(await lib(args))).toMatchObject({ added: 0, skipped: 2, accepted: 0 });

    const inseguro = csvPath(
      'id-inseguro.csv',
      ['id,pergunta,resposta,contexto', '../fora,Qual o prazo?,sim,Loja ACME', 'ok-1,Tem frete?,nao,Loja ACME'].join('\n'),
    );
    const data = ok(
      await lib([
        'add', '--profile', 'acme', '--file', inseguro,
        '--map', mapBase({ id: 'id' }), '--label-set', 'sim,nao', '--max-tokens', '200', '--allow-partial',
      ]),
    );
    expect(data).toMatchObject({ added: 1, skipped: 0 });
    expect((data.rejected as { line: number; column?: string; reason: string }[])).toEqual([
      expect.objectContaining({ line: 2, column: 'id', reason: expect.stringContaining('id inválido') }),
    ]);
  });
});

describe('cenário 6 — --map question=inexistente → exit 2 com as colunas disponíveis', () => {
  it('CSV: lista as colunas do cabeçalho e não grava nada', async () => {
    const file = csvPath('colunas.csv', ['pergunta,resposta,contexto', 'P?,sim,Loja'].join('\n'));
    const r = await lib([
      'add', '--profile', 'acme', '--file', file,
      // Sem context/--product-context de propósito: o erro de COLUNA é o mais
      // acionável e não pode ficar escondido atrás de um erro secundário.
      '--map', 'question=inexistente,expected=resposta',
      '--max-tokens', '200',
    ]);
    const err = fail(r);
    expect(err.code).toBe(EXIT.USAGE);
    expect(err.errorCode).toBe('usage.invalid_flag_value');
    expect(err.message).toContain('inexistente');
    expect(err.message).toContain('pergunta');
    expect(err.message).toContain('resposta');
    const details = err.details as { key: string; column: string; availableColumns: string[] };
    expect(details).toMatchObject({ key: 'question', column: 'inexistente' });
    expect(details.availableColumns).toEqual(['pergunta', 'resposta', 'contexto']);
    expect(await listItems('acme')).toEqual([]);
  });

  it('JSONL: valida contra as chaves dos primeiros objetos e lista as disponíveis', async () => {
    const file = jsonlPath('colunas.jsonl', [
      JSON.stringify({ pergunta: 'P?', resposta: 'sim', contexto: 'Loja' }),
    ]);
    const r = await lib([
      'add', '--profile', 'acme', '--file', file,
      '--map', 'question=nao_existe,expected=resposta',
      '--max-tokens', '200',
    ]);
    const err = fail(r);
    expect(err.code).toBe(EXIT.USAGE);
    expect(err.errorCode).toBe('usage.invalid_flag_value');
    expect((err.details as { availableColumns: string[] }).availableColumns).toEqual([
      'pergunta',
      'resposta',
      'contexto',
    ]);
    expect(await listItems('acme')).toEqual([]);
  });
});

describe('cenário 7 — tags com valores separados por "|"', () => {
  it('--map tags=area → dimensionTags [fiscal, urgente] e distribuição de fatias', async () => {
    const file = csvPath(
      'tags.csv',
      [
        'pergunta,resposta,contexto,area',
        'Qual o prazo de troca?,sim,Loja ACME,fiscal|urgente',
        'Tem frete grátis?,nao,Loja ACME,fiscal',
      ].join('\n'),
    );
    const r = await lib([
      'add', '--profile', 'acme', '--file', file,
      '--map', mapBase({ tags: 'area' }), '--label-set', 'sim,nao', '--max-tokens', '200',
    ]);
    const data = ok(r);
    expect(data).toMatchObject({ added: 2 });
    expect(data.slices).toEqual([
      { slice: 'fiscal', count: 2 },
      { slice: 'urgente', count: 1 },
    ]);
    const itens = await listItems('acme');
    const porPergunta = new Map(itens.map((i) => [i.question, i]));
    expect(porPergunta.get('Qual o prazo de troca?')!.dimensionTags).toEqual(['fiscal', 'urgente']);
    expect(porPergunta.get('Tem frete grátis?')!.dimensionTags).toEqual(['fiscal']);
    // Fatia = dimensionTags quando houver; senão tier (como no treinador).
    expect(data.slices).not.toEqual(expect.arrayContaining([{ slice: 'mft', count: 2 }]));
  });
});

describe('--map tier e fallback --product-context', () => {
  it('tier vira o tier do item (vazio = mft; inválido recusa a linha); context vazio usa --product-context', async () => {
    const file = csvPath(
      'tiers.csv',
      [
        'pergunta,resposta,contexto,tier',
        'Pergunta 1?,sim,Loja ACME,edge',
        'Pergunta 2?,nao,Loja ACME,hard',
        'Pergunta 3?,sim,,',
      ].join('\n'),
    );
    const data = ok(
      await lib([
        'add', '--profile', 'acme', '--file', file,
        '--map', mapBase({ tier: 'tier' }), '--label-set', 'sim,nao', '--max-tokens', '200',
        '--product-context', CTX, '--allow-partial',
      ]),
    );
    expect(data).toMatchObject({ added: 2, accepted: 2, read: 3, persisted: true });
    const rejected = data.rejected as { line: number; column?: string; reason: string }[];
    expect(rejected).toEqual([
      expect.objectContaining({ line: 3, column: 'tier', reason: expect.stringContaining('tier deve ser um de:') }),
    ]);
    const porPergunta = new Map((await listItems('acme')).map((i) => [i.question, i]));
    expect(porPergunta.get('Pergunta 1?')!.tier).toBe('edge');
    expect(porPergunta.get('Pergunta 3?')!.tier).toBe('mft');
    expect(porPergunta.get('Pergunta 3?')!.productContext).toBe(CTX);
    expect(data.slices).toEqual([
      { slice: 'edge', count: 1 },
      { slice: 'mft', count: 1 },
    ]);
  });
});

describe('rótulo curto sem labelSet e rótulo fora do labelSet', () => {
  it('rótulo curto sem labelSet é recusado com a MESMA mensagem do library verify', async () => {
    const file = csvPath('rotulo.csv', ['pergunta,resposta,contexto', 'Qual o prazo?,sim,Loja ACME'].join('\n'));
    const r = await lib([
      'add', '--profile', 'acme', '--file', file,
      '--map', mapBase(), '--max-tokens', '200',
    ]);
    const err = fail(r);
    expect(err.code).toBe(EXIT.CONFIG);
    expect(err.errorCode).toBe('library.items_rejected');
    const rejected = (err.details as { rejected: { line: number; column?: string; reason: string }[] }).rejected;
    const esperada = labelSetIssue({ expected: 'sim' });
    expect(esperada).toMatch(/labelSet obrigatório/);
    expect(rejected).toEqual([{ line: 2, column: 'resposta', reason: esperada }]);
    // `library verify` usa `labelIssue` — a mesma função/mensagem.
    expect(labelIssue({ expected: 'sim' })).toBe(esperada);
    expect(await listItems('acme')).toEqual([]);
  });

  it('--label-set explícito: rótulo fora do conjunto é recusado e listado em labelsOutsideLabelSet', async () => {
    const file = csvPath(
      'fora.csv',
      [
        'pergunta,resposta,contexto',
        'Qual o prazo?,sim,Loja ACME',
        'Aceita boleto?,talvez,Loja ACME',
      ].join('\n'),
    );
    const r = await lib([
      'add', '--profile', 'acme', '--file', file,
      '--map', mapBase(), '--label-set', 'sim,nao', '--max-tokens', '200', '--allow-partial',
    ]);
    const data = ok(r);
    expect(data).toMatchObject({ added: 1, accepted: 1, read: 2, persisted: true });
    const rejected = data.rejected as { line: number; column?: string; reason: string }[];
    expect(rejected).toEqual([
      {
        line: 3,
        column: 'resposta',
        reason: labelSetIssue({ expected: 'talvez', labelSet: ['sim', 'nao'] }),
      },
    ]);
    expect(data.labelsOutsideLabelSet).toEqual([{ line: 3, label: 'talvez' }]);
    expect(r.stderr).toMatch(/rótulo fora do labelSet: linha 3 — "talvez"/);
    expect((await listItems('acme')).map((i) => i.expected)).toEqual(['sim']);
  });
});

describe('observedAt (D1) — item, StageSpec e cenário da run', () => {
  it('importa datas ISO normalizadas, recusa data inválida e mantém item antigo válido', async () => {
    const file = csvPath(
      'datas.csv',
      [
        'pergunta,referencia,observado_em',
        'Pergunta 1?,Ref 1,2026-01-15',
        'Pergunta 2?,Ref 2,2026-02-20T10:30:00-03:00',
        'Pergunta 3?,Ref 3,',
        'Pergunta 4?,Ref 4,2026-02-31',
      ].join('\n'),
    );
    const data = ok(
      await lib([
        'add', '--profile', 'acme', '--file', file,
        '--map', 'question=pergunta,reference=referencia,observedAt=observado_em',
        '--max-tokens', '200', '--product-context', CTX, '--allow-partial',
      ]),
    );
    expect(data).toMatchObject({ added: 3, accepted: 3, read: 4, persisted: true });
    const rejected = data.rejected as { line: number; column?: string; reason: string }[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ line: 5, column: 'observado_em' });
    expect(rejected[0].reason).toMatch(/observedAt/);

    const itens = (await listItems('acme')).sort((a, b) => a.question.localeCompare(b.question));
    expect(itens.map((i) => i.observedAt)).toEqual([
      '2026-01-15T00:00:00.000Z',
      '2026-02-20T13:30:00.000Z',
      undefined,
    ]);
    const [comData, comData2, semData] = itens;
    expect(toStageSpec(comData).observedAt).toBe('2026-01-15T00:00:00.000Z');
    expect(toStageSpec(comData2).observedAt).toBe('2026-02-20T13:30:00.000Z');
    expect('observedAt' in toStageSpec(semData)).toBe(false);

    // Item antigo (sem observedAt) continua validando e produz a MESMA spec.
    const antigo = {
      id: 'antigo-1',
      title: 'antigo',
      tier: 'mft',
      question: 'Pergunta antiga?',
      productContext: CTX,
      maxTokens: 200,
      reference: 'Ref antiga.',
      origin: 'manual',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const norm = normalizeLibraryItem(antigo);
    expect(norm.ok).toBe(true);
    if (norm.ok) expect('observedAt' in toStageSpec(norm.item)).toBe(false);

    // Determinismo/validade do helper puro.
    expect(parseObservedAt('2026-01-15')).toEqual({ ok: true, value: '2026-01-15T00:00:00.000Z' });
    expect(parseObservedAt('2026-01-15T10:00:00')).toEqual({ ok: true, value: '2026-01-15T10:00:00.000Z' });
    expect(parseObservedAt('2026-01-15T10:00:00+02:00')).toEqual({ ok: true, value: '2026-01-15T08:00:00.000Z' });
    expect(parseObservedAt('2026-02-31').ok).toBe(false);
    expect(parseObservedAt('ontem').ok).toBe(false);
  });

  it('observedAt chega ao cenário da run via biblioteca (scenarios.from: library)', async () => {
    const file = csvPath(
      'run.csv',
      ['pergunta,referencia,observado_em', 'Qual o prazo de troca?,30 dias.,2026-01-15'].join('\n'),
    );
    expect(
      ok(
        await lib([
          'add', '--profile', 'acme', '--file', file,
          '--map', 'question=pergunta,reference=referencia,observedAt=observado_em',
          '--max-tokens', '200', '--product-context', CTX,
        ]),
      ),
    ).toMatchObject({ added: 1 });

    const arena = path.join(raiz, 'arena.json');
    writeFileSync(
      arena,
      JSON.stringify({
        format: 'arena-config@1',
        mode: 'variation',
        theme: 'suporte',
        prompt: { text: 'Você é um atendente.' },
        models: { datagen: 'fake/gen', judges: ['fake/judge'], contestant: 'fake/a', reference: 'fake/ref' },
        variation: { techniques: ['persona', 'constraints'] },
        scenarios: { from: 'library', profile: 'acme' },
      }),
      'utf-8',
    );
    const config = await readConfigFile(arena);
    expect(config.customStages).toHaveLength(1);
    const spec = config.customStages![0];
    expect(spec.observedAt).toBe('2026-01-15T00:00:00.000Z');
    expect(spec.question).toBe('Qual o prazo de troca?');
    expect(spec.reference).toBe('30 dias.');
  });
});

describe('formatos antigos de library add seguem idênticos', () => {
  it('lista JSON (sem flags novas) importa como antes: added/updated/errors/lostFields/format', async () => {
    const file = path.join(raiz, 'itens.json');
    writeFileSync(
      file,
      JSON.stringify([
        {
          id: 'old-1',
          title: 'Old',
          tier: 'mft',
          question: 'Qual o prazo de troca?',
          productContext: CTX,
          maxTokens: 200,
          reference: '30 dias.',
        },
      ]),
      'utf-8',
    );
    const data = ok(await lib(['add', '--profile', 'acme', '--file', file]));
    expect(data).toEqual({
      added: 1,
      updated: 0,
      errors: [],
      lostFields: [],
      format: 'list',
    });
    expect((await listItems('acme')).map((i) => i.id)).toEqual(['old-1']);
  });

  it('flags da importação tabular não são engolidas em silêncio no caminho JSON', async () => {
    const file = path.join(raiz, 'itens.json');
    writeFileSync(file, '[]', 'utf-8');
    const err = fail(await lib(['add', '--profile', 'acme', '--file', file, '--map', 'question=pergunta']));
    expect(err.code).toBe(EXIT.USAGE);
    expect(err.errorCode).toBe('usage.invalid_flag_value');
    expect(err.message).toContain('--map');
    expect(err.message).toContain('.csv');
  });
});

describe('validação de flags da importação tabular (uso = exit 2)', () => {
  it('--max-tokens, --map, context e --label-set/--label-set-from-data são checados antes de importar', async () => {
    const file = csvPath('flags.csv', ['pergunta,resposta', 'P?,sim'].join('\n'));
    const semMax = fail(
      await lib(['add', '--profile', 'acme', '--file', file, '--map', 'question=pergunta,context=contexto']),
    );
    expect(semMax).toMatchObject({ code: EXIT.USAGE, errorCode: 'usage.missing_flag' });
    expect(semMax.message).toContain('--max-tokens');

    const semMap = fail(await lib(['add', '--profile', 'acme', '--file', file, '--max-tokens', '200']));
    expect(semMap).toMatchObject({ code: EXIT.USAGE, errorCode: 'usage.missing_flag' });

    const maxRuim = fail(
      await lib([
        'add', '--profile', 'acme', '--file', file,
        '--map', 'question=pergunta,context=contexto', '--max-tokens', '0',
      ]),
    );
    expect(maxRuim).toMatchObject({ code: EXIT.USAGE, errorCode: 'usage.invalid_flag_value' });

    const semContexto = fail(
      await lib([
        'add', '--profile', 'acme', '--file', file,
        '--map', 'question=pergunta,expected=resposta', '--max-tokens', '200',
      ]),
    );
    expect(semContexto).toMatchObject({ code: EXIT.USAGE, errorCode: 'usage.missing_flag' });
    expect(semContexto.message).toContain('productContext');

    const ambosLabel = fail(
      await lib([
        'add', '--profile', 'acme', '--file', file,
        '--map', 'question=pergunta,expected=resposta', '--max-tokens', '200',
        '--product-context', CTX, '--label-set', 'sim,nao', '--label-set-from-data',
      ]),
    );
    expect(ambosLabel).toMatchObject({ code: EXIT.USAGE, errorCode: 'usage.invalid_flag_value' });

    const labelSemExpected = fail(
      await lib([
        'add', '--profile', 'acme', '--file', file,
        '--map', 'question=pergunta', '--max-tokens', '200',
        '--product-context', CTX, '--label-set', 'sim,nao',
      ]),
    );
    expect(labelSemExpected).toMatchObject({ code: EXIT.USAGE, errorCode: 'usage.invalid_flag_value' });
    expect(await listItems('acme')).toEqual([]);
  });

  it('--help documenta os campos obrigatórios sem coluna e as flags novas', () => {
    const help = renderCommandHelp('library');
    for (const t of [
      '--map question=<col>',
      '--label-set-from-data',
      '--max-tokens',
      '--product-context',
      '--allow-partial',
      '--approve-file',
      'title = início',
      'tier = mft',
      'productContext =',
      'observedAt',
      'usage.reviewer_required',
    ]) {
      expect(help, t).toContain(t);
    }
  });
});

describe('escala — 5.000 linhas importam em menos de 10 s (fixture gerada no teste)', () => {
  it('CSV de 5.000 linhas', async () => {
    const linhas = ['pergunta,resposta,contexto,area'];
    for (let i = 0; i < 5000; i++) {
      linhas.push(
        `Qual o prazo de devolução do produto ${i} comprado na loja online?,${i % 2 ? 'sim' : 'nao'},${CTX},fiscal|urgente`,
      );
    }
    const file = csvPath('grande.csv', `${linhas.join('\n')}\n`);
    const t0 = Date.now();
    const data = ok(
      await lib([
        'add', '--profile', 'grande-csv', '--file', file,
        '--map', 'question=pergunta,expected=resposta,context=contexto,tags=area',
        '--label-set', 'sim,nao', '--max-tokens', '200',
      ]),
    );
    const ms = Date.now() - t0;
    expect(data).toMatchObject({ added: 5000, accepted: 5000, read: 5000, persisted: true });
    expect(ms).toBeLessThan(10_000);
    expect((await listItems('grande-csv')).length).toBe(5000);
  }, 40_000);

  it('JSONL de 5.000 linhas (lido em fluxo)', async () => {
    const linhas: string[] = [];
    for (let i = 0; i < 5000; i++) {
      linhas.push(
        JSON.stringify({
          pergunta: `Qual o prazo de devolução do produto ${i} comprado na loja online?`,
          resposta: i % 2 ? 'sim' : 'nao',
          contexto: CTX,
          area: 'fiscal|urgente',
        }),
      );
    }
    const file = jsonlPath('grande.jsonl', linhas);
    const t0 = Date.now();
    const data = ok(
      await lib([
        'add', '--profile', 'grande-jsonl', '--file', file,
        '--map', 'question=pergunta,expected=resposta,context=contexto,tags=area',
        '--label-set', 'sim,nao', '--max-tokens', '200', '--allow-partial',
      ]),
    );
    const ms = Date.now() - t0;
    expect(data).toMatchObject({ added: 5000, accepted: 5000, read: 5000, persisted: true });
    expect(ms).toBeLessThan(10_000);
    expect((await listItems('grande-jsonl')).length).toBe(5000);
  }, 40_000);
});

describe('JSONL em FLUXO — a importação não carrega o arquivo inteiro e não usa readFile no JSONL', () => {
  it('200 linhas JSONL: usa createReadStream; fs.promises.readFile não é chamado', async () => {
    const linhas: string[] = [];
    for (let i = 1; i <= 200; i++) {
      linhas.push(JSON.stringify({ pergunta: `Pergunta ${i}?`, resposta: i % 2 ? 'sim' : 'nao', contexto: CTX }));
    }
    const file = jsonlPath('fluxo.jsonl', linhas);
    const leitura = vi.spyOn(nodeFsPromises, 'readFile');
    const data = ok(
      await lib([
        'add', '--profile', 'fluxo', '--file', file,
        '--map', mapBase(), '--label-set', 'sim,nao', '--max-tokens', '200',
      ]),
    );
    expect(data).toMatchObject({ added: 200, accepted: 200, read: 200, format: 'jsonl' });
    // O arquivo JSONL é lido por `createReadStream` + `jsonlLinesFromChunks`
    // (e o perfil está vazio: `listItems` não lê item nenhum). Se o importador
    // tivesse carregado o arquivo inteiro, `readFile` teria sido chamado.
    expect(leitura).not.toHaveBeenCalled();
    leitura.mockRestore();
  });
});

describe('--semantic-dedup (opt-in): semântico só com a flag', () => {
  function instalarEmbeddings(): { chamadasEmbedding: () => number } {
    const base = fakeOpenRouter({
      catalog: [
        catalogItem('fake/gen', 1e-6, 2e-6),
        catalogItem(DEFAULT_DEDUP_EMBED_MODEL, 1e-7, 0),
      ],
      chat: () => {
        throw new Error('chat não deve ser chamado na importação');
      },
    });
    let chamadas = 0;
    const vetor = (texto: string): number[] => {
      if (/trocar/i.test(texto)) return [1, 0, 0, 0];
      if (/Manaus/i.test(texto)) return [0, 1, 0, 0];
      return [0, 0, 0, 1];
    };
    const fetch: FetchLike = async (url, init) => {
      if (!new URL(url).pathname.endsWith('/embeddings')) return base.fetch(url, init);
      chamadas += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string; input: string[] };
      return new Response(
        JSON.stringify({
          object: 'list',
          data: body.input.map((t, index) => ({ object: 'embedding', index, embedding: vetor(t) })),
          model: body.model,
          usage: { prompt_tokens: 10, total_tokens: 10, cost: 0.00001 },
        }),
        { status: 200 },
      );
    };
    gatewayAnterior = setDefaultGateway(createGateway({ fetch, sleep: noSleep }));
    return { chamadasEmbedding: () => chamadas };
  }

  const linhas = [
    'pergunta,contexto',
    'Como faço para trocar um produto com defeito?,Loja ACME',
    'Quero trocar um item defeituoso, como proceder?,Loja ACME',
    'Qual o prazo do frete para Manaus?,Loja ACME',
  ];

  it('sem a flag: não chama embeddings e importa as 3 linhas', async () => {
    const { chamadasEmbedding } = instalarEmbeddings();
    const file = csvPath('sem-semantico.csv', linhas.join('\n'));
    const data = ok(
      await lib([
        'add', '--profile', 'sem-sem', '--file', file,
        '--map', 'question=pergunta,context=contexto', '--max-tokens', '200',
        '--key', KEY,
      ]),
    );
    expect(data).toMatchObject({ added: 3, accepted: 3 });
    expect(data.semanticDedup).toBeUndefined();
    expect(chamadasEmbedding()).toBe(0);
  });

  it('com a flag: embeddings falsos removem a paráfrase e o custo medido sai no resultado', async () => {
    const { chamadasEmbedding } = instalarEmbeddings();
    const file = csvPath('sem-semantico.csv', linhas.join('\n'));
    const data = ok(
      await lib([
        'add', '--profile', 'com-sem', '--file', file,
        '--map', 'question=pergunta,context=contexto', '--max-tokens', '200',
        '--semantic-dedup', '--budget', 'none', '--key', KEY,
      ]),
    );
    expect(data).toMatchObject({ added: 2, accepted: 2, read: 3, persisted: true });
    expect(chamadasEmbedding()).toBeGreaterThan(0);
    const sem = data.semanticDedup as {
      used: boolean;
      dropped: { line: number; question: string }[];
      report: { semanticDropped: number; kept: number };
    };
    expect(sem.used).toBe(true);
    expect(sem.dropped).toHaveLength(1);
    expect(sem.report.semanticDropped).toBe(1);
    expect(sem.report.kept).toBe(2);
    expect(typeof data.costUsd).toBe('number');
    expect(data.costUsd as number).toBeGreaterThanOrEqual(0);
    expect((await listItems('com-sem')).map((i) => i.question).sort()).toEqual([
      'Como faço para trocar um produto com defeito?',
      'Qual o prazo do frete para Manaus?',
    ].sort());
  });

  it('fora de TTY, --semantic-dedup sem --budget é uso inválido (exit 2), nada gravado', async () => {
    const file = csvPath('sem-semantico.csv', linhas.join('\n'));
    const r = await lib([
      'add', '--profile', 'sem-budget', '--file', file,
      '--map', 'question=pergunta,context=contexto', '--max-tokens', '200',
      '--semantic-dedup', '--key', KEY,
    ]);
    const err = fail(r);
    expect(err).toMatchObject({ code: EXIT.USAGE, errorCode: 'usage.missing_flag' });
    expect(err.message).toContain('--budget');
    expect(await listItems('sem-budget')).toEqual([]);
  });
});

describe('importTabularFile — detalhes que o teste de CLI não alcança', () => {
  it('JSONL com --label-set-from-data faz 2 passadas em fluxo e aceita coluna aninhada', async () => {
    const file = jsonlPath('aninhado.jsonl', [
      JSON.stringify({ q: { texto: 'Qual o prazo?', lbl: 'sim' }, ctx: CTX, meta: { data: '2026-01-15' } }),
      JSON.stringify({ q: { texto: 'Tem frete?', lbl: 'nao' }, ctx: CTX, meta: { data: '2026-01-16' } }),
    ]);
    const outcome = await importTabularFile('acme', file, 'jsonl', {
      mapping: {
        question: 'q.texto',
        expected: 'q.lbl',
        context: 'ctx',
        observedAt: 'meta.data',
      },
      maxTokens: 200,
      labelSetFromData: true,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result).toMatchObject({ added: 2, accepted: 2, read: 2, format: 'jsonl', persisted: true });
    expect(outcome.result.report.columns).toEqual(expect.arrayContaining(['q', 'ctx', 'meta']));
    const itens = await listItems('acme');
    expect(itens.map((i) => i.observedAt).sort()).toEqual(['2026-01-15T00:00:00.000Z', '2026-01-16T00:00:00.000Z']);
    expect(itens.every((i) => i.labelSet?.length === 2)).toBe(true);
  });

  it('arquivo vazio / cabeçalho só / JSONL sem linhas são tratados com erro claro', async () => {
    const vazioCsv = csvPath('vazio.csv', '');
    const r1 = await lib(['add', '--profile', 'acme', '--file', vazioCsv, '--map', 'question=q,context=c', '--max-tokens', '200']);
    expect(fail(r1)).toMatchObject({ code: EXIT.CONFIG, errorCode: 'library.table_empty' });

    const vazioJsonl = jsonlPath('vazio.jsonl', []);
    const r2 = await lib([
      'add', '--profile', 'acme', '--file', vazioJsonl,
      '--map', 'question=q,context=c', '--max-tokens', '200',
    ]);
    expect(fail(r2)).toMatchObject({ code: EXIT.CONFIG, errorCode: 'library.table_empty' });

    // Cabeçalho sem linhas de dado: 0 lidos, 0 aceitos, exit 0 (nada a fazer).
    const cabecalho = csvPath('cab.csv', 'pergunta,contexto\n');
    const r3 = ok(
      await lib([
        'add', '--profile', 'acme', '--file', cabecalho,
        '--map', 'question=pergunta,context=contexto', '--max-tokens', '200',
      ]),
    );
    expect(r3).toMatchObject({ added: 0, read: 0, accepted: 0, persisted: true });
  });

  it('JSONL 100% quebrado: todas as linhas saem em rejected[] com o nº da linha (sem "coluna inexistente")', async () => {
    const file = jsonlPath('todos-quebrados.jsonl', ['{ um', '{ dois', '[3]']);
    const data = ok(
      await lib([
        'add', '--profile', 'acme', '--file', file,
        '--map', 'question=pergunta,expected=resposta', '--max-tokens', '200', '--allow-partial',
      ]),
    );
    expect(data).toMatchObject({ added: 0, accepted: 0, read: 3, persisted: true });
    expect((data.rejected as { line: number }[]).map((r) => r.line)).toEqual([1, 2, 3]);
    expect(await listItems('acme')).toEqual([]);
  });

  it('item sem gabarito entra com aviso (verify aponta depois); não é recusado na importação', async () => {
    const file = csvPath('sem-gab.csv', ['pergunta,contexto', 'Só a pergunta,Loja ACME'].join('\n'));
    const data = ok(
      await lib([
        'add', '--profile', 'acme', '--file', file,
        '--map', 'question=pergunta,context=contexto', '--max-tokens', '200',
      ]),
    );
    expect(data).toMatchObject({ added: 1, persisted: true });
    expect(data.withoutGabarito).toEqual([{ line: 2, id: expect.stringMatching(/^imp-/) }]);
    expect((data.warnings as string[]).some((w) => /sem gabarito/.test(w))).toBe(true);
    expect((await listItems('acme'))[0].reference).toBeUndefined();
  });
});
