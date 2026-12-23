import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fmtTime } from '../src/core/format.ts';

test('a time just under a whole minute carries into the minute', () => {
  assert.deepEqual([59.996, 119.999].map(fmtTime), ['1:00.00', '2:00.00']);
  assert.deepEqual([0, 2.96, 59.99, 60, 75.5].map(fmtTime), ['0:00.00', '0:02.96', '0:59.99', '1:00.00', '1:15.50']);
});
