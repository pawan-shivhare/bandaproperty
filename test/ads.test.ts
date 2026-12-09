import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { caps } from '../src/core/config';
import { runCron, DAILY_CRON } from '../src/cron';
import { MetaAdsClient } from '../src/integrations/meta-ads';
import { MetaGraph } from '../src/integrations/meta-graph';
import type { AdIds, AdsPort, CreateAdInput, DailyInsight } from '../src/services/ads';
import type { Provider, ProviderChatInput, ProviderChatOutput } from '../src/services/llm-gateway';
import { ConversationEngine } from '../src/services/messaging/engine';
import { MemoryState } from '../src/services/messaging/state';
import { call, Clock, FakeWhatsApp, msg, say, ScriptedProvider } from './helpers';

const OWNER = '919999999999';
const DAY = 86_400_000;

class FakeAds implements AdsPort {
  created: CreateAdInput[] = [];
  statuses: [string, string][] = [];
  spend = 0;
  conversations = 0;
  fail: Error | null = null;
  async createPaused(input: CreateAdInput): Promise<AdIds> {
    if (this.fail) throw this.fail;
    this.created.push(input);
    const n = this.created.length;
    return { campaignId: `c${n}`, adSetId: `s${n}`, adId: `a${n}` };
  }
  async setStatus(campaignId: string, status: 'ACTIVE' | 'PAUSED' | 'ARCHIVED') {
    this.statuses.push([campaignId, status]);
  }
  async insights() {
    return { spendInr: this.spend, conversations: this.conversations };
  }
  daily: DailyInsight[] = [];
  async dailyInsights() {
    return this.daily;
  }
}

/** Answers ad-copy and social-caption requests (both may run when a listing goes live). */
class CopyProvider implements Provider {
  calls: ProviderChatInput[] = [];
  adCopy = { primaryText: 'Banda ke Civil Lines mein naya ghar! Sirf ₹40 lakh!\nParivaar ke liye pakki sadak aur bijli.', headline: 'Civil Lines mein ghar' };
  async chat(input: ProviderChatInput): Promise<ProviderChatOutput> {
    this.calls.push(input);
    const system = String(input.messages[0]?.content ?? '');
    if (system.includes('ad ke liye')) return say(JSON.stringify(this.adCopy));
    return say(JSON.stringify({ hook: 'Naya ghar', body: 'Achhi jagah.', hashtags: [] }));
  }
}

function setup(opts: { dryRun?: boolean; port?: FakeAds | null } = {}) {
  const pending: Promise<unknown>[] = [];
  const wa = new FakeWhatsApp();
  const ads = opts.port === undefined ? new FakeAds() : opts.port;
  const llm = new CopyProvider();
  const clock = new Clock(Date.parse('2026-12-09T06:00:00Z'));
  const app = createApp(env, {
    defer: (p) => pending.push(p.catch(() => {})),
    now: clock.now,
    wa,
    llmProviders: { groq: llm },
    publishers: {},
    adsPort: ads,
    dryRun: opts.dryRun ?? false,
    conversations: { setMode: async () => {} },
  });
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  return { app, wa, ads: ads!, llm, clock, settle };
}

async function liveListing(app: ReturnType<typeof setup>['app'], title = 'Civil Lines Ghar') {
  const { listing } = await app.listings.createDraft(
    { type: 'house', title, locality: 'Civil Lines, Banda', priceInr: 4_500_000, sizeSqft: 1200 },
    [{ url: '/media/wa/2026/12/ad.jpg', kind: 'image' }],
  );
  await app.listings.publish(listing.ref);
  return listing.ref;
}

beforeEach(async () => {
  await env.DB.exec(`DELETE FROM ad_campaigns; DELETE FROM approvals;`);
});

describe('ads pipeline', () => {
  it('proposes a paused Click-to-WhatsApp campaign when a listing goes live, and starts it on Haan', async () => {
    const { app, wa, ads, clock, settle } = setup();
    const ref = await liveListing(app);
    await settle();

    // Created on Meta, paused, with copy from the AI but price and place from the database
    expect(ads.created).toHaveLength(1);
    const input = ads.created[0]!;
    expect(input).toMatchObject({ dailyBudgetInr: caps.ads.dailyBudgetInr, radiusKm: 30, specialAdCategories: ['HOUSING'] });
    expect(input.imageUrl).toBe('https://test.bandaproperty.local/media/wa/2026/12/ad.jpg');
    expect(input.primaryText).toContain('💰 ₹45 Lakh');
    expect(input.primaryText).toContain('📍 Civil Lines, Banda');
    expect(input.primaryText).not.toContain('40 lakh');
    expect(input.primaryText).toContain('Parivaar ke liye pakki sadak aur bijli.');
    expect(Date.parse(input.endTime) - Date.parse(input.startTime)).toBeGreaterThan(6 * DAY);

    const [campaign] = await app.ads.forListing(ref, ['awaiting_approval']);
    expect(campaign).toMatchObject({ metaCampaignId: 'c1', metaAdId: 'a1', status: 'awaiting_approval' });

    // The owner is asked with the max spend in plain numbers
    const tpl = wa.templates.at(-1)!;
    expect(tpl.name).toBe('approval_request');
    expect(tpl.params.join(' ')).toContain('₹300/din × 7 din (max ₹2,100)');
    const yes = tpl.buttons![0]!;

    const engine = new ConversationEngine(app, new MemoryState());
    await engine.ingest(msg(OWNER, { type: 'button', buttonId: yes, text: 'Haan' }, clock.t));
    await engine.run();
    await settle();
    expect(ads.statuses).toEqual([['c1', 'ACTIVE']]);
    expect((await app.ads.get(campaign!.id))!.status).toBe('active');

    // An ad click finds its listing
    expect(await app.ads.listingForAd('a1')).toBe(ref);
  });

  it('keeps the total of daily budgets within the cap', async () => {
    const { app, ads, settle } = setup();
    await liveListing(app, 'Pehla Ghar');
    await settle();
    expect(ads.created).toHaveLength(1);

    // The first ad holds the whole daily cap, so the second cannot start
    const second = await liveListing(app, 'Doosra Ghar');
    await settle();
    expect(ads.created).toHaveLength(1);
    const res = await app.ads.propose(second);
    expect(res.campaign).toBeUndefined();
    expect(res.message).toContain('budget');

    // Asking for a smaller first ad leaves room for a second one
    await env.DB.exec(`DELETE FROM ad_campaigns`);
    const a = await app.ads.propose(second, { dailyBudgetInr: 200, days: 3 });
    expect(a.campaign).toMatchObject({ dailyBudgetInr: 200, days: 3 });
    const third = await liveListing(app, 'Teesra Ghar');
    await settle();
    expect(ads.created.at(-1)!.dailyBudgetInr).toBe(caps.ads.dailyBudgetInr - 200);
    expect((await app.ads.forListing(third, ['awaiting_approval']))[0]!.dailyBudgetInr).toBe(100);
  });

  it('archives on Nahi, and pauses at once when the listing is sold', async () => {
    const { app, ads, settle } = setup();
    const ref = await liveListing(app);
    await settle();
    const [c] = await app.ads.forListing(ref, ['awaiting_approval']);
    const approval = (await app.approvals.pending()).find((a) => a.subjectId === c!.id)!;

    await app.approvals.decide(approval.id, true, OWNER);
    await settle();
    expect((await app.ads.get(c!.id))!.status).toBe('active');

    await app.listings.markSold(ref);
    await settle();
    expect(ads.statuses.at(-1)).toEqual(['c1', 'PAUSED']);
    expect(await app.ads.get(c!.id)).toMatchObject({ status: 'paused', pauseReason: 'sold' });

    // A rejected proposal is archived on Meta
    const other = await liveListing(app, 'Naya Plot Ghar');
    await settle();
    const [c2] = await app.ads.forListing(other, ['awaiting_approval']);
    const approval2 = (await app.approvals.pending()).find((a) => a.subjectId === c2!.id)!;
    await app.approvals.decide(approval2.id, false, OWNER);
    await settle();
    expect(ads.statuses.at(-1)).toEqual(['c2', 'ARCHIVED']);
    expect((await app.ads.get(c2!.id))!.status).toBe('rejected');
  });

  it('pauses a campaign whose cost per lead is too high, and completes it at the end date', async () => {
    const { app, wa, ads, clock, settle } = setup();
    await app.leads.touchInbound(OWNER); // owner chatted today, so alerts go as plain messages
    const ref = await liveListing(app);
    await settle();
    const [c] = await app.ads.forListing(ref, ['awaiting_approval']);
    await app.ads.onApproval(c!.id, true);

    // ₹200 spent, 2 chats → ₹100/lead: fine
    ads.spend = 200;
    ads.conversations = 2;
    await runCron(app, DAILY_CRON);
    expect((await app.ads.get(c!.id))!).toMatchObject({ status: 'active', spendInr: 200, conversations: 2 });

    // ₹320 spent, still 2 chats → ₹160/lead > ₹150 cap, and spend ≥ 2 × cap → pause
    ads.spend = 320;
    await runCron(app, DAILY_CRON);
    expect(await app.ads.get(c!.id)).toMatchObject({ status: 'paused' });
    expect(ads.statuses.at(-1)).toEqual(['c1', 'PAUSED']);
    // The pause alert, then the daily report the same cron run sends
    expect(wa.textsTo(OWNER).at(-2)).toContain(`⏸️ ${ref} ka ad roka gaya`);
    expect(wa.textsTo(OWNER).at(-1)).toContain('📊 Roz ka hisaab');

    // A second campaign that runs to its end date is completed with a summary
    await app.ads.pauseForListing(ref, 'test'); // nothing active left for this listing
    const fresh = await app.ads.propose(ref, { days: 2 });
    await app.ads.onApproval(fresh.campaign!.id, true);
    ads.spend = 100;
    ads.conversations = 4;
    clock.advance(3 * DAY);
    await settle();
    await app.ads.guard();
    // Three days later the owner's 24-hour window has closed, so the summary goes as a template
    expect(wa.templates.at(-1)).toMatchObject({ name: caps.whatsapp.ownerAlertTemplate });
    expect(wa.templates.at(-1)!.params[0]).toContain('ka ad poora hua');
    expect(await app.ads.get(fresh.campaign!.id)).toMatchObject({ status: 'completed', pauseReason: 'completed' });
  });

  it('logs instead of creating anything in DRY_RUN, and needs a photo', async () => {
    const { app, ads, settle } = setup({ dryRun: true });
    const ref = await liveListing(app);
    await settle();
    expect(ads.created).toHaveLength(0);
    const [c] = await app.ads.forListing(ref, ['awaiting_approval']);
    expect(c!.metaCampaignId).toBeNull();
    const approval = (await app.approvals.pending()).find((a) => a.subjectId === c!.id)!;
    expect(approval.summary).toContain('TEST MODE');
    await app.approvals.decide(approval.id, true, OWNER);
    await settle();
    expect(ads.statuses).toEqual([]);
    expect((await app.ads.get(c!.id))!.status).toBe('active');

    const { listing } = await app.listings.createDraft({ type: 'plot', title: 'Bina Photo Plot', locality: 'Atarra', priceInr: 900_000 });
    await app.listings.publish(listing.ref);
    expect((await app.ads.propose(listing.ref)).message).toContain('photo');
  });

  it('does nothing without an ad account, and records Meta errors', async () => {
    const none = setup({ port: null });
    const ref = await liveListing(none.app);
    await none.settle();
    expect(await none.app.ads.forListing(ref, ['awaiting_approval', 'failed'])).toEqual([]);

    const { app, ads, settle } = setup();
    ads.fail = new Error('Graph API 400: Invalid parameter');
    const r2 = await liveListing(app, 'Galat Ghar');
    await settle();
    const [failed] = await app.ads.forListing(r2, ['failed']);
    expect(failed!.error).toContain('Invalid parameter');
    expect((await app.approvals.pending()).some((a) => a.subjectId === failed!.id)).toBe(false);
  });
});

describe('owner commands', () => {
  it('"BP-xxx ka ad chalao 200 roz, 5 din" proposes an ad and waits for Haan', async () => {
    const { app, ads, clock, settle } = setup({ port: new FakeAds() });
    const { listing } = await app.listings.createDraft(
      { type: 'plot', title: 'Mahoba Road Plot', locality: 'Mahoba Road, Banda', priceInr: 1_200_000 },
      [{ url: '/media/wa/2026/12/plot.jpg', kind: 'image' }],
    );
    caps.ads.autoPropose = false;
    try {
      await app.listings.publish(listing.ref);
      await settle();
    } finally {
      caps.ads.autoPropose = true;
    }
    expect(ads.created).toHaveLength(0);

    const groq = new ScriptedProvider([
      call('propose_ad', { listing: listing.ref, dailyBudgetInr: 200, days: 5 }),
      say(JSON.stringify({ primaryText: 'Mahoba Road par seedha plot, pakki sadak.', headline: 'Mahoba Road Plot' })),
      say('Ad taiyaar hai, ₹200/din × 5 din. Neeche Haan dabayein.'),
    ]);
    const owner = createApp(env, { now: clock.now, wa: new FakeWhatsApp(), llmProviders: { groq }, publishers: {}, adsPort: ads, dryRun: false, conversations: { setMode: async () => {} } });
    const engine = new ConversationEngine(owner, new MemoryState());
    await engine.ingest(msg(OWNER, { text: `${listing.ref} ka ad chalao, 200 roz, 5 din` }, clock.t));
    await engine.run();

    expect(ads.created.at(-1)).toMatchObject({ dailyBudgetInr: 200 });
    const [c] = await owner.ads.forListing(listing.ref, ['awaiting_approval']);
    expect(c).toMatchObject({ dailyBudgetInr: 200, days: 5 });
    expect(ads.statuses).toEqual([]); // nothing spends before Haan
  });
});

describe('Meta Ads client', () => {
  it('sends the Click-to-WhatsApp campaign → ad set → image → creative → ad sequence', async () => {
    const requests: { url: string; body?: Record<string, unknown> }[] = [];
    const fake: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith('https://site.example/')) return new Response(new Uint8Array([1, 2, 3]));
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      requests.push({ url, body });
      if (url.endsWith('/campaigns')) return Response.json({ id: 'C1' });
      if (url.endsWith('/adsets')) return Response.json({ id: 'S1' });
      if (url.endsWith('/adimages')) return Response.json({ images: { bytes: { hash: 'H1' } } });
      if (url.endsWith('/adcreatives')) return Response.json({ id: 'CR1' });
      if (url.endsWith('/ads')) return Response.json({ id: 'A1' });
      if (url.includes('/insights'))
        return Response.json({ data: [{ spend: '123.45', actions: [{ action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '6' }] }] });
      return Response.json({ success: true });
    };
    const client = new MetaAdsClient(new MetaGraph('v26.0', fake), {
      adAccountId: '555',
      token: 'tok',
      pageId: 'PAGE',
      whatsappNumber: '91 79857 20515',
      fetch: fake,
    });
    const ids = await client.createPaused({
      name: 'BP-001 test',
      dailyBudgetInr: 300,
      startTime: '2026-12-09T06:10:00Z',
      endTime: '2026-12-16T06:00:00Z',
      imageUrl: 'https://site.example/a.jpg',
      primaryText: 'Text',
      headline: 'Head',
      center: { lat: 25.4796, lng: 80.3355 },
      radiusKm: 30,
      ageRange: [24, 65],
      specialAdCategories: ['HOUSING'],
      specialAdCategoryCountries: ['IN'],
    });
    expect(ids).toEqual({ campaignId: 'C1', adSetId: 'S1', adId: 'A1' });
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
      '/v26.0/act_555/campaigns',
      '/v26.0/act_555/adsets',
      '/v26.0/act_555/adimages',
      '/v26.0/act_555/adcreatives',
      '/v26.0/act_555/ads',
    ]);
    const [campaign, adset, image, creative] = requests.map((r) => r.body!);
    expect(campaign).toMatchObject({ status: 'PAUSED', objective: 'OUTCOME_ENGAGEMENT', special_ad_categories: ['HOUSING'], special_ad_category_country: ['IN'] });
    expect(adset).toMatchObject({
      campaign_id: 'C1',
      daily_budget: 30000,
      destination_type: 'WHATSAPP',
      optimization_goal: 'CONVERSATIONS',
      promoted_object: { page_id: 'PAGE', whatsapp_phone_number: '+917985720515' },
    });
    const targeting = adset!.targeting as Record<string, unknown>;
    expect(targeting.age_min).toBeUndefined(); // housing ads may not target by age
    expect(image).toEqual({ bytes: 'AQID' });
    expect(creative).toMatchObject({ object_story_spec: { page_id: 'PAGE', link_data: { image_hash: 'H1', call_to_action: { type: 'WHATSAPP_MESSAGE' } } } });

    expect(await client.insights('C1')).toEqual({ spendInr: 123.45, conversations: 6 });
    await client.setStatus('C1', 'ACTIVE');
    expect(requests.at(-1)).toMatchObject({ body: { status: 'ACTIVE' } });
    expect(new URL(requests.at(-1)!.url).pathname).toBe('/v26.0/C1');
  });
});
