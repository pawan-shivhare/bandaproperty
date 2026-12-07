/**
 * media: photos, videos and voice notes in R2, served at /media/<key>.
 * Public URLs are needed so Instagram/Facebook can fetch the files when publishing.
 */
import { newId } from '../../core/ids';

export interface StoredMedia {
  key: string;
  url: string;
  mime: string;
  size: number;
  kind: 'image' | 'video' | 'audio' | 'other';
}

/** Anything that can fetch a file's bytes, e.g. the WhatsApp integration. */
export interface MediaSource {
  download(mediaId: string): Promise<{ body: ArrayBuffer; mime: string }>;
}

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
};

export function kindOf(mime: string): StoredMedia['kind'] {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'other';
}

export class MediaService {
  constructor(
    private bucket: R2Bucket,
    private siteUrl: string,
    private now: () => Date = () => new Date(),
  ) {}

  publicUrl(key: string): string {
    return `${this.siteUrl.replace(/\/$/, '')}/media/${key}`;
  }

  /** Turns a site-relative path (/images/x.jpg) into an absolute URL; leaves absolute URLs alone. */
  absolute(url: string): string {
    return /^https?:\/\//.test(url) ? url : `${this.siteUrl.replace(/\/$/, '')}${url.startsWith('/') ? '' : '/'}${url}`;
  }

  async put(folder: string, body: ArrayBuffer | ReadableStream, mime: string, size?: number): Promise<StoredMedia> {
    const d = this.now();
    const ext = EXT[mime.split(';')[0]!.trim()] ?? 'bin';
    const key = `${folder}/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${newId('m')}.${ext}`;
    const obj = await this.bucket.put(key, body, { httpMetadata: { contentType: mime } });
    return { key, url: this.publicUrl(key), mime, size: size ?? obj?.size ?? 0, kind: kindOf(mime) };
  }

  async ingest(source: MediaSource, mediaId: string, folder = 'wa'): Promise<StoredMedia> {
    const { body, mime } = await source.download(mediaId);
    return this.put(folder, body, mime, body.byteLength);
  }

  async getBytes(key: string): Promise<{ body: ArrayBuffer; mime: string } | null> {
    const obj = await this.bucket.get(key);
    if (!obj) return null;
    return { body: await obj.arrayBuffer(), mime: obj.httpMetadata?.contentType ?? 'application/octet-stream' };
  }

  keyFromUrl(url: string): string | null {
    const m = /\/media\/(.+)$/.exec(url);
    return m ? m[1]! : null;
  }

  /** GET /media/<key> with Range support (needed for video seeking in browsers). */
  async serve(key: string, req: Request): Promise<Response> {
    if (key.includes('..')) return new Response('Bad key', { status: 400 });
    const range = parseRange(req.headers.get('range'));
    const obj = await this.bucket.get(key, range ? { range } : undefined);
    if (!obj) return new Response('Not found', { status: 404 });
    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set('etag', obj.httpEtag);
    headers.set('accept-ranges', 'bytes');
    headers.set('cache-control', 'public, max-age=31536000, immutable');
    if (range && 'body' in obj) {
      const offset = 'offset' in range && range.offset !== undefined ? range.offset : obj.size - (range as { suffix: number }).suffix;
      const length = 'length' in range && range.length !== undefined ? range.length : obj.size - offset;
      headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${obj.size}`);
      headers.set('content-length', String(length));
      return new Response(obj.body, { status: 206, headers });
    }
    headers.set('content-length', String(obj.size));
    return new Response('body' in obj ? obj.body : null, { headers });
  }
}

function parseRange(header: string | null): R2Range | undefined {
  if (!header) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return undefined;
  const [, start, end] = m;
  if (start === '' && end) return { suffix: Number(end) };
  if (start !== '' && start !== undefined) {
    const offset = Number(start);
    return end ? { offset, length: Number(end) - offset + 1 } : { offset };
  }
  return undefined;
}
