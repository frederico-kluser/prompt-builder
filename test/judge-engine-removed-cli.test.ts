// O JEV saiu do produto — a superfície de CLI do juiz de decisão.
//
//   (1) `compare` sem flag de motor: o config NÃO fixa o motor (ausente =
//       `decision`, o DEFAULT resolvido no orquestrador; liquid/d1.3-ultra);
//   (2) `--judge-decision-model <id>` vira `decisionJudge.decisionModelId`;
//   (3) os nomes REMOVIDOS falham alto, exit 2, com "— Solução:" e NADA roda:
//       `--judge-engine jev` (usage.removed_flag_value) e `--jev-judge-model`
//       (usage.removed_flag), inclusive junto de `--config`;
//   (4) `docs jev` aponta o tópico novo (`docs decisions`);
//   (5) `models show liquid/d1.3-ultra` acha o modelo no catálogo de DECISÕES
//       (o `/models` de chat não o lista) e diz que não há think level.
//
// Transporte falso, nenhum gasto.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway, setDefaultGateway } from '../src/openrouter.js';
import { cmdRun } from '../src/cli/commands/run.js';
import { cmdModels } from '../src/cli/commands/models.js';
import { readDocTopic } from '../src/cli/commands/knowledge.js';
import { EXIT, resetOutputState, toCliError } from '../src/cli/output.js';
import { DECISION_MODEL_DEFAULT } from '../src/engine/judgeEngine.js';
import { catalogItem, fakeOpenRouter, noSleep } from './fakeOpenRouter.js';
import { DECISION_CATALOG } from './fakeDecisions.js';

const KEY = 'sk-or-v1-fake-key-para-teste-0000000000';
const CATALOGO = ['fake/gen', 'fake/judge', 'fake/a', 'fake/b'].map((id) => catalogItem(id, 1e-6, 1e-6));

interface Saida {
  exit: number;
  payload?: Record<string, unknown>;
  errorCode?: string;
  message?: string;
  posts: number;
}

async function compare(extra: string[]): Promise<Saida> {
  const dir = mkdtempSync(join(tmpdir(), 'pb-juiz-decisao-cli-'));
  const fake = fakeOpenRouter({ catalog: CATALOGO });
  const prev = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }));
  resetOutputState();
  let saida = '';
  const mudos = [
    vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
      saida += String(c);
      return true;
    }),
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
  ];
  const posts = (): number => fake.chatRequests().length + fake.decisionRequests().length;
  try {
    const exit = await cmdRun('compare', [
      '--theme', 'suporte', '--models', 'fake/a,fake/b', '--judge', 'fake/judge', '--datagen', 'fake/gen',
      '--budget', '1', '--dry-run', '--json', '--key', KEY, '--data-dir', dir, ...extra,
    ]);
    return { exit, payload: JSON.parse(saida.trim().split('\n').pop() ?? '{}') as Record<string, unknown>, posts: posts() };
  } catch (e) {
    const err = toCliError(e);
    return { exit: err.code, errorCode: err.errorCode, message: err.message, posts: posts() };
  } finally {
    mudos.forEach((m) => m.mockRestore());
    resetOutputState();
    setDefaultGateway(prev);
    rmSync(dir, { recursive: true, force: true });
  }
}

const configDe = (s: Saida): Record<string, unknown> | undefined =>
  (s.payload?.data as { config?: Record<string, unknown> } | undefined)?.config;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('juiz de decisão no CLI — default liquid/d1.3-ultra', () => {
  it('o default do produto é liquid/d1.3-ultra (snapshot fixado, nunca alias)', () => {
    expect(DECISION_MODEL_DEFAULT).toBe('liquid/d1.3-ultra');
  });

  it('compare sem flag de motor ⇒ motor ausente no config (= default "decision")', async () => {
    const r = await compare([]);
    expect(r.exit, JSON.stringify(r)).toBe(EXIT.OK);
    expect(configDe(r)).toBeDefined();
    expect(configDe(r)?.judgeEngine).toBeUndefined();
    expect(configDe(r)?.decisionJudge).toBeUndefined();
  });

  it('--judge-decision-model vira decisionJudge.decisionModelId', async () => {
    const r = await compare(['--judge-engine', 'decision', '--judge-decision-model', 'liquid/d1.2']);
    expect(r.exit, JSON.stringify(r)).toBe(EXIT.OK);
    expect(configDe(r)?.judgeEngine).toBe('decision');
    expect(configDe(r)?.decisionJudge).toEqual({ decisionModelId: 'liquid/d1.2' });
  });

  it('--judge-engine llm continua valendo (painel puro)', async () => {
    const r = await compare(['--judge-engine', 'llm']);
    expect(r.exit, JSON.stringify(r)).toBe(EXIT.OK);
    expect(configDe(r)?.judgeEngine).toBe('llm');
  });
});

describe('nomes do JEV removidos — exit 2 com "— Solução:", nada roda', () => {
  it('--judge-engine jev ⇒ usage.removed_flag_value com a troca', async () => {
    const r = await compare(['--judge-engine', 'jev']);
    expect(r.exit).toBe(EXIT.USAGE);
    expect(r.errorCode).toBe('usage.removed_flag_value');
    expect(r.message).toMatch(/--judge-engine o motor de juiz "jev" foi removido \(o JEV saiu do produto\) — Solução: use "decision"/);
    expect(r.posts).toBe(0);
  });

  it('--judge-engine com valor qualquer ⇒ usage.invalid_flag_value (decision|llm)', async () => {
    const r = await compare(['--judge-engine', 'humano']);
    expect(r.exit).toBe(EXIT.USAGE);
    expect(r.errorCode).toBe('usage.invalid_flag_value');
  });

  it('--jev-judge-model ⇒ usage.removed_flag apontando --judge-decision-model', async () => {
    const r = await compare(['--jev-judge-model', 'typesafe/jev-1.13']);
    expect(r.exit).toBe(EXIT.USAGE);
    expect(r.errorCode).toBe('usage.removed_flag');
    expect(r.message).toMatch(/a flag --jev-judge-model foi removida \(o JEV saiu do produto\) — Solução: use --judge-decision-model <id>/);
    expect(r.posts).toBe(0);
  });

  it('a recusa vale também com --config (a flag não some em silêncio)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pb-juiz-decisao-cfg-'));
    try {
      const cfg = join(dir, 'arena.json');
      writeFileSync(
        cfg,
        JSON.stringify({
          format: 'arena-config@1',
          mode: 'compare',
          theme: 'suporte',
          stages: 2,
          models: { datagen: 'fake/gen', judges: ['fake/judge'], competitors: ['fake/a', 'fake/b'] },
        }),
      );
      const r = await compare(['--config', cfg, '--jev-judge-model', 'typesafe/jev-1.13']);
      expect(r.exit).toBe(EXIT.USAGE);
      expect(r.errorCode).toBe('usage.removed_flag');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('docs — tópico jev removido', () => {
  it('`docs jev` falha com a troca para `docs decisions`; `docs decisions` traz o default novo', async () => {
    const velho = await readDocTopic('jev');
    expect(velho.ok).toBe(false);
    if (!velho.ok) {
      expect(velho.message).toMatch(/Tópico "jev" foi removido .* — Solução: leia o tópico "decisions" \(prompt-builder docs decisions\)/);
    }
    const novo = await readDocTopic('decisions');
    expect(novo.ok).toBe(true);
    if (novo.ok) {
      expect(novo.content).toContain('liquid/d1.3-ultra');
      expect(novo.content).toContain('prompt-builder decisions run');
    }
  });
});

describe('models show — modelos de decisão', () => {
  async function show(id: string): Promise<{ exit: number; payload?: Record<string, unknown>; errorCode?: string; message?: string }> {
    const dir = mkdtempSync(join(tmpdir(), 'pb-models-show-decisao-'));
    const fake = fakeOpenRouter({ catalog: CATALOGO, decisionCatalog: DECISION_CATALOG });
    const prev = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }));
    resetOutputState();
    let saida = '';
    const mudos = [
      vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
        saida += String(c);
        return true;
      }),
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
    ];
    try {
      const exit = await cmdModels(['show', id, '--json', '--data-dir', dir]);
      return { exit, payload: JSON.parse(saida.trim().split('\n').pop() ?? '{}') as Record<string, unknown> };
    } catch (e) {
      const err = toCliError(e);
      return { exit: err.code, errorCode: err.errorCode, message: err.message };
    } finally {
      mudos.forEach((m) => m.mockRestore());
      resetOutputState();
      setDefaultGateway(prev);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('liquid/d1.3-ultra sai do catálogo de decisões: kind "decision", sem think level, saída grátis', async () => {
    const r = await show('liquid/d1.3-ultra');
    expect(r.exit, JSON.stringify(r)).toBe(EXIT.OK);
    const data = r.payload?.data as {
      kind: string;
      model: { id: string; contextLength: number; pricing: { prompt: number; completion: number }; thinkLevels: { accepted: string[] }; lifecycle: { canonicalSlug: string | null } };
    };
    expect(data.kind).toBe('decision');
    expect(data.model.id).toBe('liquid/d1.3-ultra');
    expect(data.model.contextLength).toBe(65536);
    expect(data.model.pricing.prompt).toBeCloseTo(4.2e-8, 12);
    expect(data.model.pricing.completion).toBe(0);
    expect(data.model.thinkLevels.accepted).toEqual([]);
    expect(data.model.lifecycle.canonicalSlug).toBe('liquid/d1.3-ultra-20261130');
  });

  it('modelo de chat continua kind "chat"; id inexistente segue exit 2 citando `decisions models`', async () => {
    const chat = await show('fake/a');
    expect(chat.exit).toBe(EXIT.OK);
    expect((chat.payload?.data as { kind: string }).kind).toBe('chat');
    const nada = await show('liquid/nao-existe');
    expect(nada.exit).toBe(EXIT.USAGE);
    expect(nada.message).toMatch(/decisions models/);
  });
});
