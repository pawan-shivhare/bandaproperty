import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildFfmpegArgs, clampRanges } from '../scripts/shorts/ffmpeg-args.mjs';
import { buildRouter, createApp, type App } from '../src/app';
import { DAILY_CRON, runCron } from '../src/index';
import { GitHubDispatcher } from '../src/integrations/github-dispatch';
import { FacebookPagePublisher, InstagramPublisher, MetaGraph } from '../src/integrations/meta-graph';
import { YouTubePublisher } from '../src/integrations/youtube';
import type { Provider, ProviderChatInput, ProviderChatOutput, ProviderTranscribeInput, ProviderTranscribeOutput, Word } from '../src/services/llm-gateway';
import { OpenAICompatibleProvider } from '../src/services/llm-gateway/providers/openai-compatible';
import { ConversationEngine } from '../src/services/messaging/engine';
import { MemoryState } from '../src/services/messaging/state';
import { assText, assTime, buildAss, chunkCaptions, cleanRanges, remapWords, snapToWords, type RenderPort } from '../src/services/shorts';
import type { PublishInput, Publisher } from '../src/services/social';
import { call, Clock, FakeWhatsApp, msg, say } from './helpers';

const OWNER = '919999999999';
const MIN = 60_000;

const w = (word: string, start: number, end: number): Word => ({ word, start, end });

describe('short plan helpers', () => {
  it('cleans, snaps and caps the kept ranges', () => {
    expect(cleanRanges([{ from: 30, to: 50 }, { from: -2, to: 5 }, { from: 4, to: 9 }, { from: 20, to: 20.5 }], 40, 45)).toEqual([
      { from: 0, to: 9 },
      { from: 30, to: 40 },
    ]);
    expect(cleanRanges([{ from: 0, to: 30 }, { from: 40, to: 70 }], undefined, 45)).toEqual([
      { from: 0, to: 30 },
      { from: 40, to: 55 },
    ]);
    const words = [w('ek', 0.9, 1.3), w('do', 1.4, 1.8), w('teen', 5.8, 6.4)];
    expect(snapToWords([{ from: 1.1, to: 6.1 }], words)).toEqual([{ from: 0.8, to: 6.55 }]);
  });

  it('moves words onto the new timeline and groups them into short captions', () => {
    const words = [w('यह', 0.5, 0.8), w('प्लॉट', 0.9, 1.4), w('skip', 3, 3.5), w('pakki', 10.2, 10.6), w('sadak', 10.7, 11.1), w('aur', 11.2, 11.4), w('bijli', 11.5, 11.9), w('available', 12, 12.6)];
    const moved = remapWords(words, [
      { from: 0, to: 2 },
      { from: 10, to: 13 },
    ]);
    expect(moved.map((x) => x.word)).toEqual(['यह', 'प्लॉट', 'pakki', 'sadak', 'aur', 'bijli', 'available']);
    expect(moved[2]).toEqual({ word: 'pakki', start: 2.2, end: 2.6, part: 1 });
    const caps = chunkCaptions(moved);
    expect(caps.map((c) => c.text)).toEqual(['यह प्लॉट', 'pakki sadak aur bijli', 'available']);
    expect(caps[0]!.end).toBeLessThanOrEqual(caps[1]!.start);
    expect(caps.every((c) => c.end - c.start >= 0.5)).toBe(true);
  });

  it('builds an ASS file with hook, captions, price bar and end card', () => {
    expect(assTime(65.456)).toBe('0:01:05.46');
    expect(assText('Naya {\\b1}ghar 🔥\nBanda')).toBe('Naya b1ghar \\NBanda');
    const ass = buildAss({ hook: 'Corner plot 🏡', captions: [{ start: 0.5, end: 1.5, text: 'यह प्लॉट' }], info: '₹45 Lakh · Banda', endCard: 'WhatsApp +91 79857 20515\nBP-001', total: 20 });
    expect(ass).toContain('PlayResX: 1080');
    expect(ass).toContain('Dialogue: 0,0:00:00.00,0:00:02.80,Hook,,0,0,0,,Corner plot');
    expect(ass).toContain('Dialogue: 0,0:00:00.50,0:00:01.50,Caption,,0,0,0,,यह प्लॉट');
    expect(ass).toContain('Dialogue: 0,0:00:00.00,0:00:20.00,Info,,0,0,0,,₹45 Lakh · Banda');
    expect(ass).toContain('Dialogue: 0,0:00:17.00,0:00:20.00,End,,0,0,0,,WhatsApp +91 79857 20515\\NBP-001');
  });

  it('builds the ffmpeg command, with a silent track when the clip has no sound', () => {
    expect(clampRanges([{ from: 0, to: 10 }, { from: 11.8, to: 20 }], 12)).toEqual([{ from: 0, to: 10 }]);
    const withAudio = buildFfmpegArgs({ input: 'in.mp4', output: 'out.mp4', assPath: '/tmp/x/subs.ass', keep: [{ from: 0, to: 3 }, { from: 5, to: 9 }], hasAudio: true });
    const graph = withAudio[withAudio.indexOf('-filter_complex') + 1]!;
    expect(graph).toContain('[0:v]trim=start=5:end=9,setpts=PTS-STARTPTS[v1]');
    expect(graph).toContain('[v0][a0][v1][a1]concat=n=2:v=1:a=1[vc][ac]');
    expect(graph).toContain('ass=/tmp/x/subs.ass');
    expect(withAudio).not.toContain('anullsrc=r=44100:cl=stereo');
    const silent = buildFfmpegArgs({ input: 'in.mp4', output: 'out.mp4', assPath: '/tmp/x/subs.ass', keep: [{ from: 0, to: 3 }], hasAudio: false });
    expect(silent).toContain('anullsrc=r=44100:cl=stereo');
    expect(silent[silent.indexOf('-filter_complex') + 1]).toContain('[1:a]atrim=start=0:end=3.000');
    expect(() => buildFfmpegArgs({ input: 'a', output: 'b', assPath: "/tmp/it's:bad.ass", keep: [{ from: 0, to: 1 }], hasAudio: true })).toThrow('unsafe');
  });
});

// ── The pipeline ──────────────────────────────────────────────────────────────

const WORDS = [
  w('नमस्ते', 0.4, 0.9), w('यह', 1.0, 1.2), w('प्लॉट', 1.25, 1.7), w('civil', 1.8, 2.2), w('lines', 2.3, 2.7), w('mein', 2.8, 3.1), w('hai', 3.2, 3.5),
  w('umm', 6.0, 6.4), w('ruko', 6.5, 7.0),
  w('pakki', 12.2, 12.6), w('sadak', 12.7, 13.1), w('aur', 13.2, 13.4), w('bijli', 13.5, 13.9), w('hai', 14.0, 14.2), w('corner', 18.0, 18.5), w('plot', 18.6, 19.0), w('hai', 19.1, 19.4),
];

/** Speech-to-text with word timings, the edit plan for shorts, and plain captions for everything else. */
class VideoAI implements Provider {
  chats: ProviderChatInput[] = [];
  transcribes: ProviderTranscribeInput[] = [];
  transcript: ProviderTranscribeOutput | Error = {
    text: WORDS.map((x) => x.word).join(' '),
    words: WORDS,
    segments: [
      { start: 0.4, end: 3.5, text: 'नमस्ते यह प्लॉट civil lines mein hai' },
      { start: 6.0, end: 7.0, text: 'umm ruko' },
      { start: 12.2, end: 14.2, text: 'pakki sadak aur bijli hai' },
      { start: 18.0, end: 19.4, text: 'corner plot hai' },
    ],
    duration: 24,
  };
  edit = { keep: [{ from: 0.4, to: 3.5 }, { from: 12.2, to: 19.4 }, { from: 30, to: 40 }], hook: 'Civil Lines ka corner plot ₹40 lakh', title: 'Civil Lines mein corner plot | Banda', body: 'Pakki sadak, bijli.\nSirf 40 lakh!', hashtags: ['CivilLines'] };
  script: ProviderChatOutput[] = [];
  async chat(input: ProviderChatInput): Promise<ProviderChatOutput> {
    this.chats.push(input);
    const system = String(input.messages[0]?.content ?? '');
    if (system.includes('walkthrough video')) return say(JSON.stringify(this.edit));
    if (!input.json && this.script.length) return this.script.shift()!;
    return say(JSON.stringify({ hook: 'Naya ghar', body: 'Achhi jagah.', hashtags: [] }));
  }
  async transcribe(input: ProviderTranscribeInput): Promise<ProviderTranscribeOutput> {
    this.transcribes.push(input);
    if (this.transcript instanceof Error) throw this.transcript;
    return this.transcript;
  }
}

class FakeRenderer implements RenderPort {
  jobs: { id: string; jobUrl: string; token: string }[] = [];
  async dispatch(job: { id: string; jobUrl: string; token: string }) {
    this.jobs.push(job);
  }
}

class VideoPublisher implements Publisher {
  posts: PublishInput[] = [];
  constructor(readonly platform: 'facebook' | 'instagram' | 'youtube') {}
  async publish(input: PublishInput) {
    this.posts.push(input);
    return { id: `${this.platform}_${this.posts.length}` };
  }
}

function setup(opts: { renderer?: FakeRenderer | null } = {}) {
  const pending: Promise<unknown>[] = [];
  const wa = new FakeWhatsApp();
  const ai = new VideoAI();
  const renderer = opts.renderer === undefined ? new FakeRenderer() : opts.renderer;
  const pubs = { facebook: new VideoPublisher('facebook'), instagram: new VideoPublisher('instagram'), youtube: new VideoPublisher('youtube') };
  const clock = new Clock(Date.parse('2026-12-10T06:00:00Z')); // 11:30 IST, inside posting hours
  const app = createApp(env, {
    defer: (p) => pending.push(p.catch(() => {})),
    now: clock.now,
    wa,
    llmProviders: { groq: ai },
    publishers: pubs,
    adsPort: null,
    renderer,
    dryRun: false,
    conversations: { setMode: async () => {} },
  });
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  return { app, wa, ai, renderer: renderer!, pubs, clock, settle };
}

const router = buildRouter();
async function route(app: App, method: string, url: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(url, { method, ...init });
  const m = router.match(method, new URL(url).pathname);
  if (!m) throw new Error(`no route for ${method} ${url}`);
  return m.handler(req, m.params, { app });
}

async function liveWithVideo(app: App, title = 'Civil Lines Plot') {
  const video = await app.media.put('wa', new Uint8Array(2048).buffer as ArrayBuffer, 'video/mp4');
  const { listing } = await app.listings.createDraft(
    { type: 'plot', title, locality: 'Civil Lines, Banda', priceInr: 4_500_000, sizeSqft: 1500 },
    [
      { url: '/media/wa/2026/12/front.jpg', kind: 'image' },
      { url: video.url, kind: 'video' },
    ],
  );
  await app.listings.publish(listing.ref);
  return { ref: listing.ref, videoUrl: video.url };
}

beforeEach(async () => {
  await env.DB.exec(`DELETE FROM shorts; DELETE FROM social_posts; DELETE FROM approvals;`);
});

describe('shorts pipeline', () => {
  it('cuts a walkthrough into a captioned short, renders it via the job API, and posts it after Haan', async () => {
    const { app, wa, ai, renderer, pubs, clock, settle } = setup();
    await app.leads.touchInbound(OWNER);
    const { ref, videoUrl } = await liveWithVideo(app);
    await settle();

    // Speech-to-text got the video, in Hindi, with word timings
    expect(ai.transcribes).toHaveLength(1);
    expect(ai.transcribes[0]).toMatchObject({ mime: 'video/mp4', language: 'hi', timestamps: true });
    const [short] = await app.shorts.forListing(ref);
    expect(short).toMatchObject({ status: 'rendering', sourceUrl: videoUrl, attempts: 1 });
    const plan = short!.plan!;
    // The AI's cut, snapped to words, without the "umm ruko" part and without the range past the end
    expect(plan.keep).toEqual([
      { from: 0.3, to: 3.65 },
      { from: 12.1, to: 19.55 },
    ]);
    expect(plan.total).toBe(10.8);
    expect(plan.transcribed).toBe(true);
    expect(plan.hook).toBe(''); // the hook stated a price, so it was dropped...
    expect(plan.ass).toContain(',Hook,,0,0,0,,Civil Lines Plot'); // ...and the title is used on screen instead
    expect(plan.body).toBe('Pakki sadak, bijli.');
    expect(plan.ass).toContain(',Info,,0,0,0,,₹45 Lakh · Civil Lines, Banda');
    expect(plan.ass).toContain('WhatsApp +91 00000 00000\\NMessage mein');
    // Captions follow the speech and never run across a cut
    expect(plan.ass).toContain(',Caption,,0,0,0,,lines mein hai\n');
    expect(plan.ass).toContain(',Caption,,0,0,0,,pakki sadak aur bijli\n');
    expect(plan.ass).not.toContain('umm');

    // The renderer fetches the job with its token
    const [job] = renderer.jobs;
    expect(job!.jobUrl).toBe(`https://test.bandaproperty.local/internal/shorts/${short!.id}/job`);
    expect((await route(app, 'GET', job!.jobUrl, { headers: { authorization: 'Bearer nope' } })).status).toBe(403);
    const res = await route(app, 'GET', job!.jobUrl, { headers: { authorization: `Bearer ${job!.token}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sourceUrl: string; keep: unknown; ass: string; resultUrl: string };
    expect(body).toMatchObject({ sourceUrl: videoUrl, keep: plan.keep, resultUrl: `https://test.bandaproperty.local/internal/shorts/${short!.id}/result` });

    // ...and uploads the MP4 once
    const mp4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);
    const upload = () =>
      route(app, 'PUT', body.resultUrl, { headers: { authorization: `Bearer ${job!.token}`, 'content-type': 'video/mp4', 'content-length': String(mp4.byteLength) }, body: mp4 });
    expect((await upload()).status).toBe(200);
    expect((await upload()).status).toBe(403);
    await settle();

    // Preview to the owner, then Haan → posts on all three platforms
    const rendered = (await app.shorts.get(short!.id))!;
    expect(rendered.status).toBe('awaiting_approval');
    expect(rendered.outputUrl).toMatch(/^https:\/\/test\.bandaproperty\.local\/media\/shorts\//);
    expect(wa.sent.some((s) => s.to === OWNER && s.msg.kind === 'video')).toBe(true);
    const approval = (await app.approvals.pending()).find((a) => a.subjectId === short!.id)!;
    expect(approval.summary).toContain('11 second ka short');
    await app.approvals.decide(approval.id, true, OWNER);
    await settle();

    const posts = (await app.social.forListing(ref)).filter((p) => p.kind === 'short');
    expect(posts.map((p) => [p.platform, p.status])).toEqual([
      ['facebook', 'scheduled'],
      ['instagram', 'scheduled'],
      ['youtube', 'scheduled'],
    ]);
    const yt = posts.find((p) => p.platform === 'youtube')!;
    expect(yt.caption).toContain('#Shorts');
    expect(yt.caption).toContain('https://wa.me/910000000000?text=');
    expect(decodeURIComponent(yt.caption)).toContain(`[${ref} · yt]`);

    clock.advance(MIN);
    await app.social.publishDue(10);
    expect(pubs.youtube.posts).toHaveLength(1);
    expect(pubs.youtube.posts[0]).toMatchObject({ video: rendered.outputUrl, images: [], title: 'Civil Lines mein corner plot | Banda #Shorts' });
    expect(pubs.instagram.posts.find((p) => p.video)).toMatchObject({ video: rendered.outputUrl });
    expect(pubs.facebook.posts.find((p) => p.video)).toMatchObject({ video: rendered.outputUrl });

    // A listing without a video gets no short
    const { listing } = await app.listings.createDraft({ type: 'plot', title: 'Photo Wala Plot', locality: 'Atarra', priceInr: 900_000 }, [{ url: '/media/wa/x.jpg', kind: 'image' }]);
    await app.listings.publish(listing.ref);
    await settle();
    expect(await app.shorts.forListing(listing.ref)).toEqual([]);
  });

  it('still makes a short when speech-to-text is down, and waits for a manual render without GitHub', async () => {
    const { app, ai, settle } = setup({ renderer: null });
    ai.transcript = new Error('provider down');
    const { ref } = await liveWithVideo(app, 'Khamosh Video Plot');
    await settle();
    const [short] = await app.shorts.forListing(ref);
    expect(short).toMatchObject({ status: 'manual_render' });
    expect(short!.plan).toMatchObject({ keep: [{ from: 0, to: 45 }], captions: 0, transcribed: false, title: 'Khamosh Video Plot | Civil Lines, Banda' });
    expect(short!.plan!.ass).not.toContain(',End,'); // the length is unknown, so no end card
    expect(ai.chats.filter((c) => String(c.messages[0]?.content).includes('walkthrough video'))).toHaveLength(0);
  });

  it('re-dispatches a stuck render once, then gives up and tells the owner', async () => {
    const { app, wa, renderer, clock, settle } = setup();
    await app.leads.touchInbound(OWNER);
    const { ref } = await liveWithVideo(app, 'Atka Hua Plot');
    await settle();
    const [short] = await app.shorts.forListing(ref);
    const first = renderer.jobs[0]!;

    clock.advance(50 * MIN);
    await runCron(app, DAILY_CRON);
    expect(renderer.jobs).toHaveLength(2);
    expect((await app.shorts.get(short!.id))!).toMatchObject({ status: 'rendering', attempts: 2 });
    // The first token no longer works
    expect((await route(app, 'GET', first.jobUrl, { headers: { authorization: `Bearer ${first.token}` } })).status).toBe(403);
    expect((await route(app, 'GET', first.jobUrl, { headers: { authorization: `Bearer ${renderer.jobs[1]!.token}` } })).status).toBe(200);

    clock.advance(50 * MIN);
    await app.shorts.watchdog();
    expect((await app.shorts.get(short!.id))!).toMatchObject({ status: 'failed', error: 'render timed out' });
    expect(wa.textsTo(OWNER).at(-1)).toContain(`⚠️ ${ref} ka short nahi ban paya`);
  });

  it('records a failure the renderer reports', async () => {
    const { app, wa, renderer, settle } = setup();
    await app.leads.touchInbound(OWNER);
    const { ref } = await liveWithVideo(app, 'Toota Video Plot');
    await settle();
    const job = renderer.jobs[0]!;
    const failUrl = job.jobUrl.replace(/job$/, 'failed');
    const res = await route(app, 'POST', failUrl, { headers: { authorization: `Bearer ${job.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ error: 'ffmpeg failed (1)' }) });
    expect(res.status).toBe(200);
    expect((await app.shorts.forListing(ref))[0]).toMatchObject({ status: 'failed', error: 'render: ffmpeg failed (1)' });
    expect(wa.textsTo(OWNER).at(-1)).toContain('ka short nahi ban paya');
  });

  it('"ye video BP-xxx ka short banao" attaches the video and starts a short', async () => {
    const { app, wa, ai, renderer, clock, settle } = setup();
    const { listing } = await app.listings.createDraft({ type: 'house', title: 'Bina Video Ghar', locality: 'Civil Lines, Banda', priceInr: 6_500_000 }, [{ url: '/media/wa/y.jpg', kind: 'image' }]);
    await app.listings.publish(listing.ref);
    await settle();
    expect(await app.shorts.forListing(listing.ref)).toEqual([]);

    wa.files.set('vid1', { body: new Uint8Array(4096).buffer as ArrayBuffer, mime: 'video/mp4' });
    const engine = new ConversationEngine(app, new MemoryState());
    await engine.ingest(msg(OWNER, { type: 'video', media: { id: 'vid1', mime: 'video/mp4' } }, clock.t));
    await engine.run();
    ai.script.push(call('make_short', { listing: listing.ref }), say('Short ban raha hai, preview aayega.'));
    clock.advance(MIN);
    await engine.ingest(msg(OWNER, { text: `ye video ${listing.ref} ka short banao` }, clock.t));
    await engine.run();
    await settle();

    const updated = (await app.listings.get(listing.ref))!;
    expect(updated.media.filter((m) => m.kind === 'video')).toHaveLength(1);
    const [short] = await app.shorts.forListing(listing.ref);
    expect(short).toMatchObject({ status: 'rendering', sourceUrl: updated.media.find((m) => m.kind === 'video')!.url });
    expect(renderer.jobs.at(-1)!.id).toBe(short!.id);
    expect(wa.textsTo(OWNER).at(-1)).toContain('Short ban raha hai');
  });
});

describe('video adapters', () => {
  it('reads word timings from Groq verbose_json', async () => {
    let form: FormData | undefined;
    const fetcher = (async (_url: string, init: RequestInit) => {
      form = init.body as FormData;
      return Response.json({ text: 'yah plot', duration: 12.5, words: [{ word: ' yah', start: 0.1, end: 0.4 }, { word: ' plot', start: 0.5, end: 0.9 }], segments: [{ start: 0.1, end: 0.9, text: ' yah plot' }] });
    }) as unknown as typeof fetch;
    const p = new OpenAICompatibleProvider({ name: 'groq', baseUrl: 'https://x/v1', apiKey: 'k', fetch: fetcher });
    const out = await p.transcribe({ model: 'whisper-large-v3-turbo', audio: new ArrayBuffer(4), mime: 'video/mp4', language: 'hi', timestamps: true });
    expect(form!.get('response_format')).toBe('verbose_json');
    expect(form!.getAll('timestamp_granularities[]')).toEqual(['word', 'segment']);
    expect((form!.get('file') as File).name).toBe('clip.mp4');
    expect(out).toEqual({ text: 'yah plot', duration: 12.5, words: [{ word: 'yah', start: 0.1, end: 0.4 }, { word: 'plot', start: 0.5, end: 0.9 }], segments: [{ start: 0.1, end: 0.9, text: 'yah plot' }] });
  });

  it('posts a Facebook Page video and an Instagram Reel from the public URL', async () => {
    const calls: { url: string; body?: Record<string, unknown> }[] = [];
    let polls = 0;
    const fake: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes('/videos')) return Response.json({ id: 'V1' });
      if (url.includes('/media_publish')) return Response.json({ id: 'IGM1' });
      if (url.includes('/IG1/media')) return Response.json({ id: 'CONT1' });
      if (url.includes('/CONT1')) return Response.json({ status_code: ++polls < 3 ? 'IN_PROGRESS' : 'FINISHED' });
      return Response.json({ permalink: 'https://instagram.com/reel/x' });
    };
    const graph = new MetaGraph('v26.0', fake);
    const fb = await new FacebookPagePublisher(graph, 'PAGE', 'tok').publish({ caption: 'Cap', images: [], video: 'https://site/s.mp4', title: 'T' });
    expect(fb).toEqual({ id: 'V1', permalink: 'https://www.facebook.com/PAGE/videos/V1' });
    expect(calls[0]!.body).toEqual({ file_url: 'https://site/s.mp4', description: 'Cap', title: 'T' });

    const sleeps: number[] = [];
    const ig = await new InstagramPublisher(graph, 'IG1', 'tok', (u) => u, async (ms) => void sleeps.push(ms)).publish({ caption: 'Cap', images: [], video: 'https://site/s.mp4' });
    expect(ig).toEqual({ id: 'IGM1', permalink: 'https://instagram.com/reel/x' });
    expect(calls.find((c) => c.url.includes('/IG1/media'))!.body).toEqual({ media_type: 'REELS', video_url: 'https://site/s.mp4', caption: 'Cap', share_to_feed: true });
    expect(sleeps).toEqual([5000, 5000]);
  });

  it('uploads a YouTube Short with a resumable upload', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fake: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith('https://oauth2.googleapis.com/token')) return Response.json({ access_token: 'AT' });
      if (url.includes('uploadType=resumable')) return new Response(null, { status: 200, headers: { location: 'https://upload.example/session1' } });
      return Response.json({ id: 'YT1' });
    };
    const yt = new YouTubePublisher({ clientId: 'c', clientSecret: 's', refreshToken: 'r', load: async () => ({ body: new Uint8Array([1, 2, 3]).buffer as ArrayBuffer, mime: 'video/mp4' }), fetch: fake });
    const out = await yt.publish({ caption: 'Line one\nMore', images: [], video: 'https://site/media/shorts/a.mp4', title: 'Corner plot #Shorts' });
    expect(out).toEqual({ id: 'YT1', permalink: 'https://youtube.com/shorts/YT1' });
    expect(String(calls[0]!.init!.body)).toContain('grant_type=refresh_token');
    const start = calls[1]!;
    expect((start.init!.headers as Record<string, string>).authorization).toBe('Bearer AT');
    expect((start.init!.headers as Record<string, string>)['x-upload-content-length']).toBe('3');
    expect(JSON.parse(String(start.init!.body))).toMatchObject({ snippet: { title: 'Corner plot #Shorts', description: 'Line one\nMore' }, status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } });
    expect(calls[2]).toMatchObject({ url: 'https://upload.example/session1', init: { method: 'PUT' } });
  });

  it('starts the render workflow with repository_dispatch', async () => {
    let sent: { url: string; init: RequestInit } | undefined;
    const fake: typeof fetch = async (input, init) => {
      sent = { url: String(input), init: init! };
      return new Response(null, { status: 204 });
    };
    await new GitHubDispatcher({ token: 'gh', repo: 'owner/repo', fetch: fake }).dispatch({ id: 'sh_1', jobUrl: 'https://x/job', token: 't' });
    expect(sent!.url).toBe('https://api.github.com/repos/owner/repo/dispatches');
    expect(JSON.parse(String(sent!.init.body))).toEqual({ event_type: 'render-short', client_payload: { id: 'sh_1', job_url: 'https://x/job', token: 't' } });
    const failing: typeof fetch = async () => new Response('Bad credentials', { status: 401 });
    await expect(new GitHubDispatcher({ token: 'gh', repo: 'owner/repo', fetch: failing }).dispatch({ id: 'x', jobUrl: 'u', token: 't' })).rejects.toThrow('GitHub dispatch 401');
  });
});
