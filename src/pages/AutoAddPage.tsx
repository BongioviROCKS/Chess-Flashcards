import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSettings, type AutoAddAnswerMode } from '../state/settings';
import { useBackKeybind } from '../hooks/useBackKeybind';
import { useKeybinds, formatActionKeys } from '../context/KeybindsProvider';
import AccountSettingsSection from '../components/AccountSettingsSection';
import CardCreationSettingsSection from '../components/CardCreationSettingsSection';
import DeckTree from '../components/DeckTree';
import { getDeckPathNames } from '../decks';
import { getAddConflict } from '../state/addActivity';
import { cancelAutoAddScan, startAutoAddScan, useAutoAddScan } from '../state/autoAddScan';

const loadTimeframe = () => {
  try {
    const raw = localStorage.getItem('autoAdd.timeframe');
    if (!raw) return { from: '', to: '' };
    const parsed = JSON.parse(raw) as { from?: string; to?: string };
    return { from: parsed?.from || '', to: parsed?.to || '' };
  } catch {
    return { from: '', to: '' };
  }
};

const saveTimeframe = (from: string, to: string) => {
  try { localStorage.setItem('autoAdd.timeframe', JSON.stringify({ from, to })); } catch {}
};

export default function AutoAddPage() {
  const navigate = useNavigate();
  const { settings, update } = useSettings();
  const { binds } = useKeybinds();
  const backKeys = formatActionKeys(binds, 'app.back');
  useBackKeybind(() => navigate(-1), true);

  const tf = useMemo(loadTimeframe, []);
  const [fromDate, setFromDate] = useState<string>(tf.from);
  const [toDate, setToDate] = useState<string>(tf.to);
  useEffect(() => { saveTimeframe(fromDate, toDate); }, [fromDate, toDate]);

  const { status, error, busy, cancelling, moveSequence } = useAutoAddScan();
  const [err, setErr] = useState<string | null>(null);
  const [minimumPlaysDraft, setMinimumPlaysDraft] = useState(String(settings.autoAddMinimumPlays));

  const startScan = () => {
    setErr(null);
    const conflict = getAddConflict('auto');
    if (conflict) {
      setErr(conflict);
      return;
    }

    const { chessComEnabled, lichessEnabled, chessComUser, lichessUser } = settings;
    const enabledCount = Number(chessComEnabled) + Number(lichessEnabled);
    if (!enabledCount) {
      setErr('Enable Auto Add for Chess.com or Lichess.');
      return;
    }
    if (enabledCount > 1) {
      setErr('Choose one source to scan at a time.');
      return;
    }

    const target = chessComEnabled ? 'chess' : 'lichess';
    const username = (target === 'chess' ? chessComUser : lichessUser)?.trim();
    if (!username) {
      setErr(`Enter a ${target === 'chess' ? 'Chess.com' : 'Lichess'} username or disable that source.`);
      return;
    }

    if (fromDate && toDate && new Date(fromDate) > new Date(toDate)) {
      setErr('Timeframe end must be after start.');
      return;
    }

    void startAutoAddScan(target, {
      username,
      fromDate,
      toDate,
      deckId: settings.autoAddDeckId,
      answerMode: settings.autoAddAnswerMode,
      minimumPlays: settings.autoAddMinimumPlays,
      config: {
        otherAnswersAcceptance: Number(settings.otherAnswersAcceptance ?? 0),
        maxOtherAnswerCount: Number(settings.maxOtherAnswerCount ?? 0),
        depth: Number(settings.stockfishDepth ?? 25),
        threads: 1,
        hash: 1024,
      },
    });
  };

  const timeHint = () => {
    if (!fromDate && !toDate) return 'All games will be considered.';
    if (fromDate && toDate) return `Games between ${fromDate} and ${toDate} will be scanned.`;
    if (fromDate) return `Games on or after ${fromDate} will be scanned.`;
    return `Games up to ${toDate} will be scanned.`;
  };

  return (
    <div className="container">
      <div className="card grid" style={{ gap: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <h2 style={{ margin: 0 }}>Auto Add</h2>
            <div className="sub" style={{ marginTop: 2 }}>Choose a source, timeframe, and card defaults before scanning.</div>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {!busy && <button className="button" onClick={startScan}>Start</button>}
            <button className="button secondary" onClick={() => navigate(-1)} title={`Back${backKeys ? ` (${backKeys})` : ''}`}>Back</button>
            {busy && <button className="button secondary" onClick={cancelAutoAddScan} disabled={cancelling}>Cancel</button>}
          </div>
        </div>

        <AccountSettingsSection />

        <div className="section" style={{ display: 'grid', gap: 10 }}>
          <div style={{ fontWeight: 700 }}>Timeframe</div>
          <div className="sub" style={{ marginBottom: 4 }}>Limit which games are scanned. Leave blank to scan all available games.</div>
          <div className="row" style={{ display: 'grid', gridTemplateColumns: '220px repeat(2, max-content)', gap: 12, alignItems: 'center' }}>
            <div>Dates</div>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span className="sub" style={{ color: 'inherit' }}>From (date)</span>
              <input type="date" value={fromDate} onChange={e => setFromDate(e.currentTarget.value)} style={{ backgroundColor: '#ffffff', color: '#000000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }} />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span className="sub" style={{ color: 'inherit' }}>To (date)</span>
              <input type="date" value={toDate} onChange={e => setToDate(e.currentTarget.value)} style={{ backgroundColor: '#ffffff', color: '#000000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }} />
            </label>
          </div>
          <div className="sub">{timeHint()}</div>
        </div>

        <div className="section">
          <div style={{ fontWeight: 700, marginBottom: 6 }}>Card Creation</div>
          <div className="sub" style={{ marginBottom: 8 }}>These defaults are applied when generating cards during Auto Add.</div>
          <div className="row" role="group" aria-labelledby="auto-add-deck-scope" style={{ display: 'grid', justifyContent: 'stretch', gap: 8 }}>
            <div>
              <div id="auto-add-deck-scope">Deck Scope</div>
              <div className="sub">Includes the selected deck and its subdecks.</div>
              {settings.autoAddDeckId !== 'openings' && (
                <div className="sub">Adding to <strong>{getDeckPathNames(settings.autoAddDeckId).join(' / ')}</strong></div>
              )}
            </div>
            <DeckTree rootId="openings" selection={{
              value: settings.autoAddDeckId,
              onChange: autoAddDeckId => update({ autoAddDeckId }),
              rootLabel: 'All decks',
            }} />
          </div>
          <div className="row" style={{ display: 'grid', gridTemplateColumns: '220px 1fr max-content', gap: 12, alignItems: 'center' }}>
            <label htmlFor="auto-add-answer-mode">Assign Answers</label>
            <div className="sub">Choose how new cards get their answer.</div>
            <select
              id="auto-add-answer-mode"
              value={settings.autoAddAnswerMode}
              onChange={e => update({ autoAddAnswerMode: e.currentTarget.value as AutoAddAnswerMode })}
              style={{ backgroundColor: '#ffffff', color: '#000000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
            >
              <option value="best">Best Answer</option>
              <option value="inferred">Inferred by User's Games</option>
              <option value="manual">Manually Set on First Review</option>
            </select>
          </div>
          {settings.autoAddAnswerMode === 'inferred' && (
            <div className="row" style={{ display: 'grid', gridTemplateColumns: '220px 1fr max-content', gap: 12, alignItems: 'center' }}>
              <label htmlFor="auto-add-minimum-plays">Minimum Times Played</label>
              <div className="sub">The most-played move must reach this count and appear in Other Answers.</div>
              <input
                id="auto-add-minimum-plays"
                type="number"
                min={1}
                step={1}
                value={minimumPlaysDraft}
                onChange={e => {
                  setMinimumPlaysDraft(e.currentTarget.value);
                  const count = e.currentTarget.valueAsNumber;
                  if (Number.isSafeInteger(count) && count >= 1) update({ autoAddMinimumPlays: count });
                }}
                onBlur={() => setMinimumPlaysDraft(String(settings.autoAddMinimumPlays))}
                style={{ backgroundColor: '#ffffff', color: '#000000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px', width: 80 }}
              />
            </div>
          )}
          <CardCreationSettingsSection
            settings={settings}
            update={update}
            onManageForcedAnswers={() => navigate('/settings/forced-answers')}
          />
        </div>

        <div className="section" style={{ display: 'grid', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ fontWeight: 700 }}>Auto Add Status</div>
            <div style={{ display: 'flex', gap: 8 }}>
              {busy && <button className="button secondary" onClick={cancelAutoAddScan} disabled={cancelling}>Cancel</button>}
            </div>
          </div>
          {(err || error) ? (
            <div role="alert" style={{ color: 'var(--danger, #ff6b6b)' }}>{err || error}</div>
          ) : (
            <div role="status" className="sub">
              {status}
              {moveSequence !== null && (
                <div style={{ overflowWrap: 'anywhere' }}><strong>Move Sequence</strong> {moveSequence || '(start position)'}</div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
