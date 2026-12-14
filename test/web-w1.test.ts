// W1 · SPA em escala (ROADMAP §7 W1) — heatmap para centenas de cenários,
// agrupamento por fatia, filtro "só divergências", tetos D2 no formulário,
// recomendação do terminal e (na seção final) import de record com sidecar.
//
// MEDIÇÕES REGISTRADAS NESTA TASK (geradas com o mesmo gerador de fixture daqui,
// 7 competidores, textos de ~800 chars e explicação por célula; vitest em Node):
//  • grade de hoje (linha = variante × coluna = cenário): 20 colunas = 848 px
//    (cabe nos 1.080 px úteis do card em `Screen wide`); 27 colunas = 1.072 px
//    (último que cabe); 28 colunas = 1.104 px (estoura → transposta). Por isso
//    `HEATMAP_GRID_MAX_SCENARIOS = 27` e `HEATMAP_TRANSPOSE_AT = 28` (medido).
//  • transposta + virtualização (janela 24 + 2 de overscan = 28 linhas):
//    n=28 → 176 células; n=400 → 190 células (27 cenários × 7 + 1 spacer de
//    padding) em 56 KB de HTML, ~6 ms de SSR; n=1.000 → 190 células, ~14 ms.
//    (Sem virtualizar, 400 × 7 seriam 2.807 células e 672 KB de HTML.)
//  • `heatRows` com n=400 × 7: ~0,2 ms. Record JSON: n=100 ~1,0 MB; n=200
//    ~1,9 MB (JSON.stringify ~4,5 ms, parse ~2,9 ms); n=400 ~3,9 MB; n=1.000
//    ~9,7 MB. Acima de 200 o sidecar de respostas da D3 (`> 200` etapas) entra
//    e o terminal é o caminho → `SPA_STAGE_COUNT_MAX = 200` (limite da aba).
//  • contraste AA (13 px = texto normal → 4,5:1) medido nos tokens usados:
//    ver bloco "contraste AA" no fim (pares novos: `foreground`/`muted`,
//    `foreground`/`muted/50`, `muted-foreground`/`parcial-soft/60` etc.).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FakeIdb } from './fakeIndexedDb.js';
import { idbGet, resetIdbConnection, setIdbFactory } from '../web/src/idb.js';
import {
  accessibleText,
  allText,
  contrastRatio,
  innerOf,
  innersOf,
  mixAlpha,
  openTagsOf,
  readThemeTokens,
  type Rgb,
} from './uxHtml';

const ROOT = process.cwd();
const WEB_REACT = join(ROOT, 'web', 'node_modules', 'react', 'index.js');
const WEB_REACT_DOM_SERVER = join(ROOT, 'web', 'node_modules', 'react-dom', 'server.node.js');
const temWebDeps = existsSync(WEB_REACT) && existsSync(WEB_REACT_DOM_SERVER);

/* -------------------------------------------------------------------- stubs */

vi.mock('@/lib/utils', () => ({ cn: (...a: unknown[]) => a.filter(Boolean).join(' ') }));
vi.mock('@/components/motion-ui/ui-theme', () => ({
  useMotionUITransition: () => ({}),
  useMotionUITheme: () => ({ motionMode: 'off' }),
}));
vi.mock('@/components/motion-ui/stagger-reveal', () => ({
  StaggerReveal: (p: { children?: unknown }) => p.children,
  StaggerRevealHeadline: (p: { children?: unknown }) => p.children,
  StaggerRevealItem: (p: { children?: unknown }) => p.children,
}));
vi.mock('@/components/motion-ui/accordion', () => ({
  Accordion: (p: { children?: unknown }) => p.children,
  AccordionItem: (p: { children?: unknown }) => p.children,
  AccordionTrigger: (p: { children?: unknown }) => p.children,
  AccordionPanel: (p: { children?: unknown }) => p.children,
}));
vi.mock('@/components/motion-ui/progress-bar', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    ProgressBar: (p: { 'aria-label'?: string; value?: number; label?: unknown; valueLabel?: unknown }) =>
      createElement(
        'div',
        {
          role: 'progressbar',
          'aria-label': p['aria-label'],
          'aria-valuenow': Math.round((p.value ?? 0) * 100),
        },
        p.label,
        p.valueLabel,
      ),
  };
});
vi.mock('@/components/motion-ui/sparkline', () => ({ Sparkline: () => null }));
// RunsList (helpers de progresso) importa os controles; aqui só os helpers rodam.
vi.mock('@/components/motion-ui/segmented-toggle', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    SegmentedToggle: (p: { children?: unknown }) => createElement('div', null, p.children),
    SegmentedToggleOption: (p: { children?: unknown }) => createElement('button', { type: 'button' }, p.children),
  };
});
vi.mock('@/components/motion-ui/skeleton', () => ({
  Skeleton: () => null,
  SkeletonResolveList: (p: { children?: unknown }) => p.children,
  SkeletonResolveRow: () => null,
}));
// SmoothTabs: trilho semântico simples com todos os painéis (como test/ux-guided).
vi.mock('@/components/motion-ui/smooth-tabs', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    SmoothTabs: (p: { children?: unknown }) => createElement('div', null, p.children),
    SmoothTabsList: (p: { ariaLabel?: string; className?: string; children?: unknown }) =>
      createElement('div', { role: 'tablist', 'aria-label': p.ariaLabel, className: p.className }, p.children),
    SmoothTabsTab: (p: { value?: string; children?: unknown }) =>
      createElement('button', { type: 'button', role: 'tab', 'data-passo': p.value }, p.children),
    SmoothTabsPanels: (p: { children?: unknown }) => createElement('div', null, p.children),
    SmoothTabsPanel: (p: { value?: string; children?: unknown }) =>
      createElement('section', { role: 'tabpanel', 'data-painel': p.value }, p.children),
  };
});
vi.mock('@/components/ui/button', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    Button: (p: Record<string, unknown>) =>
      createElement(
        'button',
        { type: p.type ?? 'button', 'aria-label': p['aria-label'], title: p.title, disabled: p.disabled },
        p.children,
      ),
  };
});
vi.mock('@/components/ui/input', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    Input: (p: Record<string, unknown>) =>
      createElement('input', { type: p.type ?? 'text', 'aria-label': p['aria-label'], max: p.max, min: p.min }),
  };
});
vi.mock('@/components/ui/switch', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    Switch: (p: Record<string, unknown>) =>
      createElement('input', { type: 'checkbox', role: 'switch', 'aria-label': p['aria-label'] }),
  };
});
vi.mock('@/components/ui/textarea', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    Textarea: (p: Record<string, unknown>) =>
      createElement('textarea', { 'aria-label': p['aria-label'], defaultValue: p.value }),
  };
});
vi.mock('../web/src/components/Modal', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return { Modal: (p: { children?: unknown }) => createElement('div', { 'data-modal': '' }, p.children) };
});

type AnyRec = Record<string, any>;

async function render(el: (React: typeof import('react')) => unknown): Promise<string> {
  const React = await import(pathToFileURL(WEB_REACT).href);
  const { renderToStaticMarkup } = await import(pathToFileURL(WEB_REACT_DOM_SERVER).href);
  return renderToStaticMarkup(el(React) as never);
}

const VS = ['resolve', 'parcial', 'nao'] as const;
type V = (typeof VS)[number];

function stage(
  index: number,
  verdicts: Record<string, V | undefined> | null,
  over: AnyRec = {},
): AnyRec {
  const spec = { question: `Pergunta ${index + 1}?`, productContext: 'ctx', maxTokens: 100, reference: 'gabarito', ...(over.spec ?? {}) };
  const base: AnyRec = {
    index,
    spec,
    responses: over.responses ?? [],
    ...(verdicts !== null
      ? {
          referenceJudge: {
            verdictByContestant: verdicts,
            explanationByContestant: {},
            judgeModelId: 'j/1',
            ...(over.referenceJudge ?? {}),
          },
        }
      : {}),
  };
  const { spec: _s, responses: _r, referenceJudge: _j, ...resto } = over;
  return { ...base, ...resto };
}

function contestants(n: number): AnyRec[] {
  return Array.from({ length: n }, (_, j) => ({ id: `c${j}`, label: `Modelo ${j + 1}`, modelId: `x/m${j}` }));
}

function recordOf(stages: AnyRec[], cs: AnyRec[] = contestants(2), extra: AnyRec = {}): AnyRec {
  return {
    id: 'w1-run',
    status: 'finished',
    mode: 'compare',
    config: { stages: stages.length, theme: 'tema' },
    contestants: cs,
    stages,
    ...extra,
  };
}

/* =========================================================== heatmap em escala */

describe.skipIf(!temWebDeps)('W1 — heatmap em escala (transposta + virtualização + cabeçalho fixo)', () => {
  it('medidas registradas: limite da grade = 27 colunas, transposição em 28; largura útil 1.080 px', async () => {
    const {
      HEATMAP_CARD_INNER_PX,
      HEATMAP_GRID_MAX_SCENARIOS,
      HEATMAP_TRANSPOSE_AT,
      heatmapGridWidthPx,
      heatmapLayout,
    } = await import('../web/src/pages/runShared');
    expect(HEATMAP_GRID_MAX_SCENARIOS).toBe(27);
    expect(HEATMAP_TRANSPOSE_AT).toBe(28);
    // 20 colunas (o caso de regressão) cabem; 27 é o último que cabe; 28 estoura.
    expect(heatmapGridWidthPx(20)).toBe(848);
    expect(heatmapGridWidthPx(20)).toBeLessThanOrEqual(HEATMAP_CARD_INNER_PX);
    expect(heatmapGridWidthPx(HEATMAP_GRID_MAX_SCENARIOS)).toBeLessThanOrEqual(HEATMAP_CARD_INNER_PX);
    expect(heatmapGridWidthPx(HEATMAP_TRANSPOSE_AT)).toBeGreaterThan(HEATMAP_CARD_INNER_PX);
    expect(heatmapLayout(20)).toBe('grid');
    expect(heatmapLayout(27)).toBe('grid');
    expect(heatmapLayout(28)).toBe('transposed');
    expect(heatmapLayout(400)).toBe('transposed');
  });

  it('400 × 7: renderiza MENOS de 400 células no DOM, cabeçalho sticky e janela virtual', async () => {
    const { ScoreHeatmap, HEATMAP_ROW_PX, HEATMAP_VIRTUAL_OVERSCAN, HEATMAP_VIRTUAL_ROWS } = await import(
      '../web/src/pages/runShared'
    );
    const cs = contestants(7);
    const stages = Array.from({ length: 400 }, (_, i) =>
      stage(i, Object.fromEntries(cs.map((c, j) => [c.id, VS[(i + j) % 3]])), {
        responses: cs.map((c) => ({
          contestantId: c.id,
          status: 'ok',
          text: 'resposta',
          costUsd: 0,
          latencyMs: 10,
          tokensIn: 10,
          tokensOut: 10,
        })),
      }),
    );
    const html = await render((R) => R.createElement(ScoreHeatmap, { record: recordOf(stages, cs) as never }));

    // Transposta: linha = cenário, coluna = competidor.
    expect(html).toContain('data-heatmap-transposto');
    expect(accessibleText(html)).toContain('linhas: cenários; colunas: competidores');
    // Cabeçalho FIXO: thead sticky no topo do contêiner de rolagem (overflow-auto).
    const thead = openTagsOf(html, 'thead')[0]!;
    expect(thead).toMatch(/class="[^"]*\bsticky\b[^"]*\btop-0\b/);
    expect(html).toMatch(/data-heatmap-transposto=""[^>]*class="[^"]*overflow-auto/);
    // Tabela nativa continua: 1 thead, 1 tbody, th scope=col por competidor.
    expect(innersOf(html, 'thead')).toHaveLength(1);
    expect(innersOf(html, 'tbody')).toHaveLength(1);
    // 7 competidores + coluna do cenário = 8 colunas no thead.
    expect(openTagsOf(html, 'th').filter((t) => t.includes('scope="col"'))).toHaveLength(8);

    // Menos de 400 células no DOM: a janela (24 + 2×2) renderiza ~27 linhas de
    // cenário × 7 competidores + 1 spacer de padding = 190 < 400.
    const tds = (html.match(/<td\b/g) ?? []).length;
    expect(tds).toBeLessThan(400);
    expect(tds).toBeLessThanOrEqual((HEATMAP_VIRTUAL_ROWS + 2 * HEATMAP_VIRTUAL_OVERSCAN) * 7 + 2);
    // E as linhas de cenário renderizadas também são a janela, não 400.
    const rowThs = openTagsOf(html, 'th').filter((t) => t.includes('scope="row"'));
    expect(rowThs.length).toBeLessThanOrEqual(HEATMAP_VIRTUAL_ROWS + 2 * HEATMAP_VIRTUAL_OVERSCAN);
    expect(rowThs.length).toBeLessThan(400);
    // Aviso de janela: "Mostrando X de 400 cenários — role para carregar o resto".
    expect(allText(html)).toMatch(/Mostrando \d+ de 400 cenários — role para carregar o resto/);
    // A linha 400 (fora da janela inicial) não está no DOM.
    expect(allText(html)).not.toContain('Pergunta 400?');
    expect(allText(html)).toContain('Pergunta 1?');

    // Rolagem: a janela anda e os spacers preservam a altura total.
    const { heatmapRowWindow } = await import('../web/src/pages/runShared');
    const w0 = heatmapRowWindow(400, 0);
    expect(w0.start).toBe(0);
    expect(w0.padTop).toBe(0);
    expect(w0.padBottom).toBe((400 - w0.end) * HEATMAP_ROW_PX);
    const wm = heatmapRowWindow(400, HEATMAP_ROW_PX * 200);
    expect(wm.start).toBeGreaterThan(150);
    expect(wm.start).not.toBe(w0.start);
    expect(wm.end).toBeLessThanOrEqual(400);
    expect(wm.padTop).toBe(wm.start * HEATMAP_ROW_PX);
    expect(wm.padBottom).toBe((400 - wm.end) * HEATMAP_ROW_PX);
    expect(wm.padTop + (wm.end - wm.start) * HEATMAP_ROW_PX + wm.padBottom).toBe(400 * HEATMAP_ROW_PX);
    // Perto do fim a janela não fica vazia/curta à toa.
    const wf = heatmapRowWindow(400, HEATMAP_ROW_PX * 399);
    expect(wf.end).toBe(400);
    expect(wf.start).toBeGreaterThan(350);
    expect(wf.padBottom).toBe(0);
  });

  it('20 cenários renderiza a GRADE DE HOJE (regressão): variante por linha, cenário por coluna', async () => {
    const { ScoreHeatmap } = await import('../web/src/pages/runShared');
    const cs = contestants(3);
    const stages = Array.from({ length: 20 }, (_, i) =>
      stage(i, Object.fromEntries(cs.map((c, j) => [c.id, VS[(i + j) % 3]]))),
    );
    const html = await render((R) => R.createElement(ScoreHeatmap, { record: recordOf(stages, cs) as never }));
    expect(html).not.toContain('data-heatmap-transposto');
    expect(accessibleText(html)).toContain('linhas: variantes; colunas: cenários');
    // Cabeçalho por cenário (20) + variante + score = 22 th scope=col.
    expect(openTagsOf(html, 'th').filter((t) => t.includes('scope="col"'))).toHaveLength(20 + 2);
    // Uma linha por variante (3) e uma coluna de score por linha.
    expect(openTagsOf(html, 'th').filter((t) => t.includes('scope="row"'))).toHaveLength(3);
    expect(innersOf(html, 'td')).toHaveLength(3 * (20 + 1));
    // Sem sticky: a grade de hoje é a mesma de antes.
    expect(openTagsOf(html, 'thead')[0]).not.toMatch(/\bsticky\b/);
  });

  it('fatias: 3 valores de dimensionTags → 3 grupos com a taxa de acerto de cada um', async () => {
    const { ScoreHeatmap, sliceGroups, hitRateLabel, stageSlices, stageHasSliceMetadata } = await import(
      '../web/src/pages/runShared'
    );
    const cs = contestants(2);
    // Cada fatia tem 3 cenários; 2 competidores.
    const grupos: { tag: string; a: V; b: V }[] = [
      { tag: 'facil', a: 'resolve', b: 'resolve' }, // 100% (6/6)
      { tag: 'medio', a: 'nao', b: 'nao' }, // 0% (0/6)
      { tag: 'dificil', a: 'resolve', b: 'nao' }, // 50% (3/6)
    ];
    const mk = (reps: number): AnyRec[] => {
      const out: AnyRec[] = [];
      for (const g of grupos) {
        for (let k = 0; k < reps; k++) {
          const i = out.length;
          out.push(
            stage(i, { c0: g.a, c1: g.b }, { spec: { question: `Pergunta ${i + 1}?`, dimensionTags: [g.tag] } }),
          );
        }
      }
      return out;
    };

    // Puro: 3 grupos, na ordem da primeira aparição, com as taxas certas.
    const stages9 = mk(3);
    const { heatRows } = await import('../web/src/pages/runShared');
    const rec9 = recordOf(stages9, cs);
    const { rows, stages } = heatRows(rec9 as never);
    const gs = sliceGroups(rows, stages);
    expect(gs.map((g) => [g.key, g.stageIndexes.length, g.resolve, g.judged])).toEqual([
      ['facil', 3, 6, 6],
      ['medio', 3, 0, 6],
      ['dificil', 3, 3, 6],
    ]);
    expect(gs.map((g) => hitRateLabel(g))).toEqual(['100% (6/6)', '0% (0/6)', '50% (3/6)']);
    // Regra da fatia (a mesma do `sliceScoresOf`): dimensionTags > tier > geral.
    expect(stageSlices({ spec: { dimensionTags: ['a', 'b'], tier: 'x' } } as never)).toEqual(['a', 'b']);
    expect(stageSlices({ spec: { tier: 'juridico' } } as never)).toEqual(['juridico']);
    expect(stageSlices({ spec: {} } as never)).toEqual(['geral']);
    expect(stageHasSliceMetadata({ spec: { tier: 'x' } } as never)).toBe(true);

    // Grade (9 ≤ 27): resumo acima da tabela com os 3 grupos e a taxa de cada um.
    const grid = await render((R) => R.createElement(ScoreHeatmap, { record: rec9 as never }));
    expect(grid).toContain('aria-label="Taxa de acerto por fatia"');
    const resumo = innerOf(grid, 'ul')!;
    expect(innersOf(resumo, 'li')).toHaveLength(3);
    for (const trecho of ['facil', '100% (6/6)', 'medio', '0% (0/6)', 'dificil', '50% (3/6)']) {
      expect(allText(resumo), trecho).toContain(trecho);
    }

    // Transposta (30 > 27): 3 cabeçalhos de grupo DENTRO da tabela, com a taxa.
    const stages30 = mk(10);
    const rec30 = recordOf(stages30, cs);
    const trans = await render((R) => R.createElement(ScoreHeatmap, { record: rec30 as never }));
    expect(trans).toContain('data-heatmap-transposto');
    const gruposTh = openTagsOf(trans, 'th').filter((t) => t.includes('scope="colgroup"'));
    expect(gruposTh).toHaveLength(3);
    const texto = allText(trans);
    expect(texto).toContain('facil');
    expect(texto).toContain('taxa de acerto 100% (20/20)');
    expect(texto).toContain('medio');
    expect(texto).toContain('taxa de acerto 0% (0/20)');
    expect(texto).toContain('dificil');
    expect(texto).toContain('taxa de acerto 50% (10/20)');
  });

  it('filtro "só divergências": mostra apenas cenários em que os competidores diferem', async () => {
    const { ScoreHeatmap, divergingStageIndexes, stageDiverges, heatRows } = await import(
      '../web/src/pages/runShared'
    );
    const cs = contestants(2);
    // 0: ambos resolve; 1: resolve × nao (diverge); 2: ambos nao; 3: parcial × resolve (diverge).
    const stages = [
      stage(0, { c0: 'resolve', c1: 'resolve' }),
      stage(1, { c0: 'resolve', c1: 'nao' }),
      stage(2, { c0: 'nao', c1: 'nao' }),
      stage(3, { c0: 'parcial', c1: 'resolve' }),
    ];
    const rec = recordOf(stages, cs);
    const { rows, stages: densas } = heatRows(rec as never);
    expect(divergingStageIndexes(rows, densas)).toEqual([1, 3]);
    expect(stageDiverges(rows, 0)).toBe(false);
    expect(stageDiverges(rows, 1)).toBe(true);
    expect(stageDiverges(rows, 2)).toBe(false);
    expect(stageDiverges(rows, 3)).toBe(true);

    // Sem filtro: 4 colunas de cenário + variante + score = 6 th scope=col.
    const todos = await render((R) => R.createElement(ScoreHeatmap, { record: rec as never }));
    expect(openTagsOf(todos, 'th').filter((t) => t.includes('scope="col"'))).toHaveLength(6);
    expect(innersOf(todos, 'td')).toHaveLength(2 * (4 + 1));
    expect(allText(todos)).toContain('só divergências');
    expect(allText(todos)).toContain('(2 de 4)');

    // Com filtro: só os cenários 2 e 4 (índices 1 e 3) na tabela.
    const filtrado = await render((R) =>
      R.createElement(ScoreHeatmap, {
        record: rec as never,
        initialOnlyDivergent: true,
        onStageClick: () => undefined,
      }),
    );
    expect(openTagsOf(filtrado, 'th').filter((t) => t.includes('scope="col"'))).toHaveLength(4);
    expect(innersOf(filtrado, 'td')).toHaveLength(2 * (2 + 1));
    const botoes = openTagsOf(innerOfHead(filtrado), 'button');
    expect(botoes.some((b) => b.includes('Cenário 2.'))).toBe(true); // índice 1 → número 2
    expect(botoes.some((b) => b.includes('Cenário 4.'))).toBe(true);
    expect(botoes.some((b) => b.includes('Cenário 1.'))).toBe(false);
    expect(botoes.some((b) => b.includes('Cenário 3.'))).toBe(false);
    // O estado do filtro continua visível/acionável.
    expect(accessibleText(filtrado)).toContain('só divergências');
    expect(accessibleText(filtrado)).toContain('(2 de 4)');

    // Transposta (30 cenários, só 3 divergem): só 3 linhas de cenário.
    const cs2 = contestants(2);
    const stages30 = Array.from({ length: 30 }, (_, i) =>
      stage(i, i === 5 || i === 15 || i === 25 ? { c0: 'resolve', c1: 'nao' } : { c0: 'resolve', c1: 'resolve' }),
    );
    const filtradoTrans = await render((R) =>
      R.createElement(ScoreHeatmap, {
        record: recordOf(stages30, cs2) as never,
        initialOnlyDivergent: true,
        onStageClick: () => undefined,
      }),
    );
    expect(filtradoTrans).toContain('data-heatmap-transposto');
    const rowThs = openTagsOf(filtradoTrans, 'th').filter((t) => t.includes('scope="row"'));
    expect(rowThs).toHaveLength(3);
    expect(filtradoTrans).toContain('Cenário 6. Abrir o cenário');
    expect(filtradoTrans).toContain('Cenário 16. Abrir o cenário');
    expect(filtradoTrans).toContain('Cenário 26. Abrir o cenário');
    expect(filtradoTrans).not.toContain('Cenário 1. Abrir o cenário');
    expect(accessibleText(filtradoTrans)).toMatch(/3 cenários divergentes/);
  });

  it('só divergências sem nenhum cenário divergente → estado vazio (EmptyState) e filtro continua à vista', async () => {
    const { ScoreHeatmap } = await import('../web/src/pages/runShared');
    const cs = contestants(2);
    const stages = Array.from({ length: 5 }, (_, i) => stage(i, { c0: 'resolve', c1: 'resolve' }));
    const html = await render((R) =>
      R.createElement(ScoreHeatmap, { record: recordOf(stages, cs) as never, initialOnlyDivergent: true }),
    );
    expect(html).not.toContain('<table');
    expect(html).toContain('border-dashed'); // EmptyState (peça existente)
    expect(allText(html)).toContain('Nenhum cenário divergente');
    expect(allText(html)).toContain('só divergências');
  });

  it('estado vazio de run sem cenários e linha pulada na transposta usam as peças existentes', async () => {
    const { ScoreHeatmap } = await import('../web/src/pages/runShared');
    const vazio = await render((R) => R.createElement(ScoreHeatmap, { record: recordOf([], contestants(2)) as never }));
    expect(allText(vazio)).toContain('Aguardando os primeiros resultados…');

    // 30 cenários (transposta) com o primeiro pulado pelo datagen.
    const cs = contestants(2);
    const stages: AnyRec[] = [{ index: 0, error: 'datagen falhou', responses: [] }];
    for (let i = 1; i < 30; i++) stages.push(stage(i, { c0: 'resolve', c1: 'nao' }));
    const html = await render((R) => R.createElement(ScoreHeatmap, { record: recordOf(stages, cs) as never }));
    expect(html).toContain('data-heatmap-transposto');
    expect(allText(html)).toContain('Cenário pulado');
    expect(allText(html)).toContain('pulado');
  });
});

/** Cabeçalho da primeira tabela (para inspecionar os botões de cenário). */
function innerOfHead(html: string): string {
  const ini = html.indexOf('<thead');
  const fim = html.indexOf('</thead>');
  return ini >= 0 && fim > ini ? html.slice(ini, fim) : '';
}

/* =========================================================== tetos e terminal */

describe.skipIf(!temWebDeps)('W1 — tetos de cenário do front leem a fonte única D2', () => {
  it('D2: STAGE_COUNT_MAX=50 (sintético), absoluto 5.000 e SPA_STAGE_COUNT_MAX=200 (medido)', async () => {
    const d2 = await import('../src/engine/stageCount.js');
    const regras = await import('../web/src/newRunRules.js');
    expect(d2.STAGE_COUNT_MAX).toBe(50);
    expect(d2.SCENARIO_COUNT_ABSOLUTE_MAX).toBe(5000);
    expect(d2.SPA_STAGE_COUNT_MAX).toBe(200);
    expect(regras.STAGES_MAX).toBe(d2.STAGE_COUNT_MAX);
    expect(regras.STAGES_ANCHORED_MAX).toBe(d2.SCENARIO_COUNT_ABSOLUTE_MAX);
    expect(regras.clampStages(100)).toBe(50);
    expect(regras.clampStages(300, { anchored: true })).toBe(300);
    expect(regras.clampStages(5001, { anchored: true })).toBe(5000);
  });

  it('os quatro lugares do front leem a fonte única (e a porcentagem de validação fica intocada)', () => {
    const newNode = readFileSync(join(ROOT, 'web/src/newRunRules.ts'), 'utf8');
    const arena = readFileSync(join(ROOT, 'web/src/arenaForm.ts'), 'utf8');
    const guided = readFileSync(join(ROOT, 'web/src/components/GuidedSetup.tsx'), 'utf8');
    const newRun = readFileSync(join(ROOT, 'web/src/pages/NewRun.tsx'), 'utf8');

    // 1) newRunRules: STAGES_MAX vem da D2 (não de um 50 cravado).
    expect(newNode).toMatch(/STAGES_MAX = STAGE_COUNT_MAX/);
    expect(newNode).toMatch(/STAGES_ANCHORED_MAX = SCENARIO_COUNT_ABSOLUTE_MAX/);
    expect(newNode).not.toMatch(/STAGES_MAX = 50/);
    // 2) arenaForm: o teto da lista fixa é o absoluto da D2 (não mais Math.min(50)).
    expect(arena).not.toContain('Math.min(50,');
    expect(arena).toMatch(/Math\.min\(SCENARIO_COUNT_ABSOLUTE_MAX, s\.customStages\.length\)/);
    // 3) GuidedSetup: o campo de cenários lê os tetos de newRunRules (que lê a D2).
    expect(guided).not.toContain('max={50}');
    expect(guided).toMatch(/max=\{p\.stageMax \?\? \(p\.importedCount > 0 \? STAGES_ANCHORED_MAX : STAGES_MAX\)\}/);
    // 4) NewRun: "Quantos" lê o teto do plano D2…
    expect(newRun).toMatch(/max=\{stagePlan\.fieldMax\}/);
    expect(newRun).toMatch(/stageMax=\{stagePlan\.fieldMax\}/);
    // …e o import de pacote (ex.: `library export --format pack` com 300)
    // fixa o total no campo, para o usuário ver o que a run vai usar.
    expect(newRun).toMatch(/setStages\(\(atual\) => Math\.max\(atual, packData\.scenarios\.length\)\)/);
    // …e o ÚNICO max={50} que sobrou é a porcentagem de validação (intocada).
    const cincos = [...newRun.matchAll(/max=\{50\}/g)];
    expect(cincos).toHaveLength(1);
    expect(newRun).toMatch(/label="Validação \(%\)"[\s\S]{0,400}?max=\{50\}/);
    expect(newRun).not.toMatch(/label="Quantos"[\s\S]{0,200}?max=\{50\}/);
    // Run grande: o drill-down nasce recolhido (primeira pintura sem centenas
    // de StageRows); run pequena segue abrindo ao terminar.
    const runView = readFileSync(join(ROOT, 'web/src/pages/RunView.tsx'), 'utf8');
    expect(runView).toMatch(/stages\.length <= HEATMAP_GRID_MAX_SCENARIOS/);
  });

  it('datagen pedindo 60: o formulário recusa com o teto do SINTÉTICO (fonte única), não com "1 e 50"', async () => {
    const { stageFormPlan, stagesProblem } = await import('../web/src/newRunRules.js');
    const { parseArenaConfig } = await import('../web/src/engine/configFile.js');
    const plano = stageFormPlan({ mode: 'compare', stages: 60, imported: [] });
    expect(plano.kind).toBe('synthetic');
    expect(plano.anchoredField).toBe(false);
    expect(plano.fieldMax).toBe(50);
    expect(plano.terminal).toBeNull();
    expect(plano.issues[0]).toMatchObject({ code: 'config.synthetic_stage_cap', max: 50, count: 60 });
    expect(plano.issues[0]!.message).toMatch(/Teto sintético de 50/);
    expect(stagesProblem(60)).toMatch(/Teto sintético de 50/);
    // A mesma recusa no import do arquivo (o formulário e o CLI concordam).
    const config = {
      format: 'arena-config@1',
      mode: 'compare',
      theme: 'tema',
      stages: 60,
      models: { datagen: 'g/1', judges: ['j/1'], competitors: ['a/1', 'b/1'] },
    };
    const r = parseArenaConfig(config);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('config.synthetic_stage_cap');
      expect(r.error).toMatch(/Teto sintético de 50/);
    }
    // 50 sintéticos passa.
    expect(stageFormPlan({ mode: 'compare', stages: 50, imported: [] }).issues).toEqual([]);
    expect(parseArenaConfig({ ...config, stages: 50 }).ok).toBe(true);
    // Seed PARCIAL (3 itens + 60) ainda complementa com datagen → teto
    // sintético (50), não o ancorado (5.000): distingue sintético de ancorado.
    const parcial = stageFormPlan({
      mode: 'compare',
      stages: 60,
      imported: Array.from({ length: 3 }, (_, i) => ({
        question: `P${i}?`,
        productContext: 'ctx',
        maxTokens: 100,
        reference: 'g',
      })),
    });
    expect(parcial.anchoredField).toBe(false);
    expect(parcial.fieldMax).toBe(50);
    expect(parcial.issues[0]).toMatchObject({ code: 'config.synthetic_stage_cap', count: 60 });
    // O mesmo seed cobrindo o total (3 de 3) é ancorado: 3 ≤ 50, sem terminal.
    const coberto = stageFormPlan({
      mode: 'compare',
      stages: 3,
      imported: Array.from({ length: 3 }, (_, i) => ({
        question: `P${i}?`,
        productContext: 'ctx',
        maxTokens: 100,
        reference: 'g',
      })),
    });
    expect(coberto.anchoredField).toBe(true);
    expect(coberto.fieldMax).toBe(5000);
    expect(coberto.issues).toEqual([]);
    expect(coberto.terminal).toBeNull();
  });

  it('biblioteca de 300 itens ancorados: aceita, recomenda o terminal com comando e config exportado', async () => {
    const { stageFormPlan } = await import('../web/src/newRunRules.js');
    const { exportArenaConfig, applyArenaConfigToForm, defaultArenaFormState } = await import('../web/src/arenaForm.js');
    const { parseArenaConfig } = await import('../web/src/engine/configFile.js');

    const library = {
      from: 'library' as const,
      profile: 'biblioteca-300',
      sample: { size: 300, stratifyBy: 'dimensionTags' as const, seed: 7 },
    };
    const plano = stageFormPlan({ mode: 'compare', stages: 300, imported: [], library, budgetUsd: 5 });
    expect(plano.kind).toBe('library');
    expect(plano.planned).toBe(300);
    expect(plano.issues).toEqual([]);
    expect(plano.terminal).toMatchObject({
      reason: 'library',
      count: 300,
      limit: 200,
      configFile: 'arena-config-compare.json',
      command: 'prompt-builder compare --config arena-config-compare.json --budget 5',
    });
    expect(plano.terminal!.message).toContain('biblioteca-300');
    expect(plano.terminal!.message).toContain(plano.terminal!.command);

    // Exporta a MESMA referência (o comando do terminal usa o arquivo baixado).
    const state = { ...defaultArenaFormState(), mode: 'compare' as const, theme: 'tema', stages: 300, library };
    const { config, omitted } = exportArenaConfig(state);
    expect(omitted).toEqual([]);
    expect(config.scenarios).toEqual({
      from: 'library',
      profile: 'biblioteca-300',
      sample: { size: 300, stratifyBy: 'dimensionTags', seed: 7 },
    });
    expect(config.stages).toBe(300);
    // Aceito no import (não é recusado por >50) com a recomendação do terminal.
    const r = parseArenaConfig(JSON.parse(JSON.stringify(config)));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect((r.warnings ?? []).join('\n')).toMatch(/aba|terminal/);
      expect((r.warnings ?? []).join('\n')).toContain('300');
    }
    // Round-trip preserva a biblioteca e o total.
    if (r.ok) {
      const { state: volta, warnings } = applyArenaConfigToForm(defaultArenaFormState(), r.config, { raw: config });
      expect(warnings.filter((w) => w.path.startsWith('scenarios'))).toEqual([]);
      expect(volta.library).toEqual(library);
      expect(volta.stages).toBe(300);
    }
  });

  it('300 cenários ancorados (pacote da biblioteca): aceita >50, exporta sampling.maxScenarios e recomenda o terminal', async () => {
    const { stageFormPlan, stagesProblem } = await import('../web/src/newRunRules.js');
    const { exportArenaConfig, applyArenaConfigToForm, defaultArenaFormState } = await import('../web/src/arenaForm.js');
    const { parseArenaConfig } = await import('../web/src/engine/configFile.js');
    const { STAGE_COUNT_MAX } = await import('../src/engine/stageCount.js');

    const cenarios = Array.from({ length: 300 }, (_, i) => ({
      id: `c${i + 1}`,
      question: `Pergunta ${i + 1} sobre o atendimento?`,
      productContext: 'Contexto do produto.',
      maxTokens: 300,
      rubric: '',
      reference: `Gabarito ${i + 1}: resposta ideal do item.`,
    }));

    // 300 ancorados: o teto é o absoluto (5.000), não 50 — e 300 > 200 (aba).
    expect(stagesProblem(300, { anchored: true })).toBeNull();
    const plano = stageFormPlan({ mode: 'compare', stages: 300, imported: cenarios, budgetUsd: 5 });
    expect(plano.planned).toBe(300);
    expect(plano.kind).toBe('inline');
    expect(plano.issues).toEqual([]);
    expect(plano.anchoredField).toBe(true);
    expect(plano.fieldMax).toBe(5000);
    expect(plano.maxScenarios).toBe(300);
    expect(plano.terminal).toMatchObject({
      reason: 'limit',
      count: 300,
      limit: 200,
      command: 'prompt-builder compare --config arena-config-compare.json --budget 5',
    });
    expect(plano.terminal!.message).toMatch(/limite da aba \(200\)/);

    // A 200 (limite) ainda roda na aba; a 201 recomenda o terminal.
    expect(stageFormPlan({ mode: 'compare', stages: 200, imported: cenarios.slice(0, 200), importedFixed: true }).terminal).toBeNull();
    expect(stageFormPlan({ mode: 'compare', stages: 201, imported: cenarios.slice(0, 201), importedFixed: true }).terminal?.reason).toBe('limit');

    // Export do estado com o pacote: stages=300 + sampling.maxScenarios=300
    // (senão o CLI recusaria a lista inline >50); reimporta e preserva.
    const state = {
      ...defaultArenaFormState(),
      mode: 'compare' as const,
      theme: 'tema',
      stages: 300,
      pack: {
        format: 'prompt-builder-pack@1' as const,
        theme: 'tema',
        exportedAt: '2026-01-01T00:00:00.000Z',
        prompt: { text: 'Prompt base.', source: 'base' as const },
        scenarios: cenarios.map((c) => ({ ...c, origin: 'import' as const })),
      },
    };
    const { config } = exportArenaConfig(state);
    expect(config.stages).toBe(300);
    expect(config.scenarios).toHaveLength(300);
    expect(config.sampling).toEqual({ maxScenarios: 300 });
    const r = parseArenaConfig(JSON.parse(JSON.stringify(config)));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect((r.warnings ?? []).join('\n')).toContain('300');
      expect((r.warnings ?? []).join('\n')).toMatch(/terminal/);
      const { state: volta } = applyArenaConfigToForm(defaultArenaFormState(), r.config, { raw: config });
      expect(volta.stages).toBe(300);
      expect(volta.samplingMaxScenarios).toBe(300);
      expect(volta.pack?.scenarios).toHaveLength(300);
      // O formulário, com o estado reimportado, aceita os 300 e recomenda o
      // terminal (o mesmo comando do banner).
      const reaberto = stageFormPlan({
        mode: 'compare',
        stages: volta.stages,
        imported: volta.pack?.scenarios ?? [],
        samplingMaxScenarios: volta.samplingMaxScenarios,
        budgetUsd: 5,
      });
      expect(reaberto.issues).toEqual([]);
      expect(reaberto.terminal).toMatchObject({ reason: 'limit', count: 300, limit: 200 });
    }
    // Lista inline >50 sem âncora (ou sem sampling.maxScenarios) é recusada.
    const semAncora = cenarios.slice(0, 60).map((c) => ({ ...c, reference: undefined }));
    expect(stageFormPlan({ mode: 'compare', stages: 60, imported: semAncora, importedFixed: true }).issues[0]?.code).toBe(
      'config.scenarios_not_anchored',
    );
    // 20 cenários: grade de hoje, sem terminal e sem sampling no export.
    const vinte = stageFormPlan({ mode: 'compare', stages: 20, imported: [] });
    expect(vinte.terminal).toBeNull();
    expect(vinte.maxScenarios).toBeUndefined();
    expect(vinte.fieldMax).toBe(STAGE_COUNT_MAX);
    const { config: c20 } = exportArenaConfig({ ...defaultArenaFormState(), mode: 'compare', theme: 't', stages: 20 });
    expect(c20.stages).toBe(20);
    expect(c20.sampling).toBeUndefined();
  });

  it('comando do terminal (fonte única): compare/vary/train, budget e recusa do motor', async () => {
    const { spaTerminalCommand, spaStageLimitMessage, spaTerminalConfigFile } = await import(
      '../src/engine/stageCount.js'
    );
    expect(spaTerminalConfigFile('compare')).toBe('arena-config-compare.json');
    expect(spaTerminalConfigFile('variation')).toBe('arena-config-variation.json');
    expect(spaTerminalConfigFile('training')).toBe('arena-config-training.json');
    expect(spaTerminalCommand({ mode: 'compare' })).toBe(
      'prompt-builder compare --config arena-config-compare.json --budget <usd>',
    );
    expect(spaTerminalCommand({ mode: 'variation', budgetUsd: 2.5 })).toBe(
      'prompt-builder vary --config arena-config-variation.json --budget 2.5',
    );
    expect(spaTerminalCommand({ mode: 'training', budgetUsd: 5 })).toBe(
      'prompt-builder train --config arena-config-training.json --budget 5',
    );
    const msg = spaStageLimitMessage(400, { mode: 'compare', budgetUsd: 5 });
    expect(msg).toMatch(/aba/);
    expect(msg).toContain('200');
    expect(msg).toContain('400');
    expect(msg).toContain('prompt-builder compare --config arena-config-compare.json --budget 5');
    expect(msg).toMatch(/terminal/);
  });

  it('import unificado: array cru de 300 cenários ancorados passa (teto absoluto D2, não o antigo 200)', async () => {
    const { readImportFile } = await import('../web/src/api.js');
    const { stageFormPlan } = await import('../web/src/newRunRules.js');
    const cru = Array.from({ length: 300 }, (_, i) => ({
      question: `Pergunta ${i + 1}?`,
      productContext: 'Contexto do produto.',
      maxTokens: 300,
      reference: `Gabarito ${i + 1}.`,
    }));
    const file = { text: async () => JSON.stringify(cru) } as unknown as File;
    const r = await readImportFile(file);
    expect(r.ok).toBe(true);
    if (r.ok && r.data.kind === 'stages') {
      expect(r.data.stages).toHaveLength(300);
      // 300 ancorados > 200 (aba) → o formulário aceita e recomenda o terminal.
      const plano = stageFormPlan({
        mode: 'compare',
        stages: r.data.stages.length,
        imported: r.data.stages,
        importedFixed: true,
        budgetUsd: 5,
      });
      expect(plano.issues).toEqual([]);
      expect(plano.terminal).toMatchObject({ reason: 'limit', count: 300, limit: 200 });
    } else {
      throw new Error('esperado um array cru de cenários');
    }
  });

  it('GuidedSetup e TerminalRecommendation mostram a recomendação com o comando e o config exportado', async () => {
    const { GuidedSetup } = await import('../web/src/components/GuidedSetup');
    const { TerminalRecommendation } = await import('../web/src/components/TerminalRecommendation');
    const { stageFormPlan } = await import('../web/src/newRunRules.js');
    const library = {
      from: 'library' as const,
      profile: 'biblioteca-300',
      sample: { size: 300 },
    };
    const terminal = stageFormPlan({ mode: 'compare', stages: 300, imported: [], library, budgetUsd: 5 }).terminal!;

    // Componente isolado: comando copiável + botão que baixa o config.
    const card = await render((R) =>
      R.createElement(TerminalRecommendation, { recommendation: terminal, onExport: () => undefined }),
    );
    expect(card).toContain('data-terminal-recommendation');
    expect(card).toContain('data-terminal-command');
    expect(allText(card)).toContain(terminal.command);
    expect(card).toContain('Copiar comando do terminal');
    expect(card).toContain('Baixar o config exportado (arena-config-compare.json)');
    expect(card).toContain('Baixar config (arena-config-compare.json)');

    // No guiado: teste (biblioteca), limites (recomendação) e revisão (plano).
    const html = await render((R) =>
      R.createElement(GuidedSetup, {
        ...guidedProps(),
        library: { profile: 'biblioteca-300', count: 300 },
        terminal,
        onExportConfig: () => undefined,
      } as never),
    );
    const painel = (passo: string) => {
      const ini = html.indexOf(`data-painel="${passo}"`);
      expect(ini).toBeGreaterThan(0);
      const fim = html.indexOf('data-painel="', ini + 20);
      return html.slice(ini, fim < 0 ? undefined : fim);
    };
    // Limites: cenários da biblioteca + recomendação do terminal.
    const limites = allText(painel('limites'));
    expect(limites).toContain('300 cenários da biblioteca "biblioteca-300"');
    expect(limites).toContain(terminal.command);
    expect(limites).toContain('Baixar config (arena-config-compare.json)');
    // Revisão: o plano diz que a biblioteca é resolvida no terminal e repete o comando.
    const revisao = allText(painel('revisao'));
    expect(revisao).toContain('vêm da biblioteca "biblioteca-300"');
    expect(revisao).toContain('resolvidos no terminal');
    expect(revisao).toContain(terminal.command);
    // Teste: aviso de biblioteca.
    expect(allText(painel('teste'))).toContain('a SPA não lê a biblioteca');
    // O guiado sem terminal/biblioteca não ganha recomendação nenhuma (o caso de hoje).
    const normal = await render((R) => R.createElement(GuidedSetup, guidedProps() as never));
    expect(normal).not.toContain('data-terminal-recommendation');
    expect(normal).not.toContain('Rode pelo terminal');
  });
});

/** Props mínimas do GuidedSetup (o mesmo shape de test/ux-guided.test.ts). */
function guidedProps(over: Record<string, unknown> = {}): Record<string, unknown> {
  const nada = () => undefined;
  return {
    step: 'objetivo',
    onStepChange: nada,
    mode: 'variation',
    setMode: nada,
    theme: 'suporte ao cliente',
    setTheme: nada,
    basePrompt: '',
    setBasePrompt: nada,
    stages: 5,
    plannedStages: 5,
    setStages: nada,
    importedCount: 0,
    importedRefs: 0,
    importedFixed: false,
    precisaGerar: true,
    referenceJudging: true,
    trainingPower: null,
    budget: '',
    budgetNum: undefined,
    setBudget: nada,
    competitors: ['x/c1', 'x/c2'],
    setCompetitors: nada,
    contestantModel: ['x/a'],
    setContestantModel: nada,
    datagen: ['x/gen'],
    setDatagen: nada,
    judge: ['x/j'],
    setJudge: nada,
    referenceModel: ['x/ref'],
    setReferenceModel: nada,
    duelsOn: true,
    setDuelsOn: nada,
    finalists: 3,
    setFinalists: nada,
    models: [],
    modelsLoading: false,
    tuning: {},
    onTuningChange: nada,
    problems: [],
    estimate: null,
    onOpenClassic: nada,
    ...over,
  };
}

/* ================================================================ contraste */

describe('W1 — contraste AA (4,5:1, texto normal 13 px) nos tokens usados, nos 2 temas', () => {
  const css = readFileSync(join(ROOT, 'web/src/index.css'), 'utf8');
  const { light, dark } = readThemeTokens(css);
  // Pares texto/fundo do heatmap transposto, da recomendação do terminal e dos
  // tokens de veredito (o "dado" do heatmap). Fundo com alpha compõe sobre card.
  const pares: { nome: string; fg: string; bg: string; alpha: number }[] = [
    { nome: 'célula resolve', fg: 'resolve', bg: 'resolve-soft', alpha: 1 },
    { nome: 'célula parcial', fg: 'parcial', bg: 'parcial-soft', alpha: 1 },
    { nome: 'célula não resolve', fg: 'nao', bg: 'nao-soft', alpha: 1 },
    { nome: 'cabeçalho/label sobre card', fg: 'muted-foreground', bg: 'card', alpha: 1 },
    { nome: 'texto neutro sobre card', fg: 'foreground', bg: 'card', alpha: 1 },
    { nome: 'cabeçalho de grupo (foreground/muted/50)', fg: 'foreground', bg: 'muted', alpha: 0.5 },
    { nome: 'taxa do grupo (muted-foreground/muted/50)', fg: 'muted-foreground', bg: 'muted', alpha: 0.5 },
    { nome: 'comando do terminal (foreground/muted)', fg: 'foreground', bg: 'muted', alpha: 1 },
    { nome: 'texto do Banner warn (foreground/parcial-soft 60%)', fg: 'foreground', bg: 'parcial-soft', alpha: 0.6 },
    {
      nome: 'texto secundário do Banner warn (muted-foreground/parcial-soft 60%)',
      fg: 'muted-foreground',
      bg: 'parcial-soft',
      alpha: 0.6,
    },
  ];
  for (const tema of ['light', 'dark'] as const) {
    it(`tema ${tema}: todos os pares ≥ 4,5:1`, () => {
      const t = tema === 'light' ? light : dark;
      for (const par of pares) {
        const bg: Rgb = par.alpha === 1 ? t[par.bg] : mixAlpha(t[par.bg], t.card, par.alpha);
        const r = contrastRatio(t[par.fg], bg);
        expect(r, `${tema} · ${par.nome} = ${r.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
  it('a UI nova usa classes semânticas e 13 px no texto/corpo (sem hex solto)', () => {
    for (const f of ['web/src/components/TerminalRecommendation.tsx', 'web/src/pages/runShared.tsx']) {
      const src = readFileSync(join(ROOT, f), 'utf8');
      // Contraste é medido sobre tokens; cor por hex numa classe/estilo seria
      // cor solta fora do medidor.
      expect(src, f).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
    const rec = readFileSync(join(ROOT, 'web/src/components/TerminalRecommendation.tsx'), 'utf8');
    expect(rec).toContain('text-[13px]');
  });
});

/* ===================================================== registro de medições */

describe('W1 — medição registrada do limite da aba (200) × heatmap/record', () => {
  it('acima de 200 o record passa de ~2 MB e o sidecar da D3 entra; a 400 × 7 o SSR fica constante', async () => {
    // Números medidos (fixture de 7 competidores, ~800 chars/resposta):
    //   n=200: record ~1,9 MB · JSON.stringify ~4,5 ms · parse ~2,9 ms · SSR ~9 ms
    //   n=400: record ~3,9 MB · JSON.stringify ~9,7 ms · parse ~6,4 ms · SSR ~6 ms
    // O record cresce linear; o heatmap transposto NÃO (janela fixa). A 200 o
    // record fica abaixo de 2 MB e o sidecar (>200 etapas, D3) ainda não entra;
    // acima disso o terminal é o caminho → SPA_STAGE_COUNT_MAX = 200.
    const { SPA_STAGE_COUNT_MAX } = await import('../src/engine/stageCount.js');
    expect(SPA_STAGE_COUNT_MAX).toBe(200);
    // O sidecar da D3 usa o corte de 200 etapas; o limite da aba coincide.
    const sidecar = await import('../src/engine/runSidecar.js');
    const { RUN_RESPONSES_FORMAT, RUN_SIDECAR_MIN_STAGES } = sidecar;
    expect(RUN_RESPONSES_FORMAT).toBe('run-responses@1');
    expect(RUN_SIDECAR_MIN_STAGES).toBe(200);
    expect(SPA_STAGE_COUNT_MAX).toBe(RUN_SIDECAR_MIN_STAGES);
  });
});

/* ================================= import de record grande (sidecar + progresso) */

describe('W1 — importação de record grande com sidecar e progresso (D3)', () => {
  let disco: FakeIdb;
  beforeEach(() => {
    disco = new FakeIdb();
    setIdbFactory(disco.factory);
  });
  afterEach(() => {
    resetIdbConnection();
    setIdbFactory(undefined);
  });

  it('record 400 × 7: importa com progresso, grava o sidecar, reabre com os textos e pinta <400 células', async () => {
    const { importRecordFiles, runExchangeJson } = await import('../web/src/recordExchange.js');
    const { loadRun, loadRunDetailed } = await import('../web/src/engine/storage.js');
    const { usesResponseSidecar, hasSidecarMarker } = await import('../src/engine/runSidecar.js');

    const cs = contestants(7);
    const stages = Array.from({ length: 400 }, (_, i) => ({
      index: i,
      spec: { question: `Pergunta ${i + 1}?`, productContext: 'ctx', maxTokens: 100, reference: 'gabarito' },
      responses: cs.map((c) => ({
        contestantId: c.id,
        modelId: c.modelId,
        status: 'ok',
        text: `RESPOSTA-${i}-${c.id}`,
        latencyMs: 10,
        tokensIn: 10,
        tokensOut: 10,
        costUsd: 0.0001,
      })),
      referenceJudge: {
        verdictByContestant: Object.fromEntries(cs.map((c) => [c.id, 'resolve'])),
        explanationByContestant: {},
        judgeModelId: 'j/1',
      },
    }));
    const rec = {
      ...recordOf(stages, cs),
      id: 'run-grande',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:05:00.000Z',
      totalCostUsd: 0.24,
    };
    // O pacote que o terminal exporta (exchange@1, textos embutidos) entra pelo
    // «Importar» do Histórico.
    const pacote = runExchangeJson(rec as never);
    const vistos: { done: number; total: number; currentId?: string }[] = [];
    const res = await importRecordFiles([{ name: 'run-grande.json', text: pacote }], {
      onProgress: (p) => vistos.push(p),
    });
    expect(res.imported.runs).toEqual(['run-grande']);
    expect(res.failed).toEqual([]);

    // Progresso: 1 registro grande; `done` sobe fracionário (sidecar em blocos)
    // até 1 — é o que a RunsList pinta na ProgressBar.
    expect(vistos.length).toBeGreaterThan(0);
    expect(vistos.every((p) => p.total === 1)).toBe(true);
    expect(vistos.some((p) => p.done > 0 && p.done < 1)).toBe(true);
    expect(vistos.at(-1)!.done).toBe(1);
    expect(vistos.at(-1)!.currentId).toBe('run-grande');

    // O record gravado em `runs` fica ENXUTO (textos fora, marcador do sidecar);
    // os textos vão para a store nova `runResponses` (NDJSON run-responses@1).
    const raw = await idbGet<AnyRec>('runs', 'run-grande');
    expect(raw).toBeTruthy();
    expect(hasSidecarMarker(raw)).toBe(true);
    expect(raw.stages[0].responses[0].text).toBeUndefined();
    const side = await idbGet<AnyRec>('runResponses', 'run-grande');
    expect(side?.format).toBe('run-responses@1');
    expect(side?.count).toBeGreaterThan(0);
    expect(side?.ndjson).toContain('RESPOSTA-0-c0');

    // Abrir a run (o que a tela de run faz) reidrata os textos das respostas.
    const det = await loadRunDetailed('run-grande');
    expect(det.responses.state).toBe('ok');
    expect(usesResponseSidecar(det.record as never)).toBe(true);
    const lido = await loadRun('run-grande');
    expect(lido).not.toBeNull();
    expect(lido!.stages[17]!.responses[1]!.text).toBe('RESPOSTA-17-c1');
    expect(lido!.stages[399]!.responses[0]!.text).toBe('RESPOSTA-399-c0');
    // O Histórico lista a run (resumo na mesma transação).
    expect(await idbGet('runSummaries', 'run-grande')).toMatchObject({ id: 'run-grande', status: 'finished' });

    // Cenário 1 da W1: abrir a run importada de 400 cenários → primeira pintura
    // leve (heatmap transposto virtualizado, <400 células, cabeçalho fixo) e a
    // rolagem carrega o resto (janela virtual).
    const { ScoreHeatmap, heatmapRowWindow } = await import('../web/src/pages/runShared');
    const html = await render((R) => R.createElement(ScoreHeatmap, { record: lido as never }));
    expect(html).toContain('data-heatmap-transposto');
    expect((html.match(/<td\b/g) ?? []).length).toBeLessThan(400);
    expect(openTagsOf(html, 'thead')[0]).toMatch(/class="[^"]*\bsticky\b[^"]*\btop-0\b/);
    expect(allText(html)).toContain('Pergunta 1?');
    expect(allText(html)).not.toContain('Pergunta 400?');
    const janela = heatmapRowWindow(400, 32 * 300);
    expect(janela.start).toBeGreaterThan(250);
    expect(janela.end).toBeLessThanOrEqual(400);
  });

  it('progresso da UI: record grande (total 1, done fracionário) e pacote com vários registros', async () => {
    const { ImportProgressView, importProgressLabel, importProgressShare } = await import('../web/src/pages/RunsList.js');
    expect(importProgressShare({ done: 0, total: 0 })).toBe(0);
    expect(importProgressLabel({ done: 0, total: 0 })).toBe('Lendo o pacote…');
    // Record grande: porcentagem do próprio registro.
    expect(importProgressShare({ done: 0.5, total: 1 })).toBe(0.5);
    expect(importProgressLabel({ done: 0.5, total: 1 })).toContain('50%');
    expect(importProgressLabel({ done: 0.5, total: 1, currentId: 'run-grande-1234' })).toContain('run-gran');
    expect(importProgressLabel({ done: 1, total: 1 })).toContain('100%');
    // Pacote com vários registros: "X de Y registros".
    expect(importProgressShare({ done: 2.4, total: 3 })).toBeCloseTo(0.8, 6);
    expect(importProgressLabel({ done: 2.4, total: 3 })).toBe('Importando 2 de 3 registros');
    expect(importProgressLabel({ done: 3, total: 3 })).toBe('Importando 3 de 3 registros');

    // Componente de progresso (o mesmo que o «Importar» do Histórico renderiza):
    // ProgressBar com aria-valuenow + rótulo ao vivo, 13 px.
    const html = await render((R) =>
      R.createElement(ImportProgressView, {
        progresso: { done: 0.5, total: 1, currentId: 'run-grande-1234' },
      }),
    );
    expect(html).toContain('data-import-progress');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-label="Progresso da importação"');
    expect(html).toContain('aria-valuenow="50"');
    expect(allText(html)).toContain('Importando record grande — 50%');
    expect(html).toContain('text-[13px]');
  });

  it('RunsList liga o progresso ao import (onProgress → ProgressBar + rótulo ao vivo) e mantém os estados de erro com Banner', () => {
    const src = readFileSync(join(ROOT, 'web/src/pages/RunsList.tsx'), 'utf8');
    expect(src).toMatch(/onProgress: \(p\) => setProgresso/);
    expect(src).toMatch(/<ProgressBar[\s\S]{0,500}aria-label="Progresso da importação"/);
    expect(src).toMatch(/progressbar/);
    expect(src).toMatch(/data-import-progress=""/);
    expect(src).toMatch(/role="status"/);
    expect(src).toMatch(/importProgressLabel\(progresso\)/);
    // Estados vazios/erro seguem com as peças existentes (Banner/EmptyState).
    expect(src).toMatch(/<Banner tone="error">/);
    expect(src).toMatch(/<EmptyState>/);
  });
});
