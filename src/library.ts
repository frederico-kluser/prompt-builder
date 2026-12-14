// Persistência da biblioteca de cenários+gabaritos (F1 do PLANO-PARIDADE).
//
// Local-first e coerente com o resto do projeto: vive em `<dataDir>/library/`,
// onde `dataDir` é o MESMO das runs (`storage.ts` — `./data` no servidor,
// `~/.prompt-builder` no CLI, `PROMPT_BUILDER_HOME`/`--data-dir` sobrescrevem).
// Um arquivo por item (`items/<id>.json`): diffável em git, seed idempotente por
// id, escrita atômica (tmp + rename) como `storage.ts`.
//
// A LÓGICA (shape, validação, gabarito obrigatório, cobertura) mora em
// `src/engine/libraryCore.ts` (fonte única dos dois motores); aqui é só disco.

import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { ensurePrivateDataDir, getDataDir, writePrivateDataFile } from './storage.js';
import {
  isSafePathSegment,
  resolveInside,
  UnsafePathError,
  writePrivateFileAtomic,
} from './pathSafety.js';
import {
  computeContentHash,
  coverageReport,
  hasGabarito,
  isLibraryTier,
  itemSliceKeys,
  LIBRARY_TIERS,
  labelIssue,
  mergeSeedItems,
  normalizeLibraryItem,
  normalizeLibraryItemPreserving,
  parseObservedAt,
  toStageSpec,
  type CoverageReport,
  type CoverageTargets,
  type LibraryItem,
  type LibraryProfile,
  type LibraryGoldSample,
  type LibraryTier,
  type ScenarioRules,
  type SeedResult,
} from './engine/libraryCore.js';
import {
  EXCHANGE_FORMAT,
  EXCHANGE_MANIFEST_FILE,
  alteredOrLostFields,
  buildExchangeBundle,
  isSingleFileBundle,
  parseExchangeBundle,
  type ExchangeBundle,
  type ExchangeManifestFile,
  type ExchangeSingleFile,
} from './engine/exchange.js';
import {
  HOLDOUT_LEDGER_FILE,
  HOLDOUT_LEDGER_FORMAT,
  HOLDOUT_SPLIT_FILE,
  HOLDOUT_SPLIT_FORMAT,
  holdoutLedgerLine,
  holdoutSplitFromPlan,
  parseHoldoutLedger,
  parseHoldoutSplitFile,
  rotateHoldoutRoles,
  type HoldoutLedgerEntry,
  type HoldoutRotateEntry,
  type HoldoutRoles,
  type HoldoutSplitFile,
  type ResolvedHoldoutPlan,
} from './engine/holdoutPlan.js';
import { HOLDOUT_RATIO_DEFAULT } from './holdout.js';
import { SCENARIO_PACK_FORMAT, SCENARIO_PACK_FORMAT_LEGACY } from './scenarioPack.js';
import { checkImportPii } from './engine/pii.js';
import { contentHash as jcsContentHash } from './engine/hash.js';
import {
  DEFAULT_ECHO_THRESHOLD,
  dedupeSemantic,
  exactPairKey,
  normPrompt,
  rougeL,
  type DedupeReport,
  type EmbedFn,
} from './dedup.js';
import { normalizeLabel, type ExpectedSpec } from './engine/groundTruth.js';
import { mulberry32 } from './stats.js';
import {
  getFieldPath,
  jsonlLinesFromChunks,
  parseCsvRows,
  parseJsonlLine,
} from './engine/tabular.js';
import { isControlSignal, type BudgetSnapshot } from './budget.js';
import type { LibraryGoldSampling, ScenarioPack, StageSpec } from './types.js';

function libraryDir(): string {
  return path.join(getDataDir(), 'library');
}

// IMPL-024: perfil e item viram SEGMENTO de caminho — validados e contidos.
// Sem isto, `library drop --profile ../..` virava `rm -rf` do diretório PAI do
// data dir, e um item importado com id `../../x` era gravado fora da biblioteca.
function segmento(valor: string, oque: 'perfil' | 'item'): string {
  if (!isSafePathSegment(valor)) {
    throw new UnsafePathError(`Id de ${oque} inválido: sem "/", "\\", ":", ".." nem espaço nas pontas.`);
  }
  return valor;
}

function profileDir(profileId: string): string {
  return resolveInside(libraryDir(), segmento(profileId, 'perfil'));
}

function itemsDir(profileId: string): string {
  return path.join(profileDir(profileId), 'items');
}

function profileFile(profileId: string): string {
  return path.join(profileDir(profileId), 'profile.json');
}

function itemFile(profileId: string, itemId: string): string {
  return resolveInside(itemsDir(profileId), `${segmento(itemId, 'item')}.json`);
}

// IMPL-024: a biblioteca mora no data dir (ao lado da key) e guarda cenários e
// gabaritos — diretórios 0700 (raiz, library/, perfil, items/) e arquivos
// 0600, com chmod explícito que corrige uma biblioteca antiga 0755/0644.
async function writeAtomic(target: string, data: string): Promise<void> {
  await writePrivateDataFile(target, data);
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf-8')) as T;
  } catch {
    return undefined;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

// ----------------------------------------------------------------------------
// Perfis
// ----------------------------------------------------------------------------

export async function listProfiles(): Promise<LibraryProfile[]> {
  let entradas: string[] = [];
  try {
    entradas = await fs.readdir(libraryDir());
  } catch {
    return []; // biblioteca ainda não existe = vazia, não erro
  }
  const perfis: LibraryProfile[] = [];
  for (const nome of entradas.sort()) {
    if (!isSafePathSegment(nome)) continue; // entrada estranha no disco não derruba a listagem
    const p = await readJson<LibraryProfile>(profileFile(nome));
    if (p?.id) perfis.push(p);
  }
  return perfis;
}

export async function getProfile(profileId: string): Promise<LibraryProfile | undefined> {
  return readJson<LibraryProfile>(profileFile(profileId));
}

/**
 * Cria (ou atualiza os metadados de) um perfil. `scenarioRules`/
 * `coverageTargets` são opcionais. E5: `goldSampling`/`goldSample` (origem do
 * ouro) são preservados quando não informados; `goldSample: null` limpa o
 * sorteio (ex.: ao marcar o ouro como `convenience`).
 */
export async function saveProfile(input: {
  id: string;
  name: string;
  description?: string;
  scenarioRules?: ScenarioRules;
  coverageTargets?: CoverageTargets;
  goldSampling?: LibraryGoldSampling;
  goldSample?: LibraryGoldSample | null;
}): Promise<LibraryProfile> {
  const existente = await getProfile(input.id);
  const { goldSample: _goldSampleAnterior, ...restoExistente } = existente ?? {};
  const goldSampling = input.goldSampling ?? existente?.goldSampling;
  const goldSample =
    input.goldSample === null ? undefined : (input.goldSample ?? existente?.goldSample);
  const perfil: LibraryProfile = {
    ...restoExistente,
    id: input.id,
    name: input.name || input.id,
    description: input.description ?? existente?.description,
    createdAt: existente?.createdAt ?? nowIso(),
    updatedAt: nowIso(),
    scenarioRules: input.scenarioRules ?? existente?.scenarioRules,
    coverageTargets: input.coverageTargets ?? existente?.coverageTargets,
    ...(goldSampling !== undefined ? { goldSampling } : {}),
    ...(goldSample !== undefined ? { goldSample } : {}),
  };
  await writeAtomic(profileFile(input.id), JSON.stringify(perfil, null, 2));
  return perfil;
}

// ----------------------------------------------------------------------------
// E5 — ouro parcial: sorteio determinístico e origem (`goldSampling`)
// ----------------------------------------------------------------------------

/** Resultado de `library gold sample`. */
export type GoldSampleResult =
  | {
      ok: true;
      profile: string;
      sampling: 'random';
      n: number;
      seed: number;
      ids: string[];
      drawnAt: string;
      available: number;
    }
  | {
      ok: false;
      code: 'library.gold_empty' | 'library.gold_invalid_size';
      message: string;
      available: number;
    };

/**
 * `library gold sample --profile <id> -n N --seed S` (E5): sorteia N ids SEM
 * reposição entre os itens do perfil, de forma DETERMINÍSTICA (seed), e grava
 * o sorteio em `profile.json` (`goldSampling: 'random'` + `goldSample`).
 *
 * NÃO rotula nada: o rótulo (`expected`) é escrito por gente (ou importado).
 * O estimador PPI++ só roda quando os itens com `expected` da seleção são
 * exatamente os sorteados aqui — o sorteio precisa ser aleatório de verdade.
 * A ordem canônica dos ids é lexicográfica, então a mesma seed sempre devolve
 * os mesmos ids.
 */
export async function sampleGold(
  profileId: string,
  opts: { n: number; seed: number },
): Promise<GoldSampleResult> {
  const itens = await listItems(profileId);
  const available = itens.length;
  if (available === 0) {
    return {
      ok: false,
      code: 'library.gold_empty',
      message: `Perfil "${profileId}" sem itens para sortear o ouro. Rode \`library add/seed --profile ${profileId}\`.`,
      available,
    };
  }
  const n = Math.floor(opts.n);
  const seed = Math.trunc(opts.seed);
  if (!Number.isFinite(n) || n < 1 || n > available || !Number.isFinite(seed)) {
    return {
      ok: false,
      code: 'library.gold_invalid_size',
      message: `--n deve ser inteiro entre 1 e ${available} (itens do perfil "${profileId}").`,
      available,
    };
  }
  // Fisher-Yates parcial sobre os ids ordenados: determinístico pela seed.
  const idsOrdenados = itens.map((i) => i.id).sort();
  const rng = mulberry32(seed >>> 0);
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(rng() * (idsOrdenados.length - i));
    [idsOrdenados[i], idsOrdenados[j]] = [idsOrdenados[j]!, idsOrdenados[i]!];
  }
  const ids = idsOrdenados.slice(0, n).sort();
  const drawnAt = nowIso();
  const existente = await getProfile(profileId);
  const perfil: LibraryProfile = {
    ...(existente ?? {}),
    id: profileId,
    name: existente?.name ?? profileId,
    createdAt: existente?.createdAt ?? drawnAt,
    updatedAt: drawnAt,
    goldSampling: 'random',
    goldSample: { sampling: 'random', n, seed, ids, drawnAt },
  };
  await writeAtomic(profileFile(profileId), JSON.stringify(perfil, null, 2));
  return { ok: true, profile: profileId, sampling: 'random', n, seed, ids, drawnAt, available };
}

/** Resultado de `library gold mark`. */
export type MarkGoldResult =
  | { ok: true; profile: string; sampling: 'convenience'; sampledCleared: boolean }
  | { ok: false; code: 'library.profile_missing'; message: string };

/**
 * Marca o ouro do perfil como `convenience` (escolhido à mão): o estimador
 * PPI++ fica DESLIGADO com aviso explícito, e o sorteio antigo é limpo para
 * não deixar um `goldSample` contraditório no perfil.
 */
export async function markGoldConvenience(profileId: string): Promise<MarkGoldResult> {
  const existente = await getProfile(profileId);
  if (!existente) {
    return {
      ok: false,
      code: 'library.profile_missing',
      message: `Perfil "${profileId}" não encontrado. Rode \`library init --profile ${profileId}\`.`,
    };
  }
  const { goldSample: anterior, ...resto } = existente;
  const perfil: LibraryProfile = {
    ...resto,
    updatedAt: nowIso(),
    goldSampling: 'convenience',
  };
  await writeAtomic(profileFile(profileId), JSON.stringify(perfil, null, 2));
  return { ok: true, profile: profileId, sampling: 'convenience', sampledCleared: anterior !== undefined };
}

/** Estado do ouro de um perfil (para `library gold show`). */
export interface GoldStatus {
  profile: string;
  /** `null` = perfil sem origem declarada. */
  goldSampling: LibraryGoldSampling | null;
  goldSample: LibraryGoldSample | null;
  /** Ids dos itens com `expected` (o ouro efetivo). */
  goldIds: string[];
  /** Ids sorteados no `goldSample` (vazio sem sorteio). */
  sampledIds: string[];
  items: number;
  /** Todos os itens sorteados presentes no perfil têm `expected`? */
  sampleLabeled: boolean;
}

/** Inspeciona o ouro do perfil: origem declarada, sorteio e itens com `expected`. */
export async function goldStatus(profileId: string): Promise<GoldStatus> {
  const [perfil, itens] = await Promise.all([getProfile(profileId), listItems(profileId)]);
  const goldIds = itens.filter((i) => i.expected !== undefined).map((i) => i.id).sort();
  const sampledIds = [...(perfil?.goldSample?.ids ?? [])].sort();
  const goldSet = new Set(goldIds);
  return {
    profile: profileId,
    goldSampling: perfil?.goldSampling ?? null,
    goldSample: perfil?.goldSample ?? null,
    goldIds,
    sampledIds,
    items: itens.length,
    sampleLabeled: sampledIds.length > 0 && sampledIds.every((id) => goldSet.has(id)),
  };
}

export async function deleteProfile(profileId: string): Promise<boolean> {
  const dir = profileDir(profileId); // FORA do try: id inválido lança, não vira "false"
  try {
    await fs.rm(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

// ----------------------------------------------------------------------------
// Itens
// ----------------------------------------------------------------------------

export async function listItems(profileId: string): Promise<LibraryItem[]> {
  let arquivos: string[] = [];
  try {
    arquivos = await fs.readdir(itemsDir(profileId));
  } catch {
    return [];
  }
  const itens: LibraryItem[] = [];
  for (const arq of arquivos.filter((f) => f.endsWith('.json')).sort()) {
    const item = await readJson<LibraryItem>(path.join(itemsDir(profileId), arq));
    if (item?.id) itens.push(item);
  }
  return itens;
}

export async function getItem(profileId: string, itemId: string): Promise<LibraryItem | undefined> {
  return readJson<LibraryItem>(itemFile(profileId, itemId));
}

/** Grava itens validados (um arquivo por item). Retorna contagens. */
export async function saveItems(
  profileId: string,
  items: LibraryItem[],
): Promise<{ added: number; updated: number }> {
  if (items.length === 0) return { added: 0, updated: 0 };
  // D1: lote grande (5.000 itens de CSV/JSONL) não pode pagar `mkdir`/`chmod`
  // da árvore inteira por item. Garante o diretório UMA vez e usa o MESMO
  // protocolo atômico/0600 (`writePrivateFileAtomic`) em cada arquivo.
  await ensurePrivateDataDir(itemsDir(profileId));
  let added = 0;
  let updated = 0;
  // Id repetido no MESMO lote (não deveria acontecer em import/seed, mas
  // `saveItems` é público): mantém o caminho sequencial para a contagem
  // `added`/`updated` ser exatamente a de antes.
  if (new Set(items.map((i) => i.id)).size !== items.length) {
    for (const item of items) {
      const file = itemFile(profileId, item.id);
      const jaExiste = await fs.access(file).then(
        () => true,
        () => false,
      );
      if (jaExiste) updated++;
      else added++;
      await writePrivateFileAtomic(file, JSON.stringify(item, null, 2));
    }
    return { added, updated };
  }
  // Escrita em lotes concorrentes (I/O-bound): 5.000 arquivos em série passam
  // de 9 s em disco externo; em lotes de 32 o import de 5.000 linhas fica bem
  // abaixo do teto de 10 s. Tmp único por arquivo → sem corrida entre escritas.
  const CONCORRENCIA = 32;
  for (let i = 0; i < items.length; i += CONCORRENCIA) {
    const lote = items.slice(i, i + CONCORRENCIA);
    const res = await Promise.all(
      lote.map(async (item) => {
        const file = itemFile(profileId, item.id);
        const jaExiste = await fs.access(file).then(
          () => true,
          () => false,
        );
        await writePrivateFileAtomic(file, JSON.stringify(item, null, 2));
        return jaExiste ? ('updated' as const) : ('added' as const);
      }),
    );
    for (const r of res) {
      if (r === 'updated') updated++;
      else added++;
    }
  }
  return { added, updated };
}

export async function deleteItem(profileId: string, itemId: string): Promise<boolean> {
  const file = itemFile(profileId, itemId);
  try {
    await fs.rm(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

// ----------------------------------------------------------------------------
// Importação/seed/exportação
// ----------------------------------------------------------------------------

/** De onde vieram os itens importados (o CLI reporta). */
export type ImportFormat = 'exchange' | 'pack' | 'list';

export interface PreparedImport {
  items: LibraryItem[];
  errors: string[];
  /**
   * Campos declarados PERDIDOS (IMPL-089): os do manifesto de um pacote
   * `prompt-builder-exchange@1` + o que a normalização não conseguiu
   * representar. A régua: 100% preservado OU declarado aqui — nunca calado.
   */
  lostFields: string[];
  format: ImportFormat;
}

function isScenarioPack(raw: unknown): raw is { scenarios: unknown[] } {
  const f = raw && typeof raw === 'object' ? (raw as { format?: unknown }).format : undefined;
  return (
    (f === SCENARIO_PACK_FORMAT || f === SCENARIO_PACK_FORMAT_LEGACY) &&
    Array.isArray((raw as { scenarios?: unknown }).scenarios)
  );
}

/**
 * Lista crua (JSON de arquivo — lista solta, {items:[...]}, pacote de
 * cenários `prompt-builder-pack@1` ou pacote de troca
 * `prompt-builder-exchange@1` em arquivo único) → itens válidos + erros PT-BR,
 * item a item. É o funil ÚNICO de entrada de arquivo na biblioteca (`library
 * add` e `library seed --file`): formato E LGPD.
 *
 * IMPL-089: a validação PRESERVA campo desconhecido (`normalizeLibraryItemPreserving`)
 * — antes o zod o removia em silêncio — e o que se perde é devolvido em
 * `lostFields`. Pacote `pack@1` (sem título/metadados de curadoria) ganha
 * `title` derivado da pergunta e `tier: 'mft'` quando faltam: é o formato
 * lossy do próprio `library export --format pack`, reimportável.
 *
 * LGPD (IMPL-042): item com dado pessoal de aparência real é RECUSADO com aviso
 * nomeando o campo (nunca corrigido em silêncio). `allowPii` = revisão humana
 * confirmou que pode seguir.
 */
export function prepareImportItems(
  raw: unknown,
  opts: { origin?: LibraryItem['origin']; allowPii?: boolean } = {},
): PreparedImport {
  const errors: string[] = [];
  const items: LibraryItem[] = [];
  const perdidos = new Set<string>();
  let format: ImportFormat = 'list';
  let lista: unknown[];
  let defaults: (cru: Record<string, unknown>) => Record<string, unknown> = () => ({});

  if (isSingleFileBundle(raw)) {
    format = 'exchange';
    const lido = parseExchangeBundle(raw.files);
    if (!lido.ok) {
      return { items, errors: [`pacote ${EXCHANGE_FORMAT} inválido: ${lido.error}`], lostFields: [], format };
    }
    lista = lido.library;
    for (const campo of lido.lostFields.library ?? []) perdidos.add(campo);
  } else if (isScenarioPack(raw)) {
    format = 'pack';
    lista = raw.scenarios;
    defaults = (cru) => ({
      tier: 'mft',
      ...(typeof cru.question === 'string' ? { title: cru.question.trim().slice(0, 80) } : {}),
    });
  } else {
    lista = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown[] }).items)
        ? (raw as { items: unknown[] }).items
        : raw && typeof raw === 'object' && Array.isArray((raw as { scenarios?: unknown[] }).scenarios)
          ? (raw as { scenarios: unknown[] }).scenarios
          : [];
  }

  lista.forEach((cru, i) => {
    const objeto = (cru ?? {}) as Record<string, unknown>;
    const r = normalizeLibraryItemPreserving({
      origin: opts.origin ?? 'import',
      createdAt: nowIso(),
      ...defaults(objeto),
      ...objeto,
    });
    if (!r.ok) {
      errors.push(`item ${i + 1}: ${r.error}`);
      return;
    }
    for (const campo of r.lostFields) perdidos.add(campo);
    // IMPL-024: o id vira nome de arquivo — nada de separador nem `..`.
    if (!isSafePathSegment(r.item.id)) {
      errors.push(`item ${i + 1}: id inválido (sem "/", "\\", ":" ou "..")`);
      return;
    }
    const pii = opts.allowPii ? null : checkImportPii(r.item);
    if (pii && !pii.ok) errors.push(`item ${i + 1}: ${pii.message}`);
    else items.push(r.item);
  });
  return { items, errors, lostFields: [...perdidos].sort(), format };
}

/**
 * Importa itens CRUS para um perfil (ver `prepareImportItems`): inválidos e
 * recusados por LGPD viram erros na lista e NÃO derrubam a importação.
 * `origin` default = 'import'.
 */
export async function importItems(
  profileId: string,
  raw: unknown,
  opts: { origin?: LibraryItem['origin']; seed?: string; allowPii?: boolean } = {},
): Promise<{ added: number; updated: number; errors: string[]; lostFields: string[]; format: ImportFormat }> {
  const { items: validos, errors, lostFields, format } = prepareImportItems(raw, opts);
  const { added, updated } = await saveItems(
    profileId,
    validos.map((it) => (it.seed === undefined && opts.seed !== undefined ? { ...it, seed: opts.seed } : it)),
  );
  return { added, updated, errors, lostFields, format };
}

// ----------------------------------------------------------------------------
// Importação tabular (D1) — CSV/JSONL de casos reais → itens da biblioteca
// ----------------------------------------------------------------------------
// O `library add` histórico aceita JSON/pacote de troca; dado real costuma vir
// em CSV/JSONL com colunas arbitrárias. Aqui:
//   - o leitor é o MESMO núcleo de `src/engine/tabular.ts` (CSV e JSONL por
//     linha, com linha física e erro por linha);
//   - JSONL é lido em FLUXO (`createReadStream` → `jsonlLinesFromChunks`), sem
//     carregar o arquivo inteiro; `--label-set-from-data` faz uma passada só
//     para os rótulos e outra para importar (as duas em fluxo);
//   - cada linha vira um item validado pelo MESMO `normalizeLibraryItem` do
//     resto da biblioteca (schema + `labelSetIssue`), com PII pela cascata
//     existente (`checkImportPii`);
//   - idempotência: id mapeado ou hash do conteúdo; item já existente é pulado
//     (nunca sobrescreve curadoria);
//   - duplicatas exatas (par pergunta+contexto, `src/dedup.ts`) são removidas;
//     quase-duplicatas (ROUGE-L sobre a pergunta, `src/dedup.ts`) só avisam; a
//     camada semântica (embeddings) só roda com `--semantic-dedup`;
//   - sem `--allow-partial`, qualquer linha recusada RECUSA o lote inteiro
//     (nada gravado); com `--allow-partial`, as válidas entram e as recusadas
//     saem em `rejected[]`.

/** Chaves aceitas no `--map` do `library add` tabular. */
export const TABULAR_COLUMN_KEYS = [
  'question',
  'expected',
  'reference',
  'context',
  'tags',
  'tier',
  'id',
  'observedAt',
] as const;
export type TabularColumnKey = (typeof TABULAR_COLUMN_KEYS)[number];
export type ColumnMapping = Partial<Record<TabularColumnKey, string>>;
export type TabularFileKind = 'csv' | 'jsonl';

/** Extensão → leitor tabular; ausente = caminho antigo (JSON/pacote/diretório). */
export function tabularFileKind(file: string): TabularFileKind | undefined {
  const lower = file.toLowerCase();
  if (lower.endsWith('.csv')) return 'csv';
  if (lower.endsWith('.jsonl') || lower.endsWith('.ndjson')) return 'jsonl';
  return undefined;
}

export type ParseColumnMapResult =
  | { ok: true; mapping: ColumnMapping }
  | { ok: false; error: string; key?: string };

/**
 * `--map question=<col>,expected=<col>,…` → mapping validado. Não olha o
 * arquivo (as colunas existentes são conferidas depois, contra o cabeçalho do
 * CSV ou as chaves do primeiro objeto JSONL).
 */
export function parseColumnMap(raw: string): ParseColumnMapResult {
  const texto = raw.trim();
  if (!texto) {
    return {
      ok: false,
      error: `--map vazio. Use --map question=<coluna>,${TABULAR_COLUMN_KEYS.slice(1).map((k) => `${k}=<coluna>`).join(',')}.`,
    };
  }
  const mapping: ColumnMapping = {};
  for (const parte of texto.split(',')) {
    const item = parte.trim();
    if (!item) continue;
    const eq = item.indexOf('=');
    if (eq <= 0) {
      return { ok: false, error: `entrada inválida em --map: "${item}" (esperado chave=<coluna>).` };
    }
    const key = item.slice(0, eq).trim();
    const col = item.slice(eq + 1).trim();
    if (!(TABULAR_COLUMN_KEYS as readonly string[]).includes(key)) {
      return {
        ok: false,
        key,
        error: `chave desconhecida em --map: "${key}". Aceitas: ${TABULAR_COLUMN_KEYS.join(', ')}.`,
      };
    }
    if (!col) return { ok: false, key, error: `--map ${key}= está sem nome de coluna.` };
    if (mapping[key as TabularColumnKey] !== undefined) {
      return { ok: false, key, error: `chave repetida em --map: "${key}".` };
    }
    mapping[key as TabularColumnKey] = col;
  }
  if (!mapping.question) {
    return { ok: false, key: 'question', error: '--map precisa de question=<coluna> (a pergunta do cenário).' };
  }
  return { ok: true, mapping };
}

export interface ImportRejection {
  line: number;
  column?: string;
  reason: string;
}

export interface ImportExactDuplicate {
  line: number;
  duplicateOf: number;
  question: string;
}

export interface ImportNearDuplicate {
  line: number;
  similarTo: number;
  similarity: number;
  question: string;
}

export interface ImportPiiFinding {
  line: number;
  field: string;
  kinds: string[];
  verdict: 'bloqueio' | 'aviso';
}

export interface ImportPiiReport {
  checked: boolean;
  /** `--allow-pii`: revisão humana declarada — achados bloqueantes seguem reportados, mas entram. */
  allowed: boolean;
  blocked: ImportPiiFinding[];
  warnings: ImportPiiFinding[];
}

export interface ImportSemanticDedupReport {
  /** `true` = a camada foi pedida; `error` presente = embeddings falharam e o exato seguiu. */
  used: boolean;
  modelId?: string;
  dropped: { line: number; question: string }[];
  report?: DedupeReport;
  error?: string;
}

export interface ImportQualityReport {
  format: TabularFileKind;
  columns: string[];
  mapping: ColumnMapping;
  /** Linhas de dado lidas (cabeçalho CSV e linhas em branco NÃO contam). */
  read: number;
  /** Itens válidos e novos que entraram (ou entrariam, se o lote foi recusado). */
  accepted: number;
  /** Linhas válidas cujo id (ou hash de conteúdo) já existia no perfil — não reescritas. */
  skipped: number;
  rejected: ImportRejection[];
  exactDuplicates: ImportExactDuplicate[];
  nearDuplicates: ImportNearDuplicate[];
  /** Pares de quase-duplicata não listados (limite de 200 / orçamento do bloqueio). */
  nearDuplicatesTruncated?: number;
  labels: { label: string; count: number }[];
  slices: { slice: string; count: number }[];
  labelsOutsideLabelSet: { line: number; label: string }[];
  withoutGabarito: { line: number; id: string }[];
  pii: ImportPiiReport;
  semanticDedup?: ImportSemanticDedupReport;
  warnings: string[];
}

export interface TabularImportOptions {
  mapping: ColumnMapping;
  maxTokens: number;
  /** Contexto padrão quando o arquivo não tem coluna `context` (ou ela vem vazia). */
  productContext?: string;
  /** `--label-set a,b,c` (lista completa de rótulos válidos). */
  labelSet?: string[];
  /** `--label-set-from-data`: deriva o labelSet dos valores distintos de expected. */
  labelSetFromData?: boolean;
  /** `--allow-partial`: grava as linhas válidas mesmo com recusadas; sem ele, nada é gravado. */
  allowPartial?: boolean;
  /** `--allow-pii`: revisão humana declarada dos achados LGPD. */
  allowPii?: boolean;
  origin?: LibraryItem['origin'];
  /** `--semantic-dedup`: embedder injetado pelo CLI (nunca rede dentro deste módulo). */
  semanticDedup?: { embed: EmbedFn; modelId?: string };
  /** Injetável para teste determinístico. */
  now?: string;
}

export interface TabularImportResult {
  added: number;
  updated: number;
  skipped: number;
  read: number;
  accepted: number;
  rejected: ImportRejection[];
  exactDuplicates: ImportExactDuplicate[];
  nearDuplicates: ImportNearDuplicate[];
  labels: { label: string; count: number }[];
  slices: { slice: string; count: number }[];
  labelsOutsideLabelSet: { line: number; label: string }[];
  withoutGabarito: { line: number; id: string }[];
  pii: ImportPiiReport;
  errors: string[];
  lostFields: string[];
  format: TabularFileKind;
  columns: string[];
  mapping: ColumnMapping;
  /** `false` = lote recusado sem `--allow-partial`; nada foi gravado. */
  persisted: boolean;
  warnings: string[];
  report: ImportQualityReport;
  semanticDedup?: ImportSemanticDedupReport;
  /** Custo medido do `--semantic-dedup` (embeddings), quando usado; `unknown` não é zero. */
  costUsd?: number;
  costByRole?: BudgetSnapshot['byRole'];
  costAccuracy?: BudgetSnapshot['accuracy'];
}

export type TabularImportFailureReason =
  | 'file_unreadable'
  | 'table_empty'
  | 'table_invalid'
  | 'unknown_column'
  | 'no_label_values'
  | 'missing_context'
  | 'label_set_without_expected';

export type TabularImportOutcome =
  | { ok: true; result: TabularImportResult }
  | { ok: false; reason: TabularImportFailureReason; message: string; details?: Record<string, unknown> };

/** Linha crua de CSV/JSONL (linha física 1-based; `parseError` para JSONL quebrado). */
interface RawRow {
  line: number;
  record?: Record<string, unknown>;
  parseError?: string;
}

interface ImportCandidate {
  line: number;
  item: LibraryItem;
}

interface RowState {
  now: string;
  mapping: ColumnMapping;
  maxTokens: number;
  productContextFallback?: string;
  labelSet?: string[];
  allowPii: boolean;
  origin: LibraryItem['origin'];
  existingById: Map<string, LibraryItem>;
  read: number;
  rejected: ImportRejection[];
  exactDuplicates: ImportExactDuplicate[];
  piiBlocked: ImportPiiFinding[];
  piiWarnings: ImportPiiFinding[];
  labelsOutsideLabelSet: { line: number; label: string }[];
  warnings: string[];
  candidates: ImportCandidate[];
  skippedRows: ImportCandidate[];
  seenPairs: Map<string, { line: number }>;
  batchIds: Map<string, { line: number }>;
}

const FS_READ_CODES = new Set(['ENOENT', 'EACCES', 'EISDIR', 'ENOTDIR', 'EPERM', 'ENAMETOOLONG']);

function fsReadFailure(err: unknown, file: string): TabularImportOutcome | undefined {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof code === 'string' && FS_READ_CODES.has(code)) {
    return {
      ok: false,
      reason: 'file_unreadable',
      message: `Não consegui ler o arquivo "${file}".`,
      details: { path: file, errno: code },
    };
  }
  return undefined;
}

function sourceColumnForField(field: string, mapping: ColumnMapping): string | undefined {
  const f = field.split('.')[0] ?? field;
  const map: Record<string, TabularColumnKey> = {
    question: 'question',
    title: 'question',
    productContext: 'context',
    context: 'context',
    expected: 'expected',
    labelSet: 'expected',
    reference: 'reference',
    dimensionTags: 'tags',
    tags: 'tags',
    tier: 'tier',
    observedAt: 'observedAt',
    id: 'id',
  };
  const key = map[f];
  if (key) return mapping[key] ?? field;
  return field || undefined;
}

type ScalarText = { ok: true; value?: string } | { ok: false; error: string };

function scalarText(raw: unknown, label: string): ScalarText {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw === 'string') return { ok: true, value: raw.trim() || undefined };
  if (typeof raw === 'number' || typeof raw === 'boolean') return { ok: true, value: String(raw) };
  return { ok: false, error: `${label} deve ser texto` };
}

type ExpectedParse = { ok: true; expected?: ExpectedSpec; labels: string[] } | { ok: false; error: string };

function parseExpectedValue(raw: unknown): ExpectedParse {
  if (raw === undefined || raw === null) return { ok: true, labels: [] };
  if (typeof raw === 'string') {
    const t = raw.trim();
    return t ? { ok: true, expected: t, labels: [t] } : { ok: true, labels: [] };
  }
  if (typeof raw === 'number' || typeof raw === 'boolean') {
    const s = String(raw);
    return { ok: true, expected: s, labels: [s] };
  }
  if (Array.isArray(raw)) {
    const labels: string[] = [];
    for (const v of raw) {
      if (typeof v === 'string') {
        const t = v.trim();
        if (!t) return { ok: false, error: 'expected (lista) não pode ter item vazio' };
        labels.push(t);
      } else if (typeof v === 'number' || typeof v === 'boolean') {
        labels.push(String(v));
      } else {
        return { ok: false, error: 'expected (lista) deve conter textos' };
      }
    }
    return labels.length ? { ok: true, expected: labels, labels } : { ok: true, labels: [] };
  }
  if (typeof raw === 'object') {
    const entries = Object.entries(raw as Record<string, unknown>);
    const ok = entries.every(
      ([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
    );
    if (!ok) return { ok: false, error: 'expected (objeto) deve ser { campo: texto|número|booleano }' };
    return {
      ok: true,
      expected: raw as Record<string, string | number | boolean>,
      labels: [],
    };
  }
  return { ok: false, error: 'expected deve ser texto, lista ou objeto' };
}

function labelsOfExpected(expected: ExpectedSpec | undefined): string[] {
  if (typeof expected === 'string') return [expected];
  if (Array.isArray(expected)) return expected;
  return [];
}

function tagsFromValue(raw: unknown): { ok: true; tags: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, tags: [] };
  let parts: string[];
  if (Array.isArray(raw)) {
    parts = [];
    for (const v of raw) {
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
        return { ok: false, error: 'tags deve ser lista de textos' };
      }
      parts.push(String(v));
    }
  } else if (typeof raw === 'string') {
    parts = raw.split('|');
  } else if (typeof raw === 'number' || typeof raw === 'boolean') {
    parts = String(raw).split('|');
  } else {
    return { ok: false, error: 'tags deve ser texto (valores separados por "|")' };
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    const t = p.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return { ok: true, tags: out };
}

function tierFromValue(raw: unknown): { ok: true; tier: LibraryTier } | { ok: false; error: string } {
  const error = `tier deve ser um de: ${LIBRARY_TIERS.join(', ')}`;
  if (raw === undefined || raw === null) return { ok: true, tier: 'mft' };
  const text =
    typeof raw === 'string'
      ? raw.trim()
      : typeof raw === 'number' || typeof raw === 'boolean'
        ? String(raw)
        : null;
  if (text === null) return { ok: false, error };
  if (!text) return { ok: true, tier: 'mft' };
  if (!isLibraryTier(text)) return { ok: false, error };
  return { ok: true, tier: text };
}

function titleFromQuestion(question: string): string {
  const limpo = question.replace(/\s+/g, ' ').trim();
  return (limpo.slice(0, 80).trim() || question.slice(0, 80)).trim();
}

/**
 * Id estável de item importado sem `id`: `imp-<16 hex>` do hash JCS do CONTEÚDO
 * mapeado (pergunta, contexto, gabarito, fatias, data). Reimportar o mesmo
 * arquivo gera o mesmo id ⇒ `added: 0`.
 *
 * `maxTokens` e `labelSet` ficam DE FORA de propósito: são parâmetros do lote
 * (flag/curadoria), não identidade do caso. Se entrassem, rodar de novo o
 * mesmo CSV com outro `--max-tokens` — ou depois de acrescentar um rótulo novo
 * ao `--label-set-from-data` — mudaria o id de TODAS as linhas e duplicaria o
 * banco.
 */
export function importContentId(fields: {
  question: string;
  productContext: string;
  tier: LibraryTier;
  expected?: ExpectedSpec;
  reference?: string;
  dimensionTags?: string[];
  observedAt?: string;
}): string {
  const digest = jcsContentHash({
    question: fields.question,
    productContext: fields.productContext,
    tier: fields.tier,
    expected: fields.expected ?? null,
    reference: fields.reference ?? null,
    dimensionTags: fields.dimensionTags ?? null,
    observedAt: fields.observedAt ?? null,
  });
  return `imp-${digest.slice('sha256:'.length, 'sha256:'.length + 16)}`;
}

function parseCsvFile(
  text: string,
): { ok: true; columns: string[]; rows: RawRow[] } | { ok: false; reason: 'table_empty' | 'table_invalid'; message: string } {
  const { rows: table, lines } = parseCsvRows(text);
  if (table.length === 0) {
    return { ok: false, reason: 'table_empty', message: 'Arquivo CSV vazio (sem cabeçalho).' };
  }
  const header = table[0].map((h) => h.trim());
  const dup = header.find((h, i) => h !== '' && header.indexOf(h) !== i);
  if (dup !== undefined) {
    return {
      ok: false,
      reason: 'table_invalid',
      message: `Coluna "${dup}" aparece mais de uma vez no cabeçalho do CSV.`,
    };
  }
  const out: RawRow[] = [];
  for (let r = 1; r < table.length; r++) {
    const record: Record<string, unknown> = {};
    header.forEach((h, c) => {
      if (h) record[h] = table[r][c] ?? '';
    });
    out.push({ line: lines[r], record });
  }
  return { ok: true, columns: header, rows: out };
}

async function* streamJsonlFile(file: string): AsyncGenerator<RawRow> {
  const stream = createReadStream(file, { encoding: 'utf8' });
  try {
    for await (const { line, text } of jsonlLinesFromChunks(stream as AsyncIterable<string>)) {
      if (!text.trim()) continue;
      const parsed = parseJsonlLine(text);
      if (parsed.ok) yield { line, record: parsed.value };
      else yield { line, parseError: parsed.message };
    }
  } finally {
    stream.destroy();
  }
}

type MappingProblem = { key: TabularColumnKey; column: string; availableColumns: string[] };

function mappingIssue(
  mapping: ColumnMapping,
  columns: string[],
  has: (column: string) => boolean,
): MappingProblem | undefined {
  for (const key of TABULAR_COLUMN_KEYS) {
    const col = mapping[key];
    if (col === undefined) continue;
    if (!has(col)) return { key, column: col, availableColumns: columns };
  }
  return undefined;
}

function unknownColumnFailure(p: MappingProblem): TabularImportOutcome {
  const lista = p.availableColumns.length ? p.availableColumns.join(', ') : '(nenhuma)';
  return {
    ok: false,
    reason: 'unknown_column',
    message: `Coluna "${p.column}" (mapeada de ${p.key}) não existe no arquivo. Colunas disponíveis: ${lista}.`,
    details: {
      flag: '--map',
      key: p.key,
      column: p.column,
      availableColumns: p.availableColumns,
    },
  };
}

function tableEmptyFailure(format: TabularFileKind): TabularImportOutcome {
  return {
    ok: false,
    reason: 'table_empty',
    message: `Arquivo ${format === 'csv' ? 'CSV' : 'JSONL'} vazio: nada para importar.`,
    details: { format },
  };
}

function noLabelValuesFailure(): TabularImportOutcome {
  return {
    ok: false,
    reason: 'no_label_values',
    message:
      'Nenhum valor de expected encontrado no arquivo para derivar --label-set-from-data ' +
      '(mapeie expected=<coluna> com rótulos preenchidos).',
    details: { flag: '--label-set-from-data' },
  };
}

/**
 * Pré-voo DEPOIS de validar o `--map` contra as colunas do arquivo: assim
 * `--map question=inexistente` sempre sai com a lista de colunas disponíveis,
 * mesmo que faltem `context`/`--product-context` ou `expected` (o erro de
 * coluna é o mais acionável e não pode ficar escondido atrás dele).
 */
function tabularPreflight(opts: TabularImportOptions): TabularImportOutcome | undefined {
  if ((opts.labelSet !== undefined || opts.labelSetFromData) && !opts.mapping.expected) {
    const flag = opts.labelSetFromData ? '--label-set-from-data' : '--label-set';
    return {
      ok: false,
      reason: 'label_set_without_expected',
      message: `${flag} exige --map expected=<coluna>: o labelSet é o conjunto de rótulos válidos do expected.`,
      details: { flag, mapKeys: Object.keys(opts.mapping) },
    };
  }
  if (!opts.mapping.context && !opts.productContext) {
    return {
      ok: false,
      reason: 'missing_context',
      message:
        'Importação CSV/JSONL exige productContext: mapeie context=<coluna> em --map ou passe --product-context "<texto>".',
      details: { flag: '--product-context', mapKeys: Object.keys(opts.mapping) },
    };
  }
  return undefined;
}

async function collectLabels(
  mapping: ColumnMapping,
  rows: AsyncIterable<RawRow> | Iterable<RawRow>,
): Promise<{ labels: string[]; records: number; sawLine: boolean }> {
  const labels: string[] = [];
  const seen = new Set<string>();
  let records = 0;
  let sawLine = false;
  for await (const row of rows) {
    sawLine = true;
    if (!row.record) continue;
    records += 1;
    if (!mapping.expected) continue;
    const r = parseExpectedValue(getFieldPath(row.record, mapping.expected));
    if (!r.ok) continue;
    for (const l of r.labels) {
      if (seen.has(l)) continue;
      seen.add(l);
      labels.push(l);
    }
  }
  return { labels, records, sawLine };
}

interface JsonlScan {
  columns: string[];
  sample: Record<string, unknown>[];
  labels: string[];
  records: number;
  sawLine: boolean;
}

async function scanJsonl(file: string, mapping: ColumnMapping): Promise<JsonlScan> {
  const keys = new Set<string>();
  const sample: Record<string, unknown>[] = [];
  const labels: string[] = [];
  const seen = new Set<string>();
  let records = 0;
  let sawLine = false;
  for await (const row of streamJsonlFile(file)) {
    sawLine = true;
    if (!row.record) continue;
    records += 1;
    for (const k of Object.keys(row.record)) keys.add(k);
    if (sample.length < 20) sample.push(row.record);
    if (!mapping.expected) continue;
    const r = parseExpectedValue(getFieldPath(row.record, mapping.expected));
    if (!r.ok) continue;
    for (const l of r.labels) {
      if (seen.has(l)) continue;
      seen.add(l);
      labels.push(l);
    }
  }
  return { columns: [...keys], sample, labels, records, sawLine };
}

interface JsonlPeek {
  columns: string[];
  sample: Record<string, unknown>[];
  buffered: RawRow[];
  sawLine: boolean;
  eof: boolean;
  next: () => Promise<IteratorResult<RawRow>>;
  close: () => Promise<void>;
}

/**
 * Abre o fluxo JSONL e lê só o suficiente para descobrir colunas (até 20
 * objetos / 200 linhas). O generator fica ABERTO: o resto do arquivo continua
 * em fluxo depois da validação do `--map`, sem reler nem carregar tudo.
 */
async function peekJsonl(file: string): Promise<JsonlPeek> {
  const it = streamJsonlFile(file)[Symbol.asyncIterator]();
  const buffered: RawRow[] = [];
  const sample: Record<string, unknown>[] = [];
  const keys = new Set<string>();
  let sawLine = false;
  let eof = false;
  while (buffered.length < 200 && sample.length < 20) {
    const n = await it.next();
    if (n.done) {
      eof = true;
      break;
    }
    sawLine = true;
    buffered.push(n.value);
    if (n.value.record) {
      sample.push(n.value.record);
      for (const k of Object.keys(n.value.record)) keys.add(k);
    }
  }
  return {
    columns: [...keys],
    sample,
    buffered,
    sawLine,
    eof,
    next: () => it.next(),
    close: async () => {
      await it.return?.(undefined);
    },
  };
}

async function* jsonlRowsFromPeek(peek: JsonlPeek): AsyncGenerator<RawRow> {
  for (const row of peek.buffered) yield row;
  if (peek.eof) return;
  while (true) {
    const n = await peek.next();
    if (n.done) break;
    yield n.value;
  }
}

async function processRawRows(
  rows: AsyncIterable<RawRow> | Iterable<RawRow>,
  st: RowState,
): Promise<void> {
  for await (const row of rows) {
    st.read += 1;
    if (row.parseError) {
      st.rejected.push({ line: row.line, reason: row.parseError });
      continue;
    }
    const record = row.record ?? {};
    const mapped = st.mapping;
    const reject = (column: string | undefined, reason: string): void => {
      st.rejected.push({ line: row.line, ...(column ? { column } : {}), reason });
    };

    // --- campos obrigatórios/derivados ---
    const qRaw = mapped.question ? getFieldPath(record, mapped.question) : undefined;
    const qText = scalarText(qRaw, 'question');
    if (!qText.ok) {
      reject(mapped.question, qText.error);
      continue;
    }
    const question = qText.value;
    if (!question) {
      reject(mapped.question ?? 'question', 'question obrigatória');
      continue;
    }

    let productContext: string | undefined;
    if (mapped.context) {
      const cText = scalarText(getFieldPath(record, mapped.context), 'productContext');
      if (!cText.ok) {
        reject(mapped.context, cText.error);
        continue;
      }
      productContext = cText.value;
    }
    if (!productContext && st.productContextFallback) productContext = st.productContextFallback;
    if (!productContext) {
      reject(mapped.context ?? 'productContext', 'productContext obrigatório');
      continue;
    }

    const tierRaw = mapped.tier ? getFieldPath(record, mapped.tier) : undefined;
    const tierR = tierFromValue(tierRaw);
    if (!tierR.ok) {
      reject(mapped.tier ?? 'tier', tierR.error);
      continue;
    }

    const expR = parseExpectedValue(mapped.expected ? getFieldPath(record, mapped.expected) : undefined);
    if (!expR.ok) {
      reject(mapped.expected ?? 'expected', expR.error);
      continue;
    }
    const expected = expR.expected;

    let reference: string | undefined;
    if (mapped.reference) {
      const rText = scalarText(getFieldPath(record, mapped.reference), 'reference');
      if (!rText.ok) {
        reject(mapped.reference, rText.error);
        continue;
      }
      reference = rText.value;
    }

    const tagsR = tagsFromValue(mapped.tags ? getFieldPath(record, mapped.tags) : undefined);
    if (!tagsR.ok) {
      reject(mapped.tags ?? 'tags', tagsR.error);
      continue;
    }

    let observedAt: string | undefined;
    if (mapped.observedAt) {
      const oText = scalarText(getFieldPath(record, mapped.observedAt), 'observedAt');
      if (!oText.ok) {
        reject(mapped.observedAt, oText.error);
        continue;
      }
      if (oText.value) {
        const parsed = parseObservedAt(oText.value);
        if (!parsed.ok) {
          reject(mapped.observedAt, parsed.error);
          continue;
        }
        observedAt = parsed.value;
      }
    }

    let mappedId: string | undefined;
    if (mapped.id) {
      const idText = scalarText(getFieldPath(record, mapped.id), 'id');
      if (!idText.ok) {
        reject(mapped.id, idText.error);
        continue;
      }
      if (idText.value) {
        if (!isSafePathSegment(idText.value)) {
          reject(mapped.id, 'id inválido (sem "/", "\\", ":" ou "..")');
          continue;
        }
        mappedId = idText.value;
      }
    }

    const itemLabelSet =
      expected !== undefined && st.labelSet !== undefined ? [...st.labelSet] : undefined;
    const id =
      mappedId ??
      importContentId({
        question,
        productContext,
        tier: tierR.tier,
        ...(expected !== undefined ? { expected } : {}),
        ...(reference !== undefined ? { reference } : {}),
        ...(tagsR.tags.length ? { dimensionTags: tagsR.tags } : {}),
        ...(observedAt !== undefined ? { observedAt } : {}),
      });

    const rawItem: Record<string, unknown> = {
      id,
      title: titleFromQuestion(question),
      tier: tierR.tier,
      ...(tagsR.tags.length ? { dimensionTags: tagsR.tags } : {}),
      ...(observedAt !== undefined ? { observedAt } : {}),
      question,
      productContext,
      maxTokens: st.maxTokens,
      ...(reference !== undefined ? { reference } : {}),
      ...(expected !== undefined ? { expected } : {}),
      ...(itemLabelSet !== undefined ? { labelSet: itemLabelSet } : {}),
      origin: st.origin,
      createdAt: st.now,
    };

    // LGPD: a cascata existente varre o item inteiro. Sem `--allow-pii`, a
    // linha com dado de aparência real é recusada ANTES de qualquer outra
    // validação (o achado não some atrás de um erro de rótulo/schema); com a
    // flag, entra e o achado segue reportado (revisão humana declarada).
    const pii = checkImportPii(rawItem);
    for (const b of pii.blocked) {
      st.piiBlocked.push({ line: row.line, field: b.path, kinds: b.assessment.kinds, verdict: 'bloqueio' });
    }
    for (const w of pii.warnings) {
      st.piiWarnings.push({ line: row.line, field: w.path, kinds: w.assessment.kinds, verdict: 'aviso' });
    }
    if (!pii.ok && !st.allowPii) {
      const firstField = pii.blocked[0]?.path.split('.')[0] ?? '';
      reject(sourceColumnForField(firstField, mapped), pii.message ?? 'dado pessoal de aparência real');
      continue;
    }

    // Rótulo curto sem labelSet / rótulo fora do labelSet: a MESMA mensagem do
    // `library verify` (`labelSetIssue`), recusando a linha antes de gravar.
    if (itemLabelSet !== undefined && expected !== undefined) {
      const validos = new Set(itemLabelSet.map((l) => normalizeLabel(l)));
      for (const label of labelsOfExpected(expected)) {
        if (!validos.has(normalizeLabel(label))) {
          st.labelsOutsideLabelSet.push({ line: row.line, label });
        }
      }
    }
    const rotuloProblema = labelIssue({
      ...(expected !== undefined ? { expected } : {}),
      ...(itemLabelSet !== undefined ? { labelSet: itemLabelSet } : {}),
    });
    if (rotuloProblema) {
      reject(mapped.expected ?? 'expected', rotuloProblema);
      continue;
    }

    const normalized = normalizeLibraryItem(rawItem);
    if (!normalized.ok) {
      const field = /^([A-Za-z][A-Za-z0-9_]*):/.exec(normalized.error)?.[1];
      reject(field ? sourceColumnForField(field, mapped) : undefined, normalized.error);
      continue;
    }
    const item = normalized.item;

    // Duplicata EXATA (mesmo par pergunta+contexto normalizado, `src/dedup.ts`).
    const pairKey = exactPairKey(item);
    const visto = st.seenPairs.get(pairKey);
    if (visto) {
      st.exactDuplicates.push({ line: row.line, duplicateOf: visto.line, question: item.question });
      continue;
    }
    st.seenPairs.set(pairKey, { line: row.line });

    // Id repetido no próprio arquivo com conteúdo diferente = conflito de
    // identidade (não é duplicata exata; a primeira linha manda).
    const idVisto = st.batchIds.get(item.id);
    if (idVisto) {
      reject(
        mapped.id ?? 'id',
        `id "${item.id}" duplicado no arquivo (já usado na linha ${idVisto.line})`,
      );
      continue;
    }
    st.batchIds.set(item.id, { line: row.line });

    // Idempotência: id (ou hash do conteúdo) já existe no perfil ⇒ PULADO, sem
    // sobrescrever (a curadoria/aprovação humana do item existente fica).
    const existente = st.existingById.get(item.id);
    if (existente) {
      st.skippedRows.push({ line: row.line, item });
      if (mapped.id) {
        try {
          if (computeContentHash(existente) !== computeContentHash(item)) {
            st.warnings.push(
              `linha ${row.line}: id "${item.id}" já existe no perfil com conteúdo diferente — preservado (importação idempotente).`,
            );
          }
        } catch {
          /* hash de conteúdo não deve falhar para item válido */
        }
      }
      continue;
    }

    st.candidates.push({ line: row.line, item });
  }
}

const NEAR_DUPLICATE_CAP = 200;
const NEAR_DUPLICATE_FULL_PAIR_LIMIT = 400;
const NEAR_DUPLICATE_CANDIDATE_BUDGET = 50_000;

function shinglesOf(question: string): string[] {
  const tokens = normPrompt(question).split(' ').filter(Boolean);
  if (tokens.length <= 1) return tokens;
  const out: string[] = [];
  for (let i = 0; i < tokens.length - 1; i++) out.push(`${tokens[i]} ${tokens[i + 1]}`);
  return out;
}

/**
 * Quase-duplicatas: só AVISAM (nunca removem). Similaridade = ROUGE-L da
 * pergunta (`src/dedup.ts`), mesmo limiar do eco de template do dedup
 * (`DEFAULT_ECHO_THRESHOLD`). Lote pequeno: todos os pares; lote grande:
 * bloqueio por bigramas + orçamento de candidatos para não virar O(n²).
 */
function findNearDuplicates(rows: readonly { line: number; question: string }[]): {
  pairs: ImportNearDuplicate[];
  truncated: number;
} {
  const pairs: ImportNearDuplicate[] = [];
  let truncated = 0;
  const record = (
    a: { line: number; question: string },
    b: { line: number; question: string },
    sim: number,
  ): void => {
    if (pairs.length >= NEAR_DUPLICATE_CAP) {
      truncated += 1;
      return;
    }
    const [first, second] = a.line <= b.line ? [a, b] : [b, a];
    pairs.push({
      line: second.line,
      similarTo: first.line,
      similarity: Number(sim.toFixed(3)),
      question: second.question,
    });
  };
  const n = rows.length;
  if (n < 2) return { pairs, truncated };
  if (n <= NEAR_DUPLICATE_FULL_PAIR_LIMIT) {
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const sim = rougeL(rows[i].question, rows[j].question);
        if (sim >= DEFAULT_ECHO_THRESHOLD) record(rows[i], rows[j], sim);
      }
    }
    return { pairs, truncated };
  }
  const shingles = rows.map((r) => [...new Set(shinglesOf(r.question))]);
  const index = new Map<string, number[]>();
  shingles.forEach((list, i) => {
    for (const s of list) {
      const bucket = index.get(s);
      if (bucket) bucket.push(i);
      else index.set(s, [i]);
    }
  });
  let evaluations = 0;
  let budgetExhausted = false;
  for (let i = 0; i < n && !budgetExhausted; i++) {
    const counts = new Map<number, number>();
    for (const s of shingles[i]) {
      const bucket = index.get(s);
      // Balde gigante é bigrama comum ("qual o") — não gera pares; candidatos
      // reais compartilham também bigramas raros.
      if (!bucket || bucket.length < 2 || bucket.length > 128) continue;
      for (const j of bucket) {
        if (j === i) continue;
        counts.set(j, (counts.get(j) ?? 0) + 1);
      }
    }
    for (const [j, shared] of counts) {
      if (j <= i) continue;
      const maxSize = Math.max(shingles[i].length, shingles[j].length);
      if (maxSize === 0 || shared / maxSize < 0.5) continue;
      if (evaluations >= NEAR_DUPLICATE_CANDIDATE_BUDGET) {
        budgetExhausted = true;
        break;
      }
      evaluations += 1;
      const sim = rougeL(rows[i].question, rows[j].question);
      if (sim >= DEFAULT_ECHO_THRESHOLD) record(rows[i], rows[j], sim);
    }
  }
  if (budgetExhausted) truncated += 1;
  return { pairs, truncated };
}

function distributionOf(rows: readonly ImportCandidate[]): {
  labels: { label: string; count: number }[];
  slices: { slice: string; count: number }[];
  withoutGabarito: { line: number; id: string }[];
} {
  const labelCounts = new Map<string, number>();
  const sliceCounts = new Map<string, number>();
  const withoutGabarito: { line: number; id: string }[] = [];
  for (const { line, item } of rows) {
    for (const label of new Set(labelsOfExpected(item.expected))) {
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
    for (const slice of itemSliceKeys(item)) {
      sliceCounts.set(slice, (sliceCounts.get(slice) ?? 0) + 1);
    }
    if (!hasGabarito(item)) withoutGabarito.push({ line, id: item.id });
  }
  return {
    labels: [...labelCounts.entries()].map(([label, count]) => ({ label, count })),
    slices: [...sliceCounts.entries()].map(([slice, count]) => ({ slice, count })),
    withoutGabarito,
  };
}

/**
 * `library add --file dados.csv|.jsonl`: importa casos reais com relatório de
 * qualidade. Nunca lança por linha inválida; problemas de ARQUIVO/mapa saem
 * como `{ ok:false }` (o CLI traduz em exit 2/3). Lote com recusa sem
 * `--allow-partial` não grava NADA (`result.persisted: false`).
 */
export async function importTabularFile(
  profileId: string,
  file: string,
  format: TabularFileKind,
  opts: TabularImportOptions,
): Promise<TabularImportOutcome> {
  const now = opts.now ?? nowIso();
  const origin = opts.origin ?? 'import';
  const existing = await listItems(profileId);
  const existingById = new Map(existing.map((it) => [it.id, it]));

  let columns: string[] = [];
  let rows: AsyncIterable<RawRow> | Iterable<RawRow> = [];
  let closeRows: (() => Promise<void>) | undefined;
  let labelSet: string[] | undefined = opts.labelSet ? [...opts.labelSet] : undefined;

  if (format === 'csv') {
    let text: string;
    try {
      text = await fs.readFile(file, 'utf-8');
    } catch (err) {
      const fail = fsReadFailure(err, file);
      if (fail) return fail;
      throw err;
    }
    const parsed = parseCsvFile(text);
    if (!parsed.ok) return { ok: false, reason: parsed.reason, message: parsed.message };
    columns = parsed.columns;
    const bad = mappingIssue(opts.mapping, columns, (col) => columns.includes(col));
    if (bad) return unknownColumnFailure(bad);
    const preflight = tabularPreflight(opts);
    if (preflight) return preflight;
    if (opts.labelSetFromData && labelSet === undefined) {
      const { labels } = await collectLabels(opts.mapping, parsed.rows);
      if (!labels.length) return noLabelValuesFailure();
      labelSet = labels;
    }
    rows = parsed.rows;
  } else {
    try {
      if (opts.labelSetFromData && labelSet === undefined) {
        // Passada 1 (fluxo): só discovery de colunas + rótulos distintos.
        const scan = await scanJsonl(file, opts.mapping);
        if (!scan.sawLine) return tableEmptyFailure(format);
        // Arquivo 100% quebrado (nenhum objeto válido): não há colunas para
        // validar; a passada 2 devolve todas as linhas em `rejected[]` com o
        // número da linha em vez de um "coluna inexistente" enganoso.
        if (scan.records > 0) {
          const has = (col: string): boolean =>
            scan.columns.includes(col) || scan.sample.some((r) => getFieldPath(r, col) !== undefined);
          const bad = mappingIssue(opts.mapping, scan.columns, has);
          if (bad) return unknownColumnFailure(bad);
          const preflight = tabularPreflight(opts);
          if (preflight) return preflight;
          if (!scan.labels.length) return noLabelValuesFailure();
          labelSet = scan.labels;
          columns = scan.columns;
        }
        rows = streamJsonlFile(file); // Passada 2 (fluxo): importa de verdade.
      } else {
        const peek = await peekJsonl(file);
        if (!peek.sawLine) {
          await peek.close();
          return tableEmptyFailure(format);
        }
        if (peek.sample.length > 0) {
          const has = (col: string): boolean =>
            peek.columns.includes(col) || peek.sample.some((r) => getFieldPath(r, col) !== undefined);
          const bad = mappingIssue(opts.mapping, peek.columns, has);
          if (bad) {
            await peek.close();
            return unknownColumnFailure(bad);
          }
          const preflight = tabularPreflight(opts);
          if (preflight) {
            await peek.close();
            return preflight;
          }
          columns = peek.columns;
        }
        rows = jsonlRowsFromPeek(peek);
        closeRows = peek.close;
      }
    } catch (err) {
      if (isControlSignal(err)) throw err;
      const fail = fsReadFailure(err, file);
      if (fail) return fail;
      throw err;
    }
  }

  const st: RowState = {
    now,
    mapping: opts.mapping,
    maxTokens: opts.maxTokens,
    ...(opts.productContext !== undefined ? { productContextFallback: opts.productContext } : {}),
    ...(labelSet !== undefined ? { labelSet } : {}),
    allowPii: opts.allowPii === true,
    origin,
    existingById,
    read: 0,
    rejected: [],
    exactDuplicates: [],
    piiBlocked: [],
    piiWarnings: [],
    labelsOutsideLabelSet: [],
    warnings: [],
    candidates: [],
    skippedRows: [],
    seenPairs: new Map(),
    batchIds: new Map(),
  };

  try {
    await processRawRows(rows, st);
  } catch (err) {
    if (isControlSignal(err)) throw err;
    const fail = fsReadFailure(err, file);
    if (fail) return fail;
    throw err;
  } finally {
    if (closeRows) await closeRows().catch(() => undefined);
  }

  // Camada semântica (opt-in): embeddings injetados pelo CLI; falha degrada
  // para a passe exata com aviso (orçamento/cancelamento sobem como controle).
  let candidates = st.candidates;
  const semanticDuplicates: { line: number; question: string }[] = [];
  let semanticReport: ImportSemanticDedupReport | undefined;
  if (opts.semanticDedup) {
    const modelId = opts.semanticDedup.modelId;
    try {
      type SemCandidate = LibraryItem & { importLine: number };
      const decorated: SemCandidate[] = candidates.map((c) => ({ ...c.item, importLine: c.line }));
      const sem = await dedupeSemantic(decorated, { embed: opts.semanticDedup.embed });
      const droppedLines = new Set(sem.dropped.map((d) => d.importLine));
      semanticDuplicates.push(
        ...sem.dropped
          .map((d) => ({ line: d.importLine, question: d.question }))
          .sort((a, b) => a.line - b.line),
      );
      candidates = candidates.filter((c) => !droppedLines.has(c.line));
      semanticReport = {
        used: true,
        ...(modelId !== undefined ? { modelId } : {}),
        dropped: semanticDuplicates,
        report: sem.report,
      };
    } catch (err) {
      if (isControlSignal(err)) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      semanticReport = {
        used: false,
        ...(modelId !== undefined ? { modelId } : {}),
        dropped: [],
        error: msg,
      };
    }
  }

  const finalRows = [...candidates, ...st.skippedRows].sort((a, b) => a.line - b.line);
  const dist = distributionOf(finalRows);
  const near = findNearDuplicates(finalRows.map(({ line, item }) => ({ line, question: item.question })));
  const warnings = [...st.warnings];
  if (dist.withoutGabarito.length) {
    const linhas = dist.withoutGabarito.map((w) => w.line);
    warnings.push(
      `${dist.withoutGabarito.length} item(ns) sem gabarito (nem reference nem expected) — ` +
        `\`library verify\` vai apontá-los: linha(s) ${linhas.slice(0, 20).join(', ')}${linhas.length > 20 ? ` (+${linhas.length - 20})` : ''}.`,
    );
  }
  if (st.piiBlocked.length && st.allowPii) {
    warnings.push(
      `${st.piiBlocked.length} achado(s) de dado pessoal permitido(s) por --allow-pii (revisão humana declarada) — ` +
        'os identificadores seguem pseudonimizados no envio; nomes em texto livre não são cobertos.',
    );
  }
  if (near.truncated > 0) {
    warnings.push(`quase-duplicatas: lista limitada a ${NEAR_DUPLICATE_CAP} par(es) (${near.truncated} não listado(s)).`);
  }

  const persisted = st.rejected.length === 0 || opts.allowPartial === true;
  let added = 0;
  let updated = 0;
  if (persisted && candidates.length) {
    const saved = await saveItems(profileId, candidates.map((c) => c.item));
    added = saved.added;
    updated = saved.updated;
  }

  const rejected = st.rejected;
  const errors = rejected.map(
    (r) => `linha ${r.line}${r.column ? ` (coluna ${r.column})` : ''}: ${r.reason}`,
  );
  const pii: ImportPiiReport = {
    checked: true,
    allowed: st.allowPii,
    blocked: st.piiBlocked,
    warnings: st.piiWarnings,
  };
  const report: ImportQualityReport = {
    format,
    columns,
    mapping: { ...opts.mapping },
    read: st.read,
    accepted: candidates.length,
    skipped: st.skippedRows.length,
    rejected,
    exactDuplicates: st.exactDuplicates,
    nearDuplicates: near.pairs,
    ...(near.truncated > 0 ? { nearDuplicatesTruncated: near.truncated } : {}),
    labels: dist.labels,
    slices: dist.slices,
    labelsOutsideLabelSet: st.labelsOutsideLabelSet,
    withoutGabarito: dist.withoutGabarito,
    pii,
    ...(semanticReport ? { semanticDedup: semanticReport } : {}),
    warnings,
  };
  return {
    ok: true,
    result: {
      added,
      updated,
      skipped: st.skippedRows.length,
      read: st.read,
      accepted: candidates.length,
      rejected,
      exactDuplicates: st.exactDuplicates,
      nearDuplicates: near.pairs,
      labels: dist.labels,
      slices: dist.slices,
      labelsOutsideLabelSet: st.labelsOutsideLabelSet,
      withoutGabarito: dist.withoutGabarito,
      pii,
      errors,
      lostFields: [],
      format,
      columns,
      mapping: { ...opts.mapping },
      persisted,
      warnings,
      report,
      ...(semanticReport ? { semanticDedup: semanticReport } : {}),
    },
  };
}

/**
 * Seed IDEMPOTENTE: mescla por id — o que já existe é pulado (não sobrescreve
 * curadoria humana). `mergeSeedItems` decide; aqui só se materializa em disco.
 */
export async function seedItems(profileId: string, incoming: LibraryItem[]): Promise<SeedResult> {
  const existentes = await listItems(profileId);
  const resultado = mergeSeedItems(existentes, incoming);
  if (resultado.added.length) await saveItems(profileId, resultado.added);
  return resultado;
}

/**
 * Exporta o perfil como `ScenarioPack` (`prompt-builder-pack@1`) — interop com
 * o formato já existente de pacote (importável como seed numa run). LOSSY:
 * use `exportProfileExchangePack` para declarar o que se perde.
 */
export async function exportProfilePack(
  profileId: string,
  prompt: ScenarioPack['prompt'] = { text: '', source: 'base' },
): Promise<ScenarioPack> {
  return (await exportProfilePackDeclared(profileId, prompt)).pack;
}

/**
 * `pack@1` + a perda DECLARADA (IMPL-089): cada campo do item que o pacote
 * descarta ou reescreve (`title`, curadoria, `origin: 'manual'`→'import', …).
 */
export async function exportProfilePackDeclared(
  profileId: string,
  prompt: ScenarioPack['prompt'] = { text: '', source: 'base' },
): Promise<{ pack: ScenarioPack; lostFields: string[] }> {
  const [perfil, itens] = await Promise.all([getProfile(profileId), listItems(profileId)]);
  // A aprovação (IMPL-065) é fato da CURADORIA do banco, não do pacote de seed:
  // `state`/`reviewer`/`contentHash` já saem como perda declarada — o carimbo
  // derivado deles também fica de fora (o formato pack@1 não muda).
  const scenarios = itens.map((it) => {
    const { humanApproval: _aprovacao, ...spec } = toStageSpec(it);
    void _aprovacao;
    return spec as StageSpec & { id: string };
  });
  return {
    pack: {
      format: SCENARIO_PACK_FORMAT,
      theme: perfil?.name ?? profileId,
      exportedAt: nowIso(),
      prompt,
      scenarios,
    },
    lostFields: alteredOrLostFields(itens, scenarios),
  };
}

/**
 * Exporta o perfil em `prompt-builder-exchange@1` (IMPL-089): os itens vão
 * VERBATIM como estão no disco (campo desconhecido incluso) — ida e volta pelo
 * `library add` é identidade, sem `lostFields`.
 */
export async function exportProfileExchange(
  profileId: string,
  producer: string,
): Promise<{ bundle: ExchangeBundle; count: number }> {
  const itens = await listItems(profileId);
  return { bundle: buildExchangeBundle({ producer, library: itens }), count: itens.length };
}

/** Grava o pacote como DIRETÓRIO (manifest.json + um JSONL por entidade). */
export async function writeExchangeDir(dir: string, bundle: ExchangeBundle): Promise<string[]> {
  await fs.mkdir(dir, { recursive: true });
  const escritos: string[] = [];
  for (const [nome, conteudo] of Object.entries(bundle.files)) {
    const alvo = resolveInside(dir, segmento(nome, 'item'));
    await fs.writeFile(alvo, conteudo, 'utf-8');
    escritos.push(alvo);
  }
  return escritos;
}

const EXCHANGE_READ = 'EXCHANGE_READ';

/** Erro de leitura do diretório de troca — o CLI o traduz em exit 3. */
export class ExchangeReadError extends Error {
  readonly code = EXCHANGE_READ;
}

/** Por `code`, nunca `instanceof` (instância dupla de módulo ESM daria false). */
export function isExchangeReadError(err: unknown): err is ExchangeReadError {
  return (err as { code?: unknown } | null)?.code === EXCHANGE_READ;
}

/**
 * Lê um pacote de troca gravado como DIRETÓRIO e o devolve no formato de
 * arquivo único (mesma validação a jusante). Os nomes de arquivo do manifesto
 * são DADO de terceiro: só segmento seguro, contido no diretório.
 */
export async function readExchangeDir(dir: string): Promise<ExchangeSingleFile> {
  let manifestoTexto: string;
  try {
    manifestoTexto = await fs.readFile(path.join(dir, EXCHANGE_MANIFEST_FILE), 'utf-8');
  } catch {
    throw new ExchangeReadError(`"${dir}" não é um pacote ${EXCHANGE_FORMAT}: falta ${EXCHANGE_MANIFEST_FILE}.`);
  }
  let manifesto: ExchangeManifestFile;
  try {
    manifesto = JSON.parse(manifestoTexto) as ExchangeManifestFile;
  } catch {
    throw new ExchangeReadError(`${EXCHANGE_MANIFEST_FILE} em "${dir}" não é JSON válido.`);
  }
  if (manifesto?.format !== EXCHANGE_FORMAT || !Array.isArray(manifesto.manifest)) {
    throw new ExchangeReadError(`${EXCHANGE_MANIFEST_FILE} em "${dir}" não é de ${EXCHANGE_FORMAT}.`);
  }
  const files: Record<string, string> = { [EXCHANGE_MANIFEST_FILE]: manifestoTexto };
  for (const entrada of manifesto.manifest) {
    const nome = entrada?.file;
    if (!isSafePathSegment(nome)) {
      throw new ExchangeReadError(`manifesto aponta arquivo com nome inválido: ${JSON.stringify(nome)}.`);
    }
    try {
      files[nome] = await fs.readFile(resolveInside(dir, nome), 'utf-8');
    } catch {
      throw new ExchangeReadError(`falta o arquivo ${nome} declarado no manifesto de "${dir}".`);
    }
  }
  return { ...manifesto, files };
}

/** Relatório de cobertura do perfil (usa a matriz alvo declarada no perfil). */
export async function profileCoverage(profileId: string): Promise<CoverageReport> {
  const [perfil, itens] = await Promise.all([getProfile(profileId), listItems(profileId)]);
  return coverageReport(itens, perfil?.coverageTargets);
}

/** Itens sem gabarito (nem reference nem expected) — recusados no evolve (paridade com o 409 do Arena). */
export async function itemsWithoutGabarito(profileId: string): Promise<LibraryItem[]> {
  const itens = await listItems(profileId);
  return itens.filter((i) => !hasGabarito(i));
}

// ----------------------------------------------------------------------------
// D4 — holdout pinado e livro-razão (por perfil)
// ----------------------------------------------------------------------------
// `library/<profile>/holdout-split.json` guarda o papel (seleção/holdout) de
// cada id; `library/<profile>/holdout-ledger.jsonl` é APPEND-ONLY (uma linha
// por consulta ao holdout + marcadores de rotação). A lógica pura mora em
// `src/engine/holdoutPlan.ts`; aqui é só disco/privacidade (0700/0600).

/** Caminho do split file do perfil (validado — id de perfil é segmento seguro). */
export function holdoutSplitPath(profileId: string): string {
  return path.join(profileDir(profileId), HOLDOUT_SPLIT_FILE);
}

/** Caminho do livro-razão do holdout do perfil. */
export function holdoutLedgerPath(profileId: string): string {
  return path.join(profileDir(profileId), HOLDOUT_LEDGER_FILE);
}

/**
 * Lê `holdout-split.json`. Ausente = `{ split: undefined }` (primeira sessão);
 * arquivo corrupto devolve `error` (quem chama decide avisar/recusar).
 */
export async function readHoldoutSplit(
  profileId: string,
): Promise<{ split?: HoldoutSplitFile; error?: string }> {
  const file = holdoutSplitPath(profileId);
  let texto: string;
  try {
    texto = await fs.readFile(file, 'utf-8');
  } catch {
    return {}; // ainda não existe = primeira sessão pinada
  }
  let cru: unknown;
  try {
    cru = JSON.parse(texto);
  } catch (err) {
    return { error: `holdout-split.json inválido (${(err as Error).message})` };
  }
  const parsed = parseHoldoutSplitFile(cru, profileId);
  return parsed.ok ? { split: parsed.split } : { error: parsed.error };
}

/** Grava o split file (atômico, 0600, diretório 0700). */
export async function saveHoldoutSplit(profileId: string, split: HoldoutSplitFile): Promise<void> {
  await ensurePrivateDataDir(profileDir(profileId));
  await writeAtomic(holdoutSplitPath(profileId), `${JSON.stringify(split, null, 2)}\n`);
}

/**
 * Lê `holdout-ledger.jsonl`. Ausente = vazio. Linha malformada é reportada em
 * `errors` (nunca derruba a sessão); as válidas valem para a contagem de looks.
 */
export async function readHoldoutLedger(profileId: string): Promise<{
  entries: HoldoutLedgerEntry[];
  errors: { line: number; message: string }[];
}> {
  let texto: string;
  try {
    texto = await fs.readFile(holdoutLedgerPath(profileId), 'utf-8');
  } catch {
    return { entries: [], errors: [] };
  }
  return parseHoldoutLedger(texto);
}

/**
 * Acrescenta UMA linha ao livro-razão (append-only). `O_APPEND` em escrita
 * pequena é atômico no POSIX: duas sessões simultâneas que consultam o holdout
 * geram duas linhas íntegras — nenhuma sobrescreve a outra (o que um
 * read-modify-write perderia). Nunca truncamos nem reescrevemos o arquivo.
 */
export async function appendHoldoutLedger(profileId: string, entry: HoldoutLedgerEntry): Promise<void> {
  await ensurePrivateDataDir(profileDir(profileId));
  const linha = holdoutLedgerLine(entry);
  await fs.appendFile(holdoutLedgerPath(profileId), linha, { encoding: 'utf-8', mode: 0o600 });
}

/**
 * Persiste o mapa de papéis resolvido pelo trainer (`resolveHoldoutPlan`) em
 * `holdout-split.json`, preservando `createdAt`/`epoch` do arquivo anterior.
 */
export async function persistHoldoutPlan(
  profileId: string,
  plan: Pick<ResolvedHoldoutPlan, 'roles' | 'ratio' | 'by'>,
  opts: { now?: string; previous?: HoldoutSplitFile } = {},
): Promise<HoldoutSplitFile> {
  const now = opts.now ?? nowIso();
  const split = holdoutSplitFromPlan(plan, { profile: profileId, now, ...(opts.previous ? { previous: opts.previous } : {}) });
  await saveHoldoutSplit(profileId, split);
  return split;
}

export type RotateHoldoutProfileResult =
  | {
      ok: true;
      profile: string;
      split: HoldoutSplitFile;
      ledger: HoldoutRotateEntry;
      holdoutIds: string[];
      selectionIds: string[];
      usedFreeIds: string[];
      demotedIds: string[];
      remainingFreeIds: string[];
    }
  | {
      ok: false;
      code: 'library.holdout_empty' | 'library.holdout_no_free_items';
      message: string;
      free: number;
      needed: number;
      missing: number;
    };

/**
 * `library holdout rotate --profile <id>`: sorteia holdout NOVO entre itens
 * livres (nunca usados em seleção), devolve o holdout antigo à seleção, grava
 * o split e acrescenta o marcador `rotate` no livro-razão (zera a contagem de
 * consultas sem apagar o histórico). Sem itens livres suficientes → `ok:false`
 * com a contagem do que falta (o CLI vira exit 3).
 */
export async function rotateHoldoutProfile(
  profileId: string,
  opts: { ratio?: number; now?: string } = {},
): Promise<RotateHoldoutProfileResult> {
  const itens = await listItems(profileId);
  const atual = await readHoldoutSplit(profileId);
  if (atual.error) {
    return {
      ok: false,
      code: 'library.holdout_no_free_items',
      message: `${atual.error} — corrija/remova o arquivo ${HOLDOUT_SPLIT_FILE} antes de rotacionar.`,
      free: 0,
      needed: 0,
      missing: 0,
    };
  }
  const splitAnterior = atual.split;
  const epoch = (splitAnterior?.epoch ?? 0) + 1;
  const ratio = opts.ratio ?? splitAnterior?.ratio ?? HOLDOUT_RATIO_DEFAULT;
  const outcome = rotateHoldoutRoles(
    itens.map((i) => ({ ...i, id: i.id })),
    splitAnterior?.roles,
    { ratio, seed: epoch },
  );
  if (!outcome.ok) return outcome;
  const now = opts.now ?? nowIso();
  const split: HoldoutSplitFile = {
    format: HOLDOUT_SPLIT_FORMAT,
    profile: profileId,
    ratio,
    by: splitAnterior?.by ?? 'hash',
    roles: outcome.roles,
    epoch,
    createdAt: splitAnterior?.createdAt ?? now,
    updatedAt: now,
  };
  await saveHoldoutSplit(profileId, split);
  const ledger: HoldoutRotateEntry = {
    type: 'rotate',
    format: HOLDOUT_LEDGER_FORMAT,
    at: now,
    epoch,
    n: outcome.holdoutIds.length,
  };
  await appendHoldoutLedger(profileId, ledger);
  return {
    ok: true,
    profile: profileId,
    split,
    ledger,
    holdoutIds: outcome.holdoutIds,
    selectionIds: outcome.selectionIds,
    usedFreeIds: outcome.usedFreeIds,
    demotedIds: outcome.demotedIds,
    remainingFreeIds: outcome.remainingFreeIds,
  };
}
