/**
 * Composition root: builds every service with its dependencies and wires events.
 * This is the only file that knows about all services. Services only see what they are given.
 */
import { isDryRun, ownerNumbers, type Env } from './core/env';
import { EventBus } from './core/events';
import { Router } from './core/http';
import { GitHubDispatcher } from './integrations/github-dispatch';
import { MetaAdsClient } from './integrations/meta-ads';
import { FacebookPagePublisher, InstagramPublisher, MetaGraph } from './integrations/meta-graph';
import { WhatsAppCloudClient } from './integrations/whatsapp-cloud';
import { SimulatedWhatsApp } from './integrations/whatsapp-sim';
import { YouTubePublisher } from './integrations/youtube';
import { AdsService, type AdsPort } from './services/ads';
import { ApprovalsService } from './services/approvals';
import { KnowledgeService } from './services/knowledge';
import { LeadsService } from './services/leads';
import { ListingsService } from './services/listings';
import { buildProviders, llmConfig, LlmGateway, type LlmConfig, type LlmPort, type Provider } from './services/llm-gateway';
import { MediaService } from './services/media';
import { mediaRoutes } from './services/media/routes';
import { OutreachService } from './services/outreach';
import { ReportsService } from './services/reports';
import { DurableConversations, MessagingService, unconfiguredWhatsApp, type ConversationsPort, type WhatsAppPort } from './services/messaging';
import { messagingRoutes } from './services/messaging/routes';
import { simulatorRoutes } from './services/simulator';
import { adminRoutes } from './services/admin';
import { SiteService } from './services/site';
import { siteRoutes } from './services/site/routes';
import { ShortsService, type RenderPort } from './services/shorts';
import { shortsRoutes } from './services/shorts/routes';
import { SocialService, type Platform, type Publisher } from './services/social';
import { caps } from './core/config';

export interface AppOptions {
  defer?: (p: Promise<unknown>) => void;
  now?: () => Date;
  /** Overrides for tests (fakes) or future providers. */
  wa?: WhatsAppPort;
  llmProviders?: Record<string, Provider>;
  /** Replaces the whole LLM gateway with any other LlmPort implementation. */
  llm?: LlmPort;
  /** Replaces config/llm.json (the eval uses this to test one model at a time). */
  llmConfig?: LlmConfig;
  conversations?: ConversationsPort;
  publishers?: Partial<Record<Platform, Publisher>>;
  /** Ad platform (null = not configured). */
  adsPort?: AdsPort | null;
  /** Shorts renderer (null = render manually). */
  renderer?: RenderPort | null;
  /** Overrides DRY_RUN (tests of the real publishing path). */
  dryRun?: boolean;
}

export interface App {
  env: Env;
  now: () => Date;
  defer: (p: Promise<unknown>) => void;
  bus: EventBus;
  listings: ListingsService;
  media: MediaService;
  site: SiteService;
  llm: LlmPort;
  leads: LeadsService;
  knowledge: KnowledgeService;
  wa: WhatsAppPort;
  messaging: MessagingService;
  conversations: ConversationsPort;
  approvals: ApprovalsService;
  social: SocialService;
  ads: AdsService;
  shorts: ShortsService;
  outreach: OutreachService;
  reports: ReportsService;
  /** Bytes of a media URL: R2 (/media/…) or a static asset (seed photos and videos). */
  loadMedia: (url: string) => Promise<{ body: ArrayBuffer; mime: string } | null>;
}

export interface RouteCtx {
  app: App;
  exec?: ExecutionContext;
}

export function createApp(env: Env, opts: AppOptions = {}): App {
  const now = opts.now ?? (() => new Date());
  const defer =
    opts.defer ??
    ((p: Promise<unknown>) => {
      p.catch((e) => console.error('background task failed', e));
    });
  const bus = new EventBus(env.DB, defer, now);
  const listings = new ListingsService(env.DB, bus, now);
  const media = new MediaService(env.MEDIA, env.SITE_URL, now);
  const site = new SiteService({ listings, media, siteUrl: env.SITE_URL, businessNumber: env.BUSINESS_WHATSAPP, now });
  const llm =
    opts.llm ??
    new LlmGateway({
      db: env.DB,
      providers: opts.llmProviders ?? buildProviders(env, opts.llmConfig ?? llmConfig),
      config: opts.llmConfig,
      profile: env.LLM_PROFILE,
      defer,
      now,
    });
  const leads = new LeadsService(env.DB, bus, listings, now);
  const knowledge = new KnowledgeService();
  const wa =
    opts.wa ??
    (env.ENVIRONMENT === 'local'
      ? new SimulatedWhatsApp(env.DB, env.MEDIA, now)
      : env.WA_ACCESS_TOKEN && env.WA_PHONE_NUMBER_ID
      ? new WhatsAppCloudClient({ token: env.WA_ACCESS_TOKEN, phoneNumberId: env.WA_PHONE_NUMBER_ID, version: env.GRAPH_API_VERSION })
      : unconfiguredWhatsApp);
  const owners = ownerNumbers(env).filter((n) => n !== env.BUSINESS_WHATSAPP.replace(/\D/g, ''));
  const messaging = new MessagingService({ db: env.DB, wa, leads, owners, businessNumber: env.BUSINESS_WHATSAPP, defer, now });
  const conversations = opts.conversations ?? new DurableConversations(env.CONVERSATIONS);
  const approvals = new ApprovalsService(env.DB, bus, messaging, now);
  const loadMedia = mediaLoader(env, media);
  const social = new SocialService({
    db: env.DB,
    llm,
    listings,
    media,
    approvals,
    publishers: opts.publishers ?? buildPublishers(env, loadMedia),
    dryRun: opts.dryRun ?? isDryRun(env),
    businessNumber: env.BUSINESS_WHATSAPP,
    now,
  });

  const ads = new AdsService({
    db: env.DB,
    llm,
    listings,
    media,
    approvals,
    leads,
    messaging,
    port: opts.adsPort !== undefined ? opts.adsPort : buildAdsPort(env),
    dryRun: opts.dryRun ?? isDryRun(env),
    now,
  });

  const shorts = new ShortsService({
    db: env.DB,
    bus,
    llm,
    listings,
    media,
    approvals,
    messaging,
    social,
    render: opts.renderer !== undefined ? opts.renderer : env.GITHUB_DISPATCH_TOKEN && env.GITHUB_REPO ? new GitHubDispatcher({ token: env.GITHUB_DISPATCH_TOKEN, repo: env.GITHUB_REPO }) : null,
    load: loadMedia,
    secret: env.INTERNAL_TOKEN_SECRET,
    siteUrl: env.SITE_URL,
    businessNumber: env.BUSINESS_WHATSAPP,
    now,
  });

  const outreach = new OutreachService({ leads, listings, messaging, media, now });
  const reports = new ReportsService({ leads, listings, social, ads, shorts, approvals, llm, messaging, knowledge, now });

  const app: App = { env, now, defer, bus, listings, media, site, llm, leads, knowledge, wa, messaging, conversations, approvals, social, ads, shorts, outreach, reports, loadMedia };
  bus.attach(app);
  wireEvents(bus);
  return app;
}

/** Who reacts to what. Handler names are stable ids for the outbox: don't rename them casually. */
function wireEvents(bus: EventBus): void {
  bus.on('lead.hot', 'messaging.owner-alert', async ({ leadId, reason }, app) => {
    const lead = await app.leads.get(leadId);
    if (!lead) return;
    const why = HANDOFF_LABELS[reason.split(':')[0]!] ?? reason;
    await app.messaging.notifyOwners(`🔥 ${why}\n${await app.leads.describe(lead)}\nChat: https://wa.me/${lead.phone}`);
  });

  // Organic social pipeline
  bus.on('listing.published', 'social.plan-new', async ({ ref }, app) => void (await app.social.planForListing(ref, 'new_listing')));
  bus.on('listing.paused', 'social.cancel-paused', async ({ ref }, app) => app.social.cancelForListing(ref));
  bus.on('listing.sold', 'social.on-sold', async ({ ref }, app) => {
    await app.social.cancelForListing(ref);
    await app.social.planForListing(ref, 'sold');
  });
  bus.on('approval.granted', 'social.approved', async (p, app) => (p.kind === 'social_post' ? app.social.onApproval(p.subjectId, true) : undefined));
  bus.on('approval.rejected', 'social.rejected', async (p, app) => (p.kind === 'social_post' ? app.social.onApproval(p.subjectId, false) : undefined));

  // Paid ads pipeline (separate from organic)
  bus.on('listing.published', 'ads.propose-new', async ({ ref }, app) => {
    if (caps.ads.autoPropose) await app.ads.propose(ref);
  });
  bus.on('listing.sold', 'ads.pause-sold', async ({ ref }, app) => void (await app.ads.pauseForListing(ref, 'sold')));
  bus.on('listing.paused', 'ads.pause-paused', async ({ ref }, app) => void (await app.ads.pauseForListing(ref, 'listing paused')));
  bus.on('approval.granted', 'ads.approved', async (p, app) => (p.kind === 'ad_campaign' ? app.ads.onApproval(p.subjectId, true) : undefined));
  bus.on('approval.rejected', 'ads.rejected', async (p, app) => (p.kind === 'ad_campaign' ? app.ads.onApproval(p.subjectId, false) : undefined));

  // Shorts pipeline (real footage → AI edit → GitHub Actions render → approval → social)
  bus.on('listing.published', 'shorts.auto', async ({ ref }, app) => {
    const listing = await app.listings.get(ref);
    if (caps.shorts.autoOnNewListing && listing?.media.some((m) => m.kind === 'video')) await app.shorts.request(ref);
  });
  bus.on('short.requested', 'shorts.prepare', async ({ shortId }, app) => app.shorts.prepare(shortId));
  bus.on('short.rendered', 'shorts.ask-approval', async ({ shortId }, app) => app.shorts.askApproval(shortId));
  bus.on('approval.granted', 'shorts.approved', async (p, app) => (p.kind === 'short' ? app.shorts.onApproval(p.subjectId, true) : undefined));
  bus.on('approval.rejected', 'shorts.rejected', async (p, app) => (p.kind === 'short' ? app.shorts.onApproval(p.subjectId, false) : undefined));

  // Outreach: tell waiting (opted-in) buyers about a new property that fits them
  bus.on('listing.published', 'outreach.match-new', async ({ ref }, app) => void (await app.outreach.matchNewListing(ref)));
}

function mediaLoader(env: Env, media: MediaService): App['loadMedia'] {
  return async (url) => {
    const key = media.keyFromUrl(url);
    if (key) return media.getBytes(key);
    if (!env.ASSETS) return null;
    const res = await env.ASSETS.fetch(new Request(new URL(new URL(url, env.SITE_URL).pathname, 'https://assets.local')));
    if (!res.ok) return null;
    return { body: await res.arrayBuffer(), mime: res.headers.get('content-type') ?? 'application/octet-stream' };
  };
}

/** Meta Click-to-WhatsApp ads, when the ad account secrets are set. */
function buildAdsPort(env: Env): AdsPort | null {
  if (!env.META_AD_ACCOUNT_ID || !env.META_ADS_TOKEN || !env.META_PAGE_ID) return null;
  return new MetaAdsClient(new MetaGraph(env.GRAPH_API_VERSION), {
    adAccountId: env.META_AD_ACCOUNT_ID,
    token: env.META_ADS_TOKEN,
    pageId: env.META_PAGE_ID,
    whatsappNumber: env.BUSINESS_WHATSAPP,
  });
}

/** Facebook, Instagram and YouTube publishers, when their secrets are set. */
function buildPublishers(env: Env, load: App['loadMedia']): Partial<Record<Platform, Publisher>> {
  const out: Partial<Record<Platform, Publisher>> = {};
  if (env.YT_CLIENT_ID && env.YT_CLIENT_SECRET && env.YT_REFRESH_TOKEN) {
    out.youtube = new YouTubePublisher({
      clientId: env.YT_CLIENT_ID,
      clientSecret: env.YT_CLIENT_SECRET,
      refreshToken: env.YT_REFRESH_TOKEN,
      load,
      privacy: caps.shorts.youtubePrivacy as 'public' | 'unlisted' | 'private',
    });
  }
  if (!env.META_PAGE_TOKEN) return out;
  const graph = new MetaGraph(env.GRAPH_API_VERSION);
  if (env.META_PAGE_ID) out.facebook = new FacebookPagePublisher(graph, env.META_PAGE_ID, env.META_PAGE_TOKEN);
  if (env.IG_USER_ID) {
    const transform = caps.social.instagramImageTransform;
    out.instagram = new InstagramPublisher(graph, env.IG_USER_ID, env.META_PAGE_TOKEN, (url) => (transform ? `${new URL(url).origin}${transform}${url}` : url));
  }
  return out;
}

const HANDOFF_LABELS: Record<string, string> = {
  qualified: 'Serious buyer: site visit + budget fit',
  wants_call: 'Buyer call chahte hain',
  negotiation: 'Buyer rate par baat karna chahte hain',
  legal_or_documents: 'Papers/legal sawaal, aap jawab dein',
  complaint: 'Shikayat',
  seller: 'Property bechna chahte hain',
  other: 'Aapse baat karna chahte hain',
};

export function buildRouter(): Router<RouteCtx> {
  const r = new Router<RouteCtx>();
  siteRoutes(r);
  mediaRoutes(r);
  messagingRoutes(r);
  shortsRoutes(r);
  simulatorRoutes(r);
  adminRoutes(r);
  return r;
}
