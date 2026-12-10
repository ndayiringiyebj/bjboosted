import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createMediaToken, createRelayTicket } from './worker/src/media-token.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const extractorToken = 'local-test-service-secret-with-32-characters';
const mediaSecret = 'local-test-signing-secret-with-32-characters';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function close(server) {
  if (!server.listening) return;
  server.close();
  await once(server, 'close');
}

async function waitForHealth(url, child) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('Node extractor exited before becoming ready');
    try {
      const response = await fetch(url);
      if (response.ok) return response.json();
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Node extractor did not become ready');
}

test('Render relay requires a service ticket, checks quota, and reports streamed bytes', {
  timeout: 45_000,
}, async t => {
  const events = [];
  let upstreamRequest;
  const source = createServer((req, res) => {
    upstreamRequest = req;
    res.writeHead(206, {
      'Content-Type': 'video/mp4',
      'Content-Range': 'bytes 0-10/100',
      'Accept-Ranges': 'bytes',
      'Content-Length': '11',
    });
    res.end('video bytes');
  });
  const control = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    events.push({ path: req.url, body });
    if (req.url === '/_internal/authorize' && (!body.ticket || !body.mediaToken)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid relay authorization' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/_internal/authorize'
      ? {
          allowed: true,
          media: {
            url: `http://127.0.0.1:${sourcePort}/video.mp4`,
            ref: 'https://player.example/embed/1',
            name: 'Sample.mp4',
          },
        }
      : { ok: true }));
  });
  const sourcePort = await listen(source);
  const controlPort = await listen(control);
  const portProbe = createServer();
  const nodePort = await listen(portProbe);
  await close(portProbe);
  const cacheDir = await mkdtemp(join(tmpdir(), 'bjbeta-relay-test-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    await Promise.all([close(source), close(control)]);
    await rm(cacheDir, { recursive: true, force: true });
  });
  try {
    const mediaToken = await createMediaToken({
      url: `http://127.0.0.1:${sourcePort}/video.mp4`,
      ref: 'https://player.example/embed/1',
      name: 'Sample.mp4',
    }, mediaSecret);
    const ticket = await createRelayTicket({
      serviceId: 'render-test',
      mediaToken,
    }, mediaSecret);
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: String(nodePort),
        CACHE_DIR: cacheDir,
        EXTRACTOR_API_TOKEN: extractorToken,
        ROUTING_SERVICE_ID: 'render-test',
        ROUTING_USAGE_URL: `http://127.0.0.1:${controlPort}/_internal/usage`,
        ALLOWED_ORIGINS: 'https://site.example',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let childError = '';
    child.stderr.on('data', chunk => { childError += chunk.toString(); });
    const baseUrl = `http://127.0.0.1:${nodePort}`;
    const health = await waitForHealth(`${baseUrl}/api/health`, child);
    assert.equal(health.poolReady, true, childError);
    assert.deepEqual(health.poolChecks, {
      serviceIdValid: true,
      extractorTokenLengthValid: true,
      usageUrlValid: true,
    });
    assert.equal(JSON.stringify(health).includes(extractorToken), false);
    assert.equal(JSON.stringify(health).includes(mediaSecret), false);

    const missingTicket = await fetch(`${baseUrl}/media-relay/${mediaToken}`);
    assert.equal(missingTicket.status, 403);
    assert.equal(upstreamRequest, undefined);

    const response = await fetch(`${baseUrl}/media-relay/${mediaToken}?ticket=${ticket}`, {
      headers: {
        Origin: 'https://site.example',
        Range: 'bytes=0-10',
      },
    });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), 'bytes 0-10/100');
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://site.example');
    assert.equal(await response.text(), 'video bytes');
    assert.equal(upstreamRequest.headers.range, 'bytes=0-10');
    const authorizeEvent = events.find(event => event.path === '/_internal/authorize' && event.body.ticket === ticket);
    assert.deepEqual(authorizeEvent, {
      path: '/_internal/authorize',
      body: { serviceId: 'render-test', ticket, mediaToken },
    });

    const deadline = Date.now() + 3000;
    while (!events.some(event => event.path === '/_internal/usage') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const usage = events.find(event => event.path === '/_internal/usage');
    assert.equal(usage.body.serviceId, 'render-test');
    assert.equal(usage.body.bytes, Buffer.byteLength('video bytes'));
  } catch (error) {
    if (child && child.exitCode !== null) {
      error.message += `\nNode extractor stderr: ${child.stderr.read()?.toString() || ''}`;
    }
    throw error;
  }
});

test('health endpoint identifies invalid pool settings without exposing secrets', {
  timeout: 15_000,
}, async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'bjbeta-health-test-'));
  const portProbe = createServer();
  const port = await listen(portProbe);
  await close(portProbe);
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      CACHE_DIR: cacheDir,
      EXTRACTOR_API_TOKEN: extractorToken,
      ROUTING_SERVICE_ID: 'invalid id',
      ROUTING_USAGE_URL: 'https://bjbeta-api.hopeonbj.workers.dev/_internal/usage',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    await rm(cacheDir, { recursive: true, force: true });
  });

  const health = await waitForHealth(`http://127.0.0.1:${port}/api/health`, child);
  assert.equal(health.poolReady, false);
  assert.deepEqual(health.poolChecks, {
    serviceIdValid: false,
    extractorTokenLengthValid: true,
    usageUrlValid: true,
  });
  assert.equal(JSON.stringify(health).includes(extractorToken), false);
  assert.equal(JSON.stringify(health).includes(mediaSecret), false);
});
