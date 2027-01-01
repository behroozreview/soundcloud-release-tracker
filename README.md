# SoundCloud Release Tracker

A public dashboard that tracks SoundCloud artists' singles, albums, and EPs. The main view shows weekly releases sortable by date, artist, title, and plays. A menu also provides all-time and release-year top-30 song leaderboards.

The public dashboard is read-only. Artist management is available at `/admin`, protected by an admin password; changes to artists are also enforced as authenticated API operations. Set the `ADMIN_PASSWORD` Worker secret before using admin login. Profiles can be added regardless of follower count. Releases are fetched immediately only when SoundCloud reports more than 100 followers; otherwise the artist is saved and release collection starts automatically once a scheduled scan confirms the count is above 100. During scheduled scans, artists at or below 100 (or without a verifiable count) have their stored releases removed and are skipped. If SoundCloud reports a profile as not found, the scan checks its stable SoundCloud ID when available; if the profile is still not found, it removes the artist, their stored releases, and any unsent release notifications. Other errors are not treated as missing profiles. The frequent scan processes up to 7 artists every 6 minutes and checks only the first page of the past 4 weeks. The initial resumable catalog refresh checks up to five artists every six minutes; later catalog refreshes check one artist every 30 minutes. Catalog refreshes paginate through up to 20 pages per endpoint and update existing play counts in place. The full catalog is retained for the leaderboards; no dated play-count snapshots are stored.

Admin sessions use random, server-revocable tokens and expire after 12 hours. Logging out revokes the current session; changing `ADMIN_PASSWORD` invalidates all sessions. Apply migration 0015 before deploying this session change; existing administrators will need to sign in again. Admin API mutations require the app's exact Origin and `application/json`, including requests without bodies. Login outcomes and admin actions produce structured `admin_audit` Worker logs without passwords or session cookies; their availability and retention depend on the Cloudflare logging configuration. These logs do not themselves rate-limit logins or configure alerts.

Recent releases found during scheduled scans are queued and posted to the configured Telegram channel once per release, including releases already saved by another scan, when their release date falls within the current date and previous six days. Older back-catalog releases are still saved and shown in the dashboard but are not announced. Posts contain the artist and release name plus a SoundCloud URL with tracking (`utm_*`) parameters removed. Albums, EPs, compilations, and detected mixtapes are posted as one collection link rather than individual track posts. Failed sends remain queued for retry; the Worker sends up to 20 pending posts per scheduled run and claims each post to prevent overlapping runs from sending it at the same time. If Telegram accepts a post but the response or database update is lost, a retry may still duplicate it. Add the bot to the channel with permission to post, then configure `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHANNEL_ID` as Worker secrets. The channel ID may be the channel's `@username` or numeric ID.

## Artist discovery

The admin page suggests profiles from SoundCloud's related-artist API. Once per UTC day, a scan checks up to five tracked artists and up to 20 related profiles per artist. A separate verification run checks one candidate every six minutes. New suggestions appear only after verification confirms at least 1,000 followers, at least 20 distinct public tracks with dates no later than today, and at least one track released in the past year. Suggestions already present when these criteria are introduced remain available without this verification. SoundCloud's explicit release date is used when available; otherwise the upload/creation date is used. Verification retries failures and becomes due again after seven days; a new suggestion is checked again when an admin adds them. Admins can start that day's discovery scan manually, review the tracked artists that led to each suggestion, and add or dismiss a candidate. Suggestions are never added automatically, and the separate 100-follower release-collection rule is unchanged. Dismissed suggestions remain dismissed.

Optional Workers AI review ranks and explains suggestions using public profile text; assessments can be wrong and do not replace admin review. AI makes at most five attempts per UTC day, and Cloudflare's Workers Free plan enforces its account-wide free AI quota. To prevent accidental paid use, AI fails closed unless the account is confirmed to use Workers Free, the `DISCOVERY_CLOUDFLARE_ACCOUNT_ID` and `DISCOVERY_FREE_PLAN_CONFIRMED` variables are configured correctly, and the `DISCOVERY_BILLING_READ_TOKEN` Worker secret can read the complete account subscriptions list with no paid or unknown Workers subscription. If verification fails or the account has a paid Workers subscription, discovery continues without AI. Never add an AI Gateway paid billing configuration or enable this on a paid account. Workers Free does not charge for Workers AI overages; requests stop when the free allowance is exhausted. An account upgrade or Cloudflare billing-policy change requires re-evaluating these safeguards.

## Why Cloudflare

Cloudflare Workers, D1, and Cron Triggers are a good fit for this small, mostly idle app: the UI and API deploy together, the scheduled collector runs without a separate server, and D1 keeps the release data close to the Worker. D1 is SQLite-compatible and has a free plan. If you later need richer reporting or large-scale analytics, PostgreSQL (for example, Neon or Supabase) would be a sensible alternative.

## SoundCloud API

The app uses SoundCloud's official API and its OAuth 2.1 client-credentials flow for public resources. Register an application in [SoundCloud Your Apps](https://soundcloud.com/you/apps) and provide its client ID and secret as Worker secrets. Do not put these credentials in browser code or commit them to GitHub.

Play counts are the current public totals returned by SoundCloud, not a measurement of plays gained during the week. An album, EP, or mixtape's displayed weekly-card play count is the sum of the public counts for its tracks, and its expandable card lists each track with its current count. Leaderboards rank each song individually, including tracks from collections; they never rank a collection's combined plays. All-time ranks current cumulative counts, while year views filter songs by their own release date, using their upload/creation date when no explicit date is available. If no track date is available, the collection date is used. Existing collection tracks gain their own dates as catalog scans refresh them. Collection detection uses SoundCloud playlist types `album`, `compilation`, and `ep`, plus multi-track playlists explicitly titled as mixtapes; standalone tracks included in a collection are excluded when its track list is available.

Leaderboard queries use an indexed canonical-song table maintained by database triggers as releases and collection tracks change. The migration backfills this table from the existing catalog using the same duplicate-selection rules as the original query. Statistics results remain shared snapshots cached for seven days; the materialized table adds database storage and write work during catalog updates.

Public API GET responses also use Cloudflare's per-location Cache API: current and future weeks/months are cached for 15 minutes, older periods for six hours, artist lists and play history for one hour, and Statistics responses for 15 minutes (the underlying Statistics snapshots still refresh after seven days). Cache keys normalize supported parameters. Cache misses, evictions, and requests in other locations can still read D1; concurrent misses are not coalesced. The admin dashboard uses authenticated uncached endpoints so watchlist changes are immediately visible there. Public pages may continue to show an older response until its edge cache expires.

Worker rate-limit bindings protect public API reads at approximately 120 requests per IP per minute and admin logins at 10 per IP per minute. Limits are per Cloudflare location and approximate, not a strict D1 usage cap; users sharing an IP can affect one another. Worker requests still count toward the Workers Free request allowance. Cloudflare WAF zone rules, if configured separately, apply before the Worker.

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

The Worker uses five UTC cron schedules: `*/6 * * * *` for recent releases, `1-59/6 * * * *` for the initial accelerated catalog scan, `2-59/6 * * * *` for discovery verification, `15,45 * * * *` for later catalog refreshes, and `20 3 * * *` for artist discovery. At 7 artists per frequent run, a recent scan cycle over 813 profiles takes about 12 hours; the catalog refresh works through the full artist list in about 17 days, so each profile is refreshed within a 30-day cycle. The leaderboard menu and page stay unavailable until the first full catalog refresh completes, preventing partial initial rankings from being presented as complete. An unfinished initial scan is restarted once when the accelerated scan is introduced, so artists skipped by an earlier scan are retried. If an artist’s catalog refresh fails, the scan retries that artist on the next catalog run; a persistent failure prevents the cycle from completing until it is resolved. A successful complete catalog refresh removes releases no longer returned by SoundCloud, without removing releases updated by another scan during the refresh. Historical page fetches are capped at 20 pages per SoundCloud endpoint and artist; reaching the cap with more pages remaining fails the refresh without deleting releases. Cron changes may take several minutes to propagate. Public users can read the dashboard; only authenticated admins can change the tracked artist list.
