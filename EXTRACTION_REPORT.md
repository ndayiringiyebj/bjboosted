# Extraction Investigation Report

**Date:** 2026-11-25  
**Project:** BJBETA video extractor

## Summary

The extractor can handle the tested page formats, but it cannot guarantee support
for every source or future player change. The investigation found a display-label
issue and a separate unsupported-player limitation.

## Findings and resolution

- On the Smallville page, the page listed 19 player choices: Episodes 01-08,
  Episodes 09 A and 09 B, then Episodes 10-18 Final. The extractor found a source
  for all 19 choices.
- Some player-reported titles did not match the page's episode labels, making
  episodes appear misnumbered or missing. The extractor now uses the page's
  episode-option label as the displayed title.
- On The Originals S01 EP 01-05 page, all five QS entries returned two sources
  each. The five WS entries returned no sources.
- The WS entries failed because their embeds did not expose a recognized direct
  media URL or supported AbyssPlayer link within the extractor's current
  one-iframe inspection. This remains unresolved.

## Validation

- Smallville: 19 entries, 19 with sources, 0 extraction errors.
- The Originals: 10 player entries; 5 QS entries with sources and 5 WS entries
  without sources.
- `node --check server.mjs`, `git diff --check`, and all 9 Worker tests passed.
- Production verification through the Worker returned 19 Smallville entries,
  all 19 with sources and no errors; Episode 07 was present.

## Deployment and limitations

The label correction was deployed to the Render Node service and Cloudflare
Worker on 2026-11-25. The code commit is `c4daecf`; the Worker version is
`c4ce4b2f-75ce-406b-910b-da1ab60fabc5`. The WS limitation still needs separate
investigation. New sites, player formats, expiring links, and upstream changes
may require additional support; this fix does not guarantee every future
extraction will work. DRM and access-control bypasses are not supported.