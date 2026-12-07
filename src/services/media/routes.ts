import type { RouteCtx } from '../../app';
import type { Router } from '../../core/http';

export function mediaRoutes(r: Router<RouteCtx>): void {
  r.get('/media/*key', (req, p, { app }) => app.media.serve(p.key!, req));
}
