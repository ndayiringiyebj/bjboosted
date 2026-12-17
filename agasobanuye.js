const AGASOBANUYE_HOSTS = new Set(['agasobanuyetimes.com', 'www.agasobanuyetimes.com']);

export function isAgasobanuyeWatchTvPage(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:'
      && AGASOBANUYE_HOSTS.has(url.hostname.toLowerCase())
      && /^\/watch\/tv\/[^/]+\/?$/.test(url.pathname);
  } catch {
    return false;
  }
}

export function extractAgasobanuyeEpisodes(html) {
  const titleMatch = html.match(
    /<(?:div|section)\b[^>]*class=["'][^"']*\b(?:cinema-watch-title|app-detail-title-row)\b[^"']*["'][^>]*>[\s\S]*?<h1\b[^>]*>([\s\S]*?)<\/h1>/i,
  );
  const pageTitle = decodeHtmlText(titleMatch?.[1] || '').trim();
  if (!pageTitle) return null;

  const seasons = [];
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)];
  for (const script of scripts) {
    for (const match of script[1].matchAll(
      /self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)/g,
    )) {
      let chunk;
      try {
        chunk = JSON.parse(match[1]);
      } catch {
        continue;
      }

      let searchFrom = 0;
      while (true) {
        const propertyIndex = chunk.indexOf('"seasons":', searchFrom);
        if (propertyIndex === -1) break;
        const valueStart = propertyIndex + '"seasons":'.length;
        searchFrom = valueStart;
        const value = readJsonValue(chunk, valueStart);
        if (Array.isArray(value) && value.some(season => Array.isArray(season?.episodes))) {
          seasons.push(...value);
          break;
        }
      }
      if (seasons.length) break;
    }
    if (seasons.length) break;
  }

  const episodes = seasons.flatMap((season, seasonIndex) => {
    const seasonName = String(season.name || `Season ${seasonIndex + 1}`).trim();
    return (season.episodes || [])
      .filter(episode => episode && episode.published !== false)
      .map(episode => {
        const episodeNumber = Number(episode.episode_number);
        if (!Number.isInteger(episodeNumber) || episodeNumber < 1) return null;
        const episodeName = String(episode.name || `Episode ${episodeNumber}`).trim();
        const title = `${seasonName} - Episode ${episodeNumber}: ${episodeName}`;
        const playerUrls = [...new Set(
          Object.entries(episode)
            .filter(([key, value]) => /^(?:server|part)\d+Url$/i.test(key) && typeof value === 'string')
            .map(([, value]) => value.trim())
            .filter(Boolean),
        )];
        return {
          name: title,
          title,
          season: seasonName,
          episodeNumber,
          playerUrls,
        };
      })
      .filter(Boolean);
  });

  return episodes.length ? { pageTitle, episodes } : null;
}

function decodeHtmlText(value) {
  return value
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

function readJsonValue(text, start) {
  const first = text[start];
  if (first !== '[' && first !== '{') return null;

  const closing = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '[') closing.push(']');
    else if (char === '{') closing.push('}');
    else if (char === ']' || char === '}') {
      if (closing.pop() !== char) return null;
      if (!closing.length) {
        try {
          return JSON.parse(text.slice(start, index + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}
