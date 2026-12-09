import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { AnalyticsService } from '../src/services/analytics';
import { access } from '../src/services/admin';

const NOW = new Date('2030-01-31T00:00:00.000Z');
const at = (day: number) => `2030-01-${String(day).padStart(2, '0')}T10:00:00.000Z`;

async function seed() {
  const db = env.DB;
  const lead = (id: string, o: { phone: string; channel: string; day: number; status?: string; hot?: boolean; ref?: string; adId?: string; kind?: string; budget?: number }) =>
    db
      .prepare(
        `INSERT INTO leads (id, phone, kind, status, channel, listing_ref, ad_id, budget_inr, handed_off_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, o.phone, o.kind ?? 'buyer', o.status ?? 'new', o.channel, o.ref ?? null, o.adId ?? null, o.budget ?? null, o.hot ? at(o.day) : null, at(o.day), at(o.day));
  await db.batch([
    db.prepare(`INSERT INTO contacts (phone, marketing_opt_in, stopped, created_at, updated_at) VALUES ('a1', 1, 0, ?, ?), ('a2', 0, 1, ?, ?), ('a3', 0, 0, ?, ?)`).bind(at(5), at(5), at(6), at(6), at(7), at(7)),
    lead('an_l1', { phone: 'a1', channel: 'ad', day: 5, status: 'handed_off', hot: true, ref: 'BP-901', adId: 'AD9', budget: 4000000 }),
    lead('an_l2', { phone: 'a2', channel: 'ad', day: 6, ref: 'BP-901', adId: 'AD9' }),
    lead('an_l3', { phone: 'a3', channel: 'web', day: 6, status: 'closed', hot: true, ref: 'BP-902' }),
    lead('an_l4', { phone: 'a3', channel: 'fb', day: 7, kind: 'seller' }),
    lead('an_old', { phone: 'a3', channel: 'web', day: 1 }), // outside a 7-day window
    db
      .prepare(
        `INSERT INTO ad_campaigns (id, listing_ref, status, daily_budget_inr, days, primary_text, headline, image_url, meta_campaign_id, meta_ad_id, spend_inr, conversations, created_at, updated_at)
         VALUES ('an_c1', 'BP-901', 'active', 200, 7, 'p', 'Plot ad', 'https://x/i.jpg', 'MC9', 'AD9', 300, 4, ?, ?)`,
      )
      .bind(at(4), at(4)),
    db.prepare(`INSERT INTO ad_insights_daily (campaign_id, date, spend_inr, impressions, reach, clicks, conversations, updated_at) VALUES ('an_c1', '2030-01-25', 120, 1500, 1100, 40, 3, ?), ('an_c1', '2030-01-26', 80, 900, 700, 30, 1, ?)`).bind(at(26), at(26)),
    db
      .prepare(
        `INSERT INTO social_posts (id, batch_id, listing_ref, platform, kind, caption, media, status, error, created_at, updated_at)
         VALUES ('an_s1', 'b', 'BP-901', 'facebook', 'new_listing', 'c', '[]', 'published', NULL, ?, ?), ('an_s2', 'b', 'BP-901', 'instagram', 'new_listing', 'c', '[]', 'failed', 'bad image', ?, ?)`,
      )
      .bind(at(25), at(25), at(25), at(25)),
    db.prepare(`INSERT INTO llm_calls (id, task, provider, model, ok, latency_ms, position, created_at) VALUES ('an_q1', 'buyer-chat', 'nvidia', 'm', 1, 900, 0, ?), ('an_q2', 'buyer-chat', 'nvidia', 'm', 0, 50, 0, ?)`).bind(at(26), at(26)),
  ]);
}

describe('analytics', () => {
  it('builds the overview from the service tables', async () => {
    await seed();
    const a = new AnalyticsService(env.DB, () => NOW);
    const o = await a.overview({ from: '2030-01-03T00:00:00.000Z', to: NOW.toISOString() });

    expect(o.leads).toMatchObject({ total: 4, hot: 2, closed: 1, sellers: 1 });
    expect(o.leads.byChannel.find((c) => c.channel === 'ad')).toEqual({ channel: 'ad', leads: 2, hot: 1, closed: 0 });
    expect(o.leads.topListings[0]).toEqual({ listingRef: 'BP-901', leads: 2, hot: 1 });
    expect(o.leads.daily.map((d) => d.date)).toEqual(['2030-01-05', '2030-01-06', '2030-01-07']);
    expect(o.funnel).toEqual({ contacts: 3, leads: 4, qualified: 2, handedOff: 2, closed: 1 }); // the seller lead has no budget yet

    // Daily insights win over campaign totals once synced; leads come from CTWA referrals (ad_id).
    expect(o.ads).toMatchObject({ spendInr: 200, impressions: 2400, clicks: 70, conversations: 4, leads: 2, costPerLeadInr: 50 });
    expect(o.ads.daily).toHaveLength(2);
    const c = o.ads.campaigns.find((x) => x.id === 'an_c1')!;
    expect(c).toMatchObject({ leads: 2, hotLeads: 1, spendInr: 300, costPerLeadInr: 75 });

    expect(o.social.byPlatform).toEqual([
      { platform: 'facebook', published: 1, failed: 0, scheduled: 0, dryRun: 0, skipped: 0 },
      { platform: 'instagram', published: 0, failed: 1, scheduled: 0, dryRun: 0, skipped: 0 },
    ]);
    expect(o.ai).toMatchObject({ calls: 2, failed: 1 });
  });

  it('period() covers the last N days', () => {
    const p = new AnalyticsService(env.DB, () => NOW).period(7);
    expect(p).toEqual({ from: '2030-01-24T00:00:00.000Z', to: NOW.toISOString() });
  });
});

describe('admin dashboard access', () => {
  const req = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });

  it('is open on a local run on localhost, and needs ADMIN_TOKEN elsewhere', () => {
    expect(access(req('http://localhost:8787/admin'), { ENVIRONMENT: 'local' })).toBe('open');
    expect(access(req('https://dev.example/admin'), { ENVIRONMENT: 'dev' })).toBe('none');
    expect(access(req('https://dev.example/admin'), { ENVIRONMENT: 'dev', ADMIN_TOKEN: 's3cret' })).toBe('login');
    expect(access(req('https://dev.example/admin', { authorization: 'Bearer s3cret' }), { ENVIRONMENT: 'dev', ADMIN_TOKEN: 's3cret' })).toBe('token');
    expect(access(req('https://dev.example/admin', { cookie: 'x=1; bp_admin=s3cret' }), { ENVIRONMENT: 'dev', ADMIN_TOKEN: 's3cret' })).toBe('token');
    expect(access(req('https://dev.example/admin', { authorization: 'Bearer nope' }), { ENVIRONMENT: 'dev', ADMIN_TOKEN: 's3cret' })).toBe('login');
  });

  it('shows the login form without a token, and the dashboard with one', async () => {
    const login = await SELF.fetch('https://test.bandaproperty.local/admin');
    expect(login.status).toBe(401);
    expect(await login.text()).toContain('Admin token');
    const page = await SELF.fetch('https://test.bandaproperty.local/admin', { headers: { authorization: 'Bearer test-admin-token' } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Campaigns (Click-to-WhatsApp)');
  });

  it('logs in with a form and sets an HttpOnly cookie', async () => {
    const res = await SELF.fetch('https://test.bandaproperty.local/admin/login', { method: 'POST', body: new URLSearchParams({ token: 'test-admin-token' }), redirect: 'manual' });
    expect(res.status).toBe(303);
    expect(res.headers.get('set-cookie')).toMatch(/bp_admin=test-admin-token; Path=\/admin; HttpOnly; SameSite=Strict/);
  });

  it('API: 401 without a token, writes need x-admin', async () => {
    const auth = { authorization: 'Bearer test-admin-token' };
    expect((await SELF.fetch('https://test.bandaproperty.local/admin/api/overview')).status).toBe(401);
    const o = await SELF.fetch('https://test.bandaproperty.local/admin/api/overview?days=7', { headers: auth });
    expect(o.status).toBe(200);
    expect(await o.json()).toHaveProperty('funnel');
    const noHeader = await SELF.fetch('https://test.bandaproperty.local/admin/api/ads/guard', { method: 'POST', headers: auth });
    expect(noHeader.status).toBe(403);
  });
});

describe('campaign actions from the dashboard', () => {
  const H = { authorization: 'Bearer test-admin-token', 'x-admin': '1' };
  const base = 'https://test.bandaproperty.local/admin/api/campaigns';

  async function campaign(id: string, status: string, ref = 'BP-001') {
    const t = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO ad_campaigns (id, listing_ref, status, daily_budget_inr, days, primary_text, headline, image_url, starts_at, ends_at, created_at, updated_at)
       VALUES (?, ?, ?, 100, 7, 'p', 'h', 'https://x/i.jpg', ?, ?, ?, ?)`,
    )
      .bind(id, ref, status, t, new Date(Date.now() + 5 * 86_400_000).toISOString(), t, t)
      .run();
  }

  it('approves a waiting campaign through its approval (dry run: no Meta call)', async () => {
    await campaign('ad_dash1', 'awaiting_approval');
    await env.DB.prepare(`INSERT INTO approvals (id, kind, subject_id, summary, status, requested_at) VALUES ('apdash1', 'ad_campaign', 'ad_dash1', 's', 'pending', ?)`).bind(new Date().toISOString()).run();
    const res = await SELF.fetch(`${base}/ad_dash1/approve`, { method: 'POST', headers: H });
    expect(await res.json()).toMatchObject({ ok: true, status: 'active' });
    const again = await SELF.fetch(`${base}/ad_dash1/approve`, { method: 'POST', headers: H });
    expect(again.status).toBe(409); // nothing pending any more
  });

  it('pauses an active campaign and resumes it within the budget cap', async () => {
    await env.DB.prepare(`UPDATE ad_campaigns SET status = 'completed' WHERE status = 'active'`).run(); // other tests' ads count against the cap
    await campaign('ad_dash2', 'active');
    expect(await (await SELF.fetch(`${base}/ad_dash2/pause`, { method: 'POST', headers: H })).json()).toEqual({ ok: true, message: 'paused' });
    expect((await SELF.fetch(`${base}/ad_dash2/pause`, { method: 'POST', headers: H })).status).toBe(409);
    expect(await (await SELF.fetch(`${base}/ad_dash2/resume`, { method: 'POST', headers: H })).json()).toEqual({ ok: true, message: 'active' });
  });

  it('will not resume past the daily budget cap', async () => {
    await campaign('ad_dash3', 'paused');
    await env.DB.prepare(`UPDATE ad_campaigns SET daily_budget_inr = 1000 WHERE id = 'ad_dash3'`).run();
    const res = await SELF.fetch(`${base}/ad_dash3/resume`, { method: 'POST', headers: H });
    expect(res.status).toBe(409);
    expect((await res.json<{ message: string }>()).message).toContain('daily budget cap');
  });
});
