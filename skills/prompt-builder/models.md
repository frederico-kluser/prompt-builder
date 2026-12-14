# Modelos sugeridos por papel (defaults do dono, 2026-09-27; juiz de decisão 2026-12-12; roadmap 2026-12-14)

Listas por ORDEM de preferência. Os defaults da interface e do `config example`
usam o início de cada lista (juízes = 2 primeiros; compare = os 3 competidores;
papéis de 1 só modelo = o 1º). Qualquer seletor continua livre — isto é só o que
vem pré-escolhido.

## Juízes (default: os 2 primeiros)
1. `google/gemini-3.8-flash`
2. `meta/muse-spark-1.3`
3. `xiaomi/mimo-v2.6-pro`
4. `z-ai/glm-5.3-flash`
5. `deepseek/deepseek-v4.1-flash`

## Gerador de cenários (default: o 1º)
1. `xiaomi/mimo-v2.6-pro`
2. `z-ai/glm-5.3-flash`
3. `deepseek/deepseek-v4.1-flash`

No modo **compare** o gerador não pode ser competidor (`runConfigSchema`) e os 3
da lista competem, então o default do compare é `meta/muse-spark-1.3` (o 1º
livre do universo preferido — decisão do dono).

## Competidores, modo compare (default: os 3)
1. `deepseek/deepseek-v4.1-flash`
2. `z-ai/glm-5.3-flash`
3. `xiaomi/mimo-v2.6-pro`

## Modelo sob teste, vary/train (default: o 1º)
1. `xiaomi/mimo-v2.6-pro`
2. `deepseek/deepseek-v4.1-flash`
3. `z-ai/glm-5.3-flash`

## Gabarito (reference), vary/train

Obrigatório e ≠ juiz ≠ modelo sob teste (IMPL-048). Default sugerido:
`z-ai/glm-5.3-flash` (o 1º livre quando os juízes são os 2 primeiros e o modelo
sob teste é o `xiaomi/mimo-v2.6-pro`).

## Juiz de decisão — motor do juiz (default: `decision`, 2026-12-12)

- `liquid/d1.3-ultra` — modelo de DECISÃO (LiquidAI; `text+image->decisions`,
  contexto 65.536, US$ 0,042/M tokens de entrada, saída grátis; sem think level:
  não aceita esforço/temperatura). Snapshot FIXADO (nunca alias `~…-latest`); troca
  por `--judge-decision-model`/`judging.decision.model`. Alternativa mais barata:
  `liquid/d1.2`. Liste os modelos de decisão com `decisions models` (o `models show`
  só conhece o catálogo de chat).
- A lista de **Juízes** acima vira a camada de ESCALADA: o modelo de decisão decide a
  banda `auto` (confiança ≥ 0,90) e o resto vai para o painel LLM.
  `--judge-engine llm` = só o painel.
- O JEV (`typesafe/jev-*`) saiu do produto: `--judge-engine jev`,
  `--jev-judge-model`, `judging.jev` e o comando `jev` falham com a troca a fazer.

## Júri do juiz de decisão (opcional; 2–5 modelos)

O júri é **opt-in** (`--judge-panel`/`judging.decision.panel`), não default: o júri de 3 só é
recomendado se a campanha da J5 medir ganho sobre o juiz único. Candidatos com ZDR e bases
independentes (medir antes de adotar): `liquid/d1.3-ultra` (principal) + `baseten/bison-1` +
`cloudflare/clef-2`; agregação `unanimous` (default) ou `majority`. O `model`/`decisionModelId`
é ignorado com júri; dúvida fora de `auto` escala para os juízes LLM da lista acima. Bandas
calibradas: `--judge-policy calibrated` só com linha medida por `judge bench fit` (`docs judge`,
`docs judge-policy`).

## Modo de decisões (`decisions …`, default: o 1º)
1. `liquid/d1.3-ultra` — o `models.decision` default do `jev-config@1`.
2. `liquid/d1.2` — o 2º do `decisions example --mode compare`.

Em área LGPD sensível a allowlist ZDR cobre **chat e modelos de decisão**: `liquid/d1.3-ultra`
e `baseten/bison-1` (entre outros com endpoint ZDR) rodam; sem rota ZDR (ex.:
`google/gemini-decision-1`) ou com `safety_retention` (`openai/gpt-6-luna-decisions`) o modelo
fica bloqueado (fail-closed) e o juiz cai no painel LLM (`docs decisions`).
