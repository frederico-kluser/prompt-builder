# Changelog

## 0.3.0

### Minor Changes

- b666c32: O perfil `--azure` do Microsoft Decision 1.1 aceita contratos com até 22 perguntas em uma chamada. O pré-voo avisa quando o contrato excede o limite. Os demais provedores mantêm seus próprios limites.
- c3675d9: Adiciona o perfil `--azure` a `train` e `vary` para gerar e reescrever prompts com Claude Sonnet 5.6 em esforço alto. O Microsoft Decision 1.1 avalia cada resposta completa. O modo independente `--turing <arquivo>` aplica um contrato de critérios com o OpenRouter ou com `--azure`, em uma chamada por resposta. A forma `--azure --azure-turing <arquivo>` continua válida.

## 0.2.1

### Patch Changes

- 5fc6e3a: Publicação 0.2.1: corrige o pipeline de release para publicar de fato o conteúdo da 0.2.0 (que ficou só na tag, sem chegar ao npm). O job `publish` passa a rodar em Node 24 — a suíte usa o `navigator.locks` nativo e o `prepublishOnly` falhava em Node 22; o teste de `release-gates` aceita o estado pós-release (tag e `main` sem changesets, com o `CHANGELOG` como régua); e o PR "Version Packages" volta a abrir normalmente. Sem mudança de comportamento do produto: a 0.2.1 contém tudo o que estava na 0.2.0.

## 0.2.0

### Minor Changes

- 3a95074: Benchmark de visão v0.2: dois bancos novos medem variantes do MESMO dataset,
  com verdade do DOM e placar determinístico. `--benchmark resolution` roda a
  mesma tela em 1080p/720p/540p/360p e reescala as coordenadas para 1920×1080;
  `--benchmark grid` compara `plain`, grade 9×9, eixos e `mark-grid` 6×4 em duas
  rodadas (célula → recorte ampliado). O build pina cada variante por sha256 no
  manifesto (`vision-dataset@0.2.0`) e o record guarda banco, variante, viewport
  enviado, rastros das rodadas e provedor fixado. `--provider` desliga o fallback
  do OpenRouter (sem ele o roteamento pode trocar de provedor entre células e
  confundir a medição). Relatório ganhou tabela por variante, retenção vs 1080p e
  delta vs controle. Terceiro banco (ação executada/closed-loop) especificado no
  `ROADMAP-VISAO.md`.
- 3a95074: Benchmark de visão (UI grounding): o modelo lê uma captura 1080p de uma UI real
  (Bootstrap, React95, Fluent UI, Material 3 e macOS) e devolve os elementos
  clicáveis (`map`) ou a ação pedida com a posição (`action`). Dataset versionado
  e pinado por sha256 em `src/data/vision/`, verdade tirada do DOM (sem juiz LLM),
  placar determinístico (ponto na caixa + rótulo/tipo) e relatório Markdown/HTML.
  CLI novo: `prompt-builder vision run|list|show|report|dataset`; o gateway passou
  a suportar imagem (`ChatMessage.images`), com recusa fail-closed no modo LGPD
  sensível. Na SPA, `/vision` escolhe N cenários do banco, mostra a tela do teste
  no hover e o resultado em matriz cenário × modelo com mapa de calor por modelo
  (IndexedDB v4). Roadmap completo em `ROADMAP-VISAO.md`.
- 3a95074: Modo de decisões (o antigo modo JEV) com **mídia no estado**: `{type:'image_url', image_url:{url:'data:image/png;base64,…'}}`
  atravessa `state` como está e a comparação de SOMs de imagem funciona de ponta a
  ponta. O motor deixou de contar o Data URL como texto (chars/4): o Base64 sai da
  conta e entra uma **estimativa visual por área** (~área/750, máx. 4096; 1800 sem
  dimensões legíveis; 12 000 para vídeo), declarada como estimativa — o custo real
  continua a vir de `usage.cost`. Consequências:
  
  - `budget.context` deixa de recusar imagens legítimas (um screenshot 1280×720
    passava de ~10 mil "tokens" e derrubava a run; agora cabe);
  - `state.blob`/`state.large` deixam de acusar um Data URL que É o contrato da API
    (base64 fora da mídia continua avisado);
  - validação por **perfil de adaptador** (`mediaProfileFor`): TypeSafe/jev —
    PNG/JPEG, 280..1568 px/eixo, 16 MiB, até 64, imagem em qualquer nível; Clef
    Omni — 4 MiB, até 4, só no topo + vídeo nativo; demais famílias com imagem no
    catálogo — perfil genérico. Códigos novos: `state.media_axis`, `state.media_size`,
    `state.media_mime`, `state.media_count`, `state.media_position`,
    `state.media_unsupported`, `state.media_invalid`, `state.media_unmeasured`;
  - doc de agente em `agent-docs/decisions.md` (posição, limites, ouro de UI do DOM e a
    regra presença≠localização) e regressões em `test/jev-media.test.ts`.
  
  Motivação medida: uma comparação de sete SOMs em 28 casos de UI estimava
  US$ 0,38–0,71 com o Base64 contado como texto; com a conta correta ficou em
  US$ 0,046–0,087 e o custo real foi US$ 0,047.
- d1c21d6: O **juiz** dos modos de benchmark e o **modo de decisões** passam a usar o
  modelo de decisão **`liquid/d1.3-ultra`** (LiquidAI: `text+image->decisions`,
  contexto 65.536, US$ 0,042/M tokens de entrada, saída grátis). O JEV
  (TypeSafe, `typesafe/jev-1.13`) sai do produto.
  
  - **Juiz de decisão (default):** `judgeEngine: "decision"` (ausente = decision)
    julga cada resposta com o `liquid/d1.3-ultra` — veredito tipado + um `noul`
    por critério da rubrica, bandas auto/hitl e cascata para os juízes LLM. Troca
    de modelo: `--judge-decision-model <id>` / `judging.decision.model` /
    `decisionJudge.decisionModelId`. `--judge-engine llm` continua sendo o painel
    puro. O contrato pinado do juiz agora inclui o modelo de decisão e as bandas
    (trocar o modelo muda o hash e a deriva aparece).
  - **Modo de decisões:** o comando passa a ser `prompt-builder decisions …`
    (mesmos subcomandos e flags); `models.decision` default `liquid/d1.3-ultra`;
    o exemplo de compare (sem variante) usa `liquid/d1.3-ultra` × `liquid/d1.2`. Os
    identificadores de máquina continuam: formatos `jev-*@1`, eventos NDJSON
    `jev.*`, códigos `jev.*` e as pastas `jev-runs/`/`jev-sessions/`. Os rótulos
    do envelope (`command`) passam a `decisions.*`.
  - **`config example`** traz o juiz explícito:
    `"judging": { "engine": "decision", "decision": { "model": "liquid/d1.3-ultra" } }`.
  - **`models show <id>`** também acha modelos de decisão (`kind: "decision"`),
    para validar o juiz pelo mesmo comando; adaptador de mídia do Liquid
    (PNG/JPEG/WebP, até 8 imagens no topo do `state`).
  - **O que saiu falha alto, com a troca:** o comando `jev` e `docs jev`
    (exit 2, `usage.removed_command`), `--judge-engine jev`
    (`usage.removed_flag_value`), `--jev-judge-model` (`usage.removed_flag`),
    `judgeEngine: "jev"` (recusa do schema, exit 3) e as chaves
    `jevJudge`/`judging.jev` (`config.removed_key`, exit 3; na SPA, o import
    avisa com a troca). Runs e sessões antigas continuam legíveis: os campos do
    juiz migram na leitura.
  
  Bump **minor**: o JEV entrou depois da v0.1.1 e nunca saiu numa versão
  publicada, então nenhuma API publicada quebra. Quem roda a partir do `main`
  (ex.: laboratórios que chamam `prompt-builder jev …`) precisa trocar para
  `decisions` e renomear `judging.jev`/`jevJudge`.
- ca61be8: LGPD e release: retenção com TTL (90 dias por omissão, `PB_RETENTION_DAYS` para ajustar) e prune de runs vencidas pelo TTL, apagamento total sem resíduos (record, sobras `.tmp` da escrita atómica, dono, job, artefatos/cache e o índice de resumos) e wipe do armazenamento local da SPA (`indexedDB.deleteDatabase` + `storage.estimate` + instruções de limpar dados do site) — verificado de ponta a ponta num browser real (E2E Playwright `launch_persistent_context`). Empacotamento: `files` do package.json passou a allowlist positiva — `dist/agentRoutes.*` e os 72 `.d.ts.map` que apontavam para fora do tarball deixaram de embarcar. Publicação: `prepublishOnly` passou a correr os gates (testes, publint, attw, allowlist do tarball, smoke dos 3 bins) e o npm passa a publicar por trusted publishing (OIDC) a partir de tags, com notas de release via changesets.
- 3a95074: Benchmark de visão v0.3: banco `matrix` cruza resolução × grade e mede grades
  que NÃO cobrem o print. `frame-axis`/`frame-mark` colocam réguas e letras nas
  margens; `sidecar-grid` manda a captura limpa + uma imagem separada de grade.
  O dataset `vision-dataset@0.3.0` pina frames/sidecars por resolução e o runner
  remapeia o ponto para 1920×1080 antes de pontuar. Inclui o gerador web
  `recaps/vision-gerador/index.html` (PNG/JPEG → resoluções + grades + ZIP com
  `manifest.json` e `INSTRUCOES.md`) e o tutorial de remapeamento. Resultado da
  matriz de 1440 chamadas em `recaps/vision-matriz/`.
- 267372d: **Roadmap "método definitivo" (39 tasks): rigor por ganho-alvo, juiz versionado,
  medição do juiz, cenários ancorados em escala e resultado honesto.** Sem campo
  novo, todas as runs/sessões seguem o comportamento de antes (ou o record é
  idêntico ao de `main`, byte a byte). O padrão de cada eixo é o de hoje; o que
  muda é o que você pode ligar:
  
  - **Rigor e tamanho da run:** perfis `rapido`/`padrao`/`rigoroso`/`exaustivo`
    (`rigor`, `--rigor`, `sampling.targetDeltaPp`), planejador com P(validar) por
    simulação (1.000 ensaios), custo mín–máx e `shortfall`; teto por origem
    (sintético 50; ancorado até 5.000 com `sampling.maxScenarios`; SPA até 200),
    `scenarios.sample` estratificado e `--max-scenarios`; ruído medido com
    `noise` (σd + taxa de troca; ordem piloto → `measured` → `history` → tabela).
  - **Gate sequencial, corrida e candidatos:** `sampling.looks`/`spending`
    (`--looks`, `--spending`; FWER 5%), `training.candidates.perIteration`
    (`--candidates`; acima de 6 liga a corrida), fontes `techniques`/`demos`/
    `failures` e alocação `rotation`/`adaptive` (`--technique-stats`);
    `sampling.repeats` (`--repeats`; nota = média das reps, n pares = cenários).
  - **Resultado e incerteza:** IC95 por competidor, `tieGroup`/`separated`,
    `P(melhor)` e `runs winner --require-separation` (exit 6 no empate
    estatístico); sessão sem promoção fecha com "sem ganho detectável acima de
    X pp" ou "sem poder para concluir" (`outcome`); `sessions resume` retoma
    treino interrompido sem repagar (MCP `resume_session`).
  - **Holdout e dados:** `training.holdout` (pinado por id ou `by: date`,
    `maxLooks`, `strict`), livro-razão append-only; `library add` de CSV/JSONL
    com `--map` e relatório de qualidade; `library gold sample|show|mark` e
    `sampling.estimator: "ppi"` (PPI++); `library review --suspects` e auditoria
    de rótulos suspeitos no `runs show`/relatório; runs grandes gravam respostas
    em sidecar (acima de 200 etapas; IndexedDB v5).
  - **Juiz:** definição versionada `judge-spec@1` (`judging.decision.spec`; formas
    `choice-keymap`, `binary-pair`, `score-levels`; `judge spec show|validate|
    export|derive`), júri de 2–5 modelos de decisão (`panel`, `aggregation`),
    bandas calibradas com garantia (`policy`; `judge bench fit`), sombra
    (`shadow`/`shadowRate`), banco rotulado (`judge bench build|run|show`), e
    allowlist ZDR passando a cobrir chat **e** modelos de decisão (J9).
  - **Modo de decisões:** operadores novos (`project_state`, `untrusted_guard`,
    `option_order`, `rename_key`, `translate_spec`, `fit_policy`), gate
    sequencial (`train.looks`), recusa declarada contada à parte (`nRefused`,
    inválida e pior caso nas métricas).
  - **Relatórios e harnesses:** `sessions report`/HTML com plano de rigor,
    resultado, holdout, custo previsto × cobrado, ruído, juiz/sombra, rótulos
    suspeitos, PPI++ e busca; scripts `gate:lab`, `optimizer:bench`,
    `naive:baseline` (V5, orçamento igual contra seleção ingênua) e `real:case`
    (V2, portão G3/G6).
  
  **Correções e docs:** `judge spec derive` agora aparece no `--help` do `judge`;
  o default de `vision som` troca `nace-ai/drex-max` (sai do catálogo em
  2026-12-19) por `baseten/bison-1`; novos tópicos embarcados (`rigor`,
  `rigor-profiles`, `judge`, `judge-audit`, `judge-policy`, `holdout`,
  `allocation`, `uncertainty`, `ppi`, `naive-baseline`, `session-resume`) e
  README/GUIA/skill/docs de config atualizados (os anexos de config vivem em
  `CONFIG_DOC_ANNEXES`; `config.md` segue no teto de 20.480 bytes).
  
  Bump **minor**: recursos novos, nenhum default alterado e nenhuma chave
  publicada quebrada; `PENDING_FEATURES` (F2) fica vazio — todos os campos
  reservados foram liberados.
- 3a95074: Skill de agente: a skill `prompt-builder` passa a dizer onde o projeto está de verdade. O novo `where.sh` da skill, chamado pelo symlink de qualquer agente, segue o link até a pasta real e informa a raiz (checkout do repositório, pacote npm instalado ou cópia do `init`), o comando do CLI que funciona de qualquer diretório (o `prompt-builder` do PATH só quando ele leva a esta instalação), o estado do build, a origem da key (nunca o valor), o diretório de dados e o comando exato que corrige o que faltar. O guia novo `terminal.md` (`prompt-builder skill terminal`) cobre a operação completa pelo terminal: modos, opções recomendadas, MCP, modo de decisões, modo agente e o que fazer em cada código de saída. A skill parte das opções recomendadas (`config example`, `models.md`) e sempre pergunta ao usuário se ele quer sugerir outro modelo antes de gastar. Instaladores: `install-agent-skill.sh` e `agent-setup.sh`, rodados de um worktree git ligado, passam a instalar a partir da cópia principal do repositório — um link global para um worktree quebrava a skill em todos os agentes quando o worktree era removido (`PB_ALLOW_WORKTREE=1` mantém o comportamento antigo).

Todas as mudanças notáveis de **prompt-builder** (pacote npm `prompt-builder-cli`) são registadas
neste ficheiro.

O formato baseia-se em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/) e o projeto segue
[Semantic Versioning](https://semver.org/lang/pt-BR/).

- As versões saem como tags `v<MAJOR>.<MINOR>.<PATCH>` a partir de `main`; as tags `v*` são
  imutáveis (ruleset `.github/rulesets/regras-tags.json`).
- As entradas são **geradas** a partir dos [Commits Convencionais](https://www.conventionalcommits.org/) —
  nunca escritas à mão. O release é cortado pela automação de `.changeset/`
  (`npm run version-packages` + `.github/workflows/publish-npm.yml`).
- Comparação: <https://github.com/frederico-kluser/prompt-builder/compare/>

## [Unreleased]

### Features
- **judge:** juiz JEV como juiz default dos modos de benchmark ([83776cb](https://github.com/frederico-kluser/prompt-builder/commit/83776cb))
- **journal:** retomada de run sem pagar chamadas duas vezes (left#1, IMPL-081) ([2bc8ab1](https://github.com/frederico-kluser/prompt-builder/commit/2bc8ab1))
- **engine:** guardas de papéis e stages 1–50 nos dois motores (left#13, IMPL-048) ([791e79f](https://github.com/frederico-kluser/prompt-builder/commit/791e79f))
- **handoff:** --record-dir escolhe onde vai o registro prompt-approval@1 (IMPL-088) ([1e33f73](https://github.com/frederico-kluser/prompt-builder/commit/1e33f73))
- **spa:** export/import de runs e treinos em prompt-builder-exchange@1 (left#11) ([4137076](https://github.com/frederico-kluser/prompt-builder/commit/4137076))
- **config,runs:** arena-config com scenarioDedup/judgeCascade e runs show/export auditáveis ([226fbb0](https://github.com/frederico-kluser/prompt-builder/commit/226fbb0))
- **spa:** TTL LGPD do histórico local e "apagar todos os dados locais" (left#6) ([a6681f4](https://github.com/frederico-kluser/prompt-builder/commit/a6681f4))
- **biblioteca:** library review (aprovação) e dedup do seed com o banco como âncora ([51ea492](https://github.com/frederico-kluser/prompt-builder/commit/51ea492))
- **security:** métrica de segurança por resposta e restrição dura no gate (IMPL-069, recorte) ([648e197](https://github.com/frederico-kluser/prompt-builder/commit/648e197))
- **cli:** `prompts regression` — suíte fixa dos meta-prompts + hash de contrato da run (IMPL-070) ([3af30e0](https://github.com/frederico-kluser/prompt-builder/commit/3af30e0))
- **web:** diagnóstico do juiz contestável e revisão humana do gabarito (IMPL-057, IMPL-112) ([173e6e1](https://github.com/frederico-kluser/prompt-builder/commit/173e6e1))
- **judge,datagen:** modo econômico do juiz e embedder de produção do dedup (IMPL-115, IMPL-063) ([85ac205](https://github.com/frederico-kluser/prompt-builder/commit/85ac205))
- **config,cli:** campos do laço e modo auditável alcançáveis; treino default que consegue promover ([6e75afa](https://github.com/frederico-kluser/prompt-builder/commit/6e75afa))
- **trainer:** demos few-shot reais, capacidades do catálogo, cache de vereditos e conciliação na sessão ([30624e0](https://github.com/frederico-kluser/prompt-builder/commit/30624e0))
- **gateway:** cache de vereditos por sessão via ledger, provedor no record e modo auditável por run ([e922b38](https://github.com/frederico-kluser/prompt-builder/commit/e922b38))
- **handoff:** registro prompt-approval@1 e trailers Approved-by no --apply ([5798d1d](https://github.com/frederico-kluser/prompt-builder/commit/5798d1d))
- **config:** atribuição ao OpenRouter declarada e desligável nas Configurações (IMPL-120) ([dc17d88](https://github.com/frederico-kluser/prompt-builder/commit/dc17d88))
- **cli:** curadoria da biblioteca na run — curatedKofN, run.warning e --require-approved ([e9f8b9d](https://github.com/frederico-kluser/prompt-builder/commit/e9f8b9d))
- **decisao:** veredito de recomendação da sessão como fonte única, com braços rotulados (IMPL-046) ([496636f](https://github.com/frederico-kluser/prompt-builder/commit/496636f))
- **web:** modo JEV com os dois caminhos — aba (CORS aberto) e terminal ([e1de981](https://github.com/frederico-kluser/prompt-builder/commit/e1de981))
- **api:** exporta a régua de saturação por item e o relatório da geração (IMPL-112) ([805f1c0](https://github.com/frederico-kluser/prompt-builder/commit/805f1c0))
- **telemetry:** liga os ganchos de funil opt-in e vira hooksWired com honestidade (IMPL-120) ([42c1acf](https://github.com/frederico-kluser/prompt-builder/commit/42c1acf))
- **estimate:** σd calibrado por piloto gravado (--pilot-run / --pilot-session) ([2b43095](https://github.com/frederico-kluser/prompt-builder/commit/2b43095))
- **cli:** runs/sessions delete, prune, TTL por default e troca exchange@1 ([1e3c67e](https://github.com/frederico-kluser/prompt-builder/commit/1e3c67e))
- **web:** seletor LLM | JEV em /new e as telas do modo JEV ([c28abc1](https://github.com/frederico-kluser/prompt-builder/commit/c28abc1))
- **web:** modo JEV roda na aba — IndexedDB v3, Web Locks, órfãs e estado do formulário ([cdb1ae0](https://github.com/frederico-kluser/prompt-builder/commit/cdb1ae0))
- **mcp:** jev-config@1 nas tools existentes (start_run, estimate_cost, get_result, list_models) ([fbd7944](https://github.com/frederico-kluser/prompt-builder/commit/fbd7944))
- **cli:** comando `jev` (alias `decisions`) + persistência Node + docs para agentes ([2e5284e](https://github.com/frederico-kluser/prompt-builder/commit/2e5284e))
- **jev:** motor do modo JEV (decisões tipadas) — lint, datasets, métricas, runner, treino ([026c05d](https://github.com/frederico-kluser/prompt-builder/commit/026c05d))
- **gateway:** decide() para modelos de decisão (modo JEV) no ponto único de contabilidade ([d856b94](https://github.com/frederico-kluser/prompt-builder/commit/d856b94))
- **juiz:** fixture de gabarito errado + A/B piloto opt-in do prompt honesto ([d3b6bd4](https://github.com/frederico-kluser/prompt-builder/commit/d3b6bd4))
- **cli:** `runs reproduce <id> --replay` re-pontua a run gravada a US$ 0 ([564e1de](https://github.com/frederico-kluser/prompt-builder/commit/564e1de))
- **ledger:** telemetria por papel, provedor e registro por chamada no ledger real ([13c3b21](https://github.com/frederico-kluser/prompt-builder/commit/13c3b21))
- **diagnóstico-juiz:** sondas, validação do gabarito, saturação e drift entre processos ligados no pipeline ([dc8ec34](https://github.com/frederico-kluser/prompt-builder/commit/dc8ec34))
- **web:** SPA servido junto do backend lê as runs/sessões da API HTTP (http-api#3) ([cb1083f](https://github.com/frederico-kluser/prompt-builder/commit/cb1083f))
- **http:** cancelar run/sessão por POST …/cancel e SIGTERM gracioso no servidor (http-api#2) ([856a460](https://github.com/frederico-kluser/prompt-builder/commit/856a460))
- **guiado:** IMPL-106 medido na superfície default + pendência sempre com pista ([e8b801a](https://github.com/frederico-kluser/prompt-builder/commit/e8b801a))
- **agentes:** taxonomia transient × defect com retentativa cega 2× e infraErrorRate (IMPL-094) ([890e3d0](https://github.com/frederico-kluser/prompt-builder/commit/890e3d0))
- **run:** idioma opt-in (--languages) e política de cenários no record ([5c6b380](https://github.com/frederico-kluser/prompt-builder/commit/5c6b380))
- **caso:** gabarito, juízes e duelo recebem o MESMO input do caso que o competidor ([ffb476b](https://github.com/frederico-kluser/prompt-builder/commit/ffb476b))
- **library:** exchange@1 sem perda, metadados do datagen no item e seed adversarial ([a5fdd45](https://github.com/frederico-kluser/prompt-builder/commit/a5fdd45))
- **juiz:** finish_reason e artefato por voto, ordem de duelo e passagem listwise ([f188e0e](https://github.com/frederico-kluser/prompt-builder/commit/f188e0e))
- **calib:** calib report/template — α ordinal de Krippendorff, AC2 de Gwet, IC95% e portão (IMPL-058) ([cdd5263](https://github.com/frederico-kluser/prompt-builder/commit/cdd5263))
- **mcp:** get_result traz o desfecho; list_models pagina (cli#12, mcp#2, mcp#6) ([be33319](https://github.com/frederico-kluser/prompt-builder/commit/be33319))
- **relatorio:** relatório de ciclos do treino + npm run agent-setup ([7447e1f](https://github.com/frederico-kluser/prompt-builder/commit/7447e1f))
- **ux:** first-run pede a key, configuração guiada e narrativa da run ([ef07ce2](https://github.com/frederico-kluser/prompt-builder/commit/ef07ce2))
- **modelos:** defaults por papel — juízes, gerador, competidores e sob teste ([662cf41](https://github.com/frederico-kluser/prompt-builder/commit/662cf41))
- **pesquisas:** rodada 1 — prompts de juiz, decisão/poder, datagen, gateway, spa/storage, cli, release, ux ([e795de9](https://github.com/frederico-kluser/prompt-builder/commit/e795de9))
- **pesquisas:** módulo único de identidade de conteúdo (JCS + SHA-256) para a onda 2 ([60dabd7](https://github.com/frederico-kluser/prompt-builder/commit/60dabd7))
- Introduce Prompt Arena parity plan and foundational features ([ebad7a2](https://github.com/frederico-kluser/prompt-builder/commit/ebad7a2))

### Bug Fixes
- **review:** revisão da wave3 — retomada sem materializar a store, wipe leva a key, redação de credenciais no exchange ([39ddb6e](https://github.com/frederico-kluser/prompt-builder/commit/39ddb6e))
- **web:** trilho dos passos quebra em linhas a 390 px — sem rolagem escondida (left#16) ([ce4dabb](https://github.com/frederico-kluser/prompt-builder/commit/ce4dabb))
- **check-model-ids:** o catálogo do dia é o universo output_modalities=all — modelos de decisão (JEV) param de reprovar as docs ([485bb5f](https://github.com/frederico-kluser/prompt-builder/commit/485bb5f))
- **agents,cli:** canário do doctor e exemplo do --judge-cascade fora do modelo que expira (skill-install#14) ([dc6898b](https://github.com/frederico-kluser/prompt-builder/commit/dc6898b))
- **cli:** argumento solto não some em silêncio — --record <caminho> e ids em positional (left#7/#9/#10) ([6332ff9](https://github.com/frederico-kluser/prompt-builder/commit/6332ff9))
- **budget:** cancelar durante o datagen mantém a reserva PENDENTE (left#14) ([d61a727](https://github.com/frederico-kluser/prompt-builder/commit/d61a727))
- **runs:** runs show tolera resumo de cascata sem reasons (record parcial) ([b56b364](https://github.com/frederico-kluser/prompt-builder/commit/b56b364))
- **agents:** o compilador Harbor leva o material do testsDir (IMPL-098) ([f0d68a8](https://github.com/frederico-kluser/prompt-builder/commit/f0d68a8))
- **agents:** 401/402 no modo agente saem com exit 4/5 (cli#3) ([2723b40](https://github.com/frederico-kluser/prompt-builder/commit/2723b40))
- **agents:** canário do `agents doctor --deep` sai do gemini-2.5-flash que expira ([552cf03](https://github.com/frederico-kluser/prompt-builder/commit/552cf03))
- **agent-docs:** exemplos de run passam no pré-voo real e docs em dia com a onda 2 ([a27c793](https://github.com/frederico-kluser/prompt-builder/commit/a27c793))
- **biblioteca:** item de IA aprovado por gente conta como âncora humana (IMPL-065) ([d430c74](https://github.com/frederico-kluser/prompt-builder/commit/d430c74))
- **cli:** EPIPE fora de NET_ERRNO e dica padrão de config honesta (cli#19/#20) ([eb93dd0](https://github.com/frederico-kluser/prompt-builder/commit/eb93dd0))
- **relatorio:** sessão sem mudança diz por que o original segurou (left#2) ([d03b7b6](https://github.com/frederico-kluser/prompt-builder/commit/d03b7b6))
- **jev:** integração com a onda 2 — runs/sessions delete alcançam os records JEV ([d560346](https://github.com/frederico-kluser/prompt-builder/commit/d560346))
- **jev:** integração com a onda 2 — 401/402 fatal no reescritor e subcomando desconhecido no contrato cli#13 ([ec910dc](https://github.com/frederico-kluser/prompt-builder/commit/ec910dc))
- **jev:** integração com a onda 2 — decisão lê o usage BYOK pela mesma regra do chat ([c604800](https://github.com/frederico-kluser/prompt-builder/commit/c604800))
- **w2:** revisão — cascata na separação de papéis e no pré-voo LGPD, handoff pelo campeão, EPIPE em run paga ([cc7d3ea](https://github.com/frederico-kluser/prompt-builder/commit/cc7d3ea))
- **w2:** integração — Nova Run usa a régua de poder do treino do motor ([2eea0fc](https://github.com/frederico-kluser/prompt-builder/commit/2eea0fc))
- **w2:** integração — config.md cobre os campos novos e o E2E lê o status em PT-BR ([e479837](https://github.com/frederico-kluser/prompt-builder/commit/e479837))
- **w2:** integração — módulos novos de src/ entram no files do pacote ([e5239ad](https://github.com/frederico-kluser/prompt-builder/commit/e5239ad))
- **w2:** integração — handoff não barra a campeã few-shot pelo próprio demo real ([3d4bd04](https://github.com/frederico-kluser/prompt-builder/commit/3d4bd04))
- **jev-web:** teto obrigatório com LLM, "sim" para preço desconhecido e import sem buracos ([9c4de1b](https://github.com/frederico-kluser/prompt-builder/commit/9c4de1b))
- **jev:** previsto declarado, inválida no pior caso, vazio sem cara de perfeito ([1baa45d](https://github.com/frederico-kluser/prompt-builder/commit/1baa45d))
- **rank,handoff:** contaminação dados→prompt ligada no pickWinner e no handoff (IMPL-067) ([c2cf31b](https://github.com/frederico-kluser/prompt-builder/commit/c2cf31b))
- **jev:** decisão leva o generationId ao registo e nunca se declara auditável ([cc02c68](https://github.com/frederico-kluser/prompt-builder/commit/cc02c68))
- **web:** telas de run pela régua única — vencedor, judge-score, cenários e evolução ([ec77aac](https://github.com/frederico-kluser/prompt-builder/commit/ec77aac))
- **web:** status em PT-BR, "interrompida" ≠ "erro" e lista com unidade (web-live#16) ([ffa3688](https://github.com/frederico-kluser/prompt-builder/commit/ffa3688))
- **custo:** confirmação com modelo de preço variável tem motivo próprio (web-code#7) ([033a8ad](https://github.com/frederico-kluser/prompt-builder/commit/033a8ad))
- **trainer:** rodada pinada declara os cenários que executa (web-code#11) ([fb90806](https://github.com/frederico-kluser/prompt-builder/commit/fb90806))
- **web:** transição de rota com location congelada (web-live#9) e CSP sem violações (IMPL-083) ([b09518a](https://github.com/frederico-kluser/prompt-builder/commit/b09518a))
- **treino:** estúdio no campeão da sessão, fim do treino re-renderiza, versões na biblioteca ([16b52fe](https://github.com/frederico-kluser/prompt-builder/commit/16b52fe))
- **relatorio:** p BILATERAL rotulado no relatório — o mesmo da tela de Treino (web-live#17) ([4c27c4d](https://github.com/frederico-kluser/prompt-builder/commit/4c27c4d))
- **jev:** polimento do smoke na SPA — guarda estática, p-valor, rótulos e 390px ([3684b11](https://github.com/frederico-kluser/prompt-builder/commit/3684b11))
- **roleLimits:** pisos de timeout por papel — juiz/duelo/gabarito/datagen/reescritor (extra#2) ([6aa97f6](https://github.com/frederico-kluser/prompt-builder/commit/6aa97f6))
- **nova-run:** treino com poder para promover, plano honesto, idiomas e 390 px ([4ca5218](https://github.com/frederico-kluser/prompt-builder/commit/4ca5218))
- **historico:** filtros de status cabem em 390 px (web-live#13) ([e49b206](https://github.com/frederico-kluser/prompt-builder/commit/e49b206))
- **motor:** aviso "quem escreve o gabarito" só quando há gabarito (web-live#10) ([7979062](https://github.com/frederico-kluser/prompt-builder/commit/7979062))
- **docs:** `docs config` volta a existir e `init` copia a skill inteira sem atravessar symlink (cli#4, mcp#5, skill-install#1, cli#18, cli#21, skill-install#9, skill-install#10) ([c29ce6d](https://github.com/frederico-kluser/prompt-builder/commit/c29ce6d))
- **models:** export/-o gravam o catálogo inteiro e a saída de máquina é parseável (cli#10, cli#18) ([208891a](https://github.com/frederico-kluser/prompt-builder/commit/208891a))
- **ndjson:** `budget` do train leva o acumulado da sessão (totalSpentUsd) ([0f0ff5b](https://github.com/frederico-kluser/prompt-builder/commit/0f0ff5b))
- **cli:** `config validate` aceita arquivo de agente e config por flags tem dica de flag ([90ddb84](https://github.com/frederico-kluser/prompt-builder/commit/90ddb84))
- **preflight:** recusa abaixo do piso diz a verdade e já pede --force --yes ([06aa4d6](https://github.com/frederico-kluser/prompt-builder/commit/06aa4d6))
- **cli:** comando após flags globais, pipe fechado e subcomando desconhecido ([d3d373a](https://github.com/frederico-kluser/prompt-builder/commit/d3d373a))
- **config:** "você quis dizer" pelas chaves do mesmo objeto e API HTTP fail-closed ([e800bf8](https://github.com/frederico-kluser/prompt-builder/commit/e800bf8))
- **gateway:** 401/402 são fatais em todo papel, nos dois motores (cli#3) ([4bfd45b](https://github.com/frederico-kluser/prompt-builder/commit/4bfd45b))
- **tarball-gate:** varredura não segue symlink nem entra em node_modules ([2d5e441](https://github.com/frederico-kluser/prompt-builder/commit/2d5e441))
- **release:** release-tag testável e à prova de registry fora do ar; permissão do PR "Version Packages" documentada ([a101e40](https://github.com/frederico-kluser/prompt-builder/commit/a101e40))
- **datagen:** reposição por diversidade em laço limitado + relatório da geração na run (web-live#7) ([e0fb745](https://github.com/frederico-kluser/prompt-builder/commit/e0fb745))
- **docs-lint:** skills/ entra no lint, exemplos por flags rodam no CLI real e o drift do compare.md é corrigido ([88ef40b](https://github.com/frederico-kluser/prompt-builder/commit/88ef40b))
- **release:** drift da allowlist do tarball reprova o npm test, não só o job de release ([7350a16](https://github.com/frederico-kluser/prompt-builder/commit/7350a16))
- **gateway:** upstream_inference_cost só é gasto BYOK com usage.is_byok === true ([6cfaeb1](https://github.com/frederico-kluser/prompt-builder/commit/6cfaeb1))
- **lgpd:** modo sensível recusa :batch, :free, openrouter/* e endpoint com cache implícita (IMPL-101) ([aaeba30](https://github.com/frederico-kluser/prompt-builder/commit/aaeba30))
- **skill-install:** dono do link por conteúdo e doctor com o mesmo critério do install ([fd7a8c2](https://github.com/frederico-kluser/prompt-builder/commit/fd7a8c2))
- **w1:** revisão — fechamento terminal, portão do modo agente, fatura no fim da run e textos honestos ([4f7b1b9](https://github.com/frederico-kluser/prompt-builder/commit/4f7b1b9))
- **jev:** relatório de run com rótulo do competidor por pergunta e número em PT-BR ([d1113ee](https://github.com/frederico-kluser/prompt-builder/commit/d1113ee))
- **w1:** integração — holdoutSkipReason no resumo do MCP/detach e no NDJSON ([7cd6bc9](https://github.com/frederico-kluser/prompt-builder/commit/7cd6bc9))
- **w1:** integração — visão de seleção do treino usa a regra única do judge-score ([bd586e8](https://github.com/frederico-kluser/prompt-builder/commit/bd586e8))
- **w1:** integração — vencedor do MCP/run_status pela régua única do `runs winner` ([54d0d6a](https://github.com/frederico-kluser/prompt-builder/commit/54d0d6a))
- **w1:** integração — tarball leva dist/costSamplesStore (CLI instalado não abria) ([36a1981](https://github.com/frederico-kluser/prompt-builder/commit/36a1981))
- **w1:** integração — verificador "servidor" da key conhece o cliente self-host ([9ecfe1f](https://github.com/frederico-kluser/prompt-builder/commit/9ecfe1f))
- **replay:** transporte de replay não cita a rota de chat (guarda do ponto único) ([ee4676c](https://github.com/frederico-kluser/prompt-builder/commit/ee4676c))
- **cli:** 401/402 no meio da run saem 4/5, estimate de treino legível e telemetry no dispatch ([6d16979](https://github.com/frederico-kluser/prompt-builder/commit/6d16979))
- **web:** "Concorrência" é só registro — cópia honesta (web-code#13) ([00b86f8](https://github.com/frederico-kluser/prompt-builder/commit/00b86f8))
- **models:** think levels só do que o gateway envia (cli#2) ([6d97949](https://github.com/frederico-kluser/prompt-builder/commit/6d97949))
- **gateway:** streaming por padrão, retry único, conciliação no fim da run e cache de prompt ([9f9c18f](https://github.com/frederico-kluser/prompt-builder/commit/9f9c18f))
- **byok:** Enter no campo da key valida e não submete o formulário da run ([6fe1e79](https://github.com/frederico-kluser/prompt-builder/commit/6fe1e79))
- **agent-task:** comentário sem caminho de home (gate de marcadores do tarball) ([868d954](https://github.com/frederico-kluser/prompt-builder/commit/868d954))
- **agent-task:** testsDir contido também por realpath (symlink para fora é recusado) ([8ef5a31](https://github.com/frederico-kluser/prompt-builder/commit/8ef5a31))
- **agents:** doctor apaga a sala tmp/doctor-* antes de responder (http-api#10) ([cd8ea69](https://github.com/frederico-kluser/prompt-builder/commit/cd8ea69))
- **csv:** célula CSV única com neutralização de fórmula e CR citado (http-api#9) ([02c1920](https://github.com/frederico-kluser/prompt-builder/commit/02c1920))
- **server:** 404 JSON em /v1, headers de segurança do deploy e fallback de SPA só para navegação (http-api#6 #7 #8) ([4b80cb9](https://github.com/frederico-kluser/prompt-builder/commit/4b80cb9))
- **stats:** calibra a correção do winner's curse (IMPL-002) ([37d1ae2](https://github.com/frederico-kluser/prompt-builder/commit/37d1ae2))
- **trainer:** a visão de seleção recomputa o judge-score só no treino ([8a510a5](https://github.com/frederico-kluser/prompt-builder/commit/8a510a5))
- **cli:** `library --help` mostra a ajuda real da biblioteca ([b2b0eeb](https://github.com/frederico-kluser/prompt-builder/commit/b2b0eeb))
- **holdout:** default do holdoutRatio é o canônico (0,3) no formulário, no arena-config e na estimativa ([6ebcdec](https://github.com/frederico-kluser/prompt-builder/commit/6ebcdec))
- **cli,web:** holdout, convergência e re-avaliação com o motivo gravado ([043d6dc](https://github.com/frederico-kluser/prompt-builder/commit/043d6dc))
- **trainer:** holdout fora da seleção, parada na re-avaliação abortada e motivo do holdout pulado ([7a72dba](https://github.com/frederico-kluser/prompt-builder/commit/7a72dba))
- **compare:** ajuste por competidor não vira "base/controlo" (web-code#16) ([47d442a](https://github.com/frederico-kluser/prompt-builder/commit/47d442a))
- **routes:** validate-key recusa body.apiKey não-string com 400 (http-api#5) ([213d794](https://github.com/frederico-kluser/prompt-builder/commit/213d794))
- **pathSafety:** rotas da API não viram <caminho> na redação de erro (http-api#4) ([88a2015](https://github.com/frederico-kluser/prompt-builder/commit/88a2015))
- **byok:** «Lembrar neste dispositivo» + página honesta da key (web-code#3, IMPL-082) ([bcdc2b2](https://github.com/frederico-kluser/prompt-builder/commit/bcdc2b2))
- **mcp:** list_models/estimate_cost sem key e argumento validado antes da key (mcp#4) ([bb65b13](https://github.com/frederico-kluser/prompt-builder/commit/bb65b13))
- **agentes:** portão de config executável no dry-run e no task validate + arena-agent-config@2 na run ([16614d8](https://github.com/frederico-kluser/prompt-builder/commit/16614d8))
- **mcp:** config pelo MESMO caminho do CLI e recusa como isError (mcp#0, mcp#1, mcp#3, IMPL-093, IMPL-086) ([499ebe3](https://github.com/frederico-kluser/prompt-builder/commit/499ebe3))
- **mcp:** aceita 2024-11-05 e atende batch JSON-RPC (mcp#7, mcp#8) ([d08f482](https://github.com/frederico-kluser/prompt-builder/commit/d08f482))
- **http:** 202 só com a run gravada e snapshot do SSE do record vivo ([d08e7b8](https://github.com/frederico-kluser/prompt-builder/commit/d08e7b8))
- **nova-run:** esforço do gabarito por papel, clamp de cenários e gabarito obrigatório ([3cc5902](https://github.com/frederico-kluser/prompt-builder/commit/3cc5902))
- **papeis:** regra única de papéis separados no schema e no portão da SPA (IMPL-048) ([8971b68](https://github.com/frederico-kluser/prompt-builder/commit/8971b68))
- **contrato-juiz:** baseline check recalcula o hash que a run pina; listwise da SPA recebe o esforço ([fb311e3](https://github.com/frederico-kluser/prompt-builder/commit/fb311e3))
- **web:** tela de Treino não fica mais em branco + fronteira de erro por rota ([1fb4184](https://github.com/frederico-kluser/prompt-builder/commit/1fb4184))
- **finais:** empate nos duelos desempata pelo judge-score, nunca pela ordem de cadastro ([8540e92](https://github.com/frederico-kluser/prompt-builder/commit/8540e92))
- **relatorio:** rótulo do reescritor e custo não medido; upstream ≠ BYOK ([d45bb24](https://github.com/frederico-kluser/prompt-builder/commit/d45bb24))
- **relatorio:** custo por chamada honesto (recusa paga, retry ×2, mediana de latência) + faixa pendente/BYOK ([5e417ce](https://github.com/frederico-kluser/prompt-builder/commit/5e417ce))
- **key:** key sem limite de crédito é aceite em igualdade ([f75610b](https://github.com/frederico-kluser/prompt-builder/commit/f75610b))
- **pesquisas:** IMPL-015 juiz truncado vira veredito inválido + taxa papel × esforço ([7e0010f](https://github.com/frederico-kluser/prompt-builder/commit/7e0010f))
- **pesquisas:** integra impl/w1-sandbox-b ([8a6623a](https://github.com/frederico-kluser/prompt-builder/commit/8a6623a))
- **pesquisas:** integra impl/w1-gw ([6e26865](https://github.com/frederico-kluser/prompt-builder/commit/6e26865))
- **pesquisas:** integra impl/w1-sandbox-c ([72d14f8](https://github.com/frederico-kluser/prompt-builder/commit/72d14f8))
- **pesquisas:** integra impl/w1-jobs ([262278a](https://github.com/frederico-kluser/prompt-builder/commit/262278a))
- **pesquisas:** integra impl/w1-r2b ([06791a9](https://github.com/frederico-kluser/prompt-builder/commit/06791a9))
- **pesquisas:** integra impl/w1-web-b ([cd93f1b](https://github.com/frederico-kluser/prompt-builder/commit/cd93f1b))
- **pesquisas:** integra impl/w1-lgpd-b ([f93ef1b](https://github.com/frederico-kluser/prompt-builder/commit/f93ef1b))
- **pesquisas:** integra impl/w1-stats — re-avaliação × run inconclusiva ([7c14a65](https://github.com/frederico-kluser/prompt-builder/commit/7c14a65))
- **pesquisas:** integra impl/w1-stats ([e634f54](https://github.com/frederico-kluser/prompt-builder/commit/e634f54))
- **pesquisas:** integra impl/w1-sandbox ([9f74c2c](https://github.com/frederico-kluser/prompt-builder/commit/9f74c2c))
- **pesquisas:** integra impl/w1-judge-b ([4b25148](https://github.com/frederico-kluser/prompt-builder/commit/4b25148))
- **pesquisas:** integra impl/w1-judge-c ([f565d3b](https://github.com/frederico-kluser/prompt-builder/commit/f565d3b))
- **pesquisas:** IMPL-038 correções da revisão ([303055a](https://github.com/frederico-kluser/prompt-builder/commit/303055a))
- **pesquisas:** integra impl/w1-cli ([ab1f874](https://github.com/frederico-kluser/prompt-builder/commit/ab1f874))
- **pesquisas:** integra impl/w1-agentv ([9bb9cc9](https://github.com/frederico-kluser/prompt-builder/commit/9bb9cc9))
- **pesquisas:** IMPL-017 correções da revisão ([2ec6d50](https://github.com/frederico-kluser/prompt-builder/commit/2ec6d50))
- **pesquisas:** integra impl/w1-cli-b ([b6678f5](https://github.com/frederico-kluser/prompt-builder/commit/b6678f5))
- **pesquisas:** IMPL-039 correções da revisão ([88384f0](https://github.com/frederico-kluser/prompt-builder/commit/88384f0))
- **pesquisas:** integra impl/w1-lgpd ([981a4a4](https://github.com/frederico-kluser/prompt-builder/commit/981a4a4))
- **pesquisas:** IMPL-016 correções da revisão ([af607b2](https://github.com/frederico-kluser/prompt-builder/commit/af607b2))
- **pesquisas:** IMPL-045 correções da revisão ([58188fc](https://github.com/frederico-kluser/prompt-builder/commit/58188fc))
- **pesquisas:** integra impl/w1-r2a ([e35966b](https://github.com/frederico-kluser/prompt-builder/commit/e35966b))
- **pesquisas:** IMPL-040 correções da revisão ([02057d2](https://github.com/frederico-kluser/prompt-builder/commit/02057d2))
- **pesquisas:** IMPL-030 --detach + runs status/wait/cancel, SIGTERM gracioso e varredura de órfãs ([35992aa](https://github.com/frederico-kluser/prompt-builder/commit/35992aa))
- **pesquisas:** IMPL-038 setup/verify em sandbox verificador, collect por cópia de árvore e auditoria fora do mount ([64012ca](https://github.com/frederico-kluser/prompt-builder/commit/64012ca))
- **pesquisas:** integra impl/w1-stats-b ([e3d37d2](https://github.com/frederico-kluser/prompt-builder/commit/e3d37d2))
- **pesquisas:** IMPL-017 estado pending no ledger, max_tokens em todo papel e spent/committed/pending no resultado ([2493587](https://github.com/frederico-kluser/prompt-builder/commit/2493587))
- **pesquisas:** IMPL-013 laço de treino com paciência 2, re-avaliação limpa em minibatch e estimativa com extras ([07d4721](https://github.com/frederico-kluser/prompt-builder/commit/07d4721))
- **pesquisas:** IMPL-016 tetos de max_tokens por papel com sala para o raciocínio ([a28c7f1](https://github.com/frederico-kluser/prompt-builder/commit/a28c7f1))
- **pesquisas:** IMPL-045 paridade arena-config × formulário Nova Run (sem descarte silencioso) ([f494453](https://github.com/frederico-kluser/prompt-builder/commit/f494453))
- **pesquisas:** IMPL-006 defesas anti-injeção nos 3 prompts de juiz (marcador aleatório, INSTRUÇÕES, JSON estrito, canário) ([7b53da4](https://github.com/frederico-kluser/prompt-builder/commit/7b53da4))
- **pesquisas:** IMPL-039 verificador v2 anti-reward-hacking (F2P×P2P, hash de protegidos com renames/ignorados, rebuild) ([db2767d](https://github.com/frederico-kluser/prompt-builder/commit/db2767d))
- **pesquisas:** IMPL-040 modo dados sensíveis fail-closed no gateway (provider ZDR forçado) ([9a63c0f](https://github.com/frederico-kluser/prompt-builder/commit/9a63c0f))
- **pesquisas:** IMPL-007 painel de juízes por maioria simples (empate técnico) e placar dos duelos como taxa de vitória ([fc6e3b0](https://github.com/frederico-kluser/prompt-builder/commit/fc6e3b0))
- **pesquisas:** IMPL-044 seção pessoal fora do tarball, teste de conteúdo do pacote e gitleaks no CI ([d26d338](https://github.com/frederico-kluser/prompt-builder/commit/d26d338))
- **pesquisas:** IMPL-003 correções da revisão ([6a115b4](https://github.com/frederico-kluser/prompt-builder/commit/6a115b4))
- **pesquisas:** IMPL-009 buildCaseInput unico e productContext sempre no payload do competidor ([840ef9c](https://github.com/frederico-kluser/prompt-builder/commit/840ef9c))
- **pesquisas:** IMPL-034 correções da revisão ([d12a791](https://github.com/frederico-kluser/prompt-builder/commit/d12a791))
- **pesquisas:** IMPL-031 correções da revisão ([716466f](https://github.com/frederico-kluser/prompt-builder/commit/716466f))
- **pesquisas:** IMPL-042 correções da revisão ([e25703c](https://github.com/frederico-kluser/prompt-builder/commit/e25703c))
- **pesquisas:** IMPL-012 remove o sequential halving do laço de treino ([9127616](https://github.com/frederico-kluser/prompt-builder/commit/9127616))
- **pesquisas:** IMPL-035 proxy de custo pass-through com freio antes da chamada seguinte ([a1b7f9c](https://github.com/frederico-kluser/prompt-builder/commit/a1b7f9c))
- **pesquisas:** IMPL-023 Web Locks por run/sessão e detecção de órfãs na SPA ([c2204ff](https://github.com/frederico-kluser/prompt-builder/commit/c2204ff))
- **pesquisas:** IMPL-014 correções da revisão ([764b77f](https://github.com/frederico-kluser/prompt-builder/commit/764b77f))
- **pesquisas:** IMPL-034 verify[] sem gabarito e finais pelo oráculo; dossiê delimitado e juiz com schema estrito ([c8f2685](https://github.com/frederico-kluser/prompt-builder/commit/c8f2685))
- **pesquisas:** IMPL-031 defesa anti-gasto-N× (lock de run, ledger em arquivo, teto diário, idempotency-key, doctor exit 4) ([f432bf5](https://github.com/frederico-kluser/prompt-builder/commit/f432bf5))
- **pesquisas:** IMPL-042 correções da revisão ([e25703c](https://github.com/frederico-kluser/prompt-builder/commit/e25703c))
- **pesquisas:** IMPL-026 jobs start_run/run_status/cancel_run com idempotency-key e Tasks só declarada ([b4c295e](https://github.com/frederico-kluser/prompt-builder/commit/b4c295e))
- **pesquisas:** IMPL-037 proxy de inferência local — a key nunca entra no sandbox ([55d87ac](https://github.com/frederico-kluser/prompt-builder/commit/55d87ac))
- **pesquisas:** IMPL-003 correções da revisão ([6a115b4](https://github.com/frederico-kluser/prompt-builder/commit/6a115b4))
- **pesquisas:** IMPL-014 truncamento detectado, retry x2 e etapa incomplete fora do placar ([e67f0b7](https://github.com/frederico-kluser/prompt-builder/commit/e67f0b7))
- **pesquisas:** IMPL-002 gate da melhor de K com max-T, minGain pela granularidade e ganho corrigido ([ee31846](https://github.com/frederico-kluser/prompt-builder/commit/ee31846))
- **pesquisas:** IMPL-019 ciclo de vida de modelos (snapshot na run, alertas 30/14/7, gate de baseline e job semanal de ids) ([cefcdd7](https://github.com/frederico-kluser/prompt-builder/commit/cefcdd7))
- **pesquisas:** IMPL-022 IndexedDB sem falha silenciosa, persist() e record+resumo atômicos ([0bf5ea6](https://github.com/frederico-kluser/prompt-builder/commit/0bf5ea6))
- **pesquisas:** IMPL-033 correções da revisão ([b283f35](https://github.com/frederico-kluser/prompt-builder/commit/b283f35))
- **pesquisas:** IMPL-003 verificador de rótulos estrito + labelSet obrigatório ([3ac4118](https://github.com/frederico-kluser/prompt-builder/commit/3ac4118))
- **pesquisas:** IMPL-010 taxonomia blocked/refused/error no gateway e no competidor ([ef6c08f](https://github.com/frederico-kluser/prompt-builder/commit/ef6c08f))
- **pesquisas:** IMPL-042 cascata de dado pessoal PT-BR no gateway, bloqueio na importação e modo só sintético ([f9652af](https://github.com/frederico-kluser/prompt-builder/commit/f9652af))
- **pesquisas:** IMPL-027 gate do handoff bloqueia holdout regredido sem --override ([c7d5e74](https://github.com/frederico-kluser/prompt-builder/commit/c7d5e74))
- **pesquisas:** IMPL-025 cancelamento cooperativo no MCP e laço de leitura livre ([0535e21](https://github.com/frederico-kluser/prompt-builder/commit/0535e21))
- **pesquisas:** IMPL-020 correções da revisão ([b8bc639](https://github.com/frederico-kluser/prompt-builder/commit/b8bc639))
- **pesquisas:** IMPL-011 correções da revisão ([feb4b57](https://github.com/frederico-kluser/prompt-builder/commit/feb4b57))
- **pesquisas:** IMPL-043 preço variável fora do teto por default, contagem "X de Y" e aviso de custo não estimável ([3da454f](https://github.com/frederico-kluser/prompt-builder/commit/3da454f))
- **pesquisas:** IMPL-036 correções da revisão ([33a3af4](https://github.com/frederico-kluser/prompt-builder/commit/33a3af4))
- **pesquisas:** IMPL-029 dry-run com paridade de recusa e catálogo público sem key ([2aab0c3](https://github.com/frederico-kluser/prompt-builder/commit/2aab0c3))
- **pesquisas:** IMPL-033 juiz de agente confinado à faixa do oráculo e falha do juiz sem degradar ([52f4489](https://github.com/frederico-kluser/prompt-builder/commit/52f4489))
- **pesquisas:** IMPL-005 pareamento honesto — par sem veredito sai dos dois lados, n efetivo visível ([6ef1e74](https://github.com/frederico-kluser/prompt-builder/commit/6ef1e74))
- **pesquisas:** IMPL-024 correções da revisão ([5461969](https://github.com/frederico-kluser/prompt-builder/commit/5461969))
- **pesquisas:** IMPL-004 falha de juiz vira veredito ausente + retry seletivo + run inconclusive ([4b0701b](https://github.com/frederico-kluser/prompt-builder/commit/4b0701b))
- **pesquisas:** IMPL-020 ledger de orçamento, portas atômicas e Cancelar na SPA ([c7fa1a6](https://github.com/frederico-kluser/prompt-builder/commit/c7fa1a6))
- **pesquisas:** IMPL-011 contrato never-break em 3 camadas (extrator corrigido, juiz do diff, canários) ([b2ccc7d](https://github.com/frederico-kluser/prompt-builder/commit/b2ccc7d))
- **pesquisas:** IMPL-018 preço "-1" do catálogo vira desconhecido + contrato do /models ([7f1703a](https://github.com/frederico-kluser/prompt-builder/commit/7f1703a))
- **pesquisas:** IMPL-041 allowlist LGPD por endpoint, fail-closed e fonte única ([9075b22](https://github.com/frederico-kluser/prompt-builder/commit/9075b22))
- **pesquisas:** IMPL-036 Docker endurecido como default (perfil fixo + imagem por digest) ([9d4dfda](https://github.com/frederico-kluser/prompt-builder/commit/9d4dfda))
- **pesquisas:** IMPL-032 corte por limite conta 'nao' no denominador (fim do viés de sobrevivência A4) ([470c6f0](https://github.com/frederico-kluser/prompt-builder/commit/470c6f0))
- **pesquisas:** IMPL-028 envelope único de erro resolvido antes do dispatch ([50f51fa](https://github.com/frederico-kluser/prompt-builder/commit/50f51fa))
- **pesquisas:** IMPL-001 teste pareado exato por troca de sinais + IC por inversão ([45f40b3](https://github.com/frederico-kluser/prompt-builder/commit/45f40b3))
- **pesquisas:** IMPL-024 linha de base de segurança (ids, contenção, Host/bind, 0700/0600) ([3d34924](https://github.com/frederico-kluser/prompt-builder/commit/3d34924))
- **pesquisas:** IMPL-008 grounding do perfil chega ao gerador (E5) com montagem única e teste de contrato ([d23ae49](https://github.com/frederico-kluser/prompt-builder/commit/d23ae49))
- **pesquisas:** IMPL-021 gateway único com config injetada, usage.cost na SPA e papéis como shims ([5c3a92d](https://github.com/frederico-kluser/prompt-builder/commit/5c3a92d))
- **deploy:** restaura a instalação do web/ no build da Vercel ([0b5d9d8](https://github.com/frederico-kluser/prompt-builder/commit/0b5d9d8))

### Performance
- **web:** motor JEV só baixa na carga se houver record JEV em andamento (left#15) ([ca3baf0](https://github.com/frederico-kluser/prompt-builder/commit/ca3baf0))
- **web:** code-splitting do SPA — chunk de entrada 1,73 MB → 1,07 MB (left#15) ([dc15ad2](https://github.com/frederico-kluser/prompt-builder/commit/dc15ad2))

### Refactoring
- **jev:** handoff (`jev export`) vira fonte única no motor ([5d35ae1](https://github.com/frederico-kluser/prompt-builder/commit/5d35ae1))
- **agentes:** campos de infra do agentSummary numa fonte única (result, NDJSON e MCP) ([694fccb](https://github.com/frederico-kluser/prompt-builder/commit/694fccb))

### Documentation
- **task-skills:** NewRun ganhou o 'Motor do juiz' (Avançado) — inventario e separacao do modo JEV ([49312bd](https://github.com/frederico-kluser/prompt-builder/commit/49312bd))
- **readme+skill:** juiz JEV default no README, models.md e SKILL do produto ([e06a33a](https://github.com/frederico-kluser/prompt-builder/commit/e06a33a))
- **task-skills:** armadilhas verificadas na auditoria da wave3 (tsx × HOME, catálogo de decisões, orçamento do caminho feliz) ([9b85167](https://github.com/frederico-kluser/prompt-builder/commit/9b85167))
- **agent-docs:** retomada sem pagar de novo e pendente do Cancelar (onda 3) ([6301934](https://github.com/frederico-kluser/prompt-builder/commit/6301934))
- **help:** `--reference` aparece no --help de vary e train (cli#5) ([4d0bf95](https://github.com/frederico-kluser/prompt-builder/commit/4d0bf95))
- **train:** `patience` só existe no RunConfig cru, não no arena-config@1 ([302acc8](https://github.com/frederico-kluser/prompt-builder/commit/302acc8))
- **explainer:** marca o EXPLAINER.html como instantâneo histórico de 2026-08-23 ([ad3cd75](https://github.com/frederico-kluser/prompt-builder/commit/ad3cd75))
- **task-skills:** verificação com agent-setup:doctor e smoke do relatório; endpoint e Nova Run atuais ([8549c9d](https://github.com/frederico-kluser/prompt-builder/commit/8549c9d))
- **skills:** agent-setup no README da skill e catálogo sem os links quebrados das meta-skills ([bd7c4f5](https://github.com/frederico-kluser/prompt-builder/commit/bd7c4f5))
- **agents:** fatos da onda 2 — build só do dist, Motion+ opcional, holdout 10/0,3, BYOK ([9742e0d](https://github.com/frederico-kluser/prompt-builder/commit/9742e0d))
- **guia:** relatório de ciclos, modo JEV, como o treino decide e agent-setup ([a762d33](https://github.com/frederico-kluser/prompt-builder/commit/a762d33))
- **readme:** começo rápido para humanos, CLI e agentes, e o motor como está hoje ([8d6a53e](https://github.com/frederico-kluser/prompt-builder/commit/8d6a53e))
- **jev:** métricas (previsto declarado, pior caso, vazio "—") e limites da SPA ([a55fcd9](https://github.com/frederico-kluser/prompt-builder/commit/a55fcd9))
- **prepareRun:** por que a variation não passa demos few-shot nem targetModel ([44657ae](https://github.com/frederico-kluser/prompt-builder/commit/44657ae))
- **jev:** skill e agent-docs para o seletor LLM | JEV da web ([bc1be76](https://github.com/frederico-kluser/prompt-builder/commit/bc1be76))
- **cli:** help e doc de runs/sessions export|import|delete|prune e do TTL ([1fb329e](https://github.com/frederico-kluser/prompt-builder/commit/1fb329e))
- **skill:** aprendizados da onda 2 na Nova Run (poder do treino, 390 px, idiomas) ([d5b6ed6](https://github.com/frederico-kluser/prompt-builder/commit/d5b6ed6))
- **agent-docs:** BYOK, upstream_inference_cost e o upstreamCostUsd legado ([2dfa987](https://github.com/frederico-kluser/prompt-builder/commit/2dfa987))
- **jev:** bloco "Modo JEV" no AGENTS.md + allowlist do tarball regenerada ([58fd9bf](https://github.com/frederico-kluser/prompt-builder/commit/58fd9bf))
- **w1:** judgeRetry cita MAX_RETRIES (4) do gateway, não o antigo 6× ([678a428](https://github.com/frederico-kluser/prompt-builder/commit/678a428))
- **readme:** self-host honesto — setup, UI lendo o backend, cancel e headers (http-api#2 #3 #6-#8) ([26f66bd](https://github.com/frederico-kluser/prompt-builder/commit/26f66bd))
- **agentes:** portão --allow-exec-config, tarefa @2 e falhas de infraestrutura ([37f8ecf](https://github.com/frederico-kluser/prompt-builder/commit/37f8ecf))
- **calib:** formato calibration-jsonl@1, protocolo do piloto e data/calibration versionado (IMPL-058) ([045de80](https://github.com/frederico-kluser/prompt-builder/commit/045de80))
- GUIA do utilizador + README reparado ([54eb387](https://github.com/frederico-kluser/prompt-builder/commit/54eb387))
- recap visual da jornada + regra de ingest do arquivo de docs ([07240d8](https://github.com/frederico-kluser/prompt-builder/commit/07240d8))
- Add comprehensive plan for Agent Arena ([3b5edc7](https://github.com/frederico-kluser/prompt-builder/commit/3b5edc7))
- relatório da Fase 5 (container docker) + adendo do reconcile-evidence ([b9be3df](https://github.com/frederico-kluser/prompt-builder/commit/b9be3df))
- EXPLAINER.html — isolamento por container docker (Fase 5) ([5983cef](https://github.com/frederico-kluser/prompt-builder/commit/5983cef))
- EXPLAINER.html — Agent Arena (modo agente no motor de benchmark) ([1dd389f](https://github.com/frederico-kluser/prompt-builder/commit/1dd389f))
- **deploy:** registra MOTION_TOKEN na Vercel como causa das falhas de build ([e98e6e4](https://github.com/frederico-kluser/prompt-builder/commit/e98e6e4))

### Tests
- **web:** orçamento do chunk de entrada e build de produção nos harness (left#15) ([e226b30](https://github.com/frederico-kluser/prompt-builder/commit/e226b30))
- **security-baseline:** teardown espera o servidor assentar antes de apagar a sala (flake) ([b2ce35c](https://github.com/frederico-kluser/prompt-builder/commit/b2ce35c))
- **run-control:** espera da saída imediata sem janela fixa de 50 ms (flake) ([aed2cb0](https://github.com/frederico-kluser/prompt-builder/commit/aed2cb0))
- **docs:** `--json | jq` documentado tem de entrar pelo envelope (skill-install#7) ([034ecf5](https://github.com/frederico-kluser/prompt-builder/commit/034ecf5))
- **docs:** todo exemplo de run documentado passa no pré-voo com o orçamento escrito ([31cee96](https://github.com/frederico-kluser/prompt-builder/commit/31cee96))
- **web:** telas de treino, relatório, biblioteca e CSP num browser real ([fa3fe1b](https://github.com/frederico-kluser/prompt-builder/commit/fa3fe1b))
- **jev:** contrato do treino — gate, sem vazamento, paciência, deriva, política e proponente ([9cef2a1](https://github.com/frederico-kluser/prompt-builder/commit/9cef2a1))
- **e2e:** axe-core no popup do seletor de modelos (IMPL-107 b) ([8ae7387](https://github.com/frederico-kluser/prompt-builder/commit/8ae7387))
- suíte rápida (17s) — dist-first, docker/Monte Carlo em test:full, folgas só no modo rápido ([42ee63d](https://github.com/frederico-kluser/prompt-builder/commit/42ee63d))

### Chores
- consolida docs, pesquisas e knowledge skills na memória CoALA ([d70c7ba](https://github.com/frederico-kluser/prompt-builder/commit/d70c7ba))


## [0.1.1] - 2026-07-30

### Documentation

- completa o rename e single-source a versão ([ac1e6fe](https://github.com/frederico-kluser/prompt-builder/commit/ac1e6fe))

## [0.1.0] - 2026-07-30

Primeira release pública do `prompt-builder-cli` (61 commits até à tag): arena de benchmark
paralelo de LLMs sobre o OpenRouter com três superfícies para o mesmo motor (web, CLI e servidor
MCP), os modos comparar/variar/treinar, julgamento por referência com gabarito, orçamento por run
e deploy da SPA estática.

[Unreleased]: https://github.com/frederico-kluser/prompt-builder/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/frederico-kluser/prompt-builder/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/frederico-kluser/prompt-builder/releases/tag/v0.1.0
