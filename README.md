# SoundCloud Release Tracker

A public dashboard that tracks SoundCloud artists' singles, albums, and EPs from the last year. Releases are refreshed every 12 hours, with a weekly view sortable by date, artist, title, and plays.

The public dashboard is read-only and shows the weekly release chart and total number of monitored profiles. Artist management is available at `/admin`, protected by an admin password; changes to artists are also enforced as authenticated API operations. Set the `ADMIN_PASSWORD` Worker secret before using admin login. New profiles are accepted only when SoundCloud reports more than 100 followers; their releases are fetched immediately. Each accepted profile is saved to D1, and batch results report successes and per-profile failures. During every scheduled scan, follower counts are checked again: artists at or below 100 (or without a verifiable count) have their stored releases removed and are skipped. They are automatically scanned for releases again once their count rises above 100. Scheduled syncs are rate-limited and resumable: the Worker processes up to 7 artists every 6 minutes, cycling through the full watchlist.

New releases found during scheduled scans are queued and posted to the configured Telegram channel once per release, only when their release date falls within the current date and previous six days. Older back-catalog releases are still saved and shown in the dashboard but are not announced. Posts contain the artist and release name, SoundCloud URL, and SoundCloud description. Albums, EPs, compilations, and detected mixtapes are posted as one collection link rather than individual track posts. Failed sends remain queued for retry; the Worker sends up to 20 pending posts per scheduled run. Add the bot to the channel with permission to post, then configure `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHANNEL_ID` as Worker secrets. The channel ID may be the channel's `@username` or numeric ID.

## Why Cloudflare

Cloudflare Workers, D1, and Cron Triggers are a good fit for this small, mostly idle app: the UI and API deploy together, the scheduled collector runs without a separate server, and D1 keeps the release data close to the Worker. D1 is SQLite-compatible and has a free plan. If you later need richer reporting or large-scale analytics, PostgreSQL (for example, Neon or Supabase) would be a sensible alternative.

## SoundCloud API

The app uses SoundCloud's official API and its OAuth 2.1 client-credentials flow for public resources. Register an application in [SoundCloud Your Apps](https://soundcloud.com/you/apps) and provide its client ID and secret as Worker secrets. Do not put these credentials in browser code or commit them to GitHub.

Play counts are the current public totals returned by SoundCloud, not a measurement of plays gained during the week. An album, EP, or mixtape's displayed play count is the sum of the public counts for its tracks, and its expandable card lists each track with its current count. Releases with no explicit release date use the upload/creation date. Collection detection uses SoundCloud playlist types `album`, `compilation`, and `ep`, plus multi-track playlists explicitly titled as mixtapes; standalone tracks included in a collection are excluded when its track list is available. The API returns paginated public collections; each artist sync checks up to 20 pages of tracks and playlists.

## Local development

Requirements: Node.js 20+ and npm.

1. Install dependencies:

   ```sh
   npm install
   ```

2. Add local secrets:

   ```sh
   cp .dev.vars.example .dev.vars
   ```

   Edit `.dev.vars` and set the SoundCloud client ID and secret, a unique long admin password, and the Telegram bot token and channel ID for local use.

3. Apply the schema and run the app:

   ```sh
   npm run db:migrate:local
   npm run dev
   ```

4. Open the local URL shown by Wrangler.

Run `npm test` and `npm run typecheck` to verify changes.

## Deploy to Cloudflare

1. Create/sign in to a Cloudflare account and install dependencies with `npm install`.
2. Create the D1 database:

   ```sh
   npx wrangler d1 create soundcloud-release-tracker
   ```

3. Put the returned database ID in `wrangler.toml`, replacing `REPLACE_WITH_D1_DATABASE_ID`.
4. Apply the remote migration:

   ```sh
   npm run db:migrate:remote
   ```

5. Set secrets (Wrangler prompts for each value):

   ```sh
   npx wrangler secret put SOUNDCLOUD_CLIENT_ID
   npx wrangler secret put SOUNDCLOUD_CLIENT_SECRET
   npx wrangler secret put ADMIN_PASSWORD
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_CHANNEL_ID
   ```

   Choose a unique, long password when Wrangler prompts; do not commit it to the repository.
   Configure the Telegram bot as a channel administrator with permission to post messages. The bot token and channel ID should also be kept out of source control.

6. Deploy:

   ```sh
   npm run deploy
   ```

The Worker cron is configured as `*/6 * * * *` (UTC) to work through large watchlists in resumable batches. At 7 artists per run, a full pass over 813 artists takes about 12 hours. This keeps each invocation within the Cloudflare Workers Free plan's external subrequest limit. Cron changes may take several minutes to propagate. Public users can read the dashboard; only authenticated admins can change the tracked artist list.
