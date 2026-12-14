# Bandas calibradas por modelo e definição (`judging.decision.policy`)

O `confidence` do modelo de decisão é opaco e definido por fornecedor: 0,90/0,50
fixos significam coisas diferentes em modelos diferentes. A J7 troca o default
único por limiares ajustados em dados rotulados, por modelo × definição do juiz
× agregação do júri, com garantia estatística declarada. Sem o campo, as bandas
continuam 0,90/0,50 e contrato, hash e record ficam iguais aos de antes.

## Na config (`judging.decision.policy`)

| Forma | Quem resolve | Efeito |
|---|---|---|
| ausente / `"default"` | motor | bandas 0,90/0,50 (ou `autoBand`/`hitlBand` explícitos) |
| `"calibrated"` | motor (tabela embutida) | casa por modelo × definição (`id` + hash) × agregação; sem linha → exit 3 com o comando `judge bench fit` |
| `{ "path": "policy.json" }` | CLI (`--config`/`--judge-policy`) | arquivo `judge-bench-policy@1` lido e validado antes do parse; a API/aba recebem o objeto inline |
| objeto inline | API/aba | `{ "format": "judge-bench-policy@1", ... }` |

Precedência: `autoBand`/`hitlBand` escritos no config **vencem** a política (o
plano avisa e o contrato registra o override; `hitl` é limitado a `auto`).
Modelo principal (`panel[0]` no júri; o único sem júri), spec (id + hash da
DEFINIÇÃO) e agregação (`single` sem júri; `unanimous`/`majority` com painel)
têm de casar com a política — outro modelo/spec/agregação = exit 3
(`judge_policy.model_mismatch`, `judge_policy.spec_mismatch`,
`judge_policy.aggregation_mismatch`). O ajuste usa só o split `calib` (nunca o
`holdout`).

Flags equivalentes nas runs: `--judge-policy default|calibrated|<arquivo>`.
No `RunConfig` cru o campo é `decisionJudge.policy`; no `arena-config@1` é
`judging.decision.policy`. `{ "path" }` é lido pelo CLI; na SPA/API use o objeto
inline (a aba avisa e descarta `{ "path" }`). `judging.decision.policy` é
só-JSON na tela.

## `judge bench fit` e o ajuste garantido

`fitThresholdsGuaranteed(points, target, delta)` (`src/engine/judgeSpec/policies.ts`)
percorre os limiares do mais alto ao mais baixo; em cada um calcula o limite
superior de Clopper-Pearson do erro no nível `delta` (confiança 1−delta) e
aprova quando ele fica ≤ 1−alvo. Limiares sem suporte são pulados até o primeiro
aprovado; depois de aprovado, para no primeiro que fura o alvo de novo. Devolve
o último aprovado (cobertura, precisão empírica e limite) ou `autoDisabled`
(tudo escala). Menos de 20 pontos válidos (`MIN_FIT_POINTS`) = recusa.

```bash
prompt-builder judge bench fit --bench <dir> --model liquid/d1.3-ultra --spec builtin@1 \
  --target 0.95 --delta 0.1 -o policy.json
```

Entrada: `thresholds.json`/`report.json` da campanha J5 em `--bench` (ou
`--report <arq>`) com `rows[].points = [{caseId, signal, correct}]`; sem
`points`, cai para relatórios `judge bench run --split calib --out <arq>`
(`cases[]` por `confidence` e `declared === gold`). Saída
`judge-bench-policy@1`: `model`, `specId`, `specHash` (hash da definição),
`aggregation`, `auto`, `hitl`, `targetPrecision`, `delta`, `n`, `coverage`,
`precision`, `upperErrorLimit`, `benchHash` (datasetHash), `benchSpecHash`,
`fittedAt` e, com júri, `minMainConfidence`. `--aggregation
single|unanimous|majority` (default `single`); `--min-main-confidence` exige
júri. A tabela embutida (`JUDGE_POLICY_TABLE`) está **vazia**: a campanha paga
(G2) não foi executada e não se inventa linha; para acrescentar, rode a
campanha e o `fit` e copie a linha medida.

`--spec` aceita a embutida (`builtin@1`) ou o ARQUIVO de uma spec própria
(`--spec minha-spec.json`): o id sozinho não identifica o conteúdo, e o `fit`
recusa a linha se o hash de identidade da definição não casar. `--bench` pode
ser um diretório (com `thresholds.json`/`report.json`/relatórios do `bench run`)
ou um arquivo JSON de relatório; `--report <arq>` fixa uma única fonte.

## Júri: confiança mínima do membro principal

Uma política com júri pode trazer `minMainConfidence` (0–1). Além do acordo, a
banda `auto` exige `confidence` do membro principal (`panel[0]`) ≥ mínimo; abaixo
disso (ou confiança ausente: membro falhou, recusou ou saiu por LGPD) a célula
vira `hitl`, mantendo o veredito do consenso/maioria para a escalada/fallback.
Sem `minMainConfidence`, a agregação da J6 não muda.

## Contrato, record e deriva

- A política resolvida entra no **contrato** (`decisionJudgeContractText`):
  `Política de bandas: calibrada|arquivo (<hash>) · spec … · agregação … · alvo ·
  delta · n · banco · ajustada em … · auto … / hitl …` (+ `confiança mínima do
  principal` e overrides explícitos). Trocar qualquer campo muda o hash.
- `judgeDiagnostics.policy` (só com política): bandas resolvidas, alvo/delta/n,
  hash/banco/data, `overridden`, `warnings` e `observed` (`autoCells`,
  `decisionCells`, `autoCoverage` — cobertura `auto` observada na run).
- Com a sombra ligada, `judgeAudit.policy` guarda a precisão `auto` medida
  (`precisionByBand.auto`); abaixo do alvo grava `drift: true` e `warning`
  (deriva), e `runs show` imprime `DERIVA` + o aviso. Auto desligado não mede
  deriva. A sombra detalha-se em `docs judge-audit`; a campanha, em
  `docs calibration`.
- Códigos: `judge_policy.missing_row` (sem linha, com o comando a rodar),
  `judge_policy.model_mismatch`, `judge_policy.spec_mismatch`,
  `judge_policy.aggregation_mismatch`, `judge_policy.invalid` (arquivo) e
  `judge_policy.path_unresolved` (API/aba) — exit 3 no pré-voo.

```json snippet
{
  "judging": {
    "decision": {
      "policy": { "path": "policy.json" }
    }
  }
}
```

Exemplo de política (arquivo gerado por `judge bench fit`):

```json snippet
{
  "format": "judge-bench-policy@1",
  "version": 1,
  "model": "liquid/d1.3-ultra",
  "specId": "builtin@1",
  "specHash": "sha256:<hash da definição>",
  "aggregation": "single",
  "auto": 0.8,
  "hitl": 0.5,
  "targetPrecision": 0.95,
  "delta": 0.1,
  "n": 200,
  "coverage": 0.6,
  "precision": 0.97,
  "upperErrorLimit": 0.04,
  "benchHash": "sha256:<datasetHash do banco>",
  "fittedAt": "2026-12-14T12:00:00.000Z"
}
```
