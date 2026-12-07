/**
 * The conversation engine for one chat. It runs inside that chat's Durable Object, so messages from
 * one person are handled one batch at a time and in order.
 *
 * ingest(): store the message and say when to reply (a short debounce lets people finish typing).
 * run():    turn the batch into text (voice notes transcribed), then hand it to the owner or buyer agent.
 */
import type { App } from '../../app';
import { rules } from '../../core/config';
import { parseRefTag, stripRefTag, type Channel } from '../../core/refcode';
import { runBuyerTurn } from '../buyer-agent';
import { LlmUnavailableError } from '../llm-gateway';
import { describeAction, executeOwnerAction, runOwnerTurn, type PendingAction } from '../owner-agent';
import type { ConvMeta, ConversationState, HistoryItem } from './state';
import type { EchoMessage, InboundMessage, Outbound } from './types';

const HOUR = 3_600_000;
const MAX_WAIT_MS = 15_000; // never wait longer than this for someone to stop typing
const MAX_LLM_RETRIES = 3;
const MEDIA_TTL_MS = 6 * HOUR;
const ACTION_TTL_MS = 24 * HOUR;
const TEXT_CONFIRM_MS = 30 * 60_000;

const YES = /^\s*(haan|haa|ha|han|yes|ok|okay|ji|ji haan|kar do|confirm|हाँ|हां|जी)\s*[.!]*\s*$/i;
const NO = /^\s*(nahi|nahin|na|no|cancel|mat karo|रहने दो|नहीं)\s*[.!]*\s*$/i;
const STOP = /^\s*(stop|unsubscribe|band karo|बंद करो)\s*[.!]*\s*$/i;
const START = /^\s*(start|chalu karo|चालू करो)\s*[.!]*\s*$/i;

const VOCAB_HINT = 'Banda, Atarra, Naraini, Baberu, Tindwari, Karwi, Chitrakoot, Mataundh, Medical Line, Indira Nagar, plot, makaan, registry, bainama, lakh, crore, BP-001';

export class ConversationEngine {
  constructor(
    private app: App,
    private state: ConversationState,
  ) {}

  private now(): number {
    return this.app.now().getTime();
  }

  // ── Ingest ────────────────────────────────────────────────────────────────

  async ingest(ev: InboundMessage | EchoMessage): Promise<{ runAt?: number }> {
    const s = await this.state.load();
    if (s.seen.includes(ev.id)) return {}; // WhatsApp retries webhooks; never handle a message twice
    const seen = [...s.seen, ev.id].slice(-100);
    const meta = s.meta ?? this.newMeta(ev.kind === 'message' ? ev.from : ev.to);
    const now = this.now();

    if (ev.kind === 'echo') {
      // Rajaram ji replied himself from the Business app: keep it in context and let him lead.
      const history = this.trim([...s.history, { role: 'assistant', text: ev.text ?? `[${ev.type}]`, at: ev.at, by: 'owner' }]);
      meta.mode = 'human';
      meta.humanUntil = Math.max(meta.humanUntil ?? 0, now + rules.handoff.echoPauseHours * HOUR);
      await this.state.save({ meta, history, seen });
      return {};
    }

    if (ev.profileName) meta.profileName = ev.profileName;
    meta.firstPendingAt ??= now;
    await this.state.save({ meta, pending: [...s.pending, ev], seen });
    if (ev.type === 'button') return { runAt: now };
    return { runAt: Math.min(meta.firstPendingAt + MAX_WAIT_MS, now + rules.conversation.debounceMs) };
  }

  async setMode(phone: string, mode: 'bot' | 'human', hours?: number): Promise<void> {
    await this.updateMeta(phone, (m) => {
      m.mode = mode;
      m.humanUntil = mode === 'human' ? this.now() + (hours ?? rules.handoff.humanModeHours) * HOUR : undefined;
    });
  }

  // ── Run ───────────────────────────────────────────────────────────────────

  async run(): Promise<{ retryAt?: number }> {
    const s = await this.state.load();
    if (!s.meta || !s.pending.length) return {};
    const batch = [...s.pending].sort((a, b) => a.at - b.at);
    const meta = { ...s.meta, firstPendingAt: undefined };
    await this.state.save({ meta, pending: [] });

    try {
      if (meta.role === 'owner') await this.runOwner(meta, batch, s.history);
      else await this.runBuyer(meta, batch, s.history);
      if (meta.llmRetries) await this.updateMeta(meta.phone, (m) => (m.llmRetries = 0));
      return {};
    } catch (err) {
      if (err instanceof LlmUnavailableError && meta.llmRetries < MAX_LLM_RETRIES) {
        // Free-tier limits are usually short: put the batch back and try again soon.
        const latest = await this.state.load();
        await this.state.save({
          meta: { ...(latest.meta ?? meta), llmRetries: meta.llmRetries + 1 },
          pending: [...batch, ...latest.pending.filter((p) => !batch.some((b) => b.id === p.id))],
        });
        return { retryAt: this.now() + Math.min(Math.max(err.retryAfterMs, 5_000), 60_000) };
      }
      console.error(`conversation ${meta.phone} failed`, err);
      await this.fallback(meta, batch, err);
      return {};
    }
  }

  // ── Buyers ────────────────────────────────────────────────────────────────

  private async runBuyer(meta: ConvMeta, batch: InboundMessage[], history: HistoryItem[]): Promise<void> {
    const { app } = this;
    const phone = meta.phone;
    await app.wa.markRead(batch.at(-1)!.id, true);
    await app.leads.touchInbound(phone, meta.profileName);
    const userText = await this.batchText(batch, meta);

    if (STOP.test(userText)) {
      await app.leads.stop(phone);
      return this.reply(phone, userText, [{ kind: 'text', body: 'Theek hai 🙏 Ab aapko koi promotional message nahi aayega. Dobara chalu karne ke liye START likhein.' }]);
    }
    if (START.test(userText)) {
      await app.leads.start(phone);
      return this.reply(phone, userText, [{ kind: 'text', body: 'Swagat hai 🙏 Batayein, kaisi property dhundh rahe hain?' }]);
    }

    // Rajaram ji is handling this chat: record, stay quiet.
    if (meta.mode === 'human' && (meta.humanUntil ?? Infinity) > this.now()) {
      await this.appendHistory([{ role: 'user', text: userText, at: this.now() }]);
      return;
    }
    if (meta.mode === 'human') await this.updateMeta(phone, (m) => ((m.mode = 'bot'), (m.humanUntil = undefined)));

    const lead = await app.leads.open(phone, await this.origin(batch));
    const out = await runBuyerTurn(app, {
      phone,
      profileName: meta.profileName,
      lead,
      history: this.llmHistory(history),
      userText: stripRefTag(userText) || userText,
      firstReply: !history.some((h) => h.role === 'assistant' && h.by !== 'owner'),
    });

    const reply = out.reply || (out.handedOff ? 'Dhanyavaad 🙏 Rajaram ji jald hi aapse isi number par baat karenge.' : 'Ji, batayein main kaise madad karun? 🙏');
    const messages: Outbound[] = [{ kind: 'text', body: reply }, ...out.media];
    if (out.handedOff && lead.status !== 'handed_off') {
      messages.push(app.messaging.businessContact());
      await this.setMode(phone, 'human');
    }
    await this.reply(phone, userText, messages);
  }

  /**
   * Where the lead came from: a ref tag in the first message, or a Click-to-WhatsApp ad referral
   * (our own ads map back to their listing).
   */
  private async origin(batch: InboundMessage[]): Promise<{ channel?: Channel; listingRef?: string; adId?: string; ctwaClid?: string }> {
    const tag = parseRefTag(batch.find((m) => m.text)?.text ?? '');
    const referral = batch.find((m) => m.referral)?.referral;
    if (!referral) return { channel: tag.channel, listingRef: tag.listingRef };
    const viaInstagram = referral.sourceUrl?.includes('instagram.com');
    const fromAd = referral.sourceType === 'ad' && referral.sourceId ? await this.app.ads.listingForAd(referral.sourceId) : null;
    return {
      channel: referral.sourceType === 'ad' ? 'ad' : viaInstagram ? 'ig' : 'fb',
      listingRef: tag.listingRef ?? fromAd ?? undefined,
      adId: referral.sourceId,
      ctwaClid: referral.ctwaClid,
    };
  }

  // ── Owner ─────────────────────────────────────────────────────────────────

  private async runOwner(meta: ConvMeta, batch: InboundMessage[], history: HistoryItem[]): Promise<void> {
    const { app } = this;
    const phone = meta.phone;
    await app.wa.markRead(batch.at(-1)!.id, true);
    await app.leads.touchInbound(phone, meta.profileName); // keeps the free 24-hour window open for alerts

    const now = this.now();
    let actions = meta.pendingActions.filter((a) => now - a.at < ACTION_TTL_MS);
    const out: Outbound[] = [];

    // 1. Taps on Haan/Nahi buttons.
    const rest: InboundMessage[] = [];
    for (const m of batch) {
      const approval = /^apr:([\w-]+):(yes|no)$/.exec(m.buttonId ?? '');
      if (approval) {
        const { approval: a, changed } = await app.approvals.decide(approval[1]!, approval[2] === 'yes', phone);
        out.push({ kind: 'text', body: !a ? 'Yeh request nahi mili.' : !changed ? `Iska faisla pehle hi ho chuka hai (${a.status}).` : approval[2] === 'yes' ? `✅ Approved: ${a.summary}` : `❌ Mana kar diya: ${a.summary}` });
        continue;
      }
      const tap = /^act:([\w-]+):(yes|no)$/.exec(m.buttonId ?? '');
      if (!tap) {
        rest.push(m);
        continue;
      }
      const action = actions.find((a) => a.id === tap[1]);
      actions = actions.filter((a) => a.id !== tap[1]);
      out.push({ kind: 'text', body: action ? await this.decide(action, tap[2] === 'yes') : 'Yeh request purani ho gayi hai, dobara bolein.' });
    }

    // 2. A plain "haan"/"nahi" answers the only recent pending action.
    const userText = rest.length ? await this.batchText(rest, meta) : '';
    const fresh = actions.filter((a) => now - a.at < TEXT_CONFIRM_MS);
    if (userText && fresh.length === 1 && (YES.test(userText) || NO.test(userText))) {
      const action = fresh[0]!;
      actions = actions.filter((a) => a.id !== action.id);
      out.push({ kind: 'text', body: await this.decide(action, YES.test(userText)) });
      await this.saveOwnerMeta(phone, actions);
      return this.reply(phone, userText, out);
    }

    const latest = (await this.state.load()).meta ?? meta;
    const media = latest.recentMedia.filter((m) => now - m.at < MEDIA_TTL_MS);
    const onlyMedia = rest.length > 0 && rest.every((m) => m.type === 'image' || m.type === 'video') && !rest.some((m) => m.text);
    if (onlyMedia) {
      // Photos without words: wait for him to say what they are for.
      out.push({ kind: 'text', body: `📸 ${media.length} photo/video mil gayi. Kis property ki hain? Nayi property ho toh uski details bolein ya likhein.` });
      await this.saveOwnerMeta(phone, actions);
      return this.reply(phone, '[photos]', out);
    }

    if (userText) {
      const turn = await runOwnerTurn(app, { history: this.llmHistory(history), userText, recentMedia: media, pendingActions: actions });
      out.push({ kind: 'text', body: turn.reply || 'Ji 🙏' });
      for (const a of turn.newActions) {
        out.push({
          kind: 'buttons',
          body: `Confirm karein: ${describeAction(a)}?`,
          buttons: [
            { id: `act:${a.id}:yes`, title: 'Haan ✅' },
            { id: `act:${a.id}:no`, title: 'Nahi ❌' },
          ],
        });
      }
      actions = [...actions, ...turn.newActions];
      await this.saveOwnerMeta(phone, actions, turn.mediaUsed ? [] : undefined);
      return this.reply(phone, userText, out);
    }

    await this.saveOwnerMeta(phone, actions);
    if (out.length) await this.reply(phone, '[button]', out);
  }

  private async decide(action: PendingAction, yes: boolean): Promise<string> {
    if (!yes) return `Theek hai, ${action.ref} mein kuch nahi badla.`;
    try {
      return await executeOwnerAction(this.app, action);
    } catch (err) {
      return `⚠️ ${action.ref}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private async saveOwnerMeta(phone: string, actions: PendingAction[], recentMedia?: ConvMeta['recentMedia']): Promise<void> {
    await this.updateMeta(phone, (m) => {
      m.pendingActions = actions;
      m.recentMedia = (recentMedia ?? m.recentMedia).filter((x) => this.now() - x.at < MEDIA_TTL_MS);
    });
  }

  // ── Shared ────────────────────────────────────────────────────────────────

  /** One text for the whole batch. Voice notes are transcribed; the owner's photos are stored for listings. */
  private async batchText(batch: InboundMessage[], meta: ConvMeta): Promise<string> {
    const parts: string[] = [];
    for (const m of batch) {
      switch (m.type) {
        case 'text':
        case 'button':
          if (m.text) parts.push(m.text);
          break;
        case 'audio': {
          if (!m.media) break;
          const audio = await this.app.wa.download(m.media.id);
          const t = await this.app.llm.transcribe({ audio: audio.body, mime: audio.mime, language: 'hi', prompt: VOCAB_HINT });
          parts.push(`🎤 ${t.text}`);
          break;
        }
        case 'image':
        case 'video': {
          if (meta.role === 'owner' && m.media) {
            const stored = await this.app.media.ingest(this.app.wa, m.media.id, 'wa');
            await this.updateMeta(meta.phone, (x) => {
              x.recentMedia = [...x.recentMedia, { url: stored.url, kind: m.type === 'video' ? ('video' as const) : ('image' as const), at: this.now() }].slice(-20);
            });
          }
          parts.push(`[${m.type === 'video' ? 'video' : 'photo'} bheji]${m.text ? ` ${m.text}` : ''}`);
          break;
        }
        case 'document':
          parts.push(`[document: ${m.media?.filename ?? 'file'}]${m.text ? ` ${m.text}` : ''}`);
          break;
        case 'location':
          if (m.location) parts.push(`[location: ${[m.location.name, m.location.address].filter(Boolean).join(', ') || `${m.location.lat},${m.location.lng}`}]`);
          break;
        case 'contacts':
          parts.push(`[contact: ${m.text ?? ''}]`);
          break;
        default:
          parts.push('[message type not supported]');
      }
    }
    return parts.join('\n').trim();
  }

  private async reply(phone: string, userText: string, messages: Outbound[]): Promise<void> {
    await this.app.messaging.sendAll(phone, messages);
    const said = messages.map((m) => (m.kind === 'text' || m.kind === 'buttons' ? m.body : m.kind === 'contact' ? '[contact card]' : `[${m.kind}]`)).join('\n');
    await this.appendHistory([
      { role: 'user', text: userText, at: this.now() },
      { role: 'assistant', text: said, at: this.now(), by: 'bot' },
    ]);
  }

  /** When the AI is down for too long or something breaks: be polite to buyers and tell the owner. */
  private async fallback(meta: ConvMeta, batch: InboundMessage[], err: unknown): Promise<void> {
    const preview = batch.map((m) => m.text ?? `[${m.type}]`).join(' / ').slice(0, 300);
    try {
      if (meta.role === 'owner') {
        await this.app.messaging.send(meta.phone, { kind: 'text', body: '⚠️ AI abhi busy hai, 1-2 minute baad dobara bhejiye.' });
        return;
      }
      await this.app.messaging.send(meta.phone, { kind: 'text', body: 'Namaste 🙏 Rajaram ji jald hi aapko reply karenge.' });
      await this.setMode(meta.phone, 'human', 12);
      await this.app.messaging.notifyOwners(`⚠️ Bot reply nahi kar paya (${err instanceof LlmUnavailableError ? 'AI busy' : 'error'}). +${meta.phone} ne likha: "${preview}". Aap khud reply karein.`);
    } catch (e) {
      console.error('fallback failed', e);
    }
  }

  private llmHistory(history: HistoryItem[]): { role: 'user' | 'assistant'; text: string }[] {
    return history.slice(-rules.conversation.historyTurns).map((h) => ({ role: h.role, text: h.by === 'owner' ? `(Rajaram ji ne khud likha) ${h.text}` : h.text }));
  }

  private trim(history: HistoryItem[]): HistoryItem[] {
    return history.slice(-rules.conversation.historyTurns * 2);
  }

  private async appendHistory(items: HistoryItem[]): Promise<void> {
    const s = await this.state.load();
    await this.state.save({ history: this.trim([...s.history, ...items]) });
  }

  private async updateMeta(phone: string, fn: (m: ConvMeta) => void): Promise<void> {
    const s = await this.state.load();
    const meta = s.meta ?? this.newMeta(phone);
    fn(meta);
    await this.state.save({ meta });
  }

  private newMeta(phone: string): ConvMeta {
    return {
      phone,
      role: this.app.messaging.isOwner(phone) ? 'owner' : 'buyer',
      mode: 'bot',
      llmRetries: 0,
      recentMedia: [],
      pendingActions: [],
    };
  }
}
