import assert from 'node:assert/strict';
import test from 'node:test';
import { createMediaToken, readMediaToken } from './media-token.js';

const secret = 'local-test-secret-with-at-least-32-characters';

test('media tokens round-trip and retain their proxy metadata', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/123',
    name: 'Movie - 720p.mp4',
  }, secret, { now: 1_000_000 });

  assert.deepEqual(await readMediaToken(token, secret, { now: 1_000_000 }), {
    v: 1,
    exp: 2800,
    url: 'https://cdn.example/video.mp4',
    ref: 'https://player.example/embed/123',
    name: 'Movie - 720p.mp4',
  });
});

test('permanent media tokens remain valid without an expiry', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    name: 'Movie.mp4',
  }, secret, { now: 1_000_000, permanent: true });

  assert.deepEqual(await readMediaToken(token, secret, { now: 10_000_000_000 }), {
    v: 1,
    exp: null,
    url: 'https://cdn.example/video.mp4',
    ref: '',
    name: 'Movie.mp4',
  });
});

test('media tokens reject tampering and expiration', async () => {
  const token = await createMediaToken({
    url: 'https://cdn.example/video.mp4',
    name: 'Movie.mp4',
  }, secret, { now: 1_000_000, ttlSeconds: 1 });
  const [payload, signature] = token.split('.');

  await assert.rejects(readMediaToken(`${payload}x.${signature}`, secret), /Invalid media token/);
  await assert.rejects(readMediaToken(token, secret, { now: 1_002_000 }), /Media link expired/);
});

test('media tokens only sign HTTP(S) URLs without credentials', async () => {
  await assert.rejects(createMediaToken({ url: 'file:///etc/passwd' }, secret), /Invalid media URL/);
  await assert.rejects(createMediaToken({ url: 'https://user:pass@example.com/video.mp4' }, secret), /Invalid media URL/);
});
