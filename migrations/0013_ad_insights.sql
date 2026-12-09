-- ads analytics: daily delivery per campaign, copied from Meta insights by the daily ads guard.
CREATE TABLE ad_insights_daily (
  campaign_id TEXT NOT NULL,     -- ad_campaigns.id
  date TEXT NOT NULL,            -- YYYY-MM-DD, as Meta reports it
  spend_inr REAL NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  reach INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  conversations INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (campaign_id, date)
);
CREATE INDEX idx_ad_insights_date ON ad_insights_daily (date);
