import { Chess } from 'chess.js';
import type { CardFields, EvalInfo } from './types';
import { ensureFullFen, fenKey } from '../utils/fen';

export type AnswerUpdate = Required<Pick<CardFields, 'answer' | 'answerFen' | 'otherAnswers'>> & Pick<CardFields, 'eval'>;

type AnswerOption = { move: string; eval?: EvalInfo };

function toOption(answer: NonNullable<CardFields['otherAnswers']>[number]): AnswerOption {
  return typeof answer === 'string' ? { move: answer.trim() } : { ...answer, move: answer.move.trim() };
}

export function getAnswerOptions(fields: Pick<CardFields, 'answer' | 'eval' | 'otherAnswers'>): AnswerOption[] {
  const current = fields.answer?.trim();
  const options = new Map<string, AnswerOption>();
  if (current) options.set(current, { move: current, eval: fields.eval });

  for (const answer of fields.otherAnswers ?? []) {
    const option = toOption(answer);
    if (!option.move || option.move === current) continue;
    const previous = options.get(option.move);
    if (!previous || (!previous.eval && option.eval)) options.set(option.move, option);
  }
  return [...options.values()];
}

export function promoteAnswer(fields: CardFields, move: string): AnswerUpdate {
  const option = getAnswerOptions(fields).find(answer => answer.move === move);
  if (!option) throw new Error('This move is no longer an answer option.');

  const chess = new Chess(ensureFullFen(fields.fen));
  chess.move(option.move);
  const previous = fields.answer?.trim();
  const otherAnswers = (fields.otherAnswers ?? []).filter(answer => {
    const alternative = toOption(answer).move;
    return alternative !== option.move && alternative !== previous;
  });
  if (previous) otherAnswers.unshift({ move: previous, ...(fields.eval && { eval: fields.eval }) });

  return {
    answer: option.move,
    answerFen: fenKey(chess.fen()),
    ...(option.eval && { eval: option.eval }),
    otherAnswers,
  };
}
