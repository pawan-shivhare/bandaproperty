/**
 * messaging: sending WhatsApp messages (with a log and the monthly template cap), owner alerts,
 * and the bridge to per-chat Durable Objects.
 */
import { caps } from '../../core/config';
import { newId } from '../../core/ids';
import type { LeadsService } from '../leads';
import type { ConversationsPort, Outbound, StatusUpdate, WhatsAppPort } from './types';

export * from './types';

export interface MessagingDeps {
  db: D1Database;
  wa: WhatsAppPort;
  leads: LeadsService;
  owners: string[];
  businessNumber: string;
  defer: (p: Promise<unknown>) => void;
  now: () => Date;
}

export class MessagingService {
  constructor(private d: MessagingDeps) {}

  isOwner(phone: string): boolean {
    return this.d.owners.includes(phone);
  }

  async send(to: string, msg: Outbound): Promise<void> {
    try {
      const { id } = await this.d.wa.send(to, msg);
      this.log(to, msg.kind, 'sent', id);
    } catch (err) {
      this.log(to, msg.kind, 'failed', undefined, err);
      throw err;
    }
  }

  async sendAll(to: string, msgs: Outbound[]): Promise<void> {
    for (const m of msgs) await this.send(to, m);
  }

  /** Sends an approved template unless this month's cap is reached. Returns false when capped. */
  async sendTemplate(to: string, name: string, params: string[], buttonPayloads?: string[]): Promise<boolean> {
    if ((await this.templatesThisMonth()) >= caps.whatsapp.monthlyTemplateCap) {
      console.warn(`template cap reached, not sending ${name} to ${to}`);
      return false;
    }
    try {
      const { id } = await this.d.wa.sendTemplate(to, name, caps.whatsapp.templateLanguage, params, buttonPayloads);
      this.log(to, 'template', 'sent', id, undefined, name);
      return true;
    } catch (err) {
      this.log(to, 'template', 'failed', undefined, err, name);
      throw err;
    }
  }

  /**
   * Messages every owner number. Inside the 24-hour window normal messages are free (with an optional
   * photo/video preview and reply buttons); outside it an approved template is used (a paid utility
   * message): owner_alert by default, or the one given.
   */
  async notifyOwners(
    text: string,
    opts: { preview?: Outbound; buttons?: { id: string; title: string }[]; template?: { name: string; params: string[]; buttonPayloads?: string[] } } = {},
  ): Promise<void> {
    const failures: string[] = [];
    for (const owner of this.d.owners) {
      try {
        if (await this.d.leads.inServiceWindow(owner)) {
          if (opts.preview) await this.send(owner, opts.preview);
          await this.send(owner, opts.buttons?.length ? { kind: 'buttons', body: text, buttons: opts.buttons } : { kind: 'text', body: text });
        } else {
          const t = opts.template ?? { name: caps.whatsapp.ownerAlertTemplate, params: [text] };
          await this.sendTemplate(owner, t.name, t.params, t.buttonPayloads);
        }
      } catch (err) {
        failures.push(`${owner}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (failures.length) throw new Error(`Owner alert failed for ${failures.join('; ')}`);
  }

  /** The business number as a contact card, sent to a buyer at handoff. */
  businessContact(): Outbound {
    return { kind: 'contact', name: 'Rajaram Shivhare (Banda Property)', phone: this.d.businessNumber };
  }

  async templatesThisMonth(): Promise<number> {
    const d = this.d.now();
    const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
    const row = await this.d.db
      .prepare(`SELECT COUNT(*) AS n FROM wa_outbound WHERE kind = 'template' AND status != 'failed' AND created_at >= ?`)
      .bind(start)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async recordStatus(s: StatusUpdate): Promise<void> {
    await this.d.db
      .prepare(`UPDATE wa_outbound SET status = ?, error = COALESCE(?, error), updated_at = ? WHERE wa_message_id = ?`)
      .bind(s.status, s.error ?? null, this.d.now().toISOString(), s.id)
      .run();
  }

  private log(phone: string, kind: string, status: string, waId?: string, err?: unknown, template?: string): void {
    const at = this.d.now().toISOString();
    const write = this.d.db
      .prepare(
        `INSERT INTO wa_outbound (id, wa_message_id, phone, kind, template, status, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(newId('wo'), waId ?? null, phone, kind, template ?? null, status, err ? String(err instanceof Error ? err.message : err).slice(0, 300) : null, at, at)
      .run();
    this.d.defer(write.catch((e) => console.error('wa_outbound log failed', e)));
  }
}

/** ConversationsPort backed by the per-chat Durable Objects. */
export class DurableConversations implements ConversationsPort {
  constructor(private ns: DurableObjectNamespace<import('./conversation-do').ConversationDO>) {}

  async setMode(phone: string, mode: 'bot' | 'human', hours?: number): Promise<void> {
    await this.ns.get(this.ns.idFromName(phone)).setMode(phone, mode, hours);
  }
}

/** Used when WhatsApp secrets are not set (site-only deploys); fails loudly if something tries to send. */
export const unconfiguredWhatsApp: WhatsAppPort = {
  send: async () => {
    throw new Error('WhatsApp is not configured: set WA_ACCESS_TOKEN and WA_PHONE_NUMBER_ID');
  },
  sendTemplate: async () => {
    throw new Error('WhatsApp is not configured: set WA_ACCESS_TOKEN and WA_PHONE_NUMBER_ID');
  },
  markRead: async () => {},
  download: async () => {
    throw new Error('WhatsApp is not configured: set WA_ACCESS_TOKEN and WA_PHONE_NUMBER_ID');
  },
};
