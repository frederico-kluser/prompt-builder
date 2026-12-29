# Catálogo de Skills — prompt-builder

> **Consolidado em 2026-09-27:** as *knowledge skills* (`knowledge-*`), o `project-router` e as
> meta-skills foram destiladas para a **memória CoALA local** do projeto
> ([`prompt-builder-coala-agent-skill`](prompt-builder-coala-agent-skill/SKILL.md)) e
> apagadas. O conhecimento do projeto lê-se com
> `python3 .agents/prompt-builder-coala-agent-skill/scripts/coala.py recall "<tarefa>" --phase analyze --budget 1500`
> (chaves `skill:<antiga-skill>:<tema>`, `R-xx:DEC-n`, `docs:Q-xx`, …). Fonte única em
> `.agents/skills/`; `.claude/skills` é um symlink.

## Memória (fonte de conhecimento)
- **[prompt-builder-coala-agent-skill](prompt-builder-coala-agent-skill/SKILL.md)** —
  memória CoALA v4 com SQLite, busca BM25F, catálogo de código e revisão de evidências.
  Use `recall` no início de cada tarefa, `search` e `symbols` para refinar e `get <id> --provenance` para conferir a fonte.

## Tarefa (memória procedural) — terminam com registo de aprendizado na memória CoALA local
- **[task-add-endpoint](task-add-endpoint/SKILL.md)** — adicionar um endpoint na API `/v1/benchmark`.
- **[task-edit-newrun-form](task-edit-newrun-form/SKILL.md)** — alterar o formulário de Nova Run
  (guiado de 5 passos + configuração completa, atrás do seletor LLM | Decisões).
- **[task-run-and-verify](task-run-and-verify/SKILL.md)** — rodar o app e verificar uma mudança ponta a ponta.

## O papel das antigas meta-skills
Não há mais meta-skills em pasta própria — o que elas faziam vive na memória CoALA
([SKILL.md](prompt-builder-coala-agent-skill/SKILL.md)):
- Use `coala.py propose` com chave, fonte e evidência para propor conhecimento durável.
  Procedimentos precisam de um teste em `--check`.
- Confira `coala.py review --json` e verifique a evidência antes de
  `coala.py promote <id> --result "…"`. Uma proposta pendente mantém a versão anterior ativa.
- Confira a integridade do índice com `coala.py doctor`.

## Skill do produto (não é daqui)
A skill **`prompt-builder`** — para quem USA o benchmark (CLI/MCP, relatório de ciclos, decisões tipadas) — mora
em [`skills/prompt-builder/`](../../skills/prompt-builder/SKILL.md), vai no pacote npm e é instalada
em todos os agentes da máquina pelo `npm run agent-setup`.
