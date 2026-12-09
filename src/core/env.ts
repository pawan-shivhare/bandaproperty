import type { ConversationDO } from '../services/messaging/conversation-do';

/** Bindings and settings available to the Worker. Secrets are optional so dev can run partially configured. */
export interface Env {
  // Bindings
  DB: D1Database;
  MEDIA: R2Bucket;
  CONVERSATIONS: DurableObjectNamespace<ConversationDO>;
  ASSETS?: Fetcher;
  AI?: Ai;

  // Plain settings (wrangler.jsonc vars)
  ENVIRONMENT: string;
  SITE_URL: string;
  BUSINESS_WHATSAPP: string;
  OWNER_NUMBERS: string;
  DRY_RUN: string;
  GRAPH_API_VERSION: string;
  /** Which model set from config/llm.json profiles to use. Empty or "default" = the default models. */
  LLM_PROFILE?: string;

  // Secrets (wrangler secret put …)
  WA_ACCESS_TOKEN?: string;
  WA_PHONE_NUMBER_ID?: string;
  WA_APP_SECRET?: string;
  WA_VERIFY_TOKEN?: string;
  // LLM keys: whatever secret names config/llm.json gives as keyEnv (these two today).
  GROQ_API_KEY?: string;
  NVIDIA_API_KEY?: string;
  META_PAGE_ID?: string;
  META_PAGE_TOKEN?: string;
  IG_USER_ID?: string;
  META_AD_ACCOUNT_ID?: string;
  META_ADS_TOKEN?: string;
  YT_CLIENT_ID?: string;
  YT_CLIENT_SECRET?: string;
  YT_REFRESH_TOKEN?: string;
  GITHUB_DISPATCH_TOKEN?: string;
  GITHUB_REPO?: string;
  INTERNAL_TOKEN_SECRET?: string;
  /** Opens /admin (marketing dashboard) outside local runs. Without it /admin is a 404. */
  ADMIN_TOKEN?: string;
}

export const isDryRun = (env: Pick<Env, 'DRY_RUN'>): boolean => env.DRY_RUN !== 'false';

export const ownerNumbers = (env: Pick<Env, 'OWNER_NUMBERS'>): string[] =>
  env.OWNER_NUMBERS.split(',')
    .map((n) => n.replace(/\D/g, ''))
    .filter(Boolean);

/** Reads a secret that a feature cannot work without. */
export function requireSecret<K extends keyof Env>(env: Env, key: K): NonNullable<Env[K]> {
  const value = env[key];
  if (value === undefined || value === null || value === '') {
    throw new Error(`Missing setting ${String(key)}: set it with \`wrangler secret put ${String(key)} --env <env>\``);
  }
  return value as NonNullable<Env[K]>;
}
