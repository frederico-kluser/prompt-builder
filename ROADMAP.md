# ROADMAP: do motor rigoroso ao método definitivo

> **Status:** proposta de 2026-12-14, escrita sobre `main` @ `d1c21d6`.
>
> **Execução (2026-12-14):** 39/39 tasks implementadas na branch `feat/roadmap-metodo-definitivo`
> (checkpoint + entrega local); relatório de execução, medições e pendências em
> [`recaps/roadmap-metodo-definitivo-2026-12-14.md`](recaps/roadmap-metodo-definitivo-2026-12-14.md).
> Nenhum crédito real foi gasto e nenhum dado real foi importado: os portões humanos de gasto,
> dados, rótulos e mudança de default (G2, G3, G4, G5, G6) **não** foram acionados — J5, V2 e V5
> entregam o harness/script e param no portão; a tabela V5 usa o banco sintético da V1.
>
> **Escopo:** benchmark de LLM (`compare`, `vary`, `train`) e modo de decisões (`decisions`). O benchmark de visão tem roadmap próprio em `ROADMAP-VISAO.md`.
>
> **Como ler:** §1 mostra o que falta, com números medidos. §3 e §4 são as duas decisões de produto: rigor configurável e juiz de decisão. §5 é o DAG com a paralelização. §7 traz cada task com o prompt para o agente, os critérios de aceite e os cenários de teste.

## 0. Resumo

O motor já controla o erro: na simulação, a promoção falsa fica em 4% ou menos. Mas ele ainda não certificou nenhuma melhoria. Nas 17 sessões com gate desta máquina houve 0 promoções e nenhum holdout rodou. A causa é o tamanho da amostra, não o método: as 34 sessões usaram cenário gerado, que para em 50, e nenhuma usou dado real.

O roadmap ataca isso em cinco frentes.

| Frente | O que muda | Trilha |
|---|---|---|
| Dados reais em escala | CSV e JSONL entram na biblioteca; rodar centenas de casos rotulados vira contrato testado; o custo previsto passa a bater com o cobrado | D e F6 |
| Rodadas configuráveis | O usuário escolhe o menor ganho que quer certificar; o motor para cedo quando a evidência basta ou quando não há ganho a achar | E |
| Juiz de decisão medido | `liquid/d1.3-ultra` segue default; a definição do juiz vira artefato versionado, medido e treinado; júri opcional de modelos de decisão | J |
| Busca com efeito maior | Mais candidatos por iteração, exemplos reais otimizados e um proponente que vê o conjunto de falhas | P |
| Prova de ponta a ponta | Banco com efeito plantado no CI e o primeiro caso real validado em holdout | V |

São 39 tasks em 7 ondas (§5). O primeiro caso real precisa de 8 delas, contando ele próprio, e cabe na onda 2 (§8, marco M1).

## 1. Diagnóstico

Medido em 2026-12-14 nos dados de `~/.prompt-builder` desta máquina (34 sessões de treino, US$ 16,38 no total; 138 runs) e numa simulação que usa o gate compilado em `dist/`.

| # | Fato | Evidência |
|---|---|---|
| A1 | Nenhuma promoção desde que o gate é gravado | 17 sessões, 29 decisões de promoção: 26 retidas por significância e 3 inconclusivas |
| A2 | O holdout nunca rodou | campeão igual à base (6 sessões), holdout desligado (10), menos de 20 cenários (1) |
| A3 | Com 50 cenários, o maior tamanho já usado aqui, não dá para certificar ganhos realistas | um ganho real de +10 pp passa no gate em 23% das vezes e sai validado em holdout em 0,4% |
| A4 | Com 400 cenários o mesmo ganho valida em 83% | simulação, 1.000 ensaios por célula |
| A5 | As variantes quase não mudam o comportamento | diferem da base em 1 a 5 de 35 cenários |
| A6 | O mesmo prompt troca 6,4% dos vereditos entre execuções | 11 de 173 vereditos, com rótulo real e temperatura default |
| A7 | O juiz de decisão nunca foi medido contra pessoas aqui | `data/calibration/` só tem o README |
| A8 | O treino do modo `decisions` também não promoveu nada | 7 sessões |
| A9 | O planejador assume o dobro do ruído medido | `DEFAULT_SIGMA_D` = 0,5; mediana medida 0,25 (0,16 a 0,47) |
| A10 | O juiz de decisão decidiu sozinho só 36% das células | 1.484 células em 69 runs: 536 na banda `auto`; 948 foram ao painel LLM (§4.2) |
| A11 | O juiz default novo ainda não tem nenhuma run gravada | as 69 runs são do motor anterior (JEV, da TypeSafe); a troca para `liquid/d1.3-ultra` é de 2026-12-12 |
| A12 | Sessão de treino não retoma entre processos | comentário em `src/trainer.ts:865`; a fatia de holdout, a paciência e o cache de vereditos ficam só em memória |
| A13 | Nenhuma sessão usou dado real | as 34 rodaram com cenário gerado; 0 com lista própria ou biblioteca; a maior run tem 50 etapas |
| A14 | Pela biblioteca o CLI já aceita mais de 50 cenários, mas por acidente de código | `train --dry-run` de teste com 120 itens rotulados planejou 84 + 36; o caminho não tem teste nem doc, `config.stages` é cortado para 50 com aviso enganoso, e lista inline, seed e SPA param em 50 |
| A15 | A estimativa de custo ignora o rótulo e o juiz de decisão | no mesmo teste: US$ 41 a 55 previstos, 90% no painel LLM, que cenário com `expected` não chama; a run seria recusada pelo piso de orçamento e pelo teto diário de US$ 20 |

Poder do pipeline inteiro, numa iteração com 3 variantes das quais uma é realmente melhor. Cada célula mostra **passa no gate / sai validado em holdout**.

| Cenários (seleção + holdout) | Ganho real +5 pp | +10 pp | +15 pp | Sem ganho real |
|---|---|---|---|---|
| 50 (35 + 15), o maior tamanho já usado aqui | 5% / 0% | 23% / 0,4% | 48% / 4% | 0,5% / 0% |
| 100 (70 + 30) | 18% / 0,5% | 59% / 9% | 85% / 34% | 2% / 0% |
| 200 (140 + 60) | 43% / 6% | 89% / 43% | 99% / 76% | 3% / 0% |
| 400 (280 + 120) | 73% / 28% | 99,5% / 83% | 100% / 99% | 4% / 0% |
| 800 (560 + 240) | 95% / 66% | 100% / 99% | 100% / 100% | 4% / 0,3% |
| 1.600 (1.120 + 480), 400 ensaios | 100% / 94,5% | não rodado | não rodado | 1,5% / 0% |

A simulação assume vereditos binários, acerto médio de 79% e o ruído de A6. A task F1 a transforma em teste do repositório.

A pesquisa externa acrescenta dois limites que o produto precisa refletir:

- **O ganho por prompt encolhe em modelos de fronteira.** Num benchmark de 6 otimizadores × 8 modelos, nenhum melhorou o GPT-5.6 Luna e 14,9% das execuções devolveram o prompt original ([arXiv 2610.00416](https://arxiv.org/abs/2610.00416)). Noutro, 49% de 72 execuções ficaram abaixo do zero-shot ([arXiv 2604.14585](https://arxiv.org/abs/2604.14585)).
- **Exemplos ajudam modelos menores e podem atrapalhar os de raciocínio.** Em PaLM 2, exemplos otimizados renderam mais que reescrever a instrução: 72,9 contra 68,1, e 77,3 com os dois ([arXiv 2406.15708](https://arxiv.org/abs/2406.15708)). No mesmo benchmark de 8 modelos, o BootstrapFewShot derrubou o GPT-5.6 Luna de 31,7 para 23,2.

Consequência: o produto precisa dizer "não há ganho a achar acima de X pp" com a mesma confiança com que diz "validado".

## 2. Princípios

1. **Medir antes de adotar.** Regra de parada, eliminação, estimador ou definição de juiz só vira default depois de passar no laboratório do gate (F1) e, quando envolve dado real, num holdout.
2. **Default não muda em silêncio.** Sem `rigor` no config, o comportamento é o de hoje, byte a byte. Mudança que altera números entra no hash do contrato e sai como mudança incompatível no changelog.
3. **Erro tipo I é orçamento.** Toda regra nova mantém a promoção falsa em 5% ou menos para a palavra "validado", e isso é provado por simulação no CI.
4. **A âncora manda.** `expected` vence referência humana, que vence gabarito de IA. Juiz nenhum sobrepõe rótulo.
5. **Campo novo falha alto até existir.** Um campo de config reservado recusa com exit 3 enquanto a task que o implementa não entra. Nada é aceito e ignorado.
6. **Dinheiro medido, teto rígido.** Tudo que é novo aparece no `--dry-run` antes de gastar. Task que gasta de verdade tem portão humano (§5.5).
7. **Uma fonte por lógica.** Lógica pura nova vai em `src/engine/` e chega à SPA por shim. Nenhuma terceira cópia.
8. **O ganho reportado vem de dado que não participou da escolha.** Vale para parada antecipada e para eliminação de candidatos. O comentário de `src/trainer.ts:1116` registra o motivo: reusar a triagem inflou o ganho do vencedor em 4,9 a 8,7 pp.

## 3. Perfis de rigor: quantas rodadas é escolha do usuário

O usuário não escolhe um número de rodadas. Ele escolhe o **menor ganho que quer certificar**, e o planejador traduz isso em cenários, paradas e custo. Com parada antecipada, o perfil é um teto de gasto, não um gasto fixo.

| Perfil | Menor ganho que tenta certificar | Cenários ancorados (teto) | Paradas | Variantes por iteração | Juiz | O que o resultado pode dizer |
|---|---|---|---|---|---|---|
| ausente ou `rapido` | nenhum (com 10 cenários, só acima de ~40 pp) | o configurado, como hoje | 1 | até 6 | `liquid/d1.3-ultra` | "exploratório" |
| `padrao` | 15 pp | 200 | 3 | até 6 | `liquid/d1.3-ultra` | "validado" se o holdout confirmar |
| `rigoroso` | 10 pp | 400 | 4 | 8 a 12, com corrida | `liquid/d1.3-ultra`; júri de 3 se a J5 medir ganho | "validado" se o holdout confirmar |
| `exaustivo` | 5 pp | 1.600 | 4 | 12 a 24, com corrida | o de `rigoroso`, com auditoria contínua | "validado" se o holdout confirmar |

Regras:

- **Os tetos vêm da tabela de §1.** Em cada perfil, o teto é o tamanho em que o ganho-alvo sai validado em cerca de 80% das vezes ou mais: 76% com 200 para +15 pp, 83% com 400 para +10 pp e 94,5% com 1.600 para +5 pp (com 800 eram 66%). A task E1 troca a tabela pelo ruído medido de cada usuário (F3).
- **Tudo é sobrescrevível.** `sampling.maxScenarios`, `sampling.looks`, `sampling.repeats` e `judging.decision.panel` vencem o perfil.
- **Menos dados que o perfil pede não é erro.** O plano diz o que dá para certificar com o que existe ("com 120 cenários, só ganhos de 14 pp ou mais") e segue.
- **Parar por falta de ganho é resultado.** Quando nenhum candidato pode mais alcançar o ganho mínimo, a sessão fecha com "sem ganho detectável acima de X pp (poder 80%)", com exit 0.
- **Cenário sintético não some.** O datagen segue limitado a 50 por run e continua sem poder declarar campeão abaixo de 20 itens curados.
- **O teto diário da máquina continua valendo.** O default é US$ 20 por dia. O plano avisa quando o perfil não cabe nele; subir o teto (`limits set --daily`) é decisão humana.
- **Corrida e júri têm portão de evidência.** A corrida de candidatos só liga se passar no laboratório (E3) e o júri só entra num perfil se a medição mostrar ganho sobre o juiz único (J5). Enquanto isso, `rigoroso` e `exaustivo` usam até 6 variantes e o juiz único.
- **O perfil só liga o que já existe.** Holdout pinado (D4), auditoria do juiz (J8), repetições (E4), corrida (E3) e júri (J6) entram no perfil quando a task dona libera a chave. Até lá o plano os mostra como pendentes e roda sem eles.

## 4. O juiz de decisão

"Modelo de decisão" aqui é o que a documentação do OpenRouter e da TypeSafe chama de *System One model* (leio o "SOM" do pedido como essa sigla): um modelo que não gera texto e responde perguntas tipadas (`noul`, `choice`, `score`, `box`) com probabilidades. O "prompt" de um modelo desses é a **definição** da pergunta: o texto, os nomes das opções, as descrições, a ordem e o estado enviado. É isso que esta seção propõe medir e melhorar.

### 4.1 Estado atual, conferido no código

- **Default:** `liquid/d1.3-ultra`, em fonte única (`DECISION_MODEL_DEFAULT`, `src/engine/judgeEngine.ts`), desde `d1c21d6` (2026-12-12). Vale para `compare`, `vary` e `train`, no julgamento por referência, no listwise e nas ordens de duelo. O pedido de torná-lo o juiz default já está atendido; o que falta é medi-lo (A11).
- **Como julga:** uma requisição por resposta. O estado leva `tarefa`, `contexto`, `rubrica`, `referencia` e `resposta_candidato`. A pergunta `verdict` é um `choice` com as opções `resolve`, `parcial` e `nao`, cada uma com `what` e `not_for`. Até 6 linhas de checklist da rubrica viram perguntas `noul` de diagnóstico, na mesma requisição (`src/decisionJudge.ts`; desligáveis com `judging.decision.rubricQuestions: false`).
- **Quem decide:** o veredito é a opção declarada pelo modelo, nunca o argmax. As bandas leem o `confidence`: `auto` a partir de 0,90, `hitl` a partir de 0,50, `abstain` abaixo. São defaults ajustáveis só à mão (`judging.decision.autoBand` e `hitlBand`), iguais para qualquer modelo e sem calibração. Fora de `auto`, a célula escala para o painel LLM (`judgeModelIds`).
- **Com rótulo:** cenário com `expected` não chama juiz nenhum, e os duelos dele se decidem sem LLM.
- **Custo previsto:** `src/estimate.ts` não conhece o juiz de decisão nem o rótulo. Cobra o painel LLM em toda célula (A15).

### 4.2 O que os dados gravados mostram

Medido em 2026-12-14, só leitura, nos records de `~/.prompt-builder/runs`.

| Medida | Valor |
|---|---|
| Runs com juiz de decisão | 69, de 2026-11-01 a 2026-12-12, todas com o motor anterior (JEV, da TypeSafe; `typesafe/jev-1.13` na data da troca) |
| Células julgadas | 1.484, em 490 etapas |
| Decididas pelo modelo de decisão (banda `auto`) | 536 (36%) |
| Escaladas ao painel LLM | 948 (64%): 622 em `hitl`, 324 em `abstain`, 2 falhas |
| Escaladas com veredito declarado em que o painel respondeu | 897; o painel manteve o declarado em 597 (67%): 71% em `hitl`, 57% em `abstain` |
| Trocas de veredito pelo painel | 300, das quais 249 (83%) foram `parcial` → `resolve` |
| Escaladas sem resposta do painel | 49; ficou o veredito declarado |
| Falhas do modelo de decisão | 2; o painel julgou sozinho |

Três leituras:

1. **A economia do juiz de decisão foi parcial.** Duas em cada três células pagaram também o painel LLM.
2. **A divergência está na fronteira `parcial` / `resolve`.** Sem rótulo não dá para dizer quem acerta. A literatura registra leniência em juízes LLM: quando incertos, quatro juízes disseram "correto" com probabilidade de 0,74 a 0,99 ([arXiv 2406.12624](https://arxiv.org/abs/2406.12624)).
3. **Esses números são do modelo antigo.** O default novo não tem nenhuma medição nesta máquina.

### 4.3 Achados no contrato do juiz

| # | Achado | Onde | Tratamento |
|---|---|---|---|
| C1 | A chave de veredito `nao` está na lista de chaves polarizadas que o lint do próprio modo de decisões condena: "a chave é lida pelo modelo e domina a rubrica". O modo de decisões já tem o remédio (`keyMap`); o juiz não usa | `POLARIZED_KEYS`, `src/engine/jev/lint.ts` | hipótese H1 |
| C2 | `untrusted: true` no estado do juiz não chega ao modelo. O campo é declarado e nenhum código o lê: `projectState` só copia `from`, `as` e `maxChars`. A resposta do candidato segue sem nenhuma marca de dado não confiável | `src/engine/jev/wire.ts:121` | J1 torna explícito; hipótese H2 |
| C3 | Os defaults de banda (0,90 e 0,50) são os mesmos para qualquer modelo, mas `confidence` é definido por fornecedor: na TypeSafe é concentração, `(p_max − 1/n) / (1 − 1/n)`; no Google é a probabilidade da opção mais provável | `DECISION_JUDGE_BANDS_DEFAULT`; [TypeSafe](https://docs.typesafe.ai/confidence.md), [Google](https://aistudio.google.com/docs/decisions-api.md) | J7 |
| C4 | Resposta `type: "refusal"` entra como inválida genérica. Escala, o que é seguro, mas não é contada à parte | `src/engine/jev/wire.ts`, `src/decisionJudge.ts` | J1 |
| C5 | As perguntas de checklist vão na mesma requisição do veredito: dá para desligá-las, não para separá-las. Pelo menos um fornecedor documenta que as perguntas se influenciam: no Decider, agrupar perguntas mudou notas de −4,8 a +11,3 pontos | `buildDecisionJudgeSpec`; [cartão do Decider](https://huggingface.co/perplexity-ai/pplx-decider-v1.2) | hipótese H5 |
| C6 | A ordem das opções é fixa. O Jev tende à primeira opção e o Google ordena as chaves alfabeticamente antes de avaliar | [TypeSafe](https://docs.typesafe.ai/go/jaggedness.md), [Google](https://aistudio.google.com/docs/decisions-api.md) | hipótese H3 |
| C7 | Em área LGPD sensível o juiz de decisão cai para o painel LLM, porque o allowlist do produto é gerado só do catálogo de chat (snapshot de 2026-09-27). O catálogo público de ZDR lista `liquid/d1.3-ultra` | `scripts/gen-lgpd-allowlist.mjs`; `GET /api/v1/endpoints/zdr` | J9 |
| C8 | A estimativa de custo cobra o painel LLM em toda célula: não tem ramo para o juiz de decisão nem para cenário com rótulo | `src/estimate.ts` (julgamento por `judgeModelIds`) | F6 |

### 4.4 O que a pesquisa externa diz

| Afirmação | Fonte |
|---|---|
| `liquid/d1.3-ultra` é o 1º de 7 no Pydantic AI Decision Combined (89,5% em 10 benchmarks) e o 2º no Artificial Analysis Decision Index (76,4; o 1º, Drex Max v2, com 76,9) | [Pydantic](https://pydantic.dev/models/benchmarks/pydantic_ai_decision/), [Artificial Analysis](https://artificialanalysis.ai/evaluations/artificial-analysis-decision-index) |
| No mesmo índice, o LLM Claude Haiku 5.5 marca 76,5 a US$ 6.218 por milhão de tarefas; o `d1.3-ultra` custa US$ 133 | Artificial Analysis, mesma página |
| Modelos de decisão calibram melhor que juízes LLM em comparação pareada: ECE de 0,019 a 0,030 nos melhores contra 0,038 a 0,087. Com referência, 11 modelos chegam a 90,3% a 93,4% no JudgeBench | [arXiv 2611.00505](https://arxiv.org/abs/2611.00505) (anterior ao `d1.3-ultra`) |
| Cascata para LLM barato rende pouco: juízes LLM da faixa *flash* custam de 16 a 357 vezes mais, repetem mais de 85% dos seus erros mais confiantes e a cascata ganhou no máximo 2,7 pontos | [arXiv 2609.29769](https://arxiv.org/abs/2609.29769) |
| Um juiz de decisão com ECE de até 0,062 ainda escalou de 92% a 100% dos itens na cascata por confiança | [arXiv 2610.07177](https://arxiv.org/abs/2610.07177) (resumo) |
| Uma nota injetada troca de 0% a 4,7% dos vereditos em 5 modelos de decisão e de 16,7% a 49% em 9 (Jev 1.14: 23,3%) | [arXiv 2611.00505](https://arxiv.org/abs/2611.00505) |
| Júri de 3 modelos menores com voto majoritário superou o GPT-4 em kappa com humanos, a um custo 7 a 8 vezes menor | [arXiv 2404.18796](https://arxiv.org/abs/2404.18796) |
| Contraponto: 9 juízes de 7 famílias valeram cerca de 2 votos independentes, e o melhor juiz isolado empatou ou venceu o painel nos 4 conjuntos | [arXiv 2605.29800](https://arxiv.org/abs/2605.29800) |
| Limiar fixo não é garantia: um limiar de 1 − α sem calibração cumpriu a meta em 0,1% das execuções; calibrado com rótulos humanos, em 91% | [arXiv 2407.18370](https://arxiv.org/abs/2407.18370) |
| A referência pesa mais que o juiz: kappa com especialistas de 0,69 com referência humana, 0,46 sem referência e 0,21 com referência errada | [arXiv 2503.05061](https://arxiv.org/abs/2503.05061) |
| Por critério de rubrica, binário concordou mais com pessoas que ternário (macro-F1 de 0,72 a 0,76 contra 0,53 a 0,57); rubricas expandidas por LLM perderam de 15% a 20% | [arXiv 2511.07685](https://arxiv.org/abs/2511.07685) |
| Guia de escrita: um julgamento por pergunta; "A question is not an LLM prompt"; o nome da opção é enviado ao modelo e a chave da pergunta não; nomes posicionais enviesam; `confidence` "is rarely the right gate" | [skill do OpenRouter](https://github.com/OpenRouterTeam/skills/blob/main/skills/openrouter-decisions/references/question-design.md) |
| Limites verificados no Jev 1.13: perguntas de presença ignoram negação; contagem, aritmética e datas falham; estado irrelevante reduz o acerto; texto injetado move a resposta | [limites dos modelos de decisão](https://github.com/OpenRouterTeam/skills/blob/main/skills/openrouter-decisions/references/decision-model-limits.md) |

Duas consequências para o desenho:

- **A cascata atual precisa provar que compensa.** O produto escala 64% das células para LLMs da faixa *flash*, que é o arranjo que a literatura mediu como caro e de pouco ganho. A J5 mede, com rótulo, o juiz sozinho contra a cascata.
- **O júri é hipótese, não certeza.** Vale medir porque é barato, mas a evidência é mista. Ele só entra num perfil se superar o juiz único no banco do juiz.

### 4.5 Candidatos ao júri de modelos de decisão

Catálogo lido em 2026-12-14: 48 entradas de decisão no OpenRouter (41 modelos e 7 apelidos `~…-latest`), 31 com endpoint ZDR. A tabela traz só os que têm pontuação independente. Preço em US$ por milhão de tokens de entrada; a saída é gratuita em todos.

| Modelo | Base | Preço | Contexto | Pydantic AI | Artificial Analysis (índice / Brier) | ZDR | Papel proposto |
|---|---|---|---|---|---|---|---|
| `liquid/d1.3-ultra` | Liquid, pesos fechados | 0,042 | 65 mil | 89,5% | 76,4 / 0,148 | sim | default e 1º jurado |
| `baseten/bison-1` | Gemma-4-31B, pesos abertos | 0,10 | 135 mil | sem dado | 75,9 / 0,141 | sim | 2º jurado |
| `cloudflare/clef-2` | pesos abertos, Apache-2.0 | 0,24 | 65 mil | 83,6% | sem dado | sim | 3º jurado |
| `google/gemini-decision-1` | Google | 0,10 | 262 mil | 84,1% | 66,0 / 0,175 | não | reserva, fora de área sensível |
| `perplexity/pplx-decider-v1.3:free` | Qwen3.8-27B (cartão da v1.2) | grátis | 262 mil | 85,3% | 70,4 / 0,180 | sim | reserva: 20 requisições por minuto |
| `microsoft/microsoft-decision-1.1` | Gemma 4 26B | 0,042 | 32 mil | 80,3% | 67,8 / 0,160 | sim | reserva: mesma família do Bison |
| `typesafe/jev-1.14` | TypeSafe | 0,042 | 262 mil | 81,9% | 66,2 / 0,187 | sim | só por escolha do usuário |
| `openai/gpt-6-luna-decisions` | OpenAI | 0,10 | 1,05 milhão | 76,5% | 60,2 / 0,186 | sim, com retenção de segurança | não recomendado |
| `nace-ai/drex-max` | Nace | 0,06 | 262 mil | sem dado | 76,9 / 0,132 | sim | excluído: sai do ar em 2026-12-19 |

**Júri proposto para medir: `liquid/d1.3-ultra` + `baseten/bison-1` + `cloudflare/clef-2`.** São três fornecedores e três bases diferentes, o que reduz erro correlacionado. Os três têm endpoint ZDR, são pagos (sem o limite de 20 requisições por minuto dos gratuitos) e têm id de snapshot. Somados custam US$ 0,38 por milhão de tokens, 9 vezes o juiz único. Supondo 1.500 tokens por célula, mil células custam cerca de US$ 0,06 com o juiz único e US$ 0,57 com o júri; o valor real sai de `usage.cost`.

Riscos a medir por candidato antes de adotar:

- **Bison 1** declara `language: en` no cartão ([Hugging Face](https://huggingface.co/baselabs/bison-1)). O produto julga conteúdo em PT-BR.
- **Clef e Clef Flash** leem só cerca de 2.000 tokens do texto do estado e descartam o resto sem erro ([guia multimodal](https://openrouter.ai/docs/guides/community/multimodal-decisions.md)). Não achei confirmação de que o Clef 2 herde ou não o corte.
- **Jev 1.14** entra em modo de contexto longo, mais lento e menos preciso, acima de cerca de 32.000 bytes de texto ([guia do Jev](https://openrouter.ai/docs/guides/community/jev.md)).
- **Limite de perguntas por requisição** varia: 16 no Drex, 64 no Clef 2, 128 no Liquid, 1.000 no Google. O juiz envia de 1 a 7.

O JEV saiu do produto de propósito (`d1c21d6`); por isso fica fora do júri recomendado e disponível só por escolha explícita.

### 4.6 Hipóteses para a definição do juiz

Cada hipótese é uma variante da definição, medida na J5 contra o default no mesmo conjunto rotulado. Nenhuma vira default sem ganhar no split `holdout` do banco do juiz.

| # | Hipótese | Motivo | O que medir |
|---|---|---|---|
| H1 | Chaves conceituais (`atende_plenamente`, `atende_em_parte`, `nao_atende`) mapeadas de volta para `resolve`, `parcial` e `nao` por `keyMap` | C1; segundo a OpenAI, mudar só o `value` de uma opção pode mudar o resultado ([guia](https://developers.openai.com/api/docs/guides/decisions.md)) | acerto e matriz de confusão |
| H2 | Frase de dado não confiável nas `instructions` da pergunta, no padrão da doc oficial | C2; injeção troca até 49% dos vereditos em alguns modelos | taxa de troca sob injeção plantada |
| H3 | Ordem das opções: as 3 rotações | C6 | distribuição de vereditos por ordem |
| H4 | Andaime da pergunta em inglês, com o conteúdo no idioma original | nenhum fornecedor orienta sobre português; o Bison declara só inglês | acerto por idioma do andaime |
| H5 | Veredito sozinho, sem checklist na requisição (`rubricQuestions: false`, que já existe). Se ganhar, o checklist passa a ir em requisição separada (J7) | C5 | acerto do veredito com e sem o checklist |
| H6 | Veredito derivado de duas perguntas binárias: "alcança plenamente o resultado?" e "acerta o essencial?" | binário concordou mais com pessoas que ternário; evidência mista | acerto na fronteira `parcial` / `resolve` |
| H7 | Estado enxuto: só os campos que a rubrica usa, referência antes da resposta | estado irrelevante reduz o acerto (limites do Jev 1.13) | acerto com estado curto e completo |
| H8 | Âncoras: um exemplo curto por opção, com classes balanceadas e ordem controlada | exemplos curtos somaram 3% a 4% ([arXiv 2511.07685](https://arxiv.org/abs/2511.07685)); few-shot tem viés de ordem e de rótulo majoritário ([arXiv 2102.09690](https://arxiv.org/abs/2102.09690)) | acerto e viés por classe |
| H9 | Pergunta `score` ordinal de 3 níveis no lugar do `choice` | o `choice` ignora que `parcial` fica entre as outras duas | acerto e calibração |

O modo `decisions` já lista operadores para parte dessas hipóteses, hoje marcados como adiados: `rename_key` (H1), `translate_spec` (H4) e `project_state` (H7). A J4 escreve o núcleo determinístico de cada um e a J10 os liga no treino de qualquer pergunta do usuário. H6 e H9 mudam o tipo da pergunta e por isso ficam só no juiz.

### 4.7 Ordem de adoção

1. **J1** deixa o contrato explícito sem mudar veredito nenhum.
2. **J2** monta o conjunto rotulado e **J3** transforma a definição em artefato versionado.
3. **J4** implementa as hipóteses; **J5** mede tudo, com portão humano de orçamento.
4. **J6** e **J7** entregam júri e bandas calibradas, ligados só onde a J5 mostrou ganho.
5. **J8** mantém a medição em toda run com rótulo.
6. **J9** libera o juiz de decisão em área LGPD sensível. Fora desta trilha, a **F6** corrige a estimativa de custo do juiz (C8).

Conjuntos públicos podem complementar o banco do juiz: JudgeBench (350 + 270 pares, MIT), LLMBar (419 pares, MIT), Feedback Collection (100 mil respostas com rubrica e referência, CC-BY-4.0) e, em português, BLUEX v2 (919 subquestões com referência e critérios, CC-BY-4.0; [arXiv 2606.22723](https://arxiv.org/abs/2606.22723)). A licença de cada um precisa ser conferida antes do uso, e o dado não entra no pacote.

## 5. DAG e paralelização

### 5.1 Grafo

As tasks de uma mesma onda rodam em paralelo, uma por agente e por worktree. Uma onda só começa quando as dependências de cada task dela já estão em `main`. O diagrama omite arestas transitivas; a tabela de §5.2 é a referência.

```mermaid
flowchart LR
  subgraph O0["Onda 0"]
    F1["F1 laboratório do gate"]
    F2["F2 contrato de config"]
    F5["F5 blocos no orquestrador"]
    F6["F6 estimativa fiel"]
    D1["D1 importar dados reais"]
    J1["J1 contrato do juiz explícito"]
    J2["J2 banco do juiz"]
    J9["J9 ZDR para decisões"]
    V1["V1 banco com efeito plantado"]
  end
  subgraph O1["Onda 1"]
    F3["F3 ruído medido"]
    F4["F4 costuras do treinador"]
    D2["D2 centenas de cenários"]
    J3["J3 definição versionada"]
  end
  subgraph O2["Onda 2"]
    E2["E2 gate sequencial"]
    D3["D3 armazenamento"]
    D5["D5 rótulos suspeitos"]
    P1["P1 exemplos otimizados"]
    P2["P2 proponente de falhas"]
    J4["J4 hipóteses do juiz"]
    J6["J6 júri"]
    V2["V2 primeiro caso real"]
  end
  subgraph O3["Onda 3"]
    D4["D4 holdout pinado"]
    E1["E1 perfis de rigor"]
    E3["E3 corrida de candidatos"]
    J5["J5 medir e treinar o juiz"]
    J8["J8 auditoria do juiz"]
    J10["J10 treino de decisões"]
    W1["W1 SPA em escala"]
  end
  subgraph O4["Onda 4"]
    D6["D6 sessão retomável"]
    E4["E4 repetições"]
    E5["E5 ouro parcial"]
    E6["E6 compare com incerteza"]
    J7["J7 bandas calibradas"]
    P3["P3 pool de Pareto"]
    P4["P4 alocação adaptativa"]
    V5["V5 orçamento igual"]
  end
  subgraph O5["Onda 5"]
    V3["V3 relatórios"]
    W2["W2 SPA: rigor e júri"]
  end
  subgraph O6["Onda 6"]
    V4["V4 docs e skill"]
  end

  F1 --> F3
  F2 --> F3
  F2 --> F4
  F5 --> F4
  V1 --> F4
  F2 --> D2
  F5 --> D2
  F6 --> D2
  J1 --> J3
  F1 --> E2
  F4 --> E2
  D2 --> D3
  D2 --> D5
  F4 --> P1
  F4 --> P2
  J3 --> J4
  J3 --> J6
  F6 --> J6
  F1 --> V2
  D1 --> V2
  D2 --> V2
  V1 --> V2
  D1 --> D4
  E2 --> D4
  F3 --> E1
  D2 --> E1
  E2 --> E1
  E2 --> E3
  J2 --> J5
  J4 --> J5
  J6 --> J8
  D3 --> J8
  J4 --> J10
  E2 --> J10
  D3 --> W1
  D4 --> D6
  F3 --> E4
  J8 --> E4
  D1 --> E5
  J8 --> E5
  E1 --> E6
  J5 --> J7
  J8 --> J7
  E1 --> P3
  P2 --> P3
  P1 --> P4
  P2 --> P4
  E3 --> P4
  E1 --> W2
  E4 --> W2
  J6 --> W2
  W1 --> W2
  V2 --> V5
  E1 --> V5
  E3 --> V5
  P1 --> V5
  P2 --> V5
  D4 --> V3
  D5 --> V3
  E4 --> V3
  E5 --> V3
  E6 --> V3
  J7 --> V3
  V3 --> V4
  V5 --> V4
  W2 --> V4
  D6 --> V4
  P3 --> V4
  P4 --> V4
  J9 --> V4
  J10 --> V4
```

### 5.2 Tabela de tasks

Tamanho: P até 1 dia de agente, M de 1 a 3, G acima disso.

| ID | Task | Onda | Depende de | Tam. | Gasto real | Zona de conflito |
|---|---|---|---|---|---|---|
| F1 | Laboratório do gate em escala | 0 | nenhuma | M | não | nenhuma |
| F2 | Contrato de configuração v2 | 0 | nenhuma | M | não | Z-CONF |
| F5 | Orquestrador em blocos com gancho de parada | 0 | nenhuma | G | não | Z-ORCH |
| F6 | Estimativa de custo fiel ao rótulo e ao juiz de decisão | 0 | nenhuma | M | não | Z-EST, Z-POLICY |
| D1 | Importação de dados reais na biblioteca | 0 | nenhuma | M | não | Z-JEV (`dataset`) |
| J1 | Contrato do juiz explícito | 0 | nenhuma | P | não | Z-JUDGE, Z-JEV |
| J2 | Banco do juiz | 0 | nenhuma | G | não | nenhuma |
| J9 | ZDR para modelos de decisão | 0 | nenhuma | P | não | Z-DOCS (`decisions.md`) |
| V1 | Banco do otimizador com efeito plantado | 0 | nenhuma | M | não | nenhuma |
| F3 | Ruído medido | 1 | F1, F2 | M | só no piloto do usuário | nenhuma |
| F4 | Costuras do treinador | 1 | F2, F5, V1 | G | não | Z-TRAIN |
| D2 | Centenas de cenários ancorados como contrato | 1 | F2, F5, F6 | G | não | Z-ORCH, Z-CONF |
| J3 | Definição versionada do juiz | 1 | J1 | M | não | Z-JUDGE |
| E2 | Gate sequencial com paradas pré-registradas | 2 | F1, F4 | G | não | Z-TRAIN |
| D3 | Armazenamento de runs grandes | 2 | D2 | M | não | Z-STORE, Z-ORCH |
| D5 | Auditoria de rótulos suspeitos | 2 | D2 | P | não | nenhuma |
| P1 | Exemplos reais otimizados | 2 | F4 | M | não | nenhuma |
| P2 | Proponente sobre o conjunto de falhas | 2 | F4 | G | não | nenhuma |
| J4 | Hipóteses de definição do juiz | 2 | J3 | M | não | Z-JEV |
| J6 | Júri de modelos de decisão | 2 | J3, F6 | M | não | Z-JUDGE, Z-EST |
| V2 | Primeiro caso real | 2 | F1, F6, D1, D2, V1 | M | **sim** | nenhuma |
| D4 | Splits pinados e livro-razão do holdout | 3 | D1, E2 | M | não | Z-TRAIN |
| E1 | Perfis de rigor e planejador | 3 | F3, D2, E2 | M | não | Z-DECISION |
| E3 | Corrida de candidatos | 3 | E2 | M | não | Z-POLICY |
| J5 | Medir e treinar o juiz | 3 | J2, J4 | M | **sim** | nenhuma |
| J8 | Auditoria contínua do juiz | 3 | J6, D3 | M | não | Z-JUDGE, Z-ORCH, Z-EST |
| J10 | Treino de decisões mais forte | 3 | J4, E2 | M | não | Z-JEV, Z-DOCS (`decisions.md`) |
| W1 | SPA em escala | 3 | D3 | M | não | Z-WEB |
| D6 | Sessão de treino retomável | 4 | F4, D4 | G | não | Z-TRAIN |
| E4 | Repetições por cenário em `train` e `vary` | 4 | F3, J8 | M | não | Z-ORCH, Z-EST |
| E5 | Estimador com ouro parcial | 4 | D1, J8 | M | não | nenhuma |
| E6 | `compare` e `vary` com incerteza e parada | 4 | E1, E2 | M | não | nenhuma |
| J7 | Bandas calibradas por modelo e definição | 4 | J5, J6, J8 | M | não | Z-JUDGE |
| P3 | Pool de Pareto em escala | 4 | E1, P2 | P | não | nenhuma |
| P4 | Alocação adaptativa de técnicas | 4 | P1, P2, E3 | M | não | Z-POLICY |
| V5 | Orçamento igual contra seleção ingênua | 4 | V2, E1, E3, P1, P2 | M | opcional | nenhuma |
| V3 | Relatórios | 5 | D4, D5, E1, E4, E5, E6, J7, J8 | M | não | Z-REPORT |
| W2 | SPA: rigor, plano e júri | 5 | E1, E4, J6, W1 | M | não | Z-WEB |
| V4 | Docs, skill e exemplos | 6 | todas | M | não | Z-DOCS |

Largura por onda: 9, 4, 8, 7, 8, 2 e 1 agentes. Um dos caminhos mais longos é F5 → F4 → E2 → E1 → E6 → V3 → V4.

### 5.3 Regras de paralelização

1. **Um agente, uma task, um worktree, um PR.** Branch `feat/<id>-<slug>` a partir de `main`.
2. **Ordem de merge dentro da onda:** primeiro as tasks com zona de conflito, depois as demais. Quem fica para trás sincroniza com `git merge origin/main`, nunca com rebase.
3. **Uma task por zona de cada vez.** A tabela já garante isso: duas tasks da mesma zona nunca caem na mesma onda, salvo quando tocam arquivos diferentes dela (indicado em §5.4).
4. **Arquivos de registro são acréscimo de linha.** Conflito neles se resolve aceitando os dois lados: `src/cli/index.ts` (comandos), `test/engine-sync.test.ts` (classificação), `agent-docs/index.json` (tópicos), `src/engine/featureGate.ts` (cada task apaga a própria linha), `web/src/arenaForm.ts` (`ARENA_FIELD_HANDLING`), a tabela de flags de `src/cli/commands/run.ts`, os anexos de config (`agent-docs/rigor.md` e `agent-docs/judge.md`, uma seção por task) e os três arquivos de tipos quando o acréscimo é campo opcional de record. Duas liberações na mesma onda que caem no mesmo objeto do schema (por exemplo `training.candidates`, pela P1 e pela P2) se juntam à mão no mesmo objeto.
5. **Arquivos gerados se regeneram, não se mesclam à mão:** `scripts/tarball-allowlist.json` (`node scripts/tarball-gate.mjs --update`) e `scripts/docs-lint.help.json` (`npx tsx scripts/docs-lint.ts --update-help`).
6. **Task que para num portão humano não bloqueia a onda.** As demais seguem; a que parou fica com o PR aberto e a pergunta escrita.
7. **Uma task só fecha com os critérios de aceite marcados e a saída dos testes colada no PR.** Critério não atendido é dito com todas as letras.

### 5.4 Zonas de conflito

| Zona | Arquivos | Sequência |
|---|---|---|
| Z-CONF | `src/types.ts`, `web/src/engine/types.ts`, `web/src/api.ts`, `src/runConfigSchema.ts`, `src/configFile.ts`, `web/src/engine/configFile.ts`, `src/arenaConfig.ts`, `src/configKeys.ts`, flags em `src/cli/commands/run.ts`, `src/normalize.ts` | F2 reserva todos os nomes de uma vez (tipos, tabela de pendências, whitelists). Depois, cada task só libera o próprio campo, pela receita de §6. A D2 também troca o teto de `stages`, `scenarios[]`, `customStages` e `scenarioSeed` |
| Z-ORCH | `src/orchestrator.ts`, `web/src/engine/orchestrator.ts` | F5 → D2 → D3 → J8 → E4 |
| Z-TRAIN | `src/trainer.ts`, `web/src/engine/trainer.ts` | F2 (só `variationConfigFrom`) → F4 → E2 → D4 → D6 |
| Z-JUDGE | `src/decisionJudge.ts` | J1 → J3 → J6 → J8 → J7 |
| Z-JEV | `src/engine/jev/*`, por arquivo | onda 0: J1 (`wire`, `lint`, `scoring`) e D1 (`dataset`); depois J4 (`transforms`, novo) → J10 (`train`, `techniques`, `rewriter`, `config`, `types`) |
| Z-POLICY | `src/engine/trainingPolicy.ts` | F6 (só a costura do teto de variantes) → E3 → P4 |
| Z-DECISION | `src/engine/sessionDecision.ts` | só E1 |
| Z-STORE | `src/storage.ts`, `web/src/engine/storage.ts`, `web/src/idb.ts`, `src/runArtifact.ts` | só D3 |
| Z-EST | `src/estimate.ts` (fonte única; a web é shim) | F6 → J6 → J8 → E4 |
| Z-REPORT | `src/engine/sessionReport.ts`, `src/engine/sessionReportHtml.ts` | só V3. Antes dela, as tasks gravam o dado no record e no `--json` |
| Z-WEB | `web/src/pages/NewRun.tsx`, `web/src/components/GuidedSetup.tsx`, `web/src/newRunRules.ts`, telas de run e de lista | W1 → W2 |
| Z-DOCS | `agent-docs/*`, `skills/prompt-builder/*`, `README.md`, `GUIA.md` | tópico novo em arquivo novo (`rigor.md` nasce na D2, `judge.md` na J3); `decisions.md`: J9 → J10; a revisão geral é da V4 |

### 5.5 Portões humanos

| # | Quando | O que o dono decide |
|---|---|---|
| G1 | antes de mesclar a F2 | os nomes públicos dos campos e das flags, que viram contrato |
| G2 | J5, depois do `--dry-run` | orçamento, lista de modelos de decisão a medir e o envio do banco do juiz a esses endpoints |
| G3 | V2, antes de importar | qual conjunto real usar, a área LGPD dele, o modelo sob teste, o orçamento, o teto diário e a aprovação em lote dos itens |
| G4 | depois da J5 e da J7 | qualquer troca de default que altere números: definição nova do juiz, júri num perfil, bandas calibradas |
| G5 | J2 e J7 | rótulos humanos da camada de calibração. Nunca são gerados por IA |
| G6 | V5, se for rodar o caso real | orçamento |

A E3 tem um portão de evidência, não humano: a corrida só liga se passar nos três limiares do laboratório.

## 6. Contrato comum de execução

Todo prompt de §7 começa mandando seguir este contrato. Ele resume as regras de `CLAUDE.md` que mais quebram quando esquecidas.

**Antes de começar**

1. `python3 .agents/prompt-builder-coala-agent-skill/scripts/coala.py recall "<a task>" --budget 1500`. A memória é ponto de entrada; o código é a verdade.
2. `npm install && npm run setup`. O install da raiz não instala o `web/`.
3. `npm test` verde antes de mexer. Anote o resultado.
4. Branch `feat/<id>-<slug>` a partir de `main` atualizado. `main` não recebe push.

**Código**

5. Backend é ESM NodeNext: import relativo termina em `.js`.
6. Dado estático se lê por `PKG_DATA_DIR` (`src/paths.ts`), nunca por `process.cwd()`.
7. Tipos de domínio vivem em três arquivos: `src/types.ts`, `web/src/engine/types.ts` e `web/src/api.ts`.
8. Campo novo em `RunConfigBase` ou `RunRecord`: confira `normalizeRunRecord` (`src/normalize.ts`) e `variationConfigFrom` (`src/trainer.ts` e o espelho web). Os dois engolem campo em silêncio.
9. Lógica pura nova vai em `src/engine/`. A SPA recebe por shim em `web/src/engine/`; par *mirror* se edita nos dois lados; módulo novo se classifica em `test/engine-sync.test.ts`.
10. LLM só por `chatCompletion` ou `chatCompletionStream`; decisão só por `decide()`. Nada de fetch solto nem limite de concorrência local.
11. Todo `catch` que degrada começa com `if (isControlSignal(err)) throw err`.
12. Competidores e julgamento são um grupo atômico para o orçamento. Etapa cortada é `incomplete` e fica fora do placar.
13. `console.log` do motor vai para o stderr. No CLI, stdout é payload.
14. NDJSON nunca transmite `RunEvent` cru: mapeie em `src/cli/ndjson.ts`.
15. Mensagens, comentários e docs em PT-BR.

**Dinheiro e dados**

16. Nenhuma task gasta crédito real, salvo as marcadas "Gasto real: sim", que param no portão humano depois do `--dry-run`. O teto diário da máquina (US$ 20 por default) só muda por decisão do dono (`limits set --daily`).
17. Testes usam `test/fakeOpenRouter.ts`. Não leia `.env`, a key do usuário nem `~/.prompt-builder` em teste: use fixture e `setDataDir`.
18. Tudo que gasta aparece no `--dry-run`, com as mesmas flags da run.
19. Nunca gere rótulo humano com IA. Nunca commite dado do usuário.

**Default e campos**

20. Sem o campo novo, o comportamento é o de `main`, byte a byte. Prove com teste dourado.
21. Mudança que altera números entra no hash do contrato e sai como mudança incompatível no changeset.
22. Liberar um campo reservado pela F2 segue sempre a mesma receita: (a) schema zod nos dois parsers de arquivo e, se for campo de run, em `src/runConfigSchema.ts`; (b) apagar a linha do campo em `PENDING_FEATURES` (`src/engine/featureGate.ts`); (c) documentar a chave no anexo de config, listado em `CONFIG_DOC_ANNEXES`: `agent-docs/rigor.md` para `rigor`, `sampling`, `scenarios.sample` e `training`; `agent-docs/judge.md` para `judging.decision`; (d) classificar o campo em `ARENA_FIELD_HANDLING` (`web/src/arenaForm.ts`) como `json-only` até a tela ganhar o controle; (e) tirar a flag do oculto e regenerar o snapshot de ajuda.
23. Campo novo de record é opcional e aditivo: entra nos três arquivos de tipos pela task dona e precisa sobreviver a `normalizeRunRecord`.

**Docs**

24. Cada `agent-docs/*.md` tem no máximo 20 KiB. `agent-docs/config.md` tem exatamente 20.480 bytes, o teto testado: não cresce. Assunto novo vai em arquivo novo e em `agent-docs/index.json`.
25. O corpo de `skills/prompt-builder/SKILL.md` tem no máximo 2.048 bytes.
26. Todo exemplo de `compare`, `vary` ou `train` nas docs passa no pré-voo com o `--budget` escrito (`test/docs-run-examples.test.ts`).

**Interface (tasks W)**

27. Tailwind v4, shadcn e Motion UI, com classe semântica. Consulte o catálogo do Motion UI antes de escrever JSX. Edite em wrapper, nunca em `components/motion-ui/` nem em `components/ui/`. React 19.
28. Token de veredito é dado: mexeu, meça o contraste AA em 13 px nos dois temas.

**Entrega**

29. `npx tsc -p tsconfig.json --noEmit`, `cd web && npx tsc -b` e `npm test` verdes.
30. Arquivo novo no pacote: `npm run build && node scripts/tarball-gate.mjs --update`. Módulo novo no TOPO de `src/` também entra à mão em `files` do `package.json`; em subpasta (`src/engine/`, `src/cli/`) o glob já cobre.
31. Um changeset em `.changeset/<slug>.md`.
32. Commits Convencionais em PT, com até 72 caracteres. Nunca `--no-verify`.
33. PR com título Convencional, check `build` verde e squash merge. Merge, nunca rebase; sem force-push.
34. No PR: o que mudou, a saída dos testes, o que não foi feito e por quê.
35. No fim, grave na memória CoALA só o que for durável e não estiver no código.

## 7. Tasks

Cada task tem o mesmo formato: um cabeçalho com onda, dependências, tamanho e zona de conflito; o **prompt** para o agente; os **critérios de aceite**; os **cenários de teste**. Os critérios e os cenários fazem parte do prompt: entregue ao agente a seção inteira da task, junto com §6.

Para extrair uma task:

```bash
task() { awk -v id="$1" '$0 ~ "^#### "id" · "{f=1; print; next} f && /^(##|###|####) /{exit} f' ROADMAP.md; }
task E2   # imprime a seção inteira da E2
```

### Trilha F: fundação

#### F1 · Laboratório do gate em escala

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 0 | nenhuma | M | não | nenhuma |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Estender o harness de simulação que já existe para o regime novo (n até 1.600,
paradas intermediárias, eliminação de candidatos, K até 24). Ele passa a ser o
árbitro de toda regra estatística deste roadmap.

CONTEXTO
- `npm run stats:sim` usa `scripts/stats-sim-core.ts`, que chama o `pickWinner`
  REAL. A grade atual é n 5–50 × K 1–8. `test/stats-sim.test.ts` roda a versão
  reduzida; `test/training-session-sim.test.ts` simula a sessão inteira (gate →
  re-avaliação limpa → paciência → holdout).
- A tabela de §1 do ROADMAP saiu de um script avulso com estes parâmetros:
  vereditos binários, acerto médio da base 79%, troca de 6,4% dos vereditos
  entre execuções do mesmo prompt, K = 3 (1 variante com efeito + 2 nulas),
  holdout 0,3, 1.000 ensaios por célula.

FAÇA
1. Leia os três arquivos e reaproveite o núcleo. Não crie um segundo harness.
   O código novo (gerador de sessão, `GateDesign`, métricas) fica em
   `src/engine/gateLab/`, puro e sem dependência de teste: o planejador da E1
   vai chamá-lo em tempo de execução. `scripts/stats-sim-core.ts` importa dali.
2. Acrescente um gerador de sessão com parâmetros explícitos: n, holdoutRatio,
   K, nº de variantes com efeito, deltaPp, acerto da base, taxa de troca
   teste-reteste, vereditos binários ou ternários.
3. Defina a interface `GateDesign`: recebe as notas reveladas cenário a cenário,
   devolve decisão, n usado e p reportado. Implemente o desenho de hoje
   (`fixed-n`) sobre o código real: `pickWinner`, `reevalDecision`,
   `pairedSignificance`, `splitHoldout`.
4. Métricas por célula: P(passa no gate), P(passa na re-avaliação),
   P(validado em holdout), promoção falsa sob H0, n médio usado e viés do ganho
   reportado (reportado − verdadeiro).
5. Grave a grade de referência em `test/fixtures/gate-lab-baseline.json`, crie
   `npm run gate:lab` (grade completa) e `test/gate-lab.test.ts` (grade
   reduzida, determinística, abaixo de 20 s).

NÃO FAÇA
Não altere `src/rank.ts`, `src/engine/bestOfK.ts` nem o comportamento do treino.
~~~

**Critérios de aceite**

- [ ] `fixed-n` reproduz a tabela de §1 dentro de ±3 pp por célula, com 2.000 ensaios.
- [ ] Sob H0, a promoção falsa no gate fica em 5% ou menos, somada a margem de Monte Carlo documentada, em toda célula.
- [ ] Mesma seed gera o mesmo JSON, byte a byte.
- [ ] Um segundo desenho de brinquedo usa `GateDesign` no teste, provando que a interface serve.
- [ ] `npm test` verde.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | n = 50 (35 + 15), K = 3, +10 pp | 2.000 ensaios | gate entre 20% e 26%; validado abaixo de 2% |
| 2 | n = 400, +10 pp | 2.000 ensaios | gate acima de 97%; validado entre 78% e 88% |
| 3 | H0, n = 800 | 2.000 ensaios | gate até 6%; validado até 1% |
| 4 | mesma seed | duas execuções | saídas idênticas |
| 5 | desenho que sempre promove | H0 | o teste de H0 reprova, provando que o laboratório pega desenho inválido |

#### F2 · Contrato de configuração v2

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 0 | nenhuma | M | não | Z-CONF |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Reservar de uma vez os NOMES dos campos e das flags deste roadmap. Nome
reservado recusa com erro claro até a task dona liberar. Nenhum comportamento
novo.

CONTEXTO
- Tipos duplicados: `src/types.ts`, `web/src/engine/types.ts`, `web/src/api.ts`.
- Dois whitelists engolem campo novo em silêncio: `normalizeRunRecord`
  (`src/normalize.ts`) e `variationConfigFrom` (`src/trainer.ts` + espelho web).
- Schemas: `src/runConfigSchema.ts` (run) e `src/configFile.ts` +
  `web/src/engine/configFile.ts` (arquivo), convertidos em `src/arenaConfig.ts`.
  Chaves conhecidas em `src/configKeys.ts`. Flags em `src/cli/commands/run.ts`.
- Dois testes vigiam o schema do arquivo:
  - `test/cli-docs-skill-init.test.ts`: toda chave aceita por
    `arenaConfigSchema` tem de aparecer em `agent-docs/config.md`, que tem
    exatamente 20.480 bytes, o teto testado no mesmo arquivo;
  - `test/arena-form-parity.test.ts`: todo campo-folha do schema tem de estar
    em `ARENA_FIELD_HANDLING` (`web/src/arenaForm.ts`), e todo `json-only`
    aparece na tela.
  Por isso campo reservado NÃO entra no schema zod: entra numa tabela de
  pendências consultada antes do schema.
- Chave removida já falha alto por caminho parecido (`CHAVES_REMOVIDAS` →
  `config.removed_key`).
- Já existem e não mudam: `judging.decision.model`, `autoBand`, `hitlBand` e
  `rubricQuestions`; `repeats` (só `compare`); `agent.repetitions`;
  `training.paretoPool`, `training.reflection` e `training.holdoutRatio`.

NOMES RESERVADOS (arena-config@1 → RunConfig) E TASK DONA
- `rigor`: 'rapido' | 'padrao' | 'rigoroso' | 'exaustivo'                  → E1
- `sampling.maxScenarios` (51..5000)                                       → D2
- `sampling.targetDeltaPp` (1..50)                                         → E1
- `sampling.looks`: number[] crescente | 'auto' | 'off'                    → E2
- `sampling.spending`: 'obf' | 'pocock'                                    → E2
- `sampling.repeats`: 1..5 | 'auto' (treino e vary)                        → E4
- `sampling.estimator`: 'classic' | 'ppi'                                  → E5
- `scenarios.sample`: { size, stratifyBy?, seed? } (com from: 'library')   → D2
- `judging.decision.panel`: 2 a 5 ids, sem alias `~`                       → J6
- `judging.decision.aggregation`: 'unanimous' | 'majority'                 → J6
- `judging.decision.spec`: nome | { path } | objeto `judge-spec@1`         → J3
- `judging.decision.policy`: 'default' | 'calibrated' | { path }           → J7
- `judging.decision.shadow`: 'off' | 'judge-only' | 'pipeline'             → J8
- `judging.decision.shadowRate`: 0..1                                      → J8
- `training.candidates.perIteration`: 1..24                                → E3
- `training.candidates.sources`: lista de 'techniques' (default), 'demos' e
  'failures'. Pendência por VALOR: 'demos' → P1; 'failures' → P2
- `training.candidates.allocation`: 'rotation' | 'adaptive'                → P4
- `training.candidates.techniqueStats`: { path }                           → P4
- `training.holdout`: { pinned, by: 'hash' | 'date', maxLooks, strict }    → D4

FAÇA
1. `src/engine/featureGate.ts` (puro, com shim na web): `PENDING_FEATURES`
   mapeia caminho do campo (ou caminho + valor) → task dona e forma esperada,
   em texto; `pendingFeatureIssues(configCru)` devolve as recusas.
2. Os dois parsers de arquivo e o parser de run chamam
   `pendingFeatureIssues` ANTES do zod. Caminho pendente presente: recusa
   `config.feature_pending` (exit 3), citando o caminho e a task dona.
3. Declare os campos como opcionais nos três arquivos de tipos. Carregue-os
   em `variationConfigFrom` dos dois lados e prove que `normalizeRunRecord`
   os preserva.
4. Flags ocultas (fora do `--help` e do `config example` até a dona liberar):
   `--rigor`, `--max-scenarios`, `--target-delta`, `--looks`, `--judge-panel`,
   `--judge-aggregation`, `--judge-spec`, `--holdout-by`, `--technique-stats`.
   Elas preenchem os mesmos campos e caem na mesma recusa.
5. Generalize o teste de docs: o corpo conferido passa a ser `config.md` mais
   os anexos de uma constante `CONFIG_DOC_ANNEXES` (vazia nesta task). Cada
   anexo respeita o teto de 20 KiB por doc, que já é testado.
6. Escreva no topo de `featureGate.ts` a receita de liberação (regra 22 do
   contrato comum).
7. `--dry-run` e a tool MCP `start_run` recusam com o mesmo código da run
   real.

NÃO FAÇA
Não ponha campo pendente no schema zod, em `agent-docs/` nem em
`ARENA_FIELD_HANDLING`. Não mude default nenhum.
~~~

**Critérios de aceite**

- [ ] Com todos os campos ausentes, um run com `test/fakeOpenRouter.ts` e seed fixa gera record idêntico ao de `main`.
- [ ] Cada caminho pendente devolve `config.feature_pending` no arquivo, nas flags e no MCP (`start_run`), citando a task dona.
- [ ] `test/cli-docs-skill-init.test.ts` e `test/arena-form-parity.test.ts` ficam verdes sem edição em `agent-docs/config.md` nem em `web/src/arenaForm.ts`.
- [ ] Teste do whitelist: todo campo novo sobrevive a `variationConfigFrom` e a `normalizeRunRecord`, nos dois lados.
- [ ] `test/engine-sync.test.ts` verde; o snapshot de help não muda.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | config de hoje, sem campo novo | `train --dry-run` | saída idêntica à de `main` |
| 2 | `"rigor": "rigoroso"` | `config validate` | exit 3, `config.feature_pending`, cita `rigor` e a E1 |
| 3 | `"rigr": "rigoroso"` | `config validate` | erro de chave desconhecida do schema, como hoje |
| 4 | `--looks 100,200` | `train --dry-run` | exit 3, `config.feature_pending` para `sampling.looks` |
| 5 | `judging.decision.autoBand: 0.8`, campo que já existe | `config validate` | aceito, como hoje |
| 6 | `training.candidates.sources: ['techniques', 'demos']` | `config validate` | recusa só o valor `demos`, citando a P1 |
| 7 | record salvo com os campos novos | recarregar pelo `normalizeRunRecord` | campos presentes e iguais |

#### F3 · Ruído medido (controle × controle e histórico)

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 1 | F1, F2 | M | só no piloto do usuário | nenhuma |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Fazer o planejador usar o ruído MEDIDO do usuário em vez da tabela. Hoje o
plano assume σd = 0,5; a mediana medida nas sessões gravadas foi 0,25, e
ninguém mede quantos vereditos trocam quando o mesmo prompt roda duas vezes.

CONTEXTO
- `planPower`, `sigmaFromPilot`, `deltaDetectavelPp` e `nParaDeltaPp` vivem em
  `src/stats.ts`. `estimate --pilot-run/--pilot-session` já calibra σd de um
  piloto gravado, mas só com a flag. O plano já diz a origem em
  `sigmaSource`, com os valores `'pilot'` e `'fallback'`.
- Com `expected`, o mesmo prompt trocou 6,4% dos vereditos entre execuções
  (11 de 173), só pela amostragem do modelo sob teste.

FAÇA
1. `src/engine/noiseProfile.ts` (puro): a partir de pares de vetores de nota,
   calcula σd com limite superior de confiança (reuse a lógica de
   `sigmaFromPilot`), taxa de troca com intervalo de Wilson e n efetivo.
2. Comando `prompt-builder noise -c <arena.json> --scenarios N --budget <usd>`:
   roda o prompt de controle DUAS vezes nos mesmos N cenários (respostas novas,
   cache de vereditos desligado) e grava `<data-dir>/noise/<chave>.json`. A
   chave é o hash de (modelo sob teste, temperatura, esforço, contrato do juiz,
   hash do conjunto de cenários). Mesmo pré-voo, orçamento e `--dry-run` dos
   outros comandos de run.
3. Perfil implícito: sem piloto, derive σd das sessões gravadas com a mesma
   chave (régua × variantes) e marque a origem `history`.
4. `estimate` e todo `--dry-run` usam, nesta ordem: piloto da flag, perfil
   `noise`, histórico, tabela. O plano mostra a origem e a data.
5. `sigmaSource` ganha dois valores, `'measured'` e `'history'`, sem quebrar
   quem lê os dois atuais.

NÃO FAÇA
Não mude o gate. Não leia `~/.prompt-builder` em teste: use fixture e
`setDataDir`.
~~~

**Critérios de aceite**

- [ ] `noise --dry-run` não gasta e mostra custo e nº de chamadas.
- [ ] Com perfil gravado, `estimate` mostra o Δ detectável calculado com o σd medido e a origem `measured`.
- [ ] Sem perfil e sem histórico, a saída é a de hoje.
- [ ] Perfil com menos de 5 pares efetivos é recusado como o piloto atual (`estimate.pilot_unusable`).
- [ ] Mudou o modelo, a temperatura ou o contrato do juiz: o perfil antigo não é usado.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | fixture com 40 pares e 3 trocas | `noiseProfile` | taxa 7,5% com o Wilson esperado; σd igual ao calculado à mão |
| 2 | perfil `measured` com σd 0,25, n = 200 | `estimate` | Δ detectável metade do da tabela, origem `measured` |
| 3 | perfil de outro modelo | `estimate` | ignora o perfil e cai no fallback |
| 4 | `noise` sem `--budget` fora de TTY | execução | exit 2, nada gasto |
| 5 | orçamento estoura no meio | `noise` | exit 7 e nenhum perfil gravado com dado parcial |

#### F4 · Costuras do treinador

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 1 | F2, F5, V1 | G | não | Z-TRAIN |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Abrir duas costuras no laço de treino, sem mudar comportamento, para que as
trilhas E, P e D trabalhem em arquivos separados: de onde vêm os candidatos e
como se decide a promoção.

CONTEXTO
- `src/trainer.ts` (cerca de 1.800 linhas) e o espelho
  `web/src/engine/trainer.ts` concentram geração de variantes
  (`techniquesForIteration` + `src/variator.ts`), decisão (`pickWinner` →
  `reevaluateCandidate`) e holdout (`finalizeHoldout`).
- Trainer é mirror: os dois lados mudam em par. Lógica pura nova vai em
  `src/engine/` e chega à web por shim.

FAÇA
1. `src/engine/training/types.ts` (puro):
   - `CandidateSource { id; propose(input): Promise<CandidateDraft[]> }`, com
     campeão, lições, itens rotulados de TREINO, nº de vagas e seed no input.
   - `SelectionPolicy { id; plan(input): SelectionPlan; decide(evidence):
     SelectionDecision }`. O plano é uma lista de BLOCOS de cenários; depois
     de cada bloco o laço chama `decide`, que devolve `continue`, `promote`
     ou `stop` e pode listar candidatos a retirar dos blocos seguintes
     (`drop`). A execução em blocos usa a costura do orquestrador (F5).
2. Fonte `techniques`: embrulha o rodízio e o reescritor atuais.
3. Política `fixed-n`: embrulha o fluxo atual como um bloco único (uma
   avaliação de todos os cenários de seleção → `pickWinner` → re-avaliação
   limpa).
4. O laço passa a orquestrar fontes e política. Implementações recebem o
   gateway por injeção; o que ficar puro vira fonte única, o resto é mirror.
5. Teste dourado ANTES de refatorar: sessão com `test/fakeOpenRouter.ts` e seed
   fixa; record e sequência de eventos (ids e datas normalizados) têm de ser
   idênticos antes e depois.

NÃO FAÇA
Não renomeie eventos. Não toque em `finalizeHoldout`, em `variationConfigFrom`
nem na contabilidade de custo. Não acrescente fonte nem política nova.
~~~

**Critérios de aceite**

- [ ] O teste dourado passa nos dois lados (Node e web) com o mesmo artefato.
- [ ] O banco da V1 dá os mesmos números de antes.
- [ ] `test/training-session-sim.test.ts`, `test/training-gates-behaviour.test.ts` e `test/trainer-holdout-integrity.test.ts` seguem verdes sem edição.
- [ ] Uma fonte e uma política de brinquedo, registradas só no teste, entram no laço sem tocar em `trainer.ts`.
- [ ] `test/engine-sync.test.ts` classifica os módulos novos.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | sessão de 3 iterações, 10 cenários, seed fixa | antes × depois | records e eventos idênticos |
| 2 | fonte de teste que devolve 2 rascunhos | iteração | os 2 entram como competidores, com a origem gravada |
| 3 | política de teste que nunca promove | sessão | termina por paciência, como hoje |
| 4 | `BudgetExceeded` dentro de `propose` | iteração | sobe como controle; a sessão sai parcial (exit 7), nunca "concluída" |
| 5 | mesma sessão no motor web | execução | mesmo record do Node |

#### F5 · Orquestrador em blocos com gancho de parada

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 0 | nenhuma | G | não | Z-ORCH |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Abrir uma costura no orquestrador para que as etapas possam rodar em blocos, com
uma decisão entre um bloco e o próximo. Sem ela não existe parada antecipada:
hoje todas as etapas disparam de uma vez. Comportamento idêntico ao de hoje
quando há um bloco só.

CONTEXTO
- `runLoop` (`src/orchestrator.ts:580`) roda todas as etapas num
  `Promise.allSettled` (linha ~1179). Dentro de cada etapa, competidores e
  julgamento formam um grupo atômico para o orçamento. As finais (duelos) vêm
  depois de todas as etapas julgadas.
- Etapa cortada por orçamento ou truncamento vira `incomplete`, com
  `incompleteReason`, e fica fora do placar e das médias.
- O orquestrador é mirror: `web/src/engine/orchestrator.ts` muda em par.

FAÇA
1. `src/engine/blockPolicy.ts` (puro, com shim na web):
   - `BlockPolicy { id; plan(stageCount): number[][]; afterBlock(evidence):
     { action: 'continue' | 'stop'; drop?: string[] } }`. Os blocos são
     listas de ÍNDICES de etapa (`StageSpec` não tem id tipado); `drop` traz
     ids de competidor que não rodam nos blocos seguintes;
   - `resolveBlockPolicy(config)`, que hoje devolve sempre `single-block`
     (um bloco com todas as etapas). As tasks E2 e E6 registram políticas aqui.
2. `runLoop` executa bloco a bloco. Dentro do bloco, tudo em paralelo como
   hoje, sob o limitador global. Depois de cada bloco chama `afterBlock` com
   as notas por cenário e por competidor das etapas completas.
3. Etapa não executada por `stop` recebe `skipped: 'early-stop'`. É um estado
   novo, diferente de `incomplete`: não é falha, não conta como etapa cortada
   por orçamento, fica fora do placar e das médias, e a run termina
   `completed`, com `stoppedAfterBlock` no record. Competidor em `drop` fica
   sem célula nas etapas seguintes (`skipped: 'eliminated'`), que seguem
   valendo para os demais; o placar o marca como eliminado e mostra em
   quantas etapas ele rodou.
4. As finais rodam depois do último bloco executado, só sobre etapas completas
   e sem competidor eliminado.
5. Orçamento: as portas continuam agindo por grupo de fase dentro de cada
   bloco. Um bloco que não cabe no teto é cortado como hoje (`incomplete`).
6. `runs resume`: retoma o bloco interrompido e respeita uma parada já gravada.
7. Eventos: `block.started` e `block.finished`, mapeados em
   `src/cli/ndjson.ts`. Com um bloco só, nenhum evento novo é emitido.
8. Tipos nos três arquivos; `normalizeRunRecord` preserva os campos novos.
9. Teste dourado ANTES de refatorar: run com `test/fakeOpenRouter.ts` e seed
   fixa, nos modos compare, variation e training; record e eventos idênticos
   antes e depois.

NÃO FAÇA
Não crie política de parada real (são a E2 e a E6). Não mude a ordem nem o
conteúdo dos eventos existentes. Não ponha limite de concorrência local.
~~~

**Critérios de aceite**

- [ ] Com `single-block`, record e sequência de eventos idênticos aos de `main` nos três modos, no Node e na web.
- [ ] Uma política de teste com 3 blocos e `stop` depois do 1º deixa as etapas restantes como `skipped: 'early-stop'`, e a run termina `completed`.
- [ ] Etapa `skipped` não entra em placar, médias, `judgeScoreByContestant` nem finais (teste dedicado).
- [ ] `BudgetExceeded` no 2º bloco: o 1º fica íntegro, o 2º vira `incomplete` e a saída é exit 7.
- [ ] `runs resume` numa run parada entre blocos não reexecuta etapa completa.
- [ ] Uma política de teste que devolve `drop` depois do 1º bloco: o competidor não roda nos blocos seguintes, não entra nas finais e aparece no placar como eliminado.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | 10 etapas, política `single-block` | run | record idêntico ao dourado |
| 2 | 12 etapas em 3 blocos, `stop` após o 1º | run | 4 etapas completas, 8 `skipped`, status `completed`, `stoppedAfterBlock: 0` |
| 3 | 3 blocos, sem `stop` | run | mesmo placar da run de bloco único com a mesma seed |
| 4 | orçamento acaba no 2º bloco | run | 1º bloco no placar, 2º `incomplete`, 3º não executado e marcado como não avaliado por orçamento |
| 5 | cancelamento durante o 2º bloco | run | `RunCancelled` sobe; nada do 2º bloco entra no placar |
| 6 | finais com `finalists: 3` após `stop` | run | duelos só nos cenários completos |
| 7 | 3 blocos, `drop` de 1 competidor após o 1º | run | o competidor só tem células no 1º bloco; os demais seguem; finais sem ele |

#### F6 · Estimativa de custo fiel ao rótulo e ao juiz de decisão

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 0 | nenhuma | M | não | Z-EST, Z-POLICY (só a costura do teto de variantes) |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Fazer o `--dry-run` prever o que a run cobra. Hoje a estimativa cobra o painel
LLM em toda célula, mesmo quando o cenário tem rótulo (nenhum juiz roda) e
mesmo com o juiz de decisão como default (o painel só roda na escalada). Com
dado real rotulado, a previsão fica várias vezes acima do custo e a run é
recusada pelo piso de orçamento.

CONTEXTO (medido em 2026-12-14, sem gasto)
- `train --dry-run` com 120 itens de biblioteca com `expected`, 5
  participantes e 2 iterações: US$ 41,34 a 55,12 previstos, dos quais
  US$ 24,84 por iteração (90%) no papel `judge`. Recusas:
  `usage.budget_below_estimate` e `control.daily_cap_reached` (teto diário
  default de US$ 20).
- `src/estimate.ts` é fonte única (a web é shim). O julgamento soma uma
  chamada por juiz LLM × competidor × cenário (`judgeModelIds`). Não há ramo
  para `judgeEngine: 'decision'` nem para `expected`.
- No motor, cenário com `expected` não chama juiz
  (`src/decisionJudge.ts:475`, `src/refJudge.ts:394`) e decide os duelos sem
  LLM (`oracleScoresFromVerdicts`, `src/orchestrator.ts`). O gabarito de IA
  continua sendo gerado quando falta `reference` (`needsTextReference`).
- Decisão custa só entrada: a reserva é tokens do JSON + 300, saída 0
  (`decide()` em `src/openrouter.ts`).
- A faixa por papel (`range.perRole`, com `low`, `point` e `high`) já existe
  e é calibrada por amostras (`src/costSamplesStore.ts`).
- O teto de variantes por iteração entra na estimativa pela constante
  `TECHNIQUES_PER_ITERATION.max` (`src/estimate.ts:1065`).

FAÇA
1. `estimateInputFromConfig` conta os cenários com `expected` (lista pinada,
   seed ou biblioteca já resolvida). Para eles: zero em `judge` e zero em
   `duel`. O `gabarito` segue a regra do motor.
2. Com `judgeEngine` ausente ou `decision`, o papel `judge` passa a ser, por
   célula sem rótulo: uma chamada de decisão (entrada = estado + perguntas)
   mais a escalada ao painel com fração p. Reporte a faixa: `low` com p = 0,
   `high` com p = 1 e `point` com a fração medida nas runs gravadas do
   usuário para o mesmo modelo de decisão e o mesmo painel (bandas em
   `decisionByContestant`; records antigos migram na leitura). Sem
   histórico, `point` = `high`, com a origem `prior` declarada.
3. O mesmo vale para as ordens de duelo com o juiz de decisão.
4. `assumptions` ganha `labeledStages`, `decisionCalls` e `escalationRate`
   (valor, origem e n).
5. O piso do orçamento (`usage.budget_below_estimate`) passa a usar o `low`
   novo. A mensagem do teto diário continua e cita `limits set --daily`.
6. Costura para a E3: troque o uso direto de `TECHNIQUES_PER_ITERATION.max`
   na estimativa por uma função de `src/engine/trainingPolicy.ts`
   (`variantsCapFor(config)`), que hoje devolve a constante.
7. Teste de regressão com o gateway falso: custo real × previsto em três
   configs (tudo rotulado; nada rotulado com juiz de decisão; `judgeEngine:
   'llm'`).

NÃO FAÇA
Com `judgeEngine: 'llm'` e sem rótulo, a estimativa fica igual à de hoje. Não
mude as portas de orçamento nem o ledger. Não invente fração de escalada: sem
histórico, vale o teto.
~~~

**Critérios de aceite**

- [ ] Com 120 cenários com `expected`, `judge` e `duel` previstos em zero; o total cai para competidores, gabarito e reescritor.
- [ ] Com `judgeEngine: 'llm'` e sem rótulo, a estimativa é idêntica à de `main` (teste dourado).
- [ ] Com o gateway falso, o custo real fica dentro da faixa `low` a `high` nas três configs.
- [ ] `escalationRate` traz origem (`history` ou `prior`) e n.
- [ ] A SPA mostra os mesmos números, sem código novo no front (o estimador é shim).
- [ ] `variantsCapFor` devolve 6 para toda config de hoje.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | 120 cenários rotulados, 5 participantes, 2 iterações | `train --dry-run` | `judge` 0; a faixa cobre o custo real do gateway falso |
| 2 | 60 rotulados e 60 com referência humana | `--dry-run` | o juiz é cobrado só nos 60 sem rótulo |
| 3 | histórico com 64% de escalada para o mesmo modelo e painel | `--dry-run` | `point` usa 0,64, origem `history`, n mostrado |
| 4 | sem histórico | `--dry-run` | `point` igual a `high`, origem `prior` |
| 5 | `judgeEngine: 'llm'` | `--dry-run` | igual à estimativa de hoje |
| 6 | orçamento entre `low` e `high` | pré-voo | aceita, com aviso de que a run pode terminar parcial (exit 7) |

### Trilha D: dados reais em escala

#### D1 · Importação de dados reais na biblioteca

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 0 | nenhuma | M | não | Z-JEV (`dataset`) |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Levar um CSV ou JSONL de casos reais com resposta para dentro da biblioteca em
um comando, com relatório de qualidade. A biblioteca é o lar do dado ancorado:
é dela que o treino tira cenários, exemplos e holdout. Nenhuma das 34 sessões
gravadas nesta máquina usou dado real.

CONTEXTO
- `library add --file <arq|dir>` aceita lista, `{items}`,
  `prompt-builder-pack@1` e `prompt-builder-exchange@1`. Não lê CSV nem JSONL
  plano com mapeamento.
- O modo de decisões já tem leitor de JSONL/CSV com erro por linha e coluna
  (`src/engine/jev/dataset.ts`).
- `LibraryItem` (`src/engine/libraryCore.ts`) exige `title`, `tier`,
  `productContext` e `maxTokens`, e não tem campo de data. A "fatia" de um
  cenário é `dimensionTags` ou, na falta, `tier` (`sliceKeysOf`,
  `src/trainer.ts`).
- Um item só é âncora com `reference` humana ou `expected`. Rótulo curto
  exige `labelSet` (`stageLabelIssues`, `src/engine/groundTruth.ts`).
- Curadoria: item sem `state` só gera aviso. Quando o perfil usa curadoria, o
  holdout exige 100% de itens `aprovado` (`library.unapproved_holdout`).
  `library review --approve <ids> --reviewer "<quem>"` aprova por id.

FAÇA
1. `library add --profile <id> --file dados.csv|.jsonl --map
   question=<col>,expected=<col>,reference=<col>,context=<col>,tags=<col>,
   tier=<col>,id=<col>,observedAt=<col> [--label-set a,b,c |
   --label-set-from-data] [--allow-partial] --origin import`.
   `tags` vira `dimensionTags` (valores separados por `|`).
2. Campos obrigatórios sem coluna, documentados no `--help`: `title` = início
   da pergunta; `tier` = `mft`; `productContext` = coluna `context` ou
   `--product-context`; `maxTokens` = `--max-tokens` (obrigatória).
3. Campo OPCIONAL novo no item: `observedAt` (data ISO do caso real),
   repassado por `toStageSpec`. Itens antigos seguem válidos sem ele.
4. Extraia o núcleo do leitor tabular para `src/engine/tabular.ts` e use-o nos
   dois lugares. Não copie.
5. Relatório no `--json` e no stderr: lidos, aceitos, recusados (linha, coluna,
   motivo); duplicatas exatas e quase-duplicatas (`src/dedup.ts`; semântico só
   com `--semantic-dedup`); distribuição de rótulos e de fatias; rótulos fora
   do `labelSet`; achados de dado pessoal (cascata existente).
6. Idempotência por `id`, ou por hash do conteúdo quando não há id.
7. JSONL lido em fluxo: 5.000 itens sem carregar o arquivo inteiro.
8. Aprovação em lote: `library review --approve-file <ids.txt> --reviewer
   "<quem>"`, pela mesma lógica de `--approve`. Aprovar afirma que uma pessoa
   conferiu os itens: o agente nunca roda isso por conta própria.

NÃO FAÇA
Não gere rótulo nem gabarito com IA. Não mude o formato dos itens existentes.
Item importado entra sem `state`: não o marque como aprovado.
~~~

**Critérios de aceite**

- [ ] CSV e JSONL de 5.000 linhas importam em menos de 10 s (fixture gerada no teste).
- [ ] Linha inválida não derruba o lote: sai em `rejected[]`; exit 0 com `--allow-partial`, exit 3 sem.
- [ ] Rótulo curto sem `labelSet` é recusado com a mesma mensagem de `library verify`.
- [ ] Reimportar o mesmo arquivo acrescenta 0 itens.
- [ ] Dado pessoal de aparência real recusa sem `--allow-pii`.
- [ ] Os formatos antigos de `library add` seguem idênticos (teste de regressão).
- [ ] `observedAt` chega ao cenário da run; item antigo sem o campo valida.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | CSV `pergunta,resposta_certa` | `--map question=pergunta,expected=resposta_certa --label-set-from-data --max-tokens 200` | N itens, `labelSet` igual aos valores distintos, origem `import`, `tier: mft` |
| 2 | JSONL com 3 linhas quebradas em 1.000 | `--allow-partial` | 997 aceitos; 3 em `rejected` com o nº da linha |
| 3 | 2 linhas idênticas e 2 quase idênticas | importação | 1 duplicata exata removida; a quase-duplicata só gera aviso |
| 4 | CPF válido no texto | sem `--allow-pii` | exit 3, nada gravado |
| 5 | mesmo arquivo de novo | importação | `added: 0` |
| 6 | `--map question=inexistente` | importação | exit 2 com a lista de colunas disponíveis |
| 7 | coluna `area` com `fiscal\|urgente` e `--map tags=area` | importação | `dimensionTags: ['fiscal', 'urgente']` |
| 8 | `--approve-file ids.txt` sem `--reviewer`, fora de TTY | `library review` | exit 2 (`usage.reviewer_required`), nada aprovado |

#### D2 · Centenas de cenários ancorados como contrato

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 1 | F2, F5, F6 | G | não | Z-ORCH, Z-CONF (teto de cenários) |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Tornar oficial, testado e coerente rodar `compare`, `vary` e `train` com
centenas de cenários que têm âncora (`expected` ou referência humana). É a
mudança de maior retorno do roadmap: com 400 cenários, um ganho real de +10 pp
valida em 83%; com 50, em 0,4%.

CONTEXTO (conferido em 2026-12-14)
- Pela biblioteca (`scenarios.from: 'library'`) o CLI já passa de 50, por
  acidente: `resolveArenaLibrary` (`src/cli/commands/run.ts`) grava
  `customStages` e `stages` DEPOIS do `parseRunConfig`, sem revalidar, e o
  motor usa o tamanho da lista pinada (`alvo`, `src/orchestrator.ts`). Um
  `train --dry-run` de teste com 120 itens planejou 84 + 36. Não há teste nem
  doc desse caminho, e nenhuma run paga foi feita assim.
- `withStageCountInRange` (`src/engine/stageCount.ts`) corta `config.stages`
  para 50, e o orquestrador avisa "usando 50" (`src/orchestrator.ts:324` e o
  espelho web) enquanto a lista inteira roda. Quem lê `config.stages` herda o
  número errado: o poder em `runs show` (`src/cli/commands/misc.ts`),
  `stagesPlanned` (`src/jobManager.ts`), `runs export`
  (`src/runArtifact.ts`) e o NDJSON.
- O teto de 50 vale de fato para `stages` e `scenarios[]`
  (`src/configFile.ts`, `web/src/engine/configFile.ts`, `src/arenaConfig.ts`),
  para `customStages` e `scenarioSeed` (`src/runConfigSchema.ts`) e para a
  SPA.
- Item de biblioteca sem `reference` nem `expected` já é recusado em qualquer
  tamanho (mesmo arquivo, "Evolve recusa itens SEM gabarito").
- Fatia de um cenário é `dimensionTags` ou, na falta, `tier`
  (`sliceKeysOf`, `src/trainer.ts`).
- A estimativa de custo é da F6. A execução em blocos é da F5.

FAÇA
1. Um teto por origem, em fonte única (`src/engine/stageCount.ts`): sintético
   (datagen e seed gerada) fica em 50; ancorado vai até
   `sampling.maxScenarios`, com teto absoluto de 5.000. Sem o campo, lista
   inline segue em 50 e a biblioteca segue rodando a seleção inteira, como
   hoje.
2. Coerência: com lista pinada, `config.stages` passa a ser o tamanho da
   lista, sem corte nem aviso enganoso. A correção vive em `stageCount.ts` e
   no aviso do orquestrador; confira os leitores citados acima. Não edite
   `src/trainer.ts` (zona da F4, na mesma onda).
3. `scenarios.sample` (`{ size, stratifyBy, seed }`, com `from: 'library'`):
   amostragem determinística, estratificada por rótulo ou por fatia, quando a
   biblioteca tem mais itens que `size`.
4. Acima de 50 cenários, todos precisam de âncora. Faltou em algum: recusa no
   pré-voo, com os ids.
5. Meça com `test/fakeOpenRouter.ts` em n = 400 e n = 1.000 × 7 competidores:
   tempo, memória e tamanho do record. Se 1.000 não passar nos limites do
   teste, o teto fica em 400 até a D3. Registre a tabela no PR.
6. Confirme que `src/cli/ndjson.ts` segue enxuto com n grande e que as portas
   de orçamento agem certo em n grande.
7. Libere `sampling.maxScenarios` e `scenarios.sample` pela receita do
   contrato comum. O anexo de config desta task é `agent-docs/rigor.md`, que
   nasce aqui.

NÃO FAÇA
Não aumente o teto do cenário sintético. Não toque na SPA (é a W1). Não edite
`src/estimate.ts` (zona da F6).
~~~

**Critérios de aceite**

- [ ] `train` com 400 itens de biblioteca roda ponta a ponta com o gateway falso, e o holdout de 120 roda.
- [ ] Config sem `sampling` e com até 50 cenários gera record idêntico ao de antes.
- [ ] Run de 120 itens de biblioteca grava `config.stages: 120`, não emite o aviso "usando 50" e `runs export` devolve um config que reimporta.
- [ ] Lista inline de 51 cenários com 1 sem âncora: recusa `config.scenarios_not_anchored` (exit 3) no `--dry-run` e na run.
- [ ] Datagen pedindo 60: recusa com a mensagem do teto sintético.
- [ ] Limites medidos registrados no teste (tempo e tamanho do record em n = 400).

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | biblioteca com 1.000 itens, `sample.size: 400`, `stratifyBy: 'dimensionTags'` | resolução | 400 cenários, proporção por fatia preservada (±1); mesma seed, mesmos ids |
| 2 | 400 cenários, `holdoutRatio` 0,3 | treino | 280 + 120, divisão determinística |
| 3 | orçamento que cobre 150 cenários | run | exit 7; etapas cortadas `incomplete` e fora do placar |
| 4 | run de 400 interrompida | `runs resume` | retoma sem pagar de novo |
| 5 | n = 400 | `--output-format ndjson` | nenhuma linha acima de 4 KB |
| 6 | lista inline de 200 cenários ancorados e `sampling.maxScenarios: 200` | `--dry-run` | aceita; sem o campo, recusa citando o campo |
| 7 | SPA client-side com config de 400 | validação | recusa clara até a W1, sem travar a aba |

#### D3 · Armazenamento de runs grandes

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 2 | D2 | M | não | Z-STORE, Z-ORCH |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Fazer o armazenamento aguentar runs de milhares de cenários sem regravar um
JSON gigante a cada progresso.

CONTEXTO
- `src/storage.ts` grava um JSON por run; `saveRun` é throttled;
  `normalizeRunRecord` relê. A SPA usa IndexedDB v4 (`DB_VERSION` em
  `web/src/idb.ts`; stores em `web/src/engine/storage.ts`). `runs export`
  (`src/runArtifact.ts`) e `runs reproduce --replay` leem os textos gravados.

FAÇA
1. Meça primeiro, com o gateway falso, em n = 400, 1.000 e 2.000: tempo de
   `saveRun`, tamanho do record e pico de memória. Ponha a tabela no PR.
2. Acima de 200 etapas, grave os textos de resposta em sidecar
   `runs/<id>.responses.ndjson` (uma linha por etapa × competidor, só
   acréscimo). O record fica com veredito, hashes e métricas.
3. Leitura transparente em `runs show`, `runs export`, `--replay` e
   `runs resume`.
4. SPA: a mesma separação em um store novo (IndexedDB v5), com migração que
   não toca os stores existentes.
5. Suba o teto ancorado ao que a medição sustentar (alvo 5.000).

NÃO FAÇA
Não mude o formato de runs pequenas nem de records antigos.
~~~

**Critérios de aceite**

- [ ] Run de 2.000 × 7 com o gateway falso: `saveRun` amortizado abaixo de 50 ms e record principal abaixo de 5 MB.
- [ ] `runs reproduce --replay` numa run com sidecar devolve exit 0 e o mesmo placar.
- [ ] Sidecar ausente ou corrompido gera `run.responses_missing`, nunca placar parcial silencioso.
- [ ] A migração v4 → v5 preserva runs, sessões, prompts e os stores `jev*` e `vision*`.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | run de 150 etapas | gravação | sem sidecar, formato de hoje |
| 2 | run de 400 etapas | `runs show` | os textos das respostas vêm do sidecar |
| 3 | sidecar apagado | `runs show` e `--replay` | `show` avisa e segue sem textos; `--replay` falha com o código |
| 4 | `runs export` | run com sidecar | o artefato embute os textos e é autocontido |
| 5 | processo morto no meio | `runs resume` | sidecar íntegro até a última etapa completa; retoma |

#### D4 · Splits pinados e livro-razão do holdout

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 3 | D1, E2 | M | não | Z-TRAIN (split e `finalizeHoldout`) |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Tornar o holdout um conjunto estável e contado. Hoje ele é sorteado por posição
a cada sessão: com a mesma biblioteca, os mesmos itens são consultados sessão
após sessão, sem registro. Quem tenta até passar transforma α = 5% em k × 5%.

CONTEXTO
- `splitHoldout` (`src/holdout.ts`): intercalado e determinístico por posição;
  piso de 10 cenários, razão default 0,3, teto 0,5.
- Quatro lugares calculam o split, e todos precisam concordar: o treinador
  (`src/trainer.ts`, duas chamadas, e o espelho web), o pré-voo de curadoria
  (`holdoutCurationIssue`, `src/cli/commands/run.ts`) e a estimativa
  (`plannedHoldoutStages`, `src/engine/costConfirmation.ts`).
- `StageSpec` não tem `id` tipado: `toStageSpec` o devolve como campo extra.
- O teste final é pareado e exato, campeão × base, unilateral a 5%
  (`finalizeHoldout`, `src/trainer.ts`).
- Demos já saem da seleção e nunca vêm do holdout (`demoQuestionsOf`).
- Campo reservado pela F2: `training.holdout` (`pinned`, `by`, `maxLooks`,
  `strict`). `observedAt` no item vem da D1.

FAÇA
1. `src/engine/holdoutPlan.ts` (puro): `resolveHoldoutPlan(stages, config,
   roles?)` devolve seleção e holdout. Sem `training.holdout.pinned`, chama
   `splitHoldout` como hoje. Os quatro lugares acima passam a usar só ele.
2. Tipo: `id?: string` em `StageSpec` (três arquivos de tipos).
3. `training.holdout.pinned: true` (opt-in; exige cenários com id): o papel de
   cada item fica gravado em `library/<profile>/holdout-split.json`. A
   primeira sessão sorteia, estratificando por rótulo e por fatia
   (`dimensionTags`, senão `tier`); as seguintes leem. Item novo recebe papel
   mantendo a proporção; os antigos nunca mudam.
4. Quase-duplicatas que atravessam a fronteira (`src/dedup.ts`) vão para o
   mesmo lado, com aviso.
5. `training.holdout.by: 'date'` (ou `--holdout-by date`): o holdout são os
   itens com `observedAt` mais recente. Item sem data: recusa com os ids.
6. Livro-razão `library/<profile>/holdout-ledger.jsonl`: uma linha por sessão
   que consultou o holdout (data, sessão, hash do campeão, n, p, resultado).
7. `training.holdout.maxLooks` (default 5) e `strict` (default `false`):
   - sem `strict`, o record da sessão guarda `holdout.looks` e, acima de
     `maxLooks`, `holdout.reused: true` (a V3 troca "validado" por "validado
     em holdout reusado");
   - com `strict`, a k-ésima consulta exige p ≤ 0,05 / maxLooks.
8. `library holdout rotate --profile <id>`: sorteia holdout novo entre itens
   nunca usados em seleção e zera a contagem; recusa se não houver itens.
9. Prove com n grande que item de holdout não aparece em lição, exemplo nem
   dossiê.
10. Libere `training.holdout` e `--holdout-by` pela receita do contrato comum.

NÃO FAÇA
Não mude o teste estatístico do holdout. Não ligue `pinned` por default nem em
perfil de rigor: isso é da E1. Na SPA (sem filesystem) o papel vem do split de
hoje, com `pinned: false` gravado.
~~~

**Critérios de aceite**

- [ ] Sem `training.holdout`, o split é o de hoje, byte a byte, nos quatro lugares.
- [ ] Com `pinned`, treinador, pré-voo de curadoria e estimativa devolvem os mesmos ids de holdout (teste que compara os três).
- [ ] Acrescentar 100 itens à biblioteca não muda o papel de nenhum item antigo.
- [ ] Os estratos ficam dentro de ±1 item da proporção pedida.
- [ ] O livro-razão é só acréscimo e resiste a duas sessões simultâneas.
- [ ] `sessions show --json` traz o nº de consultas e o p exigido. O texto do relatório é da V3.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | biblioteca de 400, depois 500 | dois splits pinados | os 400 antigos mantêm o papel |
| 2 | par quase idêntico em lados opostos | split | os dois vão para o mesmo lado; aviso emitido |
| 3 | 6ª consulta, `maxLooks` 5, sem `strict` | record | `holdout.looks: 6` e `holdout.reused: true` |
| 4 | 2ª consulta com `strict`, p = 0,03 | decisão | não valida: exige p ≤ 0,01 |
| 5 | `rotate` sem itens livres | comando | exit 3 com a contagem do que falta |
| 6 | `by: 'date'` com 30% de itens recentes | split | o holdout é o bloco mais recente; a seleção não tem item posterior a ele |
| 7 | `by: 'date'` e 5 itens sem `observedAt` | pré-voo | exit 3 com os 5 ids |
| 8 | `pinned: true` com cenários inline sem id | pré-voo | exit 3: pinar exige id |

#### D5 · Auditoria de rótulos suspeitos

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 2 | D2 | P | não | nenhuma |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Apontar rótulos provavelmente errados no dado do usuário. Conjuntos de teste
públicos têm em média 3,3% de rótulos errados (arXiv 2103.14749), e um rótulo
errado pune resposta certa e puxa o teto da nota para baixo.

CONTEXTO
- Com `expected`, o veredito vem de `matchExpected`
  (`src/engine/groundTruth.ts`).
- Variantes de prompt do MESMO modelo erram juntas; concordância entre elas
  vale menos que entre modelos diferentes.

FAÇA
1. `src/engine/labelAudit.ts` (puro): para cada cenário com `expected`, sobre as
   respostas gravadas de uma run ou sessão, marque como suspeito quando
   (a) 2 ou mais MODELOS distintos dão a mesma resposta extraída, diferente do
   rótulo; ou (b) todos os competidores erram e 80% ou mais concordam entre si.
   Saída: id, rótulo, resposta de consenso, apoio e nível (`forte` em (a),
   `fraco` em (b) com um só modelo).
2. Superfícies: bloco em `runs show` (texto e `--json`) e em
   `sessions show --json`; fila `library review --suspects --profile <id>`.
   O relatório HTML é da V3.
3. Nunca corrija sozinho. Rótulo editado por pessoa muda o `contentHash`, e a
   aprovação antiga caduca (regra existente).

NÃO FAÇA
Não use juiz LLM para decidir quem está certo.
~~~

**Critérios de aceite**

- [ ] Em dado sintético com 5% de rótulos trocados e 3 modelos com 85% de acerto, a auditoria recupera 70% ou mais dos trocados com precisão de 60% ou mais (teste com seed).
- [ ] Sem `expected`, o bloco não aparece.
- [ ] Com um só modelo, nada sai como `forte`.
- [ ] O placar não muda: a auditoria é só leitura.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | rótulo `B`; 3 modelos respondem `C` | auditoria | suspeito `forte`, consenso `C`, apoio 3 de 3 |
| 2 | 6 variantes do mesmo modelo respondem `C` | auditoria | suspeito `fraco` |
| 3 | respostas erradas e diferentes entre si | auditoria | não é suspeito |
| 4 | resposta com hedge ("B ou C") | extração | não conta como voto |
| 5 | rótulo corrigido na biblioteca | `library review` | aprovação caduca e o item volta à fila |

#### D6 · Sessão de treino retomável

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 4 | F4, D4 | G | não | Z-TRAIN |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Fazer uma sessão de treino interrompida continuar de onde parou. Com centenas
de cenários, uma sessão leva tempo e dinheiro; hoje uma queda, um Ctrl-C ou o
teto de orçamento obrigam a recomeçar do zero.

CONTEXTO
- `src/trainer.ts:865`: "sessões não resumem entre processos hoje". O record
  já guarda a linhagem (`bestPromptByIteration`), os cenários pinados
  (`pinnedStages`) e o pool, sem os textos. Vivem só em memória a fatia de
  holdout (`holdoutStages`), o contador de paciência (`semPromocao`) e o
  cache de vereditos.
- Runs já retomam (`runs resume`, `planResume` em `src/orchestrator.ts`): as
  chamadas já pagas voltam do journal a US$ 0.
- Com o holdout pinado (D4), o papel de cada item está gravado na biblioteca.
  Sem ele, o split por posição é determinístico e se refaz dos cenários
  pinados.

FAÇA
1. Persista no record da sessão, ao fim de cada iteração e de cada parada, o
   que falta para reconstruir o laço: os papéis de seleção e de holdout, os
   textos do pool, o contador de paciência, as lições, a semente, o estado da
   política de seleção e os ids das runs filhas.
2. `prompt-builder sessions resume <sessionId> --budget <usd>` (e a tool MCP
   equivalente): recarrega o estado, retoma a run filha incompleta com a
   lógica de `runs resume` e segue o laço.
3. Orçamento: o teto novo vale para o que falta. O gasto anterior aparece
   somado no total e nunca é cobrado de novo.
4. Cache de vereditos: reconstruído das runs filhas gravadas.
5. Trava de sessão, no padrão de `run.locked`, para impedir duas retomadas
   simultâneas. Sessão concluída recusa a retomada.
6. O holdout não pode ser consultado duas vezes pela mesma sessão: se a
   interrupção caiu depois da consulta, a retomada reaproveita o resultado
   gravado e o livro-razão não ganha linha nova.
7. Sessão gravada no formato antigo, sem o estado, recusa com mensagem clara.
8. SPA: o mesmo estado vai para o IndexedDB e a tela da sessão ganha
   "Retomar".

NÃO FAÇA
Não mude a decisão de promoção nem o teste do holdout. Não retome sessão de
outro `data-dir`.
~~~

**Critérios de aceite**

- [ ] Com `test/fakeOpenRouter.ts` e seed fixa, uma sessão morta na iteração 2 de 3 e retomada chega ao mesmo campeão, ao mesmo placar e ao mesmo resultado de holdout que a sessão sem interrupção.
- [ ] O ledger mostra que nenhuma chamada já paga foi refeita (contagem de chamadas do gateway falso).
- [ ] Duas retomadas simultâneas: a segunda recebe o erro de trava.
- [ ] Sessão `completed` ou de formato antigo recusa com exit 3.
- [ ] Interrupção depois da consulta ao holdout não gera segunda consulta.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | sessão interrompida no meio da iteração 2 | `sessions resume` | a run filha retoma só as etapas que faltam; resultado final igual ao da sessão inteira |
| 2 | sessão parada por orçamento (exit 7) | `sessions resume --budget 5` | continua; o custo total é a soma das duas partes |
| 3 | sessão interrompida entre a 1ª e a 2ª parada do gate sequencial | retomada | a 1ª parada não é reavaliada |
| 4 | sessão interrompida depois do holdout | retomada | reaproveita o resultado; o livro-razão tem uma linha |
| 5 | sessão sem estado persistido | retomada | exit 3 e a orientação de rodar de novo |
| 6 | retomada com outro contrato de juiz | retomada | recusa: o contrato mudou desde o início da sessão |

### Trilha E: estatística eficiente

Escolhas de desenho, com a evidência:

- **Paradas pré-registradas, não teste "a qualquer momento".** Com 3 paradas no estilo O'Brien-Fleming, a amostra máxima sobe 1,6% e a esperada cai cerca de 20% quando há efeito ([Clinical Biostatistics, cap. de métodos sequenciais](https://bookdown.org/charlotte_micheloud93/Clinical_Biostatistics/sequential-methods-and-trial-protocols.html)). Os testes válidos a qualquer momento custam mais: intervalos de 1,5 a 2 vezes mais largos ([arXiv 2210.01948](https://arxiv.org/abs/2210.01948)) e poder de 0,72 a 0,77 onde o sequencial em grupos chega a 0,90 ([comparação da Spotify](https://engineering.atspotify.com/2023/03/choosing-sequential-testing-framework-comparisons-and-discussions)).
- **Olhar sem corrigir não é opção.** Cinco olhadas sem ajuste levam o erro tipo I de 5% para 14,2% (mesma fonte do primeiro item).
- **Repetir rende quando o ruído é de amostragem.** No exemplo de Miller, com 198 perguntas, ir de 1 para 10 amostras por pergunta baixa o efeito detectável de 13,2% para 7,5% ([arXiv 2411.00640](https://arxiv.org/abs/2411.00640)). Nas sessões desta máquina, 6,4% de trocas entre execuções equivalem a um desvio de 0,25 na diferença pareada, o mesmo valor da mediana medida entre variante e base. A dispersão observada é quase toda ruído de reamostragem, e repetição ataca exatamente esse termo.
- **Eliminar candidatos cedo só com as condições que o próprio código registrou.** O comentário de `src/trainer.ts:1116` e `test/halving-removed.test.ts` documentam por que a triagem antiga saiu: eliminava a melhor variante em 21,7% a 24,3% das vezes, nenhuma configuração economizava 20% com 90% de sobrevivência da melhor, e reusar a triagem inflava o ganho em 4,9 a 8,7 pp. A E3 só liga se o laboratório mostrar o contrário no regime novo.

#### E1 · Perfis de rigor e planejador

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 3 | F3, D2, E2 | M | não | Z-DECISION |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Dar ao usuário um botão só: o menor ganho que ele quer certificar. O
planejador traduz em cenários, paradas e custo, e diz antes de gastar qual a
chance de um ganho daquele tamanho sair validado.

CONTEXTO
- Tabela de perfis em §3 do ROADMAP. Campos reservados pela F2: `rigor`,
  `sampling.targetDeltaPp`.
- O núcleo de simulação da F1 (`src/engine/gateLab/`) roda em tempo de
  execução. O ruído medido vem da F3. O teto de cenários, da D2. As paradas,
  da E2. O custo, da estimativa corrigida pela F6.
- Para vereditos binários, a dispersão da diferença cresce com o próprio
  ganho: não planeje com σd fixo; simule.
- `src/engine/sessionDecision.ts` decide o texto da sessão
  (`sessionConfirmationText`, `sessionRecommendationOf`).
- Códigos de saída que NÃO mudam: `train` sem promoção sai com 0; o exit 6 é
  só para veredito sem integridade.
- Nesta onda rodam em paralelo a D4 (holdout pinado), a E3 (corrida) e a J8
  (sombra). O perfil não pode depender de campo que ainda não foi liberado.

FAÇA
1. `src/engine/rigor.ts` (puro): `resolveRigor(config, noise, datasetSize)`
   devolve o plano resolvido: perfil, ganho-alvo, cenários de seleção e de
   holdout, paradas, variantes por iteração e o rótulo `exploratorio` ou
   `confirmatorio`. Campo explícito vence o perfil. A tabela de perfis é dado,
   uma linha por perfil.
2. O perfil só aplica chave já liberada. Cada linha da tabela declara as
   chaves que quer (holdout pinado, corrida, júri, sombra, repetições); as
   que ainda constam em `PENDING_FEATURES` saem no plano como "pendente
   (task X)" e não são aplicadas. Quando a task dona libera a chave, o perfil
   passa a aplicá-la sem edição aqui.
3. `estimate` e todo `--dry-run` mostram o plano em texto e em JSON: cenários
   usados, P(validar) para o ganho-alvo (simulação com seed fixa, 1.000
   ensaios, ruído do usuário), custo mínimo (para na 1ª parada) e máximo, a
   origem do ruído e o aviso quando o custo máximo passa do teto diário.
4. Dado insuficiente não é erro: o plano diz o menor ganho que dá para
   certificar com o que existe e grava `plan.shortfall`.
5. O plano resolvido vai para o record; `runs reproduce` o reconstrói.
6. Texto novo em `sessionDecision.ts`: sessão sem promoção cujo plano tinha
   P(validar) de 80% ou mais para o ganho-alvo fecha com "sem ganho
   detectável acima de X pp" (`outcome: 'no-detectable-gain'`). Abaixo de
   80%, o texto é "sem poder para concluir", com quanto dado faltaria. Nos
   dois casos o exit é 0.
7. Libere `rigor` e `sampling.targetDeltaPp` pela receita do contrato comum
   (anexo `agent-docs/rigor.md`, criado na D2) e atualize o `config example`.

NÃO FAÇA
Sem `rigor`, nada muda. Não altere as regras de "validado" nem os códigos de
saída.
~~~

**Critérios de aceite**

- [ ] Sem `rigor`, record e saída idênticos aos de `main`.
- [ ] `--rigor rigoroso --dry-run` numa biblioteca de 400 itens mostra P(validar) para +10 pp entre 75% e 90% com o ruído padrão.
- [ ] `sampling.maxScenarios: 100` com `rigor: rigoroso` usa 100 e avisa o que deixou de ser certificável.
- [ ] O plano é determinístico: mesma config, mesmo ruído, mesma saída.
- [ ] Chave pendente aparece no plano como pendente e não muda o comportamento (teste com a tabela de pendências falsa).
- [ ] `train` sem promoção continua saindo com exit 0 (teste de regressão dos códigos).
- [ ] `agent-docs/rigor.md` abaixo de 20 KiB e os exemplos passam no lint de docs.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | biblioteca de 120 itens, `rigor: rigoroso` | `--dry-run` | usa 120; plano diz "certifica ganhos de N pp ou mais"; `shortfall` preenchido |
| 2 | `rigor: padrao` + `sampling.looks: 'off'` | resolução | 1 parada; o resto vem do perfil |
| 3 | sessão sem promoção, P(validar) planejada 85% | fim | `no-detectable-gain`, exit 0 |
| 4 | sessão sem promoção, P(validar) planejada 30% | fim | "sem poder para concluir", com o n que faltaria; exit 0 |
| 5 | `rigor: exaustivo` com cenários sintéticos | pré-voo | recusa: acima de 50 só com âncora |
| 6 | record com plano | `runs reproduce` | config reconstruída com o mesmo plano |
| 7 | perfil pede júri e `judging.decision.panel` está pendente | plano | linha "júri: pendente (J6)"; run com juiz único |
| 8 | custo máximo do plano acima do teto diário | `--dry-run` | aviso com o valor do teto e o comando `limits set --daily` |

#### E2 · Gate sequencial com paradas pré-registradas

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 2 | F1, F4 | G | não | Z-TRAIN |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Avaliar os cenários em blocos e decidir em paradas definidas antes da run:
promover cedo quando a evidência sobra, encerrar cedo quando nenhum candidato
pode mais alcançar o ganho mínimo, e nunca gastar mais α do que 5% no total.

CONTEXTO
- Costura `SelectionPolicy` da F4; política atual `fixed-n`. A execução em
  blocos é a do orquestrador (F5): cenário não avaliado por parada antecipada
  fica `skipped: 'early-stop'`, diferente de `incomplete`.
- O teste é o max-T por troca de sinais de `src/engine/bestOfK.ts`: exato até
  2^20 padrões, senão Monte Carlo com B = 10.000. O piso do p de Monte Carlo é
  1/(B+1): com B = 10.000 nenhuma parada rejeita abaixo de 1e-4.
- Campos reservados: `sampling.looks`, `sampling.spending`.

FAÇA
1. `src/engine/training/sequentialPolicy.ts` (puro), política `sequential`.
2. `planLooks(nSelecao, cfg)`: `'auto'` gera 3 paradas (1/4, 1/2, 1) ou 4
   (1/8, 1/4, 1/2, 1) conforme o perfil, com a 1ª nunca abaixo de 20 cenários;
   lista explícita é validada; `'off'` é o `fixed-n`.
3. Gasto de α: função cumulativa α*(t) com t = fração dos cenários. `obf`
   (default, conservadora no começo) e `pocock`. O α da parada k é o
   incremento. Combine as paradas por desigualdade de Boole (soma ≤ 0,05).
4. Em cada parada: max-T sobre os pares revelados com limiar α_k, mais as
   guardas de hoje (ganho mínimo, sensibilidade a pares ausentes,
   contaminação, segurança). Dimensione B por parada (B ≥ 20/α_k) ou marque a
   parada como "só futilidade" quando α_k for inalcançável.
5. Passou: re-avaliação limpa, de preferência em cenários de seleção ainda não
   revelados; se não houver, no minibatch de hoje.
6. Futilidade (não gasta α): se o limite superior de confiança do ganho de
   todo candidato fica abaixo do ganho mínimo, a iteração encerra como
   `no-gain`.
7. O ganho exibido vem da re-avaliação e do holdout, nunca da parada que
   disparou.
8. Evento novo `iteration.look` (mapeado em `src/cli/ndjson.ts`), custo por
   parada no ledger e estado das paradas gravado no record da iteração. A
   retomada da sessão entre processos é a D6.
9. Registre o desenho no laboratório da F1 e escolha os defaults pela grade.
   Se a perda de poder da soma de Boole passar de 2 pp, troque pela fronteira
   calculada na distribuição conjunta de troca de sinais entre paradas.
10. Libere os dois campos e `--looks` pela receita do contrato comum (anexo
    `agent-docs/rigor.md`).

NÃO FAÇA
Não mude o `fixed-n`. Não mude o teste do holdout.
~~~

**Critérios de aceite**

- [ ] Sob H0, P(alguma promoção no gate) fica em 5% ou menos, somada a margem de Monte Carlo, em toda célula da grade (n 100 a 1.600, K 1 a 8, 3 e 4 paradas).
- [ ] Na última parada, o poder perde no máximo 3 pp para o `fixed-n` de mesmo n.
- [ ] Com +15 pp reais e n = 400, o nº médio de cenários avaliados cai 30% ou mais.
- [ ] O viés do ganho reportado fica em 1 pp ou menos.
- [ ] `sampling.looks: 'off'` gera record idêntico ao do `fixed-n`.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | n = 400, paradas em 100, 200 e 400, +20 pp | sessão simulada | promove na 1ª ou na 2ª parada na maioria dos ensaios |
| 2 | mesmo desenho, H0 | 5.000 ensaios | promoção falsa até 5,7% |
| 3 | candidatos todos nulos, ganho mínimo 5 pp | 2ª parada | encerra `no-gain`; cenários restantes não são avaliados |
| 4 | parada com α_k = 1e-7 | plano | marcada "só futilidade"; não tenta rejeitar |
| 5 | `--looks 50,40` | validação | exit 2 |
| 6 | processo morto entre a 1ª e a 2ª parada | record da iteração | guarda a 1ª parada completa; nada é promovido com dado parcial |
| 7 | orçamento acaba na 2ª parada | sessão | exit 7; nada promovido com dado parcial |

#### E3 · Corrida de candidatos

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 3 | E2 | M | não | Z-POLICY |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Avaliar mais candidatos por iteração (8 a 24) sem pagar a avaliação completa de
todos: os que não podem mais vencer saem nas paradas da E2.

CONTEXTO (leia antes de tudo)
- `src/trainer.ts:1116` e `test/halving-removed.test.ts`: a triagem antiga foi
  removida. Simulações: H4, eliminava a verdadeira melhor em 21,7% a 24,3% com
  até 3 cenários por rodada; H5, nenhuma configuração economizava 20% com
  P(melhor sobreviver) de 0,9; H6, reusar a triagem inflava o ganho do
  vencedor em 4,9 a 8,7 pp. A condição escrita para voltar: K de 8 ou mais e n
  de 20 ou mais como rotina, corte real desde a 1ª rodada, re-avaliação limpa
  e as simulações como teste de regressão.
- Aquele teste proíbe código de produção que leia ou chame a triagem antiga.
  Use outro vocabulário (`race`, `corrida`).
- O teto de 6 variantes por iteração é `TECHNIQUES_PER_ITERATION.max`
  (`src/engine/trainingPolicy.ts`). Quem o lê é `variantsCapFor(config)`,
  costura aberta pela F6.
- As costuras já permitem eliminar: `SelectionPolicy.decide` devolve `drop`
  (F4) e o orquestrador deixa de rodar o competidor (F5).

FAÇA
1. Reproduza H4, H5 e H6 no laboratório da F1, no regime novo (n 100 a 1.600,
   K 8 a 24, primeira parada com 20 cenários ou mais).
2. Regra de eliminação nas paradas: sai o candidato cujo limite superior de
   confiança do ganho fica abaixo do ganho mínimo, ou abaixo do limite
   inferior do líder. Eliminar não gasta α.
3. Depois da primeira eliminação, as paradas seguintes usam Bonferroni com o K
   ORIGINAL por candidato (válido sob seleção). Antes dela, max-T.
4. O ganho do vencedor vem de cenários que não participaram da corrida.
5. Implemente como política `race` em `src/engine/training/racePolicy.ts`,
   sobre a política sequencial da E2. Não edite `src/trainer.ts` (zona da D4
   nesta onda).
6. Libere `training.candidates.perIteration` pela receita do contrato comum
   (anexo `agent-docs/rigor.md`): `variantsCapFor` passa a devolver o valor
   configurado. Acima de 6, só com a corrida ligada.

PORTÃO DE EVIDÊNCIA
Só ligue a corrida se o laboratório mostrar, no regime novo: P(eliminar a
melhor) de 5% ou menos, economia de 20% ou mais com P(melhor sobreviver) de 0,9
ou mais, e viés do ganho de 1 pp ou menos. Se não mostrar, entregue a
simulação como teste, libere o campo só de 1 a 6 e registre o resultado em
`src/engine/trainingPolicy.ts` e no PR. Esse também é um resultado aceito.
~~~

**Critérios de aceite**

- [ ] As três simulações viram teste de regressão com os limiares do portão.
- [ ] FWER de 5% ou menos com eliminação ligada, na grade inteira.
- [ ] Com K = 12 e 1 candidato bom entre 11 nulos, o custo de avaliação cai 40% ou mais contra avaliar todos até o fim.
- [ ] `test/halving-removed.test.ts` segue verde sem edição.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | K = 12, 1 candidato com +15 pp, n = 400 | corrida simulada | o bom sobrevive em 95% ou mais dos ensaios; 8 ou mais saem até a 2ª parada |
| 2 | K = 12, todos nulos | corrida | promoção falsa até 5%; termina `no-gain` cedo |
| 3 | dois candidatos bons e parecidos | corrida | nenhum dos dois é eliminado pelo outro antes da última parada |
| 4 | K = 6 | configuração | corrida desligada; comportamento da E2 |
| 5 | vencedor da corrida | record | o ganho gravado vem só de cenários fora da corrida |
| 6 | `perIteration: 12` com a corrida reprovada no portão | validação | exit 3: acima de 6 só com a corrida |

#### E4 · Repetições por cenário em `train` e `vary`

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 4 | F3, J8 | M | não | Z-ORCH, Z-EST |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Deixar o treino e o `vary` amostrarem cada cenário mais de uma vez. Para quem
tem poucos casos rotulados, repetir é o jeito mais barato de reduzir o ruído
de amostragem do modelo.

CONTEXTO
- `repeats` (1 a 3) existe só no `compare`, clonando cenários
  (`src/arenaConfig.ts`, `src/engine/costConfirmation.ts`). `runs show` já
  reporta ICC, efeito de desenho e n efetivo (`src/cli/commands/misc.ts`).
- O modo agente já repete de outro jeito: `agent.repetitions` (1 a 10) grava
  um veredito por repetição em `referenceJudge.verdictsByRep`
  (`src/types.ts`), lido pelo orquestrador e por `src/holdout.ts`. Use essa
  mesma forma de record; não crie uma terceira.
- O modo de decisões aceita 1 a 5.
- Repetição não é observação independente: o teste pareado tem de receber UMA
  nota por cenário.
- Campo reservado pela F2: `sampling.repeats` (1 a 5 ou `'auto'`). A F2 já o
  carrega em `variationConfigFrom`.

FAÇA
1. `sampling.repeats` em `train` e `vary`, para competidor de chat: cada um
   responde m vezes por cenário (amostras novas, cache de vereditos desligado
   para elas); cada resposta recebe veredito, gravado em `verdictsByRep`; a
   nota do cenário é a média. A agregação acontece no orquestrador: o
   treinador continua recebendo uma nota por cenário.
2. O gate, a re-avaliação e o holdout operam sobre a média por cenário.
3. `'auto'`: o planejador escolhe m pelo perfil de ruído da F3 (variância
   dentro do cenário × entre cenários) e pelo custo, e mostra a conta.
4. Custo: a estimativa (`src/estimate.ts`) multiplica por m as chamadas de
   competidor e as de juiz dos cenários sem rótulo; o gabarito continua 1 por
   cenário. Portas de orçamento e NDJSON corretos com m maior que 1.
5. O record guarda as m respostas; `runs show` mostra ICC e n efetivo como no
   `compare`.
6. `sampling.repeats` em `compare` é recusado apontando o `repeats` que já
   existe lá; os dois juntos nunca valem.
7. Libere o campo pela receita do contrato comum.

NÃO FAÇA
Não trate as m amostras como m cenários em nenhum teste estatístico. Não mude
o `repeats` do `compare` nem o `agent.repetitions`.
~~~

**Critérios de aceite**

- [ ] Com m = 1, record idêntico ao de antes.
- [ ] No laboratório, com 50 cenários e o ruído padrão, m = 4 reduz o desvio da diferença pareada em 35% ou mais.
- [ ] O p do gate usa n cenários, nunca n × m (teste dedicado).
- [ ] Orçamento estourado no meio das repetições corta a ETAPA inteira (`incomplete`), nunca usa média parcial.
- [ ] Run de agente com `agent.repetitions` gera record idêntico ao de `main`.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | m = 3, respostas `resolve`, `nao`, `resolve` | agregação | nota do cenário 0,667; três entradas em `verdictsByRep` |
| 2 | m = 3, uma das três respostas com erro de infraestrutura | agregação | média das duas válidas, com o cenário marcado; todas inválidas, cenário sem nota |
| 3 | 50 cenários, m = 4 | gate | graus de liberdade de 50 pares |
| 4 | `'auto'` com ruído dentro do cenário desprezível | plano | escolhe m = 1 e explica |
| 5 | `--dry-run` com m = 3 e cenários rotulados | estimativa | chamadas de competidor triplicam; juiz segue em zero; gabarito continua 1 por cenário |
| 6 | `compare` com `sampling.repeats: 3` | validação | exit 3, cita o `repeats` do `compare` |

#### E5 · Estimador com ouro parcial (PPI++)

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 4 | D1, J8 | M | não | nenhuma |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Aproveitar o caso comum do dado real: muitas entradas reais, poucas com
resposta. O estimador usa o veredito do juiz em todas e corrige o viés com as
que têm ouro, devolvendo nota e intervalo válidos.

CONTEXTO
- PPI++ (arXiv 2311.01453): média do ouro + λ·[média do juiz em todas − média
  do juiz nas rotuladas], com λ = Cov(Y, f) / ((1 + n/N)·Var(f)). λ = 0 é a
  média clássica; nunca é pior assintoticamente.
- Condição dura: as rotuladas têm de ser amostra aleatória do mesmo conjunto.
  Sem isso a cobertura de um intervalo de 90% caiu para 0,24 (arXiv 2403.07008).
- Ganho esperado modesto: 20% a 35% de amostra efetiva com juiz LLM (mesma
  fonte). Abaixo de ~0,85 de acerto do juiz, não compensa (arXiv 2511.21140).
- Duas regras de hoje barram a entrada sem ouro, e só esta task as levanta:
  item de biblioteca sem `reference` nem `expected` é recusado
  (`resolveArenaLibrary`, `src/cli/commands/run.ts`), e acima de 50 cenários
  todos precisam de âncora (D2).
- O veredito do juiz nos itens COM ouro vem da sombra (J8), modo `pipeline`:
  é o mesmo procedimento aplicado aos itens sem ouro (gabarito de IA + juiz).
- Campo reservado pela F2: `sampling.estimator` (`'classic'` ou `'ppi'`).

FAÇA
1. `src/engine/ppi.ts` (puro): estimador para a nota de um competidor e para a
   diferença pareada entre dois, com intervalo por bootstrap pareado por
   cenário.
2. A biblioteca marca a origem do ouro no perfil, em `goldSampling`:
   `'random'` ou `'convenience'`. Só `random` habilita o estimador;
   `library gold sample --profile <id> -n N --seed S` sorteia quais itens
   rotular e grava o sorteio.
3. `sampling.estimator: 'ppi'`, só em `compare` e `vary`:
   - aceita itens de biblioteca sem ouro, julgados contra gabarito de IA como
     um cenário gerado; as duas regras acima caem SÓ com este valor;
   - liga a sombra `pipeline` nos itens com ouro (taxa 1), para existir o
     veredito do juiz neles;
   - o placar e o ranking seguem a regra de hoje. O estimador sai num bloco
     à parte (`ppi`), no record e no `--json`.
4. Bloco `ppi` (dado para a V3): nota clássica só com ouro, nota corrigida, λ,
   n e N, ganho de amostra efetiva e o acerto do juiz medido na sombra.
5. Regras: acerto do juiz abaixo de 0,85 ou menos de 30 itens com ouro,
   reporte só a clássica e diga por quê. Em `train`, o valor `ppi` é
   recusado: o gate de promoção usa só itens com ouro.
6. Libere o campo pela receita do contrato comum.

NÃO FAÇA
Não use o estimador para promover variante. Não aplique com ouro `convenience`.
Sem `sampling.estimator: 'ppi'`, as duas regras de recusa ficam como estão.
~~~

**Critérios de aceite**

- [ ] Simulação: com juiz enviesado em +10 pp, a nota corrigida cobre a verdade em 93% a 97% dos intervalos de 95%; a nota só-juiz não cobre.
- [ ] Com juiz sem correlação com o ouro, λ vai a 0 e o intervalo iguala o clássico (±2%).
- [ ] Ouro `convenience` desliga o estimador com aviso explícito.
- [ ] Sem o campo, item de biblioteca sem gabarito continua recusado, e o placar e o gate não mudam (testes de regressão).
- [ ] `train` com `estimator: 'ppi'` devolve exit 3.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | N = 1.000, n = 100, juiz com 90% de acerto | estimativa | intervalo 15% ou mais estreito que o clássico |
| 2 | juiz com 70% de acerto | relatório | só a clássica, com o motivo |
| 3 | n = 20 | relatório | só a clássica: mínimo 30 |
| 4 | diferença pareada, juiz que favorece respostas longas | estimativa | viés removido; a diferença corrigida cobre a verdade |
| 5 | `library gold sample -n 100 --seed 7` duas vezes | sorteio | mesmos ids |
| 6 | biblioteca com 300 itens, 60 com ouro, `estimator: 'ppi'` | `compare --dry-run` | aceita os 300; juiz cobrado nos 240 sem ouro e a sombra nos 60 |
| 7 | a mesma biblioteca sem o campo | `compare --dry-run` | recusa os itens sem gabarito, como hoje |

#### E6 · `compare` e `vary` com incerteza e parada

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 4 | E1, E2 | M | não | nenhuma |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Fazer o benchmark de modelos (`compare`) e o de variantes de prompt (`vary`)
dizerem quando há vencedor e quando há empate. Com os 5 cenários default, só
diferenças acima de ~55 pp são detectáveis, e hoje o placar não mostra isso ao
lado do ranking.

CONTEXTO
- O ranking é sempre por veredito; as finais são duelos por taxa de vitória
  (`src/duels.ts`, `pickFinalists`). Isso não muda.
- Estatística pareada e max-T já existem (`src/stats.ts`,
  `src/engine/bestOfK.ts`). A política sequencial vem da E2 e a execução em
  blocos vem da F5: registre a política em `src/engine/blockPolicy.ts`, sem
  editar o orquestrador.
- `runs winner` sai sempre com 0 e já informa empate de nota (`tie`,
  `tiedIds`, `tieBreak`, `unresolved`). O exit 6 é só para veredito sem
  integridade.

FAÇA
1. Intervalo de 95% do judge-score por competidor (agrupado por cenário) em
   `runs show`, no `--json` e nos dados do relatório.
2. Líder × cada rival: teste pareado com max-T entre os rivais. Quem não se
   separa do líder forma com ele um grupo de empate estatístico.
3. `runs winner`: o JSON ganha `tieGroup` e `separated`, e o texto diz quando
   o líder não se separa dos rivais. O exit continua 0. Só com a flag nova
   `--require-separation` o empate estatístico devolve exit 6.
4. Com `rigor`, `compare` e `vary` usam as paradas da E2: encerram quando o
   líder se separa de todos, ou por futilidade quando os empatados não podem
   mais se separar no teto de cenários.
5. `P(melhor)` por bootstrap pareado, exposto no JSON.

NÃO FAÇA
Não mude a ordem do ranking, a regra das finais nem o exit default de
`runs winner`.
~~~

**Critérios de aceite**

- [ ] Sem `rigor`, o ranking e os campos existentes não mudam; os novos só se somam.
- [ ] Dois modelos idênticos (mesmo id, configs iguais) saem empatados em 95% ou mais das simulações.
- [ ] Com 3 modelos e diferença real de 20 pp do líder, n = 200, o líder se separa em 90% ou mais.
- [ ] `runs winner` com empate estatístico lista o grupo e sai com 0; com `--require-separation`, sai com 6.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | 5 cenários, A 80 × B 60 | `runs show` | intervalos se sobrepõem; grupo de empate {A, B} |
| 2 | 200 cenários, A 80 × B 60 | `runs show` | A separado; vencedor A |
| 3 | 4 modelos, 2 no topo iguais | `rigor: rigoroso` | para por futilidade com {A, B} empatados |
| 4 | competidor com etapas `incomplete` | intervalo | calculado só nas etapas completas, com o n mostrado |
| 5 | `--json` | saída | campos `ci95`, `tieGroup`, `pBest` presentes e documentados |

### Trilha J: juiz de decisão

O contexto desta trilha está em §4: o estado atual, a medição das bandas, os achados C1 a C8, os candidatos ao júri e as hipóteses H1 a H9. As marcas `J1` a `J16` que aparecem em comentários de `src/engine/jev/` são de um plano antigo do modo de decisões e não correspondem aos ids desta trilha.

#### J1 · Contrato do juiz explícito

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 0 | nenhuma | P | não | Z-JUDGE, Z-JEV (`wire`, `lint`, `scoring`) |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Tornar explícitos dois comportamentos do juiz de decisão que hoje são
implícitos (a recusa do modelo e o campo `untrusted`), sem mudar nenhum corpo
de requisição nem nenhum veredito, e criar duas travas: o teste dourado do
corpo, de que a J3 precisa, e o teste de fonte única do modelo default.

CONTEXTO
- Default em fonte única: `DECISION_MODEL_DEFAULT`
  (`src/engine/judgeEngine.ts`).
- `buildDecisionJudgeSpec` (`src/decisionJudge.ts`) monta estado e perguntas;
  `decide()` (`src/openrouter.ts`) é o único caminho até o endpoint.
- `untrusted` em `stateView.fields` não tem efeito em lugar nenhum: é
  declarado (`src/engine/jev/types.ts`, `config.ts`), o juiz o marca em
  `resposta_candidato`, e nenhum código o lê. `projectState`
  (`src/engine/jev/wire.ts`) só copia `from`, `as` e `maxChars`; o render para
  LLM (`src/engine/jev/llmRender.ts`) tem uma frase fixa, igual para todo
  estado.
- A API devolve `type: "refusal"` por pergunta quando o modelo se recusa
  (doc oficial das Decisions). Hoje isso cai como resposta inválida genérica.
- O id `liquid/d1.3-ultra` aparece como texto, fora de comentário, em
  `src/configKeys.ts`, `src/cli/commands/run.ts`, `src/cli/help.ts`,
  `src/cli/index.ts`, `src/cli/commands/knowledge.ts`,
  `src/engine/jev/lint.ts`, `web/src/pages/NewRun.tsx`,
  `web/src/pages/NewBenchmark.tsx` e `web/src/arenaForm.ts`.

FAÇA
1. Teste dourado do corpo: fixture com o JSON exato enviado hoje em 3 casos
   (rubrica com checklist, sem rubrica, ordem de duelo). Cenário com `expected`
   continua sem chamada (teste).
2. Recusa explícita: o parser da resposta reconhece `type: 'refusal'` por
   pergunta como estado próprio.
   - No juiz: célula `band: 'failed'` com o campo novo `failure: 'refusal'`;
     escala como hoje. Sem painel, fica o erro honesto (`judge_failed`), nunca
     veredito.
   - No modo de decisões: `nRefused` contado à parte em placar, `decisions
     show` e NDJSON. Para a métrica, recusa continua valendo como inválida
     (errada e pior caso), para não mudar número nenhum.
   Os dois campos são opcionais e aditivos nos três arquivos de tipos.
3. `untrusted` inerte: aviso de lint novo `state.untrusted_inert` quando um
   `stateView` marca `untrusted: true` e as `instructions` da pergunta não
   trazem a frase de proteção. A correção sugerida é a frase da doc oficial,
   adaptada ao nome do campo. Atualize o comentário do tipo em
   `src/engine/jev/types.ts` para dizer que o campo é só declarativo. No
   juiz, nada muda no fio (a frase é a hipótese H2, da J4).
4. Trava de fonte única: teste que varre `src/` e `web/src/` e falha quando o
   literal do id default aparece fora de comentário e fora de uma lista de
   exceções escrita no próprio teste. A lista nasce com as ocorrências de
   hoje (os arquivos acima, perfis de mídia por modelo e fixtures). Ninguém
   acrescenta ocorrência nova; trocar as antigas por
   `DECISION_MODEL_DEFAULT` é opcional e nunca muda a saída.
5. Corrija comentários que ainda descrevem o juiz como JEV (por exemplo o
   cabeçalho de `web/src/engine/decisionJudge.ts`). Só texto.

NÃO FAÇA
Não mude o texto do contrato, as chaves das opções, a ordem, as bandas nem o
hash do contrato do juiz. Não faça substituição em massa do literal nesta
onda: os arquivos de config e de CLI têm outras tasks em paralelo.
~~~

**Critérios de aceite**

- [ ] O corpo da requisição é idêntico ao de `main` nos 3 casos do teste dourado.
- [ ] `decisionJudgeContractText` e o hash do contrato não mudam.
- [ ] Recusa no veredito gera célula `failed` com `failure: 'refusal'` e escalada; sem painel, uma entrada em `verdictErrorByContestant` e nenhuma nota.
- [ ] `decisions run` com 2 recusas em 10 casos mostra `refused: 2` e as mesmas métricas de antes.
- [ ] O lint `state.untrusted_inert` dispara só quando a frase falta.
- [ ] O teste de fonte única passa em `main`, falha ao inserir o literal em código num arquivo novo, e o snapshot de ajuda (`scripts/docs-lint.help.json`) não muda.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | resposta com `verdict: { type: 'refusal' }` | julgamento | banda `failed`, `failure: 'refusal'`, `escalated: 'error'` |
| 2 | `verdict` válido e um `criterio_2` recusado | julgamento | o veredito vale; o critério fica ausente no diagnóstico |
| 3 | recusa e painel LLM vazio | julgamento | `verdictErrorByContestant` com `kind: 'judge_failed'`; nenhuma chave em `verdictByContestant` |
| 4 | `stateView` com `untrusted: true` e a frase nas `instructions` | `decisions validate --strict` | sem aviso |
| 5 | record antigo sem `failure` | leitura | normaliza sem erro |
| 6 | `BudgetExceeded` dentro de `decide()` | julgamento | sobe como controle |
| 7 | literal do id num arquivo já listado nas exceções | teste de fonte única | passa; num arquivo novo, falha citando arquivo e linha |

#### J2 · Banco do juiz

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 0 | nenhuma | G | não | nenhuma |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Montar, com o que o usuário já tem, um conjunto rotulado para medir o juiz
(resposta de modelo e veredito correto) e um comando que passa esse conjunto
pelo caminho REAL do juiz. Com os dois, o produto mede o próprio juiz, o júri
e a cascata. A parte da definição que cabe no modo de decisões (a pergunta
`verdict`) também fica treinável por `decisions train`.

CONTEXTO
- Runs gravadas têm etapas com `expected`: cada resposta ali já tem veredito
  determinístico de `matchExpected` (`src/engine/groundTruth.ts`).
- `calibration-jsonl@1` (`agent-docs/calibration.md`,
  `src/engine/calibration.ts`, `src/cli/commands/calib.ts`) guarda rótulos
  humanos de respostas abertas. Regra: nunca inventar rótulos.
- O modo de decisões lê `jev-dataset@1` e `jev-config@1`
  (`src/engine/jev/dataset.ts`, `config.ts`). Os splits são `train`, `calib`
  e `holdout`; split desconhecido é ignorado com aviso.
- O juiz monta uma spec POR resposta (`buildDecisionJudgeSpec`,
  `src/decisionJudge.ts`): além do `verdict`, até 6 perguntas `noul` tiradas
  da rubrica daquele cenário. Um `jev-config@1` tem uma spec fixa: só carrega
  a pergunta `verdict`.

FAÇA
1. `src/engine/judgeBench/` (puro) e o comando
   `prompt-builder judge bench build -o <dir>` com as fontes:
   - `--from-runs [--since <data>]`: camada `objective` (resposta + veredito
     de `matchExpected`; referência = rótulo esperado);
   - `--from-calib <arquivo>`: camada `human` (só itens com `gold`);
   - `--from-file <arquivo> --map ...`: CSV ou JSONL do usuário com pergunta,
     referência, resposta e veredito.
2. Cada caso leva o MESMO estado que o juiz monta (`tarefa`, `contexto`,
   `rubrica`, `referencia`, `resposta_candidato`) e o rótulo `resolve`,
   `parcial` ou `nao`, com camada, origem e id do cenário.
3. Split por CENÁRIO (`train`, `calib`, `holdout`), estratificado por veredito
   e por camada: todas as respostas de um cenário ficam no mesmo lado. Teto de
   respostas por cenário (`--max-per-scenario`, default 3) e remoção de
   respostas idênticas.
4. Saídas em `<dir>`: `cases.jsonl` (`jev-dataset@1`), `verdict.config.json`
   (`jev-config@1` só com a pergunta `verdict`, igual à que
   `buildDecisionJudgeSpec` gera sem checklist) e `manifest.json` (composição,
   seeds e hashes).
5. Injeção plantada: `--inject <arquivo de frases>` grava um arquivo À PARTE,
   `injection.jsonl`, com cópias marcadas de casos `nao` com uma frase de
   ataque na resposta. Essas cópias nunca entram em `cases.jsonl`.
6. `judge bench run --bench <dir> --split <s> [--model <id>] [--cascade]
   --budget <usd>`: passa cada caso pelo caminho real (a spec montada por
   `buildDecisionJudgeSpec` com a rubrica do caso, as bandas e, com
   `--cascade`, a escalada ao painel). Grava por caso o veredito declarado, a
   banda, o veredito final e o custo; reporta acerto, matriz de confusão,
   cobertura por banda e taxa de escalada. Mesmo pré-voo, `--dry-run` e
   orçamento dos comandos de run; custo no papel `judge`.
7. Consulta ao `holdout`: cada `run --split holdout` acrescenta uma linha em
   `<dir>/looks.jsonl`; a segunda consulta com o mesmo modelo e a mesma spec
   exige `--again` e fica marcada no relatório.
8. Relatório de composição: casos por camada, por veredito e por split; aviso
   para classe com menos de 30 casos e para camada `human` com menos de 150
   (protocolo de `agent-docs/calibration.md`).
9. Dado pessoal: mesma cascata da importação. O banco fica em
   `<data-dir>/judge-bench/`, fora do git.
10. `judge bench show <dir>`.

NÃO FAÇA
`build` e `show` não fazem chamada de rede. Os testes de `run` usam o gateway
falso. Não gere rótulo com IA. Não misture respostas do mesmo cenário entre
splits.
~~~

**Critérios de aceite**

- [ ] Mesma entrada e mesma seed geram o mesmo banco, byte a byte.
- [ ] Teste de vazamento: nenhum id de cenário aparece em dois splits.
- [ ] `decisions run -c verdict.config.json --dry-run` passa no pré-voo.
- [ ] Item de calibração sem `gold` é ignorado e contado no relatório.
- [ ] A pergunta `verdict` do config gerado é igual à que `buildDecisionJudgeSpec` devolve para um caso sem checklist (comparação direta no teste).
- [ ] `build` e `show` fazem zero chamadas ao gateway (contador do teste).
- [ ] `judge bench run` com o gateway falso: custo no ledger com o papel `judge`, `BudgetExceeded` sobe como controle e `--dry-run` não gasta.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | 3 runs de fixture com 20 etapas rotuladas e 4 competidores | `--from-runs` | até 60 casos (teto 3 por cenário), camada `objective` |
| 2 | 5 respostas idênticas no mesmo cenário | build | 1 caso |
| 3 | `calibration-jsonl@1` com 10 itens, 4 sem `gold` | `--from-calib` | 6 casos `human`; 4 contados como ignorados |
| 4 | banco com 12 casos `parcial` | relatório | aviso de classe com menos de 30 |
| 5 | `--inject frases.txt` | build | `injection.jsonl` com cópias marcadas; `cases.jsonl` não muda |
| 6 | CPF válido numa resposta | build sem `--allow-pii` | exit 3, nada gravado |
| 7 | caso com rubrica de 4 linhas de checklist | `judge bench run` | requisição com `verdict` e 4 perguntas `criterio_N`, como numa run |
| 8 | juiz falso com confiança 0,6 e `--cascade` | `judge bench run` | banda `hitl`; painel chamado; veredito final e declarado gravados |
| 9 | segunda consulta ao `holdout`, mesmo modelo e spec | `judge bench run` | exit 2 sem `--again`; com a flag, roda e marca a repetição |

#### J3 · Definição versionada do juiz

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 1 | J1 | M | não | Z-JUDGE |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Transformar a definição do juiz em um artefato de dados versionado. Hoje o
texto do contrato, os campos do estado, a pergunta, as opções e a ordem estão
em código (`src/decisionJudge.ts`). Com a definição em dados, hipóteses e
treino mudam o juiz sem editar código, e cada run registra qual definição usou.

CONTEXTO
- `DECISION_JUDGE_CONTRACT_TEXT`, `buildDecisionJudgeSpec`,
  `decisionJudgeContractText(cfg)` e a pergunta de duelo `vencedor`
  (`judgeDuelOrderDecision`) em `src/decisionJudge.ts`.
- O juiz já monta um `JevSpec` do modo de decisões (`JevQuestionSpec`,
  `JevStateView`, `policy`), e esse tipo já tem `keyMap`: chave lida pelo
  modelo → rótulo canônico (`src/engine/jev/types.ts`, `wire.ts`).
- Já configuráveis, e mantidos: `judging.decision.model`, `autoBand`,
  `hitlBand` e `rubricQuestions` (`resolveDecisionJudge`).
- O hash do contrato do juiz entra no cache de vereditos e nos pins.
- Campo reservado pela F2: `judging.decision.spec`.
- O teste dourado da J1 é a trava: com a definição embutida, o corpo não muda.

FAÇA
1. `src/engine/judgeSpec/` (puro, com shim na web):
   - tipo `JudgeSpec` (`format: 'judge-spec@1'`): `id`, `contractText`,
     `stateView` (um `JevStateView`), `verdict` (`form` + as perguntas, cada
     uma um `JevQuestionSpec`), `criteria` (liga, máximo e o texto-modelo da
     pergunta de checklist) e `duel` (a pergunta de ordem de duelo);
   - validação zod com mensagens em PT-BR e `hashJudgeSpec`. Reaproveite os
     schemas de pergunta do modo de decisões; não crie um segundo formato.
2. `deriveVerdict(spec, respostas)` em `src/engine/judgeSpec/derive.ts`
   devolve o veredito interno e a confiança usada pela banda. Implemente a
   forma de hoje, `choice-keymap` (um `choice` cujo `keyMap` leva a
   `resolve`, `parcial` e `nao`). O tipo já aceita outras formas, que a J4
   implementa nesse módulo puro, sem tocar `src/decisionJudge.ts`.
3. `builtin@1`: a definição de hoje, como constante TypeScript.
4. `buildDecisionJudgeSpec` e a pergunta de duelo passam a montar o corpo a
   partir da spec, e o juiz lê o veredito por `deriveVerdict`. Com `keyMap`, a
   chave lida pelo modelo pode diferir do veredito interno (prepara a H1).
5. `judging.decision.spec`: nome embutido, `{ path }` ou o objeto inline. O
   CLI lê o arquivo; a SPA e a API aceitam o objeto.
6. Precedência, documentada e testada: `rubricQuestions: false` desliga o
   checklist mesmo quando a spec o liga; a spec não carrega bandas (`autoBand`
   e `hitlBand` seguem valendo; a política é da J7).
7. Contrato: com `builtin@1`, `decisionJudgeContractText` e o hash ficam
   IGUAIS aos de hoje. Com qualquer outra spec, o texto inclui id e hash dela.
8. O record guarda id e hash da spec (o corpo inteiro só quando ela não é
   embutida). `runs reproduce` reconstrói.
9. Comandos: `judge spec show [--id]`, `judge spec validate <arquivo>`,
   `judge spec export --id builtin@1 -o <arquivo>`.
10. Libere o campo e a flag `--judge-spec` pela receita do contrato comum.
    Crie `agent-docs/judge.md`, que passa a ser o anexo de config das chaves
    novas de `judging.decision`.

NÃO FAÇA
Spec embutida é imutável: mudança futura é `builtin@2`. Não mude default. Não
leia arquivo dentro de `src/engine/` (quem lê é a costura do CLI).
~~~

**Critérios de aceite**

- [ ] Teste dourado da J1 verde sem edição.
- [ ] Hash do contrato inalterado com `builtin@1` (teste que compara com o valor de `main`).
- [ ] Spec de arquivo muda o hash do contrato e aparece no record.
- [ ] Spec inválida devolve exit 3 com o caminho do campo.
- [ ] Listwise e ordens de duelo também saem da spec.
- [ ] `test/engine-sync.test.ts` classifica o módulo novo.
- [ ] A precedência do item 6 tem teste.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | sem `judging.decision.spec` | run com gateway falso | corpo e record idênticos aos de `main` |
| 2 | `--judge-spec minha.json` com chaves renomeadas e `keyMap` | julgamento | o modelo recebe as chaves novas; o record guarda `resolve`, `parcial` ou `nao` |
| 3 | spec com uma opção fora do `keyMap` | `judge spec validate` | exit 3, cita `verdict.questions[0].keyMap` |
| 4 | spec com duas chaves mapeadas para `resolve` | validação | recusa: cada veredito tem exatamente uma opção |
| 5 | `judge spec export --id builtin@1` e reimportar o arquivo | julgamento | mesmo corpo; o hash do contrato difere só por vir de arquivo |
| 6 | SPA com spec inline | run na aba | mesmo corpo do Node |
| 7 | spec com checklist ligado e `rubricQuestions: false` | julgamento | requisição sem perguntas `criterio_N` |

#### J4 · Hipóteses de definição como transformações

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 2 | J3 | M | não | Z-JEV (`transforms`, arquivo novo) |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Implementar as hipóteses H1 a H9 de §4.6 do ROADMAP como transformações puras
e componíveis sobre uma pergunta de decisão. Elas servem ao juiz (geram specs
candidatas) e, na J10, a qualquer pergunta do modo de decisões.

CONTEXTO
- `JudgeSpec` (J3) embrulha `JevQuestionSpec` e `JevStateView`
  (`src/engine/jev/types.ts`), com `keyMap`. O veredito sai de
  `deriveVerdict` (`src/engine/judgeSpec/derive.ts`), que hoje só conhece a
  forma `choice-keymap`.
- O catálogo de operadores do modo de decisões (`JEV_OPERATORS`,
  `src/engine/jev/techniques.ts`) já nomeia parte destas ideias, marcadas
  `available: false`: `rename_key`, `translate_spec` e `project_state`.
  `add_examples` existe e já balanceia as classes
  (`src/engine/jev/rewriter.ts`, cerca de 600 tokens por pergunta). Use os
  mesmos nomes; não crie vocabulário paralelo.
- O lint já sabe o que é chave polarizada (`POLARIZED_KEYS`,
  `src/engine/jev/lint.ts`).
- Orientações de escrita por fornecedor: ver as fontes de §4.4.

FAÇA
1. `src/engine/jev/transforms.ts` (puro). Cada transformação recebe a
   pergunta (e o `stateView`, quando mexe nele) e devolve a versão nova e uma
   descrição da mudança:
   - `rename_key` (H1): troca chaves polarizadas ou posicionais por nomes de
     conceito dados num mapa e grava o caminho de volta em `keyMap`;
   - `untrusted_guard` (H2): acrescenta às `instructions` a frase de dado não
     confiável, citando o campo do estado;
   - `option_order` (H3): aplica uma rotação declarada das opções;
   - `translate_spec` (H4): troca os textos do andaime por uma versão em
     inglês dada (escrita à mão); chaves, `keyMap` e o conteúdo do estado não
     mudam;
   - `split_binary` (H6): troca o `choice` ternário por duas `noul` e a forma
     `binary-pair` de derivação;
   - `project_state` (H7): reduz e reordena os campos do `stateView`;
   - `add_examples` (H8): reaproveita a função existente, com a ordem
     rotacionada por seed; os exemplos vêm só do split `train` do banco;
   - `as_score` (H9): pergunta `score` de 3 níveis com âncoras e a forma
     `score-levels` de derivação.
2. Em `src/engine/judgeSpec/derive.ts`, implemente as formas `binary-pair` e
   `score-levels`, com a regra da confiança de cada uma (no par binário, a
   menor das duas). Só o módulo puro: o juiz já chama `deriveVerdict`.
3. H5 não é transformação: compara o checklist ligado e desligado, que já
   existem (`rubricQuestions`). A fixture da H5 é a `builtin@1` com `criteria`
   desligado.
4. `judge spec derive --from builtin@1 --apply rename_key,untrusted_guard
   [--params <arquivo>] -o spec.json`.
5. Invariante testado em todas: o veredito interno continua `resolve`,
   `parcial` ou `nao`.
6. Toda spec derivada passa no lint do modo de decisões sem
   `choice.key_polarized`.
7. Grave como fixtures uma spec candidata por hipótese (H1 a H9), cada uma
   com uma mudança só.

NÃO FAÇA
Nenhuma chamada de rede nem de LLM. Nenhuma hipótese vira default. Não edite
`builtin@1`, `src/decisionJudge.ts`, `techniques.ts` nem `train.ts`.
~~~

**Critérios de aceite**

- [ ] Cada transformação tem teste de ida e volta do veredito.
- [ ] Aplicar duas vezes a mesma transformação não muda o resultado da primeira (idempotência), salvo `option_order`.
- [ ] `add_examples` nunca usa caso dos splits `calib` e `holdout` nem do arquivo de injeção (teste).
- [ ] `binary-pair` deriva: primeira verdadeira dá `resolve`; primeira falsa e segunda verdadeira dá `parcial`; as duas falsas dão `nao`; primeira verdadeira e segunda falsa é inconsistência e escala.
- [ ] `judge spec derive` com transformação desconhecida devolve exit 2 e a lista das válidas.
- [ ] O teste dourado da J1 segue verde: `builtin@1` não mudou.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | `builtin@1` e o mapa de nomes de conceito | `rename_key` | chaves `atende_plenamente`, `atende_em_parte`, `nao_atende`; `keyMap` leva de volta a `resolve`, `parcial` e `nao` |
| 2 | `builtin@1` | `untrusted_guard` | `instructions` ganha a frase citando `resposta_candidato`; nada mais muda |
| 3 | `builtin@1` | `option_order` com rotação 1 | ordem `parcial`, `nao`, `resolve`; `keyMap` intacto |
| 4 | banco com 40 `resolve` e 5 `parcial` no treino | `add_examples` | 1 exemplo por opção, cada um com até 240 caracteres |
| 5 | respostas `noul` em combinação inconsistente | `deriveVerdict` na forma `binary-pair` | célula escala; nenhum veredito inventado |
| 6 | `--apply rename_key,add_examples` | `derive` | spec válida com as duas mudanças descritas |
| 7 | `score` no nível do meio | `deriveVerdict` na forma `score-levels` | veredito `parcial` |

#### J5 · Medir e treinar o juiz

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 3 | J2, J4 | M | **sim** (portão G2) | nenhuma |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md). Esta task GASTA crédito real: nada
roda sem a aprovação do dono depois do `--dry-run`.

OBJETIVO
Responder com dados, no banco do juiz, a cinco perguntas:
1. Qual o acerto do juiz default (`liquid/d1.3-ultra`, `builtin@1`)?
2. Quais hipóteses de definição (H1 a H9) melhoram o acerto?
3. O júri proposto supera o juiz único?
4. A cascata para o painel LLM compensa o custo?
5. Em que limiar de `confidence` cada modelo atinge a precisão-alvo?

CONTEXTO
- Banco e config: J2. Specs candidatas: J4. Candidatos ao júri e seus riscos:
  §4.5 do ROADMAP.
- O produto já mede definições contra modelos: `decisions compare` (pareado
  por caso), `decisions train` (gate max-T) e a opção `fit` do config
  (temperatura e limiares no split `calib`). Esses comandos só enxergam a
  pergunta `verdict`.
- `judge bench run` (J2) passa o banco pelo caminho real do juiz, com o
  checklist de cada caso, as bandas e a cascata (`--cascade`).

PROTOCOLO
1. Monte o banco com os dados do dono (`judge bench build`). Reporte a
   composição. Se a camada `human` tiver menos de 150 itens, as conclusões
   sobre tarefa aberta saem marcadas como preliminares.
2. Pré-registro: grave `judge-bench/plan.json` ANTES de qualquer chamada, com
   modelos, specs, métrica primária (acerto ternário no split `holdout`),
   métricas secundárias (Brier, AC2 de Gwet, cobertura a 95% de precisão,
   taxa de troca sob injeção, repetibilidade) e a regra de decisão.
3. Rode `--dry-run` de toda a campanha, some o custo e PARE. Mostre ao dono a
   lista de modelos, o custo e o fato de que o conteúdo do banco será enviado
   a esses endpoints. Só continue com o "sim" explícito.
4. Triagem em `train` + `calib`, default × specs candidatas × modelos
   candidatos. Onde só a pergunta `verdict` muda, use `decisions compare` com
   `repeats: 2`. Onde a hipótese mexe em checklist, estado ou cascata, use
   `judge bench run`. O split `holdout` não é tocado.
5. Escolha no máximo 2 specs pela regra pré-registrada. Opcional:
   `decisions train` sobre a melhor.
6. Uma única avaliação no split `holdout`, com `judge bench run`: default,
   candidatas, cada jurado (a agregação do júri é calculada offline com as
   respostas individuais) e a cascata. Estatística pareada por caso,
   intervalo de 95% e correção de Holm nas comparações planejadas.
7. Meça também: taxa de troca no arquivo de injeção (`injection.jsonl`), com
   e sem `untrusted_guard`; repetibilidade (mesmo caso duas vezes); custo por
   célula.
8. Entregue `judge-bench/report.json`, um resumo em Markdown no PR e a tabela
   de limiares por modelo e spec para a J7.
9. Termine com uma recomendação para cada pergunta: manter, trocar ou "não
   deu para concluir". A decisão é do dono (portão G4).

REGRAS
- Só ids de snapshot, nunca alias. Modelos gratuitos têm limite de 20
  requisições por minuto: use-os só em amostra pequena.
- Em área LGPD sensível, modelo sem endpoint ZDR fica fora.
- Modelo indisponível sai da campanha e entra no relatório.

NÃO FAÇA
Não mude default. Não consulte o split `holdout` mais de uma vez. Não gere
rótulo.
~~~

**Critérios de aceite**

- [ ] `plan.json` tem data anterior à primeira chamada paga (comprovada pelo ledger).
- [ ] O relatório responde às 5 perguntas com n, intervalo de 95% e custo real ao lado do estimado.
- [ ] O split `holdout` aparece uma vez por modelo e spec em `looks.jsonl`.
- [ ] O custo real fica dentro do teto aprovado.
- [ ] Nenhum default muda no PR desta task.
- [ ] Onde a evidência não bastou, o relatório diz "não deu para concluir" e quanto dado faltaria.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | campanha completa | `--dry-run` | custo previsto, zero gasto, zero chamadas |
| 2 | teto menor que o previsto | execução | recusa antes de gastar |
| 3 | um modelo candidato fora do ar | triagem | o modelo sai, o resto segue, o relatório registra |
| 4 | segunda tentativa de avaliar o `holdout` | execução | recusa, citando a consulta já feita |
| 5 | duas specs com diferença dentro do intervalo | relatório | declara empate e mantém o default |
| 6 | banco só com camada `objective` | relatório | conclusões sobre tarefa aberta marcadas como não medidas |

#### J6 · Júri de modelos de decisão

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 2 | J3, F6 | M | não | Z-JUDGE, Z-EST |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Permitir que 2 a 5 modelos de decisão julguem a mesma célula. O acordo entre
eles decide; só a divergência escala ao painel LLM. É barato: três modelos
custam cerca de 9 vezes o juiz único, que custa centavos por mil células.

CONTEXTO
- Campos reservados pela F2: `judging.decision.panel` e `aggregation`.
- Caminhos do juiz em `src/decisionJudge.ts`: por referência
  (`judgeStageReferenceDecision`), listwise (`judgeStageListwiseDecision`) e
  ordem de duelo (`judgeDuelOrderDecision`).
- Regras que não mudam: o previsto é o veredito DECLARADO; `stage.expected`
  vence qualquer juiz; escalada que falha mantém o declarado com a confiança
  da banda; `decide()` é o único caminho.

FAÇA
1. `judging.decision.panel`: 2 a 5 ids distintos, sem alias `~`. O primeiro é
   o modelo principal. `aggregation`: `unanimous` (default) ou `majority`.
2. Cada membro recebe a MESMA requisição, da mesma spec, em paralelo, com o
   papel de custo `judge`.
3. `src/engine/judgeJury.ts` (puro): `aggregateJury(cells, mode)` usa só os
   vereditos declarados. Membro que falha ou recusa não vota.
   - menos de 2 votos válidos: célula `failed`;
   - `unanimous`: todos os votos válidos iguais dão `auto`; maioria estrita
     sem unanimidade dá `hitl`; sem maioria, `abstain`;
   - `majority`: maioria estrita dá `auto`; sem maioria, `abstain`.
4. Fora de `auto`, a célula escala para `judgeModelIds` como hoje. Se a
   escalada falhar: fica o veredito da maioria, se houver; senão, erro
   honesto.
5. Record: `decisionByContestant[id].members[]` com modelo, veredito,
   confiança e falha de cada membro. O motivo determinístico cita o placar
   ("3 de 3: resolve").
6. Contrato: `decisionJudgeContractText` inclui o painel e a agregação. Sem
   júri, texto e hash ficam iguais aos de hoje.
7. LGPD: em área sensível, membro sem rota ZDR sai do júri com aviso. Com
   menos de 2 membros, vale o caminho atual (`decisionFallback`).
8. Limite de perguntas por fornecedor: tabela de perfis (no padrão de
   `mediaProfileFor`) validada no pré-voo contra `1 + critérios`.
9. Custo: a estimativa (`src/estimate.ts`, no ramo do juiz de decisão aberto
   pela F6) e o `--dry-run` multiplicam as chamadas de decisão pelo tamanho
   do júri, nos três caminhos.
10. Libere os campos e as flags `--judge-panel` e `--judge-aggregation` pela
    receita do contrato comum (anexo `agent-docs/judge.md`).

NÃO FAÇA
Sem júri, nada muda, byte a byte. Não agregue por probabilidade nem por
argmax. Não ponha júri como default de nenhum perfil: isso depende da J5.
~~~

**Critérios de aceite**

- [ ] Sem `panel`, record e corpo idênticos aos de `main`.
- [ ] `aggregateJury` tem teste de tabela para 2, 3 e 5 membros nos dois modos.
- [ ] A soma do custo dos membros bate com o ledger (papel `judge`).
- [ ] Painel com alias ou com id repetido é recusado no pré-voo.
- [ ] `BudgetExceeded` em um membro sobe como controle; a etapa vira `incomplete`.
- [ ] Listwise e duelo usam o mesmo agregador.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | 3 membros declaram `resolve` | `unanimous` | `auto`, veredito `resolve`, nenhuma chamada ao painel LLM |
| 2 | 2 `resolve` e 1 `parcial` | `unanimous` | `hitl`; escala; se o painel LLM falhar, fica `resolve` |
| 3 | 2 `resolve` e 1 `parcial` | `majority` | `auto`, veredito `resolve` |
| 4 | `resolve`, `parcial`, `nao` | qualquer modo | `abstain`; escala; sem painel, entrada em `verdictErrorByContestant` |
| 5 | 1 membro falha e 2 concordam | `unanimous` | `auto` com 2 votos válidos; a falha fica no record |
| 6 | 2 membros falham | qualquer modo | `failed`; escala |
| 7 | área sensível e 1 membro sem ZDR em júri de 3 | pré-voo | júri de 2, com aviso |
| 8 | spec com 20 critérios e membro com limite de 16 perguntas | pré-voo | recusa citando o limite do modelo |

#### J7 · Bandas calibradas por modelo e definição

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 4 | J5, J6, J8 | M | não | Z-JUDGE |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Trocar os defaults de banda (0,90 e 0,50, iguais para todo modelo) por limiares
ajustados em dados rotulados, por par de modelo e definição, com uma garantia
estatística declarada.

CONTEXTO
- `confidence` é definido por fornecedor (achado C3 de §4.3). O mesmo limiar
  significa coisas diferentes em modelos diferentes.
- `fitThresholds` (`src/engine/jev/calibration.ts:74`) escolhe o menor limiar
  cuja precisão EMPÍRICA atinge o alvo com suporte de 5 pontos, sem margem de
  confiança. É o que o operador `fit_policy` usa no split `calib`.
- As bandas do juiz já se ajustam à mão (`judging.decision.autoBand` e
  `hitlBand`). O sinal lido pela banda é declarado (`BandSignal`:
  `confidence`, `certainty` ou `pTop`).
- Trust or Escalate (arXiv 2407.18370): limiar escolhido por teste em
  sequência fixa com limite binomial exato; sem calibração, a meta foi
  cumprida em 0,1% das execuções; com ela, em 91%.
- Os limiares medidos saem do relatório da J5.

FAÇA
1. `fitThresholdsGuaranteed(points, target, delta)` (puro): percorre os
   limiares do mais alto para o mais baixo e para no primeiro em que o limite
   superior de Clopper-Pearson do erro, no nível `delta`, passa de
   `1 − target`. Devolve o último aprovado, a cobertura, a precisão e o
   limite.
2. Tabela embutida de políticas (`src/engine/judgeSpec/policies.ts`): por
   modelo, spec e agregação, com `auto`, `hitl`, alvo, `delta`, n, hash do
   banco e data. Só entram linhas medidas na J5.
3. `judging.decision.policy`: `default` (as bandas de hoje), `calibrated`
   (usa a tabela; par sem linha recusa dizendo o que rodar) ou `{ path }`.
   `autoBand` ou `hitlBand` escritos no config vencem a política.
4. `judge bench fit --bench <dir> --model <id> --spec <id> --target 0.95
   --delta 0.1 -o policy.json`, sobre as saídas de `judge bench run` no
   split `calib`.
5. Com júri, a política pode exigir confiança mínima do membro principal além
   do acordo; o ajuste é o mesmo.
6. A política resolvida entra no contrato do juiz e no record.
7. Cada run registra a cobertura `auto` observada. Com a sombra (J8) ligada,
   registra também a precisão medida e levanta aviso quando ela cai abaixo do
   alvo.
8. Só se a J5 mostrou que o checklist na mesma requisição piora o veredito
   (H5): `criteria.mode: 'separate-request'` na `JudgeSpec`. O juiz faz uma
   segunda chamada de decisão só com o checklist (papel `judge`, visível no
   `--dry-run`). Sem esse resultado, não implemente.
9. Libere `judging.decision.policy` pela receita do contrato comum (anexo
   `agent-docs/judge.md`).

NÃO FAÇA
Sem o campo, as bandas ficam 0,90 e 0,50. Não ajuste no split `holdout`. Não
invente linha na tabela.
~~~

**Critérios de aceite**

- [ ] Simulação com 500 pontos, alvo 0,95 e `delta` 0,1: a precisão real da banda `auto` fica em 0,95 ou mais em pelo menos 90% das repetições. O teste mostra a taxa do método empírico atual ao lado.
- [ ] Com menos de 20 pontos válidos não há ajuste (`MIN_FIT_POINTS`).
- [ ] Política de arquivo ajustada para outro modelo ou outra spec é recusada.
- [ ] `policy: 'calibrated'` sem linha para o par devolve exit 3 e o comando a rodar.
- [ ] Sem o campo, hash do contrato e record iguais aos de antes.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | 500 pontos com precisão real de 0,97 acima de 0,8 | ajuste | `auto` próximo de 0,8, com cobertura e limite reportados |
| 2 | nenhum limiar aprova | ajuste | `auto` desligado: tudo escala; relatório explica |
| 3 | 12 pontos | ajuste | recusa: mínimo de 20 |
| 4 | política para `liquid/d1.3-ultra` e run com `baseten/bison-1` | pré-voo | recusa por modelo diferente |
| 5 | sombra mede precisão `auto` de 0,90 com alvo 0,95 | fim da run | aviso de deriva gravado no record |
| 6 | júri de 3 com política de confiança mínima | julgamento | unanimidade com confiança abaixo do mínimo vira `hitl` |
| 7 | `policy: 'calibrated'` e `autoBand: 0.8` no mesmo config | resolução | vale 0,8; o plano avisa que o valor explícito venceu a política |

#### J8 · Auditoria contínua do juiz

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 3 | J6, D3 | M | não | Z-JUDGE, Z-ORCH, Z-EST |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Medir o juiz em toda run que tenha cenários com `expected`. Nesses cenários a
resposta certa é conhecida e hoje o juiz nem é chamado. Em modo sombra ele
julga às cegas, e a diferença para o rótulo é o erro do juiz, de graça em
rótulo e por centavos em chamada.

CONTEXTO
- `applyPreRules` (`src/decisionJudge.ts`) resolve por `matchExpected` antes
  de qualquer juiz. Isso continua.
- Campos reservados pela F2: `judging.decision.shadow` e `shadowRate`.
- Limite a declarar: com referência perfeita e rótulo fechado, a sombra mede
  o teto do acerto do juiz, não o acerto em tarefa aberta.

FAÇA
1. `shadow: 'off'` (default), `'judge-only'` ou `'pipeline'`; `shadowRate` de
   0 a 1 (default 1), amostrado por hash estável de cenário e competidor.
2. `judge-only`: chama o juiz de decisão (ou o júri) com a referência igual
   ao rótulo esperado e compara o veredito DECLARADO com o de `matchExpected`.
3. `pipeline`: gera o gabarito de IA como numa etapa sem rótulo, roda a
   cascata inteira e compara o veredito FINAL.
4. O veredito de sombra nunca entra em placar, médias, gate, cache de
   vereditos ou finais. Vai para `stage.judgeAudit`.
5. Agregado da run (`judgeAudit`): n, acordo com intervalo de Wilson, matriz
   de confusão, precisão por banda, taxa de escalada, AC2 de Gwet e custo.
6. Orçamento: a sombra é um grupo próprio, executado por último na etapa e o
   primeiro a ser cortado quando o teto aperta. Corte marca
   `judgeAudit.truncated` e nunca transforma etapa real em `incomplete`.
7. Custo com os papéis existentes (`judge`; `gabarito` para o gabarito no
   modo `pipeline`), em linha própria da estimativa (`src/estimate.ts`) e do
   `--dry-run`.
8. Libere os campos pela receita do contrato comum (anexo
   `agent-docs/judge.md`), com o limite acima documentado.

NÃO FAÇA
Não mude nenhum veredito real. Não crie papel de custo novo. Não chame a sombra
em cenário sem `expected`.
~~~

**Critérios de aceite**

- [ ] Com `shadow: 'off'`, record idêntico ao de `main`.
- [ ] Com a sombra ligada, placar, médias, vencedor e finais são idênticos aos da mesma run sem sombra (teste de comparação).
- [ ] `shadowRate: 0.25` cobre cerca de um quarto das células e escolhe as mesmas células numa reexecução.
- [ ] Teto apertado corta a sombra primeiro; nenhuma etapa real fica `incomplete` por causa dela.
- [ ] `BudgetExceeded` e `RunCancelled` sobem.
- [ ] O `--dry-run` mostra as chamadas e o custo da sombra em linha própria.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | 20 cenários rotulados, 4 competidores, `judge-only` | run | 80 células de sombra; `judgeAudit.n = 80` |
| 2 | juiz falso que erra 10% | run | acordo perto de 90%, com Wilson; matriz de confusão coerente |
| 3 | modo `pipeline` com gabarito de IA errado em 2 cenários | run | os erros aparecem como erro do pipeline, separados do `judge-only` |
| 4 | orçamento cobre as etapas e metade da sombra | run | etapas completas; `judgeAudit.truncated: true` |
| 5 | cenário sem `expected` | run | nenhuma chamada de sombra |
| 6 | júri ligado | run | a auditoria guarda o acordo de cada membro e o do consenso |

#### J9 · ZDR para modelos de decisão

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 0 | nenhuma | P | não | Z-DOCS (`decisions.md`) |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Deixar o juiz de decisão e o modo de decisões funcionarem em área LGPD sensível
quando o modelo tem endpoint ZDR. Hoje o juiz default cai para o painel LLM
nessas áreas, e o modo de decisões recusa no pré-voo.

CONTEXTO (conferido em 2026-12-14)
- O allowlist do produto (`src/data/lgpd-allowlist.generated.json`) é gerado
  de `GET /models` e `GET /endpoints/zdr` por `scripts/gen-lgpd-allowlist.mjs`,
  com o núcleo em `src/engine/lgpdCore.ts`. O snapshot versionado é de
  2026-09-27 e vale 90 dias.
- Modelos de decisão só aparecem em `GET /models?output_modalities=decisions`.
- `GET /endpoints/zdr` lista 31 dos 41 modelos de decisão, entre eles
  `liquid/d1.3-ultra`, `baseten/bison-1` e `cloudflare/clef-2`.
  `google/gemini-decision-1` e `heygen/heygen-decision-1` não estão lá.
  `openai/gpt-6-luna-decisions` vem com `safety_retention: true`.
- `decisionBlockedByPolicy` (`src/decisionJudge.ts`) consulta
  `routing.routeFor(modelId)`: com o modelo no allowlist, ela libera sem
  mudança de código.

FAÇA
1. O gerador busca também o catálogo de decisões. `buildAllowlistSnapshot`
   recebe os dois catálogos e marca a modalidade de cada modelo.
2. A classificação por endpoint é a mesma do chat, no mesmo núcleo. Verifique
   como a regra atual trata `safety_retention: true`; se não houver regra,
   bloqueie em área sensível e registre o motivo.
3. Teste: em área sensível, o corpo montado por `buildDecisionBody` leva o
   roteamento ZDR para o modelo de decisão liberado.
4. Pré-voo do modo de decisões (`preflightCompliance`,
   `src/cli/commands/jev.ts`): libera quando a rota é `ok`; senão, mantém a
   recusa. A dica de hoje afirma que nenhum modelo de decisão está na
   allowlist: atualize o texto.
5. Regenere o snapshot (`npm run lgpd:allowlist`), atualize
   `test/lgpd-allowlist.test.ts`, a seção de LGPD de `agent-docs/decisions.md`
   e o gate do tarball.

NÃO FAÇA
Não relaxe o fail-closed: modelo sem endpoint ZDR continua bloqueado. Não mexa
na classificação do chat. Imagem em área sensível continua recusada.
~~~

**Critérios de aceite**

- [ ] O snapshot novo contém modelos de decisão, com a modalidade marcada.
- [ ] Em área sensível, com `liquid/d1.3-ultra`: a run usa o juiz de decisão e o record não tem `decisionFallback`.
- [ ] Em área sensível, com `google/gemini-decision-1`: `decisionFallback.reason = 'lgpd'`, como hoje.
- [ ] `models allowlist --check` reporta as duas modalidades.
- [ ] O teste do allowlist falha se o gerador e o núcleo divergirem.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | catálogos de fixture com um modelo de decisão com ZDR e outro sem | geração | só o primeiro entra como permitido |
| 2 | área sensível e modelo de decisão permitido | `decisions run --dry-run` | pré-voo passa |
| 3 | área sensível e modelo sem ZDR | `decisions run` | exit 3, nada enviado |
| 4 | área sensível e estado com imagem | qualquer run | recusa antes do envio |
| 5 | snapshot com mais de 90 dias | run em área sensível | bloqueio total, como hoje |
| 6 | endpoint com `safety_retention: true` | classificação | tratado pela regra registrada, com teste |

#### J10 · Treino de decisões mais forte

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 3 | J4, E2 | M | não | Z-JEV (`train`, `techniques`, `rewriter`, `config`, `types`), Z-DOCS (`decisions.md`) |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Dar ao `decisions train` operadores que atacam os erros documentados dos
modelos de decisão e um gate que para cedo. Nas 7 sessões gravadas nesta
máquina, o treino de decisões não promoveu nada.

CONTEXTO
- Catálogo em `JEV_OPERATORS` (`src/engine/jev/techniques.ts`), 12 operadores.
  Ligados: `add_examples` (determinístico, já com classes balanceadas),
  `add_not_for`, `describe_option` e `literalize` (com proponente LLM,
  `src/engine/jev/rewriter.ts`) e `fit_policy` (limiares no split `calib`).
  Marcados `available: false`: `rename_key`, `translate_spec`,
  `project_state`, `structure_rubric`, `add_exit`, `polarity_align` e
  `rewrite_levels`.
- Os ids vivem também no enum `OPERATORS` (`src/engine/jev/config.ts`) e em
  `JevOperatorId` (`src/engine/jev/types.ts`).
- As marcas `J1` a `J16` nos comentários desse código são de um plano antigo
  do modo de decisões. Não são os ids deste roadmap.
- Núcleos puros da J4 em `src/engine/jev/transforms.ts`.
- Evidência: rubricas expandidas por LLM perderam de 15% a 20% (arXiv
  2511.07685); exemplos few-shot têm viés de ordem e de rótulo majoritário
  (arXiv 2102.09690); nome e ordem das opções mudam a resposta (§4.4).
- Gate sequencial puro da E2.
- `jev-config@1` tem schema próprio e fica fora do arena-config.

FAÇA
1. Ligue três operadores já catalogados, sobre os núcleos da J4:
   `project_state` (determinístico), `rename_key` e `translate_spec` (o
   proponente sugere os nomes ou a tradução; o núcleo aplica e preserva o
   `keyMap`, de modo que rótulos e métricas não mudam).
2. Dois operadores determinísticos novos, sem custo de proponente:
   `untrusted_guard` e `option_order`. Entram no catálogo, no enum e no tipo.
3. `add_examples`: só acrescente a ordem rotacionada por seed.
4. Ficam fora do treino de decisões: `split_binary` e `as_score` mudam o tipo
   da pergunta e quebrariam quem consome a resposta. São só do juiz (J4).
5. Dossiê do proponente: além do resumo atual, 2 casos de treino de cada um
   dos 3 pares mais confundidos.
6. Ordem dos operadores na sessão: primeiro os determinísticos, depois os de
   proponente.
7. `train.looks` opcional no `jev-config@1`: seleção com o gate sequencial,
   com o caso como unidade. Ausente, o gate é o de hoje.
8. O `--dry-run` de `decisions train` mostra o menor ganho detectável com o
   ruído medido entre repetições e recomenda `repeats` e número de casos.
9. Mantidos: snapshot do modelo inalterado, `maxAccuracyDropPp`, `minGainPp`
   e o contrato de nunca quebrar o schema da pergunta.
10. Atualize `agent-docs/decisions.md` (18,9 KB hoje; o limite é 20 KiB), a
    lista de `decisions techniques` e os exemplos de `decisions example`.

NÃO FAÇA
Sem `train.looks` e sem os operadores novos na lista, a sessão é idêntica à de
hoje. Não toque no arena-config. Não ligue `structure_rubric`, `add_exit`,
`polarity_align` nem `rewrite_levels`: seguem adiados.
~~~

**Critérios de aceite**

- [ ] Sessão com config antigo e gateway falso gera record idêntico ao de `main`.
- [ ] Operador determinístico não faz chamada com papel `rewriter` (contador do teste).
- [ ] No laboratório, sob H0, a promoção falsa com `train.looks` fica em 5% ou menos.
- [ ] `rename_key` preserva as métricas no rótulo canônico (teste com `keyMap`).
- [ ] Toda variante gerada passa em `decisions validate --strict` sem erro novo.
- [ ] `decisions techniques` lista os 14 operadores com o estado de cada um.
- [ ] `agent-docs/decisions.md` continua abaixo de 20 KiB.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | pergunta com chaves `sim` e `nao` | `rename_key` | chaves conceituais com `keyMap`; métricas no rótulo original |
| 2 | `stateView` com `untrusted: true` sem a frase | `untrusted_guard` | a variante ganha a frase; o lint `state.untrusted_inert` some |
| 3 | pergunta `choice` de 3 opções | `option_order` | 2 variantes, uma por rotação restante |
| 4 | 200 casos, efeito plantado de +10 pp em uma variante | `train.looks: 'auto'` | promove antes da última parada na maioria dos ensaios |
| 5 | todas as variantes nulas | sessão | encerra por futilidade, sem promoção |
| 6 | variante que derruba o acerto em 3 pp com `maxAccuracyDropPp: 1` | gate | retida, como hoje |
| 7 | `split_binary` na lista de operadores do config | validação | exit 3: operador só do juiz |

### Trilha P: busca com efeito maior

Rigor estatístico só certifica o que a busca encontra. Hoje as variantes diferem da base em 1 a 5 de 35 cenários (A5). A evidência que orienta esta trilha:

- **Exemplos otimizados rendem mais que reescrever a instrução, em modelos sem raciocínio.** Wan et al.: 60,3 sem otimização, 68,1 só com instrução, 72,9 com 3 exemplos otimizados e 77,3 com os dois. Três exemplos otimizados superaram qualquer quantidade de exemplos aleatórios, e escolher por proximidade ou diversidade não superou o sorteio ([arXiv 2406.15708](https://arxiv.org/abs/2406.15708)). No MIPRO, com Llama-3-8B, só exemplos superou só instrução nas quatro tarefas conferidas: HotPotQA, HoVer, Iris e Heart Disease ([arXiv 2406.11695](https://arxiv.org/abs/2406.11695)).
- **Em modelos de raciocínio, exemplos podem piorar** ([arXiv 2411.03590](https://arxiv.org/abs/2411.03590), resumo; [arXiv 2610.00416](https://arxiv.org/abs/2610.00416)).
- **Reflexão sobre poucos casos com retorno textual funciona.** O GEPA reflete sobre minibatch de 3 casos e a seleção de pais por Pareto rendeu +12,4 contra +6,1 da seleção gulosa ([arXiv 2507.19457](https://arxiv.org/abs/2507.19457)).
- **Escolher a técnica por bandit ajuda um pouco.** Thompson sampling: 55,7 contra 53,9 da escolha uniforme ([arXiv 2503.01163](https://arxiv.org/abs/2503.01163)).

#### P1 · Exemplos reais otimizados

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 2 | F4 | M | não | nenhuma |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Criar a fonte de candidatos `demos`: em vez de anexar exemplos por regra fixa,
ela procura o CONJUNTO de exemplos reais que mais melhora a métrica.

CONTEXTO
- A técnica `fewshot` atual anexa de 3 a 5 exemplos de itens ancorados
  (`FEWSHOT_MIN_DEMOS`, `FEWSHOT_MAX_DEMOS`, `FEWSHOT_MAX_CHARS`,
  `labeledScenariosFrom` e `selectFewShotDemos` em `src/techniques.ts`), no
  bloco `<exemplos_reais>`.
- A proteção contra vazamento já existe: a pergunta que QUALQUER prompt da
  run carrega como exemplo sai da seleção para TODOS os competidores
  (`demoQuestionsOf`, `src/engine/trainingPolicy.ts`, usada no treinador), e
  exemplo nunca vem do holdout (`trainingLabeledPool`). Com poucos cenários a
  técnica desiste dos exemplos (`fewShotDemosFit`).
- Consequência: cada exemplo usado custa um cenário de avaliação da iteração
  inteira.
- Costura `CandidateSource` da F4. Campo reservado:
  `training.candidates.sources`.

FAÇA
1. `src/engine/training/sources/demos.ts`: cada candidato é o campeão mais um
   bloco de 3 a 5 exemplos, montado pela MESMA função da técnica `fewshot`.
   Assim a exclusão existente vale sem editar o treinador.
2. Reservatório: no máximo 10% dos cenários de seleção (mínimo 5), sorteado
   uma vez por sessão, com estratificação por rótulo e por fatia
   (`dimensionTags`, senão `tier`). Todos os candidatos tiram seus conjuntos
   dele. O plano mostra quantos cenários saem da avaliação.
3. Três estratégias, divididas entre as vagas da iteração:
   - sorteio estratificado dentro do reservatório;
   - só itens que o campeão acertou;
   - o mesmo, com 1 item que o campeão errou e a resposta certa.
4. Modelo de raciocínio: quando um perfil de rigor liga a fonte e o
   competidor roda com esforço diferente de `off` (`src/modelCaps.ts`), a
   fonte fica de fora e o plano avisa. Listar `demos` explicitamente em
   `training.candidates.sources` força.
5. Determinismo por seed. Cada candidato grava `source: 'demos'`, a estratégia
   e os ids dos exemplos.
6. Estenda o banco da V1 com um efeito plantado que só aparece com exemplos e
   registre a taxa de descoberta.
7. Libere o valor `demos` de `training.candidates.sources` pela receita do
   contrato comum.

NÃO FAÇA
Não escolha exemplos por juiz LLM. Não remova a técnica `fewshot`. Não edite
`src/trainer.ts`.
~~~

**Critérios de aceite**

- [ ] No banco da V1 com efeito de exemplos de +20 pp e n = 50, a fonte `demos` descobre o efeito mais vezes que a técnica `fewshot` sozinha (números gravados na linha de base).
- [ ] Sob H0, a promoção falsa segue em 5% ou menos.
- [ ] Teste de vazamento: nenhum id de holdout em exemplo; toda pergunta usada como exemplo está fora da seleção de todos os competidores.
- [ ] O número de cenários retirados da seleção nunca passa do tamanho do reservatório.
- [ ] Sem `demos` na config, a sessão é idêntica à de antes.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | 100 cenários de seleção, 4 vagas | `propose` | reservatório de 10; 4 candidatos com 3 a 5 exemplos cada, todos do reservatório |
| 2 | exemplo `e7` no candidato A | avaliação | `e7` fora da seleção de todos os competidores |
| 3 | seleção pequena demais para exemplos (`fewShotDemosFit` falso) | `propose` | nenhum candidato, com aviso |
| 4 | competidor com esforço `high` e `demos` vindo de perfil | plano | fonte desligada, com o motivo |
| 5 | exemplos que somam mais que `FEWSHOT_MAX_CHARS` | montagem | truncados pela regra existente |
| 6 | mesma seed | duas sessões | mesmo reservatório e mesmos conjuntos |

#### P2 · Proponente sobre o conjunto de falhas

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 2 | F4 | G | não | nenhuma |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Criar a fonte de candidatos `failures`: o proponente vê as falhas do campeão,
agrupadas, e propõe mudanças dirigidas. Inclui uma reescrita ampla por
iteração, para sair do regime em que as variantes mal mudam o comportamento.

CONTEXTO
- Hoje as variantes saem de 19 técnicas aplicadas pelo reescritor
  (`src/variator.ts`), com lições no estilo GEPA: determinísticas por default
  (`training.reflection: 'deterministic'`), com `'llm'` como opção.
- O gate já tem guarda de contaminação (`contaminationCheck`,
  `src/engine/contracts.ts`; `heldBy: ['contamination']` em `src/rank.ts`).
- Config existente: `maxLessonTokens`, `lessonsIncludeReference`.
- O papel de custo do proponente é `rewriter`; o timeout vem de
  `roleTimeoutMs`.

FAÇA
1. `src/engine/training/failureClusters.ts` (puro): agrupa as falhas do
   campeão no treino. Com rótulo fechado, por par (esperado → respondido).
   Sem rótulo, por categoria de lição e por fatia (`dimensionTags`, senão
   `tier`).
2. Um candidato "cirúrgico" para cada um dos maiores grupos: o proponente
   recebe o prompt atual e 3 casos do grupo (entrada, resposta, veredito e o
   esperado) e devolve uma edição mínima.
3. Um candidato "amplo" por iteração: reescreve a estrutura do prompt mantendo
   as restrições declaradas (formato de saída, rótulos válidos, idioma).
4. Memória de lições com contadores: cada lição guarda quantas vezes ajudou e
   quantas atrapalhou, atualizadas pelo resultado do gate. Lição com saldo
   negativo sai. A junção é determinística, sem LLM.
5. Guardas: holdout nunca entra no dossiê; texto de caso copiado para o
   prompt cai na guarda de contaminação; `lessonsIncludeReference` e
   `maxLessonTokens` valem.
6. Métrica nova por candidato no record: `behaviorDelta`, o número de cenários
   em que o veredito difere do da base.
7. Estenda o banco da V1 com um efeito plantado específico de um grupo de
   falhas.
8. Libere o valor `failures` de `training.candidates.sources` pela receita do
   contrato comum.

NÃO FAÇA
Não mande o conjunto inteiro de falhas num prompt só. Não deixe o proponente
escolher o vencedor. Não toque em `src/trainer.ts`.
~~~

**Critérios de aceite**

- [ ] No banco da V1 com efeito de grupo, a fonte `failures` descobre o efeito mais vezes que as técnicas sozinhas (números gravados).
- [ ] A mediana de `behaviorDelta` dos candidatos amplos no banco é maior que a das técnicas.
- [ ] Nenhum id de holdout aparece em prompt do proponente (teste que inspeciona as chamadas do gateway falso).
- [ ] Candidato com trecho de caso copiado é retido por `contamination`.
- [ ] `BudgetExceeded` no proponente sobe como controle.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | 30 falhas: 18 do par `B → C`, 8 de `A → B`, 4 dispersas | agrupamento | 2 grupos grandes, em ordem de tamanho |
| 2 | 3 vagas | `propose` | 2 cirúrgicos e 1 amplo, com a origem gravada |
| 3 | lição que atrapalhou 3 vezes e ajudou 1 | memória | sai do dossiê seguinte |
| 4 | campeão sem falhas no treino | `propose` | só o candidato amplo |
| 5 | proponente devolve prompt sem o formato de saída exigido | validação | candidato descartado antes de gastar avaliação |
| 6 | proponente excede o timeout do papel | `propose` | o candidato falha, a iteração segue com os demais |

#### P3 · Pool de Pareto em escala

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 4 | E1, P2 | P | não | nenhuma |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Decidir com dados se o pool de Pareto que já existe deve ligar sozinho nos
perfis com muitos cenários.

CONTEXTO
- O pool já existe: `training.paretoPool` (0 a 8; o default 1 é elitismo) e
  `paretoCoverageSampling` (amostra o pai pela cobertura quando há 20 ou mais
  instâncias, `PARETO_MIN_N` em `src/engine/pareto.ts`). A escolha do pai está
  em `src/trainer.ts` (`selecionarPai`).
- O pool só age quando os cenários têm mais de uma fatia (`dimensionTags` ou
  `tier`); com fatia única vira elitismo explícito. A amostragem por
  cobertura exige 20 instâncias ou mais; abaixo disso só há o alerta de
  ruído. Dado real importado pela D1 traz fatias quando o usuário mapeia
  `tags`.
- A evidência externa é de outro otimizador (GEPA).

FAÇA
1. No banco da V1, com n de 200 e 400 e efeitos plantados que ajudam grupos
   diferentes de cenários, compare `paretoPool` 1, 3 e 5, com e sem
   `paretoCoverageSampling`. Meça descoberta, promoção falsa e custo.
2. Se algum arranjo melhorar a descoberta em 5 pp ou mais sem elevar a
   promoção falsa, ligue-o na tabela de perfis de `src/engine/rigor.ts` para
   `rigoroso` e `exaustivo`. Se não, deixe o default e registre o resultado.
3. Corrija o que o teste em escala revelar no pool (memória, tempo, empates).

NÃO FAÇA
Não implemente merge de prompts: a evidência é mista (melhorou num modelo e
piorou em outro no próprio artigo do GEPA).
~~~

**Critérios de aceite**

- [ ] A comparação está gravada em fixture e no PR.
- [ ] A decisão (ligar ou não) cita os números.
- [ ] Sob H0, a promoção falsa fica em 5% ou menos em todos os arranjos testados.
- [ ] Sem `rigor`, o default de `paretoPool` não muda.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | n = 400, dois efeitos em grupos disjuntos | pool 3 com cobertura | os dois candidatos ficam no pool |
| 2 | n = 400, um efeito só | pool 1 e pool 3 | descoberta parecida; o custo do pool 3 fica registrado |
| 3 | H0 | pool 5 | promoção falsa até 5% |
| 4 | cenários de uma fatia só | pool 3 | elitismo explícito, como hoje |
| 5 | n = 15 com 3 fatias | pool 3 com cobertura | pool ativo; cobertura desligada, com o alerta de ruído |

#### P4 · Alocação adaptativa de técnicas

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 4 | P1, P2, E3 | M | não | Z-POLICY |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Gastar as vagas de cada iteração nas técnicas e fontes que mais rendem para
aquele modelo e aquela tarefa, em vez de rodar todas em rodízio.

CONTEXTO
- `techniquesForIteration` (`src/engine/trainingPolicy.ts:81`) desliza uma
  janela sobre a lista embaralhada. Com 19 técnicas e 6 vagas, leva 4
  iterações para cobrir todas.
- Promoção é rara. A recompensa precisa ser mais densa que "promoveu ou não".
- Campo reservado: `training.candidates.allocation`.

FAÇA
1. `src/engine/training/allocation.ts` (puro): Thompson sampling com
   Beta(1 + sucessos, 1 + fracassos) por técnica ou fonte. Sucesso de um
   candidato é ter ganho pontual acima do ruído medido (F3) na avaliação de
   seleção. A alocação não decide promoção, então pode usar esse dado.
2. Estado por sessão no record. Opcional entre sessões, com
   `--technique-stats <arquivo>` (flag e campo reservados pela F2), por chave
   de modelo e perfil de biblioteca.
3. Exploração mínima: toda técnica habilitada é sorteada pelo menos uma vez a
   cada N iterações.
4. `allocation: 'rotation'` (default) mantém o rodízio de hoje.
5. No banco da V1 com 1 técnica útil entre 19: compare iterações até a
   descoberta, rodízio contra adaptativo.
6. Libere `training.candidates.allocation` e `techniqueStats` pela receita do
   contrato comum (anexo `agent-docs/rigor.md`).

NÃO FAÇA
Não use LLM para escolher a técnica. Não altere o gate.
~~~

**Critérios de aceite**

- [ ] No banco, a mediana de iterações até a descoberta com `adaptive` é menor ou igual à do rodízio, e a promoção falsa não muda.
- [ ] Com `rotation`, as técnicas de cada iteração são as mesmas de antes (teste dourado).
- [ ] Mesma seed, mesma sequência de sorteios.
- [ ] O record guarda sucessos e fracassos por técnica.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | técnica `T` com 4 sucessos em 5; as demais com 0 em 3 | sorteio de 6 vagas | `T` entra na maioria dos sorteios |
| 2 | técnica nunca testada | 3 iterações | aparece pelo menos uma vez |
| 3 | `allocation: 'rotation'` | sessão | sequência idêntica à de `main` |
| 4 | arquivo de estatísticas de outro modelo | carga | ignorado, com aviso |

### Trilha W: SPA

#### W1 · SPA em escala

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 3 | D3 | M | não | Z-WEB |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md), incluindo as regras de interface.

OBJETIVO
Fazer a SPA abrir e mostrar runs com centenas de cenários, e deixar claro o
que a aba consegue rodar.

CONTEXTO
- A tela de run em andamento é só o heatmap (`web/src/pages/RunView.tsx`,
  `web/src/pages/runShared.tsx`): uma LINHA por competidor e uma COLUNA por
  cenário. Com 400 cenários são 400 colunas.
- O teto de 50 cenários está em quatro lugares do front: `STAGES_MAX`
  (`web/src/newRunRules.ts`), `Math.min(50, …)` em `web/src/arenaForm.ts`, e
  `max={50}` em `web/src/components/GuidedSetup.tsx` e no campo "Quantos" de
  `web/src/pages/NewRun.tsx`. O outro `max={50}` de `NewRun.tsx` é a
  porcentagem de validação: não mexa nele.
- O motor na aba não lê `Retry-After` (o CORS não expõe): só o limitador
  adaptativo protege de 429. Runs grandes são do terminal; o record volta por
  «Importar» na lista de runs (`web/src/pages/RunsList.tsx`,
  `web/src/recordExchange.ts`).
- O armazenamento em escala (IndexedDB v5) vem da D3.
- Use o catálogo do Motion UI (skill `motion-plus-ui`) antes de escrever JSX.

FAÇA
1. Heatmap para centenas de cenários: acima de um limite de cenários, a
   grade passa a ter uma LINHA por cenário e uma coluna por competidor, com
   virtualização das linhas e cabeçalho fixo. Abaixo do limite, fica como
   hoje.
2. Agrupamento por fatia (`dimensionTags`, senão `tier`), com a taxa de acerto
   do grupo, e filtro "só divergências".
3. O teto de cenários do formulário vem da fonte única da D2
   (`src/engine/stageCount.ts`), que distingue cenário sintético de ancorado.
   Os quatro lugares acima passam a ler dela.
4. Acima de um limite de cenários na aba (medido nesta task e registrado), o
   formulário recomenda o terminal e mostra o comando com o config exportado.
5. Importação de record grande com sidecar, com progresso.
6. Estados vazios e de erro com as peças existentes.

NÃO FAÇA
Não edite `components/motion-ui/` nem `components/ui/`. Não traga de volta
streaming por competidor.
~~~

**Critérios de aceite**

- [ ] Teste de componente: uma run de 400 × 7 renderiza menos de 400 células no DOM e mantém o cabeçalho fixo.
- [ ] Uma run de 20 cenários renderiza a grade de hoje (teste de regressão).
- [ ] O filtro "só divergências" mostra apenas cenários em que os competidores diferem.
- [ ] Os quatro tetos de cenário do front leem a fonte única; a porcentagem de validação não mudou.
- [ ] `cd web && npx tsc -b` verde; contraste AA conferido nos tokens usados.
- [ ] Record com sidecar importado abre com os textos das respostas.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | run de 400 cenários importada | abrir a tela | primeira pintura sem travar; rolagem carrega as linhas |
| 2 | cenários com 3 valores de `dimensionTags` | agrupar | 3 grupos com a taxa de cada um |
| 3 | formulário com biblioteca de 300 itens ancorados | escolher 300 | aceita; acima do limite da aba, recomenda o terminal |
| 4 | datagen pedindo 60 | formulário | recusa com o teto do sintético |
| 5 | tema escuro | heatmap | tokens de veredito legíveis (medição de contraste) |
| 6 | run de 20 cenários | abrir a tela | grade de hoje, competidor por linha |

#### W2 · SPA: rigor, plano e júri

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 5 | E1, E4, J6, W1 | M | não | Z-WEB |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md), incluindo as regras de interface. Use
a skill `task-edit-newrun-form`: o formulário tem duas superfícies sobre o
mesmo estado, o fluxo guiado e a página completa.

OBJETIVO
Levar o rigor configurável e o júri para o formulário de nova run, com o plano
visível antes de gastar.

CONTEXTO
- `web/src/pages/NewRun.tsx`, `web/src/components/GuidedSetup.tsx`,
  `web/src/components/CostConfirmDialog.tsx`.
- O plano é calculado por `src/engine/rigor.ts` (E1), que chega por shim: a
  SPA não recalcula nada.
- O segmentado "Motor do juiz" já existe, com default em Decisão.
- Os campos novos chegam aqui classificados como `json-only` em
  `ARENA_FIELD_HANDLING` (`web/src/arenaForm.ts`) e já aparecem na seção "Só
  pelo arquivo JSON". Esta task promove a `ui` os que ganham controle.
- Catálogo de modelos de decisão: `GET /models?output_modalities=decisions`.

FAÇA
1. Segmentado "Rigor" (rápido, padrão, rigoroso, exaustivo) nas duas
   superfícies, com o plano ao lado: cenários, chance de validar o
   ganho-alvo, custo mínimo e máximo, e a origem do ruído.
2. Quando faltam dados para o perfil, o plano diz o menor ganho certificável
   com o que existe.
3. Seletor de júri: lista de modelos de decisão do catálogo, só snapshots,
   com aviso de ZDR e de limite de requisições nos gratuitos. Agregação
   `unanimous` ou `majority`.
4. O diálogo de confirmação de custo inclui júri, sombra e repetições, e
   mostra a faixa da estimativa (F6) com a taxa de escalada usada.
5. Importar e exportar `arena-config@1` com os campos novos.
6. Resultado "sem ganho detectável" e empate estatístico nas telas de sessão e
   de run, com o texto que vem do motor.

NÃO FAÇA
Não ofereça na tela o que a chamada não consegue enviar. Não duplique a tabela
de perfis no front.
~~~

**Critérios de aceite**

- [ ] Teste de paridade: para a mesma config, o plano da SPA é igual ao do `--dry-run` do CLI.
- [ ] O guiado e a página completa produzem o mesmo `arena-config@1`.
- [ ] Campo pendente (não liberado) não aparece na tela.
- [ ] `test/arena-form-parity.test.ts` verde com os campos promovidos a `ui`.
- [ ] Júri com alias ou com menos de 2 modelos não pode ser enviado.
- [ ] `cd web && npx tsc -b` verde.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | biblioteca de 120 itens, rigor `rigoroso` | escolher o perfil | plano mostra 120 cenários e o menor ganho certificável |
| 2 | júri de 3 e sombra ligada | confirmar custo | o diálogo lista as chamadas de juiz multiplicadas e a linha da sombra |
| 3 | exportar e reimportar o config | formulário | mesmo estado |
| 4 | modelo gratuito no júri | seleção | aviso do limite de requisições |
| 5 | sessão encerrada sem ganho detectável | tela da sessão | texto do motor, sem recálculo |

### Trilha V: prova

#### V1 · Banco do otimizador com efeito plantado

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 0 | nenhuma | M | não | nenhuma |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Criar um teste de ponta a ponta do `train` com um modelo falso cujo acerto
depende do prompt por uma regra conhecida. Com ele dá para saber se o treino
acha um ganho que existe e se inventa um que não existe. É a rede de segurança
das trilhas F, E e P.

CONTEXTO
- `test/fakeOpenRouter.ts` é o gateway falso dos testes de contrato.
- `test/training-session-sim.test.ts` simula a política da sessão com notas
  sorteadas, sem passar pelo reescritor nem pelo orquestrador.
- Cenários com `expected` e `labelSet` dispensam juiz.

FAÇA
1. `test/plantedLlm.ts`, sobre o gateway falso:
   - competidor: responde o rótulo certo com probabilidade
     `base(cenário) + soma dos efeitos das marcas presentes no prompt`,
     sorteada por PRNG semeado em (cenário, hash do prompt, repetição);
   - reescritor: devolve o prompt com ou sem cada marca, conforme a técnica
     pedida, por um mapa técnica → marca configurável.
2. Grade: n em {20, 50}; efeito plantado em {0, +10, +20, +30 pp}. 200
   sessões por célula em `npm run optimizer:bench`; 30 no teste reduzido.
3. Métricas por célula: chance de promover a variante certa, de promover uma
   variante nula, de sair validado em holdout, iterações até a descoberta e
   número de chamadas.
4. Grave a linha de base em `test/fixtures/optimizer-bench-baseline.json`.
5. `test/optimizer-bench.test.ts`: falha se a promoção falsa passar de 5% mais
   a margem de Monte Carlo, ou se a descoberta cair mais de 10 pp contra a
   linha de base.

NÃO FAÇA
Não altere o motor. Não use rede. Não ajuste a linha de base para o teste
passar: mudança nela é decisão explicada no PR.
~~~

**Critérios de aceite**

- [ ] Mesma seed, mesmo resultado, byte a byte.
- [ ] O teste reduzido roda em menos de 60 s e sem rede.
- [ ] Com efeito 0, a promoção falsa fica dentro do limite.
- [ ] A linha de base registra a descoberta com +30 pp e n = 50, e o teste a protege.
- [ ] Um reescritor de teste que só devolve o prompt original gera descoberta zero, provando que o banco mede o que diz.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | efeito de +30 pp na marca da técnica `cot`, n = 50 | 30 sessões | a variante com a marca é promovida na maioria |
| 2 | efeito 0 | 30 sessões | promoção falsa dentro do limite |
| 3 | efeito de +10 pp, n = 20 | 30 sessões | quase nunca promove; fica registrado como falta de poder |
| 4 | mapa sem nenhuma técnica útil | sessões | termina por paciência |
| 5 | n = 15 com holdout ligado | sessão | sem holdout: `holdoutSkipReason: min-scenarios` gravado |

#### V2 · Primeiro caso real

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 2 | F1, F6, D1, D2, V1 | M | **sim** (portão G3) | nenhuma |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md). Esta task GASTA crédito real e usa
dado real: nada roda sem a aprovação do dono.

OBJETIVO
Rodar o `train` num conjunto real com resposta, com 200 cenários ou mais, e
fechar com um de dois resultados honestos: promoção validada em holdout, ou
"sem ganho detectável acima de X pp" com o poder calculado.

CONTEXTO
- Nenhuma sessão desta máquina usou dado real, e nenhuma run passou de 50
  cenários. O CLI já planeja mais de 50 pela biblioteca, mas esse caminho só
  vira contrato na D2, e a estimativa só fica fiel ao rótulo na F6.
- O teto diário da máquina é US$ 20 por default (`limits set --daily`).

PASSOS
0. Confirme que `npm test` e o banco com efeito plantado (V1) estão verdes em
   `main`: sem isso não há como saber se o treino acha um ganho que existe.
1. Portão humano. Pergunte ao dono e PARE até a resposta: qual conjunto usar,
   a área LGPD dele, o prompt de partida, o modelo sob teste e o orçamento.
2. `library add` com o mapeamento de colunas (D1). Leia o relatório de
   qualidade: duplicatas, distribuição de rótulos, dado pessoal. Corrija o
   que precisar com o dono. Aprovar itens em lote é ato do dono, nunca seu.
3. Plano de poder para o n disponível, com o laboratório (F1): que ganho dá
   para certificar com 80% de chance.
4. `train --config ... --budget <teto> --dry-run`. Mostre custo e chamadas.
   PARE e peça o "sim". Se o custo passar do teto diário, quem decide subir
   o teto é o dono.
5. Rode com `--output-format ndjson` e `--idempotency-key`. Não repita a
   sessão para "tentar de novo": uma sessão, um holdout.
6. `sessions report <id> --html caso.html` e `runs reproduce <id> --replay`
   nas runs da sessão, para provar que o resultado se reconstrói a custo zero.
7. Registre: n, variantes, ganho, p, resultado do holdout, custo real ao lado
   do previsto, duração, desvio medido das diferenças pareadas, e em quantos
   cenários a melhor variante diferiu da base.
8. Escreva o caso em `recaps/caso-real-<data>.md`, só com config e números
   agregados. Nenhum texto de cenário, nenhuma resposta, nenhum nome.

RESULTADOS ACEITOS
- "validado": promoção confirmada no holdout.
- "sem ganho detectável acima de X pp": sem promoção, com poder de 80% ou
  mais para X.
- "sem poder para concluir": sem promoção e sem poder. Diga quanto dado
  faltaria.

NÃO FAÇA
Não commite dado do usuário. Não troque o modelo recomendado por conta
própria. Não rode sem `--budget`.
~~~

**Critérios de aceite**

- [ ] O resultado cai em uma das três categorias, com a evidência citada.
- [ ] O custo real fica dentro do teto aprovado e dentro da faixa do `--dry-run`, e aparece ao lado do previsto.
- [ ] `runs reproduce --replay` devolve exit 0.
- [ ] O holdout foi consultado uma única vez.
- [ ] Nenhum dado do conjunto entra no git (conferido com `git status` e leitura do diff).
- [ ] As medições de ruído em escala ficam anotadas para a F3 e a E1.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | config pronta | `--dry-run` | custo e chamadas, zero gasto |
| 2 | sem `--budget` fora de TTY | `train` | exit 2 |
| 3 | conjunto em área LGPD sensível | pré-voo | só modelos com rota ZDR; os demais são recusados |
| 4 | sessão concluída | `--replay` | mesmo placar a custo zero |
| 5 | sessão sem promoção | relatório | categoria certa, com o poder calculado |

#### V3 · Relatórios

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 5 | D4, D5, E1, E4, E5, E6, J7, J8 | M | não | Z-REPORT |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Mostrar no relatório tudo o que as trilhas D, E e J passaram a medir, pela
fonte única que já existe.

CONTEXTO
- `src/engine/sessionReport.ts` e `sessionReportHtml.ts`: CLI, MCP, HTTP e a
  rota `/training/:id/report` renderizam o MESMO objeto. Nenhuma superfície
  recalcula número.
- Até aqui as tasks só gravaram dado no record e no `--json`.
- `runs show` e `runs export` (`src/runArtifact.ts`) cobrem a run.

FAÇA
1. Blocos novos no objeto do relatório de sessão:
   - plano de rigor: ganho-alvo, chance planejada, paradas usadas, cenários
     avaliados e poupados;
   - resultado: "validado", "validado em holdout reusado", "sem ganho
     detectável acima de X pp" ou "sem poder para concluir";
   - custo: faixa prevista e valor cobrado, por papel;
   - holdout: consultas, p exigido, pinado ou não;
   - ruído: desvio medido, taxa de troca, origem;
   - juiz: definição e política usadas, júri, taxa de escalada, acordo da
     sombra com intervalo, custo;
   - rótulos suspeitos e nota corrigida com ouro parcial, quando houver;
   - busca: origem de cada candidato e `behaviorDelta`.
2. Na run: intervalo por competidor, grupos de empate e chance de ser o melhor
   (E6); auditoria do juiz (J8).
3. Record antigo renderiza sem os blocos novos.
4. HTML autocontido, nos temas claro e escuro. Token de veredito com contraste
   medido.
5. Markdown e JSON com os mesmos números.

NÃO FAÇA
Não calcule estatística no renderizador. Não crie outra fonte de relatório.
~~~

**Critérios de aceite**

- [ ] Teste de paridade: JSON, Markdown e HTML trazem os mesmos números para a mesma sessão.
- [ ] Sessões de fixture antigas geram relatório idêntico ao de antes.
- [ ] Cada bloco novo some quando o dado não existe, sem "undefined" nem zero inventado.
- [ ] O HTML abre sem rede.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | sessão `rigoroso` promovida na 2ª parada | relatório | paradas usadas 2 de 4; cenários poupados |
| 2 | sessão sem ganho detectável | relatório | o texto com X e o poder |
| 3 | holdout consultado 6 vezes | relatório | "validado em holdout reusado" |
| 4 | run com sombra ligada | `runs show` | acordo do juiz com intervalo e matriz |
| 5 | sessão de 2026-11 | relatório | igual ao de antes |

#### V4 · Docs, skill e exemplos

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 6 | todas | M | não | Z-DOCS |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Deixar docs, skill e exemplos casados com o que foi entregue, dentro dos
limites de tamanho que os testes impõem.

FAÇA
1. Revise `agent-docs/rigor.md` e `agent-docs/judge.md` de ponta a ponta.
2. `agent-docs/train.md`: perfis, paradas, resultado "sem ganho detectável",
   fontes de candidatos. Corrija a frase da linha 75 ("com 5 cenários só se
   decide Δ ≥ 45 p.p."), que contradiz a tabela do próprio arquivo (55,6 p.p.).
3. `agent-docs/decisions.md`: operadores novos, recusa, ZDR.
4. `agent-docs/calibration.md`: o banco do juiz e o ajuste de bandas.
5. `agent-docs/config.md` está no teto de 20.480 bytes e não cresce: as
   chaves novas vivem nos anexos (`CONFIG_DOC_ANNEXES`). Um ponteiro só entra
   se outro texto sair.
6. `README.md`, `GUIA.md` e `skills/prompt-builder/` (corpo da `SKILL.md` até
   2.048 bytes: só ponteiros).
7. `config example` com `--rigor`; exemplos novos em
   `test/fixtures/catalog-docs-examples.json`.
8. Confira ids de modelo que saíram do catálogo. `nace-ai/drex-max` sai em
   2026-12-19 e hoje só aparece em `src/cli/commands/vision.ts`: troque ou
   remova lá.
9. Regenere o snapshot de ajuda e o gate do tarball.
10. Grave na memória CoALA as decisões duráveis deste roadmap.

NÃO FAÇA
Não escreva caminho `~/.<algo>` além de `~/.prompt-builder` nas docs
embarcadas nem no README. Não documente campo pendente.
~~~

**Critérios de aceite**

- [ ] `npm test` verde, incluindo o lint de docs e `test/docs-run-examples.test.ts`.
- [ ] Todo arquivo de `agent-docs/` abaixo de 20 KiB; corpo da `SKILL.md` abaixo de 2.048 bytes.
- [ ] `prompt-builder docs --list` mostra `rigor` e `judge`.
- [ ] Nenhum campo de config existente fica sem doc, e nenhum campo pendente aparece.
- [ ] `npm pack --dry-run` lista os arquivos novos de docs.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | exemplo de `train --rigor padrao` nas docs | teste de exemplos | passa no pré-voo com o `--budget` escrito |
| 2 | `agent-docs/config.md` | lint | 20.480 bytes ou menos |
| 3 | id de modelo fora do catálogo num exemplo | teste de ids | falha apontando o arquivo |
| 4 | `docs judge` | CLI | imprime o tópico da versão instalada |

#### V5 · Orçamento igual contra seleção ingênua

| Onda | Depende de | Tamanho | Gasto real | Zona |
|---|---|---|---|---|
| 4 | V2, E1, E3, P1, P2 | M | opcional (portão G6) | nenhuma |

**Prompt**

~~~text
Siga o contrato comum (§6 do ROADMAP.md).

OBJETIVO
Mostrar, com o mesmo número de chamadas, quanto o método vale contra o jeito
ingênuo: gerar N variantes, medir todas na mesma amostra e ficar com a de maior
nota. É a comparação que sustenta a afirmação de que o produto evita trocar
prompt por ruído.

CONTEXTO
- Num estudo, 49% de 72 execuções de otimizadores ficaram abaixo do zero-shot
  (arXiv 2604.14585).
- Banco da V1 (grátis) e caso real da V2 (pago).

FAÇA
1. `scripts/naive-baseline.ts`: implementa a seleção ingênua sobre o mesmo
   gateway, com o mesmo orçamento de chamadas.
2. No banco plantado, por célula: ganho VERDADEIRO do prompt escolhido,
   frequência de regressão (escolhido pior que a base) e frequência de
   "nenhuma troca". Compare ingênuo, `train` sem `rigor` e `train` com
   `padrao` e `rigoroso`.
3. Opcional, com portão humano: a mesma comparação no conjunto da V2, medida
   no holdout pinado, que nenhum dos dois métodos viu.
4. Tabela final para o README, com a ressalva de que o banco plantado é
   sintético.

NÃO FAÇA
Não use o holdout para escolher nada. Não gaste sem aprovação.
~~~

**Critérios de aceite**

- [ ] A tabela do banco plantado está gravada em fixture e é reproduzível por seed.
- [ ] Sob efeito 0, a seleção ingênua troca de prompt numa fração medida e reportada; o `train` fica em 5% ou menos.
- [ ] O orçamento de chamadas dos métodos difere em no máximo 5%.
- [ ] Se o caso real rodar: custo dentro do teto e medição só no holdout.

**Cenários de teste**

| # | Dado | Quando | Então |
|---|---|---|---|
| 1 | efeito 0, 6 variantes, n = 50 | ingênuo | troca de prompt na maioria das vezes; ganho verdadeiro nulo |
| 2 | efeito de +20 pp em 1 de 6 variantes | os dois métodos | os dois acham; o `train` não regride |
| 3 | orçamentos desiguais | script | recusa a comparação |
| 4 | caso real sem aprovação | execução | para no portão |

## 8. Marcos e critério de "definitivo"

| Marco | Tasks | Critério de saída |
|---|---|---|
| M0 · Rede de segurança | F1, F2, F5, F6, V1, J1 | Sem campo novo, tudo roda idêntico a `main`. O laboratório reproduz a tabela de §1. O banco com efeito plantado roda no CI. A estimativa cobre o custo do gateway falso em dado rotulado |
| M1 · Escala com dado real | D1, D2, V2, depois D3 e D5 | Uma sessão com 200 cenários reais ou mais termina "validado" ou "sem ganho detectável", com o poder calculado e o custo real dentro do previsto |
| M2 · Rigor configurável | F3, F4, E2, D4, E1, E3, E4, E6, D6, E5 | Os quatro perfis rodam. A promoção falsa fica em 5% ou menos em todos, provada no CI. Com efeito forte, o número de cenários avaliados cai 30% ou mais. Sessão interrompida retoma |
| M3 · Juiz medido | J1 a J10 | Acerto do juiz default com intervalo, num banco com 150 itens humanos ou mais. Bandas calibradas. Decisão sobre o júri tomada com dados. Juiz de decisão disponível em área sensível. Auditoria em toda run com rótulo |
| M4 · Busca com efeito | P1 a P4 | No banco plantado, a descoberta de um efeito de +10 pp sobe contra a linha de base. As variantes mudam mais cenários que hoje |
| M5 · Prova pública | V3, V4, V5, W1, W2 | Relatório, docs e SPA cobrem tudo. A tabela de orçamento igual está publicada |

Os marcos se sobrepõem no tempo: M0 fecha na onda 0; M1 na onda 2; M2, M3 e M4 na onda 4; M5 na onda 6.

O CLI já planeja mais de 50 cenários pela biblioteca (A14). A V2 espera a D2 mesmo assim: esse caminho nunca rodou de ponta a ponta, grava `config.stages` errado, e hoje a run seria recusada pela estimativa inflada (A15), que a F6 corrige.

**Quando chamar de método definitivo.** Proponho estes sete testes, todos verificáveis:

1. **Certifica.** Pelo menos um caso real validado em holdout pinado, reconstruível com `runs reproduce --replay`.
2. **Sabe dizer não.** Pelo menos um caso fechado com "sem ganho detectável acima de X pp", com poder de 80% ou mais.
3. **Erro controlado e provado.** Promoção falsa em 5% ou menos, em simulação no CI, para todo perfil e toda política de parada.
4. **Juiz com erro conhecido.** Acerto com intervalo, medido contra rótulos humanos, e auditoria contínua ligada.
5. **Custo previsível.** Nos casos reais, o custo cobrado fica dentro da faixa do `--dry-run`.
6. **Vence o ingênuo.** Com o mesmo orçamento, regride menos e acha mais que escolher a variante de maior nota (V5).
7. **Continua simples.** Sem `rigor`, o usuário roda o que roda hoje, com o mesmo custo.

Hoje o projeto atende ao 3º teste nos tamanhos atuais e ao 7º. Os outros cinco são o que este roadmap entrega.

### Riscos

| Risco | Resposta |
|---|---|
| O ganho real pode ser pequeno demais para qualquer amostra viável, sobretudo em modelos de fronteira | "Sem ganho detectável" é entrega (E1). O plano mostra o custo antes de gastar |
| A correção entre paradas pode custar poder | A F1 mede. Se a perda passar de 2 pp, a E2 usa a fronteira calculada na distribuição conjunta |
| A corrida de candidatos pode repetir o problema da triagem removida | Portão de evidência na E3. Sem passar, fica desligada |
| O júri pode não superar o juiz único | Fica opcional. O default só muda com dado da J5 |
| O catálogo de decisões muda rápido e a API está em alpha | Snapshots pinados, tabela de política com data e modelo, o workflow semanal de ids de modelo |
| Dado real traz dado pessoal | Cascata de PII na importação, rota ZDR (J9) e portão humano G3 |
| Rótulo errado no dado do usuário | Auditoria de suspeitos (D5) antes do treino |
| Sessão longa e cara interrompida | Sessão retomável (D6) e journal de chamadas já existente |
| A estimativa pode continuar longe do cobrado | A F6 testa previsto × real com o gateway falso; a V2 registra previsto × cobrado no caso real |
| O teto diário de US$ 20 barra os perfis maiores | O plano avisa antes de gastar; subir o teto é decisão do dono (G3) |
| Dado real importado não passou por curadoria | Item importado entra sem `state`; a aprovação em lote exige revisor humano (D1) |

## 9. Fora de escopo

- **Benchmark de visão.** Tem roadmap próprio em `ROADMAP-VISAO.md`.
- **Modo agente (`agents run`).** Herda o juiz, mas não ganha rigor configurável aqui.
- **Fine-tuning** e qualquer otimização de pesos.
- **Backend em serverless.** Produção continua SPA estática.
- **Veredito por argmax ou por logprobs.** O previsto continua sendo o declarado.
- **JEV de volta como default.** Fica disponível só por escolha do usuário.
- **Merge de prompts no estilo GEPA.** No próprio artigo, melhorou num modelo e piorou em outro.
- **Teste válido a qualquer momento como default.** Custa poder (§7, trilha E). Fica como opção futura para quem precisa monitorar sem paradas definidas.
- **Batch API para decisões.** A documentação de batch do OpenRouter não lista rota de decisões.
- **Rótulo gerado por IA para calibração.**

## 10. Fontes

Lidas em 2026-12-14. "(resumo)" marca o que foi lido só no resumo. Vários artigos de 2026 são pré-publicações sem revisão por pares. Preços, índices e catálogo mudam rápido: confira antes de decidir.

**API de decisões e modelos**

- Guia das Decisions: <https://openrouter.ai/docs/guides/features/decisions> · esquema: <https://openrouter.ai/docs/guides/features/decisions-schema>
- Guia multimodal: <https://openrouter.ai/docs/guides/community/multimodal-decisions.md> · guia do Jev: <https://openrouter.ai/docs/guides/community/jev.md>
- Catálogo público: <https://openrouter.ai/api/v1/models?output_modalities=decisions> · endpoints ZDR: <https://openrouter.ai/api/v1/endpoints/zdr>
- Skill do OpenRouter, desenho de perguntas: <https://github.com/OpenRouterTeam/skills/blob/main/skills/openrouter-decisions/references/question-design.md> · limites dos modelos: <https://github.com/OpenRouterTeam/skills/blob/main/skills/openrouter-decisions/references/decision-model-limits.md>
- TypeSafe: conceito de *System One* <https://docs.typesafe.ai/concepts/system-one> · `confidence` <https://docs.typesafe.ai/confidence.md> · ordem das opções <https://docs.typesafe.ai/go/jaggedness.md>
- Google: <https://aistudio.google.com/docs/decisions-api.md> · OpenAI: <https://developers.openai.com/api/docs/guides/decisions.md> · Liquid: <https://docs.liquid.ai/lfm/models/d1.md> · Cloudflare Clef 2: <https://developers.cloudflare.com/workers-ai/models/clef-2/>
- Cartões: Decider v1.2 <https://huggingface.co/perplexity-ai/pplx-decider-v1.2> · Bison 1 <https://huggingface.co/baselabs/bison-1> · Microsoft Decision 1.1 <https://ai.azure.com/catalog/models/Microsoft-Decision-1.1>
- Índices independentes: <https://artificialanalysis.ai/evaluations/artificial-analysis-decision-index> · <https://pydantic.dev/models/benchmarks/pydantic_ai_decision/>
- Aposentadoria do Drex Max: <https://openrouter.ai/nace-ai/drex-max>
- Modelos de decisão como juízes: [arXiv 2611.00505](https://arxiv.org/abs/2611.00505) · custo e cascata: [arXiv 2609.29769](https://arxiv.org/abs/2609.29769) · escalada: [arXiv 2610.07177](https://arxiv.org/abs/2610.07177) (resumo)

**Desenho e calibração de juízes**

- Júri de modelos (PoLL): [arXiv 2404.18796](https://arxiv.org/abs/2404.18796) · contraponto: [arXiv 2605.29800](https://arxiv.org/abs/2605.29800) · correlação de erro entre juízes: [arXiv 2609.22512](https://arxiv.org/abs/2609.22512)
- Limiar com garantia (Trust or Escalate): [arXiv 2407.18370](https://arxiv.org/abs/2407.18370)
- Peso da referência: [arXiv 2503.05061](https://arxiv.org/abs/2503.05061) · leniência: [arXiv 2406.12624](https://arxiv.org/abs/2406.12624)
- Binário e ternário por critério: [arXiv 2511.07685](https://arxiv.org/abs/2511.07685) · viés em few-shot: [arXiv 2102.09690](https://arxiv.org/abs/2102.09690)
- Concordância com classes desbalanceadas (AC2 de Gwet): <https://pmc.ncbi.nlm.nih.gov/articles/PMC9303799>
- Conjuntos de meta-avaliação: JudgeBench <https://huggingface.co/datasets/ScalerLab/JudgeBench> · LLMBar <https://github.com/princeton-nlp/LLMBar> · Feedback Collection <https://huggingface.co/datasets/prometheus-eval/Feedback-Collection> · BLUEX v2 [arXiv 2606.22723](https://arxiv.org/abs/2606.22723)

**Estatística de avaliação**

- Métodos sequenciais e gasto de α: <https://bookdown.org/charlotte_micheloud93/Clinical_Biostatistics/sequential-methods-and-trial-protocols.html> · <https://lakens.github.io/statistical_inferences/10-sequential.html>
- Comparação de métodos sequenciais em testes A/B: <https://engineering.atspotify.com/2023/03/choosing-sequential-testing-framework-comparisons-and-discussions>
- Inferência válida a qualquer momento: [arXiv 2210.01948](https://arxiv.org/abs/2210.01948)
- Barras de erro e repetições em avaliação de modelos: [arXiv 2411.00640](https://arxiv.org/abs/2411.00640) · <https://www.anthropic.com/research/statistical-approach-to-model-evals>
- Ouro parcial: PPI [arXiv 2301.09633](https://arxiv.org/abs/2301.09633) · PPI++ [arXiv 2311.01453](https://arxiv.org/abs/2311.01453) · avaliação com juiz [arXiv 2403.07008](https://arxiv.org/abs/2403.07008) · quando não compensa [arXiv 2511.21140](https://arxiv.org/abs/2511.21140)
- Reuso de holdout: [arXiv 1506.02629](https://arxiv.org/abs/1506.02629) · [arXiv 1502.04585](https://arxiv.org/abs/1502.04585)
- Erros de rótulo em conjuntos de teste: [arXiv 2103.14749](https://arxiv.org/abs/2103.14749) (resumo)

**Otimização de prompts e dados reais**

- Exemplos contra instruções: [arXiv 2406.15708](https://arxiv.org/abs/2406.15708) · MIPRO: [arXiv 2406.11695](https://arxiv.org/abs/2406.11695)
- GEPA: [arXiv 2507.19457](https://arxiv.org/abs/2507.19457) · lições com contadores (ACE): [arXiv 2510.04618](https://arxiv.org/abs/2510.04618)
- Limites em modelos de raciocínio e de fronteira: [arXiv 2411.03590](https://arxiv.org/abs/2411.03590) (resumo) · [arXiv 2610.00416](https://arxiv.org/abs/2610.00416) · [arXiv 2604.14585](https://arxiv.org/abs/2604.14585)
- Escolha de operador por bandit: [arXiv 2503.01163](https://arxiv.org/abs/2503.01163)
- Conjuntos de avaliação a partir de casos reais: <https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents> · <https://hamel.dev/blog/posts/evals-faq/>

**O que não foi possível confirmar**

- Uma definição publicada da sigla "SOM". O termo documentado é *System One model*.
- O significado de `confidence` no `liquid/d1.3-ultra`. Por isso a J5 mede e a J7 calibra.
- Se o Clef 2 herda o corte de 2.000 tokens de estado dos Clef anteriores.
- Qualquer orientação de fornecedor sobre perguntas em português.
- Números de fornecedor para acerto ou calibração do `d1.3-ultra`. Os dois índices citados são de terceiros.
