/**
 * silent-thinking.test.ts (2.6.2): a model that thinks without showing it.
 *
 * Claude 5.x omits its thinking by default and OpenAI returns none unless a
 * summary was asked for, so a hard question can pass a minute with no content on
 * the wire. The stream does say that work has started: Claude opens a
 * `thinking` block, Responses adds a `reasoning` output item. Through 2.6.1
 * neither reached the first-content timer, and the call failed after
 * `timeout.ttftMs` (60 s by default) while the model was still thinking.
 * Claude's `ping` events did not count for `timeout.chunkMs` either. Wire
 * shapes from the official SDK types; not live-verified.
 */
import { describe, expect, it } from 'vitest';
import { streamChat } from '../src/index';
import { createAnthropic } from '../src/anthropic';
import { createOpenAIResponses } from '../src/openai';
import { TimeoutError } from '../src/errors';
import type { StreamChatOptions } from '../src/types/methods';
import type { LanguageModel } from '../src/types/model';
import type { StreamPart } from '../src/types/stream';
import { immediateClock, settleImmediate } from './fixtures/immediate-clock';
import { sseEvents } from './fixtures/sse';

/** A streamed response the test feeds by hand; an abort errors its body, as a real transport does. */
function fedFetch() {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
        init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
          once: true,
        });
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof globalThis.fetch;
  return {
    fetch,
    async send(events: { event?: string; data: unknown }[]) {
      body.enqueue(new TextEncoder().encode(sseEvents(events)));
      await settleImmediate();
    },
    end: () => body.close(),
  };
}

const claudeEvent = (type: string, data: Record<string, unknown> = {}) => ({
  event: type,
  data: { type, ...data },
});
const PING = claudeEvent('ping');
const claudeText = (text: string) =>
  claudeEvent('content_block_delta', { index: 1, delta: { type: 'text_delta', text } });
const CLAUDE_OPEN = [
  claudeEvent('message_start', { message: { usage: { input_tokens: 9, output_tokens: 1 } } }),
  PING,
];
const CLAUDE_END = [
  claudeEvent('message_delta', {
    delta: { stop_reason: 'end_turn' },
    usage: { output_tokens: 40 },
  }),
  claudeEvent('message_stop'),
];

const openaiEvent = (type: string, data: Record<string, unknown> = {}) => ({
  event: type,
  data: { type, ...data },
});

interface Wire {
  /** The stream opened: nothing says yet that the model works on the answer. */
  open: { event: string; data: unknown }[];
  /** Thinking started; its text is omitted. */
  thinking: { event: string; data: unknown }[];
  /** The rest of the turn: the answer "Seven." and the turn's end. */
  rest: { event: string; data: unknown }[];
  model: (fetch: typeof globalThis.fetch) => LanguageModel;
}

const WIRES: Record<string, Wire> = {
  Claude: {
    open: CLAUDE_OPEN,
    thinking: [
      claudeEvent('content_block_start', {
        index: 0,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      }),
    ],
    rest: [
      claudeEvent('content_block_delta', {
        index: 0,
        delta: { type: 'signature_delta', signature: 'sig' },
      }),
      claudeEvent('content_block_stop', { index: 0 }),
      claudeEvent('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
      claudeText('Seven.'),
      claudeEvent('content_block_stop', { index: 1 }),
      ...CLAUDE_END,
    ],
    model: (fetch) => createAnthropic({ apiKey: 'k', fetch })('claude-opus-5-5'),
  },
  'OpenAI Responses': {
    open: [
      openaiEvent('response.created', { response: { status: 'in_progress' } }),
      openaiEvent('response.in_progress', { response: { status: 'in_progress' } }),
    ],
    thinking: [
      openaiEvent('response.output_item.added', {
        output_index: 0,
        item: { type: 'reasoning', id: 'rs_1', summary: [] },
      }),
    ],
    rest: [
      openaiEvent('response.output_item.done', {
        output_index: 0,
        item: { type: 'reasoning', id: 'rs_1', summary: [] },
      }),
      openaiEvent('response.output_text.delta', { item_id: 'msg_1', delta: 'Seven.' }),
      openaiEvent('response.completed', {
        response: { status: 'completed', usage: { input_tokens: 9, output_tokens: 40 } },
      }),
    ],
    model: (fetch) => createOpenAIResponses({ apiKey: 'k', fetch })('gpt-5.4'),
  },
};

/** Starts a call on a hand-fed stream and a clock that moves only when told. */
async function start(wire: Wire, options: Partial<StreamChatOptions> = {}) {
  const net = fedFetch();
  const { clock, advance } = immediateClock();
  const ttft: (number | undefined)[] = [];
  const result = streamChat({
    model: wire.model(net.fetch),
    messages: [{ role: 'user', content: 'How many bridges?' }],
    onUsage: (_usage, meta) => void ttft.push(meta.ttftMs),
    ...options,
    deps: { clock },
  });
  const parts: StreamPart[] = [];
  const read = (async () => {
    for await (const part of result.fullStream) parts.push(part);
  })();
  await settleImmediate();
  return {
    ...net,
    advance,
    result,
    ttft,
    /** The whole answer's text, once the stream ended. */
    text: async () => {
      await read;
      return parts.map((part) => (part.type === 'text-delta' ? part.text : '')).join('');
    },
  };
}

describe.each(Object.entries(WIRES))('%s: thinking the wire does not show', (_name, wire) => {
  it('is not cut off after ttftMs', async () => {
    const call = await start(wire);
    await call.send(wire.open);
    await call.send(wire.thinking);
    await call.advance(200_000);
    await call.send(wire.rest);
    call.end();
    expect(await call.text()).toBe('Seven.');
    expect(await call.result.finishReason).toBe('stop');
    // The time to first content is still measured at the first content.
    expect(call.ttft).toEqual([200_000]);
  });

  it('still ends at the total limit', async () => {
    const call = await start(wire);
    await call.send(wire.open);
    await call.send(wire.thinking);
    await call.advance(300_000);
    await expect(call.result.finishReason).rejects.toMatchObject({
      name: 'TimeoutError',
      layer: 'total',
    });
  });

  it('a stream that only opened is still cut off', async () => {
    const call = await start(wire);
    await call.send(wire.open);
    await call.advance(60_000);
    await expect(call.result.finishReason).rejects.toMatchObject({
      name: 'TimeoutError',
      layer: 'ttft',
    });
  });
});

describe('Claude pings and timeout.chunkMs', () => {
  const wire = WIRES.Claude!;
  const timeout = { chunkMs: 5_000 };
  const firstText = [
    claudeEvent('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
    claudeText('One moment. '),
  ];

  it('a ping shows the connection is alive', async () => {
    const call = await start(wire, { timeout });
    await call.send([...wire.open, ...firstText]);
    for (let i = 0; i < 4; i++) {
      await call.advance(4_000);
      await call.send([PING]);
    }
    await call.send([claudeText('Seven.'), ...CLAUDE_END]);
    call.end();
    expect(await call.text()).toBe('One moment. Seven.');
  });

  it('so does a block that starts', async () => {
    const call = await start(wire, { timeout });
    await call.send([...wire.open, ...firstText]);
    await call.advance(4_000);
    await call.send(wire.thinking);
    await call.advance(4_000);
    await call.send([claudeText('Seven.'), ...CLAUDE_END]);
    call.end();
    expect(await call.text()).toBe('One moment. Seven.');
  });

  it('silence without one still fails', async () => {
    const call = await start(wire, { timeout });
    await call.send([...wire.open, ...firstText, PING]);
    await call.advance(5_000);
    await expect(call.result.finishReason).rejects.toBeInstanceOf(TimeoutError);
    await expect(call.result.usage).rejects.toMatchObject({ layer: 'chunk' });
  });

  it('chunkMs still starts at the first content, not at a ping or a thinking block', async () => {
    const call = await start(wire, { timeout });
    await call.send(wire.open);
    await call.advance(20_000);
    await call.send([...wire.thinking, PING]);
    await call.advance(20_000);
    await call.send(wire.rest);
    call.end();
    expect(await call.text()).toBe('Seven.');
  });

  it('a ping after the end does not time out a finished answer', async () => {
    const call = await start(wire, { timeout });
    await call.send([...wire.open, ...firstText, ...CLAUDE_END, PING]);
    await call.advance(10_000);
    call.end();
    expect(await call.text()).toBe('One moment. ');
    expect(await call.result.finishReason).toBe('stop');
  });
});
