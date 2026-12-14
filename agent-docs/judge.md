# O juiz de decisão versionado (`judge-spec@1`)

O juiz default dos modos `compare`, `vary` e `train` é um **modelo de decisão**
que responde perguntas tipadas (ver `docs decisions` para o motor de decisões).
Até a J3, a definição do juiz (escala de veredito, campos do estado, pergunta,
opções, ordem, checklist e pergunta de duelo) morava em código. Agora ela é um
**artefato de dados versionado**: `judge-spec@1`.

Com a definição em dados, hipóteses e treino mudam o juiz sem editar o motor, e
cada run registra qual definição usou. A definição de hoje é a embutida
`builtin@1` — **imutável**; mudança futura vira `builtin@2` (ou uma spec própria).

## Na config (`judging.decision.spec`)

O campo `judging.decision.spec` (no `RunConfig` cru: `decisionJudge.spec`) aceita
três formas:

| Forma | Exemplo | Quem resolve |
|---|---|---|
| nome embutido | `"builtin@1"` (default quando o campo falta) | motor (código) |
| arquivo | `{ "path": "minha-spec.json" }` | **CLI** (`--config`/`config validate`), relativo ao arquivo de config |
| objeto inline | `{ "format": "judge-spec@1", "id": "…", "contractText": "…", … }` | SPA e API (e CLI) |

Regras:

- O campo `spec` **não** carrega bandas nem modelo: `model`, `autoBand` e
  `hitlBand` continuam em `judging.decision` (a política de bandas calibradas é
  da J7). `decisionModelId`/`autoBand`/`hitlBand`/`rubricQuestions` seguem
  valendo exatamente como antes.
- `{ "path": "…" }` é lido pelo CLI e substituído pelo objeto validado antes do
  parse. A SPA e a API HTTP **não leem arquivo**: aceitam o objeto inline (a
  SPA avisa e descarta `{ path }` no import).
- O `RunConfig`/API recusa `{ "path": … }` com mensagem clara; use o objeto
  inline na API/aba, ou `--config`/`--judge-spec` no CLI.
- Flag equivalente nas runs: `--judge-spec <id|arquivo>` (aceita `builtin@1` ou
  um arquivo `judge-spec@1`; o caminho é relativo ao diretório atual).
- `judging.decision.spec` é só-JSON na tela (sem controle próprio); o objeto
  inline viaja na run da aba e o `config export`/`runs reproduce` o preserva.

### Precedência do checklist

`rubricQuestions: false` na config do juiz **vence** a spec: mesmo que
`criteria.enabled` seja `true`, a requisição sai sem as perguntas `criterio_N`.
O contrário também vale: com `criteria.enabled: false` a spec desliga o
checklist mesmo com `rubricQuestions` ausente (default `true`). O texto do
contrato (`decisionJudgeContractText`) registra o efetivo
(`rubrica decomposta: sim/não`).

## O formato `judge-spec@1`

O objeto é validado por zod com mensagens em PT-BR e caminho do campo
(`verdict.questions[0].keyMap`, …). As perguntas e a projeção do estado
reaproveitam o formato do `jev-config@1` (`type`, `instructions`, `criteria`,
`keyMap`, `guard`, `fields[].{from,as,maxChars,untrusted}`) — não existe um
segundo formato de pergunta.

| Campo | Obrigatório | O que é |
|---|---|---|
| `format` | sim | literal `"judge-spec@1"` |
| `id` | sim | id estável (`builtin@1`, `minha-spec@1`, …); letras, dígitos, `_`, `.`, `@`, `-` |
| `contractText` | sim | texto da escala de veredito; entra no hash do contrato |
| `stateView` | sim | projeção do estado do veredito (`{ fields: [{ from, as, maxChars?, untrusted? }] }`) |
| `verdict.form` | sim | forma de derivação; hoje só `choice-keymap` (as formas `binary-pair` e `score-levels` entram na J4) |
| `verdict.questions[]` | sim | perguntas (cada uma `JevQuestionSpec` com `id`); em `choice-keymap`, exatamente 1 `choice` |
| `criteria.enabled` | sim | liga/desliga o checklist da rubrica (ver precedência acima) |
| `criteria.max` | sim | máximo de critérios decompostos (0–24; `builtin@1` usa 6) |
| `criteria.qidPrefix` | sim | prefixo do id gerado (`criterio_` → `criterio_1`, `criterio_2`, …) |
| `criteria.instructions` | sim | texto-modelo da pergunta de checklist; placeholders `{{i}}` e `{{item}}` (`{{item}}` é obrigatório quando `enabled`) |
| `criteria.labels` | sim | `{ true, false }`: rubrica das respostas da pergunta `noul` |
| `duel.question` | sim | pergunta `choice` da ordem de duelo; `keyMap` leva cada opção a `A`, `B` ou `tie` |
| `duel.stateView` | sim | projeção do estado do duelo (`resposta_a`/`resposta_b`) |

Placeholders dos textos: `{{contract}}` (substituído pelo `contractText`),
`{{i}}` (número do critério, 1-based) e `{{item}}` (texto do item de checklist).
A substituição é literal: `$` no conteúdo não é interpretado.

### Veredito: `choice-keymap`

Um `choice` cujo `keyMap` leva a chave lida pelo modelo ao veredito **interno**
(`resolve`, `parcial` ou `nao`). O modelo lê o NOME da opção — por isso a chave
pode ser conceitual (`atende_plenamente`, `atende_em_parte`, `nao_atende`) e o
motor continua trabalhando com o veredito interno. Regras:

- toda opção de `criteria` precisa de entrada em `keyMap`;
- `keyMap` não pode citar opção inexistente;
- **cada veredito interno precisa de exatamente uma opção**
  (`resolve`, `parcial` e `nao`, um cada);
- o `keyMap` não vai ao fio: o modelo vê apenas as opções/descrições enviadas;
- o PREVISTO continua sendo a opção **declarada** — nunca o argmax das
  probabilidades. As probabilidades são remapeadas para o veredito interno no
  motivo/diagnóstico; `confidence` (ou pTop, sem ele) decide a banda.

Exemplo de spec própria (arquivo `minha-spec.json`), com chaves renomeadas:

```json snippet
{
  "format": "judge-spec@1",
  "id": "minha-spec@1",
  "contractText": "Escala: resolve = atende plenamente; parcial = atende em parte; nao = não atende.",
  "stateView": {
    "fields": [
      { "from": "tarefa", "as": "tarefa" },
      { "from": "contexto", "as": "contexto" },
      { "from": "rubrica", "as": "rubrica" },
      { "from": "referencia", "as": "referencia" },
      { "from": "resposta_candidato", "as": "resposta_candidato", "untrusted": true }
    ]
  },
  "verdict": {
    "form": "choice-keymap",
    "questions": [
      {
        "id": "verdict",
        "type": "choice",
        "instructions": "{{contract}} Decida o veredito da RESPOSTA CANDIDATA.",
        "criteria": {
          "atende_plenamente": { "what": "Alcança plenamente o resultado." },
          "atende_em_parte": { "what": "Acerta o essencial, falta parte." },
          "nao_atende": { "what": "Erra o ponto central ou não responde." }
        },
        "keyMap": {
          "atende_plenamente": "resolve",
          "atende_em_parte": "parcial",
          "nao_atende": "nao"
        }
      }
    ]
  },
  "criteria": {
    "enabled": true,
    "max": 6,
    "qidPrefix": "criterio_",
    "instructions": "Critério {{i}} da rubrica: \"{{item}}\". A resposta satisfaz este critério?",
    "labels": { "true": "Satisfaz.", "false": "Não satisfaz." }
  },
  "duel": {
    "question": {
      "id": "vencedor",
      "type": "choice",
      "instructions": "Qual resposta é MELHOR para a tarefa?",
      "criteria": { "a_melhor": "A é melhor.", "b_melhor": "B é melhor.", "empate": "Empate." },
      "keyMap": { "a_melhor": "A", "b_melhor": "B", "empate": "tie" }
    },
    "stateView": {
      "fields": [
        { "from": "tarefa", "as": "tarefa" },
        { "from": "contexto", "as": "contexto" },
        { "from": "rubrica", "as": "rubrica" },
        { "from": "referencia", "as": "referencia" },
        { "from": "resposta_a", "as": "resposta_a", "untrusted": true },
        { "from": "resposta_b", "as": "resposta_b", "untrusted": true }
      ]
    }
  }
}
```

### Duelo e listwise

As ordens de duelo (finais) também saem da spec: `duel.question` é a pergunta
`choice` e `duel.stateView` projeta o estado com `resposta_a`/`resposta_b`. O
`keyMap` leva a opção declarada a `A`, `B` ou `tie`; banda `auto` decide sozinha
e `hitl`/`abstain`/falha escalam para o juiz LLM do duelo (como antes). O
listwise (etapas sem gabarito) usa a mesma spec de veredito do pointwise.

### `builtin@1` e o contrato

- Com a definição embutida (`spec` ausente ou `"builtin@1"`), o corpo da
  requisição, o `decisionJudgeContractText` e o **hash do contrato** são
  **idênticos aos de `main`** (trava da J1). A escala é a mesma, o modelo default
  é o mesmo e as bandas são as mesmas.
- Com qualquer outra definição (arquivo, objeto inline ou qualquer spec que não
  a embutida), o texto do contrato passa a incluir o `id` e o `hash` da spec:
  `Definição do juiz: <id> (hash <sha256:…>).`
- `hashJudgeSpec` é `sha256:` do JSON canônico da definição (com `id`,
  `contractText`, `stateView`, veredito, checklist e duelo). A **ordem das
  opções** de um `choice` entra no hash como lista — reordenar opções muda a
  definição (H3).
- O `id` `builtin@1` é imutável: `judge spec validate` recusa uma spec com esse
  id e conteúdo diferente do embutido. Para derivar, exporte a `builtin@1` e
  troque o `id` (ex.: `builtin@2`, `minha-spec@1`).
- Exportar a `builtin@1` para arquivo e reimportá-la dá o **mesmo corpo**, mas o
  hash do contrato passa a diferir só por vir de arquivo (é outra origem: a spec
  não-embutida pina id + hash no contrato). Era o cenário 5 da J3.

## Record e reprodução

- Quando `judging.decision.spec` **é configurada**, o record grava
  `judgeDiagnostics.spec = { id, hash, embedded }` (`embedded: true` só para
  `builtin@1`/ausente). Sem o campo, o record é o de `main` — nenhum campo novo.
- O **corpo** da spec só vai no record quando ela **não é embutida**: nesse caso
  o objeto resolvido fica em `config.decisionJudge.spec` (é o que
  `runs reproduce` reconstrói, junto com a vista `arena-config@1`).
- `runs reproduce <id>` devolve o config com a spec resolvida (objeto) e o
  comando para re-rodar; `runs reproduce --replay` re-pontua com a mesma
  definição sem gastar.
- Trocar a spec (ou seu conteúdo) muda o hash do contrato e aparece em
  `judgeDiagnostics.contract` / `judge.contract.changed`; o pin de baseline e o
  perfil de ruído (`noise`) usam o mesmo texto de contrato.

## Comandos (`judge spec`)

```bash
prompt-builder judge spec show --id builtin@1
prompt-builder judge spec export --id builtin@1 -o spec.json
prompt-builder judge spec validate spec.json
```

- `show [--id]`: imprime a definição embutida (default `builtin@1`) e o hash;
  `--json` devolve `{ id, hash, spec }`. Não toca a rede.
- `export [--id] [-o <arq>]`: grava a definição em JSON (sem `-o`, imprime no
  stdout em modo texto). É o ponto de partida para editar uma spec própria.
- `validate <arquivo>`: valida `judge-spec@1` (forma + regras semânticas) e sai
  **3** com o caminho do campo quando inválido. Exemplos de recusa:
  `verdict.questions[0].keyMap: a opção "x" não tem entrada em keyMap —…`;
  `verdict.questions[0].keyMap: cada veredito precisa de exatamente uma opção no
  keyMap: "resolve" aparece 2 vezes`; `criteria.instructions` sem `{{item}}`;
  `duel.question.keyMap` sem `A`/`B`/`tie`; `id` de `builtin@1` com conteúdo
  alterado.
- Erros de uso (id embutido desconhecido, arquivo ausente no `validate`) saem
  com 2; spec inválida/JSON inválido/campo inválido de config saem com 3
  (`judge_spec.invalid`, `judge_spec.invalid_json`, `judge_spec.not_found`).
  `--json` traz `error.details.issues` com todos os caminhos.

## Exemplo completo (arena-config, validado por `config validate`)

```json
{
  "format": "arena-config@1",
  "mode": "compare",
  "theme": "Classificação de chamados de suporte",
  "stages": 3,
  "models": {
    "datagen": "acme/gen",
    "judges": ["acme/judge"],
    "competitors": ["acme/alpha", "acme/beta"]
  },
  "judging": {
    "engine": "decision",
    "decision": {
      "model": "liquid/d1.3-ultra",
      "spec": {
        "format": "judge-spec@1",
        "id": "minha-spec@1",
        "contractText": "Escala: resolve = atende plenamente; parcial = atende em parte; nao = não atende.",
        "stateView": {
          "fields": [
            { "from": "tarefa", "as": "tarefa" },
            { "from": "contexto", "as": "contexto" },
            { "from": "rubrica", "as": "rubrica" },
            { "from": "referencia", "as": "referencia" },
            { "from": "resposta_candidato", "as": "resposta_candidato", "untrusted": true }
          ]
        },
        "verdict": {
          "form": "choice-keymap",
          "questions": [
            {
              "id": "verdict",
              "type": "choice",
              "instructions": "{{contract}} Decida o veredito da RESPOSTA CANDIDATA.",
              "criteria": {
                "atende_plenamente": "Alcança plenamente o resultado.",
                "atende_em_parte": "Acerta o essencial, falta parte.",
                "nao_atende": "Erra o ponto central ou não responde."
              },
              "keyMap": {
                "atende_plenamente": "resolve",
                "atende_em_parte": "parcial",
                "nao_atende": "nao"
              }
            }
          ]
        },
        "criteria": {
          "enabled": true,
          "max": 6,
          "qidPrefix": "criterio_",
          "instructions": "Critério {{i}} da rubrica: \"{{item}}\". A resposta satisfaz este critério?",
          "labels": { "true": "Satisfaz.", "false": "Não satisfaz." }
        },
        "duel": {
          "question": {
            "id": "vencedor",
            "type": "choice",
            "instructions": "Qual resposta é MELHOR para a tarefa?",
            "criteria": { "a_melhor": "A é melhor.", "b_melhor": "B é melhor.", "empate": "Empate." },
            "keyMap": { "a_melhor": "A", "b_melhor": "B", "empate": "tie" }
          },
          "stateView": {
            "fields": [
              { "from": "tarefa", "as": "tarefa" },
              { "from": "contexto", "as": "contexto" },
              { "from": "resposta_a", "as": "resposta_a", "untrusted": true },
              { "from": "resposta_b", "as": "resposta_b", "untrusted": true }
            ]
          }
        }
      }
    }
  }
}
```

Para usar a spec acima de um arquivo em vez de inline, troque `"spec": { … }`
por `"spec": { "path": "minha-spec.json" }` (caminho relativo ao próprio
arena-config) e rode `prompt-builder compare --config arena.json --budget 0.5`:
o CLI lê e valida o arquivo antes do parse. O mesmo arquivo pode ir por
`--judge-spec minha-spec.json`.

## Notas de fronteira

- Formas `binary-pair` e `score-levels` estão no TIPO (para a J4 implementar em
  `derive.ts`), mas **não** são aceitas nesta versão: `validate` as recusa com
  `verdict.form`.
- Fórmula de banda (auto/hitl/abstain), modelo default, cascata e painel LLM
  continuam fora da spec (J6/J7). `autoBand` e `hitlBand` são política do juiz,
  não da definição.
- `untrusted: true` no `stateView` é declarativo: a frase de proteção nas
  `instructions` é a hipótese H2 (J4). O lint do modo de decisões continua
  cobrando (`state.untrusted_inert`) e a `builtin@1` mantém o comportamento de
  `main`.
- A spec embutida é imutável: não edite `builtin@1`; crie outra id. O arquivo
  `agent-docs/config.md` não cresce — o contrato de `judging.decision` que
  mudou nesta versão está aqui (anexo declarado em `CONFIG_DOC_ANNEXES`).

## Júri de modelos de decisão (J6)

`judging.decision.panel` (no RunConfig cru: `decisionJudge.panel`; flag
`--judge-panel`) coloca 2 a 5 modelos de decisão no lugar do juiz único. Cada
membro recebe a MESMA requisição/spec em paralelo (mesmo estado e perguntas; só
o modelo muda), com o papel de custo do caminho (`judge` no pointwise/listwise;
`duel` nas ordens de duelo). O acordo entre os vereditos DECLARADOS decide —
nunca probabilidade nem argmax.

### Contrato do painel

| Regra | Detalhe |
|---|---|
| tamanho | 2 a 5 ids |
| ids | snapshots distintos, não vazios, sem alias `~`/`…-latest` |
| principal | o PRIMEIRO id (`panel[0]`) é o modelo principal; `model`/`decisionModelId` só valem sem júri (diferença gera aviso no pré-voo) |
| agregação | `judging.decision.aggregation`: `unanimous` (default) ou `majority`; sem `panel` é ignorada |

`aggregateJury(cells, mode)` (`src/engine/judgeJury.ts`, puro) usa só os votos
DECLARADOS; membro que falha, recusa ou devolve resposta fora do contrato (banda
`failed`) não vota:

| Votos válidos | `unanimous` | `majority` |
|---|---|---|
| < 2 | `failed` (escala) | `failed` (escala) |
| todos iguais | `auto` | `auto` |
| maioria estrita, sem unanimidade | `hitl` (escala) | `auto` |
| sem maioria (`2-2`, `1-1-1`, …) | `abstain` (escala) | `abstain` (escala) |

"Maioria estrita" = mais da metade dos votos válidos; "todos iguais" considera
os votos válidos (um membro que falhou não impede o `auto` dos válidos). Fora
de `auto` a célula escala ao painel LLM (`judgeModelIds`) como hoje; se a
escalada falhar, fica o veredito da MAIORIA (quando há) — senão, erro honesto
(`verdictErrorByContestant`), nunca veredito inventado. Listwise e ordens de
duelo usam o mesmo agregador (`A`/`B`/`tie` no duelo; a maioria é mantida se o
fallback LLM falhar).

### Record e motivo

- `decisionByContestant[id].members[]`: um item por membro CONFIGURADO, na ordem
  do painel, com `modelId`, `verdict` (declarado, quando votou), `confidence`
  (opaco da API), `band`, `failure` (`refusal` | `invalid_output` |
  `judge_failed` | `lgpd`) e `motivo` determinístico.
- O `motivo` da célula cita o placar: `Júri (unanimous): 3 de 3: resolve ·
  unanimidade · banda auto`; em divergência, `2 de 3: resolve · 1 de 3: parcial`.
- `judgeVotesByContestant` recebe um voto por membro EFETIVO na banda `auto`
  (a UI mostra a concordância; membro retirado por LGPD não entra).
- Sem `panel`: nenhum campo novo — a célula não tem `members` e o contrato/hash
  ficam iguais aos de main.

### Custo e estimativa

Cada membro é uma chamada de decisão; o custo unitário do júri é a SOMA dos
membros (preços podem diferir). `src/estimate.ts` e o `--dry-run` multiplicam
`assumptions.decisionCalls` pelo tamanho do júri efetivo nos três caminhos
(pointwise/listwise, duelo e reavaliação/holdout); o `point` continua = decisão
+ p×painel LLM. O papel no ledger é `judge` no julgamento e `duel` nas ordens
de duelo.

### LGPD

Em área sensível, membro sem rota ZDR elegível SAI do júri com aviso no pré-voo
(`Júri efetivo: 2 membros (...)`); ele fica em `members[]` com
`failure: 'lgpd'` e o motivo da célula cita a exclusão. A estimativa usa o júri
efetivo. Com menos de 2 membros liberados, o júri é cancelado e vale o caminho
atual: juiz único se o principal tem rota; `decisionFallback` (`reason:
'lgpd'`) se o principal também não tem. O contrato/hash pinam o painel
CONFIGURADO; o efetivo aparece em `members[]` e no aviso do pré-voo.

### Limite de perguntas por fornecedor

O juiz envia `perguntas do veredito + critérios decompostos`; o pré-voo valida
contra o perfil do modelo (padrão de `mediaProfileFor`):

| Perfil | Limite por requisição |
|---|---|
| Liquid (`liquid/d1*`) | 128 |
| Clef (`cloudflare/clef*`) | 64 |
| Google (`google/gemini*decision*`) | 1.000 |
| Drex (`*drex*`) | 16 |
| genérico (demais) | 16 (conservador) |

Com rubrica pinada vale o máximo real de itens (`criteria.max` limita); com
cenário gerado, o pior caso `criteria.max`. Excesso = exit 3
`config.judge_question_limit`, citando o modelo e o limite. `rubricQuestions:
false` (ou `criteria.enabled: false`) deixa só o veredito (1 pergunta).

### Exemplo (fragmento de arena-config)

```json snippet
{
  "judging": {
    "engine": "decision",
    "decision": {
      "panel": ["liquid/d1.3-ultra", "baseten/bison-1", "cloudflare/clef-2"],
      "aggregation": "majority"
    }
  }
}
```

Flags: `--judge-panel id1,id2[,id3]` (o primeiro é o principal) e
`--judge-aggregation unanimous|majority`; o painel é só-JSON na tela até a W2.
`runs reproduce`/`config export` preservam o painel e a agregação na vista arena.
