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

> O antigo comando `jev` (e `docs jev`) foi **removido**: falha com exit 2 e a
> troca; os identificadores de máquina ficaram (`jev-*@1`, eventos/códigos
> `jev.*`, pastas `jev-runs/`/`jev-sessions/`).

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
| `train` | `iterations`, `variantsPerIteration`, `repeats`, `targetQuestions`, `operators`, `rewriterModelId`, `metric` (`brier-cal`\|`accuracy`), `minGainPp`, `maxAccuracyDropPp`, `patience`, `targetPrecision`, `looks` (`"auto"`\|`"off"`\|lista de casos). |
| `split` | `holdoutRatio`, `calibrationRatio`, `seed`, `stratifyBy` (estratificado e determinístico; o `split` pinado no caso vence). |
| `budgetUsd`, `compliance`, `piiMode`, `allowPii` | como no resto do produto. |

Regras do fio (verificadas ao vivo; o lint recusa antes de gastar):

- `noul.criteria` é opcional, mas quando vem precisa das **duas** chaves, `true` e `false`, não nulas.
- `choice` aceita rubrica `null` e objeto `{what, not_for, examples}`. Limite: 255 opções.
- `score`: de 2 a 10 níveis, do mais baixo ao mais alto. Descreva **situações**, não números.
- O **nome da opção é lido pelo modelo** e domina a rubrica (5 de 6 respostas seguiram o nome trocado). Chave como `yes`/`no` dispara aviso. Renomeie para o conceito e use `keyMap` (`{chaveNoFio: rótuloDoOuro}`).
- O id da pergunta nunca vai ao modelo: escreva a pergunta inteira em `instructions`.
- Estado vazio é erro nosso (a API aceita e cobra).

## Mídia no estado (`image_url` / `video_url`)

O `state` aceita **mídia tipada** (`{type:"image_url", image_url:{url:"data:image/png;base64,…"}}`; vídeo análogo) para comparar SOMs de imagem sem virar texto (texto antes da imagem no `state[]`).

- **O Base64 não é texto**: o orçamento conta o texto e uma **estimativa visual por área** (`~área/750`, máx. 4096; sem dimensões legíveis, 1800). Vídeo nativo conta 12 000. É estimativa: o custo real vem de `usage.cost`.
- **Data URL obrigatório** (`http(s)` não é descarregado; base64 nu não é mídia): lint `state.media_invalid`.
- **Limites por ADAPTADOR** (`mediaProfileFor`): Liquid (`liquid/d1*`): PNG/JPEG/WebP, ≤8, só topo, corpo ≤4,5 MB; Cloudflare Clef Omni: 4 MiB, ≤4, topo (+vídeo); TypeSafe: PNG/JPEG 280..1568 px, 16 MiB, ≤64, qualquer nível; demais: genérico (topo, 32 MiB). Erros `state.media_*` (`axis/size/mime/count/position/unsupported`).
- **Presença ≠ localização**: perguntas de presença e posição em separado (`box` devolve arestas mesmo sem alvo); **ouro de UI vem do DOM** e o split é por CENA (nunca a mesma tela em treino e holdout).
- `--data-dir` isola os records (guardam o estado integral, inclusive Base64): use fixtures públicas/sintéticas — nunca capturas privadas.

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

**Recusa (`type: "refusal"`).** A API devolve `type: "refusal"` por pergunta: a
recusa vira estado próprio (`answer.refusal`), continua **inválida e pior caso**
nas métricas (o número não muda) e é contada à parte em `nRefused` por
competidor (agregado `refused` no `--json`; `decisions show` e NDJSON mostram o
`nRefused`). Pergunta composta: a recusa invalida só aquela pergunta. No
juiz, recusa é `failure: "refusal"` e escala (`docs judge`).

Calibração pós-hoc (`fit`): a temperatura por pergunta é ajustada no split
`calib` (NLL) e os limiares são escolhidos para a precisão-alvo (default 0,95).
Os números calibrados são medidos **fora** do `calib`. `choice`/`score`
costumam sair superconfiantes; `noul`, subconfiante.

## Treino (evolução da definição)

A cada ciclo o treino gera variantes das perguntas-alvo e avalia a campeã e as
variantes no treino inteiro, intercaladas. Uma variante é **promovida** quando:

- o p ajustado (max-T, melhor de K) é ≤ 0,05 (ou ≤ α_k da parada, com `looks`);
- o ganho é ≥ `minGainPp` (em 1−Brier calibrado por variante, ou em acurácia);
- a acurácia não cai mais que `maxAccuracyDropPp`;
- o snapshot do modelo não mudou.

Operadores (`train.operators`; os 14 com estado em `decisions techniques`):

- **Determinísticos (grátis, sem proponente)**: `add_examples` (casos do
  **treino** na rubrica, ordem rotacionada por seed; saem do gate do ciclo);
  `project_state` (ablação do `stateView`: tira/trunca um campo, nunca citado
  nas instruções); `untrusted_guard` (frase oficial de dado não confiável nos
  campos `untrusted: true`; o `state.untrusted_inert` some);
  `option_order` (uma variante por rotação restante do `choice`; `keyMap` intacto).
- **Proponentes (`rewriterModelId`, papel `rewriter`)**: `literalize`,
  `describe_option`, `add_not_for`, `rename_key` (nomes de conceito; o núcleo
  grava o `keyMap` de volta ao rótulo canônico — ouro e métricas não mudam),
  `translate_spec` (andaime em inglês; chaves, `keyMap` e estado intactos).
- **Política**: `fit_policy` (temperatura + limiares no split `calib`) é o
  estágio final, não variante.
- **Adiados**: `structure_rubric`, `add_exit`, `polarity_align`,
  `rewrite_levels`. `split_binary`/`as_score` mudam o tipo/forma da pergunta e
  são **só do juiz**: em `train.operators` dá exit 3 ("operador só do juiz").

Os determinísticos vêm antes dos proponentes na sessão. O dossiê do proponente
traz, além do resumo, **2 casos de treino de cada um dos 3 pares mais confundidos**.
O **contrato never-break** recusa sem gastar a variante que muda tipo, rótulos,
nº/ordem de níveis, pergunta de guarda, pergunta congelada, campos/untrusted da
projeção ou cita caminho inexistente.

`train.looks` (opcional; `"auto"`, `"off"` ou lista crescente de casos) liga o
**gate sequencial** da E2 com o **caso como unidade**: `"auto"` faz 3 paradas
(1/4, 1/2, 1) ou 4, a 1ª nunca abaixo de 20 casos; cada parada usa o max-T com o
α_k pré-registrado (FWER 5%) e as guardas de hoje; futilidade (limite superior
de 95% do ganho de todos abaixo de `minGainPp`) encerra sem gastar α.
Ausente/`"off"` = gate de hoje. O `--dry-run` de `decisions train` mostra o
menor ganho detectável com o **ruído medido entre repetições** (flipRate das
runs gravadas; sem histórico, prior JEV) e recomenda `repeats` e nº de casos.
`decisions example --mode train` usa `add_examples` + `option_order` + `looks: "auto"`.

No fim vêm a política (T + limiares) ajustada no `calib` e o **holdout
intocado** (original × campeã, todas as perguntas). `decisions report` responde:
quanto melhorou, quanto muda o custo de USAR (só tokens de ENTRADA; saída
grátis) e quanto custou otimizar.

`decisions techniques` mostra os 14 operadores (disponível/adiado/política) e o
mapa das 19 técnicas de prompt LLM no modo:

- 2 transferem direto (specificity, rubric);
- 9 mudam de lugar: few-shot vira exemplo dentro da rubrica, contrastive vira
  `not_for`, uncertainty vira opção de saída + bandas + temperatura, concise vira
  estado enxuto;
- 8 não se aplicam, porque o modelo de decisão não gera texto (persona, CoT, formato,
  autocrítica…).

## Custo

O `liquid/d1.3-ultra` cobra US$ 0,042/Mtok de **entrada**; a saída é grátis (preço em `decisions models`). O piso é ~270–400 tokens/request mesmo com estado vazio: 200 casos × 2 definições × 2 reps ≈ US$ 0,03. O custo sai sempre de `usage.cost` (mesmo ponto do resto do produto); 400 com id de geração fica **pendente**, nunca "grátis".

## LGPD e dado pessoal

O estado e as perguntas passam pela cascata de pseudonimização antes do envio, em qualquer profundidade. O pré-voo varre os **estados** inteiros, e uma chave como `clienteId` não esconde um CPF. Com dado de aparência real a run recusa (exit 3): revise e confirme com `--allow-pii`, ou use `piiMode: "synthetic"`. Em área sensível (`compliance.area`), a allowlist ZDR cobre **chat e modelos de decisão**: o modelo só roda com endpoint ZDR elegível (ex.: `liquid/d1.3-ultra`, `baseten/bison-1`, `perplexity/pplx-decider-v1.2`, `microsoft/microsoft-decision-1.1`) e a requisição sai com `provider: { zdr: true, data_collection: "deny", only: [...], allow_fallbacks: false }`. Ficam **bloqueados** (fail-closed, exit 3): sem endpoint ZDR (`google/gemini-decision-1`), cache implícita/`safety_retention: true` (`openai/gpt-6-luna-decisions`), criador/provedor desconhecido, `:free`/`:batch`, roteador `openrouter/*` e snapshot > 90 dias. Mídia no estado também é recusada em área sensível (não passa pela cascata de PII). `prompt-builder models allowlist --check` mostra as duas modalidades e os liberados por área (`--area saude`).

## Armadilhas

- **Alias**: um id `~…-latest` muda de snapshot. Fixe a versão (ex.: `liquid/d1.3-ultra`) para calibrar limiares. A run grava `resolvedModels`, e a deriva interrompe o treino.
- **Rótulo sintético**: o modo MEDE contra ouro; rótulo gerado por IA cria circularidade (a v1 só aceita casos importados).
- **pt-BR**: não há avaliação oficial em pt-BR para modelos de decisão: os números do seu dataset SÃO a avaliação.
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

- `decisions import --from evals.json` lê `[{name, state, questions, expected}]`: a definição sai das próprias perguntas.
- `decisions export <sessionId> --request -o req.json` produz o `DecisionsRequest` da campeã (troque `"<<STATE>>"` pelo estado) para qualquer cliente de `/api/alpha/decisions`.
- O `decisions export` sem `--request` leva a política POR PERGUNTA (temperatura + limiares) para o seu cliente.

## MCP

`start_run`/`estimate_cost` aceitam `jev-config@1` (casos inline). `get_result`
lê runs e sessões do modo de decisões. `list_models {"modality":"decisions"}` lista os modelos
de decisão.

## Interface web (SPA)

- Em `/new`, o seletor **LLM | Decisões** fica no topo (`/new?tipo=jev`); o formulário tem guiado e página completa, e «Importar/Exportar JSON» troca o **mesmo** `jev-config@1` do CLI, sem conversão.
- O motor roda **na aba**, sem servidor: `/api/alpha/decisions` tem CORS aberto (preflight 204; `X-Generation-Id`/`X-Provider-Name` expostos) e as chamadas saem pelo mesmo gateway/limitador/reserva/`usage.cost`; os records ficam no IndexedDB (`jevRuns`/`jevSessions`/`jevSummaries`). O `Retry-After` de 429 **não** é exposto pelo CORS: na aba só o AIMD protege.
- Com LLM na run (competidor ou proponente), a SPA **exige** teto de gasto; LLM sem preço exige o "sim" do custo mesmo com a faixa baixa.
- Sem alcançar o endpoint (VPN, bloqueador, rede corporativa), a tela mostra o diagnóstico e o caminho reserva: rodar o mesmo JSON no terminal (`decisions run -c`) e importar em «Histórico → Decisões → Importar do terminal» (de `~/.prompt-builder/jev-runs/`/`jev-sessions/` ou `decisions show <id> --full --json`; resumo sem `--full` e `running` são recusados).
- Telas: `/jev/runs/<id>` (métricas, calibração, bandas, confusão, caso a caso, cascata, handoff/cURL), `/jev/training/<id>` (ciclos, gate, diff, política, holdout) e `/jev/training/<id>/report` (relatório de ciclos em Markdown/HTML/JSON).
