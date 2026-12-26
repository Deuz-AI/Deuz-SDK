/**
 * structured-answer-blocks.test.ts (2.6.1) — a Claude reply can hold several text
 * blocks, and a structured answer is the LAST one: an earlier block can be
 * unfinished JSON, or text written around a server tool or a model fallback
 * (Anthropic's structured outputs guide and Claude Opus 5.6 migration guide, read
 * 2026-12-26). Joined, the blocks are not JSON, so the call was sent and billed
 * twice and still failed. Not live-verified.
 */
import { describe, expect, it } from 'vitest';
import { runAgent, streamAgent } from '../src/agent-run';
import { createAnthropic } from '../src/anthropic';
import { createBatchClient } from '../src/batch/client';
import { generateObject, generateText, streamChat, streamObject } from '../src/index';
import type { StreamPart } from '../src/index';
import { fakeAnthropicBatches } from './fixtures/batch-servers';
import { manualClock } from './fixtures/manual-clock';
import { claudeTurn, scriptedFetch } from './fixtures/wire-turns';

const ORDER = {
  type: 'object',
  properties: { id: { type: 'string' } },
  required: ['id'],
} as const;
const UNFINISHED = '{"id":"A-';
const ANSWER = '{"id":"A-17"}';
const messages = [{ role: 'user' as const, content: 'Which order?' }];

function claude(...texts: string[]) {
  const wire = scriptedFetch([claudeTurn(texts.map((text) => ({ type: 'text', text })))]);
  return { model: createAnthropic({ apiKey: 'k', fetch: wire.fetch })('claude-opus-5-6'), wire };
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}

describe('a structured answer in the last of several text blocks', () => {
  it('generateObject reads it, in one request', async () => {
    const { model, wire } = claude(UNFINISHED, ANSWER);
    const { object } = await generateObject({ model, messages, schema: ORDER });
    expect(object).toEqual({ id: 'A-17' });
    expect(wire.bodies).toHaveLength(1);
  });

  it('generateObject keeps the answer when an empty block follows it', async () => {
    const { model } = claude(ANSWER, '');
    const { object } = await generateObject({ model, messages, schema: ORDER });
    expect(object).toEqual({ id: 'A-17' });
  });

  it('streamObject starts its partial object over with the new block', async () => {
    const result = streamObject({
      model: claude(UNFINISHED, ANSWER).model,
      messages,
      schema: ORDER,
    });
    expect((await collect(result.partialObjectStream)).at(-1)).toEqual({ id: 'A-17' });
    expect(await result.object).toEqual({ id: 'A-17' });
  });

  it('runAgent accepts it without asking for a repair', async () => {
    const output = {
      schema: ORDER,
      mode: 'json' as const,
      validate: (value: unknown) => value as { id: string },
    };
    const single = claude(ANSWER);
    await runAgent({ model: single.model, prompt: 'Which order?', output });
    const several = claude(UNFINISHED, ANSWER);
    const result = await runAgent({ model: several.model, prompt: 'Which order?', output });
    expect(result).toMatchObject({ status: 'completed', output: { id: 'A-17' } });
    // As many model calls as an answer in one block takes.
    expect(several.wire.bodies).toHaveLength(single.wire.bodies.length);
  });

  it('streamAgent publishes the array elements of the new block from the start', async () => {
    const element = { validate: (value: unknown) => value as { id: string }, schema: ORDER };
    const stream = streamAgent({
      model: claude('[{"id":"A-1"},{"id":', '[{"id":"A-17"},{"id":"A-18"}]').model,
      prompt: 'Which orders?',
      output: {
        schema: { type: 'array', items: ORDER },
        mode: 'json',
        validate: (value: unknown) => value as { id: string }[],
        element,
      },
    });
    const elements = collect(stream.elementStream);
    expect(await stream.result).toMatchObject({
      status: 'completed',
      output: [{ id: 'A-17' }, { id: 'A-18' }],
    });
    expect((await elements).slice(-2)).toEqual([
      { attempt: 0, index: 0, value: { id: 'A-17' } },
      { attempt: 0, index: 1, value: { id: 'A-18' } },
    ]);
  });

  it('a batch result reads it, and its text keeps every block', async () => {
    const server = fakeAnthropicBatches();
    const batch = createBatchClient({
      model: createAnthropic({ apiKey: 'k', fetch: server.fetch })('claude-opus-5-6'),
      deps: { clock: manualClock(0).clock },
    });
    const job = await batch.submit([{ id: 'order', prompt: 'Which order?', schema: ORDER }]);
    server.finish(job.id, {
      order: {
        type: 'succeeded',
        message: {
          content: [UNFINISHED, ANSWER].map((text) => ({ type: 'text', text })),
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    });
    const [result] = await batch.collect(job);
    expect(result!.error).toBeUndefined();
    expect(result).toMatchObject({ object: { id: 'A-17' }, text: UNFINISHED + ANSWER });
  });
});

describe('plain text in several blocks', () => {
  it('is all of them, and a later block names itself on its deltas', async () => {
    const texts = ['Let me look. ', 'It shipped.'];
    expect((await generateText({ model: claude(...texts).model, messages })).text).toBe(
      'Let me look. It shipped.',
    );
    const parts = await collect<StreamPart>(
      streamChat({ model: claude(...texts).model, messages }).fullStream,
    );
    expect(parts.filter((part) => part.type === 'text-delta')).toEqual([
      { type: 'text-delta', text: 'Let me look. ' },
      { type: 'text-delta', text: 'It shipped.', id: '1' },
    ]);
  });
});
