/**
 * Starts the render-short workflow with a repository_dispatch event. Implements shorts' RenderPort.
 * Needs a fine-grained token for this repository with "Contents: read and write" (GitHub's rule for
 * repository_dispatch). GitHub runs repository_dispatch workflows from the DEFAULT branch only.
 */
import type { RenderPort } from '../../services/shorts';

export class GitHubDispatcher implements RenderPort {
  private fetcher: typeof fetch;

  constructor(
    private o: { token: string; repo: string; eventType?: string; fetch?: typeof fetch },
  ) {
    this.fetcher = o.fetch ?? ((input, init) => fetch(input, init));
  }

  async dispatch(job: { id: string; jobUrl: string; token: string }): Promise<void> {
    const res = await this.fetcher(`https://api.github.com/repos/${this.o.repo}/dispatches`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.o.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'bandaproperty-worker',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ event_type: this.o.eventType ?? 'render-short', client_payload: { id: job.id, job_url: job.jobUrl, token: job.token } }),
    });
    if (res.status !== 204) throw new Error(`GitHub dispatch ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}
