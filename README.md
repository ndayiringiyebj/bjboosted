# BJBETA Video Extractor and API

BJBETA extracts supported video sources from a page, presents each available quality,
and can preview or download the source. The local app and the hosted API both use the
existing Node.js extractor. In production, a Cloudflare Worker fronts a separately
hosted Node.js service; Cloudflare Containers, Docker, and WSL are not required.

The extractor recognizes CineBeta/AbyssPlayer links (including QS buttons that use
`abysscdn.com/?v=<slug>`), Dooplay movie server buttons, direct media links, and
supported iframe embeds. It returns sources exposed by each player; hosts that
require human verification are not bypassed.
AgasobanuyeTimes `/watch/tv/<slug>` pages expose their episode and season player
entries through the same supported-player extraction and preview flow.
Timed-out page, player, and decrypt requests are retried once. Entries that still
fail are returned with an error instead of being omitted.

## Run locally

    npm install
    npm start

Or double-click `start.bat`, then open http://localhost:8787.

## Deploy the Node.js extractor

Deploy the project root as a regular Node.js web service on a host such as Render.
For a Render Web Service, select Node as the runtime, use `npm ci` as the build
command and `npm start` as the start command. Use Node.js 24.

Set these environment variables on the Node service:

- `NODE_ENV=production`
- `EXTRACTOR_API_TOKEN` = a new random secret of at least 32 characters
- `EXTRACT_CONCURRENCY` (optional) = simultaneous AbyssPlayer episode decryptions (default `8`, maximum `8`)

The service must have a public HTTPS URL. Keep the token private; the Worker sends it
when calling the extraction, preview, and download endpoints. The service rejects
those requests unless they carry the matching token.

## Configure the approved Render service pool

### Preserve existing BJBETA links

The public Worker hostname and `/v1/extract` and `/v1/media/<token>` paths stay
unchanged. Existing signed media links remain valid only while the same
`MEDIA_TOKEN_SECRET` is kept on the Worker. Render services ask the Worker to
validate relay tickets and signed media links; they do not need that secret. Do not
rotate the secret or remove the current Render service during rollout. While the D1 pool
has no service records, the Worker continues using its existing
`EXTRACTOR_API_URL` fallback. Keep the current service available until pool
extraction, preview, byte-range seeking, and downloads have all been verified.

The Worker can route extraction and video playback across Render services registered
in its D1 database (up to four approved Render accounts). It chooses the healthy
service with the lowest measured relay usage and stops assigning new media links to
that service at 4.5 GB for the current UTC month. The video response is redirected
to Render so the Worker does not relay the video bytes.

Deploy the same Node service to each Render account. Use the same
`EXTRACTOR_API_TOKEN` on every pool member. Keep `MEDIA_TOKEN_SECRET` only in the
Worker environment. Set these additional variables on each Render member:

- `ROUTING_SERVICE_ID` = a unique ID, such as `render-main`
- `ROUTING_USAGE_URL` = `https://bjbeta-api.hopeonbj.workers.dev/_internal/usage`
- `ALLOWED_ORIGINS` = the website origin, such as `https://ingwetvfilms.com`

The service's `/api/health` response reports `poolReady: true` only when these
settings are valid. Its `poolChecks` object identifies invalid service ID,
extractor-token length, or usage URL settings without returning secret values. In the Worker
environment, set `ROUTING_ADMIN_TOKEN` to a
separate random secret of at least 32 characters. From `worker`, apply the D1 schema:

    npm run db:migrate:remote

Open `https://bjbeta-api.hopeonbj.workers.dev/admin`, enter the admin token, and add
each Render service with the same ID as its `ROUTING_SERVICE_ID`. Only HTTPS
`*.onrender.com` service origins are accepted.

When adding a service, enter its current-month bandwidth usage in GB from Render
Metrics. The Worker verifies the service's `/api/health` response before enabling
it, and rejects it without saving if it is not pool-ready. The dashboard then counts
bytes served by each Node service, with usage updates sent in 16 MB
increments and when a response ends. Each relay request also checks the Worker's
cutoff authorization, so an old direct Render URL cannot keep starting requests
after its service reaches the limit. This is still an application-side estimate, not
Render's billing meter; active streams, concurrent traffic, and delayed reports can
exceed the cutoff. Keep watching Render's own workspace bandwidth graph and leave
more headroom if needed.
Cloudflare D1's Free plan has daily read/write limits; the pool stores only one usage
row per service per month, but each usage report writes an update.
The dashboard's usage month rolls over at UTC calendar-month boundaries; if Render's
workspace quota resets on a different schedule, adjust the baseline to match Render
Metrics at its reset.

## Deploy the Cloudflare Worker API

Keep `EXTRACTOR_API_URL` in `worker/wrangler.jsonc` as a fallback origin until the
Render pool is populated. Set `ALLOWED_ORIGINS` to the website that will call the API
and `SOURCE_HOSTS` to the approved source-page domains.

From a terminal in `worker`:

    npm install
    npx wrangler login
    npm run deploy

No Docker CLI or Cloudflare Containers plan is needed. Wrangler prints the deployed
Worker URL; the configured Worker name is `bjbeta-api`.

Add these secrets to the Worker. Use the same `EXTRACTOR_API_TOKEN` value you set on
the Node service; generate a separate value for `MEDIA_TOKEN_SECRET`:

    npx wrangler secret put EXTRACTOR_API_TOKEN
    npx wrangler secret put MEDIA_TOKEN_SECRET
    npx wrangler secret put ROUTING_ADMIN_TOKEN

Generate a secret with:

    node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"

The configured API host is `https://bjbeta-api.hopeonbj.workers.dev`; use the URL
Wrangler reports if your Cloudflare account has a different `workers.dev` subdomain.
The host name should be updated in any site code that calls the API.

## Local Worker development

Copy `worker/.dev.vars.example` to `worker/.dev.vars`. Set a real local
`EXTRACTOR_API_TOKEN` in both `.dev.vars` and the Node process environment, plus a
local `MEDIA_TOKEN_SECRET` in `.dev.vars`. The example points the Worker at
`http://127.0.0.1:8787`, which is permitted for local development only.

In one terminal, start the Node app with its token set:

    $env:EXTRACTOR_API_TOKEN = "your-local-service-token"
    npm start

In a second terminal:

    cd worker
    npm run dev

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
has `url`, which is an alias for `previewUrl`. The preview endpoint supports byte
ranges for seeking. Preview and download links are non-expiring HMAC-signed bearer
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
  extractor's download route fails, the Worker retries the preview stream so
  downstream downloaders can still save it with their own filename.
- `GET /health` — Worker health check.

The Worker accepts only HTTPS input URLs on configured source hosts. Update
`SOURCE_HOSTS` if your authorized source pages use another domain.
