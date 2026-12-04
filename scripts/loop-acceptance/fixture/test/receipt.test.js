import assert from 'node:assert/strict';
import test from 'node:test';
import { formatReceipt } from '../src/receipt.js';

test('a receipt lists lines and the total', () => {
  const text = formatReceipt([{ id: 'brezel', qty: 2 }]);
  assert.match(text, /2 × Brezel {2}1,90 €/);
  assert.match(text, /Summe {2}1,90 €/);
});
