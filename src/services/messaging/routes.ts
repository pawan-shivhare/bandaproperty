/** WhatsApp webhook: GET for Meta's verification handshake, POST for messages. */
import type { RouteCtx } from '../../app';
import { safeEqual, text, type Router } from '../../core/http';
import { parseWebhook, verifySignature } from '../../integrations/whatsapp-cloud';

export function messagingRoutes(r: Router<RouteCtx>): void {
  r.get('/webhooks/whatsapp', (req, _params, { app }) => {
    const url = new URL(req.url);
    const token = app.env.WA_VERIFY_TOKEN;
    if (url.searchParams.get('hub.mode') === 'subscribe' && token && safeEqual(url.searchParams.get('hub.verify_token') ?? '', token)) {
      return text(url.searchParams.get('hub.challenge') ?? '');
    }
    return text('Forbidden', { status: 403 });
  });

  r.post('/webhooks/whatsapp', async (req, _params, { app }) => {
    const { env } = app;
    const raw = await req.text();
    if (!env.WA_APP_SECRET) return text('WhatsApp not configured', { status: 503 });
    if (!(await verifySignature(env.WA_APP_SECRET, raw, req.headers.get('x-hub-signature-256')))) {
      return text('Bad signature', { status: 401 });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return text('Bad JSON', { status: 400 });
    }

    for (const ev of parseWebhook(payload, env.WA_PHONE_NUMBER_ID)) {
      if (ev.kind === 'status') {
        if (ev.status === 'failed') {
          console.warn(`WhatsApp delivery failed to ${ev.recipient}: ${ev.error ?? ''}`);
          app.defer(app.messaging.recordStatus(ev));
        }
        continue;
      }
      const phone = ev.kind === 'message' ? ev.from : ev.to;
      const chat = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone));
      await chat.ingest(ev); // fast: stores the message and sets the reply timer
    }
    return text('ok');
  });
}
