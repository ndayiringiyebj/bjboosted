import {
  createMediaToken,
  createRelayTicket,
  readMediaToken,
  readRelayTicket,
} from './media-token.js';
import { ADMIN_LOGIN_PAGE, ROUTING_DASHBOARD } from './dashboard.js';
import {
  chooseService,
  currentMonthKey,
  deleteService,
  listServices,
  MONTHLY_CUTOFF_BYTES,
  orderFailoverServices,
  recordUsage,
  saveService,
  serviceCutoffBytes,
  setUsage,
} from './pool.js';
import { extractPage } from './extractor.js';

const MAX_PAGE_URL_LENGTH = 4096;
const MAX_ROUTING_SERVICES = 15;
const MAX_ROUTING_CUTOFF_GB = 1000;
const HEALTH_CHECK_TIMEOUT_MS = 2500;
const RELAY_CONNECT_TIMEOUT_MS = 8000;
const MAX_MEDIA_REDIRECTS = 5;
const DEFAULT_LEGACY_SERVICE_ID = 'render-main';
const ADMIN_SESSION_COOKIE = 'bjbeta_admin_session';
const ADMIN_SESSION_TTL_SECONDS = 8 * 60 * 60;
const ADMIN_LOGIN_WINDOW_SECONDS = 15 * 60;
const ADMIN_LOGIN_MAX_ATTEMPTS = 5;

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

function jsonResponse(data, status = 200, headers = {}) {
  return Response.json(data, {
    status,
    headers: { 'Cache-Control': 'no-store', ...headers },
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

function secureStringEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  let mismatch = provided.length ^ expected.length;
  const length = Math.max(provided.length, expected.length);
  for (let index = 0; index < length; index++) {
    mismatch |= (provided.charCodeAt(index) || 0) ^ (expected.charCodeAt(index) || 0);
  }
  return mismatch === 0;
}

function adminCredentials(env) {
  const username = env.ROUTING_ADMIN_USERNAME || 'admin';
  const password = env.ROUTING_ADMIN_PASSWORD;
  if (
    typeof env.ROUTING_ADMIN_TOKEN !== 'string'
    || env.ROUTING_ADMIN_TOKEN.length < 32
    || typeof username !== 'string'
    || !username.length
    || username.length > 128
    || typeof password !== 'string'
    || password.length < 8
    || password.length > 1024
  ) {
    return null;
  }
  return { username, password, signingKey: env.ROUTING_ADMIN_TOKEN };
}

function encodeBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - base64.length % 4) % 4);
  return Uint8Array.from(atob(padded), character => character.charCodeAt(0));
}

async function createAdminSession(signingKey, now = Date.now()) {
  const expiresAt = Math.floor(now / 1000) + ADMIN_SESSION_TTL_SECONDS;
  const nonce = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const payload = `${expiresAt}.${nonce}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(signingKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return `${payload}.${encodeBase64Url(new Uint8Array(signature))}`;
}

async function hasAdminSession(request, signingKey, now = Date.now()) {
  const cookie = (request.headers.get('Cookie') || '')
    .split(';')
    .map(item => item.trim())
    .find(item => item.startsWith(`${ADMIN_SESSION_COOKIE}=`));
  const value = cookie?.slice(ADMIN_SESSION_COOKIE.length + 1);
  if (!value || value.length > 256) return false;
  const [expiresAt, nonce, encodedSignature, ...extra] = value.split('.');
  if (
    extra.length
    || !/^\d{1,12}$/.test(expiresAt || '')
    || !/^[A-Za-z0-9_-]{20,24}$/.test(nonce || '')
    || !encodedSignature
    || Number(expiresAt) <= Math.floor(now / 1000)
    || Number(expiresAt) > Math.floor(now / 1000) + ADMIN_SESSION_TTL_SECONDS
  ) {
    return false;
  }
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(signingKey),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      'HMAC',
      key,
      decodeBase64Url(encodedSignature),
      new TextEncoder().encode(`${expiresAt}.${nonce}`),
    );
  } catch {
    return false;
  }
}

function isSameOriginAdminRequest(request, url) {
  const origin = request.headers.get('Origin');
  return !origin || origin === url.origin;
}

async function adminLoginClientKey(request, signingKey) {
  const address = request.headers.get('CF-Connecting-IP') || 'unknown';
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(signingKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const digest = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(address));
  return encodeBase64Url(new Uint8Array(digest));
}

async function getAdminLoginAttempt(db, clientKey) {
  return db.prepare(`
    SELECT attempts, window_started_at, locked_until
    FROM dashboard_login_attempts
    WHERE client_key = ?1
  `).bind(clientKey).first();
}

async function recordAdminLoginFailure(db, clientKey, now) {
  await db.prepare(`
    INSERT INTO dashboard_login_attempts (client_key, attempts, window_started_at, locked_until)
    VALUES (?1, 1, ?2, 0)
    ON CONFLICT(client_key) DO UPDATE SET
      attempts = CASE
        WHEN dashboard_login_attempts.window_started_at <= ?2 - ?3 THEN 1
        ELSE dashboard_login_attempts.attempts + 1
      END,
      window_started_at = CASE
        WHEN dashboard_login_attempts.window_started_at <= ?2 - ?3 THEN ?2
        ELSE dashboard_login_attempts.window_started_at
      END,
      locked_until = CASE
        WHEN dashboard_login_attempts.window_started_at <= ?2 - ?3 THEN 0
        WHEN dashboard_login_attempts.attempts + 1 >= ?4 THEN ?2 + ?3
        ELSE dashboard_login_attempts.locked_until
      END
  `).bind(clientKey, now, ADMIN_LOGIN_WINDOW_SECONDS, ADMIN_LOGIN_MAX_ATTEMPTS).run();
}

async function adminSessionResponse(request, env, url) {
  if (!env.ROUTING_DB) return jsonResponse({ error: 'routing database is not configured' }, 503);
  if (!isSameOriginAdminRequest(request, url)) {
    return jsonResponse({ error: 'same-origin request required' }, 403);
  }
  const credentials = adminCredentials(env);
  if (!credentials) return jsonResponse({ error: 'dashboard login is not configured' }, 503);

  if (url.pathname === '/admin/api/login') {
    if (request.method !== 'POST') return jsonResponse({ error: 'method not allowed' }, 405);
    const clientKey = await adminLoginClientKey(request, credentials.signingKey);
    const now = Math.floor(Date.now() / 1000);
    const attempt = await getAdminLoginAttempt(env.ROUTING_DB, clientKey);
    if (Number(attempt?.locked_until || 0) > now) {
      return jsonResponse(
        { error: 'too many login attempts; try again later' },
        429,
        { 'Retry-After': String(Number(attempt.locked_until) - now) },
      );
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'request body must be valid JSON' }, 400);
    }
    const isValidLogin = typeof body?.username === 'string'
      && body.username.length <= 128
      && typeof body?.password === 'string'
      && body.password.length <= 1024
      && secureStringEqual(body.username, credentials.username)
      && secureStringEqual(body.password, credentials.password);
    if (!isValidLogin) {
      await recordAdminLoginFailure(env.ROUTING_DB, clientKey, now);
      const updatedAttempt = await getAdminLoginAttempt(env.ROUTING_DB, clientKey);
      if (Number(updatedAttempt?.locked_until || 0) > now) {
        return jsonResponse(
          { error: 'too many login attempts; try again later' },
          429,
          { 'Retry-After': String(Number(updatedAttempt.locked_until) - now) },
        );
      }
      return jsonResponse({ error: 'invalid username or password' }, 401);
    }
    await env.ROUTING_DB.prepare(
      'DELETE FROM dashboard_login_attempts WHERE client_key = ?1',
    ).bind(clientKey).run();
    const session = await createAdminSession(credentials.signingKey);
    return jsonResponse(
      { authenticated: true, username: credentials.username },
      200,
      {
        'Set-Cookie': `${ADMIN_SESSION_COOKIE}=${session}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${ADMIN_SESSION_TTL_SECONDS}`,
      },
    );
  }

  if (url.pathname === '/admin/api/logout') {
    if (request.method !== 'POST') return jsonResponse({ error: 'method not allowed' }, 405);
    return jsonResponse(
      { authenticated: false },
      200,
      { 'Set-Cookie': `${ADMIN_SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` },
    );
  }

  if (url.pathname === '/admin/api/session') {
    if (request.method !== 'GET') return jsonResponse({ error: 'method not allowed' }, 405);
    if (!await hasAdminSession(request, credentials.signingKey)) {
      return jsonResponse({ error: 'unauthorized' }, 401);
    }
    return jsonResponse({ authenticated: true, username: credentials.username });
  }

  return jsonResponse({ error: 'not found' }, 404);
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
      signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const body = await response.json().catch(() => null);
    return body?.ok === true && body?.poolReady === true;
  } catch (error) {
    console.warn('Render pool health check failed:', service.id, error.message);
    return false;
  }
}

async function selectHealthyService(env, services, preferredServiceId, excluded = new Set()) {
  while (true) {
    const preferredService = services.find(service => service.id === preferredServiceId);
    const service = preferredService
      && chooseService([preferredService], MONTHLY_CUTOFF_BYTES, excluded)
      ? preferredService
      : chooseService(services, MONTHLY_CUTOFF_BYTES, excluded);
    if (!service) return null;
    if (await healthyService(service, env)) return service;
    console.warn('Render pool service is not ready:', service.id);
    excluded.add(service.id);
  }
}

async function healthyServices(env, services) {
  const checks = await Promise.all(services.map(service => healthyService(service, env)));
  return services.filter((_service, index) => checks[index]);
}

async function fetchRenderRelay(request, service, mediaToken, download, env) {
  const ticket = await createRelayTicket({
    serviceId: service.id,
    mediaToken,
  }, env.MEDIA_TOKEN_SECRET);
  const target = new URL(`/media-relay/${encodeURIComponent(mediaToken)}`, service.base_url);
  target.searchParams.set('ticket', ticket);
  if (download) target.searchParams.set('download', '1');
  const headers = new Headers();
  for (const name of ['Accept', 'Range']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RELAY_CONNECT_TIMEOUT_MS);
  try {
    return await fetch(new Request(target, {
      method: request.method,
      headers,
      signal: controller.signal,
    }));
  } finally {
    clearTimeout(timeout);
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

  const credentials = adminCredentials(env);
  if (
    !isAuthorized(request, env.ROUTING_ADMIN_TOKEN)
    && !(credentials && await hasAdminSession(request, credentials.signingKey))
  ) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }

  const url = new URL(request.url);
  const usageMatch = url.pathname.match(/^\/admin\/api\/services\/([a-zA-Z0-9_-]{2,40})\/usage$/);
  const cutoffMatch = url.pathname.match(/^\/admin\/api\/services\/([a-zA-Z0-9_-]{2,40})\/cutoff$/);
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
        failoverPriority: Number(service.failover_priority) === 1,
        usedBytes: Number(service.used_bytes || 0),
        usedGb: Number(service.used_bytes || 0) / 1_000_000_000,
        cutoffBytes: serviceCutoffBytes(service),
        cutoffGb: serviceCutoffBytes(service) / 1_000_000_000,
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
  if (cutoffMatch && request.method === 'PUT') {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'request body must be valid JSON' }, 400);
    }
    if (!Number.isFinite(body?.cutoffGb) || body.cutoffGb <= 0 || body.cutoffGb > MAX_ROUTING_CUTOFF_GB) {
      return jsonResponse({ error: 'cutoff must be greater than 0 and no more than 1000 GB' }, 400);
    }
    const services = await listServices(env.ROUTING_DB);
    const service = services.find(item => item.id === cutoffMatch[1]);
    if (!service) return jsonResponse({ error: 'routing service not found' }, 404);
    await saveService(env.ROUTING_DB, {
      id: service.id,
      name: service.name,
      baseUrl: service.base_url,
      enabled: Number(service.enabled) === 1,
      failoverPriority: Number(service.failover_priority) === 1,
      cutoffBytes: Math.round(body.cutoffGb * 1_000_000_000),
    });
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
  const existingService = existing.find(item => item.id === id);
  if (body.failoverPriority !== undefined && typeof body.failoverPriority !== 'boolean') {
    return jsonResponse({ error: 'failoverPriority must be a boolean' }, 400);
  }
  const failoverPriority = body.failoverPriority === undefined
    ? Number(existingService?.failover_priority) === 1
    : body.failoverPriority;
  if (!existingService && existing.length >= MAX_ROUTING_SERVICES) {
    return jsonResponse({ error: `a maximum of ${MAX_ROUTING_SERVICES} services is supported` }, 409);
  }
  const isNewService = !existingService;
  const cutoffGb = body.cutoffGb === undefined
    ? serviceCutoffBytes(existingService) / 1_000_000_000
    : body.cutoffGb;
  if (!Number.isFinite(cutoffGb) || cutoffGb <= 0 || cutoffGb > MAX_ROUTING_CUTOFF_GB) {
    return jsonResponse({ error: 'cutoff must be greater than 0 and no more than 1000 GB' }, 400);
  }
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
      failoverPriority,
      cutoffBytes: Math.round(cutoffGb * 1_000_000_000),
    });
    await setUsage(env.ROUTING_DB, id, Math.round(body.usedGb * 1_000_000_000));
  }
  await saveService(env.ROUTING_DB, {
    id,
    name: service.name.trim(),
    baseUrl,
    enabled: service.enabled,
    failoverPriority,
    cutoffBytes: Math.round(cutoffGb * 1_000_000_000),
  });
  return jsonResponse({ ok: true });
}

function loginPageResponse() {
  return new Response(ADMIN_LOGIN_PAGE, {
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function hasValidAdminSession(request, env) {
  const credentials = adminCredentials(env);
  return Boolean(
    credentials
    && await hasAdminSession(request, credentials.signingKey),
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

function openDriveApiUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.hostname.toLowerCase() !== 'od.lk') return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'd' || !parts[1] || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return null;
    return `https://web.opendrive.com/api/v1/download/file.json/${parts[1]}?inline=0`;
  } catch {
    return null;
  }
}

function openDriveLabel(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const filename = url.pathname.split('/').filter(Boolean).at(-1);
    if (!filename) return null;
    return decodeURIComponent(filename)
      .replace(/\.mp4$/i, '')
      .replace(/^CINEBETA\s*[-–—]\s*/i, '')
      .trim() || null;
  } catch {
    return null;
  }
}

async function addMediaLinks(data, apiOrigin, secret, serviceId) {
  const bindSources = async (sources, title) => {
    for (const source of sources || []) {
      if (!source || typeof source.url !== 'string') continue;
      const openDriveUrl = openDriveApiUrl(source.url);
      if (openDriveUrl) {
        if (!source.label || /^direct|download$/i.test(source.label.trim())) {
          source.label = openDriveLabel(source.url) || source.label || 'download';
        }
        source.url = openDriveUrl;
        source.previewUrl = openDriveUrl;
        source.downloadUrl = openDriveUrl;
        delete source.proxy;
        delete source.referer;
        continue;
      }
      if (source.proxy === false) {
        source.previewUrl = source.url;
        source.downloadUrl = source.url;
        delete source.proxy;
        delete source.referer;
        continue;
      }
      const token = await createMediaToken({
        url: source.url,
        ref: source.referer || '',
        name: safeFilename(title, source.label),
      }, secret, { permanent: true, ...(serviceId ? { serviceId } : {}) });
      const previewUrl = new URL(`/v1/media/${token}`, apiOrigin).href;
      source.uploadUrl = new URL(`/v1/upload/${token}`, apiOrigin).href;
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

function accountLegacyUsage(response, database, serviceId) {
  if (!response.body) return response;

  let pendingBytes = 0;
  const body = response.body.pipeThrough(new TransformStream({
    async transform(chunk, controller) {
      pendingBytes += chunk.byteLength;
      controller.enqueue(chunk);
      if (pendingBytes >= 16_000_000) {
        const bytes = pendingBytes;
        pendingBytes = 0;
        try {
          await recordUsage(database, serviceId, bytes);
        } catch (error) {
          console.error('Legacy Render usage update failed:', serviceId, error);
          throw error;
        }
      }
    },
    async flush() {
      if (!pendingBytes) return;
      try {
        await recordUsage(database, serviceId, pendingBytes);
      } catch (error) {
        console.error('Legacy Render usage update failed:', serviceId, error);
        throw error;
      }
    },
  }));
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function fetchDirectMedia(request, media, download) {
  const headers = new Headers({
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
    Accept: request.headers.get('Accept') || '*/*',
  });
  if (media.ref) headers.set('Referer', media.ref);
  const range = request.headers.get('Range');
  if (range) headers.set('Range', range);

  const sourceUrl = new URL(media.url);
  const sourceHost = sourceUrl.hostname.toLowerCase();
  const sssrrSource = sourceHost === 'sssrr.org' || sourceHost.endsWith('.sssrr.org');
  const requestOptions = {
    method: request.method,
    headers,
    redirect: 'follow',
    signal: request.signal,
  };
  let upstream;
  if (sssrrSource) {
    let targetUrl = sourceUrl;
    for (let redirects = 0; ; redirects += 1) {
      upstream = await fetch(new Request(targetUrl, { ...requestOptions, redirect: 'manual' }));
      if (![301, 302, 303, 307, 308].includes(upstream.status)) break;

      const location = upstream.headers.get('Location');
      if (!location) throw new Error('Media redirect did not include a location');
      if (redirects >= MAX_MEDIA_REDIRECTS) throw new Error('Media redirect limit exceeded');

      const nextUrl = new URL(location, targetUrl);
      const nextHost = nextUrl.hostname.toLowerCase();
      const validUrl = nextUrl.protocol === 'https:'
        && !nextUrl.username
        && !nextUrl.password
        && !nextUrl.port;
      const sameOrigin = nextUrl.origin === targetUrl.origin;
      const sssrrRelay = nextHost === 'trycloudflare.com' || nextHost.endsWith('.trycloudflare.com');
      if (!validUrl || !(sameOrigin || sssrrRelay)) {
        throw new Error('Media redirect target is not allowed');
      }

      try {
        await upstream.body?.cancel();
      } catch (error) {
        console.warn('Failed to cancel media redirect response:', error.message);
      }
      targetUrl = nextUrl;
    }
  } else {
    upstream = await fetch(new Request(sourceUrl, requestOptions));
  }

  const responseHeaders = new Headers();
  for (const name of [
    'Accept-Ranges',
    'Content-Length',
    'Content-Range',
    'Content-Type',
    'ETag',
    'Last-Modified',
  ]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  responseHeaders.set('Cache-Control', 'no-store');
  if (download && media.name) {
    responseHeaders.set(
      'Content-Disposition',
      `attachment; filename="${String(media.name).replace(/[\\/"\r\n]/g, '_')}"`,
    );
  }
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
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
    if (origin && origin !== url.origin && !allowed.includes(origin)) {
      return new Response('origin not allowed', { status: 403 });
    }

    if (url.pathname === '/health' && request.method === 'GET') {
      return cors(jsonResponse({
        ok: true,
        service: 'BJBETA API',
        extraction: env.CLOUDFLARE_ONLY === 'true' ? 'cloudflare-browser-run' : 'render-pool',
        cloudflareOnly: env.CLOUDFLARE_ONLY === 'true',
      }));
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
        if (['/admin/api/login', '/admin/api/logout', '/admin/api/session'].includes(url.pathname)) {
          return await adminSessionResponse(request, env, url);
        }
        return await poolAdminResponse(request, env);
      } catch (error) {
        console.error('Render pool dashboard request failed:', error);
        return jsonResponse({ error: 'routing dashboard request failed' }, 500);
      }
    }

    if (['/v1/extract', '/api/extract'].includes(url.pathname)) {
      if (!await hasValidAdminSession(request, env)) {
        return cors(jsonResponse({ error: 'unauthorized' }, 401));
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
        // The signed ticket selects the active pool service, allowing a pinned token to fail over.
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
        const cutoffBytes = serviceCutoffBytes(service);
        if (usedBytes >= cutoffBytes) {
          return jsonResponse({ error: 'routing service reached its bandwidth cutoff' }, 429);
        }
        return jsonResponse({
          allowed: true,
          usedBytes,
          cutoffBytes,
          media,
        });
      } catch (error) {
        console.error('Render pool authorization check failed:', error);
        return jsonResponse({ error: 'routing authorization failed' }, 500);
      }
    }

    if (['/v1/extract', '/api/extract'].includes(url.pathname)) {
      if (request.method !== 'POST') return cors(jsonResponse({ error: 'method not allowed' }, 405));
      if (!env.MEDIA_TOKEN_SECRET) return cors(jsonResponse({ error: 'media signing is not configured' }, 503));
      const cloudflareOnly = env.CLOUDFLARE_ONLY === 'true';
      if (cloudflareOnly && !env.BROWSER) {
        return cors(jsonResponse({ error: 'Cloudflare Browser Run is not configured' }, 503));
      }
      if (!cloudflareOnly && !hasExtractorToken(env)) {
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
        if (cloudflareOnly) {
          const data = await extractPage(body.url, env.BROWSER);
          return cors(jsonResponse(await addMediaLinks(
            data,
            url.origin,
            env.MEDIA_TOKEN_SECRET,
          )));
        }

        const services = await getPoolServices(env);
        let upstream;
        let extractionServiceId;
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
              extractionServiceId = service.id;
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
        return cors(jsonResponse(await addMediaLinks(
          data,
          url.origin,
          env.MEDIA_TOKEN_SECRET,
          extractionServiceId,
        )));
      } catch (error) {
        console.error('BJBETA extraction failed:', error);
        return cors(jsonResponse({ error: 'video extraction failed' }, 502));
      }
    }

    const uploadMatch = url.pathname.match(/^\/v1\/upload\/([A-Za-z0-9_.-]+)$/);
    const mediaMatch = url.pathname.match(/^\/v1\/media\/([A-Za-z0-9_.-]+)$/);
    if (uploadMatch || mediaMatch) {
      if (!['GET', 'HEAD'].includes(request.method)) {
        return cors(jsonResponse({ error: 'method not allowed' }, 405));
      }
      const mediaToken = (uploadMatch || mediaMatch)[1];
      const uploadRoute = Boolean(uploadMatch);
      const directOnly = url.searchParams.get('direct') === '1'
        || (env.CLOUDFLARE_ONLY === 'true' && !uploadRoute);
      if (!env.MEDIA_TOKEN_SECRET) return cors(jsonResponse({ error: 'media signing is not configured' }, 503));
      if (!uploadRoute && !directOnly && !hasExtractorToken(env)) {
        return cors(jsonResponse({ error: 'extractor service is not configured' }, 503));
      }
      let media;
      try {
        media = await readMediaToken(mediaToken, env.MEDIA_TOKEN_SECRET);
      } catch (error) {
        const status = error.message === 'Media link expired' ? 410 : 403;
        return cors(jsonResponse({ error: error.message }, status));
      }

      const download = uploadRoute || url.searchParams.get('download') === '1';
      if (directOnly) {
        try {
          return cors(await fetchDirectMedia(request, media, download));
        } catch (error) {
          console.error('BJBETA Cloudflare media proxy failed:', error);
          return cors(jsonResponse({ error: 'media proxy failed' }, 502));
        }
      }

      if (uploadRoute) {
        try {
          const upstream = await fetchDirectMedia(request, media, download);
          if (upstream.ok || upstream.status === 206) return cors(upstream);
          console.warn('Direct upload source rejected Worker relay; trying Render:', upstream.status);
          try {
            await upstream.body?.cancel();
          } catch (error) {
            console.warn('Failed to cancel direct upload source response:', error.message);
          }
        } catch (error) {
          console.warn('Direct upload source request failed; trying Render:', error.message);
        }
        if (!hasExtractorToken(env)) {
          return cors(jsonResponse({ error: 'direct source rejected the request and Render relay is not configured' }, 502));
        }
      }

      let legacyService;
      try {
        const services = await getPoolServices(env);
        if (services.length) {
          const legacyServiceId = env.LEGACY_ROUTING_SERVICE_ID || DEFAULT_LEGACY_SERVICE_ID;
          if (!media.serviceId) {
            const preferredLegacy = services.find(service => service.id === legacyServiceId);
            if (
              preferredLegacy
              && chooseService([preferredLegacy], MONTHLY_CUTOFF_BYTES)
              && await healthyService(preferredLegacy, env)
            ) {
              legacyService = preferredLegacy;
            } else {
              legacyService = await selectHealthyService(env, services);
            }
            if (!legacyService) return cors(await fetchDirectMedia(request, media, download));
          } else {
            const candidates = orderFailoverServices(services);
            const pinnedService = candidates.find(service => service.id === media.serviceId);
            if (pinnedService && await healthyService(pinnedService, env)) {
              try {
                const upstream = await fetchRenderRelay(
                  request,
                  pinnedService,
                  mediaToken,
                  download,
                  env,
                );
                if (upstream.ok || upstream.status === 206) {
                  return cors(new Response(upstream.body, {
                    status: upstream.status,
                    statusText: upstream.statusText,
                    headers: upstream.headers,
                  }));
                }
                try {
                  await upstream.body?.cancel();
                } catch (error) {
                  console.warn('Failed to cancel Render relay response:', pinnedService.id, error.message);
                }
                console.warn('Render media relay failed:', pinnedService.id, upstream.status);
              } catch (error) {
                console.warn('Render media relay request failed:', pinnedService.id, error.message);
              }
            }

            const fallbackCandidates = candidates.filter(service => service.id !== media.serviceId);
            const healthyFallbacks = await healthyServices(env, fallbackCandidates);
            for (const service of healthyFallbacks) {
              try {
                const upstream = await fetchRenderRelay(
                  request,
                  service,
                  mediaToken,
                  download,
                  env,
                );
                if (upstream.ok || upstream.status === 206) {
                  return cors(new Response(upstream.body, {
                    status: upstream.status,
                    statusText: upstream.statusText,
                    headers: upstream.headers,
                  }));
                }
                try {
                  await upstream.body?.cancel();
                } catch (error) {
                  console.warn('Failed to cancel Render relay response:', service.id, error.message);
                }
                console.warn('Render media relay failed:', service.id, upstream.status);
              } catch (error) {
                console.warn('Render media relay request failed:', service.id, error.message);
              }
            }
            return cors(await fetchDirectMedia(request, media, download));
          }
        } else {
          const legacyServiceId = env.LEGACY_ROUTING_SERVICE_ID || DEFAULT_LEGACY_SERVICE_ID;
          if (media.serviceId && media.serviceId !== legacyServiceId) {
            return cors(jsonResponse({
              error: `pinned Render service ${media.serviceId} is not configured`,
            }, 503));
          }
        }
      } catch (error) {
        console.error('Render pool media routing failed:', error);
        try {
          return cors(await fetchDirectMedia(request, media, download));
        } catch (fallbackError) {
          console.error('BJBETA direct media fallback failed:', fallbackError);
          return cors(jsonResponse({ error: 'media routing failed' }, 503));
        }
      }

      const baseUrl = legacyService?.base_url || env.EXTRACTOR_API_URL;
      if (!baseUrl || !hasExtractorToken(env)) {
        return cors(jsonResponse({ error: 'extractor service is not configured' }, 503));
      }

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
          baseUrl,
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
            baseUrl,
          ));
          if (upstream.status !== 200 && upstream.status !== 206) {
            console.error('BJBETA download fallback failed', {
              downloadStatus,
              previewStatus: upstream.status,
              hasRange: Boolean(request.headers.get('Range')),
            });
          }
        }
        const response = new Response(upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: upstream.headers,
        });
        if (upstream.ok || upstream.status === 206) {
          return cors(legacyService
            ? accountLegacyUsage(response, env.ROUTING_DB, legacyService.id)
            : response);
        }
        try {
          await upstream.body?.cancel();
        } catch (error) {
          console.warn('Failed to cancel Render preview response:', legacyService?.id, error.message);
        }
        return cors(await fetchDirectMedia(request, media, download));
      } catch (error) {
        console.error('BJBETA media proxy failed:', error);
        try {
          return cors(await fetchDirectMedia(request, media, download));
        } catch (fallbackError) {
          console.error('BJBETA direct media fallback failed:', fallbackError);
          return cors(jsonResponse({ error: 'media proxy failed' }, 502));
        }
      }
    }

    if (['GET', 'HEAD'].includes(request.method) && env.ASSETS) {
      if (!await hasValidAdminSession(request, env)) {
        return loginPageResponse();
      }
      return env.ASSETS.fetch(request);
    }

    return cors(jsonResponse({ error: 'not found' }, 404));
  },
};