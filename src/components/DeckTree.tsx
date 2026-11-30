import { useId, useState } from 'react';
import { Deck, getChildrenOf, getDeckById, getDeckPath } from '../decks';
import { useNavigate } from 'react-router-dom';
import { getDueCountForDeck } from '../data/cardStore';

type Props = {
  rootId: string;
  selection?: { value: string; onChange: (id: string) => void; rootLabel: string };
};

export default function DeckTree({ rootId, selection }: Props) {
  const navigate = useNavigate();
  const groupName = useId();
  const [expanded, setExpanded] = useState(() => new Set(getDeckPath(selection?.value).slice(0, -1).map(deck => deck.id)));

  const toggle = (id: string) =>
    setExpanded(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const renderDeck = (deck: Deck, depth = 0) => {
    const kids = getChildrenOf(deck.id);
    const isBranch = kids.length > 0;
    const isOpen = expanded.has(deck.id);
    const name = selection && deck.id === rootId ? selection.rootLabel : deck.name;

    return (
      <div key={deck.id} className="grid" style={{ paddingLeft: selection ? (depth ? 18 : 0) : 12 + depth * 18 }}>
        <div
          className="row"
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingRight: 16, gap: 16 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
            {isBranch ? (
              <button type="button" className="icon-btn" aria-expanded={isOpen} aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${name}`} onClick={() => toggle(deck.id)} title={isOpen ? 'Collapse' : 'Expand'}>
                {isOpen ? '▾' : '▸'}
              </button>
            ) : (
              <span style={{ width: 24 }} />
            )}
            {selection ? (
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, cursor: 'pointer' }}>
                <input type="radio" name={groupName} value={deck.id} checked={selection.value === deck.id} onChange={() => selection.onChange(deck.id)} />
                {name}
              </label>
            ) : (
              <div style={{ fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</div>
            )}
          </div>

          {!selection && <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 }}>
            <span title="Cards due today" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: 28, height: 28, padding: '0 8px', borderRadius: 999, fontWeight: 700, fontSize: 12, border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(255,255,255,0.04)', color: 'var(--text)' }}>
              {getDueCountForDeck(deck.id, true)}
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="button" onClick={() => navigate(`/review/${deck.id}`)}>Review</button>
              {/* Changed to primary style to match Review button */}
              <button className="button" onClick={() => navigate(`/manage/${deck.id}`)}>Manage</button>
            </div>
          </div>}
        </div>

        {isBranch && isOpen && (
          <div className="grid">
            {kids.map(child => renderDeck(child, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const root = getDeckById(rootId);
  if (!root) return <div className="sub">Deck not found: {rootId}</div>;
  return renderDeck(root);
}
