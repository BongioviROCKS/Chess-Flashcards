import { Chess } from 'chess.js';
import decks from './decks.json' with { type: 'json' };

const decksById = new Map(decks.map(deck => [deck.id, deck]));
const otherDecks = { w: 'white-other', b: 'black-other' };
const openingDecks = { w: new Map(), b: new Map() };
const positionKey = fen => fen.split(' ', 4).join(' ');

function isInDeck(deck, parentId) {
  for (let current = deck; current; current = decksById.get(current.parentId)) {
    if (current.id === parentId) return true;
  }
  return false;
}

for (const deck of decks) {
  if (!deck.opening) continue;
  const side = isInDeck(deck, 'openings-white') ? 'w' : 'b';
  const lines = [deck.opening, ...(deck.openingAlternatives ?? [])];
  for (const line of lines) {
    const board = new Chess();
    for (const move of line) board.move(move);
    openingDecks[side].set(positionKey(board.fen()), deck.id);
  }
}

export function getAutoAddDeckScope(deckId) {
  if (!decksById.has(deckId)) return null;
  return new Set(decks.filter(deck => isInDeck(deck, deckId)).map(deck => deck.id));
}

export function getOtherDeck(side) {
  return otherDecks[side];
}

export function routeAutoAddMoves(moves, side) {
  let deckId = getOtherDeck(side);
  return moves.map(({ before, color, san }) => {
    const openingId = openingDecks[side].get(positionKey(before));
    if (openingId && !isInDeck(decksById.get(deckId), openingId)) deckId = openingId;
    return { before, color, san, deckId };
  });
}
