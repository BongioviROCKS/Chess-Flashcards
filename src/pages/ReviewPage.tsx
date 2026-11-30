import { useParams, useNavigate, Link } from 'react-router-dom';
import { getDeckById, getDeckPath } from '../decks';
import { getCard, getCardDue, setCardAnswer } from '../data/cardStore';
import { getAnswerOptions } from '../data/cardAnswers';
import { planQueueForDeck } from '../state/deckLimits';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useKeybinds, KeyAction } from '../context/KeybindsProvider';
import BoardPlayer from '../components/BoardPlayer';
import { Chess } from 'chess.js';
import { useSettings } from '../state/settings';
import { useReviewKeybinds } from '../hooks/useReviewKeybinds';
import { pushReviewUndoStep, undoLast, canUndo } from '../state/reviewHistory';
import { schedule, getMeta, restore as restoreSchedule } from '../state/scheduler';
import { useBackKeybind } from '../hooks/useBackKeybind';
import { ensureFullFen, fenKey, START_FEN } from '../utils/fen';

function pgnToSanArray(pgn: string): string[] {
  if (!pgn?.trim()) return [];
  return pgn
    .replace(/\{[^}]*\}/g, '')
    .replace(/\$\d+/g, '')
    .replace(/\d+\.(\.\.)?/g, '')
    .replace(/\b(1-0|0-1|1\/2-1\/2|\*)\b/g, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function sideToMoveFromFen(fen?: string): 'w' | 'b' {
  if (!fen) return 'w';
  const parts = fen.split(' ');
  return (parts[1] as 'w' | 'b') || 'w';
}

/** White-centric eval: + => White advantage, - => Black advantage (cp & mate) */
function formatEvalWhiteCentric(
  e?: { kind: 'cp' | 'mate'; value: number; depth?: number },
  fen?: string
) {
  if (!e) return '';
  const stm = sideToMoveFromFen(fen);
  const signAdjust = stm === 'w' ? 1 : -1;

  if (e.kind === 'mate') {
    const val = e.value * signAdjust;
    const sgn = val >= 0 ? '+' : '-';
    return `${sgn}M${Math.abs(val)}`;
  } else {
    const pawns = (e.value * signAdjust) / 100;
    const abs = Math.abs(pawns);
    const shown = abs >= 1 ? pawns.toFixed(1) : pawns.toFixed(2);
    const sgn = pawns >= 0 ? '+' : '';
    return `${sgn}${shown}`;
  }
}

function isBlackDeckId(deckId?: string) {
  if (!deckId) return false;
  const id = deckId.toLowerCase();
  return id === 'black' || id.startsWith('black-');
}

type LastMove = { from: string; to: string; san: string } | null;
type ReviewSide =
  | { kind: 'front' }
  | { kind: 'picker'; saving?: boolean; error?: string }
  | { kind: 'back'; shownAt: number };

export default function ReviewPage() {
  const { deckId } = useParams<{ deckId: string }>();
  const navigate = useNavigate();
  const deck = getDeckById(deckId);

  const { settings } = useSettings();
  const { binds } = useKeybinds();

  const [queueIds, setQueueIds] = useState<string[]>(() => (deckId ? planQueueForDeck(deckId).ids : []));
  const [side, setSide] = useState<ReviewSide>({ kind: 'front' });
  const [flipped, setFlipped] = useState(false);
  const current = getCard(queueIds[0]);
  const hasAnswer = !!current?.fields.answer?.trim();
  const canSetAnswer = !!current && (!hasAnswer || (current.due === 'new' && !getMeta(current.id)?.reps));
  const pickerOpen = side.kind === 'picker';
  const showBack = side.kind === 'back';
  const savingAnswer = pickerOpen && side.saving;
  const answerOptions = current && pickerOpen ? getAnswerOptions(current.fields) : [];
  const pickerRef = useRef<HTMLDivElement>(null);
  const setAnswerButtonRef = useRef<HTMLButtonElement>(null);

  const deckPathParts = useMemo(() => {
    const idFor = current?.deck || deckId || null;
    return getDeckPath(idFor || undefined);
  }, [current, deckId]);
  const title = useMemo(() => (deckPathParts.length ? deckPathParts[deckPathParts.length - 1].name : (deck ? deck.name : deckId)), [deckPathParts, deck, deckId]);

  useEffect(() => {
    setQueueIds(deckId ? planQueueForDeck(deckId).ids : []);
    setSide({ kind: 'front' });
  }, [deckId]);

  useEffect(() => {
    if (pickerOpen) pickerRef.current?.focus();
  }, [pickerOpen]);

  // Orientation based on the *card* deck (so Openings mixes flip per card)
  const orientation: 'white' | 'black' = useMemo(() => {
    if (!current) return 'white';
    const base: 'white' | 'black' = isBlackDeckId(current.deck) ? 'black' : 'white';
    if (!flipped) return base;
    return base === 'white' ? 'black' : 'white';
  }, [current, flipped]);

  // Build FRONT start behavior from settings
  const frontStartAt: 'first' | 'last' = settings.frontStartAtReview ? 'last' : 'first';

  // Build BACK frames & lastMoves
  const backFramesInfo = useMemo((): { frames: string[]; startIndex: number; moves: LastMove[] } => {
    if (!current || !showBack) return { frames: [START_FEN], startIndex: 0, moves: [null] };
    const reviewFenFull = ensureFullFen(current.fields.fen);
    const reviewKey = fenKey(current.fields.fen);

    // 1) FRONT PGN frames (with move metadata)
    const frontSans = pgnToSanArray(current.fields.moveSequence);
    const chessFront = new Chess();
    const frontFrames: string[] = [START_FEN];
    const frontMoves: LastMove[] = [null];
    for (const san of frontSans) {
      const mv = chessFront.move(san);
      if (!mv) break;
      frontFrames.push(chessFront.fen());
      frontMoves.push({ from: mv.from, to: mv.to, san: mv.san });
    }
    if (frontFrames.findIndex(f => fenKey(f) === reviewKey) === -1) {
      // Ensure the review position is present
      frontFrames.push(reviewFenFull);
      frontMoves.push(null);
    }

    // 2) Answer + example line frames (with move metadata)
    const ans = current.fields.answer?.trim();
    const pv = current.fields.exampleLine || [];
    const chessBack = new Chess(reviewFenFull);
    const startsWithDifferentAnswer = pv[0] && pv[0] !== ans && chessBack.moves().includes(pv[0]);
    const backSan = !ans ? [] : pv[0] === ans ? pv : [ans, ...(startsWithDifferentAnswer ? [] : pv)];
    const answerAndBeyond: string[] = [];
    const answerMoves: LastMove[] = [];
    for (const san of backSan) {
      try {
        const mv = chessBack.move(san);
        answerAndBeyond.push(chessBack.fen());
        answerMoves.push({ from: mv.from, to: mv.to, san: mv.san });
      } catch {
        break;
      }
    }

    const frames = [...frontFrames, ...answerAndBeyond];
    const moves: LastMove[] = [...frontMoves, ...answerMoves];

    const startIndex = answerAndBeyond.length > 0
      ? frontFrames.length
      : Math.max(0, frontFrames.length - 1);

    return { frames, startIndex, moves };
  }, [current, showBack]);

  // --- Handlers ---
  const handleBack = () => navigate('/');

  const handleShowAnswer = () => {
    setSide({ kind: 'back', shownAt: Date.now() });
  };

  const closeAnswerPicker = () => {
    setSide({ kind: 'front' });
    setAnswerButtonRef.current?.focus();
  };

  const chooseAnswer = async (move: string) => {
    if (!current || !canSetAnswer || !pickerOpen || savingAnswer) return;
    if (move === current.fields.answer?.trim()) {
      handleShowAnswer();
      return;
    }

    const pending = { kind: 'picker', saving: true } as const;
    setSide(pending);
    try {
      await setCardAnswer(current, move);
      const shownAt = Date.now();
      setSide(active => active === pending ? { kind: 'back', shownAt } : active);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not save the answer.';
      setSide(active => active === pending ? { kind: 'picker', error: message } : active);
    }
  };
  const handleFlip = () => setFlipped(f => !f);

  const completeReview = (grade: 'again' | 'hard' | 'good' | 'easy') => {
    if (!current || side.kind !== 'back') return;
    const prevDue = getCardDue(current.id);
    const prevSched = getMeta(current.id);
    const dur = Date.now() - side.shownAt;
    const { newDue, newMeta } = schedule(current.id, grade, { durationMs: dur });

    pushReviewUndoStep({
      cardId: current.id,
      prevDue,
      newDue,
      deckId,
      prevSched,
      newSched: newMeta,
    });

    // Recompute queue after scheduling (and clear back)
    setQueueIds(deckId ? planQueueForDeck(deckId).ids : []);
    setSide({ kind: 'front' });
  };

  const performUndo = () => {
    const step = undoLast();
    if (!step) return;
    // Restore scheduler state if present
    if (step.prevSched || step.newSched) {
      restoreSchedule(step.cardId, step.prevSched, step.prevDue);
    }
    // Rebuild queue and clear back
    setQueueIds(deckId ? planQueueForDeck(deckId).ids : []);
    setSide({ kind: 'front' });
  };

  // --- Keybinds: Review actions (context-aware) ---
  useReviewKeybinds({
    isFront: !showBack,
    enabled: !savingAnswer && (!!current || canUndo()),
    front: {
      showAnswer: current && !pickerOpen
        ? (hasAnswer ? handleShowAnswer : () => setSide({ kind: 'picker' }))
        : undefined,
    },
    back: {
      again: () => completeReview('again'),
      hard:  () => completeReview('hard'),
      good:  () => completeReview('good'),
      easy:  () => completeReview('easy'),
    },
    onUndo: performUndo, // Ctrl+Z
  });

  // --- Keybinds: Back (Backspace) ---
  useBackKeybind(handleBack, true);

  // --- Helper: keybind tooltips ---
  const keysFor = (action: KeyAction) => {
    try {
      const pair = binds[action] || ['', ''];
      const both = [pair[0], pair[1]].filter(Boolean).join(' or ');
      return both || '';
    } catch { return ''; }
  };

  return (
    <div className="container">
      <div className="card grid">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <h2 style={{ margin: 0 }}>{title}</h2>
            {deckPathParts.length > 0 && (
              <div className="sub" style={{ marginTop: 2 }}>
                {deckPathParts.map((d, i) => (
                  <span key={d.id}>
                    {i > 0 ? ' / ' : ''}
                    <Link to={`/review/${d.id}`} style={{ textDecoration: 'none', color: 'inherit' }}>{d.name}</Link>
                  </span>
                ))}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            <span className="sub" title="Cards remaining in this deck (incl. descendants)">{queueIds.length} remaining</span>
            <button
              className="button"
              onClick={performUndo}
              disabled={savingAnswer || !canUndo()}
              title={`Undo last review${keysFor('review.undo') ? ` (${keysFor('review.undo')})` : ''}`}
            >
              Undo
            </button>
            <button className="button" onClick={handleFlip} title={`Flip board${keysFor('board.flip') ? ` (${keysFor('board.flip')})` : ''}`}>Flip</button>
            <button
              className="button"
              onClick={() => { if (current) navigate(`/edit/${current.id}`, { state: { card: current, from: 'review' } }); }}
              disabled={!current || savingAnswer}
              title="Edit this card"
            >
              Edit
            </button>
            <button className="button secondary" onClick={handleBack} title={`Back${keysFor('app.back') ? ` (${keysFor('app.back')})` : ''}`}>Back</button>
          </div>
        </div>

        <div className="grid" style={{ padding: 8 }}>
          {!current ? (
            <div className="sub">There are no more cards to review for the day in this deck.</div>
          ) : (
            <>
              {!showBack ? (
                <>
                  {/* FRONT */}
                  <BoardPlayer
                    key={`front-${current.id}-${frontStartAt}-${orientation}`}
                    mode="pgn"
                    pgn={current.fields.moveSequence}
                    targetFen={current.fields.fen}
                    reviewFen={current.fields.fen}
                    includeInitialFrame={true}
                    size={420}
                    startAt={frontStartAt}
                    orientation={orientation}
                    showMoveLabel={true}
                    onFlip={handleFlip}
                  />

                  {/* Spacer to align Show Answer with back-side grading buttons */}
                  <div
                    className="sub"
                    aria-hidden="true"
                    style={{ textAlign: 'center', minHeight: 0, visibility: 'hidden', marginTop: 0}}
                  >
                    placeholder
                  </div>

                  <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
                    {hasAnswer && (
                      <button className="button secondary" onClick={handleShowAnswer} disabled={savingAnswer} title={`Show Answer${keysFor('review.showAnswer') ? ` (${keysFor('review.showAnswer')})` : ''}`}>
                        Show Answer
                      </button>
                    )}
                    {canSetAnswer && (
                      <button
                        ref={setAnswerButtonRef}
                        className="button secondary"
                        data-native-key-activation
                        aria-expanded={pickerOpen}
                        disabled={savingAnswer}
                        onClick={pickerOpen ? closeAnswerPicker : () => setSide({ kind: 'picker' })}
                      >
                        Set Answer
                      </button>
                    )}
                  </div>
                  {pickerOpen && (
                    <div ref={pickerRef} className="grid" role="group" aria-label="Choose an answer" tabIndex={-1} data-native-key-activation>
                      <div className="sub" style={{ textAlign: 'center' }}>
                        {answerOptions.length > 0 ? 'Choose an answer' : 'This card has no answer options.'}
                      </div>
                      <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
                        {answerOptions.map(option => (
                          <button key={option.move} className="button" onClick={() => void chooseAnswer(option.move)} disabled={savingAnswer}>
                            {option.move}
                            {option.eval && <span>{formatEvalWhiteCentric(option.eval, current.fields.fen)}</span>}
                            {option.move === current.fields.answer?.trim() && <span>(current)</span>}
                          </button>
                        ))}
                        <button className="button secondary" onClick={closeAnswerPicker} disabled={savingAnswer}>Cancel</button>
                      </div>
                      {savingAnswer && <div className="sub" role="status" style={{ textAlign: 'center' }}>Saving answer…</div>}
                      {side.error && <div role="alert" style={{ textAlign: 'center' }}>{side.error}</div>}
                    </div>
                  )}
                </>
              ) : (
                <>
                  {/* BACK */}
                  <BoardPlayer
                    key={`back-${current.id}-${orientation}`}
                    mode="frames"
                    frames={backFramesInfo.frames}
                    startIndex={backFramesInfo.startIndex}
                    frameMoves={backFramesInfo.moves}
                    reviewFen={current.fields.fen}
                    size={420}
                    orientation={orientation}
                    showMoveLabel={true}
                    onFlip={handleFlip}
                  />
                  <div className="sub" style={{ textAlign: 'center' }}>
                    Answer: <strong>{current.fields.answer}</strong>
                    {current.fields.eval ? (
                      <>
                        &nbsp;•&nbsp; Eval:{' '}
                        <strong>{formatEvalWhiteCentric(current.fields.eval, current.fields.fen)}</strong>
                      </>
                    ) : null}
                  </div>

                  <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
                    <button className="button" onClick={() => completeReview('again')} title={`Again${keysFor('review.again') ? ` (${keysFor('review.again')})` : ''}`}>Again</button>
                    <button className="button" onClick={() => completeReview('hard')}  title={`Hard${keysFor('review.hard') ? ` (${keysFor('review.hard')})` : ''}`}>Hard</button>
                    <button className="button" onClick={() => completeReview('good')}  title={`Good${keysFor('review.good') ? ` (${keysFor('review.good')})` : ''}`}>Good</button>
                    <button className="button" onClick={() => completeReview('easy')}  title={`Easy${keysFor('review.easy') ? ` (${keysFor('review.easy')})` : ''}`}>Easy</button>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
