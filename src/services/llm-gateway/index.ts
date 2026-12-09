/**
 * llm-gateway: the only way any service talks to an AI model. It implements LlmPort.
 *
 * - Routes each task to an ordered list of models (config/llm.json, switched with LLM_PROFILE).
 * - Falls back to the next model on rate limits, server errors, timeouts or bad output.
 * - Cools down a model that was rate-limited so the next request skips it.
 * - Checks structured output with zod and asks once for a repair.
 * - Logs every attempt to D1 (llm_calls).
 */
import { z } from 'zod';
import type { Env } from '../../core/env';
import { newId } from '../../core/ids';
import { llmConfig, withProfile, type LlmConfig } from './config';
import { PROVIDER_TYPES } from './providers';
import {
  BadOutputError,
  LlmUnavailableError,
  ProviderError,
  type ChatMessage,
  type ChatRequest,
  type ChatResult,
  type LlmPort,
  type LlmUsage,
  type Provider,
  type ToolCall,
  type TranscribeRequest,
  type TranscribeResult,
} from './types';

export * from './types';
export { DEFAULT_PROFILE, LlmConfigSchema, llmConfig, withProfile, type LlmConfig } from './config';
export { PROVIDER_TYPES, type ProviderType } from './providers';
export { runToolLoop, type AgentTool, type ToolLoopResult } from './tool-loop';

/** Builds every provider in config that can run here. One without its key (or binding) is simply skipped. */
export function buildProviders(env: Env, config: LlmConfig = llmConfig): Record<string, Provider> {
  const out: Record<string, Provider> = {};
  for (const [name, settings] of Object.entries(config.providers)) {
    const provider = PROVIDER_TYPES[settings.type](name, settings, env);
    if (provider) out[name] = provider;
  }
  return out;
}

/** Cool-downs live for the life of the isolate, shared by every request it serves. */
const sharedCooldowns = new Map<string, number>();
export function resetLlmCooldowns(): void {
  sharedCooldowns.clear();
}

export interface GatewayDeps {
  db: D1Database;
  providers: Record<string, Provider>;
  config?: LlmConfig;
  /** A profile from config/llm.json (LLM_PROFILE). Empty or "default" = the default models. */
  profile?: string;
  defer?: (p: Promise<unknown>) => void;
  now?: () => Date;
  cooldowns?: Map<string, number>;
}

interface RouteEntry {
  id: string;
  provider: string;
  model: string;
  position: number;
}

const COOLDOWN = {
  rateLimitDefaultMs: 20_000,
  maxMs: 10 * 60_000,
  transientMs: 15_000,
  brokenMs: 10 * 60_000, // bad key, unknown/retired model
};

export class LlmGateway implements LlmPort {
  private config: LlmConfig;
  private cooldowns: Map<string, number>;
  private defer: (p: Promise<unknown>) => void;
  private now: () => Date;

  constructor(private deps: GatewayDeps) {
    this.config = withProfile(deps.config ?? llmConfig, deps.profile);
    this.cooldowns = deps.cooldowns ?? sharedCooldowns;
    this.defer = deps.defer ?? ((p) => void p.catch(() => {}));
    this.now = deps.now ?? (() => new Date());
  }

  async chat<T = unknown>(req: ChatRequest<T>): Promise<ChatResult<T>> {
    const errors: string[] = [];
    let soonest = Infinity;
    for (const entry of this.route(req.task)) {
      const provider = this.deps.providers[entry.provider];
      if (!provider?.chat) continue;
      const until = this.cooldowns.get(entry.id) ?? 0;
      if (until > this.now().getTime()) {
        soonest = Math.min(soonest, until);
        continue;
      }
      const started = Date.now();
      try {
        const result = await this.attemptChat(provider, entry, req);
        this.log(req.task, entry, started, { ok: true, ...result.usage });
        return { text: result.text, toolCalls: result.toolCalls, data: result.data, provider: entry.provider, model: entry.model };
      } catch (err) {
        errors.push(`${entry.id}: ${errMessage(err)}`);
        this.log(req.task, entry, started, { ok: false, error: err });
        const cooled = this.coolDown(entry, err);
        if (cooled) soonest = Math.min(soonest, cooled);
      }
    }
    throw this.unavailable(req.task, errors, soonest);
  }

  async transcribe(req: TranscribeRequest, task = 'transcribe'): Promise<TranscribeResult> {
    const errors: string[] = [];
    let soonest = Infinity;
    for (const entry of this.route(task)) {
      const provider = this.deps.providers[entry.provider];
      if (!provider?.transcribe) continue;
      const until = this.cooldowns.get(entry.id) ?? 0;
      if (until > this.now().getTime()) {
        soonest = Math.min(soonest, until);
        continue;
      }
      const started = Date.now();
      try {
        const out = await provider.transcribe({
          model: entry.model,
          audio: req.audio,
          mime: req.mime,
          language: req.language,
          prompt: req.prompt,
          timestamps: req.timestamps,
          timeoutMs: this.config.providers[entry.provider]?.timeoutMs,
          params: this.config.modelParams[entry.id],
        });
        if (!out.text) throw new BadOutputError('empty transcript');
        if (req.timestamps && !out.words?.length) throw new BadOutputError('no word timestamps');
        this.log(task, entry, started, { ok: true });
        return { ...out, provider: entry.provider, model: entry.model };
      } catch (err) {
        errors.push(`${entry.id}: ${errMessage(err)}`);
        this.log(task, entry, started, { ok: false, error: err });
        const cooled = this.coolDown(entry, err);
        if (cooled) soonest = Math.min(soonest, cooled);
      }
    }
    throw this.unavailable(task, errors, soonest);
  }

  /** Usage since a time, for reports: attempts, failed attempts, and answers that needed a fallback model. */
  async usage(since: Date): Promise<LlmUsage> {
    const row = await this.deps.db
      .prepare(
        `SELECT COUNT(*) AS calls,
                COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failed,
                COALESCE(SUM(CASE WHEN ok = 1 AND position > 0 THEN 1 ELSE 0 END), 0) AS fallbacks,
                COALESCE(SUM(CASE WHEN status = 429 THEN 1 ELSE 0 END), 0) AS rate_limited
         FROM llm_calls WHERE created_at >= ?`,
      )
      .bind(since.toISOString())
      .first<{ calls: number; failed: number; fallbacks: number; rate_limited: number }>();
    return { calls: row?.calls ?? 0, failed: row?.failed ?? 0, fallbacks: row?.fallbacks ?? 0, rateLimited: row?.rate_limited ?? 0 };
  }

  /** The configured models for a task, in order. */
  route(task: string): RouteEntry[] {
    const list = this.config.tasks[task];
    if (!list) throw new Error(`No models configured for LLM task "${task}" in config/llm.json`);
    return list.map((id, position) => {
      const i = id.indexOf(':');
      return { id, provider: id.slice(0, i), model: id.slice(i + 1), position };
    });
  }

  private async attemptChat<T>(
    provider: Provider,
    entry: RouteEntry,
    req: ChatRequest<T>,
  ): Promise<{ text: string; toolCalls: ToolCall[]; data?: T; usage?: { promptTokens?: number; completionTokens?: number } }> {
    const jsonSchema = req.schema ? stripMeta(z.toJSONSchema(req.schema, { io: 'input' }) as Record<string, unknown>) : undefined;
    const messages: ChatMessage[] = jsonSchema
      ? [...req.messages, { role: 'system', content: `Reply with only one JSON object (no prose, no code fences) matching this JSON Schema:\n${JSON.stringify(jsonSchema)}` }]
      : [...req.messages];

    for (let round = 0; round < 2; round++) {
      const out = await provider.chat!({
        model: entry.model,
        messages,
        tools: req.tools,
        toolChoice: req.toolChoice,
        json: jsonSchema ? { name: 'reply', schema: jsonSchema } : undefined,
        temperature: req.temperature ?? this.config.defaults.temperature,
        maxTokens: req.maxTokens ?? this.config.defaults.maxTokens,
        params: this.config.modelParams[entry.id],
        timeoutMs: this.config.providers[entry.provider]?.timeoutMs,
      });

      const toolCalls = out.toolCalls.map((c): ToolCall => {
        try {
          return { id: c.id, name: c.name, args: c.argsText.trim() ? JSON.parse(c.argsText) : {} };
        } catch {
          throw new BadOutputError(`tool call ${c.name} had invalid JSON arguments`);
        }
      });
      if (toolCalls.length || !req.schema) {
        if (!toolCalls.length && !out.text.trim()) throw new BadOutputError('empty reply');
        return { text: out.text, toolCalls, usage: out.usage };
      }

      const parsed = parseJsonLoose(out.text);
      const checked = parsed === undefined ? undefined : req.schema.safeParse(parsed);
      if (checked?.success) return { text: out.text, toolCalls: [], data: checked.data, usage: out.usage };

      const problem = checked ? z.prettifyError(checked.error) : 'the reply was not valid JSON';
      if (round === 1) throw new BadOutputError(`schema check failed after repair: ${problem.slice(0, 200)}`);
      messages.push(
        { role: 'assistant', content: out.text },
        { role: 'user', content: `That reply did not match the schema:\n${problem}\nReply again with only the corrected JSON object.` },
      );
    }
    throw new BadOutputError('unreachable');
  }

  /** Puts a model on cool-down after errors that will likely repeat. Returns when it may be tried again. */
  private coolDown(entry: RouteEntry, err: unknown): number | undefined {
    if (!(err instanceof ProviderError)) return undefined; // bad output: try the next model, no cool-down
    const now = this.now().getTime();
    let ms: number;
    if (err.status === 429) ms = Math.min(err.retryAfterMs ?? COOLDOWN.rateLimitDefaultMs, COOLDOWN.maxMs);
    else if (err.status === undefined || err.status >= 500) ms = COOLDOWN.transientMs;
    else if (err.status === 401 || err.status === 403 || err.status === 404) ms = COOLDOWN.brokenMs;
    else return undefined; // other 4xx (e.g. this request's shape): don't punish other requests
    const until = now + ms;
    this.cooldowns.set(entry.id, until);
    return until;
  }

  private unavailable(task: string, errors: string[], soonest: number): LlmUnavailableError {
    const retryAfterMs = Number.isFinite(soonest) ? Math.max(1000, soonest - this.now().getTime()) : 30_000;
    const detail = errors.length ? errors.join(' | ') : 'no provider configured or all cooling down';
    return new LlmUnavailableError(`No model available for "${task}": ${detail}`, retryAfterMs);
  }

  private log(
    task: string,
    entry: RouteEntry,
    started: number,
    r: { ok: boolean; error?: unknown; promptTokens?: number; completionTokens?: number },
  ): void {
    const status = r.error instanceof ProviderError ? (r.error.status ?? null) : null;
    const write = this.deps.db
      .prepare(
        `INSERT INTO llm_calls (id, task, provider, model, ok, status, error, prompt_tokens, completion_tokens, latency_ms, position, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        newId('llm'),
        task,
        entry.provider,
        entry.model,
        r.ok ? 1 : 0,
        status,
        r.error ? errMessage(r.error).slice(0, 300) : null,
        r.promptTokens ?? null,
        r.completionTokens ?? null,
        Date.now() - started,
        entry.position,
        this.now().toISOString(),
      )
      .run();
    this.defer(write.catch((e) => console.error('llm_calls log failed', e)));
  }
}

/** Accepts plain JSON, JSON in a code fence, or JSON with stray text around one object. */
export function parseJsonLoose(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(t);
  } catch {
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(t.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

export function stripMeta(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = schema;
  return rest;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
