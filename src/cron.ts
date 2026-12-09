/** Cron jobs. Kept out of src/index.ts: the Worker entry may export only handlers and classes. */
import type { App } from './app';

export const DAILY_CRON = '30 3 * * *';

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
