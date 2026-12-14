// J1 — TRAVA DE FONTE ÚNICA do id default do modelo de decisão.
//
// O default (`DECISION_MODEL_DEFAULT`, em `src/engine/judgeEngine.ts`) deve
// aparecer como literal o mínimo possível: quem precisa do id usa a constante.
// Este teste varre `src/` e `web/src/`, ignora COMENTÁRIOS (AST de verdade, não
// regex) e falha quando o literal aparece em código fora da lista de exceções
// abaixo — que nasce com as ocorrências de hoje (textos de ajuda/mensagem,
// perfis de mídia/visão e dados/fixtures).
//
// Ninguém acrescenta ocorrência nova: trocar as antigas por
// `DECISION_MODEL_DEFAULT` é opcional e nunca muda a saída. Um arquivo novo
// com o literal falha citando arquivo e linha.

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { DECISION_MODEL_DEFAULT } from '../src/engine/judgeEngine.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const JSON_EXTS = new Set(['.json']);
const NEEDLE = DECISION_MODEL_DEFAULT;

/**
 * Ocorrências de HOJE (2026-12-14) do literal fora de comentário. A lista é
 * por ARQUIVO (cenário 7): um literal novo num arquivo já listado passa; num
 * arquivo novo falha citando arquivo e linha.
 *
 * - `src/engine/judgeEngine.ts`: a própria fonte única (`DECISION_MODEL_DEFAULT`).
 * - textos de CLI/erro/ajuda (`help`, `index`, `run`, `configKeys`, `knowledge`,
 *   `jev`, `lint`, `arenaForm`, `NewRun`, `NewBenchmark`): mensagens para humano.
 * - `src/cli/commands/vision.ts`: `SOM_DEFAULT_MODELS` (perfis de modelo de mídia).
 * - `src/data/lgpd-allowlist.generated.json`: fixture/dado gerado do catálogo.
 */
const EXCECOES = new Set([
  'src/engine/judgeEngine.ts',
  'src/cli/commands/jev.ts',
  'src/cli/commands/knowledge.ts',
  'src/cli/commands/run.ts',
  'src/cli/commands/vision.ts',
  'src/cli/help.ts',
  'src/cli/index.ts',
  'src/configKeys.ts',
  'src/engine/jev/lint.ts',
  'src/data/lgpd-allowlist.generated.json',
  'web/src/arenaForm.ts',
  'web/src/pages/NewBenchmark.tsx',
  'web/src/pages/NewRun.tsx',
]);

export interface Ocorrencia {
  file: string;
  line: number;
  column: number;
  trecho: string;
}

function scriptKindOf(file: string): ts.ScriptKind {
  const ext = extname(file);
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Ocorrências do literal em CÓDIGO — só em nós de texto (string, template,
 * JSX text, regex). Comentários são trivia do TypeScript e nunca viram nó:
 * `// liquid/d1.3-ultra` e `/* … *\/` passam sem aparecer aqui.
 */
function ocorrenciasEmCodigo(file: string, source: string): Ocorrencia[] {
  if (!source.includes(NEEDLE)) return [];
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const out: Ocorrencia[] = [];
  const visitar = (node: ts.Node): void => {
    const k = node.kind;
    const ehTexto =
      ts.isStringLiteralLike(node) ||
      ts.isJsxText(node) ||
      k === ts.SyntaxKind.TemplateHead ||
      k === ts.SyntaxKind.TemplateMiddle ||
      k === ts.SyntaxKind.TemplateTail ||
      k === ts.SyntaxKind.RegularExpressionLiteral;
    if (ehTexto) {
      const textoNo = node.getText(sf);
      const i = textoNo.indexOf(NEEDLE);
      if (i >= 0) {
        // Posição exata do literal DENTRO do nó (um template enorme de help não
        // reporta a linha do início do template).
        const pos = node.getStart(sf) + i;
        const { line, character } = sf.getLineAndCharacterOfPosition(pos);
        out.push({
          file,
          line: line + 1,
          column: character + 1,
          trecho: textoNo.replace(/\s+/g, ' ').slice(Math.max(0, i - 40), i + NEEDLE.length + 40),
        });
      }
    }
    ts.forEachChild(node, visitar);
  };
  visitar(sf);
  return out;
}

/** JSON (dados/fixtures, inclusive os gerados): toda ocorrência conta (= não há comentário). */
function ocorrenciasEmJson(file: string, source: string): Ocorrencia[] {
  if (!source.includes(NEEDLE)) return [];
  const out: Ocorrencia[] = [];
  source.split(/\r?\n/).forEach((linha, i) => {
    const col = linha.indexOf(NEEDLE);
    if (col >= 0) {
      out.push({ file, line: i + 1, column: col + 1, trecho: linha.trim().slice(0, 120) });
    }
  });
  return out;
}

interface ArquivoVirtual {
  path: string;
  text: string;
}

/** Puro: recebe arquivos (reais ou sintéticos) e devolve ocorrências em código fora das exceções. */
function violacoesDe(arquivos: readonly ArquivoVirtual[]): Ocorrencia[] {
  const out: Ocorrencia[] = [];
  for (const a of arquivos) {
    const ext = extname(a.path);
    const hits = CODE_EXTS.has(ext)
      ? ocorrenciasEmCodigo(a.path, a.text)
      : JSON_EXTS.has(ext)
        ? ocorrenciasEmJson(a.path, a.text)
        : [];
    for (const h of hits) if (!EXCECOES.has(a.path)) out.push(h);
  }
  return out;
}

const fmt = (o: Ocorrencia): string => `${o.file}:${o.line}:${o.column} — ${o.trecho}`;

function listarArquivos(rootRel: string): string[] {
  const base = join(ROOT, rootRel);
  const out: string[] = [];
  const andar = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist') continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) andar(p);
      else if (e.isFile()) {
        const ext = extname(e.name);
        if (CODE_EXTS.has(ext) || JSON_EXTS.has(ext)) out.push(relative(ROOT, p).split(sep).join('/'));
      }
    }
  };
  andar(base);
  return out.sort();
}

describe('J1 — fonte única do id default (`DECISION_MODEL_DEFAULT`)', () => {
  it('o id default é o literal esperado (a trava varre o valor da fonte única)', () => {
    expect(NEEDLE).toBe('liquid/d1.3-ultra');
  });

  it('em `src/` e `web/src/`, o literal só aparece fora de comentário nos arquivos das exceções', () => {
    const arquivos: ArquivoVirtual[] = [];
    for (const rel of [...listarArquivos('src'), ...listarArquivos('web/src')]) {
      arquivos.push({ path: rel, text: readFileSync(join(ROOT, rel), 'utf8') });
    }
    const todas = arquivos.flatMap((a) => {
      const ext = extname(a.path);
      return CODE_EXTS.has(ext)
        ? ocorrenciasEmCodigo(a.path, a.text)
        : JSON_EXTS.has(ext)
          ? ocorrenciasEmJson(a.path, a.text)
          : [];
    });
    // Sanidade: a varredura realmente acha ocorrências hoje (não é um teste vazio).
    expect(todas.length).toBeGreaterThan(0);
    const violacoes = violacoesDe(arquivos);
    expect(violacoes, violacoes.map(fmt).join('\n')).toEqual([]);
  });

  it('cenário 7: literal em arquivo já listado passa; em arquivo NOVO falha citando arquivo e linha', () => {
    // Arquivo já listado nas exceções: passa.
    expect(violacoesDe([{ path: 'src/cli/help.ts', text: "const ajuda = 'default liquid/d1.3-ultra';" }])).toEqual([]);
    // Arquivo listado com múltiplas ocorrências (hoje é o caso de help/run): passa.
    expect(
      violacoesDe([
        { path: 'src/cli/commands/run.ts', text: "const a = 'liquid/d1.3-ultra';\nconst b = `x liquid/d1.3-ultra y`;" },
      ]),
    ).toEqual([]);
    // Arquivo NOVO em código: falha e a mensagem cita arquivo e linha.
    const novo = violacoesDe([
      { path: 'src/engine/novoModulo.ts', text: "// comentário não conta\nexport const MODELO = 'liquid/d1.3-ultra';\n" },
    ]);
    expect(novo).toHaveLength(1);
    expect(novo[0]).toMatchObject({ file: 'src/engine/novoModulo.ts', line: 2 });
    expect(fmt(novo[0])).toContain('src/engine/novoModulo.ts:2');
    // Arquivo NOVO no web: mesma regra.
    const novoWeb = violacoesDe([
      { path: 'web/src/paginas/Novo.tsx', text: "export const x = 'liquid/d1.3-ultra';\n" },
    ]);
    expect(novoWeb.map(fmt)).toEqual([expect.stringContaining('web/src/paginas/Novo.tsx:1')]);
  });

  it('comentários (linha, bloco e JSDoc) não contam; string/template/JSX contam', () => {
    const soComentario = violacoesDe([
      {
        path: 'src/engine/novoModulo.ts',
        text: [
          '// o default é liquid/d1.3-ultra',
          '/* bloco: liquid/d1.3-ultra */',
          '/** JSDoc: liquid/d1.3-ultra */',
          'export const x = 1;',
        ].join('\n'),
      },
    ]);
    expect(soComentario).toEqual([]);
    const emCodigo = violacoesDe([
      { path: 'src/engine/novoModulo.ts', text: 'export const a = `x ${1} liquid/d1.3-ultra`;\n' },
      { path: 'web/src/novo.tsx', text: 'export const B = () => <span>liquid/d1.3-ultra</span>;\n' },
    ]);
    expect(emCodigo.map((v) => `${v.file}:${v.line}`)).toEqual(['src/engine/novoModulo.ts:1', 'web/src/novo.tsx:1']);
  });

  it('JSON/FIXTURE: o dado gerado já listado passa; um JSON novo com o literal falha', () => {
    expect(
      violacoesDe([{ path: 'src/data/lgpd-allowlist.generated.json', text: '{\n  "modalidades": {\n    "liquid/d1.3-ultra": ["decisao"]\n  }\n}\n' }]),
    ).toEqual([]);
    const novo = violacoesDe([{ path: 'src/data/novo-fixture.json', text: '{\n  "model": "liquid/d1.3-ultra"\n}\n' }]);
    expect(novo.map(fmt)).toEqual([expect.stringContaining('src/data/novo-fixture.json:2')]);
  });
});
