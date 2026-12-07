import { z } from 'zod';

export const LISTING_TYPES = ['plot', 'house', 'flat', 'agricultural', 'commercial'] as const;
export type ListingType = (typeof LISTING_TYPES)[number];

export const LISTING_STATUSES = ['draft', 'live', 'paused', 'sold', 'cancelled'] as const;
export type ListingStatus = (typeof LISTING_STATUSES)[number];

/** Editable fields of a listing. Shared with the owner agent so extraction and storage agree. */
export const ListingFieldsSchema = z.object({
  type: z.enum(LISTING_TYPES),
  title: z.string().trim().min(3).max(120),
  locality: z.string().trim().min(2).max(120),
  areaSlug: z.string().max(40).optional(),
  landmarks: z.array(z.string().trim().min(1).max(80)).max(8).default([]),
  sizeSqft: z.number().positive().max(10_000_000).optional(),
  dimensions: z.string().trim().max(60).optional(),
  priceInr: z.number().int().positive().max(1_000_00_00_000).optional(),
  priceUnit: z.enum(['total', 'per_sqft']).default('total'),
  priceNote: z.string().trim().max(60).optional(),
  negotiable: z.boolean().default(false),
  rentalIncomeInr: z.number().int().positive().optional(),
  floors: z.string().trim().max(60).optional(),
  highlights: z.array(z.string().trim().min(1).max(60)).max(8).default([]),
  description: z.string().trim().max(800).optional(),
  badge: z.string().trim().max(30).optional(),
  reraNumber: z.string().trim().max(40).optional(),
});
export type ListingFields = z.infer<typeof ListingFieldsSchema>;
export const ListingPatchSchema = ListingFieldsSchema.partial();
export type ListingPatch = z.infer<typeof ListingPatchSchema>;

export interface ListingMedia {
  url: string;
  kind: 'image' | 'video';
  sort: number;
}

export interface Listing extends Partial<ListingFields> {
  id: string;
  ref: string;
  slug: string;
  status: ListingStatus;
  landmarks: string[];
  highlights: string[];
  priceUnit: 'total' | 'per_sqft';
  negotiable: boolean;
  media: ListingMedia[];
  draftToken: string | null;
  source: string;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  soldAt: string | null;
}

/** Fields that must be present before a listing can go live. */
export const REQUIRED_TO_PUBLISH = ['type', 'title', 'locality', 'priceInr'] as const;

export interface ListingSearch {
  type?: ListingType;
  areaSlug?: string;
  maxBudgetInr?: number;
  minBudgetInr?: number;
  query?: string;
}
