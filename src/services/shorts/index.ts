/**
 * shorts: turns Rajaram ji's real walkthrough videos into vertical Shorts/Reels.
 *
 * request   → short.requested → prepare: Whisper word timings (gateway) → AI picks the best parts
 *             (shorts-edit task) → code builds captions, hook, price bar and end card → render job
 * render    → GitHub Actions (ffmpeg) fetches the job with a signed token, uploads the MP4 back
 * rendered  → preview video on WhatsApp with Haan/Nahi → social schedules it on FB, IG and YouTube
 * watchdog  → re-dispatches a stuck render once, then tells the owner
 *
 * Without a GitHub token the job waits for a manual render (the command is logged).
 */
import { z } from 'zod';
import { areas, caps } from '../../core/config';
import type { EventBus } from '../../core/events';
import { formatPhone, stripMoney } from '../../core/format';
import { hmacSha256Hex, safeEqual } from '../../core/http';
import { newId } from '../../core/ids';
import type { ApprovalsService } from '../approvals';
import { chips, priceText, type Listing, type ListingsService } from '../listings';
import { LlmUnavailableError, type LlmGateway, type TranscribeResult } from '../llm-gateway';
import type { MediaService } from '../media';
import type { MessagingService } from '../messaging';
import type { SocialService } from '../social';
import { buildAss, chunkCaptions, cleanRanges, remapWords, snapToWords, totalLength, type Range } from './plan';

export * from './plan';

export type ShortStatus = 'queued' | 'planned' | 'rendering' | 'manual_render' | 'rendered' | 'awaiting_approval' | 'approved' | 'rejected' | 'failed';

export interface ShortPlan {
  keep: Range[];
  total: number;
  ass: string;
  hook: string;
  title: string;
  body: string;
  hashtags: string[];
  captions: number;
  /** false when the clip had no usable speech (or speech-to-text was unavailable). */
  transcribed: boolean;
}

export interface Short {
  id: string;
  listingRef: string;
  sourceUrl: string;
  status: ShortStatus;
  plan: ShortPlan | null;
  outputUrl: string | null;
  error: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

/** What the shorts service needs from a renderer. integrations/github-dispatch implements it. */
export interface RenderPort {
  dispatch(job: { id: string; jobUrl: string; token: string }): Promise<void>;
}

export interface RenderJob {
  id: string;
  sourceUrl: string;
  keep: Range[];
  total: number;
  ass: string;
  resultUrl: string;
  failUrl: string;
}

const EditSchema = z.object({
  keep: z.array(z.object({ from: z.number().min(0), to: z.number().positive() })).min(1).max(8),
  hook: z.string().min(3).max(60),
  title: z.string().min(5).max(90),
  body: z.string().min(5).max(400),
  hashtags: z.array(z.string()).max(6).default([]),
});

const RENDER_TOKEN_TTL_MS = 3 * 3_600_000;
const MANUAL_TOKEN_TTL_MS = 24 * 3_600_000;
const ACTIVE: ShortStatus[] = ['queued', 'planned', 'rendering', 'manual_render', 'rendered', 'awaiting_approval'];

export interface ShortsDeps {
  db: D1Database;
  bus: EventBus;
  llm: LlmGateway;
  listings: ListingsService;
  media: MediaService;
  approvals: ApprovalsService;
  messaging: MessagingService;
  social: SocialService;
  render: RenderPort | null;
  /** Reads a media URL's bytes (R2 or static assets). */
  load: (url: string) => Promise<{ body: ArrayBuffer; mime: string } | null>;
  secret: string | undefined;
  siteUrl: string;
  businessNumber: string;
  now: () => Date;
}

export class ShortsService {
  constructor(private d: ShortsDeps) {}

  /** Starts a short from a listing's video (the newest one unless a URL is given). */
  async request(ref: string, videoUrl?: string): Promise<{ short?: Short; message: string }> {
    const listing = await this.d.listings.get(ref);
    if (!listing) return { message: `${ref} nahi mili.` };
    const video = videoUrl ?? [...listing.media].reverse().find((m) => m.kind === 'video')?.url;
    if (!video) return { message: `${ref} ka koi video nahi hai. Ghoomte hue 30-60 second ka video bhejiye.` };
    if (!this.d.secret) return { message: 'Shorts ka setup abhi poora nahi hai (INTERNAL_TOKEN_SECRET).' };
    const source = this.d.media.absolute(video);
    const existing = await this.d.db
      .prepare(`SELECT * FROM shorts WHERE source_url = ? AND status IN (${ACTIVE.map(() => '?').join(',')}) LIMIT 1`)
      .bind(source, ...ACTIVE)
      .first<Row>();
    if (existing) return { short: toShort(existing), message: `${ref} ka short pehle se ban raha hai.` };

    const id = newId('sh');
    const at = this.iso();
    await this.d.db
      .prepare(`INSERT INTO shorts (id, listing_ref, source_url, status, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?)`)
      .bind(id, ref, source, at, at)
      .run();
    await this.d.bus.emit('short.requested', { shortId: id });
    return { short: (await this.get(id))!, message: `🎬 ${ref} ka short ban raha hai. Taiyaar hone par preview bhejunga (10-15 minute).` };
  }

  /** short.requested: plan (once), then dispatch. Safe to retry: each step checks the status first. */
  async prepare(id: string): Promise<void> {
    let s = await this.get(id);
    if (!s) return;
    if (s.status === 'queued') {
      const listing = await this.d.listings.get(s.listingRef);
      if (!listing) return this.fail(s, 'listing not found', false);
      const plan = await this.plan(listing, s.sourceUrl);
      await this.update(id, { status: 'planned', plan: JSON.stringify(plan) });
      s = (await this.get(id))!;
    }
    if (s.status === 'planned') await this.dispatch(s);
  }

  /** The job the renderer fetches. Null when the token is wrong, expired or the job is not rendering. */
  async job(id: string, token: string): Promise<RenderJob | null> {
    const s = await this.authorized(id, token);
    if (!s?.plan) return null;
    const base = `${this.d.siteUrl.replace(/\/$/, '')}/internal/shorts/${id}`;
    return { id, sourceUrl: s.sourceUrl, keep: s.plan.keep, total: s.plan.total, ass: s.plan.ass, resultUrl: `${base}/result`, failUrl: `${base}/failed` };
  }

  /** The renderer uploads the finished MP4. Accepted once per job. */
  async onRendered(id: string, token: string, body: ReadableStream | ArrayBuffer, size: number): Promise<'ok' | 'forbidden'> {
    const s = await this.authorized(id, token);
    if (!s) return 'forbidden';
    const stored = await this.d.media.put('shorts', body, 'video/mp4', size);
    const claimed = await this.d.db
      .prepare(`UPDATE shorts SET status = 'rendered', output_url = ?, error = NULL, updated_at = ? WHERE id = ? AND status IN ('rendering','manual_render')`)
      .bind(stored.url, this.iso(), id)
      .run();
    if (!claimed.meta.changes) return 'forbidden';
    await this.d.bus.emit('short.rendered', { shortId: id });
    return 'ok';
  }

  async onRenderFailed(id: string, token: string, error: string): Promise<'ok' | 'forbidden'> {
    const s = await this.authorized(id, token);
    if (!s) return 'forbidden';
    await this.fail(s, `render: ${error}`, true);
    return 'ok';
  }

  /** short.rendered: preview on WhatsApp with Haan/Nahi. */
  async askApproval(id: string): Promise<void> {
    const s = await this.get(id);
    if (!s || s.status !== 'rendered' || !s.outputUrl || !s.plan) return;
    await this.d.approvals.request({
      kind: 'short',
      subjectId: id,
      summary: `🎬 ${s.listingRef} ka ${Math.round(s.plan.total)} second ka short: "${s.plan.title}". Facebook, Instagram aur YouTube par daalein?`,
      preview: { kind: 'video', url: s.outputUrl, caption: s.plan.title },
    });
    await this.update(id, { status: 'awaiting_approval' });
  }

  async onApproval(id: string, approved: boolean): Promise<void> {
    const s = await this.get(id);
    if (!s || s.status !== 'awaiting_approval' || !s.plan || !s.outputUrl) return;
    if (approved) {
      await this.d.social.planShort({ ref: s.listingRef, shortId: id, videoUrl: s.outputUrl, title: s.plan.title, hook: s.plan.title, body: s.plan.body, hashtags: s.plan.hashtags });
    }
    await this.update(id, { status: approved ? 'approved' : 'rejected' });
  }

  /** Every cron run: re-dispatch renders that never came back (once), then give up and tell the owner. */
  async watchdog(): Promise<number> {
    const now = this.d.now().getTime();
    const stuckBefore = new Date(now - caps.shorts.renderTimeoutMinutes * 60_000).toISOString();
    const manualBefore = new Date(now - MANUAL_TOKEN_TTL_MS).toISOString();
    const rows = (
      await this.d.db
        .prepare(`SELECT * FROM shorts WHERE (status = 'rendering' AND updated_at < ?) OR (status = 'manual_render' AND updated_at < ?)`)
        .bind(stuckBefore, manualBefore)
        .all<Row>()
    ).results.map(toShort);
    for (const s of rows) {
      if (s.status === 'rendering' && s.attempts < caps.shorts.maxRenderAttempts) {
        await this.update(s.id, { status: 'planned' });
        await this.dispatch((await this.get(s.id))!);
      } else {
        await this.fail(s, s.status === 'manual_render' ? 'nobody rendered it within 24 hours' : 'render timed out', s.status === 'rendering');
      }
    }
    return rows.length;
  }

  /** For reports: shorts finished since a time, waiting for a Haan, and failed. */
  async stats(since: Date): Promise<{ made: number; awaiting: number; failed: number }> {
    const row = await this.d.db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN output_url IS NOT NULL AND updated_at >= ?1 THEN 1 ELSE 0 END), 0) AS made,
                COALESCE(SUM(CASE WHEN status = 'awaiting_approval' THEN 1 ELSE 0 END), 0) AS awaiting,
                COALESCE(SUM(CASE WHEN status = 'failed' AND updated_at >= ?1 THEN 1 ELSE 0 END), 0) AS failed
         FROM shorts`,
      )
      .bind(since.toISOString())
      .first<{ made: number; awaiting: number; failed: number }>();
    return { made: row?.made ?? 0, awaiting: row?.awaiting ?? 0, failed: row?.failed ?? 0 };
  }

  async get(id: string): Promise<Short | null> {
    const row = await this.d.db.prepare(`SELECT * FROM shorts WHERE id = ?`).bind(id).first<Row>();
    return row ? toShort(row) : null;
  }

  async forListing(ref: string): Promise<Short[]> {
    return (await this.d.db.prepare(`SELECT * FROM shorts WHERE listing_ref = ? ORDER BY created_at DESC`).bind(ref).all<Row>()).results.map(toShort);
  }

  // ── internals ───────────────────────────────────────────────────────────────

  private async plan(listing: Listing, sourceUrl: string): Promise<ShortPlan> {
    const { minSeconds, maxSeconds } = caps.shorts;
    const transcript = await this.transcribe(listing, sourceUrl);
    const words = transcript?.words ?? [];
    const duration = transcript?.duration;

    let edit = await this.edit(listing, transcript);
    let keep = edit ? snapToWords(cleanRanges(edit.keep, duration, maxSeconds), words) : [];
    keep = cleanRanges(keep, duration, maxSeconds);
    if (totalLength(keep) < minSeconds) keep = [{ from: 0, to: Math.min(duration ?? maxSeconds, maxSeconds) }];
    edit ??= fallbackEdit(listing);

    const total = totalLength(keep);
    const captions = chunkCaptions(remapWords(words, keep));
    const ass = buildAss({
      hook: stripMoney(edit.hook) || listing.title || 'Banda Property',
      captions,
      info: `${priceText(listing)} · ${listing.locality ?? ''}`,
      endCard: `WhatsApp ${formatPhone(this.d.businessNumber)}\nMessage mein ${listing.ref} likhein`,
      total: duration !== undefined ? total : undefined,
    });
    return {
      keep,
      total,
      ass,
      hook: stripMoney(edit.hook),
      title: stripMoney(edit.title) || listing.title || 'Banda Property',
      body: stripMoney(edit.body),
      hashtags: edit.hashtags,
      captions: captions.length,
      transcribed: !!transcript,
    };
  }

  private async transcribe(listing: Listing, sourceUrl: string): Promise<TranscribeResult | null> {
    const file = await this.d.load(sourceUrl);
    if (!file) throw new Error(`video not found: ${sourceUrl}`); // retried by the outbox
    if (file.body.byteLength > caps.shorts.maxSourceMb * 1024 * 1024) return null; // too big for free speech-to-text; render without captions
    try {
      return await this.d.llm.transcribe({
        audio: file.body,
        mime: file.mime,
        language: 'hi',
        prompt: ['Banda', listing.locality, ...areas.map((a) => a.name), 'lakh', 'plot', 'makaan', 'registry'].filter(Boolean).join(', '),
        timestamps: true,
      });
    } catch (err) {
      if (!(err instanceof LlmUnavailableError)) throw err;
      console.warn(`no transcript for ${sourceUrl}: ${err.message}`);
      return null;
    }
  }

  private async edit(listing: Listing, transcript: TranscribeResult | null): Promise<z.infer<typeof EditSchema> | null> {
    const segments = transcript?.segments ?? [];
    if (!segments.length) return null;
    try {
      const res = await this.d.llm.chat({
        task: 'shorts-edit',
        schema: EditSchema,
        messages: [
          {
            role: 'system',
            content:
              `Tum Banda Property (Rajaram Shivhare ji) ke walkthrough video ko ${caps.shorts.minSeconds}-${caps.shorts.maxSeconds} second ke vertical Short mein edit karte ho. ` +
              'Transcript ke hisse [start-end] seconds ke saath diye hain. Sabse kaam ke hisse chuno (property ki khaas baatein, jagah, suvidha); dohraav, khamoshi aur bekaar baatein hatao. ' +
              'keep: chune hue time ranges, order mein. hook: pehle 2 second par screen par dikhne wala chhota text (Roman Hinglish, max 6 shabd, emoji nahi). ' +
              'title: YouTube/Instagram title (Hinglish). body: 2-3 chhoti line caption. hashtags: 3-5 bina space. ' +
              'Price, phone number ya vaade mat likho, sirf diye gaye facts.',
          },
          {
            role: 'user',
            content: [
              `Property: ${listing.title} (${listing.type}), ${listing.locality}`,
              ...chips(listing).map((c) => `- ${c}`),
              `Video lambai: ${transcript?.duration ? `${Math.round(transcript.duration)} s` : 'pata nahi'}`,
              'Transcript:',
              ...segments.slice(0, 80).map((s) => `[${s.start.toFixed(1)}-${s.end.toFixed(1)}] ${s.text}`),
            ].join('\n'),
          },
        ],
      });
      return res.data!;
    } catch (err) {
      console.warn(`shorts-edit AI unavailable for ${listing.ref}, using the simple cut`, err instanceof Error ? err.message : err);
      return null;
    }
  }

  private async dispatch(s: Short): Promise<void> {
    if (!this.d.secret) return this.fail(s, 'INTERNAL_TOKEN_SECRET is not set', true);
    const attempts = s.attempts + 1;
    await this.update(s.id, { attempts });
    const manual = !this.d.render;
    const token = await this.token(s.id, attempts, this.d.now().getTime() + (manual ? MANUAL_TOKEN_TTL_MS : RENDER_TOKEN_TTL_MS));
    const jobUrl = `${this.d.siteUrl.replace(/\/$/, '')}/internal/shorts/${s.id}/job`;
    if (manual) {
      console.log(`[shorts] no renderer configured. Render ${s.id} manually:\n  node scripts/shorts/render.mjs '${jobUrl}' '${token}'`);
      await this.update(s.id, { status: 'manual_render' });
      return;
    }
    await this.d.render!.dispatch({ id: s.id, jobUrl, token }); // throws → the outbox retries (status stays 'planned')
    await this.update(s.id, { status: 'rendering' });
  }

  private async authorized(id: string, token: string): Promise<Short | null> {
    const s = await this.get(id);
    if (!s || (s.status !== 'rendering' && s.status !== 'manual_render') || !this.d.secret) return null;
    const [exp, sig] = token.split('.');
    if (!exp || !sig || Number(exp) < this.d.now().getTime()) return null;
    const expected = await this.token(id, s.attempts, Number(exp));
    return safeEqual(token, expected) ? s : null;
  }

  /** `<expiry>.<hmac>`, bound to the short and its attempt, so a re-dispatch voids older tokens. */
  private async token(id: string, attempt: number, expiresAt: number): Promise<string> {
    return `${expiresAt}.${await hmacSha256Hex(this.d.secret!, `short:${id}:${attempt}:${expiresAt}`)}`;
  }

  private async fail(s: Short, error: string, tell: boolean): Promise<void> {
    await this.update(s.id, { status: 'failed', error: error.slice(0, 300) });
    if (tell) await this.d.messaging.notifyOwners(`⚠️ ${s.listingRef} ka short nahi ban paya (${error.slice(0, 120)}). Dobara banane ke liye "${s.listingRef} ka short banao" likhein.`);
  }

  private async update(id: string, fields: Record<string, string | number | null>): Promise<void> {
    const keys = Object.keys(fields);
    await this.d.db
      .prepare(`UPDATE shorts SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .bind(...keys.map((k) => fields[k]), this.iso(), id)
      .run();
  }

  private iso(): string {
    return this.d.now().toISOString();
  }
}

function fallbackEdit(listing: Listing): z.infer<typeof EditSchema> {
  return {
    keep: [],
    hook: [...(listing.title ?? 'Banda Property')].slice(0, 40).join(''),
    title: `${listing.title ?? 'Property'} | ${listing.locality ?? 'Banda'}`,
    body: 'Video dekhiye aur site visit ke liye WhatsApp karein. Rajaram ji khud dikhayenge.',
    hashtags: [],
  };
}


interface Row {
  id: string;
  listing_ref: string;
  source_url: string;
  status: string;
  plan: string | null;
  output_url: string | null;
  error: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
}

function toShort(r: Row): Short {
  return {
    id: r.id,
    listingRef: r.listing_ref,
    sourceUrl: r.source_url,
    status: r.status as ShortStatus,
    plan: r.plan ? (JSON.parse(r.plan) as ShortPlan) : null,
    outputUrl: r.output_url,
    error: r.error,
    attempts: r.attempts,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
