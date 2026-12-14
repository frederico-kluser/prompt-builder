# Relatório de ciclos — suporte ao cliente (legado 2026-11)

> O campeão entrega +35,0 p.p. de qualidade (50,0 → 85,0) no holdout, estatisticamente significativo, com custo por chamada MAIOR em 30,0% (+US$ 0,3000 por mil chamadas). Otimizar custou US$ 0,7600 em 2 ciclo(s).

**Veredito:** Melhorou (com significância) · sessão `sess-2026-11-18-old` · modelo `fake/a` · 2/2 ciclo(s) · 1 promoção(ões) · duração 6min 40s

## Quanto melhorou

- Base: Holdout: 10 cenário(s) reservados, nunca vistos pela seleção — original × campeão na MESMA run.
- Original: 50,0 · Campeão: 85,0 · Δ +35,0 p.p. (+70,0% relativo)
- n = 10 (efetivo 10) · IC95 [+12,5 p.p.; +60,0 p.p.] · p 0,031 bilateral (gate unilateral 0,016) (confirmação no holdout)
- Vereditos original: 4 resolve · 2 parcial · 4 não — campeão: 7 · 3 · 0

## Ciclos

| Ciclo | Régua | Melhor variante | Δ bruto | Δ corrigido | p aj. | Decisão | Custo | Acumulado |
|---|---|---|---|---|---|---|---|---|
| Ciclo 1 | 25,0 | 92,9 | +67,9 p.p. | +60,1 p.p. | 0,008 | promovida | US$ 0,3600 | US$ 0,3600 |
| Ciclo 2 | 92,9 | 71,4 | −21,4 p.p. | −21,4 p.p. | 1,000 | segurada: abaixo da margem, sem significância | US$ 0,2400 | US$ 0,6000 |

- Ciclo 1: re-avaliação limpa +40,0 p.p. em 5 cenário(s) — confirmada
- Ciclo 2: segurou: a melhor variante não ganhou da régua (Δ −21,4 p.p.)

## Quanto a mudança mexe no custo de uso

- Base: Run de holdout: original e campeão responderam às MESMAS perguntas, na mesma run. (10 par(es))
- Custo por chamada: US$ 0,00100 → US$ 0,00130 (+US$ 0,00030; +30,0%)
- Tokens de entrada: 400 → 520 (+120) · saída: 200 → 210 (+10)
- Latência média: 1.000 ms → 1.200 ms (+20,0%)
- Por 1.000 chamadas: US$ 1,00 → US$ 1,30 (+US$ 0,3000)
- Projeção a 50.000 chamadas/mês: US$ 50,00 → US$ 65,00 (+US$ 15,00/mês)
- Cada p.p. de qualidade custa US$ 0,00860 a mais por 1.000 chamadas.

## Custo da otimização

- Total: US$ 0,7600 de US$ 3,00 (25,3%)
- Juízes: US$ 0,3100 (40,8%, 74 chamada(s))
- Respostas (competidores): US$ 0,2200 (28,9%, 92 chamada(s))
- Reescritor (variantes): US$ 0,1800 (23,7%, 9 chamada(s))
- Geração de cenários: US$ 0,0500 (6,6%, 4 chamada(s))

## O que mudou no prompt

- Campeão: Persona sênior (promovido no ciclo 1) · +3/−1 linha(s) · +38 caractere(s) (≈ +10 tokens)

### Prompt original

```text
Você é um atendente. Responda com base no contexto.
```

### Prompt campeão

```text
Você é um atendente sênior.
Responda com base no contexto.
Cite a política quando houver.
```
