import assert from 'node:assert/strict';
import test from 'node:test';
import { distribution, verifyRun } from '../scripts/compare/metrics.mjs';

test('benchmark: median and nearest-rank p95 retain the range', () => {
  assert.deepEqual(distribution([9, 1, 2, 5]), { min: 1, median: 3.5, p95: 9, max: 9 });
  assert.equal(distribution(Array.from({ length: 20 }, (_, i) => i + 1)).p95, 19);
  assert.throws(() => distribution([]));
  assert.throws(() => distribution([NaN]));
});

test('benchmark: reject a run with the wrong protocol, count or controlled headers', () => {
  const counters = { h1: 1, h2: 0, wrongHeaders: 1 };
  verifyRun(counters, 'h1', 'default', 1);
  assert.throws(() => verifyRun(counters, 'h2', 'default', 1));
  assert.throws(() => verifyRun(counters, 'h1', 'default', 2));
  assert.throws(() => verifyRun(counters, 'h1', 'equal', 1));
  verifyRun({ ...counters, wrongHeaders: 0 }, 'h1', 'equal', 1);
});
