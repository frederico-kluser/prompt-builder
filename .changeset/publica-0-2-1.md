---
"prompt-builder-cli": patch
---

Publicação 0.2.1: corrige o pipeline de release para publicar de fato o conteúdo da 0.2.0 (que ficou só na tag, sem chegar ao npm). O job `publish` passa a rodar em Node 24 — a suíte usa o `navigator.locks` nativo e o `prepublishOnly` falhava em Node 22; o teste de `release-gates` aceita o estado pós-release (tag e `main` sem changesets, com o `CHANGELOG` como régua); e o PR "Version Packages" volta a abrir normalmente. Sem mudança de comportamento do produto: a 0.2.1 contém tudo o que estava na 0.2.0.
