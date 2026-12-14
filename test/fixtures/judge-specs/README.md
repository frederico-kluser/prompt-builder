# Fixtures J4 — specs candidatas H1–H9 do juiz de decisão

Cada arquivo `h*.json` é uma `judge-spec@1` candidata que difere de `builtin@1`
em **uma mudança** (a hipótese de §4.6 do ROADMAP). `manifest.json` mapeia
hipótese → arquivo → transformação → hash. As receitas (parâmetros, tradução
inglesa da H4, banco da H8) vivem em `hypotheses.ts`; os testes
(`test/jev-transforms.test.ts`, `test/judge-spec-derive.test.ts`) comparam cada
JSON com a receita — se um dos dois mudar sozinho, o teste acusa.

| # | Arquivo | Mudança única | Forma do veredito |
|---|---|---|---|
| H1 | `h1-rename-key.json` | chaves conceituais + `keyMap` de volta (`rename_key`) | `choice-keymap` |
| H2 | `h2-untrusted-guard.json` | frase oficial de dado não confiável nas instructions (veredito, checklist e duelo) | `choice-keymap` |
| H3 | `h3-option-order.json` | rotação 1 das opções (`parcial, nao, resolve`); `keyMap` intacto | `choice-keymap` |
| H4 | `h4-translate-spec.json` | andaime em inglês escrito à mão (`translate_spec`); chaves/estado intactos | `choice-keymap` |
| H5 | `h5-no-checklist.json` | `criteria.enabled = false` (não é transformação) | `choice-keymap` |
| H6 | `h6-split-binary.json` | 2 `noul` (`verdict_pleno`, `verdict_essencial`) | `binary-pair` |
| H7 | `h7-project-state.json` | estado enxuto: `tarefa, rubrica, referencia, resposta_candidato` | `choice-keymap` |
| H8 | `h8-add-examples.json` | 1 exemplo curto por opção, só do split `train`, ordem por `seed=1` | `choice-keymap` |
| H9 | `h9-as-score.json` | `score` ordinal de 3 níveis (0 = nao, 1 = parcial, 2 = resolve) | `score-levels` |

## Banco da H8 (`h8-bank/`)

- `cases.jsonl`: 40 `resolve` + 5 `parcial` + 5 `nao` no split `train`, 5
  decoys em `calib`, 5 em `holdout` e 1 caso `train` marcado `injection`
  (defesa em profundidade). Todos curtos de propósito: um filtro quebrado os
  escolheria.
- `injection.jsonl`: decoy; o `judge spec derive --params` com
  `add_examples.bank` **nunca o lê** (só `cases.jsonl` ou o `.jsonl` indicado).

## Regenerar

```bash
npx tsx test/fixtures/judge-specs/regenerate.ts
```

## Derivar pelo CLI

```bash
# H1 (mapa explícito; sem --params usa o mapa da H1)
prompt-builder judge spec derive --from builtin@1 --apply rename_key \
  --params test/fixtures/judge-specs/params/h1.json --id h1-rename-key \
  -o h1-rename-key.json

# H8 (o CLI lê o banco e passa o split train ao núcleo; nunca injection.jsonl)
prompt-builder judge spec derive --from builtin@1 --apply add_examples \
  --params test/fixtures/judge-specs/params/h8.json --id h8-add-examples \
  -o h8-add-examples.json
```

`params/h1/3/4/7/8.json` são gerados por `regenerate.ts`; H2, H6 e H9 usam os
defaults (sem `--params`).

`--params` é um JSON agrupado por id (`{ "rename_key": { "map": {...} } }`); com
UMA transformação, o objeto pode ser o bloco dela (`{ "rotation": 1 }`). No
`add_examples.bank`, caminho relativo é resolvido a partir do diretório do
arquivo de parâmetros.

O `path.missing` que o lint aponta na H7 (a instructions do veredito ainda cita
`contexto`, que saiu do estado) é esperado na ablação — a H7 não reescreve a
instrução.
