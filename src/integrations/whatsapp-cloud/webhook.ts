/** Parses and authenticates WhatsApp Cloud API webhooks. */
import { hmacSha256Hex, safeEqual } from '../../core/http';
import type { EchoMessage, InboundEvent, InboundMessage, InboundType, StatusUpdate } from '../../services/messaging/types';

/** Checks X-Hub-Signature-256 ("sha256=<hex>") against the raw body and the app secret. */
export async function verifySignature(appSecret: string, rawBody: string, header: string | null): Promise<boolean> {
  if (!header?.startsWith('sha256=')) return false;
  const expected = await hmacSha256Hex(appSecret, rawBody);
  return safeEqual(header.slice('sha256='.length).toLowerCase(), expected);
}

/** Turns a webhook payload into events. Changes for other phone numbers in the same account are skipped. */
export function parseWebhook(payload: unknown, phoneNumberId?: string): InboundEvent[] {
  const events: InboundEvent[] = [];
  const entries = (payload as WebhookPayload)?.entry ?? [];
  for (const entry of entries) {
    for (const change of entry.changes ?? []) {
      const value = change.value ?? {};
      if (phoneNumberId && value.metadata?.phone_number_id && value.metadata.phone_number_id !== phoneNumberId) continue;

      if (change.field === 'messages') {
        const names = new Map((value.contacts ?? []).map((c) => [c.wa_id, c.profile?.name]));
        for (const m of value.messages ?? []) {
          const msg = toMessage(m, names.get(m.from));
          if (msg) events.push(msg);
        }
        for (const s of value.statuses ?? []) events.push(toStatus(s));
      } else if (change.field === 'smb_message_echoes') {
        for (const m of value.message_echoes ?? value.messages ?? []) {
          if (!m.to || !m.id) continue;
          const echo: EchoMessage = { kind: 'echo', id: m.id, to: digits(m.to), at: ts(m.timestamp), type: m.type ?? 'text', text: m.text?.body };
          events.push(echo);
        }
      }
    }
  }
  return events;
}

function toMessage(m: WireMessage, profileName?: string): InboundMessage | null {
  if (!m.id || !m.from) return null;
  const base = { kind: 'message' as const, id: m.id, from: digits(m.from), at: ts(m.timestamp), profileName };
  const referral = m.referral
    ? {
        sourceType: m.referral.source_type,
        sourceId: m.referral.source_id,
        sourceUrl: m.referral.source_url,
        headline: m.referral.headline,
        ctwaClid: m.referral.ctwa_clid,
      }
    : undefined;
  const media = (o?: WireMedia, voice?: boolean) => (o?.id ? { id: o.id, mime: o.mime_type ?? 'application/octet-stream', voice, filename: o.filename } : undefined);

  let type: InboundType = 'unsupported';
  let text: string | undefined;
  let buttonId: string | undefined;
  let mediaRef: InboundMessage['media'];
  let location: InboundMessage['location'];

  switch (m.type) {
    case 'text':
      type = 'text';
      text = m.text?.body;
      break;
    case 'audio':
      type = 'audio';
      mediaRef = media(m.audio, m.audio?.voice);
      break;
    case 'image':
    case 'video':
    case 'document':
      type = m.type;
      mediaRef = media(m[m.type]);
      text = m[m.type]?.caption;
      break;
    case 'interactive':
      type = 'button';
      buttonId = m.interactive?.button_reply?.id ?? m.interactive?.list_reply?.id;
      text = m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
      break;
    case 'button': // quick-reply button on a template message
      type = 'button';
      buttonId = m.button?.payload;
      text = m.button?.text;
      break;
    case 'location':
      type = 'location';
      if (m.location) location = { lat: m.location.latitude, lng: m.location.longitude, name: m.location.name, address: m.location.address };
      break;
    case 'contacts':
      type = 'contacts';
      text = (m.contacts ?? []).map((c) => `${c.name?.formatted_name ?? ''} ${(c.phones ?? []).map((p) => p.phone).join(', ')}`.trim()).join('; ');
      break;
  }
  return { ...base, type, text, buttonId, media: mediaRef, location, referral };
}

function toStatus(s: WireStatus): StatusUpdate {
  return {
    kind: 'status',
    id: s.id,
    recipient: digits(s.recipient_id ?? ''),
    status: s.status,
    at: ts(s.timestamp),
    error: s.errors?.[0] ? `${s.errors[0].code}: ${s.errors[0].title ?? s.errors[0].message ?? ''}` : undefined,
  };
}

const digits = (s: string) => s.replace(/\D/g, '');
const ts = (s?: string) => (s ? Number(s) * 1000 : Date.now());

interface WireMedia {
  id?: string;
  mime_type?: string;
  caption?: string;
  filename?: string;
  voice?: boolean;
}
interface WireMessage {
  id: string;
  from: string;
  to?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  audio?: WireMedia;
  image?: WireMedia;
  video?: WireMedia;
  document?: WireMedia;
  interactive?: { button_reply?: { id: string; title: string }; list_reply?: { id: string; title: string } };
  button?: { payload?: string; text?: string };
  location?: { latitude: number; longitude: number; name?: string; address?: string };
  contacts?: { name?: { formatted_name?: string }; phones?: { phone?: string }[] }[];
  referral?: { source_url?: string; source_id?: string; source_type?: string; headline?: string; ctwa_clid?: string };
}
interface WireStatus {
  id: string;
  status: string;
  timestamp?: string;
  recipient_id?: string;
  errors?: { code: number; title?: string; message?: string }[];
}
interface WebhookPayload {
  entry?: {
    changes?: {
      field?: string;
      value?: {
        metadata?: { phone_number_id?: string };
        contacts?: { wa_id: string; profile?: { name?: string } }[];
        messages?: WireMessage[];
        message_echoes?: WireMessage[];
        statuses?: WireStatus[];
      };
    }[];
  }[];
}
