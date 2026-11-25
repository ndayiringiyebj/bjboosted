import assert from 'node:assert/strict';
import test from 'node:test';
import { groupEpisodeParts } from './episode-parts.js';

test('groups split episode parts under their parent and preserves source metadata', () => {
  const partA = {
    title: 'Episode 09 A',
    playerUrl: 'https://player.example/part-a',
    sources: [{ label: '720p', url: 'https://cdn.example/a.mp4', referer: 'https://player.example/a' }],
  };
  const episode10 = { title: 'Episode 10', sources: [] };
  const partB = {
    title: 'Episode 09 Part B - QS',
    playerUrl: 'https://player.example/part-b',
    sources: [{ label: '720p', url: 'https://cdn.example/b.mp4', referer: 'https://player.example/b' }],
  };

  const result = groupEpisodeParts([partA, episode10, partB]);

  assert.equal(result.length, 2);
  assert.equal(result[0].title, 'Episode 09');
  assert.deepEqual(result[0].parts.map(part => part.title), ['Part A', 'Part B']);
  assert.equal(result[0].parts[0].sources[0].url, partA.sources[0].url);
  assert.equal(result[0].parts[1].sources[0].referer, partB.sources[0].referer);
  assert.equal(result[1], episode10);
});

test('keeps an unpaired part as a normal episode entry', () => {
  const partA = { title: 'Episode 09 A', sources: [] };
  assert.deepEqual(groupEpisodeParts([partA]), [partA]);
});

test('does not interpret server labels as episode parts', () => {
  const qs = { title: 'Episode 09 - QS', sources: [] };
  const ws = { title: 'Episode 09 - WS', sources: [] };
  assert.deepEqual(groupEpisodeParts([qs, ws]), [qs, ws]);
});
