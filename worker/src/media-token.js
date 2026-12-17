const textEncoder = new TextEncoder();

function encodeBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - base64.length % 4) % 4);
  return Uint8Array.from(atob(padded), char => char.charCodeAt(0));
}

function validateHttpUrl(value, field) {
  if (typeof value !== 'string' || !value) throw new Error(`Invalid ${field}`);
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error(`Invalid ${field}`);
  }
  return url.href;
}

async function getSigningKey(secret, usages) {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('MEDIA_TOKEN_SECRET must be at least 32 characters');
  }
  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages,
  );
}

export async function createMediaToken(payload, secret, options = {}) {
  const now = options.now ?? Date.now();
  const ttlSeconds = options.ttlSeconds ?? 1800;
  const safePayload = {
    v: 1,
    exp: options.permanent ? null : Math.floor(now / 1000) + ttlSeconds,
    url: validateHttpUrl(payload.url, 'media URL'),
    ref: payload.ref ? validateHttpUrl(payload.ref, 'referer') : '',
    name: String(payload.name || 'video.mp4').slice(0, 150),
    ...(options.serviceId === undefined ? {} : { serviceId: options.serviceId }),
  };
  if (safePayload.serviceId !== undefined && (
    typeof safePayload.serviceId !== 'string'
    || !/^[a-zA-Z0-9_-]{2,40}$/.test(safePayload.serviceId)
  )) {
    throw new Error('Invalid routing service ID');
  }
  const encodedPayload = encodeBase64Url(textEncoder.encode(JSON.stringify(safePayload)));
  const key = await getSigningKey(secret, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, textEncoder.encode(encodedPayload));
  return `${encodedPayload}.${encodeBase64Url(new Uint8Array(signature))}`;
}

export async function readMediaToken(token, secret, options = {}) {
  if (typeof token !== 'string') throw new Error('Invalid media token');
  const [encodedPayload, encodedSignature, ...extra] = token.split('.');
  if (!encodedPayload || !encodedSignature || extra.length) throw new Error('Invalid media token');

  const key = await getSigningKey(secret, ['verify']);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    decodeBase64Url(encodedSignature),
    textEncoder.encode(encodedPayload),
  );
  if (!valid) throw new Error('Invalid media token');

  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedPayload)));
  } catch {
    throw new Error('Invalid media token');
  }
  if (
    payload.v !== 1
    || (payload.exp !== null && (!Number.isSafeInteger(payload.exp) || payload.exp <= Math.floor((options.now ?? Date.now()) / 1000)))
  ) {
    throw new Error('Media link expired');
  }
  payload.url = validateHttpUrl(payload.url, 'media URL');
  payload.ref = payload.ref ? validateHttpUrl(payload.ref, 'referer') : '';
  payload.name = String(payload.name || 'video.mp4').slice(0, 150);
  if (payload.serviceId !== undefined && (
    typeof payload.serviceId !== 'string'
    || !/^[a-zA-Z0-9_-]{2,40}$/.test(payload.serviceId)
  )) {
    throw new Error('Invalid media token');
  }
  return payload;
}

export async function createRelayTicket(payload, secret, options = {}) {
  if (
    typeof payload?.serviceId !== 'string'
    || !/^[a-zA-Z0-9_-]{2,40}$/.test(payload.serviceId)
    || typeof payload.mediaToken !== 'string'
    || payload.mediaToken.length > 4096
  ) {
    throw new Error('Invalid relay ticket');
  }
  const now = options.now ?? Date.now();
  const ticketPayload = {
    v: 1,
    exp: Math.floor(now / 1000) + (options.ttlSeconds ?? 604800),
    serviceId: payload.serviceId,
    mediaToken: payload.mediaToken,
  };
  const encodedPayload = encodeBase64Url(textEncoder.encode(JSON.stringify(ticketPayload)));
  const key = await getSigningKey(secret, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, textEncoder.encode(encodedPayload));
  return `${encodedPayload}.${encodeBase64Url(new Uint8Array(signature))}`;
}

export async function readRelayTicket(token, secret, options = {}) {
  if (typeof token !== 'string') throw new Error('Invalid relay ticket');
  const [encodedPayload, encodedSignature, ...extra] = token.split('.');
  if (!encodedPayload || !encodedSignature || extra.length) throw new Error('Invalid relay ticket');
  const key = await getSigningKey(secret, ['verify']);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    decodeBase64Url(encodedSignature),
    textEncoder.encode(encodedPayload),
  );
  if (!valid) throw new Error('Invalid relay ticket');

  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedPayload)));
  } catch {
    throw new Error('Invalid relay ticket');
  }
  const now = Math.floor((options.now ?? Date.now()) / 1000);
  if (
    payload.v !== 1
    || !Number.isSafeInteger(payload.exp)
    || payload.exp <= now
    || typeof payload.serviceId !== 'string'
    || !/^[a-zA-Z0-9_-]{2,40}$/.test(payload.serviceId)
    || typeof payload.mediaToken !== 'string'
    || payload.mediaToken.length > 4096
  ) {
    throw new Error('Relay ticket expired or invalid');
  }
  return payload;
}
