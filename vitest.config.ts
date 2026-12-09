import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc', environment: 'test' },
        remoteBindings: false,
        // Blank the LLM keys a local .dev.vars may hold, so tests never call a real provider.
        miniflare: { bindings: { TEST_MIGRATIONS: migrations, GROQ_API_KEY: '', NVIDIA_API_KEY: '', ADMIN_TOKEN: 'test-admin-token' } },
      }),
    ],
    test: {
      setupFiles: ['./test/setup.ts'],
    },
  };
});
