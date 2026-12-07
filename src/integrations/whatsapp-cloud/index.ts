/**
 * WhatsApp Cloud API adapter (Meta Graph API). Implements the messaging service's WhatsAppPort.
 * https://developers.facebook.com/docs/whatsapp/cloud-api
 */
import type { Outbound, WhatsAppPort } from '../../services/messaging/types';

export { parseWebhook, verifySignature } from './webhook';

export interface WhatsAppCloudOptions {
  token: string;
  phoneNumberId: string;
  version: string;
  fetch?: typeof fetch;
}

export class WhatsAppError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
  ) {
    super(message);
  }
  /** 131047: more than 24 hours since the customer last wrote, a template is required. */
  get outsideWindow(): boolean {
    return this.code === 131047;
  }
}

export class WhatsAppCloudClient implements WhatsAppPort {
  private fetcher: typeof fetch;
  private base: string;

  constructor(private opts: WhatsAppCloudOptions) {
    this.fetcher = opts.fetch ?? ((input, init) => fetch(input, init));
    this.base = `https://graph.facebook.com/${opts.version}`;
  }

  async send(to: string, msg: Outbound): Promise<{ id?: string }> {
    return this.post({ recipient_type: 'individual', to, ...toWire(msg) });
  }

  async sendTemplate(to: string, name: string, language: string, params: string[], buttonPayloads: string[] = []): Promise<{ id?: string }> {
    const components: Record<string, unknown>[] = [];
    if (params.length) components.push({ type: 'body', parameters: params.map((text) => ({ type: 'text', text: templateSafe(text) })) });
    buttonPayloads.forEach((payload, index) =>
      components.push({ type: 'button', sub_type: 'quick_reply', index: String(index), parameters: [{ type: 'payload', payload }] }),
    );
    return this.post({ to, type: 'template', template: { name, language: { code: language }, components } });
  }

  async markRead(messageId: string, typing = false): Promise<void> {
    try {
      await this.post({ status: 'read', message_id: messageId, ...(typing ? { typing_indicator: { type: 'text' } } : {}) });
    } catch (err) {
      console.warn('markRead failed', err instanceof Error ? err.message : err); // cosmetic, never fatal
    }
  }

  async download(mediaId: string): Promise<{ body: ArrayBuffer; mime: string }> {
    const meta = await this.request(`${this.base}/${mediaId}`, { method: 'GET' });
    const info = (await meta.json()) as { url?: string; mime_type?: string };
    if (!info.url) throw new WhatsAppError(`media ${mediaId} has no url`, 502);
    const file = await this.request(info.url, { method: 'GET' });
    return { body: await file.arrayBuffer(), mime: info.mime_type ?? file.headers.get('content-type') ?? 'application/octet-stream' };
  }

  private async post(payload: Record<string, unknown>): Promise<{ id?: string }> {
    const res = await this.request(`${this.base}/${this.opts.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
    });
    const data = (await res.json()) as { messages?: { id: string }[] };
    return { id: data.messages?.[0]?.id };
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const res = await this.fetcher(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${this.opts.token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: number } };
      throw new WhatsAppError(`WhatsApp API ${res.status}: ${body.error?.message ?? 'error'}`, res.status, body.error?.code);
    }
    return res;
  }
}

function toWire(msg: Outbound): Record<string, unknown> {
  switch (msg.kind) {
    case 'text':
      return { type: 'text', text: { body: msg.body.slice(0, 4096), preview_url: true } };
    case 'image':
    case 'video':
      return { type: msg.kind, [msg.kind]: { link: msg.url, ...(msg.caption ? { caption: msg.caption.slice(0, 1024) } : {}) } };
    case 'buttons':
      return {
        type: 'interactive',
        interactive: {
          type: 'button',
          body: { text: msg.body.slice(0, 1024) },
          action: { buttons: msg.buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id, title: clip(b.title, 20) } })) },
        },
      };
    case 'contact': {
      const digits = msg.phone.replace(/\D/g, '');
      return {
        type: 'contacts',
        contacts: [{ name: { formatted_name: msg.name, first_name: msg.name }, phones: [{ phone: `+${digits}`, type: 'WORK', wa_id: digits }] }],
      };
    }
  }
}

/** Cuts by characters (not UTF-16 units, so emoji stay whole) and drops trailing spaces. */
export function clip(text: string, max: number): string {
  return Array.from(text).slice(0, max).join('').trimEnd();
}

/** Template parameters may not contain newlines, tabs or 4+ spaces in a row. */
export function templateSafe(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' · ').replace(/ {4,}/g, '   ').slice(0, 900);
}
