# Relatório da campanha do juiz (J5) — TEMPLATE

> **Como usar:** copie este arquivo para o resumo do PR/recap (ex.: `recaps/judge-bench-report-<data>.md`)
> e preencha os `{{...}}` com os números de `judge-bench/report.json` e
> `judge-bench/thresholds.json` gerados por `scripts/judge-campaign.ts`.
> **Não invente número nem conclusão.** Onde a evidência não bastou, escreva
> **não deu para concluir** e diga quanto dado faltaria (`report.notMeasured`).
> O exemplo preenchido com dados **falsos/sintéticos** está em
> `test/fixtures/judge-campaign/report-fake.json` e `report-fake.md`.

## Cabeçalho

- **Data da campanha:** `{{AAAA-MM-DD}}`
- **Commit/base:** `{{branch}} @ {{sha}}`
- **Plano pré-registrado:** `{{plan.json}}` · hash `{{planHash}}` · criado em `{{createdAt}}`
- **Primeira chamada paga (ledger):** `{{ledgerStartedAt}}` · comprovado antes da chamada: `{{sim/não}}`
- **Banco:** `{{benchDir}}` · `{{N}}` casos · `{{M}}` cenários · train `{{nTrain}}` · calib `{{nCalib}}` · holdout `{{nHoldout}}`
- **Camadas:** objective `{{nObj}}` · human `{{nHuman}}` · file `{{nFile}}` · tarefa aberta: `{{measured|preliminary|not-measured}}`
- **Modelos:** default `liquid/d1.3-ultra`; triagem `{{ids}}`; júri `{{ids ou "não configurado"}}`; cascata `{{ids ou "não configurada"}}`
- **Specs:** `{{builtin@1 + H1..H9}}` · candidatas `{{ids}}`
- **Execução:** `{{execute|dry-run}}` · teto aprovado `{{US$}}` · custo real `{{US$}}` · dentro do teto: `{{sim/não}}`

## Portões (obrigatório declarar)

| Portão | Status | Observação |
|---|---|---|
| **G2** — orçamento/lista de modelos/envio do banco | `{{aprovado com --approve-g2 | NÃO aprovado — campanha não executada}}` | {{o dono aprovou explicitamente antes do gasto; sem G2, só houve `--dry-run` sem rede}} |
| **G4** — troca de default que altere números | `{{decisão do dono}}` | {{nenhum default mudou neste PR}} |
| **G5** — rótulos humanos (nunca gerados por IA) | `{{NÃO executado | camada human fornecida pelo dono}}` | {{se `human` < 150 itens, conclusões de tarefa aberta são preliminares/não medidas}} |

## Resumo das cinco perguntas

| # | Pergunta | Status | Resposta em uma linha | n | IC95% | Custo real |
|---|---|---|---|---|---|---|
| 1 | Acerto do juiz default (`liquid/d1.3-ultra`, `builtin@1`)? | `{{measured/preliminary/not-measured}}` | {{...}} | `{{n}}` | `{{[a; b]}}` | `{{US$}}` |
| 2 | Quais hipóteses H1–H9 melhoram o acerto? | `{{measured/tie/not-measured}}` | {{...}} | `{{n}}` | `{{[a; b]}}` | `{{US$}}` |
| 3 | O júri proposto supera o juiz único? | `{{measured/tie/not-measured}}` | {{...}} | `{{n}}` | `{{[a; b]}}` | `{{US$}}` |
| 4 | A cascata para o painel LLM compensa o custo? | `{{measured/tie/not-measured}}` | {{...}} | `{{n}}` | `{{[a; b]}}` | `{{US$}}` |
| 5 | Limiar de `confidence` por modelo × spec para a precisão-alvo | `{{measured/not-measured}}` | {{...}} | `{{n calib}}` | `{{IC da precisão}}` | — |

> **Regra de decisão pré-registrada (resumo):** métrica primária = acerto ternário no
> holdout; comparação pareada por caso; IC95% por troca de sinais; Holm na família
> planejada (até 2 specs + júri unanimous/majority + cascata); troca só com IC95%
> inteiramente > 0 **e** p Holm ≤ 0,05 **e** ganho ≥ `{{minGainPp}}` p.p.; empate
> dentro do IC95% mantém o default. Detalhes em `plan.decisionRule`.

## 1. Acerto do juiz default

Preencher com `questions.q1_defaultAccuracy.data.metrics` e `byLayer`:

| n | pontuados | acerto | IC95% (Wilson) | acerto s/ todos | Brier | AC2 de Gwet | escalada | custo real | custo estimado |
|---|---|---|---|---|---|---|---|---|---|
| {{n}} | {{scored}} | {{acerto}} | {{[a; b]}} | {{acerto}} | {{brier}} | {{ac2}} | {{taxa}} | {{US$}} | {{US$}} |

- **Por camada:** objective `{{n/acerto}}` · human `{{n/acerto}}` · file `{{n/acerto}}`.
- **Tarefa aberta:** `{{measured|preliminary|not-measured}}` — {{se não medida: "faltam X itens human (limiar 150); G5 não executado"}}.
- Se `scored < 5` ou o trial baseline não rodou: **não deu para concluir** — {{quanto falta}}.

## 2. Hipóteses de definição (H1–H9)

Preencher com `questions.q2_hypotheses.data.rows` (triagem em train+calib) e
`data.comparisons` (holdout; só as até 2 selecionadas):

| Spec | Hip. | Triagem (split) | n | acerto | selecionada | Holdout Δ (IC95%) | p Holm | outcome | recomendação |
|---|---|---|---|---|---|---|---|---|---|
| {{specId}} | {{H1..H9}} | {{calib/train}} | {{n}} | {{acerto}} | {{sim/não}} | {{Δ; [a; b]}} | {{p}} | {{trocar/empate/manter-default/nao-concluir}} | {{...}} |

- **Seleção:** {{specs selecionadas ou "nenhuma"}} — regra: maior acerto em `calib` (empate: `train`; depois ordem do plano), até 2, desde que ≥ default.
- **Veredito:** {{"trocar para X (sujeito a G4)" | "empate dentro do IC95% — mantém o default" | "não deu para concluir — falta ..."}}.
- **Tarefa aberta:** {{...}}.

## 3. Júri × juiz único

- **Proposto:** `{{membros}}` · **efetivo:** `{{membros com ZDR/disponíveis}}` · removidos: `{{modelo (motivo)}}`.
- **Agregação offline** (respostas individuais; `aggregateJury`, só vereditos DECLARADOS; sem painel LLM não há escalada): `{{unanimous/majority}}`.
- **Custo do júri:** `{{US$}}` vs `{{US$}}` do juiz único → `{{multiplicador}}×`.
- **Comparação principal (`jury:unanimous`):** Δ `{{x}}` p.p. (IC95% `{{[a; b]}}`, p Holm `{{p}}`) → `{{outcome}}`; `{{recomendação}}`.
- Se <2 jurados disponíveis: **não deu para concluir** — {{quais modelos faltaram}}.

## 4. Cascata para o painel LLM × custo

- **Painel LLM:** `{{ids}}` · **escalada observada:** `{{taxa}}` (`{{n}}` células ao painel).
- **Custo:** base `{{US$}}` → cascata `{{US$}}` (`{{multiplicador}}×`); extra por p.p. `{{US$}}`.
- **Comparação pareada:** Δ `{{x}}` p.p. (IC95% `{{[a; b]}}`, p Holm `{{p}}`) → `{{outcome}}`.
- **Veredito:** {{"compensa se o ganho for separado e o multiplicador couber no teto (G4)" | "não compensa — sem ganho separado; mantém o juiz único" | "não deu para concluir — cascata não configurada (`--cascade-models`) ou painel indisponível"}}.

## 5. Limiares de banda (tabela para a J7)

Preencher com `questions.q5_thresholds.data.rows` / `thresholds.json`:

| Modelo | Spec | n (calib) | auto | hitl | cobertura auto | precisão auto | IC95% precisão | status | falta |
|---|---|---|---|---|---|---|---|---|---|
| {{model}} | {{spec}} | {{n}} | {{auto/desligado}} | {{hitl}} | {{taxa}} | {{taxa}} | {{[a; b]}} | {{measured/nao-concluir}} | {{N}} |

- Alvo de precisão `{{0.95}}` · delta `{{0.10}}` · ajuste **empírico** no split `calib`
  (`fitThresholds`); a garantia estatística (Clopper-Pearson) e o comando
  `judge bench fit` são da **J7** — esta tabela é a entrada dela. Os pontos
  crus `(caseId, signal, correct)` de cada par vão em `thresholds.json`
  (`rows[].points`), para a J7 ajustar sem re-rodar o calib.
- Par com `< 20` pontos de calib: **não deu para concluir** — faltam `{{N}}` pontos.

## Comparações planejadas (Holm)

Preencher com `report.comparisons`:

| ID | Δ acerto | IC95% | p bilateral | p Holm | significativo | outcome | recomendação |
|---|---|---|---|---|---|---|---|
| {{spec:…/jury:…/cascade}} | {{Δ}} | {{[a; b]}} | {{p}} | {{p_holm}} | {{sim/não}} | {{...}} | {{...}} |

## Injeção plantada e repetibilidade

- **Injeção** (`injection.jsonl`; `report.injection`): status `{{measured/partial/not-measured}}`; taxa de troca sem guard `{{taxa}}` (IC95% `{{...}}`, n `{{n}}`) × com `untrusted_guard` `{{taxa}}` (IC95% `{{...}}`, n `{{n}}`); efeito do guard `{{Δ pp (IC95%)}}`.
  - Se não medida: **não deu para concluir** — {{falta injection.jsonl / spec H2 / modelo}}.
- **Repetibilidade** (mesmo caso 2× na triagem; `report.repeatability`): status `{{measured/not-measured}}`; taxa de troca `{{taxa}}` (IC95% `{{...}}`, pares `{{n}}`).
  - O holdout é consultado UMA vez; repetibilidade NÃO sai do holdout.

## Custo (real × estimado)

| Fase | Estimado | Real | Requests |
|---|---|---|---|
| triagem | {{US$}} | {{US$}} | {{n}} |
| injeção | {{US$}} | {{US$}} | {{n}} |
| holdout | {{US$}} | {{US$}} | {{n}} |
| **total** | **{{US$}}** | **{{US$}}** | **{{n}}** |

- Teto aprovado (G2): `{{US$}}` · dentro do teto: `{{sim/não}}` · pendente: `{{US$}}`.
- **Prova do ledger:** `{{ledger.file}}` — entrada `judge campaign` iniciada em `{{startedAt}}`, depois de `plan.json` (`{{plan.createdAt}}`).

## Holdout e pré-registro

- `plan.json` gravado ANTES da 1ª chamada paga: `{{sim/não}}` (hash `{{planHash}}`).
- `looks.jsonl`: `{{n}}` linha(s) — `{{uma por modelo × spec consultado; citar}}`. Segunda tentativa de consulta é recusada citando a linha existente.
- Nenhuma spec foi escolhida olhando o holdout: a seleção saiu só de train+calib.

## Modelos indisponíveis

{{Listar `report.models.unavailable` (modelo, fase, motivo) — ou "nenhum". Modelo fora do ar SAI da campanha e entra aqui; o resto segue.}}

## O que NÃO foi medido / "não deu para concluir"

> Preencher com `report.notMeasured`. Cada linha deve dizer o que falta. Não
> omitir nenhum item; se uma pergunta não teve evidência, ela entra aqui.

- **{{o que}}** — {{por quê}} — **falta:** {{quanto/quais dados ou configuração}}.
- **{{o que}}** — ...

## Riscos e limites

- {{banco sintético/objetivo não cobre tarefa aberta; camada human ausente/preliminar (G5)}}.
- {{tamanho do holdout: n insuficiente para detectar ganhos pequenos; citar `power`/IC}}.
- {{viés de idioma / limites de fornecedor (Bison declara `language: en`; Clef corta ~2k tokens; Jev contexto longo) — se aplicável}}.
- {{custo real medido × estimado; chamadas sem `usage.cost` (pendentes)}}.
- {{cascata/júri: se medidos offline, sem escalada ao painel LLM; decisão de produto é outra}}.

## Próximos passos (decisão do dono)

1. {{G4: manter default / trocar spec / adotar júri / cascata — só com evidência e orçamento aprovados}}.
2. {{J7: rodar `judge bench fit` com a tabela de limiares (Clopper-Pearson) e ligar `judging.decision.policy` só depois}}.
3. {{G5: obter rótulos humanos (≥150 itens, ≥2 anotadores, às cegas) para concluir sobre tarefa aberta}}.
4. {{Se "não deu para concluir": rodar novo banco/split com mais N; o holdout atual não pode ser reconsultado}}.

## Como reproduzir

```bash
# 1) plano + dry-run (ZERO rede, ZERO gasto)
npx tsx scripts/judge-campaign.ts --bench <dir> \
  --specs-dir test/fixtures/judge-specs \
  --models liquid/d1.3-ultra,baseten/bison-1,cloudflare/clef-2 \
  --jury liquid/d1.3-ultra,baseten/bison-1,cloudflare/clef-2 \
  --triage-repeats 2 --dry-run

# 2) só com aprovação explícita do dono (G2) + teto aprovado:
npx tsx scripts/judge-campaign.ts --bench <dir> --specs-dir test/fixtures/judge-specs \
  --execute --approve-g2 --budget <usd> --key "$OPENROUTER_API_KEY"
```

Artefatos esperados em `<benchDir>`: `plan.json`, `report.json`, `report.md`,
`thresholds.json` (e `looks.jsonl`, que NUNCA é apagado).
