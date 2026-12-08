/**
 * Chess moves for a program room. The host applies this to the current FEN
 * and ignores any board the client claims. Castling is not accepted. An
 * en-passant capture is accepted only when the FEN already names the square.
 * A move that leaves the mover in check is rejected.
 */

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

const FILES = 'abcdefgh';

function parseSq(text) {
  if (!/^[a-h][1-8]$/.test(text)) return null;
  return { f: text.charCodeAt(0) - 97, r: text.charCodeAt(1) - 49 };
}

function sqName(sq) {
  return FILES[sq.f] + String(sq.r + 1);
}

function parseFen(fen) {
  const parts = String(fen || '').trim().split(/\s+/);
  if (parts.length < 6) return null;
  const ranks = parts[0].split('/');
  if (ranks.length !== 8) return null;
  const board = Array.from({ length: 8 }, () => Array(8).fill(null));
  for (let i = 0; i < 8; i++) {
    let f = 0;
    for (const ch of ranks[i]) {
      if (f > 8) return null;
      if (/[1-8]/.test(ch)) f += Number(ch);
      else if (/[prnbqkPRNBQK]/.test(ch)) {
        if (f > 7) return null;
        board[7 - i][f] = ch;
        f += 1;
      } else return null;
    }
    if (f !== 8) return null;
  }
  if (parts[1] !== 'w' && parts[1] !== 'b') return null;
  return {
    board,
    turn: parts[1],
    castle: parts[2] || '-',
    ep: parts[3] || '-',
    half: Number(parts[4]) || 0,
    full: Number(parts[5]) || 1,
  };
}

function formatFen(pos) {
  const ranks = [];
  for (let r = 7; r >= 0; r--) {
    let row = '';
    let empty = 0;
    for (let f = 0; f < 8; f++) {
      const piece = pos.board[r][f];
      if (!piece) empty += 1;
      else {
        if (empty) { row += empty; empty = 0; }
        row += piece;
      }
    }
    if (empty) row += empty;
    ranks.push(row);
  }
  return `${ranks.join('/')} ${pos.turn} ${pos.castle} ${pos.ep} ${pos.half} ${pos.full}`;
}

function onBoard(r, f) {
  return r >= 0 && r < 8 && f >= 0 && f < 8;
}

function isWhite(piece) {
  return piece === piece.toUpperCase();
}

function findKing(board, white) {
  const want = white ? 'K' : 'k';
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      if (board[r][f] === want) return { r, f };
    }
  }
  return null;
}

function attacks(board, r, f, byWhite) {
  const pawnDir = byWhite ? 1 : -1;
  for (const df of [-1, 1]) {
    const pr = r - pawnDir;
    const pf = f + df;
    if (onBoard(pr, pf)) {
      const p = board[pr][pf];
      if (p && isWhite(p) === byWhite && p.toLowerCase() === 'p') return true;
    }
  }
  const knight = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];
  for (const [dr, df] of knight) {
    const nr = r + dr;
    const nf = f + df;
    if (!onBoard(nr, nf)) continue;
    const p = board[nr][nf];
    if (p && isWhite(p) === byWhite && p.toLowerCase() === 'n') return true;
  }
  for (let dr = -1; dr <= 1; dr++) {
    for (let df = -1; df <= 1; df++) {
      if (!dr && !df) continue;
      const nr = r + dr;
      const nf = f + df;
      if (!onBoard(nr, nf)) continue;
      const p = board[nr][nf];
      if (p && isWhite(p) === byWhite && p.toLowerCase() === 'k') return true;
    }
  }
  const rays = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  for (const [dr, df] of rays) {
    let nr = r + dr;
    let nf = f + df;
    while (onBoard(nr, nf)) {
      const p = board[nr][nf];
      if (p) {
        if (isWhite(p) === byWhite) {
          const kind = p.toLowerCase();
          const diagonal = dr !== 0 && df !== 0;
          if (kind === 'q' || (kind === 'r' && !diagonal) || (kind === 'b' && diagonal)) return true;
        }
        break;
      }
      nr += dr;
      nf += df;
    }
  }
  return false;
}

function pathClear(board, from, to) {
  const dr = Math.sign(to.r - from.r);
  const df = Math.sign(to.f - from.f);
  let r = from.r + dr;
  let f = from.f + df;
  while (r !== to.r || f !== to.f) {
    if (board[r][f]) return false;
    r += dr;
    f += df;
  }
  return true;
}

function pieceCanMove(board, piece, from, to, ep) {
  const dr = to.r - from.r;
  const df = to.f - from.f;
  if (!dr && !df) return false;
  const white = isWhite(piece);
  const dest = board[to.r][to.f];
  const kind = piece.toLowerCase();
  if (kind === 'n') {
    return (Math.abs(dr) === 2 && Math.abs(df) === 1) || (Math.abs(dr) === 1 && Math.abs(df) === 2);
  }
  if (kind === 'k') return Math.max(Math.abs(dr), Math.abs(df)) === 1;
  if (kind === 'r' || kind === 'b' || kind === 'q') {
    const diagonal = dr !== 0 && df !== 0;
    const straight = dr === 0 || df === 0;
    if (kind === 'r' && !straight) return false;
    if (kind === 'b' && (!diagonal || Math.abs(dr) !== Math.abs(df))) return false;
    if (kind === 'q' && !(straight || (diagonal && Math.abs(dr) === Math.abs(df)))) return false;
    return pathClear(board, from, to);
  }
  if (kind !== 'p') return false;
  const forward = white ? 1 : -1;
  const startRank = white ? 1 : 6;
  if (df === 0 && dr === forward) return !dest;
  if (df === 0 && dr === forward * 2 && from.r === startRank) {
    const mid = board[from.r + forward][from.f];
    return !dest && !mid;
  }
  if (Math.abs(df) === 1 && dr === forward) {
    if (dest && isWhite(dest) !== white) return true;
    return !dest && ep === sqName(to);
  }
  return false;
}

function castleAfter(castle, piece, from) {
  let rights = castle === '-' ? '' : castle;
  const name = sqName(from);
  if (piece === 'K') rights = rights.replace(/[KQ]/g, '');
  if (piece === 'k') rights = rights.replace(/[kq]/g, '');
  if (name === 'h1' || name === 'a1' || name === 'h8' || name === 'a8') {
    if (name === 'h1') rights = rights.replace('K', '');
    if (name === 'a1') rights = rights.replace('Q', '');
    if (name === 'h8') rights = rights.replace('k', '');
    if (name === 'a8') rights = rights.replace('q', '');
  }
  return rights || '-';
}

/**
 * Apply one UCI move to a FEN. Returns `{ ok, fen }` or `{ ok:false, error }`.
 * The next FEN is computed here. A client-supplied FEN is not read.
 */
export function applyChessMove(fen, uci) {
  const pos = parseFen(fen);
  if (!pos) return { ok: false, error: 'illegal move' };
  const text = String(uci || '').trim().toLowerCase();
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(text)) return { ok: false, error: 'illegal move' };
  const from = parseSq(text.slice(0, 2));
  const to = parseSq(text.slice(2, 4));
  const promo = text[4] || '';
  const piece = pos.board[from.r][from.f];
  if (!piece) return { ok: false, error: 'illegal move' };
  const white = isWhite(piece);
  if ((white && pos.turn !== 'w') || (!white && pos.turn !== 'b')) return { ok: false, error: 'illegal move' };
  const dest = pos.board[to.r][to.f];
  if (dest && isWhite(dest) === white) return { ok: false, error: 'illegal move' };
  if (!pieceCanMove(pos.board, piece, from, to, pos.ep)) return { ok: false, error: 'illegal move' };

  const lastRank = white ? 7 : 0;
  if (piece.toLowerCase() === 'p' && to.r === lastRank && !promo) return { ok: false, error: 'illegal move' };
  if (promo && (piece.toLowerCase() !== 'p' || to.r !== lastRank)) return { ok: false, error: 'illegal move' };

  const next = pos.board.map(row => row.slice());
  const epCapture = piece.toLowerCase() === 'p' && !dest && pos.ep === sqName(to);
  if (epCapture) {
    const capR = to.r + (white ? -1 : 1);
    next[capR][to.f] = null;
  }
  next[from.r][from.f] = null;
  next[to.r][to.f] = promo ? (white ? promo.toUpperCase() : promo) : piece;

  if (!findKing(next, true) || !findKing(next, false)) return { ok: false, error: 'illegal move' };
  if (attacks(next, findKing(next, white).r, findKing(next, white).f, !white)) {
    return { ok: false, error: 'illegal move' };
  }

  const double = piece.toLowerCase() === 'p' && Math.abs(to.r - from.r) === 2;
  const capture = !!dest || epCapture;
  const moved = {
    board: next,
    turn: white ? 'b' : 'w',
    castle: castleAfter(pos.castle, piece, from),
    ep: double ? sqName({ f: from.f, r: from.r + (white ? 1 : -1) }) : '-',
    half: (piece.toLowerCase() === 'p' || capture) ? 0 : pos.half + 1,
    full: white ? pos.full : pos.full + 1,
  };
  return { ok: true, fen: formatFen(moved) };
}
