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
//   • pendência por VALOR (`training.candidates.sources`: demos→P1, failures→P2);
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
  const esperados = [
    'rigor',
    'sampling.targetDeltaPp',
    'sampling.looks',
    'sampling.spending',
    'sampling.repeats',
    'sampling.estimator',
    'judging.decision.policy',
    'judging.decision.shadow',
    'judging.decision.shadowRate',
    'training.candidates.perIteration',
    'training.candidates.sources',
    'training.candidates.allocation',
    'training.candidates.techniqueStats',
    'training.holdout',
  ];

  it('todos os 14 nomes reservados ainda pendentes estão na tabela (spec/J6/D2 liberados)', () => {
    expect(Object.keys(PENDING_FEATURES)).toEqual(expect.arrayContaining(esperados));
    expect(Object.hasOwn(PENDING_FEATURES, 'judging.decision.spec')).toBe(false);
    expect(Object.hasOwn(PENDING_FEATURES, 'judging.decision.panel')).toBe(false);
    expect(Object.hasOwn(PENDING_FEATURES, 'judging.decision.aggregation')).toBe(false);
    // D2 liberou `sampling.maxScenarios` e `scenarios.sample`.
    expect(Object.hasOwn(PENDING_FEATURES, 'sampling.maxScenarios')).toBe(false);
    expect(Object.hasOwn(PENDING_FEATURES, 'scenarios.sample')).toBe(false);
    for (const chave of esperados) {
      const f = PENDING_FEATURES[chave]!;
      expect(f.task, chave).toMatch(/^[A-Z]\d+$/u);
      expect(f.expected.length, chave).toBeGreaterThan(3);
    }
  });

  it('pendência por VALOR: demos→P1; failures→P2; techniques isolado não acusa P1/P2', () => {
    const demos = pendingFeatureIssues(
      { training: { candidates: { sources: ['techniques', 'demos'] } } },
      { dialect: 'arena' },
    );
    expect(demos).toHaveLength(1);
    expect(demos[0]).toMatchObject({ path: 'training.candidates.sources', value: 'demos', task: 'P1' });
    const msgDemos = featurePendingMessage(demos);
    expect(msgDemos).toContain('demos');
    expect(msgDemos).toContain('P1');
    // O cenário 6 exige que SÓ `demos` seja citado (nem `techniques`, nem P2/failures).
    expect(msgDemos).not.toContain('techniques');
    expect(msgDemos).not.toContain('P2');
    expect(msgDemos).not.toContain('failures');

    const failures = pendingFeatureIssues(
      { training: { candidates: { sources: ['techniques', 'failures'] } } },
      { dialect: 'arena' },
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ path: 'training.candidates.sources', value: 'failures', task: 'P2' });
    expect(featurePendingMessage(failures)).not.toContain('demos');

    // `techniques` é o default de hoje: não é pendência por valor.
    expect(
      pendingFeatureIssues({ training: { candidates: { sources: ['techniques'] } } }, { dialect: 'arena' }),
    ).toEqual([]);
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

  it('a recusa acontece ANTES do zod (config incompleta com campo reservado ainda é feature_pending)', () => {
    const arena = parseArenaConfig({ format: 'arena-config@1', rigor: 'rigoroso' });
    expect(arena.ok).toBe(false);
    if (!arena.ok) expect(arena.code).toBe(FEATURE_PENDING_CODE);
    const run = parseRunConfig({ rigor: 'rigoroso' });
    expect(run.ok).toBe(false);
    if (!run.ok) expect(run.code).toBe(FEATURE_PENDING_CODE);
  });

  it('vários campos reservados juntos: cada um cita a própria task dona', () => {
    const cru = {
      ...ARENA_COMPARE,
      rigor: 'exaustivo',
      sampling: { looks: [100, 200], estimator: 'ppi' },
      training: { holdout: { by: 'date' } },
    };
    const issues = pendingFeatureIssues(cru, { dialect: 'arena' });
    expect(issues.map((i) => [i.path, i.task])).toEqual([
      ['rigor', 'E1'],
      ['sampling.looks', 'E2'],
      ['sampling.estimator', 'E5'],
      ['training.holdout', 'D4'],
    ]);
    const msg = featurePendingMessage(issues);
    expect(msg).toContain('E1');
    expect(msg).toContain('E2');
    expect(msg).toContain('E5');
    expect(msg).toContain('D4');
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

const FLAGS_RESERVADAS: Array<{ flag: string; valor: string; caminho: string; task: string }> = [
  { flag: '--rigor', valor: 'rigoroso', caminho: 'rigor', task: 'E1' },
  { flag: '--target-delta', valor: '10', caminho: 'sampling.targetDeltaPp', task: 'E1' },
  { flag: '--looks', valor: '100,200', caminho: 'sampling.looks', task: 'E2' },
  { flag: '--holdout-by', valor: 'date', caminho: 'training.holdout', task: 'D4' },
  { flag: '--technique-stats', valor: 'stats.json', caminho: 'training.candidates.techniqueStats', task: 'P4' },
];

describe('F2 — flags ocultas preenchem os campos reservados e caem na mesma recusa', () => {
  it('pendingFlagFields mapeia cada uma das 5 flags ainda reservadas para o caminho/task esperado', () => {
    for (const { flag, valor, caminho, task } of FLAGS_RESERVADAS) {
      const nome = flag.replace(/^--/u, '');
      const campos = pendingFlagFields({ [nome]: valor });
      const issues = pendingFeatureIssues(campos, { dialect: 'run' });
      expect(issues, flag).toHaveLength(1);
      expect(issues[0], flag).toMatchObject({ path: caminho, task, flag });
      const msg = featurePendingMessage(issues);
      expect(msg, flag).toContain(caminho);
      expect(msg, flag).toContain(task);
      expect(msg, flag).toContain(flag);
    }
  });

  it('as 5 flags reservadas existem em RUN_OPTIONS, mas NÃO no help nem no config example', async () => {
    const { RUN_OPTIONS } = await import('../src/cli/commands/run.js');
    const help = await import('../src/cli/help.js');
    for (const { flag } of FLAGS_RESERVADAS) {
      const nome = flag.replace(/^--/u, '');
      expect(Object.hasOwn(RUN_OPTIONS, nome), flag).toBe(true);
      // O help por comando é estático; a flag oculta não aparece em nenhum.
      for (const cmd of ['compare', 'vary', 'train']) {
        expect(help.renderCommandHelp(cmd), `${flag} em ${cmd} --help`).not.toContain(flag);
      }
    }
  });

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
  it('cenário 2: "rigor": "rigoroso" → exit 3, config.feature_pending, cita rigor e a E1', () => {
    const file = grava('rigor.json', { ...ARENA_COMPARE, rigor: 'rigoroso' });
    const r = cli(['config', 'validate', file, '--json']);
    expect(r.status).toBe(EXIT.CONFIG);
    const env = envelope(r);
    expect(env.ok).toBe(false);
    expect(env.error?.code).toBe('config.feature_pending');
    expect(env.error?.kind).toBe('config');
    expect(env.error?.message).toContain('rigor');
    expect(env.error?.message).toContain('E1');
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

  it("cenário 6: sources ['techniques','demos'] → recusa só o valor demos, citando a P1", () => {
    const file = grava('sources.json', {
      ...ARENA_COMPARE,
      training: { iterations: 3, candidates: { sources: ['techniques', 'demos'] } },
    });
    const r = cli(['config', 'validate', file, '--json']);
    expect(r.status).toBe(EXIT.CONFIG);
    const env = envelope(r);
    expect(env.error?.code).toBe('config.feature_pending');
    expect(env.error?.message).toContain('training.candidates.sources');
    expect(env.error?.message).toContain('demos');
    expect(env.error?.message).toContain('P1');
    expect(env.error?.message).not.toContain('techniques');
    expect(env.error?.message).not.toContain('P2');
  });

  it('RunConfig cru com campo reservado (decisionJudge.policy) → exit 3 e cita os dois caminhos', () => {
    const file = grava('run-policy.json', { ...RUN_COMPARE, decisionJudge: { policy: 'calibrated' } });
    const r = cli(['config', 'validate', file, '--json']);
    expect(r.status).toBe(EXIT.CONFIG);
    const env = envelope(r);
    expect(env.error?.code).toBe('config.feature_pending');
    expect(env.error?.message).toContain('judging.decision.policy');
    expect(env.error?.message).toContain('decisionJudge.policy');
    expect(env.error?.message).toContain('J7');
  });

  it('--config com campo reservado → exit 3 config.feature_pending (arquivo e dry-run)', () => {
    const file = grava('config-rigor.json', { ...ARENA_COMPARE, rigor: 'rigoroso' });
    const r = cli(['compare', '--config', file, '--dry-run', '--json']);
    expect(r.status).toBe(EXIT.CONFIG);
    expect(envelope(r).error?.code).toBe('config.feature_pending');
    expect(envelope(r).error?.message).toContain('E1');
  });

  it('cenário 4: `--looks 100,200` no `train --dry-run` → exit 3, config.feature_pending para sampling.looks', () => {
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
      '100,200',
      '--dry-run',
      '--json',
    ]);
    expect(r.status).toBe(EXIT.CONFIG);
    const env = envelope(r);
    expect(env.error?.code).toBe('config.feature_pending');
    expect(env.error?.message).toContain('sampling.looks');
    expect(env.error?.message).toContain('E2');
    expect(env.error?.details?.pending).toEqual([
      expect.objectContaining({ path: 'sampling.looks', task: 'E2', flag: '--looks' }),
    ]);
  });

  for (const { flag, valor, caminho, task } of FLAGS_RESERVADAS) {
    it(`flag oculta ${flag} ${valor} → exit 3, config.feature_pending para ${caminho} (${task})`, () => {
      const r = cli(['train', flag, valor, '--dry-run', '--json']);
      expect(r.status, r.stderr).toBe(EXIT.CONFIG);
      const env = envelope(r);
      expect(env.error?.code).toBe('config.feature_pending');
      expect(env.error?.message).toContain(caminho);
      expect(env.error?.message).toContain(task);
      expect(env.error?.message).toContain(flag);
    });
  }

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

  it('arena-config@1 com rigor → isError code config.feature_pending, cita rigor e E1', async () => {
    const r = await chamar({
      config: { ...ARENA_COMPARE, rigor: 'rigoroso' },
      budgetUsd: 1,
      idempotencyKey: 'f2-mcp-arena-1',
    });
    expect(r).not.toBeNull();
    expect(r!.isError).toBe(true);
    const erro = mcpJson(r!);
    expect(erro).toMatchObject({ ok: false, code: 'config.feature_pending' });
    expect(String(erro.error)).toContain('rigor');
    expect(String(erro.error)).toContain('E1');
    expect(String(erro.hint)).toContain('config validate');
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

  it('sem `format`, detecta o caminho do arena e o do RunConfig (fallback de dialeto)', () => {
    expect(pendingFeatureIssues({ rigor: 'padrao' }).map((i) => i.path)).toEqual(['rigor']);
    expect(pendingFeatureIssues({ training: { holdout: { by: 'date' } } }).map((i) => i.path)).toEqual([
      'training.holdout',
    ]);
    expect(
      pendingFeatureIssues({ scenarios: { from: 'library', profile: 'p', sample: { size: 400 } } }).map((i) => i.path),
    ).toEqual([]); // D2 liberou `scenarios.sample`
    expect(pendingFeatureIssues({ sampling: { maxScenarios: 400 } }).map((i) => i.path)).toEqual([]);
    expect(pendingFeatureIssues({ candidates: { allocation: 'adaptive' } }).map((i) => i.path)).toEqual([
      'training.candidates.allocation',
    ]);
    expect(pendingFeatureIssues({ decisionJudge: { shadow: 'pipeline' } }).map((i) => i.path)).toEqual([
      'judging.decision.shadow',
    ]);
  });

  it('featurePendingMessage é PT-BR, cita caminho/task e aponta a solução', () => {
    const issues = pendingFeatureIssues({ rigor: 'rigoroso' });
    expect(issues).toHaveLength(1);
    const msg = featurePendingMessage(issues);
    expect(msg).toContain('"rigor"');
    expect(msg).toContain('E1');
    expect(msg).toMatch(/reservado/u);
    expect(msg).toMatch(/Nada foi executado/u);
    expect(featurePendingMessage([])).toBe('');
  });

  it('a issue carrega o caminho concreto no dialeto lido (RunConfig)', () => {
    const issues: PendingFeatureIssue[] = pendingFeatureIssues(
      { decisionJudge: { shadowRate: 0.25 } },
      { dialect: 'run' },
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      path: 'judging.decision.shadowRate',
      task: 'J8',
      presentPaths: ['decisionJudge.shadowRate'],
      runPath: 'decisionJudge.shadowRate',
    });
  });
});
