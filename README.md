# BJBETA Video Extractor and API

BJBETA's public API and routing layer run on Cloudflare Workers. In production,
the Worker routes extraction and media playback through a pool of Render services.
Cloudflare Browser Run and direct-source playback remain available as an optional
Cloudflare-only mode, but are not the current production playback path. Remote
upload URLs can use a separate Cloudflare Worker stream that bypasses Render.

Supported inputs include CineBeta/AbyssPlayer pages (including QS `abysscdn.com`
links), Dooplay server buttons, direct media links, supported iframes,
AgasobanuyeTimes `/watch/tv/<slug>` pages. Sources that require human verification
are not bypassed.

## Current Render-pool algorithm

The public hostname remains `https://bjbeta-api.hopeonbj.workers.dev`; IngweTV's
saved links and database do not need to be rewritten.

1. **Extraction:** the Worker reads enabled Render services from D1, excludes
   services at their configured monthly cutoff, then tries the eligible service
   with the lowest recorded usage. Ties are resolved by service ID. Before use, a
   service must pass an authenticated `GET /api/health` check and return both
   `ok: true` and `poolReady: true`. Health, network, and upstream 5xx failures
   cause the Worker to try another eligible service. On success, the Worker signs
   each media URL with the stable `MEDIA_TOKEN_SECRET` and records the selected
   Render service ID in the signed token.
2. **Playback:** the Worker validates the signed token and tries its pinned Render
   service first. Its health check has a 2.5-second timeout. If that service is
   unhealthy or its relay fails, the Worker checks eligible fallback services
   concurrently (also with 2.5-second health timeouts) rather than waiting on
   accounts one-by-one. It then tries healthy services in order: accounts marked
   **Fresh account: prioritize only during playback failover** first, followed by
   normal accounts, with least-used and service ID as tie-breakers. Relay connection
   setup is capped at 8 seconds per service; after response headers arrive, the
   video stream is not subject to that connection timeout. The signed relay ticket
   binds the media token to the selected service, and Range requests are forwarded
   for seeking. Render streams the media and reports transferred bytes to the
   Worker for D1 usage accounting. Older tokens without a pinned service prefer
   `render-main`; if it is unavailable or at its cutoff, the Worker selects another
   healthy service and uses its authenticated `/preview` route.
3. **Fallback:** if every Render relay fails, playback falls back to a direct
   request from the Worker to the signed source URL. That fallback can still fail
   if the source provider rejects the request. Extraction returns an error when
   no eligible Render service is available.
4. **Remote uploads:** each relayed source also gets an `uploadUrl` that streams
   from the Worker directly to the source with the stored Referer and Range
   headers. It bypasses Render when the source accepts Cloudflare's request and is
   suitable for URL-import services that cannot set a Referer themselves. Video
   bytes still pass through Cloudflare; this avoids Render bandwidth accounting
   and a relay hop, not network transfer altogether. If the source rejects the
   Worker request, the Worker falls back to a configured, healthy Render relay.
   The Cloudflare-only staging environment currently has no Render relay configured,
   so sources it cannot fetch directly will fail.

The routing dashboard supports up to **15 Render services**. Each service has its
own enabled state, recorded monthly usage, and cutoff (up to 1,000 GB). Add services
through the BJBETA routing dashboard at `/admin`; use a unique service ID and enter
the current month's Render usage when adding a service. The new-service usage seed
currently accepts 0-20 GB. A service is not enabled unless its health check succeeds.
Use the fresh-account checkbox when an account should be held for playback failover.
This priority does not affect normal extraction selection or requests already
successfully served by a pinned account. Existing services default to normal priority
until explicitly marked.

Keep the existing `MEDIA_TOKEN_SECRET` unchanged; rotating it invalidates saved
links. The `/v1/extract` and `/v1/media/<token>` routes are unchanged, including
for tokens already pinned to Render services.

## Cloudflare-only playback trial and rollback

Cloudflare-only mode remains a staging trial, not the production media path.
An earlier Browser Run implementation selected a Google Cloud Storage source that
returned HTTP 403 with `UserProjectAccountProblem`; this was an upstream response,
not evidence that this project uses Google billing. The staging extractor now
loads player bundles the same way as the legacy Node/JSDOM extractor and matches
its SSSRR source selection for the test player.

The resulting SSSRR URL returns HTTP 206 for a ranged request from this machine
when the player Referer is supplied. Staging's Cloudflare upload proxy still
cannot fetch that source successfully, and staging has no Render relay configured,
so its `/v1/upload` link currently returns HTTP 502. Configure a healthy Render
relay in staging before relying on remote uploads from Referer-protected sources.
No Google Cloud project or billing configuration was added.

After switching playback back through Render, a ranged request for the test video
returned HTTP 206 with `video/mp4` bytes. Production therefore uses
`CLOUDFLARE_ONLY=false`: Cloudflare remains the public API/routing layer, while
Render handles extraction and media relay. Do not enable Cloudflare-only production
mode again without testing extraction and ranged playback against live sources.

## Add another Render service

Create a Render Web Service from this repository for each additional service. Use:

**Build Command**

```text
npm ci --omit=dev --no-audit --no-fund
```

**Start Command**

```text
node server.mjs
```

Do not use the root `npm start` script for a Render service; it starts Wrangler
development mode, not the Node extractor.

Configure these environment variables on every Render service:

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `EXTRACTOR_API_TOKEN` | Shared secret of at least 32 characters; must match the Worker secret |
| `ROUTING_SERVICE_ID` | Unique service ID, exactly matching its routing-dashboard ID |
| `ROUTING_USAGE_URL` | `https://bjbeta-api.hopeonbj.workers.dev/_internal/usage` |
| `ALLOWED_ORIGINS` | `https://ingwetvfilms.com` |

Render supplies `PORT`. Keep secrets in Render's environment settings and Cloudflare
Worker secrets; never commit them or put them in website code.

## Deploy to Cloudflare

The Worker configuration keeps the Browser Run binding and serves the extractor
page from Cloudflare assets for optional Cloudflare-only mode. The production
setting is `CLOUDFLARE_ONLY=false`.

When intentionally testing or using Cloudflare-only mode, Browser Run is
usage-metered. Review Cloudflare's current Browser Run
[pricing](https://developers.cloudflare.com/browser-run/pricing/) and
[limits](https://developers.cloudflare.com/browser-run/limits/) before increasing
refresh concurrency.

From `worker`:

    npm install
    npx wrangler login
    npm run deploy

The configured Worker name is `bjbeta-api`. The extractor interface at `/` and
the extraction APIs at `/v1/extract` and `/api/extract` require the administrator
login configured by `ROUTING_ADMIN_USERNAME` and `ROUTING_ADMIN_PASSWORD`.
Signed media URLs at `/v1/media/<token>` remain available for previews and downloads.

Keep the existing `MEDIA_TOKEN_SECRET` value when deploying this migration. It is
the signing key for saved URLs. `ROUTING_ADMIN_TOKEN` signs admin sessions,
while `ROUTING_ADMIN_USERNAME` and `ROUTING_ADMIN_PASSWORD` are the required login
credentials. Set the password as a Worker secret:

    npx wrangler secret put ROUTING_ADMIN_PASSWORD

Never put these secrets in browser code.

## Run locally

Copy `worker/.dev.vars.example` to `worker/.dev.vars` and provide local values for
`MEDIA_TOKEN_SECRET`, `ROUTING_ADMIN_TOKEN`, `ROUTING_ADMIN_USERNAME`, and
`ROUTING_ADMIN_PASSWORD`. From `worker`:

    npm install
    npm run dev

Wrangler uses the configured Browser Run binding; local browser sessions require
Cloudflare authentication when the binding is remote. Browser Run quotas and charges
apply to remote sessions.

Never commit `.dev.vars` or share its secrets.

## Website integration

For a complete copy-ready form and video-player example, see
[API_INTEGRATION.md](./API_INTEGRATION.md).

The browser can call the Worker directly from the allowed origin; do not put either
backend secret in website code. The request body contains the page URL to extract:

```js
const API_URL = 'https://bjbeta-api.hopeonbj.workers.dev';

async function extractSources(pageUrl) {
  const response = await fetch(`${API_URL}/v1/extract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: pageUrl }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);

  return [
    ...(data.episodes || []).flatMap(episode =>
      (episode.sources || []).map(source => ({
        ...source,
        title: episode.title || episode.name || data.pageTitle || 'Video',
      })),
    ),
    ...(data.direct || []).map(source => ({ ...source, title: data.pageTitle || 'Video' })),
    ...(data.extra || []).map(source => ({ ...source, title: data.pageTitle || 'Video' })),
  ];
}

// pageUrl is the supported HTTPS movie or episode page entered by the user.
const sources = await extractSources(pageUrl);
const results = document.querySelector('#video-results');
results.replaceChildren();

for (const source of sources) {
  const item = document.createElement('section');
  const title = document.createElement('h3');
  title.textContent = `${source.title} - ${source.label || 'Source'}`;

  const video = document.createElement('video');
  video.controls = true;
  video.preload = 'metadata';
  video.src = source.previewUrl;

  const download = document.createElement('a');
  download.href = source.downloadUrl;
  download.textContent = 'Download';

  item.append(title, video, download);
  results.append(item);
}
```

Add an element such as `<div id="video-results"></div>` to the page. A source also
has `url`, which is an alias for `previewUrl`. The Worker media endpoint supports
byte ranges for seeking. Preview and download links are non-expiring HMAC-signed bearer
URLs; anyone with a link can use it. Keep the `MEDIA_TOKEN_SECRET` stable to preserve
existing links, and only publish links where that access is intended. An upstream
provider may still remove or expire its media URL, so BJBETA cannot guarantee that
a video source will remain available forever.

The browser origin must exactly match an entry in `ALLOWED_ORIGINS`, and the input
page must use an HTTPS host listed in `SOURCE_HOSTS`. Never expose
`EXTRACTOR_API_TOKEN` or `MEDIA_TOKEN_SECRET` in client-side code.

## API endpoints

- `POST /v1/extract` — extract sources from an allowed HTTPS page URL.
- `GET /v1/media/<signed-token>` — stream a preview, forwarding Range requests.
- `GET /v1/media/<signed-token>?download=1` — request a named download. If the
- `POST /api/extract` — compatibility alias for `/v1/extract`.
- `GET /v1/media/<signed-token>?download=1` — stream a named download.
- `GET /health` — Worker health check.

The Worker accepts only HTTPS input URLs on configured source hosts. Update
`SOURCE_HOSTS` if your authorized source pages use another domain.
