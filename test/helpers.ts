/** Fakes for the outside world: WhatsApp and LLM providers. */
import { env } from 'cloudflare:test';
import { createApp, type App } from '../src/app';
import type { ProviderChatInput, ProviderChatOutput, Provider } from '../src/services/llm-gateway';
import type { InboundMessage, Outbound, WhatsAppPort } from '../src/services/messaging';

export class FakeWhatsApp implements WhatsAppPort {
  sent: { to: string; msg: Outbound }[] = [];
  templates: { to: string; name: string; params: string[]; buttons?: string[] }[] = [];
  read: string[] = [];
  files = new Map<string, { body: ArrayBuffer; mime: string }>();
  private n = 0;

  async send(to: string, msg: Outbound) {
    this.sent.push({ to, msg });
    return { id: `wamid.out${++this.n}` };
  }
  async sendTemplate(to: string, name: string, _language: string, params: string[], buttons?: string[]) {
    this.templates.push({ to, name, params, ...(buttons?.length ? { buttons } : {}) });
    return { id: `wamid.tpl${++this.n}` };
  }
  async markRead(id: string) {
    this.read.push(id);
  }
  async download(mediaId: string) {
    const f = this.files.get(mediaId);
    if (!f) throw new Error(`no fake media ${mediaId}`);
    return f;
  }
  textsTo(to: string): string[] {
    return this.sent.filter((s) => s.to === to).map((s) => ('body' in s.msg ? s.msg.body : `[${s.msg.kind}]`));
  }
}

type Step = ProviderChatOutput | Error | ((input: ProviderChatInput) => ProviderChatOutput);

/** An LLM provider that replays a script, one step per chat() call. */
export class ScriptedProvider implements Provider {
  calls: ProviderChatInput[] = [];
  transcripts: string[] = [];
  constructor(private steps: Step[] = []) {}

  push(...steps: Step[]): this {
    this.steps.push(...steps);
    return this;
  }
  async chat(input: ProviderChatInput): Promise<ProviderChatOutput> {
    this.calls.push(input);
    const step = this.steps.shift();
    if (!step) throw new Error('ScriptedProvider: script exhausted');
    if (step instanceof Error) throw step;
    return typeof step === 'function' ? step(input) : step;
  }
  async transcribe(): Promise<{ text: string }> {
    const t = this.transcripts.shift();
    if (t === undefined) throw new Error('ScriptedProvider: no transcript');
    return { text: t };
  }
}

export const say = (text: string): ProviderChatOutput => ({ text, toolCalls: [] });
export const call = (name: string, args: unknown, id = `call_${name}`): ProviderChatOutput => ({
  text: '',
  toolCalls: [{ id, name, argsText: JSON.stringify(args) }],
});

export class Clock {
  constructor(public t = Date.parse('2026-12-07T10:00:00Z')) {}
  now = () => new Date(this.t);
  advance(ms: number) {
    this.t += ms;
  }
}

/** An app wired to fakes. settle() waits for background work (event deliveries, logs). */
export function testApp(opts: { groq?: ScriptedProvider; nvidia?: ScriptedProvider; wa?: FakeWhatsApp; clock?: Clock } = {}) {
  const pending: Promise<unknown>[] = [];
  const wa = opts.wa ?? new FakeWhatsApp();
  const clock = opts.clock ?? new Clock();
  const providers: Record<string, Provider> = {};
  if (opts.groq) providers.groq = opts.groq;
  if (opts.nvidia) providers.nvidia = opts.nvidia;
  const modes: { phone: string; mode: string }[] = [];
  const app: App = createApp(env, {
    defer: (p) => pending.push(p.catch(() => {})),
    now: clock.now,
    wa,
    llmProviders: providers,
    conversations: { setMode: async (phone, mode) => void modes.push({ phone, mode }) },
  });
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  return { app, wa, clock, settle, modes };
}

let seq = 0;
export function msg(from: string, partial: Partial<InboundMessage> & { text?: string }, at = Date.now()): InboundMessage {
  return { kind: 'message', id: `wamid.in${++seq}`, from, at, type: 'text', ...partial };
}
