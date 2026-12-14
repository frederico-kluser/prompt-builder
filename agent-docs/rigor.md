# Rigor, ruído medido e cenários em escala (`noise`, `sampling`, `scenarios.sample`)

Este tópico é o anexo de configuração de `sampling`, `scenarios.sample`, `rigor`
e `training` (contrato em `docs config`; perfis de rigor em `docs rigor-profiles`).
Ele documenta o **ruído medido** (F3) e os **tetos de cenários por origem +
amostragem da biblioteca** (D2).

## Cenários em escala: teto por origem (D2)

O número de cenários de uma run tem **teto por origem** (fonte única em
`src/engine/stageCount.ts`):

| Origem | Teto | Sem `sampling.maxScenarios` | Com `sampling.maxScenarios` |
|---|---|---|---|
| **Sintético** (datagen; seed gerada/parcial) | **50** sempre | 50 | 50 (o campo NÃO sobe o teto sintético) |
| **Lista inline ancorada** (`scenarios[]` no arquivo, `customStages`/`scenarioSeed` no `RunConfig`) | `sampling.maxScenarios` (51..5000), absoluto 5000 | **50** (recusa citando o campo) | até o valor do campo |
| **Biblioteca** (`scenarios.from: 'library'`) | seleção inteira (até o absoluto 5000) | roda a seleção inteira (como antes) | seleção limitada pelo campo |

- `sampling.maxScenarios` é um **inteiro 51..5000**; aceito em `arena-config@1` e
  no `RunConfig` cru. O teto absoluto é **5000**; acima de 200 etapas a D3 separa
  as respostas em sidecar.
- O `sampling` dos arquivos antigos pode ser omitido: sem o campo, lista inline
  segue em 50 e a biblioteca segue a seleção inteira. Os demais campos de
  `sampling` (`targetDeltaPp`, `looks`, `spending`, `repeats`, `estimator`) foram
  liberados por E1/E2/E4/E5; o `estimator: 'ppi'` (ouro parcial) tem anexo
  próprio: `prompt-builder docs ppi`.
- Flag equivalente: `--max-scenarios <N>` em `compare`/`vary`/`train`. Com
  `--config`, a flag sobrescreve `sampling.maxScenarios` do arquivo antes do
  parse (não é ignorada em silêncio).

```json snippet
"sampling": { "maxScenarios": 400 }
```

### Acima de 50 cenários, a âncora é obrigatória

Todo cenário acima de 50 precisa de **âncora**: `expected` (rótulo esperado),
`reference` (gabarito textual) ou `agentTask.verify[]` (oráculo executável do
modo agente). Faltou em algum: a run é recusada antes de gastar com
`error.code: config.scenarios_not_anchored` (exit 3), citando os **ids** dos
cenários sem âncora (`config.scenarios_not_anchored`; `{ "ids": [...] }` no
detalhe). Em `scenarios[]` sem `id`, usa-se `#n` (1-based).

As outras recusas estáveis são:

- `config.synthetic_stage_cap` — datagen/seed gerada passando de 50 cenários
  (ex.: `stages: 60` sem lista ancorada). O teto sintético não sobe com
  `sampling.maxScenarios`; para mais de 50, use lista ancorada ou biblioteca;
- `config.scenarios_cap` — lista/amostra/seleção acima de `sampling.maxScenarios`
  (ou acima do absoluto 5000), ou lista inline acima de 50 sem o campo. Sem
  `sampling.maxScenarios`, a mensagem cita explicitamente o campo.

### Coerência de `config.stages`

Com lista pinada (`customStages`, `opts.pinnedStages` da iteração/holdout, ou
`scenarioSeed` que cobre o alvo), `config.stages` passa a ser o **tamanho da
lista** — sem o corte de 50 e sem o aviso "usando 50". O motor usa o mesmo
número em `runs show`, `jobManager.stagesPlanned`, `runs export` e no NDJSON.
O corte 1–50 (com aviso) continua só para o sintético, como defesa em
profundidade para quem chama o motor direto.

`runs export`/`runs reproduce` devolvem um config que **reimporta**: quando a
biblioteca roda mais de 50 itens sem o campo, o record grava o teto efetivo
(`sampling.maxScenarios` = tamanho da seleção) e a vista arena o preserva.

### SPA (até 200 cenários; W1)

A aba aceita **até 200 cenários** (`SPA_STAGE_COUNT_MAX`). Acima disso o
formulário recomenda o terminal com o comando e o motor do navegador recusa
antes de qualquer chamada (`spaStageLimitMessage`). O teto sintético continua
**50** (`config.synthetic_stage_cap`); lista/biblioteca ancorada passa de 50
com `sampling.maxScenarios` e respeita o teto da aba.

## Amostragem da biblioteca (`scenarios.sample`)

Com `scenarios: { from: 'library', profile, ids?, sample? }`, `sample` escolhe
uma amostra **determinística e estratificada** quando a biblioteca (ou o
subconjunto de `ids`) tem mais itens que `size`:

```json snippet
"scenarios": {
  "from": "library",
  "profile": "suporte-faturamento",
  "sample": { "size": 400, "stratifyBy": "dimensionTags", "seed": 7 }
}
```

| Campo | Tipo | O que faz |
|---|---|---|
| `size` | inteiro 1..5000 (**obrigatório** com `sample`) | Nº de itens sorteados. Se `size` ≥ itens disponíveis, usa a biblioteca inteira (ordenada por `id`). |
| `stratifyBy` | `'label'` \| `'dimensionTags'` \| `'tier'` | Estrato: rótulo (`expected`), fatia (`dimensionTags`, senão `tier`) ou `tier` puro. Default: `dimensionTags`. |
| `seed` | inteiro | Seed determinística. Default `1`. Mesma seed ⇒ mesmos ids **e mesma ordem**; outra seed ⇒ outra amostra. |

A alocação usa o método dos maiores restos (Hamilton): a cota de cada estrato é
`floor` ou `ceil` da proporção exata (`size × n_estrato / N`), então a proporção
de cada fatia fica a **±1** da população. A seleção é feita **antes** das
checagens de âncora/curadoria — só os itens que vão rodar precisam de gabarito.
`scenarios.sample` só existe com `from: 'library'`; não combina com lista
inline.

Com `sampling.maxScenarios` presente, `sample.size` não pode excedê-lo
(`config.scenarios_cap`); sem `sample` e com o campo, uma seleção maior que o
teto é recusada com orientação para amostrar. Sem o campo, a seleção inteira
roda até o teto absoluto 5000.

## Ruído medido (`noise`, F3)

O `noise` mede a instabilidade do próprio prompt e o `estimate`/`--dry-run`
usam essa medição no lugar da tabela σd = 0,5.

### O que `noise` mede

`prompt-builder noise -c <arena.json> --scenarios N --budget <usd> [--dry-run]`
roda o **prompt de controle** (o `prompt.text`/`basePrompt` do config; num
compare, o `prompt.text` do arquivo) **duas vezes** nos mesmos N cenários, com
respostas novas e sem cache de vereditos. As duas execuções são dois
contestants idênticos julgados contra o mesmo gabarito/rótulo esperado por
cenário — o mesmo pré-voo, o mesmo orçamento e as mesmas guardas anti-gasto
dos comandos de run.

O resultado é gravado em `<data-dir>/noise/<chave>.json` (`noise-profile@1`):

- **σd** — limite superior de confiança (95%) do desvio-padrão das diferenças
  pareadas entre as duas execuções (a mesma conta do piloto);
- **taxa de troca** — fração de pares cujo veredito mudou, com IC95% de Wilson;
- **n efetivo** — pares com veredito nos dois lados (pares sem um dos lados
  ficam fora; nunca são imputados).

Menos de **5 pares efetivos** é recusado com `error.code:
estimate.pilot_unusable` (exit 3), como o piloto atual — e nenhum perfil é
gravado. Orçamento esgotado no meio também não grava perfil parcial: a run sai
com exit 7 (`control.budget_exhausted`).

`--dry-run` não gasta: mostra o custo estimado, o número de chamadas por papel
e a chave que o perfil teria, além das mesmas recusas da execução real.

### A chave do perfil

A chave é o hash de:

1. modelo sob teste (normalizado; `null`/default para esforço quando omitido);
2. temperatura efetiva do competidor (default 0);
3. esforço efetivo do competidor;
4. contrato do juiz — motor (`decision`/`llm`), modelos de julgamento, texto do
   contrato, modelo de decisão/bandas, passes, referência, cascata, modo
   auditável e esforço/temperatura dos papéis de julgamento;
5. hash do conjunto de cenários — definição dos cenários pinados/seed/library
   ou, quando o datagen vai gerar, o plano de geração (tema, briefing, N,
   idiomas, modelo gerador).

Mudou o modelo, a temperatura, o esforço, o contrato do juiz ou o conjunto de
cenários: **o perfil antigo não é usado** (a chave é outra), e o planejador
volta ao histórico ou à tabela.

### Ordem de precedência do σd

O `estimate` e todo `--dry-run` resolvem σd nesta ordem:

1. **piloto da flag** — `estimate --pilot-run <runId>` ou
   `--pilot-session <id>` (IC95% medido; origem `pilot`);
2. **perfil `noise` gravado** para a mesma chave (origem `measured`, com a data
   do perfil);
3. **histórico de sessões gravadas** com a mesma chave — pares
   (variante − régua) das runs de iteração (origem `history`, com a data da
   sessão mais recente usada);
4. **tabela** σd = 0,5 (origem `fallback`, marcada como não calibrada).

`sigmaSource` aceita os valores antigos (`pilot`, `fallback`) e os novos
(`measured`, `history`); o plano mostra a origem e a data (`sigmaDate` em JSON;
linha `σd=…` no texto). Sem perfil e sem histórico, a saída do `estimate` é a
mesma de antes e o `--dry-run` não ganha linhas novas.

### Exemplo

```bash
prompt-builder noise -c arena.json --scenarios 40 --budget 5 --dry-run
prompt-builder noise -c arena.json --scenarios 40 --budget 5
prompt-builder estimate -c arena.json
```

O `estimate` seguinte mostra `σd` medido, `origem: measured` e `data: AAAA-MM-DD`,
e o Δ detectável passa a ser calculado com esse σd em vez da tabela.

### Notas

- O `noise` exige cenários julgáveis pelo juiz pointwise/ground-truth: cenários
  com `expected` usam o veredito determinístico sem chamar juiz nem gabarito;
  os demais precisam de referência (gerada ou pinada).
- Cenários com `expected` nos dois lados dão a taxa de troca do **prompt** sob
  o modelo; para medir ruído de julgamento, use cenários com referência e o
  juiz do contrato.
- O perfil mede o **prompt de controle**; a chave não inclui o texto do prompt
  (o ruído depende do modelo, do juiz e dos cenários). Guarde a chave e a data
  no relatório ao comparar experimentos.
- `noise` não altera o gate, a re-avaliação nem o holdout: é uma medição de
  ruído para o planejador.

## Paradas pré-registradas no treino (`sampling.looks`, `sampling.spending`)

O `train` avalia os cenários em BLOCOS e decide em paradas definidas ANTES da
run (E2). Sem `sampling.looks` — ou com `'off'` — o treino é o `fixed-n` de
sempre: mesmos blocos, eventos e comportamento.

| Campo | Valores | O que faz |
|---|---|---|
| `sampling.looks` | `'auto'` \| `'off'` \| lista crescente de inteiros ≥ 1 | Em que nº acumulado de cenários de **SELEÇÃO** o gate olha. `'auto'`: 3 paradas (1/4, 1/2, 1) ou 4 no perfil rigoroso (1/8, 1/4, 1/2, 1); `rigor: 'rapido'` usa 1 parada. A 1ª parada nunca fica abaixo de **20** cenários; seleção menor que 20 vira uma parada só. Lista explícita é validada (crescente, inteiros ≥ 1), capada no disponível e sempre termina em `nSelecao`. |
| `sampling.spending` | `'obf'` (default) \| `'pocock'` | Como o α é gasto entre as paradas. |

Flags equivalentes: `--looks auto|off|N,N,…` (ex.: `--looks 50,100,200`) e
`--spending obf|pocock`; com `--config`, elas sobrescrevem `sampling.*` do
arquivo. Uso inválido — `--looks 50,40` (não crescente), valor não inteiro ou
`--spending` desconhecido — é **exit 2**, nada gasto. Os campos são do modo
`training`: num `arena-config@1` compare/variation são ignorados com aviso no
run; as flags fora do treino (`usage.flag_not_applicable`) e um `RunConfig`
cru com o campo (`config.sampling_training_only`, exit 3) são recusados. Em
compare/vary as paradas vêm de `rigor` (`docs uncertainty`), não de
`sampling.looks`. `sampling.spending` sem `sampling.looks` no treino é recusado
com `config.spending_without_looks`.

```json snippet
"sampling": { "looks": "auto", "spending": "obf" }
```

### Em cada parada

- O bloco k revela cenários de SELEÇÃO até a parada k (o holdout nunca entra
  na contagem; na iteração 0 as paradas são mapeadas pelos cenários de treino
  intercalados do `splitHoldout`).
- **Futilidade (não gasta α):** se o limite superior unilateral de 95% do
  ganho de TODO candidato fica abaixo do ganho mínimo, a iteração encerra como
  `no-gain` sem rodar o teste; os cenários restantes ficam `skipped:
  'early-stop'` e não são avaliados nem cobrados.
- **Só futilidade:** se o α_k exigir Monte Carlo acima do teto (B > 100.000,
  α_k ≲ 0,0002), a parada não tenta rejeitar — só checa futilidade e segue.
- **Teste:** o mesmo max-T por troca de sinais de `bestOfK.ts` (via
  `pickWinner`, com as guardas de hoje: ganho mínimo, sensibilidade a pares
  ausentes, contaminação e segurança), com o α nominal da parada e
  `B = max(10.000, ceil(20/α_k))`.
- **α:** `obf` (default) usa a fronteira O'Brien-Fleming calibrada na
  distribuição conjunta entre paradas (incrementos normais aninhados; c ≈ 1,68
  para 3 paradas 1/4, 1/2, 1 e 4 paradas 1/8, 1/4, 1/2, 1): α nominais
  ≈ 0,0004 / 0,009 / 0,048 (3) e ≈ 0 / 0,0004 / 0,009 / 0,047 (4), FWER
  conjunta 5%. A soma de Boole (α_last = 0,04) custava 4,0 pp de poder em
  n=100/+10 pp — trocada pela conjunta (perda 2,0 pp; 2,8 pp com 4).
  `pocock` usa α nominal igual em todas as paradas (≈ 0,017–0,022).
- **Promoção:** passou → reavaliação limpa prefere cenários de seleção AINDA NÃO
  revelados (minibatch `max(5, ceil(0,3·|pool|))` do pool não revelado; sem
  sobra, o de sempre sobre o treino pinado), depois holdout. O ganho
  **exibido** em `iteration.promoted` vem da reavaliação limpa (e do holdout no
  gate final), nunca da parada; `gate.gainPp` fica como auditoria.

### Registro e eventos

- `iteration.look` no NDJSON (um por parada: `look`, `nSelection`, `t`,
  `alpha`, `alphaCumulative`, `mcB`, `futilityOnly`, `tested`, `pAdjusted`,
  `gainPp`, `outcome`, `alphaSpent`, `spentUsd`).
- `bestPromptByIteration[].looks` guarda as paradas da iteração; `pendingLooks`
  guarda as já concluídas enquanto ela não fecha — interrupção entre paradas
  mantém a 1ª parada e não promove nada com dado parcial. Orçamento esgotado
  numa parada: sessão `aborted/budget`, exit 7.

```bash
prompt-builder train --config arena.json --looks auto --spending obf --budget 10
prompt-builder train --config arena.json --looks 50,100,200 --budget 10 --dry-run
```

## Fontes de candidatos do treino (`training.candidates.sources`)

`training.candidates` escolhe DE ONDE vêm os candidatos de cada iteração.
Liberado por P1/P2: `sources`, uma lista não vazia de fontes:

- `techniques` (default quando o campo é omitido): rodízio + reescritor de
  hoje — é o comportamento anterior, byte a byte;
- `demos` (P1): exemplos reais otimizados (reservatório de treino, com
  leave-demos-out);
- `failures` (P2): proponente sobre o conjunto de falhas — candidatos
  cirúrgicos por grupo de falhas (3 casos do grupo) + 1 reescrita ampla por
  iteração (2 casos de cada um dos 3 pares mais confundidos), memória de lições
  com contadores (lição com saldo negativo sai do dossiê) e dossiê só de
  TREINO (holdout nunca entra; `lessonsIncludeReference` e `maxLessonTokens`
  valem). Precisa de 2 iterações ou mais para agir: a iteração 0 ainda não tem
  falhas do campeão.

As vagas (`variantsCapFor`: default 6; E3 até 24) são divididas entre as fontes
(`slotsForSources`); `failures` reserva 1 vaga para o amplo e usa as demais
para os cirúrgicos. O controle `original` (i=0) / `carry` (i>0) vem de
`techniques`/`demos` quando estão na lista; sem `techniques` e com `failures`
como 1ª fonte não-técnica (ex.: `["failures"]`), é a `failures` que o emite —
ids `original`/`carry` nunca duplicam. `allocation`/`techniqueStats` (P4)
foram liberados na P4 e têm anexo próprio: `docs allocation` (alocação
adaptativa por Thompson, exploração mínima e arquivo `technique-stats@1`).

```json snippet
"training": { "candidates": { "sources": ["techniques", "failures"] } }
```

Sem o campo (default `["techniques"]`), a sessão é a de antes. `sources` é
validado em `arena-config@1` e no `RunConfig` cru (CLI `train --config`,
`--dry-run`, MCP/API); a SPA não repassa o campo (json-only `ignorado`).

## Corrida de candidatos (`training.candidates.perIteration`, E3)

`perIteration` (1..24; default 6; flag `--candidates <N>`) define as
variantes por iteração. Acima de 6 liga a corrida: nas paradas
da E2 sai quem tem o limite superior de 95% do ganho abaixo do ganho mínimo
ou do limite inferior do líder (eliminar não gasta α); o teste é max-T
enquanto ninguém saiu e Bonferroni com o K ORIGINAL a partir da 1ª eliminação
(inclusive na parada que elimina — a eliminação é aplicada antes do teste;
Boole, Σα = 0,05). K ≤ 6 = comportamento da E2. Sem `looks` a corrida usa
`'auto'`; `looks: 'off'` a desliga e `perIteration > 6` é recusado (exit 3).
Ganho do vencedor: reavaliação/holdout, nunca a corrida.
Portão de evidência aprovado (ver `trainingPolicy.ts`).

## Holdout pinado e livro-razão (`training.holdout`, D4)

O holdout pinado (por id), o split por data (`observedAt`), o livro-razão
append-only e o `p` exigido do `strict` vivem no anexo próprio:
`prompt-builder docs holdout` (`agent-docs/holdout.md`).

## Repetições por cenário em treino e vary (`sampling.repeats`, E4)

Em `train` e `vary` de chat, `sampling.repeats` (inteiro 1..5; `auto`; flag
`--repeats <1..5|auto>`) faz cada cenário responder m vezes:

- cada resposta é amostra NOVA (na run com m > 1 o cache exato de vereditos é
  desligado) e recebe o próprio veredito;
- os vereditos válidos vão para `referenceJudge.verdictsByRep[contestantId]`
  (a mesma forma do modo agente); `repIncomplete` conta reps sem veredito
  (erro de infra/juiz) e `meanScoreByContestant` guarda a NOTA DO CENÁRIO —
  média das reps válidas (escala 0–1; ex.: resolve+nao+resolve = 0,667);
- a agregação acontece no orquestrador: treinador, reavaliação e holdout leem
  UMA nota por cenário (n pares = n cenários, nunca n×m); `verdictByContestant`
  segue como resumo categórico (mediana inferior/maioria) para UI/compat;
- o record guarda as m respostas (`responses[].rep` 0..m−1) e `verdictsByRep`;
  `runs show` reporta ICC, design effect e n efetivo como no `compare`;
- finais/duelos rodam um round por repetição e agregam por par (maioria); em
  cenário com `expected` o oráculo usa a média do cenário.

`'auto'` escolhe m pelo ruído da F3 e pelo custo/teto, com a conta visível no
`--dry-run`/`estimate` (`assumptions.repeatsPlan`): variância DENTRO do
cenário = σd² do perfil `noise`/histórico (troca 6,4% do §1 ⇒ σd ≈ 0,25;
repetir divide essa parcela por m); variância ENTRE cenários = share
conservador de 0,25× a de dentro (≈80% da dispersão pareada é reamostragem);
alvo de redução de 35% no desvio da diferença pareada (ruído padrão ⇒ m=4).
Ruído dentro do cenário desprezível (≤1e-4 de variância ou <5% do total) ⇒
m=1, explicado. O custo extra (`perRepeatUsd × (m−1)`) precisa caber em
`maxExtraUsd` ou no que sobra de `budgetUsd`; se não couber, m desce e o plano
avisa. Sem perfil/histórico, vale o ruído padrão do §1.

Recusas (exit 3 no parser): `sampling.repeats` no `compare` cita o `repeats`
(1..3) que já existe lá (`config.sampling_repeats_compare`); com `agent` e
valor ≠ 1 cita `agent.repetitions` (`config.sampling_repeats_agent`). A flag
`--repeats` no compare é exit 2. Os dois mecanismos (compare `repeats` e
`agent.repetitions`) não mudam.

Estimativa: m multiplica competidor e juiz/duelo dos cenários SEM rótulo (e a
reavaliação/holdout do treino); gabarito e datagen ficam 1× por cenário.
Orçamento estourado no meio das repetições corta a ETAPA inteira
(`incomplete`), nunca usa média parcial. m = 1 não muda record nem saída; sem
`sampling.repeats`, `train`/`vary` são os de antes.

```json snippet
"sampling": { "repeats": "auto" }
```

## Ouro parcial (`sampling.estimator: 'ppi'`, E5)

O estimador PPI++ (nota clássica + corrigida, λ, bootstrap pareado por cenário,
ouro aleatório × convenience, `library gold sample`/`show`/`mark`, ouro =
`expected` e o bloco `ppi` do record/`--json`) tem anexo próprio:
`prompt-builder docs ppi` (`agent-docs/ppi.md`).


## Pool de Pareto em escala (P3)

Pool 1/3/5 × cobertura em n=200/400: Δdescoberta 0,0 p.p. em todos os arranjos;
n=400 +2 efeitos 68,8% (5.825,5 chamadas/sessão), +1 efeito 68,8%; H0 2,5%
(n=200) e 0,0% (n=400), ≤5% nas 12 células. Decisão: NÃO ligar; default 1.
`test/fixtures/pareto-pool-baseline.json`; `test/pareto-scale*.test.ts`.
