export const PLATFORMS = ['facebook', 'instagram', 'youtube'] as const;
export type Platform = (typeof PLATFORMS)[number];
/** Photo posts go to these; vertical videos (shorts) go to all PLATFORMS. */
export const PHOTO_PLATFORMS = ['facebook', 'instagram'] as const satisfies readonly Platform[];

export interface PublishInput {
  caption: string;
  /** Absolute, publicly reachable image URLs (Instagram fetches them itself). */
  images: string[];
  /** Absolute URL of a vertical video (a short). When set, images are ignored. */
  video?: string;
  /** Video title (YouTube). */
  title?: string;
}

export interface PublishResult {
  id: string;
  permalink?: string;
}

/** What the social service needs from a platform. integrations/meta-graph implements Facebook and Instagram. */
export interface Publisher {
  platform: Platform;
  publish(input: PublishInput): Promise<PublishResult>;
}

export type PostKind = 'new_listing' | 'reshare' | 'sold' | 'short';
export type PostStatus = 'awaiting_approval' | 'scheduled' | 'publishing' | 'published' | 'dry_run' | 'failed' | 'skipped' | 'cancelled';

export interface SocialPost {
  id: string;
  batchId: string;
  listingRef: string;
  platform: Platform;
  kind: PostKind;
  caption: string;
  media: string[];
  status: PostStatus;
  externalId: string | null;
  permalink: string | null;
  error: string | null;
  attempts: number;
  scheduledAt: string | null;
  publishedAt: string | null;
}
