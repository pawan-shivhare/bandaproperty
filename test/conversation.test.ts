import { describe, expect, it } from 'vitest';
import { ProviderError } from '../src/services/llm-gateway';
import { ConversationEngine } from '../src/services/messaging/engine';
import { MemoryState } from '../src/services/messaging/state';
import { call, msg, say, ScriptedProvider, testApp } from './helpers';

const OWNER = '919999999999';

function setup() {
  const groq = new ScriptedProvider();
  const t = testApp({ groq });
  const state = new MemoryState();
  const engine = new ConversationEngine(t.app, state);
  const send = async (from: string, partial: Parameters<typeof msg>[1]) => {
    const r = await engine.ingest(msg(from, partial, t.clock.t));
    t.clock.advance(5_000);
    const out = await engine.run();
    await t.settle();
    return { ...r, ...out };
  };
  return { ...t, groq, state, engine, send };
}

describe('buyer conversation', () => {
  it('answers from tools, qualifies the buyer, hands off and goes quiet', async () => {
    const { app, wa, groq, state, engine, clock, send, settle } = setup();
    const buyer = '919811111111';

    // Debounce and dedupe
    const first = msg(buyer, { text: 'Namaste, Indira Nagar wala makaan available hai? [BP-002 · fb]', profileName: 'Amit' }, clock.t);
    expect(await engine.ingest(first)).toEqual({ runAt: clock.t + 5_000 });
    expect(await engine.ingest(first)).toEqual({});

    groq.push(call('get_listing', { ref: 'BP-002' }), say('Namaste! Main Rajaram ji ka digital assistant hoon. Haan, BP-002 available hai: ₹1.5 Cr negotiable. Aapka shubh naam?'));
    clock.advance(5_000);
    await engine.run();
    await settle();

    expect(wa.textsTo(buyer)).toEqual(['Namaste! Main Rajaram ji ka digital assistant hoon. Haan, BP-002 available hai: ₹1.5 Cr negotiable. Aapka shubh naam?']);
    expect(wa.read).toContain(first.id);
    const firstCall = groq.calls[0]!;
    expect(firstCall.messages.at(-1)!.content).toBe('Namaste, Indira Nagar wala makaan available hai?'); // ref tag stripped
    expect(String(firstCall.messages[0]!.content)).toContain('BP-002 · Indira Nagar House');
    expect(String(firstCall.messages[0]!.content)).toContain('pehli reply');
    expect(firstCall.tools!.map((t) => t.name)).toEqual(['search_listings', 'get_listing', 'send_listing_media', 'save_lead_details', 'save_seller_property', 'request_handoff']);
    const lead = await app.leads.open(buyer);
    expect(lead).toMatchObject({ channel: 'fb', listingRef: 'BP-002' });

    // Buyer gives name, budget and site visit → rules qualify → handoff
    groq.push(
      call('save_lead_details', { name: 'Amit', budget: '1.4 crore', wantsSiteVisit: true }),
      (input) => {
        expect(String(input.messages.at(-1)!.content)).toContain('"handedOff":true');
        return say('Dhanyavaad Amit ji! Rajaram ji jald hi isi number par call karenge.');
      },
    );
    await send(buyer, { text: 'Main Amit, budget 1.4 crore tak hai, Sunday ko dekhne aa sakta hoon' });

    expect(wa.textsTo(buyer).slice(-2)).toEqual(['Dhanyavaad Amit ji! Rajaram ji jald hi isi number par call karenge.', '[contact]']);
    expect(state.data.meta!.mode).toBe('human');
    expect((await app.leads.get(lead.id))!).toMatchObject({ status: 'handed_off', name: 'Amit', budgetInr: 14_000_000, wantsSiteVisit: true });
    const alert = wa.templates.find((t) => t.to === OWNER)!;
    expect(alert.name).toBe('owner_alert');
    expect(alert.params[0]).toContain('Serious buyer');
    expect(alert.params[0]).toContain('Amit');
    expect(alert.params[0]).toContain('BP-002');

    // Human mode: the bot stays quiet but keeps the history
    const sentBefore = wa.sent.length;
    await send(buyer, { text: 'Kitne baje aaun?' });
    expect(wa.sent.length).toBe(sentBefore);
    expect(state.data.history.at(-1)).toMatchObject({ role: 'user', text: 'Kitne baje aaun?' });
  });

  it('goes quiet when Rajaram ji replies himself from the Business app', async () => {
    const { wa, engine, state, clock, send } = setup();
    const buyer = '919822222222';
    await engine.ingest({ kind: 'echo', id: 'echo1', to: buyer, at: clock.t, type: 'text', text: 'Kal 11 baje aa jaiye' });
    expect(state.data.meta).toMatchObject({ mode: 'human', role: 'buyer' });
    await send(buyer, { text: 'Theek hai' });
    expect(wa.textsTo(buyer)).toEqual([]);
  });

  it('transcribes buyer voice notes', async () => {
    const { wa, groq, send } = setup();
    const buyer = '919833333333';
    wa.files.set('voice1', { body: new ArrayBuffer(8), mime: 'audio/ogg' });
    groq.transcripts.push('Atarra mein 20 lakh tak ka plot chahiye');
    groq.push(say('Ji, Atarra mein dekhte hain.'));
    await send(buyer, { type: 'audio', media: { id: 'voice1', mime: 'audio/ogg', voice: true } });
    expect(groq.calls[0]!.messages.at(-1)!.content).toBe('🎤 Atarra mein 20 lakh tak ka plot chahiye');
    expect(wa.textsTo(buyer)).toEqual(['Ji, Atarra mein dekhte hain.']);
  });

  it('handles STOP without the AI', async () => {
    const { app, wa, groq, send } = setup();
    const buyer = '919844444444';
    await send(buyer, { text: 'STOP' });
    expect(groq.calls).toHaveLength(0);
    expect(wa.textsTo(buyer)[0]).toContain('promotional message nahi');
    expect((await app.leads.contact(buyer))?.stopped).toBe(true);
  });

  it('retries when the free AI tier is busy, then falls back politely and alerts the owner', async () => {
    const { wa, groq, state, engine, clock, settle } = setup();
    const buyer = '919855555555';
    for (let i = 0; i < 4; i++) groq.push(new ProviderError('rate limited', 429, 10_000));
    await engine.ingest(msg(buyer, { text: 'Plot chahiye' }, clock.t));
    for (let i = 0; i < 3; i++) {
      clock.advance(11_000);
      const r = await engine.run();
      expect(r.retryAt).toBeGreaterThan(clock.t);
      expect(state.data.pending).toHaveLength(1);
    }
    clock.advance(11_000);
    expect(await engine.run()).toEqual({});
    await settle();
    expect(wa.textsTo(buyer)).toEqual(['Namaste 🙏 Rajaram ji jald hi aapko reply karenge.']);
    expect(wa.templates.at(-1)!.params[0]).toContain('AI busy');
    expect(state.data.pending).toEqual([]);
    expect(state.data.meta!.mode).toBe('human');
  });
});

describe('owner conversation', () => {
  it('turns photos + a voice note into a draft, and publishes it on Haan', async () => {
    const { app, wa, groq, state, engine, clock, send } = setup();
    wa.files.set('img1', { body: new Uint8Array([1]).buffer as ArrayBuffer, mime: 'image/jpeg' });
    wa.files.set('img2', { body: new Uint8Array([2]).buffer as ArrayBuffer, mime: 'image/jpeg' });
    wa.files.set('aud1', { body: new ArrayBuffer(8), mime: 'audio/ogg' });

    await engine.ingest(msg(OWNER, { type: 'image', media: { id: 'img1', mime: 'image/jpeg' } }, clock.t));
    await send(OWNER, { type: 'image', media: { id: 'img2', mime: 'image/jpeg' } });
    expect(wa.textsTo(OWNER).at(-1)).toContain('📸 2 photo/video mil gayi');
    expect(state.data.meta).toMatchObject({ role: 'owner' });
    expect(state.data.meta!.recentMedia).toHaveLength(2);

    groq.transcripts.push('Atarra road pe naya plot add karo, 1200 rupaye foot, 1000 square feet');
    groq.push(
      call('create_listing_draft', { type: 'plot', title: 'Atarra Road Plot', locality: 'Atarra Road, Atarra', priceInr: 1200, priceUnit: 'per_sqft', sizeSqft: 1000 }),
      say('Draft ban gaya. Neeche Haan dabayein toh live ho jayega.'),
    );
    await send(OWNER, { type: 'audio', media: { id: 'aud1', mime: 'audio/ogg', voice: true } });

    expect(groq.calls.at(-2)!.messages.at(-1)!.content).toBe('🎤 Atarra road pe naya plot add karo, 1200 rupaye foot, 1000 square feet');
    const draft = (await app.listings.resolve('Atarra Road Plot'))!;
    expect(draft).toMatchObject({ status: 'draft', areaSlug: 'atarra', priceInr: 1200, priceUnit: 'per_sqft' });
    expect(draft.media.map((m) => m.url.includes('/media/wa/'))).toEqual([true, true]);
    expect(state.data.meta!.recentMedia).toEqual([]);

    const confirm = wa.sent.at(-1)!.msg;
    expect(confirm.kind).toBe('buttons');
    if (confirm.kind !== 'buttons') throw new Error('expected buttons');
    expect(confirm.body).toContain(`${draft.ref} ko website par LIVE karna`);

    const tap = await send(OWNER, { type: 'button', buttonId: confirm.buttons[0]!.id, text: 'Haan ✅' });
    expect(tap.runAt).toBeDefined();
    expect((await app.listings.get(draft.ref))!.status).toBe('live');
    const texts = wa.textsTo(OWNER);
    expect(texts.some((t) => t.includes(`✅ ${draft.ref} live ho gaya`))).toBe(true);
    // Going live also proposes a paid ad, which waits for its own Haan/Nahi (paid pipeline, test mode here).
    expect(texts.at(-1)).toContain(`📣 ${draft.ref} Atarra Road Plot ka WhatsApp ad`);
    expect(state.data.meta!.pendingActions).toEqual([]);
  });

  it('accepts a typed "haan" for the only pending action', async () => {
    const { app, wa, groq, send } = setup();
    groq.push(call('change_listing_status', { listing: 'medical line wala plot', action: 'sold' }), say('Confirm karein, neeche Haan dabayein.'));
    await send(OWNER, { text: 'Medical line wala plot bik gaya' });
    expect((await app.listings.get('BP-001'))!.status).toBe('live'); // nothing happens before confirmation
    await send(OWNER, { text: 'haan' });
    expect((await app.listings.get('BP-001'))!.status).toBe('sold');
    expect(wa.textsTo(OWNER).at(-1)).toContain('BP-001 SOLD');
    // The "haan" did not need the AI (the only other call is the "sold" post caption, which asks for JSON)
    expect(groq.calls.filter((c) => !c.json)).toHaveLength(2);
  });
});
