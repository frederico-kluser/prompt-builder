# Comparativo real exploratório — método × seleção ingênua (AG News)

**Status:** exploratório, **não** é o caso real homologado da V2 (G3/G6 não assinados; dataset
público, sem dado do dono nem rótulo humano). Rodado em 2026-12-14/15 com autorização explícita
de gasto do dono ("faça o comparativo agora pode gastar creditos"). Gasto real medido:
**US$ 0,3207** (piloto + 3 pares + reavaliações), teto diário US$ 20,00.

## Pergunta

Com o **mesmo número de chamadas**, o método (`train`: iterações + gate max-T + reavaliação +
paciência) vale mais que a seleção ingênua (gerar N variantes, medir todas na mesma amostra de
seleção e ficar com a de maior nota)? É a V5 do ROADMAP, aplicada a um conjunto real público e a
um modelo real.

## Conjunto, modelos e desenho

- **Conjunto:** AG News público (4 classes: World, Sports, Business, Sci-Tech), 400 notícias
  reais (100 por classe), do CSV público `ag_news_csv/train.csv` (mhjabreel/CharCnn_Keras no
  GitHub; classes 1–4 = World/Sports/Business/Sci-Tech). **Seleção = 280** (70/classe), **holdout = 120** (30/classe), reservado
  antes dos dois métodos e nunca usado para escolher prompt. Nenhum texto do conjunto entra neste
  recap nem no git; o arquivo vive fora do repositório (`/tmp/pb-comparativo`). O scanner de PII
  do produto sinalizou nomes em manchetes (dado público); nenhum texto foi persistido no repo.
- **Tarefa:** classificar a notícia em uma das 4 categorias. `expected` + `labelSet` por item;
  `reference` = rótulo; o veredito é **ground-truth determinístico** (zero chamada de juiz LLM;
  zero chamada de gabarito, pois `reference` já vem preenchida).
- **Modelos:** competidor `deepseek/deepseek-v4.1-flash-1017`; reescritor
  `deepseek/deepseek-v4.1-flash-1214` (low); referência `mistralai/mistral-small-24b-instruct-2501`;
  juiz `mistralai/mistral-nemo` (não chamado); datagen `z-ai/glm-5.3-flash` (não chamado).
  `judging.engine: 'llm'`; `effort.competitor: off`.
- **Prompt base:** `Você é um classificador de notícias. Leia a notícia e responda com a categoria correta.`
  O input de cada item traz "Classifique a notícia em uma das categorias: World, Sports, Business,
  Sci-Tech. Responda somente com o rótulo, na primeira linha, sem explicação."
- **3 pares independentes** (mesmo conjunto, mesma partição):
  - `train`: 3 iterações no máximo, 3 candidatos/iteração, pool de 19 técnicas, sem `rigor`
    (default = comportamento de antes), `holdoutRatio: 0` (o holdout é o externo reservado),
    paciência 2; orçamento US$ 8. Cada sessão parou por paciência após 2 iterações.
  - `ingênuo`: N = 7 variantes (mesmas 7 primeiras técnicas do pool) geradas pelo reescritor real;
    mede base + N nos 280 itens de seleção; escolhe a maior nota (empate fica com a base);
    **N escolhido para igualar chamadas do train**: 8 contestants × 280 = 2240 competidor + 7
    reescritor = **2247** chamadas. Train: **2245–2246** chamadas. Diferença ≤ **0,09%**.
- **Medição no holdout:** após a escolha, prompt base, prompt do ingênuo e campeão do `train`
  foram avaliados nos 120 itens do holdout; cada prompt foi avaliado **3 vezes** (360 respostas
  por prompt) para reduzir ruído. Um único item vale 0,83 pp; a rota de provedor do competidor é
  variável (o modelo foi servido por Relace, DeepInfra, Together, Morph, etc.; `auditable` só
  trava provedor de juiz/duelo/gabarito).

## Resultados

### Por par (seleção 280 → holdout 120)

| par | train chamadas | train custo | train promoveu? | ingênuo chamadas | ingênuo custo | escolha do ingênuo | seleção base → escolhido | holdout (3×) base/train | holdout (3×) ingênuo | Δ holdout |
|---|---|---:|---|---:|---:|---|---:|---:|---:|---:|
| 1 | 2245 | $0,04886 | não (0/2) | 2247 | $0,04532 | `v4` (specificity) | 85,00% → 87,14% (+2,14 pp) | 86,39% | **85,00%** | **−1,39 pp** |
| 2 | 2246 | $0,05293 | não (0/2) | 2247 | $0,04482 | `original` (base) | 86,07% → 86,07% (0) | 86,39% | 85,83% | −0,56 pp (mesmo prompt; ruído) |
| 3 | 2246 | $0,04695 | não (0/2) | 2247 | $0,03942 | `v5` (concise) | 86,07% → 87,50% (+1,43 pp) | 86,39% | 86,67% | +0,28 pp |

**Holdout agregado (3 avaliações = 360 respostas por prompt):**

| prompt | acerto | acertos/360 | rodadas (3×120) |
|---|---:|---:|---|
| Base | **86,39%** | 311 | 86,67 / 86,67 / 85,83 |
| Train (campeão = base nos 3 pares) | **86,39%** | 311 | idem |
| Ingênuo par 1 (`specificity`) | 85,00% | 306 | 85,00 / 84,17 / 85,83 |
| Ingênuo par 2 (base) | 85,83% | 309 | 85,83 / 86,67 / 85,00 |
| Ingênuo par 3 (`concise`) | 86,67% | 312 | 86,67 / 85,83 / 87,50 |

### Gate do `train` (6 decisões em 3 sessões)

| par | iteração | ganho bruto | ganho corrigido | p ajustado (max-T) | decisão |
|---|---:|---:|---:|---:|---|
| 1 | 0 | +0,71 pp | −0,33 pp | 0,744 | held |
| 1 | 1 | +1,79 pp | +1,08 pp | 0,167 | held |
| 2 | 0 | +1,43 pp | +0,49 pp | 0,420 | held |
| 2 | 1 | +2,55 pp | +1,76 pp | 0,109 | held |
| 3 | 0 | +0,71 pp | −0,03 pp | 0,623 | held |
| 3 | 1 | +1,07 pp | +0,29 pp | 0,437 | held |

**Nenhuma promoção em 6 decisões**; o campeão ficou no prompt base nos três pares (sem
`holdout` interno; o holdout externo é o mesmo para todos). O maior ganho bruto (+2,55 pp)
corrigido foi +1,76 pp com p ajustado 0,109 — o gate segurou.

### Seleção × holdout (ingênuo)

- Ganho médio na **seleção**: **+1,19 pp** (2,14 / 0 / 1,43).
- Mudança média no **holdout**: **−0,56 pp** (−1,39 / −0,56 / +0,28).
- Troca de prompt: **2/3**; regressão contra a base no holdout: **1/3** (par 1; −1,39 pp);
  neutro no par 3 (+0,28 pp); no par 2 o ingênuo manteve a base.

### Significância (descritiva; 3 execuções repetidas, itens não independentes)

- Par 1 base × ingênuo: 7 itens base-certo/ingênuo-errado × 2 no inverso; McNemar aproximado
  p ≈ 0,18.
- Par 2 (mesmo prompt): 4 × 2; p ≈ 0,69.
- Par 3: 5 × 6; p ≈ 1,0.
- **Nenhuma diferença estatisticamente robusta** nesta amostra (n = 120 itens; 3 sessões).

## Leitura honesta

1. **A direção é a da tese da V5:** os ganhos que o ingênuo viu na seleção **não se transferiram**
   ao holdout (média +1,19 pp → −0,56 pp); no único par em que mudou para um prompt mais
   restritivo (`specificity`), regrediu 1,39 pp. O `train` não promoveu nenhum candidato e não
   degradou o prompt base.
2. **Mas não há superioridade estatística demonstrada nesta tarefa:** a base já acerta ~86,4%
   (teto alto), o holdout tem 120 itens e o roteamento de provedor do competidor gera ruído:
   o **mesmo prompt base** variou de 85,83% a 86,67% entre rodadas (e, em execuções isoladas,
   duas cópias do mesmo prompt diferiram até 2,5 pp no par 3). O par 2 (ingênuo = base) teve
   −0,56 pp só de ruído. O efeito observado é pequeno diante desse ruído.
3. **O sintético da V5 é outro regime:** lá o ingênuo troca 90% e regride 56,7% sob H0; aqui,
   com um modelo real já forte e variantes de prompt próximas, a troca ocorreu em 2/3 e a
   regressão em 1/3. O banco plantado mede o laço sob efeito declarado; este comparativo mede
   um caso real de classificação fácil — os dois não são intercambiáveis.
4. **Não é o caso real da V2:** não há G3/G6 assinados, conjunto do dono, rótulos humanos,
   poder de 80% ou holdout pinado homologado. O modo `real` do `naive-baseline.ts` continua
   parando no portão; este experimento rodou por fora, em `/tmp`, com dataset público.

## Para reproduzir / auditar

Artefatos em `/tmp/pb-comparativo/` (fora do git; contêm texto de notícias):
`scenarios-all.json`, `selection.json`, `holdout.json`, `train-config.json`, `pilot-out.json`,
`pair{1,2,3}-train-out.json`, `pair{1,2,3}-result.json`, `reval-result.json`, e os records em
`data/runs/` e `data/sessions/`. Scripts: `build-split.mts`, `run-naive.mts`, `reval.mts`.
O arquivo `pair1` usa `naive-result.json`; os demais, `pairN-result.json`.

Sequência: `build.mts` (baixa/parseia AG News e gera cenários) → `build-split.mts` (280/120) →
`train --config train-config.json --budget 8 --json --data-dir /tmp/pb-comparativo/data` (3×) →
`run-naive.mts` (N escolhido para igualar chamadas) → `reval.mts` (3 rodadas de holdout).

Gasto: piloto $0,008085 + pares $0,099328 + $0,102377 + $0,090903 + reavaliação $0,020046 =
**$0,320739**. O teto diário local é por data-dir; o experimento usou um data-dir temporário, então
o ledger de `~/.prompt-builder` não registra este gasto — o custo acima é o medido nos records.
