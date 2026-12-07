// Agent eval: real Groq/NVIDIA calls, so it is separate from `npm test`.
//   GROQ_API_KEY=... NVIDIA_API_KEY=... npm run eval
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
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc', environment: 'test' },
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: await readD1Migrations('./migrations'),
            ...pick('GROQ_API_KEY'),
            ...pick('NVIDIA_API_KEY'),
            EVAL_MODELS: vars.EVAL_MODELS ?? '',
            EVAL_LIMIT: vars.EVAL_LIMIT ?? '',
          },
        },
      }),
    ],
    test: { include: ['eval/**/*.eval.ts'], setupFiles: ['./test/setup.ts'], testTimeout: 15 * 60_000, hookTimeout: 60_000 },
  };
});
