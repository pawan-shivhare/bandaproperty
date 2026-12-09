/**
 * Meta Graph API: Facebook Page posts and Instagram content publishing.
 * Implements the social service's Publisher interface.
 */
import type { PublishInput, PublishResult, Publisher } from '../../services/social/types';

export class MetaGraphError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
  ) {
    super(message);
  }
}

export class MetaGraph {
  private fetcher: typeof fetch;
  constructor(
    private version: string,
    fetcher?: typeof fetch,
  ) {
    this.fetcher = fetcher ?? ((input, init) => fetch(input, init));
  }

  async post<T = Record<string, unknown>>(path: string, token: string, body: Record<string, unknown>): Promise<T> {
    return this.request<T>('POST', path, token, body);
  }

  async get<T = Record<string, unknown>>(path: string, token: string, query: Record<string, string> = {}): Promise<T> {
    const qs = new URLSearchParams(query).toString();
    return this.request<T>('GET', `${path}${qs ? `?${qs}` : ''}`, token);
  }

  private async request<T>(method: string, path: string, token: string, body?: Record<string, unknown>): Promise<T> {
    const res = await this.fetcher(`https://graph.facebook.com/${this.version}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; code?: number } };
    if (!res.ok || data.error) {
      throw new MetaGraphError(`Graph API ${res.status}: ${data.error?.message ?? 'error'}`, res.status, data.error?.code);
    }
    return data;
  }
}

/** Facebook Page: one photo, or up to 6 photos in one post. Needs pages_manage_posts. */
export class FacebookPagePublisher implements Publisher {
  readonly platform = 'facebook' as const;
  constructor(
    private graph: MetaGraph,
    private pageId: string,
    private token: string,
  ) {}

  async publish({ caption, images, video, title }: PublishInput): Promise<PublishResult> {
    if (video) {
      // Meta fetches the file itself from our public /media URL.
      const r = await this.graph.post<{ id: string }>(`/${this.pageId}/videos`, this.token, { file_url: video, description: caption, ...(title ? { title } : {}) });
      return { id: r.id, permalink: `https://www.facebook.com/${this.pageId}/videos/${r.id}` };
    }
    if (!images.length) throw new Error('Facebook post needs at least one image');
    if (images.length === 1) {
      const r = await this.graph.post<{ id: string; post_id?: string }>(`/${this.pageId}/photos`, this.token, { url: images[0], message: caption, published: true });
      const id = r.post_id ?? r.id;
      return { id, permalink: `https://www.facebook.com/${id}` };
    }
    const ids: string[] = [];
    for (const url of images.slice(0, 6)) {
      ids.push((await this.graph.post<{ id: string }>(`/${this.pageId}/photos`, this.token, { url, published: false })).id);
    }
    const r = await this.graph.post<{ id: string }>(`/${this.pageId}/feed`, this.token, { message: caption, attached_media: ids.map((media_fbid) => ({ media_fbid })) });
    return { id: r.id, permalink: `https://www.facebook.com/${r.id}` };
  }
}

/**
 * Instagram professional account: a single image or a carousel (up to 10).
 * Instagram only accepts JPEGs with an aspect ratio between 4:5 and 1.91:1; imageUrl() can route
 * images through an image-resizing URL to pad them (see config/caps.json social.instagramImageTransform).
 */
export class InstagramPublisher implements Publisher {
  readonly platform = 'instagram' as const;
  constructor(
    private graph: MetaGraph,
    private igUserId: string,
    private token: string,
    private imageUrl: (url: string) => string = (u) => u,
    private sleep: (ms: number) => Promise<void> = (ms) => new Promise((ok) => setTimeout(ok, ms)),
  ) {}

  async publish({ caption, images, video }: PublishInput): Promise<PublishResult> {
    let creationId: string;
    if (video) {
      creationId = (await this.graph.post<{ id: string }>(`/${this.igUserId}/media`, this.token, { media_type: 'REELS', video_url: video, caption, share_to_feed: true })).id;
      await this.waitUntilReady(creationId, 40, 5_000); // videos take a while to process
      return this.finish(creationId);
    }
    if (!images.length) throw new Error('Instagram post needs at least one image');
    if (images.length === 1) {
      creationId = (await this.graph.post<{ id: string }>(`/${this.igUserId}/media`, this.token, { image_url: this.imageUrl(images[0]!), caption })).id;
    } else {
      const children: string[] = [];
      for (const url of images.slice(0, 10)) {
        children.push((await this.graph.post<{ id: string }>(`/${this.igUserId}/media`, this.token, { image_url: this.imageUrl(url), is_carousel_item: true })).id);
      }
      creationId = (await this.graph.post<{ id: string }>(`/${this.igUserId}/media`, this.token, { media_type: 'CAROUSEL', children: children.join(','), caption })).id;
    }
    await this.waitUntilReady(creationId);
    return this.finish(creationId);
  }

  private async finish(creationId: string): Promise<PublishResult> {
    const published = await this.graph.post<{ id: string }>(`/${this.igUserId}/media_publish`, this.token, { creation_id: creationId });
    const info = await this.graph.get<{ permalink?: string }>(`/${published.id}`, this.token, { fields: 'permalink' }).catch(() => ({}) as { permalink?: string });
    return { id: published.id, permalink: info.permalink };
  }

  private async waitUntilReady(containerId: string, tries = 10, everyMs = 3_000): Promise<void> {
    for (let i = 0; i < tries; i++) {
      const s = await this.graph.get<{ status_code?: string }>(`/${containerId}`, this.token, { fields: 'status_code' });
      if (s.status_code === 'FINISHED' || s.status_code === 'PUBLISHED' || s.status_code === undefined) return;
      if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`Instagram container ${containerId} ${s.status_code}`);
      await this.sleep(everyMs);
    }
    throw new Error(`Instagram container ${containerId} not ready in time`);
  }
}
