/**
 * Per-chat state, stored in the chat's Durable Object (or in memory for tests).
 * Reads and writes are small and whole-key, so each update is a single storage round-trip.
 */
import type { PendingAction, RecentMedia } from '../owner-agent';
import type { InboundMessage } from './types';

export interface ConvMeta {
  phone: string;
  role: 'buyer' | 'owner';
  mode: 'bot' | 'human';
  /** While mode is human, the bot stays quiet until this time (epoch ms). */
  humanUntil?: number;
  firstPendingAt?: number;
  llmRetries: number;
  profileName?: string;
  /** Owner only: photos/videos sent but not yet attached to a listing. */
  recentMedia: RecentMedia[];
  /** Owner only: actions waiting for a Haan/Nahi tap. */
  pendingActions: PendingAction[];
}

export interface HistoryItem {
  role: 'user' | 'assistant';
  text: string;
  at: number;
  /** "owner" when Rajaram ji replied himself from the WhatsApp Business app. */
  by?: 'bot' | 'owner';
}

export interface Snapshot {
  meta?: ConvMeta;
  history: HistoryItem[];
  pending: InboundMessage[];
  seen: string[];
}

export interface ConversationState {
  load(): Promise<Snapshot>;
  save(part: Partial<Snapshot>): Promise<void>;
}

const KEYS = ['meta', 'history', 'pending', 'seen'] as const;

export class StorageState implements ConversationState {
  constructor(private storage: DurableObjectStorage) {}

  async load(): Promise<Snapshot> {
    const got = await this.storage.get<unknown>([...KEYS]);
    return {
      meta: got.get('meta') as ConvMeta | undefined,
      history: (got.get('history') as HistoryItem[] | undefined) ?? [],
      pending: (got.get('pending') as InboundMessage[] | undefined) ?? [],
      seen: (got.get('seen') as string[] | undefined) ?? [],
    };
  }

  async save(part: Partial<Snapshot>): Promise<void> {
    const entries: Record<string, unknown> = {};
    for (const k of KEYS) if (part[k] !== undefined) entries[k] = part[k];
    if (Object.keys(entries).length) await this.storage.put(entries);
  }
}

export class MemoryState implements ConversationState {
  data: Snapshot = { history: [], pending: [], seen: [] };

  async load(): Promise<Snapshot> {
    return structuredClone(this.data);
  }

  async save(part: Partial<Snapshot>): Promise<void> {
    this.data = { ...this.data, ...structuredClone(part) };
  }
}
