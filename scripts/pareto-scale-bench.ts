// P3 — POOL DE PARETO EM ESCALA (`scripts/pareto-scale-bench.ts`).
//
// Roda a grade da P3 (ROADMAP §7): regimes de efeito plantado (dois efeitos em
// grupos disjuntos, um efeito, H0) × n ∈ {200, 400} × `paretoPool` ∈ {1, 3, 5}
// × `paretoCoverageSampling` ∈ {false, true} com sessões REAIS de
// `trainToCompletion` contra o gateway falso do banco P3
// (`test/support/paretoBank.ts`). Imprime a tabela no stderr, grava o fixture
// `test/fixtures/pareto-pool-baseline.json` e aplica a regra de decisão
// pré-registrada (`decideParetoArranjo`).
//
//   npx tsx scripts/pareto-scale-bench.ts                 # grade completa + grava o fixture
//   npx tsx scripts/pareto-scale-bench.ts --sessions 4    # grade reduzida (não grava)
//   npx tsx scripts/pareto-scale-bench.ts --only h0-n400-p5-cov --sessions 2   # uma célula
//   npx tsx scripts/pareto-scale-bench.ts --no-write      # não grava
//   npx tsx scripts/pareto-scale-bench.ts --jobs 1        # sem workers
//
// Células em paralelo (um processo filho por célula, como o `optimizer:bench`):
// cada worker cria o próprio data-dir temporário; a semente da sessão NÃO
// depende do arranjo (pool/cobertura), então os seis arranjos comparam as
// MESMAS sessões indexadas — o resultado é o mesmo em qualquer ordem/paralelismo.
//
// Exit 1 se algum critério de aceite da P3 falhar (H0 > 5% em qualquer arranjo,
// ou fixture inconsistente).

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  baselineFromParetoResult,
  decideParetoArranjo,
  PARETO_BANK_FALSE_PROMOTION_LIMIT,
  PARETO_BANK_FULL_SESSIONS,
  PARETO_BANK_FULL_SESSIONS_H0,
  PARETO_BANK_REDUCED_SESSIONS,
  PARETO_BANK_SEED,
  paretoBenchGrid,
  paretoCellKey,
  runParetoBench,
  type ParetoBenchResult,
  type ParetoCell,
  type ParetoCellMetrics,
} from '../test/support/paretoBank.js';

const SELF = fileURLToPath(import.meta.url);
const BASELINE_PATH = fileURLToPath(new URL('../test/fixtures/pareto-pool-baseline.json', import.meta.url));

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const num = (x: number | null, digits = 2): string => (x === null ? '—' : x.toFixed(digits));

function parseOnly(raw: string | undefined): ParetoCell[] | undefined {
  if (!raw) return undefined;
  const cell = paretoBenchGrid().find((c) => paretoCellKey(c) === raw.trim());
  if (!cell) {
    throw new Error(
      `--only: célula "${raw}" fora da grade (ex.: h0-n400-p5-cov; grade: ${paretoBenchGrid().map(paretoCellKey).join(', ')})`,
    );
  }
  return [cell];
}

function table(cells: readonly ParetoCellMetrics[]): string {
  const head =
    'célula                       sessões  descoberta  parcial  prom.falsa  pool.méd  pool.dois  alertas  chamadas  iterações';
  const lines = [head, '-'.repeat(head.length)];
  for (const c of cells) {
    lines.push(
      `${paretoCellKey(c).padEnd(28)} ${String(c.sessions).padStart(7)}  ${pct(c.descoberta).padStart(9)}  ` +
        `${pct(c.descobertaParcial).padStart(7)}  ${pct(c.promocaoFalsa).padStart(9)}  ` +
        `${num(c.poolMedio).padStart(8)}  ${pct(c.poolDoisCandidatos).padStart(9)}  ` +
        `${String(c.alertasRuido).padStart(7)}  ${num(c.chamadas, 1).padStart(8)}  ${num(c.iteracoesExecutadas).padStart(9)}`,
    );
  }
  return lines.join('\n');
}

interface WorkerResult {
  cell: ParetoCell;
  full: ParetoCellMetrics;
  reduced: ParetoCellMetrics | null;
}

async function runWorkerCell(
  cell: ParetoCell,
  opts: {
    sessions: number;
    sessionsH0: number;
    reduced: number;
    seed?: number;
  },
): Promise<number> {
  const result = await runParetoBench({
    sessionsPerCell: opts.sessions,
    sessionsH0: opts.sessionsH0,
    reducedSessions: opts.reduced,
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    cells: [cell],
  });
  const out: WorkerResult = { cell, full: result.cells[0], reduced: result.reduced[0] ?? null };
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return 0;
}

function runWorker(cell: ParetoCell, args: string[]): Promise<WorkerResult> {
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
      if (code !== 0) return reject(new Error(`célula ${paretoCellKey(cell)}: worker saiu com ${code}`));
      try {
        resolve(JSON.parse(out.trim().split('\n').pop()!) as WorkerResult);
      } catch (e) {
        reject(new Error(`célula ${paretoCellKey(cell)}: saída do worker inválida (${(e as Error).message})`));
      }
    });
  });
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      sessions: { type: 'string', default: String(PARETO_BANK_FULL_SESSIONS) },
      'sessions-h0': { type: 'string', default: String(PARETO_BANK_FULL_SESSIONS_H0) },
      reduced: { type: 'string', default: String(PARETO_BANK_REDUCED_SESSIONS) },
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
      'uso: npx tsx scripts/pareto-scale-bench.ts [--sessions N] [--sessions-h0 N] [--reduced N] [--seed N]\n' +
        '                                        [--only <célula>] [--jobs N] [--no-write] [--write-baseline]',
    );
    return 0;
  }
  const sessions = Math.max(1, Number(values.sessions));
  const sessionsH0 = Math.max(1, Number(values['sessions-h0']));
  const reduced = Math.max(0, Number(values.reduced ?? PARETO_BANK_REDUCED_SESSIONS));
  const seed = values.seed !== undefined ? Number(values.seed) : undefined;

  if (values['worker-cell']) {
    const cell = JSON.parse(values['worker-cell']) as ParetoCell;
    return runWorkerCell(cell, { sessions, sessionsH0, reduced, seed });
  }

  const only = parseOnly(values.only);
  const cells = only ?? paretoBenchGrid();
  const isFullGrade =
    !only &&
    sessions === PARETO_BANK_FULL_SESSIONS &&
    sessionsH0 === PARETO_BANK_FULL_SESSIONS_H0 &&
    reduced === PARETO_BANK_REDUCED_SESSIONS &&
    seed === undefined;
  const shouldWrite = !values['no-write'] && (isFullGrade || values['write-baseline']);
  if (values['write-baseline'] && cells.length !== paretoBenchGrid().length) {
    throw new Error('--write-baseline exige a grade completa (sem --only)');
  }
  const jobs = Math.max(1, Math.floor(Number(values.jobs ?? Math.min(cells.length, availableParallelism()))));
  const childArgs: string[] = [
    '--sessions',
    String(sessions),
    '--sessions-h0',
    String(sessionsH0),
    '--reduced',
    String(reduced),
    ...(seed !== undefined ? ['--seed', String(seed)] : []),
    '--no-write',
  ];

  console.error(
    `pareto:scale — ${cells.length} célula(s) × ${sessions} sessão(ões)/célula (H0: ${sessionsH0})` +
      `${reduced ? `, prefixo reduzido de ${reduced}` : ''}; ${Math.min(jobs, cells.length)} worker(s)`,
  );
  const t0 = Date.now();
  let result: ParetoBenchResult;
  if (jobs > 1 && cells.length > 1) {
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
          `[${finished}/${cells.length}] ${paretoCellKey(cell)} concluída em ${((Date.now() - tCell) / 1000).toFixed(1)}s` +
            ` — descoberta ${pct(r.full.descoberta)}, prom.falsa ${pct(r.full.promocaoFalsa)}, ` +
            `chamadas ${num(r.full.chamadas, 1)}`,
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(jobs, cells.length) }, () => worker()));
    result = {
      seed: seed ?? PARETO_BANK_SEED,
      sessionsPerCell: sessions,
      sessionsH0,
      reducedSessions: reduced,
      cells: done.map((r) => r!.full),
      reduced: done.map((r) => r!.reduced).filter((r): r is ParetoCellMetrics => r !== null),
    };
  } else {
    result = await runParetoBench({
      sessionsPerCell: sessions,
      sessionsH0,
      reducedSessions: reduced,
      ...(seed !== undefined ? { seed } : {}),
      cells,
    });
  }
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.error('');
  console.error('== grade completa ==');
  console.error(table(result.cells));
  if (result.reduced.length > 0) {
    console.error('');
    console.error(`== prefixo reduzido (${result.reduced[0]?.sessions} sessões/célula) ==`);
    console.error(table(result.reduced));
  }

  // Critérios de aceite: H0 ≤ 5% em TODOS os arranjos testados.
  let failed = 0;
  for (const c of result.cells) {
    if (c.regime !== 'h0') continue;
    const ok = c.promocaoFalsa <= PARETO_BANK_FALSE_PROMOTION_LIMIT;
    if (!ok) failed += 1;
    console.error(
      `${ok ? 'OK  ' : 'FALHA'} H0 ${paretoCellKey(c)}: promoção falsa ${pct(c.promocaoFalsa)} (limite 5%, n=${c.sessions})`,
    );
  }

  // Regra de decisão: ligar algum arranjo nos perfis rigoroso/exaustivo?
  const fullDecisao = decideParetoArranjo(result);
  if (fullDecisao.ligar) {
    console.error(`DECISÃO: LIGAR pool ${fullDecisao.arranjo?.pool}${fullDecisao.arranjo?.coverage ? ' + cobertura' : ''}`);
  } else {
    console.error('DECISÃO: NÃO ligar (mantém default pool 1)');
  }
  console.error(fullDecisao.motivo);

  const text = `${JSON.stringify(baselineFromParetoResult(result), null, 2)}\n`;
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
