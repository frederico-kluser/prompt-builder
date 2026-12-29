// Adaptador do contrato do gateway para os dois endpoints nativos de Foundry.
// Só recebe corpos que já passaram pelo gateway (PII, reserva, AIMD e timeout).
import { createGateway, setDefaultGateway, type FetchLike } from '../openrouter.js';
import { validateDecisionsResponse } from '../engine/jev/wire.js';
import type { DecisionsRequest } from '../engine/jev/types.js';
import { AZURE_EFFORT, AZURE_SCOPE, azureCatalog, DECISION, SONNET, SONNET_TEXTO, type AzureCredentials } from './azure.js';

const PROVIDER = 'Microsoft Azure';
const CHAT_MODEL = 'claude-sonnet-5-6';
const DECISION_MODEL = 'Decision-1.1';

type WireChat = {
  model: string;
  messages: { role: string; content: unknown }[];
  max_tokens: number;
  reasoning?: { effort?: string };
  response_format?: { type: string; json_schema?: { schema: unknown } };
};

const TEXTO_SCHEMA = {
  type: 'object',
  properties: { texto: { type: 'string' } },
  required: ['texto'],
  additionalProperties: false,
};

function sonnetBody(chat: WireChat) {
  if (![SONNET, SONNET_TEXTO].includes(chat.model) || !Array.isArray(chat.messages) ||
      (chat.reasoning !== undefined && chat.reasoning.effort !== AZURE_EFFORT)) {
    throw new Error('Azure recusou um modelo ou nível de raciocínio incompatível.');
  }
  const system: string[] = [];
  const messages: { role: string; content: string }[] = [];
  for (const { role, content } of chat.messages) {
    if (typeof content !== 'string') throw new Error('O perfil Azure aceita apenas cenários de texto.');
    if (role === 'system') system.push(content);
    else if (role === 'user' || role === 'assistant') messages.push({ role, content });
    else throw new Error('Papel de mensagem desconhecido.');
  }
  const schema = chat.model === SONNET_TEXTO ? TEXTO_SCHEMA : chat.response_format?.json_schema?.schema;
  if (chat.response_format?.type === 'json_object') system.push('Responda somente com um objeto JSON válido.');
  return {
    model: CHAT_MODEL,
    max_tokens: chat.max_tokens,
    ...(system.length ? { system: system.join('\n\n') } : {}),
    messages,
    thinking: { type: 'adaptive' },
    output_config: { effort: AZURE_EFFORT, ...(schema ? { format: { type: 'json_schema', schema } } : {}) },
  };
}

type FoundryResult = {
  model?: string;
  id?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    output_tokens_details?: { thinking_tokens?: number };
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  answers?: Record<string, unknown>;
  content?: { type: string; text?: string }[];
  stop_reason?: string;
};

function count(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

// A resposta convertida não inclui raciocínio privado nem o payload bruto.
// Em erro após HTTP 200 o gateway ainda contabiliza o uso ou conserva a reserva.
function normalize(result: FoundryResult, jsonTexto: boolean, decision?: DecisionsRequest): Response {
  const { id, model, usage: u } = result;
  const measured = !!u && count(u.input_tokens) && count(u.output_tokens) && u.input_tokens > 0;
  const base = { id, provider: PROVIDER, model };
  if (decision) {
    const answers = result.answers;
    const valid = measured && typeof model === 'string' && model.toLowerCase() === 'microsoft-decision-1.1' && answers &&
      !Object.keys(validateDecisionsResponse(decision.questions, answers).invalid).length;
    return Response.json({
      ...base,
      ...(measured ? { usage: { input_tokens: u.input_tokens, output_tokens: u.output_tokens } } : {}),
      ...(valid ? { answers } : {}),
    });
  }
  let text = Array.isArray(result.content)
    ? result.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('')
    : '';
  const stop = result.stop_reason;
  let valid = measured && model === CHAT_MODEL && (stop === 'end_turn' || stop === 'max_tokens' || stop === 'stop_sequence');
  if (jsonTexto) {
    try {
      const envelope = JSON.parse(text);
      if (typeof envelope?.texto !== 'string' || Object.keys(envelope).length !== 1) throw new Error();
      text = envelope.texto.trim(); // vazio é reprovação automática nos cenários de resposta
    } catch {
      text = '';
      if (stop !== 'max_tokens') valid = false;
    }
  }
  const cached = count(u?.cache_read_input_tokens) ? u.cache_read_input_tokens : 0;
  const created = count(u?.cache_creation_input_tokens) ? u.cache_creation_input_tokens : 0;
  const usage = measured ? {
    prompt_tokens: u.input_tokens! + cached + created,
    completion_tokens: u.output_tokens,
    completion_tokens_details: { reasoning_tokens: u.output_tokens_details?.thinking_tokens },
    prompt_tokens_details: { cached_tokens: cached },
  } : undefined;
  return Response.json({
    ...base,
    usage,
    ...(valid ? { choices: [{
      message: { content: text },
      finish_reason: stop === 'max_tokens' ? 'length' : 'stop',
      native_finish_reason: stop,
    }] } : { error: { message: 'Resposta Azure fora do contrato do Sonnet 5.6.' } }),
  });
}

export function azureGateway(credentials: AzureCredentials, concurrency: number, send: FetchLike = globalThis.fetch) {
  const { key, endpoint } = credentials;
  const decisionsUrl = endpoint + '/providers/microsoft/v1/systemone';
  const messagesUrl = endpoint + '/anthropic/v1/messages';
  const gateway = createGateway({
    baseUrl: endpoint,
    decisionsUrl,
    providerLookup: 'off',
    attribution: false,
    maxConcurrency: concurrency,
    modelsCacheTtlMs: Number.MAX_SAFE_INTEGER,
    // O adaptador retorna JSON completo, inclusive para chatCompletionStream.
    roleTimeouts: { competitor: { idleMs: 300_000 }, judge: { totalMs: 300_000 } },
    fetch: async (url, init) => {
      if (init?.method !== 'POST' || typeof init.body !== 'string') throw new Error('Rota Azure indisponível.');
      const body: DecisionsRequest | WireChat = JSON.parse(init.body);
      const decision = url === decisionsUrl && body.model === DECISION && 'questions' in body ? body : undefined;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      let payload;
      if (decision) {
        headers['api-key'] = key;
        payload = { model: DECISION_MODEL, state: decision.state, questions: decision.questions };
      } else if (url !== decisionsUrl && 'messages' in body) {
        headers['x-api-key'] = key;
        headers['anthropic-version'] = '2023-06-01';
        payload = sonnetBody(body);
      } else {
        throw new Error('Rota ou modelo fora do perfil Azure.');
      }
      const response = await send(decision ? decisionsUrl : messagesUrl, {
        method: 'POST', headers, body: JSON.stringify(payload), signal: init.signal, redirect: 'error',
      });
      if (!response.ok) {
        // Erros do provedor podem repetir o prompt ou parâmetros. Preserve
        // apenas o status e os cabeçalhos usados para backoff.
        await response.body?.cancel().catch(() => undefined);
        const retry = new Headers();
        for (const name of ['retry-after', 'retry-after-ms']) {
          const v = response.headers.get(name);
          if (v) retry.set(name, v);
        }
        return Response.json({ error: { message: 'Azure ' + payload.model + ' HTTP ' + response.status } },
          { status: response.status, headers: retry });
      }
      const result = await response.json().catch(() => null);
      return normalize(result ?? {}, body.model === SONNET_TEXTO, decision);
    },
  });
  gateway.primeModelsCache(AZURE_SCOPE, azureCatalog(true).models);
  return gateway;
}

/** O CLI troca o transporte só durante a operação que pediu Azure. */
export async function withRunGateway<T>(
  credentials: AzureCredentials | undefined,
  concurrency: number | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!credentials) return run();
  const previous = setDefaultGateway(azureGateway(credentials, concurrency ?? 8));
  try {
    return await run();
  } finally {
    setDefaultGateway(previous);
  }
}
