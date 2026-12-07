/**
 * In-process event bus with a D1 outbox.
 *
 * emit() writes one outbox row per subscriber, then tries to deliver right away (in the background).
 * Rows that fail are retried by the cron (deliverDue) with backoff, so a flaky API call never loses work.
 */
import type { App } from '../app';
import { newId } from './ids';

/** Every domain event and its payload. Add new events here. */
export interface EventMap {
  'listing.published': { ref: string };
  'listing.updated': { ref: string; fields: string[] };
  'listing.paused': { ref: string };
  'listing.sold': { ref: string };
  'lead.hot': { leadId: string; phone: string; reason: string };
  'approval.granted': { approvalId: string; kind: string; subjectId: string };
  'approval.rejected': { approvalId: string; kind: string; subjectId: string };
  'short.requested': { shortId: string };
  'short.rendered': { shortId: string };
}
export type EventName = keyof EventMap;
export type EventHandler<N extends EventName> = (payload: EventMap[N], app: App) => Promise<void>;

interface Subscription {
  event: EventName;
  name: string;
  fn: (payload: unknown, app: App) => Promise<void>;
}

interface OutboxRow {
  id: string;
  event: EventName;
  handler: string;
  payload: string;
  attempts: number;
}

const MAX_ATTEMPTS = 8;
const BACKOFF_MINUTES = [1, 5, 15, 60, 180, 360, 720, 1440];

export class EventBus {
  private subs: Subscription[] = [];
  private app: App | null = null;

  constructor(
    private db: D1Database,
    private defer: (p: Promise<unknown>) => void,
    private now: () => Date = () => new Date(),
  ) {}

  attach(app: App): void {
    this.app = app;
  }

  /** Subscribe a named handler. The name identifies its outbox rows, so keep it stable. */
  on<N extends EventName>(event: N, name: string, fn: EventHandler<N>): void {
    if (this.subs.some((s) => s.name === name)) throw new Error(`Duplicate event handler name: ${name}`);
    this.subs.push({ event, name, fn: fn as Subscription['fn'] });
  }

  handlersFor(event: EventName): string[] {
    return this.subs.filter((s) => s.event === event).map((s) => s.name);
  }

  async emit<N extends EventName>(event: N, payload: EventMap[N]): Promise<string[]> {
    const subs = this.subs.filter((s) => s.event === event);
    if (!subs.length) return [];
    const at = this.now().toISOString();
    const ids = subs.map(() => newId('evt'));
    const insert = this.db.prepare(
      `INSERT INTO outbox (id, event, handler, payload, status, attempts, next_attempt_at, created_at)
       VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`,
    );
    await this.db.batch(subs.map((s, i) => insert.bind(ids[i]!, event, s.name, JSON.stringify(payload), at, at)));
    this.defer(this.deliver(ids));
    return ids;
  }

  /** Delivers specific rows (just emitted) or, without ids, every row that is due. */
  async deliver(ids?: string[], limit = 25): Promise<{ done: number; failed: number }> {
    const nowIso = this.now().toISOString();
    let rows: OutboxRow[];
    if (ids?.length) {
      const marks = ids.map(() => '?').join(',');
      rows = (
        await this.db
          .prepare(`SELECT id, event, handler, payload, attempts FROM outbox WHERE id IN (${marks}) AND status IN ('pending','retry')`)
          .bind(...ids)
          .all<OutboxRow>()
      ).results;
    } else {
      // Rows stuck in "running" for 15+ minutes (crashed delivery) go back to retry.
      const stale = new Date(this.now().getTime() - 15 * 60_000).toISOString();
      await this.db
        .prepare(`UPDATE outbox SET status = 'retry' WHERE status = 'running' AND updated_at < ?`)
        .bind(stale)
        .run();
      rows = (
        await this.db
          .prepare(
            `SELECT id, event, handler, payload, attempts FROM outbox
             WHERE status IN ('pending','retry') AND next_attempt_at <= ?
             ORDER BY created_at LIMIT ?`,
          )
          .bind(nowIso, limit)
          .all<OutboxRow>()
      ).results;
    }

    let done = 0;
    let failed = 0;
    for (const row of rows) {
      const claimed = await this.db
        .prepare(
          `UPDATE outbox SET status = 'running', attempts = attempts + 1, updated_at = ?
           WHERE id = ? AND status IN ('pending','retry') AND next_attempt_at <= ?`,
        )
        .bind(nowIso, row.id, nowIso) // a row another delivery just failed is not due again until its backoff ends
        .run();
      if (!claimed.meta.changes) continue; // someone else took it

      const sub = this.subs.find((s) => s.name === row.handler);
      try {
        if (!sub) throw new Error(`No handler registered named ${row.handler}`);
        if (!this.app) throw new Error('EventBus not attached to an app');
        await sub.fn(JSON.parse(row.payload), this.app);
        await this.db
          .prepare(`UPDATE outbox SET status = 'done', last_error = NULL, updated_at = ? WHERE id = ?`)
          .bind(this.now().toISOString(), row.id)
          .run();
        done++;
      } catch (err) {
        failed++;
        const attempts = row.attempts + 1;
        const dead = attempts >= MAX_ATTEMPTS;
        const wait = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)]!;
        const next = new Date(this.now().getTime() + wait * 60_000).toISOString();
        const message = err instanceof Error ? err.message : String(err);
        console.error(`event ${row.event} → ${row.handler} failed (attempt ${attempts}):`, message);
        await this.db
          .prepare(`UPDATE outbox SET status = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?`)
          .bind(dead ? 'dead' : 'retry', next, message.slice(0, 500), this.now().toISOString(), row.id)
          .run();
      }
    }
    return { done, failed };
  }
}
