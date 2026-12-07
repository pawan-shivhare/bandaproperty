/**
 * YouTube Data API v3: uploads a short with a resumable upload. Implements social's Publisher.
 * Auth is an OAuth refresh token for the channel (scope youtube.upload), exchanged for an access
 * token on each publish. Until the Google project passes YouTube's API audit, uploads stay private.
 */
import type { PublishInput, PublishResult, Publisher } from '../../services/social/types';

export interface YouTubeOptions {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** Loads the video bytes for a public media URL (read from R2 directly, not over HTTP). */
  load: (url: string) => Promise<{ body: ArrayBuffer; mime: string } | null>;
  privacy?: 'public' | 'unlisted' | 'private';
  fetch?: typeof fetch;
}

export class YouTubePublisher implements Publisher {
  readonly platform = 'youtube' as const;
  private fetcher: typeof fetch;

  constructor(private o: YouTubeOptions) {
    this.fetcher = o.fetch ?? ((input, init) => fetch(input, init));
  }

  async publish({ caption, video, title }: PublishInput): Promise<PublishResult> {
    if (!video) throw new Error('YouTube only takes videos (shorts)');
    const file = await this.o.load(video);
    if (!file) throw new Error(`video not found: ${video}`);
    const token = await this.accessToken();

    const start = await this.fetcher('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=UTF-8',
        'x-upload-content-type': file.mime,
        'x-upload-content-length': String(file.body.byteLength),
      },
      body: JSON.stringify({
        snippet: {
          title: [...(title ?? caption.split('\n')[0] ?? 'Banda Property')].slice(0, 100).join(''),
          description: [...caption].slice(0, 4900).join(''),
          tags: ['Banda', 'Banda Property', 'Bundelkhand', 'property', 'plot'],
          categoryId: '22', // People & Blogs
          defaultLanguage: 'hi',
          defaultAudioLanguage: 'hi',
        },
        status: { privacyStatus: this.o.privacy ?? 'public', selfDeclaredMadeForKids: false },
      }),
    });
    if (!start.ok) throw new Error(`YouTube upload start ${start.status}: ${(await start.text()).slice(0, 300)}`);
    const uploadUrl = start.headers.get('location');
    if (!uploadUrl) throw new Error('YouTube did not return an upload URL');

    const put = await this.fetcher(uploadUrl, { method: 'PUT', headers: { 'content-type': file.mime }, body: file.body });
    if (!put.ok) throw new Error(`YouTube upload ${put.status}: ${(await put.text()).slice(0, 300)}`);
    const { id } = (await put.json()) as { id: string };
    return { id, permalink: `https://youtube.com/shorts/${id}` };
  }

  private async accessToken(): Promise<string> {
    const res = await this.fetcher('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.o.clientId,
        client_secret: this.o.clientSecret,
        refresh_token: this.o.refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    if (!res.ok) throw new Error(`Google token ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return ((await res.json()) as { access_token: string }).access_token;
  }
}
