/** Shapes shared by the messaging service, its WhatsApp adapter and the agents. */
import type { MediaSource } from '../media';

export type InboundType = 'text' | 'audio' | 'image' | 'video' | 'document' | 'button' | 'location' | 'contacts' | 'unsupported';

/** A customer (or owner) message, normalised from the WhatsApp webhook. */
export interface InboundMessage {
  kind: 'message';
  id: string;
  from: string;
  at: number;
  profileName?: string;
  type: InboundType;
  /** Text body, media caption, or the title of a tapped button. */
  text?: string;
  /** Id of a tapped reply button (our own ids like act:abc:yes). */
  buttonId?: string;
  media?: { id: string; mime: string; voice?: boolean; filename?: string };
  location?: { lat: number; lng: number; name?: string; address?: string };
  /** Set when the chat started from a Click-to-WhatsApp ad or a boosted post. */
  referral?: { sourceType?: string; sourceId?: string; sourceUrl?: string; headline?: string; ctwaClid?: string };
}

/** A message the business sent from the WhatsApp Business app (coexistence echo). */
export interface EchoMessage {
  kind: 'echo';
  id: string;
  to: string;
  at: number;
  type: string;
  text?: string;
}

export interface StatusUpdate {
  kind: 'status';
  id: string;
  recipient: string;
  status: string;
  at: number;
  error?: string;
}

export type InboundEvent = InboundMessage | EchoMessage | StatusUpdate;

/** Something to send to a chat. */
export type Outbound =
  | { kind: 'text'; body: string }
  | { kind: 'image' | 'video'; url: string; caption?: string }
  | { kind: 'buttons'; body: string; buttons: { id: string; title: string }[] }
  | { kind: 'contact'; name: string; phone: string };

/** What messaging needs from a WhatsApp provider. The Cloud API adapter implements it; tests use a fake. */
export interface WhatsAppPort extends MediaSource {
  send(to: string, msg: Outbound): Promise<{ id?: string }>;
  /** buttonPayloads fill the template's quick-reply buttons in order (so a tap comes back as our id). */
  sendTemplate(to: string, name: string, language: string, params: string[], buttonPayloads?: string[]): Promise<{ id?: string }>;
  /** Blue ticks, plus the "typing…" indicator while the bot works on a reply. */
  markRead(messageId: string, typing?: boolean): Promise<void>;
}

/** Lets other services switch a chat between bot and human mode. */
export interface ConversationsPort {
  setMode(phone: string, mode: 'bot' | 'human', hours?: number): Promise<void>;
}
