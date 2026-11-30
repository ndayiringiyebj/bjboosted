import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './index.js';
import { createMediaToken, readMediaToken } from './media-token.js';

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
