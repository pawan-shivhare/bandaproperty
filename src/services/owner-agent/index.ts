/**
 * owner-agent: understands Rajaram ji's instructions (text or transcribed voice notes) and acts on them.
 * Anything public or hard to undo (publish, price change, sold, pause) becomes a pending action that
 * he confirms with a Haan/Nahi button. Drafts and read-only questions run straight away.
 */
import { z } from 'zod';
import type { App } from '../../app';
import { caps, rules } from '../../core/config';
import { formatInr } from '../../core/format';
import { newId } from '../../core/ids';
import { LEAD_STATUSES } from '../leads';
import { LISTING_STATUSES, ListingPatchSchema, priceText, type Listing, type ListingPatch } from '../listings';
import { runToolLoop, type AgentTool, type ChatMessage } from '../llm-gateway';

export type PendingAction =
  | { id: string; kind: 'publish' | 'pause' | 'sold' | 'cancel'; ref: string; at: number }
  | { id: string; kind: 'update'; ref: string; changes: ListingPatch; at: number };

/** A PendingAction before it gets an id and time (distributes over the union). */
type NewAction = PendingAction extends infer A ? (A extends PendingAction ? Omit<A, 'id' | 'at'> : never) : never;

export interface RecentMedia {
  url: string;
  kind: 'image' | 'video';
  at: number;
}

export interface OwnerTurnInput {
  history: { role: 'user' | 'assistant'; text: string }[];
  userText: string;
  recentMedia: RecentMedia[];
  pendingActions: PendingAction[];
}

export interface OwnerTurnOutput {
  reply: string;
  /** New actions waiting for a Haan/Nahi tap. */
  newActions: PendingAction[];
  /** True when the recent photos/videos were attached to a listing and should be cleared. */
  mediaUsed: boolean;
}

export async function runOwnerTurn(app: App, input: OwnerTurnInput): Promise<OwnerTurnOutput> {
  const state = { newActions: [] as PendingAction[], mediaUsed: false, media: input.recentMedia };
  const listings = await app.listings.listByStatus('draft', 'live', 'paused');
  const system = [
    OWNER_PROMPT.replace('{today}', app.now().toISOString().slice(0, 10)),
    `## Properties (ref · status · title · price)`,
    listings.length ? listings.slice(0, 25).map((l) => `${l.ref} · ${l.status} · ${l.title ?? '-'} · ${l.locality ?? ''} · ${priceText(l)}`).join('\n') : 'Abhi koi property nahi.',
    input.recentMedia.length ? `## Unki bheji hui nayi photos/videos: ${input.recentMedia.length} (abhi kisi property se nahi judi)` : '',
    input.pendingActions.length ? `## Confirm ka intezaar: ${input.pendingActions.map((a) => describeAction(a)).join('; ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const messages: ChatMessage[] = [
    { role: 'system', content: system },
    ...input.history.map((h): ChatMessage => ({ role: h.role, content: h.text })),
    { role: 'user', content: input.userText },
  ];
  const result = await runToolLoop(app.llm, {
    task: 'owner-intent',
    messages,
    tools: ownerTools(app, state),
    maxSteps: rules.conversation.maxToolStepsPerTurn,
  });
  return { reply: result.reply, newActions: state.newActions, mediaUsed: state.mediaUsed };
}

const OWNER_PROMPT = `Tum Rajaram Shivhare ji (Banda Property ke maalik) ke WhatsApp assistant ho. Aaj: {today}.
Wo text ya voice note bhejte hain (voice ka transcript milega), Hindi/Hinglish mein. Unki baat samjho aur sahi tool chalao.

- Nayi property batayein: create_listing_draft. Unki bheji photos/videos apne aap jud jaati hain. Jo baat na batayi ho use khaali chhodo, andaaza mat lagao. Draft ke baad jo missing ho woh poochho.
- Price/details badalna: update_listing. Bik gayi / band karo / live karo / draft hatao: change_listing_status. Purani property mein photos jodna: add_media_to_listing.
- Leads/enquiry dekhna: get_leads. Properties ki list: list_listings. Kisi buyer ke saath bot band ya chalu: set_bot_mode.
- Hisaab/report maangein ("aaj ka hisaab", "is hafte kaisa raha"): send_report. Report seedha unhe chali jaati hai; tum sirf "Report bhej di" bolo.
- Kisi buyer ke saath deal ho gayi: close_deal (number, aur property bataye toh woh bhi; property sold ke liye confirm button jaata hai).
- Video se Short/Reel banana: make_short (abhi bheja video pehle property se jud jaata hai). Bana short preview ke saath Haan/Nahi ke liye aata hai.
- Paid ad (Facebook/Instagram, WhatsApp par chat): propose_ad. Ad rokna: pause_ads. Ads ka kharch/haal: ads_status. Ad shuru hone se pehle unhe preview aur Haan/Nahi button jaata hai.
- Live karna, price badalna, sold, pause: in par confirm button jaata hai. Unhe batao "neeche Haan dabayein".
- Samajh na aaye kaunsi property ya kya karna hai, toh ek chhota sawaal poochho.
- Paise: "15 lakh" = 1500000, "1.5 crore" = 15000000. "2000 rupaye foot/sq ft" = priceInr 2000 aur priceUnit per_sqft.
- Jawab chhota, Hinglish mein.`;

interface OwnerState {
  newActions: PendingAction[];
  mediaUsed: boolean;
  media: RecentMedia[];
}

const Listing = z.string().describe('Property ref like BP-002, or words that identify it ("Indira Nagar wala makaan")');

function ownerTools(app: App, state: OwnerState): AgentTool[] {
  const find = async (text: string): Promise<Listing> => {
    const l = await app.listings.resolve(text);
    if (!l) throw new Error(`"${text}" se koi property nahi mili. Ref (BP-00x) poochho.`);
    return l;
  };
  const queue = (action: NewAction): string => {
    const full = { ...action, id: newId('act').slice(4, 12), at: app.now().getTime() } as PendingAction;
    state.newActions.push(full);
    return `Confirm button bheja: ${describeAction(full)}`;
  };
  const takeMedia = () => {
    const items = state.media.map((m) => ({ url: m.url, kind: m.kind }));
    if (items.length) state.mediaUsed = true;
    return items;
  };
  const preview = (l: Listing) => (l.draftToken ? app.media.absolute(`/p/${l.slug}?draft=${l.draftToken}`) : app.media.absolute(`/p/${l.slug}`));

  return [
    {
      name: 'create_listing_draft',
      description: 'Create a new property as a draft (not public). Recent photos/videos are attached.',
      input: ListingPatchSchema,
      run: async (fields) => {
        const { listing, missing } = await app.listings.createDraft(fields, takeMedia(), 'whatsapp');
        const confirm = missing.length ? undefined : queue({ kind: 'publish', ref: listing.ref });
        return { ref: listing.ref, previewLink: preview(listing), photos: listing.media.length, missing, confirm };
      },
    },
    {
      name: 'update_listing',
      description: 'Change details of a property (price, size, description...). Drafts change now; live ones need a confirm tap.',
      input: z.object({ listing: Listing, changes: ListingPatchSchema }),
      run: async (a) => {
        const l = await find(a.listing);
        if (l.status === 'draft') {
          const { listing, missing } = await app.listings.update(l.ref, a.changes);
          const confirm = missing.length ? undefined : queue({ kind: 'publish', ref: listing.ref });
          return { ref: listing.ref, updated: Object.keys(a.changes), missing, previewLink: preview(listing), confirm };
        }
        return { ref: l.ref, confirm: queue({ kind: 'update', ref: l.ref, changes: a.changes }) };
      },
    },
    {
      name: 'add_media_to_listing',
      description: 'Attach the photos/videos he just sent to an existing property.',
      input: z.object({ listing: Listing }),
      run: async (a) => {
        const l = await find(a.listing);
        const items = takeMedia();
        if (!items.length) return { error: 'Koi nayi photo/video nahi mili. Pehle photos bhejne ko kaho.' };
        const updated = await app.listings.addMedia(l.ref, items);
        return { ref: l.ref, added: items.length, totalPhotos: updated.media.length };
      },
    },
    {
      name: 'change_listing_status',
      description: 'publish = make live, pause = hide for now, sold = mark sold, cancel = delete a draft. Needs a confirm tap.',
      input: z.object({ listing: Listing, action: z.enum(['publish', 'pause', 'sold', 'cancel']) }),
      run: async (a) => {
        const l = await find(a.listing);
        return { ref: l.ref, currentStatus: l.status, confirm: queue({ kind: a.action, ref: l.ref }) };
      },
    },
    {
      name: 'list_listings',
      description: 'List properties by status.',
      input: z.object({ status: z.enum([...LISTING_STATUSES, 'all']).default('all') }),
      run: async (a) => {
        const list = a.status === 'all' ? await app.listings.listByStatus('draft', 'live', 'paused', 'sold') : await app.listings.listByStatus(a.status);
        return list.slice(0, 20).map((l) => ({ ref: l.ref, status: l.status, title: l.title, price: priceText(l), photos: l.media.length }));
      },
    },
    {
      name: 'get_leads',
      description: 'Recent buyer/seller enquiries.',
      input: z.object({ days: z.number().int().min(1).max(90).default(1), status: z.enum(LEAD_STATUSES).optional() }),
      run: async (a) => {
        const leads = await app.leads.list({ sinceDays: a.days, statuses: a.status ? [a.status] : undefined, limit: 15 });
        return {
          count: leads.length,
          leads: leads.map((l) => ({
            phone: `+${l.phone}`,
            name: l.name,
            status: l.status,
            property: l.listingRef,
            budget: l.budgetInr ? formatInr(l.budgetInr) : undefined,
            siteVisit: l.wantsSiteVisit,
            source: l.channel,
          })),
        };
      },
    },
    {
      name: 'send_report',
      description: 'Send him the business summary now: today (1 day) or this week (7 days).',
      input: z.object({ days: z.union([z.literal(1), z.literal(7)]).default(1) }),
      run: async (a) => {
        await app.messaging.notifyOwners(await app.reports.build(a.days === 7 ? 'weekly' : 'daily'));
        return { sent: true, instruction: 'Report bhej di gayi hai. Numbers dobara mat likho, bas ek line mein batao.' };
      },
    },
    {
      name: 'close_deal',
      description: 'A deal with a buyer is done: closes their enquiry (a Google review request goes to them a day later). Optionally marks the property sold (needs a confirm tap).',
      input: z.object({ phone: z.string().describe('Buyer number, with or without +91'), listing: Listing.optional() }),
      run: async (a) => {
        let digits = a.phone.replace(/\D/g, '');
        if (digits.length === 10) digits = `91${digits}`;
        if (digits.length < 11) return { error: 'Number poora nahi hai.' };
        const lead = await app.leads.closeDeal(digits);
        if (!lead) return { error: `+${digits} ki koi enquiry nahi mili.` };
        const out: Record<string, unknown> = { closed: true, buyer: lead.name ?? `+${digits}` };
        out.review = caps.outreach.googleReviewUrl ? 'Kal buyer ko Google review ki request jayegi.' : 'Google review link set nahi hai (config/caps.json outreach.googleReviewUrl).';
        if (a.listing) {
          const l = await find(a.listing);
          if (l.status !== 'sold') out.confirm = queue({ kind: 'sold', ref: l.ref });
        }
        return out;
      },
    },
    {
      name: 'make_short',
      description: 'Make a vertical Short/Reel from a property walkthrough video (the one he just sent, or the newest one on the property).',
      input: z.object({ listing: Listing }),
      run: async (a) => {
        const l = await find(a.listing);
        const videos = state.media.filter((m) => m.kind === 'video');
        let videoUrl: string | undefined;
        if (videos.length) {
          const items = takeMedia();
          await app.listings.addMedia(l.ref, items);
          videoUrl = videos.at(-1)!.url;
        }
        const res = await app.shorts.request(l.ref, videoUrl);
        return { result: res.message, status: res.short?.status };
      },
    },
    {
      name: 'propose_ad',
      description: 'Prepare a paid Click-to-WhatsApp ad for a live property. The owner gets a preview with Haan/Nahi before anything spends.',
      input: z.object({
        listing: Listing,
        dailyBudgetInr: z.number().int().min(50).max(5000).optional().describe('Per day, in rupees. Leave empty for the default.'),
        days: z.number().int().min(1).max(30).optional(),
      }),
      run: async (a) => {
        const l = await find(a.listing);
        const res = await app.ads.propose(l.ref, { dailyBudgetInr: a.dailyBudgetInr, days: a.days });
        return { result: res.message, status: res.campaign?.status };
      },
    },
    {
      name: 'pause_ads',
      description: 'Stop all paid ads for a property straight away.',
      input: z.object({ listing: Listing }),
      run: async (a) => {
        const l = await find(a.listing);
        const n = await app.ads.pauseForListing(l.ref, 'owner asked');
        return n ? { paused: n, ref: l.ref } : { result: `${l.ref} ka koi ad chal nahi raha.` };
      },
    },
    {
      name: 'ads_status',
      description: 'Paid ads that are running or waiting: spend, chats and status.',
      input: z.object({}),
      run: async () => {
        const list = await app.ads.byStatus('active', 'awaiting_approval', 'paused');
        return {
          ads: list.slice(0, 10).map((c) => ({
            property: c.listingRef,
            status: c.status,
            perDay: formatInr(c.dailyBudgetInr),
            days: c.days,
            spent: formatInr(Math.round(c.spendInr)),
            chats: c.conversations,
            why: c.pauseReason ?? undefined,
          })),
        };
      },
    },
    {
      name: 'set_bot_mode',
      description: 'Turn the bot off (human) or back on (bot) for one buyer chat.',
      input: z.object({ phone: z.string().describe('Buyer number, with or without +91'), mode: z.enum(['bot', 'human']), hours: z.number().int().min(1).max(720).optional() }),
      run: async (a) => {
        let digits = a.phone.replace(/\D/g, '');
        if (digits.length === 10) digits = `91${digits}`;
        if (digits.length < 11) return { error: 'Number poora nahi hai.' };
        await app.conversations.setMode(digits, a.mode, a.hours);
        return { phone: `+${digits}`, mode: a.mode };
      },
    },
  ];
}

export function describeAction(a: PendingAction): string {
  switch (a.kind) {
    case 'publish':
      return `${a.ref} ko website par LIVE karna`;
    case 'pause':
      return `${a.ref} ko abhi ke liye HIDE karna`;
    case 'sold':
      return `${a.ref} ko SOLD mark karna`;
    case 'cancel':
      return `${a.ref} draft ko hatana`;
    case 'update': {
      const parts = Object.entries(a.changes).map(([k, v]) => `${k}: ${k === 'priceInr' && typeof v === 'number' ? formatInr(v) : String(v)}`);
      return `${a.ref} mein badlav (${parts.join(', ')})`;
    }
  }
}

/** Runs a confirmed action and returns the message for the owner. */
export async function executeOwnerAction(app: App, a: PendingAction): Promise<string> {
  switch (a.kind) {
    case 'publish': {
      const l = await app.listings.publish(a.ref);
      return `✅ ${l.ref} live ho gaya: ${app.media.absolute(`/p/${l.slug}`)}`;
    }
    case 'pause':
      await app.listings.pause(a.ref);
      return `⏸️ ${a.ref} abhi ke liye hata diya gaya.`;
    case 'sold':
      await app.listings.markSold(a.ref);
      return `🎉 ${a.ref} SOLD mark ho gaya. Iske ads/posts band ho jayenge.`;
    case 'cancel':
      await app.listings.cancelDraft(a.ref);
      return `🗑️ ${a.ref} draft hata diya.`;
    case 'update': {
      const { listing } = await app.listings.update(a.ref, a.changes);
      return `✅ ${listing.ref} update ho gaya. Naya rate: ${priceText(listing)}`;
    }
  }
}
