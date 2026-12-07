/**
 * approvals: one generic "preview → Haan/Nahi → event" flow, used by social, ads and shorts.
 * The owner taps a button (apr:<id>:yes|no); the decision is emitted as approval.granted / approval.rejected
 * and the service that asked reacts to its own kind.
 */
import { caps } from '../../core/config';
import type { EventBus } from '../../core/events';
import { newId } from '../../core/ids';
import type { MessagingService, Outbound } from '../messaging';

export type ApprovalKind = 'social_post' | 'ad_campaign' | 'short';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface Approval {
  id: string;
  kind: ApprovalKind;
  subjectId: string;
  summary: string;
  status: ApprovalStatus;
  decidedBy: string | null;
  requestedAt: string;
  decidedAt: string | null;
}

interface Row {
  id: string;
  kind: string;
  subject_id: string;
  summary: string;
  status: string;
  decided_by: string | null;
  requested_at: string;
  decided_at: string | null;
}

const EXPIRE_AFTER_MS = 72 * 3_600_000;

export class ApprovalsService {
  constructor(
    private db: D1Database,
    private bus: EventBus,
    private messaging: MessagingService,
    private now: () => Date = () => new Date(),
  ) {}

  /** Stores the request and asks the owner(s) on WhatsApp, with a photo/video preview when given. */
  async request(input: { kind: ApprovalKind; subjectId: string; summary: string; preview?: Outbound }): Promise<Approval> {
    const id = newId('apr').slice(4, 14);
    const at = this.now().toISOString();
    await this.db
      .prepare(`INSERT INTO approvals (id, kind, subject_id, summary, status, requested_at) VALUES (?, ?, ?, ?, 'pending', ?)`)
      .bind(id, input.kind, input.subjectId, input.summary.slice(0, 1000), at)
      .run();
    await this.messaging.notifyOwners(`🟡 Approval chahiye: ${input.summary}`, {
      preview: input.preview,
      buttons: [
        { id: `apr:${id}:yes`, title: 'Haan ✅' },
        { id: `apr:${id}:no`, title: 'Nahi ❌' },
      ],
      template: { name: caps.whatsapp.approvalTemplate, params: [input.summary], buttonPayloads: [`apr:${id}:yes`, `apr:${id}:no`] },
    });
    return (await this.get(id))!;
  }

  /** Records the owner's decision once and emits the event. Later taps on the same request change nothing. */
  async decide(id: string, approve: boolean, by: string): Promise<{ approval: Approval | null; changed: boolean }> {
    const status: ApprovalStatus = approve ? 'approved' : 'rejected';
    const res = await this.db
      .prepare(`UPDATE approvals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'`)
      .bind(status, by, this.now().toISOString(), id)
      .run();
    const approval = await this.get(id);
    if (!approval || !res.meta.changes) return { approval, changed: false };
    const payload = { approvalId: id, kind: approval.kind, subjectId: approval.subjectId };
    await this.bus.emit(approve ? 'approval.granted' : 'approval.rejected', payload);
    return { approval, changed: true };
  }

  async get(id: string): Promise<Approval | null> {
    const row = await this.db.prepare(`SELECT * FROM approvals WHERE id = ?`).bind(id).first<Row>();
    return row ? toApproval(row) : null;
  }

  async pending(): Promise<Approval[]> {
    return (await this.db.prepare(`SELECT * FROM approvals WHERE status = 'pending' ORDER BY requested_at`).all<Row>()).results.map(toApproval);
  }

  /** Requests nobody answered in 72 hours are treated as "no". */
  async expireOld(): Promise<number> {
    const cutoff = new Date(this.now().getTime() - EXPIRE_AFTER_MS).toISOString();
    const stale = (await this.db.prepare(`SELECT * FROM approvals WHERE status = 'pending' AND requested_at < ?`).bind(cutoff).all<Row>()).results;
    for (const row of stale) {
      await this.db.prepare(`UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'pending'`).bind(this.now().toISOString(), row.id).run();
      await this.bus.emit('approval.rejected', { approvalId: row.id, kind: row.kind, subjectId: row.subject_id });
    }
    return stale.length;
  }
}

function toApproval(r: Row): Approval {
  return {
    id: r.id,
    kind: r.kind as ApprovalKind,
    subjectId: r.subject_id,
    summary: r.summary,
    status: r.status as ApprovalStatus,
    decidedBy: r.decided_by,
    requestedAt: r.requested_at,
    decidedAt: r.decided_at,
  };
}
