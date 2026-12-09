/**
 * analytics: read-only numbers for the marketing dashboard, straight from the tables the other
 * services write (leads, social_posts, ad_campaigns, ad_insights_daily, wa_outbound, llm_calls).
 * Plain SQL over a small query port, so it runs on D1 today and on any SQLite-compatible store later.
 */
import { caps } from '../../core/config';

/** The slice of D1 analytics needs (D1Database satisfies it). */
export interface SqlPort {
  prepare(sql: string): { bind(...values: unknown[]): { all<T>(): Promise<{ results: T[] }>; first<T>(): Promise<T | null> } };
}

export interface Period {
  from: string; // ISO, inclusive
  to: string; // ISO, exclusive
}

export interface Overview {
  period: Period;
  leads: {
    total: number;
    hot: number;
    closed: number;
    sellers: number;
    byChannel: { channel: string; leads: number; hot: number; closed: number }[];
    byStatus: { status: string; leads: number }[];
    topListings: { listingRef: string; leads: number; hot: number }[];
    daily: { date: string; leads: number; hot: number }[];
  };
  funnel: { contacts: number; leads: number; qualified: number; handedOff: number; closed: number };
  contacts: { new: number; optedIn: number; stopped: number };
  social: {
    byPlatform: { platform: string; published: number; failed: number; scheduled: number; dryRun: number; skipped: number }[];
    recent: { id: string; listingRef: string; platform: string; kind: string; status: string; permalink: string | null; error: string | null; at: string }[];
  };
  ads: {
    capDailyInr: number;
    committedDailyInr: number;
    spendInr: number;
    impressions: number;
    clicks: number;
    conversations: number;
    leads: number;
    costPerLeadInr: number | null;
    daily: { date: string; spendInr: number; impressions: number; clicks: number; conversations: number }[];
    campaigns: CampaignRow[];
  };
  whatsapp: { templatesThisMonth: number; templateCap: number; sendFailures: number };
  ai: { calls: number; failed: number; byProvider: { provider: string; calls: number; failed: number }[] };
}

export interface CampaignRow {
  id: string;
  listingRef: string;
  status: string;
  dailyBudgetInr: number;
  days: number;
  headline: string;
  spendInr: number;
  conversations: number;
  leads: number;
  hotLeads: number;
  costPerLeadInr: number | null;
  startsAt: string | null;
  endsAt: string | null;
  pauseReason: string | null;
  error: string | null;
  approvalId: string | null;
}

const DAY = 86_400_000;

export class AnalyticsService {
  constructor(
    private db: SqlPort,
    private now: () => Date = () => new Date(),
  ) {}

  /** The last `days` days up to now. */
  period(days: number): Period {
    const to = this.now();
    const from = new Date(to.getTime() - Math.max(1, Math.min(days, 366)) * DAY);
    return { from: from.toISOString(), to: to.toISOString() };
  }

  async overview(p: Period): Promise<Overview> {
    const [leads, funnel, contacts, social, ads, whatsapp, ai] = await Promise.all([
      this.leads(p),
      this.funnel(p),
      this.contacts(p),
      this.social(p),
      this.ads(p),
      this.whatsapp(p),
      this.ai(p),
    ]);
    return { period: p, leads, funnel, contacts, social, ads, whatsapp, ai };
  }

  async leads(p: Period): Promise<Overview['leads']> {
    const totals = await this.first<{ total: number; hot: number; closed: number; sellers: number }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN handed_off_at IS NOT NULL THEN 1 ELSE 0 END) AS hot,
              SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END) AS closed,
              SUM(CASE WHEN kind = 'seller' THEN 1 ELSE 0 END) AS sellers
       FROM leads WHERE created_at >= ? AND created_at < ?`,
      p.from,
      p.to,
    );
    const byChannel = await this.all<{ channel: string; leads: number; hot: number; closed: number }>(
      `SELECT COALESCE(channel, 'unknown') AS channel, COUNT(*) AS leads,
              SUM(CASE WHEN handed_off_at IS NOT NULL THEN 1 ELSE 0 END) AS hot,
              SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END) AS closed
       FROM leads WHERE created_at >= ? AND created_at < ? GROUP BY 1 ORDER BY leads DESC`,
      p.from,
      p.to,
    );
    const byStatus = await this.all<{ status: string; leads: number }>(
      `SELECT status, COUNT(*) AS leads FROM leads WHERE created_at >= ? AND created_at < ? GROUP BY 1 ORDER BY leads DESC`,
      p.from,
      p.to,
    );
    const topListings = await this.all<{ listingRef: string; leads: number; hot: number }>(
      `SELECT listing_ref AS listingRef, COUNT(*) AS leads, SUM(CASE WHEN handed_off_at IS NOT NULL THEN 1 ELSE 0 END) AS hot
       FROM leads WHERE created_at >= ? AND created_at < ? AND listing_ref IS NOT NULL GROUP BY 1 ORDER BY leads DESC LIMIT 10`,
      p.from,
      p.to,
    );
    const daily = await this.all<{ date: string; leads: number; hot: number }>(
      `SELECT substr(created_at, 1, 10) AS date, COUNT(*) AS leads, SUM(CASE WHEN handed_off_at IS NOT NULL THEN 1 ELSE 0 END) AS hot
       FROM leads WHERE created_at >= ? AND created_at < ? GROUP BY 1 ORDER BY 1`,
      p.from,
      p.to,
    );
    return {
      total: n(totals?.total),
      hot: n(totals?.hot),
      closed: n(totals?.closed),
      sellers: n(totals?.sellers),
      byChannel: byChannel.map((r) => ({ ...r, hot: n(r.hot), closed: n(r.closed) })),
      byStatus,
      topListings: topListings.map((r) => ({ ...r, hot: n(r.hot) })),
      daily: daily.map((r) => ({ ...r, hot: n(r.hot) })),
    };
  }

  async funnel(p: Period): Promise<Overview['funnel']> {
    const r = await this.first<{ contacts: number; leads: number; qualified: number; handedOff: number; closed: number }>(
      `SELECT (SELECT COUNT(*) FROM contacts WHERE created_at >= ?1 AND created_at < ?2) AS contacts,
              COUNT(*) AS leads,
              SUM(CASE WHEN budget_inr IS NOT NULL OR wants_site_visit = 1 OR status IN ('qualifying', 'handed_off', 'closed') THEN 1 ELSE 0 END) AS qualified,
              SUM(CASE WHEN handed_off_at IS NOT NULL THEN 1 ELSE 0 END) AS handedOff,
              SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END) AS closed
       FROM leads WHERE created_at >= ?1 AND created_at < ?2`,
      p.from,
      p.to,
    );
    return { contacts: n(r?.contacts), leads: n(r?.leads), qualified: n(r?.qualified), handedOff: n(r?.handedOff), closed: n(r?.closed) };
  }

  async contacts(p: Period): Promise<Overview['contacts']> {
    const r = await this.first<{ new: number; optedIn: number; stopped: number }>(
      `SELECT SUM(CASE WHEN created_at >= ? AND created_at < ? THEN 1 ELSE 0 END) AS new,
              SUM(marketing_opt_in) AS optedIn, SUM(stopped) AS stopped FROM contacts`,
      p.from,
      p.to,
    );
    return { new: n(r?.new), optedIn: n(r?.optedIn), stopped: n(r?.stopped) };
  }

  async social(p: Period): Promise<Overview['social']> {
    const byPlatform = await this.all<{ platform: string; published: number; failed: number; scheduled: number; dryRun: number; skipped: number }>(
      `SELECT platform,
              SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END) AS published,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
              SUM(CASE WHEN status IN ('scheduled', 'awaiting_approval') THEN 1 ELSE 0 END) AS scheduled,
              SUM(CASE WHEN status = 'dry_run' THEN 1 ELSE 0 END) AS dryRun,
              SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped
       FROM social_posts WHERE created_at >= ? AND created_at < ? GROUP BY platform ORDER BY platform`,
      p.from,
      p.to,
    );
    const recent = await this.all<{ id: string; listingRef: string; platform: string; kind: string; status: string; permalink: string | null; error: string | null; at: string }>(
      `SELECT id, listing_ref AS listingRef, platform, kind, status, permalink, error, COALESCE(published_at, scheduled_at, created_at) AS at
       FROM social_posts WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC LIMIT 30`,
      p.from,
      p.to,
    );
    return { byPlatform: byPlatform.map((r) => ({ platform: r.platform, published: n(r.published), failed: n(r.failed), scheduled: n(r.scheduled), dryRun: n(r.dryRun), skipped: n(r.skipped) })), recent };
  }

  async ads(p: Period): Promise<Overview['ads']> {
    const fromDate = p.from.slice(0, 10);
    const toDate = p.to.slice(0, 10);
    const daily = await this.all<{ date: string; spendInr: number; impressions: number; clicks: number; conversations: number }>(
      `SELECT date, SUM(spend_inr) AS spendInr, SUM(impressions) AS impressions, SUM(clicks) AS clicks, SUM(conversations) AS conversations
       FROM ad_insights_daily WHERE date >= ? AND date <= ? GROUP BY date ORDER BY date`,
      fromDate,
      toDate,
    );
    const campaigns = await this.campaigns();
    const committed = await this.first<{ n: number }>(`SELECT COALESCE(SUM(daily_budget_inr), 0) AS n FROM ad_campaigns WHERE status IN ('active', 'awaiting_approval')`);
    const adLeads = await this.first<{ n: number }>(
      `SELECT COUNT(*) AS n FROM leads WHERE ad_id IS NOT NULL AND created_at >= ? AND created_at < ?`,
      p.from,
      p.to,
    );
    // Daily rows exist only once the guard has synced from Meta; until then fall back to campaign totals.
    const fromDaily = daily.length > 0;
    const spendInr = fromDaily ? sum(daily, 'spendInr') : campaigns.reduce((s, c) => s + c.spendInr, 0);
    const conversations = fromDaily ? sum(daily, 'conversations') : campaigns.reduce((s, c) => s + c.conversations, 0);
    const leads = n(adLeads?.n);
    const results = Math.max(leads, conversations);
    return {
      capDailyInr: caps.ads.dailyBudgetInr,
      committedDailyInr: n(committed?.n),
      spendInr: round2(spendInr),
      impressions: sum(daily, 'impressions'),
      clicks: sum(daily, 'clicks'),
      conversations,
      leads,
      costPerLeadInr: results ? round2(spendInr / results) : null,
      daily: daily.map((d) => ({ ...d, spendInr: round2(n(d.spendInr)) })),
      campaigns,
    };
  }

  /** Every campaign with its leads and cost per lead (leads come from Click-to-WhatsApp referrals). */
  async campaigns(): Promise<CampaignRow[]> {
    const rows = await this.all<{
      id: string;
      listing_ref: string;
      status: string;
      daily_budget_inr: number;
      days: number;
      headline: string;
      spend_inr: number;
      conversations: number;
      starts_at: string | null;
      ends_at: string | null;
      pause_reason: string | null;
      error: string | null;
      leads: number;
      hot: number;
      approval_id: string | null;
    }>(
      `SELECT c.id, c.listing_ref, c.status, c.daily_budget_inr, c.days, c.headline, c.spend_inr, c.conversations,
              c.starts_at, c.ends_at, c.pause_reason, c.error,
              (SELECT COUNT(*) FROM leads l WHERE c.meta_ad_id IS NOT NULL AND l.ad_id = c.meta_ad_id) AS leads,
              (SELECT COUNT(*) FROM leads l WHERE c.meta_ad_id IS NOT NULL AND l.ad_id = c.meta_ad_id AND l.handed_off_at IS NOT NULL) AS hot,
              (SELECT a.id FROM approvals a WHERE a.kind = 'ad_campaign' AND a.subject_id = c.id AND a.status = 'pending' LIMIT 1) AS approval_id
       FROM ad_campaigns c ORDER BY c.created_at DESC LIMIT 200`,
    );
    return rows.map((r) => {
      const results = Math.max(n(r.leads), n(r.conversations));
      return {
        id: r.id,
        listingRef: r.listing_ref,
        status: r.status,
        dailyBudgetInr: r.daily_budget_inr,
        days: r.days,
        headline: r.headline,
        spendInr: round2(n(r.spend_inr)),
        conversations: n(r.conversations),
        leads: n(r.leads),
        hotLeads: n(r.hot),
        costPerLeadInr: results ? round2(n(r.spend_inr) / results) : null,
        startsAt: r.starts_at,
        endsAt: r.ends_at,
        pauseReason: r.pause_reason,
        error: r.error,
        approvalId: r.approval_id,
      };
    });
  }

  async whatsapp(p: Period): Promise<Overview['whatsapp']> {
    const d = this.now();
    const monthStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
    const t = await this.first<{ n: number }>(`SELECT COUNT(*) AS n FROM wa_outbound WHERE kind = 'template' AND status != 'failed' AND created_at >= ?`, monthStart);
    const f = await this.first<{ n: number }>(`SELECT COUNT(*) AS n FROM wa_outbound WHERE status = 'failed' AND created_at >= ? AND created_at < ?`, p.from, p.to);
    return { templatesThisMonth: n(t?.n), templateCap: caps.whatsapp.monthlyTemplateCap, sendFailures: n(f?.n) };
  }

  async ai(p: Period): Promise<Overview['ai']> {
    const byProvider = await this.all<{ provider: string; calls: number; failed: number }>(
      `SELECT provider, COUNT(*) AS calls, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failed
       FROM llm_calls WHERE created_at >= ? AND created_at < ? GROUP BY provider ORDER BY calls DESC`,
      p.from,
      p.to,
    );
    return {
      calls: byProvider.reduce((s, r) => s + n(r.calls), 0),
      failed: byProvider.reduce((s, r) => s + n(r.failed), 0),
      byProvider: byProvider.map((r) => ({ provider: r.provider, calls: n(r.calls), failed: n(r.failed) })),
    };
  }

  private async all<T>(sql: string, ...binds: unknown[]): Promise<T[]> {
    return (await this.db.prepare(sql).bind(...binds).all<T>()).results;
  }

  private async first<T>(sql: string, ...binds: unknown[]): Promise<T | null> {
    return this.db.prepare(sql).bind(...binds).first<T>();
  }
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v ?? 0) || 0);
const round2 = (v: number): number => Math.round(v * 100) / 100;
const sum = <T>(rows: T[], key: keyof T): number => rows.reduce((s, r) => s + n(r[key]), 0);
