import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './index.js';
import {
  createMediaToken,
  createRelayTicket,
  readMediaToken,
  readRelayTicket,
} from './media-token.js';

const secret = 'local-test-signing-secret-with-32-characters';
const serviceToken = 'local-test-service-secret-with-32-characters';
const env = {
  ALLOWED_ORIGINS: 'https://site.example',
  SOURCE_HOSTS: 'cinebeta.net',
  EXTRACTOR_API_URL: 'https://extractor.example',
  EXTRACTOR_API_TOKEN: serviceToken,
  MEDIA_TOKEN_SECRET: secret,
};

test('health reports Render routing when Cloudflare-only mode is disabled', async () => {
  const response = await worker.fetch(
    new Request('https://api.example/health'),
    { ...env, CLOUDFLARE_ONLY: 'false', BROWSER: {} },
  );
  assert.deepEqual(await response.json(), {
    ok: true,
    service: 'BJBETA API',
    extraction: 'render-pool',
    cloudflareOnly: false,
  });
});

test('Cloudflare-only extraction fails explicitly when Browser Run is not configured', async () => {
  const authenticated = await createAuthenticatedEnv();
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error('unexpected upstream request');
  };
  try {
    const response = await worker.fetch(new Request('https://api.example/api/extract', {
      method: 'POST',
      headers: {
        Cookie: authenticated.cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://cinebeta.net/movie/' }),
    }), { ...authenticated.env, CLOUDFLARE_ONLY: 'true', BROWSER: undefined });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: 'Cloudflare Browser Run is not configured',
    });
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('protected UI requires the administrator session and uses the same login credentials', async () => {
  let assetRequests = 0;
  const assets = {
    fetch: async () => {
      assetRequests++;
      return new Response('protected extractor', {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    },
  };
  const loginEnv = {
    ...env,
    ASSETS: assets,
    ROUTING_DB: createLoginDatabase(),
    ROUTING_ADMIN_TOKEN: 'local-test-admin-secret-with-32-characters',
    ROUTING_ADMIN_USERNAME: 'dashboard-owner',
    ROUTING_ADMIN_PASSWORD: 'Passw0rd',
  };

  const anonymous = await worker.fetch(new Request('https://api.example/'), loginEnv);
  assert.equal(anonymous.status, 200);
  const loginPage = await anonymous.text();
  assert.match(loginPage, />Login<\/button>/);
  assert.doesNotMatch(loginPage, /BJBETA Admin|Sign in with|<label/);
  assert.equal(assetRequests, 0);

  const login = await worker.fetch(new Request('https://api.example/admin/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'dashboard-owner',
      password: 'Passw0rd',
    }),
  }), loginEnv);
  assert.equal(login.status, 200);
  assert.match(login.headers.get('Set-Cookie'), /Path=\//);
  const cookie = login.headers.get('Set-Cookie').split(';')[0];

  const authenticated = await worker.fetch(new Request('https://api.example/', {
    headers: { Cookie: cookie },
  }), loginEnv);
  assert.equal(authenticated.status, 200);
  assert.equal(await authenticated.text(), 'protected extractor');
  assert.equal(assetRequests, 1);

  const anonymousApi = await worker.fetch(new Request('https://api.example/v1/extract', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://cinebeta.net/movie/' }),
  }), loginEnv);
  assert.equal(anonymousApi.status, 401);

  const protectedApi = await worker.fetch(new Request('https://api.example/v1/extract', {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ url: 'https://evil.example/movie/' }),
  }), loginEnv);
  assert.equal(protectedApi.status, 400);
});

test('Cloudflare-only media playback bypasses Render for links pinned to old services', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/1',
    name: 'Sample.mp4',
  }, secret, { serviceId: 'render-account-2', permanent: true });
  const originalFetch = globalThis.fetch;
  let upstreamRequest;
  globalThis.fetch = async request => {
    upstreamRequest = request;
    return new Response('range bytes', {
      status: 206,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Range': 'bytes 10-19/100',
      },
    });
  };
  try {
    const response = await worker.fetch(new Request(
      `https://api.example/v1/media/${token}`,
      { headers: { Range: 'bytes=10-19' } },
    ), {
      MEDIA_TOKEN_SECRET: secret,
      CLOUDFLARE_ONLY: 'true',
      ROUTING_DB: { prepare() { throw new Error('Render routing must not be queried'); } },
    });
    assert.equal(response.status, 206);
    assert.equal(upstreamRequest.url, 'https://cdn.example/video.mp4');
    assert.equal(upstreamRequest.headers.get('Range'), 'bytes=10-19');
    assert.equal(upstreamRequest.headers.get('Referer'), 'https://player.example/embed/1');
    assert.equal(await response.text(), 'range bytes');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function createLoginDatabase() {
  const attempts = new Map();
  const challenges = new Map();
  return {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            all: async () => ({ results: [] }),
            first: async () => {
              if (sql.includes('FROM dashboard_verification_challenges')) {
                return challenges.get(values[0]) || null;
              }
              return attempts.get(values[0]) || null;
            },
            run: async () => {
              if (sql.includes('INSERT INTO dashboard_login_attempts')) {
                const [clientKey, now, windowSeconds, maxAttempts] = values;
                const previous = attempts.get(clientKey);
                if (!previous || previous.window_started_at <= now - windowSeconds) {
                  attempts.set(clientKey, {
                    attempts: 1,
                    window_started_at: now,
                    locked_until: 0,
                  });
                } else {
                  const failures = previous.attempts + 1;
                  attempts.set(clientKey, {
                    attempts: failures,
                    window_started_at: previous.window_started_at,
                    locked_until: failures >= maxAttempts ? now + windowSeconds : previous.locked_until,
                  });
                }
              } else if (sql.includes('INSERT INTO dashboard_verification_challenges')) {
                const [challengeId, codeHash, expiresAt] = values;
                challenges.set(challengeId, {
                  code_hash: codeHash,
                  expires_at: expiresAt,
                  attempts: 0,
                });
              } else if (sql.includes('UPDATE dashboard_verification_challenges')) {
                const challenge = challenges.get(values[0]);
                if (challenge) challenge.attempts += 1;
              } else if (sql.includes('DELETE FROM dashboard_login_attempts')) {
                attempts.delete(values[0]);
              } else if (sql.includes('DELETE FROM dashboard_verification_challenges')) {
                challenges.delete(values[0]);
              }
              return {};
            },
          };
        },
      };
    },
  };
}

async function createAuthenticatedEnv(overrides = {}) {
  const authenticatedEnv = {
    ...env,
    ROUTING_DB: createLoginDatabase(),
    ROUTING_ADMIN_TOKEN: 'local-test-admin-secret-with-32-characters',
    ROUTING_ADMIN_USERNAME: 'dashboard-owner',
    ROUTING_ADMIN_PASSWORD: 'Passw0rd',
    ...overrides,
  };
  const response = await worker.fetch(new Request('https://api.example/admin/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'dashboard-owner',
      password: 'Passw0rd',
    }),
  }), authenticatedEnv);
  assert.equal(response.status, 200);
  return {
    env: authenticatedEnv,
    cookie: response.headers.get('Set-Cookie').split(';')[0],
  };
}

test('extraction authenticates to the Node service and signs returned media URLs', async () => {
  const authenticated = await createAuthenticatedEnv();
  const originalFetch = globalThis.fetch;
  let upstreamRequest;
  globalThis.fetch = async request => {
    upstreamRequest = request;
    return Response.json({
      pageTitle: 'Sample',
      episodes: [{
        title: 'Episode 09',
        parts: [{
          title: 'Part A',
          sources: [{
            label: '720p',
            url: 'https://cdn.example/episode-09-a.mp4',
            referer: 'https://player.example/episode-09-a',
          }],
        }],
      }],
      direct: [{
        label: 'HD',
        url: 'https://cdn.example/video.mp4',
        referer: 'https://player.example/video',
      }],
      extra: [],
    });
  };

  try {
    const request = new Request('https://api.example/v1/extract', {
      method: 'POST',
      headers: {
        Cookie: authenticated.cookie,
        Origin: 'https://site.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://cinebeta.net/movie/' }),
    });
    const response = await worker.fetch(request, authenticated.env);
    const data = await response.json();

    assert.equal(response.status, 200);
    assert.equal(upstreamRequest.url, 'https://extractor.example/api/extract');
    assert.equal(upstreamRequest.headers.get('Authorization'), `Bearer ${serviceToken}`);
    const part = data.episodes[0].parts[0];
    const partToken = new URL(part.sources[0].previewUrl).pathname.split('/').pop();
    const partMedia = await readMediaToken(partToken, secret);
    assert.equal(part.title, 'Part A');
    assert.equal(part.sources[0].downloadUrl, `${part.sources[0].previewUrl}?download=1`);
    assert.equal(
      part.sources[0].uploadUrl,
      `https://api.example/v1/upload/${partToken}`,
    );
    assert.equal(partMedia.url, 'https://cdn.example/episode-09-a.mp4');
    assert.equal(partMedia.ref, 'https://player.example/episode-09-a');
    assert.equal(partMedia.name, 'Episode 09 - Part A - 720p.mp4');
    const token = new URL(data.direct[0].previewUrl).pathname.split('/').pop();
    assert.equal(data.direct[0].url, data.direct[0].previewUrl);
    assert.equal(data.direct[0].downloadUrl, `${data.direct[0].previewUrl}?download=1`);
    assert.equal(data.direct[0].uploadUrl, `https://api.example/v1/upload/${token}`);
    const media = await readMediaToken(token, secret);
    assert.equal(media.url, 'https://cdn.example/video.mp4');
    assert.equal(media.ref, 'https://player.example/video');
    assert.equal(media.exp, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('direct QS Abyss CDN pages are accepted when their host is allow-listed', async () => {
  const authenticated = await createAuthenticatedEnv();
  const originalFetch = globalThis.fetch;
  let upstreamRequest;
  globalThis.fetch = async request => {
    upstreamRequest = request;
    return Response.json({ pageTitle: 'QS', episodes: [], direct: [], extra: [] });
  };

  try {
    const request = new Request('https://api.example/v1/extract', {
      method: 'POST',
      headers: {
        Cookie: authenticated.cookie,
        Origin: 'https://site.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://abysscdn.com/?v=vSClMzbBD' }),
    });
    const response = await worker.fetch(request, {
      ...authenticated.env,
      SOURCE_HOSTS: 'cinebeta.net,abysscdn.com',
    });

    assert.equal(response.status, 200);
    assert.equal((await upstreamRequest.json()).url, 'https://abysscdn.com/?v=vSClMzbBD');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('AgasobanuyeTimes episode sources are signed for preview', async () => {
  const authenticated = await createAuthenticatedEnv();
  const originalFetch = globalThis.fetch;
  const sourceUrl = 'https://cdn.example/episode-1.mp4';
  const catalog = {
    pageTitle: 'Sample Series',
    episodes: [{
      title: 'Season 1 - Episode 1: Pilot',
      episodeNumber: 1,
      sources: [{ label: '720p', url: sourceUrl, referer: 'https://player.example/episode-1' }],
    }],
    direct: [],
    extra: [],
  };
  let upstreamRequest;
  globalThis.fetch = async request => {
    upstreamRequest = request;
    return Response.json(catalog);
  };

  try {
    const request = new Request('https://api.example/v1/extract', {
      method: 'POST',
      headers: {
        Cookie: authenticated.cookie,
        Origin: 'https://site.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url: 'https://www.agasobanuyetimes.com/watch/tv/side-story-o-ox-volant-6o8jvi',
      }),
    });
    const response = await worker.fetch(request, {
      ...authenticated.env,
      SOURCE_HOSTS: 'agasobanuyetimes.com',
    });
    const data = await response.json();

    assert.equal(response.status, 200);
    assert.equal((await upstreamRequest.json()).url,
      'https://www.agasobanuyetimes.com/watch/tv/side-story-o-ox-volant-6o8jvi');
    assert.equal(data.episodes[0].episodeNumber, 1);
    assert.equal(data.episodes[0].sources[0].previewUrl, data.episodes[0].sources[0].url);
    const token = new URL(data.episodes[0].sources[0].previewUrl).pathname.split('/').pop();
    const media = await readMediaToken(token, secret);
    assert.equal(media.url, sourceUrl);
    assert.equal(media.ref, 'https://player.example/episode-1');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('direct root-domain AbyssPlayer links pass the configured source-host gate', async () => {
  const authenticated = await createAuthenticatedEnv();
  const originalFetch = globalThis.fetch;
  let upstreamRequest;
  globalThis.fetch = async request => {
    upstreamRequest = request;
    return Response.json({ pageTitle: 'Episode', episodes: [], direct: [], extra: [] });
  };

  try {
    const request = new Request('https://api.example/v1/extract', {
      method: 'POST',
      headers: {
        Cookie: authenticated.cookie,
        Origin: 'https://site.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://abyssplayer.com/example-slug' }),
    });
    const response = await worker.fetch(request, {
      ...authenticated.env,
      SOURCE_HOSTS: 'abyssplayer.com',
    });

    assert.equal(response.status, 200);
    assert.equal((await upstreamRequest.json()).url, 'https://abyssplayer.com/example-slug');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('CineBeta download URLs pass the configured source-host gate', async () => {
  const authenticated = await createAuthenticatedEnv();
  const originalFetch = globalThis.fetch;
  let upstreamRequest;
  globalThis.fetch = async request => {
    upstreamRequest = request;
    return Response.json({ pageTitle: 'SHOOTING STARS S01', episodes: [], direct: [], extra: [] });
  };

  try {
    const pageUrl = 'https://www.cinebeta.net/reba/download/video/file.php?id=cb_d8095e590c004d5c';
    const request = new Request('https://api.example/v1/extract', {
      method: 'POST',
      headers: {
        Cookie: authenticated.cookie,
        Origin: 'https://site.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: pageUrl }),
    });
    const response = await worker.fetch(request, authenticated.env);

    assert.equal(response.status, 200);
    assert.equal((await upstreamRequest.json()).url, pageUrl);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('CineBeta download servers use the authorized OpenDrive API URLs', async () => {
  const authenticated = await createAuthenticatedEnv();
  const originalFetch = globalThis.fetch;
  const pageUrl = 'https://www.cinebeta.net/reba/download/video/file.php?id=cb_d8095e590c004d5c';
  const openDriveUrl = 'https://web.opendrive.com/api/v1/download/file.json/NzhfODg2NjY1MTNfVGxRcXU?inline=0';
  globalThis.fetch = async () => Response.json({
    pageTitle: 'SHOOTING STARS S01',
    episodes: [],
    direct: [{
      label: 'direct',
      url: 'https://od.lk/d/NzhfODg2NjY1MTNfVGxRcXU/CINEBETA%20-%20SHOOTING%20STARS%20S01%20EP%2001.mp4',
      referer: pageUrl,
    }],
    extra: [],
  });

  try {
    const request = new Request('https://api.example/v1/extract', {
      method: 'POST',
      headers: {
        Cookie: authenticated.cookie,
        Origin: 'https://site.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: pageUrl }),
    });
    const response = await worker.fetch(request, authenticated.env);
    const data = await response.json();

    assert.equal(response.status, 200);
    assert.equal(data.direct[0].label, 'SHOOTING STARS S01 EP 01');
    assert.equal(data.direct[0].url, openDriveUrl);
    assert.equal(data.direct[0].previewUrl, openDriveUrl);
    assert.equal(data.direct[0].downloadUrl, openDriveUrl);
    assert.equal(data.direct[0].url.startsWith('https://api.example'), false);
    assert.equal(data.direct[0].uploadUrl, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('signed media proxy forwards Range and Node-service authentication', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/1',
    name: 'Sample.mp4',
  }, secret);
  const originalFetch = globalThis.fetch;
  let upstreamRequest;
  globalThis.fetch = async request => {
    upstreamRequest = request;
    return new Response('video bytes', {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-10/100' },
    });
  };

  try {
    const request = new Request(`https://api.example/v1/media/${token}`, {
      headers: { Range: 'bytes=0-10' },
    });
    const response = await worker.fetch(request, env);

    assert.equal(response.status, 206);
    assert.equal(upstreamRequest.url, 'https://extractor.example/preview?url=https%3A%2F%2Fcdn.example%2Fvideo.mp4&ref=https%3A%2F%2Fplayer.example%2Fembed%2F1');
    assert.equal(upstreamRequest.headers.get('Authorization'), `Bearer ${serviceToken}`);
    assert.equal(upstreamRequest.headers.get('Range'), 'bytes=0-10');
    assert.equal(await response.text(), 'video bytes');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('direct upload links stream through Cloudflare with the source Referer and bypass Render', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/1',
    name: 'Sample - HD.mp4',
  }, secret);
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async request => {
    requests.push(request);
    return new Response('video bytes', {
      status: 206,
      headers: {
        'Accept-Ranges': 'bytes',
        'Content-Range': 'bytes 0-10/100',
        'Content-Type': 'video/mp4',
      },
    });
  };

  try {
    const request = new Request(`https://api.example/v1/upload/${token}`, {
      headers: { Range: 'bytes=0-10' },
    });
    const response = await worker.fetch(request, {
      ALLOWED_ORIGINS: 'https://site.example',
      MEDIA_TOKEN_SECRET: secret,
    });

    assert.equal(response.status, 206);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://cdn.example/video.mp4');
    assert.equal(requests[0].redirect, 'follow');
    assert.equal(requests[0].headers.get('Referer'), 'https://player.example/embed/1');
    assert.equal(requests[0].headers.get('Range'), 'bytes=0-10');
    assert.equal(response.headers.get('Content-Type'), 'video/mp4');
    assert.equal(response.headers.get('Content-Disposition'), 'attachment; filename="Sample - HD.mp4"');
    assert.equal(await response.text(), 'video bytes');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('upload proxy preserves Referer and Range through the SSSRR tunnel redirect', async () => {
  const token = await createMediaToken({
    url: 'https://i34mbcqo17.sssrr.org/sora/asset',
    ref: 'https://player.abyssplayer.com/kAiwzd8wv',
    name: 'Sample - 360p.mp4',
  }, secret);
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async request => {
    requests.push(request);
    if (requests.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://cooling-test-serum-gender.trycloudflare.com/sora/asset' },
      });
    }
    return new Response('range bytes', {
      status: 206,
      headers: {
        'Content-Range': 'bytes 0-10/100',
        'Content-Type': 'video/mp4',
      },
    });
  };

  try {
    const request = new Request(`https://api.example/v1/upload/${token}`, {
      headers: { Range: 'bytes=0-10' },
    });
    const response = await worker.fetch(request, {
      ALLOWED_ORIGINS: 'https://site.example',
      MEDIA_TOKEN_SECRET: secret,
    });

    assert.equal(response.status, 206);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, 'https://i34mbcqo17.sssrr.org/sora/asset');
    assert.equal(requests[1].url, 'https://cooling-test-serum-gender.trycloudflare.com/sora/asset');
    for (const upstreamRequest of requests) {
      assert.equal(upstreamRequest.redirect, 'manual');
      assert.equal(upstreamRequest.headers.get('Referer'), 'https://player.abyssplayer.com/kAiwzd8wv');
      assert.equal(upstreamRequest.headers.get('Range'), 'bytes=0-10');
    }
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-10/100');
    assert.equal(await response.text(), 'range bytes');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('upload proxy rejects SSSRR redirects outside its tunnel domain', async () => {
  const token = await createMediaToken({
    url: 'https://i34mbcqo17.sssrr.org/sora/asset',
    ref: 'https://player.abyssplayer.com/kAiwzd8wv',
    name: 'Sample - 360p.mp4',
  }, secret);
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return new Response(null, {
      status: 302,
      headers: { Location: 'https://evil.example/collect' },
    });
  };

  try {
    const response = await worker.fetch(
      new Request(`https://api.example/v1/upload/${token}`, { headers: { Range: 'bytes=0-10' } }),
      { ALLOWED_ORIGINS: 'https://site.example', MEDIA_TOKEN_SECRET: secret },
    );

    assert.equal(response.status, 502);
    assert.equal(requests, 1);
    assert.deepEqual(await response.json(), {
      error: 'direct source rejected the request and Render relay is not configured',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Cloudflare-only upload links fall back to Render when the source rejects the Worker request', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/1',
    name: 'Sample - HD.mp4',
  }, secret, { serviceId: 'render-a' });
  const services = [{
    id: 'render-a',
    name: 'A',
    base_url: 'https://a.onrender.com',
    enabled: 1,
    used_bytes: 0,
    cutoff_bytes: 1_000_000_000_000,
  }];
  const database = {
    prepare() {
      return { bind: () => ({ all: async () => ({ results: services }) }) };
    },
  };
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async request => {
    const requestUrl = new URL(request.url || request);
    requests.push({ request, url: requestUrl });
    if (requestUrl.hostname === 'cdn.example') {
      return new Response('upstream denied', { status: 403 });
    }
    if (requestUrl.pathname === '/api/health') {
      return Response.json({ ok: true, poolReady: true });
    }
    return new Response('Render video', {
      status: 206,
      headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-10/100' },
    });
  };

  try {
    const response = await worker.fetch(new Request(`https://api.example/v1/upload/${token}`, {
      headers: { Range: 'bytes=0-10' },
    }), { ...env, CLOUDFLARE_ONLY: 'true', ROUTING_DB: database });

    assert.equal(response.status, 206);
    assert.equal(requests[0].url.href, 'https://cdn.example/video.mp4');
    assert.equal(requests[0].request.headers.get('Referer'), 'https://player.example/embed/1');
    assert.equal(requests[1].url.pathname, '/api/health');
    assert.equal(requests[2].url.pathname, `/media-relay/${token}`);
    assert.equal(requests[2].url.searchParams.get('download'), '1');
    assert.equal(requests[2].request.headers.get('Range'), 'bytes=0-10');
    assert.equal(await response.text(), 'Render video');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('signed download proxy forwards its filename and Node-service authentication', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/1',
    name: 'Sample - HD.mp4',
  }, secret);
  const originalFetch = globalThis.fetch;
  let upstreamRequest;
  globalThis.fetch = async request => {
    upstreamRequest = request;
    return new Response('download bytes');
  };

  try {
    const request = new Request(`https://api.example/v1/media/${token}?download=1`);
    const response = await worker.fetch(request, env);
    const upstreamUrl = new URL(upstreamRequest.url);

    assert.equal(response.status, 200);
    assert.equal(upstreamUrl.pathname, '/download');
    assert.equal(upstreamUrl.searchParams.get('name'), 'Sample - HD.mp4');
    assert.equal(upstreamRequest.headers.get('Authorization'), `Bearer ${serviceToken}`);
    assert.equal(await response.text(), 'download bytes');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('download mode falls back to the preview stream when the Node download route fails', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/1',
    name: 'Sample - HD.mp4',
  }, secret, { permanent: true });
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async request => {
    requests.push(request);
    if (new URL(request.url).pathname === '/download') {
      return new Response('download route failed', { status: 404 });
    }
    return new Response('video bytes', {
      status: 206,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Range': 'bytes 0-10/100',
      },
    });
  };

  try {
    const request = new Request(`https://api.example/v1/media/${token}?download=1`);
    const response = await worker.fetch(request, env);
    const fallbackUrl = new URL(requests[1].url);

    assert.equal(response.status, 206);
    assert.equal(fallbackUrl.pathname, '/preview');
    assert.equal(fallbackUrl.searchParams.has('name'), false);
    assert.equal(requests[1].headers.get('Authorization'), `Bearer ${serviceToken}`);
    assert.equal(await response.text(), 'video bytes');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pool media links proxy through their pinned healthy Render service', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/1',
    name: 'Sample.mp4',
  }, secret, { serviceId: 'render-a' });
  const services = [
    { id: 'render-a', name: 'A', base_url: 'https://a.onrender.com', enabled: 1, used_bytes: 1_000 },
    { id: 'render-b', name: 'B', base_url: 'https://b.onrender.com', enabled: 1, used_bytes: 2_000 },
  ];
  const database = {
    prepare() {
      return {
        bind(...values) {
          return {
            all: async () => ({ results: services }),
          };
        },
      };
    },
  };
  const originalFetch = globalThis.fetch;
  let healthChecks = 0;
  let relayRequest;
  globalThis.fetch = async request => {
    const requestUrl = new URL(request.url || request);
    if (requestUrl.pathname === '/api/health') {
      healthChecks++;
      return Response.json({ ok: true, poolReady: true });
    }
    relayRequest = request;
    return new Response('pinned video', {
      status: 206,
      headers: {
        'Content-Range': 'bytes 0-10/100',
        'Accept-Ranges': 'bytes',
        'Content-Type': 'video/mp4',
      },
    });
  };

  try {
    const request = new Request(`https://api.example/v1/media/${token}?download=1`, {
      headers: { Range: 'bytes=0-10' },
    });
    const response = await worker.fetch(request, {
      ...env,
      EXTRACTOR_API_URL: '',
      CLOUDFLARE_ONLY: 'false',
      BROWSER: {},
      ROUTING_DB: database,
    });

    assert.equal(response.status, 206);
    const relayUrl = new URL(relayRequest.url);
    assert.equal(relayUrl.origin, 'https://a.onrender.com');
    assert.equal(relayUrl.pathname, `/media-relay/${token}`);
    assert.equal(relayUrl.searchParams.get('download'), '1');
    const relayTicket = await readRelayTicket(relayUrl.searchParams.get('ticket'), secret);
    assert.equal(relayTicket.serviceId, 'render-a');
    assert.equal(relayTicket.mediaToken, token);
    assert.equal(relayRequest.method, 'GET');
    assert.equal(relayRequest.headers.get('Range'), 'bytes=0-10');
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-10/100');
    assert.equal(await response.text(), 'pinned video');
    assert.equal(healthChecks, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('legacy media links proxy through render-main within its temporary 5 GB cutoff', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    name: 'Sample.mp4',
  }, secret);
  const services = [
    {
      id: 'render-main',
      name: 'Main',
      base_url: 'https://main.onrender.com',
      enabled: 1,
      used_bytes: 4_800_000_000,
      cutoff_bytes: 5_000_000_000,
    },
    {
      id: 'render-account-2',
      name: 'Account 2',
      base_url: 'https://account-2.onrender.com',
      enabled: 1,
      used_bytes: 0,
      cutoff_bytes: 4_500_000_000,
    },
  ];
  const usageWrites = [];
  const database = {
    prepare() {
      return {
        bind(...values) {
          return {
            all: async () => ({ results: services }),
            run: async () => usageWrites.push(values),
          };
        },
      };
    },
  };
  const originalFetch = globalThis.fetch;
  let healthChecks = 0;
  let extractorRequest;
  globalThis.fetch = async request => {
    const requestUrl = new URL(request.url || request);
    if (requestUrl.pathname === '/api/health') {
      healthChecks++;
      return Response.json({ ok: true, poolReady: true });
    }
    extractorRequest = request;
    assert.equal(requestUrl.pathname, '/preview');
    return new Response('proxied video', {
      status: 206,
      headers: {
        'Content-Range': 'bytes 0-12/100',
        'Accept-Ranges': 'bytes',
      },
    });
  };

  try {
    const response = await worker.fetch(
      new Request(`https://api.example/v1/media/${token}`, {
        headers: { Range: 'bytes=0-12' },
      }),
      { ...env, EXTRACTOR_API_URL: '', ROUTING_DB: database },
    );
    const extractorUrl = new URL(extractorRequest.url);

    assert.equal(response.status, 206);
    assert.equal(extractorUrl.origin, 'https://main.onrender.com');
    assert.equal(extractorUrl.pathname, '/preview');
    assert.equal(extractorUrl.searchParams.get('url'), 'https://cdn.example/video.mp4');
    assert.equal(extractorRequest.headers.get('Authorization'), `Bearer ${serviceToken}`);
    assert.equal(extractorRequest.headers.get('Range'), 'bytes=0-12');
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-12/100');
    assert.equal(await response.text(), 'proxied video');
    assert.equal(usageWrites.length, 1);
    assert.equal(usageWrites[0][0], 'render-main');
    assert.equal(usageWrites[0][2], Buffer.byteLength('proxied video'));
    assert.equal(healthChecks, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('legacy media links use a healthy pool service if render-main is at its cutoff', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
  }, secret);
  const services = [
    {
      id: 'render-main',
      name: 'Main',
      base_url: 'https://main.onrender.com',
      enabled: 1,
      used_bytes: 5_000_000_000,
      cutoff_bytes: 5_000_000_000,
    },
    {
      id: 'render-account-2',
      name: 'Account 2',
      base_url: 'https://account-2.onrender.com',
      enabled: 1,
      used_bytes: 0,
      cutoff_bytes: 4_500_000_000,
    },
  ];
  const usageWrites = [];
  const database = {
    prepare() {
      return {
        bind(...values) {
          return {
            all: async () => ({ results: services }),
            run: async () => usageWrites.push(values),
          };
        },
      };
    },
  };
  const originalFetch = globalThis.fetch;
  let previewHost;
  globalThis.fetch = async request => {
    const requestUrl = new URL(request.url || request);
    if (requestUrl.pathname === '/api/health') {
      assert.equal(requestUrl.host, 'account-2.onrender.com');
      return Response.json({ ok: true, poolReady: true });
    }
    previewHost = requestUrl.host;
    return new Response('account 2 video', {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-13/100' },
    });
  };

  try {
    const response = await worker.fetch(
      new Request(`https://api.example/v1/media/${token}`),
      { ...env, ROUTING_DB: database },
    );
    assert.equal(response.status, 206);
    assert.equal(previewHost, 'account-2.onrender.com');
    assert.equal(await response.text(), 'account 2 video');
    assert.equal(usageWrites[0][0], 'render-account-2');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pinned media falls back to its signed CDN source when its Render service is unhealthy', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/1',
    name: 'Sample video.mp4',
  }, secret, { serviceId: 'render-account-2' });
  const services = [{
    id: 'render-account-2',
    name: 'Account 2',
    base_url: 'https://account-2.onrender.com',
    enabled: 1,
    used_bytes: 0,
    cutoff_bytes: 1_000_000_000_000,
  }];
  const database = {
    prepare() {
      return { bind: () => ({ all: async () => ({ results: services }) }) };
    },
  };
  const originalFetch = globalThis.fetch;
  let sourceRequest;
  globalThis.fetch = async request => {
    const requestUrl = new URL(request.url || request);
    if (requestUrl.pathname === '/api/health') {
      return Response.json({ ok: false, poolReady: false }, { status: 503 });
    }
    sourceRequest = request;
    return new Response('direct source bytes', {
      status: 206,
      headers: {
        'Content-Range': 'bytes 0-18/100',
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
      },
    });
  };

  try {
    const response = await worker.fetch(new Request(`https://api.example/v1/media/${token}`, {
      headers: { Range: 'bytes=0-18' },
    }), { ...env, ROUTING_DB: database });

    assert.equal(response.status, 206);
    assert.equal(new URL(sourceRequest.url).href, 'https://cdn.example/video.mp4');
    assert.equal(sourceRequest.headers.get('Range'), 'bytes=0-18');
    assert.equal(sourceRequest.headers.get('Referer'), 'https://player.example/embed/1');
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-18/100');
    assert.equal(await response.text(), 'direct source bytes');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pinned media fails over to another Render service when its pinned service is unhealthy', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/1',
    name: 'Sample.mp4',
  }, secret, { serviceId: 'render-a' });
  const services = [
    { id: 'render-a', name: 'A', base_url: 'https://a.onrender.com', enabled: 1, used_bytes: 0 },
    { id: 'render-b', name: 'B', base_url: 'https://b.onrender.com', enabled: 1, used_bytes: 100 },
  ];
  const database = {
    prepare() {
      return { bind: () => ({ all: async () => ({ results: services }) }) };
    },
  };
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async request => {
    const url = new URL(request.url || request);
    requests.push(url);
    if (url.pathname === '/api/health' && url.host === 'a.onrender.com') {
      return Response.json({ ok: false, poolReady: false }, { status: 503 });
    }
    if (url.pathname === '/api/health') {
      return Response.json({ ok: true, poolReady: true });
    }
    return new Response('fallback video', {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-13/100', 'Content-Type': 'video/mp4' },
    });
  };

  try {
    const response = await worker.fetch(new Request(`https://api.example/v1/media/${token}`, {
      headers: { Range: 'bytes=0-13' },
    }), { ...env, ROUTING_DB: database });

    assert.equal(response.status, 206);
    assert.deepEqual(requests.map(url => `${url.host}${url.pathname}`), [
      'a.onrender.com/api/health',
      'b.onrender.com/api/health',
      `b.onrender.com/media-relay/${token}`,
    ]);
    assert.equal(requests[2].searchParams.has('ticket'), true);
    assert.equal(await response.text(), 'fallback video');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pinned media retries another Render service when the relay request fails', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/1',
    name: 'Sample.mp4',
  }, secret, { serviceId: 'render-a' });
  const services = [
    { id: 'render-a', name: 'A', base_url: 'https://a.onrender.com', enabled: 1, used_bytes: 0 },
    { id: 'render-b', name: 'B', base_url: 'https://b.onrender.com', enabled: 1, used_bytes: 100 },
  ];
  const database = {
    prepare() {
      return { bind: () => ({ all: async () => ({ results: services }) }) };
    },
  };
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async request => {
    const url = new URL(request.url || request);
    requests.push(url);
    if (url.pathname === '/api/health') {
      return Response.json({ ok: true, poolReady: true });
    }
    if (url.host === 'a.onrender.com') {
      return new Response('relay failed', { status: 502 });
    }
    return new Response('fallback video', {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-13/100', 'Content-Type': 'video/mp4' },
    });
  };

  try {
    const response = await worker.fetch(new Request(`https://api.example/v1/media/${token}`, {
      headers: { Range: 'bytes=0-13' },
    }), { ...env, ROUTING_DB: database });

    assert.equal(response.status, 206);
    assert.deepEqual(requests.map(url => `${url.host}${url.pathname}`), [
      'a.onrender.com/api/health',
      `a.onrender.com/media-relay/${token}`,
      'b.onrender.com/api/health',
      `b.onrender.com/media-relay/${token}`,
    ]);
    assert.equal(requests[1].searchParams.has('ticket'), true);
    assert.equal(requests[3].searchParams.has('ticket'), true);
    assert.equal(await response.text(), 'fallback video');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('playback failover prefers marked fresh Render accounts', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/1',
    name: 'Sample.mp4',
  }, secret, { serviceId: 'render-primary' });
  const services = [
    { id: 'render-primary', name: 'Primary', base_url: 'https://primary.onrender.com', enabled: 1, used_bytes: 0 },
    { id: 'render-standard', name: 'Standard', base_url: 'https://standard.onrender.com', enabled: 1, used_bytes: 10 },
    { id: 'render-fresh', name: 'Fresh', base_url: 'https://fresh.onrender.com', enabled: 1, used_bytes: 20, failover_priority: 1 },
  ];
  const database = {
    prepare() {
      return { bind: () => ({ all: async () => ({ results: services }) }) };
    },
  };
  const originalFetch = globalThis.fetch;
  const relayHosts = [];
  let activeHealthChecks = 0;
  let maxActiveHealthChecks = 0;
  globalThis.fetch = async request => {
    const url = new URL(request.url || request);
    if (url.pathname === '/api/health') {
      activeHealthChecks++;
      maxActiveHealthChecks = Math.max(maxActiveHealthChecks, activeHealthChecks);
      await new Promise(resolve => setTimeout(resolve, 10));
      activeHealthChecks--;
      return Response.json({ ok: true, poolReady: true });
    }
    relayHosts.push(url.host);
    if (url.host === 'primary.onrender.com') return new Response('relay failed', { status: 502 });
    return new Response('fresh fallback video', { status: 206 });
  };

  try {
    const response = await worker.fetch(new Request(`https://api.example/v1/media/${token}`, {
      headers: { Range: 'bytes=0-10' },
    }), { ...env, ROUTING_DB: database });

    assert.equal(response.status, 206);
    assert.deepEqual(relayHosts, ['primary.onrender.com', 'fresh.onrender.com']);
    assert.equal(maxActiveHealthChecks, 2);
    assert.equal(await response.text(), 'fresh fallback video');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pool extraction fails over from an unhealthy extractor response', async () => {
  const authenticated = await createAuthenticatedEnv();
  const services = [
    { id: 'render-a', name: 'A', base_url: 'https://a.onrender.com', enabled: 1, used_bytes: 0 },
    { id: 'render-b', name: 'B', base_url: 'https://b.onrender.com', enabled: 1, used_bytes: 100 },
  ];
  const database = {
    prepare() {
      return { bind: () => ({ all: async () => ({ results: services }) }) };
    },
  };
  const originalFetch = globalThis.fetch;
  const extractorHosts = [];
  globalThis.fetch = async request => {
    const url = request instanceof Request ? new URL(request.url) : new URL(request);
    if (url.pathname === '/api/health') return Response.json({ ok: true, poolReady: true });
    extractorHosts.push(url.host);
    if (url.host === 'a.onrender.com') return Response.json({ error: 'unavailable' }, { status: 503 });
    return Response.json({
      pageTitle: 'Sample',
      episodes: [],
      direct: [{ label: 'HD', url: 'https://cdn.example/video.mp4' }],
      extra: [],
    });
  };

  try {
    const request = new Request('https://api.example/v1/extract', {
      method: 'POST',
      headers: {
        Cookie: authenticated.cookie,
        Origin: 'https://site.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://cinebeta.net/movie/' }),
    });
    const response = await worker.fetch(request, {
      ...authenticated.env,
      EXTRACTOR_API_URL: '',
      ROUTING_DB: database,
    });
    const data = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(extractorHosts, ['a.onrender.com', 'b.onrender.com']);
    assert.equal(data.pageTitle, 'Sample');
    const mediaToken = new URL(data.direct[0].previewUrl).pathname.split('/').pop();
    assert.equal((await readMediaToken(mediaToken, secret)).serviceId, 'render-b');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pool media links fall back to the signed CDN when all services reach their cutoff', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: '',
    name: 'Sample.mp4',
  }, secret, { serviceId: 'render-a' });
  const database = {
    prepare() {
      return { bind: () => ({
        all: async () => ({
          results: [{
            id: 'render-a',
            name: 'A',
            base_url: 'https://a.onrender.com',
            enabled: 1,
            used_bytes: 4_600_000_000,
            cutoff_bytes: 4_500_000_000,
          }],
        }),
      }) };
    },
  };
  const originalFetch = globalThis.fetch;
  let upstreamRequested = false;
  globalThis.fetch = async request => {
    upstreamRequested = true;
    assert.equal(new URL(request.url || request).href, 'https://cdn.example/video.mp4');
    return new Response('CDN fallback', { status: 206 });
  };

  try {
    const response = await worker.fetch(
      new Request(`https://api.example/v1/media/${token}`),
      { ...env, EXTRACTOR_API_URL: '', ROUTING_DB: database },
    );
    assert.equal(response.status, 206);
    assert.equal(await response.text(), 'CDN fallback');
    assert.equal(upstreamRequested, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('usage reports require the Node service token and persist byte increments', async () => {
  const writes = [];
  const database = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            all: async () => ({
              results: [{
                id: 'render-a',
                name: 'A',
                base_url: 'https://a.onrender.com',
                enabled: 1,
                used_bytes: 0,
              }],
            }),
            run: async () => writes.push({ sql, values }),
          };
        },
      };
    },
  };
  const request = new Request('https://api.example/_internal/usage', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${serviceToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ serviceId: 'render-a', bytes: 16_000_000 }),
  });
  const response = await worker.fetch(request, { ...env, ROUTING_DB: database });

  assert.equal(response.status, 200);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].values[0], 'render-a');
  assert.equal(writes[0].values[2], 16_000_000);
});

test('relay authorization verifies tickets and allows signed failover to another pool service', async () => {
  const media = {
    url: 'https://video.example/clip.mp4',
    ref: 'https://player.example/embed/1',
    name: 'clip.mp4',
  };
  const mediaToken = await createMediaToken(media, secret, { serviceId: 'render-a' });
  const ticket = await createRelayTicket({ serviceId: 'render-a', mediaToken }, secret);
  const database = {
    prepare() {
      return {
        bind: () => ({
          all: async () => ({
            results: [{
              id: 'render-a',
              name: 'A',
              base_url: 'https://a.onrender.com',
              enabled: 1,
              used_bytes: 0,
              cutoff_bytes: 4_500_000_000,
            }, {
              id: 'render-b',
              name: 'B',
              base_url: 'https://b.onrender.com',
              enabled: 1,
              used_bytes: 0,
              cutoff_bytes: 4_500_000_000,
            }],
          }),
        }),
      };
    },
  };
  const response = await worker.fetch(new Request('https://api.example/_internal/authorize', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${serviceToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ serviceId: 'render-a', ticket, mediaToken }),
  }), { ...env, ROUTING_DB: database });

  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.allowed, true);
  assert.equal(result.media.url, media.url);
  assert.equal(result.media.ref, media.ref);
  assert.equal(result.media.name, media.name);
  assert.equal(result.cutoffBytes, 4_500_000_000);

  const invalidTicket = await worker.fetch(new Request('https://api.example/_internal/authorize', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${serviceToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ serviceId: 'render-a', ticket: 'invalid', mediaToken }),
  }), { ...env, ROUTING_DB: database });
  assert.equal(invalidTicket.status, 403);

  const otherServiceTicket = await createRelayTicket({ serviceId: 'render-b', mediaToken }, secret);
  const failoverResponse = await worker.fetch(new Request('https://api.example/_internal/authorize', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${serviceToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ serviceId: 'render-b', ticket: otherServiceTicket, mediaToken }),
  }), { ...env, ROUTING_DB: database });
  assert.equal(failoverResponse.status, 200);

  const wrongService = await worker.fetch(new Request('https://api.example/_internal/authorize', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${serviceToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ serviceId: 'render-b', ticket, mediaToken }),
  }), { ...env, ROUTING_DB: database });
  assert.equal(wrongService.status, 403);
});

test('relay authorization permits legacy media on render-main up to 5 GB', async () => {
  const mediaToken = await createMediaToken({
    url: 'https://video.example/clip.mp4',
  }, secret);
  const ticket = await createRelayTicket({ serviceId: 'render-main', mediaToken }, secret);
  const database = {
    prepare() {
      return {
        bind: () => ({
          all: async () => ({
            results: [{
              id: 'render-main',
              name: 'Main',
              base_url: 'https://main.onrender.com',
              enabled: 1,
              used_bytes: 4_800_000_000,
              cutoff_bytes: 5_000_000_000,
            }],
          }),
        }),
      };
    },
  };
  const response = await worker.fetch(new Request('https://api.example/_internal/authorize', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${serviceToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ serviceId: 'render-main', ticket, mediaToken }),
  }), { ...env, ROUTING_DB: database });

  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.allowed, true);
  assert.equal(result.usedBytes, 4_800_000_000);
  assert.equal(result.cutoffBytes, 5_000_000_000);
});

test('relay authorization blocks services at the monthly cutoff', async () => {
  const mediaToken = await createMediaToken(
    { url: 'https://video.example/clip.mp4' },
    secret,
    { serviceId: 'render-a' },
  );
  const ticket = await createRelayTicket({ serviceId: 'render-a', mediaToken }, secret);
  const database = {
    prepare() {
      return {
        bind: () => ({
          all: async () => ({
            results: [{
              id: 'render-a',
              name: 'A',
              base_url: 'https://a.onrender.com',
              enabled: 1,
              used_bytes: 4_500_000_000,
              cutoff_bytes: 4_500_000_000,
            }],
          }),
        }),
      };
    },
  };
  const response = await worker.fetch(new Request('https://api.example/_internal/authorize', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${serviceToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ serviceId: 'render-a', ticket, mediaToken }),
  }), { ...env, ROUTING_DB: database });

  assert.equal(response.status, 429);
});

test('routing dashboard requires its own admin token and rejects non-Render hosts', async () => {
  const database = {
    prepare() {
      return { bind: () => ({ all: async () => ({ results: [] }) }) };
    },
  };
  const adminToken = 'local-test-admin-secret-with-32-characters';
  const unauthorized = await worker.fetch(
    new Request('https://api.example/admin/api/services'),
    { ...env, ROUTING_DB: database, ROUTING_ADMIN_TOKEN: adminToken },
  );
  assert.equal(unauthorized.status, 401);

  const invalidService = await worker.fetch(
    new Request('https://api.example/admin/api/services/evil', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'External host',
        baseUrl: 'https://evil.example',
        enabled: true,
      }),
    }),
    { ...env, ROUTING_DB: database, ROUTING_ADMIN_TOKEN: adminToken },
  );
  assert.equal(invalidService.status, 400);
});

test('routing dashboard login creates a secure session for admin API requests', async () => {
  const database = createLoginDatabase();
  const adminToken = 'local-test-admin-secret-with-32-characters';
  const envWithLogin = {
    ...env,
    ROUTING_DB: database,
    ROUTING_ADMIN_TOKEN: adminToken,
    ROUTING_ADMIN_USERNAME: 'dashboard-owner',
    ROUTING_ADMIN_PASSWORD: 'Passw0rd',
  };
  const invalidLogin = await worker.fetch(new Request('https://api.example/admin/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'dashboard-owner', password: 'wrong-password' }),
  }), envWithLogin);
  assert.equal(invalidLogin.status, 401);

  const login = await worker.fetch(new Request('https://api.example/admin/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'dashboard-owner',
      password: 'Passw0rd',
    }),
  }), envWithLogin);
  assert.equal(login.status, 200);
  assert.deepEqual(await login.json(), {
    authenticated: true,
    username: 'dashboard-owner',
  });
  assert.match(login.headers.get('Set-Cookie'), /bjbeta_admin_session=[A-Za-z0-9_.-]+; Path=\/; HttpOnly; Secure; SameSite=Strict/);
  const cookie = login.headers.get('Set-Cookie').split(';')[0];

  const session = await worker.fetch(new Request('https://api.example/admin/api/session', {
    headers: { Cookie: cookie },
  }), envWithLogin);
  assert.equal(session.status, 200);
  assert.equal((await session.json()).username, 'dashboard-owner');

  const services = await worker.fetch(new Request('https://api.example/admin/api/services', {
    headers: { Cookie: cookie },
  }), envWithLogin);
  assert.equal(services.status, 200);
  assert.deepEqual((await services.json()).services, []);

  const crossOriginLogin = await worker.fetch(new Request('https://api.example/admin/api/login', {
    method: 'POST',
    headers: {
      Origin: 'https://ingwetvfilms.com',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      username: 'dashboard-owner',
      password: 'Passw0rd',
    }),
  }), envWithLogin);
  assert.equal(crossOriginLogin.status, 403);

  const logout = await worker.fetch(new Request('https://api.example/admin/api/logout', {
    method: 'POST',
    headers: { Cookie: cookie },
  }), envWithLogin);
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('Set-Cookie'), /Max-Age=0/);

  const unauthenticatedSession = await worker.fetch(new Request('https://api.example/admin/api/session', {
  }), envWithLogin);
  assert.equal(unauthenticatedSession.status, 401);
});

test('dashboard login blocks repeated failed attempts by client', async () => {
  const envWithLogin = {
    ...env,
    ROUTING_DB: createLoginDatabase(),
    ROUTING_ADMIN_TOKEN: 'local-test-admin-secret-with-32-characters',
    ROUTING_ADMIN_USERNAME: 'dashboard-owner',
    ROUTING_ADMIN_PASSWORD: 'Passw0rd',
  };
  const statuses = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await worker.fetch(new Request('https://api.example/admin/api/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '203.0.113.25',
      },
      body: JSON.stringify({ username: 'dashboard-owner', password: 'incorrect' }),
    }), envWithLogin);
    statuses.push(response.status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 429]);
});

test('dashboard can seed a service with its existing monthly Render bandwidth usage', async () => {
  const writes = [];
  const database = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            all: async () => ({
              results: [{
                id: 'render-a',
                name: 'A',
                base_url: 'https://a.onrender.com',
                enabled: 1,
                used_bytes: 0,
              }],
            }),
            run: async () => writes.push({ sql, values }),
          };
        },
      };
    },
  };
  const adminToken = 'local-test-admin-secret-with-32-characters';
  const response = await worker.fetch(
    new Request('https://api.example/admin/api/services/render-a/usage', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ usedGb: 3.5 }),
    }),
    { ...env, ROUTING_DB: database, ROUTING_ADMIN_TOKEN: adminToken },
  );

  assert.equal(response.status, 200);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].values[0], 'render-a');
  assert.equal(writes[0].values[2], 3_500_000_000);
});

test('dashboard can adjust a service cutoff without changing its enabled state', async () => {
  const writes = [];
  const service = {
    id: 'render-account-2',
    name: 'Account 2',
    base_url: 'https://account-2.onrender.com',
    enabled: 1,
    failover_priority: 1,
    cutoff_bytes: 4_500_000_000,
    used_bytes: 4_000_000_000,
  };
  const database = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            all: async () => ({ results: [service] }),
            run: async () => writes.push({ sql, values }),
          };
        },
      };
    },
  };
  const adminToken = 'local-test-admin-secret-with-32-characters';
  const response = await worker.fetch(new Request(
    'https://api.example/admin/api/services/render-account-2/cutoff',
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ cutoffGb: 1000 }),
    },
  ), { ...env, ROUTING_DB: database, ROUTING_ADMIN_TOKEN: adminToken });

  assert.equal(response.status, 200);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].values, [
    'render-account-2',
    'Account 2',
    'https://account-2.onrender.com',
    1,
    1_000_000_000_000,
    1,
  ]);

  const tooLarge = await worker.fetch(new Request(
    'https://api.example/admin/api/services/render-account-2/cutoff',
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ cutoffGb: 1000.01 }),
    },
  ), { ...env, ROUTING_DB: database, ROUTING_ADMIN_TOKEN: adminToken });
  assert.equal(tooLarge.status, 400);
  assert.equal(writes.length, 1);
});

test('dashboard can mark a Render service for playback failover priority', async () => {
  const writes = [];
  const service = {
    id: 'render-fresh',
    name: 'Fresh Render',
    base_url: 'https://fresh.onrender.com',
    enabled: 1,
    failover_priority: 0,
    cutoff_bytes: 1_000_000_000_000,
    used_bytes: 0,
  };
  const database = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            all: async () => ({ results: [service] }),
            run: async () => writes.push({ sql, values }),
          };
        },
      };
    },
  };
  const adminToken = 'local-test-admin-secret-with-32-characters';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ok: true, poolReady: true });
  try {
    const response = await worker.fetch(new Request(
      'https://api.example/admin/api/services/render-fresh',
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: service.name,
          baseUrl: service.base_url,
          enabled: true,
          failoverPriority: true,
        }),
      },
    ), { ...env, ROUTING_DB: database, ROUTING_ADMIN_TOKEN: adminToken });

    assert.equal(response.status, 200);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].values[5], 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('routing dashboard allows 15 Render services and rejects a 16th', async () => {
  const adminToken = 'local-test-admin-secret-with-32-characters';
  const addService = async (existingCount, id) => {
    const writes = [];
    const services = Array.from({ length: existingCount }, (_, index) => ({
      id: `render-${index + 1}`,
      name: `Render ${index + 1}`,
      base_url: `https://render-${index + 1}.onrender.com`,
      enabled: 1,
      used_bytes: 0,
    }));
    const database = {
      prepare(sql) {
        return {
          bind() {
            return {
              all: async () => ({ results: services }),
              run: async () => writes.push(sql),
            };
          },
        };
      },
    };
    const response = await worker.fetch(new Request(
      `https://api.example/admin/api/services/${id}`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Additional service',
          baseUrl: `https://${id}.onrender.com`,
          enabled: false,
          failoverPriority: true,
          usedGb: 0,
          cutoffGb: 1000,
        }),
      },
    ), { ...env, ROUTING_DB: database, ROUTING_ADMIN_TOKEN: adminToken });
    return { response, writes };
  };

  const fifteenth = await addService(14, 'render-15');
  assert.equal(fifteenth.response.status, 200);
  assert.equal(fifteenth.writes.length, 3);

  const sixteenth = await addService(15, 'render-16');
  assert.equal(sixteenth.response.status, 409);
  assert.deepEqual(await sixteenth.response.json(), {
    error: 'a maximum of 15 services is supported',
  });
  assert.equal(sixteenth.writes.length, 0);
});

test('new pool services are seeded with Render usage before they are enabled', async () => {
  const writes = [];
  const database = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            all: async () => ({ results: [] }),
            run: async () => writes.push({ sql, values }),
          };
        },
      };
    },
  };
  const adminToken = 'local-test-admin-secret-with-32-characters';
  const originalFetch = globalThis.fetch;
  let healthRequest;
  let healthOptions;
  globalThis.fetch = async (request, options) => {
    healthRequest = request;
    healthOptions = options;
    return Response.json({ ok: true, poolReady: true });
  };
  try {
    const response = await worker.fetch(
      new Request('https://api.example/admin/api/services/render-new', {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'New service',
          baseUrl: 'https://new.onrender.com',
          enabled: true,
          failoverPriority: true,
          usedGb: 3.5,
          cutoffGb: 5,
        }),
      }),
      { ...env, ROUTING_DB: database, ROUTING_ADMIN_TOKEN: adminToken },
    );

    assert.equal(response.status, 200);
    assert.equal(new URL(healthRequest).href, 'https://new.onrender.com/api/health');
    assert.equal(healthOptions.headers.Authorization, `Bearer ${serviceToken}`);
    assert.equal(writes.length, 3);
    assert.equal(Boolean(writes[0].values[3]), false);
    assert.equal(writes[0].values[4], 5_000_000_000);
    assert.equal(writes[0].values[5], 1);
    assert.equal(writes[1].values[2], 3_500_000_000);
    assert.equal(writes[2].values[3], 1);
    assert.equal(writes[2].values[4], 5_000_000_000);
    assert.equal(writes[2].values[5], 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('dashboard rejects an unhealthy new service before writing it to the pool', async () => {
  let writes = 0;
  const database = {
    prepare() {
      return {
        bind: () => ({
          all: async () => ({ results: [] }),
          run: async () => { writes++; },
        }),
      };
    },
  };
  const adminToken = 'local-test-admin-secret-with-32-characters';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ok: true, poolReady: false });
  try {
    const response = await worker.fetch(
      new Request('https://api.example/admin/api/services/render-new', {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'New service',
          baseUrl: 'https://new.onrender.com',
          enabled: true,
          usedGb: 0,
        }),
      }),
      { ...env, ROUTING_DB: database, ROUTING_ADMIN_TOKEN: adminToken },
    );

    assert.equal(response.status, 503);
    assert.equal(writes, 0);
    assert.match((await response.json()).error, /health check failed/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
