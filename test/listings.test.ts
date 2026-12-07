import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { chips, ListingError, priceText } from '../src/services/listings';
import { FakeWhatsApp } from './helpers';

// A fake WhatsApp keeps these tests off the network (publishing asks the owner to approve an ad).
const app = () => createApp(env, { wa: new FakeWhatsApp() });

describe('listings', () => {
  it('has the two seeded listings live', async () => {
    const live = await app().listings.listLive();
    expect(live.map((l) => l.ref).sort()).toEqual(['BP-001', 'BP-002']);
    const house = live.find((l) => l.ref === 'BP-002')!;
    expect(priceText(house)).toBe('₹1.5 Cr negotiable');
    expect(chips(house)).toEqual(['Good Colony', '40×80 ft · 3,200 sq ft', 'Ground + 1st Floor', '~₹30K/mo rental']);
    expect(house.media.map((m) => m.kind)).toEqual(['image', 'video']);
    const plot = live.find((l) => l.ref === 'BP-001')!;
    expect(priceText(plot)).toBe('₹2,000 / sq ft onwards');
  });

  it('creates a draft, reports missing fields, then publishes and emits an event', async () => {
    const a = app();
    const published: string[] = [];
    a.bus.on('listing.published', 'test.published', async (p) => {
      published.push(p.ref);
    });

    const { listing, missing } = await a.listings.createDraft(
      { type: 'plot', title: 'Atarra Road Plot', locality: 'Atarra Road, Atarra' },
      [{ url: '/media/wa/x.jpg', kind: 'image' }],
    );
    expect(listing.ref).toBe('BP-003');
    expect(listing.status).toBe('draft');
    expect(listing.areaSlug).toBe('atarra');
    expect(listing.draftToken).toBeTruthy();
    expect(missing).toEqual(['priceInr']);
    await expect(a.listings.publish(listing.ref)).rejects.toBeInstanceOf(ListingError);

    await a.listings.update(listing.ref, { priceInr: 1200, priceUnit: 'per_sqft', sizeSqft: 1000 });
    const live = await a.listings.publish(listing.ref);
    expect(live.status).toBe('live');
    expect(live.draftToken).toBeNull();
    await a.bus.deliver();
    expect(published).toEqual(['BP-003']);
  });

  it('resolves spoken references and filters by budget', async () => {
    const a = app();
    expect((await a.listings.resolve('medical line wala plot'))?.ref).toBe('BP-001');
    expect((await a.listings.resolve('bp 2 ka rate badlo'))?.ref).toBe('BP-002');
    const cheap = await a.listings.search({ type: 'house', maxBudgetInr: 5000000 });
    expect(cheap).toEqual([]);
    const fits = await a.listings.search({ type: 'house', maxBudgetInr: 14000000 });
    expect(fits.map((l) => l.ref)).toEqual(['BP-002']);
  });

  it('marks sold and keeps sold listings public', async () => {
    const a = app();
    await a.listings.markSold('BP-002');
    expect((await a.listings.listLive()).map((l) => l.ref)).not.toContain('BP-002');
    expect((await a.listings.listPublic()).map((l) => l.ref)).toContain('BP-002');
  });
});
