# Perfis de rigor e planejador (`rigor`, `sampling.targetDeltaPp`)

Anexo de configuração e operação da E1 (ROADMAP §3 e §7). O usuário não escolhe
um número de rodadas: escolhe o **menor ganho que quer certificar** (`rigor`) e,
opcionalmente, sobrescreve o alvo (`sampling.targetDeltaPp`, 1..50 p.p.). O
planejador (`src/engine/rigor.ts`, puro) traduz isso em cenários, paradas,
variantes de candidatos, juiz e a chance de o ganho-alvo sair **validado em
holdout**.

## Perfis (tabela única, `RIGOR_PROFILES_TABLE`)

| Perfil | Menor ganho que tenta certificar | Cenários ancorados (teto) | Paradas | Variantes/iteração | Juiz | Resultado possível |
|---|---|---|---|---|---|---|
| `rapido` (ou ausente) | nenhum | o configurado, como hoje | 1 | até 6 | `liquid/d1.3-ultra` | "exploratório" |
| `padrao` | 15 pp | 200 | 3 | até 6 | `liquid/d1.3-ultra` | "validado" se o holdout confirmar |
| `rigoroso` | 10 pp | 400 | 4 | 8 a 12, com corrida | único (júri de 3 só se a J5 medir ganho) | "validado" se o holdout confirmar |
| `exaustivo` | 5 pp | 1.600 | 4 | 12 a 24, com corrida | o de `rigoroso` + auditoria contínua do juiz | "validado" se o holdout confirmar |

- `rigor` ausente (e sem `targetDeltaPp`) = nada muda: record e saída são os de
  `main`, byte a byte. `rigor: "rapido"` liga o plano exploratório (sem alvo; o
  configurado segue como hoje).
- `sampling.targetDeltaPp` vence o alvo do perfil. `sampling.maxScenarios`,
  `sampling.looks`, `sampling.repeats` e `judging.decision.panel` também vencem
  o perfil (campo explícito sempre ganha).
- **Menos dados que o perfil pede não é erro.** Com 120 itens ancorados,
  `rigoroso` usa 120, grava `plan.shortfall` e diz o menor ganho certificável
  ("com 120 cenários, certifica ganhos de N pp ou mais"); o alvo de 10 pp pode
  exigir mais cenários (`neededScenarios`).
- **Cenário sintético não some.** Perfis confirmatórios pedem 200/400/1.600
  cenários ancorados; datagen segue limitado a 50 e o pré-voo/validate recusa
  com `config.synthetic_stage_cap` ("acima de 50 só com âncora"). Use a
  biblioteca (`scenarios.from: 'library'`) ou uma lista com `expected`/`reference`.
- **Teto diário**: o plano mostra o custo **mínimo** (para na 1ª parada) e o
  **máximo** (teto do perfil, com as iterações + holdout). Se o máximo passar do
  teto diário da máquina (default US$ 20), o `--dry-run`/`estimate` avisa com o
  valor do teto e o comando `prompt-builder limits set --daily <usd>` (subir o
  teto é decisão humana; nunca automático).

## O que o plano resolve (e o que fica pendente)

`resolveRigor(config, noise, datasetSize, opts)` devolve `plan` determinístico
(mesma config + mesmo ruído + mesmo dataset ⇒ mesmo plano):

- `profile`, `label` (`exploratorio` | `confirmatorio`), `targetDeltaPp`,
  `certifiableDeltaPp`, `totalScenarios`/`selectionScenarios`/`holdoutScenarios`;
- `scenarios` (total, seleção, holdout, disponível, `maxScenarios`, sintético,
  `trimmed`), `stops` (paradas da E2 via `planLooks`; `looks: 'off'` = 1 parada),
  `variants` (variantes por iteração) e `judge` (único ou júri);
- `probability`: P(validar) do ganho-alvo, P(passar no gate), ensaios (1.000),
  seed fixa, K, base e troca teste-reteste usados, `neededScenarios`;
- `noise` (σd, troca, base e origem: piloto → `measured` → `history` → padrão
  do laboratório §1), `shortfall`, `cost` (via `estimate`), `pending`, `notes`,
  `warnings` e `apply` (patch idempotente que o CLI/treinador aplica na config).

**Chaves que o perfil quer e que caem num portão de evidência** saem como
"pendente (task X)" e NÃO são aplicadas; quando a task dona aprova o portão (ou
libera a chave, se ainda estivesse em `PENDING_FEATURES`), o perfil passa a
aplicá-la sem edição no planejador:

| Chave | Caminho | Perfis | Task | Estado |
|---|---|---|---|---|
| paradas pré-registradas | `sampling.looks` | `padrao`+ | E2 | liberada |
| holdout pinado | `training.holdout` | `padrao`+ | D4 | liberada (aplica só se todos os cenários tiverem `id`; sem id o plano registra "exige cenários com id") |
| corrida de candidatos | `training.candidates.perIteration` | `rigoroso`+ | E3 | liberada; portão de evidência aprovado (`RACE_ENABLED`) — `rigoroso` pede 8, `exaustivo` 12 |
| júri de 3 | `judging.decision.panel` | `rigoroso`+ | J6/J5 | painel liberado (J6), mas o perfil só o liga quando a J5 medir ganho sobre o juiz único; até lá, juiz único (ou o painel explícito do config) |
| auditoria contínua do juiz | `judging.decision.shadow` | `exaustivo` | J8 | liberada — aplica `shadow: "judge-only"` |
| repetições por cenário | `sampling.repeats` | `exaustivo` | E4 | liberada — aplica `repeats: "auto"` |

`looks: 'off'` desliga as paradas e, com elas, a corrida: o perfil reduz as
variantes para ≤ 6 (acima de 6 com `looks: 'off'` é recusado pela E3).
Em `compare`/`vary`, a partir da E6, o perfil confirmatório liga as paradas
sobre os CENÁRIOS (separação do líder ou futilidade no teto; sem holdout): a
política de blocos lê `config.rigor` e usa `'auto'`, e o plano mostra as mesmas
paradas. O `arena-config@1` ignora `sampling.looks`/`spending` explícitos em
compare/vary com aviso (o `RunConfig` cru os recusa; `docs uncertainty`); a
P(validar) simulada usa o gate de treino (holdout de 30%) como referência.

## P(validar): simulação, não σd fixo

Para vereditos binários a dispersão da diferença cresce com o próprio ganho —
por isso o planejador **simula** o gate com o núcleo do laboratório da F1
(`src/engine/gateLab/`): seleção → gate max-T → reavaliação limpa → holdout,
**1.000 ensaios com seed derivada dos parâmetros** e o ruído do usuário. O
benchmark mede P(validado) (o único que libera a palavra "validado").

- **Ruído (F3)**: o σd medido vira a troca teste-reteste da simulação (em
  binário, `troca = σd²`; `σd = 0,25` ⇒ troca 6,25%). Sem perfil `noise`/piloto,
  vale o padrão do laboratório §1 (troca 6,4%, base 79%, σd ≈ 0,25) — com ele,
  `rigoroso` 400/+10 dá ~85% de P(validar). A tabela antiga σd = 0,5 **não** é o
  padrão do planejador; se o usuário passar um σd alto explicitamente, o plano
  mostra o máximo observável (pode ser < alvo) e o alvo fica em `shortfall`.
- **Poder-alvo**: 80%. O menor ganho certificável é o menor delta inteiro (até
  o máximo observável, ~17,7 p.p. com base 79% e troca 6,4%) cuja P(validar)
  ≥ 80%; se nenhum alcança (ex.: 120 cenários), o plano devolve o maior ganho
  observável com a P que ele tem e registra `shortfall`.
- **`neededScenarios`**: quantos cenários o alvo pediria para chegar a 80%
  (busca binária em n até 5.000; `null` = nem 5.000 bastam).
- Determinismo: mesma config + ruído + dataset ⇒ mesmo JSON (seed derivada de
  n, K, delta, base, troca e `holdoutRatio`).

## CLI: `--rigor`, `--target-delta`, `estimate` e `--dry-run`

```bash
# plano de rigor sobre um arquivo (sem gastar; estimate não exige key). Perfis
# confirmatórios pedem cenários ANCORADOS (biblioteca/lista); num config
# sintético eles recusam com config.synthetic_stage_cap.
prompt-builder estimate --config arena.json --rigor rigoroso --target-delta 10
# dry-run de uma run: mesmo plano em texto e em JSON (campo `rigor`). Com o
# exemplo sintético do `config example`, use `--rigor rapido` (exploratório).
prompt-builder train --config arena.json --rigor rapido --budget 10 --dry-run
# perfil confirmatório: 200 cenários ANCORADOS (`sampling.maxScenarios: 200`; o
# `config example` é sintético e recusaria com `config.synthetic_stage_cap`).
prompt-builder train --config arena.json --rigor padrao --budget 20 --dry-run
```

- `--rigor <perfil>` e `--target-delta <p.p.>` são visíveis no `--help` de
  `compare`/`vary`/`train` e do `estimate`; com `--config` sobrescrevem
  `rigor`/`sampling.targetDeltaPp` antes do parse (valor inválido = exit 2).
- `estimate` e **todo** `--dry-run` (inclusive quando a config já traz `rigor`)
  mostram o plano em TEXTO (`Rigor (perfil e plano): ...`) e em JSON (`rigor`),
  com cenários usados, P(validar), menor ganho certificável, paradas,
  variantes, juiz, origem do ruído, custo mínimo–máximo e avisos.
- Recusas de perfil no pré-voo/validate: `config.synthetic_stage_cap` (exit 3)
  quando o perfil confirmatório não tem cenários ancorados; `estimate.pilot_unusable`
  para perfil de ruído inválido; o resto (âncora obrigatória, teto de cenários)
  continua nas recusas da D2.

## Record, `runs reproduce` e resultado da sessão

- O plano resolvido vai para `RunRecord.plan` (runs de treino e de
  compare/vary) e `SessionRecord.plan` (além de `SessionRecord.outcome`).
- `runs reproduce <id>` devolve `config` (com `rigor`, `sampling`, `candidates`
  e `holdout` aplicados), `arenaConfig` com os campos liberados e `rigor` (o
  plano gravado) — o plano é reconstruível do config + ruído gravado no plano.
- **Sessão sem promoção** com plano e ganho-alvo fecha com:
  - `outcome: "no-detectable-gain"` e texto `sem ganho detectável acima de X pp
    (poder 80%)` quando a P(validar) planejada é ≥ 80%;
  - `outcome: "insufficient-power"` e texto `sem poder para concluir: ...;
    faltam N cenário(s) (N=Y para 80% de poder)` quando é < 80%.
  Nos dois casos o exit é **0** (`train` sem promoção continua saindo 0).
  `sessions show`/`sessions winner` e o `train` exibem o mesmo texto
  (`sessionOutcomeText`, fonte única). Sem plano/alvo nada muda.
- A regra de "validado" (holdout forte + p do holdout) não mudou: o perfil é um
  teto de gasto/planejamento, não uma promoção automática.

## Exemplo mínimo (RunConfig cru)

```json snippet
{
  "mode": "training",
  "rigor": "rigoroso",
  "sampling": { "targetDeltaPp": 10, "looks": "auto" },
  "stages": 400
}
```

Com cenários ancorados (biblioteca ou lista com `expected`/`reference`) o perfil
aplica 400 cenários (seleção 280 + holdout 120), 4 paradas, holdout pinado
(quando há `id`) e registra "corrida" e "júri" conforme os portões acima. Sem
âncora, o pré-voo recusa: acima de 50 cenários só com âncora.
