# BJBETA Video Extractor and API

BJBETA extracts supported video sources from a page, presents each available quality,
and can preview or download the source. The local app and the hosted API both use the
existing Node.js extractor. In production, a Cloudflare Worker fronts a separately
hosted Node.js service; Cloudflare Containers, Docker, and WSL are not required.

The extractor recognizes CineBeta/AbyssPlayer links, Dooplay movie server buttons,
direct media links, and supported iframe embeds. It returns sources exposed by each
player; hosts that require human verification are not bypassed.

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

The service must have a public HTTPS URL. Keep the token private; the Worker sends it
when calling the extraction, preview, and download endpoints. The service rejects
those requests unless they carry the matching token.

## Deploy the Cloudflare Worker API

Set `EXTRACTOR_API_URL` in `worker/wrangler.jsonc` to the Node service's HTTPS origin
(for example, `https://your-service.onrender.com`). Do not include an endpoint path.
Set `ALLOWED_ORIGINS` to the website that will call the API and `SOURCE_HOSTS` to the
approved source-page domains.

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

Generate a secret with:

    node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"

The configured API host is `https://bjbeta-api.hopeonbj.workers.dev`; use the URL
Wrangler reports if your Cloudflare account has a different `workers.dev` subdomain.
The host name should be updated in any site code that calls the API.

## Local Worker development

Copy `worker/.dev.vars.example` to `worker/.dev.vars`. Set a real local
`EXTRACTOR_API_TOKEN` in both `.dev.vars` and the Node process environment, plus a
separate `MEDIA_TOKEN_SECRET`. The example points the Worker at
`http://127.0.0.1:8787`, which is permitted for local development only.

In one terminal, start the Node app with its token set:

    $env:EXTRACTOR_API_TOKEN = "your-local-service-token"
    npm start

In a second terminal:

    cd worker
    npm run dev

Never commit `.dev.vars` or share its secrets.

## API usage

Send a JSON request from an allowed website:

    fetch('https://bjbeta-api.hopeonbj.workers.dev/v1/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://agasobanuye.cinebeta.net/movies/bad-girls/' })
    })

Each source includes `previewUrl` and `downloadUrl`; `url` is also set to the preview
URL for convenience. Preview URLs support byte-range requests. Both links are
HMAC-signed and expire after 30 minutes; treat them as bearer URLs and avoid sharing
them outside their intended use. Use the preview URL as a `<video src>` and the
download URL as a download link.

## API endpoints

- `POST /v1/extract` — extract sources from an allowed HTTPS page URL.
- `GET /v1/media/<signed-token>` — stream a preview, forwarding Range requests.
- `GET /v1/media/<signed-token>?download=1` — stream a download with a filename.
- `GET /health` — Worker health check.

The Worker accepts only HTTPS input URLs on configured source hosts. Update
`SOURCE_HOSTS` if your authorized source pages use another domain.
