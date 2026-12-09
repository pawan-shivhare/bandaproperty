/**
 * simulator: a local WhatsApp chat page at /dev/chat (buyer + owner panes) that talks to the real
 * conversation engine through SimulatedWhatsApp. Answers only when ENVIRONMENT=local and the request
 * comes to localhost; everywhere else every /dev/chat* route is a 404.
 */
import type { RouteCtx } from '../../app';
import { html, json, notFound, text, type Router } from '../../core/http';
import { newId } from '../../core/ids';
import { recordSim, SIM_MEDIA_PREFIX } from '../../integrations/whatsapp-sim';
import type { InboundMessage, InboundType } from '../messaging/types';
import { chatPage } from './page';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function simulatorEnabled(req: Request, environment: string): boolean {
  return environment === 'local' && LOCAL_HOSTS.has(new URL(req.url).hostname);
}

/** Locally, the site's WhatsApp buttons open the simulator instead of wa.me. */
export function localizeWaLinks(body: string, businessNumber: string): string {
  const n = businessNumber.replace(/\D/g, '');
  return body.split(`https://wa.me/${n}?text=`).join('/dev/chat?text=').split(`https://wa.me/${n}`).join('/dev/chat');
}

export function simulatorRoutes(r: Router<RouteCtx>): void {
  const guard =
    (h: (req: Request, ctx: RouteCtx) => Promise<Response> | Response) =>
    (req: Request, _p: Record<string, string>, ctx: RouteCtx) =>
      simulatorEnabled(req, ctx.app.env.ENVIRONMENT) ? h(req, ctx) : notFound();

  r.get(
    '/dev/chat',
    guard((req, { app }) => {
      const owner = app.env.OWNER_NUMBERS.split(',')[0]?.replace(/\D/g, '') || '';
      return html(chatPage({ owner, buyer: '919876500001', prefill: new URL(req.url).searchParams.get('text') ?? '' }));
    }),
  );

  r.get(
    '/dev/chat/messages',
    guard(async (req, { app }) => {
      const phone = digits(new URL(req.url).searchParams.get('phone'));
      if (!phone) return text('phone required', { status: 400 });
      const rows = await app.env.DB.prepare(`SELECT id, direction, kind, body, created_at FROM sim_messages WHERE phone = ? ORDER BY created_at, rowid`)
        .bind(phone)
        .all<{ id: string; direction: string; kind: string; body: string; created_at: string }>();
      return json(rows.results.map((m) => ({ ...m, body: JSON.parse(m.body) })));
    }),
  );

  r.post(
    '/dev/chat/send',
    guard(async (req, { app }) => {
      const form = await req.formData();
      const phone = digits(form.get('phone'));
      if (!phone) return text('phone required', { status: 400 });
      const name = str(form.get('name')) || undefined;
      const file = form.get('file');
      const id = newId('wamid.sim');
      const at = app.now();
      let msg: InboundMessage;

      if (file && typeof file !== 'string') {
        const f = file as File;
        const mime = f.type || 'application/octet-stream';
        const voice = form.get('voice') === '1';
        const type: InboundType = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : 'document';
        const mediaId = newId('m');
        await app.env.MEDIA.put(SIM_MEDIA_PREFIX + mediaId, await f.arrayBuffer(), { httpMetadata: { contentType: mime } });
        const caption = str(form.get('text')) || undefined;
        msg = { kind: 'message', id, from: phone, at: at.getTime(), profileName: name, type, text: caption, media: { id: mediaId, mime, voice, filename: f.name } };
        await recordSim(app.env.DB, phone, 'in', type, { kind: type, filename: f.name, mime, voice, caption, url: `/dev/chat/media/${mediaId}` }, at);
      } else if (form.get('buttonId')) {
        const buttonId = str(form.get('buttonId'));
        const title = str(form.get('text'));
        msg = { kind: 'message', id, from: phone, at: at.getTime(), profileName: name, type: 'button', buttonId, text: title };
        await recordSim(app.env.DB, phone, 'in', 'button', { kind: 'button', id: buttonId, body: title }, at);
      } else {
        const body = str(form.get('text'));
        if (!body.trim()) return text('text required', { status: 400 });
        msg = { kind: 'message', id, from: phone, at: at.getTime(), profileName: name, type: 'text', text: body };
        await recordSim(app.env.DB, phone, 'in', 'text', { kind: 'text', body }, at);
      }

      await app.env.CONVERSATIONS.get(app.env.CONVERSATIONS.idFromName(phone)).ingest(msg);
      return json({ ok: true });
    }),
  );

  r.get(
    '/dev/chat/media/:id',
    guard(async (req, { app }) => {
      const mediaId = new URL(req.url).pathname.split('/').pop() ?? '';
      const obj = await app.env.MEDIA.get(SIM_MEDIA_PREFIX + decodeURIComponent(mediaId));
      if (!obj) return notFound();
      return new Response(obj.body, { headers: { 'content-type': obj.httpMetadata?.contentType ?? 'application/octet-stream' } });
    }),
  );

  r.post(
    '/dev/chat/reset',
    guard(async (req, { app }) => {
      const phone = digits((await req.formData()).get('phone'));
      if (!phone) return text('phone required', { status: 400 });
      await app.env.DB.prepare(`DELETE FROM sim_messages WHERE phone = ?`).bind(phone).run();
      return json({ ok: true });
    }),
  );
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const digits = (v: unknown): string => str(v).replace(/\D/g, '');
