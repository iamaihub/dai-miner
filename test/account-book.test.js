import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TxLedgerState } from '../src/consensus/tx-ledger.js';
import { AccountBook, accountsFromLedger, listAccounts } from '../src/storage/account-book.js';

test('a transfer keeps balance, last hash, and tx count on each address', () => {
  const ledger = new TxLedgerState();
  ledger._credit('dai' + 'a'.repeat(40), 5_000_000_000);
  ledger._applyTransactionTrusted({
    from: 'dai' + 'a'.repeat(40),
    to: 'dai' + 'b'.repeat(40),
    amount: 1_000_000_000,
    fee: 0,
    nonce: 1,
    txHash: 'ab'.repeat(32),
    timestamp: 1,
  });
  const rows = listAccounts(accountsFromLedger(ledger));
  const from = rows.find(r => r.address.endsWith('a'.repeat(40)));
  const to = rows.find(r => r.address.endsWith('b'.repeat(40)));
  assert.equal(from.balance, 4_000_000_000);
  assert.equal(from.txCount, 1);
  assert.equal(from.lastTxHash, 'ab'.repeat(32));
  assert.equal(to.balance, 1_000_000_000);
  assert.equal(to.txCount, 1);
  assert.equal(to.lastTxHash, from.lastTxHash);
});

test('the book is the file a node keeps', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-accounts-'));
  const book = new AccountBook(dir);
  book.save(accountsFromLedger(Object.assign(new TxLedgerState(), {})));
  const again = new AccountBook(dir);
  assert.deepEqual(again.list(), []);
  fs.rmSync(dir, { recursive: true, force: true });
});
