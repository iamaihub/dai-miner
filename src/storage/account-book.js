/**
 * Balance DHT. Each node keeps one row per address:
 *   balance, lastTxHash, txCount
 *
 * Plain transfers are not a second history. The row is the balance.
 * Blocks that carry AI jobs stay in the chain log, unchanged.
 */

import fs from 'fs';
import path from 'path';

export function emptyBook() {
  return { accounts: {} };
}

export function noteTx(meta, address, txHash) {
  if (!address) return;
  const row = meta.get(address) || { txCount: 0, lastTxHash: '' };
  row.txCount += 1;
  if (txHash) row.lastTxHash = txHash;
  meta.set(address, row);
}

export function accountsFromLedger(ledger) {
  const book = emptyBook();
  if (!ledger) return book;
  const addrs = new Set([
    ...(ledger.balances ? ledger.balances.keys() : []),
    ...(ledger.nonces ? ledger.nonces.keys() : []),
    ...(ledger.txMeta ? ledger.txMeta.keys() : []),
  ]);
  for (const address of addrs) {
    const meta = ledger.txMeta?.get(address);
    const balance = ledger.balances?.get(address) || 0;
    book.accounts[address] = {
      balance,
      lastTxHash: meta?.lastTxHash || '',
      txCount: meta?.txCount ?? (ledger.nonces?.get(address) || 0),
    };
  }
  return book;
}

export function listAccounts(book) {
  const accounts = book?.accounts || {};
  return Object.entries(accounts)
    .map(([address, row]) => ({
      address,
      balance: Number(row?.balance) || 0,
      lastTxHash: row?.lastTxHash || '',
      txCount: Number(row?.txCount) || 0,
    }))
    .sort((a, b) => b.balance - a.balance || a.address.localeCompare(b.address));
}

export class AccountBook {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'accounts.json');
    this.book = this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.file)) return emptyBook();
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!parsed || typeof parsed.accounts !== 'object' || Array.isArray(parsed.accounts)) return emptyBook();
      return parsed;
    } catch {
      return emptyBook();
    }
  }

  save(book) {
    this.book = book && book.accounts ? book : emptyBook();
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.book));
  }

  list() {
    return listAccounts(this.book);
  }
}
