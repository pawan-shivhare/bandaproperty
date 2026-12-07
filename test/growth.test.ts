import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app';
import { caps } from '../src/core/config';
import { DAILY_CRON, runCron } from '../src/index';
import type { LeadPatch } from '../src/services/leads';
import { priceText, type Listing } from '../src/services/listings';
import { ConversationEngine } from '../src/services/messaging/engine';
import { MemoryState } from '../src/services/messaging/state';
import { matches } from '../src/services/outreach';
import { renderReport, type ReportData } from '../src/services/reports';
import { call, Clock, FakeWhatsApp, msg, say, ScriptedProvider, testApp } from './helpers';

const OWNER = '919999999999';
const DAY = 86_400_000;
const MONDAY = Date.parse('2026-12-07T03:30:00Z'); // 9:00 IST
const TUESDAY = MONDAY + DAY;

beforeEach(async () => {
  await env.DB.exec(
    `DELETE FROM lead_matches; DELETE FROM leads; DELETE FROM contacts; DELETE FROM wa_outbound; DELETE FROM llm_calls; DELETE FROM approvals; DELETE FROM social_posts; DELETE FROM ad_campaigns; DELETE FROM shorts;`,
  );
});

afterEach(() => {
  caps.outreach.googleReviewUrl = '';
});

/** A buyer who last messaged `daysAgo` days ago, with what they told the bot. */
async function buyer(app: App, clock: Clock, phone: string, o: LeadPatch & { daysAgo: number; optIn?: boolean; stopped?: boolean; channel?: 'ad' }) {
  const now = clock.t;
  clock.t = now - o.daysAgo * DAY;
  await app.leads.touchInbound(phone);
  let lead = await app.leads.open(phone, o.channel ? { channel: o.channel } : {});
  const { daysAgo: _d, optIn, stopped, channel: _c, ...patch } = o;
  lead = await app.leads.update(lead.id, patch);
  clock.t = now;
  if (optIn) await app.leads.setOptIn(phone, true);
  if (stopped) await app.leads.stop(phone);
  return lead;
}

async function liveListing(app: App, fields: { type: Listing['type'] & string; title: string; locality: string; priceInr: number }) {
  const { listing } = await app.listings.createDraft(fields, [{ url: '/media/wa/2026/12/p.jpg', kind: 'image' }]);
  return app.listings.publish(listing.ref);
}

/** Everything the owner received: normal messages and template parameters. */
const toOwner = (wa: FakeWhatsApp) => [...wa.textsTo(OWNER), ...wa.templates.filter((t) => t.to === OWNER).flatMap((t) => t.params)].join('\n');

describe('matching rules', () => {
  const plot = { type: 'plot', areaSlug: 'atarra', locality: 'Atarra Road, Atarra' } as Listing;
  it.each([
    ['type + budget fit', { preferredType: 'plot', budgetInr: 1_000_000 }, 950_000, true],
    ['type + area fit', { preferredType: 'plot', preferredArea: 'Atarra' }, 950_000, true],
    ['area by locality words', { preferredArea: 'atarra road', budgetInr: 900_000 }, 950_000, true],
    ['one signal is not enough', { preferredType: 'plot' }, 950_000, false],
    ['wrong type', { preferredType: 'house', budgetInr: 1_000_000 }, 950_000, false],
    ['wrong area', { preferredType: 'plot', preferredArea: 'Naraini' }, 950_000, false],
    ['over budget (more than 15%)', { preferredType: 'plot', budgetInr: 800_000 }, 950_000, false],
    ['far under budget', { preferredType: 'plot', budgetInr: 3_000_000 }, 950_000, false],
    ['no price known', { preferredType: 'plot', budgetInr: 1_000_000 }, undefined, false],
  ])('%s', (_name, lead, total, expected) => {
    expect(matches(plot, total, lead as Parameters<typeof matches>[2])).toBe(expected);
  });
});

describe('new-listing matches', () => {
  it('tells fitting, opted-in buyers once: a message inside 24 hours, a template outside, nothing without opt-in', async () => {
    const clock = new Clock(TUESDAY);
    const { app, wa, settle } = testApp({ clock });
    await buyer(app, clock, '918800000001', { name: 'Ramesh Kumar', preferredType: 'plot', preferredArea: 'Atarra', budgetInr: 1_000_000, daysAgo: 0.5, optIn: true });
    await buyer(app, clock, '918800000002', { name: 'Suresh', preferredType: 'plot', budgetInr: 900_000, daysAgo: 5, optIn: true });
    await buyer(app, clock, '918800000003', { preferredType: 'plot', preferredArea: 'Atarra', daysAgo: 5 }); // never opted in
    await buyer(app, clock, '918800000004', { preferredType: 'plot', preferredArea: 'Atarra', daysAgo: 5, optIn: true, stopped: true });
    await buyer(app, clock, '918800000005', { preferredType: 'house', preferredArea: 'Atarra', daysAgo: 1, optIn: true });
    await buyer(app, clock, '918800000006', { preferredArea: 'Atarra', daysAgo: 1, optIn: true });
    await buyer(app, clock, '918800000007', { preferredType: 'plot', budgetInr: 3_000_000, daysAgo: 1, optIn: true });

    const listing = await liveListing(app, { type: 'plot', title: 'Atarra Road Plot', locality: 'Atarra Road, Atarra', priceInr: 950_000 });
    await settle();

    const ramesh = wa.textsTo('918800000001').at(-1)!;
    expect(ramesh).toContain('Namaste Ramesh ji');
    expect(ramesh).toContain('Atarra Road Plot');
    expect(ramesh).toContain(priceText(listing));
    expect(ramesh).toContain(`/p/${listing.slug}`);
    expect(ramesh).toContain('STOP');
    expect(wa.templates.filter((t) => t.to === '918800000002')).toEqual([
      { to: '918800000002', name: 'new_listing_match', params: ['Suresh ji', 'Atarra Road Plot', 'Atarra Road, Atarra', priceText(listing)] },
    ]);
    for (const phone of ['918800000003', '918800000004', '918800000005', '918800000006', '918800000007']) {
      expect([...wa.textsTo(phone), ...wa.templates.filter((t) => t.to === phone)]).toEqual([]);
    }

    // An event retry sends nothing twice; a second listing the next day waits (3 days between alerts)
    expect(await app.outreach.matchNewListing(listing.ref)).toBe(0);
    clock.advance(DAY);
    await liveListing(app, { type: 'plot', title: 'Doosra Atarra Plot', locality: 'Atarra', priceInr: 980_000 });
    await settle();
    expect(wa.textsTo('918800000001')).toHaveLength(1);
    expect(wa.templates.filter((t) => t.to === '918800000002')).toHaveLength(1);
  });
});

describe('follow-ups and reviews', () => {
  it('follows up once with buyers who went quiet two days ago', async () => {
    const clock = new Clock(TUESDAY);
    const { app, wa } = testApp({ clock });
    const live = await liveListing(app, { type: 'house', title: 'Civil Lines Makaan', locality: 'Civil Lines, Banda', priceInr: 6_000_000 });
    const sold = await liveListing(app, { type: 'plot', title: 'Bika Hua Plot', locality: 'Banda', priceInr: 800_000 });
    await app.listings.markSold(sold.ref);

    await buyer(app, clock, '918800000011', { name: 'Harish', listingRef: live.ref, daysAgo: 2.5, optIn: true });
    await buyer(app, clock, '918800000012', { listingRef: sold.ref, daysAgo: 2.5, optIn: true });
    await buyer(app, clock, '918800000013', { budgetInr: 2_000_000, daysAgo: 1, optIn: true }); // too soon
    await buyer(app, clock, '918800000014', { budgetInr: 2_000_000, daysAgo: 2.5 }); // not opted in
    await buyer(app, clock, '918800000015', { daysAgo: 2.5, optIn: true }); // told us nothing

    expect(await app.outreach.followUps()).toBe(1);
    expect(wa.templates.filter((t) => t.name === 'lead_followup')).toEqual([
      { to: '918800000011', name: 'lead_followup', params: ['Harish ji', `Civil Lines Makaan (${live.ref})`] },
    ]);
    expect(await app.outreach.followUps()).toBe(0);
  });

  it('asks for a Google review a day after a closed deal, once, and only where allowed', async () => {
    caps.outreach.googleReviewUrl = 'https://g.page/r/banda-test/review';
    const clock = new Clock(TUESDAY);
    const { app, wa } = testApp({ clock });
    await buyer(app, clock, '918800000021', { name: 'Lalit', daysAgo: 3, optIn: true });
    await buyer(app, clock, '918800000022', { name: 'Mohan', daysAgo: 3 }); // not opted in, outside the window
    await buyer(app, clock, '918800000023', { name: 'Naresh', daysAgo: 3 });
    for (const p of ['918800000021', '918800000022', '918800000023']) expect(await app.leads.closeDeal(p)).toMatchObject({ status: 'closed' });

    expect(await app.outreach.reviewRequests()).toBe(0); // not a day yet
    clock.advance(1.2 * DAY);
    await app.leads.touchInbound('918800000023'); // Naresh messaged today: a normal message is fine
    expect(await app.outreach.reviewRequests()).toBe(2);
    expect(wa.templates.filter((t) => t.name === 'review_request')).toEqual([
      { to: '918800000021', name: 'review_request', params: ['Lalit ji', 'https://g.page/r/banda-test/review'] },
    ]);
    expect(wa.textsTo('918800000023').at(-1)).toContain('https://g.page/r/banda-test/review');
    expect(wa.textsTo('918800000022')).toEqual([]);
    expect(await app.outreach.reviewRequests()).toBe(0);
  });
});

describe('agents', () => {
  it('takes a seller\'s property details and hands them to Rajaram ji', async () => {
    const groq = new ScriptedProvider();
    const { app, wa, clock, settle } = testApp({ groq });
    const seller = '918800000031';
    groq.push(
      call('save_seller_property', { type: 'plot', locality: 'Atarra', size: '1000 sq ft', expectedPrice: '20 lakh' }),
      say('Dhanyavaad! Rajaram ji jald hi aapse baat karenge.'),
    );
    const engine = new ConversationEngine(app, new MemoryState());
    await engine.ingest(msg(seller, { text: 'Mujhe Atarra mein apna 1000 sqft plot bechna hai, 20 lakh chahiye' }, clock.t));
    await engine.run();
    await settle();

    const lead = (await app.leads.list({ limit: 5 })).find((l) => l.phone === seller)!;
    expect(lead).toMatchObject({ kind: 'seller', status: 'handed_off' });
    expect(lead.notes).toContain('Bechna: type: plot, jagah: Atarra, size: 1000 sq ft, maang: ₹20 Lakh');
    expect(toOwner(wa)).toContain('Property bechna chahte hain');
    expect(toOwner(wa)).toContain('maang: ₹20 Lakh');
  });

  it('records a buyer\'s yes to new-property alerts', async () => {
    const groq = new ScriptedProvider();
    const { app, clock } = testApp({ groq });
    const phone = '918800000032';
    groq.push(call('save_lead_details', { preferredType: 'plot', preferredArea: 'Atarra', wantsUpdates: true }), say('Theek hai, nayi property aate hi bata denge.'));
    const engine = new ConversationEngine(app, new MemoryState());
    await engine.ingest(msg(phone, { text: 'haan bata dena, Atarra mein plot chahiye' }, clock.t));
    await engine.run();
    expect(await app.leads.contact(phone)).toMatchObject({ marketingOptIn: true, stopped: false });
  });

  it('owner: "deal ho gayi" closes the enquiry and offers to mark the property sold; "hafte ka hisaab" sends the report', async () => {
    const groq = new ScriptedProvider();
    const { app, wa, clock, settle } = testApp({ groq });
    const listing = await liveListing(app, { type: 'plot', title: 'Mahoba Road Plot', locality: 'Mahoba Road, Banda', priceInr: 1_500_000 });
    await buyer(app, clock, '918800000041', { name: 'Prakash', listingRef: listing.ref, daysAgo: 1 });
    await settle();

    const engine = new ConversationEngine(app, new MemoryState());
    groq.push(call('close_deal', { phone: '88000 00041', listing: listing.ref }), say('Badhai ho! Neeche Haan dabayein toh property SOLD ho jayegi.'));
    await engine.ingest(msg(OWNER, { text: `Prakash ke saath ${listing.ref} ki deal ho gayi, number 8800000041` }, clock.t));
    await engine.run();
    expect((await app.leads.list({ limit: 5 })).find((l) => l.phone === '918800000041')).toMatchObject({ status: 'closed' });
    const confirm = wa.sent.filter((s) => s.to === OWNER).at(-1)!.msg;
    expect(confirm.kind).toBe('buttons');
    expect(confirm.kind === 'buttons' && confirm.body).toContain(`${listing.ref} ko SOLD`);
    expect((await app.listings.get(listing.ref))!.status).toBe('live'); // only after the tap

    groq.push(call('send_report', { days: 7 }), say('Report bhej di.'));
    clock.advance(60_000);
    await engine.ingest(msg(OWNER, { text: 'is hafte ka hisaab bhejo' }, clock.t));
    await engine.run();
    const texts = wa.textsTo(OWNER);
    expect(texts.at(-2)).toContain('📊 Hafte ka hisaab');
    expect(texts.at(-2)).toContain('🤝 Deal close: 1');
    expect(texts.at(-1)).toBe('Report bhej di.');
  });
});

describe('reports', () => {
  const base: ReportData = {
    kind: 'daily',
    from: new Date(TUESDAY - DAY),
    to: new Date(TUESDAY),
    leads: { newLeads: 0, sellers: 0, handedOff: 0, closed: 0, byChannel: {}, topListings: [] },
    listings: { live: 5, newLive: 0, sold: 0 },
    social: { published: {}, failed: 0 },
    ads: { active: 0, awaiting: 0, spendInr: 0, conversations: 0 },
    shorts: { made: 0, awaiting: 0, failed: 0 },
    approvalsPending: 0,
    ai: { calls: 0, failed: 0, fallbacks: 0, rateLimited: 0 },
    templates: { used: 3, cap: 300 },
    verifyPending: 14,
  };

  it('keeps a quiet day short', () => {
    expect(renderReport(base)).toBe(
      ['📊 Roz ka hisaab · 8 Dec', '👥 Nayi enquiry: 0', '🔥 Aapko diye serious buyer: 0', '🏠 Live properties: 5', '🤖 AI: 0 calls', '📨 Template messages is mahine: 3/300'].join('\n'),
    );
  });

  it('adds sources, conversion, ad cost and warnings in the weekly report', () => {
    const text = renderReport({
      ...base,
      kind: 'weekly',
      from: new Date(MONDAY - 7 * DAY),
      to: new Date(MONDAY),
      leads: { newLeads: 10, sellers: 1, handedOff: 4, closed: 1, byChannel: { ad: 6, web: 3, fb: 1 }, topListings: [{ ref: 'BP-002', n: 5 }, { ref: 'BP-001', n: 2 }] },
      listings: { live: 6, newLive: 1, sold: 1 },
      social: { published: { facebook: 3, instagram: 3, youtube: 1 }, failed: 1 },
      ads: { active: 1, awaiting: 1, spendInr: 900, conversations: 12 },
      shorts: { made: 1, awaiting: 1, failed: 0 },
      approvalsPending: 2,
      ai: { calls: 200, failed: 40, fallbacks: 25, rateLimited: 30 },
      templates: { used: 250, cap: 300 },
    });
    expect(text).toContain('📊 Hafte ka hisaab · 30 Nov – 7 Dec');
    expect(text).toContain('👥 Nayi enquiry: 10 (WhatsApp ad 6, Website 3, Facebook 1)');
    expect(text).toContain('🏠 Live properties: 6 (nayi 1, biki 1)');
    expect(text).toContain('📱 Posts: Facebook 3 · Instagram 3 · YouTube 1');
    expect(text).toContain('🎬 Shorts: 1 bane, 1 aapke Haan ka intezaar');
    expect(text).toContain('📣 Ads: 1 chal rahe · ab tak ₹900 · 12 chats · 1 approval baaki');
    expect(text).toContain('⭐ Sabse zyada poochhi gayi: BP-002 (5), BP-001 (2)');
    expect(text).toContain('📈 Enquiry se serious buyer: 40%');
    expect(text).toContain('💸 Ad se ek enquiry: ~₹150');
    expect(text).toContain('📝 Bot ki jaankari mein 14 baatein');
    expect(text).toContain('Paid model jodne ka samay');
    expect(text).toContain('Template limit ke paas');
  });

  it('sends the weekly report on Monday mornings and the daily one otherwise, from live numbers', async () => {
    const clock = new Clock(MONDAY);
    const { app, wa } = testApp({ clock });
    await buyer(app, clock, '918800000051', { daysAgo: 0.2, channel: 'ad' });
    await buyer(app, clock, '918800000052', { daysAgo: 0.1, channel: 'ad' });
    const third = await buyer(app, clock, '918800000053', { daysAgo: 0.1 });
    await app.leads.handoff(third.id, 'wants_call');

    await runCron(app, DAILY_CRON);
    const monday = toOwner(wa);
    expect(monday).toContain('📊 Hafte ka hisaab');
    expect(monday).toContain('👥 Nayi enquiry: 3 (WhatsApp ad 2, WhatsApp 1)');
    expect(monday).toContain('🔥 Aapko diye serious buyer: 1');

    clock.t = TUESDAY;
    expect(await app.reports.sendScheduled()).toBe('daily');
  });
});
