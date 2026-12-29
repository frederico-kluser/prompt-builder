// Turing escolhe a régua de julgamento. O catálogo, a chave, o modelo de
// decisão e o transporte continuam sendo definidos pelo provedor da execução.
import { decisionTuringSchema, turingState } from '../engine/decisionTuring.js';
import { checkRunPii, runPiiMessage, runPiiRefusal } from '../engine/pii.js';
import type { RunConfig, RunMode } from '../types.js';
import { CliError, EXIT } from './output.js';

function invalid(reason: string): never {
  throw new CliError('--turing ' + reason, EXIT.CONFIG, undefined, {
    code: 'config.turing', hint: 'Veja prompt-builder docs turing.',
  });
}

/** O nome antigo continua exigindo --azure. Nenhum contrato seleciona um provedor. */
export function turingFile(values: Record<string, unknown>, mode: RunMode): string | undefined {
  const legacy = values['azure-turing'];
  if (legacy !== undefined && values.azure !== true) {
    throw new CliError('--azure-turing exige --azure. Para usar o OpenRouter, use --turing <arquivo>.', EXIT.USAGE);
  }
  if (legacy !== undefined && values.turing !== undefined) {
    throw new CliError('Informe o contrato uma vez, com --turing <arquivo>.', EXIT.USAGE);
  }
  const file = values.turing ?? legacy;
  if (file === undefined) return undefined;
  if (typeof file !== 'string' || !file.trim() || mode === 'compare' || typeof values.config !== 'string') {
    throw new CliError('Use vary ou train com --config <arena.json> --turing <contrato.json>.', EXIT.USAGE);
  }
  if (values['allow-pii'] || (values['pii-mode'] !== undefined && values['pii-mode'] !== 'synthetic')) {
    invalid('exige dados sintéticos.');
  }
  if (Object.keys(values).some(k => k === 'judge' || k.startsWith('judge-'))) {
    invalid('usa o juiz de decisão da arena. Para escolher o modelo, use judging.decision.model no arquivo.');
  }
  return file;
}

/** Defaults antes do parser comum, sem encobrir opções incompatíveis. */
export function turingArena(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('exige uma arena de prompts.');
  const arena = input as Record<string, unknown>;
  if (arena.format !== 'arena-config@1' || !Array.isArray(arena.scenarios) || !arena.scenarios.length) {
    invalid('exige arena-config@1 com uma lista fixa de cenários.');
  }
  const training = arena.training as { duels?: boolean } | undefined;
  return { stages: arena.scenarios.length, duels: training?.duels ?? false, piiMode: 'synthetic', ...arena };
}

export function pinTuringConfig(cfg: RunConfig, input: unknown): RunConfig {
  if (cfg.mode === 'compare' || cfg.duels !== false || cfg.judgeEngine !== 'decision' ||
      !cfg.referenceJudging || cfg.judgeCascade || cfg.auditable || cfg.sampling?.estimator === 'ppi') {
    invalid('exige vary ou train com julgamento por decisão, sem duelos, cascata, modo auditável ou PPI.');
  }
  const dj = cfg.decisionJudge;
  if (dj?.panel || dj?.aggregation || dj?.spec || dj?.policy || dj?.autoBand !== undefined ||
      dj?.hitlBand !== undefined || dj?.rubricQuestions || (dj?.shadow && dj.shadow !== 'off') || dj?.shadowRate !== undefined) {
    invalid('define suas próprias perguntas e regras. Em judging.decision, mantenha apenas model.');
  }
  if (cfg.allowPii || cfg.piiMode !== 'synthetic') invalid('exige dados sintéticos.');
  const parsed = decisionTuringSchema.safeParse(input);
  if (!parsed.success) {
    invalid('recusou o contrato em ' + (parsed.error.issues[0].path.join('.') || 'sua raiz') + '. Verifique decision-turing@1.');
  }
  // O arquivo do contrato entra depois da varredura de dados da arena.
  const pii = checkRunPii({ piiMode: 'synthetic', ...parsed.data });
  if (runPiiRefusal(pii)) invalid(runPiiMessage(pii));

  const { scenarioSeed, ...rest } = cfg;
  const stages = cfg.customStages ?? scenarioSeed ?? [];
  if (stages.length !== cfg.stages || !stages.length || stages.some(s => s.expected !== undefined)) {
    invalid('exige cenários sem expected e stages igual ao número de cenários.');
  }
  return {
    ...rest,
    // O caminho pointwise requer referência não vazia. O marcador local
    // impede que gabaritos e rubricas entrem no julgamento ou nas lições.
    customStages: stages.map(({ rubric: _rubric, ...stage }, i) => {
      try { turingState(stage.question, ''); }
      catch (err) { invalid('recusou scenarios[' + i + ']. ' + (err as Error).message); }
      return { ...stage, origin: 'ai', reference: 'Avaliação pelo contrato Turing.' };
    }),
    decisionJudge: { ...dj, rubricQuestions: false, turing: parsed.data },
  };
}
