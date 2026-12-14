import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowRight, Download, FileBarChart } from 'lucide-react';
import type { RunRecord, SavedPrompt, SessionRecord, StageSpec } from '../api';
import {
  cacheSession,
  canCancelSession,
  cancelSession,
  fetchSession,
  markSessionInterrupted,
  openSessionStream,
  resumeSession,
  fetchRun,
  getLiveRun,
  subscribeRunLive,
  listPrompts,
  savePrompt,
  updatePrompt,
  buildScenarioPack,
  downloadScenarioPack,
} from '../api';
import { applyEvent, denseStages, EvolutionHeatmap, ScoreHeatmap, FinalsPanel } from './runShared';
import { RunNarrative } from '../components/RunNarrative';
import { FailureDigest, DeltaBars, VariantPromptDrawer, JudgeDiagnostics } from '../components/RunInsights';
import { diffLines } from '../diff';
import { formatIterationGate, formatPValue, formatSignificanceOrigin, reportPValue } from '../engine/stats';
import { holdoutSkipReasonText } from '../engine/holdout';
import {
  convergenceReasonText,
  holdoutSkipReasonOf,
  reevalRunIdsOf,
  sessionConfirmationText,
  sessionOutcomeText,
  sessionRecommendationOf,
} from '../../../src/engine/sessionDecision.js';
import { sessionResumeRefusal } from '../../../src/engine/sessionResume.js';
import {
  SmoothTabs,
  SmoothTabsList,
  SmoothTabsTab,
  SmoothTabsPanels,
  SmoothTabsPanel,
} from '@/components/motion-ui/smooth-tabs';
import { CopyButton } from '@/components/motion-ui/copy-button';
import { Skeleton } from '@/components/motion-ui/skeleton';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Banner,
  DiffView,
  EmptyState,
  Pre,
  Screen,
  SectionHead,
  StatusPill,
  Tag,
} from '../components/primitives';
import { useToasts } from '../components/AppShell';
import { CancelHoldButton, OwnershipBanner, StopBanner } from '../components/RunControls';
import { StorageNotice } from '../components/StorageNotice';
import { cn } from '@/lib/utils';

// ---------------------------------------------------------------------------
// Cockpit de treino: acompanha a sessao inteira sem precisar entrar em cada
// /runs/:id. So o essencial — heatmap da rodada corrente, finais, evolucao
// entre rodadas e a escolha do melhor prompt.
// ---------------------------------------------------------------------------


/** Estudio final: escolher qualquer variante de qualquer rodada, ver o diff vs.
 *  o prompt original, copiar e salvar na biblioteca local. */
function BestPromptStudio({
  rounds,
  originalPrompt,
  defaultRunId,
  defaultCid,
  sessionId,
  holdoutAt,
}: {
  rounds: RunRecord[];
  originalPrompt: string;
  defaultRunId?: string;
  defaultCid?: string;
  sessionId: string;
  holdoutAt?: number;
}) {
  const { notify } = useToasts();
  // Variantes de cada rodada, ordenadas por judge-score (sem score vai pro fim).
  const data = useMemo(
    () =>
      rounds.map((r) => {
        const scores = r.judgeScoreByContestant ?? {};
        const variants = (r.contestants ?? [])
          .map((c) => ({
            id: c.id,
            label: c.label,
            isOriginal: c.isOriginal,
            techniqueId: c.techniqueId,
            systemPrompt: c.systemPrompt,
            score: scores[c.id],
          }))
          .sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
        return { iteration: r.iteration ?? 0, runId: r.id, variants };
      }),
    [rounds],
  );

  const [selRunId, setSelRunId] = useState<string | undefined>(defaultRunId ?? data[data.length - 1]?.runId);
  // F3: drawer do prompt da variante (aberto pelo DeltaBars).
  const [selCid, setSelCid] = useState<string | undefined>(defaultCid);
  const [view, setView] = useState<'diff' | 'prompt'>('diff');
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // web-code#14: prompts JÁ salvos desta sessão — salvar de novo pode virar uma
  // VERSÃO nova de um deles (o histórico/diff da biblioteca) em vez de duplicata.
  const [sameSession, setSameSession] = useState<SavedPrompt[]>([]);
  const [saveTarget, setSaveTarget] = useState<string>('new');

  // Quem o usuario ja escolheu a mao manda; enquanto ele nao escolheu, a
  // selecao SEGUE o campeao sugerido. Acompanhando a sessao ao vivo, `defaultRunId`
  // /`defaultCid` so existem depois da 1a rodada fechar — com `prev ?? …` a
  // sugestao nunca chegava e a tela ficava presa numa variante arbitraria.
  const escolhaManual = useRef(false);
  useEffect(() => {
    if (!data.length || escolhaManual.current) return;
    const run = data.find((d) => d.runId === defaultRunId) ?? data[data.length - 1];
    setSelRunId(run.runId);
    setSelCid(defaultCid ?? run.variants[0]?.id);
  }, [data, defaultRunId, defaultCid]);

  function escolher(runId: string | undefined, cid: string | undefined) {
    escolhaManual.current = true;
    if (runId !== undefined) setSelRunId(runId);
    setSelCid(cid);
  }

  const selRound = data.find((d) => d.runId === selRunId) ?? data[data.length - 1];
  const selVariant = selRound && selCid ? selRound.variants.find((v) => v.id === selCid) : undefined;
  const selPrompt = selVariant?.systemPrompt ?? '';
  // useMemo antes de qualquer early-return (regras dos hooks).
  const diff = useMemo(() => diffLines(originalPrompt, selPrompt), [originalPrompt, selPrompt]);

  // Trocar de rodada/variante reseta o form e o feedback de salvar.
  useEffect(() => {
    setSaveOpen(false);
    setSaved(false);
  }, [selRunId, selCid]);

  const roundTag = (it: number) => (it === holdoutAt ? 'holdout' : `rodada ${it + 1}`);

  function openSaveForm() {
    if (!selRound) return;
    setSaveName(`Prompt ${selVariant?.label ?? selCid ?? 'variante'} · ${roundTag(selRound.iteration)}`);
    setSaveOpen(true);
    setSameSession([]);
    setSaveTarget('new');
    listPrompts()
      .then((list) => {
        const mine = list.filter((p) => p.origin?.kind === 'training' && p.origin.sessionId === sessionId);
        setSameSession(mine);
        // Já existe prompt desta sessão: o default é a versão nova do mais recente.
        if (mine.length) setSaveTarget(mine[0].id);
      })
      .catch(() => undefined); // sem biblioteca legível: só "novo prompt"
  }

  async function saveToLibrary() {
    const name = saveName.trim();
    if (!selRound || !selPrompt || saving) return;
    const alvo = saveTarget === 'new' ? undefined : sameSession.find((p) => p.id === saveTarget);
    if (!alvo && !name) return;
    setSaving(true);
    try {
      if (alvo) {
        const before = alvo.version;
        const updated = await updatePrompt(alvo.id, {
          text: selPrompt,
          note: `treino ${sessionId.slice(0, 8)} · ${roundTag(selRound.iteration)} · ${selVariant?.label ?? selCid ?? 'variante'}`,
        });
        if (updated && updated.version > before) notify(`Salvo como v${updated.version} de “${updated.name}”.`);
        else notify(`O texto é igual à versão atual de “${alvo.name}” — nada a salvar.`);
      } else {
        await savePrompt({
          name,
          text: selPrompt,
          origin: {
            kind: 'training',
            sessionId,
            runId: selRound.runId,
            techniqueId: selVariant?.techniqueId,
            iteration: selRound.iteration,
            ...(selRound.iteration === holdoutAt ? { holdout: true } : {}),
          },
        });
        notify('Prompt salvo na biblioteca.');
      }
      setSaved(true);
      setSaveOpen(false);
    } catch (err) {
      // IMPL-022: agora a falha do IndexedDB chega aqui (antes o idbPut a engolia
      // e este aviso nunca aparecia) — com a causa (ex.: sem espaço).
      notify(`Não foi possível salvar na biblioteca: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setSaving(false);
    }
  }

  if (!selRound) return null;

  return (
    <div className="rounded-xl bg-card p-4 ring-1 ring-foreground/10">
      <label className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">Rodada</span>
        <select
          className="h-8 rounded-lg border border-input bg-background px-2 text-[13px] outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          value={selRunId ?? ''}
          onChange={(e) => {
            const rid = e.target.value;
            const r = data.find((d) => d.runId === rid);
            escolher(rid, r?.variants[0]?.id);
          }}
        >
          {data.map((d) => (
            <option key={d.runId} value={d.runId}>
              {d.iteration === holdoutAt ? 'Holdout' : `Rodada ${d.iteration + 1}`}
            </option>
          ))}
        </select>
      </label>

      <div className="mt-3 flex flex-col gap-1.5">
        {selRound.variants.map((v, idx) => (
          <button
            type="button"
            key={v.id}
            onClick={() => escolher(undefined, v.id)}
            disabled={!v.systemPrompt}
            title={v.systemPrompt ? '' : 'Esta variante não tem system prompt próprio.'}
            className={cn(
              'flex items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors',
              v.id === selCid ? 'border-primary bg-primary/10' : 'border-border hover:bg-muted',
              !v.systemPrompt && 'cursor-not-allowed opacity-50',
            )}
          >
            <span className="w-6 shrink-0 font-mono text-[12px] text-muted-foreground tabular">{idx + 1}º</span>
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="truncate text-[13px]">{v.label}</span>
              {v.isOriginal && <Tag>base</Tag>}
            </span>
            <span
              className="shrink-0 text-[12px] text-muted-foreground tabular"
              title={v.score === undefined ? undefined : `judge-score ${v.score.toFixed(1)}`}
            >
              {v.score === undefined ? '—' : `score ${Math.round(v.score)}`}
            </span>
          </button>
        ))}
      </div>

      {!selPrompt ? (
        <p className="mt-4 text-[13px] text-muted-foreground">
          Esta variante usa o contexto do cenário (sem system prompt próprio).
        </p>
      ) : (
        <SmoothTabs
          value={view}
          onValueChange={(v) => setView(v as 'diff' | 'prompt')}
          className="mt-4 flex flex-col gap-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* nowrap: as abas dividem a largura por igual e "Diff vs. original"
                quebrava em duas linhas, deixando a lista com o dobro da altura. */}
            <SmoothTabsList ariaLabel="Ver prompt ou diff" className="w-fit">
              <SmoothTabsTab value="diff" className="px-3 py-1.5 text-[13px] whitespace-nowrap">
                Diff vs. original
              </SmoothTabsTab>
              <SmoothTabsTab value="prompt" className="px-3 py-1.5 text-[13px] whitespace-nowrap">
                Prompt
              </SmoothTabsTab>
            </SmoothTabsList>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={openSaveForm} disabled={saved}>
                {saved ? 'Salvo' : 'Salvar na biblioteca'}
              </Button>
              {/* variant="icon": o default é uma pílula primary em mono-caixa-alta,
                  que gritava ao lado do botão de salvar. */}
              <CopyButton
                variant="icon"
                value={selPrompt}
                label="Copiar prompt"
                copiedLabel="Prompt copiado"
                className="h-7 rounded-lg"
              />
            </div>
          </div>

          <SmoothTabsPanels>
            <SmoothTabsPanel value="diff">
              <DiffView diff={diff} />
            </SmoothTabsPanel>
            <SmoothTabsPanel value="prompt">
              <Pre>{selPrompt}</Pre>
            </SmoothTabsPanel>
          </SmoothTabsPanels>
        </SmoothTabs>
      )}

      {saveOpen && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {sameSession.length > 0 && (
            <select
              className="h-8 rounded-lg border border-input bg-background px-2 text-[13px] outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              aria-label="Salvar como"
              value={saveTarget}
              onChange={(e) => setSaveTarget(e.target.value)}
            >
              {sameSession.map((p) => (
                <option key={p.id} value={p.id}>
                  {`Nova versão de “${p.name}” (hoje v${p.version})`}
                </option>
              ))}
              <option value="new">Novo prompt</option>
            </select>
          )}
          {saveTarget === 'new' && (
            <Input
              className="h-8 min-w-[16rem] flex-1"
              aria-label="Nome na biblioteca"
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
              placeholder="Nome na biblioteca"
            />
          )}
          <Button
            size="sm"
            onClick={() => void saveToLibrary()}
            disabled={saving || (saveTarget === 'new' && !saveName.trim())}
          >
            {saving ? 'Salvando…' : 'Salvar'}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setSaveOpen(false)}>
            Cancelar
          </Button>
        </div>
      )}

      {saved && (
        <p className="mt-3 text-[13px] text-muted-foreground">
          Salvo ·{' '}
          <Link className="text-primary underline-offset-4 hover:underline" to="/prompts">
            ver na biblioteca
          </Link>
        </p>
      )}
    </div>
  );
}

/**
 * web-live#2 / web-code#9: o record da sessão que o trainer MUTA em lugar
 * (`fetchSession`/snapshot devolvem a referência viva) nunca vira estado do
 * React como está — com a mesma referência, `setSession(vivo)` no
 * `session.finished` caía no bail-out do Object.is e a tela ficava "running",
 * "— ao vivo" e com o botão de cancelar para sempre. Uma cópia rasa por
 * evento basta: a página lê os arrays aninhados no render.
 */
function sessionSnapshot(rec: SessionRecord): SessionRecord {
  return { ...rec };
}

export function TrainingView() {
  const { sessionId } = useParams<{ sessionId: string }>();
  const navigate = useNavigate();
  const [session, setSession] = useState<SessionRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [liveRun, setLiveRun] = useState<RunRecord | null>(null);
  const [currentRunId, setCurrentRunId] = useState<string | undefined>(undefined);
  // F3: drawer do prompt da variante (aberto pelo DeltaBars).
  const [drawerVariant, setDrawerVariant] = useState<string | null>(null);
  const [pastRuns, setPastRuns] = useState<Record<string, RunRecord>>({});
  const [duelProgress, setDuelProgress] = useState<{ done: number; total: number } | null>(null);
  // Cancelar pedido: esconde o botão até o session.finished chegar.
  const [cancelRequested, setCancelRequested] = useState(false);
  // IMPL-023: o treino 'running' aberto aqui roda em OUTRA aba (ou sem Web Locks).
  const [ownership, setOwnership] = useState<'elsewhere' | 'unsupported' | null>(null);
  // D6 — retomada de sessão: teto da continuação (editável), chamada em voo e erro.
  const [resumeBudget, setResumeBudget] = useState('');
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  // Re-assina o stream depois de Retomar (a sessão vira 'running' nesta aba).
  const [sessionEpoch, setSessionEpoch] = useState(0);

  // Efeito A: eventos da SESSAO (iteracoes, snapshot, fim).
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    setCancelRequested(false);
    setOwnership(null);
    const refetch = () =>
      fetchSession(sessionId)
        .then((s) => {
          if (cancelled) return;
          setSession(sessionSnapshot(s));
          // Mesma regra do snapshot: mais runs do que iteracoes concluidas => a
          // ultima e a corrente (cobre a run de holdout, que NAO emite iteration.started).
          const doneN = s.bestPromptByIteration.length;
          const cur = s.runIds.length > doneN ? s.runIds[s.runIds.length - 1] : undefined;
          if (cur) setCurrentRunId(cur);
        })
        .catch((e) => !cancelled && setError(e.message));
    refetch();
    const close = openSessionStream(
      sessionId,
      (event) => {
        if (cancelled) return;
        if (event.type === 'ownership') {
          setOwnership(event.state);
          return;
        }
        if (event.type === 'snapshot') {
          const rec = event.record as SessionRecord;
          setSession(sessionSnapshot(rec));
          if (rec.status !== 'running') setOwnership(null);
          void cacheSession(rec);
          const doneN = rec.bestPromptByIteration.length;
          const cur = rec.runIds.length > doneN ? rec.runIds[rec.runIds.length - 1] : undefined;
          if (cur) setCurrentRunId(cur);
          return;
        }
        if (event.type === 'iteration.started') {
          setLiveRun(null);
          setCurrentRunId(event.runId);
          return;
        }
        if (event.type === 'iteration.finished') {
          fetchRun(event.runId)
            .then((r) => !cancelled && setPastRuns((prev) => ({ ...prev, [event.runId]: r })))
            .catch(() => undefined);
        }
        if (event.type === 'session.converged') {
          setSession((prev) =>
            prev ? { ...prev, convergedAtIteration: event.iteration, convergenceReason: event.reason } : prev,
          );
        }
        if (event.type === 'session.holdout') {
          setSession((prev) => (prev ? { ...prev, holdout: event.holdout } : prev));
        }
        if (event.type === 'session.finished') {
          // O fim chega com o record final: vira estado JÁ (sem esperar o
          // refetch), e a posse da aba deixa de importar.
          const rec = event.record as SessionRecord;
          setSession(sessionSnapshot(rec));
          setOwnership(null);
          void cacheSession(rec);
        }
        refetch();
      },
      () => refetch(),
    );
    return () => {
      cancelled = true;
      close();
    };
  }, [sessionId, sessionEpoch]);

  // Efeito B: assina o run da ITERACAO CORRENTE e dobra os eventos (applyEvent).
  useEffect(() => {
    setDuelProgress(null);
    if (!currentRunId) {
      setLiveRun(null);
      return;
    }
    let cancelled = false;
    const seed = getLiveRun(currentRunId);
    if (seed) setLiveRun(seed);
    // Runs de iteracao de treino NAO sao pre-cacheadas (so createRun cacheia), entao
    // o seed pode ser undefined ate run.started. O fetch de fallback e IDB e pode
    // resolver DEPOIS de a subscricao ja ter populado stages — nao pode sobrescrever
    // (prev ?? r); senao a rodada ao vivo "esvazia" ate run.finished.
    else fetchRun(currentRunId).then((r) => !cancelled && setLiveRun((prev) => prev ?? r)).catch(() => undefined);
    const unsub = subscribeRunLive(currentRunId, (e) => {
      if (cancelled) return;
      if (e.type === 'run.started' || e.type === 'run.finished') {
        setLiveRun(e.record);
        return;
      }
      // Progresso agregado dos duelos: nao entra no record (applyEvent devolve
      // `prev`), vive em estado proprio e alimenta o painel de finais.
      if (e.type === 'duel.progress') {
        setDuelProgress({ done: e.done, total: e.total });
        return;
      }
      setLiveRun((prev) => (prev ? applyEvent(prev, e) : prev));
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [currentRunId]);

  // Efeito C: backfill dos runs concluidos (inclui sessoes ja finalizadas).
  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    for (const rid of session.runIds ?? []) {
      if (rid === currentRunId || pastRuns[rid]) continue;
      fetchRun(rid)
        .then((r) => {
          if (!cancelled) setPastRuns((prev) => (prev[rid] ? prev : { ...prev, [rid]: r }));
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
    // pastRuns omitido de proposito (guardado por prev[rid]) p/ evitar loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, currentRunId]);

  // Rodadas conhecidas (concluidas + a corrente), ordenadas por iteracao.
  const rounds = useMemo(() => {
    const map = new Map<string, RunRecord>();
    for (const r of Object.values(pastRuns)) map.set(r.id, r);
    if (liveRun) map.set(liveRun.id, liveRun);
    return [...map.values()].filter((r) => r.iteration != null).sort((a, b) => (a.iteration ?? 0) - (b.iteration ?? 0));
  }, [pastRuns, liveRun]);

  // Cenarios do pacote: dedup por pergunta preferindo a versao COM gabarito;
  // fallback = cenarios pinados da sessao.
  const packScenarios = useMemo(() => {
    const byQuestion = new Map<string, StageSpec>();
    for (const r of rounds) {
      for (const st of denseStages(r.stages)) {
        const spec = st.spec;
        if (!spec?.question) continue;
        const prev = byQuestion.get(spec.question);
        if (!prev || (!prev.reference && spec.reference)) byQuestion.set(spec.question, spec);
      }
    }
    const list = [...byQuestion.values()];
    if (list.length) return list;
    return (session?.pinnedStages ?? []).filter((s) => s.question);
  }, [rounds, session]);

  if (error) {
    return (
      <Screen wide>
        <Banner tone="error">{error}</Banner>
      </Screen>
    );
  }

  if (!session) {
    return (
      <Screen wide>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-24 w-full rounded-xl" />
          <Skeleton className="h-64 w-full rounded-xl" />
        </div>
      </Screen>
    );
  }

  const done = session.bestPromptByIteration.length;
  const planned = session.config.iterations ?? 0;
  const isRunning = session.status === 'running';
  // Só a aba que roda o treino consegue abortá-lo (o motor vive nela).
  const cancellable = isRunning && !cancelRequested && canCancelSession(session.id);
  // A run de holdout e marcada com iteracao == planned ("rodada H"): em toda
  // lista de rodadas ela vira "Holdout", nunca "Rodada N+1".
  const holdoutAt = planned > 0 ? planned : undefined;
  // web-live#1 / web-code#5: o campeão da SESSÃO é o pós-gate da ÚLTIMA rodada
  // (cada entrada já carrega a última promoção) — a mesma regra do CLI
  // (`sessions winner`), do job manager e do "Pacote". Nunca ranquear rodadas
  // por `score`: são ouros de minibatches/elencos diferentes, não comparáveis
  // (o argmax abria o estúdio no ORIGINAL de uma rodada 1 cheia de ouros).
  const best = session.bestPromptByIteration.at(-1);
  const originalPrompt = session.config.basePrompt ?? '';
  // Rodada em foco: a corrente ao vivo, ou a ultima conhecida quando acabou.
  const roundShown = liveRun ?? rounds[rounds.length - 1];
  const roundLabel = roundShown
    ? roundShown.iteration === holdoutAt
      ? 'Holdout'
      : `Rodada ${(roundShown.iteration ?? 0) + 1}`
    : '';
  const showFinals = Boolean(
    roundShown &&
      ((roundShown.finalists?.length ?? 0) > 0 || denseStages(roundShown.stages).some((s) => s.duels)),
  );

  // Gates (holdout / significancia / convergencia) em UMA linha.
  const signed = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(1)}`;
  const gates: string[] = [];
  // IMPL-051: a convergência diz a rodada E o motivo (platão vs paciência).
  if (session.convergedAtIteration != null) {
    gates.push(
      `Convergiu na rodada ${session.convergedAtIteration + 1} (${convergenceReasonText(
        session.convergenceReason,
        session.config.patience,
      )})`,
    );
  }
  if (session.holdout) {
    const h = session.holdout;
    gates.push(
      `Holdout n=${h.n}: base ${h.controlScore.toFixed(0)} → campeão ${h.championScore.toFixed(0)} (${signed(h.gain)})${h.regressed ? ' — regrediu' : ''}`,
    );
  }
  if (session.significance !== undefined) {
    const sig = session.significance;
    // IMPL-001: relatório mostra o p BILATERAL do teste exato (o unilateral é o do gate).
    const rep = sig === null ? null : reportPValue(sig);
    // IMPL-050: toda saída de significância traz a ORIGEM do p (holdout |
    // seleção | sem p) — o mesmo rótulo do CLI.
    gates.push(
      rep === null
        ? `amostra insuficiente p/ significância (${formatSignificanceOrigin(null)})`
        : `${formatPValue(rep.p)} ${rep.kind === 'two-sided' ? 'bilateral' : '(bootstrap, legado)'} · ${formatSignificanceOrigin(sig)}`,
    );
  }
  // web-code#8: por que não houve holdout — gravado pelo motor (derivado em record antigo).
  const holdoutSkipReason = holdoutSkipReasonOf(session);
  // IMPL-050: a confirmação do campeão ("validado" só com holdout que CONFIRMOU).
  // Holdout pulado já tem o aviso próprio (abaixo); aqui entram o resultado do
  // holdout e a ausência por desenho (desligado, campeão = base).
  if (session.status !== 'running' && (session.holdout || (!session.holdoutSkipped && holdoutSkipReason))) {
    gates.push(`Confirmação: ${sessionConfirmationText(session)}`);
  }
  // IMPL-046: o veredito de recomendação com recusa honesta — o MESMO objeto
  // de `sessions show`/`sessions winner` (empate técnico diz Δ, IC, P e o n
  // sugerido; nunca "vencedor" sem evidência). Só com a sessão encerrada.
  const recommendation = session.status !== 'running' ? sessionRecommendationOf(session) : null;
  // E1/W2 — resultado da sessão SEM promoção com plano de rigor: "sem ganho
  // detectável acima de X pp" ou "sem poder para concluir", com o texto que o
  // motor gravou (`sessionOutcomeText`; a tela não recalcula nada). Ausente em
  // sessão sem plano/alvo (o texto de `main` continua igual).
  const outcomeText = session.status !== 'running' ? sessionOutcomeText(session) : undefined;

  // IMPL-002: gate de cada rodada — ganho bruto × corrigido × p ajustado (max-T).
  // web-code#18: a run PAGA da re-avaliação limpa fica alcançável pelo link.
  const gateLines = session.bestPromptByIteration
    .filter((it) => it.gate?.test)
    .map((it) => ({
      key: it.iteration,
      text: `Rodada ${it.iteration + 1} — ${formatIterationGate(it.gate!)}`,
      reevalRunId: it.gate?.reeval?.runId,
    }));

  function downloadPack() {
    if (!session || !packScenarios.length) return;
    const prompt = best?.systemPrompt
      ? { text: best.systemPrompt, source: 'champion' as const, label: `Campeão da rodada ${best.iteration + 1}` }
      : { text: session.config.basePrompt ?? '', source: 'base' as const, label: 'Prompt base' };
    downloadScenarioPack(buildScenarioPack({ theme: session.config.theme, prompt, scenarios: packScenarios }));
  }

  // D6 — a MESMA regra do CLI/MCP (`src/engine/sessionResume.ts`): só sessão
  // interrompida/cancelada/sem orçamento/com erro, com estado (`session-resume@1`)
  // e o MESMO contrato de juiz do início. Concluída/antiga não mostra Retomar.
  const resumable = Boolean(session.resumeState && sessionResumeRefusal(session as never) === null);
  const cfgBudget = Number((session.config as { budgetUsd?: number }).budgetUsd);
  const restante = Number.isFinite(cfgBudget)
    ? Math.max(0, cfgBudget - (session.totalCostUsd ?? 0) - (session.costLedger?.pendingUsd ?? 0))
    : 0;
  const budgetDefault = restante > 0 ? restante.toFixed(2) : Number.isFinite(cfgBudget) ? Math.max(cfgBudget, 5).toFixed(2) : '5.00';

  async function retomar() {
    if (!session || resuming) return;
    setResuming(true);
    setResumeError(null);
    try {
      const raw = (resumeBudget || budgetDefault).replace(',', '.');
      const budget = Number(raw);
      if (!Number.isFinite(budget) || budget <= 0) {
        throw new Error('Informe o teto da retomada em US$ (maior que zero).');
      }
      await resumeSession(session.id, { budgetUsd: budget });
      setSessionEpoch((n) => n + 1);
      const s = await fetchSession(session.id).catch(() => null);
      if (s) setSession(sessionSnapshot(s));
    } catch (e) {
      setResumeError(e instanceof Error ? e.message : String(e));
    } finally {
      setResuming(false);
    }
  }

  return (
    <Screen wide>
      <header className="rounded-xl bg-card p-5 ring-1 ring-foreground/10">
        <div className="flex flex-wrap items-start justify-between gap-6">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="font-heading text-xl font-medium tracking-tight">
                Treino <code className="font-mono text-[17px] text-muted-foreground">{session.id.slice(0, 8)}</code>
              </h1>
              <StatusPill status={session.status} />
            </div>
            <p className="mt-1.5 max-w-prose text-sm text-muted-foreground">
              {session.config.theme} ·{' '}
              <code className="font-mono text-[12.5px]">{session.config.contestantModelId}</code>
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-start gap-6">
            <div className="min-w-[5rem]">
              <div className="text-[11px] tracking-wide text-muted-foreground uppercase">rodada</div>
              <div className="mt-0.5 font-heading text-lg font-medium tabular">
                {done}/{planned}
              </div>
            </div>
            <div className="min-w-[5rem]">
              <div className="text-[11px] tracking-wide text-muted-foreground uppercase">
                {session.budgetUsd !== undefined ? 'custo / teto' : 'custo'}
              </div>
              <div className="mt-0.5 font-heading text-lg font-medium tabular">
                ${session.totalCostUsd.toFixed(4)}
                {session.budgetUsd !== undefined && (
                  <span className="text-sm text-muted-foreground"> / ${session.budgetUsd.toFixed(2)}</span>
                )}
              </div>
            </div>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border pt-4">
          <Button variant="outline" size="sm" onClick={downloadPack} disabled={!packScenarios.length}>
            <Download aria-hidden="true" />
            Pacote
          </Button>
          {/* Relatório de ciclos: quanto melhorou × quanto a mudança muda o custo. */}
          <Button size="sm" onClick={() => navigate(`/training/${session.id}/report`)} disabled={done === 0}>
            <FileBarChart aria-hidden="true" />
            Relatório de ciclos
          </Button>
          {resumable && (
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1 text-[12px] text-muted-foreground">
                Teto US$
                <Input
                  aria-label="Teto da retomada (US$)"
                  className="h-8 w-24"
                  inputMode="decimal"
                  value={resumeBudget || budgetDefault}
                  onChange={(e) => setResumeBudget(e.target.value)}
                  disabled={resuming}
                />
              </label>
              <Button size="sm" data-testid="session-resume" onClick={() => void retomar()} disabled={resuming}>
                {resuming ? 'Retomando…' : 'Retomar'}
              </Button>
            </div>
          )}
          {cancellable && (
            <div className="ml-auto">
              <CancelHoldButton
                onConfirm={() => {
                  if (cancelSession(session.id)) setCancelRequested(true);
                }}
              />
            </div>
          )}
          {isRunning && cancelRequested && (
            <span className="ml-auto text-[13px] text-muted-foreground">Cancelando…</span>
          )}
        </div>
      </header>

      {session.status === 'error' && session.error && (
        <Banner tone="error" className="mt-4">
          <strong>Treino falhou:</strong> {session.error}
        </Banner>
      )}
      {resumeError && (
        <Banner tone="error" className="mt-4">
          <strong>Não foi possível retomar:</strong> {resumeError}
        </Banner>
      )}
      <StopBanner
        className="mt-4"
        subject="treino"
        info={session}
        legacyText="Treino interrompido — o servidor reiniciou enquanto ele rodava."
      />
      <OwnershipBanner
        className="mt-4"
        subject="treino"
        state={isRunning ? ownership : null}
        onMarkInterrupted={() => {
          void markSessionInterrupted(session.id).then((s) => {
            if (!s) return;
            setSession(sessionSnapshot(s));
            if (s.status !== 'running') setOwnership(null);
          });
        }}
      />
      {/* IMPL-022: a sessão e as runs das rodadas gravam no IndexedDB. */}
      <StorageNotice
        className="mt-4"
        targets={[
          { subject: 'session', id: session.id },
          ...session.runIds.map((id) => ({ subject: 'run' as const, id })),
          // web-code#18: a re-avaliação limpa também grava — falha dela aparece aqui.
          ...reevalRunIdsOf(session).map((id) => ({ subject: 'run' as const, id })),
        ]}
      />
      {session.holdoutSkipped && (
        <Banner tone="warn" className="mt-4">
          {/* web-live#11: seleção < 20 cenários NÃO é "pulado" (nunca houve
              fatia reservada) — o título e o motivo vêm do registro. */}
          <strong>{holdoutSkipReason === 'min-scenarios' ? 'Sem holdout' : 'Holdout pulado'}</strong> (
          {holdoutSkipReason ? holdoutSkipReasonText(holdoutSkipReason) : 'motivo não registrado'}): o campeão NÃO foi
          validado em cenários reservados — o ganho pode ser sobreajuste à seleção de treino.
        </Banner>
      )}
      {gates.length > 0 && (
        <Banner tone={session.holdout?.regressed ? 'error' : 'neutral'} className="mt-4">
          {gates.join(' · ')}
        </Banner>
      )}
      {outcomeText && (
        <Banner tone="neutral" className="mt-4">
          <strong>Resultado:</strong> <span data-testid="session-outcome">{outcomeText}</span>
        </Banner>
      )}
      {recommendation && (
        <p className="mt-2 text-[13px] text-muted-foreground" data-testid="session-recommendation">
          {/* Mesma linha do `sessions show` ("recomendação (judge-score+ci): …"),
              com o veredito por extenso — a recusa ("inconclusiva") é resposta. */}
          <strong className="font-medium text-foreground">
            Recomendação {recommendation.verdict === 'conclusivo' ? 'conclusiva' : 'inconclusiva'} (
            {recommendation.ruler}):
          </strong>{' '}
          {recommendation.text}
        </p>
      )}
      {gateLines.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-xs text-muted-foreground" aria-label="Gate de promoção por rodada">
          {gateLines.map((l) => (
            <li key={l.key}>
              {l.text}
              {l.reevalRunId && (
                <>
                  {' · '}
                  <Link className="underline underline-offset-2 hover:text-foreground" to={`/runs/${l.reevalRunId}`}>
                    ver re-avaliação
                  </Link>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      {roundShown ? (
        <>
          <SectionHead
            status={
              <Link
                className="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline"
                to={`/runs/${roundShown.id}`}
              >
                detalhe
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            }
          >
            {roundLabel}
            {isRunning && ' — ao vivo'}
          </SectionHead>
          {/* Representação de ALTO NÍVEL da rodada (o mesmo painel da run):
              fases do pipeline, placar em linguagem simples e gasto — o heatmap
              continua a ser a camada de detalhe logo abaixo. */}
          <RunNarrative record={roundShown} duelProgress={isRunning ? duelProgress : null} />
          <ScoreHeatmap
            record={roundShown}
            ranked={roundShown.status === 'finished' || roundShown.status === 'inconclusive'}
            onStageClick={() => navigate(`/runs/${roundShown.id}`)}
          />

          {showFinals && (
            <>
              <SectionHead>Final da rodada</SectionHead>
              <FinalsPanel record={roundShown} progress={duelProgress} />
            </>
          )}

          {/* F3 (PLANO-PARIDADE): delta vs controle, onde falhou e diagnóstico
              do juiz — só depois de rodar o delta abre o drawer da variante. */}
          {!isRunning && (
            <>
              <DeltaBars record={roundShown} onVariantClick={setDrawerVariant} />
              <FailureDigest record={roundShown} />
              <JudgeDiagnostics record={roundShown} />
            </>
          )}
        </>
      ) : (
        <EmptyState>Preparando a rodada…</EmptyState>
      )}

      {/* Sem rodada carregada ainda (sessão recém-aberta: runs chegam depois) não
          há variante para mostrar — antes o drawer lia `undefined.contestants`
          e derrubava a tela inteira. */}
      {roundShown && (
        <VariantPromptDrawer record={roundShown} variantId={drawerVariant} onClose={() => setDrawerVariant(null)} />
      )}

      {rounds.length > 1 && (
        <>
          <SectionHead>Evolução</SectionHead>
          <EvolutionHeatmap rounds={rounds} holdoutAt={holdoutAt} />
        </>
      )}

      {rounds.length > 0 && (
        <>
          <SectionHead>Melhor prompt</SectionHead>
          <BestPromptStudio
            rounds={rounds}
            originalPrompt={originalPrompt}
            defaultRunId={best?.runId}
            defaultCid={best?.winnerContestantId}
            sessionId={session.id}
            holdoutAt={holdoutAt}
          />
        </>
      )}
    </Screen>
  );
}
