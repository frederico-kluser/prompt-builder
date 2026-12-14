# Alocação adaptativa de técnicas (`training.candidates.allocation`, `techniqueStats`)

Anexo de configuração de `training.candidates` (P4). Documenta como o treino
gasta as vagas de cada iteração entre técnicas e fontes, o estado que guarda no
record e o arquivo opcional entre sessões. O contrato `arena-config@1` mora em
`docs config`; as fontes de candidatos (`sources`) estão em `docs rigor`.

## O que muda (e o que não muda)

| Campo | Valores | O que faz |
|---|---|---|
| `training.candidates.allocation` | `'rotation'` (default) \| `'adaptive'` | `rotation` = o rodízio de sempre (`techniquesForIteration`): a sequência de técnicas de cada iteração é a de `main`, byte a byte. `adaptive` = Thompson sampling para gastar as vagas nas técnicas/fontes que mais rendem. |
| `training.candidates.techniqueStats` | `{ path }` | Arquivo JSON `technique-stats@1` com o estado opcional entre sessões, por chave **modelo + perfil de biblioteca**. Sem o campo, o estado é só da sessão (record). |

- Só existem no modo `training` (compare/vary não elegem candidatos por iteração).
- A alocação **não decide promoção**: o gate (`pickWinner` + re-avaliação limpa),
  o holdout e a significância seguem exatamente os mesmos. Ela só orienta o
  sorteio da **próxima** iteração.
- Quem escolhe não é LLM: é um PRNG semeado (mesma seed ⇒ mesma sequência). A
  semente é a da sessão (`seedFromId('techniques:<sessionId>')`), a mesma do
  rodízio; `rotation` continua idêntico ao de `main`.
- Sem o bloco `candidates` (ou com `allocation: 'rotation'`), o record não ganha
  campos novos: o caminho é o de `main`, byte a byte. O record só registra
  `techniqueAllocation` quando `allocation` ou `techniqueStats` foi configurado.
- A SPA não repassa `candidates` (json-only, com aviso no import); o CLI e o
  motor Node aplicam.

```json snippet
"training": {
  "candidates": {
    "allocation": "adaptive",
    "techniqueStats": { "path": "tecnicas-stats.json" }
  }
}
```

## Como o `adaptive` sorteia

Cada **braço** é uma técnica da biblioteca (o `techniqueId` do candidato) ou uma
fonte (`source:<id>`, ex.: `source:demos`) quando o candidato não tem técnica.
A cada iteração:

1. Para cada braço, sorteia `Beta(1 + sucessos, 1 + fracassos)` (Thompson
   sampling: o prior `Beta(1,1)` é uniforme; cada observação puxa a média para
   o lado observado).
2. **Exploração mínima:** as `vagasExploração` técnicas mais antigas entram
   primeiro — com 6 vagas são 5 de exploração e 1 de Thompson; com 12, 10 e 2.
   A fila ordena: nunca testada/selecionada → mais tempo sem sorteio → maior
   Thompson → ordem original. Com muitas técnicas a reserva encolhe para a
   cobertura não ficar pior que o rodízio (16–18 técnicas com 6 vagas ⇒ 6 de
   exploração; 24 ⇒ 6 e 4 iterações; 19 ⇒ 5 + 1 e 4 iterações). Isso garante
   que toda técnica habilitada seja sorteada ao menos uma vez em cada
   `W = max(3, ceil(nTécnicas / vagasExploração))` iterações: até 18 técnicas
   com 6 vagas em **3 iterações**; 19–24 em **4 iterações** — nunca pior que o
   rodízio (`ceil(n/vagas)`).
3. Preenche as vagas restantes (`vagas − vagasExploração`, ex.: 1 de 6) com os
   maiores sorteios Thompson — é a explotação que re-testa cedo quem rendeu.
4. Com mais de uma fonte (`sources`), as vagas são divididas por Thompson entre
   os braços `source:<id>` (1 vaga mínima por fonte; as extras vão para o maior
   sorteio). Com uma fonte só, valem todas as vagas (`variantsCapFor`).

Quando todas as técnicas habilitadas cabem nas vagas, não há decisão a tomar: a
lista é a mesma do rodízio.

### O que é sucesso (recompensa densa)

Promoção é rara; a alocação usa a **avaliação de seleção** (a run da iteração,
já sem holdout e sem cenários usados como demo) para ter sinal em toda
iteração. Para cada candidato com par efetivo contra a régua:

- **ganho pontual** = Δ pareado médio do candidato − régua, em p.p.;
- **limiar de sucesso** = `100 · σd / √n_pares` p.p. — o erro-padrão do ganho
  médio sob o **ruído medido (F3)**;
- **sucesso** = ganho estritamente **acima** do limiar; caso contrário (inclusive
  regressão) é **fracasso**. Sem par efetivo (n = 0) não há evidência: nem
  sucesso nem fracasso.

O `σd` segue a ordem da F3: perfil `noise` medido para a chave do config →
histórico de sessões gravadas → tabela `σd = 0,5` (`source: 'fallback'`). O
ruído usado vai para o record junto com o limiar de cada candidato. A alocação
não usa LLM e não altera o gate; o dado da seleção só alimenta o Beta da
próxima iteração.

## Estado no record (`techniqueAllocation`)

Presente em `sessions show --json` / record da sessão quando o campo novo foi
configurado:

```json snippet
"techniqueAllocation": {
  "allocation": "adaptive",
  "noise": { "sigmaD": 0.5, "source": "fallback" },
  "byTechnique": {
    "cot": { "successes": 4, "failures": 1, "selections": 3, "lastIteration": 2 },
    "format": { "successes": 0, "failures": 3, "selections": 3, "lastIteration": 2 }
  },
  "perIteration": [
    { "iteration": 0, "techniques": ["cot", "format"], "outcomes": [{ "arm": "cot", "gainPp": 12.5, "pairs": 35, "thresholdPp": 8.45, "success": true }] }
  ],
  "stats": { "path": "tecnicas-stats.json", "key": "meu/modelo::suporte", "loaded": true, "saved": true }
}
```

- `byTechnique` guarda **sucessos e fracassos por técnica** (e por fonte em
  `source:<id>`); `selections`/`lastIteration` são da sessão atual.
- `perIteration` guarda as técnicas sorteadas (ordem das variantes), as vagas
  por fonte (quando há mais de uma) e os resultados de cada candidato.
- `noise` diz qual σd (F3) definiu o limiar; `stats` diz o que aconteceu com o
  arquivo (`loaded`/`saved`/`ignored`/aviso/erro).

## Arquivo entre sessões (`technique-stats@1`)

`--technique-stats <arquivo>` (ou `training.candidates.techniqueStats.path` no
config; o caminho do arquivo é relativo ao próprio config, o da flag ao cwd)
carrega e grava as contagens por chave **modelo + perfil de biblioteca**
(`contestantModelId` + `libraryProfile`; sem biblioteca o perfil é vazio).

```json snippet
{
  "format": "technique-stats@1",
  "entries": {
    "meu/modelo::suporte": {
      "modelId": "meu/modelo",
      "profile": "suporte",
      "byTechnique": {
        "cot": { "successes": 4, "failures": 1 },
        "format": { "successes": 0, "failures": 3 }
      },
      "updatedAt": "2026-12-14T12:00:00.000Z",
      "sessions": 3
    }
  }
}
```

- **Chave:** `modelo::perfil`. A sessão usa só o registro da SUA chave; os
  demais ficam no arquivo (o upsert preserva os outros registros).
- **Outro modelo/perfil** no arquivo ⇒ ignorado, com aviso no log (stderr);
  a sessão começa do prior `Beta(1,1)` e grava o seu próprio registro no fim.
  Arquivo inválido ⇒ ignorado com aviso; arquivo ausente ⇒ primeira sessão
  (o arquivo é criado no fim). Falha de leitura/escrita nunca derruba a sessão.
- **Só contagens:** o arquivo guarda `successes`/`failures`; `selections` e a
  janela de exploração recomeçam em cada sessão. As contagens carregadas entram
  no Beta (prior acumulado).
- A SPA não tem filesystem: `techniqueStats` é ignorado na aba (o estado fica só
  na sessão) e o ruído medido não é lido — usa a tabela `σd = 0,5`.
- Com `allocation: 'rotation'` o arquivo também é lido/gravado (coleta dados
  para uma sessão `adaptive` futura), sem mudar a sequência do rodízio.

```bash
prompt-builder train --config arena.json --technique-stats ./tecnicas-stats.json --budget 10
prompt-builder train --config arena.json --dry-run --budget 10
```

## Determinismo e testes

- Mesma seed + mesmas contagens ⇒ mesma sequência de sorteios.
- `allocation: 'rotation'` ⇒ técnicas de cada iteração idênticas às de `main`
  (teste dourado em `test/training-allocation.test.ts` e comparação de sessão).
- `adaptive` no banco da V1 com 1 técnica útil entre 19 (`n = 50`, efeito
  +30 p.p. em `cot`, 4 iterações, paciência 2, 12 sessões por braço, seed
  20261214): descoberta 3/12 contra 1/12 do rodízio, mediana de iterações até
  a descoberta 1 contra 1; sob H0 (efeito 0) a promoção falsa foi 0/12 nos
  dois braços (limite 5% + margem de Monte Carlo). O gate é o mesmo — a
  alocação só escolhe quem entra na disputa (`test/optimizer-bench-p4.test.ts`).
- O módulo puro é `src/engine/training/allocation.ts` (fonte única Node/SPA);
  a política de escolha fica em `src/engine/trainingPolicy.ts`.
