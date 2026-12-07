/**
 * leads: contacts and enquiries, plus the handoff decision.
 * Emits lead.hot when a buyer is handed to Rajaram ji.
 */
import { rules } from '../../core/config';
import type { EventBus } from '../../core/events';
import { formatInr } from '../../core/format';
import { estimatedTotal, type ListingsService } from '../listings';
import { evaluateHandoff, type HandoffDecision } from './rules';
import { LeadsStore } from './store';
import { LeadPatchSchema, type Contact, type HandoffReason, type Lead, type LeadOrigin, type LeadPatch, type LeadStatus } from './types';

export * from './types';
export { evaluateHandoff, type HandoffDecision } from './rules';

const DAY = 86_400_000;

export class LeadsService {
  private store: LeadsStore;

  constructor(
    db: D1Database,
    private bus: EventBus,
    private listings: ListingsService,
    private now: () => Date = () => new Date(),
  ) {
    this.store = new LeadsStore(db);
  }

  contact(phone: string): Promise<Contact | null> {
    return this.store.contact(phone);
  }

  /** Records an inbound message (keeps the 24-hour window and profile name up to date). */
  touchInbound(phone: string, profileName?: string, channel?: LeadOrigin['channel']): Promise<void> {
    return this.store.touchContact(phone, this.iso(), profileName, channel);
  }

  /** True if the contact messaged in the last 24 hours, so free-form messages are allowed. */
  async inServiceWindow(phone: string): Promise<boolean> {
    const c = await this.store.contact(phone);
    return !!c?.lastInboundAt && this.now().getTime() - Date.parse(c.lastInboundAt) < DAY - 5 * 60_000;
  }

  stop(phone: string): Promise<void> {
    return this.store.setContactFlags(phone, { stopped: true, marketingOptIn: false }, this.iso());
  }

  start(phone: string): Promise<void> {
    return this.store.setContactFlags(phone, { stopped: false }, this.iso());
  }

  get(id: string): Promise<Lead | null> {
    return this.store.byId(id);
  }

  /** The buyer's current enquiry, or a new one. A thread older than freshThreadAfterDays starts fresh. */
  async open(phone: string, origin: LeadOrigin = {}): Promise<Lead> {
    const since = new Date(this.now().getTime() - rules.conversation.freshThreadAfterDays * DAY).toISOString();
    const current = await this.store.latestOpen(phone, since);
    if (!current) return this.store.insert(phone, origin, this.iso());
    if (origin.listingRef && origin.listingRef !== current.listingRef) {
      await this.store.patch(current.id, { listingRef: origin.listingRef }, this.iso());
      return (await this.store.byId(current.id))!;
    }
    return current;
  }

  async update(id: string, patch: LeadPatch): Promise<Lead> {
    const clean = LeadPatchSchema.parse(patch);
    const lead = await this.mustGet(id);
    const status: LeadStatus | undefined = lead.status === 'new' ? 'qualifying' : undefined;
    await this.store.patch(id, { ...clean, status }, this.iso());
    return this.mustGet(id);
  }

  /** Runs the handoff rules against the listing the buyer is interested in. */
  async evaluate(lead: Lead): Promise<HandoffDecision> {
    const listing = lead.listingRef ? await this.listings.get(lead.listingRef) : null;
    const asking = listing ? estimatedTotal(listing) : undefined;
    return evaluateHandoff(lead, asking, rules.handoff);
  }

  /** Marks the lead handed off and emits lead.hot (which alerts the owner). Idempotent. */
  async handoff(id: string, reason: HandoffReason, note?: string): Promise<Lead> {
    const lead = await this.mustGet(id);
    if (lead.status === 'handed_off') return lead;
    const text = note ? `${reason}: ${note}` : reason;
    await this.store.patch(
      id,
      { status: 'handed_off', handoffReason: text.slice(0, 300), handedOffAt: this.iso(), kind: reason === 'seller' ? 'seller' : undefined },
      this.iso(),
    );
    await this.bus.emit('lead.hot', { leadId: id, phone: lead.phone, reason: text.slice(0, 300) });
    return this.mustGet(id);
  }

  async setStatus(id: string, status: LeadStatus): Promise<void> {
    await this.store.patch(id, { status }, this.iso());
  }

  list(filter: { sinceDays?: number; statuses?: LeadStatus[]; limit?: number } = {}): Promise<Lead[]> {
    const since = filter.sinceDays !== undefined ? new Date(this.now().getTime() - filter.sinceDays * DAY).toISOString() : undefined;
    return this.store.list({ since, statuses: filter.statuses, limit: filter.limit });
  }

  /** The buyer agreed (or declined) to get new matching properties and follow-ups on WhatsApp. */
  setOptIn(phone: string, on: boolean): Promise<void> {
    return this.store.setContactFlags(phone, { marketingOptIn: on }, this.iso());
  }

  /** Opted-in buyers with a recent enquiry: the audience for new-listing matches. */
  optedInBuyers(withinDays = 90): Promise<Lead[]> {
    return this.store.optedInBuyers(new Date(this.now().getTime() - withinDays * DAY).toISOString());
  }

  recordMatch(lead: Lead, listingRef: string): Promise<boolean> {
    return this.store.recordMatch(lead.id, listingRef, lead.phone, this.iso());
  }

  lastMatchAt(phone: string): Promise<string | null> {
    return this.store.lastMatchAt(phone);
  }

  /** Buyers whose last message was between `minDays` and `maxDays` ago and who were never followed up. */
  quietLeads(minDays: number, maxDays: number): Promise<Lead[]> {
    const t = this.now().getTime();
    return this.store.quietLeads(new Date(t - maxDays * DAY).toISOString(), new Date(t - minDays * DAY).toISOString());
  }

  markFollowedUp(id: string): Promise<void> {
    return this.store.markFollowedUp(id, this.iso());
  }

  /** The deal is done: closes the buyer's latest enquiry. Returns it, or null if the number has none. */
  async closeDeal(phone: string): Promise<Lead | null> {
    const lead = await this.store.latestForPhone(phone);
    if (!lead) return null;
    await this.store.close(lead.id, this.iso());
    return this.store.byId(lead.id);
  }

  /** Deals closed between `minDays` and `maxDays` ago whose buyer was not yet asked for a review. */
  reviewDue(minDays: number, maxDays: number): Promise<Lead[]> {
    const t = this.now().getTime();
    return this.store.reviewDue(new Date(t - maxDays * DAY).toISOString(), new Date(t - minDays * DAY).toISOString());
  }

  markReviewAsked(phone: string): Promise<void> {
    return this.store.markReviewAsked(phone, this.iso());
  }

  stats(sinceDays: number) {
    return this.store.stats(new Date(this.now().getTime() - sinceDays * DAY).toISOString());
  }

  /** Leads that came from one Click-to-WhatsApp ad, and how many were handed off. */
  countByAd(adId: string): Promise<{ total: number; hot: number }> {
    return this.store.countByAd(adId);
  }

  /** Multi-line summary for the owner alert and for the agent's context. */
  async describe(lead: Lead): Promise<string> {
    const listing = lead.listingRef ? await this.listings.get(lead.listingRef) : null;
    const lines = [
      `${lead.kind === 'seller' ? 'Seller' : 'Buyer'}: ${lead.name ?? 'naam nahi bataya'} · +${lead.phone}`,
      listing ? `Property: ${listing.ref} ${listing.title ?? ''} (${listing.locality ?? ''})` : lead.preferredType || lead.preferredArea ? `Dhundh rahe: ${[lead.preferredType, lead.preferredArea].filter(Boolean).join(', ')}` : '',
      lead.budgetInr ? `Budget: ${formatInr(lead.budgetInr)}` : '',
      lead.wantsSiteVisit ? 'Site visit: haan' : lead.wantsSiteVisit === false ? 'Site visit: abhi nahi' : '',
      lead.timelineDays != null ? `Kab tak: ${lead.timelineDays} din` : '',
      lead.purpose ? `Purpose: ${lead.purpose}` : '',
      lead.channel ? `Source: ${lead.channel}${lead.adId ? ` (ad ${lead.adId})` : ''}` : '',
      lead.notes ? `Notes: ${lead.notes}` : '',
    ];
    return lines.filter(Boolean).join('\n');
  }

  private async mustGet(id: string): Promise<Lead> {
    const lead = await this.store.byId(id);
    if (!lead) throw new Error(`No lead ${id}`);
    return lead;
  }

  private iso(): string {
    return this.now().toISOString();
  }
}
