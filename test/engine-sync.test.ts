// GUARDA DE SINCRONIA do motor duplicado (F0 do PLANO-PARIDADE, item 9.3).
//
// O motor vive em `src/` (Node: CLI + servidor) e em `web/src/engine/` (SPA
// client-side). O plano mandava IMPLEMENTAR TUDO 2× enquanto os dois lados
// forem cópias; esta guarda transforma a duplicação num contrato verificável:
//
//   • `shim`  — o arquivo do web é um re-export do canônico em `src/`
//               (fonte única; impossível divergir);
//   • `mirror`— cópia mantida à mão porque o seam é outro (fs vs IndexedDB,
//               budget/ledger, modo agente, fetch do navegador). Precisa existir
//               nos DOIS lados e ser atualizada em par;
//   • `web-only` / `src-only` — legítimos de um lado só.
//
// Um módulo NOVO em qualquer dos lados derruba este teste até ser classificado.
// É proposital: é a única forma de o próximo campo/feature não nascer duplicado
// e divergir em silêncio (como `stats.pairKeys` divergiu — o web ficou sem ele).

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');
const WEB_ENGINE = join(ROOT, 'web', 'src', 'engine');

/** Classificação obrigatória de todo módulo do espelho web. */
const CLASSIFICACAO: Record<string, 'shim' | 'mirror' | 'web-only'> = {
  // Fonte única: canônico em src/, o web re-exporta.
  dedup: 'shim',
  holdout: 'shim',
  llmVariants: 'shim',
  medals: 'shim',
  normalize: 'shim',
  rank: 'shim',
  reasoning: 'shim',
  scenarioPack: 'shim',
  stats: 'shim',
  techniques: 'shim',
  // IMPL-021 (R-09:REC-2): gateway único com configuração INJETADA — o shim do
  // web só acrescenta a config do navegador (origem da página) — e os 6
  // módulos de papel, que agora chamam o MESMO gateway com role + sink.
  openrouter: 'shim',
  competitor: 'shim',
  datagen: 'shim',
  gabarito: 'shim',
  judge: 'shim',
  refJudge: 'shim',
  // Juiz de decisão (modelo de decisão como juiz dos modos): fonte única em src/decisionJudge.ts
  // (mapping célula/banda + cascata para o painel LLM).
  decisionJudge: 'shim',
  variator: 'shim',
  // IMPL-020 (R-10:REC-3): o ledger de orçamento e o estimador são FONTE ÚNICA
  // em src/ — o motor do navegador injeta só o teto, o AbortSignal raiz e o
  // `estimateCall` do catálogo. Duas implementações de ledger divergiriam
  // justamente no dinheiro.
  budget: 'shim',
  estimate: 'shim',
  // IMPL-009 (R-05:REC-1): montagem única do input do caso — o canônico mora
  // em src/engine/ (ver CANONICO_EM).
  caseInput: 'shim',
  // IMPL-016 (R-07b:REC-1): tetos de max_tokens por papel — o duelo (mirror) lê daqui.
  roleLimits: 'shim',
  // Onda 2: identidade de conteúdo (contentHash/JCS) — fonte única em src/engine/hash.ts.
  hash: 'shim',
  // IMPL-080 (R-08:REC-3): cache EXATO de vereditos (chave por hash de
  // modelo+esforço+temperatura+max_tokens+contrato do juiz+prompt, TTL, carry e
  // re-teste amostral com invalidação) — fonte única em src/engine/.
  verdictCache: 'shim',
  // IMPL-087/IMPL-089 (R-22): curadoria por item (states/contentHash/provenance)
  // e o formato de troca prompt-builder-exchange@1 são fonte única em
  // src/engine/ — o web re-exporta por shim (nunca uma terceira cópia).
  libraryCore: 'shim',
  exchange: 'shim',
  // Relatório de ciclos do treino (JSON + HTML no tema do Plannotator): fonte
  // única em src/engine/ — CLI (`sessions report`) e web (/training/:id/report).
  sessionReport: 'shim',
  sessionReportHtml: 'shim',
  // http-api#9: célula CSV (aspas RFC 4180 + neutralização de fórmula) — as
  // rotas /v1 e o botão "CSV" do SPA exportam texto de LLM pela MESMA função.
  csv: 'shim',
  // Modo JEV (decisões tipadas): runner, métricas, lint, treino e relatórios
  // são fonte única em src/engine/jev/ — o web re-exporta o barrel.
  jev: 'shim',
  // Benchmark de visão: dataset/prompt/parse/placar/runner core são puros e
  // fonte única em src/engine/vision/; a SPA injeta os seams (fetch/IndexedDB).
  vision: 'shim',
  // IMPL-081 (R-10:REC-2): journal de chamadas pagas — núcleo (chave canônica,
  // ocorrência, replay, política de retomada) em src/engine/callJournal.ts; o
  // shim do web acrescenta só o adaptador IndexedDB (o do Node é src/storage.ts).
  callJournal: 'shim',
  // F2: reserva de nomes do contrato de configuração v2 (campos/flags que
  // recusam com `config.feature_pending` até a task dona liberar) — puro em
  // src/engine/featureGate.ts.
  featureGate: 'shim',
  // F5: costura pura do orquestrador em blocos (plano, evidência, stop/drop e
  // retomada) — fonte única em src/engine/blockPolicy.ts.
  blockPolicy: 'shim',
  // J3: definição versionada do juiz (`judge-spec@1`) — builtin@1, validação,
  // hash e derivação do veredito, fonte única em src/engine/judgeSpec/.
  judgeSpec: 'shim',
  // J6: júri de modelos de decisão — contrato do painel/agregação, filtro LGPD
  // dos membros, perfis de limite de perguntas e `aggregateJury`, fonte única
  // em src/engine/judgeJury.ts.
  judgeJury: 'shim',
  // J8: sombra do juiz — amostragem por hash, comparação com o rótulo,
  // Wilson, AC2 de Gwet e agregado da auditoria, fonte única em
  // src/engine/judgeShadow.ts.
  judgeShadow: 'shim',
  // F4: costuras do treinador (tipos, registro de fontes/políticas, visão de
  // seleção/gate, fonte `techniques` e política `fixed-n`) — fonte única em
  // src/engine/training/; o web re-exporta o barrel.
  training: 'shim',
  // E1: perfis de rigor e planejador (`rigor.ts`): tabela, simulação F1 e
  // P(validar) — fonte única em src/engine/rigor.ts.
  rigor: 'shim',
  // D3: sidecar de runs grandes (formato `run-responses@1`, strip/reidratação,
  // hashes e validação) — fonte única em src/engine/runSidecar.ts; os seams de
  // armazenamento (arquivo/IndexedDB) ficam nos mirrors de storage.
  runSidecar: 'shim',
  // D4: plano de holdout (split pinado por data, quase-duplicatas de fronteira,
  // livro-razão e p exigido do strict) — fonte única em src/engine/holdoutPlan.ts.
  holdoutPlan: 'shim',
  // E4: repetições por cenário em train/vary — plano (`sampling.repeats`/
  // `'auto'` pelo ruído da F3 e custo) e agregação das reps (média por cenário +
  // `verdictsByRep` na forma do agente), fonte única em src/engine/repeats.ts.
  repeats: 'shim',
  // E6: incerteza e parada em compare/vary — IC95 por competidor (cenário como
  // unidade), líder × rivais com max-T bilateral, tieGroup/separated, P(melhor)
  // por bootstrap pareado e futilidade no teto, fonte única em
  // src/engine/uncertainty.ts (CLI, relatório e SPA usam o MESMO texto).
  uncertainty: 'shim',
  // E5: estimador com ouro parcial (PPI++): λ, nota corrigida, diferença
  // pareada e bootstrap pareado por cenário + bloco `ppi` do record — fonte
  // única em src/engine/ppi.ts.
  ppi: 'shim',
  // D6: política de retomada de sessão (`session-resume@1`): estado, recusas
  // (concluída/legado/contrato do juiz), teto da continuação — fonte única em
  // src/engine/sessionResume.ts.
  sessionResume: 'shim',
  // Pares mantidos à mão (seams diferentes). Ao mudar UM lado, mude o outro.
  configFile: 'mirror',
  duels: 'mirror', // a MATEMÁTICA é compartilhada via src/engine/duelCore.ts (src lê dossiê de agente do disco)
  events: 'mirror',
  orchestrator: 'mirror',
  storage: 'mirror',
  trainer: 'mirror',
  types: 'mirror',
  // Client-only de propósito.
  promptStore: 'web-only',
  // IMPL-023 (R-10:REC-1): Web Locks por run/sessão e detecção de órfãs no
  // carregamento. Só existe no navegador — no Node a run vive no processo e a
  // órfã é detectada no boot do servidor (src/storage.ts markOrphansAsAborted).
  runLocks: 'web-only',
  orphans: 'web-only',
};

/**
 * Shims cujo canônico NÃO está na raiz de `src/` (módulos puros de
 * `src/engine/`). Ausente = `src/<nome>.ts`.
 */
const CANONICO_EM: Record<string, string> = {
  caseInput: 'engine/caseInput',
  hash: 'engine/hash',
  verdictCache: 'engine/verdictCache',
  libraryCore: 'engine/libraryCore',
  exchange: 'engine/exchange',
  sessionReport: 'engine/sessionReport',
  sessionReportHtml: 'engine/sessionReportHtml',
  csv: 'engine/csv',
  jev: 'engine/jev/index',
  vision: 'engine/vision/index',
  callJournal: 'engine/callJournal',
  featureGate: 'engine/featureGate',
  blockPolicy: 'engine/blockPolicy',
  judgeSpec: 'engine/judgeSpec/index',
  judgeJury: 'engine/judgeJury',
  judgeShadow: 'engine/judgeShadow',
  training: 'engine/training/index',
  rigor: 'engine/rigor',
  runSidecar: 'engine/runSidecar',
  holdoutPlan: 'engine/holdoutPlan',
  repeats: 'engine/repeats',
  ppi: 'engine/ppi',
  uncertainty: 'engine/uncertainty',
  sessionResume: 'engine/sessionResume',
};

/**
 * Módulos que o gateway/papéis arrastam para o bundle do navegador NÃO podem
 * tocar Node: nada de `node:*`/builtins nem de `process.env` (o Vite não
 * polifila `process`; a SPA quebraria em runtime com "process is not defined").
 */
const NODE_BUILTINS = new Set([
  'fs', 'fs/promises', 'path', 'os', 'child_process', 'crypto', 'url', 'util', 'stream',
  'http', 'https', 'net', 'events', 'worker_threads', 'module', 'readline', 'zlib',
]);

const semExt = (f: string): string => f.replace(/\.ts$/, '');

describe('guarda de sincronia src/ × web/src/engine/', () => {
  const webFiles = readdirSync(WEB_ENGINE)
    .filter((f) => f.endsWith('.ts'))
    .map(semExt);

  it('todo módulo do espelho web está classificado (novo arquivo = decidir o destino)', () => {
    const naoClassificados = webFiles.filter((f) => !(f in CLASSIFICACAO));
    expect(naoClassificados, 'classifique em test/engine-sync.test.ts: shim | mirror | web-only').toEqual([]);
    const sumidos = Object.keys(CLASSIFICACAO).filter((f) => !webFiles.includes(f));
    expect(sumidos, 'módulos classificados que não existem mais').toEqual([]);
  });

  it('shims re-exportam do canônico (fonte única real)', () => {
    for (const [nome, kind] of Object.entries(CLASSIFICACAO)) {
      if (kind !== 'shim') continue;
      const caminho = join(WEB_ENGINE, `${nome}.ts`);
      const fonte = readFileSync(caminho, 'utf8');
      const canonico = CANONICO_EM[nome] ?? nome;
      expect(fonte, `web/src/engine/${nome}.ts deve re-exportar src/${canonico}.js`).toContain(
        `from '../../../src/${canonico}.js'`,
      );
      // E o canônico precisa existir.
      expect(existsSync(join(SRC, `${canonico}.ts`)), `src/${canonico}.ts sumiu`).toBe(true);
    }
  });

  it('mirrors existem nos dois lados (par obrigatório)', () => {
    for (const [nome, kind] of Object.entries(CLASSIFICACAO)) {
      if (kind !== 'mirror') continue;
      expect(existsSync(join(SRC, `${nome}.ts`)), `src/${nome}.ts (par do mirror) sumiu`).toBe(true);
      expect(existsSync(join(WEB_ENGINE, `${nome}.ts`))).toBe(true);
    }
  });

  it('shims do gateway e dos 6 papéis são o MESMO objeto nos dois motores (IMPL-021)', async () => {
    type Mod = Record<string, unknown>;
    const pares: Array<[string, Mod, Mod, string[]]> = [
      ['openrouter', await import('../src/openrouter.js'), await import('../web/src/engine/openrouter.js'),
        ['chatCompletion', 'chatCompletionStream', 'listModels', 'validateKey', 'getGateway']],
      ['competitor', await import('../src/competitor.js'), await import('../web/src/engine/competitor.js'),
        ['runCompetitor']],
      // IMPL-008: a montagem das mensagens do lote também é fonte única — o
      // bug E5 nasceu de dois arquivos montando o system de jeitos diferentes.
      ['datagen', await import('../src/datagen.js'), await import('../web/src/engine/datagen.js'),
        ['generateStages', 'buildBatchMessages']],
      ['gabarito', await import('../src/gabarito.js'), await import('../web/src/engine/gabarito.js'),
        ['generateReferences']],
      ['judge', await import('../src/judge.js'), await import('../web/src/engine/judge.js'), ['judgeStage']],
      ['refJudge', await import('../src/refJudge.js'), await import('../web/src/engine/refJudge.js'),
        ['judgeStageReference', 'JUDGE_CONTRACT_TEXT']],
      ['variator', await import('../src/variator.js'), await import('../web/src/engine/variator.js'),
        ['generateContestants', 'llmReflectLessons']],
    ];
    for (const [nome, canonico, espelho, fns] of pares) {
      for (const fn of fns) {
        expect(canonico[fn], `src/${nome}.${fn}`).toBeDefined();
        expect(espelho[fn], `web/src/engine/${nome}.${fn} deve ser o de src/`).toBe(canonico[fn]);
      }
    }
    // Uma instância de gateway por aba: o shim configura a MESMA instância
    // padrão que os módulos de papel usam (senão o limitador se partiria em 2).
    const gw = (await import('../src/openrouter.js')).getGateway();
    const gwWeb = (await import('../web/src/engine/openrouter.js')).getGateway();
    expect(gwWeb).toBe(gw);
  });

  it('o grafo importado pelo web não arrasta Node (node:*, builtins, process.env) de src/', () => {
    const IMPORT_RE = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g;
    const resolve = (from: string, spec: string): string | null => {
      if (!spec.startsWith('.')) return null;
      const base = join(from, '..', spec);
      for (const cand of [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
        if (existsSync(cand) && !cand.endsWith('/')) {
          try {
            readFileSync(cand, 'utf8');
            return cand;
          } catch {
            /* diretório */
          }
        }
      }
      return null;
    };
    const semComentarios = (t: string): string =>
      t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    const WEB_SRC = join(ROOT, 'web', 'src');
    const fila = readdirSync(WEB_ENGINE)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => join(WEB_ENGINE, f));
    fila.push(join(WEB_SRC, 'api.ts'));
    const vistos = new Set<string>();
    const violacoes: string[] = [];
    while (fila.length) {
      const arq = fila.pop()!;
      if (vistos.has(arq)) continue;
      vistos.add(arq);
      const texto = readFileSync(arq, 'utf8');
      const doSrc = arq.startsWith(SRC + '/');
      for (const m of texto.matchAll(IMPORT_RE)) {
        const spec = m[1] ?? m[2] ?? m[3];
        if (!spec) continue;
        if (doSrc && (spec.startsWith('node:') || NODE_BUILTINS.has(spec))) {
          violacoes.push(`${arq.slice(ROOT.length)} importa ${spec}`);
        }
        const alvo = resolve(arq, spec);
        if (alvo) fila.push(alvo);
      }
      if (doSrc && /\bprocess\.env\b/.test(semComentarios(texto))) {
        violacoes.push(`${arq.slice(ROOT.length)} lê process.env`);
      }
    }
    // Sanidade do rastreio: o gateway e os papéis de src/ estão no grafo.
    for (const nome of ['openrouter', 'competitor', 'datagen', 'gabarito', 'judge', 'refJudge', 'variator', 'budget']) {
      expect(vistos.has(join(SRC, `${nome}.ts`)), `src/${nome}.ts no grafo do web`).toBe(true);
    }
    expect(violacoes).toEqual([]);
  });

  it('ledger e estimador do web são os de src/ (IMPL-020: src/budget.ts é a ÚNICA implementação)', async () => {
    const budget = await import('../src/budget.js');
    const budgetWeb = await import('../web/src/engine/budget.js');
    for (const nome of ['BudgetLedger', 'BudgetExceeded', 'RunCancelled', 'isControlSignal', 'toControlSignal'] as const) {
      expect(budgetWeb[nome], `web/src/engine/budget.${nome}`).toBe(budget[nome]);
    }
    const estimate = await import('../src/estimate.js');
    const estimateWeb = await import('../web/src/engine/estimate.js');
    for (const nome of ['estimateRunCost', 'estimateInputFromConfig', 'makeCallEstimator'] as const) {
      expect(estimateWeb[nome], `web/src/engine/estimate.${nome}`).toBe(estimate[nome]);
    }
    // Nenhum outro ledger escondido no web: a classe só existe em src/budget.ts.
    const WEB_SRC = join(ROOT, 'web', 'src');
    const achados: string[] = [];
    const varrer = (dir: string): void => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const caminho = join(dir, ent.name);
        if (ent.isDirectory()) {
          if (ent.name !== 'node_modules') varrer(caminho);
        } else if (/\.(ts|tsx)$/.test(ent.name)) {
          const texto = readFileSync(caminho, 'utf8');
          if (/class\s+\w*Ledger\b|implements\s+CostSink/.test(texto)) achados.push(caminho.slice(ROOT.length));
        }
      }
    };
    varrer(WEB_SRC);
    expect(achados, 'implementação de ledger fora de src/budget.ts').toEqual([]);
    // O motor do navegador consome o ledger PELO SHIM (não por caminho solto).
    for (const nome of ['orchestrator', 'trainer']) {
      const fonte = readFileSync(join(WEB_ENGINE, `${nome}.ts`), 'utf8');
      expect(fonte, `web/src/engine/${nome}.ts importa o ledger pelo shim`).toMatch(/from '\.\/budget'/);
    }
  });

  it('shim é IDÊNTICO em objeto: importar pelos dois caminhos devolve a mesma função', async () => {
    const canonico = await import('../src/rank.js');
    const espelho = await import('../web/src/engine/rank.js');
    expect(espelho.judgeScoreFromVerdicts).toBe(canonico.judgeScoreFromVerdicts);
    expect(espelho.pickWinner).toBe(canonico.pickWinner);
    const duelsCore = await import('../src/engine/duelCore.js');
    const duelsWeb = await import('../web/src/engine/duels.js');
    expect(duelsWeb.pickFinalists).toBe(duelsCore.pickFinalists);
    expect(duelsWeb.standingsFromDuels).toBe(duelsCore.standingsFromDuels);
    const caseCore = await import('../src/engine/caseInput.js');
    const caseWeb = await import('../web/src/engine/caseInput.js');
    expect(caseWeb.buildCaseInput).toBe(caseCore.buildCaseInput);
  });
});
