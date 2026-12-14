// D5 — superfícies da auditoria de rótulos suspeitos (ROADMAP §7 D5):
//   • bloco em `runs show` (texto e `--json`), ausente sem `expected` e
//     read-only (não muda placar nem o arquivo do record);
//   • bloco em `sessions show --json` (runs da sessão agregadas);
//   • fila `library review --suspects --profile <id>` (texto/JSON), que NUNCA
//     corrige sozinha e usa o rótulo ATUAL do item;
//   • cenário 5: rótulo corrigido na biblioteca → aprovação caduca (contentHash)
//     e o item volta à fila do `library review`.
//
// Zero rede; tudo em `setDataDir` temporário.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cmdRuns, cmdSessions } from '../src/cli/commands/misc.js';
import { cmdLibrary } from '../src/cli/commands/library.js';
import { EXIT, resetOutputState, type CliError } from '../src/cli/output.js';
import { getDataDir, loadRun, saveRun, saveSession, setDataDir } from '../src/storage.js';
import { getItem, listItems, saveItems, saveProfile } from '../src/library.js';
import {
  applyItemEdit,
  computeContentHash,
  isApproved,
  markItemReviewed,
  type LibraryItem,
} from '../src/engine/libraryCore.js';
import type { RunRecord, SessionRecord, StageRecord, StageSpec } from '../src/types.js';

const NOW = '2026-12-14T00:00:00.000Z';
const REVISORA = 'Ana Revisora <ana@exemplo.pt>';
const MODELOS = ['modelo/a', 'modelo/b', 'modelo/c'] as const;

let dir = '';
let dirAnterior = '';
let homeAnterior: string | undefined;
let stdout: string[] = [];
let stderr: string[] = [];

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'pb-d5-suspects-'));
  dirAnterior = getDataDir();
  homeAnterior = process.env.PROMPT_BUILDER_HOME;
  process.env.PROMPT_BUILDER_HOME = dir;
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
  resetOutputState();
  await saveProfile({ id: 'acme', name: 'acme' });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (homeAnterior === undefined) delete process.env.PROMPT_BUILDER_HOME;
  else process.env.PROMPT_BUILDER_HOME = homeAnterior;
  setDataDir(dirAnterior);
  rmSync(dir, { recursive: true, force: true });
});

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function item(i: number, over: Partial<LibraryItem> = {}): LibraryItem {
  return {
    id: `item-${String(i).padStart(2, '0')}`,
    title: `item ${i}`,
    tier: 'mft',
    question: `Pergunta ${i}?`,
    productContext: 'Loja ACME: trocas em 30 dias.',
    maxTokens: 200,
    expected: 'B',
    labelSet: ['A', 'B', 'C'],
    origin: 'import',
    createdAt: NOW,
    ...over,
  } as LibraryItem;
}

function specDoItem(it: LibraryItem): StageSpec & { id: string } {
  return {
    id: it.id,
    question: it.question,
    productContext: it.productContext,
    maxTokens: it.maxTokens,
    tier: it.tier,
    ...(it.expected !== undefined ? { expected: it.expected } : {}),
    ...(it.labelSet !== undefined ? { labelSet: it.labelSet } : {}),
    ...(it.reference !== undefined ? { reference: it.reference } : {}),
  };
}

function resposta(modelId: string, text: string, status: 'ok' | 'error' | 'blocked' = 'ok') {
  return {
    contestantId: modelId,
    modelId,
    text,
    latencyMs: 1,
    tokensIn: 1,
    tokensOut: 1,
    costUsd: 0,
    status,
  };
}

function stageRecord(
  index: number,
  spec: StageSpec | undefined,
  respostas: ReturnType<typeof resposta>[],
): StageRecord {
  return {
    index,
    ...(spec ? { spec } : {}),
    responses: respostas,
    startedAt: NOW,
  } as unknown as StageRecord;
}

function runBase(id: string, stages: StageRecord[], over: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    status: 'finished',
    config: {
      mode: 'compare',
      theme: 'trocas',
      stages: stages.length,
      datagenModelId: 'fake/gen',
      judgeModelIds: ['fake/judge'],
    },
    mode: 'compare',
    contestants: MODELOS.map((m) => ({ id: m, label: m, modelId: m })),
    stages,
    scoreboard: { 'modelo/a': 3, 'modelo/b': 2, 'modelo/c': 1 },
    judgeScoreByContestant: { 'modelo/a': 100, 'modelo/b': 66.7, 'modelo/c': 33.3 },
    totalCostUsd: 0,
    startedAt: NOW,
    ...over,
  } as unknown as RunRecord;
}

function runComSuspeito(id: string, it: LibraryItem): RunRecord {
  // 3 modelos respondem C a um item com expected B → suspeito FORTE.
  const stage = stageRecord(
    0,
    specDoItem(it),
    MODELOS.map((m) => resposta(m, 'C')),
  );
  return runBase(id, [stage]);
}

function runSemExpected(id: string): RunRecord {
  const stage = stageRecord(
    0,
    { question: 'Pergunta sem rótulo?', productContext: 'ctx', maxTokens: 100, reference: 'Resposta de referência.' },
    MODELOS.map((m) => resposta(m, 'qualquer coisa')),
  );
  return runBase(id, [stage]);
}

function sessaoCom(id: string, runIds: string[], over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    status: 'finished',
    config: {
      mode: 'training',
      theme: 'suporte',
      stages: 1,
      datagenModelId: 'fake/gen',
      judgeModelIds: ['fake/judge'],
      contestantModelId: 'modelo/a',
      iterations: Math.max(1, runIds.length),
    },
    runIds,
    bestPromptByIteration: [],
    totalCostUsd: 0,
    startedAt: NOW,
    ...over,
  } as unknown as SessionRecord;
}

interface Captura {
  code: number;
  stdout: string;
  stderr: string;
}

function limparCaptura(): void {
  resetOutputState();
  stdout.length = 0;
  stderr.length = 0;
}

async function executar(fn: () => Promise<number>): Promise<Captura> {
  limparCaptura();
  const code = await fn();
  return { code, stdout: stdout.join(''), stderr: stderr.join('') };
}

function ultimoJson(texto: string): Record<string, unknown> {
  const linha = texto
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .pop();
  if (!linha) throw new Error(`sem envelope JSON na saída:\n${texto}`);
  const env = JSON.parse(linha) as { data?: Record<string, unknown> };
  return env.data ?? (env as Record<string, unknown>);
}

async function executarJson(fn: () => Promise<number>): Promise<Captura & { data: Record<string, unknown> }> {
  const r = await executar(fn);
  return { ...r, data: ultimoJson(r.stdout) };
}

async function erroDe(fn: () => Promise<number>): Promise<CliError> {
  limparCaptura();
  try {
    await fn();
  } catch (e) {
    return e as CliError;
  }
  throw new Error('esperava recusa (CliError)');
}

const cli = (argv: string[]): string[] => [...argv, '--data-dir', dir];

// ----------------------------------------------------------------------------
// `runs show` — texto e --json
// ----------------------------------------------------------------------------

describe('runs show — bloco de rótulos suspeitos', () => {
  it('texto e --json trazem o suspeito (id, rótulo, consenso, apoio, nível)', async () => {
    const it = item(1);
    const run = runComSuspeito('run-d5-show', it);
    await saveRun(run);

    const json = await executarJson(() => cmdRuns(cli(['show', run.id, '--json'])));
    expect(json.code).toBe(EXIT.OK);
    expect(json.data.labelAudit).toMatchObject({
      scenarios: 1,
      audited: 1,
      votes: 3,
      suspects: [
        {
          id: 'item-01',
          label: 'B',
          consensus: 'C',
          support: { agree: 3, total: 3 },
          level: 'forte',
          models: [...MODELOS],
        },
      ],
    });

    const texto = await executar(() => cmdRuns(cli(['show', run.id, '--output-format', 'text'])));
    expect(texto.code).toBe(EXIT.OK);
    expect(texto.stdout).toContain('rótulos suspeitos: 1 em 1 cenário(s) com expected (1 auditado(s))');
    expect(texto.stdout).toContain(
      '[forte] item-01 — rótulo "B" → consenso "C" (apoio 3 de 3; 3 modelos: modelo/a, modelo/b, modelo/c)',
    );
    expect(texto.stdout).toMatch(/só leitura|nada foi corrigido/i);
  });

  it('SEM expected o bloco NÃO aparece (texto nem JSON)', async () => {
    const run = runSemExpected('run-d5-sem-expected');
    await saveRun(run);

    const json = await executarJson(() => cmdRuns(cli(['show', run.id, '--json'])));
    expect('labelAudit' in json.data).toBe(false);
    expect(json.data.labelAudit).toBeUndefined();

    const texto = await executar(() => cmdRuns(cli(['show', run.id, '--output-format', 'text'])));
    expect(texto.stdout).not.toContain('rótulos suspeitos');
    expect(texto.stdout).not.toContain('labelAudit');
  });

  it('com expected, mas nenhum suspeito, o bloco aparece dizendo "nenhum"', async () => {
    const it = item(1);
    const stage = stageRecord(
      0,
      specDoItem(it),
      MODELOS.map((m) => resposta(m, 'B')), // todos acertam o rótulo
    );
    const run = runBase('run-d5-sem-suspeito', [stage]);
    await saveRun(run);
    const json = await executarJson(() => cmdRuns(cli(['show', run.id, '--json'])));
    expect(json.data.labelAudit).toMatchObject({ scenarios: 1, audited: 1, suspects: [] });
    const texto = await executar(() => cmdRuns(cli(['show', run.id, '--output-format', 'text'])));
    expect(texto.stdout).toContain('rótulos suspeitos: nenhum em 1 cenário(s) com expected');
  });

  it('é SÓ LEITURA: não muda placar, judge-score nem o arquivo do record', async () => {
    const it = item(1);
    const run = runComSuspeito('run-d5-readonly', it);
    await saveRun(run);
    const arquivo = path.join(dir, 'runs', `${run.id}.json`);
    const antes = readFileSync(arquivo, 'utf-8');

    await executarJson(() => cmdRuns(cli(['show', run.id, '--json'])));
    await executar(() => cmdRuns(cli(['show', run.id, '--output-format', 'text'])));

    expect(readFileSync(arquivo, 'utf-8')).toBe(antes);
    const relido = (await loadRun(run.id))!;
    expect(relido.scoreboard).toEqual({ 'modelo/a': 3, 'modelo/b': 2, 'modelo/c': 1 });
    expect(relido.judgeScoreByContestant).toEqual({ 'modelo/a': 100, 'modelo/b': 66.7, 'modelo/c': 33.3 });
    expect(relido.stages[0]!.spec?.expected).toBe('B'); // rótulo intocado
  });
});

// ----------------------------------------------------------------------------
// `sessions show --json`
// ----------------------------------------------------------------------------

describe('sessions show --json — bloco de rótulos suspeitos', () => {
  it('agrega as respostas das runs da sessão e traz o suspeito', async () => {
    const it = item(1);
    const run = runComSuspeito('run-d5-sessao-a', it);
    await saveRun(run);
    const sessao = sessaoCom('sessao-d5-json', [run.id]);
    await saveSession(sessao);

    const json = await executarJson(() => cmdSessions(cli(['show', sessao.id, '--json'])));
    expect(json.code).toBe(EXIT.OK);
    expect(json.data.labelAudit).toMatchObject({
      scenarios: 1,
      audited: 1,
      suspects: [{ id: 'item-01', level: 'forte', consensus: 'C', support: { agree: 3, total: 3 } }],
    });
  });

  it('sessão sem expected nas runs → `labelAudit` não aparece no JSON', async () => {
    const run = runSemExpected('run-d5-sessao-sem');
    await saveRun(run);
    const sessao = sessaoCom('sessao-d5-sem-expected', [run.id]);
    await saveSession(sessao);
    const json = await executarJson(() => cmdSessions(cli(['show', sessao.id, '--json'])));
    expect('labelAudit' in json.data).toBe(false);
    expect(json.data.labelAudit).toBeUndefined();
  });

  it('agrega o MESMO cenário entre duas runs da sessão: 1 modelo em cada → 2 modelos = forte', async () => {
    const it = item(1);
    const runA = runBase('run-d5-sessao-1', [stageRecord(0, specDoItem(it), [resposta('modelo/a', 'C')])], {
      contestants: [{ id: 'modelo/a', label: 'modelo/a', modelId: 'modelo/a' }],
    });
    const runB = runBase('run-d5-sessao-2', [stageRecord(0, specDoItem(it), [resposta('modelo/b', 'C')])], {
      contestants: [{ id: 'modelo/b', label: 'modelo/b', modelId: 'modelo/b' }],
    });
    await saveRun(runA);
    await saveRun(runB);
    const sessao = sessaoCom('sessao-d5-agrega', [runA.id, runB.id]);
    await saveSession(sessao);
    const json = await executarJson(() => cmdSessions(cli(['show', sessao.id, '--json'])));
    expect(json.data.labelAudit).toMatchObject({
      scenarios: 1,
      audited: 1,
      votes: 2,
      suspects: [
        {
          id: 'item-01',
          level: 'forte',
          consensus: 'C',
          support: { agree: 2, total: 2 },
          models: ['modelo/a', 'modelo/b'],
        },
      ],
    });
  });

  it('run ausente no disco não quebra a sessão nem inventa suspeitos', async () => {
    const it = item(1);
    const run = runComSuspeito('run-d5-sessao-ok', it);
    await saveRun(run);
    const sessao = sessaoCom('sessao-d5-run-faltando', [run.id, 'run-d5-nao-existe']);
    await saveSession(sessao);
    const json = await executarJson(() => cmdSessions(cli(['show', sessao.id, '--json'])));
    expect(json.data.labelAudit).toMatchObject({
      suspects: [{ id: 'item-01', level: 'forte' }],
    });
  });
});

// ----------------------------------------------------------------------------
// `library review --suspects --profile <id>`
// ----------------------------------------------------------------------------

describe('library review --suspects --profile <id>', () => {
  it('lista a fila de suspeitos do perfil (texto e --json) e NÃO corrige nem grava nada', async () => {
    const i1 = item(1); // expected B, respostas C → suspeito
    const i2 = item(2, { expected: 'A' }); // respostas A → correto, fora da fila
    const i3 = item(3, { expected: undefined, labelSet: undefined, reference: 'Gabarito em prosa.' }); // sem expected
    await saveItems('acme', [i1, i2, i3]);
    const run = runBase('run-d5-library', [
      stageRecord(0, specDoItem(i1), MODELOS.map((m) => resposta(m, 'C'))),
      stageRecord(1, specDoItem(i2), MODELOS.map((m) => resposta(m, 'A'))),
      stageRecord(2, specDoItem(i3), MODELOS.map((m) => resposta(m, 'qualquer'))),
    ]);
    await saveRun(run);

    const itensAntes = JSON.stringify(await listItems('acme'));
    const json = await executarJson(() =>
      cmdLibrary(cli(['review', '--suspects', '--profile', 'acme', '--json'])),
    );
    expect(json.code).toBe(EXIT.OK);
    expect(json.data).toMatchObject({
      profile: 'acme',
      mode: 'suspects',
      total: 1,
      runsScanned: 1,
    });
    expect(json.data.suspects).toMatchObject([
      {
        id: 'item-01',
        label: 'B',
        consensus: 'C',
        support: { agree: 3, total: 3 },
        level: 'forte',
        models: [...MODELOS],
        approved: false,
      },
    ]);
    // Read-only: nada foi corrigido/gravado na biblioteca.
    expect(JSON.stringify(await listItems('acme'))).toBe(itensAntes);
    expect((await getItem('acme', 'item-01'))!.expected).toBe('B');

    const texto = await executar(() =>
      cmdLibrary(cli(['review', '--suspects', '--profile', 'acme'])),
    );
    expect(texto.code).toBe(EXIT.OK);
    expect(texto.stdout).toContain('rótulos suspeitos (perfil "acme"): 1 item(ns)');
    expect(texto.stdout).toContain(
      '[forte] item-01 — rótulo "B" → consenso "C" (apoio 3 de 3; 3 modelos: modelo/a, modelo/b, modelo/c)',
    );
    expect(`${texto.stdout}\n${texto.stderr}`).toMatch(/NÃO corrige sozinha|não corrige sozinha/);
  });

  it('casa o cenário pelo conteúdo quando a run antiga não tem spec.id', async () => {
    const it = item(1);
    await saveItems('acme', [it]);
    const specSemId: StageSpec = {
      question: it.question,
      productContext: it.productContext,
      maxTokens: it.maxTokens,
      expected: it.expected,
      labelSet: it.labelSet,
    };
    const run = runBase('run-d5-sem-id', [
      stageRecord(0, specSemId, MODELOS.map((m) => resposta(m, 'C'))),
    ]);
    await saveRun(run);
    const json = await executarJson(() =>
      cmdLibrary(cli(['review', '--suspects', '--profile', 'acme', '--json'])),
    );
    expect(json.data.suspects).toMatchObject([{ id: 'item-01', level: 'forte' }]);
  });

  it('não casa run de conteúdo diferente mesmo com o mesmo id (evita suspeita cruzada)', async () => {
    const it = item(1);
    await saveItems('acme', [it]);
    const outro: StageSpec & { id: string } = {
      id: it.id,
      question: 'Pergunta de outro perfil?',
      productContext: 'Outro contexto.',
      maxTokens: 200,
      expected: 'B',
      labelSet: ['A', 'B', 'C'],
    };
    const run = runBase('run-d5-outro-conteudo', [
      stageRecord(0, outro, MODELOS.map((m) => resposta(m, 'C'))),
    ]);
    await saveRun(run);
    const json = await executarJson(() =>
      cmdLibrary(cli(['review', '--suspects', '--profile', 'acme', '--json'])),
    );
    expect(json.data.total).toBe(0);
    expect(json.data.suspects).toEqual([]);
  });

  it('perfil sem itens com expected → fila vazia, exit 0 (sem ler runs à toa)', async () => {
    await saveItems('acme', [
      item(1, { expected: undefined, labelSet: undefined, reference: 'Só referência.' }),
    ]);
    const json = await executarJson(() =>
      cmdLibrary(cli(['review', '--suspects', '--profile', 'acme', '--json'])),
    );
    expect(json.code).toBe(EXIT.OK);
    expect(json.data).toMatchObject({ mode: 'suspects', total: 0, suspects: [] });
    const texto = await executar(() => cmdLibrary(cli(['review', '--suspects', '--profile', 'acme'])));
    expect(texto.code).toBe(EXIT.OK);
    expect(texto.stdout).toMatch(/nenhum rótulo suspeito|0 item\(ns\)/);
  });

  it('--suspects é só leitura: recusa combinação com ação de revisão (nada é aprovado)', async () => {
    const it = item(1);
    await saveItems('acme', [it]);
    const err = await erroDe(() =>
      cmdLibrary(cli(['review', '--suspects', '--profile', 'acme', '--approve', 'item-01', '--reviewer', REVISORA])),
    );
    expect(err).toMatchObject({ code: EXIT.USAGE });
    expect(err.errorCode).toBe('usage.invalid_flag_value');
    expect((await getItem('acme', 'item-01'))!.state).toBeUndefined();
  });
});

// ----------------------------------------------------------------------------
// Cenário 5 — aprovação que caduca em rótulo corrigido
// ----------------------------------------------------------------------------

describe('cenário 5 — rótulo corrigido na biblioteca caduca a aprovação', () => {
  it('edição pelo fluxo (applyItemEdit): estado volta a gerado, hash muda e o item volta à fila', async () => {
    const original = item(1);
    const aprovado = markItemReviewed(original, { state: 'aprovado', reviewer: REVISORA, now: NOW });
    await saveItems('acme', [aprovado]);
    expect(isApproved((await getItem('acme', 'item-01'))!)).toBe(true);

    // Antes de corrigir: o item aprovado não está na fila de curadoria.
    const antes = await executarJson(() => cmdLibrary(cli(['review', '--profile', 'acme', '--json'])));
    expect((antes.data.queue as { id: string }[]).map((q) => q.id)).not.toContain('item-01');

    // Pessoa corrige o rótulo (B → C) pelo fluxo de edição: contentHash novo,
    // aprovação antiga não cobre mais e o estado cai para `gerado`.
    const corrigido = applyItemEdit(aprovado, { expected: 'C' }, { now: NOW });
    expect(corrigido.state).toBe('gerado');
    expect(corrigido.contentHash).not.toBe(aprovado.contentHash);
    expect(corrigido.contentHash).toBe(computeContentHash(corrigido));
    expect(isApproved(corrigido)).toBe(false);
    await saveItems('acme', [corrigido]);

    const depois = await executarJson(() => cmdLibrary(cli(['review', '--profile', 'acme', '--json'])));
    expect(depois.data).toMatchObject({ mode: 'queue', curated: 0, total: 1 });
    expect(depois.data.queue).toMatchObject([{ id: 'item-01', issue: 'estado gerado' }]);
  });

  it('edição direta no JSON (estado continua aprovado): contentHash não bate e ele volta à fila', async () => {
    const aprovado = markItemReviewed(item(1), { state: 'aprovado', reviewer: REVISORA, now: NOW });
    // Edição fora do fluxo: mutate o conteúdo mantendo state/contentHash antigos.
    const editadoDireto = { ...aprovado, expected: 'C' } as LibraryItem;
    expect(isApproved(editadoDireto)).toBe(false);
    await saveItems('acme', [editadoDireto]);

    const fila = await executarJson(() => cmdLibrary(cli(['review', '--profile', 'acme', '--json'])));
    expect(fila.data).toMatchObject({ mode: 'queue', curated: 0, total: 1 });
    expect((fila.data.queue as { id: string; issue: string }[])[0]).toMatchObject({ id: 'item-01' });
    expect((fila.data.queue as { id: string; issue: string }[])[0]!.issue).toMatch(/contentHash não bate/);
  });

  it('depois da correção, a fila --suspects usa o rótulo ATUAL e o suspeito antigo some', async () => {
    const original = item(1); // expected B
    await saveItems('acme', [original]);
    // Run antiga: respostas C para o item (na época expected B) → suspeito forte.
    const run = runComSuspeito('run-d5-corrigido', original);
    await saveRun(run);
    const antes = await executarJson(() =>
      cmdLibrary(cli(['review', '--suspects', '--profile', 'acme', '--json'])),
    );
    expect(antes.data.suspects).toMatchObject([{ id: 'item-01', consensus: 'C', level: 'forte' }]);

    // Corrige o rótulo para C (o consenso das respostas): agora as respostas
    // gravadas concordam com o rótulo atual → o item sai da fila de suspeitos.
    const corrigido = applyItemEdit(markItemReviewed(original, { state: 'aprovado', reviewer: REVISORA, now: NOW }), {
      expected: 'C',
    }, { now: NOW });
    await saveItems('acme', [corrigido]);
    const depois = await executarJson(() =>
      cmdLibrary(cli(['review', '--suspects', '--profile', 'acme', '--json'])),
    );
    expect(depois.data.suspects).toEqual([]);
    expect(depois.data.total).toBe(0);
    // E a aprovação antiga caducou (item fora do estado aprovado).
    expect(isApproved((await getItem('acme', 'item-01'))!)).toBe(false);
  });
});

// ----------------------------------------------------------------------------
// Ajuda mínima do `library review --suspects` no texto do comando
// ----------------------------------------------------------------------------

describe('ajuda e descoberta', () => {
  it('`library --help` documenta --suspects (o texto mora em help.ts)', async () => {
    const help = await executar(() => cmdLibrary(['--help']));
    expect(help.code).toBe(EXIT.OK);
    expect(help.stdout).toContain('--suspects');
    // O arquivo de help não é copiado para o comando; o snapshot da ajuda
    // precisa citar a flag (atualizado junto com help.ts).
    const snapshot = path.join(process.cwd(), 'scripts', 'docs-lint.help.json');
    expect(readFileSync(snapshot, 'utf-8')).toContain('--suspects');
  });
});
