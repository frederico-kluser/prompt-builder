// Laboratório do gate em escala (F1 do ROADMAP) — `npm run gate:lab`.
//
// Uso:
//   npm run gate:lab                        # grade de referência completa (§1: 2.000 ensaios/célula)
//   npm run gate:lab -- --jobs 4            # processos filhos em paralelo (default: CPUs − 1)
//   npm run gate:lab -- --trials 200        # grade reduzida (smoke; os critérios reprovam por MC)
//   npm run gate:lab -- --out grade.json    # grava a grade em JSON canônico (determinístico)
//   npm run gate:lab -- --update            # regrava test/fixtures/gate-lab-baseline.json (só verde)
//   npm run gate:lab -- --cell '<spec>'     # modo filho: uma célula, uma linha JSON no stdout
//
// A ESTATÍSTICA vive em `src/engine/gateLab/` (puro); este script só paraleliza
// as células em processos filhos (mesma estratégia do `stats:sim`), imprime a
// tabela no stderr e emite o resumo no stdout (PAYLOAD — sem tempos, para o
// mesmo comando gerar o mesmo JSON byte a byte).
//
// Critérios de aceite conferidos (exit 1 se algum falhar):
// - H0: promoção falsa no gate ≤ 5% + margem de Monte Carlo em toda célula;
//   "validado" falso ≤ 1% + margem;
// - reprodução da tabela §1 do ROADMAP em ±3 p.p. por célula (gate e validado);
// - cenários 1–3 da F1 (n=50 +10pp, n=400 +10pp, H0 n=800).
//
// Determinismo: cada célula tem semente derivada dos seus parâmetros; a saída
// não depende da ordem nem do paralelismo. Mesma seed → mesmo JSON, byte a byte.

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  BASELINE_TRIALS,
  baselineGrid,
  buildBaselineFixture,
  compareLabCells,
  GATE_LAB_BASELINE_SCHEMA,
  runLabCell,
  serializeBaseline,
  summarizeBaseline,
  type LabCellResult,
  type LabCellSpec,
} from '../src/engine/gateLab/index.js';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const FIXTURE_PATH = path.join(ROOT, 'test', 'fixtures', 'gate-lab-baseline.json');

async function runCellInChild(spec: LabCellSpec): Promise<LabCellResult> {
  return new Promise((resolve, reject) => {
    // Reusa os flags do loader do tsx (process.execArgv) no filho.
    const child = spawn(process.execPath, [...process.execArgv, SELF, '--cell', JSON.stringify(spec)], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`célula ${JSON.stringify(spec)} saiu com ${code}`));
      try {
        resolve(JSON.parse(out.trim().split('\n').pop()!) as LabCellResult);
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function pool<T, R>(
  items: T[],
  jobs: number,
  fn: (t: T) => Promise<R>,
  onDone: (r: R, done: number) => void,
): Promise<void> {
  let next = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      const r = await fn(items[i]);
      done += 1;
      onDone(r, done);
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, worker));
}

const pct = (x: number): string => `${(x * 100).toFixed(2)}%`;
const signedPp = (x: number | null): string => (x === null ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)}`);

/** Custo aproximado da célula (peso para o pool: as caras primeiro). */
function cellCost(c: LabCellSpec): number {
  const sel = c.n - Math.min(Math.floor(c.n / 2), Math.max(Math.round((c.holdoutRatio ?? 0.3) * c.n), 10));
  // pickWinner escala com nSel e, acima de ~70 pares, cai no Monte Carlo (10.000 permutações).
  return c.trials * sel * (sel > 70 ? 10 : 1);
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      cell: { type: 'string' },
      trials: { type: 'string' },
      jobs: { type: 'string' },
      out: { type: 'string' },
      update: { type: 'boolean', default: false },
      fixture: { type: 'string' },
    },
  });

  // Modo filho: uma célula, uma linha JSON no stdout (hub determinístico).
  if (values.cell) {
    const spec = JSON.parse(values.cell) as LabCellSpec;
    process.stdout.write(`${JSON.stringify(runLabCell(spec))}\n`);
    return 0;
  }

  let trialsOverride: number | undefined;
  if (values.trials !== undefined) {
    trialsOverride = Number(values.trials);
    if (!Number.isInteger(trialsOverride) || trialsOverride < 1) {
      console.error(`--trials inválido: ${values.trials} (inteiro ≥ 1)`);
      return 2;
    }
  }
  if (values.update && trialsOverride !== undefined) {
    console.error(
      `--update exige a grade de referência (mín. ${BASELINE_TRIALS} ensaios/célula, com os overrides documentados); ` +
        `--trials ${trialsOverride} é só para smoke e não pode regravar a fixture`,
    );
    return 2;
  }

  const cells = baselineGrid(trialsOverride);
  const jobs = Math.max(1, Number(values.jobs ?? Math.max(1, availableParallelism() - 1)));
  // Caras primeiro (termina o pool junto); o resultado é reordenado no fim.
  const order = [...cells].sort((a, b) => cellCost(b) - cellCost(a));

  console.error(
    `gate:lab — ${cells.length} células × ${trialsOverride ?? `≥${BASELINE_TRIALS}`} ensaios ` +
      `(${jobs === 1 ? 'in-process' : `${jobs} processos`}); fixed-n sobre pickWinner/reevalDecision/pairedSignificance/splitHoldout reais`,
  );
  const extra = cells.filter((c) => trialsOverride === undefined && c.trials !== BASELINE_TRIALS);
  if (extra.length) {
    console.error(
      `  células com mais ensaios que o mínimo (${BASELINE_TRIALS}): ` +
        extra.map((c) => `n=${c.n} +${c.deltaPp}pp → ${c.trials}`).join(', '),
    );
  }
  const results: LabCellResult[] = [];
  const total = order.length;
  const t0 = Date.now();
  const report = (r: LabCellResult, done: number, ms: number): void => {
    console.error(
      `[${String(done).padStart(2)}/${total}] n=${String(r.n).padStart(4)} d=${String(r.deltaPp).padStart(2)}pp  ` +
        `gate ${pct(r.pGate).padStart(7)}  reeval ${pct(r.pReeval).padStart(7)}  validado ${pct(r.pValidated).padStart(7)}  ` +
        `n usado ${r.meanNUsed.toFixed(1)}  viés ${signedPp(r.biasReportedPp).padStart(6)}pp  ${(ms / 1000).toFixed(1)}s`,
    );
  };
  let doneCount = 0;
  if (jobs === 1) {
    for (const spec of order) {
      const tCell = performance.now();
      const r = runLabCell(spec);
      results.push(r);
      doneCount += 1;
      report(r, doneCount, performance.now() - tCell);
    }
  } else {
    await pool(order, jobs, runCellInChild, (r, done) => {
      results.push(r);
      doneCount = done;
      // O tempo do filho não entra no payload; aqui é só progresso no stderr.
      report(r, done, (Date.now() - t0) / doneCount);
    });
  }
  results.sort(compareLabCells);

  const fixture = buildBaselineFixture(results);
  const summary = summarizeBaseline(results);
  const ok = summary.h0.ok && summary.table.ok && summary.scenarios.ok;
  const elapsed = ((Date.now() - t0) / 1000).toFixed(0);

  // --- Relatório legível no stderr -----------------------------------------
  console.error('');
  console.error(`tempo total: ${elapsed}s`);
  const h0Cells = results.filter((c) => c.h0);
  console.error(
    `H0 — promoção falsa no gate: máx ${pct(summary.maxFalsePromotion)} (células ≤ 5% + margem MC: ${summary.h0.checked - summary.h0.failures.filter((f) => f.metric === 'falsePromotion').length}/${summary.h0.checked}); ` +
      `validado falso máx ${pct(summary.maxFalseValidated)}`,
  );
  for (const f of summary.h0.failures) {
    console.error(`  H0 fora: n=${f.n} d=${f.deltaPp} ${f.metric} observado=${pct(f.observed)} limite=${pct(f.limit)}`);
  }
  console.error(
    `Tabela §1 (ROADMAP) — ±${summary.table.tolerancePp} p.p. por célula (sem margem; critério da F1): ` +
      `${summary.table.checked - new Set(summary.table.deviations.map((d) => `${d.n}|${d.deltaPp}`)).size}/${summary.table.checked} células ok` +
      `${summary.table.missing.length ? `; ausentes: ${summary.table.missing.map((m) => `${m.n}/${m.deltaPp}`).join(', ')}` : ''}`,
  );
  for (const d of summary.table.deviations) {
    console.error(
      `  tabela fora: n=${d.n} d=${d.deltaPp} ${d.metric}: observado ${d.observedPct === null ? '—' : `${d.observedPct}%`} vs alvo ${d.targetPct}% (${signedPp(d.diffPp)} p.p.)`,
    );
  }
  for (const m of summary.table.missing) console.error(`  tabela sem célula: n=${m.n} d=${m.deltaPp}`);
  console.error(
    `Cenários F1 — ${summary.scenarios.checks.filter((c) => c.ok).length}/${summary.scenarios.checks.length} ok`,
  );
  for (const c of summary.scenarios.checks) {
    console.error(`  #${c.id} ${c.ok ? 'ok' : 'FALHA'} — ${c.description}${c.reasons.length ? ` [${c.reasons.join('; ')}]` : ''}`);
  }

  // --- Saída determinística (stdout = payload; --out/--update) --------------
  if (values.out) {
    const outPath = path.resolve(process.cwd(), values.out);
    writeFileSync(outPath, serializeBaseline(fixture));
    console.error(`grade gravada em ${outPath}`);
  }
  if (values.update) {
    if (!ok) {
      console.error('recusando regravar a fixture: critérios de aceite falharam (exit 1)');
      return 1;
    }
    const fixturePath = values.fixture ? path.resolve(process.cwd(), values.fixture) : FIXTURE_PATH;
    writeFileSync(fixturePath, serializeBaseline(fixture));
    console.error(`fixture atualizada em ${fixturePath}`);
  }
  process.stdout.write(`${JSON.stringify({ schema: GATE_LAB_BASELINE_SCHEMA, ...summary })}\n`);
  if (!ok) return 1;
  // Sanidade: com a grade de referência, o número de células H0 deve ser > 0.
  if (h0Cells.length === 0) {
    console.error('grade sem células H0 — critério de erro tipo I não avaliado');
    return 1;
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(2);
  },
);
