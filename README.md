# Banda Property

Website, WhatsApp agents, listings and marketing automation for **Banda Property** (Rajaram Shivhare,
Banda, UP), on **one Cloudflare Worker**.

> **Status: `dev` branch only.** Nothing here is deployed to production. The production Worker and
> site stay as they are until a separate go-live decision. See [docs/SETUP.md](docs/SETUP.md).

## What it does

| Area | What happens |
|---|---|
| **Listings from WhatsApp** | Rajaram ji sends photos/videos and a text or **voice note** ("Atarra road pe naya plot add karo, 1200 rupaye foot"). The owner agent transcribes it, creates a draft with a preview link, and publishes after a **Haan** tap. "Bik gaya", price changes, pause: same way, always with a confirm button. |
| **Buyer agent** | Answers buyers 24×7 in Hinglish/Hindi/English, with prices and facts only from the database and the knowledge files. Collects name, budget, site visit and timeline. |
| **Handoff by rule** | Code, not the AI, decides: budget ≥ 80% of the asking price + name + (site visit or buying within 30 days) → Rajaram ji gets a summary, the buyer gets his contact card, and the bot goes quiet in that chat. Calls, negotiation, legal questions, complaints and sellers are handed off at once. |
| **Knowledge** | `knowledge/*.md` (Hinglish) answers basic questions. Lines marked `[VERIFY]` stay hidden from the bot until Rajaram ji confirms them. |
| **Organic social** | Every new listing → Facebook Page + Instagram post (AI hook/body; price, place and WhatsApp link added by code). Re-shares every 10 days, posting hours 9–21 IST, daily caps, "sold" posts. |
| **Paid ads** (separate pipeline) | Click-to-WhatsApp ads around Banda (30 km), created **paused**, started only after **Haan** on WhatsApp. Global daily budget cap, auto-pause when cost per lead is too high, stops at once when a property sells. |
| **Shorts from real footage** | A walkthrough video → Whisper word timings → AI picks the best parts → captions, hook, price bar and end card → ffmpeg render on GitHub Actions → preview on WhatsApp → Facebook, Instagram Reels, YouTube Shorts. |
| **Growth** | Daily report at 9 am (weekly on Mondays) on WhatsApp; new-listing alerts to opted-in buyers whose requirement fits; one follow-up for buyers who went quiet; seller intake; Google review request after a closed deal. |
| **Website** | Server-rendered home, property pages (`/p/<slug>`), area pages (`/area/<slug>`), sitemap, Open Graph and JSON-LD, ref-coded WhatsApp links so every enquiry has a source. |

## How it is built

One light Worker, split by responsibility (a modular monolith): each service owns its tables and
talks to others through their `index.ts` or through events. External APIs are reached only through
adapters in `src/integrations/`, so a new integration is one new folder.

```
src/
  index.ts            fetch + cron entry, ConversationDO export
  app.ts              composition root: builds services, wires events, picks adapters
  core/               config, env, event bus (D1 outbox with retries), router, ids, ref codes, money
  services/
    llm-gateway/      the only path to AI (services see just the LlmPort interface): per-task model
                      lists, switchable profiles (LLM_PROFILE), fallback, cool-downs, JSON schema
                      checks with one repair, tool loop, usage log. Groq + NVIDIA free tiers today.
    site/  listings/  media/
    messaging/        WhatsApp webhook, one Durable Object per chat (order, debounce, human mode)
    buyer-agent/  owner-agent/  leads/  knowledge/  approvals/
    social/           organic posts (FB, IG, YouTube)
    ads/              paid Click-to-WhatsApp campaigns
    shorts/           video → edit plan → render job → approval
    outreach/         matches, follow-ups, review requests (opt-in and template rules)
    reports/          daily / weekly WhatsApp summary
  integrations/       whatsapp-cloud, meta-graph, meta-ads, youtube, github-dispatch
config/               llm.json (providers, task → models, profiles) · rules.json (handoff) · caps.json (limits) · areas.json
knowledge/            FAQ in Hinglish (built into the Worker by scripts/build-knowledge.mjs)
migrations/           D1 schema, one file per service
scripts/shorts/       the ffmpeg renderer (runs on GitHub Actions or by hand)
.github/workflows/    render-short.yml
```

Runtime dependency: **zod** only. No LLM SDK, no web framework, no queue, no vector database.

## Guardrails

- **AI never decides money or handoffs.** Prices come from D1; AI-written text has any line with money removed before code adds the real price. Handoff rules are in `src/services/leads/rules.ts` + `config/rules.json`.
- **Every spend or public action needs a Haan:** going live, sold, ads, and (optionally) social posts. Shorts always ask.
- **WhatsApp rules:** free-form replies only inside the 24-hour window; outside it, approved templates, only to contacts who opted in and never sent STOP, under a monthly template cap (`config/caps.json`).
- **`DRY_RUN=true`** in dev: social posts, ads and YouTube uploads are generated and logged, never published.
- **No secrets in git** (the repo is public): Worker secrets via `wrangler secret put`.

## Commands

```bash
npm install
```
```bash
npm test
```
```bash
npm run typecheck
```
```bash
npm run llm:check -- --ping
```
```bash
npm run eval
```
```bash
npm run deploy:dev
```

`llm:check` lists the models each provider offers and checks the ones in `config/llm.json`.
`eval` runs 31 scripted buyer chats against the real free models and fails below 90% (needs keys in `.dev.vars`).

On GitHub, `.github/workflows/ci.yml` runs `npm ci`, the typecheck, the tests and a dry-run build on every
push to `dev` and on pull requests. It needs no secrets and deploys nothing.

## Costs

Everything runs on free tiers (Cloudflare Workers/D1/R2/Durable Objects, Groq, NVIDIA, GitHub
Actions on a public repo, Meta and YouTube APIs). The only paid parts are **WhatsApp template
messages** (capped per month) and **ad spend** (capped per day). A paid LLM can be added later in
`config/llm.json` when the weekly report shows free limits being hit or the eval drops below 90%
(see "Switching LLMs" in docs/SETUP.md: a config change, not a code change).
