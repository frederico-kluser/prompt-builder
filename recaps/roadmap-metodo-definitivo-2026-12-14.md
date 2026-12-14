# Execução do ROADMAP "método definitivo" — 2026-12-14

Relatório de execução das 39 tasks de [`ROADMAP.md`](../ROADMAP.md) na branch
`feat/roadmap-metodo-definitivo`, sobre `main` @ `d1c21d6`. O código, os docs e os
testes são a verdade; este recap registra o que foi entregue, as medições que
sustentam as decisões e o que ficou condicionado a portão humano.

## Resumo

- **39/39 tasks implementadas** nas trilhas F, D, E, J, P, W e V.
- **Nenhum crédito real gasto**, nenhum dado real importado e nenhum rótulo
  humano gerado por IA. Os portões **G2, G3, G4, G5 e G6** não foram acionados
  (ver "Portões humanos"); **G1** foi seguido: os nomes públicos de campos e
  flags são os do roadmap.
- **Sem campo novo, o comportamento é o de `main` byte a byte** (testes dourados
  de treino, juiz, record e relatório antigo). Todas as chaves novas são
  opt-in; `PENDING_FEATURES` (`src/engine/featureGate.ts`) ficou vazio.
- **Testes:** `PB_LISTRUNS_TETO_MS=400 npm test` → **314 arquivos / 5.106 testes
  verdes**, 20 skip (1 arquivo de browser sem Chromium). O teto de perf do
  `storage-runstore` de 200 ms passa isolado (p95 medido ~73 ms nesta máquina);
  o valor 400 é a folga de CI documentada no próprio teste, usada porque a
  suíte completa roda 315 arquivos em paralelo.
- **Type-check:** `npx tsc -p tsconfig.json --noEmit` e `cd web && npx tsc -b`
  verdes.
- **Build/entrega:** `npm run build`, `npm run web:build`; chunk de entrada do
  SPA **1.052.206 B / gzip 346.181 B** (orçamento 1,20 MB / 420 kB; baseline
  left#15 = 1,07 MB); `node scripts/tarball-gate.mjs` → **890 arquivos, ok**;
  `npx tsx scripts/docs-lint.ts` → 33 arquivos, 205 comandos; `npm pack
  --dry-run` lista os 30 arquivos de `agent-docs/` e 5 de `skills/`.
- **Changeset:** `.changeset/roadmap-metodo-definitivo.md` (`minor`).
- **Memória CoALA:** registros #1493 (decisões duráveis) e #1494 (procedimento
  de docs/help/exemplos/tarball).

## O que entrou, por trilha

| Trilha | Tasks | Entrega principal |
|---|---|---|
| F · fundação | F1, F2, F5, F6 | `engine/gateLab/*` + `scripts/gate-lab.ts` (reproduz a tabela §1; baseline em fixture); `featureGate`/`CONFIG_DOC_ANNEXES` (39 campos reservados, hoje liberados); `blockPolicy` (pipeline em blocos, `early-stop`, dourado `single-block`); estimativa fiel a rótulo/juiz de decisão, portão de custo e amostras de custo |
| D · dados | D1, D2, D3, D4, D5, D6 | `library add` CSV/JSONL + relatório de qualidade; tetos por origem (sintético 50, ancorado 5.000, SPA 200), `scenarios.sample`; sidecar de respostas (>200 etapas) + IndexedDB v5; holdout pinado/`by:date`/livro-razão (`engine/holdoutPlan.ts`); `library review --suspects`; **`sessions resume`** (D6) com `session-resume@1`, trava, orçamento da retomada, holdout idempotente e MCP `resume_session` |
| E · rigor e estatística | E1, E2, E3, E4, E5, E6 | perfis `rapido`/`padrao`/`rigoroso`/`exaustivo` + plano por simulação (`engine/rigor.ts`), `outcome` sem ganho/poder; paradas sequenciais (E2, FWER 5%) e corrida de candidatos (E3, `RACE_ENABLED`); repetições E4 (média por cenário, `auto` por ruído F3); PPI++ E5 (`engine/ppi.ts`, ouro aleatório, sombra reusa gabarito de IA); incerteza E6 (IC95, max-T, `P(melhor)`, `runs winner --require-separation`, parada por separação/futilidade) |
| J · juiz | J1–J10 | recusa/injeção (J1); banco do juiz `judge bench build|run|show` (J2); `judge-spec@1` versionada, `spec show|validate|export|derive` (J3/J4); campanha J5 (harness + `scripts/judge-campaign.ts`, **G2 bloqueia gasto**); júri (J6); política/bandas `judge bench fit` (J7, tabela vazia); sombra e auditoria (J8); ZDR/allowlist com modalidades e `clef-2` fail-closed em área sensível (J9); operadores JEV + treino com `train.looks` (J10) |
| P · busca | P1, P2, P3, P4 | fontes `demos` e `failures` (clusters) + `training.candidates.sources`; alocação Thompson `rotation`/`adaptive` + arquivo `technique-stats@1` (P4); pool de Pareto medido em escala (P3) — **não ligado** (ganho +0,0 p.p. < 5 p.p.; H0 ≤ 2,5%) |
| W · SPA | W1, W2 | heatmap em escala/virtualizado e teto SPA 200 (W1); rigor + plano, júri, custo com sombra/repetições, incerteza, "sem ganho detectável", retomada e import/export dos campos novos (W2); entrada do SPA voltou para ~1,05 MB com lazy chunks (NewRun e validador de `arena-config@1` sob demanda) |
| V · prova | V1, V2, V3, V4, V5 | banco plantado V1 + `optimizer:bench`; `scripts/real-case.ts` (V2, planeja/valida e **para no G3**); relatório V3 (9 blocos opcionais, MD/HTML/SPA, goldens antigos intactos); V4 docs/skill/exemplos/help/tarball/changeset; `scripts/naive-baseline.ts` + tabela no README (V5, banco sintético) |

## Medições que sustentam decisões

- **Gate/lab (F1/F2):** tabela §1 reproduzida; H0 e power por perfil; F2 sem
  campo novo mantém record byte a byte.
- **Rigor (E1):** `rigoroso` 400 cenários/+10 pp com ruído padrão → P(validar)
  **0,856** (1.000 ensaios, seed fixa, determinístico); 120 ancorados certificam
  ≥ **17 pp** (`shortfall`/`neededScenarios=377`); plano e `outcome` aparecem em
  `dry-run`, `estimate`, `sessions show/winner` e no relatório.
- **Paradas (E2):** FWER ≤ 0,05; perda de poder ≤ 2,66 p.p.; economia de
  **44,0%** (seleção) / **30,4%** (com holdout) em n=400; viés ≤ 0,34 p.p.
- **Corrida (E3):** H4 P(eliminar o melhor) = 4/684 = **0,58%**; economia
  27,5–70%; viés ≤ 0,83 p.p.; H6 FWER 8/430 = 1,86%; >6 candidatos liga a
  corrida; `looks: off` recusa >6.
- **Repetições (E4):** `auto` escolhe m=4 no ruído padrão; redução medida do
  desvio pareado ≥35%; m=1 não grava campos novos.
- **PPI++ (E5):** N=1000/n=100 com juiz 90%/+10 pp: IC corrigido **30,1% mais
  estreito**, cobertura 94,75% em 400 ensaios; sem correlação, λ≈0 e IC ≈
  clássico (0,31%); ouro/conveniência desliga com motivo explícito.
- **Incerteza (E6):** H0 empate 98,75% (n=10, 400 ensaios); H1 líder separa
  98,75% (n=200); `P(melhor)` soma 1; parada por futilidade/separação integrada
  ao orquestrador.
- **Juiz (J2–J8):** banco 150+ itens é o alvo humano (G2/G5); `judge bench fit`
  com Clopper-Pearson e `MIN_FIT_POINTS`; tabela `JUDGE_POLICY_TABLE` vazia
  (sem dados humanos, defaults não mudam); sombra/auditoria em toda run com
  rótulo; júri 2–5 snapshots com agregação.
- **Fontes (P1/P2):** demos +20 pp de descoberta (54,5% vs 0% few-shot; H0
  5,5% dentro da margem MC); falhas 75% vs 0% técnicas; `behaviorDelta` por
  candidato é calculado no relatório/banco pela costura `attachBehaviorDeltas`
  (o trainer congelado da F4 não foi alterado; ver "Ressalvas").
- **Alocação (P4):** banco V1 (19 técnicas, 1 útil): rodízio 1/12 (8,3%) vs
  adaptativo 3/12 (25,0%); H0 0/12; exploração cobre toda técnica em todo
  intervalo W.
- **Pareto (P3):** 24 células (6 arranjos × n=200/400 + H0); ganho máximo
  **+0,0 p.p.** → pool **não** ligado nos perfis; H0 máximo 2,5%.
- **Ingênuo (V5):** n=50, efeito 0: ingênuo troca 90,0% e regride 56,7%, ganho
  verdadeiro 0,0 p.p.; `train` troca ≤5% e regride 0%; +20 pp: ingênuo acha
  70,0% e regride 6,7%, `train` padrão/rigoroso acha 26,7% e regride 0,0%;
  orçamento difere ≤3,43% (limite 5%).
- **SPA (W1/W2):** paridade CLI × SPA no plano de rigor; e2e de viewport/Tab/
  mobile/BYOK verde; chunk de entrada 1,05 MB.
- **Docs (V4):** `agent-docs/config.md` intocado (20.480 B); `train.md` 20.480 B;
  `rigor.md` 20.400 B; `decisions.md` 20.477 B; `agent-task.md` 20.457 B;
  `judge.md` 19.146 B; corpo da `SKILL.md` 2.023 B (≤2.048); `nace-ai/drex-max`
  saiu de `vision.ts`; help ganhou `judge spec derive`.

## Portões humanos — status

| Portão | O que exigia | Status |
|---|---|---|
| G1 | nomes públicos de campos/flags | **Seguido** (nomes do roadmap; F2 liberou todos os 39 campos) |
| G2 | orçamento/modelos/envio do banco do juiz (J5) | **Não acionado.** `judge bench build/run`, campanha e `judge bench fit` existem e são testados com fakes; nenhuma chamada real, nenhum banco humano |
| G3 | conjunto real, área LGPD, modelo, orçamento, aprovação em lote (V2) | **Não acionado.** `scripts/real-case.ts` planeja/valida/dry-run e sai no portão (exit 10) sem gastar; `recaps/caso-real-TEMPLATE.md` pronto |
| G4 | troca de default que altera números (J5/J7) | **Não acionado.** Defaults intactos; `JUDGE_POLICY_TABLE` vazia; júri só com painel explícito |
| G5 | rótulos humanos da calibração (J2/J7) | **Não acionado.** Nenhum rótulo gerado por IA; `judge bench show`/`fit` esperam o banco humano |
| G6 | orçamento do caso real na V5 | **Não acionado.** `naive-baseline.ts --mode real` para no portão sem G6; tabela publicada usa o banco sintético da V1 |

Consequência honesta: os critérios que dependem de **dado real** (J5 medir o
juiz contra humanos; V2 validar um caso real; V5 repetir no holdout do caso
real; J7 calibrar bandas com dados) **não foram provados**. Os harnesses,
portões, fixtures, simulações e a tabela sintética estão entregues e testados.

## Ressalvas e desvios documentados

- **P2 `behaviorDelta`:** o trainer congelado da F4 não grava o campo por
  candidato; `behaviorDeltaByContestant`/`attachBehaviorDeltas` calculam a
  partir da run e o relatório V3 usa a costura. Nenhum campo novo é inventado
  no record padrão.
- **E4 repetição explícita:** `record.repeatsPlan` é gravado no ramo `'auto'`
  (CLI resolve e grava o m efetivo); o bloco `noise` do relatório aparece com
  plano de rigor ou `repeats: 'auto'`.
- **E5 sombra PPI:** em itens com `expected`, a sombra reusa o gabarito de IA da
  fase 1.5 (ignora referência humana) para não pagar duas vezes e não invalidar
  a run por “gabaritos perdidos”.
- **J5/J7:** campanha e ajuste de bandas são harness; com G2/G5 fechados,
  `judge bench fit` não promove política e a tabela fica vazia.
- **J9:** `clef-2` fica fail-closed em área sensível (sem rota ZDR elegível);
  allowlist ZDR foi regenerada por endpoints públicos e `models allowlist
  --check` cobre modalidades.
- **P3:** pool de Pareto não foi ligado (não melhorou descoberta ≥5 p.p.).
- **V3:** os overrides de contraste AA do CSS do relatório entram só quando há
  bloco novo, para manter a fixture antiga byte a byte; o CSS legado fica como
  estava.
- **D6:** o cache de vereditos é um retrato do `VerdictCache` no
  `resumeState` (reidratado), não uma rededução a partir das runs filhas; o
  efeito (não repagar juiz) foi medido.
- **D3:** runs >200 etapas gravam respostas em sidecar NDJSON; o record continua
  legível e a reidratação é transparente.
- **Ambiente macOS:** os testes que comparam caminhos de `tmpdir()` ganharam
  `realpathSync` (o CLI resolve `/var` → `/private/var`); no Linux é no-op.
  `storage-runstore` tem teto local 200 ms e folga de CI por
  `PB_LISTRUNS_TETO_MS` (documentado no teste); nesta máquina o teto local
  passa isolado.
- **SPA/code-splitting:** `NewRun` e o validador de `arena-config@1` viraram
  chunks lazy (o seletor `/new` segue no chunk de entrada, como o contrato
  left#15 exige); `api.ts` carrega openrouter/sessionResume/configFile sob
  demanda. Sem mudança de comportamento, com ganho de ~400 kB no chunk de
  entrada em relação ao estado intermediário.

## Como reproduzir

```bash
npx tsc -p tsconfig.json --noEmit
cd web && npx tsc -b && cd ..
npm run build && npm run web:build
node scripts/tarball-gate.mjs
npx tsx scripts/docs-lint.ts
PB_LISTRUNS_TETO_MS=400 npm test   # suíte completa (folga de CI no perf)
npx vitest run test/storage-runstore.test.ts   # teto local de 200 ms isolado
```

Scripts de medição adicionais: `npm run gate:lab`, `npm run optimizer:bench`,
`npm run naive:baseline`, `npm run real:case -- ...` (para no G3), e
`npx tsx scripts/pareto-scale-bench.ts`, `scripts/sequential-gate-lab.ts`,
`scripts/judge-campaign.ts`.

## Pendências para o dono

1. Acionar **G3** e rodar o primeiro caso real (`scripts/real-case.ts` /
   `prompt-builder train --config ... --budget ... --dry-run`), registrando em
   `recaps/caso-real-<data>.md` — é o único critério que fecha M1.
2. Acionar **G2/G5** para construir o banco humano do juiz e rodar a campanha
   J5/J7; só então decidir **G4** (júri/bandas/defaults).
3. Opcional: **G6** para repetir a V5 no holdout do caso real.
4. Publicar a branch conforme a governança: push da branch e PR com título
   Convencional; check `build` verde; squash merge (nunca rebase).
