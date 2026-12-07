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
