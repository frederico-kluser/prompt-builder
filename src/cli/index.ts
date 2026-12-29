#!/usr/bin/env node
// prompt-builder — entrypoint do CLI.
//
// Escrito para ser dirigido por um AGENTE de programacao: sem prompt
// interativo, `--json` em tudo, codigos de saida distintos e auto-documentacao
// versionada dentro do proprio pacote (`docs`).

import { pkgVersion } from '../paths.js';
import { configureGatewayFromEnv } from '../gatewayEnv.js';
import { CliError, EXIT, Output, failAndExit } from './output.js';
import {
  closestMatch,
  commandLabel,
  installPipeGuards,
  isBareHelpRequest,
  stdoutClosedAction,
  locateCommand,
  missingCommandError,
  sniffOutputFormat,
  sniffPretty,
} from './context.js';
import { COMMANDS, HELP_TAIL, renderCommandHelp } from './help.js';
import { activeStopHandlers, requestStop } from './runControl.js';
import { cmdModels } from './commands/models.js';
import { cmdRun } from './commands/run.js';
import { cmdDocs, cmdInit, cmdSkill } from './commands/knowledge.js';
import { cmdMcp } from './commands/mcp.js';
import { cmdAgents } from './commands/agents.js';
import {
  cmdConfig,
  cmdDoctor,
  cmdEstimate,
  cmdKey,
  cmdLgpd,
  cmdRegistry,
  cmdRuns,
  cmdSessions,
  cmdTechniques,
} from './commands/misc.js';
import { cmdLibrary } from './commands/library.js';
import { cmdBaseline } from './commands/baseline.js';
import { cmdLimits } from './commands/limits.js';
import { cmdTelemetry, recordExitTelemetry } from './commands/telemetry.js';
import { installCostSamplesPersistence } from '../costSamplesStore.js';
import { getDataDir } from '../storage.js';
import { cmdCalib } from './commands/calib.js';
import { cmdPrompts } from './commands/prompts.js';
import { cmdJev } from './commands/jev.js';
import { cmdVision } from './commands/vision.js';
import { cmdJudge } from './commands/judge.js';
import { cmdNoise } from './commands/noise.js';

const VERSION = pkgVersion();

const HELP = `prompt-builder ${VERSION} — benchmark de LLMs e evolução de system prompts.

USO
  prompt-builder <comando> [opções]

CONHECIMENTO (comece aqui)
  docs [tópico]            imprime a documentação embarcada nesta versão
  docs --list              todos os tópicos, com custo aproximado em tokens
  skill                    imprime o SKILL.md deste pacote
  init --agent <nome>      instala a skill em .claude/skills, .agents/skills, …

MODELOS (catálogo público: não exigem key)
  models list [filtros]    catálogo do OpenRouter ou local com --azure
  models show <id>         o que aquele modelo aceita (think levels, temperatura)
  models export -o <arq>   exporta o catálogo com capacidades de ajuste
  models allowlist --check idade/contagem da allowlist LGPD por endpoint (sem key)

CUSTO
  estimate -c <arquivo>    estima o custo antes de gastar (sem key)
  noise -c <arena.json> --scenarios N --budget <usd> [--dry-run]
                           mede o ruído do prompt de controle (2 execuções nos
                           mesmos N cenários), grava <data-dir>/noise/<chave>.json
                           e calibra o σd do estimate/pré-voo (origem measured)
  key check                valida a key e mostra o saldo
  key set --stdin          grava a key (leia da entrada padrão, nunca de argv)
  limits show              teto diário da máquina (UTC) e quem gastou hoje
  limits set --daily <usd|none>
                           teto diário somando TODOS os processos (padrão US$ 20)

RUNS
  compare --models a,b     compara modelos no mesmo desafio
  vary    --model <id>     testa variações de prompt num modelo
  train   --model <id>     treina um prompt ao longo de iterações
  vary|train -c <arq> --budget <usd> [--azure] [--turing <arq>]
                           provedor e avaliação independentes (docs azure, docs turing)
  <cmd> --config <arq>     usa um arena-config@1 (ver: docs config)
  <cmd> --dry-run          pré-voo inteiro SEM gastar: recusa com o MESMO
                           error.code/exit da run real (wouldRefuse/requires)
  <cmd> --idempotency-key <k>
                           repetir a MESMA key reusa a run (espera ou devolve
                           o resultado dela) em vez de gastar de novo
  <cmd> --allow-concurrent réplica intencional: sem o lock da config
                           (2º processo com a mesma config → run.locked)
  <cmd> --detach           roda num processo destacado (NDJSON em arquivo) e sai
  <cmd> --judge-spec <id|arq>  definição versionada do juiz: builtin@1 (default)
                           ou arquivo judge-spec@1 (ver: docs judge)

RESULTADOS
  runs list | show <id> | winner <id> [--prompt-only]
  runs status <id>         estado de um job (--detach), run ou sessão
  runs wait <id> [--timeout <s>]
                           espera o fim (padrão 600 s; exit 9 se esgotar)
  runs cancel <id>         parada graciosa: record 'aborted' com o parcial
  runs resume <id>         retoma sem pagar de novo (journal: chamadas pagas a US$ 0)
  runs reproduce <id>      config reconstruído + comando p/ re-rodar a run
  runs reproduce <id> --replay
                           re-pontua as respostas gravadas a US$ 0 (exit 3 se divergir)
  runs export <id> [-o <arq>]
                           artefato auto-contido (config, gabaritos, prompts, juiz)
  sessions list | show <id> | winner <id>
          [--prompt-only | --apply <arq> [--commit] [--override "<motivo>"]]
                           handoff com backup + diff; holdout regredido
                           BLOQUEIA (exit 10) salvo --override com motivo
                           (gravado em <data-dir>/handoffs.jsonl + trailer)
  sessions report <id> [--html <arq>] [--calls-per-month N] [--annotate]
                           relatório de CICLOS: quanto melhorou (original ×
                           campeão) e quanto a mudança muda o custo por chamada

BIBLIOTECA (dataset estável de cenários+gabaritos)
  library list | init | show | add | seed | verify | coverage | export | rm | drop
          veja \`prompt-builder library --help\`

OUTROS
  techniques · lgpd · config validate <arq> · config example
  doctor                   key (exit 4 se ausente/recusada), limite da key,
                           teto diário e runs ativas
  registry validate [--file <arq>]   guarda de drift dos prompts de produção
  prompts regression --model <id> --judge <id> [--dry-run] [--budget <usd>]
                           regressão dos meta-prompts internos (exit 10 abaixo dos limiares)
  registry init [-o <arq>]           grava um registro-exemplo comentado
  baseline pin <runId> [-o <arq>]    pina juiz/gabarito/contrato de uma run (judge-baseline@1)
  baseline check [--file <arq>] [--config <arq>] [--catalog <models.json>]
                           gate de CI: sai 3 se juiz/gabarito mudou ou sumiu
                           sem re-baseline declarada (ver: docs lifecycle)
  baseline declare --reason "…" [--judge a,b] [--reference x]
  mcp                      servidor MCP por stdio (mesmo binário)
  telemetry [status|schema|counters]
                           telemetria opt-in (desligada por padrão) e atribuição

CALIBRAÇÃO DO JUIZ (juiz × humano; só disco, sem key)
  calib report --file <arq.jsonl> [--pilot]
                           α ordinal de Krippendorff + AC2 de Gwet + IC95%;
                           humano × humano primeiro (--pilot), juiz só com
                           α humano ≥ 0,667; exit 10 se reprovar (ver: docs calibration)
  calib template [-o <arq.jsonl>]
                           exemplo comentado do formato (itens SINTÉTICOS)

JUIZ (banco do juiz e definição versionada — mede o juiz de decisão, o júri e a cascata)
  judge bench build -o <dir> [--from-runs [--since <data>] | --from-calib <arq> |
          --from-file <arq> --map ...] [--inject <frases>] [--max-per-scenario 3]
          [--seed 1] [--holdout-ratio 0.2] [--calib-ratio 0.2] [--allow-pii]
                           monta cases.jsonl (jev-dataset@1), verdict.config.json
                           (jev-config@1 com a pergunta verdict) e manifest.json
                           (composição, seeds, hashes); build e show sem rede
  judge bench run --bench <dir> --split <s> --budget <usd|none> [--model <id>]
          [--cascade] [--judge <ids>] [--again] [--dry-run] [--out <arq>]
                           passa o banco pelo caminho REAL do juiz (spec, bandas,
                           cascata); a 2ª consulta ao holdout com o mesmo modelo
                           e spec exige --again e fica marcada como repetição
  judge bench show [<dir>] composição, avisos, hashes e consultas ao holdout
  judge spec show [--id builtin@1]
                           mostra a definição versionada (judge-spec@1) e o hash
  judge spec validate <arq.json>
                           valida um arquivo judge-spec@1 (exit 3 com o campo)
  judge spec export [--id builtin@1] [-o <arq.json>]
                           grava a definição embutida em JSON

DECISÕES TIPADAS (modo de decisões — noul/choice/score em casos rotulados)
  decisions validate|example|models|import|run|eval|compare|train|list|show|report|export|techniques
                           mede e evolui definições de decisão de modelos de
                           decisão (default liquid/d1.3-ultra; ver: docs decisions)

VISÃO (UI grounding: o que é clicável numa imagem de tela)
  vision run --models a,b --budget <usd|none> [--tasks map,action]
          [--benchmark grounding|resolution|grid|matrix] [--provider <nome>] [--families …]
                           o modelo lê a imagem 1080p e devolve elementos/ação;
                           resolution/grid medem escala/overlays; matrix cruza
                           resolução × grade sem grade em cima do print
  vision dataset list|show|verify  ·  vision list|show|report <id>  ·  vision som
                           dataset versionado (ver: docs vision)

AGENTES (modo agente — mesmo motor, executor pi)
  agents doctor [--deep] [--container] [--config <arq>]
                           pré-voo do executor (canário real com --deep; valida Docker/sandbox em
                           --container; --config mede a imagem/runtime daquela run)
  agents run --config <arq> --budget <usd|none> [--dry-run] [--allow-concurrent]
          [--allow-exec-config]
                           roda a arena de agentes até o fim (mesmo teto
                           diário e lock por config dos comandos de run; config
                           executável exige o pin SHA-256 — exit 3 sem ele)
  agents task validate <arq> [--allow-exec-config]
                           as 6 checagens da tarefa (mesmo portão de execução)
  agents show <runId>      record + execuções de agente
  agents list              varre <data-dir>/agent-runs
  agents logs <runId> --stage N --contestant <id>
          [--rep N] [--what dossier|diff|trajectory|events|session|stderr|oracle]
  agents replay <runId> --stage N --contestant <id> [--rep N]
                           imprime o comando EXATO (env redigido) p/ reproduzir
  agents gc [--older-than 30d] [--dry-run]
                           apaga artefatos de runs antigas (enche disco)

OPÇÕES GLOBAIS
  --budget <usd|none>      teto de gasto (OBRIGATÓRIO fora de um terminal)
  --json                   um objeto JSON no stdout (compacto; --pretty formata)
  --output-format ndjson   um evento JSON por linha (progresso ao vivo)
  --key <k>                key do OpenRouter (ou \$OPENROUTER_API_KEY)
  --data-dir <caminho>     onde gravar runs (padrão ~/.prompt-builder)
  --refresh-models         ignora o cache de catálogo (24h)
  --quiet · --verbose · --no-color · --pretty · --help · --version

AMBIENTE (dado enviado a terceiros)
  PROMPT_BUILDER_NO_ATTRIBUTION=on  não envia HTTP-Referer/X-Title ao OpenRouter
  PROMPT_BUILDER_TELEMETRY=on       telemetria opt-in (padrão: desligada)
  OPENROUTER_STREAM_TRANSPORT=0     papéis de avaliação sem streaming (JSON)

  \`<comando> --help\` mostra o help daquele comando — todos terminam com a
  tabela de códigos de saída (IMPL-092).
${HELP_TAIL}`;

/**
 * Dica de plugin para o Claude Code. Hoje ela e DESCARTADA em silencio (so vale
 * para marketplaces da Anthropic), mas e inofensiva, nao custa token — o Claude
 * Code remove a linha antes do modelo ver — e passa a funcionar sozinha se o
 * pacote for listado. Nao construa onboarding em cima dela.
 */
function emitClaudeHint(): void {
  if (process.env.CLAUDECODE === '1' || process.env.CLAUDE_CODE_CHILD_SESSION === '1') {
    process.stderr.write(
      '<claude-code-hint v="1" type="plugin" value="prompt-builder@claude-plugins-official" />\n',
    );
  }
}

/**
 * Comandos REMOVIDOS: falham alto (exit 2, `usage.removed_command`) com a
 * troca exata — inclusive sob `--help` —, nunca caem no "comando
 * desconhecido" genérico nem no help geral com exit 0. `jev` saiu com o JEV:
 * o modo de decisões continua igual em `decisions` (mesmos subcomandos,
 * flags e formatos `jev-*@1`), com `liquid/d1.3-ultra` de modelo default.
 */
const REMOVED_COMMANDS: Readonly<Record<string, { replacement: string; why: string }>> = {
  jev: { replacement: 'decisions', why: 'o JEV saiu do produto' },
};

function removedCommandError(cmd: string, rest: readonly string[]): CliError | undefined {
  const removido = REMOVED_COMMANDS[cmd];
  if (!removido) return undefined;
  const sub = rest[0] && !rest[0].startsWith('-') ? ` ${rest[0]}` : '';
  return new CliError(
    `o comando "${cmd}" foi removido (${removido.why}) — Solução: use "prompt-builder ${removido.replacement}${sub || ' <subcomando>'}" ` +
      '(mesmos subcomandos, flags e formatos jev-*@1; o modelo de decisão default agora é liquid/d1.3-ultra).',
    EXIT.USAGE,
    { command: cmd, replacement: removido.replacement },
    {
      code: 'usage.removed_command',
      hint: `Troque \`prompt-builder ${cmd}${sub}\` por \`prompt-builder ${removido.replacement}${sub}\`; \`prompt-builder ${removido.replacement} --help\` lista os subcomandos.`,
    },
  );
}

/** Comandos do `dispatch` — a lista canônica é `COMMANDS` (src/cli/help.ts). */

async function dispatch(cmd: string | undefined, argv: string[]): Promise<number> {
  switch (cmd) {
    case 'docs':
      return cmdDocs(argv);
    case 'skill':
      return cmdSkill(argv);
    case 'init':
      return cmdInit(argv);
    case 'models':
      return cmdModels(argv);
    case 'estimate':
      return cmdEstimate(argv);
    case 'key':
      return cmdKey(argv);
    case 'compare':
      return cmdRun('compare', argv);
    case 'vary':
      return cmdRun('variation', argv);
    case 'train':
      return cmdRun('training', argv);
    case 'runs':
      return cmdRuns(argv);
    case 'sessions':
      return cmdSessions(argv);
    case 'library':
      return cmdLibrary(argv);
    case 'techniques':
      return cmdTechniques(argv);
    case 'lgpd':
      return cmdLgpd(argv);
    case 'config':
      return cmdConfig(argv);
    case 'registry':
      return cmdRegistry(argv);
    case 'baseline':
      return cmdBaseline(argv);
    case 'calib':
      return cmdCalib(argv);
    case 'prompts':
      return cmdPrompts(argv);
    case 'doctor':
      return cmdDoctor(argv);
    case 'limits':
      return cmdLimits(argv);
    case 'mcp':
      return cmdMcp(argv);
    case 'agents':
      return cmdAgents(argv);
    case 'telemetry':
      return cmdTelemetry(argv);
    case 'decisions':
      return cmdJev(argv);
    case 'vision':
      return cmdVision(argv);
    case 'judge':
      return cmdJudge(argv);
    case 'noise':
      return cmdNoise(argv);
    default: {
      const sugestao = cmd ? closestMatch(cmd, COMMANDS) : undefined;
      throw new CliError(
        `Comando desconhecido: "${cmd}".`,
        EXIT.USAGE,
        { command: cmd ?? null, suggestion: sugestao ?? null, commands: COMMANDS },
        {
          code: 'usage.unknown_command',
          hint:
            (sugestao ? `Você quis dizer \`prompt-builder ${sugestao}\`? ` : '') +
            'A lista de comandos está em `prompt-builder --help` (e em details.commands).',
        },
      );
    }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // IMPL-028: o comando é o 1º token que não é flag (nem valor de flag global) —
  // `--json compare --bogus` também sai pelo envelope, não pelo help em texto.
  const { cmd, rest } = locateCommand(argv);

  // IMPL-028: o formato de saida e fixado AQUI, por varredura do argv, ANTES de
  // qualquer outra coisa. Antes ele so era descoberto depois do parse — e um
  // erro DE parse (flag desconhecida) caia no texto: sob --json o stdout saia
  // com 0 bytes e o consumidor-maquina nao via nada (Furo 1, R-12).
  const out = new Output({ format: sniffOutputFormat(argv), pretty: sniffPretty(argv) });
  const label = commandLabel(argv);
  // cli#19: pipe fechado pelo consumidor (`| head`) sai 0 em silêncio, não "rede"
  // — MAS só em comando de leitura. Revisão w2: run paga em andamento (ou no
  // pré-voo) segue a rota do SIGTERM (record 'aborted', exit 130) e o `mcp`
  // encerra pelo próprio caminho; ver `stdoutClosedAction`.
  let pipeFechadoEmRun = false;
  installPipeGuards({
    onClosed: () => {
      if (pipeFechadoEmRun) return; // a parada graciosa já está em curso
      const acao = stdoutClosedAction(cmd, activeStopHandlers());
      if (acao === 'ignore') return;
      if (acao === 'stop-run') {
        pipeFechadoEmRun = true;
        // Sem run registrada ainda (pré-voo), o pedido fica pendente e a run
        // para assim que se registrar — antes da 1ª chamada paga.
        requestStop('stdout fechado pelo consumidor (EPIPE)');
        return;
      }
      process.exit(EXIT.OK);
    },
    onOtherError: (err) => failAndExit(out, label, err),
  });
  // Excecao sem dono (callback, rejeicao solta) tambem termina no envelope —
  // o NDJSON nunca fica sem a linha `result`.
  process.on('uncaughtException', (err) => failAndExit(out, label, err));
  process.on('unhandledRejection', (err) => failAndExit(out, label, err));

  try {
    // Gateway de LLM a partir do ambiente (OPENROUTER_*), antes de qualquer
    // comando tocar a rede — o gateway em si nao le o processo (IMPL-021).
    // Dentro do try: nem a configuracao escapa do envelope.
    configureGatewayFromEnv();
    // IMPL-113: calibração da estimativa persistida entre processos (amostras
    // estimado × real no diretório de dados, resolvido quando o comando o fixa).
    installCostSamplesPersistence(() => getDataDir());

    // `--version` ANTES do help: sem comando, `!cmd` e verdadeiro e um
    // `prompt-builder --version` cairia no help.
    if (argv.includes('--version')) {
      process.stdout.write(`${VERSION}\n`);
      process.exit(EXIT.OK);
    }
    // IMPL-028: flags sem comando (`--json` sozinho, `--output-format ndjson`)
    // é uso inválido no formato pedido — só o help puro sai com exit 0.
    if (!cmd && !isBareHelpRequest(argv)) throw missingCommandError(COMMANDS);
    // Comando removido falha ANTES do help: `jev --help` não pode sair 0 com o help geral.
    const removido = cmd ? removedCommandError(cmd, rest) : undefined;
    if (removido) throw removido;
    if (!cmd || argv.includes('--help') || argv.includes('-h')) {
      // IMPL-092: `--help` COM comando = help DO comando (todo help termina com
      // a tabela de códigos de saída); sem comando (ou comando desconhecido) =
      // visão geral, como sempre.
      const texto =
        cmd && (COMMANDS as readonly string[]).includes(cmd) ? renderCommandHelp(cmd) : HELP;
      process.stdout.write(texto);
      emitClaudeHint();
      process.exit(EXIT.OK);
    }

    process.exitCode = await dispatch(cmd, rest);
  } catch (err) {
    // O UNICO ponto de renderizacao de erro do CLI: qualquer coisa lancada vira
    // o envelope {ok:false, command, error:{code,kind,message,hint,details}}.
    const cliErr = out.fail(label, err);
    if (cliErr.code === EXIT.USAGE) emitClaudeHint();
    process.exitCode = cliErr.code;
  }
  // IMPL-120: funil "parou por orçamento" (saída 7) — no-op sem opt-in.
  recordExitTelemetry(cmd, process.exitCode, getDataDir());
}

void main();
