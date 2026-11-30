import { DatabaseSync } from 'node:sqlite';
import { Chess } from 'chess.js';
import { chessComGames, lichessGames } from './gameArchives.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function parseDate(value) {
  if (value === undefined || value === '') return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const timestamp = Date.parse(`${value}T00:00:00Z`);
    if (Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value) {
      return timestamp;
    }
  }
  throw new Error('Enter valid start and end dates.');
}

function countPositions(provider, game) {
  const counts = new Map();
  const record = (fen) => {
    // Keep the same four FEN fields used to identify card positions.
    const key = fen.split(' ', 4).join(' ');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };

  if (provider === 'chesscom') {
    if (typeof game.pgn !== 'string' || !game.pgn.trim()) throw new Error('Missing PGN.');
    const board = new Chess();
    board.loadPgn(game.pgn);
    const moves = board.history({ verbose: true });
    record(moves[0]?.before ?? board.fen());
    for (const move of moves) record(move.after);
  } else {
    if (typeof game.moves !== 'string') throw new Error('Missing move list.');
    const board = new Chess(game.initialFen || undefined);
    record(board.fen());
    for (const move of game.moves.trim().split(/\s+/).filter(Boolean)) {
      record(board.move(move).after);
    }
  }
  return counts;
}

export async function scanAccountPositions(databasePath, options, onProgress) {
  const { provider, fromDate, toDate } = options ?? {};
  const username = typeof options?.username === 'string' ? options.username.trim().toLowerCase() : '';
  if (provider !== 'chesscom' && provider !== 'lichess') throw new Error('Choose a supported account.');
  if (!username) throw new Error('Enter an account username.');
  const start = parseDate(fromDate);
  const lastDay = parseDate(toDate);
  if (start !== null && lastDay !== null && start > lastDay) {
    throw new Error('End date must be on or after start date.');
  }
  const range = { start, end: lastDay === null ? null : lastDay + DAY_MS };
  const account = `${provider}:${username}`;

  let scanned = 0;
  let skipped = 0;
  let failed = 0;
  const failedArchives = [];
  let lastProgressAt = Date.now();
  const summary = () => `${scanned} new ${scanned === 1 ? 'game' : 'games'} saved. ${skipped} already saved.`
    + (failed ? ` ${failed} could not be read and can be retried.` : '');
  const incomplete = (detail = '') => {
    const archives = failedArchives.length
      ? ` Could not download the ${failedArchives.join(', ')} ${failedArchives.length === 1 ? 'archive' : 'archives'}.`
      : '';
    return {
      ok: false,
      message: `Scan incomplete. ${summary()}${archives}${detail ? ` ${detail}` : ''} Update Position Counts again to retry. Saved games will be skipped.`,
    };
  };
  const games = provider === 'chesscom' ? chessComGames(username, range, {
    onRetry: (archive, attempt, total) => {
      onProgress?.(`Retrying Chess.com ${archive} (${attempt}/${total}). ${summary()}`);
    },
    onArchiveError: (archive, error) => {
      failedArchives.push(archive);
      console.warn(`[position scan] Could not download ${archive}: ${error.message}`);
      onProgress?.(`Could not download Chess.com ${archive}. Continuing with older archives. ${summary()}`);
    },
  }) : lichessGames(username, range);

  const database = new DatabaseSync(databasePath);
  try {
    database.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS scanned_games (
        account TEXT NOT NULL,
        game_id TEXT NOT NULL,
        PRIMARY KEY (account, game_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS position_counts (
        account TEXT NOT NULL,
        fen TEXT NOT NULL,
        occurrences INTEGER NOT NULL,
        PRIMARY KEY (account, fen)
      ) WITHOUT ROWID;
    `);
    const hasGame = database.prepare('SELECT 1 FROM scanned_games WHERE account = ? AND game_id = ?');
    const saveGame = database.prepare('INSERT OR IGNORE INTO scanned_games (account, game_id) VALUES (?, ?)');
    const addCount = database.prepare(`
      INSERT INTO position_counts (account, fen, occurrences) VALUES (?, ?, ?)
      ON CONFLICT (account, fen) DO UPDATE SET occurrences = occurrences + excluded.occurrences
    `);

    for await (const game of games) {
      if (Date.now() - lastProgressAt >= 1000) {
        onProgress?.(`Scanning games… ${summary()}`);
        lastProgressAt = Date.now();
      }

      // The app uses standard chess positions, including valid custom starts.
      if (provider === 'chesscom' ? game.rules !== 'chess' : !['standard', 'fromPosition'].includes(game.variant)) continue;
      const gameId = provider === 'chesscom' ? game.url || game.uuid : game.id;
      if (typeof gameId !== 'string' || !gameId) {
        failed += 1;
        continue;
      }
      if (hasGame.get(account, gameId)) {
        skipped += 1;
        continue;
      }

      let counts;
      try {
        counts = countPositions(provider, game);
      } catch (error) {
        console.warn(`[position scan] Could not replay ${gameId}: ${error.message}`);
        failed += 1;
        continue;
      }

      // Commit the game ID and all of its positions together so retries can't double-count.
      database.exec('BEGIN IMMEDIATE');
      try {
        const { changes } = saveGame.run(account, gameId);
        if (changes) {
          for (const [fen, count] of counts) addCount.run(account, fen, count);
        }
        database.exec('COMMIT');
        if (changes) scanned += 1;
        else skipped += 1;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    }

    if (failedArchives.length) return incomplete();
    return { ok: true, message: `Scan ${failed ? 'finished with unreadable games' : 'complete'}. ${summary()}` };
  } catch (error) {
    return incomplete(error.message);
  } finally {
    database.close();
  }
}
