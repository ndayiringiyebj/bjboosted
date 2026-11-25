import { createMediaToken, readMediaToken } from './media-token.js';

const MAX_PAGE_URL_LENGTH = 4096;

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
}

function corsResponse(response, origin, allowed) {
  const headers = new Headers(response.headers);
  headers.append('Vary', 'Origin');
  if (origin && allowed.includes(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type, Range');
    headers.set('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range, Content-Disposition');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function hasExtractorConfig(env) {
  return Boolean(
    env.EXTRACTOR_API_URL
    && typeof env.EXTRACTOR_API_TOKEN === 'string'
    && env.EXTRACTOR_API_TOKEN.length >= 32,
  );
}

function isAllowedPageUrl(rawUrl, env) {
  if (typeof rawUrl !== 'string' || rawUrl.length > MAX_PAGE_URL_LENGTH) return false;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
    const host = url.hostname.toLowerCase();
    const allowedHosts = String(env.SOURCE_HOSTS || '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
    return allowedHosts.some(domain => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function safeFilename(title, label) {
  const base = String(title || 'video').replace(/\.mp4$/i, '').trim() || 'video';
  const quality = String(label || '').trim();
  return `${quality ? `${base} - ${quality}` : base}.mp4`
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);
}

async function addMediaLinks(data, apiOrigin, secret) {
  const bindSources = async (sources, title) => {
    for (const source of sources || []) {
      if (!source || typeof source.url !== 'string') continue;
      const token = await createMediaToken({
        url: source.url,
        ref: source.referer || '',
        name: safeFilename(title, source.label),
      }, secret, { permanent: true });
      const previewUrl = new URL(`/v1/media/${token}`, apiOrigin).href;
      source.url = previewUrl;
      source.previewUrl = previewUrl;
      source.downloadUrl = `${previewUrl}?download=1`;
      delete source.referer;
    }
  };

  for (const episode of data.episodes || []) {
    if (Array.isArray(episode.parts)) {
      for (const part of episode.parts) {
        const title = [episode.title || episode.name, part.title || part.name].filter(Boolean).join(' - ');
        await bindSources(part.sources, title);
      }
    } else {
      await bindSources(episode.sources, episode.title || episode.name);
    }
  }
  await bindSources(data.direct, data.pageTitle);
  await bindSources(data.extra, data.pageTitle);
  return data;
}

function createExtractorRequest(request, pathname, search, env) {
  if (!hasExtractorConfig(env)) {
    throw new Error('extractor service is not configured');
  }
  const serviceUrl = new URL(env.EXTRACTOR_API_URL);
  const isLocalHttp = serviceUrl.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(serviceUrl.hostname);
  if (serviceUrl.username || serviceUrl.password || (serviceUrl.protocol !== 'https:' && !isLocalHttp)) {
    throw new Error('extractor API URL must be HTTPS, except for local development');
  }
  const url = new URL(pathname, serviceUrl.origin);
  url.search = search;
  const upstreamRequest = new Request(url, request);
  const headers = new Headers(upstreamRequest.headers);
  headers.set('Authorization', `Bearer ${env.EXTRACTOR_API_TOKEN}`);
  headers.delete('host');
  return new Request(upstreamRequest, { headers, redirect: 'manual' });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const allowed = allowedOrigins(env);
    const cors = response => corsResponse(response, origin, allowed);

    if (request.method === 'OPTIONS') {
      if (!origin || !allowed.includes(origin)) return new Response('origin not allowed', { status: 403 });
      return cors(new Response(null, { status: 204 }));
    }
    if (origin && !allowed.includes(origin)) return new Response('origin not allowed', { status: 403 });

    if (url.pathname === '/health' && request.method === 'GET') {
      return cors(jsonResponse({ ok: true, service: 'BJBETA API' }));
    }

    if (url.pathname === '/v1/extract') {
      if (request.method !== 'POST') return cors(jsonResponse({ error: 'method not allowed' }, 405));
      if (!env.MEDIA_TOKEN_SECRET) return cors(jsonResponse({ error: 'media signing is not configured' }, 503));
      if (!hasExtractorConfig(env)) {
        return cors(jsonResponse({ error: 'extractor service is not configured' }, 503));
      }
      if (Number(request.headers.get('Content-Length') || 0) > 8192) {
        return cors(jsonResponse({ error: 'request body is too large' }, 413));
      }

      const containerRequest = request.clone();
      let body;
      try {
        body = await request.json();
      } catch {
        return cors(jsonResponse({ error: 'request body must be valid JSON' }, 400));
      }
      if (!isAllowedPageUrl(body?.url, env)) {
        return cors(jsonResponse({ error: 'URL must be HTTPS and use an allowed source host' }, 400));
      }

      try {
        const upstream = await fetch(createExtractorRequest(containerRequest, '/api/extract', '', env));
        const data = await upstream.json().catch(() => null);
        if (!upstream.ok) {
          return cors(jsonResponse(data || { error: 'extractor request failed' }, upstream.status));
        }
        if (!data || typeof data !== 'object') {
          return cors(jsonResponse({ error: 'extractor returned an invalid response' }, 502));
        }
        return cors(jsonResponse(await addMediaLinks(data, url.origin, env.MEDIA_TOKEN_SECRET)));
      } catch (error) {
        console.error('BJBETA extraction failed:', error);
        return cors(jsonResponse({ error: 'video extraction failed' }, 502));
      }
    }

    const mediaMatch = url.pathname.match(/^\/v1\/media\/([A-Za-z0-9_.-]+)$/);
    if (mediaMatch) {
      if (!['GET', 'HEAD'].includes(request.method)) {
        return cors(jsonResponse({ error: 'method not allowed' }, 405));
      }
      if (!env.MEDIA_TOKEN_SECRET) return cors(jsonResponse({ error: 'media signing is not configured' }, 503));
      if (!hasExtractorConfig(env)) {
        return cors(jsonResponse({ error: 'extractor service is not configured' }, 503));
      }
      let media;
      try {
        media = await readMediaToken(mediaMatch[1], env.MEDIA_TOKEN_SECRET);
      } catch (error) {
        const status = error.message === 'Media link expired' ? 410 : 403;
        return cors(jsonResponse({ error: error.message }, status));
      }

      const download = url.searchParams.get('download') === '1';
      let downloadStatus = null;
      let fallbackAttempted = false;
      const query = new URLSearchParams({
        url: media.url,
        ref: media.ref,
        ...(download ? { name: media.name } : {}),
      }).toString();
      try {
        let upstream = await fetch(createExtractorRequest(
          request,
          download ? '/download' : '/preview',
          query,
          env,
        ));
        if (download && upstream.status !== 200 && upstream.status !== 206) {
          downloadStatus = upstream.status;
          fallbackAttempted = true;
          try {
            await upstream.body?.cancel();
          } catch {}

          const previewQuery = new URLSearchParams({
            url: media.url,
            ref: media.ref,
          }).toString();
          upstream = await fetch(createExtractorRequest(
            request,
            '/preview',
            previewQuery,
            env,
          ));
          if (upstream.status !== 200 && upstream.status !== 206) {
            console.error('BJBETA download fallback failed', {
              downloadStatus,
              previewStatus: upstream.status,
              hasRange: Boolean(request.headers.get('Range')),
            });
          }
        }
        return cors(new Response(upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: upstream.headers,
        }));
      } catch (error) {
        console.error('BJBETA media proxy failed:', error);
        return cors(jsonResponse({ error: 'media proxy failed' }, 502));
      }
    }

    return cors(jsonResponse({ error: 'not found' }, 404));
  },
};