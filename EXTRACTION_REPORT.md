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
- Episode 09 A and Episode 09 B are now grouped under one Episode 09 parent with
  separate Part A and Part B source lists. This changes the response from 19
  top-level entries to 18 episodes without merging the parts' media sources.
- On The Originals S01 EP 01-05 page, all five QS entries returned two sources
  each. The five WS entries returned no sources.
- The WS entries failed because their embeds did not expose a recognized direct
  media URL or supported AbyssPlayer link within the extractor's current
  one-iframe inspection. This remains unresolved.

## Validation

- Smallville local verification: 18 top-level episodes; Episode 09 has separate
  Part A and Part B entries with one source each. Other episodes remain separate.
- The Originals: 10 player entries; 5 QS entries with sources and 5 WS entries
  without sources.
- Three episode-part tests, all 9 Worker tests, Node syntax checks, and
  `git diff --check` passed.
- Production verification through the Worker returned 18 top-level Smallville
  episodes. Episode 09 contains Part A and Part B, each with a signed preview
  and download URL; Episodes 08 and 10 remain separate.

## Deployment and limitations

The label correction and nested-parts update were deployed to the Render Node
service and Cloudflare Worker on 2026-11-25 (latest code commit `1731c11`,
Worker version `5631fc23-e584-44b2-8a16-97ec0b3b7b1c`). The WS limitation still
needs separate investigation. New sites, player formats, expiring links, and
upstream changes may require additional support; this fix does not guarantee
every future extraction will work. DRM and access-control bypasses are not
supported.

## AgasobanuyeTimes TV watch pages (2026-11-30)

- Added support for `/watch/tv/<slug>` pages by reading the published episode
  and season player entries from the page data.
- Player entries that use supported AbyssPlayer URLs are passed through the
  existing extraction flow, so their sources use the normal preview controls.
- Local end-to-end verification on the Side Story of Fox Volant page returned
  40 episodes with 40 sources. Parser and Worker tests passed.
- Deployed to Render with commit `9a92c97` and to the Cloudflare Worker on
  2026-11-30 (version `d34997f5-a19a-49ef-ba20-7953ad5c26c0`).
- Production API verification returned 40 episodes, each with a signed preview
  and download URL. A byte-range preview request returned HTTP 206 with
  `video/mp4`. Other player types on this site may still need separate support.

## AgasobanuyeTimes current TV page markup (2026-12-07)

- Fixed title detection for the current `.app-detail-title-row h1` layout.
- The episode and supported AbyssPlayer URL data remains read from the existing
  Next.js page payload and uses the existing extraction flow.
- Live verification of `/watch/tv/red-swan-vsn9fa` returned 10 episodes, each
  with a player URL; extraction returned 20 sources with no episode errors.
- Added a regression test using the current page markup. The parser, Worker,
  episode tests, and `git diff --check` all passed.