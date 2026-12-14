# Orçamento igual contra a seleção ingênua (`scripts/naive-baseline.ts`, V5)

Anexo de método e resultados da V5 (ROADMAP §7 e §8, teste 6 — "vence o
ingênuo"). A pergunta: **com o mesmo número de chamadas**, o `train` (iterações
+ gate + reavaliação limpa + holdout) vale mais que o jeito ingênuo — gerar N
variantes, medir todas na mesma amostra e ficar com a de maior nota? O produto
evita trocar prompt por ruído; o ingênuo não.

> **Ressalva: o banco é SINTÉTICO** (`test/plantedLlm.ts`, o mesmo da V1;
> gateway falso, sem rede/LLM real). O efeito é declarado na marca `cot` e o
> veredito é ground-truth: os números medem o laço de decisão e a seleção, não a
> qualidade de um prompt em produção. O holdout nunca escolhe nada.

## Como a comparação é feita

- **Ingênuo** (`ingenuo`): gera N variantes pelo mesmo reescritor do gateway
  falso, mede **base + N na mesma amostra** e fica com a de maior nota; empate
  fica com a base. A amostra é a de **seleção** do split 0,3 (35 de 50 em n=50;
  10 de 20 em n=20) — o holdout nunca é usado para escolher.
- **Train** (`train-sem-rigor`, `train-padrao`, `train-rigoroso`): o
  `trainToCompletion` REAL do produto, sem `rigor` e com `rigor: 'padrao'` /
  `'rigoroso'`, no mesmo banco (`duels: false`, holdout 0,3 default).
- **Orçamento igual (por par, tolerância de 5%)**: o alvo é a média de chamadas
  (reescritor + competidor) do braço de treino na célula; o ingênuo gera N tal
  que `chamadas = (N + 1) × seleção + N` (base + N variantes + N reescritas)
  fique a **≤ 5%** do alvo (`|a − b| / média`). O script **recusa a comparação**
  (exit 3, sem rodar o ingênuo) se não houver N que caiba — `--naive-variants N`
  força um N e demonstra a recusa. A medição externa não conta no orçamento.
- **Amostra de avaliação (só medição)**: n perguntas × 3 sorteios com semente
  própria, independente da seleção e do treino. Nunca escolhe nada.

## Métricas (por célula × método)

- `ganhoVerdadeiroPp` — ganho **esperado (oráculo)** do prompt escolhido sobre
  a base, em p.p. Sob efeito 0 é **0** por construção; sob +20 p.p., 20 se o
  escolhido carrega a marca útil e 0 se não. `achouVerdadeiro` é a fração de
  sessões com ganho verdadeiro > 0.
- `regressao` — fração de sessões em que o escolhido fica **pior que a base** na
  amostra de avaliação independente (é a regressão empírica que o estudo de 49%
  abaixo do zero-shot mede).
- `semTroca` — fração de sessões em que o prompt escolhido é a própria base
  (ingênuo manteve por ter a maior nota; `train` não promoveu).
- `chamadas` — reescritor + competidor da seleção; no `train`, promoções
  certas/nulas e `validadoHoldout` também entram na fixture.

## Resultados — n = 50, 30 sessões por par (`test/fixtures/naive-baseline-baseline.json`)

| Efeito | Método | N ing. | Chamadas ing. × train | Troca | Regressão | Ganho verdadeiro | Achou |
|---|---|---|---|---|---|---|---|
| 0 | ingênuo | 11 | 431 × 433 (0,5%) | 90,0% | **56,7%** | 0,0 p.p. | 0% |
| 0 | train (sem rigor / padrão / rigoroso) | — | 433 | **0,0%** | **0,0%** | 0,0 p.p. | 0% |
| +10 | ingênuo | 12 | 467 × 455,6 / 461,2 | 93,3% | 26,7% | 4,3 p.p. | 43,3% |
| +10 | train sem rigor | — | 455,6 (2,5%) | 6,7% | 3,3% | 0,3 p.p. | 3,3% |
| +10 | train padrão / rigoroso | — | 461,2 (1,3%) | 10,0% | 3,3% | 0,7 p.p. | 6,7% |
| +20 | ingênuo | 15 / 13 | 575 × 579,1 / 503 × 497,1 | 100,0% | 6,7% | 14,0 p.p. | 70,0% |
| +20 | train sem rigor | — | 579,1 (0,7%) | 50,0% | 3,3% | 9,3 p.p. | 46,7% |
| +20 | train padrão / rigoroso | — | 497,1 (1,2%) | 26,7% | 0,0% | 5,3 p.p. | 26,7% |
| +30 | ingênuo | 17 | 647 × 659,6 / 633,1 | 100,0% | 0,0% | 30,0 p.p. | 100,0% |
| +30 | train sem rigor | — | 659,6 (1,9%) | 76,7% | 0,0% | 23,0 p.p. | 76,7% |
| +30 | train padrão / rigoroso | — | 633,1 (2,2%) | 73,3% | 0,0% | 22,0 p.p. | 73,3% |

Leitura: **sob efeito 0 o ingênuo troca de prompt em 90% das sessões e regride
em 56,7%; o `train` fica em 0% (≤ 5%) e o ganho verdadeiro é nulo para os
dois.** Com efeito plantado, o ingênuo acha mais (mais tiros no máximo ruidoso)
mas regride mais; o `train` acha menos com K = 4 e chega ao mesmo ganho
verdadeiro no +30, sem regressão. A diferença máxima de chamadas entre os
métodos é **3,43%** (limite 5%).

A linha n = 20 (10 de seleção, pouco poder; 30 sessões/par) está na fixture:
efeito 0 → ingênuo troca 83,3% e regride 53,3%, train 0%; +20 → ingênuo acha
30% (ganho 6,0 p.p.) e train 10% (2,0 p.p.); +30 → ingênuo 70% (21,0 p.p.) e
train 26,7% (8,0 p.p.); regressão do train 0% em todas as células.

## Cenários de teste

1. **Efeito 0, 6 variantes, n = 50** (`cenarios.cenario1`, 30 sessões): o
   ingênuo (N = 6, 251 chamadas) troca em **66,7%** das sessões, regride
   **43,3%** na amostra independente e o **ganho verdadeiro é 0,0 p.p.** em
   todas as sessões (`ok: true`).
2. **+20 p.p. em 1 de 6 variantes, n = 50** (`cenarios.cenario2`, banco de 6
   técnicas; os dois métodos com as mesmas 6 técnicas, `train` sem rigor,
   K = 6; cenário comportamental — o orçamento igual é exigido na tabela):
   ingênuo acha **86,7%** (regressão 6,7%); `train` acha **33,3%** (promoção
   certa 33,3%, nula 0,0%, regressão **0,0%**) — `ok: true`.
3. **Orçamentos desiguais** (`--naive-variants 6` ou `naiveVariants` forçado):
   com alvo 433 e 6 variantes, o ingênuo gastaria 251 chamadas (53% de
   diferença); `runPair` lança `NaiveBudgetError` e o CLI sai **3** com
   `RECUSADO` — a comparação não é feita.
4. **Caso real sem aprovação** (`npx tsx scripts/naive-baseline.ts real`): sem
   `--g6` válido o script **para no portão** (exit **10**), zero chamada/gasto;
   `holdoutPinned` é obrigatório no G6 e a medição do caso real é só no holdout
   pinado. **O caso real não foi executado** (portão G6 não aprovado): o modo
   `real` valida G6 + G3 + config/dataset (hashes do G6 quando presentes) e
   devolve o plano de medição; o harness não gasta por conta própria.

O arquivo de aprovação G6 (`--g6`) tem formato `naive-baseline-g6@1`:
`formato`, `aprovadoPor`, `aprovadoEm` (ISO-8601), `orcamentoUsd` (> 0, teto do
par ingênuo × train; opcional `tetoDiarioUsd`), `conjunto` (o mesmo do G3 da
V2: o sha256 do arquivo do conjunto ou o caminho do arquivo), `holdoutPinned:
true` e, opcionalmente, `datasetSha256`/`configSha256`
(conferidos contra os arquivos quando presentes) e `observacao`. G6 inválido,
sem G3 coerente ou sem `--config`/`--dataset` também para no portão (exit 10).

## Reprodução e arquivos

- Rodar: `npx tsx scripts/naive-baseline.ts` (grade completa; grava a fixture) —
  `--sessions`, `--reduced`, `--seed`, `--only 50x20`, `--jobs`, `--no-write`,
  `--naive-variants`, `--help`.
- Fixture: `test/fixtures/naive-baseline-baseline.json` (grade completa + prefixo
  reduzido de 2 sessões + cenários); testes: `test/naive-baseline.test.ts`
  (reexecuta o prefixo reduzido e compara campo a campo com a fixture).
- Seed fixa `20261214` (a mesma da V1): a mesma seed reproduz os mesmos sorteios
  e o mesmo JSON, sem timestamps. A sessão do `train` usa a mesma semente de
  sorteio da V1 (`benchSessionSalt`); o ingênuo compartilha a semente de sorteio
  da sessão e tem UUIDs/salt próprios para não colidir ids.
- O efeito plantado da tabela usa a grade da V1: n ∈ {20, 50} × efeito 0/10/20/30
  p.p. na marca `cot`. A tabela do README é o resumo de n = 50.
