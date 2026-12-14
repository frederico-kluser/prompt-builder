---
"prompt-builder-cli": minor
---

**Roadmap "método definitivo" (39 tasks): rigor por ganho-alvo, juiz versionado,
medição do juiz, cenários ancorados em escala e resultado honesto.** Sem campo
novo, todas as runs/sessões seguem o comportamento de antes (ou o record é
idêntico ao de `main`, byte a byte). O padrão de cada eixo é o de hoje; o que
muda é o que você pode ligar:

- **Rigor e tamanho da run:** perfis `rapido`/`padrao`/`rigoroso`/`exaustivo`
  (`rigor`, `--rigor`, `sampling.targetDeltaPp`), planejador com P(validar) por
  simulação (1.000 ensaios), custo mín–máx e `shortfall`; teto por origem
  (sintético 50; ancorado até 5.000 com `sampling.maxScenarios`; SPA até 200),
  `scenarios.sample` estratificado e `--max-scenarios`; ruído medido com
  `noise` (σd + taxa de troca; ordem piloto → `measured` → `history` → tabela).
- **Gate sequencial, corrida e candidatos:** `sampling.looks`/`spending`
  (`--looks`, `--spending`; FWER 5%), `training.candidates.perIteration`
  (`--candidates`; acima de 6 liga a corrida), fontes `techniques`/`demos`/
  `failures` e alocação `rotation`/`adaptive` (`--technique-stats`);
  `sampling.repeats` (`--repeats`; nota = média das reps, n pares = cenários).
- **Resultado e incerteza:** IC95 por competidor, `tieGroup`/`separated`,
  `P(melhor)` e `runs winner --require-separation` (exit 6 no empate
  estatístico); sessão sem promoção fecha com "sem ganho detectável acima de
  X pp" ou "sem poder para concluir" (`outcome`); `sessions resume` retoma
  treino interrompido sem repagar (MCP `resume_session`).
- **Holdout e dados:** `training.holdout` (pinado por id ou `by: date`,
  `maxLooks`, `strict`), livro-razão append-only; `library add` de CSV/JSONL
  com `--map` e relatório de qualidade; `library gold sample|show|mark` e
  `sampling.estimator: "ppi"` (PPI++); `library review --suspects` e auditoria
  de rótulos suspeitos no `runs show`/relatório; runs grandes gravam respostas
  em sidecar (acima de 200 etapas; IndexedDB v5).
- **Juiz:** definição versionada `judge-spec@1` (`judging.decision.spec`; formas
  `choice-keymap`, `binary-pair`, `score-levels`; `judge spec show|validate|
  export|derive`), júri de 2–5 modelos de decisão (`panel`, `aggregation`),
  bandas calibradas com garantia (`policy`; `judge bench fit`), sombra
  (`shadow`/`shadowRate`), banco rotulado (`judge bench build|run|show`), e
  allowlist ZDR passando a cobrir chat **e** modelos de decisão (J9).
- **Modo de decisões:** operadores novos (`project_state`, `untrusted_guard`,
  `option_order`, `rename_key`, `translate_spec`, `fit_policy`), gate
  sequencial (`train.looks`), recusa declarada contada à parte (`nRefused`,
  inválida e pior caso nas métricas).
- **Relatórios e harnesses:** `sessions report`/HTML com plano de rigor,
  resultado, holdout, custo previsto × cobrado, ruído, juiz/sombra, rótulos
  suspeitos, PPI++ e busca; scripts `gate:lab`, `optimizer:bench`,
  `naive:baseline` (V5, orçamento igual contra seleção ingênua) e `real:case`
  (V2, portão G3/G6).

**Correções e docs:** `judge spec derive` agora aparece no `--help` do `judge`;
o default de `vision som` troca `nace-ai/drex-max` (sai do catálogo em
2026-12-19) por `baseten/bison-1`; novos tópicos embarcados (`rigor`,
`rigor-profiles`, `judge`, `judge-audit`, `judge-policy`, `holdout`,
`allocation`, `uncertainty`, `ppi`, `naive-baseline`, `session-resume`) e
README/GUIA/skill/docs de config atualizados (os anexos de config vivem em
`CONFIG_DOC_ANNEXES`; `config.md` segue no teto de 20.480 bytes).

Bump **minor**: recursos novos, nenhum default alterado e nenhuma chave
publicada quebrada; `PENDING_FEATURES` (F2) fica vazio — todos os campos
reservados foram liberados.
