---
name: prompt-builder
description: "Benchmark de LLMs e evolução de system prompts pelo terminal (CLI/MCP), com orçamento controlado (--dry-run, --budget): comparar modelos, treinar e avaliar prompts, decisões tipadas (liquid/d1.3-ultra), modos opcionais Azure e Turing, modo agente, reproduzir ou exportar runs, promover o vencedor e gerar o relatório de ciclos. Diz onde o prompt-builder está no disco e como rodá-lo de qualquer pasta, e sempre pergunta se o usuário quer sugerir outro modelo. É para USAR o prompt-builder, não para desenvolver o código dele."
license: MIT
metadata:
  homepage: https://www.npmjs.com/package/prompt-builder-cli
---
`compare`=modelos · `vary`/`train`=prompts · `decisions`=decisões · `agents run`=agentes.

## 1. Onde está (sempre primeiro)

`bash "${CLAUDE_SKILL_DIR}/where.sh"` (fora do Claude Code: `bash <pasta desta skill>/where.sh`)
resolve a pasta real. Use o CLI indicado no lugar de `prompt-builder`.

## 2. Opções recomendadas

Use `config example` e `models.md`. Mude só tema, prompt e cenários. Confira `models show <id> --json`.
Preserve os modelos recomendados, salvo escolha explícita do usuário.
Em `vary`/`train`, ative cada modo só a pedido. Azure usa `--azure` (docs `azure`).
Turing usa `--turing <arquivo>` (docs `turing`). Combine se pedirem ambos. Padrão OpenRouter.

## 3. Outro modelo: pergunte SEMPRE, antes de gastar

Mostre os recomendados e pergunte se quer sugerir outro modelo (tool de pergunta se houver;
senão pergunte e PARE). Valide com `models show`, papéis distintos e novo `--dry-run`
(`terminal.md` §3).

## 4. Rodar

```bash
prompt-builder config example --mode train -o arena.json
prompt-builder train --config arena.json --budget 10 --dry-run
prompt-builder train --config arena.json --budget 10 --output-format ndjson
prompt-builder sessions report <sessionId> --html relatorio.html
```

Vencedor: `runs winner <id>` · handoff com gate: `sessions winner <id> --apply prompt.md` ·
relatório: brief da **plannotator-visual-explainer** (docs `report`). Rigor/paradas: `--rigor`,
`--looks`, `--repeats` · ruído: `noise` · juiz: `judge bench|spec` · retomar: `sessions resume`
(docs `rigor-profiles`, `judge`, `calibration`, `session-resume`). Guia completo: `terminal.md`;
docs: `prompt-builder docs --list`.

## Regras

1. `--budget` sempre (sem TTY/teto = exit `2`); `--dry-run` antes, mesmas flags.
2. `--json`/ndjson: payload no stdout, log no stderr.
3. Retentativa = mesma `--idempotency-key` (senão `run.locked`).
4. Exit `6` inconclusiva · `7` parcial · `10` portão (holdout regredido ou campeão não declarado no `--apply`).
