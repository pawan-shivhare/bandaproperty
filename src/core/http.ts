/** A tiny router and response helpers: no framework needed. */

export type Params = Record<string, string>;
export type Handler<C> = (req: Request, params: Params, ctx: C) => Promise<Response> | Response;

interface Route<C> {
  method: string;
  parts: string[];
  handler: Handler<C>;
}

export class Router<C> {
  private routes: Route<C>[] = [];

  on(method: string, pattern: string, handler: Handler<C>): this {
    this.routes.push({ method: method.toUpperCase(), parts: split(pattern), handler });
    return this;
  }

  get(pattern: string, handler: Handler<C>): this {
    return this.on('GET', pattern, handler);
  }

  post(pattern: string, handler: Handler<C>): this {
    return this.on('POST', pattern, handler);
  }

  put(pattern: string, handler: Handler<C>): this {
    return this.on('PUT', pattern, handler);
  }

  match(method: string, pathname: string): { handler: Handler<C>; params: Params } | null {
    const path = split(pathname);
    const m = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
    for (const route of this.routes) {
      if (route.method !== m) continue;
      const params = matchParts(route.parts, path);
      if (params) return { handler: route.handler, params };
    }
    return null;
  }
}

function split(path: string): string[] {
  return path.split('/').filter(Boolean);
}

/** `:name` matches one segment; `*name` (last) matches the rest of the path. */
function matchParts(pattern: string[], path: string[]): Params | null {
  const params: Params = {};
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i]!;
    if (p.startsWith('*')) {
      const rest = path.slice(i);
      if (!rest.length) return null;
      params[p.slice(1)] = rest.map(decodeURIComponent).join('/');
      return params;
    }
    const seg = path[i];
    if (seg === undefined) return null;
    if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(seg);
    else if (p !== seg) return null;
  }
  return path.length === pattern.length ? params : null;
}

export const html = (body: string, init: ResponseInit = {}): Response =>
  new Response(body, {
    ...init,
    headers: { 'content-type': 'text/html; charset=utf-8', ...(init.headers ?? {}) },
  });

export const json = (data: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(data), {
    ...init,
    headers: { 'content-type': 'application/json; charset=utf-8', ...(init.headers ?? {}) },
  });

export const text = (body: string, init: ResponseInit = {}): Response =>
  new Response(body, {
    ...init,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...(init.headers ?? {}) },
  });

export const notFound = (): Response => text('Not found', { status: 404 });

/** Escapes text for safe use inside HTML content and attribute values. */
export function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Constant-time comparison for secrets and signatures. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function hmacSha256Hex(secret: string, data: string | ArrayBuffer): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const payload = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const sig = await crypto.subtle.sign('HMAC', key, payload);
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
