---
"prompt-builder-cli": minor
---

Adiciona o perfil `--azure` a `train` e `vary` para gerar e reescrever prompts com Claude Sonnet 5.6 em esforço alto. O Microsoft Decision 1.1 avalia cada resposta completa. O modo independente `--turing <arquivo>` aplica um contrato de critérios com o OpenRouter ou com `--azure`, em uma chamada por resposta. A forma `--azure --azure-turing <arquivo>` continua válida.
