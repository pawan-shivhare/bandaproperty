/**
 * Endpoints for the renderer (GitHub Actions or a manual run). Each call carries the job's signed,
 * short-lived token as a Bearer token; anything else gets 403.
 */
import type { RouteCtx } from '../../app';
import { json, text, type Router } from '../../core/http';

const MAX_UPLOAD_BYTES = 95 * 1024 * 1024; // under the Workers request body limit

const bearer = (req: Request): string => (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();

export function shortsRoutes(r: Router<RouteCtx>): void {
  r.get('/internal/shorts/:id/job', async (req, p, { app }) => {
    const job = await app.shorts.job(p.id!, bearer(req));
    return job ? json(job, { headers: { 'cache-control': 'no-store' } }) : text('Forbidden', { status: 403 });
  });

  r.put('/internal/shorts/:id/result', async (req, p, { app }) => {
    const size = Number(req.headers.get('content-length') ?? NaN);
    if (!Number.isFinite(size) || size <= 0) return text('Content-Length required', { status: 411 });
    if (size > MAX_UPLOAD_BYTES) return text('Too large', { status: 413 });
    if (!(req.headers.get('content-type') ?? '').startsWith('video/mp4')) return text('Expected video/mp4', { status: 415 });
    if (!req.body) return text('Empty body', { status: 400 });
    // R2 needs a stream of known length; this also rejects a body that does not match Content-Length.
    const body = req.body.pipeThrough(new FixedLengthStream(size));
    const result = await app.shorts.onRendered(p.id!, bearer(req), body, size);
    return result === 'ok' ? json({ ok: true }) : text('Forbidden', { status: 403 });
  });

  r.post('/internal/shorts/:id/failed', async (req, p, { app }) => {
    const body = (await req.json().catch(() => ({}))) as { error?: unknown };
    const result = await app.shorts.onRenderFailed(p.id!, bearer(req), String(body.error ?? 'unknown error').slice(0, 300));
    return result === 'ok' ? json({ ok: true }) : text('Forbidden', { status: 403 });
  });
}
