<!-- verified: 2026-12-26 against @deuz-sdk/core@2.6.1 · api-contract sha256:cd3d4f48e5a3
     sources: packages/core/src/{providers-compat,providers,openai,anthropic,google,xai,azure,bedrock,vertex,voyage,yunwu,model-profile}.ts,
     packages/core/src/adapters/{anthropic,openai-responses,openai-compatible,google-native}.ts,
     packages/core/src/internal/{stable-prefix,stop-details}.ts, packages/core/src/core/request-rules.ts,
     packages/core/src/node/vertex-auth.ts, packages/core/src/types/{config,model,deps}.ts,
     packages/core/src/core/registry.ts, packages/core/src/internal/resolve-call.ts,
     docs/content/docs/providers/*.mdx, docs/content/docs/advanced/model-registry.mdx,
     docs/content/docs/modules/model-profiles.mdx, docs/content/docs/agents/preserved-thinking.mdx -->

# Providers and models

**Load when:** picking or wiring a provider, choosing between two wires of the same vendor (OpenAI Chat vs Responses, Gemini compat vs native), reaching a self-hosted or internal OpenAI-shaped host, authenticating Vertex/Azure/Bedrock, debugging `AuthenticationError`, a silently truncated answer or a Claude 5.x 400, asking what the SDK knows about a model (`resolveModelProfile`, 2.3), or building a string-keyed model router.

## The factory pattern

Every provider module exports a `createX(settings?)` **factory** plus a bare lowercase **singleton**. The factory returns a `Provider` — literally `(modelId: string) => LanguageModel`. Calling it builds a descriptor `{ provider, modelId, surface }`; the settings you passed (`apiKey`, `baseURL`, `fetch`, `headers`, …) are stashed on a non-enumerable Symbol, so they never appear in `Object.keys`, `JSON.stringify`, or a test's `toEqual`.

```ts
import { generateText } from '@deuz-sdk/core';
import { createAnthropic, anthropic } from '@deuz-sdk/core/anthropic';

// Factory: the key is baked into the closure.
const claude = createAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });
const model = claude('claude-opus-4-8');
// → { provider: 'anthropic', modelId: 'claude-opus-4-8', surface: 'anthropic' }

// Singleton: NO key baked in — usable only when a key arrives some other way.
const bare = anthropic('claude-opus-4-8');

const { text } = await generateText({ model, prompt: 'ping' });
console.log(text, bare.surface);
```

Nothing is dialed at factory time — a `Provider` is a pure descriptor builder. Minting one per request costs nothing, and minting several with different `capabilities` or `baseURL` is the normal way to serve several models.

`EmbeddingProvider` is a deliberately separate kind: `createOpenAIEmbedding`, `createGoogleEmbedding`, `createVoyage` and `yunwu.embedding` return `EmbeddingModel` descriptors that only `embed` / `embedMany` accept. The type system refuses to let one reach `streamChat`; do not cast around it.

## Wire surfaces

`surface` is the only routing input — one exhaustive switch picks the adapter, with no per-provider branching anywhere else.

| `surface` | Wire | Factories that mint it |
| --- | --- | --- |
| `anthropic` | `/v1/messages` | `createAnthropic`, `createVertexAnthropic` |
| `chat_completions` | OpenAI Chat Completions | `createOpenAI`, `createXai`, `createGoogle`, `createAzure`, `createBedrock`, `createVertexGoogle`, every `/providers` compat factory, `createYunwuChat` |
| `responses` | OpenAI Responses | `createOpenAIResponses`, `createOpenAICompatible({ surface: 'responses' })` |
| `native` | Gemini `generateContent` | `createGoogleNative`, `createVertexGoogleNative` |

## Anthropic — `@deuz-sdk/core/anthropic`

`createAnthropic(settings?: AnthropicSettings)` → `Provider` (surface `anthropic`); singleton `anthropic`. Settings: `apiKey` (sent as `x-api-key`), `baseURL` (adapter appends `/v1/messages`), `fetch`, `headers`.

Use it for Claude with vision, extended thinking, prompt caching and tools. Reasoning is the canonical `effort` option; the adapter picks the wire from the registry row's `effortWire` — `output_config.effort` on Opus 4.7+/Sonnet 5/Fable 5 (manual `thinking.budget_tokens` 400s there), `thinking.budget_tokens` on Opus 4.6 and older. Those flagship rows also set `samplingRestrictions`, so `temperature`/`topP` are dropped rather than sent. `promptCaching: 'auto'` (or `'auto-1h'`) is the one-flag cache write; other providers cache implicitly and ignore it. Forced `toolChoice` is illegal alongside thinking — the adapter downgrades it to `'auto'`. Every value a request changes this way is reported as a `clamped-setting` or `unsupported-setting` warning (2.3).

Usage that reports `usage.iterations` (server-side fallback, compaction, server tool loops) is summed over the iterations, while `serverToolUses` and the `reasoningTokens` share come from the top-level usage (2.3), so a `priceProvider` that bills server tool calls per call sees them.

### Claude 5.x request rules (2.3)

`claude-fable-5-2`, `claude-fable-5-1`, `claude-opus-5-6`, `claude-opus-5-5`, `claude-sonnet-5-6`, `claude-sonnet-5-5`, `claude-haiku-5-5` and `claude-opus-5` are registry rows (`-5-6` and `claude-fable-5-2` since 2.6.1), and an unknown `claude-{fable,opus,sonnet,haiku}-N` with N ≥ 5 takes the strictest of their rules instead of the generic fallback. Effort rides `output_config.effort`, `temperature` and `top_p` are never sent, structured output uses `output_config.format`, prompt caching and vision are on, with a 1M-token context and 128K output. A forced `toolChoice` is sent as `auto` (with a `clamped-setting` warning) on the Fable, Opus and Sonnet models from 5.1 up, and `generateObject` / `streamObject` never take the forced-tool strategy there. `effort: 'none'` maps per model: `thinking.type` `between_tools` on Sonnet 5.5, `disabled` on Haiku 5.5 and Opus 5, and `low` with a warning on Fable 5.1 and 5.2, Opus 5.5 and 5.6 and Sonnet 5.6, which cannot turn thinking off. Opus 5.6 and Sonnet 5.6 default to effort `medium`, Fable 5.2 to `high`. Opus 5.6 and Fable 5.2 need an organization with 30-day data retention. A `capabilities` override cannot put `budget_tokens` or sampling parameters on the wire for this family. Verified against Anthropic's API reference (cached 2026-10-06) and migration guides (read 2026-12-26), not live-verified.

### Preserved thinking: a stable prefix (2.3)

Fable 5.1 and 5.2, Opus 5.5 and 5.6, Sonnet 5.5 and 5.6, and Haiku 5.5 bind every thinking block to the conversation before it: the top-level `system`, the `tools` array and every earlier message have to reach the API byte-identical on every later request, or the replayed block is invalid (a 400 on accounts opened from 2026-08-31, and on every account for Fable 5.2, Opus 5.6 and Sonnet 5.6). For these models, and an unknown `claude-*-5…` id on the family fallback, the loops append instead of rewriting:

- **System messages.** The top-level slot is the leading run of `system` messages; a system message after the first non-system one is sent in place as a `role: 'system'` message (other wires: see `references/core-calls.md`). `instructions` folds once over the whole leading run, `promptInjectionGuard()` adds its notice once per history, and `promptInjectionGuardrail()` once per run (a durable or native resumed leg finds it in the checkpoint and passes); these three hold for every model.
- **Memory recall** is one appended `role: 'system'` message (`providerMetadata.deuz.memoryRecall`), recalled once per user turn right after the question, and kept in the history, `response.messages` and the chat record so the next turn sends it back where the model saw it. The model a run starts with decides the placement on every leg. Details: `references/memory-compaction.md`.
- **Tools.** The `tools` array stays the same for a run leg: the root agent's tools (MCP tools merged in) filtered by the static `activeTools`. A step that offers another set (`prepareStep.activeTools`, a handoff target's tools, an MCP `tools/list_changed`) appends one system message carrying the change (`providerMetadata.deuz.toolChanges`), sent as `tool_removal` / `tool_addition` blocks under the beta `mid-conversation-tool-changes-2026-07-01`, plus `inline-tools-2026-09-15` when a definition rides inline. A step's tool calls resolve against the set it offered: a call to a withdrawn tool or transfer is answered like an unknown tool and never runs, also when an approval settle resolves the step's pending calls.
- **Handoffs** append the target's `instructions` as a system message after the transfer's tool result instead of rewriting the system prompt (a target without `instructions` appends nothing). The message lives in the run's history and checkpoints, not in `response.messages`, so the first request of the next call drops the thinking of the turns after the transfer (the safety net below, no error).
- **Compaction** is summary-only: one summary replaces the conversation, keeping the leading system messages, the system messages that carry run state and the pending user turn with its recall. A prune-only policy compacts nothing and reports each skipped layer; `compactMessages` does the same when `deps.model` is such a model.

The safety net: a request that replays thinking to these models sends `thinking.block_binding: { prefix_mismatch_behavior: 'drop_block' }` with the header `anthropic-beta: thinking-binding-controls-2026-08-01` (merged into an `anthropic-beta` header you pass), so a mismatched block is dropped instead of failing the request. `providerOptions.anthropic.thinking.block_binding` overrides it: an object is sent as given, `null` sends none; `effort: 'none'` carries none. The response's `input_transformations` ride the finish part as `providerMetadata.anthropic.input_transformations` and surface as one warning (`type: 'other'`, `setting: 'thinking.block_binding'`). Every block, redacted ones included, is its own `reasoning` part with `source: 'anthropic'` and replays unchanged, to Claude only. Request shapes follow `@anthropic-ai/sdk` 0.133.0; not live-verified.

## OpenAI — `@deuz-sdk/core/openai`

Three factories, one settings type (`OpenAISettings`: `apiKey`, `baseURL`, `fetch`, `headers` — there is no `organization` field, send it via `headers`).

| Factory | Returns | Surface | Pick when |
| --- | --- | --- | --- |
| `createOpenAI` | `Provider` | `chat_completions` | General chat, tools, vision, structured output. `gpt-5.5`/`gpt-5.5-pro` accept `effort` here too. |
| `createOpenAIResponses` | `Provider` | `responses` | GPT-5.x / `o`-series reasoning (`gpt-5.4`, `o4-mini`), hosted `openaiWebSearch()`, encrypted reasoning replay across tool steps. |
| `createOpenAIEmbedding` | `EmbeddingProvider` | `openai-embeddings` | `text-embedding-3-small` (1536) / `-large` (3072). |

Singletons: `openai`, `openaiResponses`, `openaiEmbedding`. Chat Completions is the default for plain chat. Move to Responses when you need reasoning models: their registry rows carry `samplingRestrictions` (temperature/topP dropped), `maxOutputTokens` maps to `max_output_tokens`, and the encrypted reasoning items are replayed on later steps — stateless multi-step tool use stays coherent. Hosted provider tools (`openaiWebSearch`) exist on Responses only; they are dropped on the Chat Completions wire.

**Responses is stateless by default (2.3).** Every Responses request sends `store: false`, and a reasoning model always asks for `include: ["reasoning.encrypted_content"]`, with or without tools, so its reasoning round-trips on the next turn. `providerOptions.openai.store: true` opts back in to server-side storage; a caller `include` list is merged. A `system` message from the middle of the history stays where it is, as a `system` input item (2.3 behaviour change: it used to move into `instructions`). Retention itself is not live-verified.

**Finish reasons and refusals (2.3).** Chat Completions' `finish_reason` maps one to one (`function_call` is `tool_calls`). A Responses turn ends with `length` when `max_output_tokens` cut it off and with `content_filter` when its content filter did (it ended with `stop`, or `tool_calls` after a call, before 2.3), so the call it streamed is held back. A refusal (Chat `delta.refusal`, Responses `response.refusal.delta` / `.done`) is kept now: the turn ends with `content_filter` unless the provider reported `length` or `content_filter` itself, `stopDetails` is `{ type: 'refusal', explanation: <the refusal text> }`, the `finish` part carries the text as `providerMetadata.openai.refusal`, and it never becomes answer text; a native run stops with reason `'refusal'`. Any host on `createOpenAI` that sends `delta.refusal` gets the same. Shapes follow `openai` 7.32's types; not live-verified.

`gpt-5.5` and `gpt-5.5-pro` are reasoning rows on Chat Completions too (`max_completion_tokens`, no `temperature` / `topP`). `gpt-6.1-sol` takes tools only on Responses: a tool request on Chat Completions throws `InvalidRequestError`. The GPT-5 snapshots take the effort levels OpenAI publishes; any other value is changed with a warning. These rows are research-dated, not live-verified.

```ts
import { generateText, openaiWebSearch } from '@deuz-sdk/core';
import { createOpenAIResponses } from '@deuz-sdk/core/openai';

const responses = createOpenAIResponses({ apiKey: process.env.OPENAI_API_KEY! });

const res = await generateText({
  model: responses('gpt-5.4'),
  effort: 'high',
  prompt: 'What shipped in TypeScript this month?',
  tools: { web_search: openaiWebSearch({ search_context_size: 'low' }) },
  maxSteps: 4,
});
console.log(res.text, res.usage.reasoningTokens);
```

## xAI — `@deuz-sdk/core/xai`

`createXai(settings?: XaiSettings)` → `Provider` (`chat_completions`, default base `https://api.x.ai/v1`); singleton `xai`. Same four settings as OpenAI. Pinned slug `grok-4.3` (1M context, 128k output, vision + tools + reasoning). None of the Gemini-compat quirks apply. xAI is chat-only — there is no xAI embedding model, and passing one to `embed` is rejected before any network call.

## Google Gemini — `@deuz-sdk/core/google`

`GoogleSettings` adds one field to the usual four: `surface?: 'native' | 'chat_completions'` (default `chat_completions`).

| Factory | Surface | What you get |
| --- | --- | --- |
| `createGoogleNative` | `native` | Reasoning + `thoughtSignature` round-trip, explicit + implicit caching, native PDF/audio, `googleSearch()` grounding, structured output |
| `createGoogle` | `chat_completions` | Text, tools, vision only — **no** reasoning, **no** explicit cache, **no** native PDF/audio |
| `createGoogleEmbedding` | `gemini-embeddings` | `gemini-embedding-001` / `gemini-embedding-2`, with `taskType` / `dimensions` / `normalize` |

Singletons `google`, `googleNative`, `googleEmbedding`; `createGoogleNative(s)` is exactly `createGoogle({ ...s, surface: 'native' })`. **Default to native.** The compat surface exists for drop-in OpenAI-shaped interop and is capability-limited by design. Its two wire quirks (usage re-emitted on every chunk; every streamed tool-call fragment arriving with `index=0`) are already normalized by the adapter from registry flags — do not dedupe usage or re-key tool fragments yourself, and do not add your own `finishReason` checks: the loop counts accumulated `tool_use` precisely because Gemini can emit `finish: stop` with calls still pending.

**Finish reasons on the native wire (2.3).** Every Gemini `finishReason` is mapped on purpose, in streams and batch results alike: the filters (`SAFETY`, `RECITATION`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII`, `IMAGE_SAFETY`, `IMAGE_PROHIBITED_CONTENT`, `IMAGE_RECITATION`, a blocked prompt) end a turn with `content_filter`; `MAX_TOKENS` and `CONTINUATION` with `length`; `STOP`, `FINISH_REASON_UNSPECIFIED`, unlisted values and the stops that leave no usable answer (`LANGUAGE`, `OTHER`, `MALFORMED_FUNCTION_CALL`, `UNEXPECTED_TOOL_CALL`, `TOO_MANY_TOOL_CALLS`, `NO_IMAGE`, `IMAGE_OTHER`) with `stop`, as in 2.2. A turn that streamed a call ends with `tool_calls` only when nothing filtered or cut it: a filtered or cut-off one keeps its finish reason and none of its calls runs, while a no-answer stop after a call still ends with `tool_calls` and the call runs. The native wire keeps Gemini's own finish reason on the finish part as `providerMetadata.google.finishReason` (2.3; a batch result carries the same key): `OTHER`, `MALFORMED_FUNCTION_CALL` and the other stops without a usable answer end with `finishReason: 'stop'`, and only the raw value tells them from `STOP`. Read it from `fullStream`'s `finish` part (or the loop's `step-finish` part); `generateText` results and the UI wire do not carry it, and a prompt blocked before any candidate has none. Gemini stops carry no `stopDetails` (`finishMessage` is not read). The compat surface reads the endpoint's Chat Completions `finish_reason` instead. Shapes follow `@google/genai` 2.28's types; not live-verified.

`effort` maps per family on the native wire: `gemini-3*` → `thinkingConfig.thinkingLevel`, `gemini-2.5*` → `thinkingConfig.thinkingBudget`. Structured output goes through Gemini's restricted OpenAPI subset — `$ref` / `oneOf` / `anyOf` / `allOf` / `additionalProperties` are **stripped**, so flatten unions and recursion before passing a schema. A structured-output request sends the JSON schema alone: the call's tools are not sent with it (no documented request combines them), and dropping callable tools is reported as an `unsupported-tool` warning (2.3). A thought signature on a plain text part is kept as `providerMetadata.google.thoughtSignature` and sent back on that text, also through the UI wire and `useChat` (2.3; Gemini does not enforce text signatures, not live-verified).

### `@deuz-sdk/core/google/extras`

The producer side for the opaque ids the native adapter passes through. Edge-safe. `createGeminiCache(opts) → CachedContent` (its `.name` goes on `providerOptions.google.cachedContent`), plus `getGeminiCache`, `listGeminiCaches`, `deleteGeminiCache`; `uploadFile(opts) → UploadedFile` for media over ~20 MB, then `waitForFileActive(name, cfg)` before you reference `file.uri`. Credentials are `apiKey` (AI Studio) **or** `accessToken` + `vertex: { project, location }`. `uploadFile` is AI Studio only — on Vertex it throws; upload to GCS and pass a `gs://` URI instead.

```ts
import { generateText } from '@deuz-sdk/core';
import { createGoogleNative } from '@deuz-sdk/core/google';
import { createGeminiCache } from '@deuz-sdk/core/google/extras';

const apiKey = process.env.GEMINI_API_KEY!;
declare const longManual: string;
const cache = await createGeminiCache({
  apiKey,
  model: 'gemini-2.5-flash', // must match the model on the call
  contents: [{ role: 'user', parts: [{ text: longManual }] }],
  ttl: '3600s',
});

const { text } = await generateText({
  model: createGoogleNative({ apiKey })('gemini-2.5-flash'),
  prompt: 'Summarize section 4.',
  providerOptions: { google: { cachedContent: cache.name } },
});
console.log(text);
```

## Azure — `@deuz-sdk/core/azure`

`createAzure(settings?: AzureSettings)` → `Provider` (`chat_completions`); singleton `azure`. Also re-exported from `/providers`.

| Field | Default | Notes |
| --- | --- | --- |
| `apiKey` | — | Azure key, or an Entra access token when `auth: 'bearer'` |
| `resourceName` | — | Builds `https://{resource}.openai.azure.com/openai/deployments/{deployment}`. Required unless `baseURL` is set — otherwise `InvalidRequestError` |
| `apiVersion` | `'2024-12-01-preview'` | Appended as `?api-version=…` on every request |
| `baseURL` | — | Foundry / proxy root; when set, `resourceName` is ignored |
| `auth` | `'api-key'` | `'bearer'` for Microsoft Entra ID |
| `fetch`, `headers` | — | Factory `fetch` wins over `deps.fetch` |

The argument to the returned `Provider` is the **deployment name**, not the model slug — and this is Chat Completions only, not the Azure AI Agents / Assistants REST surface.

## Bedrock — `@deuz-sdk/core/bedrock`

`createBedrock(settings?: BedrockSettings)` → `Provider` (`chat_completions`); singleton `bedrock`. Fields: `apiKey` (a Bedrock API key / short-term bearer, sent as `Authorization: Bearer`), `region` (default `'us-east-1'`), `baseURL`, `fetch`, `headers`. Default root `https://bedrock-mantle.{region}.api.aws/openai/v1`. Zero AWS SDK, no SigV4, edge-safe — which is also the limit: this is the **Mantle OpenAI-compatible** endpoint, not the Bedrock Runtime `Converse` API. Model ids are the Mantle form your account exposes (`openai.gpt-oss-120b`, `xai.grok-4.3`).

## Vertex AI — `@deuz-sdk/core/vertex` (+ `/vertex/node`)

Vertex hosts both Claude and Gemini behind one regional, IAM-gated transport and authenticates with a short-lived OAuth2 **Bearer token**, not an API key. `VertexSettings`: `project` and `location` (both required), optional `accessToken`, `fetch`, `headers`.

| Factory | Hosts | Surface | Model id form |
| --- | --- | --- | --- |
| `createVertexAnthropic` | Claude | `anthropic` | bare — `claude-sonnet-4-5` |
| `createVertexGoogleNative` | Gemini, full caps | `native` | bare — `gemini-2.5-flash` |
| `createVertexGoogle` | Gemini, OpenAI-compat | `chat_completions` | prefixed — `google/gemini-2.5-flash` |

`location: 'global'` resolves to `https://aiplatform.googleapis.com`; anything else to `https://<location>-aiplatform.googleapis.com`. The descriptor's provider id is `vertex-anthropic` or `vertex-google`, and `CLOUD_PLATFORM_SCOPE` is exported if you need the literal scope string.

`accessToken` expires in ~1h with **no refresh path** — it is only safe for a one-off script. For anything long-running inject a refreshing `deps.keyProvider`, and the SDK ships both halves so you do not write JWT signing yourself:

- **Edge / anywhere**: `createServiceAccountKeyProvider({ credentials, clock, fetch, scopes?, refreshSkewMs?, providers? })` from `/vertex`. WebCrypto RS256 over the service-account JSON. `clock` and `fetch` are **required** (nothing ambient). Tokens are cached per (client_email, scopes, endpoint) and concurrent misses coalesce into one exchange. It answers only for provider names starting with `vertex` unless you set `providers`.
- **Node**: `createAdcKeyProvider({ keyFile?, scopes?, refreshSkewMs?, clock?, fetch?, env?, metadataHost?, metadataTimeoutMs?, providers? })` from `/vertex/node`. Application Default Credentials: explicit `keyFile`, then `GOOGLE_APPLICATION_CREDENTIALS`, then the GCE/Cloud Run metadata server. This is the one documented place Deuz touches env, because ADC is *defined* in terms of it.

```ts
import { streamChat } from '@deuz-sdk/core';
import { createVertexAnthropic, createServiceAccountKeyProvider } from '@deuz-sdk/core/vertex';

const keyProvider = createServiceAccountKeyProvider({
  credentials: JSON.parse(process.env.GCP_SERVICE_ACCOUNT_JSON!),
  // Injected on purpose: core reads no ambient clock and no global fetch.
  clock: { now: () => Date.now(), setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); } },
  fetch,
});

const vertex = createVertexAnthropic({ project: process.env.GCP_PROJECT!, location: 'us-east5' });

const result = streamChat({
  model: vertex('claude-sonnet-4-5'),
  prompt: 'Summarize Vertex AI in one sentence.',
  deps: { keyProvider },
});
for await (const chunk of result.textStream) process.stdout.write(chunk);
```

## Voyage — `@deuz-sdk/core/voyage`

`createVoyage(settings?: VoyageSettings)` → `EmbeddingProvider` (`voyage-embeddings`); singleton `voyage`. Settings are the usual four; default base `https://api.voyageai.com/v1`. Embedding-only — a Voyage model can never reach `generateText`/`streamChat`. Canonical `taskType` maps to Voyage's `input_type`: `search_document` → `document`, `search_query` → `query`, anything else omitted. `dimensions` sends `output_dimension` (Matryoshka truncation); pair it with `normalize: true`. Pinned slugs `voyage-3.5` / `voyage-3.5-lite` (1024 dims, batch 1000); unknown slugs fall back to 1024 dims / batch 96 with a warning.

## Yunwu relay — `@deuz-sdk/core/yunwu`

One key and one host root, every modality derived from it. `createYunwu(settings?: YunwuSettings)` → `YunwuClient`; singleton `yunwu`. `YunwuSettings` is `apiKey`, `baseURL` (default `YUNWU_DEFAULT_BASE_URL` = `https://yunwu.ai`, **no** `/v1`), `fetch`, `headers` — a trailing `/v1` or slash is stripped and re-derived per surface.

| Member | Returns | Path |
| --- | --- | --- |
| `chat(id)` | `LanguageModel` (`chat_completions`) | `{root}/v1/chat/completions` |
| `image(id)` | image model | `{root}/v1/images/generations` |
| `video(id)` | `VideoModel` | `{root}/v1/videos` |
| `embedding(id)` | `EmbeddingModel` | `{root}/v1/embeddings` |
| `mj()` | partial Midjourney config to spread | bare root, **not** `/v1` |
| `baseURL`, `models` | resolved root, pinned catalog | — |

Per-surface factories skip the client: `createYunwuChat`, `createYunwuImage`, `createYunwuVideo`, `createYunwuEmbedding`. Catalogs: `YUNWU_MODELS`, `YUNWU_CHAT_MODELS`, `YUNWU_IMAGE_MODELS`, `YUNWU_VIDEO_MODELS`, `YUNWU_MIDJOURNEY_MODELS` — pass-through strings, so any slug the relay serves works.

## `/providers` — every compat host

All of these speak Chat Completions and take the same `CompatSettings`: `apiKey`, `baseURL`, `fetch`, `headers`, `capabilities`.

| Factory | Singleton | Provider id | Default base URL | Notes |
| --- | --- | --- | --- | --- |
| `createGroq` | `groq` | `groq` | `https://api.groq.com/openai/v1` | pinned `llama-4-maverick` |
| `createMistral` | `mistral` | `mistral` | `https://api.mistral.ai/v1` | pinned `mistral-large-latest` |
| `createDeepSeek` | `deepseek` | `deepseek` | `https://api.deepseek.com/v1` | V4 rows always reason — see below |
| `createTogether` | `together` | `together` | `https://api.together.xyz/v1` | no pinned slugs |
| `createOpenRouter` | `openrouter` | `openrouter` | `https://openrouter.ai/api/v1` | no pinned slugs |
| `createCerebras` | `cerebras` | `cerebras` | `https://api.cerebras.ai/v1` | no pinned slugs |
| `createFireworks` | `fireworks` | `fireworks` | `https://api.fireworks.ai/inference/v1` | no pinned slugs |
| `createMoonshot` / `createKimi` | `moonshot` / `kimi` | `moonshot` | `https://api.moonshot.ai/v1` | `createKimi` is an alias, same id |
| `createQwen` | `qwen` | `qwen` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | pinned `qwen3-max` |
| `createGLM` | `glm` | `glm` | `https://open.bigmodel.cn/api/paas/v4` | pinned `glm-4.6` |
| `createMiniMax` | `minimax` | `minimax` | `https://api.minimax.io/v1` | pinned `minimax-m2` |
| `createPerplexity` | `perplexity` | `perplexity` | `https://api.perplexity.ai` | **no `/v1`**; rows pin `tools: false` |
| `createCohere` | `cohere` | `cohere` | `https://api.cohere.ai/compatibility/v1` | OpenAI *compatibility* endpoint |
| `createDeepInfra` | `deepinfra` | `deepinfra` | `https://api.deepinfra.com/v1/openai` | `org/Model` slugs |
| `createNvidia` | `nvidia` | `nvidia` | `https://integrate.api.nvidia.com/v1` | NIM, lower-cased `vendor/model` |
| `createSambaNova` | `sambanova` | `sambanova` | `https://api.sambanova.ai/v1` | bare CamelCase slugs |
| `createHyperbolic` | `hyperbolic` | `hyperbolic` | `https://api.hyperbolic.xyz/v1` | `org/Model` slugs |
| `createDeepRelay` | `deeprelay` | `deeprelay` | `https://api.deeprelay.ai/v1` | `deeprelay/<model>` slugs, no pinned slugs (2.6) |
| `createOllama` | `ollama` | `ollama` | `http://localhost:11434/v1` | **keyless** (`apiKeyOptional` pinned) |
| `createLMStudio` | `lmstudio` | `lmstudio` | `http://localhost:1234/v1` | **keyless** (`apiKeyOptional` pinned) |
| `createAzure` | `azure` | `azure` | deployment-scoped | re-export of `/azure` |
| `createBedrock` | `bedrock` | `bedrock` | Mantle `…/openai/v1` | re-export of `/bedrock` |

**Perplexity `tools: false`.** Sonar's search runs server-side; the API has no `tools` array, so `sonar` / `sonar-pro` / `sonar-reasoning-pro` pin `tools: false` and `structuredOutput: false` and a tool loop against them calls nothing. Perplexity's `citations` array is a top-level response field the Chat Completions wire has no slot for, so it is not surfaced as a canonical part.

**The keyless two.** `createOllama` and `createLMStudio` set `apiKeyOptional` internally: when the whole G1 chain comes up empty the resolver substitutes a placeholder bearer token instead of throwing. That is the only change — a real key from any link still wins (useful behind an authenticating reverse proxy). No cloud factory inherits this; `createPerplexity()` with no key still throws `AuthenticationError`.

**DeepSeek V4 always thinks.** `deepseek-v4-flash` / `-pro` reason on every call with no switch, and reasoning shares the output budget — a `maxOutputTokens` sized for the visible reply returns an **empty string**, not an error. Give it room (512+). `effort: 'none'` is dropped with a warning instead of being sent (2.3). `generateObject` does not work on V4 at all: it rejects both the `json_schema` and the forced-`tool_choice` strategies. Since 2.3 the SDK never forces a tool on V4: a forced `toolChoice` is sent as `auto` with a `clamped-setting` warning, and `generateObject` takes the json strategy (an explicit `mode: 'tool'` is reported), which V4 still rejects. Ask for the shape in the prompt and `JSON.parse` the text; ordinary unforced tool calling is unaffected.

**DeepSeek and Kimi reasoning round-trips (2.3).** `createDeepSeek` and `createKimi` get their own reasoning back as `reasoning_content` on the assistant message that carries the turn's tool calls; other Chat Completions hosts send none. Each wire replays only its own family's reasoning (`ReasoningPart.source`), so a fallback to another provider never receives it. Not live-verified.

**The registry is keyed by slug alone, not by (provider, slug).** Two hosts serving the same string share one row. That is usually right on an aggregator (`openrouter('kimi-k2')` inherits the Moonshot row) and occasionally wrong: `together('gpt-5.5')` would pick up the OpenAI row. A per-factory `capabilities` override fixes it, because the merge happens after the row is chosen.

## `createOpenAICompatible` — a self-hosted model or internal gateway

For any OpenAI-shaped host with no named factory: vLLM, llama.cpp, TGI, a company gateway. Do **not** point a named factory somewhere else (`createGroq({ baseURL: 'https://llm.internal/v1' })`) — keys, pricing, registry rows and every log line would resolve under the wrong provider id.

```ts
import { streamChat } from '@deuz-sdk/core';
import { createOpenAICompatible } from '@deuz-sdk/core/providers';

const vllm = createOpenAICompatible({
  id: 'vllm', // YOUR provider id: key lookup, registry, pricing, observation, logs
  baseURL: 'http://gpu-box.internal:8000/v1', // effectively required — a custom id has no default
  apiKeyOptional: true, // unauthenticated box on your LAN; drop it the moment it is public
  capabilities: { tools: true, maxOutput: 32_000, contextWindow: 131_072 },
});

const result = streamChat({ model: vllm('gpt-oss-120b'), prompt: 'ping' });
for await (const chunk of result.textStream) process.stdout.write(chunk);
```

`OpenAICompatibleSettings` = `CompatSettings` (`apiKey`, `baseURL`, `fetch`, `headers`, `capabilities`) plus:

| Field | Default | Meaning |
| --- | --- | --- |
| `id` | — | **Required.** Non-empty; used verbatim as the descriptor's `provider` |
| `surface` | `'chat_completions'` | Or `'responses'` for a Responses-shaped host |
| `authHeader` | `'bearer'` | Or `'api-key'` — honoured on the `chat_completions` wire only |
| `apiKeyOptional` | `false` | Substitute a placeholder when the whole G1 chain is empty, instead of throwing |

Two **eager** errors (`InvalidRequestError`, before any request) instead of a confusing 401 later: an empty `id`, and `surface: 'responses'` combined with `authHeader: 'api-key'` — the Responses adapter always sends `Authorization: Bearer`; pass the header yourself via `headers: { 'api-key': … }` if you need it.

Core reads no env, so there is no `OPENAI_BASE_URL`-style fallback: supply `baseURL` here or via `createClient({ baseUrls: { [id]: … } })`, or the call fails with `InvalidRequestError`.

## `createProviderRegistry` — a string-keyed router

A pure, synchronous descriptor lookup over factories you wire up — zero network, no hosted gateway.

```ts
import { generateText } from '@deuz-sdk/core';
import { createProviderRegistry, createGroq, createOllama } from '@deuz-sdk/core/providers';
import { createOpenAI } from '@deuz-sdk/core/openai';

const registry = createProviderRegistry({
  groq: createGroq({ apiKey: process.env.GROQ_API_KEY! }),
  openai: createOpenAI({ apiKey: process.env.OPENAI_API_KEY! }),
  ollama: createOllama({ capabilities: { tools: true, maxOutput: 32_000 } }),
});

registry.providers; // ['groq', 'openai', 'ollama'] — insertion order

const { text } = await generateText({ model: registry.model('groq:llama-4-maverick'), prompt: 'ping' });
console.log(text);
```

Only the **first** separator splits, so slash-namespaced ids survive (`'openrouter:meta-llama/llama-4-maverick'`). Pass `{ separator: '/' }` as the second argument to change it (an empty separator throws `InvalidRequestError`). An unknown provider id throws `ModelNotFoundError`; a missing or empty model id throws `InvalidRequestError`. The map keys are yours — they need not match the factory's own provider id, but the descriptor still carries the factory's id, which is what G1, pricing and the registry use.

## The capability registry — and the 4096 trap

A descriptor carries no capabilities. Everything about *how* to talk to a model comes from one flat registry keyed by slug. **An unknown slug never throws.** It takes a conservative fallback row plus one `unknown-model` warning:

| Field | Fallback | What it costs |
| --- | --- | --- |
| `maxOutput` | `4096` | A placeholder. Since 2.3 it reaches the wire only as Anthropic's required `max_tokens` (long answers truncate there); OpenAI Chat Completions/Responses and Gemini native leave the cap off. Under a token or USD budget a native call sends it as `maxOutputTokens` so its reservation stays a bound, with a `clamped-setting` warning |
| `contextWindow` | `128_000` | Feeds compaction sizing |
| `tools` | `false` | Reported only; **no adapter reads it**, tool calling works regardless |
| `reasoning` | `false` | `effort` is dropped rather than sent |
| `structuredOutput` | `false` | `generateObject` uses the tool strategy instead of `json_schema` |
| `vision`, `caching`, `nativePdf`, `audio` | `false` | Reported only |

The `native` (Gemini) surface is the exception: its fallback is fully ON (`contextWindow: 1_000_000`, a `maxOutput: 64_000` placeholder the native wire omits) because that wire is uniform across generations. On the Anthropic wire an unknown `claude-{fable,opus,sonnet,haiku}-N` with N ≥ 5 takes the Claude 5.x family row (128 000 output) instead of this fallback; any other unknown id there sends the 4096 placeholder as `max_tokens`, and the `unknown-model` warning names `maxOutputTokens` and `capabilities: { maxOutput }` as the ways to raise it.

Fix it without waiting for a registry release. `capabilities` is shallow-merged over the resolved row; the **per-call** value wins over the factory one.

```ts
import { generateText, getModelCapabilities } from '@deuz-sdk/core';
import { createTogether } from '@deuz-sdk/core/providers';

// Once, at the factory — applies to every slug this factory mints.
const together = createTogether({
  apiKey: process.env.TOGETHER_API_KEY!,
  capabilities: { maxOutput: 32_000, contextWindow: 131_072, reasoning: true },
});
const model = together('some-new-model');

const caps = getModelCapabilities(model);
if (!caps.known) console.warn('fallback row in use:', caps.maxOutput);

// Per call wins over the factory value.
const { text } = await generateText({
  model,
  prompt: 'Write a long design doc.',
  capabilities: { maxOutput: 64_000, structuredOutput: true },
});
console.log(text);
```

`getModelCapabilities(model)` returns the effective row plus any factory override as a **frozen copy**. It never throws and never emits a warning, so it is safe to call from UI gating code (`caps.vision` → show the image upload, `caps.known === false` → show a "new model" hint). Mutating the result is a no-op.

**Model profiles (2.3).** `resolveModelProfile(model)` (root and `/edge`) returns a `ModelProfile`: how the registry answered (`match`: `'exact'`, `'family'` or `'fallback'`), each capability as `'supported'`, `'unsupported'` or `'unknown'`, lifecycle `status`, the documented alias target, `limits` (`contextWindow`, the provider's `maxOutput` and the `defaultOutputCap` a request carries, a number or `'omitted'`), `effort` (wire field, levels that reach the wire as asked, default, what `'none'` becomes), `thinking` (mode, and how reasoning state replays), `sampling`, `forcedToolChoice`, `prefill`, `usage` and `cache` semantics, `refusal`, every `clamps` entry (setting, from, to, the warning it reports), `sourceUrl`, `checkedAt` and `notes`. A value no source states is `'unknown'`, never the row's conservative default, and `liveVerified` is always `false`. It is pure: no network call, no logging, never the API key. `ModelCapabilities` gains the optional `forcedToolChoice`, `effortLevels`, `effortDefault`, `effortNone` and `toolSurfaces` fields (types `EffortLevel`, `EffortNoneMapping`) that the profile reads. `doctor` from `@deuz-sdk/core/headless` turns a profile into findings before a run (`references/headless.md`).

```ts
import { resolveModelProfile } from '@deuz-sdk/core';
import { anthropic } from '@deuz-sdk/core/anthropic';

// Pure: no key, no network. The singleton descriptor is enough.
const profile = resolveModelProfile(anthropic('claude-sonnet-5-5'));
console.log(profile.match, profile.limits.defaultOutputCap, profile.effort.none, profile.forcedToolChoice);
for (const clamp of profile.clamps) {
  console.log(`${clamp.setting}: ${clamp.from} → ${clamp.to} (${clamp.warning})${clamp.when ? `, ${clamp.when}` : ''}`);
}
```

Two things `capabilities` is not. It overrides what the SDK **believes**, never what the provider does — `capabilities.tools` is read by no adapter, so setting it neither enables nor disables tool calling. And nothing is validated: an override is a claim about your model. Be especially careful with `structuredOutput: true` on a local model — it switches `generateObject` from the tool strategy to `response_format: { type: 'json_schema' }`, which a small fine-tune will happily ignore and answer with prose.

A call that passes `capabilities` runs against a per-call clone of the descriptor, so object *identity* differs for that call; key and base-URL resolution are unchanged.

## G1 — key precedence, spelled out

Core reads **no** environment variable, ever (it has to run on Edge). Keys are injected. Precedence, highest first:

1. `deps.keyProvider.getKey(provider)` — may be async, may return `undefined` to fall through.
2. Factory `apiKey` — `createOpenAI({ apiKey })`.
3. `createClient({ apiKeys: { [providerId]: key } })` — lowest, deliberately not wrapped as a keyProvider.
4. Nothing → `AuthenticationError`, *or* a placeholder bearer token when the factory set `apiKeyOptional` (Ollama, LM Studio, opt-in `createOpenAICompatible`).

`baseURL` follows its own chain: factory `baseURL` → `createClient({ baseUrls })` → the wire default (and there is no default for a custom `createOpenAICompatible` id). Factory `fetch` wins over `deps.fetch`.

`ClientConfig.apiKeys` has an index signature in 2.0, so any provider id resolves through it — the 2.0 hosts, a `createOpenAICompatible` id, and modality providers like `elevenlabs` / `deepgram` (threaded onto free functions via `client.bind(...)`).

A `keyProvider` is **client-wide** and sits at the top of the chain, so an unscoped one hands its token to every provider. Return `undefined` for anything that is not yours:

```ts
import { createClient } from '@deuz-sdk/core';
import type { KeyProvider } from '@deuz-sdk/core';
import { anthropic } from '@deuz-sdk/core/anthropic';

declare function fetchFromVault(name: string): Promise<string>;

const keyProvider: KeyProvider = {
  async getKey(provider) {
    // Scope it: anything not ours falls through to the factory / apiKeys table.
    if (provider !== 'anthropic') return undefined;
    return fetchFromVault('anthropic-prod'); // rotated per request, cached by you
  },
};

const client = createClient({
  deps: { keyProvider },
  apiKeys: { openai: process.env.OPENAI_API_KEY! }, // lowest link — used for openai
  baseUrls: { openai: 'https://gateway.internal/openai/v1' },
});

// The keyless singleton is fine here: the keyProvider supplies the key.
const { text } = await client.generateText({ model: anthropic('claude-opus-4-8'), prompt: 'ping' });
console.log(text);
```

Do not try to "fix" the ordering by passing client-level keys as a keyProvider — they are last on purpose, so a per-model factory key can override the app-wide default.

## Sharp edges

- On the Anthropic wire an unknown slug is **capped at 4096 output tokens** (`max_tokens` is required there); since 2.3 the other wires leave the cap off. The signal is the `unknown-model` warning on `warnings` and one `logger.warn`, and the default logger is a no-op. Wire a real `deps.logger`, or check `resolveModelProfile(model).limits`.
- `result.warnings` carries the `unknown-model` notice on every call shape, tool-carrying ones included — as a promise on `streamChat` / `streamObject`, as a plain array on `generateText` / `generateObject` with the key omitted when empty.
- Node-only provider auth: `/vertex/node` (`createAdcKeyProvider`) throws on Edge; `/vertex` (`createServiceAccountKeyProvider`) is edge-safe. And pointing `createOpenAI` at a Gemini endpoint works on the wire but skips the Gemini quirk flags — use `createGoogle` / `createGoogleNative`.
- A local embedding server has no keyless escape: point `createOpenAIEmbedding({ baseURL, apiKey: 'anything' })` at it, and accept that the descriptor's provider id stays `'openai'` for pricing and logs.
- Cost is `undefined`, not broken, for a provider id with no price row (every local and custom id).

## Deep dive

- [/docs/providers/anthropic](/docs/providers/anthropic)
- [/docs/providers/openai](/docs/providers/openai)
- [/docs/providers/google](/docs/providers/google)
- [/docs/providers/vertex](/docs/providers/vertex)
- [/docs/providers/azure](/docs/providers/azure), [/docs/providers/bedrock](/docs/providers/bedrock)
- [/docs/providers/xai](/docs/providers/xai)
- [/docs/providers/voyage](/docs/providers/voyage), [/docs/providers/yunwu](/docs/providers/yunwu)
- [/docs/providers/compat](/docs/providers/compat), [/docs/providers/local](/docs/providers/local)
- [/docs/advanced/model-registry](/docs/advanced/model-registry)
- [/docs/modules/model-profiles](/docs/modules/model-profiles) — `resolveModelProfile`, what each field means, the clamp table.
- [/docs/agents/preserved-thinking](/docs/agents/preserved-thinking) — the Claude 5.x stable prefix, block binding and its known limits.
- [/docs/core/dependencies](/docs/core/dependencies)
