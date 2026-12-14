// F2 — CONTRATO DE CONFIGURAÇÃO v2: reserva de nomes (campos e flags).
//
// A tarefa F2 do ROADMAP.md §7 reserva TODOS os nomes de campos/flags das
// trilhas seguintes. Nome reservado NÃO entra no schema zod, nem na doc, nem em
// ARENA_FIELD_HANDLING: é recusado ANTES do zod com `config.feature_pending`
// (exit 3), citando o caminho e a task dona — no arquivo (arena-config@1 e
// RunConfig cru), nas flags ocultas, no `--dry-run` e no MCP `start_run`.
//
// Este arquivo cobre:
//   • cada entrada de PENDING_FEATURES nos dois dialetos (arena e RunConfig);
//   • `training.candidates.sources` liberado por P1/P2 (`techniques` default |
//     `demos` | `failures`): nenhum valor é pendência e o schema aceita a lista;
//   • campos que JÁ existem seguem aceitos (autoBand, hitlBand, ...);
//   • ausência de campo novo = nenhum comportamento/estrutura nova;
//   • whitelists silenciosos (`variationConfigFrom` nos dois lados e
//     `normalizeRunRecord`) preservam os campos;
//   • CLI real (config validate, --config, flags ocultas, --dry-run) e MCP
//     real (start_run) com o MESMO código/exit;
//   • cenários 1–7 da task.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FEATURE_PENDING_CODE,
  PENDING_FEATURES,
  featurePendingMessage,
  pendingFeatureIssues,
  type PendingFeatureIssue,
} from '../src/engine/featureGate.js';
import { parseArenaConfig, CONFIG_DOC_ANNEXES } from '../src/configFile.js';
import { parseArenaConfig as parseArenaConfigWeb } from '../web/src/engine/configFile.js';
import { parseRunConfig } from '../src/runConfigSchema.js';
import { arenaConfigToRunConfig } from '../src/arenaConfig.js';
import { unknownKeyIssues, unknownKeysMessage } from '../src/configKeys.js';
import { variationConfigFrom } from '../src/trainer.js';
import { variationConfigFrom as variationConfigFromWeb } from '../web/src/engine/trainer.js';
import { normalizeRunRecord } from '../src/normalize.js';
import { pendingFlagFields } from '../src/cli/commands/run.js';
import { BUILTIN_JUDGE_SPEC } from '../src/engine/judgeSpec/index.js';
import { EXIT } from '../src/cli/output.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { callTool, type ToolCallResult } from '../src/cli/commands/mcp.js';
import type { TrainingConfig } from '../src/types.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// Roda SEMPRE o `src/` atual via tsx (nunca `dist/`): o binário compilado pode
// estar de um build anterior ao F2 e o teste é do contrato novo. No `npm test`
// o pretest compila `dist/`, mas aqui não dependemos dele.
const NODE = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const ENTRY = path.join(ROOT, 'src', 'cli', 'index.ts');
const DEAD_BASE = 'http://127.0.0.1:9/api/v1';

// ---------------------------------------------------------------------------
// Fixtures mínimas e válidas para cada dialeto
// ---------------------------------------------------------------------------

const ARENA_COMPARE: Record<string, unknown> = {
  format: 'arena-config@1',
  mode: 'compare',
  theme: 'suporte ao cliente',
  stages: 3,
  models: { datagen: 'a/datagen', judges: ['a/judge'], competitors: ['a/comp1', 'a/comp2'] },
};

const RUN_COMPARE: Record<string, unknown> = {
  mode: 'compare',
  theme: 'suporte ao cliente',
  stages: 3,
  datagenModelId: 'a/datagen',
  judgeModelIds: ['a/judge'],
  competitorModelIds: ['a/comp1', 'a/comp2'],
};

/** Copia profunda em JSON (o que o arquivo/HTTP transportariam). */
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Seta um caminho pontuado (`a.b.c`) criando objetos intermediários. */
function setPath(base: Record<string, unknown>, caminho: string, valor: unknown): Record<string, unknown> {
  const out = clone(base);
  const partes = caminho.split('.');
  let cur: Record<string, unknown> = out;
  for (const p of partes.slice(0, -1)) {
    const prox = cur[p];
    if (!prox || typeof prox !== 'object' || Array.isArray(prox)) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[partes[partes.length - 1]!] = valor;
  return out;
}

/** Valor de amostra para cada campo reservado (a forma esperada pelo roadmap). */
function valorDeAmostra(caminho: string): unknown {
  switch (caminho) {
    case 'rigor':
      return 'rigoroso';
    case 'sampling.maxScenarios':
      return 400;
    case 'sampling.targetDeltaPp':
      return 10;
    case 'sampling.looks':
      return [100, 200];
    case 'sampling.spending':
      return 'obf';
    case 'sampling.repeats':
      return 'auto';
    case 'sampling.estimator':
      return 'ppi';
    case 'scenarios.sample':
      return { size: 400, stratifyBy: 'dimensionTags', seed: 7 };
    case 'judging.decision.panel':
      return ['a/1', 'a/2'];
    case 'judging.decision.aggregation':
      return 'majority';
    case 'judging.decision.spec':
      return 'builtin@1';
    case 'judging.decision.policy':
      return 'calibrated';
    case 'judging.decision.shadow':
      return 'pipeline';
    case 'judging.decision.shadowRate':
      return 0.25;
    case 'training.candidates.perIteration':
      return 8;
    case 'training.candidates.allocation':
      return 'adaptive';
    case 'training.candidates.techniqueStats':
      return { path: 'stats.json' };
    case 'training.holdout':
      return { pinned: true, by: 'date', maxLooks: 5, strict: true };
    default:
      return 'x';
  }
}

// ---------------------------------------------------------------------------
// 1. Tabela PENDING_FEATURES: cobertura, recusa nos dois dialetos e mensagem
// ---------------------------------------------------------------------------

describe('F2 — PENDING_FEATURES cobre todos os nomes reservados do ROADMAP', () => {
  // E5 liberou `sampling.estimator` (`classic` default | `ppi` em compare/vary;
  // no treino `ppi` é recusado com `config.estimator_training_only`, exit 3):
  // não sobrou nenhum nome reservado pendente.
  const esperados: string[] = [];

  it('todos os nomes reservados do ROADMAP foram liberados (PENDING_FEATURES vazia)', () => {
    expect(Object.keys(PENDING_FEATURES)).toEqual(esperados);
    expect(Object.hasOwn(PENDING_FEATURES, 'judging.decision.spec')).toBe(false);
    expect(Object.hasOwn(PENDING_FEATURES, 'judging.decision.panel')).toBe(false);
    expect(Object.hasOwn(PENDING_FEATURES, 'judging.decision.aggregation')).toBe(false);
    // D2 liberou `sampling.maxScenarios` e `scenarios.sample`.
    expect(Object.hasOwn(PENDING_FEATURES, 'sampling.maxScenarios')).toBe(false);
    expect(Object.hasOwn(PENDING_FEATURES, 'scenarios.sample')).toBe(false);
    // E2 liberou `sampling.looks` e `sampling.spending`.
    expect(Object.hasOwn(PENDING_FEATURES, 'sampling.looks')).toBe(false);
    expect(Object.hasOwn(PENDING_FEATURES, 'sampling.spending')).toBe(false);
    // J8 liberou `judging.decision.shadow` e `judging.decision.shadowRate`.
    expect(Object.hasOwn(PENDING_FEATURES, 'judging.decision.shadow')).toBe(false);
    expect(Object.hasOwn(PENDING_FEATURES, 'judging.decision.shadowRate')).toBe(false);
    // D4 liberou `training.holdout` (`pinned`/`by`/`maxLooks`/`strict`).
    expect(Object.hasOwn(PENDING_FEATURES, 'training.holdout')).toBe(false);
    // E3 liberou `training.candidates.perIteration` (1..24; >6 liga a corrida).
    expect(Object.hasOwn(PENDING_FEATURES, 'training.candidates.perIteration')).toBe(false);
    // E1 liberou `rigor` e `sampling.targetDeltaPp` (perfis/planejador).
    expect(Object.hasOwn(PENDING_FEATURES, 'rigor')).toBe(false);
    expect(Object.hasOwn(PENDING_FEATURES, 'sampling.targetDeltaPp')).toBe(false);
    // E4 liberou `sampling.repeats` (1..5 | 'auto' em train/vary; flag `--repeats`).
    expect(Object.hasOwn(PENDING_FEATURES, 'sampling.repeats')).toBe(false);
    // J7 liberou `judging.decision.policy`.
    expect(Object.hasOwn(PENDING_FEATURES, 'judging.decision.policy')).toBe(false);
    // P4 liberou `training.candidates.allocation` e `techniqueStats`.
    expect(Object.hasOwn(PENDING_FEATURES, 'training.candidates.allocation')).toBe(false);
    expect(Object.hasOwn(PENDING_FEATURES, 'training.candidates.techniqueStats')).toBe(false);
    // E5 liberou `sampling.estimator` (compare/vary; train recusa `ppi` com code próprio).
    expect(Object.hasOwn(PENDING_FEATURES, 'sampling.estimator')).toBe(false);
    for (const chave of esperados) {
      const f = PENDING_FEATURES[chave]!;
      expect(f.task, chave).toMatch(/^[A-Z]\d+$/u);
      expect(f.expected.length, chave).toBeGreaterThan(3);
    }
  });

  it('P1/P2 — `training.candidates.sources` está liberado: nenhuma lista de fontes é pendência', () => {
    // `techniques` é o default de hoje; `demos` (P1) e `failures` (P2) foram
    // liberados — o gate não recusa mais nenhum valor de fonte.
    for (const sources of [
      ['techniques'],
      ['techniques', 'demos'],
      ['techniques', 'failures'],
      ['demos', 'failures'],
      ['techniques', 'demos', 'failures'],
      ['failures'],
      ['demos'],
    ]) {
      expect(
        pendingFeatureIssues({ training: { candidates: { sources } } }, { dialect: 'arena' }),
        sources.join(','),
      ).toEqual([]);
    }
    // A entrada por VALOR saiu de PENDING_FEATURES (não há mais pendência por valor).
    expect(Object.hasOwn(PENDING_FEATURES, 'training.candidates.sources')).toBe(false);
  });

  it('P1/P2 — schema aceita `training.candidates.sources` nos dois parsers e no RunConfig cru', () => {
    const ARENA_TRAIN = {
      format: 'arena-config@1',
      mode: 'training',
      theme: 'suporte',
      stages: 3,
      prompt: { text: 'Você é um assistente.' },
      variation: { techniques: ['cot', 'format'] },
      models: { datagen: 'a/datagen', judges: ['a/judge'], reference: 'a/ref', contestant: 'a/c' },
    };
    for (const sources of [
      ['techniques'],
      ['techniques', 'demos'],
      ['techniques', 'failures'],
      ['demos', 'failures'],
      ['techniques', 'demos', 'failures'],
      ['failures'],
    ]) {
      const arena = parseArenaConfig({ ...ARENA_TRAIN, training: { iterations: 3, candidates: { sources } } });
      expect(arena.ok, `${sources.join(',')}: ${arena.ok ? '' : arena.error}`).toBe(true);
      if (arena.ok) {
        expect(arena.config.training?.candidates?.sources).toEqual(sources);
        const conv = arenaConfigToRunConfig(arena.config);
        expect(conv.ok, conv.ok ? '' : conv.error).toBe(true);
        if (conv.ok && conv.config.mode === 'training') {
          expect(conv.config.candidates?.sources).toEqual(sources);
        }
      }
      // Espelho web do parser de arquivo aceita a mesma forma.
      const web = parseArenaConfigWeb({ ...ARENA_TRAIN, training: { iterations: 3, candidates: { sources } } });
      expect(web.ok, `${sources.join(',')} (web): ${web.ok ? '' : web.error}`).toBe(true);
    }
    // Valor de fonte fora do enum é recusado pelo schema (não vira pendência).
    expect(
      parseArenaConfig({ ...ARENA_TRAIN, training: { candidates: { sources: ['techniques', 'nao-existe'] } } }).ok,
    ).toBe(false);
    expect(
      parseArenaConfig({ ...ARENA_TRAIN, training: { candidates: { sources: [] } } }).ok,
    ).toBe(false);
    // RunConfig cru (`runConfigSchema`) também aceita e carrega o campo.
    const run = parseRunConfig({
      mode: 'training',
      theme: 'suporte',
      stages: 3,
      datagenModelId: 'a/datagen',
      judgeModelIds: ['a/judge'],
      referenceModelId: 'a/ref',
      contestantModelId: 'a/c',
      optimizerModelId: 'a/opt',
      basePrompt: 'Você é um assistente.',
      iterations: 3,
      techniqueIds: ['cot', 'format'],
      candidates: { sources: ['techniques', 'failures'] },
    });
    expect(run.ok, run.ok ? '' : run.error).toBe(true);
    if (run.ok && run.config.mode === 'training') {
      expect(run.config.candidates?.sources).toEqual(['techniques', 'failures']);
    }
  });

  it('P4 — `allocation`/`techniqueStats` liberados: schema nos dois parsers + RunConfig e doc no anexo', () => {
    expect(
      pendingFeatureIssues(
        { training: { candidates: { allocation: 'adaptive', techniqueStats: { path: 'stats.json' } } } },
        { dialect: 'arena' },
      ),
    ).toEqual([]);
    const ARENA_TRAIN = {
      format: 'arena-config@1',
      mode: 'training',
      theme: 'suporte',
      stages: 3,
      prompt: { text: 'Você é um assistente.' },
      variation: { techniques: ['cot', 'format'] },
      models: { datagen: 'a/datagen', judges: ['a/judge'], reference: 'a/ref', contestant: 'a/c' },
    };
    const candidates = { allocation: 'adaptive', techniqueStats: { path: 'stats.json' } };
    for (const [lado, parse] of [
      ['Node', parseArenaConfig],
      ['SPA', parseArenaConfigWeb],
    ] as const) {
      const ok = parse({ ...ARENA_TRAIN, training: { iterations: 3, candidates } });
      expect(ok.ok, `${lado}: ${ok.ok ? '' : ok.error}`).toBe(true);
      if (ok.ok) {
        expect(ok.config.training?.candidates?.allocation).toBe('adaptive');
        expect(ok.config.training?.candidates?.techniqueStats).toEqual({ path: 'stats.json' });
        const conv = arenaConfigToRunConfig(ok.config);
        expect(conv.ok, `${lado}: ${conv.ok ? '' : conv.error}`).toBe(true);
        if (conv.ok && conv.config.mode === 'training') {
          expect(conv.config.candidates?.allocation).toBe('adaptive');
          expect(conv.config.candidates?.techniqueStats).toEqual({ path: 'stats.json' });
        }
      }
    }
    // Valores inválidos: recusados pelo schema (não por pendência).
    expect(parseArenaConfig({ ...ARENA_TRAIN, training: { candidates: { allocation: 'outra' } } }).ok).toBe(false);
    expect(parseArenaConfig({ ...ARENA_TRAIN, training: { candidates: { techniqueStats: {} } } }).ok).toBe(false);
    expect(parseArenaConfig({ ...ARENA_TRAIN, training: { candidates: { techniqueStats: { path: '' } } } }).ok).toBe(false);
    // RunConfig cru (`runConfigSchema`) também aceita e carrega os campos.
    const run = parseRunConfig({
      mode: 'training',
      theme: 'suporte',
      stages: 3,
      datagenModelId: 'a/datagen',
      judgeModelIds: ['a/judge'],
      referenceModelId: 'a/ref',
      contestantModelId: 'a/c',
      optimizerModelId: 'a/opt',
      basePrompt: 'Você é um assistente.',
      iterations: 3,
      techniqueIds: ['cot', 'format'],
      candidates,
    });
    expect(run.ok, run.ok ? '' : run.error).toBe(true);
    if (run.ok && run.config.mode === 'training') {
      expect(run.config.candidates?.allocation).toBe('adaptive');
      expect(run.config.candidates?.techniqueStats).toEqual({ path: 'stats.json' });
    }
  });

  // Cada campo reservado (e cada valor pendente) recusa nos DOIS dialetos.
  for (const [caminho, feature] of Object.entries(PENDING_FEATURES)) {
    const casos: Array<{ rotulo: string; valorArena: unknown; valorRun: unknown; valor: string; task: string }> = [];
    if (feature.values) {
      for (const [valor, spec] of Object.entries(feature.values)) {
        casos.push({
          rotulo: `${caminho}=${valor}`,
          valorArena: ['techniques', valor],
          valorRun: ['techniques', valor],
          valor,
          task: spec.task,
        });
      }
    } else {
      const valor = valorDeAmostra(caminho);
      casos.push({ rotulo: caminho, valorArena: valor, valorRun: valor, valor: '', task: feature.task });
    }

    for (const caso of casos) {
      const runPath = feature.runPath ?? caminho;

      it(`${caso.rotulo} → arena-config recusa com config.feature_pending (cita caminho e ${caso.task})`, () => {
        const cru = setPath(ARENA_COMPARE, caminho, caso.valorArena);
        for (const [lado, parse] of [
          ['Node', parseArenaConfig],
          ['SPA', parseArenaConfigWeb],
        ] as const) {
          const r = parse(cru);
          expect(r.ok, `${lado}: ${caso.rotulo}`).toBe(false);
          if (r.ok) continue;
          expect(r.code, `${lado}`).toBe(FEATURE_PENDING_CODE);
          expect(r.error).toContain(caminho);
          expect(r.error).toContain(caso.task);
          if (caso.valor) expect(r.error).toContain(caso.valor);
          expect(r.pending?.some((i) => i.path === caminho && i.task === caso.task)).toBe(true);
        }
      });

      it(`${caso.rotulo} → RunConfig cru recusa com config.feature_pending (cita ${caminho} e ${caso.task})`, () => {
        const cru = setPath(RUN_COMPARE, runPath, caso.valorRun);
        const p = parseRunConfig(cru);
        expect(p.ok).toBe(false);
        if (p.ok) return;
        expect(p.code).toBe(FEATURE_PENDING_CODE);
        expect(p.error).toContain(caminho);
        expect(p.error).toContain(caso.task);
        if (caso.valor) expect(p.error).toContain(caso.valor);
        expect(p.pending?.some((i) => i.path === caminho && i.task === caso.task)).toBe(true);
      });
    }
  }

  it('não há mais campo reservado: `sampling.estimator` chega ao zod e o treino recusa `ppi` com code próprio', () => {
    // O objeto é incompleto de propósito: sem o resto o erro é do zod, não do gate.
    const arena = parseArenaConfig({ format: 'arena-config@1', sampling: { estimator: 'ppi' } });
    expect(arena.ok).toBe(false);
    if (!arena.ok) expect(arena.code).not.toBe(FEATURE_PENDING_CODE);
    const run = parseRunConfig({ sampling: { estimator: 'ppi' } });
    expect(run.ok).toBe(false);
    if (!run.ok) expect(run.code).not.toBe(FEATURE_PENDING_CODE);
    // `train` + `estimator: 'ppi'` = exit 3 com o código estável (antes do zod).
    const treinoRun = parseRunConfig({ mode: 'training', sampling: { estimator: 'ppi' } });
    expect(treinoRun.ok).toBe(false);
    if (!treinoRun.ok) {
      expect(treinoRun.code).toBe('config.estimator_training_only');
      expect(treinoRun.error).toMatch(/ppi/u);
    }
    const treinoArena = parseArenaConfig({
      format: 'arena-config@1',
      mode: 'training',
      theme: 'suporte',
      stages: 3,
      prompt: { text: 'Você é um assistente.' },
      variation: { techniques: ['cot', 'format'] },
      models: { datagen: 'a/datagen', judges: ['a/judge'], reference: 'a/ref', contestant: 'a/c' },
      sampling: { estimator: 'ppi' },
    });
    expect(treinoArena.ok).toBe(false);
    if (!treinoArena.ok) expect(treinoArena.code).toBe('config.estimator_training_only');
    // `rigor`/`targetDeltaPp` (E1) já são LIBERADOS: sem o resto o erro é do zod.
    const arenaRigor = parseArenaConfig({ format: 'arena-config@1', rigor: 'rigoroso' });
    expect(arenaRigor.ok).toBe(false);
    if (!arenaRigor.ok) expect(arenaRigor.code).not.toBe(FEATURE_PENDING_CODE);
  });

  it('E5 — `sampling.estimator` está liberado: `ppi` em compare/vary não é pendência; no treino recusa', () => {
    const cru = { ...ARENA_COMPARE, sampling: { estimator: 'ppi' } };
    expect(pendingFeatureIssues(cru, { dialect: 'arena' })).toEqual([]);
    for (const [lado, parse] of [
      ['Node', parseArenaConfig],
      ['SPA', parseArenaConfigWeb],
    ] as const) {
      const ok = parse(cru);
      expect(ok.ok, `${lado}: ${ok.ok ? '' : ok.error}`).toBe(true);
      if (ok.ok) {
        expect(ok.config.sampling?.estimator, lado).toBe('ppi');
        const conv = arenaConfigToRunConfig(ok.config);
        expect(conv.ok, `${lado}: ${conv.ok ? '' : conv.error}`).toBe(true);
        if (conv.ok) expect(conv.config.sampling?.estimator, lado).toBe('ppi');
      }
    }
    // E4 liberou `sampling.repeats`: não cai em feature_pending.
    expect(pendingFeatureIssues({ ...ARENA_COMPARE, sampling: { repeats: 'auto' } }, { dialect: 'arena' })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. Campos que JÁ existem seguem aceitos; sem campo novo, nada muda
// ---------------------------------------------------------------------------

describe('F2 — campos existentes seguem aceitos e ausência de campo novo não muda nada', () => {
  it('cenário 5: judging.decision.autoBand/hitlBand/rubricQuestions seguem aceitos', () => {
    const arena = parseArenaConfig({
      ...ARENA_COMPARE,
      judging: {
        engine: 'decision',
        decision: { model: 'liquid/d1.3-ultra', autoBand: 0.8, hitlBand: 0.45, rubricQuestions: false },
      },
    });
    expect(arena.ok, arena.ok ? '' : arena.error).toBe(true);
    if (arena.ok) {
      expect(arena.config.judging?.decision).toMatchObject({
        model: 'liquid/d1.3-ultra',
        autoBand: 0.8,
        hitlBand: 0.45,
        rubricQuestions: false,
      });
    }
    const run = parseRunConfig({
      ...RUN_COMPARE,
      decisionJudge: { decisionModelId: 'liquid/d1.3-ultra', autoBand: 0.8, hitlBand: 0.45, rubricQuestions: false },
    });
    expect(run.ok, run.ok ? '' : run.error).toBe(true);
    if (run.ok) {
      expect((run.config as { decisionJudge?: unknown }).decisionJudge).toEqual({
        decisionModelId: 'liquid/d1.3-ultra',
        autoBand: 0.8,
        hitlBand: 0.45,
        rubricQuestions: false,
      });
    }
  });

  it('campos existentes (repeats compare, holdoutRatio, paretoPool, reflection, agent.repetitions) passam', () => {
    const arena = parseArenaConfig({
      ...ARENA_COMPARE,
      repeats: 2,
      finalists: 4,
      training: { iterations: 3, holdoutRatio: 0.3, paretoPool: 2, reflection: 'deterministic' },
    });
    expect(arena.ok, arena.ok ? '' : arena.error).toBe(true);
    const run = parseRunConfig({
      ...RUN_COMPARE,
      repeats: 3,
      judgePasses: 2,
    });
    expect(run.ok, run.ok ? '' : run.error).toBe(true);
  });

  it('cenário 1: sem campos novos, nenhuma chave reservada é criada no config parseado', () => {
    const arena = parseArenaConfig(ARENA_COMPARE);
    expect(arena.ok, arena.ok ? '' : arena.error).toBe(true);
    if (!arena.ok) return;
    for (const k of ['rigor', 'sampling', 'scenarioSample', 'candidates', 'holdout']) {
      expect(Object.hasOwn(arena.config as object, k), `arena.${k}`).toBe(false);
    }
    const run = parseRunConfig(RUN_COMPARE);
    expect(run.ok, run.ok ? '' : run.error).toBe(true);
    if (!run.ok) return;
    for (const k of ['rigor', 'sampling', 'scenarioSample', 'candidates', 'holdout']) {
      expect(Object.hasOwn(run.config as object, k), `run.${k}`).toBe(false);
    }
  });

  it('config v0.1: `rigr` continua sendo chave desconhecida do schema (cenário 3)', () => {
    const cru = { ...ARENA_COMPARE, rigr: 'rigoroso' };
    const p = parseArenaConfig(cru);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    const issues = unknownKeyIssues(cru, p.config);
    expect(issues.map((i) => i.path)).toEqual(['rigr']);
    expect(unknownKeysMessage(issues)).toMatch(/Chave\(s\) desconhecida/u);
  });

  it('CONFIG_DOC_ANNEXES lista os anexos criados por J3 (`judge.md`) e D2 (`rigor.md`)', () => {
    // A F2 nasceu vazia; a J3 criou `judge.md` para `judging.decision`; a D2
    // criou `rigor.md` para `sampling`/`scenarios.sample` (o `config.md` está
    // no teto de 20.480 bytes e não cresce).
    expect(CONFIG_DOC_ANNEXES).toContain('agent-docs/judge.md');
    expect(CONFIG_DOC_ANNEXES).toContain('agent-docs/rigor.md');
    // E1 criou `rigor-profiles.md` (o `rigor.md` está no teto de 20 KiB).
    expect(CONFIG_DOC_ANNEXES).toContain('agent-docs/rigor-profiles.md');
    // P4: `allocation.md` (alocação adaptativa de técnicas).
    expect(CONFIG_DOC_ANNEXES).toContain('agent-docs/allocation.md');
  });
});

// ---------------------------------------------------------------------------
// 3. Whitelists silenciosos: variationConfigFrom (Node + web) e normalizeRunRecord
// ---------------------------------------------------------------------------

const RESERVADOS: Pick<
  TrainingConfig,
  'rigor' | 'sampling' | 'scenarioSample' | 'candidates' | 'holdout' | 'decisionJudge'
> = {
  rigor: 'rigoroso',
  sampling: {
    maxScenarios: 400,
    targetDeltaPp: 10,
    looks: [100, 200],
    spending: 'obf',
    repeats: 'auto',
    estimator: 'ppi',
  },
  scenarioSample: { size: 400, stratifyBy: 'dimensionTags', seed: 7 },
  candidates: {
    perIteration: 8,
    sources: ['techniques', 'demos', 'failures'],
    allocation: 'adaptive',
    techniqueStats: { path: 'stats.json' },
  },
  holdout: { pinned: true, by: 'date', maxLooks: 5, strict: true },
  decisionJudge: {
    decisionModelId: 'liquid/d1.3-ultra',
    autoBand: 0.9,
    hitlBand: 0.5,
    rubricQuestions: true,
    panel: ['a/1', 'a/2', 'a/3'],
    aggregation: 'majority',
    spec: 'builtin@1',
    policy: 'calibrated',
    shadow: 'pipeline',
    shadowRate: 0.25,
  },
};

const TREINO: TrainingConfig = {
  mode: 'training',
  theme: 'suporte',
  stages: 10,
  datagenModelId: 'a/datagen',
  judgeModelIds: ['a/judge'],
  contestantModelId: 'a/contestant',
  iterations: 2,
  ...RESERVADOS,
};

describe('F2 — os dois whitelists silenciosos preservam os campos reservados', () => {
  it('variationConfigFrom (Node e web) repassa rigor/sampling/scenarioSample/candidates/holdout e decisionJudge', () => {
    for (const [lado, fn] of [
      ['Node', variationConfigFrom],
      ['web', variationConfigFromWeb],
    ] as const) {
      const v = fn(TREINO as never) as unknown as Record<string, unknown>;
      for (const k of ['rigor', 'sampling', 'scenarioSample', 'candidates', 'holdout', 'decisionJudge']) {
        expect(v[k], `${lado}.${k} engolido por variationConfigFrom`).toEqual(
          (RESERVADOS as Record<string, unknown>)[k],
        );
      }
    }
  });

  it('sem os campos novos, variationConfigFrom NÃO cria chaves reservadas (paridade com main)', () => {
    const base: TrainingConfig = {
      mode: 'training',
      theme: 'suporte',
      stages: 5,
      datagenModelId: 'a/datagen',
      judgeModelIds: ['a/judge'],
      contestantModelId: 'a/contestant',
      iterations: 2,
    };
    for (const [lado, fn] of [
      ['Node', variationConfigFrom],
      ['web', variationConfigFromWeb],
    ] as const) {
      const v = fn(base as never) as unknown as Record<string, unknown>;
      for (const k of ['rigor', 'sampling', 'scenarioSample', 'candidates', 'holdout']) {
        expect(Object.hasOwn(v, k), `${lado}.${k}`).toBe(false);
      }
    }
  });

  it('cenário 7: record salvo com os campos novos é preservado por normalizeRunRecord', () => {
    const cru = {
      id: 'run-f2-reservado',
      status: 'finished',
      mode: 'training',
      config: clone(TREINO),
      contestants: [],
      stages: [],
      scoreboard: {},
      totalCostUsd: 0,
      startedAt: '2026-12-14T00:00:00.000Z',
      finishedAt: '2026-12-14T00:00:01.000Z',
    };
    // Simula reler do disco/IndexedDB: JSON.stringify + parse e depois normalize.
    const rec = normalizeRunRecord(JSON.parse(JSON.stringify(cru)));
    const cfg = rec.config as unknown as Record<string, unknown>;
    for (const k of ['rigor', 'sampling', 'scenarioSample', 'candidates', 'holdout', 'decisionJudge']) {
      expect(cfg[k], `normalizeRunRecord perdeu config.${k}`).toEqual(
        (RESERVADOS as Record<string, unknown>)[k],
      );
    }
    // Re-normalizar um record já normalizado também preserva (idempotente).
    const rec2 = normalizeRunRecord(JSON.parse(JSON.stringify(rec)));
    expect((rec2.config as unknown as Record<string, unknown>).holdout).toEqual(RESERVADOS.holdout);
    expect((rec2.config as unknown as Record<string, unknown>).decisionJudge).toEqual(RESERVADOS.decisionJudge);
  });
});

// ---------------------------------------------------------------------------
// 4. Flags ocultas: mapeiam para os mesmos campos e caem na mesma recusa
// ---------------------------------------------------------------------------

const FLAGS_E1_LIBERADAS: Array<{ flag: string; valor: string; campo: 'rigor' | 'targetDeltaPp'; esperado: unknown }> = [
  { flag: '--rigor', valor: 'rigoroso', campo: 'rigor', esperado: 'rigoroso' },
  { flag: '--target-delta', valor: '10', campo: 'targetDeltaPp', esperado: 10 },
];

describe('E1 — `--rigor`/`--target-delta` liberadas: help, campos e recusa de uso (exit 2)', () => {
  it('pendingFlagFields mapeia as flags liberadas para rigor/sampling.targetDeltaPp (sem pendência)', () => {
    for (const { flag, valor, campo, esperado } of FLAGS_E1_LIBERADAS) {
      const nome = flag.replace(/^--/u, '');
      const campos = pendingFlagFields({ [nome]: valor });
      if (campo === 'rigor') expect(campos).toEqual({ rigor: esperado });
      else expect(campos).toEqual({ sampling: { targetDeltaPp: esperado } });
      expect(pendingFeatureIssues(campos, { dialect: 'run' })).toEqual([]);
    }
    // Valor inválido = uso (exit 2), não config nem pendência.
    for (const [flag, valor] of [
      ['--rigor', 'turbo'],
      ['--target-delta', '99'],
    ] as const) {
      expect(() => pendingFlagFields({ [flag.replace(/^--/u, '')]: valor })).toThrow(/--(?:rigor|target-delta)/u);
    }
  });

  it('as flags E1 aparecem no help de compare/vary/train e do estimate', async () => {
    const { RUN_OPTIONS } = await import('../src/cli/commands/run.js');
    const help = await import('../src/cli/help.js');
    for (const { flag } of FLAGS_E1_LIBERADAS) {
      const nome = flag.replace(/^--/u, '');
      expect(Object.hasOwn(RUN_OPTIONS, nome), flag).toBe(true);
      for (const cmd of ['compare', 'vary', 'train', 'estimate']) {
        expect(help.renderCommandHelp(cmd), `${flag} em ${cmd} --help`).toContain(flag);
      }
    }
  });

  it('E1 — `--rigor`/`--target-delta` sobrescrevem o arquivo antes do parse', async () => {
    const { configFromJson } = await import('../src/cli/commands/run.js');
    const arena = {
      ...ARENA_COMPARE,
      scenarios: [{ id: 's1', question: 'q', productContext: 'c', maxTokens: 100, expected: 'ok', labelSet: ['ok', 'nao'] }],
    };
    const cfg = await configFromJson(arena, {}, { rigor: 'rigoroso', targetDeltaPp: 10 });
    expect(cfg.rigor).toBe('rigoroso');
    expect(cfg.sampling).toEqual({ targetDeltaPp: 10 });
    const cru = await configFromJson({ ...RUN_COMPARE }, {}, { rigor: 'padrao', targetDeltaPp: 15 });
    expect(cru.rigor).toBe('padrao');
    expect(cru.sampling).toEqual({ targetDeltaPp: 15 });
  });
});

describe('F2 — flags liberadas por D2/E2/E3/P4/J3 seguem aceitas no caminho das flags e do --config', () => {
  it('D2 — `--max-scenarios` liberada: aparece no help, mapeia para sampling.maxScenarios e CONFIG sobrescreve', async () => {
    const { RUN_OPTIONS, pendingFlagFields: fields, configFromJson } = await import('../src/cli/commands/run.js');
    const help = await import('../src/cli/help.js');
    expect(Object.hasOwn(RUN_OPTIONS, 'max-scenarios')).toBe(true);
    for (const cmd of ['compare', 'vary', 'train']) {
      expect(help.renderCommandHelp(cmd), `--max-scenarios em ${cmd} --help`).toContain('--max-scenarios');
    }
    expect(fields({ 'max-scenarios': '400' })).toEqual({ sampling: { maxScenarios: 400 } });
    expect(pendingFeatureIssues(fields({ 'max-scenarios': '400' }), { dialect: 'run' })).toEqual([]);
    // Com `--config`, a flag sobrescreve o campo ANTES do parse (em vez de ser
    // ignorada em silêncio): o config resultante carrega o teto.
    const cfg = await configFromJson({ ...ARENA_COMPARE }, {}, { maxScenarios: 400 });
    expect(cfg.sampling).toEqual({ maxScenarios: 400 });
  });

  it('E2 — `--looks`/`--spending` liberadas: help do treino, mapeiam para sampling e CONFIG sobrescreve', async () => {
    const { RUN_OPTIONS, pendingFlagFields: fields, configFromJson } = await import('../src/cli/commands/run.js');
    const help = await import('../src/cli/help.js');
    expect(Object.hasOwn(RUN_OPTIONS, 'looks')).toBe(true);
    expect(Object.hasOwn(RUN_OPTIONS, 'spending')).toBe(true);
    expect(help.renderCommandHelp('train')).toContain('--looks');
    expect(help.renderCommandHelp('train')).toContain('--spending');
    // compare/vary ainda não têm parada (E6): a flag não aparece no help deles.
    for (const cmd of ['compare', 'vary']) {
      expect(help.renderCommandHelp(cmd), `--looks em ${cmd} --help`).not.toContain('--looks');
      expect(help.renderCommandHelp(cmd), `--spending em ${cmd} --help`).not.toContain('--spending');
    }
    expect(fields({ looks: 'auto' })).toEqual({ sampling: { looks: 'auto' } });
    expect(fields({ looks: 'off' })).toEqual({ sampling: { looks: 'off' } });
    expect(fields({ looks: '50,100,200' })).toEqual({ sampling: { looks: [50, 100, 200] } });
    expect(fields({ spending: 'pocock' })).toEqual({ sampling: { spending: 'pocock' } });
    expect(pendingFeatureIssues(fields({ looks: [50, 100], spending: 'obf' }), { dialect: 'run' })).toEqual([]);
    // Com `--config`, as flags sobrescrevem `sampling.*` ANTES do parse.
    const arenaTreino = {
      ...ARENA_COMPARE,
      mode: 'training',
      models: {
        datagen: 'a/datagen',
        judges: ['a/judge'],
        reference: 'a/reference',
        contestant: 'a/contestant',
      },
      prompt: { text: 'Responda alfa.' },
      variation: { techniques: ['persona', 'constraints'] },
      training: { iterations: 2 },
    };
    const cfg = await configFromJson(arenaTreino, {}, { looks: [50, 100], spending: 'pocock' });
    expect(cfg.sampling).toEqual({ looks: [50, 100], spending: 'pocock' });
  });

  it('E2 — `sampling.looks`/`spending` aceitos no treino (dois parsers + RunConfig) e recusados fora dele', () => {
    const arenaTreino = {
      ...ARENA_COMPARE,
      mode: 'training',
      models: {
        datagen: 'a/datagen',
        judges: ['a/judge'],
        reference: 'a/reference',
        contestant: 'a/contestant',
      },
      prompt: { text: 'Responda alfa.' },
      training: { iterations: 2 },
      sampling: { looks: 'auto', spending: 'obf' },
    };
    for (const [lado, parse] of [
      ['Node', parseArenaConfig],
      ['SPA', parseArenaConfigWeb],
    ] as const) {
      const ok = parse(arenaTreino);
      expect(ok.ok, `${lado}: ${ok.ok ? '' : ok.error}`).toBe(true);
      if (ok.ok) expect(ok.config.sampling).toEqual({ looks: 'auto', spending: 'obf' });
      // Compare/vary: campo de ESCOPO DE MODO — o arquivo valida (o formulário
      // avisa "não se aplica ao modo") e o RunConfig sai limpo, sem as paradas.
      const compare = parse({ ...ARENA_COMPARE, sampling: { looks: 'auto' } });
      expect(compare.ok, `${lado}: ${compare.ok ? '' : compare.error}`).toBe(true);
      if (compare.ok) {
        const conv = arenaConfigToRunConfig(compare.config);
        expect(conv.ok, `${lado}: ${conv.ok ? '' : conv.error}`).toBe(true);
        if (conv.ok) expect((conv.config as { sampling?: unknown }).sampling).toBeUndefined();
      }
      // No TREINO, `spending` sem `looks` não configura nada → recusa.
      const semLooks = parse({ ...arenaTreino, sampling: { spending: 'pocock' } });
      expect(semLooks.ok).toBe(false);
      if (!semLooks.ok) expect(semLooks.code).toBe('config.spending_without_looks');
    }
    const runTreino = {
      ...RUN_COMPARE,
      mode: 'training',
      contestantModelId: 'a/contestant',
      referenceModelId: 'a/reference',
      techniqueIds: ['persona', 'constraints'],
      iterations: 2,
      basePrompt: 'Responda alfa.',
      sampling: { looks: [50, 100], spending: 'pocock' },
    };
    const run = parseRunConfig(runTreino);
    expect(run.ok, run.ok ? '' : run.error).toBe(true);
    if (run.ok) expect(run.config.sampling).toEqual({ looks: [50, 100], spending: 'pocock' });
    const runCompare = parseRunConfig({ ...RUN_COMPARE, sampling: { looks: 'auto' } });
    expect(runCompare.ok).toBe(false);
    if (!runCompare.ok) expect(runCompare.code).toBe('config.sampling_training_only');
    // `--looks` em compare/vary cai na MESMA recusa de modo (exit 3).
    const runCompareRaw = parseRunConfig({ ...RUN_COMPARE, sampling: { looks: 'auto' } });
    expect(runCompareRaw.ok).toBe(false);
  });

  it('P4 — `--technique-stats` liberada: help do treino, mapeia para candidates e CONFIG sobrescreve', async () => {
    const { RUN_OPTIONS, pendingFlagFields: fields, configFromJson } = await import('../src/cli/commands/run.js');
    const help = await import('../src/cli/help.js');
    expect(Object.hasOwn(RUN_OPTIONS, 'technique-stats')).toBe(true);
    expect(help.renderCommandHelp('train')).toContain('--technique-stats');
    // Fora do treino o help não oferece a flag (e a CLI recusa com exit 2).
    for (const cmd of ['compare', 'vary']) {
      expect(help.renderCommandHelp(cmd), `--technique-stats em ${cmd} --help`).not.toContain('--technique-stats');
    }
    expect(fields({ 'technique-stats': 'stats.json' })).toEqual({
      candidates: { techniqueStats: { path: 'stats.json' } },
    });
    expect(pendingFeatureIssues(fields({ 'technique-stats': 'stats.json' }), { dialect: 'run' })).toEqual([]);
    // Com `--config`, a flag sobrescreve `training.candidates.techniqueStats.path`
    // ANTES do parse (o caminho da flag vira absoluto; não é ignorado em silêncio).
    const arenaTreino = {
      ...ARENA_COMPARE,
      mode: 'training',
      models: {
        datagen: 'a/datagen',
        judges: ['a/judge'],
        reference: 'a/reference',
        contestant: 'a/contestant',
      },
      prompt: { text: 'Responda alfa.' },
      variation: { techniques: ['persona', 'constraints'] },
      training: { iterations: 2 },
    };
    const cfg = await configFromJson(arenaTreino, {}, { techniqueStatsPath: 'stats.json' });
    expect(cfg.mode).toBe('training');
    expect((cfg as TrainingConfig).candidates?.techniqueStats?.path).toMatch(/stats\.json$/u);
    expect(path.isAbsolute((cfg as TrainingConfig).candidates?.techniqueStats?.path ?? '')).toBe(true);
    // No ARQUIVO, o `{ path }` é relativo ao diretório do config (como o
    // `judging.decision.spec { path }`); a flag é relativa ao cwd (acima).
    const arenaComArquivo = {
      ...arenaTreino,
      training: { iterations: 2, candidates: { allocation: 'adaptive', techniqueStats: { path: 'dados/stats.json' } } },
    };
    const cfgArquivo = await configFromJson(arenaComArquivo, {}, { baseDir: path.resolve('/tmp', 'p4-cfg') });
    expect((cfgArquivo as TrainingConfig).candidates?.techniqueStats?.path).toBe(
      path.resolve('/tmp', 'p4-cfg', 'dados/stats.json'),
    );
    expect((cfgArquivo as TrainingConfig).candidates?.allocation).toBe('adaptive');
  });

  it('J3 — `judging.decision.spec` liberado: builtin@1 e objeto inline aceitos; inválido recusado citando o campo', () => {
    // Recusa de pendência sumiu (a chave saiu de PENDING_FEATURES).
    expect(pendingFeatureIssues({ judging: { decision: { spec: 'builtin@1' } } }, { dialect: 'arena' })).toEqual([]);
    const arena = parseArenaConfig({ ...ARENA_COMPARE, judging: { decision: { spec: 'builtin@1' } } });
    expect(arena.ok, arena.ok ? '' : arena.error).toBe(true);
    const web = parseArenaConfigWeb({ ...ARENA_COMPARE, judging: { decision: { spec: 'builtin@1' } } });
    expect(web.ok, web.ok ? '' : web.error).toBe(true);

    // Objeto inline (judge-spec@1) passa nos dois parsers; cópia alterada da
    // builtin@1 com opção fora do keyMap é recusada citando o campo.
    const invalido = JSON.parse(JSON.stringify(BUILTIN_JUDGE_SPEC)) as {
      id: string;
      verdict: { questions: { criteria: Record<string, unknown> }[] };
    };
    invalido.id = 'copia@1';
    invalido.verdict.questions[0].criteria.opcao_extra = { what: 'Sem mapa.' };
    const bad = parseArenaConfig({ ...ARENA_COMPARE, judging: { decision: { spec: invalido } } });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error).toMatch(/keyMap/u);
      expect(bad.error).toContain('verdict.questions');
    }
  });
});

// ---------------------------------------------------------------------------
// 5. CLI real: config validate (cenários 2, 3, 5 e 6), --config, flags, --dry-run
// ---------------------------------------------------------------------------

let base = '';
beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), 'pb-f2-gate-'));
});
afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true });
});

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

function cli(args: string[]): CliRun {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: path.join(base, 'home'),
    USERPROFILE: path.join(base, 'home'),
    PROMPT_BUILDER_HOME: path.join(base, 'home', '.prompt-builder'),
    OPENROUTER_BASE_URL: DEAD_BASE,
    NO_COLOR: '1',
  };
  delete env.OPENROUTER_API_KEY;
  const r = spawnSync(NODE, [ENTRY, ...args], { env, cwd: base, encoding: 'utf-8', timeout: 60_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function envelope(r: CliRun): {
  ok: boolean;
  command?: string;
  error?: { code: string; kind?: string; message: string; hint?: string; details?: Record<string, unknown> };
  data?: Record<string, unknown>;
} {
  return JSON.parse(r.stdout.trim().split('\n').at(-1)!) as ReturnType<typeof envelope>;
}

function grava(nome: string, json: unknown): string {
  const file = path.join(base, nome);
  writeFileSync(file, JSON.stringify(json));
  return file;
}

describe('F2 — CLI (processo real): config validate, --config, flags e --dry-run', { timeout: 180_000 }, () => {
  it('E5 — `sampling.estimator: "ppi"` em compare é LIBERADO (validate exit 0); em train → exit 3 config.estimator_training_only', () => {
    const file = grava('estimator.json', { ...ARENA_COMPARE, sampling: { estimator: 'ppi' } });
    const r = cli(['config', 'validate', file, '--json']);
    expect(r.status, r.stderr).toBe(EXIT.OK);
    expect(envelope(r).ok).toBe(true);
    const treino = grava('estimator-train.json', {
      format: 'arena-config@1',
      mode: 'training',
      theme: 'suporte',
      stages: 3,
      prompt: { text: 'Você é um assistente.' },
      variation: { techniques: ['cot', 'format'] },
      models: { datagen: 'a/datagen', judges: ['a/judge'], reference: 'a/ref', contestant: 'a/c' },
      sampling: { estimator: 'ppi' },
    });
    const rt = cli(['config', 'validate', treino, '--json']);
    expect(rt.status, rt.stderr).toBe(EXIT.CONFIG);
    const env = envelope(rt);
    expect(env.ok).toBe(false);
    expect(env.error?.code).toBe('config.estimator_training_only');
    expect(env.error?.kind).toBe('config');
    expect(env.error?.message).toMatch(/ppi/u);
    expect(env.error?.message).toMatch(/training|treino/u);
  });

  it('E1 — `rigor: "rigoroso"` sintético é LIBERADO e recusado pelo teto sintético (não feature_pending)', () => {
    const file = grava('rigor.json', {
      format: 'arena-config@1',
      mode: 'training',
      theme: 'suporte',
      stages: 3,
      rigor: 'rigoroso',
      prompt: { text: 'Você é um assistente.' },
      variation: { techniques: ['cot', 'format'] },
      models: { datagen: 'a/datagen', judges: ['a/judge'], reference: 'a/ref', contestant: 'a/c' },
    });
    const r = cli(['config', 'validate', file, '--json']);
    expect(r.status, r.stderr).toBe(EXIT.CONFIG);
    const env = envelope(r);
    expect(env.error?.code).toBe('config.synthetic_stage_cap');
    expect(env.error?.message).toMatch(/Teto sintético de 50/u);
  });

  it('cenário 3: "rigr": "rigoroso" → exit 3, config.unknown_key (como hoje)', () => {
    const file = grava('rigr.json', { ...ARENA_COMPARE, rigr: 'rigoroso' });
    const r = cli(['config', 'validate', file, '--json']);
    expect(r.status).toBe(EXIT.CONFIG);
    const env = envelope(r);
    expect(env.error?.code).toBe('config.unknown_key');
    expect(env.error?.message).toContain('rigr');
  });

  it('cenário 5: judging.decision.autoBand (campo que já existe) → exit 0, aceito', () => {
    const file = grava('auto-band.json', {
      ...ARENA_COMPARE,
      judging: { engine: 'decision', decision: { autoBand: 0.8 } },
    });
    const r = cli(['config', 'validate', file, '--json']);
    expect(r.status, r.stderr).toBe(EXIT.OK);
    expect(envelope(r).ok).toBe(true);
  });

  it("cenário 6 (P1/P2): sources ['techniques','demos'] e ['techniques','failures'] → exit 0 (liberado)", () => {
    const base = {
      format: 'arena-config@1',
      mode: 'training',
      theme: 'suporte',
      stages: 3,
      prompt: { text: 'Você é um assistente.' },
      variation: { techniques: ['cot', 'format'] },
      models: { datagen: 'a/datagen', judges: ['a/judge'], reference: 'a/ref', contestant: 'a/c' },
    };
    for (const [nome, sources] of [
      ['exemplos', ['techniques', 'demos']],
      ['falhas', ['techniques', 'failures']],
      ['so-falhas', ['failures']],
    ] as const) {
      const file = grava(`sources-${nome}.json`, {
        ...base,
        training: { iterations: 3, candidates: { sources: [...sources] } },
      });
      const r = cli(['config', 'validate', file, '--json']);
      expect(r.status, `${nome}: ${r.stderr}`).toBe(EXIT.OK);
      expect(envelope(r).ok, nome).toBe(true);
    }
    // Fonte desconhecida continua sendo erro de config (schema), não pendência.
    const invalida = grava('sources-invalida.json', {
      ...base,
      training: { iterations: 3, candidates: { sources: ['techniques', 'nao-existe'] } },
    });
    const bad = cli(['config', 'validate', invalida, '--json']);
    expect(bad.status).toBe(EXIT.CONFIG);
    expect(envelope(bad).ok).toBe(false);
  });

  it('E5 — RunConfig cru com `sampling.estimator: "ppi"` em compare é aceito; em training → exit 3 config.estimator_training_only', () => {
    const file = grava('run-estimator.json', { ...RUN_COMPARE, sampling: { estimator: 'ppi' } });
    const r = cli(['config', 'validate', file, '--json']);
    expect(r.status, r.stderr).toBe(EXIT.OK);
    expect(envelope(r).ok).toBe(true);
    const trainFile = grava('run-estimator-train.json', {
      ...RUN_COMPARE,
      mode: 'training',
      sampling: { estimator: 'ppi' },
    });
    const rt = cli(['config', 'validate', trainFile, '--json']);
    expect(rt.status, rt.stderr).toBe(EXIT.CONFIG);
    const env = envelope(rt);
    expect(env.error?.code).toBe('config.estimator_training_only');
    expect(env.error?.message).toMatch(/ppi/u);
  });

  it('E5 — `--config` com `sampling.estimator: "ppi"` NÃO cai em feature_pending (compare --dry-run segue ao pré-voo)', () => {
    const file = grava('config-estimator.json', { ...ARENA_COMPARE, sampling: { estimator: 'ppi' } });
    const r = cli(['compare', '--config', file, '--budget', '5', '--dry-run', '--json']);
    const env = envelope(r);
    expect(env.error?.code).not.toBe('config.feature_pending');
    expect(env.error?.message ?? '').not.toContain('reservado');
  });

  it('E2 (antigo cenário 4): `--looks auto` no `train --dry-run` é campo LIBERADO (não cai em feature_pending)', () => {
    const r = cli([
      'train',
      '--theme',
      'suporte',
      '--model',
      'a/contestant',
      '--judge',
      'a/judge',
      '--techniques',
      'persona,constraints',
      '--looks',
      'auto',
      '--dry-run',
      '--json',
    ]);
    const env = envelope(r);
    expect(env.error?.code).not.toBe('config.feature_pending');
    expect(env.error?.message ?? '').not.toContain('reservado');
  });

  it('E1 — `--rigor`/`--target-delta` no caminho das flags não caem em feature_pending (liberados)', () => {
    // `--rigor rigoroso` sintético chega ao plano e é recusado pelo teto
    // sintético (exit 3 config.synthetic_stage_cap) — NUNCA feature_pending.
    const r = cli(['train', '--theme', 'suporte', '--model', 'a/contestant', '--judge', 'a/judge', '--reference', 'a/ref', '--techniques', 'persona,constraints', '--rigor', 'rigoroso', '--dry-run', '--json']);
    const env = envelope(r);
    expect(env.error?.code).toBe('config.synthetic_stage_cap');
    expect(env.error?.code).not.toBe('config.feature_pending');
    // `--target-delta` sozinho também não é reservado (o erro, se houver, é outro).
    const r2 = cli(['train', '--theme', 'suporte', '--model', 'a/contestant', '--judge', 'a/judge', '--reference', 'a/ref', '--techniques', 'persona,constraints', '--target-delta', '10', '--dry-run', '--json']);
    expect(envelope(r2).error?.code).not.toBe('config.feature_pending');
  });

  it('D2 — `--max-scenarios 400` no caminho das flags não cai em feature_pending (é campo liberado)', () => {
    const r = cli(['train', '--theme', 'suporte', '--model', 'a/contestant', '--judge', 'a/judge', '--techniques', 'persona,constraints', '--max-scenarios', '400', '--dry-run', '--json']);
    expect(envelope(r).error?.code).not.toBe('config.feature_pending');
  });

  it('flags existentes (--judge-engine, --judge-decision-model) continuam aceitas no caminho das flags', () => {
    // Chega ao pré-voo (sem rede) e não cai em feature_pending; o erro, se houver, é de outro tipo.
    const r = cli([
      'train',
      '--theme',
      'suporte',
      '--model',
      'a/contestant',
      '--judge',
      'a/judge',
      '--techniques',
      'persona,constraints',
      '--judge-engine',
      'decision',
      '--judge-decision-model',
      'liquid/d1.3-ultra',
      '--dry-run',
      '--json',
    ]);
    expect(envelope(r).error?.code).not.toBe('config.feature_pending');
  });
});

// ---------------------------------------------------------------------------
// 6. MCP: start_run recusa com o mesmo código (isError estruturado)
// ---------------------------------------------------------------------------

function mcpJson(r: ToolCallResult): Record<string, unknown> {
  return JSON.parse(r.content[0]?.text ?? '{}') as Record<string, unknown>;
}

describe('F2 — MCP start_run recusa campo reservado com config.feature_pending', { timeout: 60_000 }, () => {
  const anterior = getDataDir();
  let tmp = '';
  beforeAll(() => {
    tmp = mkdtempSync(path.join(tmpdir(), 'pb-f2-mcp-'));
    setDataDir(tmp);
  });
  afterAll(() => {
    setDataDir(anterior);
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  const chamar = (args: Record<string, unknown>): Promise<ToolCallResult | null> =>
    callTool('start_run', args, async () => 'sk-or-v1-fake-key-para-teste-0000000000');

  it('E5 — arena-config@1 com `sampling.estimator: "ppi"` no treino → isError code config.estimator_training_only', async () => {
    const r = await chamar({
      config: {
        format: 'arena-config@1',
        mode: 'training',
        theme: 'suporte',
        stages: 3,
        prompt: { text: 'Você é um assistente.' },
        variation: { techniques: ['cot', 'format'] },
        models: { datagen: 'a/datagen', judges: ['a/judge'], reference: 'a/ref', contestant: 'a/c' },
        sampling: { estimator: 'ppi' },
      },
      budgetUsd: 1,
      idempotencyKey: 'f2-mcp-arena-1',
    });
    expect(r).not.toBeNull();
    expect(r!.isError).toBe(true);
    const erro = mcpJson(r!);
    expect(erro).toMatchObject({ ok: false, code: 'config.estimator_training_only' });
    expect(String(erro.error)).toMatch(/ppi/u);
  });

  it('D2 — RunConfig cru com stages 60 (datagen) → isError code config.synthetic_stage_cap (não feature_pending)', async () => {
    const r = await chamar({
      config: { ...RUN_COMPARE, stages: 60 },
      budgetUsd: 1,
      idempotencyKey: 'f2-mcp-run-1',
    });
    expect(r).not.toBeNull();
    expect(r!.isError).toBe(true);
    const erro = mcpJson(r!);
    expect(erro).toMatchObject({ ok: false, code: 'config.synthetic_stage_cap' });
    expect(String(erro.error)).toMatch(/Teto sintético de 50/u);
  });
});

// ---------------------------------------------------------------------------
// 7. API pura: mensagem e helpers exportados
// ---------------------------------------------------------------------------

describe('F2 — featureGate puro (API para as tasks donas)', () => {
  it('pendingFeatureIssues não lança em entrada não-objeto e devolve []', () => {
    for (const v of [null, undefined, 42, 'x', []]) {
      expect(pendingFeatureIssues(v)).toEqual([]);
    }
  });

  it('sem `format`, campos LIBERADOS não geram pendência em nenhum dialeto (tabela vazia)', () => {
    // E5 liberou `sampling.estimator`: não há mais pendência para detectar.
    expect(pendingFeatureIssues({ sampling: { estimator: 'ppi' } })).toEqual([]);
    expect(pendingFeatureIssues({ format: 'arena-config@1', sampling: { estimator: 'ppi' } })).toEqual([]);
    // E4 liberou `sampling.repeats` — não é mais pendência.
    expect(pendingFeatureIssues({ sampling: { repeats: 'auto' } })).toEqual([]);
    // E1 liberou `rigor`/`sampling.targetDeltaPp` — não são mais pendência.
    expect(pendingFeatureIssues({ rigor: 'padrao', sampling: { targetDeltaPp: 10 } }).map((i) => i.path)).toEqual([]);
    // D4 liberou `training.holdout` — não é mais pendência.
    expect(pendingFeatureIssues({ training: { holdout: { by: 'date' } } }).map((i) => i.path)).toEqual([]);
    expect(
      pendingFeatureIssues({ scenarios: { from: 'library', profile: 'p', sample: { size: 400 } } }).map((i) => i.path),
    ).toEqual([]); // D2 liberou `scenarios.sample`
    expect(pendingFeatureIssues({ sampling: { maxScenarios: 400 } }).map((i) => i.path)).toEqual([]);
    // E2 liberou `sampling.looks`/`sampling.spending`.
    expect(
      pendingFeatureIssues({ sampling: { looks: [100, 200], spending: 'obf' } }).map((i) => i.path),
    ).toEqual([]);
    // P1/P2 liberaram `training.candidates.sources`: nenhuma fonte é pendência.
    expect(
      pendingFeatureIssues({
        candidates: { sources: ['techniques', 'demos', 'failures'] },
      }).map((i) => i.path),
    ).toEqual([]);
    // P4 liberou `training.candidates.allocation` e `techniqueStats`.
    expect(
      pendingFeatureIssues({ candidates: { allocation: 'adaptive', techniqueStats: { path: 's.json' } } }).map((i) => i.path),
    ).toEqual([]);
    // J8 liberou `judging.decision.shadow`/`shadowRate` (não são mais pendência).
    expect(
      pendingFeatureIssues({ decisionJudge: { shadow: 'pipeline', shadowRate: 0.25 } }).map((i) => i.path),
    ).toEqual([]);
  });

  it('featurePendingMessage é PT-BR, cita caminho/task e aponta a solução', () => {
    // A tabela está vazia (todos os nomes foram liberados); o formatador segue
    // testado com uma issue sintética (o contrato do envelope não mudou).
    const issues: PendingFeatureIssue[] = [
      { path: 'sampling.estimator', task: 'E5', expected: "'classic' | 'ppi'", presentPaths: ['sampling.estimator'] },
    ];
    const msg = featurePendingMessage(issues);
    expect(msg).toContain('"sampling.estimator"');
    expect(msg).toContain('E5');
    expect(msg).toMatch(/reservado/u);
    expect(msg).toMatch(/Nada foi executado/u);
    expect(featurePendingMessage([])).toBe('');
  });

  it('a issue sintética cita o caminho concreto no dialeto lido (RunConfig) e o runPath', () => {
    const msg = featurePendingMessage([
      {
        path: 'judging.decision.policy',
        task: 'J7',
        expected: "'default' | 'calibrated' | { path }",
        presentPaths: ['decisionJudge.policy'],
        runPath: 'decisionJudge.policy',
      },
    ]);
    expect(msg).toContain('"judging.decision.policy"');
    expect(msg).toContain('decisionJudge.policy');
    expect(msg).toContain('J7');
  });
});
