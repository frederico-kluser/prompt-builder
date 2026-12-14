import { useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, Check } from 'lucide-react';
import {
  SmoothTabs,
  SmoothTabsList,
  SmoothTabsTab,
  SmoothTabsPanels,
  SmoothTabsPanel,
} from '@/components/motion-ui/smooth-tabs';
import { Button } from '@/components/ui/button';
import { ModelSelector, type ModelTuning } from './ModelSelector';
import { AreaRow, LinkButton, NumRow, SwitchRow, TxtNumRow } from './formRows';
import { Banner, SettingGroup, SettingRow } from './primitives';
import { cn } from '@/lib/utils';
import type { OpenRouterModel, RigorPlan, RigorProfile, RunMode } from '../api';
import { MIN_SCENARIOS_FOR_HOLDOUT } from '../engine/holdout';
import {
  JURY_PANEL_MAX,
  JURY_PANEL_MIN,
  isJuryAlias,
  juryPanelIssues,
  type JuryAggregation,
} from '../engine/judgeJury';
import { DECISION_MODEL_DEFAULT } from '../../../src/engine/judgeEngine.js';
import { AREA_LIVRE, isAllowed, isSensitiveArea, type LgpdData } from '../lgpd';
import {
  TARGET_DELTA_PP_MAX,
  TARGET_DELTA_PP_MIN,
  TRAINING_DEFAULT_STAGES,
  targetDeltaPpProblem,
} from '../arenaForm';
import { SegmentedToggle, SegmentedToggleOption } from '@/components/motion-ui/segmented-toggle';
import { STAGES_ANCHORED_MAX, STAGES_MAX, type StageTerminalRecommendation } from '../newRunRules';
import { TerminalRecommendation } from './TerminalRecommendation';
import { stageCountMessage } from '../../../src/engine/stageCount.js';
import { GOALS, GoalCard, type GuidedGoal } from './goalCards';

export { GOALS, GoalCard, type GuidedGoal } from './goalCards';

/**
 * Fluxo GUIADO da Nova Run (pedido do dono: "configuração totalmente guiada").
 *
 * Uma pergunta por passo, em linguagem natural, sobre o MESMO estado do
 * formulário completo (`pages/NewRun.tsx`): o `GuidedSetup` não monta nenhum
 * `RunConfig` — ele só escreve nos setters que o `submit()` do NewRun já lê.
 * O rodapé (pendências + estimativa + Iniciar) continua único nos dois modos.
 *
 * `SmoothTabs` faz de trilho de passos: 5 painéis estáveis (os MESMOS em todos
 * os modos — nada de painel condicional), navegação livre (voltar/avançar e
 * clique direto no trilho), pois nada aqui é obrigatório antes do envio.
 *
 * IMPL-106 (d) na superfície GUIADA (decisão do dono, ef07ce2: o guiado é o
 * default e é um assistente — os campos de um passo não ficam à vista nos
 * outros). O critério "nenhum obrigatório oculto" vira aqui "nenhum obrigatório
 * oculto SEM pista visível": o passo com pendência ganha um ponto no TRILHO
 * (sempre à vista, com "pendente" no nome acessível), o rodapé fixo nomeia a
 * 1ª pendência e leva ao passo, e a Revisão lista todas com link. Contrato E2E
 * em test/ux-nova-run-e2e.test.ts (superfície guiada).
 */

/** As 5 seções da página única (IMPL-106) — mesmo vocabulário do NewRun. */
export type FormSection = 'cenarios' | 'sujeitos' | 'juizes' | 'avancado';

/** Pendência vinda do `problems()` do NewRun. */
export interface GuidedProblem {
  section: FormSection;
  text: string;
  /** Passo que mostra o campo, quando não é o da seção (ver `stepOfProblem`). */
  step?: GuidedStep;
  /** O campo só existe na configuração completa: o link a abre. */
  onlyComplete?: boolean;
}

export type GuidedStep = 'objetivo' | 'teste' | 'participantes' | 'limites' | 'revisao';

export const GUIDED_STEPS: GuidedStep[] = ['objetivo', 'teste', 'participantes', 'limites', 'revisao'];

const STEP_LABEL: Record<GuidedStep, string> = {
  objetivo: 'Objetivo',
  teste: 'Teste',
  participantes: 'Participantes',
  limites: 'Limites',
  revisao: 'Revisão',
};

/** Passo que resolve cada pendência do formulário (usado pelo rodapé e aqui). */
export const SECTION_STEP: Record<FormSection, GuidedStep> = {
  cenarios: 'teste',
  sujeitos: 'participantes',
  juizes: 'participantes',
  avancado: 'limites',
};

/**
 * Passo que RESOLVE a pendência: o explícito (campo que mora num passo diferente
 * do da sua seção — ex.: o gabarito, no Avançado da completa e em
 * "Participantes" aqui) ou o da seção.
 */
export function stepOfProblem(pr: GuidedProblem): GuidedStep {
  return pr.step ?? SECTION_STEP[pr.section];
}

/* --------------------------------------------------- W2: rigor e plano */

const RIGOR_LABEL: Record<RigorProfile, string> = {
  rapido: 'Rápido',
  padrao: 'Padrão',
  rigoroso: 'Rigoroso',
  exaustivo: 'Exaustivo',
};

export interface RigorPlanPanelProps {
  /** Perfil escolhido; `undefined` = sem perfil (a tela mostra "Rápido"). */
  rigor: RigorProfile | undefined;
  onRigorChange: (v: RigorProfile | undefined) => void;
  /** `sampling.targetDeltaPp` digitado (ausente = o alvo do perfil). */
  targetDeltaPp?: number;
  onTargetDeltaPpChange?: (v: number | undefined) => void;
  /** Plano resolvido pelo motor (`rigorPlanForForm`); null enquanto calcula. */
  plan: RigorPlan | null;
  /** Linhas PT-BR do plano (`formatRigorPlan` do motor, carregado sob demanda). */
  linhas?: readonly string[];
  /** Simulação/estimação em andamento (o card diz "calculando", não trava). */
  calculating?: boolean;
  /** Falha ao carregar/calcular o plano (mensagem crua; a tela não esconde). */
  erro?: string | null;
}

/**
 * W2 — segmentado "Rigor" + o PLANO ao lado, nas DUAS superfícies. O plano é o
 * do motor (`src/engine/rigor.ts`, via shim): as linhas são as MESMAS do
 * `--dry-run`/`estimate` (`formatRigorPlan`) — cenários, P(validar) do
 * ganho-alvo, menor ganho certificável, custo mínimo/máximo, origem do ruído e
 * pendências. A SPA não recalcula número nenhum nem duplica a tabela de perfis
 * (lê `RIGOR_PROFILES_TABLE` do motor só para o rótulo/resumo).
 */
export function RigorPlanPanel(p: RigorPlanPanelProps) {
  const [alvoAberto, setAlvoAberto] = useState(false);
  const valor: RigorProfile = p.rigor ?? 'rapido';
  // O resumo usa os números do PRÓPRIO plano (motor), não uma segunda tabela de
  // perfis no front. Sem plano ainda (simulação), o texto é o estado da tela.
  const resumo = p.plan
    ? p.plan.targetDeltaPp === null
      ? 'Exploratório: usa a configuração atual, sem ganho-alvo.'
      : `Confirmatório: tenta certificar ganhos de ${String(p.plan.targetDeltaPp).replace('.', ',')} pp ou mais ` +
        `(teto de ${p.plan.scenarios.requested} cenários ancorados, ${p.plan.stops.count} parada${p.plan.stops.count === 1 ? '' : 's'}).`
    : valor === 'rapido'
      ? 'Exploratório: usa a configuração atual, sem ganho-alvo.'
      : 'Confirmatório: o plano do motor aparece assim que a simulação terminar.';
  const linhas = p.linhas ?? [];
  const alvoProblema = targetDeltaPpProblem(p.targetDeltaPp);
  const mostrarAlvo = p.targetDeltaPp !== undefined || alvoAberto;
  return (
    <div className="flex w-full flex-col gap-3" data-rigor="">
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-medium text-foreground">Rigor</span>
          <SegmentedToggle
            value={valor}
            onChange={(v) => p.onRigorChange(v === 'rapido' ? undefined : (v as RigorProfile))}
            ariaLabel="Rigor"
            className="w-[300px] max-w-full"
          >
            {(['rapido', 'padrao', 'rigoroso', 'exaustivo'] as const).map((id) => (
              <SegmentedToggleOption key={id} value={id}>
                {RIGOR_LABEL[id]}
              </SegmentedToggleOption>
            ))}
          </SegmentedToggle>
        </div>
        <p className="text-[13px] leading-relaxed text-muted-foreground">{resumo}</p>
      </div>
      {/* O ganho-alvo só é oferecido com um perfil escolhido (ou quando o
          arquivo já o trouxe): no default "Rápido" não há o que sobrepor, e
          assim o formulário não ganha uma parada de Tab a mais. */}
      {p.onTargetDeltaPpChange && (p.rigor !== undefined || p.targetDeltaPp !== undefined || alvoAberto) && (
        <div className="flex flex-col gap-1.5">
          {mostrarAlvo ? (
            <TxtNumRow
              label="Ganho-alvo (p.p.)"
              sub="Vence o alvo do perfil de rigor. Vazio = usa o ganho-alvo do perfil."
              value={p.targetDeltaPp !== undefined ? String(p.targetDeltaPp) : ''}
              onChange={(texto) => {
                if (texto.trim() === '') return p.onTargetDeltaPpChange?.(undefined);
                const n = Number(texto);
                if (Number.isFinite(n)) p.onTargetDeltaPpChange?.(n);
              }}
              min={TARGET_DELTA_PP_MIN}
              max={TARGET_DELTA_PP_MAX}
              step={1}
              placeholder={p.plan?.targetDeltaPp !== null && p.plan?.targetDeltaPp !== undefined ? String(p.plan.targetDeltaPp) : 'sem alvo'}
            />
          ) : (
            <LinkButton onClick={() => setAlvoAberto(true)}>ajustar ganho-alvo (p.p.)</LinkButton>
          )}
          {alvoProblema && <Banner tone="warn">{alvoProblema}</Banner>}
        </div>
      )}
      <div className="rounded-lg border border-border bg-muted/40 px-3 py-2.5" data-rigor-plan="">
        <div className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
          Plano do rigor (o mesmo do --dry-run)
        </div>
        {p.calculating ? (
          <p className="mt-1 text-[13px] text-muted-foreground">
            Calculando o plano (simulação de 1.000 ensaios com o ruído do laboratório)…
          </p>
        ) : p.plan ? (
          <ul className="mt-1 flex flex-col gap-0.5 text-[13px] leading-relaxed text-muted-foreground">
            {linhas.map((linha, i) => (
              <li key={i}>{linha}</li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-[13px] text-muted-foreground">—</p>
        )}
        {p.plan && !p.plan.cost && (
          <p className="mt-1 text-[12px] text-muted-foreground">
            Custo do plano indisponível: o catálogo de preços não carregou — a faixa mínima/máxima não foi estimada.
          </p>
        )}
        {p.plan && p.plan.issues.length > 0 && (
          <Banner tone="warn" className="mt-2">
            {stageCountMessage(p.plan.issues)}
          </Banner>
        )}
        {p.erro && !p.calculating && (
          <Banner tone="warn" className="mt-2">
            Não foi possível calcular o plano de rigor: {p.erro}
          </Banner>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------- W2: júri do juiz */

export interface JuryPickerProps {
  panel: string[];
  onPanelChange: (ids: string[]) => void;
  aggregation: JuryAggregation;
  onAggregationChange: (a: JuryAggregation) => void;
  /** Catálogo `GET /models?output_modalities=decisions` (só snapshots entram). */
  decisionModels: readonly OpenRouterModel[];
  decisionModelsLoading?: boolean;
  decisionModelsError?: string | null;
  /** LGPD: a área sensível remove membros sem rota ZDR no pré-voo. */
  lgpd?: LgpdData | null;
  complianceArea?: string;
  includeRessalvas?: boolean;
  defaultOpen?: boolean;
}

/**
 * W2 — seletor do JÚRI do juiz de decisão (`judging.decision.panel` +
 * `aggregation`). Só snapshots do catálogo de decisões (alias `~`/`-latest`
 * ficam fora; o motor recusa e o `problems()` bloqueia o envio), 2–5 membros
 * (o 1º é o principal). Avisa sobre ZDR (membros sem rota saem do júri na área
 * sensível) e sobre modelos gratuitos (`:free` tem limite de requisições).
 * Agregação: `unanimous` (default) ou `majority`. Sem `judgeEngine: 'decision'`
 * o controle não é oferecido (a chamada não usa júri de decisão).
 */
export function JuryPicker(p: JuryPickerProps) {
  const [aberto, setAberto] = useState(p.defaultOpen ?? p.panel.length > 0);
  const snapshots = p.decisionModels
    .filter((m) => !isJuryAlias(m.id))
    .slice()
    .sort((a, b) =>
      a.id === DECISION_MODEL_DEFAULT ? -1 : b.id === DECISION_MODEL_DEFAULT ? 1 : a.id.localeCompare(b.id),
    );
  const aliases = p.decisionModels.filter((m) => isJuryAlias(m.id)).length;
  const issues = p.panel.length > 0 ? juryPanelIssues(p.panel) : [];
  const gratuitos = p.panel.filter((id) => id.endsWith(':free'));
  const conhecidos = new Set(p.decisionModels.map((m) => m.id));
  const forasDoCatalogo = p.panel.filter((id) => !conhecidos.has(id));
  const sensivel =
    !!p.lgpd && !!p.complianceArea && p.complianceArea !== AREA_LIVRE && isSensitiveArea(p.complianceArea, p.lgpd);
  const semZdr = sensivel
    ? p.panel.filter((id) => !isAllowed(id, p.complianceArea!, p.includeRessalvas === true, p.lgpd!))
    : [];

  function toggle(id: string) {
    if (p.panel.includes(id)) {
      p.onPanelChange(p.panel.filter((x) => x !== id));
      return;
    }
    if (p.panel.length >= JURY_PANEL_MAX) return;
    p.onPanelChange([...p.panel, id]);
  }

  return (
    <div className="flex w-full flex-col gap-2" data-jury="">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-foreground">Júri do juiz de decisão</span>
          {p.panel.length > 0 && (
            <span className="text-[12px] text-muted-foreground">
              {p.panel.length} membro{p.panel.length === 1 ? '' : 's'} ·{' '}
              {p.aggregation === 'majority' ? 'maioria' : 'unânime'}
            </span>
          )}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-expanded={aberto}
          onClick={() => setAberto((v) => !v)}
        >
          {aberto ? 'Fechar júri' : p.panel.length > 0 ? 'Editar júri' : 'Montar júri'}
        </Button>
      </div>
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        {p.panel.length === 0
          ? 'Sem júri: o modelo de decisão julga cada resposta sozinho; o que ficar na banda de dúvida escala para os juízes acima.'
          : `Membros: ${p.panel.join(' + ')} — o 1º (${p.panel[0]}) é o principal; o acordo entre os vereditos decide e a divergência escala ao painel LLM.`}
      </p>
      {gratuitos.length > 0 && (
        <Banner tone="warn">
          Modelo gratuito no júri: {gratuitos.join(', ')} — o OpenRouter aplica limite de requisições em modelos{' '}
          <code className="font-mono text-[12px]">:free</code>; o membro pode falhar ou recusar e sair da votação
          (com menos de 2 votos válidos a célula fica <code className="font-mono text-[12px]">failed</code> e escala ao
          painel).
        </Banner>
      )}
      {semZdr.length > 0 && (
        <Banner tone="warn">
          LGPD ({p.complianceArea}): sem rota ZDR na allowlist — {semZdr.join(', ')}. Membro sem rota ZDR sai do júri
          no pré-voo; com menos de 2 membros válidos o júri não atua e vale o caminho de juiz único/cascata.
        </Banner>
      )}
      {issues.length > 0 && (
        <Banner tone="warn">{issues.map((i) => i.message).join(' ')}</Banner>
      )}
      <p className="text-[12px] leading-relaxed text-muted-foreground">
        ZDR: o júri são modelos de decisão do catálogo <code className="font-mono text-[11.5px]">output_modalities=decisions</code>{' '}
        (snapshots; aliases móveis ficam fora). Em área LGPD sensível, só entram membros com rota ZDR na allowlist —
        os demais saem do júri no pré-voo e ficam registrados. O júri exige {JURY_PANEL_MIN} a {JURY_PANEL_MAX} modelos
        distintos.
      </p>
      {p.panel.length > 0 && (
        <SettingRow
          label="Agregação do júri"
          sub={
            p.aggregation === 'majority'
              ? 'Maioria estrita decide sozinha (auto); sem maioria, a célula abstém e escala ao painel LLM.'
              : 'Só a unanimidade decide sozinha (auto); divergência com maioria estrita escala (hitl) e sem maioria abstém.'
          }
        >
          <SegmentedToggle
            value={p.aggregation}
            onChange={(v) => p.onAggregationChange(v as JuryAggregation)}
            ariaLabel="Agregação do júri"
            className="w-[220px]"
          >
            <SegmentedToggleOption value="unanimous">Unânime</SegmentedToggleOption>
            <SegmentedToggleOption value="majority">Maioria</SegmentedToggleOption>
          </SegmentedToggle>
        </SettingRow>
      )}
      {aberto && (
        <div className="flex flex-col gap-1.5 rounded-lg border border-border p-3" data-jury-list="">
          {p.decisionModelsLoading && (
            <p className="text-[13px] text-muted-foreground">Carregando o catálogo de modelos de decisão…</p>
          )}
          {p.decisionModelsError && (
            <Banner tone="warn">
              Catálogo de decisões indisponível ({p.decisionModelsError}). Os ids do júri podem vir pelo arquivo JSON
              (<code className="font-mono text-[12px]">judging.decision.panel</code>).
            </Banner>
          )}
          {!p.decisionModelsLoading && !p.decisionModelsError && snapshots.length === 0 && (
            <p className="text-[13px] text-muted-foreground">Nenhum modelo de decisão no catálogo.</p>
          )}
          {snapshots.map((m) => {
            const sel = p.panel.includes(m.id);
            const idx = p.panel.indexOf(m.id);
            const livre = m.id.endsWith(':free');
            const zdrOk = !sensivel || isAllowed(m.id, p.complianceArea!, p.includeRessalvas === true, p.lgpd!);
            return (
              <label
                key={m.id}
                className={cn(
                  'flex cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 hover:bg-muted/50',
                  !sel && p.panel.length >= JURY_PANEL_MAX && 'cursor-not-allowed opacity-60',
                )}
              >
                <input
                  type="checkbox"
                  className="mt-0.5 accent-[var(--primary)]"
                  checked={sel}
                  disabled={!sel && p.panel.length >= JURY_PANEL_MAX}
                  onChange={() => toggle(m.id)}
                  aria-label={`Júri: ${m.name ?? m.id}`}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5 text-[13px]">
                    <span className="font-medium text-foreground">{m.name ?? m.id}</span>
                    {sel && idx === 0 && (
                      <span className="rounded bg-primary/10 px-1.5 text-[11px] text-primary">1º · principal</span>
                    )}
                    {sel && idx > 0 && (
                      <span className="rounded bg-muted px-1.5 text-[11px] text-muted-foreground">{idx + 1}º</span>
                    )}
                    {livre && (
                      <span className="rounded bg-parcial-soft px-1.5 text-[11px] text-foreground">
                        grátis · limite de requisições
                      </span>
                    )}
                    {!zdrOk && (
                      <span className="rounded bg-muted px-1.5 text-[11px] text-muted-foreground">sem rota ZDR</span>
                    )}
                  </span>
                  <code className="block font-mono text-[11.5px] text-muted-foreground">{m.id}</code>
                </span>
              </label>
            );
          })}
          {forasDoCatalogo.length > 0 && (
            <p className="text-[12px] text-muted-foreground">
              Fora do catálogo (mantidos do arquivo): {forasDoCatalogo.join(', ')}.
            </p>
          )}
          {aliases > 0 && (
            <p className="text-[12px] text-muted-foreground">
              {aliases} alias{aliases === 1 ? '' : 'es'} móvel{aliases === 1 ? '' : 'eis'} do catálogo ficou
              {aliases === 1 ? '' : 'ram'} fora: o júri só aceita snapshots.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------- props */

export interface GuidedSetupProps {
  step: GuidedStep;
  onStepChange: (s: GuidedStep) => void;
  mode: RunMode;
  setMode: (m: RunMode) => void;
  theme: string;
  setTheme: (v: string) => void;
  basePrompt: string;
  setBasePrompt: (v: string) => void;
  stages: number;
  /** Nº de cenários EFETIVO (clamp 1–50 + seeds) — o que o plano descreve. */
  plannedStages: number;
  setStages: (v: number) => void;
  /** Cenários vindos de arquivo (pacote/seed ou etapas cruas) — web-live#14. */
  importedCount: number;
  /** Quantos dos importados já trazem gabarito (referência) próprio. */
  importedRefs: number;
  /** Etapas cruas importadas: o arquivo FIXA o total (o nº de cenários não vale). */
  importedFixed: boolean;
  /** O gerador vai ser chamado (ainda falta cenário para o total). */
  precisaGerar: boolean;
  /** D2/W1: teto do campo "Quantos" vindo de `stageFormPlan` (50 sintético / 5.000 ancorado). */
  stageMax?: number;
  /**
   * D2/W1: cenários da biblioteca (`scenarios.from: 'library'`) — a SPA não a
   * resolve; o plano e o passo Limites dizem isso e recomendam o terminal.
   */
  library?: { profile: string; count: number } | null;
  /**
   * D2/W1: recomendação do terminal (acima do limite da aba ou biblioteca),
   * com o comando e o config exportado. Ausente = o config roda na aba.
   */
  terminal?: StageTerminalRecommendation | null;
  /** Baixa o config exportado (o mesmo «Exportar JSON» da Nova Run). */
  onExportConfig?: () => void;
  /**
   * Julgamento por referência efetivo (gabarito gerado por cenário). Desligado
   * — comparar modelos, o default — o juiz ranqueia lado a lado e não há final
   * (web-live#10), salvo nos cenários importados com referência.
   */
  referenceJudging: boolean;
  /** web-live#5: aviso de poder do treino (null = suficiente). */
  trainingPower?: { blocking: boolean; text: string } | null;
  budget: string;
  /** Teto EFETIVO (vazio/inválido = undefined) — o plano não repete texto inválido. */
  budgetNum?: number;
  setBudget: (v: string) => void;
  competitors: string[];
  setCompetitors: (v: string[]) => void;
  contestantModel: string[];
  setContestantModel: (v: string[]) => void;
  datagen: string[];
  setDatagen: (v: string[]) => void;
  judge: string[];
  setJudge: (v: string[]) => void;
  /** Gabarito (IMPL-048): obrigatório em teste/treino, distinto de juízes e do modelo sob teste. */
  referenceModel: string[];
  setReferenceModel: (v: string[]) => void;
  duelsOn: boolean;
  setDuelsOn: (v: boolean) => void;
  finalists: number;
  setFinalists: (v: number) => void;
  models: OpenRouterModel[];
  modelsLoading: boolean;
  tuning: Record<string, ModelTuning>;
  onTuningChange: (modelId: string, patch: Partial<ModelTuning>) => void;
  problems: GuidedProblem[];
  /** Estimativa do rodapé (mesma conta), para o plano em linguagem natural. */
  estimate: { low: number; high: number } | null;
  /** Sai para o formulário completo (mesmo estado). */
  onOpenClassic: () => void;
  /** Já tentou iniciar: o ponto de pendência do trilho fica vermelho (como nas seções). */
  tried?: boolean;
  /* ---- W2: rigor, plano e júri (opcionais p/ testes e telas sem os campos) ---- */
  rigor?: RigorProfile;
  setRigor?: (v: RigorProfile | undefined) => void;
  samplingTargetDeltaPp?: number;
  setSamplingTargetDeltaPp?: (v: number | undefined) => void;
  /** Plano resolvido pelo motor (`rigorPlanForForm`); null enquanto calcula. */
  rigorPlan?: RigorPlan | null;
  rigorLinhas?: readonly string[];
  rigorCalculating?: boolean;
  rigorErro?: string | null;
  /** Júri do juiz de decisão: 2–5 snapshots (o 1º é o principal). */
  juryPanel?: string[];
  juryAggregation?: JuryAggregation;
  judgeEngine?: 'decision' | 'llm';
  lgpd?: LgpdData | null;
  complianceArea?: string;
  includeRessalvas?: boolean;
}

function usd(v: number): string {
  if (!v) return 'US$ 0';
  return `US$ ${v.toFixed(v < 1 ? 4 : 2)}`;
}

/** Rótulo de um modelo pelo catálogo (fallback: o id). */
function labelOf(models: OpenRouterModel[], id: string | undefined): string {
  if (!id) return '—';
  const m = models.find((x) => x.id === id);
  return (m as { name?: string } | undefined)?.name ?? id;
}

/** O plano da run em linguagem natural — a representação de ALTO NÍVEL do config. */
function RunPlan({ p }: { p: GuidedSetupProps }) {
  const isCompare = p.mode === 'compare';
  const tema = p.theme.trim();
  const gerador = labelOf(p.models, p.datagen[0]);
  const juizes = p.judge.map((id) => labelOf(p.models, id)).filter(Boolean);
  const competidores = isCompare
    ? p.competitors.map((id) => labelOf(p.models, id))
    : [labelOf(p.models, p.contestantModel[0])];
  const lista =
    competidores.length > 1
      ? `${competidores.slice(0, -1).join(', ')} e ${competidores.at(-1)}`
      : competidores[0] ?? '—';

  const cen = (n: number) => `${n} cenário${n === 1 ? '' : 's'}`;
  const sobreTema = tema ? `sobre “${tema.slice(0, 90)}${tema.length > 90 ? '…' : ''}”` : 'a partir do tema';
  // web-live#14: o plano descreve o que a run VAI fazer — com cenários do
  // arquivo o gerador cria só o que falta (ou nem é chamado).
  // Concordância: "1 cenário vem", "2 cenários vêm".
  const vem = (n: number) => (n === 1 ? 'vem' : 'vêm');
  const cenarios = p.library
    ? `Os ${cen(p.library.count)} vêm da biblioteca "${p.library.profile}" — resolvidos no terminal (a SPA não lê a biblioteca).`
    : p.importedCount > 0 && !p.precisaGerar
      ? p.importedCount === 1
        ? 'O cenário importado é usado como está — o gerador não é chamado.'
        : `Os ${cen(p.importedCount)} importados são usados como estão — o gerador não é chamado.`
      : p.importedCount > 0
        ? `${cen(p.importedCount)} ${vem(p.importedCount)} do arquivo; o gerador ${gerador} cria mais ${p.plannedStages - p.importedCount} ${sobreTema}.`
        : `O gerador ${gerador} cria ${cen(p.plannedStages)} ${sobreTema}.`;
  // web-live#10: comparando modelos (default) NÃO há gabarito — o juiz ranqueia
  // lado a lado e não há final. Só cenário importado com referência tem régua.
  const temGabarito = p.referenceJudging || p.importedRefs > 0;
  const quemGabarita = p.referenceModel[0]
    ? labelOf(p.models, p.referenceModel[0])
    : juizes[0]
      ? `${juizes[0]} (o 1º juiz)`
      : null;
  const gabaritoPasso = !p.referenceJudging
    ? null
    : p.importedRefs >= p.plannedStages
      ? 'Todos os cenários já trazem o gabarito — a resposta ideal — do arquivo.'
      : quemGabarita
        ? `O modelo ${quemGabarita} escreve o gabarito — a resposta ideal — de cada cenário${p.importedRefs > 0 ? ` que ainda não o traz (${p.importedRefs} já ${vem(p.importedRefs)} do arquivo)` : ''}.`
        : null;
  const juiz = `O juiz ${juizes.join(' + ') || '—'}`;
  const julgamento = p.referenceJudging
    ? `${juiz} compara cada resposta com o gabarito e dá um veredito: resolve, parcial ou não resolve.`
    : p.importedRefs > 0
      ? `${juiz} compara com o gabarito ${p.importedRefs === 1 ? 'no cenário importado que o traz' : `nos ${cen(p.importedRefs)} importados que o trazem`} (resolve, parcial ou não resolve); nos demais, compara as respostas lado a lado e as ranqueia.`
      : `${juiz} compara as respostas lado a lado — sem gabarito — e as ranqueia em cada cenário.`;
  const final = !temGabarito
    ? 'Sem duelo final: os duelos exigem gabarito — o vencedor sai do ranking do juiz.'
    : p.duelsOn && p.finalists > 0
      ? `No fim, os ${p.finalists} melhores duelam entre si em todos os cenários${p.referenceJudging ? '' : ' com gabarito'} — o duelo final confirma o vencedor.`
      : 'Sem duelo final: o vencedor sai do placar de vereditos.';
  // W2 — o plano de rigor (quando o perfil/alvo foi escolhido) entra no resumo
  // em linguagem natural, com os números do motor (mesmo `RigorPlan`).
  const planoRigor =
    p.rigorPlan && (p.rigor !== undefined || p.samplingTargetDeltaPp !== undefined)
      ? p.rigorPlan.shortfall
        ? `Rigor ${p.rigorPlan.profile} (${p.rigorPlan.label}): ${p.rigorPlan.shortfall.message}.`
        : `Rigor ${p.rigorPlan.profile} (${p.rigorPlan.label}): ${cen(p.rigorPlan.scenarios.total)}` +
          (p.rigorPlan.probability?.pValidated !== null && p.rigorPlan.probability?.pValidated !== undefined
            ? `; P(validar) para +${p.rigorPlan.probability.targetDeltaPp} pp: ${Math.round(p.rigorPlan.probability.pValidated * 100)}%`
            : p.rigorPlan.targetDeltaPp === null
              ? '; sem ganho-alvo'
              : '') +
          (p.rigorPlan.certifiableDeltaPp !== null
            ? `; menor ganho certificável: ${String(p.rigorPlan.certifiableDeltaPp).replace('.', ',')} pp ou mais`
            : '') +
          '.'
      : null;
  const passos = [
    cenarios,
    gabaritoPasso,
    isCompare
      ? `Os modelos ${lista} respondem a todos os cenários, nas mesmas condições.`
      : `O modelo ${lista} responde a cada cenário ${p.mode === 'training' ? 'com o prompt atual e as variantes que o desafiam, rodada a rodada' : 'com cada versão do prompt'}.`,
    julgamento,
    final,
    planoRigor,
    p.mode === 'training'
      ? p.plannedStages >= MIN_SCENARIOS_FOR_HOLDOUT
        ? 'No treino, uma variante só vira campeã se superar a atual com margem e passar no teste de significância; a sessão termina num teste cego (holdout).'
        : `No treino, uma variante só vira campeã se superar a atual com margem e passar no teste de significância. Com menos de ${MIN_SCENARIOS_FOR_HOLDOUT} cenários não há teste cego (holdout): o campeão sai só com confirmação fraca.`
      : null,
    // web-live#5: poucos cenários = o teste de significância não deixa promover.
    p.mode === 'training' && p.trainingPower ? p.trainingPower.text : null,
  ].filter(Boolean) as string[];

  return (
    <div className="flex flex-col gap-4">
      <ol className="flex flex-col gap-3">
        {passos.map((texto, i) => (
          <li key={i} className="flex gap-3">
            <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-muted font-mono text-[11px] text-muted-foreground tabular">
              {i + 1}
            </span>
            <span className="text-sm leading-relaxed">{texto}</span>
          </li>
        ))}
      </ol>
      <p className="border-t border-border pt-3 text-[13px] text-muted-foreground">
        {/* web-live#14: só o teto VÁLIDO vira promessa; o inválido é pendência. */}
        {p.budgetNum !== undefined
          ? `A run para sozinha antes de passar de ${usd(p.budgetNum)}.`
          : p.budget.trim()
            ? 'Teto de gasto inválido — corrija no passo Limites.'
            : 'Sem teto de gasto definido — recomenda-se colocar um.'}{' '}
        {p.estimate ? `Estimativa desta configuração: ${usd(p.estimate.low)} – ${usd(p.estimate.high)}.` : ''}
      </p>
    </div>
  );
}

export function GuidedSetup(p: GuidedSetupProps) {
  const isCompare = p.mode === 'compare';
  const stepIdx = GUIDED_STEPS.indexOf(p.step);

  // Um passo está "resolvido" quando nenhuma pendência vive nele. O objetivo
  // está sempre resolvido (escolher é opcional — o default já roda).
  const pendentes = useMemo(() => {
    const por = new Map<GuidedStep, GuidedProblem[]>();
    for (const pr of p.problems) {
      const s = stepOfProblem(pr);
      por.set(s, [...(por.get(s) ?? []), pr]);
    }
    return por;
  }, [p.problems]);

  function resolvido(step: GuidedStep): boolean {
    return step !== 'revisao' && step !== 'objetivo' && !(pendentes.get(step)?.length);
  }

  /** Passo com campo obrigatório pendente (a Revisão só lista, não pisca). */
  function pendente(step: GuidedStep): boolean {
    return step !== 'revisao' && !!pendentes.get(step)?.length;
  }

  function go(delta: number) {
    const next = GUIDED_STEPS[Math.min(GUIDED_STEPS.length - 1, Math.max(0, stepIdx + delta))];
    p.onStepChange(next);
  }

  // Escolher o objetivo aplica também o preset correspondente: no teste de
  // prompts as variantes nascem automaticamente (o manual fica no modo completo).
  function pickGoal(id: RunMode) {
    p.setMode(id);
    if (id !== 'compare') p.setContestantModel(p.contestantModel.length ? p.contestantModel : []);
  }

  return (
    <div className="mt-5">
      <SmoothTabs value={p.step} onValueChange={(v) => p.onStepChange(v as GuidedStep)}>
        {/* left#16: a 390 px os 5 passos não cabem numa linha — o trilho media
            548 px e ROLAVA, escondendo "Limites"/"Revisão" e a pista de
            pendência deles atrás da rolagem horizontal. Em tela estreita o
            trilho QUEBRA em linhas, como os filtros do Histórico (web-live#13):
            tudo à vista, sem rolagem escondida. O `overflow-x-auto` fica só
            como rede de segurança para rótulo maior que a linha. */}
        <SmoothTabsList ariaLabel="Passos da configuração guiada" className="w-fit max-w-full flex-wrap overflow-x-auto">
          {GUIDED_STEPS.map((s, i) => (
            <SmoothTabsTab key={s} value={s} className="px-3 py-1.5 text-[13px]">
              <span className="flex items-center gap-1.5 whitespace-nowrap">
                <span className="font-mono text-[11px] tabular opacity-70">{i + 1}</span>
                {STEP_LABEL[s]}
                {resolvido(s) && <Check className="size-3.5 text-resolve" aria-hidden="true" />}
                {pendente(s) && (
                  <>
                    {/* Pista VISÍVEL de obrigatório pendente neste passo (IMPL-106 d). */}
                    <span
                      data-pendente=""
                      aria-hidden="true"
                      className={cn('size-1.5 rounded-full', p.tried ? 'bg-destructive' : 'bg-muted-foreground/60')}
                    />
                    <span className="sr-only">(pendente)</span>
                  </>
                )}
              </span>
            </SmoothTabsTab>
          ))}
        </SmoothTabsList>

        <SmoothTabsPanels className="mt-4 min-h-[19rem] rounded-xl bg-card p-4 ring-1 ring-foreground/10 sm:p-5">
          {/* ------------------------------------------------------ objetivo */}
          <SmoothTabsPanel value="objetivo">
            <fieldset className="flex flex-col gap-4">
              <legend className="font-heading text-base font-medium">
                O que você quer descobrir?
              </legend>
              <p className="text-sm leading-relaxed text-muted-foreground">
                Escolha o objetivo — a configuração seguinte adapta-se a ele. Pode mudar depois, e
                qualquer detalhe fino continua disponível na configuração completa.
              </p>
              <div className="grid gap-3 sm:grid-cols-3">
                {GOALS.map((g) => (
                  <GoalCard
                    key={g.id}
                    goal={g}
                    selected={p.mode === g.id}
                    onPick={() => pickGoal(g.id)}
                  />
                ))}
              </div>
            </fieldset>
          </SmoothTabsPanel>

          {/* --------------------------------------------------------- teste */}
          <SmoothTabsPanel value="teste">
            <div className="flex flex-col gap-4">
              <h2 className="font-heading text-base font-medium">Sobre o que é o teste?</h2>
              <p className="text-sm leading-relaxed text-muted-foreground">
                O tema guia a geração dos cenários — as perguntas que os participantes vão ter de
                responder. Uma frase chega: assunto + tipo de situação.
              </p>
              {p.library && (
                <Banner tone="warn">
                  Os cenários vêm da biblioteca "{p.library.profile}" ({p.library.count}) — a SPA não
                  lê a biblioteca; o config sai daqui para o terminal.
                </Banner>
              )}
              <SettingGroup>
                <AreaRow
                  label="Tema"
                  sub="Ex.: atendimento de clínica de exames — FAQs, preparo e agendamento."
                  value={p.theme}
                  onChange={p.setTheme}
                  placeholder="Descreva o assunto e o tipo de situação"
                />
                {!isCompare && (
                  <AreaRow
                    label="O seu system prompt (opcional)"
                    sub="O prompt atual. Ele entra como controlo — as variações competem contra ele."
                    value={p.basePrompt}
                    onChange={p.setBasePrompt}
                    rows={5}
                    placeholder="Cole aqui o prompt que você usa hoje"
                  />
                )}
              </SettingGroup>
              <p className="text-[13px] text-muted-foreground">
                Já tem cenários ou uma configuração pronta? Use «Importar JSON» no topo — o plano
                passa a usar o que veio no arquivo.
              </p>
            </div>
          </SmoothTabsPanel>

          {/* -------------------------------------------------- participantes */}
          <SmoothTabsPanel value="participantes">
            <div className="flex flex-col gap-4">
              <h2 className="font-heading text-base font-medium">
                Quem compete, quem escreve e quem avalia?
              </h2>
              <SettingGroup>
                <SettingRow
                  wide
                  label={isCompare ? 'Modelos competidores' : 'Modelo sob teste'}
                  sub={
                    isCompare
                      ? 'Dois ou mais modelos respondem aos mesmos cenários, nas mesmas condições.'
                      : 'O modelo que executa o prompt em todas as versões.'
                  }
                >
                  <ModelSelector
                    multi={isCompare}
                    title={isCompare ? 'Competidores' : 'Modelo sob teste'}
                    hint={isCompare ? 'Selecione 2 ou mais.' : 'Selecione 1.'}
                    value={isCompare ? p.competitors : p.contestantModel}
                    onChange={(ids) => (isCompare ? p.setCompetitors(ids) : p.setContestantModel(ids))}
                    excludeIds={
                      isCompare ? [...p.datagen, ...p.judge, ...p.referenceModel] : [...p.judge, ...p.referenceModel]
                    }
                    models={p.models}
                    loading={p.modelsLoading}
                    tuning={p.tuning}
                    onTuningChange={p.onTuningChange}
                    tuningFields={isCompare ? ['effort', 'temperature'] : ['effort', 'temperature']}
                  />
                </SettingRow>
                {/* Biblioteca (D2/W1): os cenários vêm dela, resolvida no
                    terminal — o gerador não é chamado. */}
                {!p.library && (
                  <SettingRow
                    wide
                    label="Gerador de cenários"
                    sub="Escreve as perguntas a partir do tema. Um modelo barato e capaz chega."
                  >
                    <ModelSelector
                      multi={false}
                      title="Gerador"
                      value={p.datagen}
                      onChange={p.setDatagen}
                      models={p.models}
                      loading={p.modelsLoading}
                      tuning={p.tuning}
                      onTuningChange={p.onTuningChange}
                      tuningFields={['effort']}
                    />
                  </SettingRow>
                )}
                <SettingRow
                  wide
                  label="Juízes"
                  sub={
                    p.referenceJudging
                      ? 'Comparam cada resposta com o gabarito e dão o veredito. Com dois ou mais, a nota vira consenso.'
                      : 'Sem gabarito (o padrão ao comparar modelos), comparam as respostas lado a lado e as ranqueiam. Com dois ou mais, a nota vira consenso.'
                  }
                >
                  <ModelSelector
                    multi
                    title="Juízes"
                    hint="Selecione 1 ou mais."
                    value={p.judge}
                    onChange={p.setJudge}
                    excludeIds={[
                      ...p.datagen,
                      ...(isCompare ? p.competitors : p.contestantModel),
                      ...p.referenceModel,
                    ]}
                    models={p.models}
                    loading={p.modelsLoading}
                    tuning={p.tuning}
                    onTuningChange={p.onTuningChange}
                    tuningFields={['effort']}
                  />
                </SettingRow>
                {/* W2 — o seletor de júri mora no diálogo «Júri» do topo (o
                    mesmo nas duas superfícies; um controle novo no caminho do
                    formulário estouraria o orçamento de Tab do IMPL-106).
                    Aqui fica só o resumo, sem parada de Tab. */}
                {p.judgeEngine !== 'llm' && p.judgeEngine !== undefined && (
                  <SettingRow
                    wide
                    label="Júri do juiz de decisão"
                    sub={
                      (p.juryPanel?.length ?? 0) > 0
                        ? `Júri de ${p.juryPanel!.length} (${p.juryAggregation === 'majority' ? 'maioria' : 'unânime'}): ${p.juryPanel!.join(' + ')} — o 1º é o principal.`
                        : 'Sem júri: o modelo de decisão julga sozinho (o que ficar em dúvida escala para os juízes acima).'
                    }
                  />
                )}
                {/* Gabarito (IMPL-048): obrigatório em teste/treino e distinto de
                    juízes e do modelo sob teste — por isso mora AQUI, à vista.
                    No compare é opcional (vazio = 1º juiz) e só aparece se já
                    vier escolhido (import/completa), para poder ser corrigido. */}
                {(!isCompare || p.referenceModel.length > 0) && (
                  <SettingRow
                    wide
                    label="Gabarito"
                    sub={
                      isCompare
                        ? 'Escreve a resposta ideal de cada cenário. Opcional aqui (vazio = o primeiro juiz), mas nunca juiz nem competidor.'
                        : 'Escreve a resposta ideal de cada cenário — a régua do juiz. Obrigatório, e diferente dos juízes e do modelo sob teste.'
                    }
                  >
                    <ModelSelector
                      multi={false}
                      title="Gabarito"
                      hint="Selecione 1."
                      value={p.referenceModel}
                      onChange={p.setReferenceModel}
                      excludeIds={[...p.judge, ...(isCompare ? p.competitors : p.contestantModel)]}
                      models={p.models}
                      loading={p.modelsLoading}
                      tuning={p.tuning}
                      onTuningChange={p.onTuningChange}
                      tuningFields={['effort']}
                    />
                  </SettingRow>
                )}
              </SettingGroup>
            </div>
          </SmoothTabsPanel>

          {/* -------------------------------------------------------- limites */}
          <SmoothTabsPanel value="limites">
            <div className="flex flex-col gap-4">
              <h2 className="font-heading text-base font-medium">Quanto medir e até quanto gastar?</h2>
              <SettingGroup>
                {/* web-live#14: com etapas cruas importadas o arquivo FIXA o
                    total — um campo que não age não é oferecido. */}
                {p.library ? (
                  <SettingRow
                    label="Cenários"
                    sub={`${p.library.count} cenários da biblioteca "${p.library.profile}" — resolvidos no terminal (a SPA não lê a biblioteca).`}
                  />
                ) : p.importedFixed ? (
                  <SettingRow
                    label="Cenários"
                    sub={`${p.importedCount === 1 ? '1 cenário importado' : `${p.importedCount} cenários importados`} — o arquivo fixa o total (o gerador não é chamado). Para mudar, importe outro arquivo ou remova-os na configuração completa.`}
                  />
                ) : (
                  <NumRow
                    label="Cenários"
                    sub={
                      p.importedCount > 0
                        ? p.precisaGerar
                          ? `${p.importedCount} ${p.importedCount === 1 ? 'vem' : 'vêm'} do arquivo; o gerador cria mais ${p.plannedStages - p.importedCount} para completar ${p.plannedStages}.`
                          : `${p.importedCount === 1 ? 'O cenário do arquivo já cobre' : `Os ${p.importedCount} cenários do arquivo já cobrem`} o total — nada a gerar.`
                        : p.mode === 'training'
                          ? `No treino, poucos cenários impedem a promoção: a variante precisa passar num teste de significância. O padrão é ${TRAINING_DEFAULT_STAGES}; mais cenários, mais confiança e mais chamadas.`
                          : 'Mais cenários dão mais confiança no resultado e mais chamadas. Cinco é um bom começo.'
                    }
                    value={p.stages}
                    onChange={p.setStages}
                    min={1}
                    max={p.stageMax ?? (p.importedCount > 0 ? STAGES_ANCHORED_MAX : STAGES_MAX)}
                  />
                )}
                {/* D2/W1: acima do limite da aba (ou biblioteca) o terminal é o
                    caminho; o config exportado é o mesmo do «Exportar JSON». */}
                {p.terminal && (
                  <SettingRow wide>
                    <TerminalRecommendation recommendation={p.terminal} onExport={p.onExportConfig} />
                  </SettingRow>
                )}
                {/* web-live#5: aviso de poder ao lado do campo que o resolve. */}
                {p.mode === 'training' && p.trainingPower && (
                  <SettingRow wide>
                    <Banner tone="warn">{p.trainingPower.text}</Banner>
                  </SettingRow>
                )}
                <TxtNumRow
                  label="Teto de gasto (US$)"
                  sub="A run para sozinha antes de passar deste valor. Vazio = sem teto."
                  value={p.budget}
                  onChange={p.setBudget}
                  min={0}
                  step={0.5}
                  placeholder="sem teto"
                />
                {/* web-live#10: o duelo final só roda em cenário com gabarito.
                    Comparando modelos (sem referência importada) não há final —
                    o switch e o nº de finalistas não agiriam, então saem. */}
                {p.referenceJudging || p.importedRefs > 0 ? (
                  <>
                    <SwitchRow
                      label="Duelo final entre os melhores"
                      sub="Depois de julgar todos os cenários, os melhores duelam entre si em todos eles — o duelo confirma o vencedor."
                      checked={p.duelsOn}
                      onChange={p.setDuelsOn}
                    />
                    {p.duelsOn && (
                      <NumRow
                        label="Finalistas"
                        sub="Quantos vão ao duelo final."
                        value={p.finalists}
                        onChange={p.setFinalists}
                        min={0}
                        max={12}
                      />
                    )}
                  </>
                ) : (
                  <SettingRow
                    label="Duelo final"
                    sub="Indisponível aqui: sem gabarito (o padrão ao comparar modelos) o juiz ranqueia as respostas lado a lado e não há duelo final. Cenários importados com referência (ou comparar configurações, na configuração completa) trazem a final."
                  />
                )}
              </SettingGroup>
            </div>
          </SmoothTabsPanel>

          {/* -------------------------------------------------------- revisão */}
          <SmoothTabsPanel value="revisao">
            <div className="flex flex-col gap-4">
              <h2 className="font-heading text-base font-medium">O plano da run</h2>
              {/* W2 — Rigor + plano ao lado, no passo de REVISÃO (onde o plano
                  é lido antes de gastar): o painel é o MESMO da completa e o
                  plano é o do motor (`formatRigorPlan`: cenários, P(validar),
                  menor ganho certificável, custo e origem do ruído). Fica aqui
                  — e não em Limites — para não estourar o orçamento de Tab do
                  IMPL-106 (Limites já vai a 10 paradas em variation/training). */}
              {p.setRigor && (
                <SettingGroup>
                  <SettingRow wide>
                    <RigorPlanPanel
                      rigor={p.rigor}
                      onRigorChange={p.setRigor}
                      targetDeltaPp={p.samplingTargetDeltaPp}
                      onTargetDeltaPpChange={p.setSamplingTargetDeltaPp}
                      plan={p.rigorPlan ?? null}
                      linhas={p.rigorLinhas}
                      calculating={p.rigorCalculating}
                      erro={p.rigorErro}
                    />
                  </SettingRow>
                </SettingGroup>
              )}
              <RunPlan p={p} />
              {p.terminal && (
                <TerminalRecommendation recommendation={p.terminal} onExport={p.onExportConfig} />
              )}

              {p.problems.length > 0 ? (
                <div className="rounded-lg border border-border p-3">
                  <p className="text-[13px] font-medium">Antes de iniciar, falta:</p>
                  <ul className="mt-1.5 flex flex-col gap-1">
                    {p.problems.map((pr) => (
                      <li key={pr.text}>
                        <button
                          type="button"
                          className="text-left text-[13px] text-primary underline-offset-4 hover:underline"
                          onClick={() => (pr.onlyComplete ? p.onOpenClassic() : p.onStepChange(stepOfProblem(pr)))}
                        >
                          {pr.text}
                          {pr.onlyComplete && ' — na configuração completa'}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="flex items-center gap-2 text-[13px] text-muted-foreground">
                  <Check className="size-4 text-resolve" aria-hidden="true" />
                  Tudo pronto — «Iniciar» está no rodapé.
                </p>
              )}

              <p className="border-t border-border pt-3 text-[13px] leading-relaxed text-muted-foreground">
                Quer mexer em timeouts, técnicas de prompt, modelos de referência, LGPD ou filtros de
                preço?{' '}
                <button
                  type="button"
                  className="text-primary underline-offset-4 hover:underline"
                  onClick={p.onOpenClassic}
                >
                  Abra a configuração completa
                </button>{' '}
                — o que você já preencheu vai junto.
              </p>
            </div>
          </SmoothTabsPanel>
        </SmoothTabsPanels>
      </SmoothTabs>

      {/* Navegação livre entre passos: nada é obrigatório antes do envio — as
          pendências ficam no rodapé e no passo de revisão. */}
      <div className="mt-4 flex items-center justify-between">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={stepIdx === 0}
          onClick={() => go(-1)}
        >
          <ArrowLeft aria-hidden="true" />
          Voltar
        </Button>
        {stepIdx < GUIDED_STEPS.length - 1 && (
          <Button type="button" size="sm" onClick={() => go(1)}>
            {GUIDED_STEPS[stepIdx + 1] === 'revisao' ? 'Rever o plano' : 'Avançar'}
            <ArrowRight aria-hidden="true" />
          </Button>
        )}
      </div>
    </div>
  );
}
