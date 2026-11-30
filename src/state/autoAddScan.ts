import { useSyncExternalStore } from 'react';
import { replaceCards } from '../data/cardStore';
import type { AutoAddOptions } from '../types/electron-bridge';
import { getAddConflict, reserveAdd } from './addActivity';

type Source = 'chess' | 'lichess';
type ScanStatus = {
  busy: boolean;
  cancelling: boolean;
  status: string | null;
  error: string | null;
  moveSequence: string | null;
};

let snapshot: ScanStatus = {
  busy: false, cancelling: false, status: null, error: null, moveSequence: null,
};
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function update(patch: Partial<ScanStatus>) {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}

export function useAutoAddScan() {
  return useSyncExternalStore(subscribe, () => snapshot);
}

export async function startAutoAddScan(source: Source, options: AutoAddOptions) {
  if (snapshot.busy) return;
  const release = reserveAdd('auto');
  if (!release) {
    update({ status: null, error: getAddConflict('auto') });
    return;
  }

  update({
    busy: true, cancelling: false, error: null, moveSequence: null,
    status: `Starting ${source === 'chess' ? 'Chess.com' : 'Lichess'} scan...`,
  });
  let unsubscribe: (() => void) | undefined;
  try {
    const autogen = window.autogen;
    const scan = source === 'chess' ? autogen?.scanChessCom : autogen?.scanLichess;
    if (!scan) throw new Error(source === 'chess' ? 'Auto Add is not available in this build.' : 'Lichess scanning is not available in this build.');
    unsubscribe = autogen?.onProgress(progress => {
      if (snapshot.cancelling) return;
      const atPosition = progress.phase === 'position' || progress.phase === 'creating' || progress.phase === 'analyzing';
      update({
        status: progress.message ?? snapshot.status,
        moveSequence: atPosition ? progress.pgn ?? null : null,
      });
    });
    if (options.config) void window.cardgen?.saveConfig?.(options.config).catch(() => {});

    const result = await scan(options);
    if (result.ok) update({ status: result.message || 'Scan complete.' });
    const cards = await window.cards?.readAll?.().catch(() => null);
    if (cards) replaceCards(cards);
    if (!result.ok) throw new Error(result.message || 'Auto Add failed.');
  } catch (error) {
    update({ status: null, error: error instanceof Error ? error.message : 'Auto Add failed.' });
  } finally {
    unsubscribe?.();
    release();
    update({ busy: false, cancelling: false, moveSequence: null });
  }
}

export function cancelAutoAddScan() {
  if (!snapshot.busy || snapshot.cancelling) return;
  update({ cancelling: true, status: 'Cancelling Auto Add...' });
  window.autogen?.cancel();
}
