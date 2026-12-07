import { describe, expect, it } from 'vitest';
import { evaluateHandoff } from '../src/services/leads';
import { KnowledgeService } from '../src/services/knowledge';
import { KNOWLEDGE_SECTIONS } from '../src/services/knowledge/docs.generated';
import { testApp } from './helpers';

const R = { budgetFitRatio: 0.8, maxTimelineDays: 30, requireName: true };
const lead = (o: Partial<{ name: string | null; budgetInr: number | null; wantsSiteVisit: boolean | null; timelineDays: number | null }>) => ({
  name: null,
  budgetInr: null,
  wantsSiteVisit: null,
  timelineDays: null,
  ...o,
});

describe('handoff rules', () => {
  it.each([
    ['all facts + site visit + budget fits', lead({ name: 'Amit', budgetInr: 12_000_000, wantsSiteVisit: true }), 15_000_000, true, []],
    ['timeline instead of site visit', lead({ name: 'Amit', budgetInr: 15_000_000, timelineDays: 20 }), 15_000_000, true, []],
    ['timeline too far', lead({ name: 'Amit', budgetInr: 15_000_000, timelineDays: 90 }), 15_000_000, false, ['site_visit_or_timeline']],
    ['budget below 80%', lead({ name: 'Amit', budgetInr: 10_000_000, wantsSiteVisit: true }), 15_000_000, false, []],
    ['no name', lead({ budgetInr: 15_000_000, wantsSiteVisit: true }), 15_000_000, false, ['name']],
    ['asking unknown (per sq ft plot): any budget counts', lead({ name: 'Amit', budgetInr: 2_000_000, wantsSiteVisit: true }), undefined, true, []],
    ['nothing known', lead({}), 15_000_000, false, ['name', 'budget', 'site_visit_or_timeline']],
  ])('%s', (_label, facts, asking, qualified, missing) => {
    const d = evaluateHandoff(facts, asking, R);
    expect(d.qualified).toBe(qualified);
    expect(d.missing).toEqual(missing);
  });

  it('flags a budget that is too low', () => {
    expect(evaluateHandoff(lead({ name: 'A', budgetInr: 1_000_000, wantsSiteVisit: true }), 15_000_000, R).budgetTooLow).toBe(true);
  });
});

describe('leads service', () => {
  it('opens one lead per thread, records details and emits lead.hot once', async () => {
    const { app, settle } = testApp();
    const hot: string[] = [];
    app.bus.on('lead.hot', 'test.hot', async (p) => void hot.push(p.reason));
    const a = await app.leads.open('919800000001', { channel: 'fb', listingRef: 'BP-002' });
    const again = await app.leads.open('919800000001');
    expect(again.id).toBe(a.id);
    expect(a).toMatchObject({ channel: 'fb', listingRef: 'BP-002', status: 'new' });

    const updated = await app.leads.update(a.id, { name: 'Amit', budgetInr: 14_000_000, wantsSiteVisit: true });
    expect(updated.status).toBe('qualifying');
    expect((await app.leads.evaluate(updated)).qualified).toBe(true);

    await app.leads.handoff(a.id, 'qualified', 'budget fits');
    await app.leads.handoff(a.id, 'qualified'); // idempotent
    await settle();
    expect(hot).toEqual(['qualified: budget fits']);
    expect(await app.leads.describe((await app.leads.get(a.id))!)).toContain('Property: BP-002 Indira Nagar House');
  });

  it('tracks the 24-hour window and STOP', async () => {
    const { app, clock } = testApp();
    expect(await app.leads.inServiceWindow('919800000002')).toBe(false);
    await app.leads.touchInbound('919800000002', 'Seema');
    expect(await app.leads.inServiceWindow('919800000002')).toBe(true);
    clock.advance(25 * 3_600_000);
    expect(await app.leads.inServiceWindow('919800000002')).toBe(false);
    await app.leads.stop('919800000002');
    expect((await app.leads.contact('919800000002'))?.stopped).toBe(true);
  });
});

describe('owner alerts', () => {
  it('use a template outside the 24-hour window and plain text inside it', async () => {
    const { app, wa, settle } = testApp();
    await app.messaging.notifyOwners('Line 1\nLine 2');
    expect(wa.templates).toEqual([{ to: '919999999999', name: 'owner_alert', params: ['Line 1\nLine 2'] }]);
    await app.leads.touchInbound('919999999999');
    await app.messaging.notifyOwners('Hello');
    expect(wa.textsTo('919999999999')).toEqual(['Hello']);
    await settle();
    expect(await app.messaging.templatesThisMonth()).toBeGreaterThanOrEqual(1);
  });
});

describe('knowledge', () => {
  const k = new KnowledgeService();

  it('finds the right section in Hinglish and Devanagari', () => {
    expect(k.relevant('registry ka kharcha kitna lagega, stamp duty?')[0]?.heading).toBe('Stamp duty aur registration fees');
    expect(k.relevant('खतौनी कैसे देखें')[0]?.heading).toBe('Kaun se papers check hote hain');
    expect(k.relevant('site visit kab kar sakte hain')[0]?.heading).toBe('Site visit');
    expect(k.relevant('ok')).toEqual([]);
  });

  it('never includes unverified lines', () => {
    const all = KNOWLEDGE_SECTIONS.map((s) => s.body).join('\n');
    expect(all).not.toContain('VERIFY');
    expect(all).not.toContain('7%');
    expect(k.pendingVerification().length).toBeGreaterThan(5);
  });
});
