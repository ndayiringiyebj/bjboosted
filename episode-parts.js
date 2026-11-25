function parseEpisodePart(title) {
  const withoutServer = String(title || '').trim().replace(/\s*[-–—]\s*(?:qs|ws)$/i, '');
  const match = withoutServer.match(
    /^(.*?\b(?:episode|ep)\s*#?\s*\d+)\s*(?:[-:]\s*)?(?:part\s+([a-z0-9]+)|([a-z]))$/i,
  );
  if (!match) return null;
  return {
    parentTitle: match[1].trim(),
    partName: (match[2] || match[3]).toUpperCase(),
  };
}

export function groupEpisodeParts(episodes) {
  const candidates = new Map();

  for (const episode of episodes) {
    const parsed = parseEpisodePart(episode.title || episode.name);
    if (!parsed) continue;

    const { parentTitle, partName } = parsed;
    const key = parentTitle.toLowerCase();
    let group = candidates.get(key);
    if (!group) {
      group = { title: parentTitle, parts: new Map() };
      candidates.set(key, group);
    }

    if (!group.parts.has(partName)) group.parts.set(partName, []);
    group.parts.get(partName).push(episode);
  }

  const groupedCandidates = new Map(
    [...candidates].filter(([, group]) => group.parts.size > 1),
  );
  const result = [];
  const emitted = new Set();

  for (const episode of episodes) {
    const parsed = parseEpisodePart(episode.title || episode.name);
    const key = parsed ? parsed.parentTitle.toLowerCase() : '';
    const group = groupedCandidates.get(key);
    if (!group) {
      result.push(episode);
      continue;
    }
    if (emitted.has(key)) continue;
    emitted.add(key);

    const parts = [...group.parts]
      .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
      .map(([partName, entries]) => {
        const sources = new Map();
        for (const entry of entries) {
          for (const source of entry.sources || []) {
            if (source?.url && !sources.has(source.url)) sources.set(source.url, source);
          }
        }
        const errors = [...new Set(entries.map(entry => entry.error).filter(Boolean))];
        const firstEntry = entries[0];
        return {
          name: `Part ${partName}`,
          title: `Part ${partName}`,
          playerUrl: firstEntry.playerUrl,
          sources: [...sources.values()],
          ...(errors.length ? { error: errors.join('; ') } : {}),
        };
      });

    result.push({
      name: group.title,
      title: group.title,
      parts,
    });
  }

  return result;
}
