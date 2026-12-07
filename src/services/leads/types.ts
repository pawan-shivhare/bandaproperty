import { z } from 'zod';
import { CHANNELS, type Channel } from '../../core/refcode';
import { LISTING_TYPES } from '../listings/types';

export const LEAD_STATUSES = ['new', 'qualifying', 'handed_off', 'closed', 'lost'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

export interface Contact {
  phone: string;
  profileName: string | null;
  marketingOptIn: boolean;
  stopped: boolean;
  firstChannel: string | null;
  lastInboundAt: string | null;
}

export interface Lead {
  id: string;
  phone: string;
  kind: 'buyer' | 'seller';
  status: LeadStatus;
  channel: Channel | null;
  listingRef: string | null;
  adId: string | null;
  name: string | null;
  budgetInr: number | null;
  wantsSiteVisit: boolean | null;
  timelineDays: number | null;
  purpose: string | null;
  preferredType: string | null;
  preferredArea: string | null;
  notes: string | null;
  handoffReason: string | null;
  handedOffAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What the buyer agent may record about a lead. */
export const LeadPatchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  budgetInr: z.number().int().positive().max(1_000_00_00_000).optional(),
  wantsSiteVisit: z.boolean().optional(),
  timelineDays: z.number().int().min(0).max(3650).optional(),
  purpose: z.string().trim().max(120).optional(),
  preferredType: z.enum(LISTING_TYPES).optional(),
  preferredArea: z.string().trim().max(60).optional(),
  listingRef: z.string().regex(/^BP-\d{3,4}$/).optional(),
  notes: z.string().trim().max(400).optional(),
  kind: z.enum(['buyer', 'seller']).optional(),
});
export type LeadPatch = z.infer<typeof LeadPatchSchema>;

export interface LeadOrigin {
  channel?: Channel;
  listingRef?: string;
  adId?: string;
  ctwaClid?: string;
}

export const HANDOFF_REASONS = ['qualified', 'wants_call', 'negotiation', 'legal_or_documents', 'complaint', 'seller', 'other'] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];

export { CHANNELS };
