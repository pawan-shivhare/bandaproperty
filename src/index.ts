/** Worker entry: HTTP routes, static assets and cron jobs. */
import { buildRouter, createApp } from './app';
import type { Env } from './core/env';
import { notFound, text } from './core/http';

const router = buildRouter();

export default {
  async fetch(req: Request, env: Env, exec: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const match = router.match(req.method, url.pathname);
    if (match) {
      const app = createApp(env, { defer: (p) => exec.waitUntil(p) });
      try {
        return await match.handler(req, match.params, { app, exec });
      } catch (err) {
        console.error(`${req.method} ${url.pathname} failed`, err);
        return text('Something went wrong', { status: 500 });
      }
    }
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return notFound();
  },

  async scheduled(controller: ScheduledController, env: Env, exec: ExecutionContext): Promise<void> {
    const app = createApp(env, { defer: (p) => exec.waitUntil(p) });
    await app.bus.deliver(); // retry any event deliveries that failed earlier
  },
} satisfies ExportedHandler<Env>;

export { ConversationDO } from './services/messaging/conversation-do';
