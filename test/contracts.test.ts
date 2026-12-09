/**
 * Contract tests: every outgoing request to Meta and Google must match the shape in the official docs.
 * They record what the adapters send (no network) and pin method, path, auth and fields.
 *
 * Docs checked (Dec 2026, Graph/Marketing API v27.0):
 * - Pages photos/videos/feed: https://developers.facebook.com/docs/pages-api/posts
 * - Instagram content publishing: https://developers.facebook.com/docs/instagram-platform/content-publishing
 * - Click-to-WhatsApp ads: https://developers.facebook.com/docs/marketing-api/ad-creative/messaging-ads/click-to-whatsapp
 * - Special ad categories: https://developers.facebook.com/docs/marketing-api/audiences/special-ad-category
 * - Ad set budget sharing (v24+): https://developers.facebook.com/docs/marketing-api/bidding/guides/adset-budget-sharing
 * - Insights: https://developers.facebook.com/docs/marketing-api/insights
 * - YouTube resumable upload: https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol
 * - Google OAuth refresh: https://developers.google.com/identity/protocols/oauth2/web-server#offline
 */
import { describe, expect, it } from 'vitest';
import { MetaAdsClient } from '../src/integrations/meta-ads';
import { FacebookPagePublisher, InstagramPublisher, MetaGraph } from '../src/integrations/meta-graph';
import { YouTubePublisher } from '../src/integrations/youtube';

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: any;
  raw: BodyInit | null | undefined;
}

/** A fake fetch that records calls and answers from a list of handlers (first match wins). */
function recorder(handlers: [RegExp, (c: Call) => Response | Promise<Response>][]) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    let body: any = undefined;
    if (typeof init.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    } else if (init.body instanceof URLSearchParams) body = Object.fromEntries(init.body);
    const call: Call = { method: init.method ?? 'GET', url, headers, body, raw: init.body };
    calls.push(call);
    for (const [re, h] of handlers) if (re.test(`${call.method} ${url.pathname}`)) return h(call);
    return new Response(JSON.stringify({ error: { message: `unexpected ${call.method} ${url.pathname}` } }), { status: 400 });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

const V = 'v27.0';
const ok = (data: unknown) => Response.json(data);

describe('Facebook Page publishing (Pages API)', () => {
  it('one photo: POST /{page-id}/photos with url, message, published', async () => {
    const { calls, fetcher } = recorder([[/POST \/v27\.0\/123\/photos/, () => ok({ id: 'p1', post_id: '123_9' })]]);
    const out = await new FacebookPagePublisher(new MetaGraph(V, fetcher), '123', 'PAGE_TOKEN').publish({ caption: 'Hi', images: ['https://x/a.jpg'] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.origin).toBe('https://graph.facebook.com');
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer PAGE_TOKEN');
    expect(calls[0]!.body).toEqual({ url: 'https://x/a.jpg', message: 'Hi', published: true });
    expect(out).toEqual({ id: '123_9', permalink: 'https://www.facebook.com/123_9' });
  });

  it('several photos: unpublished photos, then /feed with attached_media[{media_fbid}]', async () => {
    let n = 0;
    const { calls, fetcher } = recorder([
      [/POST \/v27\.0\/123\/photos/, () => ok({ id: `m${++n}` })],
      [/POST \/v27\.0\/123\/feed/, () => ok({ id: '123_7' })],
    ]);
    await new FacebookPagePublisher(new MetaGraph(V, fetcher), '123', 't').publish({ caption: 'Two', images: ['https://x/1.jpg', 'https://x/2.jpg'] });
    expect(calls.slice(0, 2).map((c) => c.body)).toEqual([
      { url: 'https://x/1.jpg', published: false },
      { url: 'https://x/2.jpg', published: false },
    ]);
    expect(calls[2]!.body).toEqual({ message: 'Two', attached_media: [{ media_fbid: 'm1' }, { media_fbid: 'm2' }] });
  });

  it('video: POST /{page-id}/videos with file_url and description', async () => {
    const { calls, fetcher } = recorder([[/POST \/v27\.0\/123\/videos/, () => ok({ id: 'v1' })]]);
    await new FacebookPagePublisher(new MetaGraph(V, fetcher), '123', 't').publish({ caption: 'Tour', images: [], video: 'https://x/v.mp4', title: 'Plot' });
    expect(calls[0]!.body).toEqual({ file_url: 'https://x/v.mp4', description: 'Tour', title: 'Plot' });
  });
});

describe('Instagram content publishing (Instagram API with Facebook Login)', () => {
  const ready = (status = 'FINISHED') => ok({ status_code: status, id: 'c' });

  it('single image: container (image_url, caption) → status_code → media_publish(creation_id) → permalink', async () => {
    const { calls, fetcher } = recorder([
      [/POST \/v27\.0\/ig1\/media$/, () => ok({ id: 'c1' })],
      [/GET \/v27\.0\/c1$/, () => ready()],
      [/POST \/v27\.0\/ig1\/media_publish/, () => ok({ id: 'm1' })],
      [/GET \/v27\.0\/m1$/, () => ok({ permalink: 'https://instagram.com/p/x' })],
    ]);
    const out = await new InstagramPublisher(new MetaGraph(V, fetcher), 'ig1', 't').publish({ caption: 'Cap', images: ['https://x/a.jpg'] });
    expect(calls[0]!.body).toEqual({ image_url: 'https://x/a.jpg', caption: 'Cap' });
    expect(calls[1]!.url.searchParams.get('fields')).toBe('status_code');
    expect(calls[2]!.body).toEqual({ creation_id: 'c1' });
    expect(calls[3]!.url.searchParams.get('fields')).toBe('permalink');
    expect(out).toEqual({ id: 'm1', permalink: 'https://instagram.com/p/x' });
  });

  it('carousel: items with is_carousel_item, then media_type=CAROUSEL with comma-separated children', async () => {
    let n = 0;
    const { calls, fetcher } = recorder([
      [/POST \/v27\.0\/ig1\/media$/, (c) => ok({ id: c.body.media_type === 'CAROUSEL' ? 'car' : `i${++n}` })],
      [/GET \/v27\.0\/car$/, () => ready()],
      [/POST \/v27\.0\/ig1\/media_publish/, () => ok({ id: 'm2' })],
      [/GET \/v27\.0\/m2$/, () => ok({})],
    ]);
    await new InstagramPublisher(new MetaGraph(V, fetcher), 'ig1', 't').publish({ caption: 'C', images: ['https://x/1.jpg', 'https://x/2.jpg'] });
    expect(calls[0]!.body).toEqual({ image_url: 'https://x/1.jpg', is_carousel_item: true });
    expect(calls[2]!.body).toEqual({ media_type: 'CAROUSEL', children: 'i1,i2', caption: 'C' });
    expect(calls.find((c) => c.url.pathname.endsWith('/media_publish'))!.body).toEqual({ creation_id: 'car' });
  });

  it('reel: media_type=REELS with video_url; waits while IN_PROGRESS; PUBLISHED also counts as ready', async () => {
    const states = ['IN_PROGRESS', 'PUBLISHED'];
    const { calls, fetcher } = recorder([
      [/POST \/v27\.0\/ig1\/media$/, () => ok({ id: 'r1' })],
      [/GET \/v27\.0\/r1$/, () => ready(states.shift())],
      [/POST \/v27\.0\/ig1\/media_publish/, () => ok({ id: 'm3' })],
      [/GET \/v27\.0\/m3$/, () => ok({})],
    ]);
    await new InstagramPublisher(new MetaGraph(V, fetcher), 'ig1', 't', undefined, async () => {}).publish({ caption: 'R', images: [], video: 'https://x/v.mp4' });
    expect(calls[0]!.body).toMatchObject({ media_type: 'REELS', video_url: 'https://x/v.mp4', caption: 'R' });
    expect(calls.filter((c) => c.url.pathname === '/v27.0/r1')).toHaveLength(2);
  });

  it('a container in ERROR fails the post instead of publishing it', async () => {
    const { calls, fetcher } = recorder([
      [/POST \/v27\.0\/ig1\/media$/, () => ok({ id: 'c9' })],
      [/GET \/v27\.0\/c9$/, () => ready('ERROR')],
    ]);
    await expect(new InstagramPublisher(new MetaGraph(V, fetcher), 'ig1', 't').publish({ caption: 'x', images: ['https://x/a.jpg'] })).rejects.toThrow('ERROR');
    expect(calls.some((c) => c.url.pathname.endsWith('/media_publish'))).toBe(false);
  });
});

describe('Click-to-WhatsApp ads (Marketing API)', () => {
  const input = {
    name: 'BP-001 Plot 2026-12-10',
    dailyBudgetInr: 300,
    startTime: '2026-12-10T10:00:00.000Z',
    endTime: '2026-12-17T10:00:00.000Z',
    imageUrl: 'https://site/img.jpg',
    primaryText: 'Naya plot',
    headline: 'Civil Lines plot',
    center: { lat: 25.4796, lng: 80.3355 },
    radiusKm: 30,
    ageRange: [24, 65] as [number, number],
    specialAdCategories: ['HOUSING'],
    specialAdCategoryCountries: ['IN'],
  };

  function client() {
    const r = recorder([
      [/GET \/img\.jpg/, () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/jpeg' } })],
      [/POST \/v27\.0\/act_42\/campaigns/, () => ok({ id: 'C1' })],
      [/POST \/v27\.0\/act_42\/adsets/, () => ok({ id: 'S1' })],
      [/POST \/v27\.0\/act_42\/adimages/, () => ok({ images: { bytes: { hash: 'H1' } } })],
      [/POST \/v27\.0\/act_42\/adcreatives/, () => ok({ id: 'CR1' })],
      [/POST \/v27\.0\/act_42\/ads/, () => ok({ id: 'A1' })],
      [/POST \/v27\.0\/C1$/, () => ok({ success: true })],
      [/GET \/v27\.0\/C1\/insights/, (c) =>
        c.url.searchParams.get('time_increment') === '1'
          ? ok(
              c.url.searchParams.get('after')
                ? { data: [{ date_start: '2026-12-12', spend: '80', impressions: '900', reach: '700', clicks: '30', actions: [] }] }
                : {
                    data: [
                      { date_start: '2026-12-10', spend: '120.5', impressions: '1500', reach: '1100', clicks: '40', actions: [{ action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '3' }] },
                      { date_start: '2026-12-11', spend: '99.5', impressions: '1200', reach: '950', clicks: '35', actions: [{ action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '2' }] },
                    ],
                    paging: { cursors: { after: 'AFT' }, next: 'https://graph.facebook.com/next' },
                  },
            )
          : ok({ data: [{ spend: '300', actions: [{ action_type: 'link_click', value: '50' }, { action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '5' }] }] }),
      ],
    ]);
    const ads = new MetaAdsClient(new MetaGraph(V, r.fetcher), { adAccountId: '42', token: 'ADS_TOKEN', pageId: 'PAGE', whatsappNumber: '91 79857 20515', fetch: r.fetcher });
    return { ads, calls: r.calls };
  }

  it('creates campaign → ad set → image → creative → ad, with the campaign PAUSED', async () => {
    const { ads, calls } = client();
    expect(await ads.createPaused(input)).toEqual({ campaignId: 'C1', adSetId: 'S1', adId: 'A1' });
    const graph = calls.filter((c) => c.url.hostname === 'graph.facebook.com');
    expect(graph.map((c) => c.url.pathname)).toEqual(['/v27.0/act_42/campaigns', '/v27.0/act_42/adsets', '/v27.0/act_42/adimages', '/v27.0/act_42/adcreatives', '/v27.0/act_42/ads']);
    expect(graph.every((c) => c.method === 'POST' && c.headers.get('authorization') === 'Bearer ADS_TOKEN')).toBe(true);

    const [campaign, adset, image, creative, ad] = graph.map((c) => c.body);
    // Campaign: CTWA objective, special category + country, ad-set budgets need the budget-sharing flag (v24+).
    expect(campaign).toEqual({
      name: input.name,
      objective: 'OUTCOME_ENGAGEMENT',
      status: 'PAUSED',
      special_ad_categories: ['HOUSING'],
      special_ad_category_country: ['IN'],
      is_adset_budget_sharing_enabled: false,
    });
    // Ad set: WhatsApp destination, conversations goal, budget in paise, radius ≥ the housing minimum.
    expect(adset).toMatchObject({
      campaign_id: 'C1',
      daily_budget: 30000,
      billing_event: 'IMPRESSIONS',
      optimization_goal: 'CONVERSATIONS',
      destination_type: 'WHATSAPP',
      bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
      promoted_object: { page_id: 'PAGE', whatsapp_phone_number: '+917985720515' },
      start_time: input.startTime,
      end_time: input.endTime,
    });
    expect(adset.targeting.geo_locations.custom_locations).toEqual([{ latitude: 25.4796, longitude: 80.3355, radius: 30, distance_unit: 'kilometer' }]);
    expect(adset.targeting.geo_locations.custom_locations[0].radius).toBeGreaterThanOrEqual(25);
    expect(adset.targeting.age_min).toBeUndefined(); // HOUSING fixes age; sending it is a hard error
    expect(image).toEqual({ bytes: 'AQID' });
    expect(creative.object_story_spec).toEqual({
      page_id: 'PAGE',
      link_data: {
        message: 'Naya plot',
        name: 'Civil Lines plot',
        image_hash: 'H1',
        link: 'https://api.whatsapp.com/send',
        call_to_action: { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } },
      },
    });
    expect(ad).toEqual({ name: `${input.name} · ad`, adset_id: 'S1', creative: { creative_id: 'CR1' }, status: 'ACTIVE' });
  });

  it('without a special category it sends [] and age targeting', async () => {
    const { ads, calls } = client();
    await ads.createPaused({ ...input, specialAdCategories: [], specialAdCategoryCountries: [] });
    const [campaign, adset] = calls.filter((c) => c.url.hostname === 'graph.facebook.com').map((c) => c.body);
    expect(campaign.special_ad_categories).toEqual([]);
    expect(campaign.special_ad_category_country).toBeUndefined();
    expect(adset.targeting).toMatchObject({ age_min: 24, age_max: 65 });
  });

  it('status changes: POST /{campaign-id} with status', async () => {
    const { ads, calls } = client();
    await ads.setStatus('C1', 'ACTIVE');
    expect(calls[0]!.body).toEqual({ status: 'ACTIVE' });
  });

  it('lifetime insights: spend and messaging conversations started', async () => {
    const { ads, calls } = client();
    expect(await ads.insights('C1')).toEqual({ spendInr: 300, conversations: 5 });
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ fields: 'spend,actions', date_preset: 'maximum' });
  });

  it('daily insights: time_increment=1, time_range JSON, follows paging cursors', async () => {
    const { ads, calls } = client();
    const rows = await ads.dailyInsights('C1', '2026-12-10', '2026-12-12');
    expect(rows).toEqual([
      { date: '2026-12-10', spendInr: 120.5, impressions: 1500, reach: 1100, clicks: 40, conversations: 3 },
      { date: '2026-12-11', spendInr: 99.5, impressions: 1200, reach: 950, clicks: 35, conversations: 2 },
      { date: '2026-12-12', spendInr: 80, impressions: 900, reach: 700, clicks: 30, conversations: 0 },
    ]);
    const q = calls[0]!.url.searchParams;
    expect(q.get('fields')).toBe('spend,impressions,reach,clicks,actions');
    expect(JSON.parse(q.get('time_range')!)).toEqual({ since: '2026-12-10', until: '2026-12-12' });
    expect(calls[1]!.url.searchParams.get('after')).toBe('AFT');
  });

  it('Graph errors surface with the API message', async () => {
    const r = recorder([[/POST/, () => Response.json({ error: { message: 'Invalid parameter', code: 100 } }, { status: 400 })]]);
    const ads = new MetaAdsClient(new MetaGraph(V, r.fetcher), { adAccountId: 'act_42', token: 't', pageId: 'P', whatsappNumber: '1', fetch: r.fetcher });
    await expect(ads.setStatus('C1', 'PAUSED')).rejects.toThrow('Graph API 400: Invalid parameter');
    expect(r.calls[0]!.url.pathname).toBe('/v27.0/C1');
  });
});

describe('YouTube Data API v3 (resumable upload)', () => {
  it('refresh token → access token, then resumable session and PUT of the bytes', async () => {
    const { calls, fetcher } = recorder([
      [/POST \/token/, () => ok({ access_token: 'ya29.x', expires_in: 3599 })],
      [/POST \/upload\/youtube\/v3\/videos/, () => new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=U1' } })],
      [/PUT \/upload\/youtube\/v3\/videos/, () => ok({ id: 'yt1' })],
    ]);
    const video = new Uint8Array([9, 9, 9, 9]).buffer;
    const yt = new YouTubePublisher({ clientId: 'cid', clientSecret: 'sec', refreshToken: 'rt', load: async () => ({ body: video, mime: 'video/mp4' }), privacy: 'private', fetch: fetcher });
    const out = await yt.publish({ caption: 'Naya plot Banda mein\nDetails', images: [], video: 'https://x/v.mp4', title: 'Plot tour' });

    expect(calls[0]!.url.href).toBe('https://oauth2.googleapis.com/token');
    expect(calls[0]!.body).toEqual({ client_id: 'cid', client_secret: 'sec', refresh_token: 'rt', grant_type: 'refresh_token' });

    const start = calls[1]!;
    expect(start.url.searchParams.get('uploadType')).toBe('resumable');
    expect(start.url.searchParams.get('part')).toBe('snippet,status');
    expect(start.headers.get('authorization')).toBe('Bearer ya29.x');
    expect(start.headers.get('x-upload-content-type')).toBe('video/mp4');
    expect(start.headers.get('x-upload-content-length')).toBe('4');
    expect(start.body.snippet).toMatchObject({ title: 'Plot tour', categoryId: '22' });
    expect(start.body.status).toEqual({ privacyStatus: 'private', selfDeclaredMadeForKids: false });

    expect(calls[2]!.method).toBe('PUT');
    expect(calls[2]!.url.searchParams.get('upload_id')).toBe('U1');
    expect(calls[2]!.headers.get('content-type')).toBe('video/mp4');
    expect(out).toEqual({ id: 'yt1', permalink: 'https://youtube.com/shorts/yt1' });
  });

  it('titles are cut to 100 characters (API limit)', async () => {
    const { calls, fetcher } = recorder([
      [/POST \/token/, () => ok({ access_token: 'a' })],
      [/POST \/upload/, () => new Response(null, { headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=U' } })],
      [/PUT \/upload/, () => ok({ id: 'y' })],
    ]);
    const yt = new YouTubePublisher({ clientId: 'c', clientSecret: 's', refreshToken: 'r', load: async () => ({ body: new ArrayBuffer(1), mime: 'video/mp4' }), fetch: fetcher });
    await yt.publish({ caption: 'x'.repeat(300), images: [], video: 'https://x/v.mp4' });
    expect([...calls[1]!.body.snippet.title].length).toBe(100);
  });
});
