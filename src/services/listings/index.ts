/**
 * listings: the single source of truth for properties.
 * Emits listing.published / updated / paused / sold so other services (social, ads, site) can react.
 */
import { areaForText } from '../../core/config';
import type { EventBus } from '../../core/events';
import { formatInr, formatInrShort } from '../../core/format';
import { randomToken, slugify } from '../../core/ids';
import { ListingsStore } from './store';
import {
  ListingFieldsSchema,
  ListingPatchSchema,
  REQUIRED_TO_PUBLISH,
  type Listing,
  type ListingMedia,
  type ListingPatch,
  type ListingSearch,
} from './types';

export * from './types';

export class ListingError extends Error {}

export class ListingsService {
  private store: ListingsStore;

  constructor(
    db: D1Database,
    private bus: EventBus,
    private now: () => Date = () => new Date(),
  ) {
    this.store = new ListingsStore(db);
  }

  get(ref: string): Promise<Listing | null> {
    return this.store.byRef(ref);
  }

  getBySlug(slug: string): Promise<Listing | null> {
    return this.store.bySlug(slug);
  }

  listLive(): Promise<Listing[]> {
    return this.store.byStatus(['live']);
  }

  /** Live and sold (sold ones stay visible as social proof). */
  listPublic(): Promise<Listing[]> {
    return this.store.byStatus(['live', 'sold']);
  }

  listByStatus(...statuses: Listing['status'][]): Promise<Listing[]> {
    return this.store.byStatus(statuses);
  }

  async search(filters: ListingSearch): Promise<Listing[]> {
    const live = await this.listLive();
    const q = filters.query?.toLowerCase().trim();
    return live.filter((l) => {
      if (filters.type && l.type !== filters.type) return false;
      if (filters.areaSlug && l.areaSlug !== filters.areaSlug) return false;
      const total = estimatedTotal(l);
      if (filters.maxBudgetInr && total !== undefined && total > filters.maxBudgetInr * 1.15) return false;
      if (filters.minBudgetInr && total !== undefined && total < filters.minBudgetInr * 0.7) return false;
      if (q) {
        const hay = [l.title, l.locality, l.description, ...l.landmarks, ...l.highlights].join(' ').toLowerCase();
        if (!q.split(/\s+/).some((w) => w.length > 2 && hay.includes(w))) return false;
      }
      return true;
    });
  }

  /** Finds a listing from a ref ("BP-003", "bp 3") or words in its title/locality ("medical line wala plot"). */
  async resolve(text: string): Promise<Listing | null> {
    const refMatch = /bp\s*-?\s*(\d{1,4})/i.exec(text);
    if (refMatch) {
      const found = await this.get(`BP-${refMatch[1]!.padStart(3, '0')}`);
      if (found) return found;
    }
    const words = text.toLowerCase().split(/[^a-z0-9ऀ-ॿ]+/).filter((w) => w.length > 2);
    const candidates = await this.listByStatus('draft', 'live', 'paused');
    let best: { listing: Listing; score: number } | null = null;
    for (const l of candidates) {
      const hay = [l.title, l.locality, ...l.landmarks].join(' ').toLowerCase();
      const score = words.filter((w) => hay.includes(w)).length;
      if (score > 0 && (!best || score > best.score)) best = { listing: l, score };
    }
    return best?.listing ?? null;
  }

  async createDraft(
    fields: ListingPatch,
    media: Omit<ListingMedia, 'sort'>[] = [],
    source = 'whatsapp',
  ): Promise<{ listing: Listing; missing: string[] }> {
    const clean = ListingPatchSchema.parse(fields);
    if (!clean.areaSlug) {
      const area = areaForText(clean.locality);
      if (area) clean.areaSlug = area.slug;
    }
    const ref = await this.store.nextRef();
    const slug = `${slugify(clean.title ?? clean.locality ?? 'property') || 'property'}-${ref.toLowerCase()}`;
    const now = this.now().toISOString();
    const id = await this.store.insert({ ref, slug, fields: clean, draftToken: randomToken(), source, now });
    await this.store.addMedia(id, media, now);
    const listing = (await this.store.byRef(ref))!;
    return { listing, missing: missingFields(listing) };
  }

  async update(ref: string, patch: ListingPatch): Promise<{ listing: Listing; missing: string[] }> {
    const listing = await this.mustGet(ref);
    const clean = ListingPatchSchema.parse(patch);
    if (clean.locality && !clean.areaSlug) {
      const area = areaForText(clean.locality);
      if (area) clean.areaSlug = area.slug;
    }
    await this.store.patch(listing.id, clean, this.now().toISOString());
    const updated = (await this.store.byRef(listing.ref))!;
    if (updated.status === 'live') {
      await this.bus.emit('listing.updated', { ref: updated.ref, fields: Object.keys(clean) });
    }
    return { listing: updated, missing: missingFields(updated) };
  }

  async addMedia(ref: string, media: Omit<ListingMedia, 'sort'>[]): Promise<Listing> {
    const listing = await this.mustGet(ref);
    await this.store.addMedia(listing.id, media, this.now().toISOString());
    return (await this.store.byRef(listing.ref))!;
  }

  async publish(ref: string): Promise<Listing> {
    const listing = await this.mustGet(ref);
    if (listing.status === 'live') return listing;
    if (listing.status === 'sold') throw new ListingError(`${listing.ref} is already sold`);
    const missing = missingFields(listing);
    if (missing.length) throw new ListingError(`${listing.ref} is missing: ${missing.join(', ')}`);
    ListingFieldsSchema.parse(listing); // full validation before going live
    await this.store.setStatus(listing.id, 'live', this.now().toISOString());
    await this.bus.emit('listing.published', { ref: listing.ref });
    return (await this.store.byRef(listing.ref))!;
  }

  async pause(ref: string): Promise<Listing> {
    const listing = await this.mustGet(ref);
    await this.store.setStatus(listing.id, 'paused', this.now().toISOString());
    await this.bus.emit('listing.paused', { ref: listing.ref });
    return (await this.store.byRef(listing.ref))!;
  }

  async markSold(ref: string): Promise<Listing> {
    const listing = await this.mustGet(ref);
    if (listing.status === 'sold') return listing;
    await this.store.setStatus(listing.id, 'sold', this.now().toISOString());
    await this.bus.emit('listing.sold', { ref: listing.ref });
    return (await this.store.byRef(listing.ref))!;
  }

  async cancelDraft(ref: string): Promise<void> {
    const listing = await this.mustGet(ref);
    if (listing.status !== 'draft') throw new ListingError(`${listing.ref} is not a draft`);
    await this.store.setStatus(listing.id, 'cancelled', this.now().toISOString());
  }

  private async mustGet(ref: string): Promise<Listing> {
    const listing = await this.store.byRef(ref);
    if (!listing) throw new ListingError(`No listing ${ref}`);
    return listing;
  }
}

export function missingFields(listing: Partial<Listing>): string[] {
  return REQUIRED_TO_PUBLISH.filter((f) => listing[f] === undefined || listing[f] === null || listing[f] === '');
}

/** Rough total price, used to compare with a buyer's budget. Unknown for per-sq-ft prices without a size. */
export function estimatedTotal(l: Pick<Listing, 'priceInr' | 'priceUnit' | 'sizeSqft'>): number | undefined {
  if (!l.priceInr) return undefined;
  if (l.priceUnit === 'total') return l.priceInr;
  return l.sizeSqft ? l.priceInr * l.sizeSqft : undefined;
}

/** "₹2,000" + "/ sq ft onwards"  ·  "₹1.5 Cr" + "negotiable" */
export function priceParts(l: Pick<Listing, 'priceInr' | 'priceUnit' | 'priceNote' | 'negotiable'>): {
  main: string;
  suffix: string;
} {
  if (!l.priceInr) return { main: 'Price on request', suffix: '' };
  const unit = l.priceUnit === 'per_sqft' ? '/ sq ft' : '';
  const note = l.priceNote ?? (l.negotiable ? 'negotiable' : '');
  return { main: formatInr(l.priceInr), suffix: [unit, note].filter(Boolean).join(' ') };
}

export function priceText(l: Pick<Listing, 'priceInr' | 'priceUnit' | 'priceNote' | 'negotiable'>): string {
  const p = priceParts(l);
  return [p.main, p.suffix].filter(Boolean).join(' ');
}

/** The short facts shown as chips on cards and used in captions. */
export function chips(l: Listing): string[] {
  const out = [...l.landmarks, ...l.highlights];
  const size = [l.dimensions, l.sizeSqft ? `${l.sizeSqft.toLocaleString('en-IN')} sq ft` : undefined]
    .filter(Boolean)
    .join(' · ');
  if (size) out.push(size);
  if (l.floors) out.push(l.floors);
  if (l.rentalIncomeInr) out.push(`~${formatInrShort(l.rentalIncomeInr)}/mo rental`);
  return out;
}

/** One-paragraph plain-text summary (for WhatsApp replies and agent tools). */
export function summary(l: Listing): string {
  return [
    `${l.ref} · ${l.title ?? 'Property'} — ${l.locality ?? ''}`.trim(),
    priceText(l),
    chips(l).join(', '),
    l.description ?? '',
  ]
    .filter(Boolean)
    .join('\n');
}
