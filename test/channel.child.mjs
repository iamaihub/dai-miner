/**
 * Session channel checks. HOME is set by the parent before this process starts.
 * Do not import miner-node. Wallet.generate does not write a file; isolating
 * HOME keeps a later save off the operator's miner directory.
 */
import os from 'os';
import crypto from 'crypto';
import path from 'path';
import { pathToFileURL } from 'url';

const home = process.env.HOME;
if (!home || os.homedir() !== home) {
  console.error('HOME is not isolated', os.homedir(), home);
  process.exit(2);
}
if (!process.env.BRAIN_DATA_DIR || !process.env.BRAIN_DATA_DIR.startsWith(home)) {
  console.error('BRAIN_DATA_DIR is not under HOME');
  process.exit(2);
}

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const href = (rel) => pathToFileURL(path.join(root, rel)).href;

function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg);
    process.exit(1);
  }
}

const { Wallet } = await import(href('src/wallet/wallet.js'));
const channel = await import(href('src/jobs/channel.js'));
const { TxLedgerState, replayChainLedger } = await import(href('src/consensus/tx-ledger.js'));
const { DAI_DECIMALS } = await import(href('src/rewards/reward.js'));

const DAI = DAI_DECIMALS;
const TICK = 100_000_000;
const FUND = 5 * DAI;
const NOW = 1_700_000_000;
const EXPIRES = NOW + 86_400;
const SUBJECT = { kind: 'mcp', id: 'unreal' };

const requester = Wallet.generate();
const provider = Wallet.generate();
const producer = Wallet.generate();
const channelId = crypto.randomBytes(32).toString('hex');

function assertSupply(ledger, label) {
  const inv = ledger.checkSupplyInvariant();
  assert(inv.ok === true, `${label} supply ${inv.delta}`);
}

function fundLedger() {
  const ledger = new TxLedgerState();
  ledger._credit(requester.address, FUND);
  ledger.totalMinted += FUND;
  return ledger;
}

function block(height, transitions) {
  return {
    height,
    minerWallet: producer.address,
    transactions: [],
    stateTransitions: transitions,
  };
}

function openBody(cap) {
  return {
    v: 1,
    channelId,
    seq: 0,
    cap,
    spent: 0,
    receiptHash: channel.EMPTY_RECEIPT_HASH,
    provider: provider.address,
    requester: requester.address,
    subject: SUBJECT,
    expires: EXPIRES,
  };
}

const allowance = {
  autoSign: true,
  revoked: false,
  subject: SUBJECT,
  limits: { maxDai: 2 },
  expires: EXPIRES,
};

try {
  assert(channel.CHANNEL_CHALLENGE_BLOCKS === 120, 'window is 120 blocks');
  assert(channel.ESCROW_ADDRESS === 'dai_p2p_escrow', 'escrow address');

  const bytes = channel.canonicalStateBytes(openBody(DAI));
  assert(bytes === JSON.stringify({
    v: 1,
    channelId,
    seq: 0,
    cap: DAI,
    spent: 0,
    receiptHash: channel.EMPTY_RECEIPT_HASH,
    provider: provider.address,
    requester: requester.address,
    subject: { kind: 'mcp', id: 'unreal' },
    expires: EXPIRES,
  }), 'canonical key order');
  assert(!bytes.includes('mldsa') && !bytes.includes(' '), 'hash preimage has no signature fields');

  const openSigned = channel.signChannelState(requester, openBody(DAI));
  const openTx = { type: 'channel-open', ...openSigned };

  let prev = openSigned;
  const states = [];
  for (const line of ['tick-1', 'tick-2', 'tick-3']) {
    const next = channel.nextTickState(prev, { tick: TICK, line });
    prev = channel.signChannelState(requester, next);
    states.push({ type: 'channel-state', ...prev });
  }
  const topped = channel.signChannelState(requester, { ...prev, cap: prev.cap + DAI / 2 });
  const topTx = { type: 'channel-topup', ...topped };
  prev = topped;
  const closeTx = channel.signClose(provider, prev);
  const during = channel.signChannelState(requester, channel.nextTickState(prev, { tick: TICK, line: 'tick-4' }));
  const st4 = { type: 'channel-state', ...during };
  const settleTx = channel.signSettle(producer, during);

  const chain = [
    { height: 0, genesisAllocations: [{ address: requester.address, balance: FUND }], transactions: [], stateTransitions: [] },
    block(1, [openTx]),
    block(2, states),
    block(3, [topTx]),
    block(10, [closeTx]),
    block(20, [st4]),
    block(129, [settleTx]),
    block(130, [settleTx]),
    block(131, [settleTx]),
  ];

  const early = replayChainLedger(chain.slice(0, 7), { applyP2P: true });
  assert(early.channels.get(channelId).status === 'closing', 'settle before 120 stays open');
  assert(early.channels.get(channelId).closeHeight === 10, 'close height stays at the first close');
  assert(early.channels.get(channelId).seq === 4, 'higher seq during the window replaces the close');
  assert(early.getBalance(provider.address) === 0, 'provider is unpaid before the window ends');
  assert(early.getBalance(channel.ESCROW_ADDRESS) === DAI + DAI / 2, 'escrow still holds the topped cap');
  assertSupply(early, 'early');

  const first = replayChainLedger(chain, { applyP2P: true });
  const second = replayChainLedger(chain, { applyP2P: true });
  const cap = DAI + DAI / 2;
  const spent = 4 * TICK;
  assert(first.getBalance(provider.address) === spent, `provider paid spent, got ${first.getBalance(provider.address)}`);
  assert(first.getBalance(requester.address) === FUND - spent, `requester keeps cap - spent, got ${first.getBalance(requester.address)}`);
  assert(first.getBalance(channel.ESCROW_ADDRESS) === 0, 'escrow cleared');
  assert(first.channels.get(channelId).status === 'settled', 'settled');
  assert(first.getBalance(requester.address) === second.getBalance(requester.address), 'replay requester');
  assert(first.getBalance(provider.address) === second.getBalance(provider.address), 'replay provider');
  assert(first.getBalance(channel.ESCROW_ADDRESS) === second.getBalance(channel.ESCROW_ADDRESS), 'replay escrow');
  assertSupply(first, 'settled');
  assertSupply(second, 'second node');

  const lower = replayChainLedger(chain.slice(0, 3), { applyP2P: true });
  assert(lower.channels.get(channelId).seq === 3, 'three states applied');
  assert(lower.applyP2PEscrowTransition(states[0], { height: 3, miner: producer.address }) === false, 'lower seq rejected');
  assert(lower.channels.get(channelId).seq === 3, 'lower seq did not replace');

  const over = fundLedger();
  assert(over.applyP2PEscrowTransition(openTx, { height: 1, miner: producer.address }) === true, 'open');
  const beforeOver = over.getBalance(requester.address);
  assert(over.applyP2PEscrowTransition({
    type: 'channel-state', ...openSigned, seq: 1, spent: DAI + 1,
  }, { height: 2 }) === false, 'spent above cap rejected');
  assert(over.getBalance(requester.address) === beforeOver, 'rejected state did not move DAI');
  assert(over.channels.get(channelId).spent === 0, 'spent unchanged');
  assert(over.applyP2PEscrowTransition(openTx, { height: 1 }) === true, 'same open is idempotent');
  assert(over.getBalance(requester.address) === FUND - DAI, 'open did not debit twice');

  const ed = fundLedger();
  assert(ed.applyP2PEscrowTransition(openTx, { height: 1 }) === true, 'pinning open');
  const edNext = channel.nextTickState(openSigned, { tick: TICK, line: 'ed-only' });
  const edOnly = {
    type: 'channel-state',
    ...edNext,
    signingPublicKey: requester.signingPublicKey,
    signature: requester.sign(channel.stateHash(edNext)),
  };
  assert(ed.applyP2PEscrowTransition(edOnly, { height: 2 }) === false, 'Ed25519-only state rejected');
  assert(ed.channels.get(channelId).seq === 0, 'pinned channel ignored the Ed25519-only state');

  const forgedLedger = fundLedger();
  assert(forgedLedger.applyP2PEscrowTransition(openTx, { height: 1 }) === true, 'open before forge');
  const forgedNext = channel.nextTickState(openSigned, { tick: TICK, line: 'forged' });
  const forged = { type: 'channel-state', ...channel.signChannelState(requester, forgedNext) };
  const rawSig = Buffer.from(forged.mldsaSignature, 'base64');
  assert(rawSig.length === 3309, `ml-dsa sig length ${rawSig.length}`);
  rawSig[0] ^= 0xff;
  forged.mldsaSignature = rawSig.toString('base64');
  assert(forgedLedger.applyP2PEscrowTransition(forged, { height: 2 }) === false, 'forged ML-DSA rejected');
  assert(forgedLedger.channels.get(channelId).seq === 0, 'forge did not advance seq');
  assert(forgedLedger.getBalance(channel.ESCROW_ADDRESS) === DAI, 'forge did not move escrow');

  const stub = fundLedger();
  const stubBefore = stub.getBalance(requester.address);
  const stubOk = stub.applyP2PEscrowTransition(openTx, {
    height: 1,
    verify: () => 'ml-dsa verify unavailable',
  });
  assert(stubOk === false, 'stub verify rejects open');
  assert(stub.getBalance(requester.address) === stubBefore, 'stub open did not debit');
  assert(stub.getBalance(channel.ESCROW_ADDRESS) === 0, 'stub open did not credit escrow');
  assert(stub.channels.size === 0, 'stub open stored nothing');

  const hashLedger = fundLedger();
  assert(hashLedger.applyP2PEscrowTransition(openTx, { height: 1 }) === true, 'open for hash note');
  const bogusHash = 'cd'.repeat(32);
  const bogus = channel.signChannelState(requester, {
    ...channel.normalizeState(openSigned),
    seq: 1,
    spent: TICK,
    receiptHash: bogusHash,
  });
  assert(hashLedger.applyP2PEscrowTransition({ type: 'channel-state', ...bogus }, { height: 2 }) === true, 'ledger accepts a new hash without the line');
  assert(hashLedger.channels.get(channelId).receiptHash === bogusHash, 'stored hash is not recomputed');
  let chainRefuse = '';
  try {
    requester.autoSignChannelState({
      prev: openSigned,
      next: { ...channel.normalizeState(openSigned), seq: 1, spent: TICK, receiptHash: bogusHash },
      quotedTick: TICK,
      allowance,
      now: NOW,
      line: 'not the preimage',
    });
  } catch (e) {
    chainRefuse = e.message;
  }
  assert(/receipt hash does not chain/.test(chainRefuse), `auto-sign chain check: ${chainRefuse}`);

  const signedTick = requester.autoSignChannelState({
    prev: openSigned,
    next: channel.nextTickState(openSigned, { tick: TICK, line: 'auto' }),
    quotedTick: TICK,
    allowance,
    now: NOW,
    line: 'auto',
  });
  assert(signedTick.seq === 1 && signedTick.mldsaSignature, 'auto-sign produced a hybrid state');

  const refusals = [
    [{ accepted: false, allowance: { ...allowance, autoSign: false } }, /auto-sign not accepted/],
    [{ accepted: true, allowance: null }, /no allowance/],
    [{ accepted: true, allowance: { ...allowance, revoked: true } }, /no allowance/],
    [{ allowance: { ...allowance, subject: { kind: 'mcp', id: 'other' } } }, /subject does not match/],
    [{ next: { ...channel.nextTickState(openSigned, { tick: TICK, line: 'auto' }), spent: TICK * 5 } }, /quoted tick/],
    [{ now: EXPIRES }, /allowance expired/],
    [{ next: { ...channel.nextTickState(openSigned, { tick: TICK, line: 'auto' }), seq: 3 } }, /seq is not the next tick/],
    [{ next: { ...channel.nextTickState(openSigned, { tick: TICK, line: 'auto' }), cap: DAI * 2 } }, /cap changed/],
  ];
  for (const [over, pattern] of refusals) {
    let message = '';
    try {
      requester.autoSignChannelState({
        prev: openSigned,
        next: channel.nextTickState(openSigned, { tick: TICK, line: 'auto' }),
        quotedTick: TICK,
        allowance,
        now: NOW,
        line: 'auto',
        ...over,
      });
    } catch (e) {
      message = e.message;
    }
    assert(pattern.test(message), `expected ${pattern}, got ${message}`);
  }

  let calls = 0;
  const refused = await channel.runSessionStep({
    channel: openSigned,
    quotedTick: TICK,
    line: 'should not run',
    allowance: null,
    accepted: false,
    now: NOW,
    sign: (input) => requester.autoSignChannelState(input),
    call: async () => { calls += 1; return 'ran'; },
    receiptLines: ['open'],
  });
  assert(refused.ok === false && calls === 0, 'refused step did not call the tool');
  assert(refused.receiptLines.length === 1 && refused.receiptLines[0] === 'open', 'receipt so far kept');

  const gossiped = [];
  const stepped = await channel.runSessionStep({
    channel: openSigned,
    quotedTick: TICK,
    line: 'did the thing',
    allowance,
    now: NOW,
    sign: (input) => requester.autoSignChannelState(input),
    gossip: async (t) => { gossiped.push(t); },
    call: async () => { calls += 1; return 'ran'; },
    receiptLines: [],
  });
  assert(stepped.ok === true && stepped.output === 'ran' && calls === 1, 'accepted step ran the call');
  assert(gossiped.length === 1 && gossiped[0].type === 'channel-state' && gossiped[0].seq === 1, 'gossiped the tick');
  assert(stepped.receiptLines[0] === 'did the thing', 'receipt line appended after the sign');

  const overCap = await channel.runSessionStep({
    channel: channel.signChannelState(requester, openBody(TICK)),
    quotedTick: TICK + 1,
    line: 'over',
    allowance,
    now: NOW,
    sign: (input) => requester.autoSignChannelState(input),
    call: async () => { calls += 1; return 'ran'; },
  });
  assert(overCap.ok === false && calls === 1, 'a tick the remainder cannot pay does not call');

  const peer = Wallet.generate();
  let sealErr = '';
  try { channel.sealReceiptForPeer(peer.encryptionPublicKey, null, 'secret'); } catch (e) { sealErr = e.message; }
  assert(/ML-KEM/.test(sealErr), `v1 seal refused: ${sealErr}`);
  const env = channel.sealReceiptForPeer(peer.encryptionPublicKey, peer.mlkemPublicKey, 'secret');
  assert(env.v === 2, 'receipt leaves as chat seal v2');

  const maker = 'dai' + 'ab'.repeat(20);
  const p2p = new TxLedgerState();
  p2p._credit(maker, 5_000_000);
  p2p.totalMinted += 5_000_000;
  assert(p2p.applyP2PEscrowTransition({
    type: 'p2p-order-created', id: 'ord-1', side: 'sell', escrowLocked: true, maker, daiAmount: 1_000_000,
  }) === true, 'p2p sell lock still applies');
  assert(p2p.getBalance(maker) === 4_000_000, 'maker debited');
  assert(p2p.getBalance(channel.ESCROW_ADDRESS) === 1_000_000, 'p2p escrow credited');
  assertSupply(p2p, 'p2p');

  console.log('channel ok');
  process.exit(0);
} catch (e) {
  console.error(e);
  process.exit(1);
}
