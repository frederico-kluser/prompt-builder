# Sessão de treino retomável (`sessions resume`, D6)

Uma sessão de `train` pode ser interrompida por queda do processo, Ctrl-C,
`runs cancel`, teto de orçamento (`--budget`, exit 7) ou erro de gateway. A
partir da D6 ela **continua de onde parou**: o record da sessão guarda um
estado (`session-resume@1`) e o comando `sessions resume` recarrega esse estado,
retoma a run filha incompleta pelo journal (`runs resume`) e segue o laço.

O que já foi pago **não** é pago de novo:

- as chamadas concluídas da run filha voltam do journal a US$ 0;
- iterações fechadas não são refeitas (nem o reescritor é chamado de novo);
- o cache exato de vereditos da sessão é reidratado do estado, então as
  iterações seguintes continuam acertando os vereditos já pagos;
- o holdout já consultado é reaproveitado, sem segunda consulta e sem nova
  linha no livro-razão.

## Como retomar

```bash
prompt-builder sessions resume <sessionId> --budget 5
prompt-builder sessions resume <sessionId> --budget 5 --json
prompt-builder sessions resume <sessionId> --budget none
prompt-builder sessions show <sessionId> --json
```

`--budget <usd>` é o teto **só da continuação** (o que falta). O gasto anterior
aparece somado no `totalCostUsd` e em `resume.priorSpentUsd`, e nunca é
recobrado; `record.budgetUsd` exibe o teto total (gasto anterior + continuação) e
`resume.budgetUsd` o teto desta tentativa. O teto diário da máquina e o ledger em
arquivo continuam valendo. Sem `--budget`, vale o que sobrou do teto original;
`--budget none` continua sem teto próprio. Sessão sem teto original e sem
`--budget` em contexto de agente (sem TTY) recusa com `usage.budget_required`.

Na SPA, a tela da sessão (`/training/:id`) mostra o botão **Retomar** e um campo
de teto (US$). O record e o estado vão para o IndexedDB (`sessions`), e a
retomada roda na própria aba com o mesmo motor (`web/src/engine/trainer.ts`).

MCP: a tool `resume_session` recebe `{ sessionId, budgetUsd }` (teto obrigatório)
e devolve o resumo da sessão (status, custo, campeão, holdout, `resume`).

## O que o estado guarda

O campo `SessionRecord.resumeState` (`format: "session-resume@1"`) é gravado no
início, no fim de cada iteração e a cada parada de bloco:

- **contrato do juiz** (`judgeContract`): fingerprint do motor/modelos/bandas/
  política/definição do juiz no início da sessão;
- **semente**, campeão, paciência e contador (`semPromocao`), promoções, pool
  Pareto com os **textos**, contagem de uso de pais, id da última run, lições
  renderizadas e ids da política de seleção/fontes de candidatos;
- **cenários** pinados (`pinnedStages`), fatia de holdout (`holdoutStages`),
  todas as specs (`todasSpecs`) e papéis do split D4 (`holdoutPlan`);
- **iteração em andamento**: id da run, `contestants` (para não re-propor),
  `controlId`, plano de blocos, decisões já tomadas (com `drop` e
  `meta.look`/`meta.race`/`meta.gainFromReeval`) e paradas (`looks`);
- **reavaliação limpa** (`reeval`): run e minibatch já pagos;
- **holdout**: run e se a consulta já foi processada (`done`);
- ids das runs filhas, contagem de falhas, diagnóstico Pareto e retrato do cache
  de vereditos.

A iteração 0 continua sendo o único ponto que congela cenários/split. Uma parada
do gate sequencial ou da corrida já decidida é devolvida pelo checkpoint, nunca
reavaliada com dados parciais.

## Recusas e códigos

| Situação | Exit | `error.code` |
|---|---|---|
| sessão `finished`/`inconclusive` | 3 | `session.completed` |
| sessão do formato antigo (sem `resumeState`) | 3 | `session.resume_unsupported` |
| contrato do juiz mudou desde o início | 3 | `session.judge_contract_changed` |
| sessão ainda `running` (dono vivo) | 3 | `session.running` |
| outra retomada ativa desta sessão | 2 | `session.locked` |
| sem teto (e sem teto original) | 2 | `usage.budget_required` |
| teto original já gasto, sem `--budget` | 2 | `usage.budget_exhausted` |
| retomada que volta a estourar o teto | 7 | parcial por orçamento |

A trava é um arquivo por sessão em `<data-dir>/locks/session-<id>.lock`
(`session.locked`, no padrão de `run.locked`) com PID/host/heartbeat; lock
velho (dono morto ou heartbeat parado) é quebrado. A varredura de órfãs roda
antes: sessão/run cujo dono morreu vira `aborted` e pode ser retomada.

O livro-razão do holdout (`library/<profile>/holdout-ledger.jsonl`) é
idempotente por `sessionId`: se a interrupção caiu depois da consulta, a
retomada reaproveita o resultado e não acrescenta linha; `holdout.looks` não
incrementa.

## Limites

- Sessão gravada em versão anterior à D6 não tem estado e não é retomável
  (rode o treino de novo).
- A retomada usa o mesmo `data-dir`/navegador em que a sessão foi gravada.
- O fingerprint do juiz detecta mudança de contrato (motor, modelos, bandas,
  política, definição); não reescreve a sessão para outro juiz.
- O cache de vereditos respeita o TTL original das entradas; entradas vencidas
  não viram hit.
- Run filha de sessão ganha journal; o comando público `runs resume` continua
  recusando run de sessão (quem retoma é `sessions resume`).
