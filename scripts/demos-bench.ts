// P1 — banco de EXEMPLOS reais otimizados (`--exemplos` da V1; script próprio
// para não misturar a grade do V1).
//
// Roda a grade do banco de exemplos (braços `demos` × `fewshot`, n = 50,
// efeito de exemplos 0/+20 pp) com sessões REAIS de `trainToCompletion` contra
// o gateway falso plantado, imprime a tabela no stderr e grava a chave ADITIVA
// `exemplos` em `test/fixtures/optimizer-bench-baseline.json` (preservando
// `celulas`/`reduzido`/`falhas` de outras tasks).
//
//   npx tsx scripts/demos-bench.ts                      # grade completa (200/célula) + grava o fixture
//   npx tsx scripts/demos-bench.ts --sessions 4         # grade reduzida (não grava)
//   npx tsx scripts/demos-bench.ts --only demos-n50-e20 # uma célula (diagnóstico)
//   npx tsx scripts/demos-bench.ts --no-write           # não grava o fixture
//
// O critério de aceite é verificado no fim: `demos` descobre o efeito +20 pp
// mais vezes que `fewshot` sozinha; sob H0 a promoção falsa de `demos` fica
// dentro de 5% + margem de Monte Carlo. Exit 1 se algum critério falhar.
//
// Células em paralelo (um processo filho por célula, como o `optimizer:bench`):
// a sessão `demos` gasta ~6 candidatos × 35 cenários × 2 iterações; rodar as 4
// células em paralelo levou a grade completa (200/célula) para ~5,5 min nesta
// máquina.

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  baselineFromDemosResult,
  DEMOS_BENCH_FULL_SESSIONS,
  DEMOS_BENCH_REDUCED_SESSIONS,
  demosBenchCellKey,
  demosBenchGrid,
  falsePromotionLimit,
  OPTIMIZER_BENCH_SEED,
  round4,
  runDemosBench,
  type DemosBenchCell,
  type DemosBenchCellMetrics,
  type DemosBenchResult,
} from '../test/optimizerBenchHarness.js';

const SELF = fileURLToPath(import.meta.url);
const BASELINE_PATH = fileURLToPath(new URL('../test/fixtures/optimizer-bench-baseline.json', import.meta.url));

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const num = (x: number | null, digits = 2): string => (x === null ? '—' : x.toFixed(digits));

function parseOnly(raw: string | undefined): DemosBenchCell[] | undefined {
  if (!raw) return undefined;
  const cell = demosBenchGrid().find((c) => demosBenchCellKey(c) === raw.trim());
  if (!cell) {
    throw new Error(
      `--only: célula "${raw}" fora da grade (${demosBenchGrid().map(demosBenchCellKey).join(', ')})`,
    );
  }
  return [cell];
}

function table(cells: readonly DemosBenchCellMetrics[]): string {
    const head = 'célula             sessões  descoberta  prom.falsa  chamadas  competidor  iterações';
  const lines = [head, '-'.repeat(head.length)];
  for (const c of cells) {
    lines.push(
      `${demosBenchCellKey(c).padEnd(18)} ${String(c.sessions).padStart(7)}  ${pct(c.descoberta).padStart(9)}  ` +
        `${pct(c.promocaoFalsa).padStart(9)}  ${num(c.chamadas, 1).padStart(8)}  ` +
        `${num(c.chamadasCompetidor, 1).padStart(10)}  ${num(c.iteracoesExecutadas).padStart(9)}`,
    );
  }
  return lines.join('\n');
}

interface WorkerResult {
  cell: DemosBenchCell;
  full: DemosBenchCellMetrics;
  reduced: DemosBenchCellMetrics | null;
}

async function runWorkerCell(
  cell: DemosBenchCell,
  opts: { sessions: number; reduced: number; seed?: number },
): Promise<number> {
  const result = await runDemosBench({
    sessionsPerCell: opts.sessions,
    reducedSessions: opts.reduced,
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    cells: [cell],
  });
  const out: WorkerResult = { cell, full: result.cells[0], reduced: result.reduced[0] ?? null };
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return 0;
}

function runWorker(cell: DemosBenchCell, args: string[]): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, SELF, ...args], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`célula ${demosBenchCellKey(cell)}: worker saiu com ${code}`));
      try {
        resolve(JSON.parse(out.trim().split('\n').pop()!) as WorkerResult);
      } catch (e) {
        reject(new Error(`célula ${demosBenchCellKey(cell)}: saída do worker inválida (${(e as Error).message})`));
      }
    });
  });
}

/** Lê o fixture atual (preserva `celulas`/`reduzido`/`falhas`) e troca só `exemplos`. */
function writeExemplos(exemplos: Record<string, unknown>): void {
  let atual: Record<string, unknown> = {};
  try {
    const lido = JSON.parse(readFileSync(BASELINE_PATH, 'utf-8')) as unknown;
    if (lido && typeof lido === 'object' && !Array.isArray(lido)) atual = lido as Record<string, unknown>;
  } catch {
    atual = {};
  }
  const texto = `${JSON.stringify({ ...atual, exemplos }, null, 2)}\n`;
  writeFileSync(BASELINE_PATH, texto);
  const relido = readFileSync(BASELINE_PATH, 'utf-8');
  if (relido !== texto) throw new Error('linha de base gravada difere do texto calculado');
}

function findCell<T extends { arm: string; n: number; effectPp: number }>(
  cells: readonly T[],
  arm: string,
  n: number,
  effectPp: number,
): T | undefined {
  return cells.find((c) => c.arm === arm && c.n === n && c.effectPp === effectPp);
}

/** Critérios de aceite da P1 sobre um resultado (full ou prefixo reduzido). */
function verifyCriteria(cells: readonly DemosBenchCellMetrics[]): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  let ok = true;
  const demos20 = findCell(cells, 'demos', 50, 20);
  const fewshot20 = findCell(cells, 'fewshot', 50, 20);
  if (demos20 && fewshot20) {
    const passou = demos20.descoberta > fewshot20.descoberta;
    if (!passou) ok = false;
    lines.push(
      `${passou ? 'OK  ' : 'FALHA'} descoberta +20pp/n=50: demos ${pct(demos20.descoberta)} vs fewshot ${pct(fewshot20.descoberta)}`,
    );
  }
  const demos0 = findCell(cells, 'demos', 50, 0);
  if (demos0) {
    const limite = round4(falsePromotionLimit(demos0.sessions));
    const passou = demos0.promocaoFalsa <= limite;
    if (!passou) ok = false;
    lines.push(
      `${passou ? 'OK  ' : 'FALHA'} H0 (demos): promoção falsa ${pct(demos0.promocaoFalsa)} ` +
        `(limite 5% + margem MC = ${pct(limite)}, n=${demos0.sessions})`,
    );
  }
  return { ok, lines };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      sessions: { type: 'string', default: String(DEMOS_BENCH_FULL_SESSIONS) },
      reduced: { type: 'string', default: String(DEMOS_BENCH_REDUCED_SESSIONS) },
      seed: { type: 'string' },
      only: { type: 'string' },
      jobs: { type: 'string' },
      'worker-cell': { type: 'string' },
      'no-write': { type: 'boolean', default: false },
      'write-baseline': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    console.error(
      'uso: npx tsx scripts/demos-bench.ts [--sessions N] [--reduced N] [--seed N]\n' +
        '        [--only <arm>-n50-e<0|20>] [--jobs N] [--no-write] [--write-baseline]',
    );
    return 0;
  }
  const sessions = Math.max(1, Number(values.sessions));
  const reduced = Math.max(0, Number(values.reduced ?? DEMOS_BENCH_REDUCED_SESSIONS));
  const seed = values.seed !== undefined ? Number(values.seed) : undefined;
  if (values['worker-cell']) {
    const cell = JSON.parse(values['worker-cell']) as DemosBenchCell;
    return runWorkerCell(cell, { sessions, reduced, ...(seed !== undefined ? { seed } : {}) });
  }

  const only = parseOnly(values.only);
  const cells = only ?? demosBenchGrid();
  if (values['write-baseline'] && cells.length !== demosBenchGrid().length) {
    throw new Error('--write-baseline exige a grade completa (sem --only)');
  }
  const isFullGrade =
    !only &&
    sessions === DEMOS_BENCH_FULL_SESSIONS &&
    reduced === DEMOS_BENCH_REDUCED_SESSIONS &&
    seed === undefined;
  const shouldWrite = !values['no-write'] && (isFullGrade || values['write-baseline']);
  const jobs = Math.max(1, Math.floor(Number(values.jobs ?? Math.min(cells.length, availableParallelism()))));
  const childArgs = [
    '--sessions',
    String(sessions),
    '--reduced',
    String(reduced),
    '--no-write',
    ...(seed !== undefined ? ['--seed', String(seed)] : []),
  ];

  console.error(
    `demos-bench — ${cells.length} célula(s) × ${sessions} sessão(ões)${reduced ? ` (prefixo reduzido de ${reduced})` : ''}; ` +
      `${Math.min(jobs, cells.length)} worker(s)`,
  );
  const t0 = Date.now();
  let result: DemosBenchResult;
  if (jobs > 1 && cells.length > 1) {
    const done = new Array<WorkerResult | undefined>(cells.length);
    let next = 0;
    let finished = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = next++;
        if (i >= cells.length) return;
        const cell = cells[i]!;
        const tCell = Date.now();
        const r = await runWorker(cell, ['--worker-cell', JSON.stringify(cell), ...childArgs]);
        done[i] = r;
        finished += 1;
        console.error(
          `[${finished}/${cells.length}] ${demosBenchCellKey(cell)} em ${((Date.now() - tCell) / 1000).toFixed(1)}s ` +
            `— descoberta ${pct(r.full.descoberta)}, prom.falsa ${pct(r.full.promocaoFalsa)}`,
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(jobs, cells.length) }, () => worker()));
    result = {
      seed: seed ?? OPTIMIZER_BENCH_SEED,
      sessionsPerCell: sessions,
      reducedSessions: reduced,
      cells: done.map((r) => r!.full),
      reduced: done.map((r) => r!.reduced).filter((r): r is DemosBenchCellMetrics => r !== null),
    };
  } else {
    result = await runDemosBench({
      sessionsPerCell: sessions,
      reducedSessions: reduced,
      ...(seed !== undefined ? { seed } : {}),
      cells,
    });
  }

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.error('');
  console.error('== grade completa (banco de exemplos) ==');
  console.error(table(result.cells));
  if (result.reduced.length > 0) {
    console.error('');
    console.error(`== prefixo reduzido (${result.reduced[0]?.sessions} sessões) ==`);
    console.error(table(result.reduced));
  }

  const fullCriteria = verifyCriteria(result.cells);
  const reduCriteria = verifyCriteria(result.reduced);
  console.error('');
  console.error('== critérios de aceite (grade completa) ==');
  for (const l of fullCriteria.lines) console.error(l);
  if (result.reduced.length > 0) {
    console.error('== critérios de aceite (prefixo reduzido) ==');
    for (const l of reduCriteria.lines) console.error(l);
  }

  const exemplos = baselineFromDemosResult(result);
  const texto = `${JSON.stringify(exemplos, null, 2)}\n`;
  if (shouldWrite) {
    writeExemplos(exemplos);
    console.error(`linha de base (chave "exemplos") gravada em ${BASELINE_PATH}`);
  } else {
    console.error('linha de base NÃO gravada (use a grade completa ou --write-baseline)');
  }
  console.error(`tempo total: ${elapsed}s`);
  process.stdout.write(texto);
  return fullCriteria.ok && (result.reduced.length === 0 || reduCriteria.ok) ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(2);
  },
);
