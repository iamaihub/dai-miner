import test from 'node:test';
import assert from 'node:assert/strict';
import { qrTextAllowed } from '../src/space/share-code.js';

const ADDR = 'dai9c6d42a6445ee775de7496c22bb591e3f7f3a46c';

test('a share code is a dai address, a cluster lease, or the public join link', () => {
  assert.equal(qrTextAllowed(ADDR), true);
  assert.equal(qrTextAllowed('dai-cluster:' + ADDR), true);
  assert.equal(qrTextAllowed('https://iamai.kg/explorer/#join/' + ADDR), true);
  assert.equal(qrTextAllowed('https://example.com/#join/' + ADDR), false);
  assert.equal(qrTextAllowed('https://iamai.kg/'), false);
});
