import { useId, useState } from 'react';
import { useSettings } from '../state/settings';
import { startPositionScan, usePositionScans } from '../state/positionScan';
import type { PositionScanOptions } from '../types/electron-bridge';
import ToggleSwitch from './ToggleSwitch';

type AccountProps = {
  provider: PositionScanOptions['provider'];
  name: string;
  username: string;
  onUsernameChange: (username: string) => void;
  autoAdd: boolean;
  onAutoAddChange: (checked: boolean) => void;
};

function AccountRow({ provider, name, username, onUsernameChange, autoAdd, onAutoAddChange }: AccountProps) {
  const id = useId();
  const scans = usePositionScans();
  const account = username.trim().toLowerCase();
  const lastScan = scans[provider];
  const status = lastScan?.username === account ? lastScan : undefined;
  const scanRunning = Object.values(scans).some(scan => scan.busy);
  const [showDates, setShowDates] = useState(false);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const invalidRange = Boolean(fromDate && toDate && fromDate > toDate);

  function handleScan() {
    if (!showDates) {
      setFromDate('');
      setToDate('');
      setShowDates(true);
      return;
    }
    setShowDates(false);
    void startPositionScan({ provider, username: account, fromDate, toDate });
  }

  return (
    <div className="row settings-account">
      <div className="settings-account-header">
        <label htmlFor={id}>{name} Username</label>
        <div className="settings-account-controls">
          <input
            id={id}
            type="text"
            value={username}
            onChange={e => onUsernameChange(e.currentTarget.value)}
            placeholder="username"
            disabled={lastScan?.busy}
          />
          <div className="settings-account-toggle">
            <label htmlFor={`${id}-auto-add`} className="sub">Include in Auto Add</label>
            <ToggleSwitch id={`${id}-auto-add`} checked={autoAdd} onChange={onAutoAddChange} />
          </div>
          <button
            type="button"
            className="button"
            aria-expanded={showDates}
            aria-controls={`${id}-dates`}
            disabled={!account || !window.positions || scanRunning || (showDates && invalidRange)}
            onClick={handleScan}
          >
            {status?.busy ? 'Updating…' : 'Update Position Counts'}
          </button>
        </div>
      </div>

      <div id={`${id}-dates`} hidden={!showDates}>
        <div className="settings-account-controls">
          <label className="settings-account-date">Start date
            <input type="date" value={fromDate} onChange={e => setFromDate(e.currentTarget.value)} />
          </label>
          <label className="settings-account-date">End date
            <input type="date" value={toDate} onChange={e => setToDate(e.currentTarget.value)} />
          </label>
          <button type="button" className="button secondary" onClick={() => setShowDates(false)}>Cancel</button>
        </div>
        <div className="sub settings-account-hint" role={invalidRange ? 'alert' : undefined}>
          {invalidRange
            ? 'End date must be on or after start date.'
            : 'Leave both dates blank to scan all games. Dates are inclusive (UTC).'}
        </div>
      </div>
      {status && !showDates && <div className="sub" role={status.error ? 'alert' : 'status'}>{status.message}</div>}
    </div>
  );
}

export default function AccountSettingsSection() {
  const { settings, update } = useSettings();
  return (
    <div className="section settings-accounts">
      <div style={{ fontWeight: 700 }}>Accounts</div>
      <div className="sub">
        {window.positions ? 'Scan completed standard chess games to save position counts.' : 'Position scanning is available in the desktop app.'}
      </div>
      <AccountRow
        provider="chesscom"
        name="Chess.com"
        username={settings.chessComUser ?? ''}
        onUsernameChange={username => update({ chessComUser: username })}
        autoAdd={settings.chessComEnabled}
        onAutoAddChange={checked => update({ chessComEnabled: checked })}
      />
      <AccountRow
        provider="lichess"
        name="Lichess"
        username={settings.lichessUser ?? ''}
        onUsernameChange={username => update({ lichessUser: username })}
        autoAdd={settings.lichessEnabled}
        onAutoAddChange={checked => update({ lichessEnabled: checked })}
      />
    </div>
  );
}
