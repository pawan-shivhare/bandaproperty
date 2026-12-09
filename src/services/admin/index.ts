/**
 * admin: the marketing dashboard (/admin) and its JSON API (/admin/api/*).
 *
 * Access: on a local run (ENVIRONMENT=local, localhost) it is open. Anywhere else it needs the
 * ADMIN_TOKEN secret, sent as "Authorization: Bearer <token>" or the HttpOnly cookie set by the
 * login form. Without ADMIN_TOKEN every /admin route is a 404. State-changing calls also need the
 * "x-admin: 1" header, which a cross-site form cannot send (CSRF guard for the cookie).
 */
import type { RouteCtx } from '../../app';
import { html, json, notFound, safeEqual, text, type Router } from '../../core/http';
import { AnalyticsService } from '../analytics';
import { simulatorEnabled } from '../simulator';
import { dashboardPage, loginPage } from './page';

const COOKIE = 'bp_admin';

type Access = 'open' | 'token' | 'login' | 'none';

export function access(req: Request, env: { ENVIRONMENT: string; ADMIN_TOKEN?: string }): Access {
  if (simulatorEnabled(req, env.ENVIRONMENT)) return 'open';
  const token = env.ADMIN_TOKEN;
  if (!token) return 'none';
  const bearer = req.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
  const cookie = readCookie(req.headers.get('cookie'), COOKIE);
  const given = bearer ?? cookie;
  return given && safeEqual(given, token) ? 'token' : 'login';
}

export function adminRoutes(r: Router<RouteCtx>): void {
  type H = (req: Request, p: Record<string, string>, ctx: RouteCtx) => Promise<Response> | Response;
  /** Pages: unauthenticated visitors get the login form (or a 404 with no ADMIN_TOKEN). */
  const page =
    (h: H): H =>
    (req, p, ctx) => {
      const a = access(req, ctx.app.env);
      if (a === 'none') return notFound();
      if (a === 'login') return html(loginPage(), { status: 401 });
      return h(req, p, ctx);
    };
  /** API: JSON 401 instead of a form; writes need x-admin: 1. */
  const api =
    (h: H, write = false): H =>
    (req, p, ctx) => {
      const a = access(req, ctx.app.env);
      if (a === 'none') return notFound();
      if (a === 'login') return json({ error: 'unauthorized' }, { status: 401 });
      if (write && req.headers.get('x-admin') !== '1') return json({ error: 'missing x-admin header' }, { status: 403 });
      return h(req, p, ctx);
    };

  r.get('/admin', page((_req, _p, { app }) => html(dashboardPage({ dryRun: app.env.DRY_RUN !== 'false', environment: app.env.ENVIRONMENT }))));

  r.post('/admin/login', async (req, _p, { app }) => {
    const token = app.env.ADMIN_TOKEN;
    if (!token) return notFound();
    const given = String((await req.formData()).get('token') ?? '');
    if (!safeEqual(given, token)) return html(loginPage('Wrong token'), { status: 401 });
    const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
    return new Response(null, {
      status: 303,
      headers: { location: '/admin', 'set-cookie': `${COOKIE}=${encodeURIComponent(given)}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=2592000${secure}` },
    });
  });

  r.get(
    '/admin/api/overview',
    api(async (req, _p, { app }) => {
      const days = Number(new URL(req.url).searchParams.get('days') ?? 30) || 30;
      const analytics = new AnalyticsService(app.env.DB, app.now);
      return json(await analytics.overview(analytics.period(days)));
    }),
  );

  r.get(
    '/admin/api/campaigns',
    api(async (_req, _p, { app }) => json(await new AnalyticsService(app.env.DB, app.now).campaigns())),
  );

  r.get(
    '/admin/api/listings',
    api(async (_req, _p, { app }) => {
      const live = await app.listings.listLive();
      return json(live.map((l) => ({ ref: l.ref, title: l.title, locality: l.locality, photos: l.media.filter((m) => m.kind === 'image').length })));
    }),
  );

  r.post(
    '/admin/api/campaigns/:id/:action',
    api(async (_req, p, { app }) => {
      const id = p.id!;
      switch (p.action) {
        case 'pause':
          return result(await app.ads.pause(id), 'paused');
        case 'resume':
          return result(await app.ads.resume(id), 'active');
        case 'approve':
        case 'reject': {
          const pending = (await app.approvals.pending()).find((a) => a.kind === 'ad_campaign' && a.subjectId === id);
          if (!pending) return json({ ok: false, message: 'no pending approval for this campaign' }, { status: 409 });
          const { changed } = await app.approvals.decide(pending.id, p.action === 'approve', 'dashboard');
          await app.bus.deliver(); // run the approval handlers now, so the dashboard shows the new status
          const c = await app.ads.get(id);
          return json({ ok: changed, status: c?.status ?? null, message: changed ? `${p.action}d` : 'already decided' });
        }
        default:
          return notFound();
      }
    }, true),
  );

  r.post(
    '/admin/api/ads/propose',
    api(async (req, _p, { app }) => {
      const body = (await req.json().catch(() => ({}))) as { ref?: string; dailyBudgetInr?: number; days?: number };
      if (!body.ref) return json({ ok: false, message: 'ref required' }, { status: 400 });
      const out = await app.ads.propose(body.ref, { dailyBudgetInr: num(body.dailyBudgetInr), days: num(body.days) });
      return json({ ok: Boolean(out.campaign && out.campaign.status !== 'failed'), message: out.message, campaign: out.campaign ?? null });
    }, true),
  );

  r.post(
    '/admin/api/ads/guard',
    api(async (_req, _p, { app }) => json({ ok: true, notes: await app.ads.guard() }), true),
  );

  r.post(
    '/admin/api/social/publish-due',
    api(async (_req, _p, { app }) => json({ ok: true, ...(await app.social.publishDue()) }), true),
  );

  r.get('/admin/api/health', api(() => text('ok')));
}

function result(message: string, success: string): Response {
  const ok = message === success;
  return json({ ok, message }, { status: ok ? 200 : 409 });
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

function readCookie(header: string | null, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}
