import type { RouteCtx } from '../../app';
import type { Router } from '../../core/http';
import { localizeWaLinks } from '../simulator';

export function siteRoutes(r: Router<RouteCtx>): void {
  r.get('/', async (_req, _p, { app }) => local(app, await app.site.home()));
  r.get('/p/:slug', async (req, p, { app }) => local(app, await app.site.property(p.slug!, new URL(req.url).searchParams.get('draft'))));
  r.get('/area/:slug', async (_req, p, { app }) => local(app, await app.site.area(p.slug!)));
  r.get('/sitemap.xml', (_req, _p, { app }) => app.site.sitemap());
  r.get('/robots.txt', (_req, _p, { app }) => app.site.robots());
}

/** Locally, WhatsApp buttons on the site open the /dev/chat simulator. */
async function local(app: RouteCtx['app'], res: Response): Promise<Response> {
  if (app.env.ENVIRONMENT !== 'local' || !res.headers.get('content-type')?.includes('text/html')) return res;
  return new Response(localizeWaLinks(await res.text(), app.env.BUSINESS_WHATSAPP), res);
}
