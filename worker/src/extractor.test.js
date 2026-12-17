import assert from 'node:assert/strict';
import test from 'node:test';
import { extractPage } from './extractor.js';

test('extracts direct media without opening a Browser Run session', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    '<title>Sample</title><video src="https://cdn.example/video.mp4"></video>',
  );
  try {
    const data = await extractPage('https://cinebeta.net/movie', null);
    assert.equal(data.pageTitle, 'Sample');
    assert.deepEqual(data.direct, [{
      label: 'direct',
      url: 'https://cdn.example/video.mp4',
      referer: 'https://cinebeta.net/movie',
    }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('extracts labeled servers from CineBeta download pages', async () => {
  const originalFetch = globalThis.fetch;
  const pageUrl = 'https://www.cinebeta.net/reba/download/video/file.php?id=cb_d8095e590c004d5c';
  globalThis.fetch = async request => {
    assert.equal(String(request), pageUrl);
    return new Response(`
      <title>SHOOTING STARS S01 - CineBeta</title>
      <button data-url="https://od.lk/d/NzhfODg2NjY1MTNfVGxRcXU/CINEBETA%20-%20S01%20EP%2001.mp4" data-name="S01 EP 01"></button>
      <button data-url="https://od.lk/d/NzhfODg2NjY1MTFfUlBGYlA/CINEBETA%20-%20S01%20EP%2002.mp4" data-name="S01 EP 02"></button>
    `);
  };
  try {
    const data = await extractPage(pageUrl, null);
    assert.equal(data.pageTitle, 'SHOOTING STARS S01 - CineBeta');
    assert.deepEqual(data.direct, [
      {
        label: 'S01 EP 01',
        url: 'https://web.opendrive.com/api/v1/download/file.json/NzhfODg2NjY1MTNfVGxRcXU?inline=0',
        referer: pageUrl,
        proxy: false,
      },
      {
        label: 'S01 EP 02',
        url: 'https://web.opendrive.com/api/v1/download/file.json/NzhfODg2NjY1MTFfUlBGYlA?inline=0',
        referer: pageUrl,
        proxy: false,
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('extracts the Blue Road CineBeta download servers as OpenDrive API URLs', async () => {
  const originalFetch = globalThis.fetch;
  const pageUrl = 'https://www.cinebeta.net/reba/download/video/file.php?id=cb_5d867083eb7109b8';
  globalThis.fetch = async request => {
    assert.equal(String(request), pageUrl);
    return new Response(`
      <title>THE BLUE ROAD S01 - CineBeta | Agasobanuye Box</title>
      <button data-url="https://od.lk/d/NzhfODg2NjcwMTVfeFNzeUg/CINEBETA%20-%20THE%20BLUE%20ROAD%20S01%20EP%2001.mp4" data-name="S01 EP 01"></button>
      <button data-url="https://od.lk/d/NzhfODg2NjcwMTZfSTYxWGU/CINEBETA%20-%20THE%20BLUE%20ROAD%20S01%20EP%2002.mp4" data-name="S01 EP 02"></button>
      <button data-url="https://od.lk/d/NzhfODg2NjcwMzRfZ0tLNGw/CINEBETA%20-%20THE%20BLUE%20ROAD%20S01%20EP%2008%20Final.mp4" data-name="S01 EP 08 Final"></button>
    `);
  };
  try {
    const data = await extractPage(pageUrl, null);
    assert.deepEqual(data.direct, [
      {
        label: 'S01 EP 01',
        url: 'https://web.opendrive.com/api/v1/download/file.json/NzhfODg2NjcwMTVfeFNzeUg?inline=0',
        referer: pageUrl,
        proxy: false,
      },
      {
        label: 'S01 EP 02',
        url: 'https://web.opendrive.com/api/v1/download/file.json/NzhfODg2NjcwMTZfSTYxWGU?inline=0',
        referer: pageUrl,
        proxy: false,
      },
      {
        label: 'S01 EP 08 Final',
        url: 'https://web.opendrive.com/api/v1/download/file.json/NzhfODg2NjcwMzRfZ0tLNGw?inline=0',
        referer: pageUrl,
        proxy: false,
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('uses Browser Run to execute player bundles and collect configured sources', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const source = { label: '720p', file: 'https://cdn.example/video.mp4' };
  let closed = false;
  let requestHandler;
  const frame = {};
  const extraHeaders = [];
  const bundleFetchUrls = [];
  const bundleScripts = {
    'https://iamcdn.net/player-v2/core.bundle.js': 'window.coreBundleLoaded = true;',
    'https://iamcdn.net/player-v2/lite.bundle.js':
      `window.SoTrym = () => window.jwplayer('#player').setup({ sources: [${JSON.stringify(source)}] });`,
  };
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    if (url in bundleScripts) {
      bundleFetchUrls.push(url);
      assert.equal(options.headers['User-Agent'], 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36');
      assert.equal(options.headers.Referer, undefined);
      return new Response(bundleScripts[url]);
    }
    if (url === 'https://player.abyssplayer.com/test-slug') {
      const config = btoa(JSON.stringify({ test: true }));
      return new Response(`<title>CINEBETA - Episode 1</title><script>const datas = "${config}"</script>`);
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const page = {
    mainFrame: () => frame,
    on(event, handler) {
      if (event === 'request') requestHandler = handler;
    },
    async setJavaScriptEnabled() {},
    async setRequestInterception() {},
    async setExtraHTTPHeaders(headers) {
      extraHeaders.push(headers);
    },
    async goto(url) {
      assert.equal(url, 'https://player.abyss.to/test-slug');
      assert.deepEqual(extraHeaders[0], { Referer: 'https://www.cinebeta.net/' });
      let responded = false;
      requestHandler({
        isNavigationRequest: () => true,
        frame: () => frame,
        respond: async response => {
          assert.equal(response.status, 200);
          responded = true;
        },
      });
      assert.equal(responded, true);
    },
    async evaluate(callback, value) {
      if (value !== undefined) return callback(value);
      return callback();
    },
    async close() {},
  };
  const browser = {
    async newPage() {
      globalThis.window = {
        navigator: {},
        chrome: {},
        eval: script => (0, eval)(script),
        document: { getElementById: () => ({}) },
      };
      globalThis.document = globalThis.window.document = {
        getElementById: () => ({}),
        createElement: () => ({}),
        head: { appendChild() {} },
      };
      return page;
    },
    async close() { closed = true; },
  };

  try {
    const data = await extractPage(
      'https://abyssplayer.com/test-slug',
      {},
      async () => browser,
    );
    assert.equal(data.pageTitle, 'Episode 1');
    assert.equal(data.episodes[0].slug, 'test-slug');
    assert.equal(data.episodes[0].title, 'Episode 1');
    assert.deepEqual(data.episodes[0].sources, [{
      label: '720p',
      url: 'https://cdn.example/video.mp4',
      referer: 'https://player.abyssplayer.com/test-slug',
    }]);
    assert.equal(globalThis.document.referrer, 'https://www.cinebeta.net/');
    assert.equal(
      globalThis.window.navigator.userAgent,
      'Mozilla/5.0 (win32) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/27.4.0',
    );
    assert.equal(globalThis.window.navigator.platform, '');
    assert.equal(globalThis.window.navigator.vendor, 'Apple Computer, Inc.');
    assert.equal(globalThis.window.navigator.appName, 'Netscape');
    assert.equal(globalThis.window.navigator.appVersion, '4.0');
    assert.deepEqual(globalThis.window.navigator.languages, ['en-US', 'en']);
    assert.equal(globalThis.window.navigator.cookieEnabled, true);
    assert.equal(globalThis.window.navigator.hardwareConcurrency, 8);
    assert.equal('serviceWorker' in globalThis.window.navigator, false);
    assert.equal('webdriver' in globalThis.window.navigator, false);
    assert.equal(globalThis.document.hidden, false);
    assert.equal(globalThis.document.visibilityState, 'visible');
    assert.equal(globalThis.document.readyState, 'loading');
    assert.deepEqual(globalThis.window.screen, {
      width: 0,
      height: 0,
      availWidth: 0,
      availHeight: 0,
      colorDepth: 24,
      pixelDepth: 24,
    });
    assert.equal(globalThis.window.chrome, undefined);
    assert.deepEqual(bundleFetchUrls, Object.keys(bundleScripts));
    assert.deepEqual(extraHeaders, [{ Referer: 'https://www.cinebeta.net/' }, {}]);
    assert.equal(closed, true);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
});
