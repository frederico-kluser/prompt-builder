# Caso real — template e checklist (V2 do ROADMAP)

Este arquivo é o **template/checklist** do primeiro caso real (ROADMAP §7 V2). O
caso de verdade é escrito pelo harness em `recaps/caso-real-<data>.md` — só com
configuração e números agregados: **nenhum texto de cenário, nenhuma resposta,
nenhum nome de pessoa e nenhum caminho de dado**. O relatório HTML/MD completo
(que contém dado bruto) fica no data-dir, **fora do git**.

Enquanto o portão **G3** não estiver aprovado pelo dono, o harness fica em
`plan` (sem rede e sem crédito): `run` recusa com **exit 10** e lista o que o
dono precisa decidir. Nenhum agente aprova itens em lote, escolhe o conjunto ou
gasta crédito por conta própria.

## Portão G3 — o que o dono decide (ROADMAP §5.5)

O G3 é um arquivo JSON `caso-real-g3@1` apontado por `--g3`. Ele cobre, de uma
vez, as decisões humanas da V2:

1. **qual conjunto real usar** — arquivo **fora do repositório**, com `sha256`
   e nº de itens;
2. **a área LGPD do conjunto** — `livre`, `geral`, `juridico`, `saude`,
   `financeiro`, `criancas_adolescentes` ou `setor_publico`;
3. **o prompt de partida** — igual ao `prompt.text`/`basePrompt` do config;
4. **o modelo sob teste** — igual a `models.contestant` do config;
5. **o orçamento aprovado** da sessão (`orcamentoUsd`, teto do `--budget`);
6. **o teto diário da máquina** (`tetoDiarioUsd`; se o teto atual for menor, o
   dono roda `prompt-builder limits set --daily <usd>`);
7. **a aprovação em lote dos itens** — revisor + quantidade. A aprovação é ato
   do dono (`library review --approve-file <ids> --reviewer "<quem>"`); o
   harness só confere o estado `aprovado` + `contentHash` atual e o revisor
   gravado.

Exemplo (troque os `<…>`; o arquivo fica FORA do repo, ao lado do conjunto):

```json
{
  "format": "caso-real-g3@1",
  "aprovadoPor": "<Nome do dono> <dono@exemplo>",
  "aprovadoEm": "<AAAA-MM-DDTHH:MM:SSZ>",
  "areaLgpd": "<livre|geral|juridico|saude|financeiro|criancas_adolescentes|setor_publico>",
  "conjunto": {
    "descricao": "<descrição curta, sem dado pessoal>",
    "arquivo": "</caminho/absoluto/fora/do/repo/dados.csv>",
    "sha256": "<sha256 hex de 64 dígitos do arquivo>",
    "itens": 400
  },
  "modelo": "<models.contestant do arena-config>",
  "promptInicial": "<igual ao prompt.text do arena-config>",
  "ganhoAlvoPp": 10,
  "orcamentoUsd": 12,
  "tetoDiarioUsd": 20,
  "aprovacaoItens": {
    "revisor": "<o MESMO --reviewer usado no library review>",
    "aprovados": 400,
    "aprovadoEm": "<AAAA-MM-DDTHH:MM:SSZ>"
  },
  "idempotencyKey": "caso-real-<slug>"
}
```

O harness confere o G3 contra o config, a biblioteca e o arquivo do conjunto:
modelo, prompt, área LGPD, `sha256` do dataset, total de itens, número de
aprovados, revisor gravado nos itens, ganho-alvo e orçamento. Qualquer
divergência bloqueia com exit 10 — corrija o G3, nunca o harness.

## Pré-requisitos do conjunto

- **≥ 200 cenários** na biblioteca **e** na seleção da run (ROADMAP V2).
- Todos **ancorados** (`expected`/`labelSet` ou `reference`) e, para o primeiro
  caso, **rotulados com `expected` + `labelSet`**: o plano de poder do F1 e o
  veredito determinístico (sem juiz) usam vereditos binários por rótulo; dados
  só com `reference` (ruído de juiz) ficam para o planejador da E1/F3.
- **Curadoria 100% aprovada** nos itens da seleção, com `contentHash` vigente.
  Importar não aprova: `library add` deixa o item sem `state`, e a aprovação em
  lote (`library review --approve-file`) é ato do dono.
- Config do caso real: `scenarios: { from: "library", profile: "<id>" }`,
  `mode: "training"`, `holdoutRatio > 0` (default 0,3) e **`duels: false`**
  (as finais não entram no gate/holdout; com rótulo, o desempate LLM de
  oráculo empatado não é cobrado pela estimativa).
- Em área **LGPD sensível**, todo papel chamado precisa de rota ZDR na
  allowlist fresca (`sensitiveRoute`); modelo sem rota é recusado no pré-voo.
  Toda requisição sai com `provider { zdr:true, data_collection:"deny",
  only:[…], allow_fallbacks:false }` (gateway, fail-closed).
- O conjunto e o data-dir (`library/`, `runs/`, `sessions/`) ficam **fora do
  repositório**. O `--data-dir` default é `~/.prompt-builder`.

## Roteiro

```bash
# 0. rede de segurança: banco plantado (V1) e testes verdes em main
npm run optimizer:bench -- --sessions 30      # reduzido
npx vitest run test/optimizer-bench.test.ts test/real-case.test.ts

# 1. G3 aprovado pelo dono (JSON acima, fora do repo). Sem isso, NÃO gaste.

# 2. importar o conjunto (D1) e ler o relatório de qualidade
prompt-builder library add --profile <id> --file </fora/do/repo/dados.csv> \
  --map question=<col>,expected=<col>,context=<col>,tags=<col>,id=<col>,observedAt=<col> \
  --label-set-from-data --max-tokens 200 --origin import --json
#    confira: lidos/aceitos/recusados, duplicatas, distribuição de rótulos e
#    de fatias, dado pessoal. Corrija com o dono o que precisar.

# 3. o DONO aprova os itens em lote (nunca o agente)
prompt-builder library review --profile <id> --approve-file ids.txt --reviewer "<quem>"

# 4. planejar: pré-requisitos, G3, LGPD/ZDR, orçamento e poder (F1) — SEM rede/gasto
npx tsx scripts/real-case.ts plan --config arena.json --g3 g3.json --dataset dados.csv

# 5. dry-run real (só catálogo público; zero gasto): faixa de custo e chamadas
npx tsx scripts/real-case.ts dry-run --config arena.json --g3 g3.json --dataset dados.csv --budget 12

# 6. UMA sessão paga (NDJSON + idempotency-key) + verificação completa
npx tsx scripts/real-case.ts run --config arena.json --g3 g3.json --dataset dados.csv --budget 12

# 7. se precisar reverificar sem gastar (relatório/replay/holdout/git/recap)
npx tsx scripts/real-case.ts verify --session <sessionId> --config arena.json --g3 g3.json --dataset dados.csv
```

O `run` faz, nesta ordem: `plan` → `train --dry-run --json` (captura faixa e
chamadas) → recusa se o orçamento aprovado ou o teto diário restante não
cobrirem o **teto** da faixa → `train --output-format ndjson --idempotency-key
--budget <aprovado> --yes --require-approved` (UMA sessão; a mesma chave não
repete a sessão) → `sessions show`/`runs list` → `sessions report` (HTML/MD no
data-dir, fora do git) → `runs reproduce <id> --replay` em todas as runs →
conferência de holdout/custo/categoria → recap em `recaps/caso-real-<data>.md`
→ auditoria `git status` + leitura do recap.

## Resultados aceitos (ROADMAP V2)

- **`validado`** — promoção confirmada no holdout (`sessionConfirmationText`:
  n ≥ 10, sem regressão, p unilateral do holdout ≤ 0,05).
- **`sem-ganho-detectavel`** — sem validação em holdout e P(validar) do
  ganho-alvo ≥ 80% com o n disponível: fecha como **"sem ganho detectável acima de X pp"** (X = `ganhoAlvoPp` do G3).
- **`sem-poder-para-concluir`** — sem validação em holdout e P(validar) < 80%:
  fecha como **"sem poder para concluir"**, dizendo quanto dado faltaria
  (`nNecessario`/`faltam`).

O poder vem do laboratório F1 (`src/engine/gateLab/`, `runLabCell`, seed fixa,
1.000 ensaios por default; o teste usa 100). O harness **consome a E1 quando
ela está no caminho**: com `rigor`/`sampling.targetDeltaPp` no config, o
`--dry-run` devolve o plano do `resolveRigor` em `rigor`, o record grava
`plan`/`outcome`, e `classifyOutcome` usa `sessionOutcomeOf`/
`sessionOutcomeText` (fonte única — o texto canônico é "sem ganho detectável
acima de X pp (poder 80%)"). Sem `rigor`, o harness calcula o plano do F1 para
o `ganhoAlvoPp` do G3 e usa o mesmo simulador. O texto de validação continua
vindo de `sessionConfirmationText` (fonte única) e os números do relatório de
`sessions report` (fonte única).

## Checklist de aceite (V2)

- [ ] Resultado cai em UMA das três categorias, com a evidência citada no recap.
- [ ] Custo real **≤ teto aprovado** e **≤ teto da faixa do `--dry-run`**,
      aparecendo ao lado do previsto. Se o real ficar **abaixo do piso** da
      faixa, registre no recap: a faixa prior do F6 assume teto de tokens por
      chamada (gabarito/competidor) e é conservadora; não é estouro.
- [ ] `runs reproduce <id> --replay` devolve **exit 0**, idêntico e US$ 0 em
      TODAS as runs da sessão (iterações, reavaliação e holdout).
- [ ] Holdout consultado **uma única vez** (ou zero, com `holdoutSkipReason`
      gravado — ex.: `no-change` quando o campeão é a própria base).
- [ ] Nenhum dado do conjunto entra no git: conferido pelo harness (`git status
      --porcelain`, dataset/data-dir fora do repo, recap sem texto do conjunto,
      relatório HTML/MD fora do repo) e por leitura do diff do recap antes do
      commit.
- [ ] As medições de ruído em escala ficam anotadas para F3/E1 (seção
      "Medições para F3/E1" do recap + JSON do harness).
- [ ] G3 aprovado e arquivado **fora do repo** (não commitar o arquivo de
      aprovação se ele contiver nome/e-mail/caminho de dado).
- [ ] Relatório completo (`sessions report --html/--markdown`) guardado fora do
      git, no data-dir.

## Template do recap (`recaps/caso-real-<data>.md`)

O harness gera o arquivo já preenchido. Estrutura esperada:

```markdown
# Caso real — AAAA-MM-DD

> Gerado pelo harness scripts/real-case.ts (V2). Só configuração e números
> agregados: nenhum texto de cenário, nenhuma resposta, nenhum nome de pessoa e
> nenhum caminho de dado.

## Resultado
- **Categoria:** `validado` | `sem-ganho-detectavel` | `sem-poder-para-concluir` — rótulo
- Evidência: holdout (n, ganho, p, origem) OU plano de poder (n, X pp, P(validar), ensaios, seed)
- Promoções no gate; campeão mudou; holdout consultado (n/motivo)
- Veredito e diagnóstico do `sessions report`

## Configuração
| Campo | Valor |
|---|---|
| conjunto, biblioteca, área LGPD, modelo, prompt (sha256/chars), modelos, treino, n, orçamento, chave de idempotência |

## Plano de poder (F1/E1)
- n, ganho-alvo, K, P(validar), IC (F1), ensaios/seed, meta, n necessário (quando sem poder), fonte

## Custo (real × previsto)
- Faixa do dry-run, custo real, teto aprovado, posição na faixa, previsto por papel

## Sessão, holdout e replay
- Sessão, iterações, promoções, holdout, runs com replay exit/idêntico/US$ 0, relatório fora do git

## Medições para F3/E1
- Poder do gate no relatório, qualidade (n, ganho, p), causa de não-mudança

## Checklist (V2 — §7)
- [x] g3.aprovado, biblioteca.min_itens, biblioteca.curadoria, lgpd.rota_zdr,
      orcamento.aprovado, dry_run.*, holdout.uma_consulta, replay.exit0,
      custo.dentro_do_teto, resultado.categoria, git.sem_dado_do_conjunto

## Dados do usuário
- Nenhum texto de cenário/resposta/nome; conjunto e data-dir fora do repo; relatório fora do git
```

## O que o harness NÃO faz

- Não gasta por default: `plan` e `verify` não chamam LLM; `dry-run` só lê o
  catálogo público; `run` exige `--g3` válido e confere orçamento/teto antes.
- Não aprova itens, não escolhe conjunto/modelo/área/orçamento/teto diário.
- Não commita, não cria branch, não faz push.
- Não lê `.env` nem `~/.prompt-builder` quando `--data-dir` é informado.
- Não copia dado do conjunto para o repo: o recap só tem config e agregados; o
  HTML/MD completo fica no data-dir.
