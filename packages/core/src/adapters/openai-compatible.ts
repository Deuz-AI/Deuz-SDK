import type { Adapter, AdapterRequest, BuildContext, ErrorContext, ParseContext } from './types';
import type { StreamPart } from '../types/stream';
import type { Usage, FinishReason } from '../types/usage';
import type { Part } from '../types/message';
import type { ToolChoice } from '../types/tool';
import type { NormalizedMessage } from '../core/normalize';
import type { WarningSink } from '../internal/warnings';
import type { DeuzError } from '../errors';
import {
  APICallError,
  AuthenticationError,
  ContextOverflowError,
  InvalidRequestError,
  ModelNotFoundError,
  OverloadedError,
  RateLimitError,
} from '../errors';
import {
  acceptsDocuments,
  documentFilename,
  resolveMedia,
  toDataUrl,
  toOpenAIImageUrl,
  warnDroppedDocument,
} from '../internal/image';
import { applyProviderOptions } from '../internal/provider-options';
import { parseSSE } from '../internal/sse';
import { parseRetryAfterMs } from '../internal/http';
import {
  assertToolSurface,
  describeToolChoice,
  effortWire,
  isForcedToolChoice,
  optionalOutputCap,
  planEffort,
  reportClamp,
} from '../core/request-rules';

// --- request building ---

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  /** Provider round-trip (e.g. Gemini `{ google: { thought_signature } }`). */
  extra_content?: unknown;
}

type OpenAIContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  // Documents (PDF, …) ride the Chat Completions `file` block — an `image_url`
  // with a non-image data: URL 400s.
  | { type: 'file'; file: { filename: string; file_data: string } };

interface OpenAIMessage {
  role: string;
  content: string | OpenAIContentBlock[] | null;
  /** DeepSeek / Kimi: the turn's own reasoning, sent back with its tool calls (2.3). */
  reasoning_content?: string;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

/**
 * Hosts whose `reasoning_content` must ride back on an assistant tool-call
 * message (2.3, F21): DeepSeek's thinking mode and Kimi's reasoning models keep
 * reasoning across a tool conversation. Matches the model profile's
 * `'reasoning-content'` replay. Researched 2026-10-09, not live-verified.
 */
const REASONING_CONTENT_HOSTS: ReadonlySet<string> = new Set(['deepseek', 'moonshot']);

/**
 * The reasoning `provider` itself produced on this turn, joined as its
 * `reasoning_content`; empty for any other host, and for another family's
 * reasoning, which is never replayed.
 */
function ownReasoningContent(content: Part[], provider: string): string {
  if (!REASONING_CONTENT_HOSTS.has(provider)) return '';
  return content
    .filter(
      (p): p is Extract<Part, { type: 'reasoning' }> =>
        p.type === 'reasoning' && p.source === provider && !p.encrypted && !p.redacted,
    )
    .map((p) => p.text)
    .join('');
}

/**
 * `BuildContext` plus the per-call warning sink (1.9).
 *
 * Declared here rather than on the shared `BuildContext` because this is the one
 * wire that reports through it today; it is OPTIONAL, so a direct
 * `buildRequest(ctx)` (every adapter unit test) still type-checks and simply
 * degrades to the pre-1.9 log-only behaviour. Widening `adapters/types.ts` is the
 * follow-up that lets the other three wires report too.
 */
/** What the message mapper needs to decide whether a document can ride this wire. */
interface MediaContext {
  caps: BuildContext['caps'];
  provider: string;
  modelId: string;
  logger: BuildContext['logger'];
  warnings?: WarningSink;
}

function toOpenAIMessages(
  messages: NormalizedMessage[],
  useDeveloperRole: boolean,
  media: MediaContext,
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  for (const m of messages) {
    // A system message without text carries nothing for this wire (2.3, F22:
    // a Claude 5.x tool-set change rides on one).
    if (m.role === 'system' && !m.content.some((p) => p.type === 'text')) continue;
    const role =
      m.role === 'system' && useDeveloperRole
        ? 'developer'
        : m.role === 'system'
          ? 'system'
          : m.role;

    const toolResults = m.content.filter(
      (p): p is Extract<Part, { type: 'tool_result' }> => p.type === 'tool_result',
    );
    if (toolResults.length > 0) {
      for (const tr of toolResults) {
        out.push({
          role: 'tool',
          tool_call_id: tr.toolUseId,
          content: typeof tr.result === 'string' ? tr.result : JSON.stringify(tr.result),
        });
      }
      continue;
    }

    const toolUses = m.content.filter(
      (p): p is Extract<Part, { type: 'tool_use' }> => p.type === 'tool_use',
    );
    const text = m.content
      .filter((p): p is Extract<Part, { type: 'text' }> => p.type === 'text')
      .map((p) => p.text)
      .join('');

    if (toolUses.length > 0) {
      const reasoning = ownReasoningContent(m.content, media.provider);
      out.push({
        role: 'assistant',
        content: text || null,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        tool_calls: toolUses.map((t) => ({
          id: t.id,
          type: 'function',
          function: {
            name: t.name,
            arguments: typeof t.input === 'string' ? t.input : JSON.stringify(t.input),
          },
          ...(t.providerMetadata?.extra_content
            ? { extra_content: t.providerMetadata.extra_content }
            : {}),
        })),
      });
    } else {
      // `ImagePart` is the carrier for documents too (the Part union is locked
      // until 2.0) — classify each one instead of assuming an image.
      const mediaParts = m.content.filter(
        (p): p is Extract<Part, { type: 'image' }> => p.type === 'image',
      );
      if (mediaParts.length > 0) {
        const blocks: OpenAIContentBlock[] = [];
        if (text) blocks.push({ type: 'text', text });
        for (const part of mediaParts) {
          const resolved = resolveMedia(part);
          if (resolved.isImage) {
            blocks.push({ type: 'image_url', image_url: { url: toOpenAIImageUrl(resolved) } });
            continue;
          }
          if (!acceptsDocuments(media.caps)) {
            warnDroppedDocument(
              media.logger,
              {
                provider: media.provider,
                modelId: media.modelId,
                mediaType: resolved.mediaType,
                reason: 'this model has no document/vision capability in the registry',
              },
              media.warnings,
            );
            continue;
          }
          if (resolved.kind === 'url') {
            // The `file` block takes `file_id` or inline `file_data` only —
            // there is no URL form, and core never fetches bytes for the caller.
            warnDroppedDocument(
              media.logger,
              {
                provider: media.provider,
                modelId: media.modelId,
                mediaType: resolved.mediaType,
                reason:
                  'the Chat Completions `file` block cannot reference a URL (inline the bytes)',
              },
              media.warnings,
            );
            continue;
          }
          blocks.push({
            type: 'file',
            file: {
              filename: documentFilename(resolved.mediaType),
              file_data: toDataUrl(resolved),
            },
          });
        }
        // Every media part may have been dropped — fall back to plain text
        // rather than emitting a content array holding a lone text block.
        if (blocks.some((b) => b.type !== 'text')) out.push({ role, content: blocks });
        else out.push({ role, content: text });
      } else {
        // Reasoning rides back only on a tool-call turn (above); a text turn
        // carries none.
        out.push({ role, content: text });
      }
    }
  }
  return out;
}

/**
 * Map canonical tool choice → OpenAI. undefined ⇒ omit (provider default
 * 'auto'). A forced choice the row says the model rejects is omitted too —
 * reported as a `clamped-setting` (2.3).
 */
function mapOpenAIToolChoice(
  ctx: BuildContext,
  choice: ToolChoice | undefined,
): string | object | undefined {
  if (!choice || choice === 'auto') return undefined;
  if (choice === 'none') return 'none';
  if (ctx.caps.forcedToolChoice === false && isForcedToolChoice(choice)) {
    reportClamp(
      ctx,
      'toolChoice',
      `toolChoice ${describeToolChoice(choice)} was sent as 'auto': ${ctx.call.modelId} rejects a forced tool_choice.`,
    );
    return undefined;
  }
  if (choice === 'required') return 'required';
  if (typeof choice === 'object' && choice.type === 'tool') {
    return { type: 'function', function: { name: choice.toolName } };
  }
  return undefined;
}

function buildRequest(ctx: BuildContext): AdapterRequest {
  const { call, messages, caps, options, object, tools, logger, warnings } = ctx;
  const restricted = caps.samplingRestrictions;
  // A model that takes tools only on another wire fails here, before any I/O.
  assertToolSurface(ctx, 'chat_completions');

  const body: Record<string, unknown> = {
    model: call.modelId,
    messages: toOpenAIMessages(messages, restricted, {
      caps,
      provider: call.provider,
      modelId: call.modelId,
      logger,
      warnings,
    }),
    stream: true,
  };

  // Reasoning models use max_completion_tokens and reject sampling params. An
  // unknown model's placeholder cap is left off (2.3) — the host's own default
  // bounds it instead of the SDK's 4096 guess.
  const maxTokens = optionalOutputCap(caps, options);
  if (restricted) {
    if (maxTokens !== undefined) body.max_completion_tokens = maxTokens;
  } else {
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    if (options.temperature !== undefined) body.temperature = options.temperature;
    if (options.topP !== undefined) body.top_p = options.topP;
  }
  if (options.stopSequences) body.stop = options.stopSequences;
  // OpenAI accepts 'none' as a real value; 'max' reaches the wire only for a
  // model that lists it (2.3), elsewhere it clamps to xhigh — reported. An
  // always-reasoning model (DeepSeek v4) never gets 'none'.
  const effort = planEffort(ctx, effortWire('chat_completions', caps, call.modelId));
  if (effort.none) body.reasoning_effort = 'none';
  else if (effort.level !== undefined) body.reasoning_effort = effort.level;

  // Stream-usage opt-in. Despite docs claiming Gemini-compat emits usage on
  // every chunk regardless, in practice it stays silent without this flag — so
  // we always send it and still keep only the LAST usage (registry.usagePerChunk).
  body.stream_options = { include_usage: true };

  if (object) {
    if (object.strategy === 'json') {
      body.response_format = {
        type: 'json_schema',
        json_schema: { name: object.name ?? 'output', strict: true, schema: object.schema },
      };
    } else {
      const name = object.name ?? 'json_output';
      body.tools = [
        {
          type: 'function',
          function: {
            name,
            description: object.description ?? 'Return the structured result.',
            parameters: object.schema,
          },
        },
      ];
      body.tool_choice = { type: 'function', function: { name } };
    }
  }
  // A json-strategy object request keeps the call's tools and their tool_choice
  // beside `response_format` (2.3, F15): runAgent's finalization asks with the
  // loop's tools and `toolChoice: 'none'`, so its request prefix stays the
  // loop's. The tool strategy forces its own call instead. Not live-verified,
  // and a compatible host may not accept the combination.
  if (object?.strategy !== 'tool' && tools && tools.tools.length > 0) {
    // Chat Completions has no hosted tools — provider-executed entries are
    // dropped. The drop MUST be loud: ~15 provider ids ride this wire, and a
    // silently removed `openaiWebSearch()` looks exactly like a model that
    // chose not to search. One warn per request, naming every dropped tool.
    const dropped = tools.tools.filter((t) => t.provider);
    if (dropped.length > 0) {
      const message =
        `Dropped ${dropped.length} provider-executed tool(s) (${dropped
          .map((t) => t.name)
          .join(', ')}): the Chat Completions wire has no hosted-tool support, ` +
        `so ${call.provider}/${call.modelId} will answer without them.`;
      // The log line is unchanged (same message, same fields) — 1.9 ADDS the
      // typed channel next to it: `warnings` on the result plus a `warning` part
      // on `fullStream`. The sink records quietly, so a drop is still exactly
      // ONE log line for anyone parsing logs.
      logger?.warn(message, {
        provider: call.provider,
        modelId: call.modelId,
        droppedTools: dropped.map((t) => t.name),
      });
      // `mirror: false` — this site already logged the same message above; 1.9 adds
      // the typed channel, it does not double the log line (pinned by a test).
      warnings?.add({ type: 'unsupported-tool', message }, { mirror: false });
    }
    body.tools = tools.tools
      .filter((t) => !t.provider)
      .map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          parameters: t.parameters,
        },
      }));
    const tc = mapOpenAIToolChoice(ctx, tools.toolChoice);
    if (tc !== undefined) body.tool_choice = tc;
    if (tools.allowParallel === false) body.parallel_tool_calls = false;
  } else if (!object && options.responseFormat === 'json') {
    body.response_format = { type: 'json_object' };
  }

  applyProviderOptions(body, call.provider, options);

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...call.headers,
  };
  // Azure OpenAI documents `api-key`; everyone else on this wire uses Bearer.
  // Caller/factory headers win when they already set the chosen auth header.
  if (call.authHeader === 'api-key') {
    if (headers['api-key'] === undefined && headers['Api-Key'] === undefined) {
      headers['api-key'] = call.apiKey;
    }
  } else if (headers.authorization === undefined && headers.Authorization === undefined) {
    headers.authorization = `Bearer ${call.apiKey}`;
  }

  return {
    url: withQuery(`${call.baseURL}/chat/completions`, call.query),
    init: {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    },
  };
}

/** Append factory query params (Azure `api-version`) without clobbering existing search. */
function withQuery(url: string, query?: Record<string, string>): string {
  if (!query) return url;
  const entries = Object.entries(query).filter(([, v]) => v !== undefined && v !== '');
  if (entries.length === 0) return url;
  const u = new URL(url);
  for (const [k, v] of entries) u.searchParams.set(k, v);
  return u.toString();
}

// --- stream parsing ---

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; audio_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number; audio_tokens?: number };
  /** DeepSeek: the cached share of `prompt_tokens`. */
  prompt_cache_hit_tokens?: number;
  /** Moonshot: the cached share of `prompt_tokens`, reported top-level. */
  cached_tokens?: number;
}

interface OpenAIChunk {
  choices?: {
    delta?: {
      content?: string;
      /** The model's refusal text, streamed like content (openai 7.32: `string | null`). */
      refusal?: string | null;
      reasoning_content?: string;
      tool_calls?: {
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
        extra_content?: unknown;
      }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: OpenAIUsage | null;
}

/**
 * A Chat Completions turn's finish reason, shared with the batch parser. A
 * turn that carried the model's refusal text is a refused one (2.3; it ended
 * with 'stop' or 'tool_calls' before): it ends with 'content_filter', so the
 * finish-reason gate holds back its calls, unless the provider reported a limit.
 */
export function mapChatFinishReason(reason: unknown, refused = false): FinishReason {
  switch (reason) {
    case 'length':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    case 'tool_calls':
    case 'function_call':
      return refused ? 'content_filter' : 'tool_calls';
    default:
      return refused ? 'content_filter' : 'stop';
  }
}

/**
 * Chat Completions usage → the canonical contract (`outputTokens` includes
 * reasoning; `inputTokens` excludes cached reads). OpenAI's completion_tokens
 * already include reasoning_tokens. Hosts that count reasoning beside the
 * completion (xAI's shape) give themselves away: their total is prompt +
 * completion + reasoning, or the reasoning exceeds the completion; reasoning is
 * then folded into the output. Cache hits are read from whichever counter the
 * host reports. Host shapes beyond OpenAI's are not live-verified.
 */
export function mapOpenAIUsage(u: OpenAIUsage | null | undefined): Usage {
  const prompt = u?.prompt_tokens ?? 0;
  // One hit may appear in several fields; never count it twice.
  const cached = Math.max(
    u?.prompt_tokens_details?.cached_tokens ?? 0,
    u?.prompt_cache_hit_tokens ?? 0,
    u?.cached_tokens ?? 0,
  );
  const completion = u?.completion_tokens ?? 0;
  const reasoning = u?.completion_tokens_details?.reasoning_tokens ?? 0;
  const reasoningApart =
    reasoning > 0 &&
    (reasoning > completion || u?.total_tokens === prompt + completion + reasoning);
  const output = reasoningApart ? completion + reasoning : completion;
  const audio =
    (u?.prompt_tokens_details?.audio_tokens ?? 0) +
    (u?.completion_tokens_details?.audio_tokens ?? 0);
  const usage: Usage = {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: output,
    reasoningTokens: reasoning,
    cachedReadTokens: cached,
    cacheWriteTokens: 0, // no cache-write counter in Chat Completions usage
    cacheWrite1hTokens: 0,
    totalTokens: u?.total_tokens ?? prompt + output,
  };
  if (audio > 0) usage.audioTokens = audio;
  return usage;
}

async function* parseStream(
  body: ReadableStream<Uint8Array>,
  _ctx: ParseContext,
): AsyncGenerator<StreamPart> {
  let lastUsage: OpenAIUsage | null | undefined;
  let finish: string | undefined;
  // The model's refusal (2.3): kept for the caller, never streamed as answer text.
  let refusal = '';
  const toolIdByIndex = new Map<number, string>();
  let done = false;

  for await (const ev of parseSSE(body, _ctx.readFailed)) {
    if (ev.data === '[DONE]') {
      done = true;
      break;
    }
    let chunk: OpenAIChunk;
    try {
      chunk = JSON.parse(ev.data) as OpenAIChunk;
    } catch {
      continue;
    }
    if (chunk.usage) lastUsage = chunk.usage; // usagePerChunk → last wins

    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta;
    if (delta?.content) yield { type: 'text-delta', text: delta.content };
    if (typeof delta?.refusal === 'string') refusal += delta.refusal;
    // The host's own reasoning, marked so only that host ever gets it back (2.3).
    if (delta?.reasoning_content) {
      yield { type: 'reasoning-delta', text: delta.reasoning_content, source: _ctx.provider };
    }
    if (delta?.tool_calls) {
      for (const tc of delta.tool_calls) {
        const index = tc.index ?? 0;
        let id = tc.id ?? toolIdByIndex.get(index);
        if (tc.id) toolIdByIndex.set(index, tc.id);
        if (!id) id = `tool_${index}`;
        yield {
          type: 'tool-call-delta',
          id,
          ...(tc.function?.name ? { name: tc.function.name } : {}),
          argsTextDelta: tc.function?.arguments ?? '',
          ...(tc.extra_content ? { providerMetadata: { extra_content: tc.extra_content } } : {}),
        };
      }
    }
    if (choice.finish_reason) finish = choice.finish_reason;
  }

  // Neither a finish reason nor `[DONE]`: the stream was cut (2.6.2). A refusal
  // that arrived stays one, as on the Responses wire.
  if (finish === undefined && !done && refusal === '') return;

  _ctx.usageAvailable?.(
    typeof lastUsage?.prompt_tokens === 'number' && typeof lastUsage.completion_tokens === 'number',
  );
  yield {
    type: 'finish',
    usage: mapOpenAIUsage(lastUsage),
    finishReason: mapChatFinishReason(finish, refusal !== ''),
    // The batch parser's key: `stopDetailsFrom` reads it as the stop's explanation.
    ...(refusal ? { providerMetadata: { openai: { refusal } } } : {}),
  };
}

// --- error mapping ---

function mapError(status: number, body: unknown, headers: Headers, ctx?: ErrorContext): DeuzError {
  const envelope = (body ?? {}) as { error?: { message?: string; type?: string; code?: string } };
  const err = envelope.error;
  const message = err?.message ?? `Provider request failed (HTTP ${status}).`;
  const requestId = headers.get('x-request-id') ?? undefined;
  const retryAfterMs = parseRetryAfterMs(headers.get('retry-after'));
  const base = {
    message,
    provider: ctx?.provider ?? 'openai',
    requestId,
    upstreamType: err?.type ?? err?.code,
    retryAfterMs,
  };

  if (err?.code === 'context_length_exceeded' || err?.type === 'context_length_exceeded') {
    return new ContextOverflowError({ ...base, statusCode: 400 });
  }
  if (status === 401) return new AuthenticationError({ ...base, statusCode: 401 });
  if (status === 403) return new AuthenticationError({ ...base, statusCode: 403 });
  if (status === 404) return new ModelNotFoundError({ ...base, statusCode: 404 });
  if (status === 429) return new RateLimitError({ ...base, statusCode: 429 });
  if (status === 529) return new OverloadedError({ ...base, statusCode: 529 });
  if (status >= 400 && status < 500)
    return new InvalidRequestError({ ...base, statusCode: status });
  return new APICallError({ ...base, statusCode: status, isRetryable: status >= 500 });
}

export const openaiCompatibleAdapter: Adapter = { buildRequest, parseStream, mapError };
