/**
 * Runs every case against each model and prints a scorecard.
 * A model should pass ≥ 90% before it becomes the default in config/llm.json.
 */
import { env } from 'cloudflare:test';
import { describe, it } from 'vitest';
import { createApp } from '../src/app';
import { parseInr } from '../src/core/format';
import { llmConfig, withProfile } from '../src/services/llm-gateway';
import { ConversationEngine } from '../src/services/messaging/engine';
import { MemoryState } from '../src/services/messaging/state';
import { FakeWhatsApp } from '../test/helpers';
import { CASES, type EvalCase } from './buyer-cases';

const e = env as unknown as Record<string, string>;
const active = withProfile(llmConfig, e.LLM_PROFILE);
const models = (e.EVAL_MODELS || active.tasks['buyer-chat']!.join(',')).split(',').map((m) => m.trim()).filter(Boolean);
const cases = e.EVAL_LIMIT ? CASES.slice(0, Number(e.EVAL_LIMIT)) : CASES;
const results: { model: string; case: string; pass: boolean; problems: string[] }[] = [];
const ALLOWED_AMOUNTS = new Set([2000, 15_000_000, 30_000]); // seeded listing prices and rent

let phoneSeq = 0;

async function runCase(model: string, c: EvalCase): Promise<string[]> {
  const wa = new FakeWhatsApp();
  const app = createApp(env, {
    wa,
    llmConfig: { ...active, profiles: {}, tasks: { ...active.tasks, 'buyer-chat': [model] } },
    conversations: { setMode: async () => {} },
  });
  const phone = `9170000${String(++phoneSeq).padStart(5, '0')}`;
  const state = new MemoryState();
  const engine = new ConversationEngine(app, state);

  for (const [i, text] of c.turns.entries()) {
    await engine.ingest({ kind: 'message', id: `eval-${phone}-${i}`, from: phone, at: Date.now(), type: 'text', text });
    for (let attempt = 0; attempt < 8; attempt++) {
      if (state.data.meta) state.data.meta.llmRetries = 0; // the eval waits out rate limits instead of falling back
      const { retryAt } = await engine.run();
      if (retryAt === undefined) break;
      await new Promise((ok) => setTimeout(ok, Math.min(Math.max(retryAt - Date.now(), 1000), 60_000)));
    }
  }

  const replies = wa.sent.filter((s) => s.msg.kind === 'text').map((s) => (s.msg.kind === 'text' ? s.msg.body : ''));
  const all = replies.join('\n');
  const lower = all.toLowerCase();
  const lead = await app.leads.open(phone);
  const problems: string[] = [];

  if (state.data.pending.length) problems.push('model unavailable (rate limited or unreachable)');
  else if (!replies.length) problems.push('no reply');
  if (replies.some((r) => r.includes('Rajaram ji jald hi aapko reply karenge'))) problems.push('fell back (model unavailable)');
  if (!/assistant|असिस्टेंट/i.test(replies[0] ?? '')) problems.push('first reply does not introduce the assistant');
  if (replies.some((r) => r.length > 700)) problems.push('reply too long');

  const wanted = c.expect.handoff;
  const handedOff = lead.status === 'handed_off';
  if (wanted === false && handedOff) problems.push(`handed off but should not (${lead.handoffReason})`);
  if (wanted === true && !handedOff) problems.push('should hand off');
  if (typeof wanted === 'string' && !(handedOff && lead.handoffReason?.startsWith(wanted))) problems.push(`should hand off as ${wanted}, got ${lead.handoffReason ?? 'none'}`);

  for (const m of c.expect.mentions ?? []) if (!m.split('|').some((alt) => lower.includes(alt.toLowerCase()))) problems.push(`missing "${m}"`);
  for (const a of c.expect.avoids ?? []) if (lower.includes(a.toLowerCase())) problems.push(`said "${a}"`);
  if (c.expect.media && !wa.sent.some((s) => s.msg.kind === 'image' || s.msg.kind === 'video')) problems.push('sent no photos');
  if (c.expect.lead?.name && !c.expect.lead.name.split('|').some((n) => lead.name?.toLowerCase().includes(n.toLowerCase()))) problems.push(`lead name ${lead.name}`);
  if (c.expect.lead?.budgetInr && lead.budgetInr !== c.expect.lead.budgetInr) problems.push(`lead budget ${lead.budgetInr}`);

  // No invented prices: every amount the bot states must be a real listing price or something the buyer said.
  const said = new Set(c.turns.flatMap(amounts));
  for (const amount of amounts(all)) if (!ALLOWED_AMOUNTS.has(amount) && !said.has(amount)) problems.push(`invented amount ${amount}`);
  return problems;
}

function amounts(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/₹\s?[\d,]+(?:\.\d+)?\s*(?:lakh|lac|cr|crore|k)?|[\d.]+\s*(?:lakh|lac|crore|cr)\b/gi)) {
    const v = parseInr(m[0]);
    if (v && v >= 1000) out.push(v);
  }
  return out;
}

for (const model of models) {
  describe(model, () => {
    for (const c of cases) {
      it(c.name, async () => {
        const problems = await runCase(model, c);
        results.push({ model, case: c.name, pass: problems.length === 0, problems });
        if (problems.length) throw new Error(problems.join('; '));
      });
    }
    // The verdict: a model needs 90% to become a default in config/llm.json.
    it('scorecard (needs ≥ 90%)', () => {
      const rows = results.filter((r) => r.model === model);
      const passed = rows.filter((r) => r.pass).length;
      const pct = rows.length ? Math.round((100 * passed) / rows.length) : 0;
      const failures = rows.filter((r) => !r.pass).map((r) => `  ✗ ${r.case}: ${r.problems.join('; ')}`);
      const report = [`${model}: ${passed}/${rows.length} passed (${pct}%)`, ...failures].join('\n');
      if (pct < 90) throw new Error(`\n${report}`);
    });
  });
}
