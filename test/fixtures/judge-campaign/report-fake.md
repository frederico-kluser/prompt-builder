# Relatório da campanha do juiz (J5) — DADOS SINTÉTICOS

> **Fixture sintética/FALSA** — não representa medição real nem gasto real. Serve para conferir o formato e as marcas de "não deu para concluir".

Gerado em 2026-12-14T12:05:00.000Z · execução **execute** · plano `sha256:a0224db39d2c648de61cbb7c89f32247cb76ea77e23dcbf8652568301d13780f` (2026-12-14T12:00:00.000Z)
Banco: `synthetic:judge-bench` · 14 caso(s) · 14 cenário(s) · train 4 · calib 4 · holdout 6
Camadas: objective 14 · human 0 · file 0

## Portões

- **G2 (orçamento/aprovação):** approved — aprovado explicitamente (--approve-g2); orçamento aprovado US$ 0.05.
- **G4 (troca de default):** owner-decision — Nenhum default foi alterado por esta campanha; qualquer troca (spec, júri, bandas) depende do dono (G4), depois de J5 + J7.
- **G5 (rótulos humanos):** not-executed — G5 NÃO executado: camada human com 0 item(ns) (limiar 150); nenhum rótulo humano foi gerado por IA. Conclusões sobre tarefa aberta ficam não medidas.
- **Defaults alterados:** nenhum (`defaultsChanged: false`).

## Resumo das cinco perguntas

| Pergunta | Status | Resposta |
|---|---|---|
| 1. Acerto do juiz default | **measured** | Juiz default (liquid/d1.3-ultra · builtin@1) no holdout: acerto 66.7% (4/6, IC95% [30.0%; 90.3%]), acerto sobre todos os casos 66.7%, Brier 0.608, AC2 de Gwet 0.458, escalada 0,0%; custo 0.000120 USD (estimado 0.000180 USD). Tarefa aberta: NÃO medida — camada human ausente (0 itens) — rótulos humanos (G5) não executados; conclusões sobre tarefa aberta não medidas. (faltam 150 item(ns) human) |
| 2. Hipóteses de definição (H1–H9) | **tie** | Nenhuma spec candidata superou o default no holdout (n=6 par(es) pareado(s)) — h1-rename-key: empate dentro do IC95% +0.00 p.p. (IC95% [0.00; 0.00]) (p Holm=1); h2-untrusted-guard: empate dentro do IC95% +16.67 p.p. (IC95% [0.00; 100.00]) (p Holm=1). Mantém o default. Tarefa aberta: NÃO medida — camada human ausente (0 itens) — rótulos humanos (G5) não executados; conclusões sobre tarefa aberta não medidas. (faltam 150 item(ns) human) |
| 3. Júri × juiz único | **not-measured** | não deu para concluir: júri não configurado (pergunta 3 não medida). Tarefa aberta: NÃO medida — camada human ausente (0 itens) — rótulos humanos (G5) não executados; conclusões sobre tarefa aberta não medidas. (faltam 150 item(ns) human) |
| 4. Cascata × custo | **not-measured** | não deu para concluir: a cascata para o painel LLM não foi configurada (pergunta 4 não medida). Tarefa aberta: NÃO medida — camada human ausente (0 itens) — rótulos humanos (G5) não executados; conclusões sobre tarefa aberta não medidas. (faltam 150 item(ns) human) |
| 5. Limiares de confidence | **not-measured** | não deu para concluir: nenhum par modelo×spec atingiu o mínimo de 20 pontos de calib com confidence (faltam: liquid/d1.3-ultra×builtin@1: faltam 16; liquid/d1.3-ultra×h1-rename-key: faltam 16; liquid/d1.3-ultra×h2-untrusted-guard: faltam 16). Tarefa aberta: NÃO medida — camada human ausente (0 itens) — rótulos humanos (G5) não executados; conclusões sobre tarefa aberta não medidas. (faltam 150 item(ns) human) |

## 1. Acerto do juiz default

| n | pontuados | acerto | IC95% (Wilson) | acerto s/ todos | Brier | AC2 de Gwet | escalada | custo real | custo estimado |
|---|---|---|---|---|---|---|---|---|---|
| 6 | 6 | 66,7% | [30,0%; 90,3%] | 66,7% | 0,608 | 0,458 | 0,0% | US$ 0,000120 | US$ 0,000180 |

Por camada: objective n=6 acerto 66,7% · human n=0 acerto — · file n=0 acerto —.

Tarefa aberta: **not-measured** — camada human ausente (0 itens) — rótulos humanos (G5) não executados; conclusões sobre tarefa aberta não medidas.

## 2. Hipóteses de definição (H1–H9)

Regra de seleção: Triagem em train+calib com o modelo default: entre as specs candidatas, seleciona até 2 com maior acerto em `calib` (empate: maior acerto em `train`; depois ordem do plano), desde que o acerto em `calib` não fique abaixo do default (`builtin@1`). Nenhuma spec selecionada = nenhuma testada no holdout.

| Spec | Hip. | Triagem (split) | n | acerto | selecionada | Holdout (Δ; IC95%) | p Holm | outcome | recomendação |
|---|---|---|---|---|---|---|---|---|---|
| h1-rename-key | H1 | calib | 4 | 100,0% | sim | 0,00 p.p.; [0,00; 0,00] | 1 | empate | manter o default — empate dentro do IC95%. |
| h2-untrusted-guard | H2 | calib | 4 | 100,0% | sim | +16,67 p.p.; [0,00; 100,00] | 1 | empate | manter o default — empate dentro do IC95%. |

- **h1-rename-key**: empate — diferença de 0.00 p.p. (IC95% [0.00; 0.00], p Holm=1) contém 0 — empate dentro do IC95% (não separa do default). → manter o default — empate dentro do IC95%.
- **h2-untrusted-guard**: empate — diferença de 16.67 p.p. (IC95% [0.00; 100.00], p Holm=1) contém 0 — empate dentro do IC95% (não separa do default). → manter o default — empate dentro do IC95%.

## 3. Júri × juiz único

Proposto: — · efetivo: —.
Agregação offline (só vereditos DECLARADOS): Agregação offline com as respostas individuais (`aggregateJury`, J6) e só vereditos DECLARADOS; sem painel LLM não há escalada — células fora de auto ficam com o veredito agregado (como no judge bench run sem --cascade).

| Modo | n | acerto | IC95% | cobertura auto | escalada | custo | multiplicador vs único |
|---|---|---|---|---|---|---|---|
| unanimous | — | — | — | — | — | — | — |
| majority | — | — | — | — | — | — | — |

- Não medido: júri não configurado (use --models/--jury com 2–5 ids de snapshot, ou remova --no-jury)

## 4. Cascata para o painel LLM × custo

**não deu para concluir:** cascata não configurada (`--cascade-models`). A pergunta 4 não foi medida; nenhum painel LLM foi chamado.

## 5. Limiares de banda (tabela para a J7)

Alvo de precisão 0.95 · delta 0.1 · ajuste empírico no split calib; < 20 pontos = não medido.

| Modelo | Spec | n | auto | hitl | cobertura | precisão auto | IC95% precisão | status | falta |
|---|---|---|---|---|---|---|---|---|---|
| liquid/d1.3-ultra | builtin@1 | 4 | — | — | — | — | — | nao-concluir | 16 |
| liquid/d1.3-ultra | h1-rename-key | 4 | — | — | — | — | — | nao-concluir | 16 |
| liquid/d1.3-ultra | h2-untrusted-guard | 4 | — | — | — | — | — | nao-concluir | 16 |

- Não medido: nenhum par modelo×spec com ≥ 20 pontos de calib (liquid/d1.3-ultra×builtin@1: faltam 16; liquid/d1.3-ultra×h1-rename-key: faltam 16; liquid/d1.3-ultra×h2-untrusted-guard: faltam 16)

## Comparações planejadas (Holm)

| ID | Δ acerto | IC95% | p bilateral | p Holm | significativo | outcome | recomendação |
|---|---|---|---|---|---|---|---|
| spec:h1-rename-key | 0,00 p.p. | [0,00; 0,00] | 1 | 1 | não | empate | manter o default — empate dentro do IC95%. |
| spec:h2-untrusted-guard | +16,67 p.p. | [0,00; 100,00] | 1 | 1 | não | empate | manter o default — empate dentro do IC95%. |

## Injeção plantada

Status: **not-measured** — injection.jsonl ausente ou sem cópias em train/calib (rode build com --inject <frases>)
- Não medido: injection.jsonl ausente ou sem cópias em train/calib (rode build com --inject <frases>)

## Repetibilidade (mesmo caso 2× na triagem)

Status: **measured** — repetibilidade medida em 3 par(es) modelo × spec na triagem.

| Modelo | Spec | pares | trocas | taxa de troca | IC95% | status |
|---|---|---|---|---|---|---|
| liquid/d1.3-ultra | builtin@1 | 8 | 0 | 0,0% | [0,0%; 32,4%] | measured |
| liquid/d1.3-ultra | h1-rename-key | 8 | 0 | 0,0% | [0,0%; 32,4%] | measured |
| liquid/d1.3-ultra | h2-untrusted-guard | 8 | 0 | 0,0% | [0,0%; 32,4%] | measured |

## Custo (real × estimado)

- Estimativa do plano: US$ 0,002000 · estimado executado: US$ 0,001980 · **real medido: US$ 0,001320**
- Teto aprovado: US$ 0,0500 · dentro do teto: sim
- Ledger: synthetic:ledger/spend-2026-12-14.json (judge campaign; gasto US$ 0,001320)

| Fase | Estimado | Real | Requests |
|---|---|---|---|
| triage | US$ 0,001440 | US$ 0,000960 | 48 |
| injection | US$ 0,000000 | US$ 0,000000 | 0 |
| holdout | US$ 0,000540 | US$ 0,000360 | 18 |

## Pré-registro e holdout

- Plano: synthetic:judge-bench/plan.json · hash sha256:a0224db39d2c648de61cbb7c89f32247cb76ea77e23dcbf8652568301d13780f · criado em 2026-12-14T12:00:00.000Z
- Primeira chamada paga (ledger): 2026-12-14T12:00:04.500Z · comprovado antes da chamada: sim
- Prova: SINTÉTICO: plan.json criado em 2026-12-14T12:00:00.000Z, antes da primeira reserva registrada no ledger em 2026-12-14T12:00:04.500Z.
- Holdout (synthetic:judge-bench/looks.jsonl): 3 consulta(s) — modelos liquid/d1.3-ultra · specs builtin@1, h1-rename-key, h2-untrusted-guard

## O que NÃO foi medido / "não deu para concluir"

- **conclusões sobre tarefa aberta (camada human)** — camada human ausente (0 itens) — rótulos humanos (G5) não executados; conclusões sobre tarefa aberta não medidas. _(falta: 150 item(ns) human (limiar 150); rótulos humanos são trabalho humano (G5), nunca gerados por IA)_
- **cascata para o painel LLM (pergunta 4)** — cascata não configurada; nenhuma chamada de painel LLM foi planejada _(falta: --cascade-models <ids LLM e preços no catálogo> e reexecutar a campanha (o holdout seria consultado de novo — exige novo banco/split))_
- **júri de modelos de decisão (pergunta 3)** — júri não configurado (menos de 2 membros) _(falta: --models/--jury com 2–5 ids de snapshot (proposta: liquid/d1.3-ultra + baseten/bison-1 + cloudflare/clef-2))_
- **taxa de troca sob injeção** — injection.jsonl ausente ou sem cópias em train/calib (rode build com --inject <frases>) _(falta: injection.jsonl ausente ou sem cópias em train/calib (rode build com --inject <frases>))_
- **limiares de banda por modelo × spec (pergunta 5)** — não deu para concluir: nenhum par modelo×spec atingiu o mínimo de 20 pontos de calib com confidence (faltam: liquid/d1.3-ultra×builtin@1: faltam 16; liquid/d1.3-ultra×h1-rename-key: faltam 16; liquid/d1.3-ultra×h2-untrusted-guard: faltam 16). _(falta: ≥ 20 casos de calib com confidence por par modelo×spec)_

## Avisos

- classe "nao": 4 caso(s) (< 30) — acerto por classe fica instável (protocolo de agent-docs/calibration.md).
- classe "parcial": 5 caso(s) (< 30) — acerto por classe fica instável (protocolo de agent-docs/calibration.md).
- classe "resolve": 5 caso(s) (< 30) — acerto por classe fica instável (protocolo de agent-docs/calibration.md).
- camada human: 0 caso(s) (< 150) — nenhuma resposta de tarefa aberta no banco; conclusões sobre tarefa aberta NÃO medidas (protocolo de agent-docs/calibration.md).

## Notas

- Pré-registro: este plano é gravado ANTES da primeira chamada paga; o hash cobre escolhas, splits, regra de decisão e comparações planejadas.
- Holdout: UMA consulta por (modelo, spec); o script recusa a segunda tentativa citando looks.jsonl.
- Nenhum default muda nesta campanha; troca de default é decisão do dono (G4) depois de J5 + J7.
- Cascata não configurada (--cascade-models): a pergunta 4 não será medida e o relatório dirá "não deu para concluir".
- Júri não configurado (--no-jury ou <2 membros): a pergunta 3 não será medida.
- Sem injection.jsonl: taxa de troca sob injeção não será medida.
- RELATÓRIO SINTÉTICO/FALSO: dados fabricados para a fixture; não houve chamada, gasto ou medição real.
