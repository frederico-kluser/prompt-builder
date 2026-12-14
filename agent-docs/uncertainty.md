# Incerteza e parada em `compare` e `vary` (E6)

Anexo da E6 (ROADMAP §7). O ranking continua sendo **por veredito** e as finais
por **taxa de vitória** — nada aqui muda ordem, placar ou finais. O que muda é
que `runs show`, `runs winner`, `runs export` e o relatório passam a dizer
**quando há vencedor e quando há empate**, ao lado do ranking.

Com os 5 cenários default, só diferenças acima de ~55 pp são detectáveis; o
intervalo e o grupo de empate estatístico mostram isso **antes** de você tratar
o topo do placar como prova.

## O que a run ganha

Puro em `src/engine/uncertainty.ts` (shim `web/src/engine/uncertainty.ts`; CLI,
relatório e SPA usam a MESMA função e o MESMO texto). Calculado **do record sob
demanda** (como `completeness`, `repetition` e `labelAudit`), sem campo novo no
`RunRecord`: nenhum whitelist de `normalize`/`variationConfigFrom` para manter.

- **`ci95`** — IC95% do judge-score por competidor, com o **cenário como
  unidade** (repetições do mesmo cenário entram pela média daquele cenário;
  nunca como n independentes). O intervalo é o t bilateral em n−1 g.l., limitado
  a [0; 100]; com n = 1 o IC honesto é a escala inteira (`insuficiente`); sem
  observação, `null`. Etapa `incomplete`, `early-stop` ou com `erro` fica FORA e
  o **`n` efetivo** aparece ao lado do intervalo (`n`, `nScenarios`,
  `observations`).
- **`tieGroup`** — líder + rivais que **não se separam** dele (grupo de empate
  estatístico).
- **`separated`** — `true` só quando o líder se separa de **todos** os rivais.
- **`pBest`** — `P(melhor)` por **bootstrap pareado**: reamostra cenários (o
  mesmo índice para todos, preservando a correlação dentro do cenário) e mede a
  fração de reamostragens em que cada competidor tem a maior média; empate na
  reamostragem divide o crédito. Seed fixa (1.337), 2.000 reamostragens:
  determinístico.
- **`tests`** — líder × cada rival: `deltaPp` (líder − rival), `pAdjusted`
  (max-T), `n` e `separated`.
- **`excluded`** — etapas fora da conta (`incomplete`, `skipped`, `error`,
  `total`), para o `n` nunca ser lido como "a run inteira".

O **teste líder × rivais** é o pareado por troca de sinais com **max-T entre os
rivais** (o mesmo núcleo de `bestOfK.ts`), **bilateral**: o líder é escolhido
como o maior judge-score observado, então um teste unilateral "líder > rival"
rejeitaria ~2×α sob H0 (o líder é o máximo de K) e dois modelos idênticos não
empatariam em 95% das simulações. A bilateralidade sai da família de 2K cópias
(`rival − líder` e `líder − rival`, esta com `rival' = rival − 2·líder` e
controle `−líder`): o p ajustado de cada rival é o do max-T sobre `|T*|`, que
controla a FWER bilateral. `separated` exige ainda que a média observada do
líder esteja **à frente** do rival — se o vencedor das finais não for o maior
judge-score, ele não é "separado".

## Onde aparece

### `runs show`

Texto:

```text
incerteza (IC95 do judge-score por competidor; cenário como unidade; α=0,05):
  cenários: 5 completo(s) de 5
  A · 80.0 · IC95 [24.5; 100.0] · n=5 · P(melhor)=83.6%
  B · 60.0 · IC95 [0.0; 100.0] · n=5 · P(melhor)=16.4%
  líder A · empate estatístico com B — não se separa dos rivais; rode mais cenários
```

Quando o líder se separa de todos: `líder A · separado dos rivais (max-T
bilateral, α=0,05)`. Com etapas fora: `cenários: 3 completo(s) de 5 (fora: 2
incomplete)` e `n=3` por competidor.

`--json` (campos aditivos; o exit continua 0):

```json
{
  "uncertainty": {
    "schema": "run-uncertainty@1",
    "alpha": 0.05,
    "scenarios": 200,
    "excluded": { "incomplete": 0, "skipped": 0, "error": 0, "total": 200 },
    "ci95": {
      "a": { "id": "a", "label": "A", "mean": 80, "ci95": [74.4, 85.6], "n": 200, "nScenarios": 200, "observations": 200, "method": "t" },
      "b": { "id": "b", "label": "B", "mean": 60, "ci95": [53.2, 66.8], "n": 200, "nScenarios": 200, "observations": 200, "method": "t" }
    },
    "leaderId": "a",
    "separated": true,
    "tieGroup": ["a"],
    "pBest": { "a": 1, "b": 0 },
    "tests": [{ "id": "b", "deltaPp": 20, "pAdjusted": 1.82e-12, "separated": true, "n": 200 }],
    "method": { "ci": "t", "separation": "max-t-bilateral", "pBest": "bootstrap-pareado", "bootstrapResamples": 2000, "seed": 1337, "separationEnumeration": "exact", "ruler": "reference" }
  },
  "ci95": { "...": "atalho igual a uncertainty.ci95" },
  "tieGroup": ["a"],
  "separated": true,
  "pBest": { "a": 1, "b": 0 }
}
```

Os quatro atalhos (`ci95`, `tieGroup`, `separated`, `pBest`) repetem
`uncertainty.*` no topo do payload para quem já lê `runs show --json`. O teste
líder × rivais é **exato** (enumeração agrupada) quando os padrões repetem e
cabe no teto; senão sai **Monte Carlo** com `separationEnumeration:
"monte-carlo"`, `separationIterations` (B, até 20.000) e p com piso
`1/(B+1)`.

### `runs winner`

O JSON ganha `tieGroup`, `separated`, `pBest`, `ci95`, `leaderId` e
`separationTests`; o texto sempre diz o veredito de separação e, no empate,
lista o grupo:

```text
vencedor: A · judge-score 80.0
régua: duelos das finais
incerteza: líder A · empate estatístico com B — não se separa dos rivais; rode mais cenários
  grupo de empate estatístico: A, B
```

O **exit default continua 0** (o vencedor das finais não muda). Só com a flag
nova **`--require-separation`** o empate estatístico devolve **exit 6** (envelope
`runs.winner_not_separated`, `error.kind: inconclusive`, com o payload em
`error.details`); separado, o exit é 0. `--require-separation` só vale em `runs
winner` (noutro subcomando é exit 2, `usage.require_separation_scope`).

```bash
prompt-builder runs show <id>
prompt-builder runs show <id> --json
prompt-builder runs winner <id> --require-separation
prompt-builder runs export <id> -o run.json
```

### `runs export`

O artefato `prompt-builder-run@1` ganha `uncertainty` (o mesmo bloco do `runs
show --json`), lido do record — o relatório (V3) consome daqui, sem recalcular.

## Com `rigor`: paradas da E2 em `compare`/`vary`

Sem `rigor` (e sem `sampling.looks` explícito) a run roda um bloco só, **byte a
byte** como antes. Com `rigor` confirmatório (`padrao`, `rigoroso`,
`exaustivo`), `compare`/`vary` usam as **paradas pré-registradas da E2**
(`planLooks` + a fronteira conjunta de α) via `resolveBlockPolicy`
(`compare-separation`): as etapas são avaliadas em blocos e, após cada parada
(não na última), a política encerra quando:

1. **o líder se separa de todos os rivais** — mesmo teste bilateral com max-T,
   ao α_k da parada; ou
2. **por futilidade no teto de cenários** — o limite superior de 95% do ganho
   do líder contra algum rival, já projetado para o número máximo de cenários
   da run (`δ + 1,645·s/√N`), fica abaixo do mínimo detectável no teto
   (`z(α_last)·s/√N`): mesmo com todos os cenários restantes aquele rival não se
   separaria. Na prática, um empate estatístico (δ ≈ 0) é fútil — a vantagem
   observada é pequena demais para cruzar o limiar no teto —, enquanto um líder
   já à frente por uma fração relevante do erro-padrão continua. É a adaptação
   do princípio de `assessStopFutility` da E2; não gasta α, e com menos de 2
   pares observados não declara futilidade (conservador).

Etapas puladas pela parada ficam `skipped: 'early-stop'` (fora do placar,
médias, finais e do IC), `record.stoppedAfterBlock` registra a parada e os
eventos `block.*` seguem os da F5. `sampling.looks`/`sampling.spending`
continuam sendo **do treino** (ignorados com aviso no `arena-config@1`;
recusados num `RunConfig` cru, `config.sampling_training_only`); em compare/vary
as paradas vêm do perfil, e `rigor: 'rapido'` tem 1 parada (comportamento de
`main`).

O teste de parada é estatístico, não mágico: no regime de 5 cenários ele **não**
separa 80 × 60, e 3 modelos com +20 pp reais só se separam de forma confiável
com n grande (n = 200). Para uma diferença de 10 pp, use `rigor: 'rigoroso'`
ou mais cenários.

## Critérios medidos (testes)

- Dois modelos idênticos (mesma distribuição; ou scores idênticos) empatam em
  **≥95%** das simulações (H0 bilateral com max-T; medido ~98,8% em n = 10).
- 3 modelos, líder com **+20 pp** de ganho real e **n = 200**: o líder se separa
  em **≥90%** das simulações (medido ~97,5–98,8% com B = 1.000).
- 5 cenários A 80 × B 60: ICs se sobrepõem, `tieGroup` = {A, B}, texto de
  empate; 200 cenários A 80 × B 60: A separado, `tieGroup` = {A}.
- 4 modelos com 2 no topo iguais e `rigor: rigoroso`: a política para por
  futilidade com o grupo de empate {A, B}.
- Competidor com etapas `incomplete`: IC só nas completas, `n` mostrado e
  `excluded.incomplete` no JSON.
- Sem `rigor`, ranking/campos existentes não mudam e os novos só se somam;
  `runs winner` continua saindo com 0 sem `--require-separation`.

## Limites honestos

- Só mede o que foi **julgado por referência** (ou listwise em records antigos
  sem referência); etapa sem veredito é ausência, nunca `nao` imputado.
- O IC é sobre a média do judge-score (escala ordinal 0–1 convertida em 0–100):
  não é IC de proporção nem corrige viés do juiz (para isso existem calibração,
  sombra e PPI).
- A troca conjunta de sinais do max-T supõe o vetor de diferenças simétrico sob
  H0 — exata para 1 rival, aproximada para vários (a mesma premissa de
  `bestOfK.ts`).
- P(melhor) é bootstrap dos cenários observados: com n pequeno ele é otimista
  (não substitui o IC nem o teste). O número de reamostragens e a seed vão no
  JSON.
- Empate estatístico **não** é empate de nota dos duelos (`tie`/`tiedIds` são
  outra régua): um pode existir sem o outro.
