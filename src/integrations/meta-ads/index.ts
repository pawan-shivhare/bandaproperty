/**
 * Meta Marketing API adapter for Click-to-WhatsApp ads. Implements the ads service's AdsPort.
 * Request shapes follow Meta's "Ads that Click to WhatsApp" guide; check them against the current
 * docs on the first real run in dev (small budget) before enabling production.
 */
import { Buffer } from 'node:buffer';
import type { MetaGraph } from '../meta-graph';
import type { AdIds, AdsPort, CreateAdInput, DailyInsight } from '../../services/ads/types';

export interface MetaAdsOptions {
  adAccountId: string; // digits, without "act_"
  token: string;
  pageId: string;
  whatsappNumber: string;
  fetch?: typeof fetch;
}

export class MetaAdsClient implements AdsPort {
  private act: string;
  private fetcher: typeof fetch;

  constructor(
    private graph: MetaGraph,
    private o: MetaAdsOptions,
  ) {
    this.act = `act_${o.adAccountId.replace(/^act_/, '')}`;
    this.fetcher = o.fetch ?? ((input, init) => fetch(input, init));
  }

  async createPaused(input: CreateAdInput): Promise<AdIds> {
    const special = input.specialAdCategories;
    const campaign = await this.graph.post<{ id: string }>(`/${this.act}/campaigns`, this.o.token, {
      name: input.name,
      objective: 'OUTCOME_ENGAGEMENT',
      status: 'PAUSED',
      special_ad_categories: special,
      ...(special.length ? { special_ad_category_country: input.specialAdCategoryCountries } : {}),
      is_adset_budget_sharing_enabled: false,
    });

    const targeting: Record<string, unknown> = {
      geo_locations: {
        custom_locations: [{ latitude: input.center.lat, longitude: input.center.lng, radius: input.radiusKm, distance_unit: 'kilometer' }],
      },
      publisher_platforms: ['facebook', 'instagram'],
    };
    if (!special.length && input.ageRange) {
      targeting.age_min = input.ageRange[0];
      targeting.age_max = input.ageRange[1];
    }
    const adSet = await this.graph.post<{ id: string }>(`/${this.act}/adsets`, this.o.token, {
      name: `${input.name} · ad set`,
      campaign_id: campaign.id,
      status: 'ACTIVE', // the paused campaign keeps it from spending
      daily_budget: Math.round(input.dailyBudgetInr * 100), // in paise
      billing_event: 'IMPRESSIONS',
      optimization_goal: 'CONVERSATIONS',
      bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
      destination_type: 'WHATSAPP',
      promoted_object: { page_id: this.o.pageId, whatsapp_phone_number: `+${this.o.whatsappNumber.replace(/\D/g, '')}` },
      start_time: input.startTime,
      end_time: input.endTime,
      targeting,
    });

    const imageHash = await this.uploadImage(input.imageUrl);
    const creative = await this.graph.post<{ id: string }>(`/${this.act}/adcreatives`, this.o.token, {
      name: `${input.name} · creative`,
      object_story_spec: {
        page_id: this.o.pageId,
        link_data: {
          message: input.primaryText,
          name: input.headline,
          image_hash: imageHash,
          link: 'https://api.whatsapp.com/send',
          call_to_action: { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } },
        },
      },
    });
    const ad = await this.graph.post<{ id: string }>(`/${this.act}/ads`, this.o.token, {
      name: `${input.name} · ad`,
      adset_id: adSet.id,
      creative: { creative_id: creative.id },
      status: 'ACTIVE',
    });
    return { campaignId: campaign.id, adSetId: adSet.id, adId: ad.id };
  }

  async setStatus(campaignId: string, status: 'ACTIVE' | 'PAUSED' | 'ARCHIVED'): Promise<void> {
    await this.graph.post(`/${campaignId}`, this.o.token, { status });
  }

  async insights(campaignId: string): Promise<{ spendInr: number; conversations: number }> {
    const res = await this.graph.get<{ data?: { spend?: string; actions?: { action_type: string; value: string }[] }[] }>(`/${campaignId}/insights`, this.o.token, {
      fields: 'spend,actions',
      date_preset: 'maximum',
    });
    const row = res.data?.[0];
    return { spendInr: Number(row?.spend ?? 0), conversations: conversationsFrom(row?.actions) };
  }

  /** GET /{campaign}/insights with time_increment=1: one row per day. Follows paging (capped). */
  async dailyInsights(campaignId: string, since: string, until: string): Promise<DailyInsight[]> {
    type Row = { date_start?: string; spend?: string; impressions?: string; reach?: string; clicks?: string; actions?: { action_type: string; value: string }[] };
    const out: DailyInsight[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const res = await this.graph.get<{ data?: Row[]; paging?: { cursors?: { after?: string }; next?: string } }>(`/${campaignId}/insights`, this.o.token, {
        fields: 'spend,impressions,reach,clicks,actions',
        time_increment: '1',
        time_range: JSON.stringify({ since, until }),
        limit: '100',
        ...(after ? { after } : {}),
      });
      for (const r of res.data ?? []) {
        if (!r.date_start) continue;
        out.push({
          date: r.date_start,
          spendInr: Number(r.spend ?? 0),
          impressions: Number(r.impressions ?? 0),
          reach: Number(r.reach ?? 0),
          clicks: Number(r.clicks ?? 0),
          conversations: conversationsFrom(r.actions),
        });
      }
      after = res.paging?.next ? res.paging.cursors?.after : undefined;
      if (!after) break;
    }
    return out;
  }

  private async uploadImage(url: string): Promise<string> {
    const img = await this.fetcher(url, { signal: AbortSignal.timeout(20_000) });
    if (!img.ok) throw new Error(`could not fetch ad image ${url}: ${img.status}`);
    const bytes = Buffer.from(await img.arrayBuffer()).toString('base64');
    const res = await this.graph.post<{ images?: Record<string, { hash: string }> }>(`/${this.act}/adimages`, this.o.token, { bytes });
    const hash = Object.values(res.images ?? {})[0]?.hash;
    if (!hash) throw new Error('Meta did not return an image hash');
    return hash;
  }
}

/** WhatsApp chats started, from an insights actions list (Meta reports it with an attribution suffix, e.g. _7d). */
function conversationsFrom(actions?: { action_type: string; value: string }[]): number {
  const a = actions?.find((x) => x.action_type.startsWith('onsite_conversion.messaging_conversation_started'));
  return Number(a?.value ?? 0);
}
