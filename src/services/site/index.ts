/**
 * site: the public website, rendered from the listings service.
 * Pages: / · /p/<slug> · /area/<slug> · /sitemap.xml · /robots.txt
 */
import { areaBySlug, areas } from '../../core/config';
import { html, notFound, text } from '../../core/http';
import { priceParts, type Listing, type ListingsService } from '../listings';
import type { MediaService } from '../media';
import { areaBody, homeBody, layout, propertyBody, TYPE_LABELS, type SiteContext } from './templates';

export interface SiteDeps {
  listings: ListingsService;
  media: MediaService;
  siteUrl: string;
  businessNumber: string;
  now?: () => Date;
}

const HOME_TITLE = 'Banda Property — Rajaram Shivhare';
const HOME_DESCRIPTION =
  'Rajaram Shivhare — Property Consultant, Banda UP. 20+ saal se Banda district mein plot, agricultural land, makaan aur commercial property ki khareed-farokht.';

export class SiteService {
  constructor(private deps: SiteDeps) {}

  private ctx(): SiteContext {
    return {
      siteUrl: this.deps.siteUrl,
      businessNumber: this.deps.businessNumber,
      year: (this.deps.now?.() ?? new Date()).getFullYear(),
      absolute: (u) => this.deps.media.absolute(u),
    };
  }

  async home(): Promise<Response> {
    const ctx = this.ctx();
    const listings = await this.deps.listings.listPublic();
    const body = homeBody(ctx, listings, areas);
    return this.page(
      layout(ctx, {
        title: HOME_TITLE,
        description: HOME_DESCRIPTION,
        path: '/',
        body,
        structured: {
          '@context': 'https://schema.org',
          '@type': 'RealEstateAgent',
          name: HOME_TITLE,
          url: ctx.siteUrl,
          image: ctx.absolute('/images/rajaram.jpeg'),
          telephone: `+${ctx.businessNumber.replace(/\D/g, '')}`,
          address: { '@type': 'PostalAddress', addressLocality: 'Banda', addressRegion: 'Uttar Pradesh', addressCountry: 'IN' },
          areaServed: areas.map((a) => a.name),
        },
      }),
    );
  }

  /** Live and sold listings are public. Drafts only open with their preview token. */
  async property(slug: string, draftToken: string | null): Promise<Response> {
    const ctx = this.ctx();
    const l = await this.deps.listings.getBySlug(slug);
    if (!l) return notFound();
    const isPreview = l.status === 'draft' || l.status === 'paused';
    if (isPreview && (!draftToken || draftToken !== l.draftToken)) return notFound();
    if (l.status === 'cancelled') return notFound();

    const others = (await this.deps.listings.listLive()).filter((o) => o.ref !== l.ref).slice(0, 2);
    const area = l.areaSlug ? areaBySlug(l.areaSlug) : undefined;
    const price = priceParts(l);
    const title = `${l.title ?? 'Property'}, ${l.locality ?? 'Banda'} — ${price.main} | Banda Property`;
    const description = [TYPE_LABELS[l.type ?? ''] ?? 'Property', l.locality, [price.main, price.suffix].join(' '), l.description]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 300);
    const images = l.media.filter((m) => m.kind === 'image').map((m) => ctx.absolute(m.url));
    return this.page(
      layout(ctx, {
        title,
        description,
        path: `/p/${l.slug}`,
        image: images[0],
        body: propertyBody(ctx, l, area?.name, others),
        noindex: isPreview,
        banner: isPreview ? `DRAFT PREVIEW · ${l.ref} — abhi website par live nahi hai` : undefined,
        structured: listingJsonLd(ctx, l, images),
      }),
      isPreview,
    );
  }

  async area(slug: string): Promise<Response> {
    const area = areaBySlug(slug);
    if (!area) return notFound();
    const ctx = this.ctx();
    const listings = (await this.deps.listings.listLive()).filter((l) => l.areaSlug === area.slug);
    return this.page(
      layout(ctx, {
        title: `${area.name} mein property — plot, makaan, zameen | Banda Property`,
        description: `${area.name} (Banda district) mein plot, makaan, kheti ki zameen aur commercial property. Rajaram Shivhare se seedhi baat karein.`,
        path: `/area/${area.slug}`,
        body: areaBody(ctx, area, listings, areas),
      }),
    );
  }

  async sitemap(): Promise<Response> {
    const base = this.deps.siteUrl.replace(/\/$/, '');
    const listings = await this.deps.listings.listPublic();
    const urls = [
      { loc: `${base}/`, lastmod: undefined as string | undefined },
      ...areas.map((a) => ({ loc: `${base}/area/${a.slug}`, lastmod: undefined })),
      ...listings.map((l) => ({ loc: `${base}/p/${l.slug}`, lastmod: l.updatedAt.slice(0, 10) })),
    ];
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${u.loc}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ''}</url>`).join('\n')}
</urlset>`;
    return new Response(body, { headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
  }

  robots(): Response {
    return text(`User-agent: *\nAllow: /\nDisallow: /webhooks/\nDisallow: /internal/\nSitemap: ${this.deps.siteUrl.replace(/\/$/, '')}/sitemap.xml\n`);
  }

  private page(body: string, isPrivate = false): Response {
    return html(body, {
      headers: { 'cache-control': isPrivate ? 'private, no-store' : 'public, max-age=60' },
    });
  }
}

function listingJsonLd(ctx: SiteContext, l: Listing, images: string[]): unknown {
  return {
    '@context': 'https://schema.org',
    '@type': 'RealEstateListing',
    name: `${l.title ?? 'Property'}, ${l.locality ?? 'Banda'}`,
    url: `${ctx.siteUrl.replace(/\/$/, '')}/p/${l.slug}`,
    datePosted: l.publishedAt ?? l.createdAt,
    description: l.description,
    image: images,
    ...(l.priceInr && l.priceUnit === 'total'
      ? {
          offers: {
            '@type': 'Offer',
            price: l.priceInr,
            priceCurrency: 'INR',
            availability: l.status === 'sold' ? 'https://schema.org/SoldOut' : 'https://schema.org/InStock',
          },
        }
      : {}),
  };
}
