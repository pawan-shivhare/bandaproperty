import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../../core/env';

/** One instance per phone number. Filled in with the conversation engine in milestone 2. */
export class ConversationDO extends DurableObject<Env> {}
