# Rigor, ruído medido e cenários em escala (`noise`, `sampling`, `scenarios.sample`)

Este tópico é o anexo de configuração de `sampling`, `scenarios.sample`, `rigor`
e `training` (o contrato `arena-config@1` mora em `docs config`). Ele documenta
o **ruído medido** (F3) e os **tetos de cenários por origem + amostragem da
biblioteca** (D2).

## Cenários em escala: teto por origem (D2)

O número de cenários de uma run tem **teto por origem** (fonte única em
`src/engine/stageCount.ts`):

| Origem | Teto | Sem `sampling.maxScenarios` | Com `sampling.maxScenarios` |
|---|---|---|---|
| **Sintético** (datagen; seed gerada/parcial) | **50** sempre | 50 | 50 (o campo NÃO sobe o teto sintético) |
| **Lista inline ancorada** (`scenarios[]` no arquivo, `customStages`/`scenarioSeed` no `RunConfig`) | `sampling.maxScenarios` (51..5000), absoluto 5000 | **50** (recusa citando o campo) | até o valor do campo |
| **Biblioteca** (`scenarios.from: 'library'`) | seleção inteira (até o absoluto 5000) | roda a seleção inteira (como antes) | seleção limitada pelo campo |

- `sampling.maxScenarios` é um **inteiro 51..5000**; aceito em `arena-config@1` e
  no `RunConfig` cru. O teto absoluto é **5000** (o restante da escala fica para
  a D3, que separa as respostas em sidecar).
- O `sampling` dos arquivos antigos pode ser omitido: sem o campo, lista inline
  segue em 50 e a biblioteca segue a seleção inteira. Os demais campos de
  `sampling` (`targetDeltaPp`, `looks`, `spending`, `repeats`, `estimator`) seguem
  reservados para as tasks E1/E2/E4/E5.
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

### SPA (até a W1)

A SPA client-side ainda fica em **50 cenários**: `parseArenaConfig` do espelho
`web/src/engine/configFile.ts` recusa com mensagem clara (`spa.stage_cap`) um
config que pede mais de 50 (lista inline, `stages`, `scenarios.sample.size` ou
`sampling.maxScenarios`), orientando rodar pelo CLI. O motor do navegador
também recusa antes de qualquer chamada, em vez de travar a aba.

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
