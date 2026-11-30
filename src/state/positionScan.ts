import { useSyncExternalStore } from 'react';
import type { PositionScanOptions } from '../types/electron-bridge';

type Provider = PositionScanOptions['provider'];
type Status = { username: string; busy: boolean; message: string; error?: boolean };

let scans: Partial<Record<Provider, Status>> = {};
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function setStatus(provider: Provider, status: Status) {
  scans = { ...scans, [provider]: status };
  for (const listener of listeners) listener();
}

export function usePositionScans() {
  return useSyncExternalStore(subscribe, () => scans);
}

export async function startPositionScan(options: PositionScanOptions) {
  const bridge = window.positions;
  if (!bridge || Object.values(scans).some(scan => scan.busy)) return;

  const { provider, username } = options;
  setStatus(provider, { username, busy: true, message: 'Scanning games…' });
  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = bridge.onProgress(message => setStatus(provider, { username, busy: true, message }));
    const result = await bridge.scan(options);
    setStatus(provider, { username, busy: false, message: result.message, error: !result.ok });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Position scan failed.';
    setStatus(provider, { username, busy: false, message, error: true });
  } finally {
    unsubscribe?.();
  }
}
