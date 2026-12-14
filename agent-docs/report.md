# Relatório de ciclos (`sessions report`)

Um treino (`train`) roda em **ciclos**: em cada ciclo o reescritor gera variantes do prompt, elas
disputam com a **régua** (o prompt original no ciclo 1; o campeão anterior re-testado nos
seguintes) e só são promovidas se passarem no gate (margem `minGain` + teste da melhor de K +
re-avaliação limpa). No fim, o campeão enfrenta o original num **holdout** que a seleção nunca viu.

O relatório responde, com números **medidos**:

1. **Quanto melhorou** — judge-score original × campeão (holdout quando houve; senão a run de
   treino, rotulada como otimista), Δ em p.p., ganho relativo, IC95, p-valor e a origem do p
   (`holdout` = confirmação; `selecao` = o mesmo dado que escolheu, anti-conservador), mais a
   distribuição de vereditos resolve/parcial/não dos dois lados.
2. **Os ciclos** — por ciclo: régua, melhor variante, Δ bruto e corrigido (winner's curse),
   p ajustado, decisão (promovida/segurada/inconclusiva), motivo da retenção, re-avaliação,
   custo do ciclo e acumulado.
3. **Quanto a MUDANÇA mexe no custo de usar o prompt** — custo, tokens de entrada/saída/raciocínio
   e latência **por chamada**, original × campeão, **pareados pela mesma pergunta** (holdout ou
   runs de treino); Δ absoluto e %, custo por 1.000 chamadas, projeção mensal
   (`--calls-per-month`), chamadas até a otimização se pagar (campeão mais barato) ou custo extra
   por p.p. ganho (campeão mais caro). O Δ de tokens de entrada ≈ o tamanho do system prompt.
4. **Quanto custou otimizar** — total, uso do teto, quebra por papel (juízes, respostas,
   gabaritos, reescritor, duelos) e a precisão do custo (exato/estimado/desconhecido).
5. **O que mudou no prompt** — diff de linhas original → campeão e os dois textos inteiros.
6. **Ressalvas** — holdout pulado, campeão que regrediu, drift de juiz, custo desconhecido ou 0,
   runs ausentes. Chamada com custo 0 nunca vira "grátis" em silêncio.

## Blocos das trilhas D/E/J (V3)

Cada bloco abaixo é **opcional**: só entra no relatório quando o record/plano traz o dado, e some
inteiro quando não há dado (sem `undefined` nem zero inventado). Sessão gravada antes do roadmap
(formato de 2026-11, sem plano/D4/sombra/PPI/`expected`) sai **idêntica** à de antes — mesmo JSON e
mesmos arquivos Markdown/HTML. Os números são os já calculados pelas tasks donas: o relatório só lê
e formata (JSON, Markdown e HTML trazem os MESMOS números).

7. **Plano de rigor** (`rigor`) — perfil e rótulo (`exploratorio`/`confirmatorio`), ganho-alvo,
   **chance planejada** P(validar) da simulação E1, paradas usadas de planejadas (as executadas saem
   dos `looks` E2; `sampling.looks: off` = 1 por ciclo), variantes/iteração, menor ganho certificável
   e o `shortfall` quando o dado não cobre o alvo. Em cenários: **planejados** (seleção + holdout),
   **avaliados** (seleção revelada + holdout consultado) e **poupados** = planejados − avaliados.
8. **Resultado** (`outcome`) — uma frase canônica: `validado` e `validado em holdout reusado` (do
   `sessionConfirmationText`, com n, Δ, p unilateral e o número de consultas acima de `maxLooks`),
   `sem ganho detectável acima de X pp (poder 80%)` ou `sem poder para concluir` (do
   `sessionOutcomeText`, com o n que faltaria), além de `kind`, ganho-alvo e poder-alvo.
9. **Holdout** (`holdout`) — consultas ao holdout, teto `maxLooks`, se foi **reusado**, p exigido
   (0,05; 0,01 com `strict`), split **pinado** ou não e critério (`hash`/data).
10. **Custo previsto × cobrado** (`costForecast`) — faixa planejada pelo `--dry-run` (mínimo para
    parar na 1ª parada, máximo do perfil) ao lado do **cobrado medido**, com a relação
    (abaixo/dentro/acima) e a quebra cobrada por papel; avisos de teto diário e de modelo sem preço.
11. **Ruído** (`noise`) — σd, taxa de troca teste-reteste, acerto da base e origem (perfil `noise`
    medido, histórico, piloto ou padrão do laboratório); com `sampling.repeats`, o `m` escolhido, a
    redução prevista do desvio e a fração de variância dentro do cenário.
12. **Juiz e auditoria da sombra** (`judge`) — motor (`decision`/`llm`), definição versionada
    (`spec` + hash; `builtin@1` quando não configurada), contrato (hash + modelos), painel LLM,
    **júri** (modelos, `unanimous`/`majority`, principal), **bandas** auto/hitl (política, config ou
    padrão), política calibrada (alvo, cobertura `auto` observada, hash) e a **sombra** agregada das
    runs da sessão: n, **acordo com IC95 de Wilson**, matriz de confusão, AC2 de Gwet, precisão por
    banda, **taxa de escalada**, erros por origem (`judge` × `pipeline`), deriva da política, custo
    da sombra e custo do papel `judge` na sessão.
13. **Rótulos suspeitos** (`labels`) — auditoria D5 sobre as respostas gravadas da sessão (só
    quando há cenário com `expected`): contagem e, item a item, nível (`forte`/`fraco`), rótulo,
    consenso, apoio e modelos. É **só leitura** — nunca corrige nada; a ressalva entra em Ressalvas.
14. **Nota corrigida com ouro parcial (PPI++)** (`ppi`) — só quando alguma run trouxe `ppi`:
    status (`ok`/`classic_only`/`disabled`) e motivo, origem do ouro, acerto do juiz na sombra e, por
    competidor, clássica × corrigida com IC95, λ, ganho de amostra, n efetivo, nota só-juiz e n/N,
    mais as diferenças pareadas (A − B).
15. **Busca: candidatos** (`search`) — por ciclo, origem de cada competidor (`techniques`, `demos`,
    `failures`, controle), técnica/estratégia e **`behaviorDelta`** (cenários em que o veredito
    difere da régua; lê `candidateMeta.behaviorDelta` quando gravado, senão a costura pura do
    `failureClusters`). Só aparece quando há proveniência de fonte/candidatos (`candidates`,
    `candidateSource`/`candidateMeta` ou alocação adaptativa).

### Na run (`runs show` e `runs export`)

- `runs show` (texto e `--json`) já traz a **incerteza** (E6): IC95 do judge-score por competidor,
  `tieGroup`/`separated` do líder, `P(melhor)` e os testes líder × rivais. Com sombra (J8), o texto
  agora imprime também a **matriz de confusão** (rótulo esperado × veredito da sombra) logo abaixo
  do acordo com IC95; com `record.ppi` (E5), imprime o bloco de ouro parcial (clássica × corrigida,
  λ, n/N, acerto) e o `--json` expõe `ppi` no topo.
- `runs export` (artefato `prompt-builder-run@1`) ganhou `audit.uncertainty` (+ `uncertaintyLines`),
  `audit.judgeAudit` (+ resumo e matriz em `judgeAuditLines`), `audit.ppi`/`ppiLines` e
  `audit.labelAudit`. O `uncertainty` de topo e os campos antigos de `audit` (`judgeContract`,
  `itemReviewQueue`, `needsHumanReview`) seguem iguais.
- `sessions show` imprime os rótulos suspeitos da sessão também em **texto** (o `--json` já trazia),
  com a mesma frase do relatório.

### Onde cada bloco fica no relatório

- **JSON** (`--json`): chaves top-level `rigor`, `outcome`, `holdout`, `costForecast`, `noise`,
  `judge`, `labels`, `ppi`, `search` (todas opcionais).
- **Markdown/HTML**: seções numeradas dinamicamente ("Plano de rigor", "Resultado", "Holdout",
  "Custo previsto × cobrado", "Ruído", "Juiz e auditoria da sombra", "Rótulos suspeitos",
  "Nota corrigida com ouro parcial (PPI++)", "Busca: candidatos"); a SPA
  (`/training/<id>/report`) renderiza os mesmos blocos do mesmo objeto.
- **HTML**: autocontido, claro/escuro (`prefers-color-scheme`). Quando há bloco novo, o CSS embute
  os tokens de veredito medidos para AA 13 px nos dois temas (o CSS da sessão antiga não muda).

## Comandos

```bash
prompt-builder sessions report <sessionId>                       # Markdown no stdout
prompt-builder sessions report <sessionId> --json                # prompt-builder-session-report@1
prompt-builder sessions report <sessionId> --html relatorio.html # página autocontida (tema Plannotator)
prompt-builder sessions report <sessionId> --markdown relatorio.md --calls-per-month 50000
prompt-builder sessions report <sessionId> --annotate            # abre na UI do Plannotator e espera
```

- MCP: tool `get_session_report` (`format`: `markdown` | `json` | `html`).
- HTTP local: `GET /v1/benchmark/sessions/<id>/report?format=json|html|markdown`.
- Web: botão **Relatório de ciclos** na tela do treino (`/training/<id>/report`), com "Baixar HTML"
  (o MESMO arquivo do `--html`).

## Relatório completo via skill `plannotator-visual-explainer`

O `--html` já sai no design system do Plannotator. Para uma explicação mais rica (para quem vai
decidir), o agente:

1. roda `prompt-builder sessions report <id>` e usa o Markdown como **brief** (os números já
   vêm prontos — não recalcule nada);
2. carrega a skill **plannotator-visual-explainer** (rota "visual explainer": relatório de dados)
   e compõe o HTML com os tokens do Plannotator — manchete, cartões (Δ qualidade, Δ custo por
   chamada, custo da otimização), gráfico por ciclo, comparação de custo e ressalvas;
3. entrega com `plannotator annotate <arquivo.html>` (nunca `open`/`xdg-open`).

`npm run agent-setup` (no checkout do repo) instala o binário do Plannotator e as skills
`plannotator-visual-explainer` + `visual-explainer` em todos os diretórios de skills de agentes.

## Ler o relatório sem se enganar

- **Sem holdout**, o ganho vem dos cenários que escolheram o campeão: é otimista por construção.
- **"Inconclusivo"** com Δ positivo = pista, não conclusão (sem significância).
- O p exibido (`quality.pValue` no `--json`) é o **bilateral** do teste exato (`pKind:
  "two-sided"`) — o mesmo número da tela de Treino e do `sessions show`; o **unilateral** que o gate
  de promoção usa (e que decide `significant`) vem em `quality.pValueGate`. Sessão antiga, só com o
  bootstrap, sai `pKind: "legacy"` (não é p-valor de verdade).
- O custo por chamada vem do `usage.cost` cobrado; com `zeroCostCalls > 0` o Δ pode estar
  subestimado (preço desconhecido ou modelo gratuito).
- O custo da otimização é da sessão inteira (inclui re-avaliações e holdout); o custo por ciclo
  soma a run de seleção e a re-avaliação daquele ciclo.
