import { useSyncExternalStore } from 'react';
import type { Card } from '../data/types';
import type { CardgenArgs, CardgenSummary } from '../types/electron-bridge';
import { reserveAdd } from './addActivity';

type JobInput = {
  args: CardgenArgs;
  moveSequence: string;
  reviewFen: string;
};
type Job = JobInput & { id: number; release: () => void };
type DuplicateChoice = 'skip' | 'overwrite' | 'archive-existing' | 'archive-new';
type ActiveJob = {
  job: Job;
  phase: 'analyzing' | 'cancelling' | 'duplicate' | 'archiving';
  existingCard?: Card;
};
type JobResult = { id: number } & (
  | { summary: CardgenSummary; cardId?: string; warning?: string }
  | { message: string; moveSequence: string; failed?: boolean }
);

export const STOCKFISH_STATUS = {
  analyzing: 'Analyzing...',
  cancelling: 'Cancelling...',
  duplicate: 'Waiting for duplicate choice',
  archiving: 'Archiving original card...',
};

let snapshot: { active: ActiveJob | null; waiting: number; results: JobResult[] } = {
  active: null,
  waiting: 0,
  results: [],
};
let nextId = 0;
const pending: Job[] = [];
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function update(patch: Partial<typeof snapshot>) {
  snapshot = { ...snapshot, ...patch, waiting: pending.length };
  for (const listener of listeners) listener();
}

export function useStockfishQueue() {
  return useSyncExternalStore(subscribe, () => snapshot);
}

export function enqueueStockfishJob(input: JobInput) {
  const release = reserveAdd('manual');
  if (!release) return false;
  pending.push({ ...input, id: ++nextId, release });
  if (snapshot.active) update({});
  else runNext();
  return true;
}

function runNext() {
  const job = pending.shift();
  if (!job) return;
  update({ active: { job, phase: 'analyzing' } });
  void runJob(job);
}

function finish(result: JobResult) {
  snapshot.active?.job.release();
  update({ active: null, results: [...snapshot.results, result] });
  runNext();
}

function finishWithMessage(job: Job, message: string, failed = false) {
  finish({ id: job.id, moveSequence: job.moveSequence, message, failed });
}

export function cancelStockfishJob() {
  const active = snapshot.active;
  if (active?.phase !== 'analyzing' || !window.cardgen?.cancel) return;
  update({ active: { ...active, phase: 'cancelling' } });
  window.cardgen.cancel();
}

export function resolveStockfishDuplicate(choice: DuplicateChoice) {
  const active = snapshot.active;
  if (active?.phase !== 'duplicate' || !active.existingCard) return;
  if (choice === 'skip') {
    finishWithMessage(active.job, 'Skipped duplicate');
    return;
  }

  update({ active: { ...active, phase: 'analyzing' } });
  void runJob(active.job, choice, active.existingCard);
}

async function archiveCard(id: string) {
  try {
    const cards = window.cards;
    const card: Card | null | undefined = await cards?.readOne(id);
    return !!card && !!await cards?.update({
      ...card,
      tags: [...new Set([...(card.tags ?? []), 'Archived'])],
    });
  } catch {
    return false;
  }
}

async function runJob(job: Job, choice?: Exclude<DuplicateChoice, 'skip'>, existingCard?: Card) {
  try {
    const cardgen = window.cardgen;
    if (!cardgen?.makeCard) throw new Error('Stockfish backend is unavailable.');

    const args: CardgenArgs = { ...job.args };
    if (choice) {
      args.duplicateStrategy = choice === 'overwrite' ? 'overwrite' : 'keep-both';
      if (choice === 'archive-new') args.tags = [...(args.tags ?? []), 'Archived'];
    }
    const response = await cardgen.makeCard(args);
    if (!response.ok) {
      if (response.message === 'Cancelled') {
        finishWithMessage(job, 'Cancelled');
        return;
      }
      throw new Error(response.message);
    }

    if (response.skipped) {
      const duplicate: Card | null | undefined = response.existingId
        ? await window.cards?.readOne(response.existingId)
        : null;
      if (snapshot.active?.phase === 'cancelling') {
        finishWithMessage(job, 'Cancelled');
      } else if (duplicate && !choice) {
        update({ active: { job, phase: 'duplicate', existingCard: duplicate } });
      } else {
        finishWithMessage(job, 'Skipped duplicate');
      }
      return;
    }

    if (!response.summary || (args.saveCard && !response.id)) {
      throw new Error('Stockfish did not return the result details.');
    }
    let warning: string | undefined;
    if (choice === 'archive-existing' && existingCard) {
      update({ active: { job, phase: 'archiving', existingCard } });
      if (!await archiveCard(existingCard.id)) warning = 'Could not archive the original card.';
    }
    finish({ id: job.id, summary: response.summary, cardId: response.id, warning });
  } catch (error) {
    finishWithMessage(job, error instanceof Error ? error.message : 'Stockfish job failed.', true);
  }
}
