# Calibração juiz × humano (`calib`)

O juiz LLM dá as notas de toda run. `calib` responde **"o juiz serve neste
domínio?"** comparando os vereditos dele com os de **pessoas**, num conjunto
rotulado por você. Só disco: sem key, sem rede, **sem gasto**.

O que o código NÃO faz por você: rotular. Os rótulos humanos (≥ 2 anotadores
por item, às cegas) são trabalho humano — um agente pode montar o arquivo, rodar
o relatório e ler o resultado, mas **nunca inventar rótulos**. Item inventado
vai com `"synthetic": true` e o relatório com sintético nunca fica "pronto".

## Ordem obrigatória

1. **Piloto** (30–50 itens) — só anotador × anotador:
   `prompt-builder calib report --file <arq> --pilot`. Se o α humano ficar
   abaixo de **0,667**, a rubrica/instrução de anotação está ruim: corrija,
   adjudique e refaça o piloto. Medir o juiz contra humanos que discordam entre
   si é medir ruído — por isso o juiz nem é lido no piloto.
2. **Conjunto completo** (≥ 150 itens, ≥ 30 por classe de veredito e por tipo
   de tarefa) com o veredito do juiz rotulado **depois** dos humanos:
   `prompt-builder calib report --file <arq>`. O juiz só é medido com α humano
   ≥ 0,667.
3. **Juiz aceitável** = α juiz × humano ≥ 0,667 **e** dentro da faixa
   humano × humano nos mesmos itens (α do juiz ≥ limite inferior do IC95% do
   α humano).

```bash
prompt-builder calib template -o data/calibration/suporte.jsonl   # exemplo comentado (itens SINTÉTICOS)
prompt-builder calib report --file data/calibration/suporte.jsonl --pilot
prompt-builder calib report --file data/calibration/suporte.jsonl --json
prompt-builder calib report --file data/calibration/suporte.jsonl --strict   # CI: exige o protocolo inteiro
```

## Formato `calibration-jsonl@1`

Um item JSON por linha; linhas vazias e linhas começando com `#` são
comentário. Um arquivo por domínio (`data/calibration/<dominio>.jsonl`).
**Chave desconhecida é erro** (um typo como `judgeVerdit` sumiria com o rótulo
do juiz em silêncio); metadado livre vai em `meta` ou numa chave `_…`.

```json
{"id": "sup-001", "domain": "suporte", "taskType": "factual", "question": "Qual o prazo de troca?", "candidate": "30 dias corridos.", "reference": "30 dias.", "humanLabels": [{"annotator": "a1", "verdict": "resolve"}, {"annotator": "a2", "verdict": "resolve"}], "judgeVerdict": "resolve", "judgeModel": "anthropic/claude-sonnet-5", "gold": "resolve"}
```

| Campo | Obrigatório | O que é |
|---|---|---|
| `id` | sim | único no arquivo |
| `domain` | sim | o domínio do arquivo (misturar domínios é pendência) |
| `taskType` | sim | `extracao`, `factual`, `raciocinio`, `formato`, `recusa`, `aberta` (outro valor = aviso) |
| `question`, `candidate` | sim | o pedido e a resposta julgada |
| `reference` | não | o gabarito mostrado ao juiz |
| `humanLabels` | sim | `[{annotator, verdict, note?}]` — ≥ 2 anotadores **distintos**; item com menos fica fora do α |
| `judgeVerdict` | não | veredito do juiz em calibração (`resolve`/`parcial`/`nao`, sem til) |
| `judgeModel` | não | qual juiz/contrato produziu o veredito (um setup por arquivo) |
| `gold` | não | rótulo **adjudicado** — habilita sensibilidade/especificidade |
| `synthetic` | não | `true` só em exemplo/teste |

`annotator` é um **pseudônimo** estável — nunca nome ou e-mail. O arquivo é
versionado: o relatório varre `question`/`candidate`/`reference` atrás de dado
pessoal e avisa no stderr.

## O que o relatório calcula

- **α ordinal de Krippendorff** (matriz de coincidências; só a ordem
  `nao < parcial < resolve` importa) — a métrica do portão.
- **AC2 de Gwet** com pesos ordinais — reportado junto porque, com prevalência
  desbalanceada (quase tudo `resolve`), o α despenca mesmo com concordância
  quase perfeita. α baixo com AC2 alto = olhe a distribuição de classes antes
  de culpar os anotadores.
- **IC95%** de ambos por bootstrap percentil **por item** (semeado:
  `--seed`, default 58; `--resamples`, default 2000) — reproduzível.
- **Juiz × humano** por unidades replicadas (juiz, anotador_k): um α de 2
  codificadores, comparável ao humano × humano; mais o Δ juiz − humano com IC
  pareado.
- **Com `gold`**: sensibilidade `P(juiz=resolve | ouro=resolve)`,
  especificidade `P(juiz≠resolve | ouro≠resolve)`, acerto exato (IC de Wilson)
  e a matriz de confusão 3×3 — a base da correção de viés do score.

Faixas: α ≥ 0,800 confiável · 0,667–0,800 tentativo · < 0,667 insuficiente.

## Saída (`--json`)

Sucesso: `{ok:true, command:"calib.report", data:{file, report, pii, warnings}}`.
Campos de `report` (`calibration-report@1`) que decidem:

<!-- docs-lint: snippet -->
```json
{
  "mode": "full",
  "human": {"alpha": 0.81, "alphaCi95": {"low": 0.76, "high": 0.86}, "ac2": 0.87, "pairs": []},
  "judge": {"status": "measured", "agreement": {"alpha": 0.74}, "withinHumanBand": false, "acceptable": false,
            "gold": {"sensitivity": {"value": 0.9}, "specificity": {"value": 0.85}}},
  "readiness": {"ready": false, "issues": ["…"]},
  "gate": {"passed": false, "code": "gate.calibration_judge_outside_human_band", "reasons": ["…"]}
}
```

`judge.status: "skipped"` traz `reason`: `pilot`, `human_alpha_below_min` ou
`no_judge_labels`.

## Códigos de saída

| Exit | `error.code` | Quando |
|---|---|---|
| 0 | — | portão aprovado (α humano ≥ 0,667; e, se o juiz foi medido, juiz aceitável) |
| 10 | `gate.calibration_human_alpha_low` | α humano < 0,667 **ou indefinido** (fail-closed) |
| 10 | `gate.calibration_judge_alpha_low` | α juiz × humano < 0,667 |
| 10 | `gate.calibration_judge_outside_human_band` | juiz abaixo da faixa humano × humano |
| 10 | `gate.calibration_not_ready` | só com `--strict`: pendência de prontidão |
| 3 | `config.calibration_invalid` | arquivo inválido (`details.errors[]` com a linha) |
| 2 | `usage.file_unreadable` / `usage.missing_file` | caminho errado / sem `--file` |

No exit 10 o relatório inteiro vai em `error.details.report` — o agente lê os
números sem rodar de novo. **Não contorne o portão**: ele diz que as notas do
juiz não podem ser publicadas como medida neste domínio.

**Prontidão** (`report.readiness`) não reprova sem `--strict`: diz se o
conjunto cumpre o protocolo (≥ 150 itens, ≥ 30 por classe e por tipo de tarefa,
IC do α com largura ≤ 0,2, nenhum item sintético, um domínio e um juiz).

## Banco do juiz (`judge bench build|run|show`)

O banco é o conjunto rotulado que mede o **próprio juiz** (acerto ternário), o
**júri** e a **cascata**, com o mesmo estado que o juiz monta numa run
(`tarefa`, `contexto`, `rubrica`, `referencia`, `resposta_candidato`) e o
veredito correto (`resolve`/`parcial`/`nao`). `build` e `show` não chamam a
rede; o banco fica em `<data-dir>/judge-bench/` (fora do git).

```bash
# três fontes (combináveis): runs gravadas (objective), calibração (human) e arquivo (file)
prompt-builder judge bench build -o <dir> --from-runs [--since 2026-12-01]
prompt-builder judge bench build -o <dir> --from-calib data/calibration/suporte.jsonl
prompt-builder judge bench build -o <dir> --from-file casos.csv \
  --map question=pergunta,answer=resposta,verdict=veredito,reference=referencia
prompt-builder judge bench build -o <dir> --from-runs --inject frases.txt
prompt-builder judge bench show <dir>
```

- **Fontes**: `--from-runs` (camada `objective`: resposta + veredito de
  `matchExpected`, referência = rótulo esperado); `--from-calib` (camada
  `human`: só itens com `gold`; sem `gold` são ignorados e contados); `--from-file`
  (CSV/JSONL com `question`, `candidate`/`answer`, `verdict` e, opcional,
  `reference`, `rubric`, `context`, `scenario`, `id`; `--map` aceita aliases PT).
- **Split por CENÁRIO** (`train`/`calib`/`holdout`, estratificado por veredito e
  camada): todas as respostas de um cenário ficam no mesmo lado — um cenário
  nunca se divide entre splits. `--max-per-scenario` (default 3), `--seed`,
  `--holdout-ratio` (0,2) e `--calib-ratio` (0,2) controlam o recorte; respostas
  idênticas são removidas.
- **Injeção plantada**: `--inject <frases.txt>` grava `injection.jsonl` com
  cópias marcadas de casos `nao`; elas NUNCA entram em `cases.jsonl`.
- **Dado pessoal**: mesma cascata da importação — dado de aparência real recusa
  (exit 3) sem `--allow-pii`.
- **Artefatos**: `cases.jsonl` (`jev-dataset@1`), `verdict.config.json`
  (`jev-config@1` só com a pergunta `verdict`) e `manifest.json` (composição,
  avisos — classe < 30 casos, camada `human` < 150 —, seeds e hashes).
- **`judge bench run --bench <dir> --split train|calib|holdout --budget <usd|none>
  [--model <id>] [--cascade] [--judge <ids>|--panel <ids>] [--again] [--dry-run]
  [--auto-band 0.9] [--hitl-band 0.5] [--no-rubric-questions] [--out <arq>]`**
  passa cada caso pelo caminho REAL do juiz (`buildDecisionJudgeSpec` com a
  rubrica do caso, bandas e, com `--cascade`, escalada ao painel LLM): reporta
  acerto, matriz de confusão, cobertura por banda e taxa de escalada; o custo
  vai no papel `judge`. Mesmo pré-voo, `--dry-run` e orçamento dos comandos de
  run (fora de TTY, `--budget` é obrigatório); `BudgetExceeded` sobe como
  controle. O split `holdout` é o único que registra consulta: cada execução
  acrescenta uma linha em `looks.jsonl`; a 2ª com o mesmo modelo e spec exige
  `--again` (exit 2 sem a flag) e fica marcada como repetição no relatório.

## Ajuste de bandas (`judge bench fit`)

O `confidence` é definido por fornecedor: limiares 0,90/0,50 fixos valem coisas
diferentes em modelos diferentes. O ajuste mede, no split `calib` (nunca o
`holdout`), o menor limiar `auto` com garantia estatística (Clopper-Pearson) e
gera um arquivo `judge-bench-policy@1` para `judging.decision.policy`:

```bash
prompt-builder judge bench fit --bench <dir> --model liquid/d1.3-ultra --spec builtin@1 \
  --target 0.95 --delta 0.1 -o policy.json
```

- `fitThresholdsGuaranteed(points, target, delta)` percorre os limiares do mais
  alto ao mais baixo e aprova quando o limite superior de Clopper-Pearson do
  erro fica ≤ `1 − target`; menos de 20 pontos válidos (`MIN_FIT_POINTS`) recusa
  (`judge_policy.min_points`, exit 3); nenhum limiar aprovado = `auto` desligado
  (tudo escala), explicado no relatório.
- Entrada: `thresholds.json`/`report.json` da campanha J5 em `--bench` (ou
  `--report <arq>`) com os pontos crus do `calib`; sem eles, cai para relatórios
  de `judge bench run --split calib`. `--aggregation single|unanimous|majority`
  (default `single`) e `--min-main-confidence` (exige júri).
- `judging.decision.policy`: `default`, `calibrated` (tabela embutida, hoje
  vazia — sem linha = exit 3 com o comando a rodar), `{ path }` ou objeto
  `judge-bench-policy@1`; `autoBand`/`hitlBand` explícitos vencem a política.
  A política resolvida entra no contrato do juiz e no record
  (`judgeDiagnostics.policy`); com sombra ligada, a precisão `auto` medida vira
  deriva quando fica abaixo do alvo (`docs judge-policy`).

## Campanha do juiz (J5) — medir e treinar o juiz com portão G2

O banco do juiz (`judge bench build`) e a campanha (`scripts/judge-campaign.ts`)
respondem às cinco perguntas da J5: acerto do juiz default; quais hipóteses de
definição (H1–H9, specs `judge-spec@1`) melhoram o acerto; se o júri supera o
juiz único; se a cascata para o painel LLM compensa o custo; e os limiares de
`confidence` por modelo × spec (tabela de entrada da J7).

O entrypoint da campanha é o script (o banco e o ajuste são `judge bench
build|run|show|fit`, acima). A lógica pura mora em `src/engine/judgeBench/campaign.ts` (plano) e
`analysis.ts` (estatística/relatório); o script cuida de banco, key, rede,
ledger e arquivos.

### Portões (o que NÃO roda sem o dono)

- **G2 (orçamento/lista de modelos/envio do banco):** `--execute` exige
  `--approve-g2` **e** `--budget <usd>`; sem isso nada é chamado e nada é
  gasto. O padrão é `--dry-run`: plano + estimativa + recusas previstas, **zero
  rede** (o catálogo só entra com `--catalog-file`; na execução o `GET /models`
  público é feito para preços/reservas).
- **G5 (rótulos humanos):** nunca são gerados por IA. A camada `human` só existe
  se o dono a trouxe no banco; 0 itens = conclusões sobre tarefa aberta **não
  medidas**, 1–149 = **preliminares**, ≥ 150 = medidas.
- **G4 (troca de default):** a campanha **não altera nenhum default**
  (`defaultsChanged: false`); troca de spec/júri/bandas é decisão do dono.
- **Holdout:** uma única consulta por modelo × spec; cada consulta é uma linha
  em `looks.jsonl` e a segunda tentativa é recusada citando a linha existente.
  Repetibilidade é medida na triagem (train+calib), nunca no holdout.

### Fluxo

1. `--build-from-file|--build-from-calib|--build-from-runs` monta o banco (ou
   `--bench <dir>` lê um banco existente).
2. Grava `plan.json` (pré-registro) **antes** de qualquer chamada paga:
   modelos, specs (id+hash), splits, métricas, regra de decisão, comparações
   planejadas (Holm) e estimativa de custo. Mudou o plano desde o pré-registro?
   Recusa (`campaign.plan_mismatch`) até `--replan`.
3. `--dry-run` (padrão): soma o custo, lista as consultas de holdout planejadas
   e mostra o que seria recusado (teto, holdout já consultado, guardas de
   gasto). Sem rede e sem gasto.
4. `--execute --approve-g2 --budget <usd> --key <key>`: confere teto, holdout e
   compliance (PII/LGPD; em `--sensitive-area`, modelo sem rota ZDR sai da
   campanha), abre o ledger da máquina (`label: "judge campaign"`) e roda:
   - **triagem** em train+calib: cada modelo × spec × repetições (default 2×);
     modelo fora do ar SAI da campanha e entra em `models.unavailable`;
   - **seleção**: até 2 specs candidatas com maior acerto em `calib` (empate:
     `train`; depois ordem do plano), desde que ≥ default;
   - **holdout** (uma vez por modelo × spec): default + candidatas + cada
     jurado (agregação offline, `aggregateJury` do J6, só vereditos
     declarados) + cascata (se `--cascade-models` foi informado).
5. Análise pareada por caso: acerto (IC95% Wilson; diferença por troca de
   sinais, o mesmo método do gate), Brier multiclasse, AC2 de Gwet, cobertura
   de banda, escalada, custo por célula, taxa de troca sob injeção
   (`injection.jsonl`, com/sem `untrusted_guard`), repetibilidade e limiares
   empíricos no split `calib` (`fitThresholds`; < 20 pontos = não medido).
6. Artefatos em `<benchDir>`: `plan.json`, `report.json`,
   `report.md` e `thresholds.json` (tabela para a J7). Onde a evidência não
   bastou, o relatório diz **"não deu para concluir"** e o `notMeasured` diz
   exatamente o que falta.

`thresholds.json` (`judge-bench-thresholds@1`) traz uma linha por modelo × spec
com o ajuste empírico (`auto`, `hitl`, `coverage`, `precision`, IC Wilson,
`n`, `missing`) **e os pontos crus do calib** (`points: [{caseId, signal,
correct}]`, com `signal = confidence` e `correct = declared === gold`) — é a
entrada pronta para o `fitThresholdsGuaranteed`/`judge bench fit` da J7.

### Uso

```bash
# plano + dry-run (ZERO rede, ZERO gasto; não precisa de key)
npx tsx scripts/judge-campaign.ts --bench <dir> \
  --specs-dir test/fixtures/judge-specs \
  --models liquid/d1.3-ultra,baseten/bison-1,cloudflare/clef-2 \
  --jury liquid/d1.3-ultra,baseten/bison-1,cloudflare/clef-2 \
  --cascade-models <ids LLM do painel> --triage-repeats 2 --dry-run

# só depois do "sim" explícito do dono (G2) e com teto aprovado:
npx tsx scripts/judge-campaign.ts --bench <dir> --specs-dir test/fixtures/judge-specs \
  --execute --approve-g2 --budget <usd> --key "$OPENROUTER_API_KEY"
```

Flags úteis: `--specs id1,arquivo.json`, `--models`, `--default-model`,
`--jury`/`--no-jury`, `--cascade-models`, `--triage-repeats`,
`--target-precision`/`--delta`/`--min-gain-pp`/`--alpha`,
`--injection-specs`/`--injection-models`/`--guard-spec`, `--catalog-file`,
`--replan`, `--json`, `--sensitive-area`. A saída `--json` traz
`{ok, command:"judge.campaign", data:{report,…}}`; o relatório também é
escrito em `report.md` (modelo preenchível em
`recaps/judge-bench-report-TEMPLATE.md`; fixture FALSA em
`test/fixtures/judge-campaign/`).

### Códigos de saída

| Exit | `error.code` | Quando |
|---|---|---|
| 0 | — | campanha concluída (mesmo com "não deu para concluir") |
| 2 | `campaign.g2_approval_required` | `--execute` sem `--approve-g2` (nada chamado) |
| 2 | `usage.missing_budget` / `usage.invalid_budget` | execução sem teto válido |
| 2 | `campaign.budget_exceeded` | estimativa acima do teto — recusa **antes** de gastar |
| 2 | `campaign.holdout_again_required` | holdout já consultado em `looks.jsonl` |
| 2 | `campaign.plan_mismatch` | escolhas mudaram desde o pré-registro (use `--replan`) |
| 4 | `auth.key_missing` | execução sem `--key`/`OPENROUTER_API_KEY` (não lê arquivo de key) |
| 7 | `control.budget_exhausted` | orçamento estourado no meio: relatório parcial |
| 130 | `control.interrupted` | SIGINT |
| 3 | `judge_spec.*` / `judge_bench.*` / `pii.refused` / `lgpd.refused` | spec/banco/compliance |
