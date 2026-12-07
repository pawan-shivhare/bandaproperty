import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LlmGateway, LlmUnavailableError, ProviderError, runToolLoop, type LlmConfig } from '../src/services/llm-gateway';
import { OpenAICompatibleProvider } from '../src/services/llm-gateway/providers/openai-compatible';
import { call, Clock, say, ScriptedProvider } from './helpers';

const config: LlmConfig = {
  providers: {
    a: { type: 'openai-compatible', baseUrl: 'https://a.example/v1', keyEnv: 'A' },
    b: { type: 'openai-compatible', baseUrl: 'https://b.example/v1', keyEnv: 'B' },
  },
  defaults: { temperature: 0.2, maxTokens: 200 },
  tasks: { chat: ['a:model-1', 'b:model-2'], logged: ['a:model-1', 'b:model-2'], transcribe: ['a:whisper', 'b:whisper'] },
  modelParams: { 'a:model-1': { reasoning_effort: 'low' } },
};

function gateway(a: ScriptedProvider, b: ScriptedProvider, clock = new Clock()) {
  const logs: Promise<unknown>[] = [];
  const llm = new LlmGateway({ db: env.DB, providers: { a, b }, config, now: clock.now, cooldowns: new Map(), defer: (p) => logs.push(p) });
  return { llm, clock, logs };
}

describe('llm gateway', () => {
  it('uses the first model and passes per-model params', async () => {
    const a = new ScriptedProvider([say('namaste')]);
    const { llm } = gateway(a, new ScriptedProvider());
    const res = await llm.chat({ task: 'chat', messages: [{ role: 'user', content: 'hi' }] });
    expect(res).toMatchObject({ text: 'namaste', provider: 'a', model: 'model-1' });
    expect(a.calls[0]).toMatchObject({ model: 'model-1', temperature: 0.2, maxTokens: 200, params: { reasoning_effort: 'low' } });
  });

  it('falls back on 429 and skips the rate-limited model until retry-after passes', async () => {
    const a = new ScriptedProvider([new ProviderError('rate limited', 429, 30_000), say('a again')]);
    const b = new ScriptedProvider([say('from b'), say('b second')]);
    const { llm, clock } = gateway(a, b);
    expect((await llm.chat({ task: 'chat', messages: [] })).provider).toBe('b');
    expect((await llm.chat({ task: 'chat', messages: [] })).text).toBe('b second'); // a still cooling down
    expect(a.calls).toHaveLength(1);
    clock.advance(31_000);
    expect((await llm.chat({ task: 'chat', messages: [] })).text).toBe('a again');
  });

  it('falls back on server errors and timeouts', async () => {
    const a = new ScriptedProvider([new ProviderError('timed out')]);
    const b = new ScriptedProvider([say('ok')]);
    expect((await gateway(a, b).llm.chat({ task: 'chat', messages: [] })).provider).toBe('b');
  });

  it('throws LlmUnavailable with a retry time when every model fails', async () => {
    const a = new ScriptedProvider([new ProviderError('busy', 429, 12_000)]);
    const b = new ScriptedProvider([new ProviderError('down', 503)]);
    const err = await gateway(a, b).llm.chat({ task: 'chat', messages: [] }).catch((e) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect(err.retryAfterMs).toBe(12_000);
  });

  it('checks structured output, asks once for a repair, then moves on', async () => {
    const schema = z.object({ caption: z.string().min(3) });
    const a = new ScriptedProvider([say('not json'), say('```json\n{"caption": "Medical Line plot"}\n```')]);
    const { llm } = gateway(a, new ScriptedProvider());
    const res = await llm.chat({ task: 'chat', messages: [{ role: 'user', content: 'caption' }], schema });
    expect(res.data).toEqual({ caption: 'Medical Line plot' });
    expect(a.calls[0]!.json?.schema).toMatchObject({ type: 'object' });
    expect(JSON.stringify(a.calls[1]!.messages.at(-1))).toContain('did not match the schema');

    const bad = new ScriptedProvider([say('{"caption": 1}'), say('{"caption": 2}')]);
    const b = new ScriptedProvider([say('{"caption": "from b"}')]);
    expect((await gateway(bad, b).llm.chat({ task: 'chat', messages: [], schema })).data).toEqual({ caption: 'from b' });
  });

  it('logs every attempt to llm_calls', async () => {
    const a = new ScriptedProvider([new ProviderError('busy', 429)]);
    const b = new ScriptedProvider([{ text: 'ok', toolCalls: [], usage: { promptTokens: 10, completionTokens: 2 } }]);
    const { llm, logs } = gateway(a, b);
    await llm.chat({ task: 'logged', messages: [] });
    await Promise.all(logs);
    const rows = (await env.DB.prepare(`SELECT provider, ok, status, position, prompt_tokens FROM llm_calls WHERE task = 'logged' ORDER BY position`).all()).results;
    expect(rows).toEqual([
      { provider: 'a', ok: 0, status: 429, position: 0, prompt_tokens: null },
      { provider: 'b', ok: 1, status: null, position: 1, prompt_tokens: 10 },
    ]);
  });

  it('transcribes with fallback', async () => {
    const a = new ScriptedProvider();
    const b = new ScriptedProvider();
    b.transcripts.push('Medical Line wala plot bik gaya');
    const res = await gateway(a, b).llm.transcribe({ audio: new ArrayBuffer(4), mime: 'audio/ogg', language: 'hi' });
    expect(res).toEqual({ text: 'Medical Line wala plot bik gaya', provider: 'b', model: 'whisper' });
  });
});

describe('tool loop', () => {
  it('runs tools, returns argument errors to the model, and stops at maxSteps', async () => {
    const seen: number[] = [];
    const tool = { name: 'add', description: 'adds', input: z.object({ n: z.number() }), run: async (x: { n: number }) => (seen.push(x.n), { total: x.n + 1 }) };
    const a = new ScriptedProvider([call('add', { n: 'two' }), call('add', { n: 2 }), say('total is 3')]);
    const { llm } = gateway(a, new ScriptedProvider());
    const res = await runToolLoop(llm, { task: 'chat', messages: [{ role: 'user', content: 'add' }], tools: [tool], maxSteps: 4 });
    expect(res.reply).toBe('total is 3');
    expect(seen).toEqual([2]);
    const firstToolResult = a.calls[1]!.messages.at(-1)!;
    expect(firstToolResult.role).toBe('tool');
    expect(String(firstToolResult.content)).toContain('Invalid arguments');
    expect(a.calls[0]!.tools![0]!.parameters).toMatchObject({ type: 'object', properties: { n: { type: 'number' } } });

    const loop = new ScriptedProvider([call('add', { n: 1 }), call('add', { n: 1 }), say('forced answer')]);
    const capped = await runToolLoop(gateway(loop, new ScriptedProvider()).llm, { task: 'chat', messages: [], tools: [tool], maxSteps: 2 });
    expect(capped.reply).toBe('forced answer');
    expect(loop.calls[2]!.toolChoice).toBe('none');
  });
});

describe('openai-compatible provider', () => {
  it('speaks the OpenAI wire format and normalises tool calls', async () => {
    let body: any;
    const fetcher = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return Response.json({
        choices: [{ message: { content: null, tool_calls: [{ id: 't1', function: { name: 'get_listing', arguments: '{"ref":"BP-001"}' } }] } }],
        usage: { prompt_tokens: 5, completion_tokens: 3 },
      });
    }) as unknown as typeof fetch;
    const p = new OpenAICompatibleProvider({ name: 'groq', baseUrl: 'https://x/v1', apiKey: 'k', fetch: fetcher });
    const out = await p.chat({
      model: 'm',
      messages: [
        { role: 'assistant', content: null, toolCalls: [{ id: 't0', name: 'search_listings', args: { type: 'plot' } }] },
        { role: 'tool', toolCallId: 't0', content: '[]' },
      ],
      tools: [{ name: 'get_listing', description: 'd', parameters: { type: 'object' } }],
      temperature: 0,
      maxTokens: 10,
    });
    expect(out.toolCalls).toEqual([{ id: 't1', name: 'get_listing', argsText: '{"ref":"BP-001"}' }]);
    expect(body.messages[0].tool_calls[0]).toEqual({ id: 't0', type: 'function', function: { name: 'search_listings', arguments: '{"type":"plot"}' } });
    expect(body.messages[1]).toEqual({ role: 'tool', tool_call_id: 't0', content: '[]' });
    expect(body.tools[0].type).toBe('function');
  });

  it('turns 429 responses into ProviderErrors with retry-after', async () => {
    const fetcher = (async () => new Response('slow down', { status: 429, headers: { 'retry-after': '7' } })) as unknown as typeof fetch;
    const p = new OpenAICompatibleProvider({ name: 'nvidia', baseUrl: 'https://x/v1', apiKey: 'k', fetch: fetcher });
    const err = await p.chat({ model: 'm', messages: [], temperature: 0, maxTokens: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ status: 429, retryAfterMs: 7000 });
  });
});
