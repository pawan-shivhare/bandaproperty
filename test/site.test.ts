import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';

const get = (path: string, init?: RequestInit) => SELF.fetch(`https://test.bandaproperty.local${path}`, init);

describe('site', () => {
  it('renders the home page from the database', async () => {
    const res = await get('/');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('Rajaram ji se poochho.');
    expect(body).toContain('Medical Line, Banda');
    expect(body).toContain('Indira Nagar, Banda');
    expect(body).toContain('₹1.5 Cr');
    expect(body).toContain('/p/medical-line-plots-banda-bp-001');
    expect(body).toContain('G-KKPDSB7R23');
    expect(body).toContain('og:title');
    // Ref-coded WhatsApp link for each listing: "[BP-001 · web]"
    expect(body).toContain(encodeURIComponent('[BP-001 · web]').replace(/'/g, '%27'));
    // Small fixes from the old page
    expect(body).not.toContain('30+ saal');
    expect(body).not.toContain('mailto:');
    expect(body).toContain(`© ${new Date().getFullYear()}`);
    expect(body).toContain('href="/area/atarra"');
  });

  it('renders property pages with structured data', async () => {
    const res = await get('/p/indira-nagar-house-banda-bp-002');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('RealEstateListing');
    expect(body).toContain('"price":15000000');
    expect(body).toContain('house-indira-walkthrough.mp4');
    expect((await get('/p/does-not-exist')).status).toBe(404);
  });

  it('shows drafts only with their preview token', async () => {
    const app = createApp(env);
    const { listing } = await app.listings.createDraft({ type: 'house', title: 'Civil Lines Makaan', locality: 'Civil Lines, Banda' });
    expect((await get(`/p/${listing.slug}`)).status).toBe(404);
    expect((await get(`/p/${listing.slug}?draft=wrong`)).status).toBe(404);
    const ok = await get(`/p/${listing.slug}?draft=${listing.draftToken}`);
    expect(ok.status).toBe(200);
    const body = await ok.text();
    expect(body).toContain('DRAFT PREVIEW');
    expect(body).toContain('noindex');
  });

  it('renders area pages, sitemap and robots', async () => {
    const banda = await (await get('/area/banda')).text();
    expect(banda).toContain('Banda City mein property');
    expect(banda).toContain('Medical Line, Banda');
    expect((await get('/area/nowhere')).status).toBe(404);

    const sitemap = await (await get('/sitemap.xml')).text();
    expect(sitemap).toContain('/p/medical-line-plots-banda-bp-001');
    expect(sitemap).toContain('/area/naraini');

    expect(await (await get('/robots.txt')).text()).toContain('Sitemap:');
  });

  it('serves R2 media with range requests', async () => {
    const app = createApp(env);
    const stored = await app.media.put('test', new TextEncoder().encode('0123456789').buffer as ArrayBuffer, 'video/mp4');
    const full = await get(`/media/${stored.key}`);
    expect(full.status).toBe(200);
    expect(await full.text()).toBe('0123456789');
    const part = await get(`/media/${stored.key}`, { headers: { range: 'bytes=2-5' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(await part.text()).toBe('2345');
  });
});
