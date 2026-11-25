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
- `node --check server.mjs` and `git diff --check` passed.

## Deployment and limitations

The label correction is implemented locally but has not been deployed. The
requested targets are the Render Node service and Cloudflare Worker. The WS
limitation still needs separate investigation. New sites, player formats,
expiring links, and upstream changes may require additional support; this fix
does not guarantee every future extraction will work. DRM and access-control
bypasses are not supported.