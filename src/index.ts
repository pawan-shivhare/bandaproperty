/** Worker entry: HTTP routes, static assets and cron jobs. */
import { buildRouter, createApp, type App } from './app';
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
    await runCron(app, controller.cron);
  },
} satisfies ExportedHandler<Env>;

/** Every 10 minutes: retry events, publish due posts. Daily (09:00 IST): plan re-shares, expire approvals. */
export async function runCron(app: App, cron: string): Promise<void> {
  const daily = cron === DAILY_CRON;
  const jobs: [string, () => Promise<unknown>][] = [];
  if (daily) {
    // Plan first, so today's re-shares go out in this same run.
    jobs.push(
      ['approvals.expire', () => app.approvals.expireOld()],
      ['social.reshares', () => app.social.planReshares()],
      ['ads.guard', () => app.ads.guard()],
      ['outreach.followups', () => app.outreach.followUps()],
      ['outreach.reviews', () => app.outreach.reviewRequests()],
    );
  }
  jobs.push(['events', () => app.bus.deliver()], ['social.publish', () => app.social.publishDue()], ['shorts.watchdog', () => app.shorts.watchdog()]);
  if (daily) jobs.push(['reports.send', () => app.reports.sendScheduled()]); // last, so it counts this run's work
  for (const [name, job] of jobs) {
    try {
      await job();
    } catch (err) {
      console.error(`cron job ${name} failed`, err); // one failing job must not stop the others
    }
  }
}

export const DAILY_CRON = '30 3 * * *';

export { ConversationDO } from './services/messaging/conversation-do';
