// electron/main.js  (ESM)
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { Chess } from 'chess.js';
import { fetchArchiveJson } from './gameArchives.js';
import { getAutoAddDeckScope, getOtherDeck, routeAutoAddMoves } from './autoAddDecks.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

const ROOT = process.cwd();
const DEV_SERVER_URL = process.env.ELECTRON_START_URL && String(process.env.ELECTRON_START_URL).trim();
const DIST_INDEX_PATH = path.resolve(ROOT, 'dist', 'index.html');

// Prefer preload.cjs; fall back to .mjs/.js if needed (for debugging)
const PRELOAD_CJS = path.resolve(__dirname, 'preload.cjs');
const PRELOAD_MJS = path.resolve(__dirname, 'preload.mjs');
const PRELOAD_JS  = path.resolve(__dirname, 'preload.js');
const PRELOAD = [PRELOAD_CJS, PRELOAD_MJS, PRELOAD_JS].find(p => fs.existsSync(p)) || PRELOAD_CJS;

const CARDS_PATH   = path.resolve(ROOT, 'src', 'data', 'cards.json');
const CONFIG_PATH  = path.resolve(ROOT, 'src', 'data', 'cardgen.config.json');
const SCANNED_PATH = path.resolve(ROOT, 'src', 'data', 'chesscom-scanned.json');
const ANS_OVR_PATH = path.resolve(ROOT, 'src', 'data', 'answer-overrides.json');
const DECK_LIMITS_PATH = path.resolve(ROOT, 'src', 'data', 'deckSettings.json');

const fenKey4 = (fen) => {
  try { return String(fen || '').split(/\s+/).slice(0, 4).join(' '); }
  catch { return String(fen || ''); }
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

// -------------------- Answer overrides helpers (moved up: used by IPC) --------------------
function loadAnswerOverrides() {
  try {
    if (!fs.existsSync(ANS_OVR_PATH)) return {};
    const raw = fs.readFileSync(ANS_OVR_PATH, 'utf-8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (e) {
    console.warn('[answers] failed to read answer-overrides; using empty.', e);
    return {};
  }
}
function saveAnswerOverrides(obj) {
  try {
    fs.mkdirSync(path.dirname(ANS_OVR_PATH), { recursive: true });
    fs.writeFileSync(ANS_OVR_PATH, JSON.stringify(obj || {}, null, 2) + '\n', 'utf-8');
    return true;
  } catch (e) {
    console.error('[answers] failed to write answer-overrides:', e);
    return false;
  }
}

function answerOverridesKey(overrides) {
  const entries = Object.keys(overrides).sort().flatMap(fen => {
    const entry = overrides[fen];
    const move = typeof entry === 'string' ? entry : entry?.move;
    return typeof move === 'string' && move.trim() ? [[fen, move.trim()]] : [];
  });
  return entries.length ? createHash('sha256').update(JSON.stringify(entries)).digest('hex') : undefined;
}

function countPlayedMoves(counts, replay) {
  for (const { before, color, san } of replay.moves) {
    if (color !== replay.userColor) continue;
    const fen = fenKey4(before);
    if (!counts.has(fen)) counts.set(fen, new Map());
    const moves = counts.get(fen);
    moves.set(san, (moves.get(san) ?? 0) + 1);
  }
}

function mostPlayedMove(counts, minimumPlays) {
  if (!counts) return '';
  let best = '';
  let highestCount = minimumPlays - 1;
  for (const [move, count] of counts) {
    if (count > highestCount) {
      highestCount = count;
      best = move;
    } else if (count === highestCount) {
      best = '';
    }
  }
  return best;
}

async function isUrlReachable(url, { timeoutMs = 2000 } = {}) {
  if (!url) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', cache: 'no-store', signal: ctrl.signal });
    return !!res?.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function createWindow() {
  console.log('[main] preload path:', PRELOAD, 'exists=', fs.existsSync(PRELOAD));

  // Resolve a platform-appropriate icon for the app window (title bar)
  const getIconPath = () => {
    const rootAssets = path.resolve(ROOT, 'assets');
    const dirAssets  = path.resolve(__dirname, '..', 'assets');

    /** Build candidate paths in priority order and return the first that exists */
    const pick = (candidates) => candidates.find(p => fs.existsSync(p));

    if (process.platform === 'win32') {
      return pick([
        path.join(rootAssets, 'logo.ico'),
        path.join(dirAssets,  'logo.ico'),
      ]);
    }
    if (process.platform === 'linux') {
      return pick([
        path.join(rootAssets, 'icons', 'png', 'logo-512x512.png'),
        path.join(rootAssets, 'icons', 'png', 'logo-256x256.png'),
        path.join(dirAssets,  'icons', 'png', 'logo-512x512.png'),
        path.join(dirAssets,  'icons', 'png', 'logo-256x256.png'),
        path.join(rootAssets, 'logo.png'),
        path.join(dirAssets,  'logo.png'),
      ]);
    }
    // On macOS the BrowserWindow icon is generally ignored, but set anyway
    return pick([
      path.join(rootAssets, 'logo.png'),
      path.join(dirAssets,  'logo.png'),
    ]);
  };

  const ICON = getIconPath();
  if (ICON) console.log('[main] using window icon:', ICON);
  else console.warn('[main] no window icon found in assets');

  const win = new BrowserWindow({
    width: 1100,
    height: 800,
    webPreferences: {
      preload: PRELOAD,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
    },
    show: true,
    icon: ICON,
  });

  const loadDist = async () => {
    if (fs.existsSync(DIST_INDEX_PATH)) {
      await win.loadFile(DIST_INDEX_PATH);
    } else {
      const msg = `[main] dist build not found at ${DIST_INDEX_PATH}. Run "npm run build:renderer" first.`;
      console.error(msg);
      win.loadURL(`data:text/plain,${encodeURIComponent(msg)}`);
    }
  };

  // Prefer dev server only when explicitly provided; otherwise load the built assets.
  if (DEV_SERVER_URL) {
    const reachable = await isUrlReachable(DEV_SERVER_URL);
    if (reachable) {
      await win.loadURL(DEV_SERVER_URL);
      return;
    }
    console.warn(`[main] dev server unreachable at ${DEV_SERVER_URL}; falling back to dist.`);
  }

  await loadDist();
}

function loadCardsArray() {
  try {
    const raw = fs.readFileSync(CARDS_PATH, 'utf-8').trim();
    if (raw === '') return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return normalizeCardsArray(parsed);
    if (parsed && Array.isArray(parsed.cards)) return normalizeCardsArray(parsed.cards); // legacy
    return [];
  } catch (e) {
    console.error('[cards] load failed:', e);
    return [];
  }
}

function parseCardsJsonText(raw, label = 'cards.json') {
  const text = String(raw || '').trim();
  if (!text) return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    throw new Error(`Failed to parse ${label}: ${msg}`);
  }
  if (Array.isArray(parsed)) return normalizeCardsArray(parsed);
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.cards)) return normalizeCardsArray(parsed.cards);
  throw new Error('cards.json must be a JSON array or an object with a "cards" array.');
}

// Custom JSON formatter for cards.json
function inlineJsonObject(obj) {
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
      return '[' + val.map(v => JSON.stringify(v)).join(', ') + ']';
    }
    if (keyCtx === 'otherAnswers') {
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
  return normalized;
}

function registerIpc() {
  // -------------------- Helpers (shared) --------------------
  const loadScannedLedger = () => {
    try {
      if (!fs.existsSync(SCANNED_PATH)) return {};
      const raw = fs.readFileSync(SCANNED_PATH, 'utf-8').trim();
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
      console.warn('[scan] failed to read scanned ledger; starting new.', e);
      return {};
    }
  };
  const saveScannedLedger = (obj) => {
    try {
      fs.mkdirSync(path.dirname(SCANNED_PATH), { recursive: true });
      fs.writeFileSync(SCANNED_PATH, JSON.stringify(obj, null, 2) + '\n', 'utf-8');
      return true;
    } catch (e) {
      console.error('[scan] failed to write scanned ledger:', e);
      return false;
    }
  };

  const sleep = (ms) => new Promise(res => setTimeout(res, ms));

  const findCardByFenDeck = (arr, fen, deckId, includeArchived = true) => {
    const key = fenKey4(fen);
    return arr.find(c => c?.deck === deckId && fenKey4(c.fields?.fen) === key
      && (includeArchived || !c.tags?.includes('Archived')));
  };

  async function runCardgen(args) {
    const script = path.resolve(ROOT, 'scripts', 'make-card.js');
    const { createCard } = await import(pathToFileURL(script).href);
    return createCard({
      ...args,
      resolveEngine: {
        baseDir: app.isPackaged ? process.resourcesPath : path.join(__dirname, '..'),
        packaged: app.isPackaged,
      },
    });
  }

  async function runMakeCardWithMoves({ signal, ...args }) {
    try {
      return await runCardgen({ ...args, signal, includeArchived: !args.forcedAnswer });
    } catch (error) {
      if (signal.aborted) return { ok: false, cancelled: true };
      console.warn('[scan] make-card failed:', error?.message || error);
      return { ok: false, message: error?.message || 'Stockfish analysis failed.' };
    }
  }

  const forcedSanForPosition = (fen, forcedMap = {}) => {
    try {
      const entry = forcedMap[fenKey4(fen)] ?? forcedMap[fen];
      const raw = typeof entry === 'string' ? entry : entry?.move;
      return raw ? new Chess(fen).move(raw.trim()).san : '';
    } catch {
      return '';
    }
  };

  function readGameForUser(game, usernameLC, gameKey) {
    const pgn = String(game?.pgn || '').trim();
    if (!pgn || (game.rules && game.rules !== 'chess')) return null;
    const whiteUser = String(game?.white?.username || '').toLowerCase();
    const blackUser = String(game?.black?.username || '').toLowerCase();
    const userColor = usernameLC === whiteUser ? 'w' : (usernameLC === blackUser ? 'b' : null);
    if (!userColor) return null;

    const chess = new Chess();
    const initialPosition = fenKey4(chess.fen());
    let moves;
    try {
      chess.loadPgn(pgn);
      moves = chess.history({ verbose: true });
    } catch (error) {
      console.warn(`[scanGame] unreadable PGN for ${gameKey}:`, error.message);
      return null;
    }
    // Card move sequences are replayed from the standard starting position.
    if (moves.length && fenKey4(moves[0].before) !== initialPosition) return null;
    return { moves: routeAutoAddMoves(moves, userColor), userColor };
  }

  async function scanOneGameForUser(gameKey, replay, onPosProgress, { forcedMap, config, signal, answerMode, moveCounts, minimumPlays, deckScope }) {
    if (!replay) return { skipped: true };
    const { moves, userColor } = replay;

    const sans = moves.map(move => move.san);
    const posTotal = moves.filter(move => move.color === userColor).length;
    const otherDeckId = getOtherDeck(userColor);
    let created = 0;
    let posIdx = 0;
    let cardsCache = loadCardsArray();

    console.log(`[scanGame] start url=${gameKey} color=${userColor} plies=${moves.length} positions=${posTotal}`);

    for (let i = 0; i < moves.length; i++) {
      if (signal.aborted) return { created, cancelled: true };
      const { before: fen, color, san: nextSan, deckId } = moves[i];
      if (color !== userColor) continue;

      posIdx += 1;
      const historySans = sans.slice(0, i);
      const pathKey = historySans.join(' ');
      try { onPosProgress?.({ posIdx, posTotal, fen, pathKey }); } catch {}

      // Check forced answers and existing cards before creating anything
      const forced = forcedSanForPosition(fen, forcedMap);
      const findCardInDeck = (id) => {
        if (forced) return findCardByFenDeck(cardsCache, fen, id, false);
        const byPath = cardsCache.find(c => c?.deck === id && (c?.fields?.moveSequence || '') === pathKey);
        return byPath ?? findCardByFenDeck(cardsCache, fen, id);
      };
      let card = findCardInDeck(deckId);
      // Earlier Auto Add versions filed every opening under Other.
      if (!card && deckId !== otherDeckId) card = findCardInDeck(otherDeckId);
      const canCreate = !deckScope || deckScope.has(deckId);
      if (!canCreate && !card && !forced) continue;

      if (canCreate && !card) {
        console.log('[scanGame] creating card for pathKey:', pathKey);
        try { onPosProgress?.({ posIdx, posTotal, fen, pathKey, creating: true }); } catch {}
        const res = await runMakeCardWithMoves({
          movesSAN: historySans,
          config,
          signal,
          targetDeckId: deckId,
          forcedAnswer: forced,
          answerMode,
          inferredAnswer: mostPlayedMove(moveCounts?.get(fenKey4(fen)), minimumPlays),
          onAnalysisProgress: analysis => onPosProgress?.({ posIdx, posTotal, fen, pathKey, creating: true, analysis }),
        });
        if (!res.ok) {
          if (res.cancelled) return { created, cancelled: true };
          const reason = res.message || 'Stockfish analysis failed.';
          return { created, error: `Could not create a card for ${pathKey || 'the starting position'}. ${reason}` };
        }
        if (!res.skipped) created += 1;
        // Reload and find new card
        cardsCache = loadCardsArray();
        card = findCardInDeck(deckId);
        if (!card) {
          return { created, error: 'The generated card could not be read back from the library.' };
        }
      }

      const cardAnswer = typeof card?.fields?.answer === 'string' ? card.fields.answer.trim() : '';
      const expected = forced || cardAnswer;
      if (!expected) return { created, unanswered: true, got: nextSan };
      if (nextSan !== expected) {
        console.log('[scanGame] deviation: expected', expected, 'got', nextSan, forced ? '(forced answer)' : '');
        return { created, deviated: true, expected, got: nextSan, forced: !!forced };
      }
    }

    console.log('[scanGame] finished game created=', created);
    return { created };
  }

  // Save Stockfish cardgen defaults from Settings
  ipcMain.handle('cardgen:save-config', async (_evt, cfg) => {
    try {
      fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf-8');
      return true;
    } catch (e) {
      console.error('[cardgen:save-config] failed:', e);
      return false;
    }
  });

  // Run scripts/make-card.js in-process for the renderer.
  let activeCardgenRun = null;
  let activeAutoScan = null;
  const waitForAutoAdd = 'Auto Add is running. Wait for it to finish or cancel it from Auto Add.';
  const waitForManualAdd = 'Manual Add is running. Wait for it to finish or cancel it from Manual Add.';
  ipcMain.handle('cardgen:make-card', async (_evt, payload) => {
    if (activeAutoScan) return { ok: false, message: waitForAutoAdd };
    if (activeCardgenRun) return { ok: false, message: 'A Stockfish job is already running.' };
    const run = new AbortController();
    activeCardgenRun = run;
    try {
      const { movesSAN, moves, pgn, fen, config, saveCard, duplicateStrategy, tags } = payload || {};
      // Be tolerant of callers: accept either duplicateStrategy or legacy dup
      const dupFromPayload = (typeof duplicateStrategy === 'string' && duplicateStrategy)
        || (typeof (payload?.dup) === 'string' && payload.dup)
        || 'skip';
      const movesList = Array.isArray(movesSAN) && movesSAN.length ? movesSAN : Array.isArray(moves) ? moves : [];
      console.log('[ipc:cardgen:make-card] programmatic call', {
        dup: dupFromPayload,
        saveCard: saveCard !== false,
        movesCount: movesList.length,
        hasPGN: !!(pgn && String(pgn).trim()),
        hasFEN: !!(fen && String(fen).trim()),
        cfg: config ? { acc: config.otherAnswersAcceptance, moac: config.maxOtherAnswerCount, depth: config.depth, threads: config.threads, hash: config.hash } : null,
      });
      const res = await runCardgen({
        movesSAN: movesList,
        moves: typeof moves === 'string' ? moves : '',
        pgn: typeof pgn === 'string' ? pgn : '',
        fen: typeof fen === 'string' ? fen : '',
        config: (config && typeof config === 'object') ? config : undefined,
        duplicateStrategy: dupFromPayload,
        saveCard: saveCard !== false,
        signal: run.signal,
        tags: Array.isArray(tags) ? tags : undefined,
      });
      const message = (res && typeof res.message === 'string')
        ? res.message
        : (res?.skipped ? 'Skipped: duplicate exists.' : 'Card created.');
      console.log('[ipc:cardgen:make-card] createCard finished', { id: res?.id, deckId: res?.deckId, skipped: res?.skipped });
      return { ...res, ok: res?.ok !== false, message };
    } catch (e) {
      if (run.signal.aborted) return { ok: false, message: 'Cancelled' };
      console.error('[cardgen:make-card] failed (programmatic only):', e);
      return { ok: false, message: e?.message || 'Programmatic createCard failed' };
    } finally {
      activeCardgenRun = null;
    }
  });

  // Allow renderer to cancel in-flight card generation (kill Stockfish)
  ipcMain.on('cardgen:cancel', () => {
    activeCardgenRun?.abort(new Error('Cancelled'));
  });

  // Cards file I/O
  ipcMain.handle('cards:readOne', async (_evt, id) => {
    try {
      const arr = loadCardsArray();
      return arr.find(x => x && x.id === id) || null;
    } catch (e) {
      console.error('[cards:readOne] failed:', e);
      return null;
    }
  });

  ipcMain.handle('cards:update', async (_evt, updated) => {
    try {
      const arr = loadCardsArray();
      const idx = arr.findIndex(x => x && x.id === updated.id);
      if (idx === -1) {
        console.warn('[cards:update] id not found:', updated?.id);
        return false;
      }
      arr[idx] = normalizeCardFens(updated);
      saveCardsArray(arr);
      return true;
    } catch (e) {
      console.error('[cards:update] failed:', e);
      return false;
    }
  });

  ipcMain.handle('cards:create', async (_evt, card) => {
    try {
      const arr = loadCardsArray();
      if (arr.some(x => x && x.id === card?.id)) {
        console.warn('[cards:create] duplicate id:', card?.id);
        return false;
      }
      arr.push(normalizeCardFens(card));
      saveCardsArray(arr);
      return true;
    } catch (e) {
      console.error('[cards:create] failed:', e);
      return false;
    }
  });

  ipcMain.handle('cards:readAll', async () => {
    try {
      const arr = loadCardsArray();
      return arr;
    } catch (e) {
      console.error('[cards:readAll] failed:', e);
      return [];
    }
  });

  // Forced Answers I/O (now using top-level helpers)
  ipcMain.handle('answers:readAll', async () => {
    return loadAnswerOverrides();
  });
  ipcMain.handle('answers:saveAll', async (_evt, map) => {
    if (activeAutoScan) return false;
    try {
      const prev = loadAnswerOverrides();
      const next = (map && typeof map === 'object') ? map : {};
      const ok = saveAnswerOverrides(next);
      if (!ok) return false;

      // Determine which positions added/changed (by 4-field FEN keys)
      const getMove = (v) => {
        if (!v) return undefined;
        if (typeof v === 'string') return v;
        if (typeof v === 'object') return v.move;
        return undefined;
      };
      const changed = [];
      for (const k of Object.keys(next)) {
        const pm = getMove(prev[k]);
        const nm = getMove(next[k]);
        if (nm && nm !== pm) changed.push(k);
      }

      if (changed.length) {
        const cards = loadCardsArray();
        const byId = new Map(cards.map(c => [c.id, c]));
        const childrenOf = (id) => {
          const c = byId.get(id);
          return (c && c.fields && Array.isArray(c.fields.children)) ? c.fields.children : [];
        };
        const fen4 = (fen) => { try { return String(fen||'').split(/\s+/).slice(0,4).join(' '); } catch { return String(fen||''); } };
        const ensureArchived = (c) => {
          const tags = Array.isArray(c.tags) ? c.tags : [];
          if (!tags.includes('Archived')) { c.tags = [...tags, 'Archived']; return true; }
          return false;
        };

        let mutated = false;
        for (const key4 of changed) {
          for (const root of cards) {
            if (!root || !root.fields) continue;
            if (fen4(root.fields.fen) !== key4) continue;
            // Archive root and descendants
            const stack = [root.id];
            const seen = new Set();
            while (stack.length) {
              const id = stack.pop();
              if (!id || seen.has(id)) continue;
              seen.add(id);
              const node = byId.get(id);
              if (!node) continue;
              if (ensureArchived(node)) mutated = true;
              const kids = childrenOf(id);
              for (const kid of kids) stack.push(kid);
            }
          }
        }
        if (mutated) saveCardsArray(cards);
      }

      return true;
    } catch (e) {
      console.error('[answers:saveAll] failed:', e);
      return false;
    }
  });

  // ---- Deck limits (per-deck pacing + thresholds) ----
  function loadDeckLimits() {
    try {
      if (!fs.existsSync(DECK_LIMITS_PATH)) return {};
      const raw = fs.readFileSync(DECK_LIMITS_PATH, 'utf-8');
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (e) {
      console.error('[decks:getLimits] load failed:', e);
      return {};
    }
  }
  function saveDeckLimits(storeObj) {
    try {
      fs.mkdirSync(path.dirname(DECK_LIMITS_PATH), { recursive: true });
      fs.writeFileSync(DECK_LIMITS_PATH, JSON.stringify(storeObj || {}, null, 2) + '\n', 'utf-8');
      return true;
    } catch (e) {
      console.error('[decks:setLimits] save failed:', e);
      return false;
    }
  }
  ipcMain.handle('decks:getLimits', async () => {
    return loadDeckLimits();
  });

  let positionScanRunning = false;
  ipcMain.handle('positions:scan', async (evt, options) => {
    if (positionScanRunning) return { ok: false, message: 'A position scan is already running.' };
    positionScanRunning = true;
    try {
      const databasePath = path.join(app.getPath('userData'), 'position-counts.sqlite');
      return await new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./positionScanWorker.js', import.meta.url), {
          workerData: { databasePath, options },
        });
        worker.on('message', ({ type, message, result }) => {
          if (type === 'progress' && !evt.sender.isDestroyed()) evt.sender.send('positions:progress', message);
          if (type === 'result') resolve(result);
        });
        worker.once('error', reject);
        worker.once('exit', () => reject(new Error('Position scan stopped. Update Position Counts again to resume.')));
      });
    } catch (error) {
      return { ok: false, message: error.message || 'Position scan failed.' };
    } finally {
      positionScanRunning = false;
    }
  });

  // -------------------- Chess.com Auto-Scan --------------------
  ipcMain.on('autogen:cancel', (evt) => {
    if (activeAutoScan?.owner === evt.sender.id) activeAutoScan.controller.abort(new Error('Cancelled'));
  });

  ipcMain.handle('autogen:scan-chesscom', async (evt, payload) => {
    if (activeCardgenRun) return { ok: false, message: waitForManualAdd };
    if (activeAutoScan) return { ok: false, message: waitForAutoAdd };
    const usernameLC = String(payload?.username || '').trim().toLowerCase();
    if (!usernameLC) {
      // Send done even on early validation errors
      try { evt.sender.send('autogen:done', { ok: false, message: 'Chess.com username is empty.' }); } catch {}
      return { ok: false, message: 'Chess.com username is empty.' };
    }
    const deckScopeId = payload?.deckId ?? 'openings';
    const selectedDecks = getAutoAddDeckScope(deckScopeId);
    if (!selectedDecks) return { ok: false, message: 'Choose an available deck for Auto Add.' };
    const deckScope = deckScopeId === 'openings' ? null : selectedDecks;

    const wc = evt.sender;
    const wcId = wc.id;
    const controller = new AbortController();
    const signal = controller.signal;
    activeAutoScan = { owner: wcId, controller };
    const config = payload?.config && typeof payload.config === 'object' ? payload.config : undefined;
    const answerMode = payload?.answerMode === 'inferred' || payload?.answerMode === 'manual' ? payload.answerMode : 'best';
    const minimumPlays = Number.isSafeInteger(payload?.minimumPlays) && payload.minimumPlays >= 1 ? payload.minimumPlays : 1;
    const moveCounts = answerMode === 'inferred' ? new Map() : null;
    let scannedCount = 0;
    let createdCount = 0;
    let finished = false;
    let progressSeq = 0;
    const emitProgress = (p) => {
      const msg = { ...p, seq: progressSeq += 1 };
      try {
        if (!wc.isDestroyed()) {
          wc.send('autogen:progress', msg);
          return;
        }
      } catch {}
      // Fallback: broadcast to any open window (helps if the renderer reloads mid-scan)
      try {
        for (const win of BrowserWindow.getAllWindows()) {
          if (win?.isDestroyed()) continue;
          try { win.webContents.send('autogen:progress', msg); } catch {}
        }
      } catch {}
    };
    const finish = (payload) => {
      if (finished) return payload;
      finished = true;
      let sent = false;
      try { wc.send('autogen:done', payload); sent = true; } catch {}
      if (!sent) {
        try {
          for (const win of BrowserWindow.getAllWindows()) {
            if (win?.isDestroyed()) continue;
            try { win.webContents.send('autogen:done', payload); sent = true; } catch {}
          }
        } catch {}
      }
      return payload;
    };
    try {
      const forcedMap = loadAnswerOverrides();
      const limitRaw = Number(payload?.limit);
      const limit = (Number.isFinite(limitRaw) && limitRaw > 0) ? limitRaw : Number.MAX_SAFE_INTEGER;
      const fromStr = (payload?.fromDate || '').trim();
      const toStr = (payload?.toDate || '').trim();
      const fromTs = fromStr ? Date.parse(fromStr + 'T00:00:00Z') : null;
      const toTs = toStr ? Date.parse(toStr + 'T23:59:59Z') : null;
      console.log(`[scan] start username=${usernameLC} limit=${Number.isFinite(limit) && limit < Number.MAX_SAFE_INTEGER ? limit : 'unlimited'} range=${fromStr || '(-inf)'}..${toStr || '(+inf)'} wc=${wcId}`);

      const savedLedger = loadScannedLedger();
      const emptyLibrary = !fs.existsSync(CARDS_PATH) || !parseCardsJsonText(fs.readFileSync(CARDS_PATH, 'utf-8')).length;
      const ledger = emptyLibrary ? {} : savedLedger;
      const userKey = `chesscom:${usernameLC}${deckScope ? `:deck:${deckScopeId}` : ''}`;
      const overridesKey = answerOverridesKey(forcedMap);
      const previousScan = ledger[userKey];
      // Deviations recorded under an earlier answer list may now lead to more positions.
      const overridesChanged = previousScan?.overridesKey !== overridesKey;
      let ledgerDirty = overridesChanged || (emptyLibrary && Object.keys(savedLedger).length > 0);
      const scannedMap = new Set(overridesChanged ? [] : Object.keys(previousScan?.games || {}));
      const persistLedger = () => {
        const nextMap = {};
        for (const k of scannedMap) nextMap[k] = true;
        ledger[userKey] = { games: nextMap, lastScan: new Date().toISOString(), overridesKey };
        if (saveScannedLedger(ledger)) ledgerDirty = false;
      };

      // Get monthly archives
      if (moveCounts) emitProgress({ phase: 'history', message: 'Counting moves from your games...' });
      const archUrl = `https://api.chess.com/pub/player/${encodeURIComponent(usernameLC)}/games/archives`;
      const arch = await fetchArchiveJson(archUrl, signal);
      const months = Array.isArray(arch?.archives) ? arch.archives.slice().reverse() : []; // newest first
      console.log(`[scan] archives=${months.length}`);

      // Collect up to N most recent unscanned games
      const queue = [];
      const seenGames = new Set();
      for (const mUrl of months) {
        if ((!moveCounts && queue.length >= limit) || signal.aborted) break;
        console.log(`[scan] fetch month: ${mUrl}`);
        const mMatch = /\/(\d{4})\/(\d{2})$/.exec(mUrl);
        const mYear = mMatch ? Number(mMatch[1]) : null;
        const mMonth = mMatch ? Number(mMatch[2]) : null;
        const monthStart = (mYear && mMonth) ? Date.UTC(mYear, mMonth - 1, 1, 0, 0, 0, 0) : null;
        const monthEnd = (mYear && mMonth) ? Date.UTC(mYear, mMonth, 0, 23, 59, 59, 999) : null;
        // Skip months entirely outside range
        if (toTs && monthStart && monthStart > toTs) continue;
        if (fromTs && monthEnd && monthEnd < fromTs) break; // archives are newest-first
        let monthData;
        try {
          monthData = await fetchArchiveJson(mUrl, signal);
        } catch (e) {
          signal.throwIfAborted();
          if (moveCounts) throw e;
          console.warn('[scan] failed month fetch:', mUrl, e?.message || e);
          continue;
        }
        let games = Array.isArray(monthData?.games) ? monthData.games : [];
        games = games.filter(g => {
          const w = String(g?.white?.username || '').toLowerCase();
          const b = String(g?.black?.username || '').toLowerCase();
          return w === usernameLC || b === usernameLC;
        });
        games.sort((a, b) => (b?.end_time || 0) - (a?.end_time || 0));
        console.log(`[scan] month games: all=${(monthData?.games||[]).length} filtered=${games.length}`);
        for (const g of games) {
          if (!moveCounts && queue.length >= limit) break;
          const gameKey = String(g?.url || g?.uuid || '').trim();
          if (!gameKey || seenGames.has(gameKey)) continue;
          const endTs = Number(g?.end_time) ? Number(g.end_time) * 1000 : null;
          if (fromTs && endTs && endTs < fromTs) continue;
          if (toTs && endTs && endTs > toTs) continue;
          seenGames.add(gameKey);
          const canQueue = queue.length < limit && !scannedMap.has(gameKey);
          if (!canQueue && !moveCounts) continue;
          let replay;
          if (moveCounts || deckScope) {
            if (seenGames.size % 25 === 0) await setImmediate();
            signal.throwIfAborted();
            replay = readGameForUser(g, usernameLC, gameKey);
            // Inference uses the selected account's whole timeframe.
            if (moveCounts && replay) countPlayedMoves(moveCounts, replay);
          }
          const matchesScope = !deckScope || replay?.moves.some(move => move.color === replay.userColor && deckScope.has(move.deckId));
          if (canQueue && matchesScope) {
            queue.push(replay === undefined ? { gameKey, game: g } : { gameKey, replay });
          }
        }
        console.log(`[scan] queue size so far=${queue.length}`);
      }

      // Overall progress is per game; per-position progress shows fractional advance within each game
      const startMessage = queue.length
        ? `Scanning ${queue.length} game${queue.length === 1 ? '' : 's'}...`
        : 'No new games to scan.';
      emitProgress({ phase: 'start', total: queue.length, message: startMessage });

      let idx = 0;
      let scanError;
      for (const { gameKey, game, replay } of queue) {
        if (signal.aborted) break;
        const gameNumber = idx + 1;
        const gameLabel = `game ${gameNumber}/${queue.length}`;
        console.log(`[scan] process ${gameNumber}/${queue.length}: ${gameKey}`);

        // game-start tick (1-based for UI alignment with logs)
        emitProgress({ phase: 'game', index: gameNumber, total: queue.length, url: gameKey, message: `Scanning ${gameLabel}` });

        const gameReplay = replay === undefined ? readGameForUser(game, usernameLC, gameKey) : replay;
        const res = await scanOneGameForUser(gameKey, gameReplay, ({ posIdx, posTotal, fen, pathKey, creating, analysis }) => {
          const phase = analysis ? 'analyzing' : creating ? 'creating' : 'position';
          let message = creating
            ? `Creating card in ${gameLabel}`
            : `Evaluating move in ${gameLabel}`;
          if (analysis) {
            message = `Stockfish depth ${analysis.depth}/${analysis.targetDepth} in ${gameLabel} (${analysis.elapsedSeconds}s)`;
          }
          emitProgress({
            phase,
            index: gameNumber,
            total: queue.length,
            url: gameKey,
            fen,
            pgn: pathKey,
            posIdx,
            posTotal,
            creating,
            message
          });
        }, { forcedMap, config, signal, answerMode, moveCounts, minimumPlays, deckScope });

        // game-done tick
        const deviated = !!res?.deviated;
        const cancelledGame = !!res?.cancelled;
        if (res?.created) createdCount += res.created;
        if (!cancelledGame && !res?.error) {
          if (deviated) {
            const prevSize = scannedMap.size;
            scannedMap.add(gameKey);
            if (scannedMap.size !== prevSize) ledgerDirty = true;
          }
          scannedCount += 1;
          if (ledgerDirty) persistLedger();
        }
        const nextGame = gameNumber < queue.length ? ' Moving to the next game.' : '';
        let gameMessage = `Finished ${gameLabel}.`;
        if (cancelledGame) gameMessage = `Cancelled during ${gameLabel}.`;
        else if (res?.error) gameMessage = res.error;
        else if (deviated) gameMessage = `Incorrect move in ${gameLabel}.${nextGame}`;
        else if (res?.unanswered) gameMessage = `No answer assigned in ${gameLabel}.${nextGame}`;
        else if (res?.skipped) gameMessage = `Skipped ${gameLabel}.${nextGame}`;
        emitProgress({
          phase: 'game:done',
          index: gameNumber,
          total: queue.length,
          url: gameKey,
          message: gameMessage,
          deviated,
          expected: res?.expected,
          got: res?.got,
          forced: res?.forced
        });

        if (cancelledGame) break;
        if (res?.error) {
          scanError = res.error;
          break;
        }

        idx += 1;
        if (idx < queue.length) await sleep(50);
      }

      // Persist ledger
      if (ledgerDirty) persistLedger();

      const cancelled = signal.aborted;
      const status = cancelled ? 'Scan canceled.' : scanError ? `Scan stopped. ${scanError}` : 'Scan complete.';
      const msg = `${status} Games processed: ${scannedCount}. New cards: ${createdCount}.`;
      emitProgress({ phase: 'done', index: queue.length, total: queue.length, message: msg });
      const result = { ok: !scanError, message: msg, scanned: scannedCount, created: createdCount, cancelled };
      console.log(`[scan] done wc=${wcId} cancelled=${cancelled} scanned=${scannedCount} created=${createdCount}`);
      return finish(result);
    } catch (e) {
      if (signal.aborted) {
        const message = `Scan canceled. Games processed: ${scannedCount}. New cards: ${createdCount}.`;
        return finish({ ok: true, message, scanned: scannedCount, created: createdCount, cancelled: true });
      }
      const msg = e?.message || 'Scan failed.';
      console.error('[scan] fatal error:', msg);
      return finish({ ok: false, message: msg });
    } finally {
      activeAutoScan = null;
    }
  });
  ipcMain.handle('decks:setLimits', async (_evt, storeObj) => {
    return saveDeckLimits(storeObj);
  });

  // Export cards to user's Downloads folder
  ipcMain.handle('cards:exportToDownloads', async () => {
    try {
      const arr = loadCardsArray();
      const dir = app.getPath('downloads');
      const ts = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const name = `chess-cards-${ts.getFullYear()}${pad(ts.getMonth()+1)}${pad(ts.getDate())}-${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}.json`;
      const outPath = path.join(dir, name);
      fs.writeFileSync(outPath, JSON.stringify(arr, null, 2) + '\n', 'utf-8');
      return { ok: true, path: outPath };
    } catch (e) {
      console.error('[cards:exportToDownloads] failed:', e);
      return { ok: false, message: e?.message || 'Export failed' };
    }
  });

  // Export provided JSON array to Downloads
  ipcMain.handle('cards:exportJsonToDownloads', async (_evt, payload) => {
    try {
      const cards = Array.isArray(payload?.cards) ? payload.cards : [];
      const base = (payload?.name && String(payload.name).trim()) || 'chess-cards';
      const dir = app.getPath('downloads');
      const ts = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const name = `${base}-${ts.getFullYear()}${pad(ts.getMonth()+1)}${pad(ts.getDate())}-${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}.json`;
      const outPath = path.join(dir, name);
      fs.writeFileSync(outPath, JSON.stringify(cards, null, 2) + '\n', 'utf-8');
      return { ok: true, path: outPath };
    } catch (e) {
      console.error('[cards:exportJsonToDownloads] failed:', e);
      return { ok: false, message: e?.message || 'Export failed' };
    }
  });


  ipcMain.handle('cards:importFromFile', async (_evt, payload) => {
    const mode = payload?.mode === 'overwrite' ? 'overwrite' : 'add';
    try {
      const browserWindow = BrowserWindow.getFocusedWindow();
      const { canceled, filePaths } = await dialog.showOpenDialog(browserWindow ?? undefined, {
        title: 'Import cards.json',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }],
        defaultPath: CARDS_PATH,
      });
      if (canceled || !filePaths?.length) {
        return { ok: false, cancelled: true };
      }
      const filePath = filePaths[0];
      const incomingRaw = parseCardsJsonText(fs.readFileSync(filePath, 'utf-8'), filePath);
      const incoming = incomingRaw.filter(card => card && typeof card === 'object');
      const skipped = incomingRaw.length - incoming.length;
      if (mode === 'overwrite') {
        saveCardsArray(incoming);
        return { ok: true, mode, source: filePath, total: incoming.length, added: incoming.length, replaced: 0, imported: incoming.length, skipped, cards: incoming };
      }
      const current = loadCardsArray();
      const next = [...current];
      const idxById = new Map(current.map((c, idx) => [c?.id, idx]));
      let replaced = 0;
      let added = 0;
      for (const card of incoming) {
        const id = (card && typeof card.id === 'string') ? card.id : undefined;
        if (id && idxById.has(id)) {
          const idx = idxById.get(id);
          next[idx] = card;
          replaced++;
        } else {
          next.push(card);
          if (id) idxById.set(id, next.length - 1);
          added++;
        }
      }
      saveCardsArray(next);
      return { ok: true, mode, source: filePath, total: next.length, added, replaced, imported: incoming.length, skipped, cards: next };
    } catch (e) {
      console.error('[cards:importFromFile] failed:', e);
      return { ok: false, message: e?.message || 'Import failed' };
    }
  });

  ipcMain.handle('cards:setAnswer', async (_evt, { id, previous, next }) => {
    try {
      const arr = loadCardsArray();
      const fields = arr.find(card => card?.id === id)?.fields;
      const keys = ['answer', 'answerFen', 'eval', 'otherAnswers'];
      if (!fields || !previous || fields.fen !== previous.fen || !next?.answer) return false;
      if (keys.some(key => JSON.stringify(fields[key]) !== JSON.stringify(previous[key]))) return false;

      for (const key of keys) {
        if (next[key] === undefined) delete fields[key];
        else fields[key] = next[key];
      }
      saveCardsArray(arr);
      return true;
    } catch (e) {
      console.error('[cards:setAnswer] failed:', e);
      return false;
    }
  });

  // Update only the 'due' field of a card by id
  ipcMain.handle('cards:setDue', async (_evt, payload) => {
    try {
      const { id, due } = payload || {};
      if (!id || typeof id !== 'string') return false;
      const arr = loadCardsArray();
      const idx = arr.findIndex(x => x && x.id === id);
      if (idx === -1) return false;
      if (typeof due === 'undefined') {
        delete arr[idx].due;
      } else {
        arr[idx].due = due;
      }
      saveCardsArray(arr);
      return true;
    } catch (e) {
      console.error('[cards:setDue] failed:', e);
      return false;
    }
  });

  console.log('[main] IPC handlers registered: cardgen:save-config, cardgen:make-card, autogen:scan-chesscom, cards:readOne, cards:update, cards:create, cards:setDue, cards:exportToDownloads, cards:exportJsonToDownloads, cards:importFromFile, decks:getLimits, decks:setLimits');
}

app.whenReady().then(() => {
  registerIpc();
  // App menu (basic)
  try {
    const isMac = process.platform === 'darwin';
    const template = [
      ...(isMac ? [{
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ]
      }] : []),
      {
        label: 'File',
        submenu: [
          ...(isMac ? [] : [{ role: 'quit' }]),
        ]
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
          { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }
        ]
      },
      {
        label: 'View',
        submenu: [
          { role: 'reload' }, { role: 'forceReload' },
          { role: 'toggleDevTools' }, { type: 'separator' },
          { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' },
          { role: 'togglefullscreen' }
        ]
      },
      {
        role: 'window',
        submenu: [ { role: 'minimize' }, { role: 'close' } ]
      },
      {
        role: 'help',
        submenu: [
          { label: 'Learn More', click: async () => { try { await shell.openExternal('https://www.chess.com/learn'); } catch {} } }
        ]
      }
    ];
    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
  } catch (e) {
    console.warn('[main] menu build failed:', e?.message || e);
  }
  createWindow().catch((e) => console.error('[main] failed to create window:', e));

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow().catch((e) => console.error('[main] failed to recreate window:', e));
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
