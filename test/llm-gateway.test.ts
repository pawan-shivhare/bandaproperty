import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createApp } from '../src/app';
import type { Env } from '../src/core/env';
import {
  buildProviders,
  LlmConfigSchema,
  llmConfig,
  LlmGateway,
  LlmUnavailableError,
  ProviderError,
  runToolLoop,
  withProfile,
  type LlmConfig,
  type LlmPort,
} from '../src/services/llm-gateway';
import { OpenAICompatibleProvider } from '../src/services/llm-gateway/providers/openai-compatible';
import { call, Clock, FakeWhatsApp, say, ScriptedProvider } from './helpers';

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

describe('switching LLMs', () => {
  const switchable: LlmConfig = { ...config, profiles: { 'b-first': { chat: ['b:model-2', 'a:model-1'] } } };
  const make = (profile: string | undefined, a = new ScriptedProvider(), b = new ScriptedProvider()) =>
    new LlmGateway({ db: env.DB, providers: { a, b }, config: switchable, profile, cooldowns: new Map(), defer: () => {} });

  it('LLM_PROFILE swaps in a profile; tasks the profile does not list keep their default models', async () => {
    const a = new ScriptedProvider();
    a.transcripts.push('from a');
    const b = new ScriptedProvider([say('from b')]);
    const llm = make('b-first', a, b);
    expect(llm.route('chat').map((r) => r.id)).toEqual(['b:model-2', 'a:model-1']);
    expect((await llm.chat({ task: 'chat', messages: [] })).provider).toBe('b');
    expect((await llm.transcribe({ audio: new ArrayBuffer(4), mime: 'audio/ogg' })).provider).toBe('a');
    expect(make('default').route('chat')[0]!.id).toBe('a:model-1');
    expect(make('').route('chat')[0]!.id).toBe('a:model-1');
  });

  it('an unknown profile keeps the default models and says so in the logs', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(make('b-frist').route('chat')[0]!.id).toBe('a:model-1');
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('"b-frist"'));
    logged.mockRestore();
  });

  it('rejects config mistakes at startup (and so in every test run, before a deploy)', () => {
    const valid = (c: unknown) => LlmConfigSchema.safeParse(c).success;
    expect(valid(switchable)).toBe(true);
    expect(valid({ ...config, tasks: { chat: ['c:model'] } })).toBe(false); // provider not declared
    expect(valid({ ...config, profiles: { x: { chatt: ['a:model-1'] } } })).toBe(false); // task name typo
    expect(valid({ ...config, profiles: { default: { chat: ['a:model-1'] } } })).toBe(false); // reserved name
    expect(valid({ ...config, providers: { ...config.providers, c: { type: 'some-new-api' } } })).toBe(false); // no adapter registered
    expect(valid({ ...config, providers: { ...config.providers, a: { ...config.providers.a!, keyEnv: 'gsk_live_123' } } })).toBe(false); // a key pasted instead of its name
  });

  it('the shipped config/llm.json profiles only change known tasks', () => {
    for (const name of Object.keys(llmConfig.profiles ?? {})) {
      expect(Object.keys(withProfile(llmConfig, name).tasks)).toEqual(Object.keys(llmConfig.tasks));
    }
  });

  it('builds every provider the config declares: keyed ones once their secret is set, keyless ones (a local gateway) always', () => {
    const cfg: LlmConfig = { ...config, providers: { ...config.providers, local: { type: 'openai-compatible', baseUrl: 'http://localhost:4000/v1' } } };
    expect(Object.keys(buildProviders({ ...env, A: 'key-a' } as unknown as Env, cfg)).sort()).toEqual(['a', 'local']);
  });

  it('createApp takes any LlmPort in place of the gateway, and every service uses it', async () => {
    const asked: string[] = [];
    const port: LlmPort = {
      chat: async (req) => (asked.push(req.task), { text: 'from my port', toolCalls: [], provider: 'mine', model: 'x' }),
      transcribe: async () => ({ text: '', provider: 'mine', model: 'x' }),
      usage: async () => ({ calls: 7, failed: 0, fallbacks: 0, rateLimited: 0 }),
    };
    const app = createApp(env, { llm: port, wa: new FakeWhatsApp() });
    expect(app.llm).toBe(port);
    expect((await app.reports.collect('daily')).ai.calls).toBe(7);
    const res = await runToolLoop(app.llm, { task: 'buyer-chat', messages: [], tools: [], maxSteps: 2 });
    expect(res.reply).toBe('from my port');
    expect(asked).toEqual(['buyer-chat']);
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

  it('sends the key as a Bearer token, and no Authorization header to a keyless gateway', async () => {
    const seen: (string | null)[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get('authorization'));
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    }) as unknown as typeof fetch;
    const input = { model: 'm', messages: [], temperature: 0, maxTokens: 1 };
    await new OpenAICompatibleProvider({ name: 'groq', baseUrl: 'https://x/v1', apiKey: 'k', fetch: fetcher }).chat(input);
    await new OpenAICompatibleProvider({ name: 'local', baseUrl: 'http://localhost:4000/v1', fetch: fetcher }).chat(input);
    expect(seen).toEqual(['Bearer k', null]);
  });

  it('turns 429 responses into ProviderErrors with retry-after', async () => {
    const fetcher = (async () => new Response('slow down', { status: 429, headers: { 'retry-after': '7' } })) as unknown as typeof fetch;
    const p = new OpenAICompatibleProvider({ name: 'nvidia', baseUrl: 'https://x/v1', apiKey: 'k', fetch: fetcher });
    const err = await p.chat({ model: 'm', messages: [], temperature: 0, maxTokens: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ status: 429, retryAfterMs: 7000 });
  });

  it('transcribes through an audio-capable chat model when audio is "chat"', async () => {
    const calls: { url: string; body: any }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string) });
      return Response.json({ choices: [{ message: { content: ' Medical Line wala plot bik gaya \n' } }] });
    }) as unknown as typeof fetch;
    const p = new OpenAICompatibleProvider({ name: 'nvidia', baseUrl: 'https://x/v1', apiKey: 'k', audio: 'chat', fetch: fetcher });
    const audio = new Uint8Array([1, 2, 3]).buffer;
    const out = await p.transcribe({ model: 'omni', audio, mime: 'audio/ogg; codecs=opus', language: 'hi', params: { chat_template_kwargs: { enable_thinking: false } } });
    expect(out.text).toBe('Medical Line wala plot bik gaya');
    expect(calls[0]!.url).toBe('https://x/v1/chat/completions');
    expect(calls[0]!.body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(calls[0]!.body.messages[0].content[1]).toEqual({ type: 'audio_url', audio_url: { url: 'data:audio/ogg;base64,AQID' } });

    // Word timestamps (Shorts) need a Whisper-style provider: no API call, try the next one.
    await expect(p.transcribe({ model: 'omni', audio, mime: 'video/mp4', timestamps: true })).rejects.toThrow('no word timestamps');
    expect(calls).toHaveLength(1);
  });
});
