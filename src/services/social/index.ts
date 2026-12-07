/**
 * social: the ORGANIC pipeline. Posts listings to the Facebook Page and Instagram.
 *
 * listing.published → caption (via the LLM gateway, facts added by code) → scheduled post per platform
 * cron            → publishes due posts inside posting hours, within the daily cap; plans re-shares
 * listing.sold    → cancels anything scheduled and posts a "bik gaya" update
 * DRY_RUN         → everything is generated and logged, nothing is published
 *
 * Paid ads are a separate pipeline (services/ads).
 */
import { z } from 'zod';
import { caps } from '../../core/config';
import { stripMoney } from '../../core/format';
import { newId } from '../../core/ids';
import { refTag, waChatLink } from '../../core/refcode';
import type { ApprovalsService } from '../approvals';
import { chips, priceText, type Listing, type ListingsService } from '../listings';
import type { LlmGateway } from '../llm-gateway';
import type { MediaService } from '../media';
import { PHOTO_PLATFORMS, PLATFORMS, type Platform, type PostKind, type PostStatus, type Publisher, type SocialPost } from './types';

export * from './types';

const IST_OFFSET_MS = 330 * 60_000;
const DAY = 86_400_000;
const MAX_ATTEMPTS = 3;

const CopySchema = z.object({
  hook: z.string().min(5).max(140),
  body: z.string().min(10).max(500),
  hashtags: z.array(z.string()).max(8).default([]),
});
type Copy = z.infer<typeof CopySchema>;

export interface SocialDeps {
  db: D1Database;
  llm: LlmGateway;
  listings: ListingsService;
  media: MediaService;
  approvals: ApprovalsService;
  publishers: Partial<Record<Platform, Publisher>>;
  dryRun: boolean;
  businessNumber: string;
  now: () => Date;
}

export class SocialService {
  constructor(private d: SocialDeps) {}

  /** Creates one post per platform for a listing. Returns the batch id, or null if nothing was planned. */
  async planForListing(ref: string, kind: PostKind): Promise<string | null> {
    const listing = await this.d.listings.get(ref);
    if (!listing) return null;
    if (kind !== 'sold' && listing.status !== 'live') return null;
    if (kind !== 'reshare' && (await this.hasPost(ref, kind))) return null; // event retries must not double-post

    const images = listing.media.filter((m) => m.kind === 'image').map((m) => this.d.media.absolute(m.url));
    const copy = await this.copy(listing, kind);
    const needsApproval = caps.social.requireApproval && kind !== 'sold';
    const batchId = newId('sb');
    const at = this.d.now().toISOString();
    const scheduledAt = this.nextSlot(this.d.now()).toISOString();

    for (const platform of PHOTO_PLATFORMS) {
      const caption = composeCaption(listing, copy, platform, kind, this.d.businessNumber, this.d.media.absolute(`/p/${listing.slug}`));
      const status: PostStatus = images.length === 0 ? 'skipped' : needsApproval ? 'awaiting_approval' : 'scheduled';
      await this.d.db
        .prepare(
          `INSERT INTO social_posts (id, batch_id, listing_ref, platform, kind, caption, media, status, error, scheduled_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(newId('sp'), batchId, ref, platform, kind, caption, JSON.stringify(images.slice(0, 10)), status, images.length ? null : 'listing has no photos', scheduledAt, at, at)
        .run();
    }

    if (needsApproval && images.length) {
      const fb = (await this.batch(batchId)).find((p) => p.platform === 'facebook');
      await this.d.approvals.request({
        kind: 'social_post',
        subjectId: batchId,
        summary: `${ref} ka post Facebook + Instagram par`,
        preview: { kind: 'image', url: images[0]!, caption: fb?.caption.slice(0, 1000) },
      });
    }
    return batchId;
  }

  /**
   * Schedules an approved short (vertical video) on every platform. The shorts service already asked
   * the owner, so nothing here needs another approval. Idempotent per short.
   */
  async planShort(input: { ref: string; shortId: string; videoUrl: string; title: string; hook: string; body: string; hashtags: string[] }): Promise<string | null> {
    const listing = await this.d.listings.get(input.ref);
    if (!listing) return null;
    const batchId = `sb_short_${input.shortId}`;
    if ((await this.batch(batchId)).length) return batchId;
    const at = this.d.now().toISOString();
    const scheduledAt = this.nextSlot(this.d.now()).toISOString();
    const copy: Copy = { hook: stripMoney(input.hook) || input.title, body: stripMoney(input.body), hashtags: input.hashtags };
    for (const platform of PLATFORMS) {
      let caption = composeCaption(listing, copy, platform, listing.status === 'sold' ? 'sold' : 'new_listing', this.d.businessNumber, this.d.media.absolute(`/p/${listing.slug}`));
      if (platform === 'youtube') caption = `${caption} #Shorts`;
      await this.d.db
        .prepare(
          `INSERT INTO social_posts (id, batch_id, listing_ref, platform, kind, caption, media, status, error, scheduled_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'short', ?, ?, 'scheduled', NULL, ?, ?, ?)`,
        )
        .bind(newId('sp'), batchId, input.ref, platform, caption, JSON.stringify([input.videoUrl]), scheduledAt, at, at)
        .run();
    }
    return batchId;
  }

  async onApproval(batchId: string, approved: boolean): Promise<void> {
    await this.d.db
      .prepare(`UPDATE social_posts SET status = ?, updated_at = ? WHERE batch_id = ? AND status = 'awaiting_approval'`)
      .bind(approved ? 'scheduled' : 'skipped', this.d.now().toISOString(), batchId)
      .run();
  }

  async cancelForListing(ref: string): Promise<void> {
    await this.d.db
      .prepare(`UPDATE social_posts SET status = 'cancelled', updated_at = ? WHERE listing_ref = ? AND status IN ('scheduled','awaiting_approval')`)
      .bind(this.d.now().toISOString(), ref)
      .run();
  }

  /** Publishes posts that are due. Outside posting hours or over the daily cap, posts move to the next slot. */
  async publishDue(limit = 5): Promise<{ published: number; deferred: number; failed: number }> {
    const now = this.d.now();
    const due = (
      await this.d.db
        .prepare(`SELECT * FROM social_posts WHERE status = 'scheduled' AND scheduled_at <= ? ORDER BY scheduled_at LIMIT ?`)
        .bind(now.toISOString(), limit)
        .all<Row>()
    ).results.map(toPost);

    const out = { published: 0, deferred: 0, failed: 0 };
    for (const post of due) {
      const slot = this.nextSlot(now);
      const overCap = (await this.publishedToday(post.platform)) >= caps.social.maxPostsPerDay;
      if (slot.getTime() > now.getTime() || overCap) {
        const next = overCap ? this.nextSlot(new Date(startOfIstDay(now).getTime() + DAY)) : slot;
        await this.update(post.id, { scheduled_at: next.toISOString() });
        out.deferred++;
        continue;
      }
      // Claim the row so two cron runs never publish the same post.
      const claimed = await this.d.db
        .prepare(`UPDATE social_posts SET status = 'publishing', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'scheduled'`)
        .bind(now.toISOString(), post.id)
        .run();
      if (!claimed.meta.changes) continue;

      if (this.d.dryRun) {
        console.log(`[DRY_RUN] ${post.platform} post for ${post.listingRef}:\n${post.caption}`);
        await this.update(post.id, { status: 'dry_run', published_at: now.toISOString() });
        out.published++;
        continue;
      }
      const publisher = this.d.publishers[post.platform];
      if (!publisher) {
        await this.update(post.id, { status: 'skipped', error: `${post.platform} is not configured` });
        continue;
      }
      try {
        const r = await publisher.publish(
          post.kind === 'short'
            ? { caption: post.caption, images: [], video: post.media[0], title: shortTitle(post.caption) }
            : { caption: post.caption, images: post.media },
        );
        await this.update(post.id, { status: 'published', external_id: r.id, permalink: r.permalink ?? null, published_at: now.toISOString(), error: null });
        out.published++;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const giveUp = post.attempts + 1 >= MAX_ATTEMPTS;
        await this.update(post.id, {
          status: giveUp ? 'failed' : 'scheduled',
          error: message.slice(0, 300),
          scheduled_at: new Date(now.getTime() + 30 * 60_000).toISOString(),
        });
        out.failed++;
      }
    }
    return out;
  }

  /** Daily: re-share live listings that have not been posted for a while (a few per day). */
  async planReshares(): Promise<string[]> {
    const cutoff = new Date(this.d.now().getTime() - caps.social.reshareEveryDays * DAY).toISOString();
    const planned: string[] = [];
    for (const listing of await this.d.listings.listLive()) {
      if (planned.length >= caps.social.maxResharesPerDay) break;
      const last = await this.d.db
        .prepare(`SELECT MAX(COALESCE(published_at, scheduled_at)) AS at FROM social_posts WHERE listing_ref = ? AND status IN ('published','dry_run','scheduled','awaiting_approval','publishing')`)
        .bind(listing.ref)
        .first<{ at: string | null }>();
      if (last?.at && last.at > cutoff) continue;
      if (await this.planForListing(listing.ref, last?.at ? 'reshare' : 'new_listing')) planned.push(listing.ref);
    }
    return planned;
  }

  async forListing(ref: string): Promise<SocialPost[]> {
    return (await this.d.db.prepare(`SELECT * FROM social_posts WHERE listing_ref = ? ORDER BY created_at, platform`).bind(ref).all<Row>()).results.map(toPost);
  }

  async batch(batchId: string): Promise<SocialPost[]> {
    return (await this.d.db.prepare(`SELECT * FROM social_posts WHERE batch_id = ? ORDER BY platform`).bind(batchId).all<Row>()).results.map(toPost);
  }

  /** Posts published (or logged in DRY_RUN) per platform since a time, and how many failed for good. */
  async stats(since: Date): Promise<{ published: Partial<Record<Platform, number>>; failed: number }> {
    const rows = (
      await this.d.db
        .prepare(`SELECT platform, status, COUNT(*) AS n FROM social_posts WHERE updated_at >= ? AND status IN ('published','dry_run','failed') GROUP BY platform, status`)
        .bind(since.toISOString())
        .all<{ platform: Platform; status: string; n: number }>()
    ).results;
    const published: Partial<Record<Platform, number>> = {};
    let failed = 0;
    for (const r of rows) {
      if (r.status === 'failed') failed += r.n;
      else published[r.platform] = (published[r.platform] ?? 0) + r.n;
    }
    return { published, failed };
  }

  /** The next moment inside posting hours (IST). */
  nextSlot(from: Date): Date {
    const [startHour, endHour] = caps.social.postingHoursIst as [number, number];
    const ist = new Date(from.getTime() + IST_OFFSET_MS);
    const hour = ist.getUTCHours() + ist.getUTCMinutes() / 60;
    if (hour >= startHour && hour < endHour) return from;
    const day = startOfIstDay(from).getTime() + (hour >= endHour ? DAY : 0);
    return new Date(day + (startHour * 60 + 30) * 60_000);
  }

  /** Hook + body from the LLM (no prices or phone numbers: code adds those). Falls back to a fixed text. */
  private async copy(listing: Listing, kind: PostKind): Promise<Copy> {
    const facts = [
      `Property: ${listing.title} (${listing.type})`,
      `Jagah: ${listing.locality}`,
      ...chips(listing).map((c) => `- ${c}`),
      listing.description ? `Description: ${listing.description}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    const angle = kind === 'new_listing' ? 'Nayi property aayi hai.' : kind === 'reshare' ? 'Property abhi bhi available hai, yaad dilana hai.' : 'Property bik gayi! Bharosa dikhana hai, aur logon ko aur options ke liye bulana hai.';
    try {
      const res = await this.d.llm.chat({
        task: 'captions',
        schema: CopySchema,
        messages: [
          {
            role: 'system',
            content:
              'Tum Banda (UP) ke property consultant Rajaram Shivhare ji ke liye Facebook/Instagram post likhte ho. Hinglish, garam aur seedha, local logon ke liye. ' +
              'Sirf diye gaye facts use karo, kuch naya mat banao. Price, phone number ya link mat likho (woh alag se judte hain). ' +
              'hook: ek line, dhyan kheenchne wali (emoji theek hai). body: 2-3 chhoti line. hashtags: 3-6, bina space.',
          },
          { role: 'user', content: `${angle}\n${facts}` },
        ],
      });
      const data = res.data!;
      return { hook: stripMoney(data.hook), body: stripMoney(data.body), hashtags: data.hashtags };
    } catch (err) {
      console.warn(`caption AI unavailable for ${listing.ref}, using the fixed text`, err instanceof Error ? err.message : err);
      return fallbackCopy(listing, kind);
    }
  }

  private async hasPost(ref: string, kind: PostKind): Promise<boolean> {
    const row = await this.d.db.prepare(`SELECT 1 AS x FROM social_posts WHERE listing_ref = ? AND kind = ? AND status != 'cancelled' LIMIT 1`).bind(ref, kind).first();
    return !!row;
  }

  private async publishedToday(platform: Platform): Promise<number> {
    const start = startOfIstDay(this.d.now()).toISOString();
    const row = await this.d.db
      .prepare(`SELECT COUNT(*) AS n FROM social_posts WHERE platform = ? AND status IN ('published','dry_run') AND published_at >= ?`)
      .bind(platform, start)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  private async update(id: string, fields: Record<string, string | number | null>): Promise<void> {
    const keys = Object.keys(fields);
    await this.d.db
      .prepare(`UPDATE social_posts SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .bind(...keys.map((k) => fields[k]), this.d.now().toISOString(), id)
      .run();
  }
}

/** The final caption: AI hook/body around facts that come straight from the database. */
export function composeCaption(listing: Listing, copy: Copy, platform: Platform, kind: PostKind, businessNumber: string, pageUrl: string): string {
  const tags = [...new Set([...copy.hashtags, ...caps.social.hashtags].map((t) => `#${t.replace(/^#/, '').replace(/\s+/g, '')}`))].slice(0, 10);
  const facts = [`📍 ${listing.locality ?? ''}`.trim()];
  if (kind !== 'sold') facts.push(`💰 ${priceText(listing)}`);
  const top = chips(listing).slice(0, 3);
  if (top.length) facts.push(`✅ ${top.join(' · ')}`);

  const channel = platform === 'facebook' ? 'fb' : platform === 'youtube' ? 'yt' : 'ig';
  const message = kind === 'sold' ? `Namaste, mujhe aisi property chahiye ${refTag(channel)}` : `Namaste, mujhe ${listing.ref} ke baare mein jaankari chahiye ${refTag(channel, listing.ref)}`;
  const number = `+${businessNumber.replace(/\D/g, '')}`;
  // Facebook and YouTube make links clickable; Instagram captions do not.
  const cta =
    platform !== 'instagram'
      ? `📲 WhatsApp karein: ${waChatLink(businessNumber, message)}${kind === 'sold' ? '' : `\n🔗 ${pageUrl}`}`
      : `📲 WhatsApp: ${number}${kind === 'sold' ? '' : ` (message mein "${listing.ref}" likhein)`}`;

  return [copy.hook, '', ...facts, '', copy.body, '', cta, '', tags.join(' ')].join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** YouTube titles: the caption's first line, no hashtags or links, at most 100 characters. */
export function shortTitle(caption: string): string {
  const first = caption.split('\n').find((l) => l.trim()) ?? 'Banda Property';
  const clean = first.replace(/https?:\S+/g, '').replace(/#\S+/g, '').replace(/\s+/g, ' ').trim();
  return `${[...clean].slice(0, 90).join('')} #Shorts`.trim();
}

function fallbackCopy(listing: Listing, kind: PostKind): Copy {
  const title = listing.title ?? 'Property';
  const hook = kind === 'new_listing' ? `🏡 Nayi property: ${title}` : kind === 'reshare' ? `✨ Abhi bhi available: ${title}` : `🎉 ${title} bik gaya!`;
  const body =
    kind === 'sold'
      ? 'Bharosa karne ke liye dhanyavaad. Aisi hi aur properties ke liye WhatsApp karein, Rajaram ji khud batayenge.'
      : (listing.description ?? 'Site visit aur poori jaankari ke liye WhatsApp karein. Rajaram ji khud dikhayenge.');
  return { hook, body, hashtags: [] };
}


function startOfIstDay(d: Date): Date {
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_OFFSET_MS);
}

interface Row {
  id: string;
  batch_id: string;
  listing_ref: string;
  platform: string;
  kind: string;
  caption: string;
  media: string;
  status: string;
  external_id: string | null;
  permalink: string | null;
  error: string | null;
  attempts: number;
  scheduled_at: string | null;
  published_at: string | null;
}

function toPost(r: Row): SocialPost {
  return {
    id: r.id,
    batchId: r.batch_id,
    listingRef: r.listing_ref,
    platform: r.platform as Platform,
    kind: r.kind as PostKind,
    caption: r.caption,
    media: JSON.parse(r.media) as string[],
    status: r.status as PostStatus,
    externalId: r.external_id,
    permalink: r.permalink,
    error: r.error,
    attempts: r.attempts,
    scheduledAt: r.scheduled_at,
    publishedAt: r.published_at,
  };
}
