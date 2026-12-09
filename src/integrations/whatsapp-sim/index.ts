/**
 * Local stand-in for the WhatsApp Cloud API (ENVIRONMENT=local only). Sends are recorded in D1
 * `sim_messages` for the /dev/chat page; uploaded media lives in R2 under `sim/<id>`.
 */
import { newId } from '../../core/ids';
import type { Outbound, WhatsAppPort } from '../../services/messaging/types';

export const SIM_MEDIA_PREFIX = 'sim/';

export class SimulatedWhatsApp implements WhatsAppPort {
  constructor(
    private db: D1Database,
    private bucket: R2Bucket,
    private now: () => Date = () => new Date(),
  ) {}

  async send(to: string, msg: Outbound): Promise<{ id?: string }> {
    return { id: await recordSim(this.db, to, 'out', msg.kind, msg, this.now()) };
  }

  async sendTemplate(to: string, name: string, language: string, params: string[], buttonPayloads?: string[]): Promise<{ id?: string }> {
    return { id: await recordSim(this.db, to, 'out', 'template', { kind: 'template', name, language, params, buttonPayloads }, this.now()) };
  }

  async markRead(): Promise<void> {}

  async download(mediaId: string): Promise<{ body: ArrayBuffer; mime: string }> {
    const obj = await this.bucket.get(SIM_MEDIA_PREFIX + mediaId);
    if (!obj) throw new Error(`Simulated media ${mediaId} not found`);
    return { body: await obj.arrayBuffer(), mime: obj.httpMetadata?.contentType ?? 'application/octet-stream' };
  }
}

export async function recordSim(db: D1Database, phone: string, direction: 'in' | 'out', kind: string, body: unknown, at: Date): Promise<string> {
  const id = newId('sim');
  await db
    .prepare(`INSERT INTO sim_messages (id, phone, direction, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(id, phone, direction, kind, JSON.stringify(body), at.toISOString())
    .run();
  return id;
}
