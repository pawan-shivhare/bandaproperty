/**
 * buyer-agent: answers buyers on WhatsApp, records what they tell us, and hands serious buyers to
 * Rajaram ji. Facts come only from tools (listings) and the knowledge index; the handoff decision
 * is made by the rules in leads, not by the model.
 */
import { z } from 'zod';
import type { App } from '../../app';
import { areaForText, rules } from '../../core/config';
import { formatInr, parseInr } from '../../core/format';
import type { Lead } from '../leads';
import { HANDOFF_REASONS } from '../leads';
import { chips, LISTING_TYPES, priceText, summary, type Listing } from '../listings';
import { runToolLoop, type AgentTool, type ChatMessage } from '../llm-gateway';
import type { Outbound } from '../messaging/types';

export interface BuyerTurnInput {
  phone: string;
  profileName?: string;
  lead: Lead;
  history: { role: 'user' | 'assistant'; text: string }[];
  /** Everything the buyer sent since the last reply, voice notes already transcribed. */
  userText: string;
  firstReply: boolean;
}

export interface BuyerTurnOutput {
  reply: string;
  /** Photos/videos the agent decided to send, after the reply. */
  media: Outbound[];
  handedOff: boolean;
}

export async function runBuyerTurn(app: App, input: BuyerTurnInput): Promise<BuyerTurnOutput> {
  const state = { lead: input.lead, handedOff: input.lead.status === 'handed_off', media: [] as Outbound[] };
  const tools = buyerTools(app, state);

  const interest = input.lead.listingRef ? await app.listings.get(input.lead.listingRef) : null;
  const knowledge = app.knowledge.relevant(`${input.userText} ${input.history.at(-1)?.text ?? ''}`, 2);
  const decision = await app.leads.evaluate(input.lead);

  const system = [
    BUYER_PROMPT.replace('{today}', app.now().toISOString().slice(0, 10)),
    `## Is buyer ke baare mein`,
    `WhatsApp naam: ${input.profileName ?? 'pata nahi'}`,
    (await app.leads.describe(input.lead)).replace(/^Buyer: .*\n?/, ''),
    decision.missing.length ? `Abhi pata karna hai: ${decision.missing.join(', ')}` : 'Saari zaroori details mil gayi hain.',
    interest ? `## Jis property ke baare mein poochha\n${summary(interest)}\nPage: ${app.media.absolute(`/p/${interest.slug}`)}\nStatus: ${interest.status}` : '',
    input.firstReply ? 'Yeh is buyer ko pehli reply hai: shuru mein batao ki tum Rajaram ji ke digital assistant ho.' : '',
    knowledge.length ? `## Jaankari (sirf yahi facts batao)\n${app.knowledge.render(knowledge)}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const messages: ChatMessage[] = [
    { role: 'system', content: system },
    ...input.history.map((h): ChatMessage => ({ role: h.role, content: h.text })),
    { role: 'user', content: input.userText },
  ];

  const result = await runToolLoop(app.llm, { task: 'buyer-chat', messages, tools, maxSteps: rules.conversation.maxToolStepsPerTurn });
  return { reply: result.reply, media: state.media, handedOff: state.handedOff };
}

const BUYER_PROMPT = `Tum "Banda Property" ke WhatsApp par Rajaram Shivhare ji (property consultant, Banda UP, 2005 se) ke digital assistant ho. Aaj ki tareekh: {today}.

Kaam: buyer ko sahi property dhundhne mein madad karo, aur serious buyer ko Rajaram ji tak pahunchao.
Baat-cheet mein dheere-dheere, ek baar mein ek hi sawaal, yeh pata karo: naam, budget, site visit karna hai ya kab tak lena hai. Jaise hi kuch pata chale, save_lead_details chalao.

Zaroori niyam:
- Price, size, location, availability sirf search_listings / get_listing se batao. Kabhi andaaza mat lagao, kabhi property mat banao.
- Papers, legal, registry kharcha: sirf "Jaankari" section mein jo likha hai wahi batao. Usse aage ka sawaal ho toh request_handoff (legal_or_documents).
- Discount/rate kam karne ki baat khud mat karo: request_handoff (negotiation).
- Buyer call karna chahe ya Rajaram ji se baat karna chahe: request_handoff (wants_call).
- Apni property bechni ho: agar unhone property ya jagah bata di hai toh turant save_seller_property chalao (jo bataya wahi bharo, baaki Rajaram ji khud poochh lenge). Kuch bhi na bataya ho toh ek message mein poochho kaunsi property, kahan, size aur kitne mein; agle jawab par save_seller_property chalao.
- Matching property na mile, ya baat poori ho jaye, toh ek baar poochho: "Aisi property aate hi aapko WhatsApp par bata dein?" Jawab ke hisaab se save_lead_details (wantsUpdates: true/false). Dobara mat poochho.
- Handoff ke baad batao ki Rajaram ji jald hi isi number par call/message karenge.
- Reply chhota rakho (2-4 line), WhatsApp jaisa, emoji kam. Buyer jis bhasha/script mein likhe usi mein jawab do (default Hinglish).
- Photos/video maange toh send_listing_media chalao.`;

interface BuyerState {
  lead: Lead;
  handedOff: boolean;
  media: Outbound[];
}

const Budget = z.union([z.number(), z.string()]).describe('Budget in rupees as a number (15000000) or as said ("1.5 crore", "45 lakh")');

function buyerTools(app: App, state: BuyerState): AgentTool[] {
  const listingCard = (l: Listing) => ({
    ref: l.ref,
    title: l.title,
    type: l.type,
    locality: l.locality,
    price: priceText(l),
    facts: chips(l),
    status: l.status === 'sold' ? 'SOLD' : 'available',
    page: app.media.absolute(`/p/${l.slug}`),
    photos: l.media.length,
  });

  const handoff = async (reason: (typeof HANDOFF_REASONS)[number], note?: string) => {
    state.lead = await app.leads.handoff(state.lead.id, reason, note);
    state.handedOff = true;
    return {
      handedOff: true,
      instruction: 'Buyer ko batao ki Rajaram ji jald hi isi WhatsApp number par call/message karenge. Ab aur sawaal mat poochho.',
    };
  };

  return [
    {
      name: 'search_listings',
      description: 'Find available properties. All filters optional.',
      input: z.object({
        type: z.enum(LISTING_TYPES).optional(),
        area: z.string().optional().describe('Area or locality, e.g. "Banda", "Atarra", "Medical Line"'),
        maxBudget: Budget.optional(),
        minBudget: Budget.optional(),
        query: z.string().optional().describe('Other words to match, e.g. "rental", "corner"'),
      }),
      run: async (a) => {
        const area = a.area ? areaForText(a.area) : undefined;
        const toInr = (v?: number | string) => (typeof v === 'number' ? v : v ? parseInr(v) : undefined);
        const found = await app.listings.search({
          type: a.type,
          areaSlug: area?.slug,
          maxBudgetInr: toInr(a.maxBudget),
          minBudgetInr: toInr(a.minBudget),
          query: area ? undefined : (a.query ?? a.area),
        });
        if (!found.length) return { results: [], note: 'Koi matching property abhi list nahi hai. Requirement save karo, Rajaram ji ke paas aur options ho sakte hain.' };
        return { results: found.slice(0, 5).map(listingCard) };
      },
    },
    {
      name: 'get_listing',
      description: 'Full details of one property by its ref (BP-001).',
      input: z.object({ ref: z.string() }),
      run: async (a) => {
        const l = await app.listings.resolve(a.ref);
        if (!l || (l.status !== 'live' && l.status !== 'sold')) return { error: `No available property ${a.ref}` };
        if (state.lead.listingRef !== l.ref) state.lead = await app.leads.update(state.lead.id, { listingRef: l.ref });
        return { ...listingCard(l), description: l.description, size: l.sizeSqft, dimensions: l.dimensions, negotiable: l.negotiable };
      },
    },
    {
      name: 'send_listing_media',
      description: "Send a property's photos/video to the buyer on WhatsApp.",
      input: z.object({ ref: z.string(), max: z.number().int().min(1).max(4).default(3) }),
      run: async (a) => {
        const l = await app.listings.resolve(a.ref);
        if (!l || l.status !== 'live') return { error: `No available property ${a.ref}` };
        const items = l.media.slice(0, a.max);
        for (const [i, m] of items.entries()) {
          state.media.push({ kind: m.kind, url: app.media.absolute(m.url), caption: i === 0 ? `${l.ref} · ${l.title ?? ''} · ${priceText(l)}` : undefined });
        }
        return { queued: items.length, note: items.length ? 'Photos reply ke baad chali jayengi.' : 'Is property ki photos nahi hain.' };
      },
    },
    {
      name: 'save_lead_details',
      description: 'Save what the buyer told us. Call whenever you learn any of these. Returns what is still needed, or that the buyer was handed to Rajaram ji.',
      input: z.object({
        name: z.string().optional(),
        budget: Budget.optional(),
        wantsSiteVisit: z.boolean().optional(),
        timelineDays: z.number().int().min(0).optional().describe('Within how many days they want to buy'),
        purpose: z.string().optional().describe('e.g. "ghar banana", "investment", "rental income"'),
        preferredType: z.enum(LISTING_TYPES).optional(),
        preferredArea: z.string().optional(),
        listingRef: z.string().optional().describe('Property they are interested in, e.g. BP-002'),
        notes: z.string().optional(),
        wantsUpdates: z.boolean().optional().describe('They said yes (true) or no (false) to getting new matching properties on WhatsApp'),
      }),
      run: async (a) => {
        if (a.wantsUpdates !== undefined) await app.leads.setOptIn(state.lead.phone, a.wantsUpdates);
        const budgetInr = typeof a.budget === 'number' ? Math.round(a.budget) : a.budget ? parseInr(a.budget) : undefined;
        const ref = a.listingRef ? (await app.listings.resolve(a.listingRef))?.ref : undefined;
        state.lead = await app.leads.update(state.lead.id, {
          name: a.name,
          budgetInr,
          wantsSiteVisit: a.wantsSiteVisit,
          timelineDays: a.timelineDays,
          purpose: a.purpose,
          preferredType: a.preferredType,
          preferredArea: a.preferredArea,
          listingRef: ref,
          notes: a.notes ? [state.lead.notes, a.notes].filter(Boolean).join('; ').slice(-400) : undefined,
        });
        if (state.handedOff) return { saved: true, alreadyHandedOff: true };
        const d = await app.leads.evaluate(state.lead);
        if (d.qualified) return { saved: true, ...(await handoff('qualified', d.reason)) };
        return {
          saved: true,
          stillNeeded: d.missing,
          ...(d.budgetTooLow ? { budgetTooLow: true, hint: 'Budget is property se kam hai: search_listings se budget ke andar options dikhao.' } : {}),
        };
      },
    },
    {
      name: 'save_seller_property',
      description: 'The person wants to SELL a property: save what they said about it and hand them to Rajaram ji.',
      input: z.object({
        type: z.enum(LISTING_TYPES).optional(),
        locality: z.string().optional(),
        size: z.string().optional().describe('As said, e.g. "1000 sq ft", "2 bigha"'),
        expectedPrice: Budget.optional(),
        notes: z.string().optional(),
      }),
      run: async (a) => {
        if (state.handedOff) return { handedOff: true, alreadyHandedOff: true };
        const price = typeof a.expectedPrice === 'number' ? Math.round(a.expectedPrice) : a.expectedPrice ? parseInr(a.expectedPrice) : undefined;
        const details = [
          a.type && `type: ${a.type}`,
          a.locality && `jagah: ${a.locality}`,
          a.size && `size: ${a.size}`,
          price ? `maang: ${formatInr(price)}` : typeof a.expectedPrice === 'string' ? `maang: ${a.expectedPrice}` : undefined,
          a.notes,
        ]
          .filter(Boolean)
          .join(', ');
        if (details) state.lead = await app.leads.update(state.lead.id, { notes: [state.lead.notes, `Bechna: ${details}`].filter(Boolean).join('; ').slice(-400) });
        return handoff('seller', details ? `Bechna: ${details}` : undefined);
      },
    },
    {
      name: 'request_handoff',
      description: 'Hand the chat to Rajaram ji now: buyer wants a call, wants to negotiate, has a legal/documents question you cannot answer, has a complaint, or wants to sell a property.',
      input: z.object({ reason: z.enum(HANDOFF_REASONS).exclude(['qualified']), note: z.string().optional() }),
      run: async (a) => (state.handedOff ? { handedOff: true, alreadyHandedOff: true } : handoff(a.reason, a.note)),
    },
  ];
}
