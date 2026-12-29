// F4 — FONTE `techniques`: embrulha o RODÍZIO de técnicas e o REESCRITOR
// atuais (`generateContestants` do `src/variator.ts`) na costura
// `CandidateSource`. É a fonte default — sem `candidates.sources` o trainer
// resolve esta e o comportamento é o de antes (o `techniqueId` de cada
// competidor já é a origem; nenhum campo novo é gravado).
//
// A fonte devolve TODOS os competidores que o `generateContestants` de hoje
// devolve — controle `original` (quando `includeOriginal`), `carry` (quando há
// campeão e a iteração é > 0) e as variantes `v0..`/`m0..` — na mesma ordem e
// com os mesmos ids/labels. Os parâmetros passados ao reescritor são
// exatamente os do trainer de antes: é o que mantém o dourado byte a byte e os
// dublês de `generateContestants` dos testes existentes funcionando.

import { generateContestants } from '../../../variator.js';
import { techniquesForIteration } from '../../trainingPolicy.js';
import { reasoningLevelForRole } from '../../../modelCaps.js';
import type { Contestant } from '../../../types.js';
import type { CandidateDraft, CandidateSource, CandidateSourceInput } from '../types.js';

/** Id da fonte default (é o `techniqueId` de cada variante que já é a origem). */
export const TECHNIQUES_SOURCE_ID = 'techniques';

/** Converte um `Contestant` do variator no rascunho da costura (sem inventar campo). */
function toDraft(c: Contestant): CandidateDraft {
  const draft: CandidateDraft = {
    id: c.id,
    label: c.label,
    systemPrompt: c.systemPrompt ?? '',
  };
  if (c.promptFragment !== undefined) draft.promptFragment = c.promptFragment;
  if (c.techniqueId !== undefined) draft.techniqueId = c.techniqueId;
  if (c.isOriginal) draft.isOriginal = true;
  if (c.parentContestantId !== undefined) draft.parentContestantId = c.parentContestantId;
  if (c.temperature !== undefined) draft.temperature = c.temperature;
  if (c.reasoningLevel !== undefined) draft.reasoningLevel = c.reasoningLevel;
  if (c.runner !== undefined) draft.runner = c.runner;
  return draft;
}

/**
 * Fonte de candidatos de hoje: uma variante por técnica do rodízio (até
 * `input.slots`, que hoje é `variantsCapFor(config)` = 6), mais o controle
 * `original` e o `carry` quando o input pede/campeão existe. Tudo embrulhado em
 * `generateContestants` — o mesmo caminho de reescrita, gate de contrato e
 * filtro por capacidades do modelo-alvo.
 */
export const techniquesSource: CandidateSource = {
  id: TECHNIQUES_SOURCE_ID,
  async propose(input: CandidateSourceInput): Promise<CandidateDraft[]> {
    const cfg = input.config;
    const promptOptimization = cfg.promptOptimization !== false;
    const optimizerModelId = cfg.optimizerModelId ?? cfg.datagenModelId;
    // Rodízio: o MESMO seed (`techniques:<sessionId>`), a mesma iteração e o
    // mesmo teto de variantes de antes (F6 abriu `variantsCapFor`; hoje = 6).
    const techniqueIds = techniquesForIteration(cfg.techniqueIds, input.iteration, input.seed, input.slots);
    // Carry: a melhor anterior re-testada verbatim (treino i > 0). A régua é o
    // campeão; o `carryParentId` também vira a linhagem das variantes (como antes).
    const carry =
      input.iteration > 0 && input.champion
        ? {
            carryPrompt: input.champion.systemPrompt,
            carryLabel: `Melhor it.${input.iteration}`,
            carryParentId: input.champion.contestantId,
          }
        : {};
    const contestants = await generateContestants({
      apiKey: input.apiKey,
      ...(cfg.azure ? { azure: true } : {}),
      modelId: cfg.contestantModelId,
      theme: cfg.theme,
      basePrompt: input.basePrompt,
      originalPrompt: cfg.basePrompt,
      ...carry,
      includeOriginal: input.includeOriginal,
      techniqueIds,
      manualVariants: cfg.manualVariants,
      promptOptimization,
      optimizerModelId,
      ...(input.lessons !== undefined ? { analysisHint: input.lessons } : {}),
      reasoningLevel: cfg.reasoning?.rewriter,
      timeoutMs: cfg.timeoutMs,
      ctx: input.ctx,
      maxPricePerMTok: cfg.maxPricePerMTok,
      // Contratos never-break (F2/P0.3): valem em toda iteração.
      contracts: cfg.contracts,
      // IMPL-011: juiz do diff do contrato = 1º juiz da run (não o reescritor).
      contractJudgeModelId: cfg.judgeModelIds?.[0],
      // Verificações do contrato no MESMO raciocínio da run (juiz/competidor).
      contractJudgeReasoningLevel: reasoningLevelForRole(cfg.reasoning, 'judge'),
      contestantReasoningLevel: cfg.reasoning?.competitor,
      // Multi-prompt (F2/P0.4): evolui 1 fragmento, irmãos congelados.
      promptGroup: cfg.promptGroup,
      promptId: cfg.promptId,
      // Fase 4: sem `runner='agent'` o treino com agente rodaria como chat (§29.2).
      runner: cfg.agent ? 'agent' : undefined,
      // IMPL-066: capacidades do catálogo do modelo sob teste.
      targetModel: input.targetModel,
      // IMPL-061: demos few-shot REAIS do pool de TREINO (vazio = decai sem inventar).
      labeledScenarios: input.labeledScenarios,
    });
    return contestants.map(toDraft);
  },
};
