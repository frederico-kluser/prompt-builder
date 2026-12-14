# Como funciona

Uma **run** é um mini-benchmark auto-contido, repetido em N **cenários**:

1. **Datagen** — um modelo recebe o tema (e um `scenarioBrief` opcional) e gera
   os cenários em lotes paralelos: uma pergunta, um contexto de produto (que
   vira o system prompt dos participantes) e um teto de tokens.
2. **Gabarito** — o modelo de referência escreve a resposta ideal de cada
   cenário, com temperatura 0 e o mesmo contexto que os participantes recebem.
3. **Participantes** — respondem ao mesmo cenário em paralelo.
4. **Julgamento pointwise** — o juiz classifica **cada resposta isoladamente**
   contra o gabarito: `resolve` / `parcial` / `nao`, com uma frase de motivo.
   O *judge-score* é `(resolve + 0,5 × parcial) / julgados × 100`. Falha do
   juiz **não é veredito**: fica ausente (fora da média) e, se passar de 10%
   num papel ou sobrarem < 5 cenários julgados, a run sai `inconclusive`.
5. **Finais** — terminado o julgamento, os **N melhores por judge-score médio**
   duelam entre si em cada cenário (cada par nas duas ordens; desacordo entre
   as ordens = empate); a classificação é a **taxa de vitória**
   `(vitórias + 0,5 × empates) / duelos disputados`.

As etapas rodam **em paralelo** dentro de cada bloco; com gate sequencial
(`--looks`), comparação com `rigor` em `compare`/`vary` (paradas da E6) ou
corrida de candidatos, as etapas são avaliadas em **blocos** e uma parada pode
encerrar os blocos seguintes (`skipped: 'early-stop'`). A concorrência das
chamadas é controlada por um limitador global adaptativo (cresce no sucesso,
recua pela metade em HTTP 429) — não existe cap por comando.

## "Contestant": o que está competindo

| Modo | O que é um contestant |
|---|---|
| `compare` | um **modelo** (ou uma tripla modelo+temperatura+raciocínio) |
| `vary` | uma **variante do prompt**, todas no mesmo modelo |
| `train` | idem, mas as variantes evoluem a cada iteração |

## O laço do `train`

- **Iteração 0** — gera variantes do prompt base aplicando técnicas de
  engenharia de prompt. O prompt base entra como **controle**.
- **Split de holdout** — depois da iteração 0, uma fatia dos cenários
  (`holdoutRatio`, padrão 0,3) é **reservada** e fica fora do treino. Piso
  absoluto de 10 cenários reservados (seleção ≥ 20): abaixo disso não há
  holdout — é "confirmação fraca" (`holdoutSkipped`) e tudo treina.
- **Promoção com margem E teste** — a melhor variante só vira campeã se superar
  o controle por pelo menos `minGain` pontos de judge-score (padrão
  `max(1; 50/n)`, meia granularidade) E passar no teste da **melhor de K**: max-T
  por permutação sobre todas as variantes da iteração, p ajustado ≤ 0,05 — sem
  isso "a melhor de K" ganharia sozinha por acaso. O gate registra o ganho bruto
  (máximo entre K) e o corrigido do winner's curse lado a lado com o p ajustado.
  Quem passa no gate ainda é **re-avaliado limpo**: candidato e régua respondem
  de novo (vereditos novos) num minibatch de `max(5; ceil(0,3·n))` cenários de
  treino, e só promove com melhora estrita. Com **paciência 2**, o treino só
  **converge** e para depois de 2 iterações SEGUIDAS sem promoção. Cada iteração
  usa 6 candidatos (`--candidates`/`training.candidates.perIteration`, 1..24;
  acima de 6 liga a corrida); as fontes podem ser `techniques` (default),
  `demos` e `failures`, com alocação `rotation` ou `adaptive` (`docs rigor`,
  `docs allocation`). Com `--rigor`/`--looks`, as paradas são pré-registradas
  (`docs rigor-profiles`), e `--repeats` faz cada cenário responder m vezes
  (nota do cenário = média; `docs rigor`).
- **Iterações seguintes** — o campeão vira a nova base, é re-testado *verbatim*
  como controle, e as variantes recebem as **lições** das falhas dele.
- **Gate final** — campeão e base disputam nos cenários de holdout, com
  significância estatística (teste pareado exato por troca de sinais). É o que
  separa "melhorou" de "sobreajustou aos cenários de treino". Com
  `training.holdout` (ou `--holdout-by date`) o split é **pinado** por id e o
  livro-razão conta as consultas (`holdout.looks`/`reused`; `docs holdout`).

Se o holdout for pulado (poucos cenários, orçamento, cancelamento), o resultado
traz `holdoutSkipped: true`, o motivo em `holdoutSkipReason` e um aviso: **o
campeão não está validado contra sobreajuste**.

Uma sessão sem promoção com plano de rigor e ganho-alvo fecha com
`outcome: "no-detectable-gain"` ("sem ganho detectável acima de X pp (poder
80%)") ou `"insufficient-power"` ("sem poder para concluir: …; faltam N
cenários") — exit `0` nos dois (`docs rigor-profiles`).

## Onde ficam os dados

`~/.prompt-builder/` — `runs/`, `sessions/`, `cache/` e `key` (modo 0600), mais
`library/` (dataset estável), `jev-runs/`/`jev-sessions/` (modo de decisões, `docs decisions`),
`agent-runs/` (modo agente), `noise/` (perfis de ruído, `docs rigor`),
`judge-bench/` (banco do juiz, `docs calibration`) e `handoffs.jsonl` (auditoria
do `sessions winner --apply`). Runs grandes (`> 200` etapas) guardam as
respostas em sidecar `runs/<id>.responses.ndjson`; o split pinado e o
livro-razão do holdout ficam em `library/<perfil>/` (`docs holdout`). Mude com
`--data-dir` ou
`$PROMPT_BUILDER_HOME`. Retenção: TTL de 90
dias por default (`runs prune`, `docs results`).

Depois de um `train`, `sessions report <id>` resume os ciclos: quanto o prompt
melhorou e quanto a mudança muda o custo por chamada (`docs report`).
