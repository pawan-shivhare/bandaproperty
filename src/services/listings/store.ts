/** D1 access for listings. Only the listings service uses this file. */
import { newId } from '../../core/ids';
import type { Listing, ListingMedia, ListingPatch, ListingStatus } from './types';

interface ListingRow {
  id: string;
  ref: string;
  slug: string;
  status: ListingStatus;
  type: string | null;
  title: string | null;
  locality: string | null;
  area_slug: string | null;
  landmarks: string;
  size_sqft: number | null;
  dimensions: string | null;
  price_inr: number | null;
  price_unit: 'total' | 'per_sqft';
  price_note: string | null;
  negotiable: number;
  rental_income_inr: number | null;
  floors: string | null;
  highlights: string;
  description: string | null;
  badge: string | null;
  rera_number: string | null;
  draft_token: string | null;
  source: string;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  sold_at: string | null;
}

interface MediaRow {
  listing_id: string;
  url: string;
  kind: 'image' | 'video';
  sort: number;
}

/** Field name → column name for patchable fields. */
const COLUMNS: Record<keyof ListingPatch, string> = {
  type: 'type',
  title: 'title',
  locality: 'locality',
  areaSlug: 'area_slug',
  landmarks: 'landmarks',
  sizeSqft: 'size_sqft',
  dimensions: 'dimensions',
  priceInr: 'price_inr',
  priceUnit: 'price_unit',
  priceNote: 'price_note',
  negotiable: 'negotiable',
  rentalIncomeInr: 'rental_income_inr',
  floors: 'floors',
  highlights: 'highlights',
  description: 'description',
  badge: 'badge',
  reraNumber: 'rera_number',
};

function toDb(field: keyof ListingPatch, value: unknown): unknown {
  if (value === undefined) return null;
  if (field === 'landmarks' || field === 'highlights') return JSON.stringify(value ?? []);
  if (field === 'negotiable') return value ? 1 : 0;
  return value;
}

function fromRow(row: ListingRow, media: ListingMedia[]): Listing {
  const opt = <T>(v: T | null): T | undefined => (v === null ? undefined : v);
  return {
    id: row.id,
    ref: row.ref,
    slug: row.slug,
    status: row.status,
    type: opt(row.type) as Listing['type'],
    title: opt(row.title),
    locality: opt(row.locality),
    areaSlug: opt(row.area_slug),
    landmarks: safeArray(row.landmarks),
    sizeSqft: opt(row.size_sqft),
    dimensions: opt(row.dimensions),
    priceInr: opt(row.price_inr),
    priceUnit: row.price_unit,
    priceNote: opt(row.price_note),
    negotiable: row.negotiable === 1,
    rentalIncomeInr: opt(row.rental_income_inr),
    floors: opt(row.floors),
    highlights: safeArray(row.highlights),
    description: opt(row.description),
    badge: opt(row.badge),
    reraNumber: opt(row.rera_number),
    media,
    draftToken: row.draft_token,
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedAt: row.published_at,
    soldAt: row.sold_at,
  };
}

function safeArray(json: string): string[] {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

export class ListingsStore {
  constructor(private db: D1Database) {}

  private async withMedia(rows: ListingRow[]): Promise<Listing[]> {
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const marks = ids.map(() => '?').join(',');
    const media = (
      await this.db
        .prepare(`SELECT listing_id, url, kind, sort FROM listing_media WHERE listing_id IN (${marks}) ORDER BY sort`)
        .bind(...ids)
        .all<MediaRow>()
    ).results;
    return rows.map((r) =>
      fromRow(
        r,
        media.filter((m) => m.listing_id === r.id).map((m) => ({ url: m.url, kind: m.kind, sort: m.sort })),
      ),
    );
  }

  async byRef(ref: string): Promise<Listing | null> {
    const row = await this.db.prepare(`SELECT * FROM listings WHERE ref = ?`).bind(ref.toUpperCase()).first<ListingRow>();
    return row ? ((await this.withMedia([row]))[0] ?? null) : null;
  }

  async bySlug(slug: string): Promise<Listing | null> {
    const row = await this.db.prepare(`SELECT * FROM listings WHERE slug = ?`).bind(slug).first<ListingRow>();
    return row ? ((await this.withMedia([row]))[0] ?? null) : null;
  }

  async byStatus(statuses: ListingStatus[]): Promise<Listing[]> {
    const marks = statuses.map(() => '?').join(',');
    const rows = (
      await this.db
        .prepare(`SELECT * FROM listings WHERE status IN (${marks}) ORDER BY COALESCE(published_at, created_at) DESC`)
        .bind(...statuses)
        .all<ListingRow>()
    ).results;
    return this.withMedia(rows);
  }

  async nextRef(): Promise<string> {
    const row = await this.db
      .prepare(`SELECT MAX(CAST(SUBSTR(ref, 4) AS INTEGER)) AS n FROM listings WHERE ref LIKE 'BP-%'`)
      .first<{ n: number | null }>();
    return `BP-${String((row?.n ?? 0) + 1).padStart(3, '0')}`;
  }

  async insert(input: {
    ref: string;
    slug: string;
    fields: ListingPatch;
    draftToken: string;
    source: string;
    now: string;
  }): Promise<string> {
    const id = newId('lst');
    const keys = Object.keys(input.fields).filter(
      (k) => (input.fields as Record<string, unknown>)[k] !== undefined,
    ) as (keyof ListingPatch)[];
    const cols = ['id', 'ref', 'slug', 'status', 'draft_token', 'source', 'created_at', 'updated_at', ...keys.map((k) => COLUMNS[k])];
    const values = [
      id,
      input.ref,
      input.slug,
      'draft',
      input.draftToken,
      input.source,
      input.now,
      input.now,
      ...keys.map((k) => toDb(k, input.fields[k])),
    ];
    await this.db
      .prepare(`INSERT INTO listings (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .bind(...values)
      .run();
    return id;
  }

  async patch(id: string, fields: ListingPatch, now: string): Promise<void> {
    const keys = Object.keys(fields).filter((k) => k in COLUMNS) as (keyof ListingPatch)[];
    if (!keys.length) return;
    const sets = keys.map((k) => `${COLUMNS[k]} = ?`);
    await this.db
      .prepare(`UPDATE listings SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`)
      .bind(...keys.map((k) => toDb(k, fields[k])), now, id)
      .run();
  }

  async setStatus(id: string, status: ListingStatus, now: string): Promise<void> {
    const extra = status === 'live' ? ', published_at = COALESCE(published_at, ?), draft_token = NULL' : status === 'sold' ? ', sold_at = ?' : '';
    const stmt = this.db.prepare(`UPDATE listings SET status = ?, updated_at = ?${extra} WHERE id = ?`);
    await (extra ? stmt.bind(status, now, now, id) : stmt.bind(status, now, id)).run();
  }

  async addMedia(listingId: string, media: Omit<ListingMedia, 'sort'>[], now: string): Promise<void> {
    if (!media.length) return;
    const start = await this.db
      .prepare(`SELECT COALESCE(MAX(sort), -1) + 1 AS n FROM listing_media WHERE listing_id = ?`)
      .bind(listingId)
      .first<{ n: number }>();
    const insert = this.db.prepare(
      `INSERT INTO listing_media (id, listing_id, url, kind, sort, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    await this.db.batch(
      media.map((m, i) => insert.bind(newId('med'), listingId, m.url, m.kind, (start?.n ?? 0) + i, now)),
    );
  }
}
