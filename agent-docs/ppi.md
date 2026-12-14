# Ouro parcial: estimador PPI++ (`sampling.estimator`, E5)

O caso comum do dado real: muitas entradas, poucas com resposta. O juiz dá um
veredito em **todos** os cenários; nos poucos com ouro (`expected`) o veredito
verdadeiro é conhecido. O estimador **PPI++** combina os dois e devolve uma
nota corrigida com intervalo — **sem alterar o placar, o ranking nem o gate**.
O bloco `ppi` é dado à parte, no record e no `--json`.

## Configuração

```json snippet
"sampling": { "estimator": "ppi" }
```

| Campo | Valores | O que faz |
|---|---|---|
| `sampling.estimator` | `'classic'` (default) \| `'ppi'` | `classic` = comportamento de sempre. `ppi` liga o estimador **só em `compare` e `vary`**. |

No treino (`train`), `ppi` é **recusado** com `config.estimator_training_only`
(exit 3): o gate de promoção usa só itens com ouro (a nota clássica).

Com `estimator: 'ppi'`, **e só com ele**, caem as duas regras que barram
entrada sem ouro:

1. item de biblioteca sem `reference` nem `expected` deixa de ser recusado
   (`resolveArenaLibrary`) — é julgado contra **gabarito de IA** como um
   cenário gerado;
2. acima de 50 cenários, a âncora obrigatória (D2) cai para os itens sem ouro.

Os demais tetos continuam: sintético 50, `sampling.maxScenarios` (51..5000),
absoluto 5000, curadoria (`--require-approved`, holdout aprovado) e `labelSet`
de rótulo curto.

## O que é ouro (e o que não é)

- **Ouro** = cenário com `expected` (o único `Y` determinístico, via
  `matchExpected`, e o único que a sombra J8 audita).
- O veredito do juiz nos itens **com ouro** (`f`) vem da sombra `pipeline` (J8)
  taxa 1 — o **mesmo procedimento** dos itens sem ouro: **gabarito de IA +
  juiz**. A referência humana da etapa é ignorada na sombra; se a fase 1.5 já
  gerou um gabarito de IA para a etapa, ele é **reusado** (não paga duas vezes).
- Itens **sem ouro** (sem `expected` nem `reference`) são julgados contra
  gabarito de IA (`referenceJudging` é ligado se o modo não o trazia) e entram
  em `N` com o veredito real do juiz.
- Item com **só `reference` humana** (sem `expected`) fica **fora** do PPI: o
  veredito dele é contra a referência humana — procedimento diferente. O item
  continua rodando e sendo julgado como hoje.

Amostra aleatória é condição dura (`arXiv 2403.07008`): a origem do ouro mora
no perfil da biblioteca, em `goldSampling`.

### Origem do ouro no perfil

| Comando | O que faz |
|---|---|
| `library gold sample --profile <id> -n N --seed S` | Sorteia N ids sem reposição (determinístico pela seed) e grava `goldSampling: "random"` + `goldSample { n, seed, ids, drawnAt }` em `library/<id>/profile.json`. **Não rotula nada**: o rótulo (`expected`) é humano. |
| `library gold show --profile <id>` | Mostra a origem (`random` × `convenience`), o sorteio e os itens com `expected`. |
| `library gold mark --profile <id> --sampling convenience` | Marca o ouro como escolhido à mão (limpa o sorteio). O estimador fica **desligado** com aviso explícito. |

Com `goldSampling: 'random'`, o estimador exige que, na seleção da run, os
itens com `expected` sejam **exatamente** os sorteados presentes ali (nada de
ouro fora do sorteio nem sorteado sem `expected`); qualquer outro caso desliga
o estimador com o motivo no bloco e no stderr.

## Estimador e intervalo

Para uma nota (0..1), com `Y` no ouro (`n` de `N` cenários) e `f` do juiz em
todos:

- clássica = média de `Y` nos `n` itens com ouro;
- `λ = Cov(Y, f) / ((1 + n/N)·Var(f))` (calculado no ouro; `λ = 0` é a clássica);
- corrigida = clássica + `λ·(média f em todos − média f nos rotulados)`;
- IC95% por **bootstrap percentil pareado por cenário** (os mesmos cenários
  reamostrados para clássica, corrigida e só-juiz; `λ` é recalculado em cada
  reamostra). Ganho de amostra efetiva = `n_efetivo/n − 1`
  (`n_efetivo = n × Var(clássica)/Var(corrigida)`).
- diferença pareada A−B: o mesmo estimador sobre `dY = Y_A − Y_B` (ouro) e
  `dF = f_A − f_B` (todos os cenários), com bootstrap pareado por cenário.

## Bloco `ppi` (record e `--json`)

Presente só quando `sampling.estimator: 'ppi'`. **Não** entra em
`judgeScoreByContestant`, standings, finais, médias nem gate.

| Campo | Significado |
|---|---|
| `status` | `ok` = corrigida calculável; `classic_only` = só a clássica; `disabled` = ouro não aleatório/ausente (estimador desligado). |
| `reason` | Motivo PT-BR quando `status` ≠ `ok`. |
| `goldSampling` / `goldProfile` | Origem do ouro (`random` \| `convenience` \| `none`) e perfil. |
| `judgeAccuracy` | Acerto do juiz medido na sombra (`0..1`; `null` sem sombra). Pisos: `minJudgeAccuracy` 0,85, `minLabeled` 30. |
| `n` / `N` | Cenários com ouro e cenários totais do PPI++ (ouro + sem ouro). |
| `confidence` | Nível do IC (0,95). |
| `contestants[]` | `{ id, classic (0..100), classicInterval {low, high, level}, corrected?, correctedInterval?, lambda?, sampleGain? (fração; 0,25 = +25%), effectiveN?, judgeOnly? {estimate, interval}, n, N, reason? }`. |
| `pairs[]` | Só em `ok`: `{ a, b, classic, classicInterval, corrected?, correctedInterval?, lambda?, sampleGain?, effectiveN?, n, N }` — diferença A−B em pontos (a = âncora/controle). |

Regras do status:

- `disabled`: ouro `convenience`/sem sorteio/fora do sorteio/sorteio
  incompleto, ou nenhum item com ouro. A run **não paga sombra**; o bloco
  ainda traz a clássica (se houver ouro) e o motivo; o stderr avisa.
- `classic_only`: ouro aleatório válido, mas sombra ausente/fora de `pipeline`/
  truncada/taxa < 1, acerto do juiz < 0,85, `n` < 30 ou sem pares `(Y,f)`
  suficientes. Reporta **só a clássica**, com o motivo.
- `ok`: clássica + corrigida + λ + n/N + ganho de amostra efetiva + acerto;
  `judgeOnly` mostra a nota só-juiz (referência do viés).

Exemplo de bloco `ok` (2 competidores):

```json snippet
"ppi": {
  "estimator": "ppi", "status": "ok", "goldSampling": "random",
  "judgeAccuracy": 0.9, "minJudgeAccuracy": 0.85, "minLabeled": 30, "confidence": 0.95,
  "n": 40, "N": 50,
  "contestants": [{ "id": "modelo-a", "classic": 52.5, "classicInterval": { "low": 39.0, "high": 66.0, "level": 0.95 },
    "corrected": 55.1, "lambda": 0.73, "sampleGain": 0.42, "effectiveN": 56.8, "n": 40, "N": 50 }]
}
```

## Custo e `--dry-run`

Com `ppi`, o `--dry-run` mostra a linha `Sombra:` (J8) — sombra `pipeline` taxa
1 nos cenários com ouro — e `Ouro parcial:` com o estado do ouro. A estimativa
cobra: juiz nos cenários **sem ouro** (julgados contra gabarito de IA),
sombra nos cenários **com ouro** (células + gabarito de IA) e os gabaritos do
modo. Em execução real, o gabarito de IA da fase 1.5 é reusado pela sombra
quando já existe; referência humana nos itens com ouro não é usada na sombra.

## Limites declarados

- O acerto do juiz na sombra mede o teto no tipo de item (rótulo fechado +
  gabarito), não o acerto em tarefa aberta.
- O ganho de amostra efetiva é modesto com juiz LLM (ordem de 20–35% quando o
  acerto é bom); abaixo de 0,85 de acerto o estimador não compensa.
- O PPI++ é dado de relatório: **não** promove variante em `train` e **não**
  substitui a nota clássica no placar/ranking.
