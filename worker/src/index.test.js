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

test('extraction authenticates to the Node service and signs returned media URLs', async () => {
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
      direct: [{ label: 'HD', url: 'https://cdn.example/video.mp4' }],
      extra: [],
    });
  };

  try {
    const request = new Request('https://api.example/v1/extract', {
      method: 'POST',
      headers: {
        Origin: 'https://site.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://cinebeta.net/movie/' }),
    });
    const response = await worker.fetch(request, env);
    const data = await response.json();

    assert.equal(response.status, 200);
    assert.equal(upstreamRequest.url, 'https://extractor.example/api/extract');
    assert.equal(upstreamRequest.headers.get('Authorization'), `Bearer ${serviceToken}`);
    const part = data.episodes[0].parts[0];
    const partToken = new URL(part.sources[0].previewUrl).pathname.split('/').pop();
    const partMedia = await readMediaToken(partToken, secret);
    assert.equal(part.title, 'Part A');
    assert.equal(part.sources[0].downloadUrl, `${part.sources[0].previewUrl}?download=1`);
    assert.equal(partMedia.url, 'https://cdn.example/episode-09-a.mp4');
    assert.equal(partMedia.ref, 'https://player.example/episode-09-a');
    assert.equal(partMedia.name, 'Episode 09 - Part A - 720p.mp4');
    const token = new URL(data.direct[0].previewUrl).pathname.split('/').pop();
    assert.equal(data.direct[0].url, data.direct[0].previewUrl);
    assert.equal(data.direct[0].downloadUrl, `${data.direct[0].previewUrl}?download=1`);
    const media = await readMediaToken(token, secret);
    assert.equal(media.url, 'https://cdn.example/video.mp4');
    assert.equal(media.exp, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('direct QS Abyss CDN pages are accepted when their host is allow-listed', async () => {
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
        Origin: 'https://site.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://abysscdn.com/?v=vSClMzbBD' }),
    });
    const response = await worker.fetch(request, {
      ...env,
      SOURCE_HOSTS: 'cinebeta.net,abysscdn.com',
    });

    assert.equal(response.status, 200);
    assert.equal((await upstreamRequest.json()).url, 'https://abysscdn.com/?v=vSClMzbBD');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('AgasobanuyeTimes episode sources are signed for preview', async () => {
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
        Origin: 'https://site.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url: 'https://www.agasobanuyetimes.com/watch/tv/side-story-o-ox-volant-6o8jvi',
      }),
    });
    const response = await worker.fetch(request, {
      ...env,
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
        Origin: 'https://site.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://abyssplayer.com/example-slug' }),
    });
    const response = await worker.fetch(request, {
      ...env,
      SOURCE_HOSTS: 'abyssplayer.com',
    });

    assert.equal(response.status, 200);
    assert.equal((await upstreamRequest.json()).url, 'https://abyssplayer.com/example-slug');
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

test('pool media links redirect to the least-used healthy Render service', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/1',
    name: 'Sample.mp4',
  }, secret);
  const services = [
    { id: 'render-a', name: 'A', base_url: 'https://a.onrender.com', enabled: 1, used_bytes: 1_000 },
    { id: 'render-b', name: 'B', base_url: 'https://b.onrender.com', enabled: 1, used_bytes: 2_000 },
  ];
  const database = {
    prepare() {
      return { bind: () => ({ all: async () => ({ results: services }) }) };
    },
  };
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async request => {
    requests.push(request);
    return Response.json({ ok: true, poolReady: true });
  };

  try {
    const request = new Request(`https://api.example/v1/media/${token}?download=1`, {
      headers: { Range: 'bytes=0-10' },
    });
    const response = await worker.fetch(request, {
      ...env,
      EXTRACTOR_API_URL: '',
      ROUTING_DB: database,
    });

    assert.equal(response.status, 307);
    const location = new URL(response.headers.get('Location'));
    assert.equal(location.origin, 'https://a.onrender.com');
    assert.equal(location.pathname, `/media-relay/${token}`);
    assert.equal(location.searchParams.get('download'), '1');
    const relayTicket = await readRelayTicket(location.searchParams.get('ticket'), secret);
    assert.equal(relayTicket.serviceId, 'render-a');
    assert.equal(relayTicket.mediaToken, token);
    assert.equal(new URL(requests[0]).pathname, '/api/health');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pool extraction fails over from an unhealthy extractor response', async () => {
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
    return Response.json({ pageTitle: 'Sample', episodes: [], direct: [], extra: [] });
  };

  try {
    const request = new Request('https://api.example/v1/extract', {
      method: 'POST',
      headers: {
        Origin: 'https://site.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://cinebeta.net/movie/' }),
    });
    const response = await worker.fetch(request, {
      ...env,
      EXTRACTOR_API_URL: '',
      ROUTING_DB: database,
    });
    const data = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(extractorHosts, ['a.onrender.com', 'b.onrender.com']);
    assert.equal(data.pageTitle, 'Sample');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pool media links fail closed when all services reach the safe bandwidth cutoff', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: '',
    name: 'Sample.mp4',
  }, secret);
  const database = {
    prepare() {
      return { bind: () => ({
        all: async () => ({
          results: [{
            id: 'render-a',
            name: 'A',
            base_url: 'https://a.onrender.com',
            enabled: 1,
            used_bytes: 4_500_000_000,
          }],
        }),
      }) };
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('must not health-check over-cutoff services');
  };

  try {
    const response = await worker.fetch(
      new Request(`https://api.example/v1/media/${token}`),
      { ...env, EXTRACTOR_API_URL: '', ROUTING_DB: database },
    );
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /bandwidth remaining/);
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

test('relay authorization verifies tickets and returns signed media payloads', async () => {
  const media = {
    url: 'https://video.example/clip.mp4',
    ref: 'https://player.example/embed/1',
    name: 'clip.mp4',
  };
  const mediaToken = await createMediaToken(media, secret);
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

  const invalidTicket = await worker.fetch(new Request('https://api.example/_internal/authorize', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${serviceToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ serviceId: 'render-a', ticket: 'invalid', mediaToken }),
  }), { ...env, ROUTING_DB: database });
  assert.equal(invalidTicket.status, 403);
});

test('relay authorization blocks services at the monthly cutoff', async () => {
  const mediaToken = await createMediaToken({ url: 'https://video.example/clip.mp4' }, secret);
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
          usedGb: 3.5,
        }),
      }),
      { ...env, ROUTING_DB: database, ROUTING_ADMIN_TOKEN: adminToken },
    );

    assert.equal(response.status, 200);
    assert.equal(new URL(healthRequest).href, 'https://new.onrender.com/api/health');
    assert.equal(healthOptions.headers.Authorization, `Bearer ${serviceToken}`);
    assert.equal(writes.length, 3);
    assert.equal(Boolean(writes[0].values[3]), false);
    assert.equal(writes[1].values[2], 3_500_000_000);
    assert.equal(writes[2].values[3], 1);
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
