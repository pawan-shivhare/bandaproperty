/**
 * Composition root: builds every service with its dependencies and wires events.
 * This is the only file that knows about all services. Services only see what they are given.
 */
import type { Env } from './core/env';
import { EventBus } from './core/events';
import { Router } from './core/http';
import { ListingsService } from './services/listings';
import { MediaService } from './services/media';
import { mediaRoutes } from './services/media/routes';
import { SiteService } from './services/site';
import { siteRoutes } from './services/site/routes';

export interface AppOptions {
  defer?: (p: Promise<unknown>) => void;
  now?: () => Date;
}

export interface App {
  env: Env;
  now: () => Date;
  defer: (p: Promise<unknown>) => void;
  bus: EventBus;
  listings: ListingsService;
  media: MediaService;
  site: SiteService;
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

  const app: App = { env, now, defer, bus, listings, media, site };
  bus.attach(app);
  return app;
}

export function buildRouter(): Router<RouteCtx> {
  const r = new Router<RouteCtx>();
  siteRoutes(r);
  mediaRoutes(r);
  return r;
}
