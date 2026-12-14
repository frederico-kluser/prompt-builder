# Holdout pinado, livro-razão e split por data (`training.holdout`, D4)

Até a D4 o holdout era sorteado por posição a cada sessão (`splitHoldout`):
com a mesma biblioteca, os mesmos itens eram consultados sessão após sessão,
sem registro — tentar até passar transformava α = 5% em k × 5%. O bloco
`training.holdout` (só no modo **training**) torna o conjunto estável e contado.
Sem o bloco, o split é o de hoje, byte a byte, nos quatro lugares que precisam
concordar (treinador, pré-voo de curadoria, estimativa e leitura do split).

| Chave | Valores | Efeito |
|---|---|---|
| `pinned` | booleano (default `false`) | Fixa o papel (seleção/holdout) de cada cenário em `library/<profile>/holdout-split.json`. Exige cenários com `id` (biblioteca ou lista exata com `id`); recusa no pré-voo (exit 3) citando os ids. |
| `by` | `'hash'` (default) \| `'date'` | `'hash'` = split intercalado por posição (o de hoje) / pinado por hash do id. `'date'` = holdout são os itens com `observedAt` mais recente (bloco mais recente); item sem data recusa com os ids. |
| `maxLooks` | inteiro 1..100 (default `5`) | Quantas consultas ao holdout antes de marcar `holdout.reused: true` (consulta acima do teto = holdout reusado; o relatório da V3 troca "validado" por "validado em holdout reusado"). |
| `strict` | booleano (default `false`) | Na decisão de "validado", o p exigido vira `0,05 / maxLooks` (0,01 com o default 5). O teste estatístico do holdout NÃO muda (α = 0,05 unilateral). |

```json snippet
"training": {
  "holdout": { "pinned": true, "by": "hash", "maxLooks": 5, "strict": false }
}
```

`pinned: true`: a primeira sessão sorteia estratificando por rótulo (`expected`)
e por fatia (`dimensionTags`, senão `tier`) — cada estrato fica a ±1 item da
proporção pedida, alocação de Hamilton; as seguintes leem o arquivo. Item novo
entra mantendo a proporção; item antigo NUNCA muda de papel. Quase-duplicatas
(`src/dedup.ts`: par exato ou pergunta com ROUGE-L ≥ 0,85) que atravessariam a
fronteira vão para o MESMO lado (cluster com holdout fica todo no holdout,
contra vazamento), com aviso no stderr/`run.warning`/log do treino. `by:
'date'` sem `pinned` recalcula o bloco mais recente a cada sessão; com
`pinned` o resultado também fica gravado. A SPA não tem filesystem: o papel vem
do split de hoje e o record grava `pinned: false`.

O livro-razão fica em `library/<profile>/holdout-ledger.jsonl` (**append-only**;
duas sessões simultâneas não perdem linha): uma linha por sessão que consultou
o holdout (`{ at, sessionId, championHash, n, p, result, looks, pRequired,
reused, pinned, by }`) e um marcador `rotate` a cada rotação. A k-ésima consulta
(desde a última rotação) é contada antes de gravar; com `strict`, o p exigido é
`0,05 / maxLooks`. O record guarda em `holdout`: `looks`, `reused`, `pRequired`,
`maxLooks`, `strict`, `pinned` e `by`; `sessions show --json` traz
`holdout`/`holdoutUsage` com o nº de consultas e o p exigido.

`library holdout rotate --profile <id>` sorteia um holdout NOVO entre itens
livres (nunca usados em seleção), devolve o antigo à seleção e zera a contagem
(marcador `rotate` no ledger); sem itens livres suficientes, exit 3 com a
contagem do que falta. `library holdout show --profile <id>` inspeciona o split
atual (época, holdout, seleção, livres e consultas desde a última rotação).
`libraryProfile` no `RunConfig` (preenchido por `scenarios.from: "library"`)
registra o perfil de origem para o treinador e o `runs reproduce`.

`--holdout-by hash|date` (visível no `train --help`) sobrescreve
`training.holdout.by`; com `--config`, a flag é injetada no arquivo antes do
parse (como `--max-scenarios`). `pinned` não tem flag (só pelo config).
`training.holdout` fora do treino é recusado na conversão (`holdout.only_training`).
