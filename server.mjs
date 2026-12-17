import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Readable, Transform } from 'stream';
import { JSDOM, VirtualConsole } from 'jsdom';
import { timingSafeEqual, webcrypto } from 'crypto';
import {
  IDBFactory, IDBKeyRange, IDBRequest, IDBOpenDBRequest, IDBDatabase,
  IDBTransaction, IDBObjectStore, IDBIndex, IDBCursor, IDBCursorWithValue, IDBVersionChangeEvent,
} from 'fake-indexeddb';
import { groupEpisodeParts } from './episode-parts.js';
import { extractAgasobanuyeEpisodes, isAgasobanuyeWatchTvPage } from './agasobanuye.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
const EXTRACT_CONCURRENCY = Math.max(1, Math.min(8, Number.parseInt(process.env.EXTRACT_CONCURRENCY || '8', 10) || 8));
const DECRYPT_TIMEOUT_MS = 30000;
const DECRYPT_ATTEMPTS = 2;
const TIMEOUT_ATTEMPTS = 2;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, 'cache');
fs.mkdirSync(CACHE_DIR, { recursive: true });

const EXTRACTOR_API_TOKEN = process.env.EXTRACTOR_API_TOKEN || '';
const ROUTING_SERVICE_ID = process.env.ROUTING_SERVICE_ID || '';
const ROUTING_USAGE_URL = process.env.ROUTING_USAGE_URL || '';
if (process.env.NODE_ENV === 'production' && EXTRACTOR_API_TOKEN.length < 32) {
  throw new Error('EXTRACTOR_API_TOKEN must be at least 32 characters in production');
}

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public')));

function requireExtractorToken(req, res, next) {
  if (!EXTRACTOR_API_TOKEN) return next();
  const provided = Buffer.from(req.get('authorization') || '');
  const expected = Buffer.from(`Bearer ${EXTRACTOR_API_TOKEN}`);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

function isTimeoutError(error) {
  const message = `${error?.name || ''} ${error?.message || ''}`;
  return error?.name === 'AbortError'
    || error?.name === 'TimeoutError'
    || /timeout|timed out|abort(?:ed)?/i.test(message);
}

async function retryOnTimeout(operation) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= TIMEOUT_ATTEMPTS || !isTimeoutError(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }

  function openDriveLabel(rawUrl) {
    try {
      const filename = new URL(rawUrl).pathname.split('/').filter(Boolean).at(-1);
      if (!filename) return null;
      return decodeURIComponent(filename)
        .replace(/\.mp4$/i, '')
        .replace(/^CINEBETA\s*[-–—]\s*/i, '')
        .trim() || null;
    } catch {
      return null;
    }
  }
}

async function mapConcurrent(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

async function getText(url, referer, timeoutMs = 20000) {
  return retryOnTimeout(async () => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          ...(referer ? { Referer: referer } : {}),
        },
        redirect: 'follow',
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.text();
    } finally {
      clearTimeout(t);
    }
  });
}

/* ------------------------------------------------------------------ */
/* AbyssPlayer decryptor (AES-CTR config, executed by their own JS)    */
/* ------------------------------------------------------------------ */

let bundles = null;
let bundlesPromise = null;
async function getBundles() {
  if (bundles) return bundles;
  if (!bundlesPromise) {
    bundlesPromise = (async () => {
      const files = ['core.bundle.js', 'lite.bundle.js'];
      const out = {};
      for (const f of files) {
        const p = path.join(CACHE_DIR, f);
        if (!fs.existsSync(p) || fs.statSync(p).size < 10000) {
          const txt = await getText(`https://iamcdn.net/player-v2/${f}`);
          fs.writeFileSync(p, txt);
        }
        out[f] = fs.readFileSync(p, 'utf8');
      }
      bundles = out;
      return bundles;
    })();
  }
  try {
    return await bundlesPromise;
  } catch (error) {
    bundlesPromise = null;
    throw error;
  }
}

function decryptAbyss(slug, datasB64, timeoutMs = DECRYPT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (payload) => { if (!done) { done = true; resolve(payload); } };

    let datas;
    try {
      datas = JSON.parse(Buffer.from(datasB64, 'base64').toString('latin1'));
    } catch (e) {
      return finish({ error: 'bad config blob' });
    }

    const vc = new VirtualConsole();
    const captured = [];
    let dom;
    try {
      dom = new JSDOM(`<!doctype html><html><body>
        <div id="player"><div class="loader"><span></span></div></div>
        <div id="overlay"><div id="playback"></div></div></body></html>`, {
        url: `https://player.abyss.to/${slug}`,
        referrer: 'https://www.cinebeta.net/',
        pretendToBeVisual: true,
        runScripts: 'outside-only',
        virtualConsole: vc,
      });
    } catch (e) {
      return finish({ error: 'dom init failed: ' + e.message });
    }

    const w = dom.window;
    try { Object.defineProperty(w, 'crypto', { value: webcrypto, configurable: true }); } catch {}
    if (typeof w.URL.createObjectURL !== 'function') {
      w.URL.createObjectURL = () => 'blob:abyssplayer-subtitle';
    }
    try {
      Object.defineProperty(w, 'indexedDB', { value: new IDBFactory(), configurable: true });
      const idb = { IDBKeyRange, IDBRequest, IDBOpenDBRequest, IDBDatabase, IDBTransaction, IDBObjectStore, IDBIndex, IDBCursor, IDBCursorWithValue, IDBVersionChangeEvent };
      for (const [k, v] of Object.entries(idb)) w[k] = v;
    } catch {}

    const stubPlayer = () => ({
      setup(opts) { captured.push(opts); },
      getState() { return 'idle'; }, getCurrentTime() { return 0; }, getDuration() { return 0; },
      play() {}, pause() {}, remove() {}, load() {},
      on() { return this; }, off() { return this; }, once() { return this; },
      addButton() {}, removeButton() {},
      getContainer() { return w.document.getElementById('player'); },
      resize() {}, seek() {}, setVolume() {}, getVolume() { return 100; },
      getMute() { return false; }, setMute() {}, getFullscreen() { return false; },
      getCurrentQuality() { return 0; }, getQualityLevels() { return []; },
      getCaptions() { return []; }, getPlaylist() { return []; }, getPlaylistItem() { return {}; },
      getWidth() { return 1280; }, getHeight() { return 720; },
    });
    const jwStub = (sel) => {
      if (jwStub.instances.has(String(sel))) return jwStub.instances.get(String(sel));
      const inst = stubPlayer();
      jwStub.instances.set(String(sel), inst);
      return inst;
    };
    jwStub.instances = new Map();

    w.fetch = async () => { throw new Error('offline'); };
    w.open = () => ({ focus() {}, closed: false });
    w.jwplayer = jwStub;

    let poll;
    let latestSources = [];
    let previousSources = '';
    let stableSince = 0;
    const abort = setTimeout(() => {
      if (poll) clearInterval(poll);
      try { dom.window.close(); } catch {}
      finish({ sources: latestSources, error: 'decrypt timeout' });
    }, timeoutMs);

    getBundles().then(({ 'core.bundle.js': core, 'lite.bundle.js': lite }) => {
      try { w.eval(core); } catch (e) { /* partial ok */ }
      try { w.eval(lite); } catch (e) { /* partial ok */ }
      if (typeof w.SoTrym !== 'function') throw new Error('SoTrym missing');
      w.SoTrym(datas);
      try { w.dispatchEvent(new w.Event('load')); } catch {}

      poll = setInterval(() => {
        const byUrl = new Map();
        for (const cfg of captured) {
          const sources = Array.isArray(cfg?.sources) ? cfg.sources : Array.isArray(cfg?.playlist) ? cfg.playlist : [];
          for (const source of sources) {
            if (!source?.file) continue;
            const url = String(source.file).startsWith('//') ? 'https:' + source.file : String(source.file);
            if (!byUrl.has(url)) {
              byUrl.set(url, {
                label: String(source.label || '').trim() || (/720/.test(url) ? 'HD' : 'SD'),
                url,
              });
            }
          }
        }
        if (!byUrl.size) return;

        latestSources = [...byUrl.values()];
        const signature = JSON.stringify(latestSources);
        if (signature !== previousSources) {
          previousSources = signature;
          stableSince = Date.now();
          return;
        }
        if (Date.now() - stableSince < 750) return;

        clearInterval(poll);
        clearTimeout(abort);
        try { dom.window.close(); } catch {}
        finish({ sources: latestSources });
      }, 150);
    }).catch(e => {
      clearTimeout(abort);
      if (poll) clearInterval(poll);
      try { dom.window.close(); } catch {}
      finish({ error: 'bundle load: ' + e.message });
    });
  });
}

/* ------------------------------------------------------------------ */
/* Extraction                                                          */
/* ------------------------------------------------------------------ */

const resultCache = new Map(); // slug -> { at, data }
const CACHE_TTL = 30 * 60 * 1000;

async function extractAbyss(slug) {
  const hit = resultCache.get(slug);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.data;

  const html = await getText(`https://player.abyssplayer.com/${slug}`, 'https://www.cinebeta.net/');
  const title = (html.match(/<title>([^<]*)<\/title>/i)?.[1] || '').replace(/^CINEBETA\s*-\s*/i, '').trim();
  const m = html.match(/const\s+datas\s*=\s*"([^"]+)"/);
  if (!m) return { slug, title, sources: [], error: 'player config not found' };

  const sources = new Map();
  let error = null;
  for (let attempt = 1; attempt <= DECRYPT_ATTEMPTS; attempt++) {
    const dec = await decryptAbyss(slug, m[1], DECRYPT_TIMEOUT_MS);
    for (const source of dec.sources || []) {
      if (source?.url && !sources.has(source.url)) sources.set(source.url, source);
    }
    error = dec.error || null;
    if (!isTimeoutError({ message: error }) || attempt === DECRYPT_ATTEMPTS) break;
  }

  const data = { slug, title: title || slug, sources: [...sources.values()], error };
  if (!isTimeoutError({ message: error })) resultCache.set(slug, { at: Date.now(), data });
  return data;
}

function collectFromHtml(html) {
  const slugs = new Map();   // slug -> name
  const iframes = new Set();
  const direct = new Set();

  // server buttons: data-url + data-name on the same tag
  for (const tag of html.match(/<button\b[^>]*>/gi) || []) {
    const url = tag.match(/data-url="([^"]+)"/i)?.[1];
    if (!url) continue;
    const name = tag.match(/data-name="([^"]*)"/i)?.[1] || '';
    const s = abyssSlugFromUrl(url);
    if (s) slugs.set(s, name || slugs.get(s) || '');
    else if (/\/\/(.*\.)?cinebeta\./i.test(url)) iframes.add(url);
  }

  // Capture AbyssPlayer links outside buttons too, including QS abysscdn links.
  for (const match of html.matchAll(/https?:\/\/[^"'\s<>]+/gi)) {
    const slug = abyssSlugFromUrl(match[0]);
    if (slug && !slugs.has(slug)) slugs.set(slug, '');
  }

  // plain iframes
  for (const match of html.matchAll(/<iframe\b[^>]*\bsrc="([^"]+)"/gi)) {
    const src = match[1];
    if (abyssSlugFromUrl(src)) continue;
    if (/^https?:\/\//i.test(src)) iframes.add(src);
  }

  // direct file urls
  for (const match of html.matchAll(/https?:\/\/[^"'\s<>]+?\.(?:m3u8|mp4)(?:\?[^"'\s<>]*)?/gi)) {
    try {
      if (new URL(match[0]).hostname.toLowerCase() !== 'od.lk') direct.add(match[0]);
    } catch {}
  }

  return { slugs, iframes, direct };
}

function collectCinebetaDownloadServers(html) {
  const servers = [];
  const seen = new Set();
  for (const tag of html.match(/<button\b[^>]*>/gi) || []) {
    const url = tag.match(/data-url="([^"]+)"/i)?.[1]?.replace(/&amp;/gi, '&');
    const name = tag.match(/data-name="([^"]*)"/i)?.[1]?.trim();
    if (!url || !/^https?:\/\/[^"'\s]+?\.(?:m3u8|mp4)(?:\?[^"'\s]*)?$/i.test(url)) continue;
    const directUrl = openDriveApiUrl(url);
    if (!directUrl || seen.has(directUrl)) continue;
    seen.add(directUrl);
    servers.push({ label: name || openDriveLabel(url) || 'download', url: directUrl, proxy: false });
  }
  return servers;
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

function abyssSlugFromUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl).replace(/&amp;/gi, '&'));
    const host = url.hostname.toLowerCase();
    let slug = null;
    if (host === 'abyssplayer.com' || host === 'player.abyssplayer.com' || host === 'player.abyss.to') {
      slug = url.pathname.split('/').filter(Boolean)[0] || null;
    } else if (host === 'abysscdn.com' || host.endsWith('.abysscdn.com')) {
      slug = url.searchParams.get('v');
    }
    return slug && /^[A-Za-z0-9_-]{4,24}$/.test(slug) ? slug : null;
  } catch {
    return null;
  }
}

function collectDooplayOptions(html) {
  const options = [];
  for (const tag of html.match(/<li\b[^>]*class=["'][^"']*\bdooplay_player_option\b[^"']*["'][^>]*>[\s\S]*?<\/li>/gi) || []) {
    const attrs = Object.fromEntries(
      [...tag.matchAll(/([\w-]+)\s*=\s*(["'])(.*?)\2/gi)].map(match => [match[1].toLowerCase(), match[3]])
    );
    if (!attrs['data-post'] || !attrs['data-nume'] || !attrs['data-type'] || attrs['data-nume'] === 'trailer') continue;
    const title = tag.match(/<span\b[^>]*class=["'][^"']*\btitle\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1]
      ?.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').trim();
    const name = title
      ? title.replace(/^\s*[•·-]\s*/, '').replace(/^Watch\s+/i, '')
      : `Server ${attrs['data-nume']}`;
    options.push({ post: attrs['data-post'], nume: attrs['data-nume'], type: attrs['data-type'], name });
  }
  return options;
}

async function getDooplayEmbed(pageUrl, option) {
  return retryOnTimeout(async () => {
    const page = new URL(pageUrl);
    const response = await fetch(new URL('/wp-admin/admin-ajax.php', page), {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Referer: pageUrl,
        Origin: page.origin,
      },
      body: new URLSearchParams({
        action: 'doo_player_ajax',
        post: option.post,
        nume: option.nume,
        type: option.type,
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`Player server returned HTTP ${response.status}`);
    const payload = await response.text();
    let data;
    try { data = JSON.parse(payload); } catch { throw new Error('Player server returned an invalid response'); }
    if (!data?.embed_url || typeof data.embed_url !== 'string') throw new Error('Player server did not return an embed URL');
    return data.embed_url;
  });
}

function extractMediaUrls(text) {
  const urls = new Set();
  const normalized = text.replace(/\\\//g, '/').replace(/&amp;/gi, '&');
  for (const match of normalized.matchAll(/https?:\/\/[^"'\s<>\\]+?\.(?:m3u8|mp4)(?:\?[^"'\s<>\\]*)?/gi)) {
    urls.add(match[0]);
  }
  return [...urls];
}

function extractFrameUrls(text, baseUrl) {
  const urls = new Set();
  for (const match of text.matchAll(/<iframe\b[^>]*\bsrc\s*=\s*(["'])(.*?)\1/gi)) {
    const src = match[2].replace(/&amp;/gi, '&').replace(/\\\//g, '/');
    try { urls.add(new URL(src, baseUrl).href); } catch {}
  }
  return [...urls];
}

async function extractPage(pageUrl) {
  const html = await getText(pageUrl);
  if (isAgasobanuyeWatchTvPage(pageUrl)) {
    const catalog = extractAgasobanuyeEpisodes(html);
    if (!catalog) throw new Error('No episode player data was found on this watch page');
    const playerTasks = catalog.episodes.flatMap((episode, episodeIndex) =>
      episode.playerUrls.map(playerUrl => ({ episodeIndex, playerUrl })),
    );
    const playerResults = await mapConcurrent(playerTasks, EXTRACT_CONCURRENCY, async task => {
      const slug = abyssSlugFromUrl(task.playerUrl);
      if (!slug) {
        return { ...task, error: 'Unsupported player URL' };
      }
      try {
        const info = await extractAbyss(slug);
        const referer = `https://player.abyssplayer.com/${slug}`;
        return {
          ...task,
          sources: info.sources.map(source => ({
            label: source.label,
            url: source.url,
            referer,
          })),
          error: info.error,
        };
      } catch (error) {
        return { ...task, error: error.message };
      }
    });
    const episodes = catalog.episodes.map((episode, episodeIndex) => {
      const { playerUrls, ...entry } = episode;
      const results = playerResults.filter(result => result.episodeIndex === episodeIndex);
      const sources = new Map();
      for (const result of results) {
        for (const source of result.sources || []) {
          if (source.url && !sources.has(source.url)) sources.set(source.url, source);
        }
      }
      const errors = [...new Set([
        ...results.map(result => result.error).filter(Boolean),
        ...(playerUrls.length ? [] : ['No player URL found for this episode']),
      ])];
      return {
        ...entry,
        ...(playerUrls[0] ? { playerUrl: playerUrls[0] } : {}),
        sources: [...sources.values()],
        ...(errors.length ? { error: errors.join('; ') } : {}),
      };
    });
    return {
      page: pageUrl,
      pageTitle: catalog.pageTitle,
      episodes,
      direct: [],
      extra: [],
    };
  }

  const pageTitle = (html.match(/<title>([^<]*)<\/title>/i)?.[1] || '').trim();
  const { slugs, iframes, direct } = collectFromHtml(html);
  const cinebetaDownloadServers = collectCinebetaDownloadServers(html);
  const dooplayOptions = collectDooplayOptions(html);

  const episodes = [];
  const extra = [];
  const iframeNames = new Map();
  const priorityFrames = new Set();
  const slugEntries = [...slugs.entries()];
  const extractedEpisodes = await mapConcurrent(slugEntries, EXTRACT_CONCURRENCY, async ([slug, name]) => {
    try {
      const info = await extractAbyss(slug);
      return {
        name: name || info.title || slug,
        slug,
        title: info.title || slug,
        playerUrl: `https://player.abyssplayer.com/${slug}`,
        sources: info.sources.map(s => ({
          label: s.label,
          url: s.url,
          referer: `https://player.abyssplayer.com/${slug}`,
        })),
        error: info.error,
      };
    } catch (e) {
      return { name: name || slug, slug, title: slug, sources: [], error: e.message };
    }
  });
  episodes.push(...extractedEpisodes);

  const dooplayResults = await mapConcurrent(dooplayOptions, EXTRACT_CONCURRENCY, async option => {
    try {
      const embedUrl = await getDooplayEmbed(pageUrl, option);
      const slug = embedUrl.match(/player\.abyssplayer\.com\/([A-Za-z0-9_-]+)/i)?.[1];
      if (slug) {
        const info = await extractAbyss(slug);
        return {
          episode: {
            name: option.name, slug, title: option.name,
            playerUrl: `https://player.abyssplayer.com/${slug}`,
            sources: info.sources.map(source => ({
              label: source.label, url: source.url, referer: `https://player.abyssplayer.com/${slug}`,
            })),
            error: info.error,
          },
        };
      }

      const mediaUrls = extractMediaUrls(embedUrl);
      if (mediaUrls.length) return {
        extra: mediaUrls.map(url => ({ label: option.name, url, referer: pageUrl })),
      };

      const frameUrls = extractFrameUrls(embedUrl, pageUrl);
      const frames = (frameUrls.length ? frameUrls : [new URL(embedUrl, pageUrl).href])
        .slice(0, 3)
        .map(frame => ({ frame, name: option.name }));
      return { frames };
    } catch (e) {
      return { episode: { name: option.name, title: option.name, sources: [], error: e.message } };
    }
  });
  for (const result of dooplayResults) {
    if (result.episode) episodes.push(result.episode);
    if (result.extra) extra.push(...result.extra);
    for (const { frame, name } of result.frames || []) {
      iframes.add(frame);
      iframeNames.set(frame, name);
      priorityFrames.add(frame);
    }
  }

  // one level deep into non-abyss iframes for direct files
  const framesToInspect = [...new Set([...priorityFrames, ...iframes])].slice(0, 6);
  const frameResults = await mapConcurrent(framesToInspect, EXTRACT_CONCURRENCY, async frame => {
    try {
      const fhtml = await getText(frame, pageUrl);
      const mediaUrls = extractMediaUrls(fhtml);
      const s = fhtml.match(/player\.abyssplayer\.com\/([A-Za-z0-9_-]+)/i)?.[1];
      if (s) {
        const info = await extractAbyss(s);
        return { frame, mediaUrls, episode: {
          name: info.title || s, slug: s, title: info.title || s,
          playerUrl: `https://player.abyssplayer.com/${s}`,
          sources: info.sources.map(x => ({ label: x.label, url: x.url, referer: `https://player.abyssplayer.com/${s}` })),
          error: info.error,
        } };
      }
      if (iframeNames.has(frame) && !mediaUrls.length) {
        return {
          frame,
          mediaUrls,
          episode: {
            name: iframeNames.get(frame),
            title: iframeNames.get(frame),
            playerUrl: frame,
            sources: [],
            error: 'Could not resolve a direct video source from this server',
          },
        };
      }
      return { frame, mediaUrls };
    } catch (e) {
      return {
        frame,
        mediaUrls: [],
        episode: iframeNames.has(frame) || isTimeoutError(e) ? {
          name: iframeNames.get(frame) || 'iframe source',
          title: iframeNames.get(frame) || 'iframe source',
          playerUrl: frame,
          sources: [],
          error: e.message,
        } : null,
      };
    }
  });
  for (const result of frameResults) {
    for (const url of result.mediaUrls) {
      extra.push({ label: iframeNames.get(result.frame) || 'iframe', url, referer: result.frame });
    }
    if (result.episode) episodes.push(result.episode);
  }

  return {
    page: pageUrl,
    pageTitle,
    episodes: groupEpisodeParts(episodes),
    direct: [
      ...cinebetaDownloadServers.map(server => ({ ...server, referer: pageUrl })),
      ...[...direct]
        .filter(url => !cinebetaDownloadServers.some(server => server.url === url))
        .map(url => ({ label: 'direct', url, referer: pageUrl })),
    ],
    extra,
  };
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

app.post('/api/extract', requireExtractorToken, async (req, res) => {
  const raw = String(req.body?.url || '').trim();
  if (!raw) return res.status(400).json({ error: 'paste a page URL first' });
  let target;
  try { target = new URL(raw); } catch { return res.status(400).json({ error: 'that is not a valid URL' }); }
  if (!/^https?:$/.test(target.protocol)) return res.status(400).json({ error: 'only http(s) URLs' });

  try {
    // direct abyssplayer link pasted?
    const slug = abyssSlugFromUrl(target.href);
    if (slug) {
      let info;
      try {
        info = await extractAbyss(slug);
      } catch (e) {
        info = { slug, title: slug, sources: [], error: e.message };
      }
      return res.json({
        page: raw, pageTitle: info.title,
        episodes: [{ name: info.title, slug, title: info.title, playerUrl: raw,
          sources: info.sources.map(s => ({ ...s, referer: `https://player.abyssplayer.com/${slug}` })), error: info.error }],
        direct: [], extra: [],
      });
    }
    res.json(await extractPage(target.href));
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

function safeName(name) {
  return String(name || 'video.mp4').replace(/[\\/:*?"<>|\r\n]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 150);
}

function getPoolRelayChecks() {
  let usageUrlValid = false;
  try {
    const url = new URL(ROUTING_USAGE_URL);
    const localHttp = url.protocol === 'http:'
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    usageUrlValid = (url.protocol === 'https:' || localHttp)
      && !url.username
      && !url.password
      && url.pathname === '/_internal/usage'
      && !url.search
      && !url.hash;
  } catch {}
  return {
    serviceIdValid: /^[a-zA-Z0-9_-]{2,40}$/.test(ROUTING_SERVICE_ID),
    extractorTokenLengthValid: EXTRACTOR_API_TOKEN.length >= 32,
    usageUrlValid,
  };
}

function isPoolRelayReady(checks = getPoolRelayChecks()) {
  return checks.serviceIdValid
    && checks.extractorTokenLengthValid
    && checks.usageUrlValid;
}

function addRelayCors(req, res) {
  const origin = req.get('origin');
  const allowed = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  if (origin && allowed.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range');
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range, Content-Disposition');
    res.setHeader('Vary', 'Origin');
  }
}

async function reportRelayUsage(bytes) {
  if (!bytes || !ROUTING_SERVICE_ID || !ROUTING_USAGE_URL || !EXTRACTOR_API_TOKEN) return;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(ROUTING_USAGE_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${EXTRACTOR_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ serviceId: ROUTING_SERVICE_ID, bytes }),
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) return;
      console.error('Render pool usage report rejected:', response.status, ROUTING_SERVICE_ID);
    } catch (error) {
      console.error('Render pool usage report failed:', error.message, ROUTING_SERVICE_ID);
    }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 200));
  }
}

async function authorizeRelayRequest(ticket, mediaToken) {
  const authorizationUrl = new URL(ROUTING_USAGE_URL);
  authorizationUrl.pathname = '/_internal/authorize';
  const response = await fetch(authorizationUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${EXTRACTOR_API_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ serviceId: ROUTING_SERVICE_ID, ticket, mediaToken }),
    signal: AbortSignal.timeout(5000),
  });
  if ([400, 403, 410, 429].includes(response.status)) {
    return { allowed: false, status: response.status };
  }
  if (!response.ok) throw new Error(`Worker authorization failed: ${response.status}`);
  const result = await response.json();
  if (result.allowed !== true || typeof result.media?.url !== 'string') {
    throw new Error('Worker returned an invalid relay authorization');
  }
  return { allowed: true, media: result.media };
}

app.all('/media-relay/:token', async (req, res) => {
  addRelayCors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!['GET', 'HEAD'].includes(req.method)) return res.status(405).send('method not allowed');
  if (!isPoolRelayReady()) {
    return res.status(503).send('Render pool reporting is not configured');
  }

  let media;
  try {
    const authorization = await authorizeRelayRequest(req.query.ticket, req.params.token);
    if (!authorization.allowed) {
      const messages = {
        400: 'invalid relay authorization',
        403: 'invalid relay authorization',
        410: 'media link expired',
        429: 'Render service has reached its monthly bandwidth cutoff',
      };
      return res.status(authorization.status).send(messages[authorization.status]);
    }
    media = authorization.media;
  } catch (error) {
    console.error('Render pool authorization check failed:', error.message);
    return res.status(503).send('Render pool authorization is unavailable');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const upstream = await fetch(media.url, {
      method: req.method,
      headers: {
        'User-Agent': UA,
        Accept: req.get('accept') || '*/*',
        ...(media.ref ? { Referer: media.ref } : {}),
        ...(req.get('range') ? { Range: req.get('range') } : {}),
      },
      redirect: 'follow',
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!upstream.ok) return res.status(502).send(`upstream ${upstream.status}`);

    for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    if (req.query.download === '1') {
      res.setHeader('Content-Disposition', `attachment; filename="${safeName(media.name)}"`);
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(upstream.status);
    if (req.method === 'HEAD') return res.end();
    if (!upstream.body) return res.status(502).send('upstream response had no body');

    let unreportedBytes = 0;
    let reported = false;
    let reportQueue = Promise.resolve();
    const queueUsageReport = amount => {
      if (!amount) return;
      reportQueue = reportQueue.then(() => reportRelayUsage(amount));
    };
    const reportOnce = () => {
      if (reported) return;
      reported = true;
      queueUsageReport(unreportedBytes);
    };
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        unreportedBytes += chunk.length;
        if (unreportedBytes >= 16_000_000) {
          queueUsageReport(unreportedBytes);
          unreportedBytes = 0;
        }
        callback(null, chunk);
      },
    });
    res.once('finish', reportOnce);
    res.once('close', reportOnce);
    const stream = Readable.fromWeb(upstream.body);
    stream.on('error', error => {
      if (!res.headersSent) res.status(502).send(`media stream failed: ${error.message}`);
      else res.destroy(error);
    });
    stream.pipe(meter).pipe(res);
  } catch (error) {
    clearTimeout(timeout);
    if (controller.signal.aborted && res.destroyed) return;
    if (!res.headersSent) res.status(502).send(`media relay failed: ${error.message}`);
    else res.destroy(error);
  }
});

app.get('/preview', requireExtractorToken, async (req, res) => {
  const url = String(req.query.url || '');
  const referer = String(req.query.ref || '');
  if (!/^https?:\/\//i.test(url)) return res.status(400).send('bad url');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const headers = {
      'User-Agent': UA,
      Accept: req.get('accept') || '*/*',
      ...(referer ? { Referer: referer } : {}),
      ...(req.get('range') ? { Range: req.get('range') } : {}),
    };
    const upstream = await fetch(url, {
      method: req.method,
      headers,
      redirect: 'follow',
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!upstream.ok) return res.status(502).send(`upstream ${upstream.status}`);

    for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(upstream.status);
    if (req.method === 'HEAD') return res.end();
    if (!upstream.body) return res.status(502).send('upstream response had no body');

    const src = Readable.fromWeb(upstream.body);
    src.on('error', error => {
      if (!res.headersSent) res.status(502).send(`preview stream failed: ${error.message}`);
      else res.destroy(error);
    });
    src.pipe(res);
  } catch (e) {
    clearTimeout(timeout);
    if (controller.signal.aborted && res.destroyed) return;
    if (!res.headersSent) res.status(502).send('preview failed: ' + e.message);
    else res.destroy(e);
  }
});

app.get('/download', requireExtractorToken, async (req, res) => {
  const url = String(req.query.url || '');
  const referer = String(req.query.ref || '');
  const name = safeName(req.query.name);
  const max = Number(req.query.max) || 0;
  if (!/^https?:\/\//i.test(url)) return res.status(400).send('bad url');

  try {
    const upstream = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: '*/*',
        ...(referer ? { Referer: referer } : {}),
        Range: 'bytes=0-',
      },
      redirect: 'follow',
    });
    if (!upstream.ok || !upstream.body) return res.status(502).send(`upstream ${upstream.status}`);

    const type = upstream.headers.get('content-type') || 'application/octet-stream';
    const total = upstream.headers.get('content-range')?.split('/')?.[1] || upstream.headers.get('content-length');
    res.setHeader('Content-Type', /video|octet/i.test(type) ? 'video/mp4' : type);
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    if (total) res.setHeader('X-File-Size', String(total));

    const src = Readable.fromWeb(upstream.body);
    if (max > 0) {
      let sent = 0;
      src.on('data', (chunk) => {
        sent += chunk.length;
        if (sent >= max) { src.destroy(); res.end(); }
      });
      res.setHeader('Content-Length', String(max));
    } else if (total) {
      res.setHeader('Content-Length', String(total));
    }
    src.pipe(res);
    src.on('error', () => res.end());
  } catch (e) {
    if (!res.headersSent) res.status(502).send('fetch failed: ' + e.message);
    else res.end();
  }
});

app.get('/api/health', (_req, res) => {
  const poolChecks = getPoolRelayChecks();
  res.json({
    ok: true,
    port: PORT,
    poolReady: isPoolRelayReady(poolChecks),
    poolChecks,
  });
});

app.listen(PORT, HOST, () => {
  console.log(`BJBETA extractor running: http://localhost:${PORT}`);
  fs.writeFileSync(path.join(CACHE_DIR, 'server.pid'), String(process.pid));
});
