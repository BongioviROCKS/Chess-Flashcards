import { setTimeout as wait } from 'node:timers/promises';

class ArchiveRequestError extends Error {
  constructor(url, response) {
    super(`HTTP ${response.status || 'ERR'} for ${url} (${response.statusText || 'network error'})`);
    this.status = response.status;
    this.retryAfter = response.headers?.get('retry-after');
  }
}

async function fetchArchive(url, accept, signal) {
  const res = await fetch(url, {
    headers: {
      'Accept': accept,
      'User-Agent': 'ChessFlashcards/0.1 (+https://github.com/)'
    },
    cache: 'no-store',
    signal,
  }).catch(error => ({ ok: false, status: 0, statusText: error?.message }));
  signal?.throwIfAborted();
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new ArchiveRequestError(url, res);
  }
  return res;
}

export async function fetchArchiveJson(url, signal) {
  const response = await fetchArchive(url, 'application/json', signal);
  return response.json();
}

const CHESSCOM_RETRY_DELAYS = [1000, 2000, 4000];
const RETRYABLE_STATUS = new Set([0, 408, 429, 500, 502, 503, 504]);

function retryAfterMs(header) {
  if (!header) return 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

async function fetchChessComArchive(url, label, onRetry) {
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.timeout(30_000);
    try {
      return await fetchArchiveJson(url, signal);
    } catch (error) {
      const retryDelay = CHESSCOM_RETRY_DELAYS[attempt];
      if (retryDelay === undefined || !(signal.aborted || RETRYABLE_STATUS.has(error.status) || error instanceof TypeError)) {
        throw error;
      }
      const delay = Math.max(retryDelay, retryAfterMs(error.retryAfter));
      if (delay > 60_000) throw error;
      onRetry?.(label, attempt + 1, CHESSCOM_RETRY_DELAYS.length);
      await wait(delay);
    }
  }
}

function isInRange(timestamp, { start, end }) {
  if (!Number.isFinite(timestamp)) return start === null && end === null;
  return (start === null || timestamp >= start) && (end === null || timestamp < end);
}

export async function* chessComGames(username, range, { onRetry, onArchiveError } = {}) {
  const base = `https://api.chess.com/pub/player/${encodeURIComponent(username)}/games`;
  const { archives } = await fetchChessComArchive(`${base}/archives`, 'archive list', onRetry);
  if (!Array.isArray(archives)) throw new Error('Chess.com returned an invalid archive list.');

  for (const archive of [...archives].reverse()) {
    const month = /\/(\d{4})\/(0[1-9]|1[0-2])\/?$/.exec(archive);
    if (!month) throw new Error('Chess.com returned an invalid archive month.');
    const [, year, monthNumber] = month;
    const monthStart = Date.parse(`${year}-${monthNumber}-01T00:00:00Z`);
    const monthEnd = new Date(monthStart);
    monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1);
    if (range.start !== null && monthEnd.getTime() <= range.start) continue;
    if (range.end !== null && monthStart >= range.end) continue;

    const label = `${year}-${monthNumber}`;
    let games;
    try {
      ({ games } = await fetchChessComArchive(`${base}/${year}/${monthNumber}`, label, onRetry));
      if (!Array.isArray(games)) throw new Error('Chess.com returned an invalid game archive.');
    } catch (error) {
      // Account-wide failures need a later run before requesting more months.
      if (!onArchiveError || [401, 403, 429].includes(error.status)) throw error;
      onArchiveError(label, error);
      continue;
    }
    for (const game of games) {
      if (isInRange(game.end_time * 1000, range)) yield game;
    }
  }
}

export async function* lichessGames(username, range) {
  const url = new URL(`https://lichess.org/api/games/user/${encodeURIComponent(username)}`);
  // Lichess treats `since` as exclusive and enforces a minimum parameter value.
  const minTimestamp = 1356998400070;
  if (range.start !== null && range.start > minTimestamp) url.searchParams.set('since', String(range.start - 1));
  if (range.end !== null && range.end >= minTimestamp) url.searchParams.set('until', String(range.end));
  url.searchParams.set('ongoing', 'false');
  url.searchParams.set('moves', 'true');

  // Limit stalls between chunks without imposing a time limit on large histories.
  const controller = new AbortController();
  let timeout;
  const resetTimeout = () => {
    clearTimeout(timeout);
    timeout = setTimeout(() => controller.abort(new Error('Lichess stopped responding.')), 30_000);
  };
  resetTimeout();
  try {
    const response = await fetchArchive(url, 'application/x-ndjson', controller.signal);
    const decoder = new TextDecoder();
    let pending = '';
    for await (const chunk of response.body) {
      resetTimeout();
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const game = JSON.parse(line);
        if (isInRange(game.createdAt, range)) yield game;
      }
    }
    pending += decoder.decode();
    if (pending.trim()) {
      const game = JSON.parse(pending);
      if (isInRange(game.createdAt, range)) yield game;
    }
  } finally {
    clearTimeout(timeout);
  }
}
