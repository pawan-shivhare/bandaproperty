/**
 * Ref codes ride inside prefilled WhatsApp messages, e.g. "… [BP-012 · fb]",
 * so every lead tells us which listing and which channel it came from.
 */
export const CHANNELS = ['web', 'fb', 'ig', 'yt', 'ad', 'wa', 'gbp', 'other'] as const;
export type Channel = (typeof CHANNELS)[number];

export function refTag(channel: Channel, listingRef?: string): string {
  return listingRef ? `[${listingRef} · ${channel}]` : `[${channel}]`;
}

const TAG_RE = /\[\s*(BP-\d{3,})?\s*(?:·|\||-)?\s*(web|fb|ig|yt|ad|wa|gbp|other)?\s*\]/i;

export function parseRefTag(text: string): { listingRef?: string; channel?: Channel } {
  const m = TAG_RE.exec(text);
  if (!m || (!m[1] && !m[2])) return {};
  return {
    ...(m[1] ? { listingRef: m[1].toUpperCase() } : {}),
    ...(m[2] ? { channel: m[2].toLowerCase() as Channel } : {}),
  };
}

/** wa.me link that opens a chat with prefilled text. */
export function waChatLink(businessNumber: string, message: string): string {
  return `https://wa.me/${businessNumber.replace(/\D/g, '')}?text=${encodeURIComponent(message)}`;
}
