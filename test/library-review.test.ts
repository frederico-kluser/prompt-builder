// D1 — aprovação em lote: `library review --approve-file <ids.txt> --reviewer
// "<quem>"` (ROADMAP §7 D1, item 8 / cenário 8).
//
// Aprovar afirma que uma PESSOA conferiu pergunta + gabarito: a aprovação é a
// MESMA de `--approve` (amarrada ao `contentHash`, tudo ou nada, conteúdo
// validado por `planItemReviews`) — o arquivo só é mais uma forma de passar os
// ids. Fora de TTY, sem `--reviewer` = `usage.reviewer_required` (exit 2) e
// NADA é aprovado, mesmo antes de ler o arquivo.
//
// Zero rede; tudo em `--data-dir` temporário.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cmdLibrary } from '../src/cli/commands/library.js';
import { EXIT, resetOutputState, type CliError } from '../src/cli/output.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { getItem, listItems, saveItems, saveProfile } from '../src/library.js';
import {
  computeContentHash,
  isApproved,
  markItemReviewed,
  type LibraryItem,
} from '../src/engine/libraryCore.js';

const NOW = '2026-09-29T00:00:00.000Z';
const REVISORA = 'Ana Revisora <ana@exemplo.pt>';

function item(i: number, over: Partial<LibraryItem> = {}): LibraryItem {
  return {
    id: `item-${String(i).padStart(2, '0')}`,
    title: `item ${i}`,
    tier: 'mft',
    question: `Pergunta ${i}?`,
    productContext: 'Loja ACME: trocas em 30 dias.',
    maxTokens: 200,
    reference: `Resposta ${i}.`,
    origin: 'ai',
    createdAt: NOW,
    ...over,
  } as LibraryItem;
}

let dir = '';
let anterior = '';
let stdout: string[] = [];
let stderr: string[] = [];

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'pb-d1-review-'));
  anterior = getDataDir();
  setDataDir(dir);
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
  setDataDir(anterior);
  rmSync(dir, { recursive: true, force: true });
});

function idsFile(nome: string, content: string): string {
  const file = path.join(dir, nome);
  writeFileSync(file, content, 'utf-8');
  return file;
}

async function review(
  args: string[],
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; err: CliError }> {
  resetOutputState();
  stdout = [];
  stderr = [];
  try {
    const code = await cmdLibrary(['review', '--profile', 'acme', ...args, '--data-dir', dir, '--json']);
    expect(code).toBe(EXIT.OK);
    const env = JSON.parse(
      stdout.filter((c) => c.trimStart().startsWith('{')).pop()!,
    ) as { data: Record<string, unknown> };
    return { ok: true, data: env.data };
  } catch (e) {
    return { ok: false, err: e as CliError };
  }
}

function sucesso(r: Awaited<ReturnType<typeof review>>): Record<string, unknown> {
  if (!r.ok) throw new Error(`esperava sucesso: ${r.err.message}`);
  return r.data;
}

function falha(r: Awaited<ReturnType<typeof review>>): CliError {
  if (r.ok) throw new Error('esperava recusa');
  return r.err;
}

describe('cenário 8 — --approve-file sem --reviewer, fora de TTY', () => {
  it('exit 2 (usage.reviewer_required), nada aprovado — e o arquivo nem é a fonte da aprovação', async () => {
    vi.stubEnv('CI', 'true'); // contexto de agente, mesmo rodando num terminal
    await saveItems('acme', [item(1), item(2)]);
    const file = idsFile('ids.txt', 'item-01\nitem-02\n');
    const err = falha(await review(['--approve-file', file]));
    expect(err).toMatchObject({ code: EXIT.USAGE, errorCode: 'usage.reviewer_required' });
    expect(err.message).toContain('--reviewer');
    expect(err.hint).toContain('--reviewer');
    // Nada foi aprovado (nem pela fila de curadoria).
    const itens = await listItems('acme');
    expect(itens.every((i) => i.state === undefined)).toBe(true);
    expect(itens.every((i) => !isApproved(i))).toBe(true);
  });

  it('o mesmo arquivo COM --reviewer aprova os ids pela mesma lógica do --approve', async () => {
    vi.stubEnv('CI', 'true');
    await saveItems('acme', [item(1), item(2), item(3)]);
    // Um id por linha; comentários `#` e linhas em branco são ignorados.
    const file = idsFile('ids.txt', '# conferidos um a um\nitem-01\n\n  item-02  \n');
    const data = sucesso(await review(['--approve-file', file, '--reviewer', REVISORA]));
    expect(data).toMatchObject({ mode: 'review', reviewer: REVISORA, curated: 2, total: 3 });
    expect(data.reviewed).toEqual([
      { id: 'item-01', from: 'sem_estado', to: 'aprovado', contentHash: computeContentHash(item(1)) },
      { id: 'item-02', from: 'sem_estado', to: 'aprovado', contentHash: computeContentHash(item(2)) },
    ]);
    const a = (await getItem('acme', 'item-01'))!;
    const b = (await getItem('acme', 'item-02'))!;
    const c = (await getItem('acme', 'item-03'))!;
    expect(a).toMatchObject({ state: 'aprovado', reviewer: REVISORA });
    expect(b).toMatchObject({ state: 'aprovado', reviewer: REVISORA });
    expect(isApproved(a)).toBe(true);
    expect(isApproved(b)).toBe(true);
    // item-03 não estava no arquivo: segue sem estado.
    expect(c.state).toBeUndefined();
  });

  it('aceita ids separados por vírgula na mesma linha e ignora BOM', async () => {
    await saveItems('acme', [item(1), item(2)]);
    const file = idsFile('ids.csv', '\uFEFFitem-01,item-02\n');
    const data = sucesso(await review(['--approve-file', file, '--reviewer', REVISORA]));
    expect(data).toMatchObject({ curated: 2, total: 2 });
  });
});

describe('--approve-file — mesma validação "tudo ou nada" do --approve', () => {
  it('id inexistente no arquivo recusa o lote (exit 2) e NENHUM item é gravado', async () => {
    await saveItems('acme', [item(1), item(2)]);
    const file = idsFile('ids.txt', 'item-01\nnao-existe\n');
    const err = falha(await review(['--approve-file', file, '--reviewer', REVISORA]));
    expect(err).toMatchObject({ code: EXIT.USAGE, errorCode: 'library.review_invalid' });
    expect((err.details as { issues: { id: string; kind: string }[] }).issues).toEqual([
      expect.objectContaining({ id: 'nao-existe', kind: 'not_found' }),
    ]);
    expect((await getItem('acme', 'item-01'))!.state).toBeUndefined();
  });

  it('item sem gabarito no arquivo é conteúdo inválido (exit 3); nada aprovado', async () => {
    const { reference: _r, ...semGabarito } = item(1);
    void _r;
    await saveItems('acme', [semGabarito as LibraryItem, item(2)]);
    const file = idsFile('ids.txt', 'item-01\nitem-02\n');
    const err = falha(await review(['--approve-file', file, '--reviewer', REVISORA]));
    expect(err).toMatchObject({ code: EXIT.CONFIG, errorCode: 'library.review_invalid_item' });
    expect((await getItem('acme', 'item-02'))!.state).toBeUndefined();
  });

  it('id repetido no arquivo é recusado como duplicata (exit 2, nada gravado)', async () => {
    await saveItems('acme', [item(1)]);
    const file = idsFile('ids.txt', 'item-01\nitem-01\n');
    const err = falha(await review(['--approve-file', file, '--reviewer', REVISORA]));
    expect(err).toMatchObject({ code: EXIT.USAGE, errorCode: 'library.review_invalid' });
    expect((err.details as { issues: { kind: string }[] }).issues).toEqual([
      expect.objectContaining({ id: 'item-01', kind: 'duplicate' }),
    ]);
    expect((await getItem('acme', 'item-01'))!.state).toBeUndefined();
  });

  it('arquivo inexistente = uso inválido (usage.file_unreadable), nada aprovado', async () => {
    await saveItems('acme', [item(1)]);
    const err = falha(await review(['--approve-file', path.join(dir, 'nao-existe.txt'), '--reviewer', REVISORA]));
    expect(err).toMatchObject({ code: EXIT.USAGE, errorCode: 'usage.file_unreadable' });
    expect((await getItem('acme', 'item-01'))!.state).toBeUndefined();
  });

  it('arquivo sem ids (só brancos/comentários) recusa com exit 2; nada aprovado', async () => {
    await saveItems('acme', [item(1)]);
    const file = idsFile('vazio.txt', '# nada aqui\n\n   \n');
    const err = falha(await review(['--approve-file', file, '--reviewer', REVISORA]));
    expect(err).toMatchObject({ code: EXIT.USAGE, errorCode: 'usage.missing_flag_value' });
    expect((await getItem('acme', 'item-01'))!.state).toBeUndefined();
  });

  it('--approve-file + --reject funcionam no mesmo lote (cada id na sua ação)', async () => {
    await saveItems('acme', [item(1), item(2), item(3)]);
    const file = idsFile('ids.txt', 'item-01\n');
    const data = sucesso(
      await review([
        '--approve-file', file,
        '--reject', 'item-02', '--reason', 'duplicado', '--note', 'repetido',
        '--reviewer', REVISORA,
      ]),
    );
    expect(data).toMatchObject({ curated: 1, total: 3 });
    expect((await getItem('acme', 'item-01'))!.state).toBe('aprovado');
    expect((await getItem('acme', 'item-02'))!).toMatchObject({
      state: 'rejeitado',
      rejectReason: { kind: 'duplicado', note: 'repetido' },
    });
    expect((await getItem('acme', 'item-03'))!.state).toBeUndefined();
  });
});

describe('D1 ponta a ponta — importar CSV e aprovar em lote por arquivo', () => {
  it('itens importados entram SEM state e só ficam curados depois do --approve-file humano', async () => {
    const csv = path.join(dir, 'dados.csv');
    writeFileSync(
      csv,
      [
        'pergunta,resposta,contexto',
        'Qual o prazo de troca?,sim,Loja ACME',
        'Tem frete grátis?,nao,Loja ACME',
      ].join('\n'),
      'utf-8',
    );
    resetOutputState();
    stdout = [];
    await cmdLibrary([
      'add', '--profile', 'acme', '--file', csv,
      '--map', 'question=pergunta,expected=resposta,context=contexto',
      '--label-set', 'sim,nao', '--max-tokens', '200',
      '--data-dir', dir, '--json',
    ]);
    const importados = await listItems('acme');
    expect(importados).toHaveLength(2);
    expect(importados.every((i) => i.state === undefined)).toBe(true);

    // Aprovação em lote: arquivo com os ids importados + revisor humano explícito.
    const file = idsFile('ids.txt', `${importados.map((i) => i.id).join('\n')}\n`);
    const data = sucesso(await review(['--approve-file', file, '--reviewer', REVISORA]));
    expect(data).toMatchObject({ mode: 'review', curated: 2, total: 2 });
    for (const item of await listItems('acme')) {
      expect(item.state).toBe('aprovado');
      expect(item.reviewer).toBe(REVISORA);
      expect(isApproved(item)).toBe(true);
    }
  });
});
