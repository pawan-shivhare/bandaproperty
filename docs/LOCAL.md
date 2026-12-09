# Run it on your laptop (local mode)

No Cloudflare account, no WhatsApp number and nothing is published (`DRY_RUN=true`).
D1, R2 and Durable Objects are local files under `.wrangler/`.

## 1. Install

Needs Node.js 22.12 or newer. On Windows, if PowerShell blocks `npm` (`npm.ps1 cannot be loaded`),
use `npm.cmd` / `npx.cmd` instead.

```powershell
npm.cmd ci
```

## 2. Add an LLM key (masked, stays on your laptop)

```powershell
npm.cmd run set-key                 # NVIDIA_API_KEY (default)
npm.cmd run set-key -- GROQ_API_KEY # or another key name
```

The key is typed into a hidden prompt and written to `.dev.vars`, which is gitignored.
It is never printed, logged or committed. Restart `npm run dev` after adding a key.
With only NVIDIA_API_KEY everything works locally, voice notes included (they go to an audio-capable NVIDIA chat model). Without any key the bot cannot write replies (STOP/START and button flows still work).

## 3. Start

```powershell
npm.cmd run dev
```

`predev` builds the knowledge file and applies local D1 migrations. Then open:

- http://localhost:8787 — the site. Its WhatsApp buttons open the simulator locally.
- http://localhost:8787/dev/chat — WhatsApp simulator.

Harmless warning: wrangler says `"ai"` exists at top level but not on `env.local`.

## 4. The simulator

Two panes: a buyer (`919876500001`, change it to start a fresh chat) and the owner (`919999900001`,
from `OWNER_NUMBERS`). Type and press Enter, attach a photo/video/PDF, or attach audio as a voice note.
Reply buttons are clickable. The header buttons run the 10-minute and the daily cron now.
"Clear" empties a pane's log (the bot's memory of the chat stays).

`/dev/chat*` only answers when `ENVIRONMENT=local` and the host is localhost / 127.0.0.1 / [::1];
everywhere else it is a 404.

## 5. Things to try

- Buyer: "Namaste, Civil Lines mein plot chahiye, budget 40 lakh" then ask for a site visit (handoff).
- Buyer: `STOP`, then `START`.
- Owner: "naya plot add karo …", attach a photo, "Medical Line wala plot bik gaya" (asks Haan/Nahi).
- Owner: "aaj ki report bhejo", or press "Run daily cron" for the daily report.
- Site: click a WhatsApp button on a property; the simulator opens with the ref code prefilled.

## 6. Marketing dashboard

Open http://localhost:8787/admin. Locally it needs no login; anywhere else it is a 404 until
`ADMIN_TOKEN` is set (`npx wrangler secret put ADMIN_TOKEN --env dev`), then it asks for that token
(or accepts `Authorization: Bearer <token>`).

- KPIs, leads and ad spend per day, the funnel, leads by channel, top listings.
- Click-to-WhatsApp campaigns: propose for a listing, approve/reject, pause/resume (inside the daily
  budget cap), run the budget guard, publish due social posts.
- Social posts by platform, WhatsApp templates, AI usage.
- JSON for other tools: `GET /admin/api/overview?days=30`, `/admin/api/campaigns`, `/admin/api/health`.
  Writes are `POST` with the header `x-admin: 1`.

With `DRY_RUN=true` nothing is published or spent; the dashboard says so at the top.
Daily ad numbers (spend, reach, clicks, chats started) are pulled from Meta's Insights API by the
10-minute guard into `ad_insights_daily`.
