import {
  createMediaToken,
  createRelayTicket,
  readMediaToken,
  readRelayTicket,
} from './media-token.js';
import { ROUTING_DASHBOARD } from './dashboard.js';
import {
  chooseService,
  currentMonthKey,
  deleteService,
  listServices,
  MONTHLY_CUTOFF_BYTES,
  recordUsage,
  saveService,
  setUsage,
} from './pool.js';

const MAX_PAGE_URL_LENGTH = 4096;
const MAX_ROUTING_SERVICES = 4;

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
    && hasExtractorToken(env),
  );
}

function hasExtractorToken(env) {
  return typeof env.EXTRACTOR_API_TOKEN === 'string' && env.EXTRACTOR_API_TOKEN.length >= 32;
}

function isAuthorized(request, token) {
  const provided = request.headers.get('Authorization') || '';
  const expected = `Bearer ${token}`;
  if (provided.length !== expected.length) return false;
  let mismatch = 0;
  for (let index = 0; index < expected.length; index++) {
    mismatch |= provided.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return mismatch === 0;
}

function isValidService(input) {
  if (!input || typeof input.id !== 'string' || !/^[a-zA-Z0-9_-]{2,40}$/.test(input.id)) return false;
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80) return false;
  try {
    const url = new URL(input.baseUrl);
    return url.protocol === 'https:'
      && !url.username
      && !url.password
      && !url.port
      && (url.hostname === 'onrender.com' || url.hostname.endsWith('.onrender.com'))
      && url.pathname === '/'
      && !url.search
      && !url.hash;
  } catch {
    return false;
  }
}

async function healthyService(service, env) {
  try {
    const healthUrl = new URL('/api/health', service.base_url);
    const response = await fetch(healthUrl, {
      headers: { Authorization: `Bearer ${env.EXTRACTOR_API_TOKEN}` },
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) return false;
    const body = await response.json().catch(() => null);
    return body?.ok === true && body?.poolReady === true;
  } catch (error) {
    console.warn('Render pool health check failed:', service.id, error.message);
    return false;
  }
}

async function selectHealthyService(env, services) {
  const excluded = new Set();
  while (true) {
    const service = chooseService(services, MONTHLY_CUTOFF_BYTES, excluded);
    if (!service) return null;
    if (await healthyService(service, env)) return service;
    console.warn('Render pool service is not ready:', service.id);
    excluded.add(service.id);
  }
}

async function getPoolServices(env) {
  if (!env.ROUTING_DB) return [];
  return listServices(env.ROUTING_DB);
}

async function poolAdminResponse(request, env) {
  if (!env.ROUTING_DB) return jsonResponse({ error: 'routing database is not configured' }, 503);
  if (typeof env.ROUTING_ADMIN_TOKEN !== 'string' || env.ROUTING_ADMIN_TOKEN.length < 32) {
    return jsonResponse({ error: 'routing dashboard is not configured' }, 503);
  }
  if (!isAuthorized(request, env.ROUTING_ADMIN_TOKEN)) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }

  const url = new URL(request.url);
  const usageMatch = url.pathname.match(/^\/admin\/api\/services\/([a-zA-Z0-9_-]{2,40})\/usage$/);
  const serviceMatch = url.pathname.match(/^\/admin\/api\/services\/([a-zA-Z0-9_-]{2,40})$/);
  if (url.pathname === '/admin/api/services' && request.method === 'GET') {
    const services = await listServices(env.ROUTING_DB);
    return jsonResponse({
      month: currentMonthKey(),
      cutoffBytes: MONTHLY_CUTOFF_BYTES,
      services: services.map(service => ({
        id: service.id,
        name: service.name,
        baseUrl: service.base_url,
        enabled: Number(service.enabled) === 1,
        usedBytes: Number(service.used_bytes || 0),
        usedGb: Number(service.used_bytes || 0) / 1_000_000_000,
      })),
    });
  }
  if (usageMatch && request.method === 'PUT') {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'request body must be valid JSON' }, 400);
    }
    if (!Number.isFinite(body?.usedGb) || body.usedGb < 0 || body.usedGb > 20) {
      return jsonResponse({ error: 'usage must be between 0 and 20 GB' }, 400);
    }
    const services = await listServices(env.ROUTING_DB);
    if (!services.some(service => service.id === usageMatch[1])) {
      return jsonResponse({ error: 'routing service not found' }, 404);
    }
    await setUsage(env.ROUTING_DB, usageMatch[1], Math.round(body.usedGb * 1_000_000_000));
    return jsonResponse({ ok: true });
  }
  if (!serviceMatch || !['PUT', 'DELETE'].includes(request.method)) {
    return jsonResponse({ error: 'not found' }, 404);
  }

  const id = serviceMatch[1];
  if (request.method === 'DELETE') {
    await deleteService(env.ROUTING_DB, id);
    return jsonResponse({ ok: true });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'request body must be valid JSON' }, 400);
  }
  const service = { ...body, id };
  if (!isValidService(service) || typeof service.enabled !== 'boolean') {
    return jsonResponse({ error: 'invalid service; use an HTTPS *.onrender.com URL' }, 400);
  }
  const existing = await listServices(env.ROUTING_DB);
  if (!existing.some(item => item.id === id) && existing.length >= MAX_ROUTING_SERVICES) {
    return jsonResponse({ error: `a maximum of ${MAX_ROUTING_SERVICES} services is supported` }, 409);
  }
  const isNewService = !existing.some(item => item.id === id);
  if (isNewService && (!Number.isFinite(body.usedGb) || body.usedGb < 0 || body.usedGb > 20)) {
    return jsonResponse({ error: 'new services require current monthly usage between 0 and 20 GB' }, 400);
  }
  const baseUrl = new URL(service.baseUrl).origin;
  if (service.enabled && !await healthyService({ id, base_url: baseUrl }, env)) {
    return jsonResponse({ error: 'service health check failed; it was not enabled' }, 503);
  }
  if (isNewService) {
    await saveService(env.ROUTING_DB, {
      id,
      name: service.name.trim(),
      baseUrl,
      enabled: false,
    });
    await setUsage(env.ROUTING_DB, id, Math.round(body.usedGb * 1_000_000_000));
  }
  await saveService(env.ROUTING_DB, {
    id,
    name: service.name.trim(),
    baseUrl,
    enabled: service.enabled,
  });
  return jsonResponse({ ok: true });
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

function createExtractorRequest(request, pathname, search, env, baseUrl = env.EXTRACTOR_API_URL) {
  if (!hasExtractorToken(env) || !baseUrl) {
    throw new Error('extractor service is not configured');
  }
  const serviceUrl = new URL(baseUrl);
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

    if (url.pathname === '/admin' && request.method === 'GET') {
      return new Response(ROUTING_DASHBOARD, {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    if (url.pathname.startsWith('/admin/api/')) {
      try {
        return await poolAdminResponse(request, env);
      } catch (error) {
        console.error('Render pool dashboard request failed:', error);
        return jsonResponse({ error: 'routing dashboard request failed' }, 500);
      }
    }

    if (url.pathname === '/_internal/usage') {
      if (request.method !== 'POST') return jsonResponse({ error: 'method not allowed' }, 405);
      if (!env.ROUTING_DB || !hasExtractorToken(env)) {
        return jsonResponse({ error: 'usage reporting is not configured' }, 503);
      }
      if (!isAuthorized(request, env.EXTRACTOR_API_TOKEN)) {
        return jsonResponse({ error: 'unauthorized' }, 401);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: 'request body must be valid JSON' }, 400);
      }
      if (
        typeof body?.serviceId !== 'string'
        || !/^[a-zA-Z0-9_-]{2,40}$/.test(body.serviceId)
        || !Number.isSafeInteger(body.bytes)
        || body.bytes < 1
        || body.bytes > 20_000_000_000
      ) {
        return jsonResponse({ error: 'invalid usage report' }, 400);
      }
      try {
        const services = await listServices(env.ROUTING_DB);
        if (!services.some(service => service.id === body.serviceId)) {
          return jsonResponse({ error: 'unknown routing service' }, 404);
        }
        await recordUsage(env.ROUTING_DB, body.serviceId, body.bytes);
        return jsonResponse({ ok: true });
      } catch (error) {
        console.error('Render pool usage update failed:', error);
        return jsonResponse({ error: 'usage update failed' }, 500);
      }
    }

    if (url.pathname === '/_internal/authorize') {
      if (request.method !== 'POST') return jsonResponse({ error: 'method not allowed' }, 405);
      if (!env.ROUTING_DB || !hasExtractorToken(env) || !env.MEDIA_TOKEN_SECRET) {
        return jsonResponse({ error: 'routing authorization is not configured' }, 503);
      }
      if (!isAuthorized(request, env.EXTRACTOR_API_TOKEN)) {
        return jsonResponse({ error: 'unauthorized' }, 401);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: 'request body must be valid JSON' }, 400);
      }
      if (
        typeof body?.serviceId !== 'string'
        || !/^[a-zA-Z0-9_-]{2,40}$/.test(body.serviceId)
        || typeof body.ticket !== 'string'
        || body.ticket.length > 8192
        || typeof body.mediaToken !== 'string'
        || body.mediaToken.length > 4096
      ) {
        return jsonResponse({ error: 'invalid relay authorization' }, 400);
      }
      let media;
      try {
        const ticket = await readRelayTicket(body.ticket, env.MEDIA_TOKEN_SECRET);
        if (ticket.serviceId !== body.serviceId || ticket.mediaToken !== body.mediaToken) {
          return jsonResponse({ error: 'invalid relay authorization' }, 403);
        }
        media = await readMediaToken(body.mediaToken, env.MEDIA_TOKEN_SECRET);
      } catch (error) {
        const status = error.message === 'Media link expired' ? 410 : 403;
        return jsonResponse({ error: 'invalid relay authorization' }, status);
      }
      try {
        const services = await listServices(env.ROUTING_DB);
        const service = services.find(item => item.id === body.serviceId && Number(item.enabled) === 1);
        if (!service) return jsonResponse({ error: 'routing service is disabled or unknown' }, 403);
        const usedBytes = Number(service.used_bytes || 0);
        if (usedBytes >= MONTHLY_CUTOFF_BYTES) {
          return jsonResponse({ error: 'routing service reached its bandwidth cutoff' }, 429);
        }
        return jsonResponse({
          allowed: true,
          usedBytes,
          cutoffBytes: MONTHLY_CUTOFF_BYTES,
          media,
        });
      } catch (error) {
        console.error('Render pool authorization check failed:', error);
        return jsonResponse({ error: 'routing authorization failed' }, 500);
      }
    }

    if (url.pathname === '/v1/extract') {
      if (request.method !== 'POST') return cors(jsonResponse({ error: 'method not allowed' }, 405));
      if (!env.MEDIA_TOKEN_SECRET) return cors(jsonResponse({ error: 'media signing is not configured' }, 503));
      if (!hasExtractorToken(env)) {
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
        const services = await getPoolServices(env);
        let upstream;
        if (services.length) {
          const excluded = new Set();
          while (true) {
            const service = chooseService(services, MONTHLY_CUTOFF_BYTES, excluded);
            if (!service) {
              return cors(jsonResponse({ error: 'no healthy Render service has bandwidth remaining' }, 503));
            }
            if (!await healthyService(service, env)) {
              console.warn('Render pool service is unhealthy:', service.id);
              excluded.add(service.id);
              continue;
            }
            try {
              const requestWithBody = new Request(containerRequest, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              });
              upstream = await fetch(createExtractorRequest(
                requestWithBody,
                '/api/extract',
                '',
                env,
                service.base_url,
              ));
              if (upstream.status >= 500) {
                console.warn('Render pool extraction failed:', service.id, upstream.status);
                excluded.add(service.id);
                try {
                  await upstream.body?.cancel();
                } catch (error) {
                  console.warn('Failed to cancel Render pool response:', service.id, error.message);
                }
                continue;
              }
              break;
            } catch (error) {
              console.warn('Render pool extraction request failed:', service.id, error.message);
              excluded.add(service.id);
            }
          }
        } else {
          if (!hasExtractorConfig(env)) {
            return cors(jsonResponse({ error: 'extractor service is not configured' }, 503));
          }
          upstream = await fetch(createExtractorRequest(containerRequest, '/api/extract', '', env));
        }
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
      if (!hasExtractorToken(env)) {
        return cors(jsonResponse({ error: 'extractor service is not configured' }, 503));
      }
      let media;
      try {
        media = await readMediaToken(mediaMatch[1], env.MEDIA_TOKEN_SECRET);
      } catch (error) {
        const status = error.message === 'Media link expired' ? 410 : 403;
        return cors(jsonResponse({ error: error.message }, status));
      }

      try {
        const services = await getPoolServices(env);
        if (services.length) {
          const service = await selectHealthyService(env, services);
          if (!service) {
            return cors(jsonResponse({ error: 'no healthy Render service has bandwidth remaining' }, 503));
          }
          const ticket = await createRelayTicket({
            serviceId: service.id,
            mediaToken: mediaMatch[1],
          }, env.MEDIA_TOKEN_SECRET);
          const target = new URL(`/media-relay/${encodeURIComponent(mediaMatch[1])}`, service.base_url);
          target.searchParams.set('ticket', ticket);
          if (url.searchParams.get('download') === '1') target.searchParams.set('download', '1');
          const redirect = new Response(null, {
            status: 307,
            headers: { Location: target.href, 'Cache-Control': 'no-store' },
          });
          return cors(redirect);
        }
      } catch (error) {
        console.error('Render pool media routing failed:', error);
        return cors(jsonResponse({ error: 'media routing failed' }, 503));
      }

      if (!hasExtractorConfig(env)) {
        return cors(jsonResponse({ error: 'extractor service is not configured' }, 503));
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