import type {
  Contestant,
  RunConfig,
  RunMode,
  RunRecord,
  SessionRecord,
  StageRecord,
} from './types.js';
import { standingsFromDuels } from './engine/duelCore.js';

/**
 * Deriva os contestants a partir da config.
 * - compare: 1 contestant por modelo (id === modelId), sem systemPrompt.
 * - variation/training: contestants sao resolvidos em runtime pelo variator e
 *   passados via opts.contestants; aqui retornamos [] (o orquestrador exige os
 *   contestants explicitos nesses modos).
 */
export function contestantsFromConfig(config: RunConfig): Contestant[] {
  if (config.mode === 'compare') {
    return config.competitorModelIds.map((modelId) => ({
      id: modelId,
      label: modelId,
      modelId,
    }));
  }
  return [];
}

/**
 * Records/sessões gravados quando o juiz se chamava JEV (o JEV saiu do
 * produto): `judgeEngine: 'jev'` vira `'decision'` e `jevJudge` vira
 * `decisionJudge` — mesma semântica, nome novo. Migração-NA-LEITURA (nada é
 * reescrito em disco); config NOVA com os nomes antigos é recusada no parse,
 * com a troca (src/engine/judgeEngine.ts, src/configKeys.ts).
 */
export function migrateLegacyJudgeConfig<T>(config: T): T {
  if (!config || typeof config !== 'object') return config;
  const c = config as Record<string, unknown>;
  if (c.judgeEngine === 'jev') c.judgeEngine = 'decision';
  if (c.jevJudge !== undefined) {
    if (c.decisionJudge === undefined) c.decisionJudge = c.jevJudge;
    delete c.jevJudge;
  }
  return config;
}

/** Campos do resultado de julgamento com os nomes antigos do juiz (JEV → decisão). */
function migrateLegacyJudgeResult(judge: any): any {
  if (!judge || typeof judge !== 'object') return judge;
  if (!('jevByContestant' in judge) && !('jevFallback' in judge) && !judge.verdictSourceByContestant) return judge;
  const { jevByContestant, jevFallback, ...rest } = judge;
  const out: any = { ...rest };
  const celulas = rest.decisionByContestant ?? jevByContestant;
  if (celulas && typeof celulas === 'object') {
    out.decisionByContestant = Object.fromEntries(
      Object.entries(celulas).map(([k, c]: [string, any]) => [k, c?.source === 'jev' ? { ...c, source: 'decision' } : c]),
    );
  }
  if (rest.decisionFallback === undefined && jevFallback !== undefined) out.decisionFallback = jevFallback;
  if (rest.verdictSourceByContestant && typeof rest.verdictSourceByContestant === 'object') {
    out.verdictSourceByContestant = Object.fromEntries(
      Object.entries(rest.verdictSourceByContestant).map(([k, v]) => [k, v === 'jev' ? 'decision' : v]),
    );
  }
  return out;
}

/**
 * Migracao-na-leitura: aceita um RunRecord em formato antigo (sem `mode`,
 * `contestants`, `contestantId`, `rankedContestantIds`, etc.) e devolve um
 * RunRecord no formato atual. Em runs antigas, `contestantId === modelId`,
 * entao nada e reescrito em disco — apenas preenchemos os campos derivados.
 */
export function normalizeRunRecord(raw: any): RunRecord {
  const config = migrateLegacyJudgeConfig(raw?.config ?? {});
  const mode: RunMode = raw?.mode ?? config.mode ?? 'compare';
  config.mode = config.mode ?? mode;
  // Retrocompat: juiz unico (judgeModelId: string) -> judgeModelIds: string[].
  if (!Array.isArray(config.judgeModelIds)) {
    config.judgeModelIds = typeof config.judgeModelId === 'string' ? [config.judgeModelId] : [];
  }

  const contestants: Contestant[] =
    raw?.contestants ??
    (Array.isArray(config.competitorModelIds)
      ? config.competitorModelIds.map((m: string) => ({ id: m, label: m, modelId: m }))
      : []);

  const stages: StageRecord[] = Array.isArray(raw?.stages)
    ? raw.stages.map(normalizeStage)
    : [];

  // Espalha `raw` ANTES dos campos normalizados: a lista explicita era um
  // whitelist e engolia em silencio todo campo novo do RunRecord — foi assim que
  // `judgeScoreByContestant`, `standings` e `finalists` sumiam ao reler a run do
  // disco/IndexedDB (o painel de finais vinha vazio depois de um F5).
  // IMPL-007: `winRate` e a regua das finais. Record muito antigo sem ela =>
  // deriva de V/E/D (mesma conta do orquestrador).
  const standings = Array.isArray(raw?.standings)
    ? raw.standings.map((st: any) => {
        if (typeof st?.winRate === 'number') return st;
        const played = (st?.wins ?? 0) + (st?.ties ?? 0) + (st?.losses ?? 0);
        const winRate = played > 0 ? Number((((st?.wins ?? 0) + 0.5 * (st?.ties ?? 0)) / played).toFixed(4)) : 0;
        return { ...st, winRate };
      })
    : raw?.standings;

  return {
    ...raw,
    ...(standings ? { standings } : {}),
    // F5: campos de bloco/parada/eliminação sobrevivem à releitura (o `...raw`
    // já os espalha; reafirmamos só os tipos válidos para não depender do
    // spread). `standings[].eliminated/stagesRun` também vêm no `...raw`.
    ...(typeof raw?.stoppedAfterBlock === 'number' && Number.isInteger(raw.stoppedAfterBlock)
      ? { stoppedAfterBlock: raw.stoppedAfterBlock }
      : {}),
    ...(Array.isArray(raw?.eliminatedContestants)
      ? { eliminatedContestants: raw.eliminatedContestants.filter((id: unknown) => typeof id === 'string') }
      : {}),
    id: raw.id,
    status: raw.status,
    config,
    mode,
    contestants,
    stages,
    scoreboard: raw.scoreboard ?? {},
    costByContestant: raw.costByContestant,
    totalCostUsd: raw.totalCostUsd ?? 0,
    startedAt: raw.startedAt,
    finishedAt: raw.finishedAt,
    error: raw.error,
    sessionId: raw.sessionId,
    iteration: raw.iteration,
    parentRunId: raw.parentRunId,
  };
}

/**
 * D6 — migração-na-leitura do record da sessão: aplica a migração do juiz
 * (JEV → decisão) e PRESERVA o estado de retomada (`resumeState`) e o carimbo
 * `resume` (o espalhamento mantém campos novos; nada de whitelist que os
 * engula ao reler do disco/IndexedDB). Sessão antiga sem estado continua sem
 * estado — quem recusa é `sessionResumeRefusal`.
 */
export function normalizeSessionRecord(raw: any): SessionRecord {
  if (!raw || typeof raw !== 'object') return raw as SessionRecord;
  const s: any = { ...raw };
  if (s.config && typeof s.config === 'object') migrateLegacyJudgeConfig(s.config);
  if (s.resumeState && typeof s.resumeState === 'object') s.resumeState = { ...s.resumeState };
  if (s.resume && typeof s.resume === 'object') s.resume = { ...s.resume };
  return s as SessionRecord;
}

function normalizeStage(raw: any): StageRecord {
  const responses = Array.isArray(raw?.responses)
    ? raw.responses.map((r: any) => ({ ...r, contestantId: r.contestantId ?? r.modelId }))
    : [];

  let judge = raw?.judge;
  if (judge) {
    // Retrocompat: records antigos so tinham ranking; a aceitabilidade vinha do
    // estagio "evaluation" separado. Derivamos acceptableByContestant dele.
    const acceptableByContestant: Record<string, boolean> = judge.acceptableByContestant ?? {};
    if (!judge.acceptableByContestant && Array.isArray(raw?.evaluation?.verdicts)) {
      for (const v of raw.evaluation.verdicts) {
        const cid = v.contestantId ?? v.modelId;
        if (cid) acceptableByContestant[cid] = Boolean(v.acceptable);
      }
    }
    judge = {
      ...judge,
      rankedContestantIds: judge.rankedContestantIds ?? judge.rankedModelIds ?? [],
      acceptableByContestant,
      judges: Array.isArray(judge.judges) ? judge.judges : [],
      blindMap: judge.blindMap ?? {},
      rawJudgeText: judge.rawJudgeText ?? '',
    };
  }

  let evaluation = raw?.evaluation;
  if (evaluation) {
    evaluation = {
      ...evaluation,
      bestContestantId: evaluation.bestContestantId ?? evaluation.bestModelId ?? '',
      verdicts: Array.isArray(evaluation.verdicts)
        ? evaluation.verdicts.map((v: any) => ({
            ...v,
            contestantId: v.contestantId ?? v.modelId,
          }))
        : [],
      blindMap: evaluation.blindMap ?? {},
    };
  }

  let live = raw?.live;
  if (live && typeof live === 'object') {
    const mapped: Record<string, any> = {};
    for (const [k, v] of Object.entries(live as Record<string, any>)) {
      mapped[k] = { ...v, contestantId: v.contestantId ?? v.modelId ?? k };
    }
    live = mapped;
  }

  // IMPL-007: o placar dos duelos virou `winRate` (a soma `points` era chamada
  // de "Copeland" por engano). Record antigo sem `winRate` => recomputa dos
  // duelos gravados; `points` fica como estava (so leitura, @deprecated).
  let duels = raw?.duels;
  if (duels && typeof duels === 'object' && !duels.winRate) {
    const ids = [
      ...new Set([
        ...Object.keys(duels.placementByContestant ?? {}),
        ...Object.keys(duels.points ?? {}),
      ]),
    ];
    duels = {
      ...duels,
      winRate: standingsFromDuels(ids, Array.isArray(duels.duels) ? duels.duels : []).winRate,
    };
  }

  // Juiz de decisão (ex-JEV): células, fallback e origem `jev` → `decision`.
  judge = migrateLegacyJudgeResult(judge);
  const referenceJudge = migrateLegacyJudgeResult(raw?.referenceJudge);

  // F5 — etapa não executada por `stop` (`skipped: 'early-stop'`) e células
  // não executadas por `drop` (`skippedContestants[id]: 'eliminated'`). O
  // `...raw` abaixo já preserva; explicitamos a forma canônica.
  const skipped = raw?.skipped === 'early-stop' ? { skipped: 'early-stop' as const } : {};
  const skippedContestants =
    raw?.skippedContestants && typeof raw.skippedContestants === 'object'
      ? {
          skippedContestants: Object.fromEntries(
            Object.entries(raw.skippedContestants as Record<string, unknown>).filter(
              ([, v]) => v === 'eliminated',
            ),
          ) as Record<string, 'eliminated'>,
        }
      : {};

  return {
    ...raw,
    ...skipped,
    ...skippedContestants,
    responses,
    judge,
    ...(referenceJudge ? { referenceJudge } : {}),
    evaluation,
    live,
    ...(duels ? { duels } : {}),
  };
}
