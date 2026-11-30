import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { getDeckById } from '../decks';

type Theme = 'dark' | 'light';
export type AutoAddAnswerMode = 'best' | 'inferred' | 'manual';

export type Settings = {
  theme: Theme;
  frontStartAtReview: boolean;
  boardHoldStepsPerSecond: number;

  // Card creation settings
  otherAnswersAcceptance: number; // pawns
  maxOtherAnswerCount: number;
  stockfishDepth: number;
  stockfishThreads: number;
  stockfishHash: number;
  autoAddAnswerMode: AutoAddAnswerMode;
  autoAddMinimumPlays: number;
  autoAddDeckId: string;
  // Accounts
  chessComUser?: string;
  lichessUser?: string;
  chessComEnabled: boolean;
  lichessEnabled: boolean;
};

const DEFAULTS: Settings = {
  theme: 'dark',
  frontStartAtReview: false,
  boardHoldStepsPerSecond: 2.7,

  otherAnswersAcceptance: 0.20,
  maxOtherAnswerCount: 4,
  stockfishDepth: 25,
  stockfishThreads: 1,
  stockfishHash: 1024,
  autoAddAnswerMode: 'best',
  autoAddMinimumPlays: 1,
  autoAddDeckId: 'openings',
  chessComUser: '',
  lichessUser: '',
  chessComEnabled: true,
  lichessEnabled: true,
};

const KEY = 'chessflashcards.settings.v1';

type LegacySettings = Partial<Settings> & {
  boardHoldSpeed?: number;
};

function load(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return DEFAULTS;
    const parsed = JSON.parse(raw) as LegacySettings;
    const merged: Settings = { ...DEFAULTS, ...parsed } as Settings;

    if (typeof parsed.boardHoldStepsPerSecond !== 'number') {
      if (typeof parsed.boardHoldSpeed === 'number') {
        const level = Math.min(10, Math.max(0, parsed.boardHoldSpeed));
        const converted = level <= 0 ? 0 : Math.round((0.5 * Math.pow(1.4, level - 1)) * 10) / 10;
        merged.boardHoldStepsPerSecond = converted;
      } else {
        merged.boardHoldStepsPerSecond = DEFAULTS.boardHoldStepsPerSecond;
      }
    } else {
      const rate = parsed.boardHoldStepsPerSecond;
      const clamped = Math.max(0, Math.min(20, Math.round(rate * 10) / 10));
      merged.boardHoldStepsPerSecond = clamped;
    }
    // Stockfish engine options are pinned to defaults (no user override)
    merged.stockfishThreads = DEFAULTS.stockfishThreads;
    merged.stockfishHash = DEFAULTS.stockfishHash;
    if (merged.autoAddAnswerMode !== 'inferred' && merged.autoAddAnswerMode !== 'manual') {
      merged.autoAddAnswerMode = DEFAULTS.autoAddAnswerMode;
    }
    if (!Number.isSafeInteger(merged.autoAddMinimumPlays) || merged.autoAddMinimumPlays < 1) {
      merged.autoAddMinimumPlays = DEFAULTS.autoAddMinimumPlays;
    }
    if (!getDeckById(merged.autoAddDeckId)) merged.autoAddDeckId = DEFAULTS.autoAddDeckId;

    merged.chessComEnabled = typeof (parsed as any).chessComEnabled === 'boolean' ? (parsed as any).chessComEnabled : DEFAULTS.chessComEnabled;
    merged.lichessEnabled = typeof (parsed as any).lichessEnabled === 'boolean' ? (parsed as any).lichessEnabled : DEFAULTS.lichessEnabled;

    return merged;
  } catch {
    return DEFAULTS;
  }
}

function save(s: Settings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {}
}

const Ctx = createContext<{
  settings: Settings;
  update: (patch: Partial<Settings>) => void;
}>({
  settings: DEFAULTS,
  update: () => {},
});

export function SettingsProvider({ children }: { children: React.ReactNode }) {
  const [settings, setSettings] = useState<Settings>(() => load());

  // Apply theme immediately on mount and whenever it changes
  useEffect(() => {
    const html = document.documentElement;
    html.setAttribute('data-theme', settings.theme);
  }, [settings.theme]);

  const update = (patch: Partial<Settings>) => {
    setSettings(prev => {
      const next = { ...prev, ...patch };
      save(next);
      return next;
    });
  };

  const value = useMemo(() => ({ settings, update }), [settings]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSettings() {
  return useContext(Ctx);
}
