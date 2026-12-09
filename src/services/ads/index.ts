/**
 * ads: the PAID pipeline, separate from organic social.
 *
 * propose  → ad copy (LLM gateway; price and place added by code) → campaign created PAUSED → Haan/Nahi on WhatsApp
 * Haan     → campaign ACTIVE. Nahi (or no answer in 72 h) → archived.
 * guard    → daily: reads spend and WhatsApp chats, pauses on high cost per lead, completes at the end date
 * sold     → pauses at once (stopping spend needs no approval)
 * Budgets  → the total of all active daily budgets never exceeds caps.ads.dailyBudgetInr
 * DRY_RUN  → nothing is created on Meta; every step is logged
 */
import { z } from 'zod';
import { caps } from '../../core/config';
import { formatInr, stripMoney } from '../../core/format';
import { newId } from '../../core/ids';
import type { ApprovalsService } from '../approvals';
import type { LeadsService } from '../leads';
import { chips, priceText, type Listing, type ListingsService } from '../listings';
import type { LlmPort } from '../llm-gateway';
import type { MediaService } from '../media';
import type { MessagingService } from '../messaging';
import type { AdCampaign, AdStatus, AdsPort, DailyInsight } from './types';

export * from './types';

const DAY = 86_400_000;

const AdCopySchema = z.object({
  primaryText: z.string().min(10).max(300),
  headline: z.string().min(3).max(40),
});

export interface AdsDeps {
  db: D1Database;
  llm: LlmPort;
  listings: ListingsService;
  media: MediaService;
  approvals: ApprovalsService;
  leads: LeadsService;
  messaging: MessagingService;
  port: AdsPort | null;
  dryRun: boolean;
  now: () => Date;
}

export class AdsService {
  constructor(private d: AdsDeps) {}

  /** Prepares a paused campaign and asks the owner. Returns a message suitable for the owner. */
  async propose(ref: string, opts: { dailyBudgetInr?: number; days?: number } = {}): Promise<{ campaign?: AdCampaign; message: string }> {
    const listing = await this.d.listings.get(ref);
    if (!listing || listing.status !== 'live') return { message: `${ref} live nahi hai, iska ad nahi ban sakta.` };
    if (!this.d.port && !this.d.dryRun) return { message: 'Ads ka setup abhi nahi hua hai (Meta ad account).' };
    const open = await this.forListing(ref, ['awaiting_approval', 'active']);
    if (open.length) return { campaign: open[0], message: `${ref} ka ad pehle se ${open[0]!.status === 'active' ? 'chal raha hai' : 'approval ka intezaar kar raha hai'}.` };

    const image = listing.media.find((m) => m.kind === 'image');
    if (!image) return { message: `${ref} ki koi photo nahi hai. Ad ke liye kam se kam ek photo bhejiye.` };

    const remaining = caps.ads.dailyBudgetInr - (await this.committedDailyBudget());
    const budget = Math.min(opts.dailyBudgetInr ?? caps.ads.dailyBudgetInr, remaining);
    if (budget < 50) return { message: `Aaj ka ads budget (${formatInr(caps.ads.dailyBudgetInr)}/din) pehle se lag chuka hai.` };
    const days = Math.max(1, Math.min(opts.days ?? caps.ads.defaultDays, 30));

    const copy = await this.copy(listing);
    const id = newId('ad');
    const now = this.d.now();
    const startsAt = new Date(now.getTime() + 10 * 60_000).toISOString();
    const endsAt = new Date(now.getTime() + days * DAY).toISOString();
    const imageUrl = this.d.media.absolute(image.url);
    await this.d.db
      .prepare(
        `INSERT INTO ad_campaigns (id, listing_ref, status, daily_budget_inr, days, primary_text, headline, image_url, starts_at, ends_at, created_at, updated_at)
         VALUES (?, ?, 'awaiting_approval', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, ref, budget, days, copy.primaryText, copy.headline, imageUrl, startsAt, endsAt, now.toISOString(), now.toISOString())
      .run();

    // Create it on Meta now (paused), so problems show up before the owner says yes.
    if (this.d.dryRun) {
      console.log(`[DRY_RUN] would create paused Click-to-WhatsApp campaign for ${ref}: ${formatInr(budget)}/day × ${days} days\n${copy.primaryText}`);
    } else {
      try {
        const ids = await this.d.port!.createPaused({
          name: `${ref} ${listing.title ?? ''} ${now.toISOString().slice(0, 10)}`.trim(),
          dailyBudgetInr: budget,
          startTime: startsAt,
          endTime: endsAt,
          imageUrl,
          primaryText: copy.primaryText,
          headline: copy.headline,
          center: { lat: caps.ads.center.lat, lng: caps.ads.center.lng },
          radiusKm: caps.ads.radiusKm,
          ageRange: [caps.ads.ageMin, caps.ads.ageMax],
          specialAdCategories: caps.ads.specialAdCategories,
          specialAdCategoryCountries: caps.ads.specialAdCategoryCountries,
        });
        await this.update(id, { meta_campaign_id: ids.campaignId, meta_adset_id: ids.adSetId, meta_ad_id: ids.adId });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.update(id, { status: 'failed', error: message.slice(0, 300) });
        return { campaign: (await this.get(id))!, message: `⚠️ ${ref} ka ad Meta par nahi ban paya: ${message.slice(0, 200)}` };
      }
    }

    const total = budget * days;
    await this.d.approvals.request({
      kind: 'ad_campaign',
      subjectId: id,
      summary:
        `📣 ${ref} ${listing.title ?? ''} ka WhatsApp ad: ${formatInr(budget)}/din × ${days} din (max ${formatInr(total)}), ${caps.ads.center.label} ke ${caps.ads.radiusKm} km mein` +
        (this.d.dryRun ? ' [TEST MODE: Meta par kuch nahi chalega]' : ''),
      preview: { kind: 'image', url: imageUrl, caption: `${copy.headline}\n\n${copy.primaryText}` },
    });
    return { campaign: (await this.get(id))!, message: `${ref} ka ad taiyaar hai (${formatInr(budget)}/din × ${days} din). Approve karne ke liye Haan dabayein.` };
  }

  async onApproval(id: string, approved: boolean): Promise<void> {
    const c = await this.get(id);
    if (!c || c.status !== 'awaiting_approval') return;
    if (!approved) {
      if (c.metaCampaignId && !this.d.dryRun) await this.d.port?.setStatus(c.metaCampaignId, 'ARCHIVED');
      await this.update(id, { status: 'rejected' });
      return;
    }
    // Re-check the cap: other ads may have been approved meanwhile.
    if ((await this.committedDailyBudget('active')) + c.dailyBudgetInr > caps.ads.dailyBudgetInr) {
      await this.update(id, { status: 'rejected', error: 'daily budget cap reached' });
      await this.d.messaging.notifyOwners(`⚠️ ${c.listingRef} ka ad shuru nahi hua: aaj ka ads budget (${formatInr(caps.ads.dailyBudgetInr)}/din) pura ho chuka hai.`);
      return;
    }
    if (this.d.dryRun) console.log(`[DRY_RUN] would activate campaign for ${c.listingRef}`);
    else if (c.metaCampaignId) await this.d.port!.setStatus(c.metaCampaignId, 'ACTIVE');
    await this.update(id, { status: 'active' });
  }

  /** Stops spend for a listing straight away (sold, paused, or the owner asked). */
  async pauseForListing(ref: string, reason: string): Promise<number> {
    const live = await this.forListing(ref, ['active', 'awaiting_approval']);
    for (const c of live) {
      if (c.metaCampaignId && !this.d.dryRun) await this.d.port?.setStatus(c.metaCampaignId, c.status === 'active' ? 'PAUSED' : 'ARCHIVED');
      await this.update(c.id, { status: c.status === 'active' ? 'paused' : 'rejected', pause_reason: reason });
    }
    return live.length;
  }

  /**
   * Daily check of every active campaign: refresh spend and chats, pause when cost per lead is too
   * high, complete when the end date has passed. Tells the owner what it changed.
   */
  async guard(): Promise<string[]> {
    const notes: string[] = [];
    const now = this.d.now();
    for (const c of await this.byStatus('active')) {
      let spend = c.spendInr;
      let conversations = c.conversations;
      if (c.metaCampaignId && this.d.port && !this.d.dryRun) {
        try {
          ({ spendInr: spend, conversations } = await this.d.port.insights(c.metaCampaignId));
          await this.syncDaily(c, now);
        } catch (err) {
          console.error(`insights failed for ${c.id}`, err);
          continue;
        }
      }
      const leads = c.metaAdId ? await this.d.leads.countByAd(c.metaAdId) : { total: 0, hot: 0 };
      await this.update(c.id, { spend_inr: spend, conversations });

      const results = Math.max(leads.total, conversations);
      const cpl = results ? spend / results : Infinity;
      const max = caps.ads.maxCostPerLeadInr;
      let pause: string | null = null;
      if (c.endsAt && c.endsAt <= now.toISOString()) pause = 'completed';
      else if (spend >= 2 * max && cpl > max) pause = `cost per lead ${results ? formatInr(Math.round(cpl)) : 'no leads'} > ${formatInr(max)}`;

      if (pause) {
        if (c.metaCampaignId && this.d.port && !this.d.dryRun) await this.d.port.setStatus(c.metaCampaignId, 'PAUSED');
        await this.update(c.id, { status: pause === 'completed' ? 'completed' : 'paused', pause_reason: pause });
        notes.push(
          pause === 'completed'
            ? `✅ ${c.listingRef} ka ad poora hua: ${formatInr(Math.round(spend))} kharch, ${results} chats, ${leads.hot} hot leads.`
            : `⏸️ ${c.listingRef} ka ad roka gaya (${pause}). ${formatInr(Math.round(spend))} kharch, ${results} chats.`,
        );
      }
    }
    if (notes.length) await this.d.messaging.notifyOwners(notes.join('\n'));
    return notes;
  }

  /** For reports: running ads and what they have spent and brought in so far. */
  async summary(): Promise<{ active: number; awaiting: number; spendInr: number; conversations: number }> {
    const active = await this.byStatus('active');
    return {
      active: active.length,
      awaiting: (await this.byStatus('awaiting_approval')).length,
      spendInr: Math.round(active.reduce((n, c) => n + c.spendInr, 0)),
      conversations: active.reduce((n, c) => n + c.conversations, 0),
    };
  }

  /** Sum of daily budgets that are active or waiting for approval. */
  async committedDailyBudget(...statuses: AdStatus[]): Promise<number> {
    const list = statuses.length ? statuses : (['active', 'awaiting_approval'] as AdStatus[]);
    const row = await this.d.db
      .prepare(`SELECT COALESCE(SUM(daily_budget_inr), 0) AS n FROM ad_campaigns WHERE status IN (${list.map(() => '?').join(',')})`)
      .bind(...list)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  /** The listing a Meta ad id belongs to (Click-to-WhatsApp referrals carry the ad id). */
  async listingForAd(metaAdId: string): Promise<string | null> {
    const row = await this.d.db.prepare(`SELECT listing_ref FROM ad_campaigns WHERE meta_ad_id = ? LIMIT 1`).bind(metaAdId).first<{ listing_ref: string }>();
    return row?.listing_ref ?? null;
  }

  async get(id: string): Promise<AdCampaign | null> {
    const row = await this.d.db.prepare(`SELECT * FROM ad_campaigns WHERE id = ?`).bind(id).first<Row>();
    return row ? toCampaign(row) : null;
  }

  async byStatus(...statuses: AdStatus[]): Promise<AdCampaign[]> {
    return (
      await this.d.db
        .prepare(`SELECT * FROM ad_campaigns WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY created_at DESC`)
        .bind(...statuses)
        .all<Row>()
    ).results.map(toCampaign);
  }

  async forListing(ref: string, statuses: AdStatus[]): Promise<AdCampaign[]> {
    return (
      await this.d.db
        .prepare(`SELECT * FROM ad_campaigns WHERE listing_ref = ? AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY created_at DESC`)
        .bind(ref, ...statuses)
        .all<Row>()
    ).results.map(toCampaign);
  }

  /**
   * Dashboard: pauses a running campaign. Stopping spend never needs the owner's approval.
   * Returns a short message for the dashboard.
   */
  async pause(id: string, reason = 'paused from dashboard'): Promise<string> {
    const c = await this.get(id);
    if (!c) return 'campaign not found';
    if (c.status !== 'active') return `campaign is ${c.status}, not active`;
    if (c.metaCampaignId && this.d.port && !this.d.dryRun) await this.d.port.setStatus(c.metaCampaignId, 'PAUSED');
    await this.update(id, { status: 'paused', pause_reason: reason });
    return 'paused';
  }

  /** Dashboard: restarts a paused campaign inside the daily budget cap and before its end date. */
  async resume(id: string): Promise<string> {
    const c = await this.get(id);
    if (!c) return 'campaign not found';
    if (c.status !== 'paused') return `campaign is ${c.status}, not paused`;
    if (c.endsAt && c.endsAt <= this.d.now().toISOString()) return 'campaign end date has passed; propose a new one';
    const listing = await this.d.listings.get(c.listingRef);
    if (!listing || listing.status !== 'live') return `${c.listingRef} is not live`;
    if ((await this.committedDailyBudget('active')) + c.dailyBudgetInr > caps.ads.dailyBudgetInr) return `daily budget cap (${formatInr(caps.ads.dailyBudgetInr)}) would be exceeded`;
    if (this.d.dryRun) console.log(`[DRY_RUN] would resume campaign for ${c.listingRef}`);
    else if (c.metaCampaignId && this.d.port) await this.d.port.setStatus(c.metaCampaignId, 'ACTIVE');
    await this.update(id, { status: 'active', pause_reason: null });
    return 'active';
  }

  /** Every campaign, newest first (dashboard). */
  async list(limit = 200): Promise<AdCampaign[]> {
    return (await this.d.db.prepare(`SELECT * FROM ad_campaigns ORDER BY created_at DESC LIMIT ?`).bind(limit).all<Row>()).results.map(toCampaign);
  }

  /** Copies Meta's per-day delivery for a campaign into ad_insights_daily (idempotent upsert). */
  async syncDaily(c: AdCampaign, now = this.d.now()): Promise<number> {
    if (!c.metaCampaignId || !this.d.port || this.d.dryRun) return 0;
    const since = (c.startsAt ?? now.toISOString()).slice(0, 10);
    const until = now.toISOString().slice(0, 10);
    if (since > until) return 0;
    const rows = await this.d.port.dailyInsights(c.metaCampaignId, since, until);
    await this.saveDaily(c.id, rows);
    return rows.length;
  }

  async saveDaily(campaignId: string, rows: DailyInsight[]): Promise<void> {
    if (!rows.length) return;
    const at = this.d.now().toISOString();
    const stmt = this.d.db.prepare(
      `INSERT INTO ad_insights_daily (campaign_id, date, spend_inr, impressions, reach, clicks, conversations, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (campaign_id, date) DO UPDATE SET spend_inr = excluded.spend_inr, impressions = excluded.impressions,
         reach = excluded.reach, clicks = excluded.clicks, conversations = excluded.conversations, updated_at = excluded.updated_at`,
    );
    await this.d.db.batch(rows.map((r) => stmt.bind(campaignId, r.date, r.spendInr, r.impressions, r.reach, r.clicks, r.conversations, at)));
  }

  private async copy(listing: Listing): Promise<{ primaryText: string; headline: string }> {
    const facts = `💰 ${priceText(listing)} · 📍 ${listing.locality ?? ''}`;
    let primary = `${listing.title ?? 'Property'} — ${chips(listing).slice(0, 3).join(', ')}`;
    let headline = listing.title ?? 'Banda Property';
    try {
      const res = await this.d.llm.chat({
        task: 'ad-copy',
        schema: AdCopySchema,
        messages: [
          {
            role: 'system',
            content:
              'Tum Banda (UP) ke property consultant Rajaram Shivhare ji ke Facebook/Instagram ad ke liye Hinglish copy likhte ho. ' +
              'Sirf diye gaye facts use karo. Price, phone number ya "guaranteed" jaise vaade mat likho. ' +
              'primaryText: 2-3 chhoti line, WhatsApp par baat karne ko kaho. headline: 40 akshar se kam.',
          },
          { role: 'user', content: [`Property: ${listing.title} (${listing.type})`, `Jagah: ${listing.locality}`, ...chips(listing).map((c) => `- ${c}`), listing.description ?? ''].join('\n') },
        ],
      });
      primary = stripMoney(res.data!.primaryText) || primary;
      headline = stripMoney(res.data!.headline) || headline;
    } catch (err) {
      console.warn(`ad copy AI unavailable for ${listing.ref}, using the fixed text`, err instanceof Error ? err.message : err);
    }
    return { primaryText: `${primary}\n${facts}\nWhatsApp par poochhein 👇`.slice(0, 600), headline: headline.slice(0, 40) };
  }

  private async update(id: string, fields: Record<string, string | number | null>): Promise<void> {
    const keys = Object.keys(fields);
    await this.d.db
      .prepare(`UPDATE ad_campaigns SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .bind(...keys.map((k) => fields[k]), this.d.now().toISOString(), id)
      .run();
  }
}


interface Row {
  id: string;
  listing_ref: string;
  status: string;
  daily_budget_inr: number;
  days: number;
  primary_text: string;
  headline: string;
  image_url: string;
  meta_campaign_id: string | null;
  meta_ad_id: string | null;
  spend_inr: number;
  conversations: number;
  pause_reason: string | null;
  error: string | null;
  starts_at: string | null;
  ends_at: string | null;
}

function toCampaign(r: Row): AdCampaign {
  return {
    id: r.id,
    listingRef: r.listing_ref,
    status: r.status as AdStatus,
    dailyBudgetInr: r.daily_budget_inr,
    days: r.days,
    primaryText: r.primary_text,
    headline: r.headline,
    imageUrl: r.image_url,
    metaCampaignId: r.meta_campaign_id,
    metaAdId: r.meta_ad_id,
    spendInr: r.spend_inr,
    conversations: r.conversations,
    pauseReason: r.pause_reason,
    error: r.error,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
  };
}
