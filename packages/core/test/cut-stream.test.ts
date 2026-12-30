/**
 * cut-stream.test.ts (2.6.2): a model stream that ends before its turn does.
 *
 * Every wire says when a turn is over: Claude with the `stop_reason` of its
 * `message_delta` and with `message_stop`, OpenAI Responses with
 * `response.completed` or `response.incomplete`, Chat Completions with a
 * `finish_reason` and `[DONE]`, Gemini with a `finishReason`. Through 2.6.1 a
 * stream that closed before that (a proxy's time limit, a restarted gateway)
 * still ended the turn: half an answer counted as the answer, and a loop ran
 * the tool call the cut had just left without its end. A connection that broke
 * instead rejected with the runtime's own `TypeError: terminated`, which no
 * retry or fail-over rule knows. Wire shapes as in `fixtures/provider-finish`
 * and `fixtures/wire-turns`; not live-verified.
 */
import { describe, expect, it, vi } from 'vitest';
import { generateObject, generateText, streamChat } from '../src/index';
import { createAnthropic } from '../src/anthropic';
import { createGoogleNative } from '../src/google';
import { createOpenAI, createOpenAIResponses } from '../src/openai';
import { NetworkError, TimeoutError } from '../src/errors';
import type { BreakerState } from '../src/types/deps';
import type { LanguageModel } from '../src/types/model';
import type { StreamPart } from '../src/types/stream';
import { immediateClock } from './fixtures/immediate-clock';
import { GEMINI_CALL, chatTurn, geminiTurn, responsesTurn } from './fixtures/provider-finish';
import { sseResponse } from './fixtures/sse';
import { claudeTurn } from './fixtures/wire-turns';

const TEXT = 'Let me look.';

interface Wire {
  /** A complete turn: `TEXT`, then a call of `get_weather`. */
  call: string;
  /** A complete plain answer. */
  answer: string;
  /** What the first event that ends a turn carries, by turn. */
  end: { call: string; answer: string };
  provider: string;
  model: (fetch: typeof globalThis.fetch) => LanguageModel;
}

const WIRES: Record<string, Wire> = {
  Claude: {
    call: claudeTurn(
      [
        { type: 'text', text: TEXT },
        { type: 'tool_use', id: 'toolu_1', name: 'get_weather', json: '{"city":"Rome"}' },
      ],
      'tool_use',
    ),
    answer: claudeTurn([{ type: 'text', text: 'It is sunny.' }]),
    end: { call: 'event: message_delta', answer: 'event: message_delta' },
    provider: 'anthropic',
    model: (fetch) => createAnthropic({ apiKey: 'k', fetch })('claude-opus-5-5'),
  },
  'OpenAI Responses': {
    call: responsesTurn({ text: TEXT, call: { args: '{"city": "Rome"}' } }),
    answer: responsesTurn({ text: 'It is sunny.' }),
    end: { call: 'event: response.completed', answer: 'event: response.completed' },
    provider: 'openai',
    model: (fetch) => createOpenAIResponses({ apiKey: 'k', fetch })('gpt-5.4'),
  },
  'Chat Completions': {
    call: chatTurn({ text: TEXT, call: { args: '{"city": "Rome"}' }, finish: 'tool_calls' }),
    answer: chatTurn({ text: 'It is sunny.', finish: 'stop' }),
    end: { call: '"finish_reason":"tool_calls"', answer: '"finish_reason":"stop"' },
    provider: 'openai',
    model: (fetch) => createOpenAI({ apiKey: 'k', fetch })('gpt-5.5'),
  },
  'Gemini native': {
    call: geminiTurn('STOP', [{ text: TEXT }, GEMINI_CALL]),
    answer: geminiTurn('STOP', [{ text: 'It is sunny.' }]),
    end: { call: '"finishReason"', answer: '"finishReason"' },
    provider: 'google',
    model: (fetch) => createGoogleNative({ apiKey: 'AIza-k', fetch })('gemini-2.5-flash'),
  },
};
const wires = Object.entries(WIRES);

/** `turn` up to the event that carries `marker`. */
function before(turn: string, marker: string): string {
  const events = turn.split('\n\n');
  const at = events.findIndex((event) => event.includes(marker));
  expect(at).toBeGreaterThan(0);
  return `${events.slice(0, at).join('\n\n')}\n\n`;
}

/** The body arrives, then the connection breaks, as undici reports it. */
function breaksAfter(text: string): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) controller.error(new TypeError('terminated'));
      else controller.enqueue(new TextEncoder().encode(text));
      sent = true;
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** The two ways a stream ends early. */
const CUTS: [string, (text: string) => Response][] = [
  ['closes', (text) => sseResponse([text])],
  ['breaks off', breaksAfter],
];

/** Answers call N with `replies[N]` (the last repeats), counting the calls. */
function replies(...list: (() => Response)[]) {
  let calls = 0;
  const fetch = (async () =>
    list[Math.min(calls++, list.length - 1)]!()) as typeof globalThis.fetch;
  return { fetch, calls: () => calls };
}

function weather() {
  const execute = vi.fn(() => ({ temp: 20 }));
  const parameters = { type: 'object' as const, properties: { city: { type: 'string' as const } } };
  return { execute, tools: { get_weather: { parameters, execute } } };
}

const messages = [{ role: 'user' as const, content: 'Weather in Rome?' }];

async function collect(stream: AsyncIterable<StreamPart>): Promise<StreamPart[]> {
  const parts: StreamPart[] = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

/** What every wire reports for a cut stream. */
const cutError = (wire: Wire) => ({
  name: 'NetworkError',
  code: 'network_error',
  isRetryable: true,
  provider: wire.provider,
  message: expect.stringContaining('before the answer was complete'),
});

describe.each(wires)('%s: a stream that ends before its turn', (_name, wire) => {
  it('is the test’s own check: the complete turn runs the tool', async () => {
    const { execute, tools } = weather();
    const net = replies(
      () => sseResponse([wire.call]),
      () => sseResponse([wire.answer]),
    );
    const result = await generateText({
      model: wire.model(net.fetch),
      messages,
      tools,
      maxSteps: 3,
    });
    expect(result).toMatchObject({ text: 'It is sunny.', finishReason: 'stop' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(net.calls()).toBe(2);
  });

  it.each(CUTS)('%s: generateText rejects and runs no tool', async (_kind, cut) => {
    const { execute, tools } = weather();
    const net = replies(
      () => cut(before(wire.call, wire.end.call)),
      () => sseResponse([wire.answer]),
    );
    const failure = await generateText({
      model: wire.model(net.fetch),
      messages,
      tools,
      maxSteps: 3,
    }).then(
      (result) => result,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(NetworkError);
    expect(failure).toMatchObject(cutError(wire));
    expect(execute).not.toHaveBeenCalled();
    expect(net.calls()).toBe(1);
  });

  it.each(CUTS)('%s: streamChat ends in an error part and runs no tool', async (_kind, cut) => {
    const { execute, tools } = weather();
    const net = replies(
      () => cut(before(wire.call, wire.end.call)),
      () => sseResponse([wire.answer]),
    );
    const result = streamChat({ model: wire.model(net.fetch), messages, tools, maxSteps: 3 });
    const parts = await collect(result.fullStream);
    // What arrived is still streamed; the failure comes last, and nothing ends the turn.
    expect(parts.filter((part) => part.type === 'text-delta').map((part) => part.text)).toEqual([
      TEXT,
    ]);
    expect(parts.at(-1)).toMatchObject({ type: 'error', error: cutError(wire) });
    const types = new Set(parts.map((part) => part.type));
    for (const type of ['finish', 'step-finish', 'tool-call', 'tool-result'] as const)
      expect(types.has(type), type).toBe(false);
    await expect(result.finishReason).rejects.toMatchObject(cutError(wire));
    await expect(result.usage).rejects.toBeInstanceOf(NetworkError);
    expect(execute).not.toHaveBeenCalled();
    expect(net.calls()).toBe(1);
  });

  it.each(CUTS)('%s: half an answer is not the answer', async (_kind, cut) => {
    const net = replies(() => cut(before(wire.answer, wire.end.answer)));
    const result = streamChat({ model: wire.model(net.fetch), messages });
    let text = '';
    const reading = (async () => {
      for await (const chunk of result.textStream) text += chunk;
    })();
    await expect(reading).rejects.toMatchObject(cutError(wire));
    expect(text).toBe('It is sunny.');
    await expect(
      generateText({ model: wire.model(net.fetch), messages, maxRetries: 2 }),
    ).rejects.toMatchObject(cutError(wire));
    // No retry inside the call: the first bytes already arrived.
    expect(net.calls()).toBe(2);
  });

  it('a connection that breaks after the turn’s end takes nothing back', async () => {
    const net = replies(() => breaksAfter(wire.answer));
    const result = streamChat({ model: wire.model(net.fetch), messages });
    const parts = await collect(result.fullStream);
    expect(parts.filter((part) => part.type === 'error')).toEqual([]);
    expect(await result.finishReason).toBe('stop');
    expect((await result.usage).totalTokens).toBeGreaterThan(0);
  });
});

describe('one end marker is enough', () => {
  const finish = async (model: LanguageModel) => {
    const result = streamChat({ model, messages });
    await collect(result.fullStream);
    return result.finishReason;
  };

  it('Claude: a stop_reason without message_stop', async () => {
    const wire = WIRES.Claude!;
    const cut = before(wire.answer, 'event: message_stop');
    expect(await finish(wire.model(replies(() => sseResponse([cut])).fetch))).toBe('stop');
  });

  it('Chat Completions: a finish_reason without [DONE], or [DONE] without a finish_reason', async () => {
    const wire = WIRES['Chat Completions']!;
    const noDone = before(wire.answer, '[DONE]');
    expect(await finish(wire.model(replies(() => sseResponse([noDone])).fetch))).toBe('stop');
    const noReason = wire.answer.replace('"finish_reason":"stop"', '"finish_reason":null');
    expect(await finish(wire.model(replies(() => sseResponse([noReason])).fetch))).toBe('stop');
  });
});

describe('what a cut stream is not', () => {
  const wire = WIRES.Claude!;
  const half = before(wire.call, wire.end.call);

  /** Delivers `half`, then closes cleanly once the request's signal aborts, as some transports do. */
  function closesOnAbort(): typeof globalThis.fetch {
    return (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(half));
          init?.signal?.addEventListener('abort', () => controller.close(), { once: true });
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof globalThis.fetch;
  }

  it('the caller’s abort stays an abort', async () => {
    const abort = new AbortController();
    const result = streamChat({
      model: wire.model(closesOnAbort()),
      messages,
      signal: abort.signal,
    });
    const types: string[] = [];
    for await (const part of result.fullStream) {
      types.push(part.type);
      if (part.type === 'text-delta') abort.abort();
    }
    expect(types).not.toContain('error');
    expect(await result.finishReason).toBe('aborted');
  });

  it('the call’s own timeout stays a TimeoutError', async () => {
    const { clock, advance } = immediateClock();
    const result = streamChat({
      model: wire.model(closesOnAbort()),
      messages,
      timeout: { totalMs: 5_000 },
      deps: { clock },
    });
    const parts = collect(result.fullStream);
    await advance(5_000);
    expect((await parts).at(-1)).toMatchObject({ type: 'error', error: { layer: 'total' } });
    await expect(result.finishReason).rejects.toBeInstanceOf(TimeoutError);
  });

  it.each(CUTS)('%s: says nothing about the provider’s health', async (_kind, cut) => {
    const states: BreakerState[] = [];
    const breakerStore = {
      get: () => states.at(-1),
      set: (_key: string, state: BreakerState) => void states.push(state),
    };
    await generateText({
      model: wire.model(replies(() => cut(half)).fetch),
      messages,
      deps: { breakerStore },
    }).catch(() => {});
    // The breaker counts failures before the first byte only.
    expect(states).toEqual([]);
  });
});

describe('a cut stream and fallbackModels', () => {
  const claude = WIRES.Claude!;
  const chat = WIRES['Chat Completions']!;
  const half = before(claude.answer, claude.end.answer);

  it.each(CUTS)('%s: generateText asks the next model, not the same one', async (_kind, cut) => {
    const first = replies(() => cut(half));
    const second = replies(() => sseResponse([chat.answer]));
    const result = await generateText({
      model: claude.model(first.fetch),
      fallbackModels: [chat.model(second.fetch)],
      messages,
      maxRetries: 2,
    });
    expect(result).toMatchObject({ text: 'It is sunny.', finishReason: 'stop' });
    expect([first.calls(), second.calls()]).toEqual([1, 1]);
  });

  it.each(CUTS)('%s: streamChat asks it too before any content', async (_kind, cut) => {
    const first = replies(() => cut(before(claude.answer, 'event: content_block_start')));
    const second = replies(() => sseResponse([chat.answer]));
    const result = streamChat({
      model: claude.model(first.fetch),
      fallbackModels: [chat.model(second.fetch)],
      messages,
    });
    const parts = await collect(result.fullStream);
    expect(parts.filter((part) => part.type === 'error')).toEqual([]);
    expect(parts.map((part) => (part.type === 'text-delta' ? part.text : '')).join('')).toBe(
      'It is sunny.',
    );
    expect([first.calls(), second.calls()]).toEqual([1, 1]);
  });

  it.each(CUTS)('%s: streamChat keeps it final once content was streamed', async (_kind, cut) => {
    const second = replies(() => sseResponse([chat.answer]));
    const result = streamChat({
      model: claude.model(replies(() => cut(half)).fetch),
      fallbackModels: [chat.model(second.fetch)],
      messages,
    });
    const parts = await collect(result.fullStream);
    expect(parts.at(-1)).toMatchObject({ type: 'error', error: cutError(claude) });
    await expect(result.finishReason).rejects.toBeInstanceOf(NetworkError);
    expect(second.calls()).toBe(0);
  });
});

it('generateObject reports the cut, not an object it could not parse', async () => {
  const wire = WIRES['OpenAI Responses']!;
  const turn = responsesTurn({ text: '{"city":"Ro' });
  await expect(
    generateObject({
      model: wire.model(replies(() => sseResponse([before(turn, wire.end.answer)])).fetch),
      messages,
      schema: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
        additionalProperties: false,
      },
    }),
  ).rejects.toMatchObject(cutError(wire));
});
