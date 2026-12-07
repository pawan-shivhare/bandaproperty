/** HTML templates. Markup and copy are carried over from the original index.html. */
import type { Area } from '../../core/config';
import { esc } from '../../core/http';
import { refTag, waChatLink } from '../../core/refcode';
import { chips, priceParts, type Listing } from '../listings';

export interface SiteContext {
  siteUrl: string;
  businessNumber: string;
  year: number;
  absolute: (url: string) => string;
}

const GENERAL_MESSAGE = 'Namaste Rajaram ji, property ke baare mein baat karni thi';

const TYPE_LABEL: Record<string, string> = {
  plot: 'Residential Plot',
  house: 'Independent House',
  flat: 'Flat / Apartment',
  agricultural: 'Kheti ki Zameen',
  commercial: 'Commercial',
};

const CTA_LABEL: Record<string, string> = {
  plot: '📲 Size aur rate poochho',
  agricultural: '📲 Size aur rate poochho',
  house: '📲 Site visit ke liye poochho',
  flat: '📲 Site visit ke liye poochho',
  commercial: '📲 Details poochho',
};

export function generalWaLink(ctx: SiteContext): string {
  return waChatLink(ctx.businessNumber, `${GENERAL_MESSAGE} ${refTag('web')}`);
}

export function listingWaLink(ctx: SiteContext, l: Listing): string {
  const what = [l.title, l.locality].filter(Boolean).join(', ');
  return waChatLink(ctx.businessNumber, `Namaste Rajaram ji, ${what} ke baare mein jaanna tha. ${refTag('web', l.ref)}`);
}

function displayNumber(n: string): string {
  const d = n.replace(/\D/g, '');
  return d.length === 12 && d.startsWith('91') ? `+91 ${d.slice(2, 7)} ${d.slice(7)}` : `+${d}`;
}

function jsonLd(data: unknown): string {
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
}

export function layout(
  ctx: SiteContext,
  opts: {
    title: string;
    description: string;
    path: string;
    image?: string;
    body: string;
    structured?: unknown;
    noindex?: boolean;
    banner?: string;
  },
): string {
  const canonical = `${ctx.siteUrl.replace(/\/$/, '')}${opts.path}`;
  const image = ctx.absolute(opts.image ?? '/images/rajaram.jpeg');
  const wa = generalWaLink(ctx);
  return `<!DOCTYPE html>
<html lang="hi">
<head>
<!-- Google tag (gtag.js) -->
<script async src="https://www.googletagmanager.com/gtag/js?id=G-KKPDSB7R23"></script>
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('js', new Date());
  gtag('config', 'G-KKPDSB7R23');
</script>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(opts.title)}</title>
<meta name="description" content="${esc(opts.description)}">
<meta name="keywords" content="property dealer Banda UP, zameen broker Banda, plot Banda Uttar Pradesh, real estate Banda, property consultant Banda, plot medical line Banda, indira nagar house Banda">
${opts.noindex ? '<meta name="robots" content="noindex, nofollow">' : `<link rel="canonical" href="${esc(canonical)}">`}
<meta property="og:type" content="website">
<meta property="og:site_name" content="Banda Property">
<meta property="og:title" content="${esc(opts.title)}">
<meta property="og:description" content="${esc(opts.description)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:image" content="${esc(image)}">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" type="image/png" href="/favicon.png">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display:ital@0;1&family=DM+Sans:ital,wght@0,300;0,400;0,500;1,400&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/css/site.css">
${opts.structured ? jsonLd(opts.structured) : ''}
</head>
<body>

<!-- NAV -->
<nav>
  <a href="/#home" class="nav-logo">banda<span>property</span>.in</a>
  <ul class="nav-links">
    <li><a href="/#home">Home</a></li>
    <li><a href="/#hamari-services">Hamari Services</a></li>
    <li><a href="/#properties">Properties</a></li>
    <li><a href="/#contact">Contact</a></li>
    <li><a href="${esc(wa)}" target="_blank" rel="noopener" class="nav-wa">📲 WhatsApp</a></li>
  </ul>
  <div class="hamburger" id="hamburger" onclick="toggleMenu()">
    <span></span><span></span><span></span>
  </div>
</nav>
${opts.banner ? `<div class="draft-banner">${esc(opts.banner)}</div>` : ''}

<!-- MOBILE MENU -->
<div class="mobile-menu" id="mobileMenu">
  <a href="/#home" onclick="toggleMenu()">Home</a>
  <a href="/#hamari-services" onclick="toggleMenu()">Hamari Services</a>
  <a href="/#properties" onclick="toggleMenu()">Properties</a>
  <a href="/#contact" onclick="toggleMenu()">Contact</a>
  <a href="${esc(wa)}" target="_blank" rel="noopener" class="mobile-wa">📲 WhatsApp karo</a>
</div>

${opts.body}

<!-- FOOTER -->
<footer>
  <p>© ${ctx.year} Rajaram Shivhare — Property Consultant, Banda UP</p>
  <a href="/">bandaproperty.in</a>
</footer>

<!-- LIGHTBOX -->
<div class="lightbox" id="lightbox" onclick="closeLightboxOutside(event)">
  <div class="lightbox-inner">
    <button class="lightbox-close" onclick="closeLightbox()" aria-label="Close">×</button>
    <button class="lb-nav lb-prev" onclick="lbNav(-1)" aria-label="Previous">‹</button>
    <img id="lb-img" src="" alt="" style="display:none">
    <video id="lb-video" controls playsinline style="display:none">
      <source id="lb-video-src" src="" type="video/mp4">
    </video>
    <button class="lb-nav lb-next" onclick="lbNav(1)" aria-label="Next">›</button>
  </div>
</div>

<script src="/js/site.js"></script>
</body>
</html>`;
}

function mediaAttr(l: Listing): string {
  return esc(JSON.stringify(l.media.map((m) => m.url)));
}

function cover(l: Listing): string | undefined {
  return (l.media.find((m) => m.kind === 'image') ?? l.media[0])?.url;
}

export function propertyCard(ctx: SiteContext, l: Listing): string {
  const img = cover(l);
  const hasVideo = l.media.some((m) => m.kind === 'video');
  const sold = l.status === 'sold';
  const badge = sold ? 'Sold' : l.badge;
  const badgeClass = sold ? ' sold' : /premium/i.test(l.badge ?? '') ? ' premium' : '';
  const price = priceParts(l);
  return `
      <div class="property-card fade-in">
        <div class="prop-media" data-media="${mediaAttr(l)}" onclick="openLightbox(this, 0)">
          ${img ? `<img src="${esc(img)}" alt="${esc(`${l.title ?? 'Property'} ${l.locality ?? ''}`)}" loading="lazy" style="display:block">` : '<div class="prop-media-placeholder">Photo jaldi aayegi</div>'}
          ${badge ? `<div class="prop-badge${badgeClass}">${esc(badge)}</div>` : ''}
          ${
            hasVideo
              ? `<div class="play-overlay" style="pointer-events:none">
            <div class="play-btn">
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none"><path d="M5 3l11 6-11 6V3z" fill="#1a1510"/></svg>
            </div>
          </div>`
              : ''
          }
        </div>
        <div class="prop-body">
          <div class="prop-type">${esc(TYPE_LABEL[l.type ?? ''] ?? 'Property')}</div>
          <div class="prop-name"><a href="/p/${esc(l.slug)}">${esc(l.locality ?? l.title ?? '')}</a></div>
          <div class="prop-chips">
            ${chips(l)
              .map((c) => `<span class="chip">${esc(c)}</span>`)
              .join('\n            ')}
          </div>
          <div class="prop-price">
            ${esc(price.main)} ${price.suffix ? `<span class="psf">${esc(price.suffix)}</span>` : ''}
          </div>
          ${l.description ? `<div class="prop-note">${esc(l.description)}</div>` : ''}
          ${
            sold
              ? ''
              : `<a href="${esc(listingWaLink(ctx, l))}" target="_blank" rel="noopener" class="btn-wa-prop">${esc(CTA_LABEL[l.type ?? ''] ?? '📲 Details poochho')}</a>`
          }
        </div>
      </div>`;
}

export function homeBody(ctx: SiteContext, listings: Listing[], areaList: Area[]): string {
  const wa = generalWaLink(ctx);
  return `
<!-- HOME (hero + about merged) -->
<section id="home">
  <div class="home-inner">
    <div class="home-left fade-in">
      <div class="hero-tag">Banda · Uttar Pradesh</div>
      <h1 class="hero-h1">
        Banda mein zameen leni ho ya bechni —<br>
        <em>Rajaram ji se poochho.</em>
      </h1>
      <p class="hero-sub">
        2005 se Banda aur aas paas ke area jaise Atarra, Naraini, Chitrakoot mein logon ka bharosa.
        Chahe residential plot ho, kheti ki zameen ho ya commercial jagah —
        yahan har deal seedhi, saaf aur bina jhanjhat ke hoti hai.
      </p>
      <p class="about-quote">
        "Jis zameen par khud bharosa na ho, wo zameen nahi dikhate."
      </p>
      <div class="hero-actions">
        <a href="${esc(wa)}" target="_blank" rel="noopener" class="btn-primary">📲 WhatsApp karein</a>
        <a href="#properties" class="btn-secondary">Properties dekhein →</a>
      </div>
    </div>

    <div class="home-right fade-in">
      <div class="photo-frame">
        <img src="/images/rajaram.jpeg" alt="Rajaram Shivhare — Property Consultant Banda">
      </div>
      <div class="stats-row">
        <div class="stat-pill"><span class="stat-num">20+</span><span class="stat-label">Saalo se kaam</span></div>
        <div class="stat-pill"><span class="stat-num">500+</span><span class="stat-label">Deals</span></div>
        <div class="stat-pill"><span class="stat-num">100%</span><span class="stat-label">Papers verified</span></div>
      </div>
    </div>
  </div>
</section>

<!-- HAMARI SERVICES -->
<section id="hamari-services">
  <div class="section-inner">
    <div class="section-tag fade-in">Hamari Services</div>
    <h2 class="section-title fade-in">Kya dhundh rahe hain aap?</h2>
    <p class="section-sub fade-in">Banda district mein har tarah ki property — seedha Rajaram ji se.</p>
    <div class="services-grid">
      <div class="service-card fade-in"><span class="service-icon">🏘️</span><div class="service-title">Residential Plot</div><div class="service-desc">Banda city aur aaspaas ke ilakon mein. Ghar banane ke liye sahi jagah.</div></div>
      <div class="service-card fade-in"><span class="service-icon">🌾</span><div class="service-title">Kheti ki Zameen</div><div class="service-desc">Poore Banda district mein — Atarra, Naraini, Baberu, Tindwari sabhi tehsil.</div></div>
      <div class="service-card fade-in"><span class="service-icon">🏠</span><div class="service-title">Makaan</div><div class="service-desc">Independent house ya floor — Banda city mein ready ya under-construction.</div></div>
      <div class="service-card fade-in"><span class="service-icon">🏪</span><div class="service-title">Commercial</div><div class="service-desc">Dukaan, warehouse, office space — business ke liye sahi jagah.</div></div>
    </div>
  </div>
</section>

<!-- PROPERTIES -->
<section id="properties">
  <div class="section-inner">
    <div class="section-tag fade-in">Abhi available hai</div>
    <h2 class="section-title fade-in">Properties on sale</h2>
    <p class="section-sub fade-in">Yeh properties abhi available hain. Jyada jaankari ke liye WhatsApp karein — Rajaram ji khud batayenge.</p>
    ${
      listings.length
        ? `<div class="properties-grid">${listings.map((l) => propertyCard(ctx, l)).join('\n')}
    </div>`
        : '<p class="empty-note">Nayi properties jaldi aa rahi hain — WhatsApp par apni requirement bhejiye.</p>'
    }
  </div>
</section>

${contactSection(ctx, areaList)}`;
}

export function contactSection(ctx: SiteContext, areaList: Area[]): string {
  const wa = generalWaLink(ctx);
  return `<!-- CONTACT -->
<section id="contact">
  <div class="section-inner">
    <div class="contact-grid">
      <div class="fade-in">
        <div class="section-tag">Baat karein</div>
        <h2 class="section-title">Koi sawaal ho toh seedha poochho.</h2>
        <p class="contact-body">Rate kya chal raha hai, kaun si jagah sahi rahegi, papers theek hain ya nahi — yeh sab Rajaram ji khud batate hain.</p>
        <div class="contact-details">
          <div class="contact-row">
            <div class="c-icon">📲</div>
            <div>
              <div style="font-size:12px; opacity:0.45; margin-bottom:2px;">WhatsApp / Call</div>
              <a href="tel:+${esc(ctx.businessNumber.replace(/\D/g, ''))}">${esc(displayNumber(ctx.businessNumber))}</a>
            </div>
          </div>
          <div class="contact-row">
            <div class="c-icon">📍</div>
            <div>
              <div style="font-size:12px; opacity:0.45; margin-bottom:2px;">Location</div>
              Banda, Uttar Pradesh
            </div>
          </div>
        </div>
        <a href="${esc(wa)}" target="_blank" rel="noopener" class="btn-wa-large">📲 WhatsApp par message karein</a>
      </div>
      <div class="contact-panel fade-in">
        <div class="contact-panel-title">Hum Banda district mein kaam karte hain.</div>
        <div class="contact-panel-body">
          Agar aap Banda ya aaspaas ke kisi bhi area mein property lena ya bechna chahte hain — ek baar zaroor baat karein. Rate, availability, ya sirf advice — sab free hai.
        </div>
        <div class="areas-wrap">
          ${areaList.map((a) => `<a class="area-tag" href="/area/${esc(a.slug)}">${esc(a.name)}</a>`).join('\n          ')}
        </div>
      </div>
    </div>
  </div>
</section>`;
}

export function propertyBody(ctx: SiteContext, l: Listing, areaName: string | undefined, others: Listing[]): string {
  const price = priceParts(l);
  const media = l.media;
  const sold = l.status === 'sold';
  return `
<section class="page-top">
  <div class="section-inner">
    <div class="crumbs"><a href="/">Home</a> › <a href="/#properties">Properties</a>${
      l.areaSlug && areaName ? ` › <a href="/area/${esc(l.areaSlug)}">${esc(areaName)}</a>` : ''
    } › ${esc(l.ref)}</div>
    <div class="section-tag">${esc(TYPE_LABEL[l.type ?? ''] ?? 'Property')}${sold ? ' · Sold' : ''}</div>
    <h1 class="section-title">${esc(l.title ?? 'Property')}, ${esc(l.locality ?? '')}</h1>
    <div class="detail-grid">
      <div class="gallery" data-media="${mediaAttr(l)}">
        ${
          media.length
            ? media
                .map(
                  (m, i) => `<button type="button" onclick="openLightbox(this.parentNode, ${i})" aria-label="Photo ${i + 1}">${
                    m.kind === 'video'
                      ? `${cover(l) ? `<img src="${esc(cover(l)!)}" alt="" loading="lazy">` : ''}<span class="vid-label">▶ Video</span>`
                      : `<img src="${esc(m.url)}" alt="${esc(`${l.title ?? ''} photo ${i + 1}`)}" loading="lazy">`
                  }</button>`,
                )
                .join('\n        ')
            : '<p class="empty-note">Photos jaldi aayengi.</p>'
        }
      </div>
      <div class="detail-panel">
        <div class="prop-chips">${chips(l)
          .map((c) => `<span class="chip">${esc(c)}</span>`)
          .join('')}</div>
        <div class="prop-price">${esc(price.main)} ${price.suffix ? `<span class="psf">${esc(price.suffix)}</span>` : ''}</div>
        ${l.description ? `<p class="detail-desc">${esc(l.description)}</p>` : ''}
        ${sold ? '<p class="detail-desc">Yeh property bik chuki hai. Aisi hi property ke liye WhatsApp karein.</p>' : ''}
        <a href="${esc(sold ? generalWaLink(ctx) : listingWaLink(ctx, l))}" target="_blank" rel="noopener" class="btn-wa-prop">${esc(
          sold ? '📲 Aisi property poochho' : (CTA_LABEL[l.type ?? ''] ?? '📲 Details poochho'),
        )}</a>
        ${l.reraNumber ? `<div class="rera">RERA: ${esc(l.reraNumber)}</div>` : ''}
        <div class="rera">Ref: ${esc(l.ref)}</div>
      </div>
    </div>
  </div>
</section>
${
  others.length
    ? `<section id="properties">
  <div class="section-inner">
    <div class="section-tag">Aur properties</div>
    <div class="properties-grid">${others.map((o) => propertyCard(ctx, o)).join('\n')}</div>
  </div>
</section>`
    : ''
}`;
}

export function areaBody(ctx: SiteContext, area: Area, listings: Listing[], areaList: Area[]): string {
  return `
<section class="page-top" id="properties">
  <div class="section-inner">
    <div class="crumbs"><a href="/">Home</a> › ${esc(area.name)}</div>
    <div class="section-tag">${esc(area.name)} · Banda district</div>
    <h1 class="section-title">${esc(area.name)} mein property</h1>
    <p class="section-sub">${esc(area.name)} mein plot, makaan, kheti ki zameen ya commercial jagah chahiye? Neeche abhi available properties hain. Aur options ke liye WhatsApp par apni requirement bhejiye — Rajaram ji khud batayenge.</p>
    ${
      listings.length
        ? `<div class="properties-grid">${listings.map((l) => propertyCard(ctx, l)).join('\n')}</div>`
        : `<p class="empty-note">Abhi ${esc(area.name)} mein koi listing website par nahi hai. WhatsApp karein — nayi properties pehle WhatsApp par aati hain.</p>`
    }
  </div>
</section>
${contactSection(ctx, areaList)}`;
}

export const TYPE_LABELS = TYPE_LABEL;
