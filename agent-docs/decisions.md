# Modo de decisões — decisões tipadas (noul/choice/score)

O modo de decisões **mede e evolui definições de decisão** para os modelos de
decisão do OpenRouter (`/api/alpha/decisions`). O default é o
**`liquid/d1.3-ultra`** (LiquidAI d1.3-ultra: omnimodal texto+imagem, contexto
65 536, US$ 0,042/Mtok de entrada, saída grátis); qualquer modelo de
`prompt-builder decisions models` entra em `models.decision`. Ele não gera
texto: recebe um **estado** (texto/JSON) e **perguntas tipadas**, e devolve
distribuições:

- `noul` — sim/não → `P(sim)` (sem `confidence`);
- `choice` — 1 de N opções (≤ 255) → probabilidades + `confidence`;
- `score` — régua ordenada (≤ 10 níveis, índice 0 = mais baixo) → E[nível] + probabilidades + `confidence`.

**Quando usar decisão × LLM.** Modelo de decisão para classificação,
roteamento, triagem, guardrail e scoring em ALTO volume: ~US$ 0,00002 por
request, 0,3 s. LLM para gerar texto, raciocinar em várias etapas, contas e
datas. O modo **mede**; ele não "melhora" a acurácia de um LLM. Espere custo e
latência muito menores. O ganho aparece na **cascata**: o modelo de decisão
decide o que cai na banda de confiança e escala o resto para o LLM.

> O antigo comando `jev` (e o tópico `docs jev`) foi **removido** com o JEV:
> falha com exit 2 e a troca. Os identificadores de máquina ficaram: formatos
> `jev-*@1`, eventos NDJSON `jev.*`, códigos de erro `jev.*` e as pastas
> `jev-runs/`/`jev-sessions/` (records antigos continuam legíveis).

## Começo rápido

```bash
prompt-builder decisions example --kind triagem --mode eval -o decisoes.json
prompt-builder decisions validate decisoes.json
prompt-builder decisions run -c decisoes.json --dry-run --budget 0.05
prompt-builder decisions run -c decisoes.json --budget 0.05 --json
prompt-builder decisions report <runId> --markdown relatorio.md
```

`decisions validate` e `--dry-run` não gastam nada, e o `--dry-run` não precisa de key.
O catálogo de modelos de decisão é público:

```bash
prompt-builder decisions models --json
```

## `jev-config@1`

Formato próprio, irmão do `arena-config@1`. É estrito: chave desconhecida dá
exit 3. Os casos vão **inline** ou em `cases: {"path": "casos.jsonl"}`
(relativo ao config, só no CLI; o MCP aceita só inline).

```json
{
  "format": "jev-config@1",
  "mode": "eval",
  "theme": "Triagem de tickets",
  "language": "pt-BR",
  "spec": {
    "questions": {
      "team": {
        "type": "choice",
        "instructions": "Qual time deve assumir o ticket descrito em `ticket`?",
        "criteria": {
          "pagamentos": { "what": "Cobrança, checkout, estorno", "not_for": "Tela quebrada sem cobrança" },
          "frontend": "Tela, layout, botão que não responde",
          "outro": null
        }
      },
      "is_bug": {
        "type": "noul",
        "instructions": "O cliente relata um defeito de software?",
        "criteria": { "true": "Algo do produto quebrado", "false": "Pergunta, pedido ou elogio" }
      }
    }
  },
  "cases": [
    { "id": "a1", "state": { "ticket": "O cartão foi recusado no checkout." }, "expected": { "team": "pagamentos", "is_bug": true } },
    { "id": "a2", "state": { "ticket": "O botão Salvar não responde." }, "expected": { "team": "frontend", "is_bug": true } },
    { "id": "a3", "state": { "ticket": "Vocês têm vaga de estágio?" }, "expected": { "team": "outro", "is_bug": false } },
    { "id": "a4", "state": { "ticket": "Fui cobrado duas vezes este mês." }, "expected": { "team": "pagamentos", "is_bug": true } },
    { "id": "a5", "state": { "ticket": "Queria um modo escuro no app." }, "expected": { "team": "frontend", "is_bug": false } }
  ],
  "models": { "decision": ["liquid/d1.3-ultra"] },
  "repeats": 1,
  "budgetUsd": 0.05
}
```

Campos da raiz:

| campo | o que faz |
|---|---|
| `mode` | `eval` (1 competidor), `compare` (≥ 2; o 1º é o controle), `train` (evolui a definição). O verbo do CLI (`decisions eval/compare/train`) sobrescreve. |
| `spec` | a definição: `questions` (mapa id → pergunta), `stateView` (projeção do estado: `{fields:[{from, as, maxChars}]}`) e `policy` (bandas por pergunta). |
| `variants` | `[{label, spec:{questions:{…}}}]`: reescreve perguntas existentes (compare). |
| `models.decision` | modelos de decisão (default `liquid/d1.3-ultra`). |
| `models.llm` | LLMs na MESMA decisão: `{modelId, reasoning, temperature, batching:"per-question"\|"per-case"}`. |
| `repeats` | repetições por caso (1–5). Modelo de decisão não é garantidamente determinístico; com 2+ sai o `flipRate`. |
| `bands` | limiares por TIPO. Default choice/score `auto 0,90 / hitl 0,50` sobre `confidence`; noul `auto 0,90 / hitl 0,60` sobre `max(p,1−p)`. |
| `fit` | ajusta temperatura + limiares no split `calib` (default ligado no eval). |
| `compare.primary` | `accuracy` (default com LLM) ou `brierScore`. |
| `train` | `iterations`, `variantsPerIteration`, `repeats`, `targetQuestions`, `operators`, `rewriterModelId`, `metric` (`brier-cal`\|`accuracy`), `minGainPp`, `maxAccuracyDropPp`, `patience`, `targetPrecision`. |
| `split` | `holdoutRatio`, `calibrationRatio`, `seed`, `stratifyBy` (estratificado e determinístico; o `split` pinado no caso vence). |
| `budgetUsd`, `compliance`, `piiMode`, `allowPii` | como no resto do produto. |

Regras do fio (verificadas ao vivo; o lint recusa antes de gastar):

- `noul.criteria` é opcional, mas quando vem precisa das **duas** chaves, `true` e `false`, não nulas.
- `choice` aceita rubrica `null` e objeto `{what, not_for, examples}`. O limite é 255 opções.
- `score`: de 2 a 10 níveis, do mais baixo ao mais alto. Descreva **situações**, não números.
- O **nome da opção é lido pelo modelo** e domina a rubrica (5 de 6 respostas seguiram o nome trocado). Chave como `yes`/`no` dispara aviso. Renomeie para o conceito e use `keyMap` (`{chaveNoFio: rótuloDoOuro}`).
- O id da pergunta nunca vai ao modelo: escreva a pergunta inteira em `instructions`.
- Estado vazio é erro nosso (a API aceita e cobra).

## Mídia no estado (`image_url` / `video_url`)

O modo aceita **mídia tipada** no `state` — é assim que se compara SOMs de imagem
(screenshot, UI, documento digitalizado) sem transformar a imagem em texto:

```json
"state": [
  "Use only the attached screenshot as visual evidence.",
  { "type": "image_url", "image_url": { "url": "data:image/png;base64,iVBORw0..." } }
]
```

- **O Base64 não é texto.** O orçamento conta os caracteres do texto e uma
  **estimativa visual por área** (`~área/750`, máx. 4096; sem dimensões legíveis
  no cabeçalho, 1800). Vídeo nativo conta 12 000. É estimativa: o custo real vem
  de `usage.cost` e o teto duro continua valendo.
- **Data URL obrigatório** (`data:image/png;base64,`). URL `http(s)` não é
  descarregado; base64 nu não é aceito como mídia (e não deve ser enviado como
  texto). O lint devolve `state.media_invalid`.
- **Limites por ADAPTADOR, não por nome** (`mediaProfileFor`): Liquid (`liquid/d1*`,
  o default) — PNG/JPEG/WebP, até 8 imagens, só no topo do `state[]`, corpo do
  pedido ≤ 4,5 MB; Cloudflare Clef Omni — PNG/JPEG/WebP, 4 MiB, até 4, só no topo
  (+ vídeo nativo); TypeSafe — PNG/JPEG, 280..1568 px por eixo, 16 MiB, até 64,
  qualquer nível; demais famílias com imagem — perfil genérico (só topo, 32 MiB).
  Erros: `state.media_axis`, `state.media_size`, `state.media_mime`,
  `state.media_count`, `state.media_position`, `state.media_unsupported` (ex.:
  vídeo num modelo só de imagem).
- **Presença ≠ localização.** Uma pergunta `noul`/`choice` sobre "o controle está
  visível?" não prova coordenada; `box` tampouco prova presença (devolve arestas
  mesmo sem alvo). Meça presença e posição em perguntas separadas.
- **Ouro de UI vem do DOM**, nunca de um juiz: use `expected` por caso e um split
  por CENA (nunca a mesma tela em treino e holdout).
- `--data-dir` isola os records; eles guardam o estado integral (inclusive o
  Base64). Use fixtures públicas/sintéticas — nunca capturas privadas.



| formato | forma |
|---|---|
| JSONL | um caso por linha: `{id?, state, expected:{qid: valor\|[alternativas]}, split?, tags?}` |
| CSV | colunas `id`, `state` ou `state.<caminho>`, `expected.<qid>` (`a\|b` = alternativas), `split`, `tags` (`;`) |
| `jev-dataset@1` | `{format, cases:[…]}` |
| `evals.json` (`[{name, state, questions, expected}]`) | a definição sai do próprio arquivo |

O ouro é normalizado por tipo. Em `noul` valem `true/false/sim/não/1/0`. Em
`choice` vale o rótulo (ou a chave do fio, traduzida pelo `keyMap`). Em `score`
vale o índice do nível ou o texto exato dele. Erros saem com linha e coluna.

```bash
prompt-builder decisions import --from tickets.csv --spec decisoes.json -o casos.jsonl
```

Sem id, o caso recebe o hash do estado. Ids duplicados são descartados com aviso.

## Subcomandos

```bash
prompt-builder decisions validate decisoes.json --strict
prompt-builder decisions eval -c decisoes.json --budget 0.05
prompt-builder decisions compare -c decisoes.json --budget 0.10 --repeats 2 --output-format ndjson
prompt-builder decisions train -c decisoes.json --budget 0.50
prompt-builder decisions list --kind session
prompt-builder decisions show <id> --json
prompt-builder decisions report <id> --json
prompt-builder decisions export <sessionId> --request -o req.json
prompt-builder decisions techniques
```

Sem `--budget` e fora de um terminal, `run`/`eval`/`compare`/`train`
**recusam** (exit 2, nada gasto). O `--dry-run` percorre a MESMA sequência de
recusas da execução real: orçamento, lint, LGPD/PII, lock da config e teto
diário. Sem key, ele lista em `requires` o que falta. Mesma config em outro
processo gera `run.locked`; use `--allow-concurrent` só para réplica
intencional.

## Métricas

As métricas cobrem as perguntas × casos com ouro. Casos **incompletos** (corte
por orçamento ou cancelamento) ficam FORA de tudo. Célula com erro de
infraestrutura fica **sem nota** e sai dos dois lados do pareamento. Resposta
fora do contrato conta **errada** e no **pior caso** (Brier 1, log-loss
`−ln 0,001`) — a mesma regra no placar, na comparação pareada e no gate do
treino. O **previsto** é a resposta **declarada**: o `choice` da API, o
`answer`/`level` do LLM (noul do modelo de decisão: `p ≥ 0,5`); as probabilidades servem às
métricas. Sem nada pontuado, acurácia/ECE/log-loss/AURC saem `null` ("—").

| métrica | definição |
|---|---|
| acurácia | noul `p ≥ 0,5` (LLM: `answer`); choice = `choice` declarado; score `\|E[ŝ] − y\| ≤ 0,5` |
| macro-F1 | média das classes (noul/choice) |
| Brier (`brierScore` = 100·(1−Brier)) | noul `(p−y)²`; choice `½Σ(p−1[k=y])²`; score = RPS normalizado |
| Brier pior-caso | igual (inválida já é 1 no Brier), e 1 também na pergunta degenerada |
| log-loss | `−ln max(0,001, p_ouro)` (o fio arredonda em 2 casas) |
| ECE top-label | 10 bins de largura igual e de massa igual, sobre **p da classe prevista** (nunca o `confidence` opaco) |
| bandas | `auto` ≥ limiar auto; `hitl` ≥ limiar hitl; senão `abstain`. Cobertura e precisão em auto, e "errado com confiança" |
| AURC / AUROC | risco × cobertura ordenado pelo sinal; o sinal separa acerto de erro? |
| latência | p50/p95 nearest-rank, sem a 1ª request (fria) |
| custo | **medido** (`usage.cost`): US$ por 1k requests e por 1k decisões; `costExact=false` se houve chamada sem usage ou pendente |

A comparação contra o controle é **pareada por caso**. O Brier usa sign-flip
com IC95%, e a acurácia usa McNemar exato, ambos com p **bilateral**. A
cascata vem de `decisions compare` com decisão + LLM: o modelo de decisão
decide na banda auto e o resto escala. Ela reporta acurácia × % escalado × US$/1k e quanto é preciso
escalar para empatar com o LLM.

Calibração pós-hoc (`fit`): a temperatura por pergunta é ajustada no split
`calib` (NLL) e os limiares são escolhidos para a precisão-alvo (default 0,95).
Os números calibrados são medidos **fora** do `calib`. `choice`/`score`
costumam sair superconfiantes; `noul`, subconfiante.

## Treino (evolução da definição)

A cada ciclo o treino gera variantes das perguntas-alvo e avalia a campeã e as
variantes no treino inteiro, intercaladas. Uma variante é **promovida** quando:

- o p ajustado (max-T, melhor de K) é ≤ 0,05;
- o ganho é ≥ `minGainPp` (em 1−Brier calibrado por variante, ou em acurácia);
- a acurácia não cai mais que `maxAccuracyDropPp`;
- o snapshot do modelo não mudou.

Operadores da v1:

- `add_examples` (determinístico, grátis): copia casos do **treino** para `examples` da rubrica. Esses casos saem do gate daquele ciclo.
- `add_not_for`, `describe_option`, `literalize`: proponente LLM (`rewriterModelId`, papel `rewriter`).

O **contrato never-break** recusa sem gastar a variante que muda tipo, rótulos,
nº/ordem de níveis, pergunta de guarda, pergunta congelada ou projeção.

No fim vêm a política (T + limiares) ajustada no `calib` e o **holdout
intocado**: original × campeã, todas as perguntas. O relatório de ciclos
(`decisions report <sessionId>`) responde três perguntas: quanto melhorou, quanto a
mudança mexe no custo de USAR (só tokens de ENTRADA, porque a saída é grátis)
e quanto custou otimizar.

`decisions techniques` mostra o mapa das 19 técnicas de prompt LLM no modo:

- 2 transferem direto (specificity, rubric);
- 9 mudam de lugar: few-shot vira exemplo dentro da rubrica, contrastive vira
  `not_for`, uncertainty vira opção de saída + bandas + temperatura, concise vira
  estado enxuto;
- 8 não se aplicam, porque o modelo de decisão não gera texto (persona, CoT, formato,
  autocrítica…).

## Custo

O `liquid/d1.3-ultra` cobra US$ 0,042 por milhão de tokens de **entrada**; a
saída é grátis (o preço exato de cada modelo vem de `decisions models`). O
piso é de ~270–400 tokens por request mesmo com estado vazio, então o número
de requests pesa mais que o tamanho do estado. Uma run de 200 casos × 2
definições × 2 reps sai por cerca de US$ 0,03. O custo vem sempre de
`usage.cost`, somado no mesmo ponto do resto do produto. Um 400 do provedor
com id de geração fica **pendente** (pode ter sido cobrado), nunca "grátis".

## LGPD e dado pessoal

O estado e as perguntas passam pela cascata de pseudonimização antes do envio,
em qualquer profundidade. O pré-voo varre os **estados** inteiros, e uma chave
como `clienteId` não esconde um CPF. Com dado de aparência real a run recusa
(exit 3): revise e confirme com `--allow-pii`, ou use `piiMode: "synthetic"`.
Em área sensível (`compliance.area`), a allowlist ZDR por endpoint cobre
**chat e modelos de decisão** (a mesma classificação nas duas modalidades). O
modelo de decisão só roda com endpoint ZDR elegível — por exemplo
`liquid/d1.3-ultra`, `baseten/bison-1`, `perplexity/pplx-decider-v1.2` e
`microsoft/microsoft-decision-1.1`; a requisição sai com os quatro campos de
privacidade (`provider: { zdr: true, data_collection: "deny", only: [...],
allow_fallbacks: false }`). Continuam **bloqueados** (fail-closed, exit 3) antes
de qualquer request: modelo sem endpoint ZDR (`google/gemini-decision-1`),
endpoint só com cache implícita ou com `safety_retention: true`
(`openai/gpt-6-luna-decisions`), criador/provedor desconhecido, variante
`:free`/`:batch`, roteador `openrouter/*` e snapshot com mais de 90 dias. Mídia
(imagem/vídeo) no estado também é recusada em área sensível, antes do envio:
ela não passa pela cascata de dado pessoal. `prompt-builder models allowlist
--check` mostra as duas modalidades e os liberados por área (`--area saude`).

## Armadilhas

- **Alias**: um id `~…-latest` muda de snapshot. Fixe a versão (ex.: `liquid/d1.3-ultra`) para calibrar limiares. A run grava `resolvedModels`, e a deriva interrompe o treino.
- **Rótulo sintético**: o modo MEDE contra ouro. Rótulo gerado por IA cria circularidade (a v1 só aceita casos importados).
- **pt-BR**: não há avaliação oficial publicada em pt-BR para os modelos de decisão. Os números do seu dataset SÃO a avaliação.
- **Contas, datas e contagens**: são falhas documentadas (jaggedness). Calcule em código e envie o resultado no estado.
- **`confidence` ≠ probabilidade**: ele decide a banda e nunca entra no ECE.

## Códigos de saída e NDJSON

| exit | quando |
|---|---|
| 0 | concluída |
| 2 | uso inválido, incluindo sem `--budget` fora de TTY |
| 3 | config/lint/dataset inválido, `jev.dataset_too_small`, recusa LGPD/PII, `jev.spec_rejected` (400 da API; o gasto até a recusa vem em `details.spentUsd`) |
| 4 / 5 | key recusada / sem crédito |
| 6 | inconclusiva: > 10% das células sem nota, ou < 5 casos pontuados numa pergunta |
| 7 | parcial por orçamento (`ok:true`, `stoppedReason:"budget"`) |
| 8 | rede |
| 10 | `decisions export` com holdout regredido (use `--override "<motivo>"` só por decisão humana) |
| 130 | Ctrl-C/SIGTERM (parcial salvo) |

Com `--output-format ndjson` saem, uma por linha, as linhas `jev.started`,
`jev.progress`, `jev.contestant` (manchete das métricas), `jev.iteration`,
`jev.budget` e `jev.finished`/`jev.session`, e por último **sempre** `result`.
`jev.cell` sai só com `--emit-cells`. Nenhuma linha traz estado de caso nem
texto de rubrica.

## Interop

- `decisions import --from evals.json` lê o formato de eval `[{name, state, questions, expected}]`: a definição sai das próprias perguntas.
- `decisions export <sessionId> --request -o req.json` produz o `DecisionsRequest` da definição campeã (troque `"<<STATE>>"` pelo estado) para qualquer cliente de `/api/alpha/decisions`.
- O handoff completo (`decisions export` sem `--request`) leva a política POR PERGUNTA (temperatura + limiares); aplique-a no seu cliente.

## MCP

`start_run`/`estimate_cost` aceitam `jev-config@1` (casos inline). `get_result`
lê runs e sessões do modo de decisões. `list_models {"modality":"decisions"}` lista os modelos
de decisão.

## Interface web (SPA)

- Em `/new`, o seletor **LLM | Decisões** fica no topo (`/new?tipo=jev` abre direto em Decisões). O formulário tem as mesmas duas superfícies do LLM, guiado em 5 passos e completo. «Importar/Exportar JSON» troca o **mesmo** `jev-config@1` do CLI, sem conversão.
- O motor roda **na aba**, sem servidor. O `/api/alpha/decisions` tem CORS aberto: o preflight responde 204 com `Access-Control-Allow-Origin: *`, e `X-Generation-Id`/`X-Provider-Name` vêm expostos. As chamadas saem pelo mesmo gateway, com o mesmo limitador, a mesma reserva e o mesmo `usage.cost`. Os records ficam no IndexedDB do navegador (stores `jevRuns`/`jevSessions`/`jevSummaries`). O `Retry-After` de um 429 **não** é exposto pelo CORS: na aba, a proteção é só o limitador AIMD.
- Com LLM na run (competidor ou proponente), a SPA **exige** o teto de gasto; LLM sem preço no catálogo exige o "sim" do custo mesmo com a faixa baixa (a parte dele sai 0 na estimativa).
- Quando a aba não alcança o endpoint (rede corporativa, bloqueador, VPN), a run mostra o diagnóstico e o caminho reserva: rodar o mesmo JSON no terminal (`decisions run -c`) e trazer o record com «Histórico → Decisões → Importar do terminal». Esse botão aceita o arquivo de `~/.prompt-builder/jev-runs/` ou `jev-sessions/` e a saída de `decisions show <id> --full --json`. O resumo sem `--full` e records ainda `running` são recusados.
- Telas: `/jev/runs/<id>` (métricas, calibração, bandas, matriz de confusão, caso a caso, cascata, handoff/cURL), `/jev/training/<id>` (ciclos, gate, diff, política, holdout) e `/jev/training/<id>/report` (relatório de ciclos em Markdown/HTML/JSON).
