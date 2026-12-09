import type { z } from 'zod';

export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
}

/** OpenAI-style chat message, the one shape every provider adapter converts from. */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[] | null;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

/** A tool as the model sees it: name, description and a JSON Schema for its arguments. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest<T = unknown> {
  /** Routing key from config/llm.json (buyer-chat, owner-intent, captions, ...). */
  task: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  toolChoice?: 'auto' | 'none' | 'required';
  /** When set, the reply must be JSON that passes this schema (checked, repaired once, else next model). */
  schema?: z.ZodType<T>;
  temperature?: number;
  maxTokens?: number;
}

export interface ChatResult<T = unknown> {
  text: string;
  toolCalls: ToolCall[];
  data?: T;
  provider: string;
  model: string;
}

export interface TranscribeRequest {
  audio: ArrayBuffer;
  mime: string;
  /** ISO 639-1 code; "hi" for Hindi voice notes. */
  language?: string;
  /** Vocabulary hint: place names, "lakh", listing refs. */
  prompt?: string;
  /** Also return word timings and the clip length (for video captions). */
  timestamps?: boolean;
}

export interface Word {
  word: string;
  start: number;
  end: number;
}

export interface Segment {
  start: number;
  end: number;
  text: string;
}

export interface TranscribeResult {
  text: string;
  provider: string;
  model: string;
  words?: Word[];
  segments?: Segment[];
  /** Seconds. */
  duration?: number;
}

export interface ProviderTranscribeInput {
  model: string;
  audio: ArrayBuffer;
  mime: string;
  language?: string;
  prompt?: string;
  timeoutMs?: number;
  timestamps?: boolean;
  /** Extra API fields for this model (config/llm.json modelParams). */
  params?: Record<string, unknown>;
}

export interface ProviderTranscribeOutput {
  text: string;
  words?: Word[];
  segments?: Segment[];
  duration?: number;
}

// ── The LLM port: the only AI interface the rest of the app sees ──────────────

export interface LlmUsage {
  calls: number;
  failed: number;
  fallbacks: number;
  rateLimited: number;
}

/**
 * Every service talks to AI through this port and nothing else. LlmGateway implements it
 * (task routing over the providers in config/llm.json). Anything else that implements it
 * (another gateway, an external proxy, a test fake) plugs in with createApp(env, { llm }).
 */
export interface LlmPort {
  chat<T = unknown>(req: ChatRequest<T>): Promise<ChatResult<T>>;
  transcribe(req: TranscribeRequest, task?: string): Promise<TranscribeResult>;
  usage(since: Date): Promise<LlmUsage>;
}

// ── What a provider adapter implements ────────────────────────────────────────

export interface ProviderChatInput {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  toolChoice?: 'auto' | 'none' | 'required';
  json?: { name: string; schema: Record<string, unknown> };
  temperature: number;
  maxTokens: number;
  params?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface ProviderChatOutput {
  text: string;
  toolCalls: { id: string; name: string; argsText: string }[];
  usage?: { promptTokens?: number; completionTokens?: number };
}

export interface ChatProvider {
  chat(input: ProviderChatInput): Promise<ProviderChatOutput>;
}

export interface TranscribeProvider {
  transcribe(input: ProviderTranscribeInput): Promise<ProviderTranscribeOutput>;
}

export type Provider = Partial<ChatProvider & TranscribeProvider>;

/** A provider call failed. status is undefined for network errors and timeouts. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

/** The model answered but not in a usable shape (bad JSON, schema mismatch, broken tool arguments). */
export class BadOutputError extends Error {}

/** Every model for the task failed or is cooling down. The caller can retry after retryAfterMs. */
export class LlmUnavailableError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}
