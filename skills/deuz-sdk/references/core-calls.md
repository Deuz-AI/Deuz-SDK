<!-- verified: 2026-12-30 against @deuz-sdk/core@2.6.2 · api-contract sha256:cd3d4f48e5a3
     sources: packages/core/src/types/config.ts, packages/core/src/types/methods.ts,
     packages/core/src/internal/{fallback,stable-prefix,warnings}.ts, packages/core/src/adapters/*.ts,
     packages/core/src/types/stream.ts, packages/core/src/types/message.ts,
     packages/core/src/types/deps.ts, packages/core/src/types/model.ts,
     packages/core/src/types/usage.ts, packages/core/src/errors.ts, packages/core/src/parts.ts,
     packages/core/src/client.ts, packages/core/src/generate.ts,
     packages/core/src/inference/stream-chat.ts, packages/core/src/inference/object-shared.ts,
     packages/core/src/core/registry.ts, docs/content/docs/core/*.mdx,
     skills/deuz-sdk/rules/streaming-ui.md, skills/deuz-sdk/rules/pitfalls.md -->

# The six call functions

**Load when:** writing any call into a model — streaming text to a user, one-shot generation, structured/JSON extraction, embeddings — or when you need the `StreamPart` union, the `Message`/`Part` model, the error taxonomy, timeouts/aborts, or `createClient` and the `Dependencies` seam.

## The six, at a glance

| Function | Returns | Failure channel | Runs the agentic loop? | `warnings` |
| --- | --- | --- | --- | --- |
| `streamChat` | `StreamChatResult` **synchronously** | `error` part + rejected `usage`/`finishReason` | yes, when routed (below) | `Promise<CallWarning[]>` |
| `generateText` | `Promise<GenerateTextResult>` | rejected promise | yes, when routed | `CallWarning[]`, omitted if empty |
| `generateObject` | `Promise<GenerateObjectResult<T>>` | rejected promise | never — refuses loop options | `CallWarning[]`, omitted if empty |
| `streamObject` | `StreamObjectResult<T>` **synchronously** | rejected stream + promises | never — refuses loop options | `Promise<CallWarning[]>` |
| `embed` | `Promise<EmbedResult>` | rejected promise | n/a | — |
| `embedMany` | `Promise<EmbedManyResult>` | rejected promise | n/a | — |

All four chat calls share `CommonCallOptions` (`packages/core/src/types/config.ts`). There is no client object to construct; `createClient` only pre-binds config.

**Loop routing.** `streamChat`/`generateText` dispatch into the agentic loop when *any* of `tools` (non-empty), `chat`, `memory`, `verifyStep`, `doneWhen`, `guardrails`, or `mcp` (non-empty) is present. Otherwise it is one request. `maxSteps` defaults to **1**, so tools are requested but never executed-and-fed-back until you raise it.

## `streamChat`

```ts no-verify
function streamChat(options: StreamChatOptions): StreamChatResult;

interface StreamChatResult {
  textStream: AsyncIterable<string>;      // text-delta parts only
  fullStream: AsyncIterable<StreamPart>;  // the canonical event stream
  usage: Promise<Usage>;
  finishReason: Promise<FinishReason>;
  stopDetails?: Promise<StopDetails | undefined>; // 2.3: settles with finishReason
  consume?: (options?: { onError?: (error: unknown) => void }) => Promise<void>;
  warnings?: Promise<CallWarning[]>;
  runId?: string;                          // only with `session`
  observation?: { settled: Promise<void> };// only with an observer/tracer
  memory?: Promise<MemoryMutation[]>;      // only with `memory` extraction
}
```

**G2 — it returns synchronously and never throws.** The call body resolves no key, opens no socket, reads no clock. Do not `await` it and do not make your wrapper `async`. A `try`/`catch` around the *call* catches nothing; put it around the `for await`.

**Lazy pump, one broadcaster.** The request starts on first access of `textStream`, `fullStream`, `usage`, `finishReason`, `stopDetails` or `warnings`. Reading `result.consume` does **not** start it (it is a method, not a getter). All outputs are branches of a single pump fanned out by a broadcaster, with subscriptions registered before the pump starts — so `await result.usage` first and iterate later without losing a chunk. Each branch buffers independently: a branch you never drain holds its queue until the end, so do not open `fullStream` "just in case" when you only render text.

**Nobody reading = nothing finishes.** No consumer means no request, no `onFinish`, no `chat` persistence, no `session` checkpoint, no memory extraction. `consume()` drains it: memoized, takes its own subscription (safe alongside iteration), **never rejects** — failures go to `consume({ onError })`. Call it with `?.`: it is optional on the type, so a hand-written result may lack it. Every result core builds has it, the `fallbackModels` and `withFallback` paths included (since 1.9).

```ts
import { streamChat } from '@deuz-sdk/core';
import { validateChatRequest } from '@deuz-sdk/core/chat';
import { toDeuzStreamResponse } from '@deuz-sdk/core/ui';
import { createAnthropic } from '@deuz-sdk/core/anthropic';

// Next.js `after` / Workers `ctx.waitUntil` — anything that outlives the response.
declare function after(work: () => unknown): void;

export async function POST(req: Request): Promise<Response> {
  const parsed = validateChatRequest(await req.json());
  if (!parsed.ok) return Response.json({ issues: parsed.issues }, { status: 400 });

  const result = streamChat({
    model: createAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! })('claude-opus-4-8'),
    instructions: 'You are a helpful assistant.',
    messages: parsed.request.messages,
    signal: req.signal, // forwards the client disconnect
  });
  const response = toDeuzStreamResponse(result);
  after(() => result.consume?.()); // terminal effects run even if the client disconnects
  return response;
}
```

`StreamChatResult` has **no `response.messages`** — reconstruct the turns from the stream, or let the `chat` layer persist them. `generateText` does return them.

### Timeouts, abort, retry

`timeout` is `number | { totalMs?, ttftMs?, stepMs?, toolMs?, chunkMs? }`; a bare number means `{ totalMs }`. Only the layers you set are overridden; an explicit `0` **disables** a layer. Every timer is scheduled through `deps.clock`, never an ambient host timer.

| Layer | Scope | Default | Cleared by |
| --- | --- | --- | --- |
| `ttftMs` | one model call — time to the first content byte | `60_000` | the first `text-delta`, `reasoning-delta` **or** `tool-call-delta`, or (2.6.2) the start of hidden thinking or a hosted tool |
| `totalMs` | one model call — whole response | `300_000` | the call completing |
| `stepMs` | one agentic step: the model call **plus** the tools it triggered | unbounded | the step ending |
| `toolMs` | one tool `execute` (per call, not per step); `Tool.timeoutMs` overrides per tool | unbounded | the execution returning |
| `chunkMs` (2.2) | one model call — the longest silence between two stream parts **after** content started | unbounded | every stream part re-arms it, and (2.6.2) Claude's `ping` |

`chunkMs` catches a provider that stalls mid-answer (otherwise the call hangs until `totalMs`); before the first content `ttftMs` still governs, so a model that thinks first is not cut off. It fails with `TimeoutError` `layer: 'chunk'` — final on a stream, a fallback hop on a buffered call. A `stepMs` expiry cannot abort tools already running — that is `toolMs`. A tool timeout is self-healing: the execution is abandoned and the model gets an `is_error` `tool_result`, so nothing throws out of the call (it does count toward the runaway-tool guard).

**Abort is not a timeout.** A user abort via `signal` resolves `finishReason: 'aborted'` with partial `usage`, no `error` part, `onUsage` with `meta.reason === 'aborted'`. In a tool loop the interrupted turn's calls never run and it is not checkpointed (`generateText` too since 2.6.2; its `steps` and `response.messages` then hold completed steps only). A timeout is a **failure**: a `TimeoutError` `error` part and rejected promises. `abortSignal` is a deprecated alias for `signal`; if both are set, `signal` wins.

**Retry is pre-first-byte only.** `maxRetries` defaults to `2`, exponential backoff with full jitter (base 500ms, cap 30s), `Retry-After` honoured. Retryable = `NetworkError`, `RateLimitError`, `OverloadedError`, `APICallError` with status ≥ 500. Once a byte is out, a mid-stream failure is final — and so is cross-model fail-over. A stream that ends before the provider said how the turn ended (a proxy that closed the connection) fails with `NetworkError` since 2.6.2, and none of its tool calls run; before, it counted as finished.

**Warnings.** In 2.0 all four chat calls populate `warnings`; on the streaming pair it is a promise that settles with `usage` and **never rejects** (2.3: `streamObject`'s no longer hangs when the call fails), and each notice also arrives on `fullStream` as a `warning` part *ahead of* the model's output. Deduped by `(type, setting, message)`, capped at 50. Producers: `unknown-model` (unregistered slug → conservative fallback row), `unsupported-setting` (`temperature`/`topP`/`effort` a wire strips), `clamped-setting` (2.3: every value a request changes, such as OpenAI `max` → `xhigh`, a forced `toolChoice` sent as `auto`, `temperature`/`topP` dropped while thinking is on, a raised `maxOutputTokens`, an explicit object `mode: 'tool'` run as json), `unsupported-tool` (also MCP name collisions, `setting: 'mcp'`), `unpriced-model` (2.3, a model with no price under a USD budget), the 2.4 memory notices `embedding-mismatch` (recall left out vectors of another model or size) and `unaccounted-usage` (a memory LLM or embedder callback reporting no usage under `execution`), `other` (a dropped document). 2.4 also adds `context-source-failed`, `stream-store-error` and `memory-extraction-partial`, which other surfaces report (`references/observability-retention.md`). `CallWarning.type` is an **open** union — never switch exhaustively. Every notice is also exactly one `deps.logger.warn` line, and **the default logger is a no-op**. One gap: the buffered loop's `activeTools` notices are logged but never recorded, so a typo'd name reaches the log and not `GenerateTextResult.warnings` (`tool-loop.ts` calls `filterWireTools` and `applyPrepareStep` without the sink); the streaming loop records them.

## `generateText`

Same orchestration, buffered. Errors **reject** — a promise already has a failure channel.

`prompt` vs `messages` vs `instructions`:

- `prompt: string` is shorthand for exactly one user turn. **Mutually exclusive** with `messages`; passing both (or neither) is an `InvalidRequestError` before any request — a rejection on `generateText`/`generateObject`, an `error` part on `streamChat`/`streamObject`. One exception: `messages: []` alongside `prompt` is *not* "both", so wrappers that always spread a full bag keep working.
- `instructions: string` is the system prompt. It is placed **first** and kept structurally apart from history, so an injected `role: 'system'` turn in attacker-supplied `messages` cannot reorder or overwrite it (a `system` message already in `messages` is preserved *after* it). The fold is idempotent — persisting the folded history and passing the same `instructions` again does not stack it. There is no `system` option name.

```ts
import { generateText } from '@deuz-sdk/core';
import { createAnthropic } from '@deuz-sdk/core/anthropic';

const anthropic = createAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });

const { text, usage, finishReason, response } = await generateText({
  model: anthropic('claude-opus-4-8'),
  instructions: 'You are terse.',
  prompt: 'Name three primary colors.',
});
// response.messages holds ONLY the new turns — append, never mutate the input array.
console.log(text, finishReason, usage.totalTokens, response.messages.length);
```

`GenerateTextResult`: `text`, `usage`, `finishReason`, `response.messages` always; `stopDetails` (2.3) when the provider explained its stop, e.g. a refusal's `category` and `explanation`, or (2.6.1) named a cut-off that is not the output limit, e.g. `{ type: 'schema_enforcement_failed' }` (each `steps` entry carries its own); `steps` / `toolCalls` / `toolResults` only with tools (`steps === undefined` is how you tell a single-turn result apart); `pendingApprovals` on a client-mode approval break; `providerMetadata.deuz` for `stoppedBy` / `verified` / `guardrails` / `handoffs`; `runId` with `session`; `memory`, `observation`, `warnings` as above. `usage.totalTokens` is the provider's own total where one exists, not `inputTokens + outputTokens`. Since 2.3 `outputTokens` includes reasoning on every wire and `reasoningTokens` is its share.

**Refused and cut-off turns (2.3).** A turn that ends with `content_filter` (Anthropic `stop_reason: 'refusal'`, an OpenAI refusal, a Gemini safety or recitation filter, a Responses turn its content filter cut off) or `length` (`max_tokens`; since 2.6.1 also Claude's `model_context_window_exceeded`, `schema_enforcement_failed` and a `stop_sequence` in a turn with a tool call) never dispatches its tool calls, in `generateText`, `streamChat` and native runs, because their arguments can be truncated JSON; a tool call whose arguments are not a JSON object self-heals into an `is_error` result. An empty assistant turn is never stored or sent back. On `stopDetails.type === 'schema_enforcement_failed'` (Claude after 5.5: the reply broke its schema) leave `response.messages` out of the history and send the same request again; `generateObject` re-sends once by itself. Read why from `stopDetails`; the raw provider object also stays on the `finish` part as `providerMetadata.anthropic.stop_details`, and an OpenAI refusal's text as `providerMetadata.openai.refusal`, whose `stopDetails` is `{ type: 'refusal', explanation }` (no `category`). A refused OpenAI turn ends with `content_filter` unless the provider reported `length` or `content_filter` itself, and the refusal never becomes answer text: `text` stays empty. Not live-verified.

## `generateObject` and `streamObject`

Both take `GenerateObjectOptions<T>` = `CommonCallOptions` plus `schema`, `schemaName`, `schemaDescription`, `mode`. `schema` accepts a zod / Standard Schema instance (`T` inferred) or a raw `JSONSchema` (supply `T` yourself). Standard Schema needs the optional peer `@standard-community/standard-json` to reach JSON Schema; raw JSON Schema needs no peer and is not re-validated after parsing.

`schemaName` is the tool name in tool mode / the schema name in json mode; `schemaDescription` is a human description passed to the provider. Both are worth setting — they are prompt surface the model actually reads.

| `mode` | Strategy |
| --- | --- |
| `'auto'` (default) | `json` when the resolved capability row says `structuredOutput: true`, else `tool` |
| `'json'` | native json mode (`json_schema` / `output_config` / `responseSchema`) |
| `'tool'` | a forced tool call whose arguments are the object |

**G3:** Anthropic rejects a forced `tool_choice` while extended thinking is on, so a would-be `tool` strategy is auto-overridden to `json` there — when `effort` is set to anything but `'none'`, and unconditionally on adaptive-thinking flagships (`effortWire: 'output_config'`). Since 2.3 the same holds for every model that refuses a forced tool choice (Claude Fable 5.1 and 5.2, Opus and Sonnet 5.5 and 5.6, DeepSeek V4): an explicit `mode: 'tool'` runs as json and reports a `clamped-setting` warning. Do not set `mode` for this yourself.

**Several text blocks (2.6.1).** A Claude reply can hold more than one, e.g. around a web search; the object is read from the last one, as Anthropic documents.

**Repair retry.** `generateObject` makes at most **two** attempts — the initial call plus one repair — when the payload fails `JSON.parse` or Standard Schema validation; both failing throws `NoObjectGeneratedError` (`.text` is the raw model output, `.cause` the last parse error, and since 2.3 `.finishReason` and `.stopDetails` of the last attempt, so a refused or cut-off request says why). A hard transport error is thrown immediately, unwrapped. **`streamObject` has NO repair retry** — partials were already emitted and cannot be un-streamed. On a bad final payload its `object` rejects with `NoObjectGeneratedError` and `partialObjectStream` rejects, while `usage`, `finishReason` and `stopDetails` (2.3, settled before the final validation) still **resolve** (the tokens were spent). `GenerateObjectResult` carries `stopDetails` too.

**They refuse loop options.** These are single-turn by construction, so passing any of `tools`, `toolChoice`, `maxSteps > 1`, `stopWhen`, `budget`, `maxToolConcurrency`, `onStepFinish`, `prepareStep`, `activeTools`, `verifyStep`, `maxVerifyAttempts`, `doneWhen`, `falseFinishGuard`, `compaction`, `approveToolCall`, `approvalResponses`, `session`, `chat`, `memory`, `fallbackModels`, `approvalSigner`, `approvalMaxAgeMs`, `mcp` or `guardrails` is an `InvalidRequestError` **before any network request**. Empty collections, `tools: {}` and `maxSteps: 1` pass. Honoured normally: `signal`, `maxRetries`, `timeout`, `capabilities`, `headers`, `deps`, `onUsage`, `onFinish`, sampling params, `effort`, `responseFormat`, `providerOptions`, `promptCaching`, `runtimeContext`, `agentPath`. To combine tools with structure, use the optional native `runAgent({ tools, output })` described in `references/native-execution.md`, or retain the two-call `generateText` then `generateObject` composition.

```ts
import { generateObject, streamObject, NoObjectGeneratedError } from '@deuz-sdk/core';
import { createOpenAI } from '@deuz-sdk/core/openai';
import { z } from 'zod';

const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY! });
const Invoice = z.object({ vendor: z.string(), total: z.number(), dueDate: z.string() });

const { object } = await generateObject({
  model: openai('gpt-5.2'),
  schema: Invoice,
  schemaName: 'invoice',
  schemaDescription: 'One invoice header extracted from raw text.',
  prompt: 'ACME Corp, $1,240.00, due 2026-09-01',
});
console.log(object.vendor, object.total);

// Each element is a DeepPartial<T>: every field optional at every depth, strings
// arrive truncated, and a value is emitted only when the parsed object changes.
const stream = streamObject({ model: openai('gpt-5.2'), schema: Invoice, prompt: '…' });
try {
  for await (const partial of stream.partialObjectStream) console.log(partial.vendor);
  console.log(await stream.object);
} catch (err) {
  if (err instanceof NoObjectGeneratedError) console.error('raw payload:', err.text);
}
```

Under the `tool` strategy `partialObjectStream` cannot stream argument fragments usefully, so it **buffers** and emits exactly one element — the final validated object. Serve it to a browser with `toDeuzObjectStreamResponse` (`@deuz-sdk/core/ui`) and read it with `useObject`.

## `embed` / `embedMany`

`EmbeddingModel` is a **deliberately distinct kind** from `LanguageModel` (`{ provider, modelId, surface }` where `surface` is `'openai-embeddings' | 'gemini-embeddings' | 'voyage-embeddings'`). The type system rejects an embedding model in `streamChat`/`generateText` and a chat model in `embed` — do not cast around it; the wire shapes are unrelated.

`embedMany` preserves order (`embeddings[i]` ↔ `values[i]`), splits into `maxBatchSize` sub-batches (default: the registry's per-model batch limit) and runs them with `maxConcurrency` (default 5), summing usage. `embed` is implemented on top of it. Other options: `taskType` (`'search_document'` at index time, `'search_query'` at query time — OpenAI ignores it), `dimensions` (Matryoshka truncation; pair with `normalize: true`), `title` (Gemini `RETRIEVAL_DOCUMENT` only), `signal`, `maxRetries`, `headers`, `deps`, `onUsage` (fires once per call), and since 2.4 `accounting: { execution, requestId, kind?, tokens?, usd? }` (`CallAccounting`): the call is reserved on that execution context before its first request (under its policy and budgets; `kind` defaults to `'embedding'`, `tokens` to the shared estimator's count of the values, `usd` to their price when the model is priced) and settled with the provider's usage; a request id is charged once; no reported tokens, or a failure that may have been billed, keeps the estimate held as unknown; a 400, 401, 403, 404, 413, 422, 429, 503 or 529 releases it (413, 503 and 529 since 2.6.2). Without `accounting` the requests are byte-identical to 2.3. Empty `values` makes no request and still fires `onUsage`. For embeddings `outputTokens` is always `0`.

```ts
import { embed, embedMany } from '@deuz-sdk/core';
import { createOpenAIEmbedding } from '@deuz-sdk/core/openai';

const embeddings = createOpenAIEmbedding({ apiKey: process.env.OPENAI_API_KEY! });
const model = embeddings('text-embedding-3-small');

// Index time and query time use MATCHING but different task hints.
const docs = await embedMany({ model, values: ['first chunk', 'second'], taskType: 'search_document' });
const query = await embed({ model, value: 'what is deuz?', taskType: 'search_query' });
console.log(docs.embeddings.length, query.embedding.length, query.usage.inputTokens);
```

## The canonical `StreamPart` union

`fullStream` is an **open** discriminated union: new members are added additively, so a switch **must** keep a `default` case or a future release breaks it. Everything a provider sends is normalized into this before anything else touches it — never pipe a provider's raw SSE to a caller.

| `type` | Fields | What it means to a consumer |
| --- | --- | --- |
| `text-delta` | `text`, `providerMetadata?` | Assistant text fragment — the only thing `textStream` yields. `providerMetadata` (2.3) is round-trip data such as a Gemini text signature, never display content. |
| `reasoning-delta` | `text`, `signature?`, `encrypted?`, `id?`, `redacted?`, `source?` | Thinking fragment. When `encrypted` or `redacted`, `text` is an opaque payload — do not render it. Deltas with one `id` build one block (2.3); `source` is the provider family. |
| `tool-call-delta` | `id`, `name?`, `argsTextDelta`, `providerMetadata?` | Raw args JSON fragment. Accumulate as a **string**, parse once at block end. |
| `source` | `id`, `url?`, `title?` | Grounding source from a provider-executed search. |
| `finish` | `usage`, `finishReason`, `providerMetadata?` | Terminal. In a loop `usage` is summed across steps; `providerMetadata.deuz.stoppedBy` names a budget/stop-condition end; the provider's stop detail (`anthropic.stop_details`, or an OpenAI refusal's text as `openai.refusal`, 2.3) rides here too, and so does Gemini's own finish reason (`google.finishReason`, 2.3). |
| `error` | `error` | Failure. The stream ends after it; `usage`/`finishReason` reject. |
| `step-start` | `stepIndex` | Loop step began — normally the first part of any loop run. |
| `step-finish` | `stepIndex`, `finishReason`, `usage`, `providerMetadata?` | That step's usage alone, and (2.3) its provider finish detail. |
| `tool-call` | `toolCallId`, `toolName`, `input`, `providerMetadata?` | Final parsed call, after the deltas complete. `providerMetadata` (2.3) is the call's round-trip data, echoed back with it. |
| `tool-result` | `toolCallId`, `toolName`, `output`, `isError?`, `outcome?` | Execution result. A thrown tool arrives here with `isError`, not as a stream failure. `outcome` (2.3, `ToolCallOutcome`) says why an error result is one; a success carries none. |
| `tool-state` | `toolCallId`, `toolName?`, `state`, `denied?`, `deniedReason?`, `outcome?` | Lifecycle: `input-streaming`→`input-complete`→`awaiting-approval`→`executing`→`complete`\|`error`. A refusal is `state: 'error'` **and** `denied: true`, not a 7th state. `outcome` (2.3): `'tool-error'`, `'permission-denied'`, `'approval-denied'`, `'unknown-effect'` on `error`; `'approval-pending'` on `awaiting-approval`. |
| `tool-approval-request` | `approvalId`, `toolCallId`, `toolName`, `input`, `agentPath?`, `token?` | A gated call; the loop breaks after emitting these. Resume with `approvalResponses`. |
| `compaction` | `layer`, `tokensBefore`, `tokensAfter`, `trigger?` | Automatic compaction ran before a step. Token counts are estimates; `trigger` is `'threshold' \| 'manual' \| 'overflow'`. |
| `sub-agent` | `agentPath`, `part` | A sub-agent's own canonical part, forwarded live. **Single-wrapped** — depth 2 is `agentPath.length === 2`, never a nested `sub-agent`. |
| `handoff` | `from?`, `to`, `toolCallId`, `reason?`, `stepIndex` | The run transferred to another agent; prompt, tools and model become the target's. |
| `guardrail` | `hook`, `action`, `name?`, `reason?`, `toolCallId?`, `stepIndex?` | One part per **non-pass** verdict (`block`/`rewrite`). Passes emit nothing. |
| `data` | `name`, `payload` | App-defined typed data you wrote into the stream. |
| `citation` | `id`, `sourceId?`, `url?`, `title?`, `snippet?`, `chunkIndex?`, `score?` | RAG provenance for a retrieved chunk. |
| `cost` | `costUsd`, `deltaUsd?`, `cacheSavingsUsd?`, `stepIndex?` | Live cumulative USD. Requires `deps.priceProvider`; absent without one. |
| `budget-exceeded` | `kind`, `limit`, `value` | The `budget` ceiling tripped. Always precedes the terminal `finish`. |
| `verify` | `stepIndex`, `attempt`, `ok`, `willRetry`, `feedback?` | A `verifyStep` verdict. |
| `false-finish` | `stepIndex`, `attempt`, `willRetry` | `doneWhen` rejected a natural completion. Streaming loop only. |
| `plan-update` | `goal?`, `tasks` | Live plan snapshot for a to-do panel. |
| `activity` | `message`, `level?`, `data?`, `agentPath?` | "Computer" feed line from an autonomous run. |
| `warning` | `warning` | Non-fatal notice. Never ends the stream, never replaces a delta. |

`step-*`, `tool-call`, `tool-result`, `tool-state` and `tool-approval-request` appear only on loop-routed runs.

```ts
import { streamChat, DeuzError } from '@deuz-sdk/core';
import { createAnthropic } from '@deuz-sdk/core/anthropic';

const anthropic = createAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });
const result = streamChat({ model: anthropic('claude-opus-4-8'), prompt: 'Think, then answer: 2+2?' });

for await (const part of result.fullStream) {
  switch (part.type) {
    case 'text-delta':
      process.stdout.write(part.text);
      break;
    case 'reasoning-delta':
      // encrypted / redacted = an opaque provider payload, not display text
      if (!part.encrypted && !part.redacted) process.stdout.write(part.text);
      break;
    case 'error':
      if (part.error instanceof DeuzError) console.error(part.error.code, part.error.message);
      break;
    case 'finish':
      console.log(part.finishReason, part.usage.totalTokens);
      break;
    default:
      break; // REQUIRED — the union is open
  }
}
```

## Messages, parts, and binary media

`Message` is `{ role, content, providerMetadata? }` where `role` is `'system' | 'user' | 'assistant' | 'tool'` and `content` is a `string` (coerced to one `TextPart`) or a `Part[]`. A `tool`-role message is folded into a user turn on wires without a tool role.

**System messages (2.3).** The wire's system slot is the leading run of `system` messages. A system message after the first non-system message is a mid-conversation system message: Claude 5.x receives it in place as a `role: 'system'` message, OpenAI Responses as a `system` input item in place (a behaviour change for every Responses model: it used to move into `instructions`), Chat Completions in place as before, and Gemini and the older Claude models keep the 2.2 fold into the top-level instruction. A system message without text is sent by no wire.

`Part` is a five-member locked union — keep a `default` branch when you switch on it:

| `type` | Fields | Direction |
| --- | --- | --- |
| `text` | `text`, `providerMetadata?` | in / out (2.3: a Gemini text signature rides `providerMetadata`) |
| `image` | `image: string \| Uint8Array`, `mediaType?` | in — **also the carrier for every non-image file** |
| `reasoning` | `text`, `signature?`, `encrypted?`, `redacted?`, `source?` | out, replayed back in |
| `tool_use` | `id`, `name`, `input`, `providerMetadata?` | out, replayed back in |
| `tool_result` | `toolUseId`, `result`, `isError?` | in |

**Reasoning blocks round-trip intact (2.3).** Every block a provider sends is its own `reasoning` part, kept where it arrived (a thinking block between two tool calls stays there) and replayed unchanged, in both loops, native runs, checkpoints and `useChat`. A signed Claude thinking block with empty text (Claude 5.x's default `display: 'omitted'`) is kept, and two consecutive blocks stay two parts, each with its own signature. `source` (`'anthropic'`, `'openai'`, `'google'`, or the Chat Completions host's id) keeps reasoning with the family that produced it: each wire replays only its own family's reasoning, so a fail-over to another provider never receives it, while Claude models forward each other's blocks unchanged. A part written before 2.3 has no `source` and replays as before, except `encrypted` parts (OpenAI only) and `redacted` parts (Anthropic only).

There is **no `file` part kind**. A PDF, audio or video is an `image` part with a non-`image/*` `mediaType`, which each adapter maps to that wire's document block (Anthropic `document`, OpenAI Responses `input_file`, Chat Completions `file`, Gemini `inlineData`/`fileData`). Use the constructors rather than remembering that: `filePart({ data, mediaType })` (mediaType **required**) and `imagePart({ data, mediaType? })`. `data` may be raw bytes, base64, a `data:` URL or an `https:` URL.

```ts
import { generateText, filePart, imagePart } from '@deuz-sdk/core';
import { createAnthropic } from '@deuz-sdk/core/anthropic';

const anthropic = createAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });
declare const pdfBytes: Uint8Array;

const { text } = await generateText({
  model: anthropic('claude-opus-4-8'),
  messages: [
    {
      role: 'user',
      // Media FIRST, the question after it — the order every provider's docs recommend.
      content: [
        filePart({ data: pdfBytes, mediaType: 'application/pdf' }),
        imagePart({ data: 'https://example.com/chart.png' }),
        { type: 'text', text: 'Summarise the report and describe the chart.' },
      ],
    },
  ],
});
console.log(text);
```

Documents are gated on the resolved capability row (`nativePdf || vision`). A model that fails the gate has the part **dropped** with a `deps.logger.warn` (and a `warning`) — a message can carry fewer blocks than parts. An unknown slug takes the conservative fallback row, which is not vision-capable, so fix it with a per-call `capabilities` override. Chat Completions additionally drops an `https:`-URL document: pass bytes or base64 there. `reasoning` parts must round-trip in a multi-step loop (Anthropic `signature`, Gemini `thoughtSignature` on `tool_use.providerMetadata` and, since 2.3, on text parts, OpenAI encrypted reasoning, DeepSeek/Kimi `reasoning_content`) — the loop preserves them for you; never strip `providerMetadata`.

## The `DeuzError` taxonomy

Every error extends the abstract `DeuzError` and carries a stable string `code`. HTTP-shaped ones also extend `APICallError` and carry `statusCode`, `isRetryable`, `retryAfterMs`, `provider`, `requestId`, `upstreamType`.

| Class | `code` | Thrown when | SDK retries it |
| --- | --- | --- | --- |
| `APICallError` | `api_call_error` | any non-2xx (base class; used directly for generic 5xx) | when status ≥ 500 |
| `NetworkError` | `network_error` | DNS/TLS/transport died before an HTTP response (`statusCode: 0`), or (2.6.2) the stream ended before the answer was complete | ✅ before the first byte |
| `RateLimitError` | `rate_limit` | 429 — read `retryAfterMs` and back off at your layer too | ✅ |
| `OverloadedError` | `overloaded` | 529 — provider capacity; the classic `fallbackModels` case | ✅ |
| `AuthenticationError` | `authentication` | 401/403, **and when no key resolved at all** | ❌ |
| `InvalidRequestError` | `invalid_request` | 400/422/413, plus SDK-side guards (`prompt`+`messages`, loop options on an object call) | ❌ |
| `ModelNotFoundError` | `model_not_found` | 404 — wrong slug/region/deployment | ❌ |
| `ContextOverflowError` | `context_overflow` | history too long; inside the loop it self-heals once per step by force-compacting | ❌ |
| `TimeoutError` | `timeout` | a `timeout` layer expired; `layer` is `'connect'\|'ttft'\|'total'\|'step'\|'tool'\|'chunk'` | ❌ never |
| `AbortError` | `aborted` | caller cancellation; in a stream you normally see `finishReason: 'aborted'` instead | ❌ never |
| `NoObjectGeneratedError` | `no_object_generated` | `generateObject` after its repair, or `streamObject` on final validation; `.text` is the raw output, `.finishReason` / `.stopDetails` (2.3) say why | ❌ |
| `UnpricedModelError` | `unpriced_model` | 2.3: `budget.unknownPrice: 'reject'` and a model with no price, before the call; fatal to the run, also from a compaction summary or a sub-agent | ❌ |
| `UnsupportedCapabilityError` | `unsupported_capability` | a model lacks the requested capability — **before** any network call | ❌ |
| `BreakerOpenError` | `breaker_open` | the per-`provider:modelId` circuit breaker is open (5 consecutive health failures, 30s cooldown); `cooldownUntil` is a `deps.clock.now()` stamp | ❌ — fail over instead |
| `McpAuthorizationRequiredError` | `mcp_authorization_required` | an MCP server needs OAuth; step one of a flow, not a dead end | ❌ |
| `ToolExecutionError` | `tool_execution` | a tool `execute` threw — **constructed but not thrown** by the loop; it becomes an `is_error` `tool_result` | ❌ |

2.3 adds `DeuzError` subclasses on subpaths: `BatchError` (`@deuz-sdk/core/batch`), `RealtimeError` (`@deuz-sdk/core/realtime`) and `A2AError` (`@deuz-sdk/core/a2a`), each with a `kind` to branch on, and `CheckpointVersionError` (`@deuz-sdk/core/durable`, code `checkpoint_version_unsupported`: a checkpoint written by a newer SDK). `GoalError` (`@deuz-sdk/core/goal`) is a plain `Error` with a `code`; 2.4 adds `delivery_conflict` (thrown by `supervisor.dispatch`, a 409 from the webhook handler), and `lease_lost`, `stale` and `policy_limit` are reserved, never thrown in 2.4 (a lost lease and a spent limit are the supervisor's `lease-lost` / `policy-limit` events; a stale `expectedRevision` is `revision_conflict`).

Prefer `isDeuzError(value)` (a `Symbol.for` brand check) over `instanceof DeuzError` at package boundaries — `instanceof` breaks across duplicate copies and realms. Use `instanceof` for the *specific* subclasses when you need their fields. `err.toJSON()` is the secret-free projection (`name`, `code`, `message`, plus an allowlist of scalar details); `cause` and raw headers are never carried, so logging a `DeuzError` verbatim is safe.

```ts
import { generateText, isDeuzError, RateLimitError, BreakerOpenError, APICallError } from '@deuz-sdk/core';
import { createAnthropic } from '@deuz-sdk/core/anthropic';

const anthropic = createAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });

try {
  await generateText({ model: anthropic('claude-opus-4-8'), prompt: 'hello' });
} catch (err) {
  if (err instanceof RateLimitError) console.log('retry after ms:', err.retryAfterMs);
  else if (err instanceof BreakerOpenError) console.log('failing fast until', err.cooldownUntil);
  else if (err instanceof APICallError) console.error(err.provider, err.statusCode, err.requestId);
  else if (isDeuzError(err)) console.error(err.toJSON()); // secret-free, safe to log
  else throw err;
}
```

## `createClient` and the `Dependencies` seam

Core is pure: it reads **no** environment variable and touches no global you cannot override. Everything stateful or non-deterministic is injected through one optional-per-field `Dependencies` bag, available per call as `deps` and merged from the client.

| Field | Type | Default | Why you would set it |
| --- | --- | --- | --- |
| `fetch` | `typeof fetch` | bound `globalThis.fetch` | proxy, gateway, request logging, test transport |
| `clock` | `Clock` (`now()`, `setTimeout(fn, ms) => cancel`) | host time + timers | deterministic timeouts and backoff in tests |
| `logger` | `Logger` (`debug/info/warn/error`) | **no-op** | the complete channel for warnings and dropped documents — wire one or you see nothing |
| `tracer` | `Tracer` (+ `tracerMode`) | no-op | OTel-shaped spans; bridge with `@deuz-sdk/core/otel` |
| `breakerStore` | `BreakerStore` | in-memory `Map`, resolved **once per client** | share breaker state across processes |
| `keyProvider` | `KeyProvider` (`getKey(provider)`) | unset | highest-priority key source; async/rotating/per-tenant |
| `priceProvider` | `PriceProvider` | unset | USD cost: enables `cost` parts and `costExceeds`/`budget.usd` |
| `generateId` | `() => string` | `crypto.randomUUID()` | stable ids **and** deterministic retry jitter |
| `observer` | `Observer` | unset (absence is the fast path) | local-first observation events |
| `onUsage` / `onFinish` | callbacks | unset | metering; a call-level option **overrides** the deps one — they never both fire |
| `mcpPool` | `McpConnectionPool` | unset | reuse MCP connections across calls |

`resolveDependencies(bag)` applies the defaults and returns a `ResolvedDependencies` with `fetch`/`clock`/`logger`/`tracer`/`breakerStore`/`generateId` non-optional.

**G1 key precedence**, first non-empty wins, else `AuthenticationError`: `deps.keyProvider.getKey(provider)` → factory `apiKey` → `createClient({ apiKeys })`. Base URL: factory `baseURL` → `createClient({ baseUrls })` → the wire default. Factory `fetch` beats `deps.fetch`; call-level `headers` beat factory headers. Client keys are the lowest link *on purpose* — do not "fix" it by wrapping them in a `keyProvider`.

`createClient(config?)` returns a frozen-config `DeuzClient` with `streamChat`, `generateText`, `generateObject`, `streamObject`, `embed`, `embedMany`, and `bind(options)` — which threads the client's keys/baseUrls/deps onto the options of a free function the client has no method for (`generateSpeech`, `transcribe`, `generateImage`, …). It performs no I/O on construction and is edge-safe. Per-call `deps` are shallow-merged over the client's.

```ts
import { createClient } from '@deuz-sdk/core';
import { createPriceProvider } from '@deuz-sdk/core/pricing';
import { createAnthropic } from '@deuz-sdk/core/anthropic';
import type { KeyProvider, Logger } from '@deuz-sdk/core';

// The default logger is a NO-OP; without one you never see a warning or a dropped document.
const logger: Logger = { debug() {}, info() {}, warn: console.warn, error: console.error };
const keyProvider: KeyProvider = {
  getKey: async (p) => (p === 'anthropic' ? process.env.ANTHROPIC_API_KEY : undefined),
};
export const deuz = createClient({
  apiKeys: { openai: process.env.OPENAI_API_KEY }, // lowest-priority source
  deps: {
    keyProvider, // highest — wins for 'anthropic'
    logger,
    priceProvider: createPriceProvider(), // enables `cost` parts and budget.usd
    onUsage: (usage, meta) => console.log(meta.model, usage.totalTokens, meta.reason),
  },
});

export const anthropic = createAnthropic(); // no apiKey — the client supplies the chain
const result = deuz.streamChat({ model: anthropic('claude-opus-4-8'), prompt: 'Hi' });
void result.consume?.();
```

## Deep dive

- [/docs/core/stream-chat](/docs/core/stream-chat) — the streaming entry point, `consume()`, the broadcaster, the full `StreamPart` table.
- [/docs/core/generate-text](/docs/core/generate-text) — the buffered call, `StepResult` anatomy, stop conditions.
- [/docs/core/generate-object](/docs/core/generate-object) — schema input, strategy selection, the repair retry, Gemini schema conversion.
- [/docs/core/stream-object](/docs/core/stream-object) — partial objects, the missing repair retry, the tool-strategy buffering.
- [/docs/core/prompts-and-timeouts](/docs/core/prompts-and-timeouts) — `prompt`, `instructions`, the four timeout layers, `capabilities`.
- [/docs/core/messages](/docs/core/messages) — roles, the `Part` union, vision inputs, reasoning round-trips.
- [/docs/core/files](/docs/core/files) — `filePart()` / `imagePart()` and how each wire carries a document.
- [/docs/core/errors](/docs/core/errors) — the full taxonomy, retry interplay, the circuit breaker, secret redaction.
- [/docs/core/embeddings](/docs/core/embeddings) — providers, `taskType`, batching and concurrency.
- [/docs/core/dependencies](/docs/core/dependencies) — every `Dependencies` member, `createClient`, G1 precedence.
- [/docs/core/compaction](/docs/core/compaction) — surviving long conversations inside the loop.
