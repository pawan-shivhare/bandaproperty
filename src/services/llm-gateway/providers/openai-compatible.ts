/**
 * One adapter for every OpenAI-compatible API (Groq, NVIDIA, and later any other),
 * including a self-hosted gateway or proxy in front of other models. Plain fetch, no SDK.
 */
import { BadOutputError, ProviderError, type ChatMessage, type ChatProvider, type ProviderChatInput, type ProviderChatOutput, type ProviderTranscribeInput, type ProviderTranscribeOutput, type TranscribeProvider } from '../types';

export interface OpenAICompatibleOptions {
  name: string;
  baseUrl: string;
  /** Omitted for a gateway that needs no key. */
  apiKey?: string;
  /** How the API accepts structured output: a full JSON Schema, plain JSON mode, or neither. */
  structured?: 'json_schema' | 'json_object' | 'none';
  /** Speech-to-text via /audio/transcriptions (default) or by sending the audio to a chat model. */
  audio?: 'transcriptions' | 'chat';
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class OpenAICompatibleProvider implements ChatProvider, TranscribeProvider {
  private fetcher: typeof fetch;

  constructor(private opts: OpenAICompatibleOptions) {
    this.fetcher = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  async chat(input: ProviderChatInput): Promise<ProviderChatOutput> {
    const body: Record<string, unknown> = {
      model: input.model,
      messages: input.messages.map(toWire),
      temperature: input.temperature,
      max_tokens: input.maxTokens,
      ...input.params,
    };
    if (input.tools?.length) {
      body.tools = input.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
      body.tool_choice = input.toolChoice ?? 'auto';
    } else if (input.json) {
      const mode = this.opts.structured ?? 'json_object';
      if (mode === 'json_schema') {
        body.response_format = { type: 'json_schema', json_schema: { name: input.json.name, schema: input.json.schema, strict: false } };
      } else if (mode === 'json_object') {
        body.response_format = { type: 'json_object' };
      }
    }

    const res = await this.post('/chat/completions', JSON.stringify(body), { 'content-type': 'application/json' }, input.timeoutMs);
    const data = (await res.json()) as WireResponse;
    const message = data.choices?.[0]?.message;
    if (!message) throw new ProviderError(`${this.opts.name}: response had no message`, 502);
    return {
      text: typeof message.content === 'string' ? message.content : '',
      toolCalls: (message.tool_calls ?? []).map((tc, i) => ({
        id: tc.id ?? `call_${i}`,
        name: tc.function?.name ?? '',
        argsText: tc.function?.arguments ?? '{}',
      })),
      usage: { promptTokens: data.usage?.prompt_tokens, completionTokens: data.usage?.completion_tokens },
    };
  }

  async transcribe(input: ProviderTranscribeInput): Promise<ProviderTranscribeOutput> {
    if (this.opts.audio === 'chat') return this.transcribeByChat(input);
    const form = new FormData();
    const type = input.mime.split(';')[0]!;
    const ext = type.startsWith('video/') ? 'mp4' : type.includes('ogg') ? 'ogg' : type.includes('mpeg') ? 'mp3' : type.includes('mp4') ? 'm4a' : 'wav';
    form.append('file', new Blob([input.audio], { type }), `${type.startsWith('video/') ? 'clip' : 'voice'}.${ext}`);
    form.append('model', input.model);
    form.append('response_format', input.timestamps ? 'verbose_json' : 'json');
    if (input.timestamps) {
      form.append('timestamp_granularities[]', 'word');
      form.append('timestamp_granularities[]', 'segment');
    }
    form.append('temperature', '0');
    if (input.language) form.append('language', input.language);
    if (input.prompt) form.append('prompt', input.prompt);
    const res = await this.post('/audio/transcriptions', form, {}, input.timeoutMs);
    const data = (await res.json()) as {
      text?: string;
      duration?: number;
      words?: { word: string; start: number; end: number }[];
      segments?: { start: number; end: number; text: string }[];
    };
    const out: ProviderTranscribeOutput = { text: (data.text ?? '').trim() };
    if (input.timestamps) {
      out.words = (data.words ?? []).map((w) => ({ word: w.word.trim(), start: w.start, end: w.end })).filter((w) => w.word);
      out.segments = (data.segments ?? []).map((s) => ({ start: s.start, end: s.end, text: s.text.trim() }));
      if (typeof data.duration === 'number') out.duration = data.duration;
    }
    return out;
  }

  /**
   * Audio-capable chat models (e.g. NVIDIA's Nemotron omni): the audio goes in as a data URL and the
   * model writes the transcript. No word timestamps, so Shorts still need a Whisper-style provider.
   */
  private async transcribeByChat(input: ProviderTranscribeInput): Promise<ProviderTranscribeOutput> {
    if (input.timestamps) throw new BadOutputError('no word timestamps from a chat model'); // next provider, no API call
    const mime = input.mime.split(';')[0]!.trim() || 'audio/ogg';
    const audioUrl = `data:${mime};base64,${Buffer.from(input.audio).toString('base64')}`;
    const lang = input.language === 'hi' ? ' The speaker talks Hindi or Hinglish: write it in Latin script (Hinglish), as spoken.' : '';
    const hint = input.prompt ? ` Words that may appear: ${input.prompt}` : '';
    const body = {
      model: input.model,
      temperature: 0,
      max_tokens: 2000,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: `Transcribe this audio exactly. Output only the transcript, nothing else.${lang}${hint}` },
            { type: 'audio_url', audio_url: { url: audioUrl } },
          ],
        },
      ],
      ...input.params,
    };
    const res = await this.post('/chat/completions', JSON.stringify(body), { 'content-type': 'application/json' }, input.timeoutMs);
    const data = (await res.json()) as WireResponse;
    const text = data.choices?.[0]?.message?.content;
    return { text: typeof text === 'string' ? text.trim() : '' };
  }

  private async post(path: string, body: BodyInit, headers: Record<string, string>, timeoutMs?: number): Promise<Response> {
    const url = `${this.opts.baseUrl.replace(/\/$/, '')}${path}`;
    let res: Response;
    try {
      res = await this.fetcher(url, {
        method: 'POST',
        headers: { ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}), accept: 'application/json', ...headers },
        body,
        signal: AbortSignal.timeout(timeoutMs ?? this.opts.timeoutMs ?? 20_000),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      const reason = name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : err instanceof Error ? err.message : String(err);
      throw new ProviderError(`${this.opts.name}: ${reason}`);
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      throw new ProviderError(`${this.opts.name} ${res.status}: ${detail}`, res.status, parseRetryAfter(res.headers.get('retry-after')));
    }
    return res;
  }
}

/** retry-after is seconds or an HTTP date. */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

function toWire(m: ChatMessage): Record<string, unknown> {
  if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content ?? '' };
  if (m.role === 'assistant' && m.toolCalls?.length) {
    return {
      role: 'assistant',
      content: m.content ?? null,
      tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })),
    };
  }
  return { role: m.role, content: m.content ?? '' };
}

interface WireResponse {
  choices?: {
    message?: {
      content?: string | null;
      tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
    };
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}
