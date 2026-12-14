// Banco do otimizador com efeito plantado (V1 do ROADMAP) — `npm run optimizer:bench`.
//
// Roda a grade completa (n ∈ {20, 50} × efeito da marca `cot` ∈ {0, +10, +20,
// +30} p.p.; 200 sessões por célula) com sessões REAIS de `train` contra o
// modelo falso plantado (`test/plantedLlm.ts`), imprime a tabela por célula no
// stderr e o resultado JSON determinístico no stdout.
//
//   npm run optimizer:bench                      # grade completa (200/célula) + grava a linha de base
//   npm run optimizer:bench -- --jobs 1          # tudo no processo principal (sem workers)
//   npm run optimizer:bench -- --sessions 30     # grade reduzida (não sobrescreve a linha de base)
//   npm run optimizer:bench -- --only 50x30 --sessions 1   # uma célula (diagnóstico)
//   npm run optimizer:bench -- --no-write        # não grava o fixture
//
// Saída: stdout = payload JSON (a MESMA forma do fixture da linha de base, sem
// timestamps); stderr = narração/tabela. Exit 1 se algum critério de aceite
// falhar (promoção falsa acima de 5% + margem de Monte Carlo nas células de
// efeito 0).
//
// Células em PARALELO (um processo filho por célula) porque cada `saveRun` do
// motor faz fsync de arquivo + diretório: a sessão gasta ~60% do tempo em I/O
// de persistência e o trabalho em si é pequeno. Cada célula é independente
// (semente derivada de seed × n × efeito × índice da sessão), então o resultado
// é o MESMO em qualquer ordem/paralelismo — `--jobs 1` prova.
//
// A linha de base (`test/fixtures/optimizer-bench-baseline.json`) tem DUAS
// leituras da mesma corrida determinística:
//   • `celulas`: 200 sessões por célula (grade completa);
//   • `reduzido`: as primeiras 30 sessões de cada célula — é o que o teste
//     reduzido (`test/optimizer-bench.test.ts`) reproduz e protege.

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  baselineFromResult,
  benchCellKey,
  falsePromotionLimit,
  OPTIMIZER_BENCH_FULL_SESSIONS,
  OPTIMIZER_BENCH_REDUCED_SESSIONS,
  OPTIMIZER_BENCH_SEED,
  optimizerBenchGrid,
  round4,
  runOptimizerBench,
  type BenchCell,
  type CellMetrics,
  type OptimizerBenchResult,
} from '../test/optimizerBenchHarness.js';

const SELF = fileURLToPath(import.meta.url);
const BASELINE_PATH = fileURLToPath(new URL('../test/fixtures/optimizer-bench-baseline.json', import.meta.url));

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const num = (x: number | null, digits = 2): string => (x === null ? '—' : x.toFixed(digits));

function parseOnly(raw: string | undefined): BenchCell[] | undefined {
  if (!raw) return undefined;
  const m = /^(\d+)x(\d+)$/.exec(raw.trim());
  if (!m) throw new Error(`--only espera <n>x<efeito> (ex.: 50x30); recebi "${raw}"`);
  const cell = { n: Number(m[1]), effectPp: Number(m[2]) };
  const exists = optimizerBenchGrid().some((c) => benchCellKey(c) === benchCellKey(cell));
  if (!exists) throw new Error(`--only: célula ${benchCellKey(cell)} fora da grade (n 20/50 × efeito 0/10/20/30)`);
  return [cell];
}

function table(cells: readonly CellMetrics[]): string {
  const head =
    'célula     sessões  descoberta  prom.nula  validado  it.descoberta  chamadas  reescritor  competidor  iterações';
  const lines = [head, '-'.repeat(head.length)];
  for (const c of cells) {
    lines.push(
      `${benchCellKey(c).padEnd(10)} ${String(c.sessions).padStart(7)}  ${pct(c.descoberta).padStart(9)}  ` +
        `${pct(c.promocaoNula).padStart(8)}  ${pct(c.validadoHoldout).padStart(7)}  ` +
        `${num(c.iteracoesAteDescoberta).padStart(12)}  ${num(c.chamadas, 1).padStart(8)}  ` +
        `${num(c.chamadasReescritor, 1).padStart(10)}  ${num(c.chamadasCompetidor, 1).padStart(10)}  ` +
        `${num(c.iteracoesExecutadas).padStart(9)}`,
    );
  }
  return lines.join('\n');
}

function baselineText(result: OptimizerBenchResult): string {
  return `${JSON.stringify(baselineFromResult(result), null, 2)}\n`;
}

interface WorkerResult {
  cell: BenchCell;
  full: CellMetrics;
  reduced: CellMetrics | null;
}

/** Célula em processo filho: roda as sessões da célula e devolve JSON no stdout. */
async function runWorkerCell(cell: BenchCell, opts: {
  sessions: number;
  reduced: number;
  seed?: number;
  iterations?: number;
  rewriterMode: 'map' | 'identity';
}): Promise<number> {
  const result = await runOptimizerBench({
    sessionsPerCell: opts.sessions,
    reducedSessions: opts.reduced,
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    ...(opts.iterations !== undefined ? { iterations: opts.iterations } : {}),
    cells: [cell],
    rewriterMode: opts.rewriterMode,
  });
  const out: WorkerResult = {
    cell,
    full: result.cells[0],
    reduced: result.reduced[0] ?? null,
  };
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return 0;
}

function runWorker(cell: BenchCell, args: string[]): Promise<WorkerResult> {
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
      if (code !== 0) {
        return reject(new Error(`célula ${benchCellKey(cell)}: worker saiu com ${code}`));
      }
      try {
        resolve(JSON.parse(out.trim().split('\n').pop()!) as WorkerResult);
      } catch (e) {
        reject(new Error(`célula ${benchCellKey(cell)}: saída do worker inválida (${(e as Error).message})`));
      }
    });
  });
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      sessions: { type: 'string', default: String(OPTIMIZER_BENCH_FULL_SESSIONS) },
      reduced: { type: 'string', default: String(OPTIMIZER_BENCH_REDUCED_SESSIONS) },
      seed: { type: 'string' },
      iterations: { type: 'string' },
      only: { type: 'string' },
      jobs: { type: 'string' },
      rewriter: { type: 'string', default: 'map' },
      'worker-cell': { type: 'string' },
      'no-write': { type: 'boolean', default: false },
      'write-baseline': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    console.error(
      'uso: npm run optimizer:bench [-- --sessions N] [--reduced N] [--seed N] [--only 50x30]\n' +
        '                                [--jobs N] [--rewriter map|identity] [--no-write] [--write-baseline]',
    );
    return 0;
  }
  const sessions = Math.max(1, Number(values.sessions));
  const reduced = Math.max(0, Number(values.reduced ?? OPTIMIZER_BENCH_REDUCED_SESSIONS));
  const seed = values.seed !== undefined ? Number(values.seed) : undefined;
  const iterations = values.iterations !== undefined ? Math.max(2, Number(values.iterations)) : undefined;
  const rewriterMode = values.rewriter === 'identity' ? 'identity' : 'map';
  if (values.rewriter && values.rewriter !== 'map' && values.rewriter !== 'identity') {
    throw new Error(`--rewriter espera map|identity; recebi "${values.rewriter}"`);
  }

  // Modo filho: UMA célula, resultado JSON no stdout (o pai agrega).
  if (values['worker-cell']) {
    const cell = JSON.parse(values['worker-cell']) as BenchCell;
    return runWorkerCell(cell, { sessions, reduced, seed, iterations, rewriterMode });
  }

  const only = parseOnly(values.only);
  const cells = only ?? optimizerBenchGrid();
  const allCells = optimizerBenchGrid();
  const isFullGrade =
    !only &&
    rewriterMode === 'map' &&
    sessions === OPTIMIZER_BENCH_FULL_SESSIONS &&
    reduced === OPTIMIZER_BENCH_REDUCED_SESSIONS &&
    seed === undefined &&
    iterations === undefined;
  const shouldWrite = !values['no-write'] && (isFullGrade || values['write-baseline']);
  if (values['write-baseline'] && cells.length !== allCells.length) {
    throw new Error('--write-baseline exige a grade completa (sem --only)');
  }
  const jobs = Math.max(1, Math.floor(Number(values.jobs ?? Math.min(cells.length, availableParallelism()))));
  const childArgs: string[] = [
    '--sessions',
    String(sessions),
    '--reduced',
    String(reduced),
    '--rewriter',
    rewriterMode,
    ...(seed !== undefined ? ['--seed', String(seed)] : []),
    ...(iterations !== undefined ? ['--iterations', String(iterations)] : []),
    '--no-write',
  ];

  console.error(
    `optimizer:bench — ${cells.length} célula(s) × ${sessions} sessão(ões)${reduced ? ` (prefixo reduzido de ${reduced})` : ''}; ` +
      `rewriter=${rewriterMode}${iterations ? `, iterações=${iterations}` : ''}${seed !== undefined ? `, seed=${seed}` : ''}; ` +
      `${Math.min(jobs, cells.length)} worker(s)`,
  );
  const t0 = Date.now();

  let result: OptimizerBenchResult;
  if (jobs > 1 && cells.length > 1) {
    // Pool de workers: um processo por célula, resultados ordenados pela grade.
    const done = new Array<WorkerResult | undefined>(cells.length);
    let next = 0;
    let finished = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = next++;
        if (i >= cells.length) return;
        const cell = cells[i];
        const tCell = Date.now();
        const r = await runWorker(cell, ['--worker-cell', JSON.stringify(cell), ...childArgs]);
        done[i] = r;
        finished += 1;
        console.error(
          `[${finished}/${cells.length}] ${benchCellKey(cell)} concluída em ${((Date.now() - tCell) / 1000).toFixed(1)}s` +
            ` — descoberta ${pct(r.full.descoberta)}, prom.nula ${pct(r.full.promocaoNula)}`,
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(jobs, cells.length) }, () => worker()));
    result = {
      seed: seed ?? OPTIMIZER_BENCH_SEED,
      sessionsPerCell: sessions,
      reducedSessions: reduced,
      cells: done.map((r) => r!.full),
      reduced: done.map((r) => r!.reduced).filter((r): r is CellMetrics => r !== null),
    };
  } else {
    const done = new Map<string, number>();
    result = await runOptimizerBench({
      sessionsPerCell: sessions,
      reducedSessions: reduced,
      ...(seed !== undefined ? { seed } : {}),
      ...(iterations !== undefined ? { iterations } : {}),
      cells,
      rewriterMode,
      onSession: ({ cell, sessionIndex }) => {
        const key = benchCellKey(cell);
        const n = (done.get(key) ?? 0) + 1;
        done.set(key, n);
        if (n === 1 || n % 10 === 0 || n === sessions) {
          console.error(`  ${key}: sessão ${n}/${sessions}`);
        }
      },
    });
  }
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.error('');
  console.error('== grade completa ==');
  console.error(table(result.cells));
  if (result.reduced.length > 0) {
    console.error('');
    console.error(`== prefixo reduzido (${result.reduced[0]?.sessions} sessões) ==`);
    console.error(table(result.reduced));
  }

  // Critério de aceite (promoção falsa): efeito 0 => toda promoção é falsa.
  let failed = 0;
  for (const c of result.cells) {
    if (c.effectPp !== 0) continue;
    const limit = round4(falsePromotionLimit(c.sessions));
    const ok = c.promocaoFalsa <= limit;
    if (!ok) failed += 1;
    console.error(
      `${ok ? 'OK  ' : 'FALHA'} promoção falsa ${benchCellKey(c)}: ${pct(c.promocaoFalsa)} ` +
        `(limite 5% + margem MC = ${pct(limit)}, n=${c.sessions})`,
    );
  }

  const text = baselineText(result);
  if (shouldWrite) {
    writeFileSync(BASELINE_PATH, text);
    console.error(`linha de base gravada em ${BASELINE_PATH}`);
    const lido = readFileSync(BASELINE_PATH, 'utf-8');
    if (lido !== text) {
      console.error('ERRO: linha de base gravada difere do texto calculado');
      return 1;
    }
  } else {
    console.error('linha de base NÃO gravada (use a grade completa ou --write-baseline)');
  }
  console.error(`tempo total: ${elapsed}s`);
  process.stdout.write(text);
  return failed === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(2);
  },
);
