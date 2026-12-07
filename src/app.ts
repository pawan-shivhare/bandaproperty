/**
 * Composition root: builds every service with its dependencies and wires events.
 * This is the only file that knows about all services. Services only see what they are given.
 */
import { isDryRun, ownerNumbers, type Env } from './core/env';
import { EventBus } from './core/events';
import { Router } from './core/http';
import { MetaAdsClient } from './integrations/meta-ads';
import { FacebookPagePublisher, InstagramPublisher, MetaGraph } from './integrations/meta-graph';
import { WhatsAppCloudClient } from './integrations/whatsapp-cloud';
import { AdsService, type AdsPort } from './services/ads';
import { ApprovalsService } from './services/approvals';
import { KnowledgeService } from './services/knowledge';
import { LeadsService } from './services/leads';
import { ListingsService } from './services/listings';
import { buildProviders, LlmGateway, type LlmConfig, type Provider } from './services/llm-gateway';
import { MediaService } from './services/media';
import { mediaRoutes } from './services/media/routes';
import { DurableConversations, MessagingService, unconfiguredWhatsApp, type ConversationsPort, type WhatsAppPort } from './services/messaging';
import { messagingRoutes } from './services/messaging/routes';
import { SiteService } from './services/site';
import { siteRoutes } from './services/site/routes';
import { SocialService, type Platform, type Publisher } from './services/social';
import { caps } from './core/config';

export interface AppOptions {
  defer?: (p: Promise<unknown>) => void;
  now?: () => Date;
  /** Overrides for tests (fakes) or future providers. */
  wa?: WhatsAppPort;
  llmProviders?: Record<string, Provider>;
  /** Replaces config/llm.json (the eval uses this to test one model at a time). */
  llmConfig?: LlmConfig;
  conversations?: ConversationsPort;
  publishers?: Partial<Record<Platform, Publisher>>;
  /** Ad platform (null = not configured). */
  adsPort?: AdsPort | null;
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
  llm: LlmGateway;
  leads: LeadsService;
  knowledge: KnowledgeService;
  wa: WhatsAppPort;
  messaging: MessagingService;
  conversations: ConversationsPort;
  approvals: ApprovalsService;
  social: SocialService;
  ads: AdsService;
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
  const llm = new LlmGateway({ db: env.DB, providers: opts.llmProviders ?? buildProviders(env), config: opts.llmConfig, defer, now });
  const leads = new LeadsService(env.DB, bus, listings, now);
  const knowledge = new KnowledgeService();
  const wa =
    opts.wa ??
    (env.WA_ACCESS_TOKEN && env.WA_PHONE_NUMBER_ID
      ? new WhatsAppCloudClient({ token: env.WA_ACCESS_TOKEN, phoneNumberId: env.WA_PHONE_NUMBER_ID, version: env.GRAPH_API_VERSION })
      : unconfiguredWhatsApp);
  const owners = ownerNumbers(env).filter((n) => n !== env.BUSINESS_WHATSAPP.replace(/\D/g, ''));
  const messaging = new MessagingService({ db: env.DB, wa, leads, owners, businessNumber: env.BUSINESS_WHATSAPP, defer, now });
  const conversations = opts.conversations ?? new DurableConversations(env.CONVERSATIONS);
  const approvals = new ApprovalsService(env.DB, bus, messaging, now);
  const social = new SocialService({
    db: env.DB,
    llm,
    listings,
    media,
    approvals,
    publishers: opts.publishers ?? buildPublishers(env),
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

  const app: App = { env, now, defer, bus, listings, media, site, llm, leads, knowledge, wa, messaging, conversations, approvals, social, ads };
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

/** Facebook and Instagram publishers, when their secrets are set. */
function buildPublishers(env: Env): Partial<Record<Platform, Publisher>> {
  const out: Partial<Record<Platform, Publisher>> = {};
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
  return r;
}
