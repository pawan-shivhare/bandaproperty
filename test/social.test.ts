import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { caps } from '../src/core/config';
import { runCron, DAILY_CRON } from '../src/index';
import { FacebookPagePublisher, InstagramPublisher, MetaGraph } from '../src/integrations/meta-graph';
import { ConversationEngine } from '../src/services/messaging/engine';
import { MemoryState } from '../src/services/messaging/state';
import type { PublishInput, Publisher } from '../src/services/social';
import { Clock, FakeWhatsApp, msg, say, ScriptedProvider } from './helpers';

const HOUR = 3_600_000;

class FakePublisher implements Publisher {
  posts: PublishInput[] = [];
  failNext = 0;
  constructor(readonly platform: 'facebook' | 'instagram') {}
  async publish(input: PublishInput) {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('Graph API 500: temporary');
    }
    this.posts.push(input);
    return { id: `${this.platform}_${this.posts.length}`, permalink: `https://example.com/${this.platform}/${this.posts.length}` };
  }
}

function setup(opts: { dryRun?: boolean; clock?: Clock } = {}) {
  const pending: Promise<unknown>[] = [];
  const groq = new ScriptedProvider();
  const wa = new FakeWhatsApp();
  const fb = new FakePublisher('facebook');
  const ig = new FakePublisher('instagram');
  const clock = opts.clock ?? new Clock(Date.parse('2026-12-08T06:00:00Z')); // 11:30 IST
  const app = createApp(env, {
    defer: (p) => pending.push(p.catch(() => {})),
    now: clock.now,
    wa,
    llmProviders: { groq },
    publishers: { facebook: fb, instagram: ig },
    dryRun: opts.dryRun ?? false,
    conversations: { setMode: async () => {} },
  });
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  return { app, groq, wa, fb, ig, clock, settle };
}

const copy = (hook: string, body: string) => say(JSON.stringify({ hook, body, hashtags: ['IndiraNagar', '#BandaHomes'] }));

beforeEach(async () => {
  await env.DB.exec(`DELETE FROM social_posts; DELETE FROM approvals;`);
});

afterEach(() => {
  caps.social.requireApproval = false;
});

describe('social pipeline', () => {
  it('plans FB + Instagram posts when a listing goes live, with prices from the database only', async () => {
    const { app, groq, settle } = setup();
    const { listing } = await app.listings.createDraft(
      { type: 'house', title: 'Civil Lines Duplex', locality: 'Civil Lines, Banda', priceInr: 9_500_000, sizeSqft: 2000, highlights: ['Corner'] },
      [{ url: '/media/wa/2026/12/a.jpg', kind: 'image' }],
    );
    groq.push(copy('🏡 Civil Lines mein sapno ka ghar! Sirf ₹50 lakh!', 'Corner plot par bana duplex.\nAbhi sirf 40 lakh mein!\nParivaar ke liye perfect.'));
    await app.listings.publish(listing.ref);
    await settle();

    const posts = await app.social.forListing(listing.ref);
    expect(posts.map((p) => [p.platform, p.kind, p.status])).toEqual([
      ['facebook', 'new_listing', 'scheduled'],
      ['instagram', 'new_listing', 'scheduled'],
    ]);
    const [fbPost, igPost] = posts as [(typeof posts)[0], (typeof posts)[0]];
    expect(fbPost.caption).toContain('💰 ₹95 Lakh');
    expect(fbPost.caption).not.toContain('50 lakh');
    expect(fbPost.caption).not.toContain('40 lakh');
    expect(fbPost.caption).toContain('Parivaar ke liye perfect.');
    expect(fbPost.caption).toContain(`https://wa.me/910000000000?text=`);
    expect(decodeURIComponent(fbPost.caption)).toContain(`[${listing.ref} · fb]`);
    expect(fbPost.caption).toContain(`/p/${listing.slug}`);
    expect(igPost.caption).toContain(`message mein "${listing.ref}" likhein`);
    expect(igPost.caption).toContain('#IndiraNagar #BandaHomes #Banda');
    expect(fbPost.media).toEqual(['https://test.bandaproperty.local/media/wa/2026/12/a.jpg']);
    expect(groq.calls[0]!.json).toBeDefined(); // structured output requested

    // Event retries must not plan a second batch
    expect(await app.social.planForListing(listing.ref, 'new_listing')).toBeNull();
  });

  it('publishes due posts, retries failures, and gives up after 3 attempts', async () => {
    const { app, groq, fb, ig, clock } = setup();
    groq.push(new Error('AI down')); // falls back to the fixed caption
    const batch = await app.social.planForListing('BP-002', 'reshare');
    expect((await app.social.batch(batch!))[0]!.caption).toContain('Abhi bhi available: Indira Nagar House');

    ig.failNext = 5;
    const r = await app.social.publishDue();
    expect(r).toEqual({ published: 1, deferred: 0, failed: 1 });
    expect(fb.posts[0]!.images).toEqual(['https://test.bandaproperty.local/images/house-indira-1.jpeg']);
    let posts = await app.social.batch(batch!);
    expect(posts.map((p) => p.status)).toEqual(['published', 'scheduled']);
    expect(posts[0]!.permalink).toBe('https://example.com/facebook/1');

    for (let i = 0; i < 2; i++) {
      clock.advance(31 * 60_000);
      await app.social.publishDue();
    }
    posts = await app.social.batch(batch!);
    expect(posts[1]).toMatchObject({ status: 'failed', attempts: 3, error: 'Graph API 500: temporary' });
  });

  it('only logs in DRY_RUN', async () => {
    const { app, groq, fb } = setup({ dryRun: true });
    groq.push(copy('Medical Line plots', 'Hospital road par premium plotting.'));
    const batch = await app.social.planForListing('BP-001', 'reshare');
    await app.social.publishDue();
    expect(fb.posts).toEqual([]);
    expect((await app.social.batch(batch!)).map((p) => p.status)).toEqual(['dry_run', 'dry_run']);
  });

  it('respects posting hours (IST) and the daily cap', async () => {
    const night = new Clock(Date.parse('2026-12-09T17:00:00Z')); // 22:30 IST
    const { app, groq, fb } = setup({ clock: night });
    groq.push(copy('Plot', 'Achhi jagah.'));
    const batch = await app.social.planForListing('BP-001', 'reshare');
    const [first] = await app.social.batch(batch!);
    expect(first!.scheduledAt).toBe('2026-12-10T04:00:00.000Z'); // 09:30 IST next day
    expect(app.social.nextSlot(new Date('2026-12-10T02:00:00Z')).toISOString()).toBe('2026-12-10T04:00:00.000Z'); // 07:30 IST → 09:30
    expect(fb.posts).toEqual([]);

    const day = setup({ clock: new Clock(Date.parse('2026-12-11T06:00:00Z')) });
    for (let i = 0; i < 4; i++) {
      day.groq.push(new Error('no ai'));
      await day.app.social.planForListing('BP-002', 'reshare');
    }
    await day.app.social.publishDue(20);
    expect(day.fb.posts).toHaveLength(3);
    expect(day.ig.posts).toHaveLength(3);
  });

  it('stops scheduled posts when a listing is sold and posts a "bik gaya" update', async () => {
    const { app, groq, settle } = setup({ clock: new Clock(Date.parse('2026-12-12T06:00:00Z')) });
    const { listing } = await app.listings.createDraft(
      { type: 'plot', title: 'Naraini Road Plot', locality: 'Naraini Road, Naraini', priceInr: 800_000 },
      [{ url: '/media/wa/2026/12/n.jpg', kind: 'image' }],
    );
    groq.push(new Error('no ai'));
    await app.listings.publish(listing.ref);
    await settle();
    groq.push(copy('🎉 Naraini Road ka plot bik gaya!', 'Aapke bharose ke liye dhanyavaad.'));
    await app.listings.markSold(listing.ref);
    await settle();
    const posts = await app.social.forListing(listing.ref);
    const sold = posts.filter((p) => p.kind === 'sold');
    expect(posts.filter((p) => p.kind === 'new_listing').map((p) => p.status)).toEqual(['cancelled', 'cancelled']);
    expect(sold.map((p) => p.status)).toEqual(['scheduled', 'scheduled']);
    expect(sold[0]!.caption).not.toContain('💰');
    expect(sold[0]!.caption).toContain('bik gaya');
  });

  it('plans re-shares for listings not posted recently (cron)', async () => {
    const { app, groq, clock } = setup({ clock: new Clock(Date.parse('2027-01-20T03:30:00Z')) });
    for (let i = 0; i < 6; i++) groq.push(new Error('no ai'));
    await runCron(app, DAILY_CRON);
    const planned = await app.social.forListing('BP-001');
    expect(planned.map((p) => [p.platform, p.status])).toEqual([
      ['facebook', 'published'],
      ['instagram', 'published'],
    ]);
    expect(planned[0]!.publishedAt).toBe(clock.now().toISOString()); // 09:00 IST is inside posting hours
    // A second run the same day plans nothing new for BP-001
    const before = (await app.social.forListing('BP-001')).length;
    await app.social.planReshares();
    expect((await app.social.forListing('BP-001')).length).toBe(before);
  });
});

describe('approvals', () => {
  it('asks the owner with buttons, and the tap schedules the posts', async () => {
    caps.social.requireApproval = true;
    const { app, groq, wa, clock, settle } = setup({ clock: new Clock(Date.parse('2026-12-14T06:00:00Z')) });
    groq.push(copy('Medical Line plots', 'Hospital road par.'));
    const batch = (await app.social.planForListing('BP-001', 'reshare'))!;
    expect((await app.social.batch(batch)).map((p) => p.status)).toEqual(['awaiting_approval', 'awaiting_approval']);

    // Owner outside the 24h window → approval template with quick-reply payloads
    const tpl = wa.templates.at(-1)!;
    expect(tpl.name).toBe('approval_request');
    const [yes] = tpl.buttons!;
    expect(yes).toMatch(/^apr:[\w-]+:yes$/);

    // The owner taps "Haan" → engine → approval.granted → posts scheduled
    const engine = new ConversationEngine(app, new MemoryState());
    await engine.ingest(msg('919999999999', { type: 'button', buttonId: yes, text: 'Haan' }, clock.t));
    await engine.run();
    await settle();
    expect(wa.textsTo('919999999999').at(-1)).toContain('✅ Approved');
    expect((await app.social.batch(batch)).map((p) => p.status)).toEqual(['scheduled', 'scheduled']);

    // A second tap changes nothing
    await engine.ingest(msg('919999999999', { type: 'button', buttonId: yes, text: 'Haan' }, clock.t));
    await engine.run();
    expect(wa.textsTo('919999999999').at(-1)).toContain('pehle hi ho chuka');
  });

  it('sends a photo preview and buttons inside the 24-hour window, and expires after 72 hours', async () => {
    caps.social.requireApproval = true;
    const { app, groq, wa, clock, settle } = setup({ clock: new Clock(Date.parse('2026-12-15T06:00:00Z')) });
    await app.leads.touchInbound('919999999999');
    groq.push(copy('Medical Line', 'Hospital road par plot.'));
    const batch = (await app.social.planForListing('BP-001', 'reshare'))!;
    const toOwner = wa.sent.filter((s) => s.to === '919999999999').map((s) => s.msg.kind);
    expect(toOwner).toEqual(['image', 'buttons']);

    clock.advance(73 * HOUR);
    expect(await app.approvals.expireOld()).toBeGreaterThanOrEqual(1);
    await settle();
    expect((await app.social.batch(batch)).map((p) => p.status)).toEqual(['skipped', 'skipped']);
  });
});

describe('meta graph publishers', () => {
  function graph() {
    const calls: { method: string; path: string; body?: any }[] = [];
    let n = 0;
    const fetcher = (async (url: string, init: RequestInit) => {
      const path = url.replace('https://graph.facebook.com/v26.0', '');
      const body = init.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ method: init.method!, path, body });
      if (path.includes('fields=status_code')) return Response.json({ status_code: n++ === 0 ? 'IN_PROGRESS' : 'FINISHED' });
      if (path.includes('fields=permalink')) return Response.json({ permalink: 'https://instagram.com/p/abc' });
      if (path.endsWith('/feed')) return Response.json({ id: 'page_post_9' });
      if (path.endsWith('/media_publish')) return Response.json({ id: 'ig_media_1' });
      return Response.json({ id: `obj${calls.length}`, post_id: body?.published ? 'page_post_1' : undefined });
    }) as unknown as typeof fetch;
    return { g: new MetaGraph('v26.0', fetcher), calls };
  }

  it('posts one or many photos to the Facebook Page', async () => {
    const { g, calls } = graph();
    const fb = new FacebookPagePublisher(g, 'PAGE', 'tok');
    expect(await fb.publish({ caption: 'Hi', images: ['https://x/a.jpg'] })).toEqual({ id: 'page_post_1', permalink: 'https://www.facebook.com/page_post_1' });
    expect(calls[0]).toEqual({ method: 'POST', path: '/PAGE/photos', body: { url: 'https://x/a.jpg', message: 'Hi', published: true } });

    await fb.publish({ caption: 'Two', images: ['https://x/a.jpg', 'https://x/b.jpg'] });
    expect(calls.slice(1).map((c) => c.path)).toEqual(['/PAGE/photos', '/PAGE/photos', '/PAGE/feed']);
    expect(calls[3]!.body).toEqual({ message: 'Two', attached_media: [{ media_fbid: 'obj2' }, { media_fbid: 'obj3' }] });
  });

  it('publishes an Instagram carousel after the container is ready', async () => {
    const { g, calls } = graph();
    const ig = new InstagramPublisher(g, 'IG', 'tok', (u) => `https://cdn${new URL(u).pathname}`, async () => {});
    const r = await ig.publish({ caption: 'Carousel', images: ['https://x/a.jpg', 'https://x/b.jpg'] });
    expect(r).toEqual({ id: 'ig_media_1', permalink: 'https://instagram.com/p/abc' });
    expect(calls[0]!.body).toEqual({ image_url: 'https://cdn/a.jpg', is_carousel_item: true });
    expect(calls[2]!.body).toEqual({ media_type: 'CAROUSEL', children: 'obj1,obj2', caption: 'Carousel' });
    expect(calls.filter((c) => c.path.includes('status_code'))).toHaveLength(2);
    expect(calls.find((c) => c.path === '/IG/media_publish')!.body).toEqual({ creation_id: 'obj3' });
  });
});
