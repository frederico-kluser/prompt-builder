---
"prompt-builder-cli": minor
---

O **juiz** dos modos de benchmark e o **modo de decisões** passam a usar o
modelo de decisão **`liquid/d1.3-ultra`** (LiquidAI: `text+image->decisions`,
contexto 65.536, US$ 0,042/M tokens de entrada, saída grátis). O JEV
(TypeSafe, `typesafe/jev-1.13`) sai do produto.

- **Juiz de decisão (default):** `judgeEngine: "decision"` (ausente = decision)
  julga cada resposta com o `liquid/d1.3-ultra` — veredito tipado + um `noul`
  por critério da rubrica, bandas auto/hitl e cascata para os juízes LLM. Troca
  de modelo: `--judge-decision-model <id>` / `judging.decision.model` /
  `decisionJudge.decisionModelId`. `--judge-engine llm` continua sendo o painel
  puro. O contrato pinado do juiz agora inclui o modelo de decisão e as bandas
  (trocar o modelo muda o hash e a deriva aparece).
- **Modo de decisões:** o comando passa a ser `prompt-builder decisions …`
  (mesmos subcomandos e flags); `models.decision` default `liquid/d1.3-ultra`;
  o exemplo de compare (sem variante) usa `liquid/d1.3-ultra` × `liquid/d1.2`. Os
  identificadores de máquina continuam: formatos `jev-*@1`, eventos NDJSON
  `jev.*`, códigos `jev.*` e as pastas `jev-runs/`/`jev-sessions/`. Os rótulos
  do envelope (`command`) passam a `decisions.*`.
- **`config example`** traz o juiz explícito:
  `"judging": { "engine": "decision", "decision": { "model": "liquid/d1.3-ultra" } }`.
- **`models show <id>`** também acha modelos de decisão (`kind: "decision"`),
  para validar o juiz pelo mesmo comando; adaptador de mídia do Liquid
  (PNG/JPEG/WebP, até 8 imagens no topo do `state`).
- **O que saiu falha alto, com a troca:** o comando `jev` e `docs jev`
  (exit 2, `usage.removed_command`), `--judge-engine jev`
  (`usage.removed_flag_value`), `--jev-judge-model` (`usage.removed_flag`),
  `judgeEngine: "jev"` (recusa do schema, exit 3) e as chaves
  `jevJudge`/`judging.jev` (`config.removed_key`, exit 3; na SPA, o import
  avisa com a troca). Runs e sessões antigas continuam legíveis: os campos do
  juiz migram na leitura.

Bump **minor**: o JEV entrou depois da v0.1.1 e nunca saiu numa versão
publicada, então nenhuma API publicada quebra. Quem roda a partir do `main`
(ex.: laboratórios que chamam `prompt-builder jev …`) precisa trocar para
`decisions` e renomear `judging.jev`/`jevJudge`.
