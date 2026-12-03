import assert from 'node:assert/strict';
import test from 'node:test';
import { priceOf } from '../src/menu.js';

test('prices are in cents', () => {
  assert.equal(priceOf('brezel'), 95);
  assert.throws(() => priceOf('torte'), /unknown item/);
});
