import { useMemo, useState } from 'react';
import { Chess, type Move, type PieceSymbol, type Square } from 'chess.js';
import Board from './Board';
import { START_FEN } from '../utils/fen';

const PROMOTION_NAMES: Partial<Record<PieceSymbol, string>> = {
  q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight',
};

type Props = {
  moves: readonly Move[];
  onChange: (moves: Move[]) => void;
};

export default function BoardMoveInput({ moves, onChange }: Props) {
  const [selected, setSelected] = useState<Square | null>(null);
  const [promotionOptions, setPromotionOptions] = useState<Move[]>([]);
  const lastMove = moves[moves.length - 1];
  const fen = lastMove?.after ?? START_FEN;
  const chess = useMemo(() => new Chess(fen), [fen]);
  const options = selected ? chess.moves({ square: selected, verbose: true }) : [];
  const targets = new Set(options.map(({ to }) => to));

  function changeMoves(next: Move[]) {
    setSelected(null);
    setPromotionOptions([]);
    onChange(next);
  }

  function selectSquare(square: Square) {
    if (promotionOptions.length) return;
    const choices = options.filter(move => move.to === square);
    if (choices.length === 1) {
      changeMoves([...moves, choices[0]]);
    } else if (choices.length > 1) {
      setPromotionOptions(choices);
    } else {
      setSelected(square !== selected && chess.get(square)?.color === chess.turn() ? square : null);
    }
  }

  return (
    <div className="row" style={{ alignItems: 'flex-start', justifyContent: 'flex-start', flexWrap: 'wrap', gap: 16 }}>
      <div style={{ width: 'min(100%, 360px)' }}>
        <Board fen={fen} showCoordinates highlight={lastMove} interaction={{ selected, targets, onSelect: selectSquare }} />
      </div>
      <div style={{ display: 'grid', gap: 10, flex: '1 1 200px', minWidth: 0 }}>
        <div role="status">
          {chess.isCheckmate() ? 'Checkmate' : chess.isStalemate() ? 'Stalemate' : `${chess.turn() === 'w' ? 'White' : 'Black'} to move`}
        </div>
        {!moves.length && <div className="sub">Select a piece, then its destination.</div>}
        <div style={{ overflowWrap: 'anywhere' }}>
          <strong>Move Sequence</strong> {moves.length ? moves.map(move => move.san).join(' ') : '(start position)'}
        </div>
        {promotionOptions.length > 0 && (
          <div role="group" aria-label="Choose a promotion piece" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {promotionOptions.map(move => (
              <button key={move.san} type="button" className="button secondary" onClick={() => changeMoves([...moves, move])}>
                {PROMOTION_NAMES[move.promotion!]}
              </button>
            ))}
            <button type="button" className="button secondary" onClick={() => setPromotionOptions([])}>Cancel promotion</button>
          </div>
        )}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <button type="button" className="button secondary" disabled={!moves.length} onClick={() => changeMoves(moves.slice(0, -1))}>
            Undo move
          </button>
          <button type="button" className="button secondary" disabled={!moves.length} onClick={() => changeMoves([])}>
            Reset board
          </button>
        </div>
      </div>
    </div>
  );
}
