// Agent eval: real model calls, so it is separate from `npm test`.
// Keys come from the environment or .dev.vars, for every keyEnv in config/llm.json.
//   npm run eval                                   models from the active profile (LLM_PROFILE, default "default")
//   LLM_PROFILE=nvidia-first npm run eval          a profile's buyer-chat models
//   EVAL_MODELS="groq:openai/gpt-oss-120b,nvidia:openai/gpt-oss-120b" EVAL_LIMIT=10 npm run eval
import { existsSync, readFileSync } from 'node:fs';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

function devVars(): Record<string, string> {
  if (!existsSync('.dev.vars')) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync('.dev.vars', 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*"?([^"\n]*)"?\s*$/.exec(line);
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

export default defineConfig(async () => {
  const vars = { ...devVars(), ...process.env };
  const pick = (k: string) => (vars[k] ? { [k]: vars[k]! } : {});
  const llm = JSON.parse(readFileSync('config/llm.json', 'utf8')) as { providers: Record<string, { keyEnv?: string }> };
  const keys = Object.values(llm.providers).flatMap((p) => (p.keyEnv ? [p.keyEnv] : []));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc', environment: 'test' },
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: await readD1Migrations('./migrations'),
            ...Object.assign({}, ...keys.map(pick)),
            ...pick('LLM_PROFILE'),
            EVAL_MODELS: vars.EVAL_MODELS ?? '',
            EVAL_LIMIT: vars.EVAL_LIMIT ?? '',
          },
        },
      }),
    ],
    test: { include: ['eval/**/*.eval.ts'], setupFiles: ['./test/setup.ts'], testTimeout: 15 * 60_000, hookTimeout: 60_000 },
  };
});
