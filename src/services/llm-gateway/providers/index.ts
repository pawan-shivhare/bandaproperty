/**
 * Provider registry: how each provider `type` in config/llm.json becomes an adapter.
 *
 * - Another OpenAI-compatible API (or a self-hosted gateway/proxy) needs only a config entry.
 * - A different kind of API needs one adapter file in this folder and one line in this table.
 */
import type { Env } from '../../../core/env';
import type { Provider } from '../types';
import { OpenAICompatibleProvider } from './openai-compatible';
import { WorkersAiProvider } from './workers-ai';

/** A provider's settings from config/llm.json (never the key itself: keyEnv names the secret). */
export interface ProviderSettings {
  baseUrl?: string;
  keyEnv?: string;
  timeoutMs?: number;
  structured?: 'json_schema' | 'json_object' | 'none';
  audio?: 'transcriptions' | 'chat';
}

/** Builds an adapter, or returns null when it cannot run here (its key or binding is not set). */
type ProviderFactory = (name: string, settings: ProviderSettings, env: Env) => Provider | null;

export const PROVIDER_TYPES = {
  /** Groq, NVIDIA, and any other /chat/completions API. Without keyEnv no key is sent (a local or self-hosted gateway). */
  'openai-compatible': (name, s, env) => {
    if (!s.baseUrl) return null;
    const apiKey = s.keyEnv ? readSecret(env, s.keyEnv) : undefined;
    if (s.keyEnv && !apiKey) return null;
    return new OpenAICompatibleProvider({ name, baseUrl: s.baseUrl, apiKey, structured: s.structured, audio: s.audio, timeoutMs: s.timeoutMs });
  },
  /** Cloudflare Workers AI binding: the free speech-to-text fallback. */
  'workers-ai': (_name, _s, env) => (env.AI ? new WorkersAiProvider(env.AI) : null),
} satisfies Record<string, ProviderFactory>;

export type ProviderType = keyof typeof PROVIDER_TYPES;

function readSecret(env: Env, name: string): string | undefined {
  const value = (env as unknown as Record<string, unknown>)[name];
  return typeof value === 'string' && value ? value : undefined;
}
