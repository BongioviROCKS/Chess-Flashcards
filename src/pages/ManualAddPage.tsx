// src/pages/ManualAddPage.tsx
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useBackKeybind } from '../hooks/useBackKeybind';
import { useKeybinds, formatActionKeys } from '../context/KeybindsProvider';
import { useSettings } from '../state/settings';
import type { Card } from '../data/types';
import { Chess, type Move } from 'chess.js';
import BoardMoveInput from '../components/BoardMoveInput';
import { START_FEN, fenKey, normalizeCardFens } from '../utils/fen';
import { cancelStockfishJob, enqueueStockfishJob, resolveStockfishDuplicate, STOCKFISH_STATUS, useStockfishQueue } from '../state/stockfishQueue';
import { getAddConflict, reserveAdd } from '../state/addActivity';

type EvalKind = 'cp' | 'mate';

type ManualDraft = {
  id: string;
  deck: string;
  tags: string;
  due: string;
  fields: {
    moveSequence: string;
    fen: string;
    answer: string;
    answerFen: string;
    evalKind: EvalKind;
    evalValue: string;
    evalDepth: string;
    exampleLine: string;
    otherAnswers: string;
    siblingAnswers: string;
    depth: string;
    parent: string;
  };
};

function newId() {
  return `c_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

function lineToArr(s: string): string[] {
  return s.split(/\s+/).map(t => t.trim()).filter(Boolean);
}
function lineToTags(s: string): string[] {
  return s.split(',').map(t => t.trim()).filter(Boolean);
}

const STOCKFISH_THREADS = 1;
const STOCKFISH_HASH_MB = 1024;

const LABEL_COL = 200;
const contentShellStyle: React.CSSProperties = { width: '100%', maxWidth: 'none', margin: '0 auto' };
const ARCHIVE_TAG = 'Archived';

const clampInt = (v: number, min: number, max?: number) => {
  if (!Number.isFinite(v)) return min;
  v = Math.floor(v);
  if (v < min) v = min;
  if (typeof max === 'number' && v > max) v = max;
  return v;
};

const withArchiveTag = (tags?: string[]) => {
  const set = new Set<string>();
  if (Array.isArray(tags)) {
    for (const t of tags) {
      const clean = typeof t === 'string' ? t.trim() : '';
      if (clean) set.add(clean);
    }
  }
  set.add(ARCHIVE_TAG);
  return Array.from(set);
};

function describeExistingCard(card: Card) {
  const { moveSequence, fen, answer, otherAnswers, eval: evaluation, creationCriteria } = card.fields;
  return creationCriteria || {
    fallback: true,
    fieldsSummary: { moveSequence, fen, answer, otherAnswers, eval: evaluation },
  };
}

type InputKind = 'moves' | 'pgn' | 'board';
type StockfishInput =
  | { kind: 'moves' | 'pgn'; text: string }
  | { kind: 'board'; line: Move[] };
type SanParseResult = { ok: true; chess: Chess } | { ok: false; reason: string };
const INPUT_LABELS = { moves: 'Moves', pgn: 'PGN', board: 'Board' };
const MOVES_HINT = 'Enter moves in SAN separated by spaces (e.g., "e4 e5 Nf3").';
const PGN_HINT = 'Enter a PGN such as "1. e4 e5 2. Nf3 Nc6".';

function parseMovesInput(raw: string): SanParseResult {
  const trimmed = raw.trim();
  if (/^(?:\[|\d+\.)/.test(trimmed)) return parsePgnInput(raw);
  const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
  if (!tokens.length) {
    return { ok: false, reason: MOVES_HINT };
  }
  const chess = new Chess();
  for (const token of tokens) {
    try {
      chess.move(token);
    } catch {
      return { ok: false, reason: `Invalid move "${token}" at move ${describeMove(chess)}. ${MOVES_HINT}` };
    }
  }
  return { ok: true, chess };
}

function describeMove(chess: Chess): string {
  return `${chess.moveNumber()} (${chess.turn() === 'w' ? 'White' : 'Black'})`;
}

function formatPgn(line: Move[]): string {
  if (!line.length) return '';
  const movetext = line.map((move, index) =>
    index % 2 === 0 ? `${index / 2 + 1}. ${move.san}` : move.san,
  );
  return `${movetext.join(' ')} *`;
}

function parsePgnInput(raw: string): SanParseResult {
  if (!raw.trim()) {
    return { ok: false, reason: PGN_HINT };
  }
  const chess = new Chess();
  try {
    chess.loadPgn(raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'));
  } catch (error) {
    const parserError = error as Error & { location?: { start?: { line: number; column: number } } };
    const location = parserError.location?.start;
    if (location) {
      return { ok: false, reason: `Invalid PGN at line ${location.line}, column ${location.column}: ${parserError.message}` };
    }
    const move = /^Invalid move in PGN: (.*)$/.exec(parserError.message)?.[1];
    if (move) {
      return { ok: false, reason: `Invalid PGN at move ${describeMove(chess)}: "${move}" is illegal in this position.` };
    }
    return { ok: false, reason: `Invalid PGN: ${parserError.message}` };
  }

  const headers = Object.entries(chess.getHeaders());
  const [, startFen] = headers.find(([name]) => name.toLowerCase() === 'fen') ?? [];
  if (startFen && new Chess(startFen).fen() !== START_FEN) {
    return { ok: false, reason: 'Stockfish Assisted requires a PGN that starts from the standard chess position. This PGN uses a custom FEN.' };
  }
  if (!chess.history().length) {
    return { ok: false, reason: `Invalid PGN: No moves found. ${PGN_HINT}` };
  }
  return { ok: true, chess };
}

function readMoveLine(input: StockfishInput, allowEmptyText = false):
  { ok: true; line: Move[] } | { ok: false; reason: string } {
  if (input.kind === 'board') return { ok: true, line: input.line };
  if (allowEmptyText && !input.text.trim()) return { ok: true, line: [] };
  const parsed = input.kind === 'moves' ? parseMovesInput(input.text) : parsePgnInput(input.text);
  return parsed.ok ? { ok: true, line: parsed.chess.history({ verbose: true }) } : parsed;
}

export default function ManualAddPage() {
  const navigate = useNavigate();
  useBackKeybind(() => navigate(-1), true);
  const { binds } = useKeybinds();
  const backKeys = formatActionKeys(binds, 'app.back');

  const { settings } = useSettings();

  const [mode, setMode] = useState<'stockfish' | 'full'>('stockfish');

  // --- Stockfish Assisted ---
  const [input, setInput] = useState<StockfishInput>({ kind: 'moves', text: '' });
  const [addCard, setAddCard] = useState(true);

  const [acc, setAcc] = useState<number>(Number(settings.otherAnswersAcceptance ?? 0.2));
  const [moac, setMoac] = useState<number>(Number(settings.maxOtherAnswerCount ?? 4));
  const [depth, setDepth] = useState<number>(Number(settings.stockfishDepth ?? 25));

  const { active, waiting, results } = useStockfishQueue();
  const [err, setErr] = useState<string | null>(null);

  // Duplicate-prompt state + UX
  const [manualDupPrompt, setManualDupPrompt] = useState<null | {
    existingCard: Card;
    existingDetails: any;
    candidateDetails: any;
    newCard: Card;
    candidateCard: Card;
  }>(null);
  const stockfishDuplicate = active?.existingCard;
  const activeConfig = active?.job.args.config;
  const dupPrompt = manualDupPrompt ?? (stockfishDuplicate ? {
    existingDetails: describeExistingCard(stockfishDuplicate),
    candidateDetails: {
      input: { movesSAN: active.job.args.movesSAN, pgn: active.job.args.pgn || '', fen: active.job.reviewFen },
      configUsed: { ...activeConfig, multipv: 1 + Math.max(0, activeConfig?.maxOtherAnswerCount ?? 0) },
    },
  } : null);
  const [dupKeepMenuOpen, setDupKeepMenuOpen] = useState(false);
  const dupKeepMenuRef = useRef<HTMLDivElement | null>(null);
  const [manualDupWorking, setManualDupWorking] = useState(false);
  const dupWorking = manualDupPrompt ? manualDupWorking : !!stockfishDuplicate && active.phase !== 'duplicate';
  const showDuplicate = !!dupPrompt;
  const [dupErr, setDupErr] = useState<string | null>(null);
  useEffect(() => {
    if (!dupKeepMenuOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (!dupKeepMenuRef.current) return;
      const target = e.target as Node | null;
      if (target && dupKeepMenuRef.current.contains(target)) return;
      setDupKeepMenuOpen(false);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDupKeepMenuOpen(false);
    };
    window.addEventListener('mousedown', handleClick);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('mousedown', handleClick);
      window.removeEventListener('keydown', handleKey);
    };
  }, [dupKeepMenuOpen]);
  useEffect(() => { if (!showDuplicate) setDupKeepMenuOpen(false); }, [showDuplicate]);

  // --- Full Manual Add ---
  const blankManual: ManualDraft = useMemo(
    () => ({
      id: newId(),
      deck: 'openings',
      tags: '',
      due: 'new',
      fields: {
        moveSequence: '',
        fen: '',
        answer: '',
        answerFen: '',
        evalKind: 'cp',
        evalValue: '',
        evalDepth: '',
        exampleLine: '',
        otherAnswers: '',
        siblingAnswers: '',
        depth: '',
        parent: '',
      },
    }),
    []
  );
  const [draft, setDraft] = useState<ManualDraft>(blankManual);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  function updateInput(next: StockfishInput) {
    setInput(next);
    setErr(null);
  }

  function handleInputKindChange(next: InputKind) {
    if (next === input.kind) return;
    const parsed = readMoveLine(input, true);
    if (!parsed.ok) {
      setErr(`Could not convert ${INPUT_LABELS[input.kind]} to ${INPUT_LABELS[next]}. ${parsed.reason}`);
      return;
    }

    const { line } = parsed;
    if (next === 'board') updateInput({ kind: next, line });
    else updateInput({ kind: next, text: next === 'pgn' ? formatPgn(line) : line.map(move => move.san).join(' ') });
  }

  // Ctrl+S runs the current action.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.key?.toLowerCase() === 's') {
        e.preventDefault();
        if (showDuplicate || saving) return;
        if (mode === 'stockfish') {
          queueStockfish();
        } else {
          void handleManualSave();
        }
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true } as any);
  }, [mode, saving, input, addCard, acc, moac, depth, draft, showDuplicate]);

  const goBack = () => navigate(-1);

  // Steppers (match Settings UI)
  const acceptanceStr = acc.toFixed(2);
  const STEP_ACC = 0.01;
  const incAcc = () => setAcc(Number((acc + STEP_ACC).toFixed(2)));
  const decAcc = () => setAcc(Number((acc - STEP_ACC).toFixed(2)));
  const onAccKeyDown: React.KeyboardEventHandler<HTMLInputElement> = (e) => {
    if (e.key === 'ArrowUp') { e.preventDefault(); incAcc(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); decAcc(); }
  };
  const onAccBlur: React.FocusEventHandler<HTMLInputElement> = (e) => {
    const num = parseFloat(e.currentTarget.value);
    const rounded = Number.isFinite(num) ? Math.round(num * 100) / 100 : acc;
    setAcc(rounded < 0 ? 0 : rounded);
  };

  const incMoac = () => setMoac(clampInt(moac + 1, 0, 50));
  const decMoac = () => setMoac(clampInt(moac - 1, 0, 50));
  const onMoacKeyDown: React.KeyboardEventHandler<HTMLInputElement> = (e) => {
    if (e.key === 'ArrowUp') { e.preventDefault(); incMoac(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); decMoac(); }
  };
  const onMoacBlur: React.FocusEventHandler<HTMLInputElement> = (e) => {
    const v = parseInt(e.currentTarget.value, 10);
    setMoac(clampInt(Number.isFinite(v) ? v : moac, 0, 50));
  };

  const incDepth = () => setDepth(clampInt(depth + 1, 1, 99));
  const decDepth = () => setDepth(clampInt(depth - 1, 1, 99));
  const onDepthKeyDown: React.KeyboardEventHandler<HTMLInputElement> = (e) => {
    if (e.key === 'ArrowUp') { e.preventDefault(); incDepth(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); decDepth(); }
  };
  const onDepthBlur: React.FocusEventHandler<HTMLInputElement> = (e) => {
    const v = parseInt(e.currentTarget.value, 10);
    setDepth(clampInt(Number.isFinite(v) ? v : depth, 1, 99));
  };

  function queueStockfish() {
    setErr(null);
    setSaved(false);
    const conflict = getAddConflict('manual');
    if (conflict) { setErr(conflict); return; }

    const review = readMoveLine(input);
    if (!review.ok) { setErr(review.reason); return; }
    const { line } = review;
    const sans = line.map(move => move.san);
    const fen = line[line.length - 1]?.after ?? START_FEN;

    if (!window.cardgen?.makeCard) {
      setErr('Backend not available: window.cardgen.makeCard missing.');
      return;
    }

    const queued = enqueueStockfishJob({
      moveSequence: sans.join(' '),
      reviewFen: fenKey(fen),
      args: {
        movesSAN: sans,
        ...(input.kind === 'pgn' ? { pgn: input.text.trim() } : {}),
        saveCard: addCard,
        duplicateStrategy: 'skip',
        config: {
          otherAnswersAcceptance: acc,
          maxOtherAnswerCount: moac,
          depth,
          threads: STOCKFISH_THREADS,
          hash: STOCKFISH_HASH_MB,
        },
      },
    });
    if (!queued) setErr(getAddConflict('manual'));
  }

  const setRoot = (patch: Partial<ManualDraft>) => {
    setDraft(prev => ({ ...prev, ...patch }));
    setSaved(false);
  };
  const setField = <K extends keyof ManualDraft['fields']>(key: K, value: string) => {
    setDraft(prev => ({ ...prev, fields: { ...prev.fields, [key]: value } }));
    setSaved(false);
  };

  async function handleManualSave() {
    setErr(null);
    setSaved(false);
    const conflict = getAddConflict('manual');
    if (conflict) { setErr(conflict); return; }

    const depthNum = (() => {
      const raw = (draft.fields.depth ?? '').trim();
      const n = Number(raw);
      return Number.isFinite(n) ? n : 0;
    })();

    const evalField =
      draft.fields.evalValue !== ''
        ? {
            kind: draft.fields.evalKind,
            value: Number(draft.fields.evalValue),
            ...(draft.fields.evalDepth !== '' ? { depth: Number(draft.fields.evalDepth) } : {}),
          }
        : undefined;

    const card: Card = {
      id: draft.id,
      deck: draft.deck,
      tags: lineToTags(draft.tags),
      fields: {
        moveSequence: draft.fields.moveSequence,
        fen: fenKey(draft.fields.fen),
        answer: draft.fields.answer,
        answerFen: draft.fields.answerFen ? fenKey(draft.fields.answerFen) : undefined,
        eval: evalField as any,
        exampleLine: lineToArr(draft.fields.exampleLine),
        otherAnswers: lineToArr(draft.fields.otherAnswers),
        depth: depthNum,
        parent: draft.fields.parent || undefined,
      },
      ...(draft.due === '' ? {} : { due: draft.due as any }),
    };

    const cardsApi = window.cards;
    if (!cardsApi?.create) {
      setErr('Backend not available: window.cards.create missing.');
      return;
    }
    const release = reserveAdd('manual');
    if (!release) { setErr(getAddConflict('manual')); return; }
    setSaving(true);
    try {
      const arr = await cardsApi.readAll?.().catch(() => []);
      const dup = Array.isArray(arr) ? arr.find(c => c?.deck === card.deck && (c?.fields?.moveSequence || '') === (card.fields.moveSequence || '')) : undefined;
      if (dup) {
        const candidateDetails = {
          input: { manual: true },
          fieldsSummary: card.fields,
        };
        setDupErr(null);
        setManualDupPrompt({
          existingCard: dup,
          existingDetails: describeExistingCard(dup),
          candidateDetails,
          newCard: { ...card, id: dup.id, fields: { ...card.fields } },
          candidateCard: { ...card, fields: { ...card.fields } },
        });
        return; // wait for user choice
      }
      const ok = await cardsApi.create(normalizeCardFens(card));
      if (!ok) throw new Error('Write failed');
      setSaved(true);
      setRoot({ id: newId() }); // keep the form but refresh ID
    } catch (e: any) {
      setErr(e?.message || 'Failed to save card');
    } finally {
      release();
      setSaving(false);
    }
  }

  function dismissDuplicate() {
    setDupKeepMenuOpen(false);
    if (manualDupPrompt) setManualDupPrompt(null);
    else resolveStockfishDuplicate('skip');
  }

  async function handleKeepBoth(archiveTarget: 'existing' | 'new') {
    setDupKeepMenuOpen(false);
    if (!manualDupPrompt) {
      resolveStockfishDuplicate(archiveTarget === 'existing' ? 'archive-existing' : 'archive-new');
      return;
    }
    const release = reserveAdd('manual');
    if (!release) { setDupErr(getAddConflict('manual')); return; }
    setDupErr(null);
    setManualDupWorking(true);
    try {
      const cardsApi = window.cards;
      if (!cardsApi?.create) throw new Error('Backend not available: window.cards.create missing.');
      const candidate = manualDupPrompt.candidateCard;
      const newCard: Card = {
        ...candidate,
        id: candidate.id || newId(),
        tags: archiveTarget === 'new' ? withArchiveTag(candidate.tags) : [...(candidate.tags ?? [])],
      };
      if (!await cardsApi.create(newCard)) throw new Error('Failed to create duplicate card.');
      if (archiveTarget === 'existing') {
        const existing = manualDupPrompt.existingCard;
        const archivedExisting = { ...existing, tags: withArchiveTag(existing.tags) };
        if (!await cardsApi.update?.(archivedExisting)) throw new Error('Created new card but failed to archive existing.');
      }
      setRoot({ id: newId() });
      setSaved(true);
      setManualDupPrompt(null);
    } catch (error) {
      setDupErr(error instanceof Error ? error.message : 'Failed to keep both cards.');
    } finally {
      release();
      setManualDupWorking(false);
    }
  }

  async function confirmOverwrite() {
    if (!manualDupPrompt) {
      resolveStockfishDuplicate('overwrite');
      return;
    }
    const release = reserveAdd('manual');
    if (!release) { setDupErr(getAddConflict('manual')); return; }
    setDupErr(null);
    setManualDupWorking(true);
    try {
      if (!await window.cards?.update(manualDupPrompt.newCard)) throw new Error('Failed to overwrite card.');
      setRoot({ id: newId() });
      setSaved(true);
      setManualDupPrompt(null);
    } catch (error) {
      setDupErr(error instanceof Error ? error.message : 'Failed to overwrite card.');
    } finally {
      release();
      setManualDupWorking(false);
    }
  }

  return (
    <div className="container">
      <div className="card grid" style={{ gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center,', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>Manual Add</h2>
          <div style={{ display: 'flex', gap: 8 }}>
            {saved && <div className="sub" aria-live="polite">Saved</div>}
            {mode === 'full' && (
              <button type="button" className="button" onClick={handleManualSave} disabled={saving} title="Create (Ctrl+S)">
                {saving ? 'Creating…' : 'Create'}
              </button>
            )}
            {mode === 'stockfish' && (
              <>
                <button type="button" className="button" onClick={queueStockfish} title={addCard ? 'Create (Ctrl+S)' : 'Analyze (Ctrl+S)'}>
                  {addCard ? 'Create' : 'Analyze'}
                </button>
                {(active?.phase === 'analyzing' || active?.phase === 'cancelling') && (
                  <button type="button" className="button secondary" onClick={cancelStockfishJob} disabled={active.phase === 'cancelling'} title="Cancel current job">Cancel</button>
                )}
              </>
            )}
            <button type="button" className="button secondary" onClick={goBack} title={`Back${backKeys ? ` (${backKeys})` : ''}`}>Back</button>
          </div>
        </div>

        {/* Mode selector */}
        <div style={contentShellStyle}>
          <div className="row" style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <input
                type="radio"
                checked={mode === 'stockfish'}
                onChange={() => setMode('stockfish')}
              />
              Stockfish Assisted
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <input
                type="radio"
                checked={mode === 'full'}
                onChange={() => setMode('full')}
              />
              Full Manual Add
            </label>
          </div>
        </div>

        {mode === 'stockfish' ? (
          <div style={contentShellStyle}>
            <div className="row">
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} title="Turn off to run Stockfish and print the analysis to the terminal.">
                <input type="checkbox" checked={addCard} onChange={e => setAddCard(e.currentTarget.checked)} />
                Add card to deck
              </label>
            </div>

            {/* Input kind */}
            <div className="row" style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
              <label htmlFor="manual-add-input">Input</label>
              <select
                id="manual-add-input"
                value={input.kind}
                onChange={e => handleInputKindChange(e.currentTarget.value as InputKind)}
                style={{ background: '#fff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 10px' }}
              >
                <option value="moves">Moves</option>
                <option value="pgn">PGN</option>
                <option value="board">Board</option>
              </select>
            </div>

            {input.kind === 'board' ? (
              <BoardMoveInput moves={input.line} onChange={line => updateInput({ kind: 'board', line })} />
            ) : (
              <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12, alignItems: 'center' }}>
                <label htmlFor="manual-add-movetext">{INPUT_LABELS[input.kind]}</label>
                <textarea
                  id="manual-add-movetext"
                  rows={input.kind === 'moves' ? 2 : 4}
                  value={input.text}
                  onChange={e => updateInput({ kind: input.kind, text: e.currentTarget.value })}
                  placeholder={input.kind === 'moves' ? 'e4 e5 Nf3' : '1. e4 e5 2. Nf3 Nc6 ...'}
                  style={{ background: '#fff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
                />
              </div>
            )}
            {/* Card Creation (defaults from Settings) */}
            <div style={{ fontWeight: 600, fontSize: 18, opacity: 0.95, marginTop: 6 }}>Card Creation</div>

            {/* Other Answers Acceptance */}
            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px auto`, gap: 12, alignItems: 'center' }}>
              <div>Other Answers Acceptance</div>
              <div className="num-wrap">
                <input
                  className="num-accept no-native-spin"
                  type="text"
                  inputMode="decimal"
                  value={acceptanceStr}
                  onChange={e => {
                    const num = parseFloat(e.currentTarget.value);
                    if (Number.isFinite(num)) setAcc(num);
                  }}
                  onKeyDown={onAccKeyDown}
                  onBlur={onAccBlur}
                  style={{
                    backgroundColor: '#ffffff',
                    color: '#000000',
                    border: '1px solid var(--border-strong)',
                    borderRadius: 8,
                    padding: '6px 8px',
                    width: 60,
                    minWidth: 'unset',
                    maxWidth: 60,
                    display: 'inline-block',
                    textAlign: 'right',
                    fontFamily:
                      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
                  }}
                  title="Accept other answers within this pawn value of the best move (e.g., 0.20 = 20 centipawns)."
                />
                <div className="num-stepper" aria-hidden="false">
                  <button type="button" className="step up" onClick={incAcc} title="Increase by 0.01" aria-label="Increase">▲</button>
                  <button type="button" className="step down" onClick={decAcc} title="Decrease by 0.01" aria-label="Decrease">▼</button>
                </div>
              </div>
            </div>

            {/* Max Other Answer Count */}
            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px auto`, gap: 12, alignItems: 'center' }}>
              <div>Max Other Answer Count</div>
              <div className="num-wrap">
                <input
                  className="no-native-spin"
                  type="text"
                  inputMode="numeric"
                  value={String(moac)}
                  onChange={e => {
                    const v = parseInt(e.currentTarget.value, 10);
                    if (Number.isFinite(v)) setMoac(v);
                  }}
                  onKeyDown={onMoacKeyDown}
                  onBlur={onMoacBlur}
                  style={{
                    backgroundColor: '#ffffff',
                    color: '#000000',
                    border: '1px solid var(--border-strong)',
                    borderRadius: 8,
                    padding: '6px 8px',
                    width: 70,
                    minWidth: 'unset',
                    maxWidth: 80,
                    display: 'inline-block',
                    textAlign: 'right',
                    fontFamily:
                      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
                  }}
                  title="Number of alternative moves to consider; script uses MultiPV = 1 + this."
                />
                <div className="num-stepper" aria-hidden="false">
                  <button type="button" className="step up" onClick={incMoac} title="Increase by 1" aria-label="Increase">▲</button>
                  <button type="button" className="step down" onClick={decMoac} title="Decrease by 1" aria-label="Decrease">▼</button>
                </div>
              </div>
            </div>

            {/* Engine Depth */}
            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px auto`, gap: 12, alignItems: 'center' }}>
              <div>Engine Depth</div>
              <div className="num-wrap">
                <input
                  className="no-native-spin"
                  type="text"
                  inputMode="numeric"
                  value={String(depth)}
                  onChange={e => {
                    const v = parseInt(e.currentTarget.value, 10);
                    if (Number.isFinite(v)) setDepth(v);
                  }}
                  onKeyDown={onDepthKeyDown}
                  onBlur={onDepthBlur}
                  style={{
                    backgroundColor: '#ffffff',
                    color: '#000000',
                    border: '1px solid var(--border-strong)',
                    borderRadius: 8,
                    padding: '6px 8px',
                    width: 70,
                    minWidth: 'unset',
                    maxWidth: 80,
                    display: 'inline-block',
                    textAlign: 'right',
                    fontFamily:
                      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
                  }}
                  title="Engine depth (higher = stronger and slower)."
                />
                <div className="num-stepper" aria-hidden="false">
                  <button type="button" className="step up" onClick={incDepth} title="Increase by 1" aria-label="Increase">▲</button>
                  <button type="button" className="step down" onClick={decDepth} title="Decrease by 1" aria-label="Decrease">▼</button>
                </div>
              </div>
            </div>

          </div>
        ) : (
          <div style={contentShellStyle}>
            {/* FULL MANUAL ADD */}
            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12, alignItems: 'center' }}>
              <div>ID</div>
              <input
                type="text"
                value={draft.id}
                readOnly
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
                title="New unique id is pre-filled"
              />
            </div>

            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12, alignItems: 'center' }}>
              <div>Deck</div>
              <input
                type="text"
                value={draft.deck}
                onChange={e => setRoot({ deck: e.currentTarget.value })}
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
              />
            </div>

            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12, alignItems: 'center' }}>
              <div>Tags</div>
              <input
                type="text"
                value={draft.tags}
                onChange={e => setRoot({ tags: e.currentTarget.value })}
                placeholder="comma,separated,tags"
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
              />
            </div>

            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12, alignItems: 'center' }}>
              <div>Due</div>
              <input
                type="text"
                value={draft.due}
                onChange={e => setRoot({ due: e.currentTarget.value })}
                placeholder='new or 2025-01-01T00:00:00.000Z'
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
              />
            </div>

            <div style={{ fontWeight: 600, fontSize: 18, opacity: 0.95, marginTop: 6 }}>Fields</div>

            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12 }}>
              <div>Move Sequence (PGN)</div>
              <textarea
                rows={3}
                value={draft.fields.moveSequence}
                onChange={e => setField('moveSequence', e.currentTarget.value)}
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
              />
            </div>

            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12, alignItems: 'center' }}>
              <div>Review FEN</div>
              <input
                type="text"
                value={draft.fields.fen}
                onChange={e => setField('fen', e.currentTarget.value)}
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
              />
            </div>

            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12, alignItems: 'center' }}>
              <div>Answer (SAN)</div>
              <input
                type="text"
                value={draft.fields.answer}
                onChange={e => setField('answer', e.currentTarget.value)}
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
              />
            </div>

            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12, alignItems: 'center' }}>
              <div>Answer FEN</div>
              <input
                type="text"
                value={draft.fields.answerFen}
                onChange={e => setField('answerFen', e.currentTarget.value)}
                placeholder="optional"
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
              />
            </div>

            {/* Eval */}
            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr 1fr 1fr`, gap: 12, alignItems: 'center' }}>
              <div>Eval</div>
              <select
                value={draft.fields.evalKind}
                onChange={e => setField('evalKind', e.currentTarget.value as EvalKind)}
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
              >
                <option value="cp">cp</option>
                <option value="mate">mate</option>
              </select>
              <input
                type="text"
                inputMode="numeric"
                value={draft.fields.evalValue}
                onChange={e => setField('evalValue', e.currentTarget.value)}
                placeholder="value"
                style={{
                  background: '#ffffff',
                  color: '#000',
                  border: '1px solid var(--border-strong)',
                  borderRadius: 8,
                  padding: '6px 8px',
                  width: 90,
                  minWidth: 90,
                  justifySelf: 'start'
                }}
              />
              <input
                type="text"
                inputMode="numeric"
                value={draft.fields.evalDepth}
                onChange={e => setField('evalDepth', e.currentTarget.value)}
                placeholder="depth"
                style={{
                  background: '#ffffff',
                  color: '#000',
                  border: '1px solid var(--border-strong)',
                  borderRadius: 8,
                  padding: '6px 8px',
                  width: 70,
                  minWidth: 70,
                  justifySelf: 'start'
                }}
              />
            </div>

            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12 }}>
              <div>Example Line (SAN)</div>
              <textarea
                rows={2}
                value={draft.fields.exampleLine}
                onChange={e => setField('exampleLine', e.currentTarget.value)}
                placeholder="e4 e5 Nf3 Nc6 ..."
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
              />
            </div>

            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12 }}>
              <div>Other Answers (SAN)</div>
              <textarea
                rows={2}
                value={draft.fields.otherAnswers}
                onChange={e => setField('otherAnswers', e.currentTarget.value)}
                placeholder="Nf3 c4 g3"
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
              />
            </div>

            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12 }}>
              <div>Sibling Answers (SAN)</div>
              <textarea
                rows={2}
                value={draft.fields.siblingAnswers}
                onChange={e => setField('siblingAnswers', e.currentTarget.value)}
                placeholder="moves treated equivalent to best"
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
              />
            </div>

            <div style={{ fontWeight: 600, fontSize: 18, opacity: 0.95, marginTop: 6 }}>
              Lineage
            </div>

            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12, alignItems: 'center' }}>
              <div>depth</div>
              <input
                type="text"
                inputMode="numeric"
                value={draft.fields.depth}
                onChange={e => setField('depth', e.currentTarget.value)}
                placeholder="required int (move number)"
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
              />
            </div>

            <div className="row" style={{ display: 'grid', gridTemplateColumns: `${LABEL_COL}px 1fr`, gap: 12, alignItems: 'center' }}>
              <div>parent</div>
              <input
                type="text"
                value={draft.fields.parent}
                onChange={e => setField('parent', e.currentTarget.value)}
                placeholder="optional (card id)"
                style={{ background: '#ffffff', color: '#000', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '6px 8px' }}
              />
            </div>

            {err && <div role="alert" className="sub" style={{ color: 'var(--danger, #ff6b6b)' }}>{err}</div>}
          </div>
        )}

        {(mode === 'stockfish' || active) && (
          <div className="sub" style={{ display: 'grid', gap: 6, overflowWrap: 'anywhere' }}>
            {active && (
              <div role="status">
                <strong>{STOCKFISH_STATUS[active.phase]}</strong> {active.job.moveSequence || '(start position)'}
                {waiting > 0 && <> · {waiting} queued</>}
              </div>
            )}
            {mode === 'stockfish' && err && <div role="alert" style={{ color: 'var(--danger, #ff6b6b)', whiteSpace: 'pre-wrap' }}>{err}</div>}
            <div role="log" aria-label="Stockfish results">
              {results.map(result => 'summary' in result ? (
                <div key={result.id}>
                  {result.cardId
                    ? <Link to={`/collection?${new URLSearchParams({ card: result.cardId })}`} style={{ color: 'var(--accent)', textDecoration: 'underline' }}>Card Created</Link>
                    : <strong>Eval Completed</strong>}
                  {' · '}<strong>Move Sequence</strong> {result.summary.moveSequence || '(start position)'}
                  {' · '}<strong>Answer</strong> {result.summary.answer || '(none)'}
                  {' · '}<strong>Eval (side to move)</strong> {result.summary.evalDisplay}
                  {result.warning && <> · {result.warning}</>}
                </div>
              ) : (
                <div key={result.id} style={{ color: result.failed ? 'var(--danger, #ff6b6b)' : undefined }}>
                  <strong>{result.failed ? 'Failed' : result.message}</strong>
                  {' · '}<strong>Move Sequence</strong> {result.moveSequence || '(start position)'}
                  {result.failed && <> · {result.message}</>}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Duplicate overwrite prompt */}
      {dupPrompt && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, overflow: 'auto', padding: 16 }}
          role="dialog"
          aria-modal="true"
          aria-label="Overwrite existing card confirmation"
        >
          <div style={{ background: '#fff', color: '#000', borderRadius: 8, width: 'min(900px, 92vw)', maxHeight: '90vh', overflow: 'visible', boxShadow: '0 10px 24px rgba(0,0,0,0.25)', padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h3 style={{ margin: 0 }}>A card already exists for this PGN. Overwrite?</h3>
              <button type="button" className="button secondary" onClick={dismissDuplicate} disabled={dupWorking}>Close</button>
            </div>
            <div style={{ flex: 1, overflow: 'auto' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div>
                  <div style={{ fontWeight: 600, marginBottom: 6 }}>Existing</div>
                  <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', background: '#f7f7f7', border: '1px solid #ddd', borderRadius: 6, padding: 8 }}>
{JSON.stringify(dupPrompt.existingDetails, null, 2)}
                  </pre>
                </div>
                <div>
                  <div style={{ fontWeight: 600, marginBottom: 6 }}>New</div>
                  <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', background: '#f7f7f7', border: '1px solid #ddd', borderRadius: 6, padding: 8 }}>
{JSON.stringify(dupPrompt.candidateDetails, null, 2)}
                  </pre>
                </div>
              </div>
              {manualDupPrompt && dupErr && (
                <div className="sub" style={{ color: 'var(--danger, #d33)', marginTop: 8 }} aria-live="polite">{dupErr}</div>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', alignItems: 'center', position: 'relative' }}>
              <button
                type="button"
                className="button secondary"
                onClick={dupWorking ? cancelStockfishJob : dismissDuplicate}
                disabled={dupWorking && (!!manualDupPrompt || active?.phase !== 'analyzing')}
              >
                Cancel
              </button>
              {!dupWorking && (
                <>
                  <div ref={dupKeepMenuRef} style={{ position: 'relative' }}>
                    <button type="button" className="button secondary" onClick={() => setDupKeepMenuOpen(prev => !prev)} disabled={dupWorking}>
                      <span>Keep Both</span>
                      <span style={{ fontSize: 12, opacity: 0.8 }}>▾</span>
                    </button>
                    {dupKeepMenuOpen && (
                      <div style={{ position: 'absolute', right: 0, top: 'calc(100% + 6px)', background: 'var(--panel)', border: '1px solid var(--border-strong)', borderRadius: 8, minWidth: 220, maxHeight: '40vh', overflowY: 'auto', boxShadow: '0 6px 16px rgba(0,0,0,0.25)', padding: 6, zIndex: 5 }}>
                        <button
                          type="button"
                          onClick={() => handleKeepBoth('existing')}
                          style={{ display: 'block', width: '100%', textAlign: 'left', border: 'none', background: 'transparent', color: 'inherit', padding: '8px 10px', borderRadius: 6, cursor: 'pointer' }}
                          disabled={dupWorking}
                        >
                          <div style={{ fontWeight: 600 }}>Archive original</div>
                          <div className="sub" style={{ marginTop: 2 }}>Keep both cards and archive the existing one</div>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleKeepBoth('new')}
                          style={{ display: 'block', width: '100%', textAlign: 'left', border: 'none', background: 'transparent', color: 'inherit', padding: '8px 10px', borderRadius: 6, cursor: 'pointer', marginTop: 6 }}
                          disabled={dupWorking}
                        >
                          <div style={{ fontWeight: 600 }}>Archive new</div>
                          <div className="sub" style={{ marginTop: 2 }}>Create the new card archived and keep the original active</div>
                        </button>
                      </div>
                    )}
                  </div>
                  <button type="button" className="button" onClick={confirmOverwrite} disabled={dupWorking}>
                    Overwrite
                  </button>
                </>
              )}
              {dupWorking && (
                <button type="button" className="button" disabled>
                  Creating Card...
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
