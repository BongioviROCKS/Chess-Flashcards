import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAutoAddScan } from '../state/autoAddScan';
import { STOCKFISH_STATUS, useStockfishQueue } from '../state/stockfishQueue';

export default function EvaluationOverlay() {
  const { pathname } = useLocation();
  const { active: manual } = useStockfishQueue();
  const auto = useAutoAddScan();
  const [minimized, setMinimized] = useState(false);

  if (!manual && !auto.busy) return null;
  const page = manual ? '/manual-add' : '/auto-add';
  if (pathname === page) return null;

  const status = manual ? STOCKFISH_STATUS[manual.phase] : auto.cancelling ? 'Cancelling...' : 'Analyzing...';
  const moves = manual ? manual.job.moveSequence : auto.moveSequence;

  return (
    <aside aria-label="Evaluation status" className="evaluation-overlay">
      <div className="evaluation-overlay-header">
        <strong role="status">{minimized ? 'Analyzing...' : status}</strong>
        <button
          type="button"
          className="button secondary"
          aria-expanded={!minimized}
          aria-controls="evaluation-overlay-details"
          onClick={() => setMinimized(value => !value)}
        >
          {minimized ? 'Expand' : 'Minimize'}
        </button>
      </div>
      <div id="evaluation-overlay-details" className="evaluation-overlay-details" hidden={minimized}>
        {moves !== null && <div aria-live="polite"><strong>Move Sequence</strong> {moves || '(start position)'}</div>}
        <Link to={page}>{manual ? 'Manual Add' : 'Auto Add'}</Link>
      </div>
    </aside>
  );
}
