#!/usr/bin/env node
/**
 * scripts/make-card.js  (ESM)
 *
 * Creates a new card and appends it to src/data/cards.json (array format).
 * Inputs:
 *   --moves "e4 e5"   OR  --moves e4,e5
 *   --pgn   "1. e4 e5"
 *
 * Behavior:
 * - Computes depth from PGN plies:
 *     plies even → depth = plies/2 + 1  (white to move)
 *     plies odd  → depth = (plies+1)/2  (black to move)
 * - Populates fields.moveSequence with sanitized SAN tokens (space-separated).
 * - Detects duplicates by (deck, review FEN) and SKIPS engine if already present.
 * - Uses Stockfish (MultiPV = 1 + MOAC) to evaluate the review FEN.
 * - Produces: answer, answerFen, eval, exampleLine (SAN[]), otherAnswers (unique SAN within window).
 * - Deck from side-to-move: "white-other" or "black-other".
 * - NEW: Removes `last`; fills `parent` when possible; also updates the parent’s `children` list.
 *
 * NEW (packaging-safe):
 * - Export `createCard({ movesSAN, moves, pgn, fen, resolveEngine })` to call from Electron without spawning Node.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Chess } from 'chess.js';
import { resolveEnginePath } from './engine-path.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = process.cwd();

const CARDS_PATH = path.resolve(ROOT, 'src', 'data', 'cards.json');
const CONFIG_PATH = path.resolve(ROOT, 'src', 'data', 'cardgen.config.json');
const ANS_OVR_PATH = path.resolve(ROOT, 'src', 'data', 'answer-overrides.json');
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

const fenKey4 = (fen) => {
  try { return String(fen || '').split(/\s+/).slice(0, 4).join(' '); }
  catch { return String(fen || ''); }
};
const ensureFullFen = (fen) => {
  const trimmed = String(fen || '').trim();
  if (!trimmed) return START_FEN;
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length >= 6) return parts.slice(0, 6).join(' ');
  if (parts.length === 5) return [...parts.slice(0, 5), '1'].join(' ');
  const key = fenKey4(trimmed);
  return key ? `${key} 0 1` : START_FEN;
};
const normalizeCardFens = (card) => {
  if (!card || typeof card !== 'object') return card;
  const next = { ...card, fields: { ...(card.fields || {}) } };
  const setIf = (obj, key) => {
    if (obj && typeof obj[key] === 'string') obj[key] = fenKey4(obj[key]);
  };
  setIf(next.fields, 'fen');
  setIf(next.fields, 'answerFen');
  const cc = next.fields.creationCriteria;
  if (cc && typeof cc === 'object') {
    next.fields.creationCriteria = { ...cc };
    const input = next.fields.creationCriteria.input;
    if (input && typeof input === 'object') {
      next.fields.creationCriteria.input = { ...input };
      setIf(next.fields.creationCriteria.input, 'fen');
    }
  }
  return next;
};
const normalizeCardsArray = (arr) => Array.isArray(arr) ? arr.map(normalizeCardFens) : [];

// ---------- CLI ----------
function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.split('=');
      if (typeof v !== 'undefined') out[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[k] = argv[++i];
      else out[k] = true;
    }
  }
  return out;
}
const args = parseArgs(process.argv);
const MOVES_RAW = args['--moves'];
const PGN_RAW   = args['--pgn'];
const FEN_RAW   = args['--fen'];
// Per-run overrides (from Electron dev spawn)
const DEPTH_ARG   = args['--depth'];
const THREADS_ARG = args['--threads'];
const HASH_ARG    = args['--hash'];
const ACCEPT_ARG  = args['--accept'];
const MOAC_ARG    = args['--moac'];

// ---------- Config ----------
function loadConfig() {
  const def = {
    otherAnswersAcceptance: 0.20, // pawns
    maxOtherAnswerCount: 4,
    depth: 25,
    threads: 1,
    hash: 1024,
  };
  try {
    const txt = fs.readFileSync(CONFIG_PATH, 'utf-8').trim();
    if (!txt) return def;
    const cfg = JSON.parse(txt);
    return {
      otherAnswersAcceptance: Number(cfg.otherAnswersAcceptance ?? def.otherAnswersAcceptance),
      maxOtherAnswerCount: Number(cfg.maxOtherAnswerCount ?? def.maxOtherAnswerCount),
      depth: Number(cfg.depth ?? def.depth),
      // Threads/Hash are pinned to defaults
      threads: def.threads,
      hash: def.hash,
    };
  } catch {
    return def;
  }
}

// ---------- Cards I/O ----------
function loadCardsArray() {
  try {
    if (!fs.existsSync(CARDS_PATH)) return [];
    const raw = fs.readFileSync(CARDS_PATH, 'utf-8').trim();
    if (raw === '') return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return normalizeCardsArray(parsed);
    if (parsed && Array.isArray(parsed.cards)) return normalizeCardsArray(parsed.cards); // legacy
    return [];
  } catch {
    return [];
  }
}
// Custom JSON formatter for cards.json
function inlineJsonObject(obj) {
  // Inline object with spaces after ':' and ',' for readability
  const raw = JSON.stringify(obj);
  return raw.replace(/:/g, ': ').replace(/,/g, ', ');
}
function formatValue(val, indent = 0, keyCtx = '') {
  const sp = ' '.repeat(indent);
  if (val === null) return 'null';
  const t = typeof val;
  if (t === 'string' || t === 'number' || t === 'boolean') return JSON.stringify(val);
  if (Array.isArray(val)) {
    if (keyCtx === 'tags') {
      // Keep tags array on a single line
      return '[' + val.map(v => JSON.stringify(v)).join(', ') + ']';
    }
    if (keyCtx === 'exampleLine') {
      // Single-line array for exampleLine
      return '[' + val.map(v => JSON.stringify(v)).join(', ') + ']';
    }
    if (keyCtx === 'otherAnswers') {
      // One item per line, each item inline
      const items = val.map((it) => {
        const s = (it && typeof it === 'object') ? inlineJsonObject(it) : JSON.stringify(it);
        return sp + '  ' + s;
      });
      return '[\n' + items.join(',\n') + '\n' + sp + ']';
    }
    const items = val.map((it) => sp + '  ' + formatValue(it, indent + 2, ''));
    return '[\n' + items.join(',\n') + '\n' + sp + ']';
  }
  if (typeof val === 'object') {
    // Inline specific objects for compactness
    if (keyCtx === 'eval' || keyCtx === 'input' || keyCtx === 'configUsed' || keyCtx === 'engineBest' || keyCtx === 'forced') {
      return inlineJsonObject(val);
    }
    const keys = Object.keys(val).filter(key => val[key] !== undefined);
    const lines = keys.map((k) => {
      const v = val[k];
      const vStr = formatValue(v, indent + 2, k);
      return sp + '  ' + JSON.stringify(k) + ': ' + vStr;
    });
    return '{\n' + lines.join(',\n') + '\n' + sp + '}';
  }
  return JSON.stringify(val);
}
function formatCardsJson(arr) {
  return formatValue(arr, 0, '') + '\n';
}
function saveCardsArray(arr) {
  fs.mkdirSync(path.dirname(CARDS_PATH), { recursive: true });
  const normalized = normalizeCardsArray(arr);
  const out = formatCardsJson(normalized);
  fs.writeFileSync(CARDS_PATH, out, 'utf-8');
}

// ---------- Forced Answers (FEN -> SAN) ----------
function loadAnswerOverrides() {
  try {
    if (!fs.existsSync(ANS_OVR_PATH)) return {};
    const raw = fs.readFileSync(ANS_OVR_PATH, 'utf-8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch {
    return {};
  }
}

// ---------- PGN / moves ----------
function pgnToSANArray(pgn) {
  const s = String(pgn || '');
  if (!s.trim()) return [];
  try {
    const c = new Chess();
    if (c.loadPgn(s, { sloppy: true })) {
      return c.history();
    }
  } catch {}
  const stripped = s
    .replace(/^\s*\[[^\]]*]\s*$/gm, '')
    .replace(/;[^\n\r]*/g, '')
    .replace(/\{[^}]*}/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\$\d+/g, '')
    .replace(/\b(1-0|0-1|1\/2-1\/2|\*)\b/g, '')
    .replace(/\d+\.(\.\.)?/g, ' ')
    .trim();
  return stripped.split(/\s+/).filter(Boolean);
}

function movesToSANArray(moves) {
  if (!moves || !String(moves).trim()) return [];
  return String(moves).replace(/,/g, ' ').trim().split(/\s+/).filter(Boolean);
}
function computeDepthFromPlies(plies) {
  if (!Number.isFinite(plies) || plies < 0) plies = 0;
  return (plies % 2 === 0) ? (plies / 2 + 1) : ((plies + 1) / 2);
}

// ---------- Engine ----------
function startEngine(resolveOpts = {}) {
  const exe = resolveEnginePath(resolveOpts);
  if (!fs.existsSync(exe)) throw new Error(`Stockfish not found at: ${exe}`);
  // Run Stockfish fully in the background. On Windows, windowsHide prevents a new console window.
  const child = spawn(exe, [], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
    detached: false,
  });
  child.stdin.setDefaultEncoding('utf-8');
  return child;
}
function send(child, line) { child.stdin.write(line + '\n'); }
function parseInfo(line) {
  // "info depth 25 ... multipv 2 score cp 12 pv e2e4 e7e5 ..."
  const o = { multipv: 1, depth: undefined, score: null, pv: [] };
  const t = line.trim().split(/\s+/);
  for (let i = 0; i < t.length; i++) {
    const w = t[i];
    if (w === 'depth' && i + 1 < t.length) o.depth = parseInt(t[++i], 10);
    else if (w === 'multipv' && i + 1 < t.length) o.multipv = parseInt(t[++i], 10);
    else if (w === 'score' && i + 2 < t.length) {
      const kind = t[++i]; // cp|mate
      const valStr = t[++i];
      const val = parseInt(valStr, 10);
      if (!Number.isNaN(val)) o.score = { kind, value: val };
    } else if (w === 'pv') {
      o.pv = t.slice(i + 1);
      break;
    }
  }
  return o;
}
function uciToSanLine(initialFen, uciMoves) {
  const chess = new Chess(ensureFullFen(initialFen));
  const out = [];
  for (const uci of uciMoves || []) {
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/i.test(uci)) break;
    const mv = chess.move({
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      promotion: (uci.slice(4, 5) || '').toLowerCase() || undefined,
    });
    if (!mv) break;
    out.push(mv.san);
  }
  return out;
}
async function analyzeWithStockfish(fen, { depth, threads, hash, multipv, rootMove }, resolveOpts, signal, onProgress) {
  signal?.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const child = startEngine(resolveOpts);
    const output = createInterface({ input: child.stdout });
    const pvMap = new Map(); // multipv -> latest info
    const startedAt = Date.now();
    let reachedDepth = 0;
    let settled = false;
    const reportProgress = () => onProgress?.({
      depth: reachedDepth,
      targetDepth: depth,
      elapsedSeconds: Math.floor((Date.now() - startedAt) / 1000),
    });
    const progressTimer = onProgress ? setInterval(reportProgress, 5000) : undefined;

    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(progressTimer);
      signal?.removeEventListener('abort', cancel);
      output.close();
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
      if (error) reject(error);
      else resolve([...pvMap.keys()].sort((a, b) => a - b).map(k => pvMap.get(k)));
    };

    // Safety timeout to avoid hangs (per-position)
    const timer = setTimeout(() => finish(), 28800000);
    const cancel = () => { child.kill(); };
    signal?.addEventListener('abort', cancel, { once: true });

    output.on('line', line => {
      if (signal?.aborted) return;
      if (line.startsWith('info ') && line.includes(' pv ')) {
        const info = parseInfo(line);
        if (info.score && info.pv.length) {
          pvMap.set(info.multipv || 1, info);
          if (info.multipv === 1 && info.depth > reachedDepth) {
            reachedDepth = info.depth;
            reportProgress();
          }
        }
      } else if (line.startsWith('bestmove')) {
        finish();
      }
    });

    // Log engine errors without surfacing a console window
    try {
      child.stderr.on('data', (buf) => {
        const s = String(buf).trim();
        if (s) console.warn('[stockfish:stderr]', s);
      });
    } catch {}

    child.once('error', error => finish(signal?.aborted ? signal.reason : error));
    child.stdin.on('error', error => { if (!signal?.aborted) finish(error); });
    child.once('close', () => finish(signal?.aborted ? signal.reason : new Error('Stockfish exited before returning a best move.')));

    // Correct MultiPV flow: set via setoption, NOT in "go" command.
    send(child, 'uci');
    send(child, `setoption name Threads value ${threads}`);
    send(child, `setoption name Hash value ${hash}`);
    send(child, `setoption name MultiPV value ${multipv}`);
    if (threads == 1) send(child, 'setoption name Clear Hash');
    if (threads == 1) send(child, 'setoption name Ponder value false');
    send(child, 'isready');
    send(child, 'ucinewgame');
    send(child, `position fen ${fen}`);
    send(child, `go depth ${depth}${rootMove ? ` searchmoves ${rootMove}` : ''}`);
  });
}

// ---------- Review position & lineage helpers ----------
function buildReviewFromSANs(sans) {
  const chess = new Chess(); // startpos
  for (const san of sans) {
    const mv = chess.move(san);
    if (!mv) throw new Error(`Invalid move in moves/PGN: ${san}`);
  }
  const fenFull = chess.fen();
  const fen = fenKey4(fenFull);
  const stm = fenFull.split(' ')[1]; // 'w' or 'b'
  const plies = sans.length;
  const depthMove = computeDepthFromPlies(plies);
  const deckId = stm === 'w' ? 'white-other' : 'black-other';
  return { fen, fenFull, stm, sans, depthMove, deckId };
}

function buildReviewFromFEN(fenInput) {
  const fenRaw = String(fenInput || '').trim();
  if (!fenRaw) throw new Error('FEN input is empty');
  const fenFull = ensureFullFen(fenRaw);
  const parts = fenFull.split(/\s+/);
  const stm = parts[1] || 'w';
  const fullmove = parseInt(parts[5], 10);
  const depthMove = Number.isFinite(fullmove) ? fullmove : 0;
  const deckId = stm === 'w' ? 'white-other' : 'black-other';
  return { fen: fenKey4(fenFull), fenFull, stm, sans: [], depthMove, deckId };
}

/**
 * Find a parent for the given SAN path:
 * Parent must have moveSequence == childSans[0..-3] and its answer == childSans[-2].
 * (i.e., parent best move was played, then opponent replied → child position)
 */
function findParentForPath(cards, childSans) {
  if (!Array.isArray(childSans) || childSans.length < 2) return null; // depth-1 white/black => no parent
  const parentSans = childSans.slice(0, -2).join(' ');
  const parentPlayed = childSans[childSans.length - 2]; // parent's best move that child followed
  let archivedParent = null;
  for (const c of cards) {
    if ((c?.fields?.moveSequence || '') === parentSans && c?.fields?.answer === parentPlayed) {
      if (!c.tags?.includes('Archived')) return c;
      archivedParent ??= c;
    }
  }
  return archivedParent;
}

// ---------- Display helpers ----------
function formatEvalDisplay(score) {
  if (!score) return '';
  if (score.kind === 'mate') {
    const sgn = score.value >= 0 ? '+' : '-';
    return `${sgn}M${Math.abs(score.value)}`;
  }
  const pawns = score.value / 100;
  const abs = Math.abs(pawns);
  const shown = abs >= 1 ? pawns.toFixed(1) : pawns.toFixed(2);
  const sgn = pawns >= 0 ? '+' : '';
  return `${sgn}${shown}`;
}

function logAnalysisSummary(review, fields, engineMs, bestAnswerSAN) {
  const evaluation = fields.eval;
  const evalDepth = Number.isFinite(evaluation?.depth) ? ` (depth ${evaluation.depth})` : '';
  const evalDisplay = `${formatEvalDisplay(evaluation) || '(unavailable)'}${evalDepth}`;
  const exampleLine = Array.isArray(fields.exampleLine) ? fields.exampleLine : [];
  console.log(`  Deck: ${review.deckId}`);
  console.log(`  Review FEN: ${review.fen}`);
  console.log(`  Depth (move number): ${review.depthMove}`);
  console.log(`  Parent: ${fields.parent || '(none)'}`);
  console.log(`  Move Sequence: ${fields.moveSequence || '(start position)'}`);
  console.log(`  Answer: ${fields.answer}`);
  console.log(`  Eval (side to move): ${evalDisplay}`);
  console.log(`  Example line: ${exampleLine.join(' ') || '(none)'}`);
  const otherAnswers = fields.otherAnswers
    .map(option => typeof option === 'string' ? option : [option?.move, formatEvalDisplay(option?.eval)].filter(Boolean).join(' '))
    .filter(Boolean);
  console.log(`  Other answers: ${otherAnswers.join(', ') || '(none)'}`);
  console.log(`  Engine time: ${(engineMs / 1000).toFixed(engineMs >= 10000 ? 0 : 1)}s`);
  if (bestAnswerSAN) {
    console.log(`  Options: ${bestAnswerSAN} (best)`);
  }
  return { moveSequence: fields.moveSequence, answer: fields.answer, evalDisplay };
}

// ---------- Programmatic API (exported) ----------
export async function createCard({
  movesSAN = [],
  moves = '',           // NEW: string alias accepted programmatically
  pgn = '',
  fen = '',
  config = undefined,
  resolveEngine = {},
  duplicateStrategy = 'skip',
  targetDeckId = undefined,
  forcedAnswer = undefined,
  includeArchived = true,
  answerMode = 'best',
  inferredAnswer = '',
  saveCard = true,
  signal = undefined,
  onAnalysisProgress = undefined,
  tags = undefined
} = {}) {
  signal?.throwIfAborted();
  // Build SAN list
  let sans = [];
  if (typeof fen === 'string' && fen.trim()) {
    sans = []; // explicit FEN mode, ignore moves/pgn
  } else if (Array.isArray(movesSAN) && movesSAN.length) {
    sans = movesSAN.slice();
  } else if (typeof moves === 'string' && moves.trim()) {
    // NEW: accept moves as a space/comma separated string
    sans = movesToSANArray(moves);
  } else if (typeof pgn === 'string' && pgn.trim()) {
    sans = pgnToSANArray(pgn);
  } else {
    sans = []; // start position
  }

  // Review info
  const review = (typeof fen === 'string' && fen.trim())
    ? buildReviewFromFEN(fen)
    : buildReviewFromSANs(sans);
  if (targetDeckId) review.deckId = targetDeckId;
  const { fen: reviewFEN, fenFull: reviewFenFull, deckId, depthMove } = review;
  const reviewFenLoad = reviewFenFull || ensureFullFen(reviewFEN);

  let arr = saveCard ? loadCardsArray() : [];
  const pathKey = sans.join(' ');
  const canReuse = c => c?.deck === deckId && (includeArchived || !c?.tags?.includes('Archived'));
  const findDuplicate = cards => cards.find(c => canReuse(c) && c?.fields?.moveSequence === pathKey
    && (!forcedAnswer || fenKey4(c.fields.fen) === reviewFEN));

  // Stockfish config
  const baseCfg = loadConfig();
  const runCfg = {
    otherAnswersAcceptance: Number((config && config.otherAnswersAcceptance) ?? baseCfg.otherAnswersAcceptance),
    maxOtherAnswerCount:   Number((config && config.maxOtherAnswerCount)   ?? baseCfg.maxOtherAnswerCount),
    depth:                 Number((config && config.depth)                 ?? baseCfg.depth),
    threads:               Number((config && config.threads)               ?? baseCfg.threads),
    hash:                  Number((config && config.hash)                  ?? baseCfg.hash),
  };
  const multipv = 1 + Math.max(0, Number(runCfg.maxOtherAnswerCount) || 0);
  const depth = Math.max(1, Number(runCfg.depth) || 25);
  const threads = Math.max(1, Number(runCfg.threads) || 1);
  const hash = Math.max(32, Number(runCfg.hash) || 1024);

  // Duplicate handling (by exact move sequence for this deck)
  console.log(`[make-card] createCard: deck=${deckId} pathKey='${pathKey}' dupStrategy='${duplicateStrategy}'`);
  let overwriteId = null;
  const dupPath = findDuplicate(arr);
  if (dupPath) {
    const mode = String(duplicateStrategy || 'skip');
    if (mode === 'skip') {
      console.log(`[make-card] duplicate detected (card ${dupPath.id}) -> skip`);
      return { ok: true, skipped: true, deckId, existingId: dupPath.id };
    } else if (mode === 'overwrite') {
      overwriteId = dupPath.id;
      console.log(`[make-card] duplicate detected (card ${dupPath.id}) -> overwrite in-place`);
    } else if (mode === 'keep-both') {
      console.log(`[make-card] duplicate detected (card ${dupPath.id}) -> keep both (create new card)`);
    } else {
      console.log(`[make-card] duplicate detected (card ${dupPath.id}) -> unsupported mode '${mode}', default to skip`);
      return { ok: true, skipped: true, deckId, existingId: dupPath.id };
    }
  }

  // Transposition-aware; run engine only if needed or forced
  const key4 = fenKey4(reviewFEN);
  const findSameFenCards = cards => cards.filter(c => canReuse(c) && fenKey4(c?.fields?.fen) === key4);
  let sameFenCards = findSameFenCards(arr);
  let forcedMove;
  if (forcedAnswer) {
    forcedMove = new Chess(reviewFenLoad).move(forcedAnswer.trim());
  } else if (forcedAnswer === undefined) {
    const overrides = loadAnswerOverrides();
    const entry = overrides[key4] ?? overrides[reviewFenLoad];
    const move = typeof entry === 'string' ? entry : entry?.move;
    if (move) {
      try { forcedMove = new Chess(reviewFenLoad).move(move.trim()); } catch {}
    }
  }
  const forcedSAN = forcedMove?.san;
  const chooseFromAlternatives = !forcedSAN && (answerMode === 'inferred' || answerMode === 'manual');
  if (chooseFromAlternatives && sameFenCards.length) {
    return { ok: true, skipped: true, deckId, existingId: sameFenCards[0].id };
  }
  let infos = [];
  let forcedLine;
  let engineMs = 0;
  const shouldRunEngine = !!overwriteId || !sameFenCards.length || !!forcedSAN;
  if (shouldRunEngine) {
    const t0 = Date.now();
    infos = await analyzeWithStockfish(reviewFenLoad, { depth, threads, hash, multipv }, resolveEngine, signal, onAnalysisProgress);
    signal?.throwIfAborted();
    if (forcedMove) {
      const rootMove = forcedMove.lan;
      let forcedInfo = infos.find(info => info.pv[0] === rootMove);
      // MultiPV can report a move and score without a continuation.
      if (!forcedInfo || (forcedInfo.pv.length === 1 && depth > 1 && !new Chess(forcedMove.after).isGameOver())) {
        [forcedInfo] = await analyzeWithStockfish(reviewFenLoad, { depth, threads, hash, multipv: 1, rootMove }, resolveEngine, signal, onAnalysisProgress);
        signal?.throwIfAborted();
      }
      if (forcedInfo?.pv[0] !== rootMove) {
        throw new Error(`Stockfish returned no example line for ${forcedSAN}.`);
      }
      forcedLine = uciToSanLine(reviewFenLoad, forcedInfo.pv);
    }
    engineMs = Date.now() - t0;
    if (saveCard) {
      // The deck may have changed in Collection or another workflow while the engine was running.
      arr = loadCardsArray();
      sameFenCards = findSameFenCards(arr);
      const duplicate = findDuplicate(arr) ?? (chooseFromAlternatives ? sameFenCards[0] : undefined);
      if (duplicate && duplicateStrategy !== 'overwrite' && duplicateStrategy !== 'keep-both') {
        return { ok: true, skipped: true, deckId, existingId: duplicate.id };
      }
    }
    if (!infos.length && !sameFenCards.length && !forcedSAN && !overwriteId) {
      // If this is not an overwrite and we have no anchor and no forced answer, treat as failure
      throw new Error('Engine returned no PVs.');
    }
  }

  // Best line
  let bestInfo, bestSanLine, bestAnswerSAN, bestEval;
  if (infos.length) {
    bestInfo = infos.find(o => (o?.multipv || 1) === 1) || infos[0];
    bestSanLine = uciToSanLine(reviewFenLoad, bestInfo.pv);
    bestAnswerSAN = bestSanLine[0] || '';
    bestEval = bestInfo.score
      ? { kind: bestInfo.score.kind, value: bestInfo.score.value, depth: bestInfo.depth }
      : undefined;
  } else if (sameFenCards.length) {
    bestSanLine = sameFenCards[0]?.fields?.exampleLine || [];
    bestAnswerSAN = sameFenCards[0]?.fields?.answer || '';
    bestEval = sameFenCards[0]?.fields?.eval;
  }

  // Other answers (unique SAN, within acceptance window)
  const cpWindow = Math.round(100 * (Number(runCfg.otherAnswersAcceptance) || 0.2)); // in centipawns
  const others = [];
  const seen = new Set([bestAnswerSAN]);

  for (const it of infos) {
    const idx = it?.multipv || 1;
    if (idx === 1) continue;
    if (!it.score || !it.pv?.length) continue;

    const sanLine = uciToSanLine(reviewFenLoad, it.pv);
    const ans = sanLine[0];
    if (!ans || seen.has(ans)) continue;

    let keep = false;
    if (bestInfo?.score?.kind === 'cp' && it.score.kind === 'cp') {
      const delta = bestInfo.score.value - it.score.value; // ≥ 0 for worse or equal
      if (delta <= cpWindow) keep = true;
    } else if (bestInfo?.score?.kind === 'mate' && it.score.kind === 'mate') {
      const sameSign =
        (bestInfo.score.value >= 0 && it.score.value >= 0) ||
        (bestInfo.score.value < 0 && it.score.value < 0);
      if (sameSign && Math.abs(it.score.value) >= Math.abs(bestInfo.score.value)) keep = true;
    }

    if (keep) {
      seen.add(ans);
      others.push(ans);
      if (others.length >= runCfg.maxOtherAnswerCount) break;
    }
  }

  // If we didn't run engine (reused transposition anchor), reuse otherAnswers too
  if ((!infos || infos.length === 0) && sameFenCards.length) {
    const anchor = sameFenCards[0];
    if (Array.isArray(anchor?.fields?.otherAnswers)) {
      for (const x of anchor.fields.otherAnswers) {
        if (!seen.has(x)) others.push(x);
        if (others.length >= runCfg.maxOtherAnswerCount) break;
      }
    }
  }

  // Normalize otherAnswers to objects with evals and ensure at least one option
  try {
    // Build a SAN -> eval map from engine infos for alternatives
    const altEvalMap = new Map();
    for (const it of infos || []) {
      const idx = it?.multipv || 1;
      if (idx === 1 || !it.pv || !it.pv.length) continue;
      const sanLine = uciToSanLine(reviewFenLoad, it.pv);
      const ans = sanLine[0];
      if (!ans) continue;
      altEvalMap.set(ans, it.score ? { kind: it.score.kind, value: it.score.value, depth: it.depth } : undefined);
    }

    // Convert legacy string list into [{move, eval}] form
    let othersObjs = [];
    for (const item of others) {
      if (typeof item === 'string') {
        const ev = altEvalMap.get(item);
        othersObjs.push({ move: item, eval: ev });
      } else if (item && typeof item === 'object' && item.move) {
        othersObjs.push(item);
      }
    }

    // Ensure at least one other answer exists (only when MultiPV > 1)
    if (othersObjs.length === 0 && multipv > 1 && infos && infos.length) {
      const alt = infos.find(o => (o?.multipv || 1) > 1);
      if (alt && alt.pv && alt.pv.length) {
        const sanLine = uciToSanLine(reviewFenLoad, alt.pv);
        const ans = sanLine[0];
        if (ans) othersObjs.push({ move: ans, eval: alt.score ? { kind: alt.score.kind, value: alt.score.value, depth: alt.depth } : undefined });
      }
    }

    // Replace others with normalized
    others.length = 0;
    for (const o of othersObjs) others.push(o);
  } catch {}

  const exampleLine = forcedLine ?? bestSanLine ?? [];

  if (!saveCard) {
    console.log('[make-card] Analysis complete.');
    const summary = logAnalysisSummary(review, { moveSequence: pathKey, answer: forcedSAN || bestAnswerSAN, eval: bestEval, exampleLine, otherAnswers: others }, engineMs, bestAnswerSAN);
    return { ok: true, deckId, summary, message: 'Analysis complete. Results are in the terminal.' };
  }

  // Answer FEN (apply best move)
  let answerFen;
  if (bestAnswerSAN) {
    const chess = new Chess(reviewFenLoad);
    const mv = chess.move(bestAnswerSAN);
    if (mv) answerFen = chess.fen();
  }

  // Determine parent
  let parentId;
  if (sans.length >= 2) {
    const parent = findParentForPath(arr, sans);
    if (parent) parentId = parent.id;
  }

  // Capture creation criteria for reproducibility
  const creationCriteria = (() => {
    const criteria = {
      createdAt: new Date().toISOString(),
      input: {
        movesSAN: Array.isArray(sans) ? sans.slice() : [],
        pgn: (typeof pgn === 'string' ? pgn : ''),
        fen: reviewFEN,
      },
      configUsed: {
        otherAnswersAcceptance: runCfg.otherAnswersAcceptance,
        maxOtherAnswerCount: runCfg.maxOtherAnswerCount,
        depth,
        threads,
        hash,
        multipv,
        acceptanceCpWindow: cpWindow,
      },
      engineTimeMs: engineMs,
      engineBest: bestAnswerSAN ? { move: bestAnswerSAN, eval: bestEval } : undefined,
      forced: forcedSAN ? { move: forcedSAN } : null,
    };
    try {
      criteria.enginePath = resolveEnginePath(resolveEngine);
    } catch {}
    return criteria;
  })();

  // Build fields
  const fields = {
    moveSequence: sans.join(' '),
    fen: reviewFEN,
    answer: bestAnswerSAN,
    answerFen,
    eval: bestEval,
    exampleLine,
    otherAnswers: others,
    depth: depthMove,
    creationCriteria,
    ...(parentId ? { parent: parentId } : {}),
  };

  const cleanTags = Array.isArray(tags)
    ? Array.from(new Set(tags.map(t => (typeof t === 'string' ? t.trim() : '')).filter(Boolean)))
    : [];

  // New card (or overwrite existing)
  let id = overwriteId || `c_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const card = { id, deck: deckId, tags: cleanTags, fields, due: 'new' };

  // Apply forced/anchor answer selection and transposition rules
  try {
    const chosen = (forcedSAN || sameFenCards[0]?.fields?.answer || bestAnswerSAN || '').trim();
    if (chosen && card.fields.answer !== chosen) {
      card.fields.answer = chosen;
      try {
        const chessX = new Chess(reviewFenLoad);
        const mvX = chessX.move(chosen, { sloppy: true });
        if (mvX) card.fields.answerFen = chessX.fen();
      } catch {}
    }
    if ((!infos || !infos.length) && sameFenCards.length) {
      const anchor = sameFenCards[0];
      if (Array.isArray(anchor?.fields?.otherAnswers)) {
        card.fields.otherAnswers = anchor.fields.otherAnswers.map(x => (typeof x === 'string') ? { move: x, eval: undefined } : x);
      }
      if (!card.fields.eval && anchor?.fields?.eval) card.fields.eval = anchor.fields.eval;
      if ((!card.fields.exampleLine || !card.fields.exampleLine.length) && Array.isArray(anchor?.fields?.exampleLine)) {
        card.fields.exampleLine = [...anchor.fields.exampleLine];
      }
    }
    if (forcedSAN) {
      const alternatives = card.fields.otherAnswers.filter(option => option?.move !== forcedSAN);
      if (bestAnswerSAN && bestAnswerSAN !== forcedSAN && !alternatives.some(option => option?.move === bestAnswerSAN)) {
        alternatives.unshift({ move: bestAnswerSAN, eval: bestEval });
      }
      card.fields.otherAnswers = alternatives;
    }
    if (sameFenCards.length) {
      let mutated = false;
      for (const c of sameFenCards) {
        if (c?.fields?.answer !== card.fields.answer) {
          c.fields.answer = card.fields.answer;
          if (forcedLine && c.fields.exampleLine?.[0] !== forcedSAN) {
            c.fields.exampleLine = [...forcedLine];
          }
          try {
            const chessY = new Chess(ensureFullFen(c.fields.fen || reviewFenLoad));
            const mvY = chessY.move(card.fields.answer, { sloppy: true });
            if (mvY) c.fields.answerFen = chessY.fen();
          } catch {}
          mutated = true;
        }
      }
      if (mutated) saveCardsArray(arr);
    }
  } catch {}

  if (chooseFromAlternatives) {
    const selected = answerMode === 'inferred' ? fields.otherAnswers.find(option => option.move === inferredAnswer) : undefined;
    fields.answer = selected?.move || '';
    fields.otherAnswers = fields.otherAnswers.filter(option => option !== selected);
    if (bestAnswerSAN) fields.otherAnswers.unshift({ move: bestAnswerSAN, eval: bestEval });
    fields.answerFen = selected ? new Chess(reviewFenLoad).move(selected.move).after : undefined;
    fields.eval = selected?.eval;
  }

  // If we found a parent, add this card id to its children (dedup)
  if (parentId) {
    const p = arr.find(c => c.id === parentId);
    if (p) {
      const next = new Set([...(p.fields.children || []), id]);
      p.fields.children = [...next];
    }
  }

  // Append or overwrite in cards.json
  if (overwriteId) {
    const idx = arr.findIndex(c => c.id === overwriteId);
    console.log(`[make-card] overwrite path: overwriteId=${overwriteId} idx=${idx}`);
    if (idx >= 0) {
      // Overwrite entirely (do not preserve tags or due)
      const prev = arr[idx];
      const next = { id: prev.id, deck: deckId, tags: [], fields: card.fields, due: 'new' };
      arr[idx] = next;
      console.log(`[make-card] overwrote existing card id=${prev.id}`);
    } else {
      console.log(`[make-card] overwriteId not found; pushing as new card id=${id}`);
      arr.push(card);
    }
  } else {
    arr.push(card);
    console.log(`[make-card] appended new card id=${id}`);
  }
  saveCardsArray(arr);

  // Console output summary
  console.log(`${overwriteId ? '[make-card] Overwrote card' : '[make-card] Added card'} ${id} to ${path.relative(ROOT, CARDS_PATH)}`);
  const summary = logAnalysisSummary(review, card.fields, engineMs, bestAnswerSAN);

  return { ok: true, id, deckId, summary };
}

// ---------- CLI runner ----------
async function main() {
  const movesSAN = typeof MOVES_RAW !== 'undefined' ? movesToSANArray(MOVES_RAW) : [];
  const pgn = (movesSAN.length ? '' : (PGN_RAW || ''));
  const fen = (typeof FEN_RAW === 'string' ? FEN_RAW : '');
  // Build per-run config overrides (if provided via CLI)
  const cfgOverride = {};
  if (typeof ACCEPT_ARG  !== 'undefined') cfgOverride.otherAnswersAcceptance = Number(ACCEPT_ARG);
  if (typeof MOAC_ARG    !== 'undefined') cfgOverride.maxOtherAnswerCount   = Number(MOAC_ARG);
  if (typeof DEPTH_ARG   !== 'undefined') cfgOverride.depth                 = Number(DEPTH_ARG);
  if (typeof THREADS_ARG !== 'undefined') cfgOverride.threads               = Number(THREADS_ARG);
  if (typeof HASH_ARG    !== 'undefined') cfgOverride.hash                  = Number(HASH_ARG);
  // CLI path is for development only; duplicates are always skipped.
  await createCard({ movesSAN, pgn, fen, config: cfgOverride, duplicateStrategy: 'skip' });
}

const isCli = (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url);
if (isCli) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
