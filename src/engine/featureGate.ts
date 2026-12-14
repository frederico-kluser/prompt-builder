// F2 — CONTRATO DE CONFIGURAÇÃO v2: reserva de nomes (campos e flags).
//
// O roadmap (ROADMAP.md §7, task F2) reserva de uma vez os NOMES dos campos
// e das flags das trilhas seguintes. Nome reservado NÃO entra no schema zod,
// nem em `agent-docs/`, nem em `ARENA_FIELD_HANDLING` (`web/src/arenaForm.ts`):
// enquanto a task dona não liberar, o campo é recusado ANTES do zod com
// `config.feature_pending` (exit 3), citando o caminho e a task dona. Nenhum
// comportamento novo: com todos os campos reservados ausentes, a run é a de
// `main`, byte a byte.
//
// ─── RECEITA DE LIBERAÇÃO (regra 22 do contrato comum, §6) ──────────────────
// Para liberar UM campo reservado (ex.: `sampling.looks`, da E2):
//   (a) schema zod nos dois parsers de arquivo (`src/configFile.ts` e o espelho
//       `web/src/engine/configFile.ts`) e, se for campo de run, em
//       `src/runConfigSchema.ts`; a conversão `arena-config@1` → `RunConfig`
//       mora em `src/arenaConfig.ts`;
//   (b) apagar a linha (ou o valor, quando a pendência é por VALOR) do campo em
//       `PENDING_FEATURES` neste arquivo — é a única edição necessária aqui;
//   (c) documentar a chave no anexo de config listado em `CONFIG_DOC_ANNEXES`
//       (`src/configFile.ts`): `agent-docs/rigor.md` para `rigor`, `sampling`,
//       `scenarios.sample` e `training`; `agent-docs/judge.md` para
//       `judging.decision`;
//   (d) classificar o campo em `ARENA_FIELD_HANDLING` (`web/src/arenaForm.ts`)
//       como `json-only` até a tela ganhar o controle (a guarda
//       `test/arena-form-parity.test.ts` reprova field novo sem classificação);
//   (e) tirar a flag do oculto (`src/cli/commands/run.ts` → `src/cli/help.ts`) e
//       regenerar o snapshot de ajuda (`npx tsx scripts/docs-lint.ts
//       --update-help`); e
//   (f) acrescentar teste no `test/feature-gate.test.ts` provando o caminho
//       liberado (o teste atual percorre `PENDING_FEATURES`; cada linha
//       removida deixa de ser exigida automaticamente).
//
// Puro de propósito (sem Node, sem CLI, sem disco): é importado pelo Node
// (`src/configFile.ts`, `src/runConfigSchema.ts`, `src/arenaConfig.ts`), pela
// SPA (shim `web/src/engine/featureGate.ts`) e pelos testes.
// ─────────────────────────────────────────────────────────────────────────────

/** Código estável de recusa (exit 3 no CLI; `isError` estruturado no MCP). */
export const FEATURE_PENDING_CODE = 'config.feature_pending';

/** Dica padrão anexada à recusa (CLI/MCP). */
export const FEATURE_PENDING_HINT =
  'O campo está reservado pela F2 (contrato de configuração v2) e só passa a valer quando a task dona o liberar. ' +
  'Remova o campo/flag para rodar com o comportamento atual e re-confira com `prompt-builder config validate <arq>`.';

/** Task dona de um valor específico (pendência por VALOR, ex.: `sources`). */
export interface PendingFeatureValue {
  /** Task do roadmap que libera o valor. */
  task: string;
  /** Forma esperada do valor, em texto. */
  expected: string;
}

/** Entrada de `PENDING_FEATURES`: caminho reservado → dono e forma esperada. */
export interface PendingFeature {
  /** Task dona da liberação (ex.: `E1`, `D2`, `J6`). */
  task: string;
  /** Forma esperada do campo, em texto (contrato para a task dona). */
  expected: string;
  /**
   * Caminho equivalente no `RunConfig` cru, quando difere do `arena-config@1`
   * (ex.: `judging.decision.panel` → `decisionJudge.panel`). Ausente = mesmo
   * caminho nos dois dialetos.
   */
  runPath?: string;
  /** Flag oculta do CLI que preenche o campo e cai na mesma recusa. */
  flag?: string;
  /**
   * Pendência por VALOR (ex.: `training.candidates.sources`): o campo só é
   * recusado quando a lista contém um destes valores. `techniques` é o default
   * de hoje e não está aqui (não introduz comportamento novo).
   */
  values?: Readonly<Record<string, PendingFeatureValue>>;
  /**
   * O campo inteiro é um objeto reservado (ex.: `training.holdout`): qualquer
   * presença do objeto — mesmo vazio — dispara a recusa, citando os caminhos-
   * folha encontrados.
   */
  container?: boolean;
}

/**
 * NOMES RESERVADOS PELA F2 (ROADMAP.md §7) → task dona + forma esperada.
 *
 * Chaves = caminho no `arena-config@1` (a forma pública que vira contrato).
 * `runPath` cobre o nome no `RunConfig` cru (usado por flags e por `--config`
 * de RunConfig); o dialeto é escolhido por `pendingFeatureIssues`.
 */
export const PENDING_FEATURES: Readonly<Record<string, PendingFeature>> = {
  // ── rigores e amostragem ──────────────────────────────────────────────────
  // E1 liberou `rigor` (`rapido` | `padrao` | `rigoroso` | `exaustivo`; flag
  // `--rigor`) e `sampling.targetDeltaPp` (1..50 p.p.; flag `--target-delta`):
  // schema nos dois parsers + RunConfig, `ARENA_FIELD_HANDLING` (json-only),
  // planejador `src/engine/rigor.ts`, `agent-docs/rigor.md` e `--help`.
  // D2 liberou `sampling.maxScenarios` (51..5000; flag `--max-scenarios`):
  // schema nos dois parsers, RunConfig, `ARENA_FIELD_HANDLING` (json-only) e
  // `agent-docs/rigor.md`.
  // E2 liberou `sampling.looks` (lista crescente de cenários de SELEÇÃO |
  // 'auto' | 'off'; flag `--looks`) e `sampling.spending` ('obf' default |
  // 'pocock'; flag `--spending`): schema nos três parsers, RunConfig/sampling,
  // `ARENA_FIELD_HANDLING` (json-only), `agent-docs/rigor.md` e `--help`.
  // E4 liberou `sampling.repeats` (1..5 | 'auto'; flag `--repeats` em
  // train/vary): schema nos três parsers + RunConfig, `ARENA_FIELD_HANDLING`
  // (json-only), `agent-docs/rigor.md`, `--help` e o recorte compare/agente
  // (`config.sampling_repeats_compare` / `config.sampling_repeats_agent`).
  // E5 liberou `sampling.estimator` (`classic` default | `ppi` — só compare/vary;
  // no treino `ppi` é recusado com `config.estimator_training_only`, exit 3):
  // schema nos parsers + RunConfig, `ARENA_FIELD_HANDLING` (json-only
  // ignorado na SPA), `agent-docs/rigor.md` e o bloco `ppi` no record/`--json`.
  // ── cenários (biblioteca) ────────────────────────────────────────────────
  // D2 liberou `scenarios.sample` (`{ size, stratifyBy?, seed? }` com
  // `scenarios.from: 'library'`): schema nos dois parsers, RunConfig
  // (`scenarioSample`), amostragem determinística em `engine/scenarioSample.ts`
  // e `agent-docs/rigor.md`.
  // ── juiz de decisão (extensões de `judging.decision`) ────────────────────
  // J6 liberou `judging.decision.panel` (2–5 ids de snapshot distintos, sem
  // alias `~`/`-latest`; o primeiro é o principal; flag `--judge-panel`) e
  // `judging.decision.aggregation` (`unanimous` default | `majority`; flag
  // `--judge-aggregation`) — schema nos parsers, RunConfig, ARENA_FIELD_HANDLING
  // e `agent-docs/judge.md` (seção "Júri de modelos de decisão").
  // J3 liberou `judging.decision.spec` (nome embutido | { path } | objeto
  // judge-spec@1) — schema nos parsers, ARENA_FIELD_HANDLING e agent-docs/judge.md.
  // J7 liberou `judging.decision.policy` (`default` | `calibrated` | { path } |
  // objeto judge-bench-policy@1 inline; RunConfig `decisionJudge.policy`) —
  // schema nos três parsers, ARENA_FIELD_HANDLING (json-only), `--judge-policy`
  // e agent-docs/judge-policy.md (anexo do contrato de config).
  // J8 liberou `judging.decision.shadow` (`off` default | `judge-only` |
  // `pipeline`) e `judging.decision.shadowRate` (0..1, default 1) — schema nos
  // parsers, RunConfig, `ARENA_FIELD_HANDLING` (json-only ignorado na SPA),
  // `agent-docs/judge.md` e a sombra no orquestrador/estimativa.
  // ── treino: candidatos e holdout ─────────────────────────────────────────
  // E3 liberou `training.candidates.perIteration` (inteiro 1..24; acima de 6
  // exige a corrida ligada — `sampling.looks` ≠ 'off'; o portão de evidência
  // passou): schema nos dois parsers + RunConfig, `ARENA_FIELD_HANDLING`
  // (json-only), `agent-docs/rigor.md`, flag `--candidates` e `--help`.
  // P1/P2 liberaram `training.candidates.sources` (`'techniques'` default |
  // `'demos'` | `'failures'`): schema nos dois parsers + RunConfig,
  // `ARENA_FIELD_HANDLING` (json-only), `agent-docs/rigor.md` e testes do gate.
  // P4 liberou `training.candidates.allocation` ('rotation' default | 'adaptive')
  // e `training.candidates.techniqueStats` ({ path }, estado opcional entre
  // sessões; flag `--technique-stats`): schema nos dois parsers + RunConfig,
  // `ARENA_FIELD_HANDLING` (json-only), `agent-docs/allocation.md`,
  // `--help` e os helpers em `src/engine/training/allocation.ts`.
  // D4 liberou `training.holdout` (pinned/by/maxLooks/strict; flag `--holdout-by`):
  // schema nos dois parsers + RunConfig, `ARENA_FIELD_HANDLING` (json-only),
  // `agent-docs/rigor.md` e `--help`.
};

/** Uma recusa concreta devolvida por `pendingFeatureIssues`. */
export interface PendingFeatureIssue {
  /** Caminho reservado (chave de `PENDING_FEATURES`, forma do arena-config). */
  path: string;
  /** Task dona da liberação. */
  task: string;
  /** Forma esperada do campo (ou do valor), em texto. */
  expected: string;
  /**
   * Caminhos concretos encontrados no JSON lido. Igual a `[path]` no dialeto
   * arena quando o campo é folha; no RunConfig traz o caminho do RunConfig
   * (ex.: `decisionJudge.panel`); em objetos reservados lista as folhas
   * presentes (ex.: `training.holdout.pinned`).
   */
  presentPaths: string[];
  /** Valor que disparou a recusa, quando a pendência é por valor. */
  value?: string;
  /** Flag oculta correspondente, quando existe. */
  flag?: string;
  /** Caminho equivalente no RunConfig cru, quando diferente de `path`. */
  runPath?: string;
}

export interface PendingFeatureOptions {
  /**
   * Dialeto do objeto lido. Ausente = detecta pelo `format`: `arena-config@1`
   * é arena; qualquer outra coisa (RunConfig cru, config de flags) é run.
   */
  dialect?: 'arena' | 'run';
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** Lê um caminho pontuado (`a.b.c`) só por propriedades próprias de objetos. */
function readPath(root: Record<string, unknown>, path: string): { found: boolean; value: unknown } {
  let cur: unknown = root;
  for (const parte of path.split('.')) {
    if (!isRecord(cur) || !Object.hasOwn(cur, parte)) return { found: false, value: undefined };
    cur = cur[parte];
    if (cur === undefined) return { found: false, value: undefined };
  }
  return { found: true, value: cur };
}

/** Caminhos-folha de um valor (usado para citar onde o objeto reservado aparece). */
function leafPaths(value: unknown, base: string, prof = 0): string[] {
  if (prof > 8) return [base];
  if (isRecord(value)) {
    const entradas = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entradas.length === 0) return [base];
    return entradas.flatMap(([k, v]) => leafPaths(v, `${base}.${k}`, prof + 1));
  }
  return [base];
}

/**
 * Recusas de campos reservados pela F2 presentes em `configCru`.
 *
 * Roda ANTES do zod nos dois parsers de arquivo (`parseArenaConfig`) e no
 * parser de run (`parseRunConfig`); o CLI/MCP transformam as issues em
 * `config.feature_pending` (exit 3). Puro: testável sem disco nem CLI.
 */
export function pendingFeatureIssues(configCru: unknown, opts: PendingFeatureOptions = {}): PendingFeatureIssue[] {
  if (!isRecord(configCru)) return [];
  // Dialeto explícito quando o parser chama; sem ele, `arena-config@1` pelo
  // `format` e, para o resto (RunConfig cru ou objeto solto de teste), tenta o
  // dialeto run e cai no arena — um objeto sem `format` com `training.holdout`
  // também é reconhecido (mesmo caminho reservado, forma do arquivo).
  if (opts.dialect) return issuesForDialect(configCru, opts.dialect);
  if (configCru.format === 'arena-config@1') return issuesForDialect(configCru, 'arena');
  const run = issuesForDialect(configCru, 'run');
  return run.length > 0 ? run : issuesForDialect(configCru, 'arena');
}

function issuesForDialect(configCru: Record<string, unknown>, dialect: 'arena' | 'run'): PendingFeatureIssue[] {
  const issues: PendingFeatureIssue[] = [];

  for (const [path, feature] of Object.entries(PENDING_FEATURES)) {
    const actualPath = dialect === 'run' ? (feature.runPath ?? path) : path;
    const { found, value } = readPath(configCru, actualPath);
    if (!found) continue;

    const extraRun = dialect === 'run' && feature.runPath && feature.runPath !== path
      ? { runPath: feature.runPath }
      : {};
    const extraFlag = feature.flag ? { flag: feature.flag } : {};

    if (feature.values) {
      // Pendência por VALOR: só os valores listados recusam; o default de hoje
      // (`techniques`) segue o caminho normal (schema/unknown-key).
      const valores = Array.isArray(value) ? value : [value];
      const vistos = new Set<string>();
      for (const v of valores) {
        if (typeof v !== 'string') continue;
        const spec = feature.values[v];
        if (!spec || vistos.has(v)) continue;
        vistos.add(v);
        issues.push({
          path,
          task: spec.task,
          expected: spec.expected,
          presentPaths: [actualPath],
          value: v,
          ...extraFlag,
          ...extraRun,
        });
      }
      continue;
    }

    issues.push({
      path,
      task: feature.task,
      expected: feature.expected,
      presentPaths: feature.container ? leafPaths(value, actualPath) : [actualPath],
      ...extraFlag,
      ...extraRun,
    });
  }
  return issues;
}

/** Mensagem PT-BR única da recusa (CLI, MCP e SPA citam o mesmo texto). */
export function featurePendingMessage(issues: readonly PendingFeatureIssue[]): string {
  if (issues.length === 0) return '';
  const partes = issues.slice(0, 10).map((i) => {
    const valor = i.value ? ` (valor "${i.value}")` : '';
    // No RunConfig o caminho concreto pode diferir do canônico (arena): cita os
    // dois para o usuário achar o campo tanto no arquivo quanto na doc/erro.
    const concretos = new Set<string>();
    for (const p of i.presentPaths) {
      if (p === i.path) continue;
      concretos.add(p);
      if (i.runPath && i.runPath !== i.path) {
        if (p === i.runPath) concretos.add(i.path);
        else if (p.startsWith(`${i.runPath}.`)) concretos.add(`${i.path}${p.slice(i.runPath.length)}`);
      }
    }
    concretos.delete(i.path);
    const onde = concretos.size > 0 ? ` (presente em ${[...concretos].map((p) => `"${p}"`).join(', ')})` : '';
    const flag = i.flag ? `, flag ${i.flag}` : '';
    return `"${i.path}"${valor}${onde} — reservado para a task ${i.task}${flag} (forma esperada: ${i.expected})`;
  });
  const mais = issues.length > 10 ? ` (+${issues.length - 10})` : '';
  return (
    `Campo(s) de configuração reservado(s) pelo roadmap (F2), ainda sem implementação: ${partes.join('; ')}${mais}. ` +
    'Nada foi executado; remova o campo (ou a flag) para rodar com o comportamento atual.'
  );
}

/** `true` se `path` (caminho do arena-config) está reservado na F2. */
export function isPendingFeaturePath(path: string): boolean {
  return Object.hasOwn(PENDING_FEATURES, path);
}
