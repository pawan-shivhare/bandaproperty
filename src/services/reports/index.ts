/**
 * reports: a short daily summary on WhatsApp at 9 am, and a weekly one on Mondays.
 * Numbers come from each service's own stats; this service only collects and words them.
 */
import { caps } from '../../core/config';
import { formatInr } from '../../core/format';
import type { AdsService } from '../ads';
import type { ApprovalsService } from '../approvals';
import type { KnowledgeService } from '../knowledge';
import type { LeadsService } from '../leads';
import type { ListingsService } from '../listings';
import type { LlmGateway } from '../llm-gateway';
import type { MessagingService } from '../messaging';
import type { ShortsService } from '../shorts';
import type { SocialService } from '../social';

const DAY = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;

export type ReportKind = 'daily' | 'weekly';

export interface ReportData {
  kind: ReportKind;
  from: Date;
  to: Date;
  leads: Awaited<ReturnType<LeadsService['stats']>>;
  listings: { live: number; newLive: number; sold: number };
  social: Awaited<ReturnType<SocialService['stats']>>;
  ads: Awaited<ReturnType<AdsService['summary']>>;
  shorts: Awaited<ReturnType<ShortsService['stats']>>;
  approvalsPending: number;
  ai: Awaited<ReturnType<LlmGateway['usage']>>;
  templates: { used: number; cap: number };
  verifyPending: number;
}

export interface ReportsDeps {
  leads: LeadsService;
  listings: ListingsService;
  social: SocialService;
  ads: AdsService;
  shorts: ShortsService;
  approvals: ApprovalsService;
  llm: LlmGateway;
  messaging: MessagingService;
  knowledge: KnowledgeService;
  now: () => Date;
}

export class ReportsService {
  constructor(private d: ReportsDeps) {}

  /** Daily cron (9 am IST): the weekly report on Mondays, the daily one otherwise. */
  async sendScheduled(): Promise<ReportKind> {
    const kind: ReportKind = new Date(this.d.now().getTime() + IST_OFFSET_MS).getUTCDay() === 1 ? 'weekly' : 'daily';
    await this.d.messaging.notifyOwners(await this.build(kind));
    return kind;
  }

  async build(kind: ReportKind): Promise<string> {
    return renderReport(await this.collect(kind));
  }

  async collect(kind: ReportKind): Promise<ReportData> {
    const to = this.d.now();
    const days = kind === 'weekly' ? 7 : 1;
    const from = new Date(to.getTime() - days * DAY);
    const since = from.toISOString();
    const [leads, live, sold, social, ads, shorts, pending, ai, used] = await Promise.all([
      this.d.leads.stats(days),
      this.d.listings.listLive(),
      this.d.listings.listByStatus('sold'),
      this.d.social.stats(from),
      this.d.ads.summary(),
      this.d.shorts.stats(from),
      this.d.approvals.pending(),
      this.d.llm.usage(from),
      this.d.messaging.templatesThisMonth(),
    ]);
    return {
      kind,
      from,
      to,
      leads,
      listings: { live: live.length, newLive: live.filter((l) => (l.publishedAt ?? '') >= since).length, sold: sold.filter((l) => (l.soldAt ?? '') >= since).length },
      social,
      ads,
      shorts,
      approvalsPending: pending.length,
      ai,
      templates: { used, cap: caps.whatsapp.monthlyTemplateCap },
      verifyPending: this.d.knowledge.pendingVerification().length,
    };
  }
}

const CHANNEL_LABELS: Record<string, string> = {
  web: 'Website',
  fb: 'Facebook',
  ig: 'Instagram',
  yt: 'YouTube',
  ad: 'WhatsApp ad',
  wa: 'WhatsApp',
  gbp: 'Google',
  other: 'Other',
};
const PLATFORM_LABELS: Record<string, string> = { facebook: 'Facebook', instagram: 'Instagram', youtube: 'YouTube' };

const istDate = (d: Date) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });

/** The report text. Lines with nothing to say are left out, so a quiet day stays short. */
export function renderReport(r: ReportData): string {
  const weekly = r.kind === 'weekly';
  const lines: string[] = [weekly ? `📊 Hafte ka hisaab · ${istDate(r.from)} – ${istDate(r.to)}` : `📊 Roz ka hisaab · ${istDate(r.to)}`];
  const add = (cond: unknown, line: string) => void (cond ? lines.push(line) : undefined);

  const channels = Object.entries(r.leads.byChannel)
    .map(([c, n]) => `${CHANNEL_LABELS[c] ?? c} ${n}`)
    .join(', ');
  lines.push(`👥 Nayi enquiry: ${r.leads.newLeads}${channels ? ` (${channels})` : ''}`);
  lines.push(`🔥 Aapko diye serious buyer: ${r.leads.handedOff}`);
  add(r.leads.sellers, `🏷️ Property bechne wale: ${r.leads.sellers}`);
  add(r.leads.closed, `🤝 Deal close: ${r.leads.closed}`);
  const listingExtras = [r.listings.newLive && `nayi ${r.listings.newLive}`, r.listings.sold && `biki ${r.listings.sold}`].filter(Boolean).join(', ');
  lines.push(`🏠 Live properties: ${r.listings.live}${listingExtras ? ` (${listingExtras})` : ''}`);

  const posts = Object.entries(r.social.published)
    .map(([p, n]) => `${PLATFORM_LABELS[p] ?? p} ${n}`)
    .join(' · ');
  add(posts, `📱 Posts: ${posts}`);
  add(r.social.failed, `⚠️ ${r.social.failed} post publish nahi ho paye`);
  add(r.shorts.made || r.shorts.awaiting, `🎬 Shorts: ${r.shorts.made} bane${r.shorts.awaiting ? `, ${r.shorts.awaiting} aapke Haan ka intezaar` : ''}`);
  add(r.shorts.failed, `⚠️ ${r.shorts.failed} short nahi ban paye`);
  add(r.ads.active || r.ads.awaiting, `📣 Ads: ${r.ads.active} chal rahe · ab tak ${formatInr(r.ads.spendInr)} · ${r.ads.conversations} chats${r.ads.awaiting ? ` · ${r.ads.awaiting} approval baaki` : ''}`);
  add(r.approvalsPending, `⏳ Aapke Haan/Nahi baaki: ${r.approvalsPending}`);

  if (weekly) {
    add(r.leads.topListings.length, `⭐ Sabse zyada poochhi gayi: ${r.leads.topListings.map((t) => `${t.ref} (${t.n})`).join(', ')}`);
    add(r.leads.newLeads, `📈 Enquiry se serious buyer: ${Math.round((r.leads.handedOff / Math.max(1, r.leads.newLeads)) * 100)}%`);
    const adLeads = r.leads.byChannel.ad ?? 0;
    add(adLeads && r.ads.spendInr, `💸 Ad se ek enquiry: ~${formatInr(Math.round(r.ads.spendInr / Math.max(1, adLeads)))}`);
    add(r.verifyPending, `📝 Bot ki jaankari mein ${r.verifyPending} baatein aapse confirm karni hain (knowledge files mein [VERIFY])`);
  }

  lines.push(`🤖 AI: ${r.ai.calls} calls${r.ai.fallbacks ? `, ${r.ai.fallbacks} backup model se` : ''}${r.ai.failed ? `, ${r.ai.failed} fail` : ''}`);
  add(r.ai.calls >= 20 && r.ai.failed / r.ai.calls > 0.15, '⚠️ Free AI limit baar-baar lag rahi hai. Paid model jodne ka samay ho sakta hai (config/llm.json).');
  lines.push(`📨 Template messages is mahine: ${r.templates.used}/${r.templates.cap}`);
  add(r.templates.used >= r.templates.cap * 0.8, '⚠️ Template limit ke paas hain: follow-ups aur match alerts ruk jayenge.');
  return lines.join('\n');
}
