# Avaliação Turing por resposta

Use `--turing contrato.json` em `vary` ou `train` quando quiser avaliar
cada resposta com as perguntas e os limites do seu contrato. O juiz recebe
todas as perguntas em uma única chamada por resposta avaliável. Uma falha
fica registrada sem enviar o diálogo a um painel de chat.

## Escolha do provedor

- **OpenRouter** é o padrão. Use uma arena `arena-config@1` com os modelos
  habituais. Escolha o juiz em `judging.decision.model` ou use o padrão
  `liquid/d1.3-ultra`. A arena ainda exige `models.judges` e
  `models.reference`. O modo Turing dispensa a escalada e a geração de
  gabaritos. O limite de perguntas depende do modelo de decisão.
- **Azure** precisa de `--azure`. Use a arena de `prompt-builder docs azure`
  sem `models` e sem `effort`. O perfil do CLI permite até 22 perguntas por
  chamada do Microsoft Decision 1.1. A forma antiga
  `--azure --azure-turing contrato.json` continua válida. Informe o contrato
  uma vez.

Faça o pré-voo com a arena do provedor escolhido. Para executar, remova
`--dry-run` e mantenha as demais opções.

```bash
node dist/cli/index.js vary -c arena.json --turing contrato.json --budget 4 --dry-run --json
node dist/cli/index.js vary -c arena-azure.json --azure --turing contrato.json --budget 4 --dry-run --json
```

## Contrato e cenários

Defina ao menos uma regra por pergunta em `contrato.json`.

```json snippet
{
  "format": "decision-turing@1",
  "id": "atendimento@1",
  "questions": {
    "invencao": { "type": "noul", "instructions": "O rascunho afirma algum dado sem apoio no contexto?" },
    "tom": { "type": "score", "instructions": "O texto soa natural neste diálogo?", "criteria": ["mecânico", "rígido", "natural", "fluente"] }
  },
  "checks": [
    { "question": "invencao", "op": "lt", "value": 0.4, "field": "noul", "code": "FATO", "severity": "veto" },
    { "question": "tom", "op": "gte", "value": 2, "field": "score", "code": "TOM", "severity": "editorial" },
    { "question": "tom", "op": "gte", "value": 0.5, "field": "confidence", "code": "INCERTO", "severity": "veto" }
  ]
}
```

Use uma lista fixa de cenários sintéticos em `scenarios`. Omita `expected`,
duelos, júri, sombra, políticas de bandas e definições de juiz adicionais.
Se indicar `stages`, use o tamanho da lista. Em cada cenário, grave em `question` a **string JSON** de um objeto
com os oito campos abaixo. Inclua também um `productContext` de texto
no cenário, por exemplo o valor de `contexto`. Use diálogos sintéticos
distintos.

```json snippet
{
  "convitePermitido": false,
  "objetivo": "Informar o prazo",
  "estilo": "Breve e cordial",
  "fatosMeus": [],
  "contexto": "O pedido fica pronto em uma hora.",
  "limites": ["Não inventar horários"],
  "historico": ["Quanto tempo demora?"],
  "ato": "responder"
}
```

O CLI monta `state` como uma string JSON com esses campos na ordem
mostrada e `rascunho` com o texto produzido pelo competidor. O juiz
não recebe `anterior`, `correcoes`, identificadores de cenário nem
nomes das variantes. O perfil ignora `reference` e `rubric` do
cenário mesmo no feedback do treino. Não inclua o gabarito nos oito
campos nem nas instruções das perguntas.

## Leitura do resultado

O pré-voo mostra em `data.estimate.assumptions.turing` o número de
perguntas, o tamanho estimado do contrato enviado e a reserva por
chamada. Para retomar uma execução interrompida com `runs resume` ou
`sessions resume`, repita `--turing contrato.json` e, se usou Azure,
`--azure`. O contrato deve ser igual ao gravado. Se mudar algum critério,
inicie outra execução com uma nova chave de idempotência.

`lt` exige valor estritamente menor e `gte` aceita igualdade. Todas
as regras devem passar para `resolve`. Uma falha de veto resulta em
`nao`. Apenas falhas editoriais resultam em `parcial`. Uma resposta vazia
recebe `nao` sem consultar o juiz. Se uma resposta fica truncada, o
motor marca a etapa como incompleta, sem julgamento ou pontuação
para os candidatos dessa etapa. Uma avaliação inválida fica sem
veredito. Toda nota `score` exige confiança e probabilidades para
os quatro níveis, com tolerância de 0,035 na soma
e de 0,10 na média ponderada. Consulte
`stage.referenceJudge.decisionByContestant[id].turing` para ver as
respostas por pergunta, os vetos e os códigos editoriais.
