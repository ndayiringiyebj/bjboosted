import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chooseService,
  currentMonthKey,
  MONTHLY_CUTOFF_BYTES,
  orderFailoverServices,
} from './pool.js';

test('uses UTC month keys for monthly bandwidth accounting', () => {
  assert.equal(currentMonthKey(new Date('2026-12-31T23:59:59-05:00')), '2027-01');
});

test('chooses the enabled service with the most safe bandwidth remaining', () => {
  const services = [
    { id: 'one', enabled: 1, used_bytes: 2_000_000_000 },
    { id: 'two', enabled: 1, used_bytes: 1_000_000_000 },
    { id: 'disabled', enabled: 0, used_bytes: 0 },
    { id: 'over-cutoff', enabled: 1, used_bytes: MONTHLY_CUTOFF_BYTES },
  ];

  assert.equal(chooseService(services).id, 'two');
  assert.equal(chooseService(services, MONTHLY_CUTOFF_BYTES, new Set(['two'])).id, 'one');
  assert.equal(chooseService(services, MONTHLY_CUTOFF_BYTES, new Set(['two', 'one'])), null);
});

test('orders fresh services first for playback failover without changing normal selection', () => {
  const services = [
    { id: 'normal-low-use', enabled: 1, used_bytes: 100 },
    { id: 'fresh-high-use', enabled: 1, used_bytes: 1_000, failover_priority: 1 },
    { id: 'fresh-low-use', enabled: 1, used_bytes: 500, failover_priority: 1 },
    { id: 'disabled-fresh', enabled: 0, used_bytes: 0, failover_priority: 1 },
    {
      id: 'cutoff-fresh',
      enabled: 1,
      used_bytes: 4_500_000_000,
      failover_priority: 1,
      cutoff_bytes: 4_500_000_000,
    },
  ];

  assert.equal(chooseService(services).id, 'normal-low-use');
  assert.deepEqual(orderFailoverServices(services).map(service => service.id), [
    'fresh-low-use',
    'fresh-high-use',
    'normal-low-use',
  ]);
});
