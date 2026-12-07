/**
 * Handoff rules: decides in code (not by the LLM) when a buyer is ready for Rajaram ji.
 * Thresholds come from config/rules.json.
 */
import { formatInr } from '../../core/format';

export interface HandoffRules {
  budgetFitRatio: number;
  maxTimelineDays: number;
  requireName: boolean;
}

export interface LeadFacts {
  name: string | null;
  budgetInr: number | null;
  wantsSiteVisit: boolean | null;
  timelineDays: number | null;
}

export interface HandoffDecision {
  qualified: boolean;
  /** What is still unknown, in the order the agent should ask. */
  missing: ('name' | 'budget' | 'site_visit_or_timeline')[];
  /** Budget is known and clearly below the asking price of the listing they asked about. */
  budgetTooLow: boolean;
  reason: string;
}

/**
 * Qualified when: name known (if required), budget given and it fits (≥ ratio × asking when the
 * asking total is known), and the buyer wants a site visit or will buy within maxTimelineDays.
 */
export function evaluateHandoff(lead: LeadFacts, askingInr: number | undefined, rules: HandoffRules): HandoffDecision {
  const missing: HandoffDecision['missing'] = [];
  if (rules.requireName && !lead.name) missing.push('name');
  if (lead.budgetInr == null) missing.push('budget');
  const serious = lead.wantsSiteVisit === true || (lead.timelineDays != null && lead.timelineDays <= rules.maxTimelineDays);
  if (!serious) missing.push('site_visit_or_timeline');

  const budgetTooLow = lead.budgetInr != null && askingInr !== undefined && lead.budgetInr < askingInr * rules.budgetFitRatio;
  const qualified = missing.length === 0 && !budgetTooLow;

  const parts: string[] = [];
  if (lead.budgetInr != null) parts.push(`budget ${formatInr(lead.budgetInr)}${askingInr ? ` vs asking ${formatInr(askingInr)}` : ''}`);
  if (lead.wantsSiteVisit) parts.push('wants site visit');
  if (lead.timelineDays != null) parts.push(`buying within ${lead.timelineDays} days`);
  return { qualified, missing, budgetTooLow, reason: parts.join(', ') || 'not enough details yet' };
}
