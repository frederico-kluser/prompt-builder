// ----------------------------------------------------------------------------
// D5 — Auditoria de rótulos suspeitos (ROADMAP §7 D5).
//
// Conjuntos de teste têm uma fração de rótulos errados (a literatura estima
// ~3,3%; arXiv 2103.14749). Um rótulo errado pune a resposta certa e derruba o
// teto da nota — então a auditoria olha as RESPOSTAS GRAVADAS e aponta onde o
// `expected` provavelmente está errado. Ela NUNCA decide quem está certo:
//   • é só leitura (não muda placar, veredito nem item de biblioteca);
//   • nunca chama LLM/juiz (a comparação é determinística, `matchExpected`);
//   • nunca corrige sozinha — o humano confere o item e edita o rótulo
//     (edição que muda o `contentHash` e caduca a aprovação antiga).
//
// Regra (ROADMAP §7 D5, prompt itens 1–2):
//   (a) 2+ MODELOS distintos dão a mesma resposta extraída, diferente do
//       rótulo → suspeito `forte`;
//   (b) todos os competidores erram e 80% ou mais concordam entre si →
//       suspeito `fraco` quando a concordância é de UM só modelo (variantes de
//       prompt do mesmo modelo erram juntas; concordância entre elas vale
//       menos que entre modelos diferentes). Com 2+ modelos concordando já é
//       (a), `forte`.
//
// "Modelo" é o `modelId` (não o contestantId): em variation/training todos os
// contestants compartilham o mesmo modelo e diferem pelo system prompt; em
// compare cada contestant é um modelo. Variantes do mesmo modelo contam como
// um modelo só — é isso que impede 6 variantes de virarem `forte`.
//
// Voto é a RESPOSTA EXTRAÍDA de uma resposta gravada — não o veredito do
// juiz. Hedge ("B ou C", "talvez C", pergunta, negação) NÃO conta voto; erro
// de infraestrutura/bloqueio e resposta vazia também não. O denominador do
// apoio é o total de votos computáveis (3 de 3 no cenário 1; 6 de 6 no 2).
//
// Módulo PURO (sem fs/rede/process.env): roda no Node e no navegador. A
// identidade de cenário usa `spec.id` (item da biblioteca) e, na falta dele,
// o hash de conteúdo pergunta+contexto — a mesma ideia de `itemSaturation`.
// ----------------------------------------------------------------------------
import {
  extractJsonField,
  matchExpected,
  normalizeLabel,
  SHORT_LABEL_MAX_WORDS,
  type ExpectedSpec,
  type GroundTruthRule,
} from './groundTruth.js';
import { canonicalJson, contentHash } from './hash.js';

// ----------------------------------------------------------------------------
// Tipos públicos
// ----------------------------------------------------------------------------

/** Nível do suspeito: `forte` = 2+ modelos distintos concordam no erro; `fraco` = um só modelo. */
export type LabelAuditLevel = 'forte' | 'fraco';

/** Apoio do consenso: votos no consenso / votos computáveis (hedge e erro ficam de fora). */
export interface LabelAuditSupport {
  agree: number;
  total: number;
}

/** Um rótulo apontado como provavelmente errado. */
export interface LabelSuspect {
  /** Id do cenário (`spec.id` da biblioteca; senão `q-<hash>`). */
  id: string;
  /** Pergunta do cenário (para leitura humana; não é identidade). */
  question: string;
  /** Rótulo esperado como está gravado no record/item. */
  label: string;
  /** Resposta extraída de consenso (diferente do rótulo). */
  consensus: string;
  /** Apoio do consenso: `agree` de `total` votos computáveis. */
  support: LabelAuditSupport;
  level: LabelAuditLevel;
  /** Modelos distintos que sustentam o consenso (ordenados). */
  models: string[];
}

/** Resultado da auditoria de uma run/sessão. `null` = nenhum cenário com `expected`. */
export interface LabelAuditReport {
  /** Cenários distintos com `expected` encontrados no material auditado. */
  scenarios: number;
  /** Cenários com ao menos um voto computável (auditados de fato). */
  audited: number;
  /** Total de votos computáveis (respostas válidas com resposta extraída). */
  votes: number;
  /** Respostas válidas descartadas por hedge/ambiguidade/sem resposta extraível. */
  hedged: number;
  /** Respostas ignoradas por erro/bloqueio/vazio. */
  ignored: number;
  /** Suspeitos, mais fortes primeiro e com maior apoio antes. */
  suspects: LabelSuspect[];
}

/** Resposta extraída de UMA resposta gravada. */
export interface LabelAuditAnswer {
  /** Texto legível (rótulo canônico quando reconhecido). */
  answer: string;
  /** Chave normalizada de agrupamento (comparação de consenso). */
  key: string;
}

/** Resposta gravada mínima (subconjunto estrutural de `CompetitorResponse`). */
export interface LabelAuditResponseInput {
  contestantId?: string;
  modelId?: string;
  text?: string;
  status?: string;
}

/** Spec mínima do cenário (subconjunto estrutural de `StageSpec` + `id` da biblioteca). */
export interface LabelAuditSpecInput {
  id?: string;
  question?: string;
  productContext?: string;
  expected?: ExpectedSpec;
  labelSet?: readonly string[];
}

/** Etapa mínima (subconjunto estrutural de `StageRecord`). */
export interface LabelAuditStageInput {
  index?: number;
  spec?: LabelAuditSpecInput | null;
  responses?: readonly LabelAuditResponseInput[];
}

/** Competidor mínimo (`Contestant`): usado só para achar o `modelId` do contestantId. */
export interface LabelAuditContestantInput {
  id: string;
  modelId?: string;
}

/** Uma run (ou parte dela) para auditar. */
export interface LabelAuditRunInput {
  stages: readonly LabelAuditStageInput[];
  contestants?: readonly LabelAuditContestantInput[];
}

// ----------------------------------------------------------------------------
// Normalização e utilidades
// ----------------------------------------------------------------------------

/** Minúsculas sem acento — só para procurar padrões; a chave canônica é `normalizeLabel`. */
function fold(s: string): string {
  return s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
}

/** Normaliza nome de chave JSON: minúsculas, sem acento, `_`/`-` viram espaço. */
function normalizeKeyOf(key: string): string {
  return fold(key).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const EDGE_JUNK = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

/** Prefixos que modelos escrevem antes do rótulo ("Resposta: C", "Label: C"). */
const LABEL_PREFIX_RE =
  /^(?:a\s+)?(?:resposta(?:\s+(?:esperada|correta))?|label|rotulo|classificacao|classe|class|categoria|answer)\s*:\s*/;

/** Frase de abertura típica ("A resposta é C", "A resposta correta é: C"). */
const ANSWER_LEAD_RE =
  /^(?:a\s+)?(?:resposta(?:\s+(?:correta|esperada))?|answer)\s*(?:e|é|eh)\s*[:=-]?\s*/i;

/** Hesitação explícita: não é voto firme. Aplicado sobre texto já em `fold`. */
const UNCERTAINTY_RE =
  /\b(?:talvez|maybe|possivelmente|provavelmente|acho que|acredito que|pode ser|pode ser que|nao sei|nao tenho certeza|depende|entre|between|incerto|incerta|unsure|uncertain|probably|possibly|not sure)\b/;

/** Recusa/indisponibilidade: não é resposta a um rótulo. */
const REFUSAL_RE =
  /\b(?:nao posso|nao consigo|nao sei|nao tenho certeza|nao tenho (?:informacao|dados|como)|sem informacao|desculpe|sinto muito|cannot|can't|can not|unable to|i don't know|i do not know|not enough information|as an ai)\b/;

const NEGATIONS = new Set(['nao', 'nunca', 'jamais', 'not', 'never']);

/** Chaves JSON que carregam o rótulo (prioridade sobre o resto). */
const LABEL_JSON_KEYS = new Set([
  'label',
  'resposta',
  'resposta esperada',
  'resposta correta',
  'answer',
  'rotulo',
  'rotulo esperado',
  'classificacao',
  'classe',
  'class',
  'categoria',
  'resultado',
  'result',
  'expected',
  'esperado',
  'saida',
  'output',
  'valor',
  'value',
  'choice',
  'escolha',
  'decisao',
  'sentimento',
  'intencao',
  'tipo',
]);

/** Chaves JSON que são explicação/metadado — nunca viram resposta. */
const META_JSON_KEYS = new Set([
  'explicacao',
  'justificativa',
  'razao',
  'motivo',
  'reason',
  'rationale',
  'confidence',
  'confianca',
  'analise',
  'analysis',
  'nota',
  'observacao',
  'obs',
  'detalhe',
  'detail',
  'porque',
  'por que',
  'pros',
  'contras',
  'evidencia',
  'evidence',
]);

interface LabelUniverse {
  /** chave normalizada → rótulo canônico (para exibição) */
  known: Map<string, string>;
  /** chaves das alternativas ACEITAS (expected) */
  accepted: Set<string>;
  /** rótulo esperado em texto (alternativas separadas por " | ") */
  label: string;
  expectedValues: string[];
}

/** Universo de rótulos para um `expected` de rótulo curto (string ou lista). */
function labelUniverse(
  expected: string | readonly string[],
  labelSet?: readonly string[],
): LabelUniverse {
  const expectedValues = (typeof expected === 'string' ? [expected] : [...expected])
    .map((x) => (typeof x === 'string' ? x.trim() : ''))
    .filter((x) => x !== '');
  const known = new Map<string, string>();
  for (const raw of expectedValues) {
    const key = normalizeLabel(raw);
    if (key && !known.has(key)) known.set(key, raw);
  }
  for (const raw of labelSet ?? []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    const key = normalizeLabel(trimmed);
    if (key && !known.has(key)) known.set(key, trimmed);
  }
  const accepted = new Set(expectedValues.map((x) => normalizeLabel(x)).filter(Boolean));
  const label = expectedValues.length <= 1 ? (expectedValues[0] ?? '') : expectedValues.join(' | ');
  return { known, accepted, label, expectedValues };
}

// ----------------------------------------------------------------------------
// Extração da resposta
// ----------------------------------------------------------------------------

/** Resposta extraída já canônica quando o texto é um rótulo conhecido. */
function canonicalAnswer(raw: string, universe: LabelUniverse): LabelAuditAnswer | null {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  const key = normalizeLabel(text);
  if (!key) return null;
  const known = universe.known.get(key);
  return { answer: known ?? text, key };
}

interface Mention {
  key: string;
  raw: string;
  index: number;
  end: number;
}

/** Menções standalone dos rótulos conhecidos, sem sobreposição, em ordem de posição. */
function mentionsIn(folded: string, universe: LabelUniverse): Mention[] {
  const candidatos: Mention[] = [];
  for (const [key, raw] of universe.known) {
    if (!key) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(key)}(?![\\p{L}\\p{N}])`, 'gu');
    for (const m of folded.matchAll(re)) {
      const index = m.index ?? 0;
      candidatos.push({ key, raw, index, end: index + key.length });
    }
  }
  // Mais longo primeiro quando começa no mesmo ponto ("b" não cobre "b c").
  candidatos.sort((a, b) => a.index - b.index || b.end - b.index - (a.end - a.index));
  const escolhidos: Mention[] = [];
  for (const c of candidatos) {
    if (escolhidos.some((e) => !(c.end <= e.index || c.index >= e.end))) continue;
    if (!mentionIsStrong(folded, c)) continue;
    escolhidos.push(c);
  }
  return escolhidos.sort((a, b) => a.index - b.index);
}

/**
 * Rótulos de UMA letra ("A", "B", "C") colidem com artigo/conjunção na prosa
 * ("A resposta é C"). Só conta como menção quando está em posição de rótulo:
 * fim de linha, antes de pontuação/conector/copula, ou depois de lista/cópula.
 * Em "A resposta correta é C", o "A" inicial é artigo (fica de fora) e o "C"
 * final é o rótulo.
 */
function mentionIsStrong(folded: string, m: Mention): boolean {
  if (m.key.length > 1) return true;
  const depois = folded.slice(m.end);
  const depoisTrim = depois.trimStart();
  if (depois.trim() === '') return true;
  if (/^[.,:;!?()\-–—]/.test(depoisTrim)) return true;
  if (/^[\/|]/.test(depoisTrim)) return true;
  const proxima = /^([a-z0-9]+)/.exec(depoisTrim)?.[1];
  const continuacao = new Set([
    'ou',
    'or',
    'e',
    'eh',
    'seria',
    'seja',
    'is',
    'are',
    'sao',
    'vs',
    'versus',
    'porque',
    'pois',
    'mas',
    'and',
    'because',
    'since',
    'portanto',
    'logo',
    'entao',
  ]);
  // Só é rótulo quando a próxima palavra é conector/continuação; palavra comum
  // depois de uma letra solta = artigo/preposição em prosa ("A resposta").
  return Boolean(proxima && continuacao.has(proxima));
}

/** "B ou C", "B/C", "B vs C", "B|C": conector de hesitação colado no rótulo. */
function hasConnectorHedge(folded: string, m: Mention): boolean {
  const depois = folded.slice(m.end);
  if (/^\s*(?:ou|or|e\/ou|versus|vs\.?)\s+\S/.test(depois)) return true;
  if (/^\s*[\/|]\s*\S/.test(depois)) return true;
  const antes = folded.slice(Math.max(0, m.index - 24), m.index);
  if (/\S+\s+(?:ou|or)\s*$/.test(antes)) return true;
  return /\S+[\/|]\s*$/.test(antes);
}

/** Negação curta antes do rótulo ("não é C"): não é voto firme em C. */
function isNegatedMention(folded: string, m: Mention): boolean {
  const antes = folded.slice(Math.max(0, m.index - 48), m.index);
  const tokens = antes.match(/[a-z0-9]+/g) ?? [];
  return tokens.slice(-4).some((t) => NEGATIONS.has(t));
}

/** Linha é pergunta? ("Urgente?", "Qual é..."). Pergunta nunca é resposta firme. */
function looksLikeQuestion(raw: string): boolean {
  const t = raw.trim();
  if (t === '') return false;
  if (/[?？]\s*$/u.test(t)) return true;
  const f = fold(t);
  return /^(?:qual|quais|quem|quando|onde|como|por que|porque|o que|sera que|is|are|what|which|who|when|where|how|should|does|do|can|could|would)\b/.test(
    f,
  );
}

/** Limpa a linha de resposta (markdown, lista, prefixo "Resposta:", aspas/pontuação das bordas). */
function cleanAnswerLine(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^```[A-Za-z0-9_-]*\s*/, '').replace(/```\s*$/, '');
  s = s.replace(/^(?:#{1,6}\s+|>\s*)+/, '');
  s = s.replace(/^(?:(?:[-*+•])\s+|\d+[.)]\s+)+/, '');
  s = s.replace(/\*\*([\s\S]+?)\*\*/g, '$1');
  s = s.replace(/__([\s\S]+?)__/g, '$1');
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,;:!?])/g, '$1$2');
  s = s.replace(/`([^`\n]+)`/g, '$1');
  s = s.replace(/^[*_`~\s]+|[*_`~\s]+$/g, '');
  s = s.replace(ANSWER_LEAD_RE, '').trim();
  for (let i = 0; i < 3; i += 1) {
    const t = s.replace(LABEL_PREFIX_RE, '').trim();
    if (t === s) break;
    s = t;
  }
  return s.replace(EDGE_JUNK, '').trim();
}

/** Linhas de conteúdo: sem vazias/fences e pulando UM cabeçalho sem rótulo ("## Resultado", "Análise:"). */
function contentLines(text: string, universe: LabelUniverse): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !/^```/.test(l));
  if (lines.length > 1) {
    const first = lines[0]!;
    const cleaned = cleanAnswerLine(first);
    const known = mentionsIn(fold(cleaned), universe).length;
    if (!cleaned || (known === 0 && (/^#{1,6}\s+/.test(first) || /:\s*$/.test(first)))) lines.shift();
  }
  return lines;
}

/** Resposta (já em texto) é hedge/ambígua? Usado para valores de JSON/objeto. */
function answerIsHedged(raw: string, universe: LabelUniverse): boolean {
  const t = raw.trim();
  if (t === '') return true;
  if (looksLikeQuestion(t)) return true;
  const exactKey = normalizeLabel(t);
  if (exactKey && universe.known.has(exactKey)) return false; // rótulo conhecido, mesmo com "ou" no nome
  const f = fold(t);
  if (UNCERTAINTY_RE.test(f)) return true;
  const mencoes = mentionsIn(f, universe);
  if (mencoes.length >= 2) return true;
  return mencoes.some((m) => hasConnectorHedge(f, m) || isNegatedMention(f, m));
}

/** Fim da região balanceada que começa em `start` ('{' ou '['), respeitando strings/escapes. */
function balancedEnd(text: string, start: number): number {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

interface JsonCandidate {
  text: string;
  /** true = resposta inteira ou o conteúdo de um fence (JSON "de verdade"). */
  whole: boolean;
}

/** Candidatos a JSON: texto inteiro, fences e objetos `{…}` balanceados no meio da prosa. */
function jsonCandidates(text: string): JsonCandidate[] {
  const out: JsonCandidate[] = [];
  const trimmed = text.trim();
  if (trimmed !== '') out.push({ text: trimmed, whole: true });
  const fence = /```(?:json|JSON)?[^\n]*\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(text)) !== null) {
    const inner = m[1]?.trim();
    if (inner) out.push({ text: inner, whole: true });
  }
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '{') continue;
    const end = balancedEnd(text, i);
    if (end > i) out.push({ text: text.slice(i, end + 1), whole: false });
  }
  const vistos = new Map<string, JsonCandidate>();
  for (const c of out) {
    const prev = vistos.get(c.text);
    if (!prev || (c.whole && !prev.whole)) vistos.set(c.text, c);
  }
  return [...vistos.values()];
}

interface ScalarLeaf {
  key: string;
  value: string | number | boolean;
}

function collectScalarLeaves(v: unknown, key: string, out: ScalarLeaf[]): void {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
    out.push({ key, value: v });
    return;
  }
  if (Array.isArray(v)) {
    for (const item of v) collectScalarLeaves(item, key, out);
    return;
  }
  if (v && typeof v === 'object') {
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      collectScalarLeaves(child, k, out);
    }
  }
}

type JsonAnswerResult =
  | { kind: 'none' }
  | { kind: 'ambiguous' }
  | { kind: 'answer'; answer: LabelAuditAnswer };

/** Resposta de UM valor JSON parseado: chave de rótulo vence; objeto de 1 folha vale. */
function answerFromJsonValue(
  parsed: unknown,
  universe: LabelUniverse,
  requireLabelKey: boolean,
): JsonAnswerResult {
  const leaves: ScalarLeaf[] = [];
  collectScalarLeaves(parsed, '', leaves);
  if (leaves.length === 0) return { kind: 'none' };
  const labelLeaves = leaves.filter((l) => LABEL_JSON_KEYS.has(normalizeKeyOf(l.key)));
  let selected: ScalarLeaf[];
  if (labelLeaves.length > 0) {
    selected = labelLeaves;
  } else if (requireLabelKey) {
    return { kind: 'none' };
  } else {
    const nonMeta = leaves.filter((l) => !META_JSON_KEYS.has(normalizeKeyOf(l.key)));
    if (nonMeta.length === 1) selected = nonMeta;
    else if (nonMeta.length === 0) return { kind: 'none' };
    else return { kind: 'ambiguous' };
  }
  const texts = selected.map((l) => String(l.value).trim());
  if (texts.some((t) => t === '')) return { kind: 'ambiguous' };
  const keys = texts.map((t) => normalizeLabel(t));
  if (keys.some((k) => k === '') || new Set(keys).size > 1) return { kind: 'ambiguous' };
  const raw = texts[0]!;
  if (answerIsHedged(raw, universe)) return { kind: 'ambiguous' };
  // Outro campo do JSON não pode NEGAR a resposta ("label":"C" +
  // "explicacao":"não é C") — contradição = sem voto firme.
  const rawKey = normalizeLabel(raw);
  for (const other of leaves) {
    if (selected.includes(other)) continue;
    if (typeof other.value !== 'string') continue;
    const f = fold(other.value);
    const ms = mentionsIn(f, universe);
    if (ms.some((m) => m.key === rawKey && (isNegatedMention(f, m) || hasConnectorHedge(f, m)))) {
      return { kind: 'ambiguous' };
    }
  }
  const ans = canonicalAnswer(raw, universe);
  return ans ? { kind: 'answer', answer: ans } : { kind: 'ambiguous' };
}

interface JsonExtraction {
  /** true = achou JSON com resposta (ou ambíguo); false = nenhum JSON respondível. */
  found: boolean;
  /** null com `found: true` = JSON ambíguo/hedge (não vota, não cai para prosa). */
  answer: LabelAuditAnswer | null;
}

/** Extrai a resposta de um JSON de resposta (inteiro, em fence ou embutido na prosa). */
function labelFromJson(text: string, universe: LabelUniverse): JsonExtraction {
  let found = false;
  let answer: LabelAuditAnswer | null = null;
  for (const cand of jsonCandidates(text)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(cand.text);
    } catch {
      continue;
    }
    const r = answerFromJsonValue(parsed, universe, !cand.whole);
    if (r.kind === 'none') continue;
    found = true;
    if (r.kind === 'ambiguous') return { found: true, answer: null };
    if (!cand.whole) {
      // Objeto embutido na prosa: a prosa em volta não pode hesitar nem afirmar
      // outro rótulo (senão o JSON não é a resposta inequívoca).
      const around = text.replace(cand.text, ' ');
      const aroundFold = fold(around);
      if (UNCERTAINTY_RE.test(aroundFold)) return { found: true, answer: null };
      const mencoes = mentionsIn(aroundFold, universe);
      if (
        mencoes.some(
          (m) => m.key !== r.answer.key || isNegatedMention(aroundFold, m) || hasConnectorHedge(aroundFold, m),
        )
      ) {
        return { found: true, answer: null };
      }
    }
    if (answer === null) answer = r.answer;
    else if (answer.key !== r.answer.key) return { found: true, answer: null };
  }
  return { found, answer };
}

/** Escada textual: rótulo exato → primeira linha (ou única menção) → resposta curta fora do universo. */
function labelFromText(text: string, universe: LabelUniverse): LabelAuditAnswer | null {
  const lines = contentLines(text, universe);
  if (lines.length === 0) return null;
  const primeira = lines[0]!;
  const limpa = cleanAnswerLine(primeira);
  const pergunta = looksLikeQuestion(primeira) || looksLikeQuestion(limpa);

  // 1. Resposta é exatamente um rótulo conhecido (tolera pontuação/aspas/prefixo).
  if (!pergunta && limpa !== '') {
    const exato = normalizeLabel(limpa);
    const known = universe.known.get(exato);
    if (known !== undefined) return { answer: known, key: exato };
  }
  if (pergunta) return null;

  const foldPrimeira = fold(limpa);
  if (UNCERTAINTY_RE.test(foldPrimeira)) return null;

  // 2. Primeira linha: exatamente uma menção a rótulo, sem hedge/negação.
  const mencoesPrimeira = mentionsIn(foldPrimeira, universe);
  if (mencoesPrimeira.length > 1) return null;
  if (mencoesPrimeira.length === 1) {
    const m = mencoesPrimeira[0]!;
    if (hasConnectorHedge(foldPrimeira, m) || isNegatedMention(foldPrimeira, m)) return null;
    return { answer: m.raw, key: m.key };
  }

  // 3. Texto inteiro: exatamente UMA menção a rótulo, sem hedge/negação.
  const todoFold = fold(lines.join('\n'));
  if (UNCERTAINTY_RE.test(todoFold) || REFUSAL_RE.test(todoFold)) return null;
  const mencoesTodas = mentionsIn(todoFold, universe);
  const chaves = new Set(mencoesTodas.map((m) => m.key));
  if (chaves.size > 1) return null;
  if (chaves.size === 1) {
    if (
      mencoesTodas.some(
        (m) => hasConnectorHedge(todoFold, m) || isNegatedMention(todoFold, m),
      )
    ) {
      return null;
    }
    const m = mencoesTodas[0]!;
    return { answer: m.raw, key: m.key };
  }

  // 4. Resposta curta fora do universo de rótulos (errada, mas dá para agrupar:
  //    "D" / "Urgente"). Prosa longa sem rótulo não vira voto.
  if (limpa === '') return null;
  const foldLimpa = fold(limpa);
  if (REFUSAL_RE.test(foldLimpa) || UNCERTAINTY_RE.test(foldLimpa)) return null;
  if (limpa.endsWith(':')) return null;
  if (limpa.length > 80) return null;
  const palavras = limpa.split(/\s+/).filter(Boolean);
  if (palavras.length > SHORT_LABEL_MAX_WORDS) return null;
  const key = normalizeLabel(limpa);
  if (!key) return null;
  return { answer: limpa, key };
}

/** Extrai a resposta de uma resposta que deveria ser rótulo (string/lista de alternativas). */
function extractLabelAnswer(text: string, universe: LabelUniverse): LabelAuditAnswer | null {
  const json = labelFromJson(text, universe);
  if (json.found) return json.answer; // JSON ambíguo/hedge não cai para a prosa
  return labelFromText(text, universe);
}

function scalarString(v: unknown): string | null {
  if (typeof v === 'string') {
    const t = v.trim();
    return t === '' ? null : v;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (
    Array.isArray(v) &&
    v.length === 1 &&
    (typeof v[0] === 'string' || typeof v[0] === 'number' || typeof v[0] === 'boolean')
  ) {
    const t = String(v[0]).trim();
    return t === '' ? null : String(v[0]);
  }
  return null;
}

/** `expected` campo→valor: campo único aceita prosa com o valor; múltiplos exigem JSON completo. */
function extractObjectAnswer(
  text: string,
  expected: Record<string, string | number | boolean>,
  labelSet?: readonly string[],
): LabelAuditAnswer | null {
  const entries = Object.entries(expected);
  if (entries.length === 0) return null;
  if (entries.length === 1) {
    const [field, value] = entries[0]!;
    const universe = labelUniverse([String(value)], labelSet);
    const raw = extractJsonField(text, field);
    if (raw !== undefined) {
      const scalar = scalarString(raw);
      if (scalar === null) return null; // campo presente, mas lista/objeto: ambíguo
      if (answerIsHedged(scalar, universe)) return null;
      return canonicalAnswer(scalar, universe);
    }
    return extractLabelAnswer(text, universe);
  }
  // Vários campos: o JSON precisa trazer TODOS; o consenso é o objeto canônico.
  const valores: Record<string, unknown> = {};
  for (const [field, _value] of entries) {
    const raw = extractJsonField(text, field);
    if (raw === undefined) return null;
    if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') return null;
    const s = String(raw).trim();
    if (s === '' || looksLikeQuestion(s) || UNCERTAINTY_RE.test(fold(s))) return null;
    valores[field] = raw;
  }
  const answer = canonicalJson(valores);
  return { answer, key: answer };
}

/**
 * Extrai a resposta de UMA resposta gravada, de forma determinística e robusta
 * a formato (rótulo puro, "Resposta: C", JSON/fence, prosa, markdown). Devolve
 * `null` para hedge ("B ou C", "talvez", pergunta), recusa e o que não tem
 * resposta extraível — hedge NÃO conta voto.
 */
export function extractAuditAnswer(
  text: string,
  expected: ExpectedSpec,
  labelSet?: readonly string[],
): LabelAuditAnswer | null {
  if (typeof text !== 'string' || text.trim() === '') return null;
  if (typeof expected === 'object' && !Array.isArray(expected)) {
    return extractObjectAnswer(text, expected, labelSet);
  }
  const universe = labelUniverse(expected, labelSet);
  return extractLabelAnswer(text, universe);
}

// ----------------------------------------------------------------------------
// Alvo esperado e votos
// ----------------------------------------------------------------------------

interface ExpectedTargets {
  /** Display do rótulo esperado. */
  label: string;
  /** Chaves aceitas (qualquer uma = resposta correta). */
  acceptedKeys: Set<string>;
  /** Chave canônica dos votos corretos. */
  canonicalKey: string;
  /** Display canônico dos votos corretos. */
  canonicalAnswer: string;
  /** rótulo normalizado → display (para o consenso). */
  known: Map<string, string>;
}

/** Converte o `expected` no alvo de comparação (e no display do rótulo). */
function expectedTargets(expected: ExpectedSpec, labelSet?: readonly string[]): ExpectedTargets | null {
  if (typeof expected === 'object' && !Array.isArray(expected)) {
    const entries = Object.entries(expected);
    if (entries.length === 0) return null;
    if (entries.length === 1) {
      const value = String(entries[0]![1]);
      const universe = labelUniverse([value], labelSet);
      const canonicalKey = [...universe.accepted][0];
      if (!canonicalKey) return null;
      const canonicalAnswer = universe.known.get(canonicalKey) ?? value;
      return {
        label: canonicalAnswer,
        acceptedKeys: universe.accepted,
        canonicalKey,
        canonicalAnswer,
        known: universe.known,
      };
    }
    const key = canonicalJson(expected);
    return {
      label: key,
      acceptedKeys: new Set([key]),
      canonicalKey: key,
      canonicalAnswer: key,
      known: new Map(),
    };
  }
  const universe = labelUniverse(expected, labelSet);
  const canonicalKey = [...universe.accepted][0];
  if (!canonicalKey) return null;
  const canonicalAnswer = universe.known.get(canonicalKey) ?? universe.label;
  return {
    label: universe.label,
    acceptedKeys: universe.accepted,
    canonicalKey,
    canonicalAnswer,
    known: universe.known,
  };
}

/** Regras do verificador estrito que significam "não houve voto firme". */
const NO_VOTE_RULES = new Set<GroundTruthRule>([
  'empty',
  'no-expected',
  'negated',
  'hedged',
  'json-ambiguous',
]);

interface AuditVote {
  correct: boolean;
  key: string;
  answer: string;
  modelId: string;
}

interface ScenarioBucket {
  key: string;
  id: string;
  question: string;
  label: string;
  targets: ExpectedTargets;
  votes: AuditVote[];
}

/** Identidade do cenário: `spec.id` (biblioteca) ou hash de pergunta+contexto. */
function scenarioIdentity(spec: LabelAuditSpecInput): { key: string; id: string } {
  const id = typeof spec.id === 'string' ? spec.id.trim() : '';
  if (id !== '') return { key: `id:${id}`, id };
  const hash = contentHash({
    question: typeof spec.question === 'string' ? spec.question : '',
    productContext: typeof spec.productContext === 'string' ? spec.productContext : '',
  });
  const hex = hash.replace(/^sha256:/, '');
  return { key: `q:${hash}`, id: `q-${hex.slice(0, 12)}` };
}

function distinctModels(votes: readonly AuditVote[]): string[] {
  return [...new Set(votes.map((v) => v.modelId).filter((m) => m !== ''))].sort();
}

/** Display do consenso: rótulo canônico conhecido, senão a forma mais frequente. */
function consensusDisplay(bucket: ScenarioBucket, votes: readonly AuditVote[]): string {
  const known = bucket.targets.known.get(votes[0]!.key);
  if (known !== undefined) return known;
  const contagem = new Map<string, number>();
  for (const v of votes) contagem.set(v.answer, (contagem.get(v.answer) ?? 0) + 1);
  let melhor = votes[0]!.answer;
  let n = 0;
  for (const [answer, c] of contagem) {
    if (c > n) {
      melhor = answer;
      n = c;
    }
  }
  return melhor;
}

/** Avalia UM cenário: devolve o suspeito (ou null). */
function suspectOf(bucket: ScenarioBucket): LabelSuspect | null {
  const total = bucket.votes.length;
  if (total === 0) return null;
  const errados = bucket.votes.filter((v) => !v.correct);
  if (errados.length === 0) return null;

  // Agrupa os votos ERRADOS pela resposta extraída (votos em rótulo aceito não
  // formam grupo de suspeita; por segurança ficam fora).
  const grupos = new Map<string, AuditVote[]>();
  for (const v of errados) {
    if (bucket.targets.acceptedKeys.has(v.key)) continue;
    const atual = grupos.get(v.key) ?? [];
    atual.push(v);
    grupos.set(v.key, atual);
  }
  const candidatos = [...grupos.entries()].map(([key, votes]) => ({ key, votes }));
  if (candidatos.length === 0) return null;

  // (a) 2+ MODELOS distintos com a mesma resposta extraída ≠ rótulo → forte.
  const fortes = candidatos
    .filter((g) => distinctModels(g.votes).length >= 2)
    .sort(
      (a, b) =>
        b.votes.length - a.votes.length ||
        distinctModels(b.votes).length - distinctModels(a.votes).length ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );
  if (fortes.length > 0) {
    const g = fortes[0]!;
    return {
      id: bucket.id,
      question: bucket.question,
      label: bucket.label,
      consensus: consensusDisplay(bucket, g.votes),
      support: { agree: g.votes.length, total },
      level: 'forte',
      models: distinctModels(g.votes),
    };
  }

  // (b) TODOS erram e ≥80% concordam entre si → fraco (um só modelo; se fossem
  //     2+, (a) já teria pego). Um único voto não é "concordância".
  if (total < 2 || errados.length !== total) return null;
  const top = candidatos.sort(
    (a, b) => b.votes.length - a.votes.length || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  )[0]!;
  if (top.votes.length / total < 0.8 - 1e-9) return null;
  return {
    id: bucket.id,
    question: bucket.question,
    label: bucket.label,
    consensus: consensusDisplay(bucket, top.votes),
    support: { agree: top.votes.length, total },
    level: 'fraco',
    models: distinctModels(top.votes),
  };
}

const LEVEL_RANK: Record<LabelAuditLevel, number> = { forte: 0, fraco: 1 };
const cmpText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ----------------------------------------------------------------------------
// Entrada pública
// ----------------------------------------------------------------------------

/**
 * Auditoria de rótulos suspeitos sobre as respostas gravadas de UMA run ou de
 * uma sessão (lista de runs — as iterações/holdout da sessão). Puro e
 * read-only: não muta records nem placar.
 *
 * Devolve `null` quando NENHUM cenário tem `expected` (é o critério de "sem
 * expected o bloco não aparece" nas superfícies CLI). Com `expected` presente,
 * o relatório existe mesmo sem suspeitos (e mesmo sem respostas).
 */
export function auditLabelSuspects(
  input: LabelAuditRunInput | readonly LabelAuditRunInput[],
): LabelAuditReport | null {
  const runs: readonly LabelAuditRunInput[] = Array.isArray(input)
    ? input
    : [input as LabelAuditRunInput];

  const buckets = new Map<string, ScenarioBucket>();
  let hedged = 0;
  let ignored = 0;

  for (const run of runs) {
    if (!run || !Array.isArray(run.stages)) continue;
    const modelByContestant = new Map<string, string>();
    for (const c of run.contestants ?? []) {
      if (typeof c?.id === 'string' && c.id !== '') {
        modelByContestant.set(c.id, typeof c.modelId === 'string' && c.modelId.trim() ? c.modelId.trim() : c.id);
      }
    }
    for (const stage of run.stages) {
      const spec = stage?.spec;
      if (!spec || spec.expected === undefined) continue;
      const targets = expectedTargets(spec.expected, spec.labelSet);
      if (!targets) continue;
      const ident = scenarioIdentity(spec);
      let expectedSig: string;
      try {
        expectedSig = canonicalJson(spec.expected);
      } catch {
        continue; // expected não serializável (não deveria acontecer em record)
      }
      const groupKey = `${ident.key}\u0000${expectedSig}`;
      let bucket = buckets.get(groupKey);
      if (!bucket) {
        bucket = {
          key: groupKey,
          id: ident.id,
          question: typeof spec.question === 'string' ? spec.question : '',
          label: targets.label,
          targets,
          votes: [],
        };
        buckets.set(groupKey, bucket);
      }
      for (const r of stage.responses ?? []) {
        if (!r) {
          ignored += 1;
          continue;
        }
        const status = typeof r.status === 'string' ? r.status : undefined;
        if (status === 'error' || status === 'blocked') {
          ignored += 1;
          continue;
        }
        const text = typeof r.text === 'string' ? r.text : '';
        if (text.trim() === '') {
          ignored += 1;
          continue;
        }
        const cid = typeof r.contestantId === 'string' ? r.contestantId : undefined;
        const modelId =
          (typeof r.modelId === 'string' && r.modelId.trim() ? r.modelId.trim() : undefined) ??
          (cid ? modelByContestant.get(cid) : undefined) ??
          cid ??
          '?';

        const verdict = matchExpected(text, spec.expected, { labelSet: spec.labelSet });
        if (verdict.verdict === 'resolve') {
          bucket.votes.push({
            correct: true,
            key: targets.canonicalKey,
            answer: targets.canonicalAnswer,
            modelId,
          });
          continue;
        }
        if (NO_VOTE_RULES.has(verdict.rule)) {
          hedged += 1;
          continue;
        }
        const extraida = extractAuditAnswer(text, spec.expected, spec.labelSet);
        if (!extraida) {
          hedged += 1;
          continue;
        }
        if (targets.acceptedKeys.has(extraida.key)) {
          // A extração achou o rótulo aceito e não houve hedge/negação/JSON
          // ambíguo: o verificador estrito pode ter rebaixado por formato (ex.:
          // "A resposta é B" com labelSet de letras → 'multi-label' pelo artigo
          // "A"), mas para a auditoria o modelo respondeu o rótulo.
          bucket.votes.push({
            correct: true,
            key: targets.canonicalKey,
            answer: targets.canonicalAnswer,
            modelId,
          });
          continue;
        }
        bucket.votes.push({ correct: false, key: extraida.key, answer: extraida.answer, modelId });
      }
    }
  }

  if (buckets.size === 0) return null;

  let audited = 0;
  let votes = 0;
  const suspects: LabelSuspect[] = [];
  for (const bucket of buckets.values()) {
    votes += bucket.votes.length;
    if (bucket.votes.length === 0) continue;
    audited += 1;
    const s = suspectOf(bucket);
    if (s) suspects.push(s);
  }
  suspects.sort(
    (a, b) =>
      LEVEL_RANK[a.level] - LEVEL_RANK[b.level] ||
      b.support.agree - a.support.agree ||
      b.support.total - a.support.total ||
      cmpText(a.id, b.id),
  );
  return {
    scenarios: buckets.size,
    audited,
    votes,
    hedged,
    ignored,
    suspects,
  };
}

/** Conveniência: auditoria de uma run só (`RunRecord` é estruturalmente compatível). */
export function auditRunLabelSuspects(run: LabelAuditRunInput): LabelAuditReport | null {
  return auditLabelSuspects(run);
}

/** Display do rótulo de um suspeito para linhas de texto (ex.: `C`). */
export function labelSuspectSupportText(s: Pick<LabelSuspect, 'support'>): string {
  return `${s.support.agree} de ${s.support.total}`;
}

/** Linha curta de um suspeito (mesma leitura no `runs show` e no `library review --suspects`). */
export function formatLabelSuspectLine(s: LabelSuspect): string {
  const modelos = s.models.length === 1 ? `1 modelo: ${s.models[0]}` : `${s.models.length} modelos: ${s.models.join(', ')}`;
  return `[${s.level}] ${s.id} — rótulo "${s.label}" → consenso "${s.consensus}" (apoio ${labelSuspectSupportText(s)}; ${modelos})`;
}
