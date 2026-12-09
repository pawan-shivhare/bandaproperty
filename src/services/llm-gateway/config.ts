/**
 * config/llm.json, checked at startup (and by every test run):
 *
 * - providers: how to reach each API; the key comes from the secret named by keyEnv.
 * - tasks:     the default models for each task, tried in order ("provider:model").
 * - profiles:  named switches. A profile lists only the tasks it changes; the rest keep the
 *              default models. LLM_PROFILE (a wrangler var) picks one; empty or "default" = none.
 */
import { z } from 'zod';
import llmFile from '../../../config/llm.json';
import { PROVIDER_TYPES, type ProviderType } from './providers';

export const DEFAULT_PROFILE = 'default';

const ModelList = z.array(z.string().regex(/^[\w-]+:.+$/, 'write models as "provider:model"')).min(1);

const ProviderConfigSchema = z.object({
  type: z.enum(Object.keys(PROVIDER_TYPES) as [ProviderType, ...ProviderType[]]),
  baseUrl: z.url().optional(),
  keyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'keyEnv is the NAME of a secret, like GROQ_API_KEY').optional(),
  timeoutMs: z.number().int().positive().optional(),
  structured: z.enum(['json_schema', 'json_object', 'none']).optional(),
  /** How speech-to-text is called: /audio/transcriptions (Whisper-style, default) or an audio-capable chat model. */
  audio: z.enum(['transcriptions', 'chat']).optional(),
});

export const LlmConfigSchema = z
  .object({
    providers: z.record(z.string().regex(/^[\w-]+$/), ProviderConfigSchema),
    defaults: z.object({ temperature: z.number(), maxTokens: z.number().int().positive() }),
    tasks: z.record(z.string(), ModelList),
    profiles: z.record(z.string(), z.record(z.string(), ModelList)).optional(),
    modelParams: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  })
  .superRefine((c, ctx) => {
    const known = (id: string, path: (string | number)[]) => {
      const provider = id.slice(0, id.indexOf(':'));
      if (!c.providers[provider]) ctx.addIssue({ code: 'custom', path, message: `"${id}" uses provider "${provider}", which is not in providers` });
    };
    for (const [task, list] of Object.entries(c.tasks)) list.forEach((id, i) => known(id, ['tasks', task, i]));
    for (const [name, routes] of Object.entries(c.profiles ?? {})) {
      if (name === DEFAULT_PROFILE) ctx.addIssue({ code: 'custom', path: ['profiles', name], message: `"${DEFAULT_PROFILE}" is the name for "tasks"; pick another profile name` });
      for (const [task, list] of Object.entries(routes)) {
        if (!c.tasks[task]) ctx.addIssue({ code: 'custom', path: ['profiles', name, task], message: `profile "${name}" changes "${task}", which is not a task` });
        list.forEach((id, i) => known(id, ['profiles', name, task, i]));
      }
    }
    for (const id of Object.keys(c.modelParams)) known(id, ['modelParams', id]);
  });

export type LlmConfig = z.infer<typeof LlmConfigSchema>;

export const llmConfig: LlmConfig = LlmConfigSchema.parse(llmFile);

/** The config with a profile's models swapped in. An unknown profile keeps the default models (and says so in the logs). */
export function withProfile(config: LlmConfig, profile?: string): LlmConfig {
  const name = profile?.trim();
  if (!name || name === DEFAULT_PROFILE) return config;
  const changes = config.profiles?.[name];
  if (!changes) {
    console.error(`LLM_PROFILE "${name}" is not in config/llm.json profiles; using the default models`);
    return config;
  }
  return { ...config, tasks: { ...config.tasks, ...changes } };
}
