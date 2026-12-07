import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractAgasobanuyeEpisodes,
  isAgasobanuyeWatchTvPage,
} from './agasobanuye.js';

test('recognizes HTTPS AgasobanuyeTimes TV watch pages only', () => {
  assert.equal(
    isAgasobanuyeWatchTvPage('https://www.agasobanuyetimes.com/watch/tv/side-story-123'),
    true,
  );
  assert.equal(isAgasobanuyeWatchTvPage('http://www.agasobanuyetimes.com/watch/tv/series'), false);
  assert.equal(isAgasobanuyeWatchTvPage('https://agasobanuyetimes.com/tv/series'), false);
  assert.equal(isAgasobanuyeWatchTvPage('https://evil.example/watch/tv/series'), false);
});

test('extracts season episodes and supported player URLs from the page data', () => {
  const flightData = {
    seasons: [
      {
        name: 'Season 1',
        episodes: [
          {
            name: 'Pilot',
            episode_number: 1,
            published: true,
            part1Url: 'https://abyssplayer.com/player-part',
            server1Url: 'https://player.abyssplayer.com/player-one',
            server2Url: 'https://player.abyssplayer.com/player-two',
            downloadLinks: [{ url: 'https://downloads.example/episode.mp4' }],
          },
          {
            name: 'Unavailable',
            episode_number: 2,
            published: false,
            server1Url: 'https://player.abyssplayer.com/unpublished',
          },
        ],
      },
    ],
  };
  const flightChunk = `0:${JSON.stringify(flightData)}`;
  const html = `
    <div class="cinema-watch-title"><h1>Sample Series</h1></div>
    <script>self.__next_f.push([1,${JSON.stringify(flightChunk)}])</script>
  `;

  assert.deepEqual(extractAgasobanuyeEpisodes(html), {
    pageTitle: 'Sample Series',
    episodes: [
      {
        name: 'Season 1 - Episode 1: Pilot',
        title: 'Season 1 - Episode 1: Pilot',
        season: 'Season 1',
        episodeNumber: 1,
        playerUrls: [
          'https://abyssplayer.com/player-part',
          'https://player.abyssplayer.com/player-one',
          'https://player.abyssplayer.com/player-two',
        ],
      },
    ],
  });
});

test('extracts episodes from current AgasobanuyeTimes TV page markup', () => {
  const flightChunk = `0:${JSON.stringify({
    seasons: [{
      name: 'Season 1',
      episodes: [{
        name: 'Episode 1',
        episode_number: 1,
        published: true,
        part1Url: 'https://abyssplayer.com/sample-episode',
      }],
    }],
  })}`;
  const html = `
    <main>
      <div class="app-detail-title-row"><h1>Sample Series</h1></div>
    </main>
    <script>self.__next_f.push([1,${JSON.stringify(flightChunk)}])</script>
  `;

  assert.deepEqual(extractAgasobanuyeEpisodes(html), {
    pageTitle: 'Sample Series',
    episodes: [{
      name: 'Season 1 - Episode 1: Episode 1',
      title: 'Season 1 - Episode 1: Episode 1',
      season: 'Season 1',
      episodeNumber: 1,
      playerUrls: ['https://abyssplayer.com/sample-episode'],
    }],
  });
});

test('returns no catalog when the expected episode section is absent', () => {
  assert.equal(extractAgasobanuyeEpisodes('<h1>Not a watch page</h1>'), null);
});
