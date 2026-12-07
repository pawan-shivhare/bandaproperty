import { newId } from '../../core/ids';
import type { Channel } from '../../core/refcode';
import type { Contact, Lead, LeadOrigin, LeadPatch, LeadStatus } from './types';

interface LeadRow {
  id: string;
  phone: string;
  kind: string;
  status: string;
  channel: string | null;
  listing_ref: string | null;
  ad_id: string | null;
  name: string | null;
  budget_inr: number | null;
  wants_site_visit: number | null;
  timeline_days: number | null;
  purpose: string | null;
  preferred_type: string | null;
  preferred_area: string | null;
  notes: string | null;
  handoff_reason: string | null;
  handed_off_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ContactRow {
  phone: string;
  profile_name: string | null;
  marketing_opt_in: number;
  stopped: number;
  first_channel: string | null;
  last_inbound_at: string | null;
}

const PATCH_COLUMNS: Record<keyof LeadPatch, string> = {
  name: 'name',
  budgetInr: 'budget_inr',
  wantsSiteVisit: 'wants_site_visit',
  timelineDays: 'timeline_days',
  purpose: 'purpose',
  preferredType: 'preferred_type',
  preferredArea: 'preferred_area',
  listingRef: 'listing_ref',
  notes: 'notes',
  kind: 'kind',
};

export class LeadsStore {
  constructor(private db: D1Database) {}

  async contact(phone: string): Promise<Contact | null> {
    const row = await this.db.prepare(`SELECT * FROM contacts WHERE phone = ?`).bind(phone).first<ContactRow>();
    return row ? toContact(row) : null;
  }

  async touchContact(phone: string, at: string, profileName?: string, channel?: Channel): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO contacts (phone, profile_name, first_channel, last_inbound_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?4, ?4)
         ON CONFLICT (phone) DO UPDATE SET
           profile_name = COALESCE(?2, profile_name),
           last_inbound_at = ?4,
           updated_at = ?4`,
      )
      .bind(phone, profileName ?? null, channel ?? null, at)
      .run();
  }

  async setContactFlags(phone: string, flags: { stopped?: boolean; marketingOptIn?: boolean }, at: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO contacts (phone, stopped, marketing_opt_in, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)
         ON CONFLICT (phone) DO UPDATE SET
           stopped = COALESCE(?5, stopped),
           marketing_opt_in = COALESCE(?6, marketing_opt_in),
           updated_at = ?4`,
      )
      .bind(
        phone,
        flags.stopped ? 1 : 0,
        flags.marketingOptIn ? 1 : 0,
        at,
        flags.stopped === undefined ? null : flags.stopped ? 1 : 0,
        flags.marketingOptIn === undefined ? null : flags.marketingOptIn ? 1 : 0,
      )
      .run();
  }

  async byId(id: string): Promise<Lead | null> {
    const row = await this.db.prepare(`SELECT * FROM leads WHERE id = ?`).bind(id).first<LeadRow>();
    return row ? toLead(row) : null;
  }

  /** The phone's newest enquiry, preferring one that is still open. */
  async latestForPhone(phone: string): Promise<Lead | null> {
    const row = await this.db
      .prepare(`SELECT * FROM leads WHERE phone = ? ORDER BY (status IN ('new','qualifying','handed_off')) DESC, created_at DESC LIMIT 1`)
      .bind(phone)
      .first<LeadRow>();
    return row ? toLead(row) : null;
  }

  async latestOpen(phone: string, since: string): Promise<Lead | null> {
    const row = await this.db
      .prepare(
        `SELECT * FROM leads WHERE phone = ? AND status IN ('new','qualifying','handed_off') AND updated_at >= ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(phone, since)
      .first<LeadRow>();
    return row ? toLead(row) : null;
  }

  async insert(phone: string, origin: LeadOrigin, at: string): Promise<Lead> {
    const id = newId('lead');
    await this.db
      .prepare(
        `INSERT INTO leads (id, phone, channel, listing_ref, ad_id, ctwa_clid, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, phone, origin.channel ?? null, origin.listingRef ?? null, origin.adId ?? null, origin.ctwaClid ?? null, at, at)
      .run();
    return (await this.byId(id))!;
  }

  async patch(id: string, patch: LeadPatch & { status?: LeadStatus; handoffReason?: string; handedOffAt?: string }, at: string): Promise<void> {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      const column =
        key === 'status' ? 'status' : key === 'handoffReason' ? 'handoff_reason' : key === 'handedOffAt' ? 'handed_off_at' : PATCH_COLUMNS[key as keyof LeadPatch];
      if (!column) continue;
      sets.push(`${column} = ?`);
      values.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
    }
    if (!sets.length) return;
    sets.push('updated_at = ?');
    values.push(at, id);
    await this.db.prepare(`UPDATE leads SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run();
  }

  /** Latest open buyer lead per opted-in, not-stopped contact, updated since the given time. */
  async optedInBuyers(since: string): Promise<Lead[]> {
    const rows = await this.db
      .prepare(
        `SELECT l.* FROM leads l JOIN contacts c ON c.phone = l.phone
         WHERE l.kind = 'buyer' AND l.status IN ('new','qualifying','handed_off') AND l.updated_at >= ?
           AND c.marketing_opt_in = 1 AND c.stopped = 0
         ORDER BY l.updated_at DESC LIMIT 500`,
      )
      .bind(since)
      .all<LeadRow>();
    const seen = new Set<string>();
    return rows.results.filter((r) => !seen.has(r.phone) && seen.add(r.phone)).map(toLead);
  }

  /** Records a match message; false if this lead already got this listing. */
  async recordMatch(leadId: string, listingRef: string, phone: string, at: string): Promise<boolean> {
    const r = await this.db.prepare(`INSERT OR IGNORE INTO lead_matches (lead_id, listing_ref, phone, sent_at) VALUES (?, ?, ?, ?)`).bind(leadId, listingRef, phone, at).run();
    return r.meta.changes > 0;
  }

  async lastMatchAt(phone: string): Promise<string | null> {
    const row = await this.db.prepare(`SELECT MAX(sent_at) AS at FROM lead_matches WHERE phone = ?`).bind(phone).first<{ at: string | null }>();
    return row?.at ?? null;
  }

  /** Engaged buyer leads that went quiet in the window, never followed up, contact opted in. */
  async quietLeads(from: string, to: string): Promise<Lead[]> {
    const rows = await this.db
      .prepare(
        `SELECT l.* FROM leads l JOIN contacts c ON c.phone = l.phone
         WHERE l.kind = 'buyer' AND l.status IN ('new','qualifying') AND l.followed_up_at IS NULL
           AND c.marketing_opt_in = 1 AND c.stopped = 0
           AND c.last_inbound_at >= ? AND c.last_inbound_at < ?
           AND (l.listing_ref IS NOT NULL OR l.budget_inr IS NOT NULL OR l.preferred_type IS NOT NULL OR l.preferred_area IS NOT NULL)
         ORDER BY c.last_inbound_at LIMIT 50`,
      )
      .bind(from, to)
      .all<LeadRow>();
    return rows.results.map(toLead);
  }

  async markFollowedUp(id: string, at: string): Promise<void> {
    await this.db.prepare(`UPDATE leads SET followed_up_at = ?, updated_at = ? WHERE id = ?`).bind(at, at, id).run();
  }

  async close(id: string, at: string): Promise<void> {
    await this.db.prepare(`UPDATE leads SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?`).bind(at, at, id).run();
  }

  /** Leads closed in the window whose contact was never asked for a review (and did not send STOP). */
  async reviewDue(from: string, to: string): Promise<Lead[]> {
    const rows = await this.db
      .prepare(
        `SELECT l.* FROM leads l JOIN contacts c ON c.phone = l.phone
         WHERE l.status = 'closed' AND l.closed_at >= ? AND l.closed_at < ? AND c.review_asked_at IS NULL AND c.stopped = 0
         ORDER BY l.closed_at LIMIT 50`,
      )
      .bind(from, to)
      .all<LeadRow>();
    return rows.results.map(toLead);
  }

  async markReviewAsked(phone: string, at: string): Promise<void> {
    await this.db.prepare(`UPDATE contacts SET review_asked_at = ?, updated_at = ? WHERE phone = ?`).bind(at, at, phone).run();
  }

  async stats(since: string): Promise<{ newLeads: number; sellers: number; handedOff: number; closed: number; byChannel: Record<string, number>; topListings: { ref: string; n: number }[] }> {
    const [totals, channels, top] = await this.db.batch([
      this.db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM leads WHERE created_at >= ?1) AS new_leads,
             (SELECT COUNT(*) FROM leads WHERE created_at >= ?1 AND kind = 'seller') AS sellers,
             (SELECT COUNT(*) FROM leads WHERE handed_off_at >= ?1) AS handed_off,
             (SELECT COUNT(*) FROM leads WHERE closed_at >= ?1) AS closed`,
        )
        .bind(since),
      this.db.prepare(`SELECT COALESCE(channel, 'wa') AS channel, COUNT(*) AS n FROM leads WHERE created_at >= ? GROUP BY 1 ORDER BY n DESC`).bind(since),
      this.db.prepare(`SELECT listing_ref AS ref, COUNT(*) AS n FROM leads WHERE created_at >= ? AND listing_ref IS NOT NULL GROUP BY 1 ORDER BY n DESC LIMIT 3`).bind(since),
    ]);
    const t = (totals!.results[0] ?? {}) as { new_leads?: number; sellers?: number; handed_off?: number; closed?: number };
    return {
      newLeads: t.new_leads ?? 0,
      sellers: t.sellers ?? 0,
      handedOff: t.handed_off ?? 0,
      closed: t.closed ?? 0,
      byChannel: Object.fromEntries((channels!.results as { channel: string; n: number }[]).map((r) => [r.channel, r.n])),
      topListings: top!.results as { ref: string; n: number }[],
    };
  }

  async countByAd(adId: string): Promise<{ total: number; hot: number }> {
    const row = await this.db
      .prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN handed_off_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS hot FROM leads WHERE ad_id = ?`)
      .bind(adId)
      .first<{ total: number; hot: number }>();
    return { total: row?.total ?? 0, hot: row?.hot ?? 0 };
  }

  async list(filter: { since?: string; statuses?: LeadStatus[]; limit?: number }): Promise<Lead[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    if (filter.since) {
      where.push('updated_at >= ?');
      values.push(filter.since);
    }
    if (filter.statuses?.length) {
      where.push(`status IN (${filter.statuses.map(() => '?').join(',')})`);
      values.push(...filter.statuses);
    }
    const sql = `SELECT * FROM leads ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT ?`;
    values.push(filter.limit ?? 50);
    return (await this.db.prepare(sql).bind(...values).all<LeadRow>()).results.map(toLead);
  }
}

function toLead(r: LeadRow): Lead {
  return {
    id: r.id,
    phone: r.phone,
    kind: r.kind === 'seller' ? 'seller' : 'buyer',
    status: r.status as LeadStatus,
    channel: (r.channel as Channel | null) ?? null,
    listingRef: r.listing_ref,
    adId: r.ad_id,
    name: r.name,
    budgetInr: r.budget_inr,
    wantsSiteVisit: r.wants_site_visit === null ? null : r.wants_site_visit === 1,
    timelineDays: r.timeline_days,
    purpose: r.purpose,
    preferredType: r.preferred_type,
    preferredArea: r.preferred_area,
    notes: r.notes,
    handoffReason: r.handoff_reason,
    handedOffAt: r.handed_off_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toContact(r: ContactRow): Contact {
  return {
    phone: r.phone,
    profileName: r.profile_name,
    marketingOptIn: r.marketing_opt_in === 1,
    stopped: r.stopped === 1,
    firstChannel: r.first_channel,
    lastInboundAt: r.last_inbound_at,
  };
}
