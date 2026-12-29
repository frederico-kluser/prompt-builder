// `runs resume <id>` (IMPL-081, R-10:REC-2) — retoma uma run que parou sem
// terminar (processo morto/SIGKILL, Ctrl-C, orçamento, erro de key/crédito/
// rede) SEM pagar de novo o que já foi pago: o pipeline roda outra vez, com o
// MESMO id e a MESMA config, e as chamadas já concluídas voltam do journal da
// run (`<data-dir>/runs/<id>.journal`) a US$ 0.
//
// O dinheiro, sem contar em dobro:
//   • o gasto desta tentativa é o `totalCostUsd` do record; o das anteriores
//     fica em `resume.priorSpentUsd` (nunca somado de novo);
//   • o teto desta tentativa é o que SOBROU do original (teto − gasto − pendente
//     das anteriores) — `--budget <usd>|none` troca por um teto só da
//     continuação; sem teto nenhum e fora de TTY, recusa (a regra das runs);
//   • o ledger da máquina (teto diário) e o lock da config valem como numa run.

import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { AZURE_SCOPE, azureCredentials, requiresAzureResume, type AzureCredentials } from '../azure.js';
import { installAzureGateway } from '../azureGateway.js';
import { planResume, resumeToCompletion } from '../../orchestrator.js';
import { prepareOptsFor } from '../../prepareRun.js';
import { subscribe, subscribeSession } from '../../events.js';
import { makeCallEstimator } from '../../estimate.js';
import { LOCKLESS_ORPHAN_AFTER_MS } from '../../jobs.js';
import { isValidRecordId } from '../../pathSafety.js';
import { loadRunDetailed, loadSession, sweepOrphanRecords } from '../../storage.js';
import { priorPendingUsdOf, priorSpentUsdOf, resumeBudgetUsd } from '../../engine/callJournal.js';
import {
  sessionResumeBudgetUsd,
  sessionResumeRefusal,
} from '../../engine/sessionResume.js';
import { resumeTraining } from '../../trainer.js';
import type { OpenRouterModel, RunConfig, SessionRecord } from '../../types.js';
import { CliError, EXIT, failAndExit, fmtUsd } from '../output.js';
import { isAgentContext, loadCatalog, readJsonFile, resolveKey, type CliContext } from '../context.js';
import { budgetRequiredError } from '../preflight.js';
import { acquireRunLock, acquireSessionLock, configHash, type RunLock } from '../runLock.js';
import { openMachineLedger, resolveDailyCap } from '../spendLedger.js';
import { pruneSpendState } from '../spendGuards.js';
import { emitRunEvent, emitSessionEventNdjson } from '../ndjson.js';
import { forceExitNow, installGracefulStop } from '../runControl.js';
import { relatorioFinal, runOutcome, sessionOutcome } from './run.js';

export const RESUME_MODES = {
  azure: { type: 'boolean' },
  turing: { type: 'string' },
} as const;

/** Um record importado não pode escolher o provedor ou o contrato por conta própria.
 * Confira a solicitação antes de carregar o catálogo ou fazer qualquer chamada. */
async function resumeModes(config: RunConfig, values: Record<string, unknown> = {}): Promise<AzureCredentials | undefined> {
  const mismatch = (hint: string): never => {
    throw new CliError('A retomada exige os mesmos modos da execução original. ' + hint, EXIT.USAGE, undefined, {
      code: 'usage.resume_modes', hint,
    });
  };
  const azure = requiresAzureResume(config);
  if (azure !== (values.azure === true)) {
    mismatch(azure ? 'Repita --azure.' : 'Remova --azure.');
  }
  const contract = config.decisionJudge?.turing;
  if (contract) {
    if (typeof values.turing !== 'string' || !isDeepStrictEqual(contract, await readJsonFile(values.turing))) {
      mismatch('Repita --turing <arquivo> com o contrato original.');
    }
  } else if (values.turing !== undefined) mismatch('Remova --turing.');
  if (!azure) return;
  if (values.key !== undefined || String(values.budget).trim().toLowerCase() === 'none') {
    mismatch('Azure usa a chave do ambiente e exige teto numérico.');
  }
  const credentials = azureCredentials();
  if (credentials instanceof CliError) throw credentials;
  config.azure = true; // Persiste a confirmação também nos registros antigos.
  return credentials;
}

/** `--budget` da retomada: número > 0 (teto só da continuação) ou `none`. */
function budgetFlag(v: unknown): { kind: 'usd'; usd: number } | { kind: 'none' } | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  if (v.trim().toLowerCase() === 'none') return { kind: 'none' };
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) {
    throw new CliError('--budget deve ser um valor em USD maior que zero, ou "none".', EXIT.USAGE, { value: v }, {
      code: 'usage.invalid_budget',
      hint: 'Na retomada, `--budget <usd>` é o teto SÓ da continuação; sem a flag vale o que sobrou do teto original.',
    });
  }
  return { kind: 'usd', usd: n };
}

export async function runsResume(ctx: CliContext): Promise<number> {
  const { out, values, dataDir } = ctx;
  const id = ctx.positionals[0];
  if (!id) throw new CliError('Uso: prompt-builder runs resume <runId> [--budget <usd>|none]', EXIT.USAGE);
  if (!isValidRecordId(id)) {
    throw new CliError('Id de run inválido: use o id listado em `prompt-builder runs list`.', EXIT.USAGE);
  }
  // Dono morto (SIGKILL/queda) => 'aborted' agora, sem esperar timeout.
  await sweepOrphanRecords({ only: { kind: 'run', id }, locklessAfterMs: LOCKLESS_ORPHAN_AFTER_MS });
  // D3 — a retomada reaproveita blocos já completos do record anterior; com o
  // sidecar ausente/corrompido esses textos não existem (e o fallback de
  // blocos restaurados gravaria um parcial sem textos). Recusa com o código.
  const carregada = await loadRunDetailed(id);
  if (
    carregada.record &&
    carregada.responses.state !== 'ok' &&
    carregada.responses.state !== 'inline'
  ) {
    throw new CliError(
      `Retomada recusada: ${carregada.responses.message ?? 'sidecar de respostas ausente/corrompido'}.`,
      EXIT.ERROR,
      { runId: id, responses: carregada.responses },
      {
        code: 'run.responses_missing',
        hint: 'Restaure `runs/<id>.responses.ndjson` (ou rode a run de novo com o mesmo config) — sem os textos o parcial não é retomável com segurança.',
      },
    );
  }
  const plano = await planResume(id);
  if (!plano.ok) {
    throw new CliError(`Retomada recusada: ${plano.reason}`, EXIT.USAGE, { runId: id, status: plano.record?.status ?? null }, {
      code: plano.record ? 'run.not_resumable' : 'run.not_found',
      hint: plano.record
        ? `Veja o record com \`prompt-builder runs show ${id} --json\`.`
        : 'Confira `prompt-builder runs list` e --data-dir.',
    });
  }
  const { previous, entries } = plano.plan;

  const flag = budgetFlag(values.budget);
  const budgetUsd = flag?.kind === 'none' ? undefined : resumeBudgetUsd(previous, flag?.kind === 'usd' ? flag.usd : undefined);
  const teveTeto = typeof previous.config.budgetUsd === 'number';
  if (!flag && budgetUsd === undefined && !teveTeto && isAgentContext()) throw budgetRequiredError();
  if (budgetUsd !== undefined && budgetUsd <= 0) {
    throw new CliError(
      `O teto original (${fmtUsd(previous.config.budgetUsd ?? 0)}) já foi gasto pelas tentativas anteriores ` +
        `(${fmtUsd(priorSpentUsdOf(previous))} gravados + ${fmtUsd(priorPendingUsdOf(previous))} pendentes) — nada foi gasto agora.`,
      EXIT.USAGE,
      { runId: id, priorSpentUsd: priorSpentUsdOf(previous), priorPendingUsd: priorPendingUsdOf(previous) },
      { code: 'usage.budget_exhausted', hint: 'Passe `--budget <usd>` com o teto da CONTINUAÇÃO (ou `--budget none`).' },
    );
  }
  if (budgetUsd === undefined) out.warn('Retomada SEM teto de gasto.');

  const credentials = await resumeModes(previous.config, values);
  const apiKey = credentials ? AZURE_SCOPE : await resolveKey(values);
  const cat = await loadCatalog(ctx, apiKey);

  // Mesma trava de uma run: dois `runs resume` (ou a config rodando de novo)
  // em paralelo pagariam em dobro o que não está no journal.
  let lock: RunLock | null = acquireRunLock(dataDir, {
    command: 'resume',
    configHash: configHash(previous.config),
    runId: id,
    idempotencyKey: null,
  });

  const ac = new AbortController();
  const sairInterrompido = (code: number): void =>
    failAndExit(
      out,
      'runs.resume',
      new CliError('Interrompido: saída imediata, sem esperar a run fechar.', code, undefined, { code: 'control.interrupted' }),
    );
  let interrupts = 0;
  const onSigint = (): void => {
    interrupts += 1;
    if (interrupts === 1) {
      out.warn('interrompendo… (Ctrl-C de novo para sair na hora)');
      ac.abort('SIGINT');
      return;
    }
    void forceExitNow(EXIT.SIGINT, sairInterrompido);
  };
  process.on('SIGINT', onSigint);
  const stopGraceful = installGracefulStop(ac, { warn: (m) => out.warn(m), exit: sairInterrompido });

  pruneSpendState(dataDir);
  const { root, machine } = openMachineLedger({
    dataDir,
    label: `resume run ${id}`,
    budgetUsd,
    signal: ac.signal,
    estimateCall: makeCallEstimator(cat.models, { maxPricePerMTok: previous.config.maxPricePerMTok }),
    warn: (m) => out.warn(m),
    cap: resolveDailyCap(dataDir),
  });

  const unsub = subscribe(id, (e) => emitRunEvent(out, e, { verbose: ctx.verbose }));
  out.event('start', { command: 'runs.resume', runId: id, journalCalls: entries.length });
  out.info(
    `retomando run ${id} (${previous.status}${previous.stoppedReason ? `/${previous.stoppedReason}` : ''}) — ` +
      `${entries.length} chamada(s) no journal voltam a US$ 0; teto desta tentativa: ` +
      `${budgetUsd === undefined ? 'nenhum' : fmtUsd(budgetUsd)} (host ${os.hostname()})`,
  );
  let restoreGateway: (() => void) | undefined;
  try {
    if (credentials) restoreGateway = installAzureGateway(credentials, previous.config.concurrency);
    const record = await resumeToCompletion(plano.plan, apiKey, {
      ...prepareOptsFor(previous.config, apiKey, { runId: id, ctx: { signal: ac.signal } }),
      parentLedger: root,
    });
    relatorioFinal(out, record);
    if (out.isText && record.resume) {
      const r = record.resume;
      out.line(
        `Retomada   tentativa ${r.attempt} · ${r.replayedCalls} chamada(s) do journal (US$ 0 agora; ` +
          `${fmtUsd(r.replayedUsd)} pagos antes) · gasto das tentativas anteriores ${fmtUsd(r.priorSpentUsd)}`,
      );
    }
    return runOutcome(out, record, { dailyCapReached: machine.capHit });
  } finally {
    restoreGateway?.();
    unsub();
    process.off('SIGINT', onSigint);
    stopGraceful();
    lock?.release();
    lock = null;
    machine.close();
  }
}

// ===========================================================================
// D6 — `sessions resume <id> [--budget <usd>|none]` + núcleo reutilizado pelo
// MCP (`resume_session`). Retoma a sessão do ponto gravado no `resumeState`:
// run filha incompleta volta do journal a US$ 0, holdout já consultado é
// reaproveitado (sem nova linha no livro-razão), teto novo vale para o que
// falta e o gasto anterior é somado (nunca recobrado).
// ===========================================================================

/** CLI e MCP validam os modos do mesmo registro que o treino vai consumir. */
async function sessionForResume(id: string): Promise<SessionRecord> {
  if (!isValidRecordId(id)) {
    throw new CliError('Id de sessão inválido: use o id listado em `prompt-builder sessions list`.', EXIT.USAGE);
  }
  // Dono morto (SIGKILL/queda) => 'aborted' agora, sem esperar timeout.
  await sweepOrphanRecords({ only: { kind: 'session', id }, locklessAfterMs: LOCKLESS_ORPHAN_AFTER_MS });
  const carregada = await loadSession(id);
  if (!carregada) {
    throw new CliError(`Sessão "${id}" não encontrada no diretório de dados.`, EXIT.USAGE, { sessionId: id }, {
      code: 'session.not_found',
      hint: 'Confira `prompt-builder sessions list` e o --data-dir.',
    });
  }
  return carregada;
}

export interface SessionResumeRunOpts {
  dataDir: string;
  sessionId: string;
  apiKey: string;
  /** Teto da continuação (o que falta); `undefined` = o que sobrou do original. */
  budgetUsd?: number;
  /** `true` = `--budget none`: continua sem teto próprio (mesmo com teto original). */
  budgetNone?: boolean;
  /** `true` = exige teto (MCP): sem override e sem teto original recusa. */
  requireBudget?: boolean;
  signal?: AbortSignal;
  label?: string;
  /** Catálogo para a reserva otimista do ledger da máquina (lido só depois do lock/recusa). */
  loadCatalogModels?: () => Promise<readonly OpenRouterModel[]>;
  catalogModels?: readonly OpenRouterModel[];
  warn?: (msg: string) => void;
}

export interface SessionResumeRunResult {
  record: SessionRecord;
  dailyCapReached: boolean;
}

/** O MCP não escolhe perfis a partir de registros importados. */
export async function resumeSessionRun(opts: SessionResumeRunOpts): Promise<SessionResumeRunResult> {
  const session = await sessionForResume(opts.sessionId);
  await resumeModes(session.config);
  return resumeLoadedSession(session, opts);
}

/** Núcleo da retomada de sessão (CLI e MCP): trava, recusas, orçamento e ledger. */
async function resumeLoadedSession(
  carregada: SessionRecord,
  opts: SessionResumeRunOpts,
  credentials?: AzureCredentials,
): Promise<SessionResumeRunResult> {
  const { dataDir, apiKey } = opts;
  const id = opts.sessionId;
  // Runs filhas órfãs (processo morto no meio de uma iteração/reeval/holdout)
  // viram 'aborted' antes da retomada ler o record delas.
  const filhas = new Set<string>([
    ...(carregada.runIds ?? []),
    ...(carregada.reevalRunIds ?? []),
    ...(carregada.resumeState?.runIds ?? []),
    ...(carregada.resumeState?.reevalRunIds ?? []),
    ...(carregada.resumeState?.current ? [carregada.resumeState.current.runId] : []),
    ...(carregada.resumeState?.reeval ? [carregada.resumeState.reeval.runId] : []),
    ...(carregada.resumeState?.holdout ? [carregada.resumeState.holdout.runId] : []),
  ]);
  for (const rid of filhas) {
    if (isValidRecordId(rid)) {
      await sweepOrphanRecords({ only: { kind: 'run', id: rid }, locklessAfterMs: LOCKLESS_ORPHAN_AFTER_MS });
    }
  }
  // A trava vem ANTES das recusas de status: a 2ª retomada simultânea recebe
  // `session.locked` (não um "sessão em execução" genérico).
  const lock = acquireSessionLock(dataDir, {
    sessionId: id,
    command: opts.label ?? `sessions resume ${id}`,
    configHash: configHash(carregada.config),
  });
  let machine: ReturnType<typeof openMachineLedger>['machine'] | undefined;
  let restoreGateway: (() => void) | undefined;
  try {
    const refusal = sessionResumeRefusal(carregada);
    if (refusal) {
      throw new CliError(refusal.message, EXIT.CONFIG, { sessionId: id, status: carregada.status }, {
        code: refusal.code,
        hint: refusal.hint,
      });
    }
    const teveTeto = typeof carregada.config.budgetUsd === 'number';
    const continuationCap = opts.budgetNone
      ? undefined
      : opts.budgetUsd !== undefined
        ? opts.budgetUsd
        : sessionResumeBudgetUsd(carregada);
    if (!opts.budgetNone && opts.budgetUsd === undefined && continuationCap === undefined) {
      if (opts.requireBudget) {
        throw new CliError(
          'Informe budgetUsd: a sessão não tinha teto original e a retomada exige um teto para o que falta.',
          EXIT.USAGE,
          { sessionId: id },
          {
            code: 'usage.budget_required',
            hint: 'Passe budgetUsd (teto SÓ da continuação; o gasto anterior é somado, nunca recobrado).',
          },
        );
      }
      if (!teveTeto && isAgentContext()) throw budgetRequiredError();
    }
    if (!opts.budgetNone && continuationCap !== undefined && continuationCap <= 0) {
      throw new CliError(
        `O teto original (${fmtUsd(carregada.config.budgetUsd ?? 0)}) já foi gasto pelas tentativas anteriores ` +
          `(${fmtUsd(carregada.totalCostUsd ?? 0)} gravados + ${fmtUsd(carregada.costLedger?.pendingUsd ?? 0)} pendentes) — nada foi gasto agora.`,
        EXIT.USAGE,
        { sessionId: id, priorSpentUsd: carregada.totalCostUsd ?? 0, priorPendingUsd: carregada.costLedger?.pendingUsd ?? 0 },
        {
          code: 'usage.budget_exhausted',
          hint: 'Passe `--budget <usd>` com o teto da CONTINUAÇÃO (ou `--budget none`).',
        },
      );
    }
    if (continuationCap === undefined) opts.warn?.('Retomada SEM teto de gasto.');
    const models =
      opts.catalogModels ??
      (opts.loadCatalogModels ? await opts.loadCatalogModels() : []);
    pruneSpendState(dataDir);
    const aberto = openMachineLedger({
      dataDir,
      label: opts.label ?? `sessions resume ${id}`,
      budgetUsd: continuationCap,
      signal: opts.signal,
      estimateCall: makeCallEstimator([...models], { maxPricePerMTok: carregada.config.maxPricePerMTok }),
      warn: opts.warn,
      cap: resolveDailyCap(dataDir),
    });
    machine = aberto.machine;
    if (credentials) restoreGateway = installAzureGateway(credentials, carregada.config.concurrency);
    const record = await resumeTraining(carregada, apiKey, {
      signal: opts.signal,
      parentLedger: aberto.root,
      ...(continuationCap !== undefined ? { budgetUsd: continuationCap } : {}),
    });
    return { record, dailyCapReached: aberto.machine.capHit };
  } finally {
    restoreGateway?.();
    machine?.close();
    lock.release();
  }
}

/** `sessions resume <sessionId> [--budget <usd>|none]` no CLI. */
export async function sessionsResume(ctx: CliContext): Promise<number> {
  const { out, values, dataDir } = ctx;
  const id = ctx.positionals[0];
  if (!id) {
    throw new CliError('Uso: prompt-builder sessions resume <sessionId> [--budget <usd>|none]', EXIT.USAGE);
  }
  if (!isValidRecordId(id)) {
    throw new CliError('Id de sessão inválido: use o id listado em `prompt-builder sessions list`.', EXIT.USAGE);
  }
  if (ctx.positionals.length > 1) {
    throw new CliError(
      `Argumento inesperado para "sessions resume": "${ctx.positionals[1]}" — o comando leva só o id da sessão.`,
      EXIT.USAGE,
      { command: 'sessions resume', positionals: ctx.positionals.slice(1) },
      { code: 'usage.unexpected_argument', hint: 'Use: `prompt-builder sessions resume <id> [--budget <usd>|none]`.' },
    );
  }
  const flag = budgetFlag(values.budget);
  const budgetUsd = flag?.kind === 'usd' ? flag.usd : undefined;
  const budgetNone = flag?.kind === 'none';
  const session = await sessionForResume(id);
  const credentials = await resumeModes(session.config, values);
  const apiKey = credentials ? AZURE_SCOPE : await resolveKey(values);

  const ac = new AbortController();
  const sairInterrompido = (code: number): void =>
    failAndExit(
      out,
      'sessions.resume',
      new CliError('Interrompido: saída imediata, sem esperar a sessão fechar.', code, undefined, {
        code: 'control.interrupted',
      }),
    );
  let interrupts = 0;
  const onSigint = (): void => {
    interrupts += 1;
    if (interrupts === 1) {
      out.warn('interrompendo… (Ctrl-C de novo para sair na hora)');
      ac.abort('SIGINT');
      return;
    }
    void forceExitNow(EXIT.SIGINT, sairInterrompido);
  };
  process.on('SIGINT', onSigint);
  const stopGraceful = installGracefulStop(ac, { warn: (m) => out.warn(m), exit: sairInterrompido });
  const unsubRuns: (() => void)[] = [];
  const unsubSession = subscribeSession(id, (e) => {
    emitSessionEventNdjson(out, e);
    if (e.type === 'iteration.started') {
      unsubRuns.push(
        subscribe(e.runId, (re) => emitRunEvent(out, re, { verbose: ctx.verbose, sessionId: id })),
      );
    }
    if (e.type === 'iteration.promoted' && out.isText) {
      out.info(`  iteração ${e.iteration + 1}: promovido — ${e.championId} (ganho +${e.gain.toFixed(1)}pp)`);
    }
  });
  try {
    out.event('start', { command: 'sessions.resume', sessionId: id });
    out.info(
      `retomando sessão ${id} — teto da continuação: ${
        budgetNone ? 'nenhum' : budgetUsd !== undefined ? fmtUsd(budgetUsd) : 'o que sobrou do original'
      }`,
    );
    const { record, dailyCapReached } = await resumeLoadedSession(session, {
      dataDir,
      sessionId: id,
      apiKey,
      budgetUsd,
      budgetNone,
      signal: ac.signal,
      label: `sessions resume ${id}`,
      loadCatalogModels: async () => (await loadCatalog(ctx, apiKey)).models,
      warn: (m) => out.warn(m),
    }, credentials);
    return sessionOutcome(out, record, id, { dailyCapReached });
  } finally {
    unsubSession();
    for (const u of unsubRuns) u();
    process.off('SIGINT', onSigint);
    stopGraceful();
  }
}
