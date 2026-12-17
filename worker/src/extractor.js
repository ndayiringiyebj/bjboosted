import puppeteer from '@cloudflare/puppeteer';
import { extractAgasobanuyeEpisodes, isAgasobanuyeWatchTvPage } from '../../agasobanuye.js';
import { groupEpisodeParts } from '../../episode-parts.js';

const EXTRACT_CONCURRENCY = 4;
const DECRYPT_TIMEOUT_MS = 30000;
const TIMEOUT_ATTEMPTS = 2;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const CACHE_TTL = 30 * 60 * 1000;
const PLAYER_BUNDLE_URLS = [
  'https://iamcdn.net/player-v2/core.bundle.js',
  'https://iamcdn.net/player-v2/lite.bundle.js',
];
const resultCache = new Map();
let playerBundles;
let playerBundlesPromise;

function isTimeoutError(error) {
  const message = `${error?.name || ''} ${error?.message || ''}`;
  return error?.name === 'AbortError'
    || error?.name === 'TimeoutError'
    || /timeout|timed out|abort(?:ed)?/i.test(message);
}

async function retryOnTimeout(operation) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= TIMEOUT_ATTEMPTS || !isTimeoutError(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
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
    const response = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        ...(referer ? { Referer: referer } : {}),
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return response.text();
  });
}

async function getPlayerBundles() {
  if (playerBundles) return playerBundles;
  if (!playerBundlesPromise) {
    playerBundlesPromise = (async () => {
      const bundles = [];
      for (const url of PLAYER_BUNDLE_URLS) {
        bundles.push({ url, source: await getText(url) });
      }
      return bundles;
    })();
  }
  try {
    playerBundles = await playerBundlesPromise;
    return playerBundles;
  } catch (error) {
    playerBundlesPromise = null;
    throw error;
  }
}

function decodeConfigBlob(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
  return JSON.parse(atob(padded));
}

async function decryptAbyss(slug, browser) {
  const html = await getText(`https://player.abyssplayer.com/${slug}`, 'https://www.cinebeta.net/');
  const title = (html.match(/<title>([^<]*)<\/title>/i)?.[1] || '')
    .replace(/^CINEBETA\s*-\s*/i, '')
    .trim();
  const configMatch = html.match(/const\s+datas\s*=\s*"([^"]+)"/);
  if (!configMatch) return { slug, title, sources: [], error: 'player config not found' };

  const bundles = await getPlayerBundles();
  const page = await browser.newPage();
  const mainFrame = page.mainFrame();
  page.on('request', request => {
    const action = request.isNavigationRequest() && request.frame() === mainFrame
      ? request.respond({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><body><div id="player"><div class="loader"><span></span></div></div><div id="overlay"><div id="playback"></div></div></body></html>',
      })
      : request.abort();
    action.catch(error => console.warn('Browser Run request interception failed:', error.message));
  });

  try {
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    await page.setExtraHTTPHeaders({ Referer: 'https://www.cinebeta.net/' });
    try {
      await page.goto(`https://player.abyss.to/${slug}`, {
        waitUntil: 'domcontentloaded',
        timeout: 10000,
      });
    } finally {
      await page.setExtraHTTPHeaders({});
    }
    await page.setJavaScriptEnabled(true);
    await page.evaluate(() => {
      const captured = [];
      const instances = new Map();
      Object.defineProperty(document, 'referrer', {
        configurable: true,
        value: 'https://www.cinebeta.net/',
      });
      Object.defineProperty(window, 'navigator', {
        configurable: true,
        value: {
          userAgent: 'Mozilla/5.0 (win32) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/27.4.0',
          platform: '',
          vendor: 'Apple Computer, Inc.',
          appName: 'Netscape',
          appVersion: '4.0',
          language: 'en-US',
          languages: ['en-US', 'en'],
          onLine: true,
          cookieEnabled: true,
          hardwareConcurrency: 8,
        },
      });
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      Object.defineProperty(document, 'readyState', { configurable: true, value: 'loading' });
      Object.defineProperty(window, 'screen', {
        configurable: true,
        value: { width: 0, height: 0, availWidth: 0, availHeight: 0, colorDepth: 24, pixelDepth: 24 },
      });
      delete window.chrome;
      const player = selector => {
        const key = String(selector);
        if (instances.has(key)) return instances.get(key);
        const instance = {
          setup(options) { captured.push(options); },
          getState() { return 'idle'; },
          getCurrentTime() { return 0; },
          getDuration() { return 0; },
          play() {},
          pause() {},
          remove() {},
          load() {},
          on() { return this; },
          off() { return this; },
          once() { return this; },
          addButton() {},
          removeButton() {},
          getContainer() { return document.getElementById('player'); },
          resize() {},
          seek() {},
          setVolume() {},
          getVolume() { return 100; },
          getMute() { return false; },
          setMute() {},
          getFullscreen() { return false; },
          getCurrentQuality() { return 0; },
          getQualityLevels() { return []; },
          getCaptions() { return []; },
          getPlaylist() { return []; },
          getPlaylistItem() { return {}; },
          getWidth() { return 1280; },
          getHeight() { return 720; },
        };
        instances.set(key, instance);
        return instance;
      };
      window.__bjbetaCapturedSources = captured;
      window.fetch = () => Promise.reject(new Error('offline'));
      window.open = () => ({ focus() {}, closed: false });
      window.jwplayer = player;
    });

    const bundleState = await page.evaluate(scripts => {
      const errors = [];
      for (const { url, source } of scripts) {
        try {
          window.eval(source);
        } catch (error) {
          errors.push(`${url}: ${error.message}`);
        }
      }
      return { errors, hasDecryptor: typeof window.SoTrym === 'function' };
    }, bundles);
    for (const error of bundleState.errors) console.warn('AbyssPlayer bundle execution failed:', error);
    if (!bundleState.hasDecryptor) throw new Error('SoTrym missing');

    const datas = decodeConfigBlob(configMatch[1]);
    await page.evaluate(value => {
      if (typeof window.SoTrym !== 'function') throw new Error('SoTrym missing');
      window.SoTrym(value);
      try {
        window.dispatchEvent(new Event('load'));
      } catch {}
    }, datas);

    const startedAt = Date.now();
    let latestSources = [];
    let previousSources = '';
    let stableSince = startedAt;
    while (Date.now() - startedAt < DECRYPT_TIMEOUT_MS) {
      const sources = await page.evaluate(() => {
        const byUrl = new Map();
        const captured = window.__bjbetaCapturedSources || [];
        for (const config of captured) {
          const entries = Array.isArray(config?.sources)
            ? config.sources
            : Array.isArray(config?.playlist)
              ? config.playlist
              : [];
          for (const source of entries) {
            if (!source?.file) continue;
            const url = String(source.file).startsWith('//')
              ? `https:${source.file}`
              : String(source.file);
            if (!byUrl.has(url)) {
              byUrl.set(url, {
                label: String(source.label || '').trim() || (/720/.test(url) ? 'HD' : 'SD'),
                url,
              });
            }
          }
        }
        return [...byUrl.values()];
      });
      if (sources.length) {
        latestSources = sources;
        const signature = JSON.stringify(sources);
        if (signature !== previousSources) {
          previousSources = signature;
          stableSince = Date.now();
        } else if (Date.now() - stableSince >= 750) {
          return { slug, title: title || slug, sources, error: null };
        }
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return { slug, title: title || slug, sources: latestSources, error: 'decrypt timeout' };
  } finally {
    await page.close();
  }
}

async function extractAbyss(slug, browser) {
  const cached = resultCache.get(slug);
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.data;
  const data = await decryptAbyss(slug, browser);
  if (!isTimeoutError({ message: data.error })) {
    resultCache.set(slug, { at: Date.now(), data });
  }
  return data;
}

function collectFromHtml(html) {
  const slugs = new Map();
  const iframes = new Set();
  const direct = new Set();

  for (const tag of html.match(/<button\b[^>]*>/gi) || []) {
    const url = tag.match(/data-url="([^"]+)"/i)?.[1];
    if (!url) continue;
    const name = tag.match(/data-name="([^"]*)"/i)?.[1] || '';
    const slug = abyssSlugFromUrl(url);
    if (slug) slugs.set(slug, name || slugs.get(slug) || '');
    else if (/\/\/(.*\.)?cinebeta\./i.test(url)) iframes.add(url);
  }

  for (const match of html.matchAll(/https?:\/\/[^"'\s<>]+/gi)) {
    const slug = abyssSlugFromUrl(match[0]);
    if (slug && !slugs.has(slug)) slugs.set(slug, '');
  }

  for (const match of html.matchAll(/<iframe\b[^>]*\bsrc="([^"]+)"/gi)) {
    const source = match[1];
    if (abyssSlugFromUrl(source)) continue;
    if (/^https?:\/\//i.test(source)) iframes.add(source);
  }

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
      [...tag.matchAll(/([\w-]+)\s*=\s*(["'])(.*?)\2/gi)]
        .map(match => [match[1].toLowerCase(), match[3]]),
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
    let data;
    try {
      data = JSON.parse(await response.text());
    } catch {
      throw new Error('Player server returned an invalid response');
    }
    if (typeof data?.embed_url !== 'string' || !data.embed_url) {
      throw new Error('Player server did not return an embed URL');
    }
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
    const source = match[2].replace(/&amp;/gi, '&').replace(/\\\//g, '/');
    try {
      urls.add(new URL(source, baseUrl).href);
    } catch {}
  }
  return [...urls];
}

export async function extractPage(pageUrl, browserBinding, launchBrowser = puppeteer.launch) {
  let browser;
  const getBrowser = async () => {
    if (!browserBinding) throw new Error('Cloudflare Browser Run is not configured');
    if (!browser) {
      browser = await launchBrowser(browserBinding);
    }
    return browser;
  };

  try {
    const directSlug = abyssSlugFromUrl(pageUrl);
    if (directSlug) {
      const info = await extractAbyss(directSlug, await getBrowser());
      const referer = `https://player.abyssplayer.com/${directSlug}`;
      return {
        page: pageUrl,
        pageTitle: info.title,
        episodes: [{
          name: info.title || directSlug,
          slug: directSlug,
          title: info.title || directSlug,
          playerUrl: pageUrl,
          sources: info.sources.map(source => ({ ...source, referer })),
          error: info.error,
        }],
        direct: [],
        extra: [],
      };
    }

    const html = await getText(pageUrl);
    if (isAgasobanuyeWatchTvPage(pageUrl)) {
      const catalog = extractAgasobanuyeEpisodes(html);
      if (!catalog) throw new Error('No episode player data was found on this watch page');
      const playerTasks = catalog.episodes.flatMap((episode, episodeIndex) =>
        episode.playerUrls.map(playerUrl => ({ episodeIndex, playerUrl })),
      );
      const playerResults = await mapConcurrent(playerTasks, EXTRACT_CONCURRENCY, async task => {
        const slug = abyssSlugFromUrl(task.playerUrl);
        if (!slug) return { ...task, error: 'Unsupported player URL' };
        try {
          const info = await extractAbyss(slug, await getBrowser());
          const referer = `https://player.abyssplayer.com/${slug}`;
          return {
            ...task,
            sources: info.sources.map(source => ({ label: source.label, url: source.url, referer })),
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
      return { page: pageUrl, pageTitle: catalog.pageTitle, episodes, direct: [], extra: [] };
    }

    const pageTitle = (html.match(/<title>([^<]*)<\/title>/i)?.[1] || '').trim();
    const { slugs, iframes, direct } = collectFromHtml(html);
    const cinebetaDownloadServers = collectCinebetaDownloadServers(html);
    const dooplayOptions = collectDooplayOptions(html);
    const episodes = [];
    const extra = [];
    const iframeNames = new Map();
    const priorityFrames = new Set();

    const extractedEpisodes = await mapConcurrent([...slugs.entries()], EXTRACT_CONCURRENCY, async ([slug, name]) => {
      try {
        const info = await extractAbyss(slug, await getBrowser());
        return {
          name: name || info.title || slug,
          slug,
          title: info.title || slug,
          playerUrl: `https://player.abyssplayer.com/${slug}`,
          sources: info.sources.map(source => ({
            label: source.label,
            url: source.url,
            referer: `https://player.abyssplayer.com/${slug}`,
          })),
          error: info.error,
        };
      } catch (error) {
        return { name: name || slug, slug, title: slug, sources: [], error: error.message };
      }
    });
    episodes.push(...extractedEpisodes);

    const dooplayResults = await mapConcurrent(dooplayOptions, EXTRACT_CONCURRENCY, async option => {
      try {
        const embedUrl = await getDooplayEmbed(pageUrl, option);
        const slug = embedUrl.match(/player\.abyssplayer\.com\/([A-Za-z0-9_-]+)/i)?.[1];
        if (slug) {
          const info = await extractAbyss(slug, await getBrowser());
          return {
            episode: {
              name: option.name,
              slug,
              title: option.name,
              playerUrl: `https://player.abyssplayer.com/${slug}`,
              sources: info.sources.map(source => ({
                label: source.label,
                url: source.url,
                referer: `https://player.abyssplayer.com/${slug}`,
              })),
              error: info.error,
            },
          };
        }
        const mediaUrls = extractMediaUrls(embedUrl);
        if (mediaUrls.length) {
          return { extra: mediaUrls.map(url => ({ label: option.name, url, referer: pageUrl })) };
        }
        const frameUrls = extractFrameUrls(embedUrl, pageUrl);
        return {
          frames: (frameUrls.length ? frameUrls : [new URL(embedUrl, pageUrl).href])
            .slice(0, 3)
            .map(frame => ({ frame, name: option.name })),
        };
      } catch (error) {
        return { episode: { name: option.name, title: option.name, sources: [], error: error.message } };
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

    const framesToInspect = [...new Set([...priorityFrames, ...iframes])].slice(0, 6);
    const frameResults = await mapConcurrent(framesToInspect, EXTRACT_CONCURRENCY, async frame => {
      try {
        const frameHtml = await getText(frame, pageUrl);
        const mediaUrls = extractMediaUrls(frameHtml);
        const slug = frameHtml.match(/player\.abyssplayer\.com\/([A-Za-z0-9_-]+)/i)?.[1];
        if (slug) {
          const info = await extractAbyss(slug, await getBrowser());
          return {
            frame,
            mediaUrls,
            episode: {
              name: info.title || slug,
              slug,
              title: info.title || slug,
              playerUrl: `https://player.abyssplayer.com/${slug}`,
              sources: info.sources.map(source => ({
                label: source.label,
                url: source.url,
                referer: `https://player.abyssplayer.com/${slug}`,
              })),
              error: info.error,
            },
          };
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
      } catch (error) {
        return {
          frame,
          mediaUrls: [],
          episode: iframeNames.has(frame) || isTimeoutError(error)
            ? {
              name: iframeNames.get(frame) || 'iframe source',
              title: iframeNames.get(frame) || 'iframe source',
              playerUrl: frame,
              sources: [],
              error: error.message,
            }
            : null,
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
  } finally {
    if (browser) await browser.close();
  }
}
