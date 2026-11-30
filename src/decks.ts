import deckDefinitions from '../electron/decks.json';

export type Deck = {
  id: string;
  name: string;
  parentId?: string | null;
};

export const decks: Deck[] = deckDefinitions;

export function getRootDecks() {
  return decks.filter(d => !d.parentId);
}

export function getChildrenOf(parentId: string) {
  return decks.filter(d => d.parentId === parentId);
}

export function getDeckById(id?: string | null) {
  if (!id) return undefined;
  return decks.find(d => d.id === id);
}

// Collect all descendant deck ids (recursive)
export function getDescendantDeckIds(parentId: string): string[] {
  const out: string[] = [];
  const walk = (pid: string) => {
    const kids = getChildrenOf(pid);
    for (const k of kids) {
      out.push(k.id);
      walk(k.id);
    }
  };
  walk(parentId);
  return out;
}

// Build breadcrumb of names from root to the given deck id.
export function getDeckPathNames(id?: string | null): string[] {
  if (!id) return [];
  const path: string[] = [];
  let cur = getDeckById(id);
  while (cur) {
    path.unshift(cur.name);
    if (!cur.parentId) break;
    cur = getDeckById(cur.parentId);
  }
  return path;
}

// Build breadcrumb of Decks (root..leaf) for a given deck id.
export function getDeckPath(id?: string | null): Deck[] {
  if (!id) return [];
  const path: Deck[] = [];
  let cur = getDeckById(id);
  while (cur) {
    path.unshift(cur);
    if (!cur.parentId) break;
    cur = getDeckById(cur.parentId);
  }
  return path;
}
