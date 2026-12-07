/**
 * Composition root: builds every service with its dependencies and wires events.
 * This is the only file that knows about all services. Services only see what they are given.
 */
import { ownerNumbers, type Env } from './core/env';
import { EventBus } from './core/events';
import { Router } from './core/http';
import { WhatsAppCloudClient } from './integrations/whatsapp-cloud';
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

export interface AppOptions {
  defer?: (p: Promise<unknown>) => void;
  now?: () => Date;
  /** Overrides for tests (fakes) or future providers. */
  wa?: WhatsAppPort;
  llmProviders?: Record<string, Provider>;
  /** Replaces config/llm.json (the eval uses this to test one model at a time). */
  llmConfig?: LlmConfig;
  conversations?: ConversationsPort;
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

  const app: App = { env, now, defer, bus, listings, media, site, llm, leads, knowledge, wa, messaging, conversations };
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
