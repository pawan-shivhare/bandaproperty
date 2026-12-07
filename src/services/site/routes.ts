import type { RouteCtx } from '../../app';
import type { Router } from '../../core/http';

export function siteRoutes(r: Router<RouteCtx>): void {
  r.get('/', (_req, _p, { app }) => app.site.home());
  r.get('/p/:slug', (req, p, { app }) => app.site.property(p.slug!, new URL(req.url).searchParams.get('draft')));
  r.get('/area/:slug', (_req, p, { app }) => app.site.area(p.slug!));
  r.get('/sitemap.xml', (_req, _p, { app }) => app.site.sitemap());
  r.get('/robots.txt', (_req, _p, { app }) => app.site.robots());
}
