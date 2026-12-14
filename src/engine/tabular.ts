// Leitor tabular COMPARTILHADO — CSV, JSONL, detecção de formato e sugestão de
// rótulo. FONTE ÚNICA (D1): o modo de decisões (`src/engine/jev/dataset.ts`) e
// a importação de dados reais da biblioteca (`src/library.ts`) leem CSV/JSONL
// pelo MESMO núcleo — antes o parser vivia só no dataset do JEV e a biblioteca
// não lia CSV/JSONL. Copiar o parser faria os dois divergirem em aspas, CRLF,
// linha física e mensagem de erro.
//
// Núcleo extraído sem mudar comportamento: o parser CSV é o mesmo (RFC 4180
// com aspas, aspas duplas, CRLF/LF, linhas vazias descartadas e número de
// linha física preservado); o JSONL mantém linha quebrada como erro POR LINHA
// (nunca derruba o arquivo inteiro); a distância de edição é local — não usa
// `closestMatch` do CLI, que importa `node:*`.
//
// ⚠️ PURO: sem `node:*`, sem `process.env`. O shim `web/src/engine/jev.ts`
// arrasta este módulo para o bundle da SPA, e a guarda `test/engine-sync.test.ts`
// barra builtins/`process.env` no grafo do web.
//
// O modo FLUXO (`jsonlLinesFromChunks`) recebe pedaços de texto (o CLI liga um
// `createReadStream` nele): nunca exige o arquivo inteiro em memória. A quebra
// de linha pode cair no meio de um chunk e o CRLF é normalizado.

const BOM = '\uFEFF';

/** Remove o BOM UTF-8 (U+FEFF) do início de um texto lido de arquivo. */
export function stripBom(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text;
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

export interface CsvTable {
  /** Linhas NÃO vazias, na ordem do arquivo (a primeira é o cabeçalho). */
  rows: string[][];
  /** Linha física (1-based) de cada `row` em `rows` (respeita célula com \n). */
  lines: number[];
}

/**
 * Parser CSV do projeto: célula entre aspas com `""` escapado, vírgula,
 * quebra de linha dentro de aspas, CRLF/LF e descarte de linhas totalmente em
 * branco. `lines[i]` é a linha FÍSICA onde a linha lógica `i` começou — um
 * registro quebrado no meio aponta a linha certa, não o índice do array.
 */
export function parseCsvRows(text: string): CsvTable {
  const src = stripBom(text);
  const rows: string[][] = [];
  const lines: number[] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else {
        if (ch === '\n') line++;
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === '') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.some((c) => c.trim() !== '')) {
        rows.push(row);
        lines.push(rowLine);
      }
      row = [];
      line++;
      rowLine = line;
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    if (row.some((c) => c.trim() !== '')) {
      rows.push(row);
      lines.push(rowLine);
    }
  }
  return { rows, lines };
}

// ---------------------------------------------------------------------------
// Detecção de formato
// ---------------------------------------------------------------------------

export type TabularFormat = 'jsonl' | 'csv' | 'json';

/**
 * Formato pelo CONTEÚDO (sem olhar a extensão): `[` = JSON; `{` com mais de
 * uma linha cuja primeira já é um objeto completo = JSONL (linhas quebradas
 * depois viram erro com número de linha, não "JSON inválido"); o resto = CSV.
 */
export function detectTabularFormat(text: string): TabularFormat {
  const t = stripBom(text).trimStart();
  if (t.startsWith('[')) return 'json';
  if (t.startsWith('{')) {
    const linhas = t.split('\n').filter((l) => l.trim());
    if (linhas.length > 1) {
      try {
        const v = JSON.parse(linhas[0]) as unknown;
        if (v && typeof v === 'object' && !Array.isArray(v)) return 'jsonl';
      } catch {
        return 'json';
      }
    }
    return 'json';
  }
  return 'csv';
}

// ---------------------------------------------------------------------------
// JSONL
// ---------------------------------------------------------------------------

export type JsonlLineParse =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; message: string };

/**
 * Uma linha JSONL → objeto. Nunca lança: JSON quebrado ou valor que não seja
 * objeto vira `{ ok:false, message }` em PT-BR (o chamador põe a linha).
 */
export function parseJsonlLine(line: string): JsonlLineParse {
  try {
    const v = JSON.parse(stripBom(line)) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      return { ok: false, message: 'JSON inválido (linha não é um objeto).' };
    }
    return { ok: true, value: v as Record<string, unknown> };
  } catch (err) {
    return { ok: false, message: `JSON inválido (${(err as Error).message}).` };
  }
}

export interface JsonlTextRecord {
  value: Record<string, unknown>;
  /** Linha física (1-based). */
  line: number;
}

export interface JsonlTextError {
  /** Linha física (1-based). */
  line: number;
  message: string;
}

export interface ParsedJsonlText {
  records: JsonlTextRecord[];
  errors: JsonlTextError[];
}

/**
 * JSONL inteiro em texto → registros válidos + erros por linha (linhas em
 * branco são ignoradas e não contam). Os erros mantêm a linha física.
 */
export function parseJsonlText(text: string): ParsedJsonlText {
  const records: JsonlTextRecord[] = [];
  const errors: JsonlTextError[] = [];
  const linhas = stripBom(text).split('\n');
  for (let i = 0; i < linhas.length; i++) {
    const l = linhas[i];
    if (!l.trim()) continue;
    const r = parseJsonlLine(l);
    if (r.ok) records.push({ value: r.value, line: i + 1 });
    else errors.push({ line: i + 1, message: r.message });
  }
  return { records, errors };
}

/**
 * Linhas físicas de um JSONL em FLUXO: recebe chunks de texto (ex.: o
 * `createReadStream(file, { encoding: 'utf8' })` do CLI) e emite cada linha
 * assim que o `\n` chega — o arquivo inteiro nunca precisa estar em memória.
 * Quebra no meio de um chunk é remontada; `\r\n` vira `\n`; a última linha sem
 * terminador também é emitida.
 */
export async function* jsonlLinesFromChunks(
  chunks: AsyncIterable<string> | Iterable<string>,
): AsyncGenerator<{ line: number; text: string }> {
  let buffer = '';
  let line = 0;
  for await (const chunk of chunks as AsyncIterable<string>) {
    buffer += chunk;
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      let text = buffer.slice(0, idx);
      if (text.endsWith('\r')) text = text.slice(0, -1);
      buffer = buffer.slice(idx + 1);
      line += 1;
      yield { line, text };
      idx = buffer.indexOf('\n');
    }
  }
  if (buffer.length > 0) {
    let text = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
    line += 1;
    yield { line, text };
  }
}

// ---------------------------------------------------------------------------
// Caminhos (coluna `a.b.c` — CSV do JEV usa `state.ticket.body`; JSONL da
// biblioteca aceita campo aninhado) e distância de edição de rótulo
// ---------------------------------------------------------------------------

/**
 * Lê um campo por caminho pontuado. Chave LITERAL com ponto vence (um CSV cujo
 * cabeçalho é `a.b` continua funcionando); depois desce no objeto.
 */
export function getFieldPath(obj: unknown, path: string): unknown {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  const rec = obj as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(rec, path)) return rec[path];
  if (!path.includes('.')) return undefined;
  let cur: unknown = rec;
  for (const part of path.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Escreve um campo por caminho pontuado, criando objetos intermediários. */
export function setFieldPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const partes = path.split('.');
  let cur = obj;
  for (let i = 0; i < partes.length - 1; i++) {
    const p = partes[i];
    if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[partes[partes.length - 1]] = value;
}

/** Distância de edição local (Levenshtein) — sem dependências nem Node. */
export function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

/** Candidato mais próximo (≤ 1/3 do tamanho em edições) ou `undefined`. */
export function suggestLabel(input: string, candidates: readonly string[]): string | undefined {
  const x = input.trim().toLowerCase();
  let best: { c: string; d: number } | undefined;
  for (const c of candidates) {
    const d = editDistance(x, c.toLowerCase());
    if (!best || d < best.d) best = { c, d };
  }
  if (!best) return undefined;
  return best.d <= Math.max(1, Math.floor(best.c.length / 3)) ? best.c : undefined;
}
