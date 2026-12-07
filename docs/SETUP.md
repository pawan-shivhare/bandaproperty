# Setting up the dev environment

Everything below is for **dev**: a separate Worker (`bandaproperty-dev`), database, bucket and
Meta's WhatsApp **test number**. Production is not touched. Going live is a separate decision with
its own checklist at the end.

## 0. Before the first push of `dev`: stop branch builds

The repo is connected to Cloudflare's Git builds. A push of `dev` could otherwise upload a version
to the production `bandaproperty` Worker.

Cloudflare dashboard → **Workers & Pages** → `bandaproperty` → **Settings** → **Build** → turn off
builds for **non-production branches** (keep the production branch as it is).

As a second safety net, the production section of `wrangler.jsonc` on this branch has a placeholder
database id (`REPLACE_AT_PRODUCTION_CUTOVER`), so an accidental production build fails instead of
going live.

## 1. Push the branch

From the codespace, with the bundle file uploaded to the repo folder:

```bash
git fetch bandaproperty-dev.bundle dev:dev
```
```bash
git push -u origin dev
```

## 2. Cloudflare resources (dev)

```bash
npm install
```
```bash
npx wrangler d1 create bandaproperty-dev
```
Copy the printed `database_id` into `wrangler.jsonc` → `env.dev.d1_databases[0].database_id`.
```bash
npx wrangler r2 bucket create bandaproperty-media-dev
```
```bash
npm run db:migrate:dev
```
```bash
npm run deploy:dev
```
Put the printed `https://bandaproperty-dev.<account>.workers.dev` URL into `env.dev.vars.SITE_URL`,
set `OWNER_NUMBERS` (your own phone for testing, digits with country code, never the business number)
and `BUSINESS_WHATSAPP` (the Meta test number), then deploy again. The two current listings are
seeded by `migrations/0003_listings_seed.sql`; their photos and videos stay in `public/`.

## 3. Secrets

Set each one with `npx wrangler secret put NAME --env dev`. For local runs, copy `.dev.vars.example`
to `.dev.vars` (git-ignored). Only what you set is used; everything else stays off.

| Secret | Used for | Where it comes from |
|---|---|---|
| `GROQ_API_KEY` | LLM + speech-to-text | console.groq.com → API Keys (free) |
| `NVIDIA_API_KEY` | LLM fallback + vision | build.nvidia.com → API key (free, prototyping terms) |
| `WA_ACCESS_TOKEN`, `WA_PHONE_NUMBER_ID`, `WA_APP_SECRET` | WhatsApp Cloud API | Meta app → WhatsApp → API Setup; app secret in App settings → Basic. Use a system-user token, not the 24-hour one. |
| `WA_VERIFY_TOKEN` | Webhook handshake | Any random string you choose |
| `META_PAGE_ID`, `META_PAGE_TOKEN`, `IG_USER_ID` | Facebook + Instagram posts | System user token with `pages_manage_posts`, `pages_read_engagement`, `instagram_basic`, `instagram_content_publish` |
| `META_AD_ACCOUNT_ID`, `META_ADS_TOKEN` | Paid ads | Ad account id (digits) and a token with `ads_management` |
| `YT_CLIENT_ID`, `YT_CLIENT_SECRET`, `YT_REFRESH_TOKEN` | YouTube Shorts | See step 8 |
| `GITHUB_DISPATCH_TOKEN`, `GITHUB_REPO` | Starting the render workflow | See step 9 |
| `INTERNAL_TOKEN_SECRET` | Signing render jobs | `openssl rand -hex 32` |

## 4. LLM gateway (Groq + NVIDIA free tiers)

```bash
npm run llm:check -- --ping
```
It lists the models each key can use and marks the ones in `config/llm.json`. If one is missing or
retired, change that task's list in `config/llm.json` (no code change). Then:

```bash
npm run eval
```
31 scripted buyer chats (Hinglish, Devanagari, English, negotiation, legal, sellers, spam, prompt
injection) per model; each case fails with its reasons, and a model needs ≥ 90% to be a default.
Try other models with `EVAL_MODELS="groq:openai/gpt-oss-20b,nvidia:openai/gpt-oss-120b" npm run eval`.

Free-tier limits are the main constraint (Groq allows only a few thousand tokens per minute on the
larger models). The gateway falls back to the next model on 429/5xx/timeouts and cools a model down
for its `retry-after`. The daily report shows calls, fallbacks and failures; when failures stay high,
add a paid model to the busiest task's list.

### Switching LLMs

Every AI call in the app goes through one port, `LlmPort` (`chat`, `transcribe`, `usage`), in
`src/services/llm-gateway`. No service knows which provider or model answers. `config/llm.json`
decides that:

| Part | What it holds |
|---|---|
| `providers` | How to reach each API: `type`, `baseUrl`, and `keyEnv`, the **name** of the secret holding the key (never the key: the repo is public) |
| `tasks` | The default models for each task, tried in order, as `provider:model` |
| `profiles` | Named switches. A profile lists only the tasks it changes; the rest keep the defaults |

**Switch the whole app to another model set:** set `LLM_PROFILE` in `wrangler.jsonc` (`env.dev.vars`)
to a profile name, for example `nvidia-first` (NVIDIA first, for days when Groq's free limits run
out), and deploy. `default` (or empty) means the `tasks` lists. An unknown name keeps the defaults and
logs an error.

**Add a new LLM provider** (when you have its key):
1. Any OpenAI-compatible API (most providers, and self-hosted gateways such as a LiteLLM proxy or
   Ollama): add it under `providers` with `"type": "openai-compatible"`, its `baseUrl` and a
   `keyEnv` name, then set the key:
   ```bash
   npx wrangler secret put <KEY_NAME> --env dev
   ```
   For local runs, put `<KEY_NAME>=...` in `.dev.vars`. A gateway that needs no key: leave out `keyEnv`.
2. Put its models in a task's list, or in a new profile (for example `"paid": { "buyer-chat": [...] }`)
   and set `LLM_PROFILE` to it.
3. Check it, then score it on the buyer chats (a model needs ≥ 90%):
   ```bash
   npm run llm:check -- --ping
   ```
   ```bash
   LLM_PROFILE=<profile> npm run eval
   ```
4. An API that is not OpenAI-compatible needs one adapter file in
   `src/services/llm-gateway/providers/` and one line in the `PROVIDER_TYPES` table there.

`npm test` validates `config/llm.json` (unknown provider, task name typo, a key pasted where its name
belongs), so a broken switch fails before deploy. To replace the gateway entirely (for example with
an external one), pass any `LlmPort` to `createApp(env, { llm })`.

## 5. WhatsApp

1. Meta app → WhatsApp → **Configuration** → Webhook: callback URL `https://<dev worker>/webhooks/whatsapp`, verify token = `WA_VERIFY_TOKEN`. Subscribe to **messages** (and, for the real number later, **smb_message_echoes**, which is how the bot sees Rajaram ji replying from the WhatsApp Business app and steps back for 12 hours).
2. Add your own phone as a test recipient on the test number.
3. Create these **message templates** (language English; the names must match `config/caps.json`):

| Name | Category | Body | Buttons |
|---|---|---|---|
| `owner_alert` | Utility | `Banda Property update: {{1}}` | — |
| `approval_request` | Utility | `Approval chahiye: {{1}}` | Quick replies: `Haan`, `Nahi` |
| `lead_followup` | Marketing | `Namaste {{1}}, {{2}} ke baare mein koi sawaal ho toh batayein. Site visit ke liye isi chat mein likhein.` | Marketing opt-out |
| `new_listing_match` | Marketing | `Namaste {{1}}, aapki requirement se milti nayi property: {{2}}, {{3}}, {{4}}. Dekhne ke liye isi chat mein likhein.` | Marketing opt-out |
| `review_request` | Utility | `Namaste {{1}}, Banda Property par bharosa karne ke liye dhanyavaad! 1 minute mein Google review de dijiye: {{2}}` | — |

Template messages are the paid part of WhatsApp; `whatsapp.monthlyTemplateCap` (300) stops them at
the cap. Marketing templates only go to contacts who said yes to alerts in the chat and never sent STOP.

**Production note (later):** the real number 79857 20515 keeps the WhatsApp Business app and joins the
Cloud API through **coexistence**. Owner commands come from Rajaram ji's *other* number(s) in
`OWNER_NUMBERS`; the business number itself is never treated as an owner.

## 6. Facebook Page and Instagram

Link the Instagram professional account to the Page. Instagram only accepts JPEGs between 4:5 and
1.91:1. If photos are other shapes, set `social.instagramImageTransform` in `config/caps.json` to a
Cloudflare image-resizing prefix (for example `/cdn-cgi/image/width=1080,height=1350,fit=pad,background=white,format=jpeg`;
needs Image Transformations enabled on the zone). Set `social.requireApproval` to `true` to approve
each post on WhatsApp.

## 7. Paid ads (Click-to-WhatsApp)

- The Page must be connected to the WhatsApp number used for the ads.
- `config/caps.json` → `ads`: total daily budget (₹300), days per ad (7), max cost per lead (₹150), centre and radius (Banda, 30 km).
- `specialAdCategories` is `["HOUSING"]`. Meta restricts targeting for housing ads (no age targeting). Check in Ads Manager whether Meta requires the housing category for ads in India; if it does not, set it to `[]` and age targeting (24–65) applies.
- The Marketing API request shapes are written from Meta's Click-to-WhatsApp guide but have **not been run against a real ad account yet**. With `DRY_RUN=false` in dev, create one ad with a small budget (₹50/day), check it in Ads Manager, then pause it.

## 8. YouTube Shorts

1. Google Cloud project → enable **YouTube Data API v3** → OAuth consent screen → OAuth client.
2. Get a refresh token for the channel with scope `https://www.googleapis.com/auth/youtube.upload` (for example with the OAuth 2.0 Playground using your own client id and secret).
3. Until the project passes YouTube's API audit, uploads are **private**; apply early. The default quota allows about 6 uploads a day.

## 9. Shorts renderer (GitHub Actions)

- The Worker starts `.github/workflows/render-short.yml` with a `repository_dispatch` event. **GitHub runs those only from the default branch**, so the workflow works after it reaches `main` (part of the go-live decision).
- Until then, without `GITHUB_DISPATCH_TOKEN`, a short waits in `manual_render` and the Worker logs the exact command (`npx wrangler tail --env dev`). Run it in the codespace:
  ```bash
  sudo apt-get install -y ffmpeg fonts-noto-core
  ```
  ```bash
  node scripts/shorts/render.mjs '<job url>' '<token>'
  ```
- For automatic renders: a fine-grained token for this repository only, permission **Contents: Read and write** (GitHub's requirement for `repository_dispatch`), as `GITHUB_DISPATCH_TOKEN`; `GITHUB_REPO=pawan-shivhare/bandaproperty`.
- Each job token is signed, expires in 3 hours, is tied to one render attempt and accepts one upload. The workflow reads it from the event file and masks it in logs; it needs no repository secrets.

## 10. Knowledge facts

`knowledge/*.md` holds what the bot may say. Every line tagged `[VERIFY]` (office timing, commission,
token amount, stamp duty and registration rates, loan details...) is hidden from the bot until
Rajaram ji confirms it and the tag is removed. The weekly report counts them.

## 11. Dev check, end to end

1. From your phone (an owner number), send 2 photos and a voice note: "Atarra road pe naya plot add karo, 1200 rupaye foot, 1000 square feet". A draft and a preview link come back. Tap **Haan**: it is live on the dev site.
2. The owner gets an ad proposal (test mode) and, in the logs, the social posts (`DRY_RUN`).
3. Send a walkthrough video and "is property ka short banao". Render it (step 9); the preview comes back with Haan/Nahi.
4. From a second phone, chat as a buyer: ask the rate, give a name, a budget that fits and a site-visit day. The owner gets the handoff alert, the buyer gets the contact card, and the bot goes quiet in that chat.
5. Owner: "aaj ka hisaab" → the report.

## Going live (later, separate decision)

Not part of this branch's work. When you decide:
1. Review `git diff main..dev`.
2. Create the production D1 database and R2 bucket, replace `REPLACE_AT_PRODUCTION_CUTOVER`, set `OWNER_NUMBERS`.
3. Onboard 79857 20515 with WhatsApp coexistence; approve the templates on the production WABA.
4. Set the production secrets (`wrangler secret put NAME` without `--env`).
5. Run the migrations on production, deploy, compare the site with the current one, then set `DRY_RUN=false` when ready to publish.
6. Merging to `main` also enables the shorts workflow.

## References

- WhatsApp Cloud API: https://developers.facebook.com/docs/whatsapp/cloud-api
- Instagram content publishing: https://developers.facebook.com/docs/instagram-platform/content-publishing
- Marketing API: https://developers.facebook.com/docs/marketing-api
- YouTube uploads: https://developers.google.com/youtube/v3/guides/uploading_a_video
- Groq models and speech-to-text: https://console.groq.com/docs/models · https://console.groq.com/docs/speech-to-text
- NVIDIA hosted models: https://build.nvidia.com
- GitHub repository dispatch: https://docs.github.com/en/rest/repos/repos#create-a-repository-dispatch-event
- Cloudflare Workers: https://developers.cloudflare.com/workers/
