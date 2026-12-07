import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { areaForText } from '../src/core/config';
import { formatInr, formatInrShort, parseInr } from '../src/core/format';
import { esc, Router } from '../src/core/http';
import { parseRefTag, refTag, waChatLink } from '../src/core/refcode';

describe('router', () => {
  const r = new Router<null>()
    .get('/', () => new Response('home'))
    .get('/p/:slug', () => new Response('p'))
    .get('/media/*key', () => new Response('m'));

  it('matches params and wildcards', () => {
    expect(r.match('GET', '/')?.params).toEqual({});
    expect(r.match('GET', '/p/medical-line')?.params).toEqual({ slug: 'medical-line' });
    expect(r.match('GET', '/media/wa/2026/12/x.jpg')?.params).toEqual({ key: 'wa/2026/12/x.jpg' });
    expect(r.match('HEAD', '/p/x')).not.toBeNull();
  });

  it('rejects wrong method or extra segments', () => {
    expect(r.match('POST', '/')).toBeNull();
    expect(r.match('GET', '/p/a/b')).toBeNull();
    expect(r.match('GET', '/media')).toBeNull();
  });
});

describe('ref codes', () => {
  it('round-trips listing and channel', () => {
    expect(parseRefTag(`Namaste ${refTag('fb', 'BP-012')}`)).toEqual({ listingRef: 'BP-012', channel: 'fb' });
    expect(parseRefTag('hello [web]')).toEqual({ channel: 'web' });
    expect(parseRefTag('[bp-003 | ad]')).toEqual({ listingRef: 'BP-003', channel: 'ad' });
    expect(parseRefTag('no tag here')).toEqual({});
  });

  it('builds wa.me links', () => {
    expect(waChatLink('+91 79857 20515', 'Hi [web]')).toBe('https://wa.me/917985720515?text=Hi%20%5Bweb%5D');
  });
});

describe('money', () => {
  it('formats Indian amounts', () => {
    expect(formatInr(2000)).toBe('₹2,000');
    expect(formatInr(15000000)).toBe('₹1.5 Cr');
    expect(formatInr(4500000)).toBe('₹45 Lakh');
    expect(formatInrShort(30000)).toBe('₹30K');
  });

  it('parses spoken amounts', () => {
    expect(parseInr('1.5 cr')).toBe(15000000);
    expect(parseInr('45 lakh')).toBe(4500000);
    expect(parseInr('₹2,000')).toBe(2000);
    expect(parseInr('30k')).toBe(30000);
    expect(parseInr('bahut')).toBeUndefined();
  });
});

describe('helpers', () => {
  it('escapes html', () => {
    expect(esc(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });

  it('maps localities to areas', () => {
    expect(areaForText('Medical Line, Banda')?.slug).toBe('banda');
    expect(areaForText('near Atarra bus stand')?.slug).toBe('atarra');
    expect(areaForText('Lucknow')).toBeUndefined();
  });
});

describe('event bus', () => {
  it('delivers to subscribers, never twice, and retries failures', async () => {
    const background: Promise<unknown>[] = [];
    const app = createApp(env, { defer: (p) => background.push(p) });
    const seen: string[] = [];
    let fail = true;
    app.bus.on('listing.sold', 'test.ok', async (p) => {
      seen.push(`ok:${p.ref}`);
    });
    app.bus.on('listing.sold', 'test.flaky', async (p) => {
      if (fail) throw new Error('flaky');
      seen.push(`flaky:${p.ref}`);
    });

    const ids = await app.bus.emit('listing.sold', { ref: 'BP-900' });
    // A second delivery racing the background one must not double-process anything.
    await Promise.all([...background, app.bus.deliver(ids)]);
    expect(seen).toEqual(['ok:BP-900']);

    const status = async (h: string) =>
      env.DB.prepare(`SELECT status, attempts FROM outbox WHERE handler = ?`).bind(h).first<{ status: string; attempts: number }>();
    expect(await status('test.ok')).toEqual({ status: 'done', attempts: 1 });
    expect(await status('test.flaky')).toEqual({ status: 'retry', attempts: 1 });

    // Retry is not due yet; then make it due and succeed.
    expect((await app.bus.deliver()).done).toBe(0);
    await env.DB.prepare(`UPDATE outbox SET next_attempt_at = '2000-01-01' WHERE handler = 'test.flaky'`).run();
    fail = false;
    expect((await app.bus.deliver()).done).toBe(1);
    expect(seen).toEqual(['ok:BP-900', 'flaky:BP-900']);
  });
});
