export type AdStatus = 'awaiting_approval' | 'active' | 'paused' | 'completed' | 'rejected' | 'failed';

export interface AdCampaign {
  id: string;
  listingRef: string;
  status: AdStatus;
  dailyBudgetInr: number;
  days: number;
  primaryText: string;
  headline: string;
  imageUrl: string;
  metaCampaignId: string | null;
  metaAdId: string | null;
  spendInr: number;
  conversations: number;
  pauseReason: string | null;
  error: string | null;
  startsAt: string | null;
  endsAt: string | null;
}

export interface CreateAdInput {
  name: string;
  dailyBudgetInr: number;
  startTime: string;
  endTime: string;
  imageUrl: string;
  primaryText: string;
  headline: string;
  center: { lat: number; lng: number };
  radiusKm: number;
  /** Only applied when no special ad category restricts age targeting. */
  ageRange?: [number, number];
  specialAdCategories: string[];
  specialAdCategoryCountries: string[];
}

export interface AdIds {
  campaignId: string;
  adSetId: string;
  adId: string;
}

/** What the ads service needs from an ad platform. integrations/meta-ads implements it for Meta. */
export interface AdsPort {
  /** Creates campaign → ad set → creative → ad, with the campaign PAUSED so nothing spends yet. */
  createPaused(input: CreateAdInput): Promise<AdIds>;
  setStatus(campaignId: string, status: 'ACTIVE' | 'PAUSED' | 'ARCHIVED'): Promise<void>;
  /** Lifetime spend (₹) and WhatsApp conversations started. */
  insights(campaignId: string): Promise<{ spendInr: number; conversations: number }>;
  /** One row per day (IST dates as Meta reports them) between since and until, inclusive (YYYY-MM-DD). */
  dailyInsights(campaignId: string, since: string, until: string): Promise<DailyInsight[]>;
}

export interface DailyInsight {
  date: string;
  spendInr: number;
  impressions: number;
  reach: number;
  clicks: number;
  conversations: number;
}
