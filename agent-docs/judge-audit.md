# Sombra do juiz (J8) — auditoria contínua

> Anexo do contrato de `judging.decision` (`agent-docs/judge.md`). A sombra mede
> o juiz em toda run com cenários rotulados **sem alterar nenhum veredito real**;
> o veredito de sombra mora só em `stage.judgeAudit`/`record.judgeAudit`.

`judging.decision.shadow` (RunConfig: `decisionJudge.shadow`) mede o juiz em toda
run com cenários rotulados (`expected`). `off` é o default; `judge-only` chama o
juiz de decisão/júri com a referência igual ao RÓTULO esperado e compara o
veredito DECLARADO com `matchExpected`; `pipeline` gera o gabarito de IA (ou usa
a referência humana que a etapa já trazia) e roda a cascata inteira, comparando o
veredito FINAL. `shadowRate` (0..1, default 1) amostra células por hash estável
de cenário × competidor (reexecutar escolhe as mesmas). Só cenários com `expected`
e veredito real `ground-truth` entram — sem rótulo, a sombra não é chamada.

Limite: com referência perfeita e rótulo fechado, a sombra mede o TETO do acerto
do juiz naquele tipo de item, não o acerto em tarefa aberta.

- A sombra roda por ÚLTIMO (depois de finais e diagnóstico), em ledger fork
  próprio e com o cache de vereditos desligado; o veredito de sombra NUNCA entra
  em placar, médias, gate, cache ou finais. Vive em `stage.judgeAudit.cells[]` e
  no agregado `record.judgeAudit`: `n`, `agreement` + `wilson`, `confusion`
  (3×4, com `failed`), `precisionByBand`, `escalationRate` (banda fora de
  `auto`), `ac2` de Gwet (3 categorias), `errors` por origem (`judge` ×
  `pipeline`), `byMember` do júri (membro efetivo; LGPD fora) + consenso,
  `gabaritoMismatchStages` e custo/chamadas medidos.
- Orçamento: a sombra é grupo próprio, executada por último e a PRIMEIRA a ser
  cortada. A porta suave é por etapa e marca `judgeAudit.truncated` (e
  `truncatedAtStage`); etapa real nunca vira `incomplete` por causa dela.
  `BudgetExceeded`/`RunCancelled` sobem como controle depois de gravar a
  auditoria.
- Custo: papéis existentes (`judge`; `gabarito` no `pipeline`), em linha própria
  da estimativa/`--dry-run` (`CostEstimate.shadow`; `estimate` e `runs show`
  mostram o bloco). `--dry-run` imprime `Sombra:` com células, chamadas e custo.
- Sem `shadow`/`shadow: "off"` nada roda e o record é idêntico ao de `main` (o
  campo inativo é normalizado fora do record). Só-JSON na tela (sem controle
  próprio): o CLI aplica e a SPA repassa o campo importado; `runs reproduce`/
  `config export` preservam `shadow`/`shadowRate`.
- Com uma política de bandas calibrada (`judging.decision.policy`), o agregado
  ganha `judgeAudit.policy` com a precisão da banda `auto` medida na sombra e
  `drift`/`warning` quando ela cai abaixo do alvo — ver `docs judge-policy`.
