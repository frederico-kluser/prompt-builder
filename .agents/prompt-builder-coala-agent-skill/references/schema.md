# Esquema CoALA-SQLite — referência técnica (motor v4 · esquema v5)

Implementação: `scripts/coala.py` (Python 3, apenas stdlib). Base de dados **local por projeto** — não
existe memória global:

```
<projeto>/.agents/<projeto>-coala-agent-skill/memory/coala.sqlite
```

`PRAGMA journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`. Permissões: pasta `memory/` `0700`,
ficheiro `0600` — em POSIX; no Windows os modos Unix não existem (o `chmod` não tem efeito), a base fica
protegida pela ACL do perfil do utilizador e o `doctor` só o informa.

## Resolução da base (ordem fixa)

| # | Regra | Quando |
|---|---|---|
| 1 | `--db <caminho>` | casos especiais, testes, migrações |
| 2 | env `COALA_DB` | idem (o `--selftest` usa-a para isolar uma base temporária) |
| 3 | motor vendorizado | o `coala.py` está em `<projeto>/.agents/<skill>/scripts/` e `<skill>/coala.json` existe |
| 4 | descoberta | sobe a partir do diretório atual até `.agents/*-agent-skill/coala.json` |
| 5 | nenhuma | **erro exit 3** com a instrução de instalação — nunca cai numa base global |

O manifesto e o `.agents/` são o que faz de uma pasta uma memória: o motor global
(`coala-agent-skill/scripts/coala.py`) não se toma por motor vendorizado. Um symlink do nome antigo para
a pasta nova (deixado pelo `upgrade`) não conta como segunda memória. Duas memórias reais no mesmo
`.agents/` são ambíguas (erro exit 2).

## Três espécies de registo (`memory_entries.kind`)

| `kind` | O que é | Quem escreve | Como aparece |
|---|---|---|---|
| `note` | decisão, facto, procedimento | `add` / `promote` / `supersede` / `import` | recorte, aviso ou pista no `recall`; ponteiro no `search` |
| `doc` | segmento de um documento do projeto | `sync` (regras do `ingest.json`) | ponteiro (id · ficheiro › cabeçalhos · excerto) |
| `code` | cartão de um ficheiro de código | `sync` (catálogo automático) | ponteiro (ficheiro · símbolos:linha · vizinhos) |

O tipo CoALA (`memory_type`: `episodic` · `semantic` · `procedural`) é ortogonal à espécie. A working
memory não é tabela: é o que o `recall` materializa sob um teto de tokens.

## Tabelas

```sql
memory_entries(id, memory_type, content, origin_class, supersession_key, superseded_by,
               recorded_at, valid_from, valid_until, source, tags, content_id, kind)
chunks(id, entry_id, text, embedding /* v1–2: fica NULL */, title, ident, meta)
chunks_idx  -- FTS5(title, text, ident, meta) de conteúdo externo sobre chunks, unicode61 remove_diacritics 2
provenance(entry_id, note)                      -- o que aconteceu a cada registo
entity_nodes(id, name, kind)                    -- grafo manual (add --entities, link, graph)
entity_edges(src, dst, rel)
entry_entities(entry_id, entity_id)
entry_anchors(entry_id, path, sha256, selector, excerpt_sha, checked_sha, status, mtime_ns, size)
note_context(entry_id, scope, phase, symbol, revision, worktree, conditions)
evidence_log(id, entry_id, checked_at, revision, path, sha256, status, result)
candidates(id, worktree, revision, created_at, expected_id, key, tags, proposal, state, resolved_at, promoted_id)
code_files(path, lang, lines, bytes, summary, rank, entry_id)
symbols(id, path, name, kind, line, end_line, signature, parent, doc)
code_refs(src, dst, weight)                     -- o ficheiro src usa nomes que dst define
ingest_sources(path, sha256, size, segments, key_base, rule, ingested_at, git_commit,
               mtime_ns, rule_sig, kind)        -- frescura: documentos e código
coala_meta(key, value)                          -- schema_version, index_version, last_sync_at, …
```

`PRAGMA user_version = 5`. A migração é **aditiva** e corre na primeira abertura por um motor v4.
Há colunas novas por `ALTER TABLE`, `kind` preenchido (`doc` se a chave pertence a uma fonte ingerida,
senão `note`), índice `chunks_idx` construído, índice `chunks_fts` e vetores das v1–2 largados
(`reindex --vacuum` devolve o espaço ao disco). Nenhum registo é reescrito.

## Busca: BM25F em FTS5

Um só canal, léxico, determinístico. Cada chunk é indexado em quatro campos com pesos
`bm25(chunks_idx, 4.0, 1.0, 1.5, 2.5)` — a frequência de cada termo é pesada por campo dentro de UM
cálculo BM25 (não a soma de BM25 por campo):

| Campo | Conteúdo | Peso |
|---|---|---|
| `title` | nota: 1.ª linha · doc: caminho de cabeçalhos («Guia › Instalação › Linux») · código: caminho + nomes definidos | 4.0 |
| `text` | o texto do chunk (≤ 1200 caracteres, partido por parágrafos e linhas) | 1.0 |
| `ident` | pedaços dos identificadores compostos: `getUserName` → `get user name`, `urdf2mjcf` → `urdf mjcf` | 1.5 |
| `meta` | tags, fonte e, nas notas, chave, escopo, símbolo e condições | 2.5 |

O caminho de cabeçalhos e os nomes de símbolos vão **só para o índice**: o texto guardado não muda (a
re-ingestão continua NO-OP).

Consulta (`query_terms` → `build_fts_query`): palavras sem diacríticos + pedaços de identificadores,
sem stopwords PT/EN, no máximo 32 termos, unidos por `OR`. Cada termo com radical entra duas vezes — a
forma exata e o radical por prefixo (`"instalacao" OR "instal"*`) — para «instalação» encontrar
«instalar»/«instalado» sem índice de radicais e a forma exata continuar a pesar mais. `snippet()` dá o
excerto à volta dos termos.

Porque não há vetores: o canal hashing-256 das v1–2 foi medido em bases reais e **degradava** o BM25
(ver `pesquisa-2026-10.md`, na skill global). Embeddings neuronais ficam de fora por decisão — o
agente reformula e repete a busca, que é o que a evidência mostra funcionar.

## Seleção do `recall`

1. Consulta listas independentes de notas, documentos e código. `--path` respeita segmentos de caminho.
   Para notas, prevalece o escopo explícito. Sem ele, valem a fonte ou as âncoras. `--symbol` acrescenta
   definições e evidências exatas, mesmo quando o cartão FTS omitiu o nome.
2. Confere vigência, fase, árvore dos episódios, ancestralidade da revisão e hashes antes da pontuação.
   Uma fonte alterada ou em falta rende um aviso para `review`. Uma decisão `owner` continua elegível com
   o conflito explícito. Uma nota histórica com fonte compatível após reversão pode voltar como pista,
   sem reabrir a vigência. Dados `untrusted` entram apenas por id, sem o corpo.
3. Uma consulta com vários termos exige duas coincidências e cobertura mínima de 34% para notas,
   salvo correspondência exata por símbolo. É uma heurística. `--explain` mostra motivos de exclusão
   dentro do teto. `search` permite investigar diretamente o índice.
4. O peso base é 0,55 para BM25 relativo às notas aplicáveis, 0,30 para cobertura e 0,05 para
   recência de episódios. Os bónus são 0,15 para `owner`, 0,20 por correspondência exata,
   0,25 para a fase e 0,10 para o tipo preferido na fase. Prioriza factos em `analyze` e `edit`,
   procedimentos em `reproduce` e `verify`. A pontuação ordena os itens e pode ultrapassar 1.
5. Descarta repetições com Jaccard ≥ 0,8 depois da validação. `--top` limita as notas.
   Até 8 segmentos de documentos (2 por fonte) e 5 ficheiros com símbolos e vizinhos a um salto.
6. O pacote comum usa recortes de até 800 ou 1600 caracteres e tenta um recorte menor se necessário.
   Mede texto e JSON finais com `ceil(caracteres/4)`, incluindo a quebra final. O campo `used_tokens`
   mede o JSON e `text_tokens` mede o texto. É uma estimativa independente do tokenizador do modelo.
   Se o envelope completo não couber, o JSON mínimo é `{}`. `--budget 0` desativa a consulta e emite
   apenas esse objeto de controlo (um token estimado) ou texto vazio. O limite adicional é 48 KiB.

## Catálogo de código (`sync`)

Ficheiros: os do repositório git (`git ls-files -co --exclude-standard`, logo respeita o `.gitignore`)
ou, sem git, uma travessia que salta pastas ocultas e de dependências/build. Só extensões conhecidas
(Python, JS/TS, Vue/Svelte, Go, Rust, Java, Kotlin, Scala, C#, C/C++, Ruby, PHP, Swift, Dart, Lua, shell,
SQL, GDScript, Elixir); fora ficam minificados, gerados, vazios e > 400 KB. `ingest.json` → `code`:
`{"enabled": true, "include": [], "exclude": [], "max_files": 4000, "max_bytes": 409600}`.

Por ficheiro:
- **símbolos** → `symbols`: Python pela `ast` (classes, métodos, funções, constantes, assinatura, 1.ª linha
  da docstring — exato); as outras linguagens por expressões regulares ao estilo ctags (aproximado);
- **cartão** → um registo `kind=code`, chave `code/<caminho>`, origem `system`: cabeçalho, resumo, imports
  e símbolos com linha, até 2400 caracteres. É função pura do ficheiro (re-sync sem mudanças = NO-OP);
- **referências** → `code_refs`: A usa B quando cita um nome distintivo que só B (ou ≤ 3 ficheiros da mesma
  família de linguagens) define. Cobre, por aproximação, importar, chamar e herdar;
- **importância** → `code_files.rank`: PageRank sobre `code_refs` (o `map` lista por esta ordem).

`symbols <nome>` procura por nome exato → prefixo → contém → pedaços. `refs <ficheiro|símbolo>` dá os
vizinhos a um salto. O catálogo tem **definições**, não usos: para os sítios de chamada, grep.

## Documentos (`sync` + `ingest.json`)

A **primeira** regra que apanha um ficheiro ganha; exclusões padrão: `.git`, `node_modules`, `.agents`,
`.claude`, `dist`, `build`, `.next`, `out`, `__pycache__`.

| `mode` | Segmentação | Chave de supersessão |
|---|---|---|
| `markdown` | por cabeçalhos `#…####`, segmentos ≤ 1200 caracteres, cabeçalho repetido | `<key_prefix>/<lógico>#000` |
| `text` | por parágrafos ≤ 1200, prefixo `[<lógico>]` | `<key_prefix>/<lógico>#000` |
| `whole` | ficheiro inteiro num bloco de código | `<key_prefix>/<lógico>` |
| `pdf` | `pdftotext -enc UTF-8`, por página, marcador `[<lógico> · pág. N]` | `<key_prefix>/<lógico>#0000` |

Idempotência: conteúdo e metadados iguais = NO-OP · mudou = nova versão por supersessão · segmento ou
ficheiro que saiu = **expira** (`valid_until`), nunca é apagado. Um ficheiro com o mesmo tamanho, mtime e
regra da última vez é saltado sem ser lido (`sync --full` relê tudo). O `recall` e o `map` comparam
HEAD e estado local, inclusive tamanho e mtime dos ficheiros modificados. A janela de 45 s só
dispensa a sincronização se a árvore Git continuar igual. Sem Git, confere as fontes por metadados.
`COALA_AUTO_SYNC=0` desliga o automatismo. O limite `max_files` sinaliza índice parcial.

## Evidência e aprendizagem

- `propose --type semantic|procedural --key K --content "…"` cria uma proposta isolada por árvore.
  `add --candidate` é equivalente. Uma alteração com `add` na mesma chave e procedimentos do agente
  também entram nessa fila. Propostas não participam do FTS, do mapa ou do pacote. `review --json`
  mostra os candidatos pendentes da árvore atual. `reject <id>` fecha a proposta sem ativar conteúdo.
- Na proposta, usa `--scope`, `--phase`, `--symbol` e, conforme o caso, `--when`, `--applies-if`,
  `--contrast`, `--check` e `--expected`. Episódios admitem `--environment` e `--result`.
  `--evidence caminho#seletor` é repetível para ficheiros distintos. Uma função ou classe Python
  inequívoca inclui os decoradores. Uma secção Markdown inclui os seus subtítulos. Outros extratores
  verificam o nome e usam o hash do ficheiro. `--paths` ou citações no corpo ligam ficheiros inteiros.
- `sync` compara as dependências por caminho e regista mudanças em `evidence_log`. O hash original
  permanece intacto. O hash do trecho pode sustentar a nota após uma alteração fora dele.
  `recall`, `search` e `get` verificam novamente as âncoras ao ler. `get <id> --provenance` detalha o histórico.
- `promote <id> --result "…"` exige evidência local ou fonte declarada. Procedimentos do agente precisam
  de `--check` e de ficheiro verificado. O agente confirma o efeito antes da promoção. O motor não executa
  comandos da nota. Em `BEGIN IMMEDIATE`, verifica a versão esperada, a revisão e as fontes da proposta.
  Uma proposta concorrente falha se a chave já mudou. A anterior permanece consultável por id.
- `supersede <id>` é a via explícita com a mesma exigência de evidência e resultado. A origem da nova
  alegação é independente. Para mudar uma decisão `owner`, exige `--origin owner` e `--source` com a
  nova instrução. A autoria é declarada pelo operador. O motor não autentica o responsável.
- O backup SQLite inclui toda a fila. `import --from` e o ciclo JSONL conservam escopo e evidências
  das versões gravadas. Propostas provisórias ficam na base de trabalho.

## Supersessão, bitemporalidade e ids

- Cada chave admite uma versão corrente. A substituição preserva `superseded_by` e `valid_until`.
- `recorded_at` = quando a memória soube; `valid_from`/`valid_until` = quando o facto vale.
- `add` do mesmo texto com a mesma chave não grava duplicado; um texto ≥ 60 % parecido com outra nota avisa.
- `content_id` = `sha256(json({schema, key, type, site, page, kind, body}))[:16]`, igual em qualquer
  máquina. `export --format jsonl` → `import --jsonl` refaz registos, supersessões, espécie e grafo pelos
  ids; reimportar cria 0 registos. `import --from <base>` copia entre bases preservando o histórico.
  Atenção: o dump do `export` **mascara valores com aspeto de segredo** no conteúdo (redação de saída) e
  por isso não é backup fiel — quando o conteúdo do dump diverge, o `import --jsonl` recalcula o
  `content_id` a partir dele e religa as supersessões pelo id antigo (contados em `cids_recomputed`).
  Se a base de destino já tem o registo com o id ORIGINAL (o dump volta à própria base de origem), a
  linha mascarada conta como já presente (`masked_copies_skipped`) e a original continua ativa — sem isso
  a cópia redigida suplantaria a original (mesma chave e data, id maior ganha).
  Para migrar SEM perdas usa `import --from <base>` (ou `backup`/`restore`).

## Esquecer (`forget`)

`forget --tag T [--dry-run]` **apaga de verdade** todos os registos e candidatos com a tag, o contexto, as evidências e o que
lhes pertence: chunks, índice FTS5, proveniência, âncoras, ligações e entidades só deles, e o catálogo dos
ficheiros de código apagados. Corre com `secure_delete=ON` e `wal_checkpoint(TRUNCATE)`. `--dry-run` conta
numa cópia em memória. Backups antigos e o material de origem não são tocados.

As `ingest_sources` das fontes cujos registos foram **todos** apagados ficam marcadas como esquecidas
(`sha256='(esquecido)'`, `segments=0`): o `sync` comum **não re-ingere** essas fontes — o conteúdo
esquecido não volta sem decisão humana — e o `doctor`/`review` mostram-nas como «esquecidas». O
`sync --full` (decisão explícita) re-ingere e limpa a marca.

## Proveniência e saída

| `origin_class` | Uso |
|---|---|
| `owner` | dito/determinado pelo humano — máxima confiança |
| `agent` | deduzido/gerado pelo agente, docs escritos no repo |
| `untrusted` | web, PDFs e ferramentas de terceiros — nunca promover sem validação humana |
| `system` | automação (cartões de código, manifestos) |

`add --source https://…` é reclassificado para `untrusted`. Texto `untrusted` sai
delimitado (`⟦DADOS NÃO CONFIÁVEIS …⟧ … ⟦FIM …⟧` no `get`; `⟦untrusted⟧` linha a linha nos ponteiros).
Toda a saída passa pela redação de segredos (`sk-`, `ghp_`, `AKIA…`, JWT, chaves privadas, `api_key=…`)
e por um portão de 48 KB. O motor recusa padrões de segredo reconhecidos em novas notas e propostas. Evita credenciais em todas as fontes.
Sob o portão, o `--json` continua **sempre válido**: o `emit_json` encolhe campos (e depois itens de listas)
e marca `"truncated": true` no objeto de topo — o consumidor tem de checar a flag antes de tratar o conteúdo
como completo.

## Saúde, backup e restauro

- `doctor [--deep]`: runtime, nome da skill, permissões, WAL, integridade, esquema e versão do índice,
  FTS5 `integrity-check`, órfãos, cadeia de supersessão, ≤ 1 ativo por chave, ids, grafo, catálogo de
  código, âncoras e **frescura** (ficheiros × última sincronização). Exit 1 se houver `FAIL`.
- `review`: lista de consolidação (âncoras desatualizadas, quase-duplicados, factos sem chave, notas
  longas, episódios antigos) — determinística; o agente corrige com `supersede`.
- `reindex [--vacuum]`: refaz o índice a partir dos registos.
- `backup [--out F]` (API de backup, `0600`, nunca sobrescreve) · `restore --from F --yes` (faz backup antes).

## Contrato de erros

`Erro: <o quê> — Solução: <o que fazer>` em stderr · exit `0` sucesso · `1` operacional · `2` uso inválido ·
`3` dependência ou instalação em falta (inclui "não há memória local").
