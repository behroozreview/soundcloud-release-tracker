# Rap Radar

[Rap Radar](https://radar.behrooz.review/) tracks releases from Iranian rap artists on SoundCloud. It provides weekly and monthly release views, play-count history, and statistics. The admin panel manages artists, suggests related artists, and flags unusual play activity for review. New releases can also be posted to Telegram.

## Requirements

- Node.js 22.19 or later and npm.
- A Cloudflare account with Workers and D1.
- A **SoundCloud Artist Pro** subscription to register an API application and obtain its client ID and secret. See [SoundCloud's API registration guide](https://developers.soundcloud.com/docs/api/register-app).
- A Telegram bot and channel if notifications are wanted.

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars
```

Edit `.dev.vars` with your SoundCloud credentials and an admin password. Add the Telegram settings if using notifications. Keep secrets out of source control.

```sh
npm run db:migrate:local
npm run dev
```

Open the URL printed by Wrangler. To run checks:

```sh
npm test
npm run typecheck
```

## Deploy

1. Sign in with `npx wrangler login`. Create a D1 database with `npx wrangler d1 create soundcloud-release-tracker` if needed.
2. Set your database ID, domain, and Cloudflare account settings in `wrangler.toml`.
3. Set the required Worker secrets: `SOUNDCLOUD_CLIENT_ID`, `SOUNDCLOUD_CLIENT_SECRET`, and `ADMIN_PASSWORD`. For Telegram, also set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHANNEL_ID`. Use `npx wrangler secret put SECRET_NAME` for each.
4. Apply migrations and deploy:

   ```sh
   npm run db:migrate:remote
   npm run deploy
   ```

Optional AI review requires a Workers Free account, the account ID and Free-plan confirmation in `wrangler.toml`, and a `DISCOVERY_BILLING_READ_TOKEN` secret with account Billing Read access. AI review pauses if the Free plan cannot be verified.

## How it works

Recent scans run in batches every six minutes; historical catalog scans run on a roughly 30-day cycle. Recent releases receive at most one play-count snapshot per UTC day for their first 28 days. Statistics refresh every seven days. Public API responses are cached and rate-limited to reduce D1 usage; cache misses and scheduled scans still consume the free allowance.
