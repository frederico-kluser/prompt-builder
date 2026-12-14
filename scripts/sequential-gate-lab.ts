// E2 — grade do gate sequencial com paradas pré-registradas (laboratório F1).
//
// Gera `test/fixtures/sequential-gate-baseline.json` com as medições de aceite
// da E2 (ROADMAP §7 E2):
//   • FWER sob H0 em n 100/400/1.600 × K 1/3/8 × 3 e 4 paradas (default OBF
//     calibrado na distribuição conjunta e, para auditoria, a soma de Boole);
//   • poder na última parada contra o `fixed-n` de mesmo n (células fracas);
//   • economia média de cenários com +15 pp e n=400 (seleção; e com holdout em
//     cima);
//   • viés do ganho reportado (reavaliação/holdout).
//
// Uso: npx tsx scripts/sequential-gate-lab.ts [--out <arq>]
// Determinístico por seed (mesma spec → mesmo JSON). Roda sequencial; leva
// alguns minutos. A grade AO VIVO do teste é reduzida; este fixture é a
// referência completa.

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSequentialDesign,
  runSequentialCell,
  sequentialCellSpec,
  type SequentialCellResult,
  type SequentialDesignOptions,
} from '../src/engine/gateLab/sequential.js';
import {
  createFixedNDesign,
  fixedN,
  mcMargin95,
  runLabCell,
  type LabCellResult,
} from '../src/engine/gateLab/index.js';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const FIXTURE_PATH = path.join(ROOT, 'test', 'fixtures', 'sequential-gate-baseline.json');
const SCHEMA = 'sequential-gate-baseline@1';

const H0_N = [100, 400, 1600] as const;
const H0_K = [1, 3, 8] as const;
const H0_TRIALS: Record<number, number> = { 100: 150, 400: 100, 1600: 40 };

const POWER_CELLS: Array<{ n: number; deltaPp: number; trials: number }> = [
  { n: 100, deltaPp: 10, trials: 300 },
  { n: 100, deltaPp: 15, trials: 200 },
  { n: 200, deltaPp: 5, trials: 300 },
  { n: 200, deltaPp: 10, trials: 200 },
  { n: 400, deltaPp: 5, trials: 200 },
  { n: 400, deltaPp: 10, trials: 150 },
  { n: 400, deltaPp: 15, trials: 150 },
  { n: 1600, deltaPp: 5, trials: 60 },
];

const SAVINGS_CELLS = [
  { label: 'n400-selecao', n: 400, holdoutRatio: 0, deltaPp: 15, trials: 250 },
  { label: 'n400-selecao+holdout172', n: 572, holdoutRatio: 0.3, deltaPp: 15, trials: 250 },
  { label: 'n400-total(sel280+hold120)', n: 400, holdoutRatio: 0.3, deltaPp: 15, trials: 150 },
];

const LOOK_VARIANTS: Array<{ id: '3' | '4'; rigor?: 'rigoroso' }> = [
  { id: '3' },
  { id: '4', rigor: 'rigoroso' },
];

function designOpts(id: '3' | '4', rigor?: 'rigoroso', boundary?: 'joint' | 'boole'): SequentialDesignOptions {
  return { looks: 'auto', ...(rigor ? { rigor } : {}), ...(boundary ? { boundary } : {}) };
}

function fixedFor(spec: ReturnType<typeof sequentialCellSpec>, trials: number): LabCellResult {
  return runLabCell({ ...spec, trials }, { design: fixedN });
}

async function main(): Promise<void> {
  const outArg = process.argv.indexOf('--out');
  const outPath = outArg >= 0 ? path.resolve(process.argv[outArg + 1]!) : FIXTURE_PATH;
  const t0 = Date.now();
  const log = (msg: string): void => {
    process.stderr.write(`${msg} (${((Date.now() - t0) / 1000).toFixed(1)}s)\n`);
  };
  const h0: Array<{ cell: Record<string, unknown>; joint: SequentialCellResult; boole: SequentialCellResult }> = [];
  for (const n of H0_N) {
    for (const K of H0_K) {
      for (const lv of LOOK_VARIANTS) {
        const spec = sequentialCellSpec({
          n,
          K,
          deltaPp: 0,
          looks: 'auto',
          rigor: lv.rigor,
          trials: H0_TRIALS[n]!,
        });
        const joint = runSequentialCell(spec, designOpts(lv.id, lv.rigor));
        const boole = runSequentialCell(spec, { ...designOpts(lv.id, lv.rigor), boundary: 'boole' });
        h0.push({ cell: { n, K, looks: lv.id, trials: H0_TRIALS[n]! }, joint, boole });
        log(`H0 n=${n} K=${K} looks=${lv.id}: joint=${joint.pGate} boole=${boole.pGate}`);
      }
    }
  }
  const power: Array<{
    cell: { n: number; deltaPp: number; looks: string; trials: number };
    sequential: SequentialCellResult;
    fixed: LabCellResult;
  }> = [];
  for (const c of POWER_CELLS) {
    for (const lv of LOOK_VARIANTS) {
      const spec = sequentialCellSpec({
        n: c.n,
        K: 3,
        deltaPp: c.deltaPp,
        looks: 'auto',
        rigor: lv.rigor,
        trials: c.trials,
      });
      const sequential = runSequentialCell(spec, designOpts(lv.id, lv.rigor));
      const fixed = fixedFor({ ...spec, trials: c.trials }, c.trials);
      power.push({ cell: { n: c.n, deltaPp: c.deltaPp, looks: lv.id, trials: c.trials }, sequential, fixed });
      log(`POWER n=${c.n} +${c.deltaPp} looks=${lv.id}: fixed=${fixed.pGate} seq=${sequential.pGate} loss=${((fixed.pGate - sequential.pGate) * 100).toFixed(2)}pp`);
    }
  }
  const savings: Array<{
    label: string;
    cell: { n: number; holdoutRatio: number; deltaPp: number; trials: number };
    fixed: LabCellResult;
    sequential: SequentialCellResult;
  }> = [];
  for (const c of SAVINGS_CELLS) {
    const spec = sequentialCellSpec({
      n: c.n,
      K: 3,
      deltaPp: c.deltaPp,
      looks: 'auto',
      holdoutRatio: c.holdoutRatio,
      trials: c.trials,
    });
    const sequential = runSequentialCell(spec, designOpts('3'));
    const fixed = fixedFor(spec, c.trials);
    savings.push({
      label: c.label,
      cell: { n: c.n, holdoutRatio: c.holdoutRatio, deltaPp: c.deltaPp, trials: c.trials },
      fixed,
      sequential,
    });
    log(`SAVINGS ${c.label}: fixedN=${fixed.meanNUsed} seqN=${sequential.meanNUsed} sav=${((1 - sequential.meanNUsed / fixed.meanNUsed) * 100).toFixed(1)}% bias=${sequential.biasReportedPp}`);
  }
  const fixture = {
    schema: SCHEMA,
    description:
      'Grade E2 do gate sequencial (laboratório F1): FWER H0 n 100–1600 × K 1–8 × 3–4 paradas ' +
      '(default = fronteira OBF conjunta; boole = partição de Boole para auditoria), perda de poder ' +
      'na última parada vs fixed-n, economia com +15pp/n=400 e viés do ganho reportado. ' +
      'Gerada por `npx tsx scripts/sequential-gate-lab.ts`.',
    roadmap: 'ROADMAP.md §7 E2',
    generatedBy: 'scripts/sequential-gate-lab.ts',
    h0,
    power,
    savings,
  };
  writeFileSync(outPath, `${JSON.stringify(fixture, null, 2)}\n`);
  log(`fixture gravada em ${outPath}`);
  // Resumo dos critérios (exit 1 se algum falhar).
  const fwerFails: string[] = [];
  for (const c of h0) {
    const limit = 0.05 + mcMargin95(0.05, c.cell.trials as number);
    if (c.joint.pGate > limit + 1e-12) fwerFails.push(`n=${c.cell.n} K=${c.cell.K} looks=${c.cell.looks}: ${c.joint.pGate} > ${limit.toFixed(4)}`);
  }
  const powerFails: string[] = [];
  for (const p of power) {
    const loss = p.fixed.pGate - p.sequential.pGate;
    const limit = 0.03 + mcMargin95(0.05, p.cell.trials) + mcMargin95(0.05, p.cell.trials);
    if (loss > limit + 1e-12) powerFails.push(`n=${p.cell.n} +${p.cell.deltaPp} looks=${p.cell.looks}: perda ${(loss * 100).toFixed(2)}pp`);
  }
  const savingsFails: string[] = [];
  for (const s of savings) {
    const sav = 1 - s.sequential.meanNUsed / s.fixed.meanNUsed;
    if (s.label === 'n400-selecao' && sav < 0.3) savingsFails.push(`${s.label}: economia ${(sav * 100).toFixed(1)}%`);
  }
  const biasFails: string[] = [];
  for (const s of savings) {
    if (s.sequential.biasReportedPp !== null && Math.abs(s.sequential.biasReportedPp) > 1) {
      biasFails.push(`${s.label}: viés ${s.sequential.biasReportedPp}pp`);
    }
  }
  const summary = { fwerFails, powerFails, savingsFails, biasFails };
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (fwerFails.length + powerFails.length + savingsFails.length + biasFails.length > 0) process.exit(1);
}

void main();
