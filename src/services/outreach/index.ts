/**
 * outreach: messages the business starts (not replies). New-listing matches for waiting buyers,
 * one follow-up for a buyer who went quiet, and a Google review request after a closed deal.
 *
 * One rule for all of them: inside the buyer's 24-hour window a normal message (free); outside it an
 * approved template, and only to contacts who opted in (the buyer agent asks) and never sent STOP.
 * Templates also count against the monthly cap in messaging.
 */
import { areaForText, caps } from '../../core/config';
import type { Lead, LeadsService } from '../leads';
import { estimatedTotal, priceText, type Listing, type ListingsService } from '../listings';
import type { MediaService } from '../media';
import type { MessagingService } from '../messaging';

const DAY = 86_400_000;
const STOP_NOTE = '\n\n(Aise message band karne ke liye STOP likhein.)';

export interface OutreachDeps {
  leads: LeadsService;
  listings: ListingsService;
  messaging: MessagingService;
  media: MediaService;
  now: () => Date;
}

type Sent = 'message' | 'template' | 'skipped';

export class OutreachService {
  constructor(private d: OutreachDeps) {}

  /** listing.published: tells opted-in buyers whose requirement fits. Returns how many were told. */
  async matchNewListing(ref: string): Promise<number> {
    const listing = await this.d.listings.get(ref);
    if (!listing || listing.status !== 'live') return 0;
    const o = caps.outreach;
    const total = estimatedTotal(listing);
    let told = 0;
    for (const lead of await this.d.leads.optedInBuyers(o.matchLeadsWithinDays)) {
      if (told >= o.maxMatchesPerListing) break;
      if (lead.listingRef === ref || !matches(listing, total, lead)) continue;
      const last = await this.d.leads.lastMatchAt(lead.phone);
      if (last && this.d.now().getTime() - Date.parse(last) < o.minDaysBetweenMatches * DAY) continue;
      if (!(await this.d.leads.recordMatch(lead, ref))) continue; // already told about this one

      const name = firstName(lead);
      const page = this.d.media.absolute(`/p/${listing.slug}`);
      const text =
        `Namaste ${name} 🙏 Aapki requirement se milti ek nayi property aayi hai:\n` +
        `🏠 ${listing.title}\n📍 ${listing.locality ?? ''}\n💰 ${priceText(listing)}\n${page}\n\nDekhna ho ya site visit karni ho toh isi chat mein likhein.` +
        STOP_NOTE;
      const sent = await this.reach(lead.phone, text, caps.whatsapp.matchTemplate, [name, listing.title ?? ref, listing.locality ?? 'Banda', priceText(listing)]);
      if (sent !== 'skipped') told++;
    }
    return told;
  }

  /** Daily: one gentle follow-up for engaged buyers who went quiet a couple of days ago. */
  async followUps(): Promise<number> {
    const o = caps.outreach;
    let sent = 0;
    for (const lead of await this.d.leads.quietLeads(o.followupAfterDays, o.followupWithinDays)) {
      const listing = lead.listingRef ? await this.d.listings.get(lead.listingRef) : null;
      if (listing && listing.status !== 'live') {
        await this.d.leads.markFollowedUp(lead.id); // nothing to follow up on: it sold or was paused
        continue;
      }
      const name = firstName(lead);
      const subject = listing ? `${listing.title} (${listing.ref})` : 'aapki property ki talaash';
      const text = `Namaste ${name} 🙏 ${subject} ke baare mein koi sawaal ho toh batayein. Site visit karni ho toh bhi yahin likh dijiye, Rajaram ji khud dikhayenge.${STOP_NOTE}`;
      const r = await this.reach(lead.phone, text, caps.whatsapp.followupTemplate, [name, subject]);
      await this.d.leads.markFollowedUp(lead.id); // once per lead, even if it could not be sent
      if (r !== 'skipped') sent++;
    }
    return sent;
  }

  /** Daily: asks buyers from deals closed a day or more ago for a Google review (once per number). */
  async reviewRequests(): Promise<number> {
    const o = caps.outreach;
    if (!o.googleReviewUrl) return 0;
    let sent = 0;
    for (const lead of await this.d.leads.reviewDue(o.reviewAfterDays, o.reviewWithinDays)) {
      const name = firstName(lead);
      const text = `Namaste ${name} 🙏 Banda Property par bharosa karne ke liye dhanyavaad! Agar Rajaram ji ka kaam achha laga ho toh 1 minute mein Google par review de dijiye, isse doosron ko bhi madad milti hai:\n${o.googleReviewUrl}`;
      const r = await this.reach(lead.phone, text, caps.whatsapp.reviewTemplate, [name, o.googleReviewUrl]);
      await this.d.leads.markReviewAsked(lead.phone);
      if (r !== 'skipped') sent++;
    }
    return sent;
  }

  /** Normal message inside the 24-hour window; otherwise a template, only for opted-in contacts. */
  private async reach(phone: string, text: string, template: string, params: string[]): Promise<Sent> {
    const contact = await this.d.leads.contact(phone);
    if (!contact || contact.stopped) return 'skipped';
    if (await this.d.leads.inServiceWindow(phone)) {
      await this.d.messaging.send(phone, { kind: 'text', body: text });
      return 'message';
    }
    if (!contact.marketingOptIn) return 'skipped';
    return (await this.d.messaging.sendTemplate(phone, template, params)) ? 'template' : 'skipped';
  }
}

/**
 * A listing fits a buyer when every preference they gave fits, and they gave at least two
 * (type, area, budget). One signal alone is too vague to message someone about.
 */
export function matches(listing: Listing, total: number | undefined, lead: Pick<Lead, 'preferredType' | 'preferredArea' | 'budgetInr'>): boolean {
  let signals = 0;
  if (lead.preferredType) {
    if (listing.type !== lead.preferredType) return false;
    signals++;
  }
  if (lead.preferredArea) {
    const area = areaForText(lead.preferredArea);
    const fits = area ? listing.areaSlug === area.slug : (listing.locality ?? '').toLowerCase().includes(lead.preferredArea.toLowerCase().trim());
    if (!fits) return false;
    signals++;
  }
  if (lead.budgetInr) {
    if (!total || total > lead.budgetInr * caps.outreach.matchBudgetStretch || total < lead.budgetInr * caps.outreach.matchBudgetFloor) return false;
    signals++;
  }
  return signals >= 2;
}

function firstName(lead: Pick<Lead, 'name'>): string {
  const n = lead.name?.trim().split(/\s+/)[0];
  return n ? `${n} ji` : 'ji';
}
