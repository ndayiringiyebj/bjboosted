# BJBETA API Integration Guide

For the ingwetvfilms.com developer integrating video extraction into the website.

## What the API does

The website sends a supported movie or episode page URL to BJBETA. The API returns
the video sources it finds, with a signed URL for previewing and another for
downloading each source.

- **API base URL:** `https://bjbeta-api.hopeonbj.workers.dev`
- **Allowed browser origin:** `https://ingwetvfilms.com`
- **Extraction endpoint:** `POST /v1/extract`
- **Preview/download URL lifetime:** no expiry

The browser calls the Worker directly. It does not need the Node service URL or any
backend secrets.

## Request

Send JSON containing the page URL:

```http
POST https://bjbeta-api.hopeonbj.workers.dev/v1/extract
Content-Type: application/json

{"url":"https://agasobanuye.cinebeta.net/movies/bad-girls/"}
```

The URL must be HTTPS and its hostname must be in the Worker’s `SOURCE_HOSTS`
configuration. Add other approved source domains there before trying to extract
from them.

## Response fields

The response groups sources into:

- `episodes[]` — source-bearing episode entries, or parent episodes with a
  `parts[]` array when the page lists split episodes (for example, Episode 09
  with Part A and Part B).
- `episodes[].sources` — sources found for a regular episode or player.
- `episodes[].parts[].sources` — sources found for an individual episode part.
- `direct` — direct sources found on the submitted page.
- `extra` — other supported embedded sources.

Each source includes:

| Field | Use |
| --- | --- |
| `label` | Quality or source label, such as `720p` or `HD`. |
| `url` | Alias for `previewUrl`; use `previewUrl` for clarity. |
| `previewUrl` | Signed URL to use as the video player's `src`. Supports byte ranges for seeking. |
| `downloadUrl` | Signed URL that serves the source as a download. |
| `uploadUrl` | Signed BJBETA URL for remote import. Cloudflare supplies the source Referer without requiring the importer to set one. Already-direct sources such as OpenDrive continue to use `url`. |

Episode and part sources may also have `title` or `name` on their parent. These
URLs are signed BJBETA links, not the original media host URLs. The Worker streams
video bytes directly from the signed source, preserving byte-range requests for
seeking. Existing links pinned to former Render services are also handled this way.
For remote URL imports, use `uploadUrl` instead of `previewUrl`. Cloudflare first
fetches the source with its stored Referer and forwards Range requests. Video
bytes still pass through Cloudflare, so this avoids Render bandwidth on successful
direct fetches but is not a zero-transfer link. If the source rejects Cloudflare's
request, the Worker falls back to a configured, healthy Render relay. The staging
environment currently has no Render relay configured, so sources it cannot fetch
directly will fail. The URL serves the source's content type and a `.mp4` download
filename when available. Already-direct sources such as OpenDrive continue to use
their existing URL.

## Browser integration example

Add a simple form and results area to the page:

```html
<form id="extract-form">
  <label for="source-page">Movie or episode page URL</label>
  <input id="source-page" type="url" required>
  <button type="submit">Find videos</button>
</form>
<p id="extract-status" aria-live="polite"></p>
<div id="video-results"></div>
```

Then add this JavaScript. It collects episode, direct, and extra sources, previews
each source in a native video player, and provides a download link:

```js
const API_BASE = 'https://bjbeta-api.hopeonbj.workers.dev';
const form = document.querySelector('#extract-form');
const input = document.querySelector('#source-page');
const status = document.querySelector('#extract-status');
const results = document.querySelector('#video-results');

async function extractSources(pageUrl) {
  const response = await fetch(`${API_BASE}/v1/extract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: pageUrl }),
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error || `Extraction failed (HTTP ${response.status})`);
  }

  return [
    ...(data.episodes || []).flatMap(episode =>
      Array.isArray(episode.parts)
        ? episode.parts.flatMap(part =>
          (part.sources || []).map(source => ({
            ...source,
            title: `${episode.title || episode.name || data.pageTitle || 'Video'} - ${part.title || part.name || 'Part'}`,
          })),
        )
        : (episode.sources || []).map(source => ({
          ...source,
          title: episode.title || episode.name || data.pageTitle || 'Video',
        })),
    ),
    ...(data.direct || []).map(source => ({
      ...source,
      title: data.pageTitle || 'Video',
    })),
    ...(data.extra || []).map(source => ({
      ...source,
      title: data.pageTitle || 'Video',
    })),
  ];
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  results.replaceChildren();
  status.textContent = 'Finding video sources…';

  try {
    const sources = await extractSources(input.value.trim());
    if (!sources.length) {
      status.textContent = 'No sources were found.';
      return;
    }

    for (const source of sources) {
      const item = document.createElement('section');
      const heading = document.createElement('h3');
      heading.textContent = `${source.title} - ${source.label || 'Source'}`;

      const video = document.createElement('video');
      video.controls = true;
      video.preload = 'metadata';
      video.src = source.previewUrl;

      const download = document.createElement('a');
      download.href = source.downloadUrl;
      download.textContent = 'Download';

      item.append(heading, video, download);
      results.append(item);
    }

    status.textContent = `Found ${sources.length} source(s).`;
  } catch (error) {
    status.textContent = error.message;
  }
});
```

## Important notes

- The page origin must exactly match an entry in `ALLOWED_ORIGINS`. The current
  setting allows `https://ingwetvfilms.com`; `https://www.ingwetvfilms.com` is a
  different origin and must be added separately if the site uses it.
- Preview and download links are permanent bearer URLs: anyone who has one can use
  it. Store and publish them only where that access is intended. Links remain valid
  only while the same `MEDIA_TOKEN_SECRET` remains configured on the Worker and the
  upstream media source still exists and permits access; BJBETA cannot guarantee
  that a third-party source URL will work forever.
- Download links use the same signed media route with `?download=1`; the Worker
  forwards range requests and supplies the saved filename.
- Do not put `EXTRACTOR_API_TOKEN` or `MEDIA_TOKEN_SECRET` in browser code. They are
  server-side secrets and are not needed for this integration.
- CORS controls which browser origins can read responses; it is not API
  authentication. Keep the Worker’s source-host allowlist and rate limits
  appropriately configured.
- The API returns errors as JSON, for example `{"error":"URL must be HTTPS and use an allowed source host"}`.
  Check `response.ok` and show the returned error to the user.

## Endpoints

- `POST /v1/extract` — extract sources from an allowed HTTPS page URL.
- `POST /api/extract` — compatibility alias for `/v1/extract`.
- `GET /v1/upload/<signed-token>` — stream a remote-import URL through Cloudflare with the stored source Referer, bypassing Render.
- `GET /v1/media/<signed-token>` — stream a preview, forwarding Range requests.
- `GET /v1/media/<signed-token>?download=1` — stream a named download.
- `GET /health` — Worker health check, including the configured extraction runtime.
