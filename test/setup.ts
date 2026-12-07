import { applyD1Migrations, env } from 'cloudflare:test';
import { beforeEach } from 'vitest';
import { resetLlmCooldowns } from '../src/services/llm-gateway';

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

beforeEach(() => resetLlmCooldowns());
