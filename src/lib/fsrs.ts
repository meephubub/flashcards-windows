// src/lib/fsrs.ts

import {
  Card as FsrsCard,
  Rating,
  State,
  createEmptyCard,
  fsrs,
} from "ts-fsrs";

export const MAX_INTERVAL_DAYS = 30;
const MS_PER_DAY = 86_400_000;
export type FsrsStateJson = {
  due: string;
  reps: number;
  state: State;
  lapses: number;
  stability: number;
  difficulty: number;
  last_review?: string;
  elapsed_days?: number;
  learning_steps?: number;
  scheduled_days?: number;
};

export type CardProgressRow = {
  id: number;
  card_id: number;
  user_id: string;
  due_date: string | null;
  last_reviewed: string | null;
  fsrs_state: FsrsStateJson | string | null;
  ease_factor?: number;
  interval?: number;
  repetitions?: number;
  created_at?: string | null;
  updated_at?: string | null;
  fsrs_params?: unknown | null;
};

function parseFsrsState(raw: unknown): FsrsStateJson | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as FsrsStateJson;
    } catch {
      return null;
    }
  }
  if (typeof raw === "object") {
    return raw as FsrsStateJson;
  }
  return null;
}

export function getEffectiveDueDate(
  progress: CardProgressRow | null | undefined,
): Date | null {
  if (!progress) return null;

  const state = parseFsrsState(progress.fsrs_state);
  if (state?.due) {
    return new Date(state.due);
  }

  if (progress.due_date) {
    return new Date(progress.due_date);
  }

  return null;
}

const scheduler = fsrs();

function capInterval(card: FsrsCard, now: Date): FsrsCard {
  const maxDueMs = now.getTime() + MAX_INTERVAL_DAYS * MS_PER_DAY;
  if (card.due.getTime() <= maxDueMs) {
    return card;
  }

  const maxDue = new Date(maxDueMs);
  return {
    ...card,
    due: maxDue,
    scheduled_days: MAX_INTERVAL_DAYS,
  };
}

export function getScheduler() {  return scheduler;
}

export function progressToFsrsCard(
  progress: CardProgressRow | null | undefined,
  now = new Date(),
): FsrsCard {
  const state = parseFsrsState(progress?.fsrs_state);
  if (!state) {
    return createEmptyCard(now);
  }

  return {
    due: new Date(state.due),
    stability: state.stability,
    difficulty: state.difficulty,
    elapsed_days: state.elapsed_days ?? 0,
    scheduled_days: state.scheduled_days ?? 0,
    learning_steps: state.learning_steps ?? 0,
    reps: state.reps ?? 0,
    lapses: state.lapses ?? 0,
    state: state.state,
    last_review: state.last_review ? new Date(state.last_review) : undefined,
  };
}

export function fsrsCardToState(card: FsrsCard): FsrsStateJson {
  return {
    due: card.due.toISOString(),
    reps: card.reps,
    state: card.state,
    lapses: card.lapses,
    stability: card.stability,
    difficulty: card.difficulty,
    last_review: card.last_review?.toISOString(),
    elapsed_days: card.elapsed_days,
    learning_steps: card.learning_steps,
    scheduled_days: card.scheduled_days,
  };
}

export function previewIntervals(card: FsrsCard, now = new Date()) {
  const preview = scheduler.repeat(card, now);
  const againCard = capInterval(preview[Rating.Again].card, now);
  const goodCard = capInterval(preview[Rating.Good].card, now);
  return {
    again: formatIntervalUntil(againCard.due, now),
    good: formatIntervalUntil(goodCard.due, now),
  };
}

export function reviewCard(
  card: FsrsCard,
  rating: Rating.Again | Rating.Good,
  now = new Date(),
) {
  const result = scheduler.next(card, now, rating);
  return {
    ...result,
    card: capInterval(result.card, now),
  };
}
export function formatIntervalUntil(due: Date, now: Date): string {
  const ms = Math.max(0, due.getTime() - now.getTime());
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.max(1, Math.round(minutes / (60 * 24)));
  return `${days}d`;
}

export function getNextDueDate(
  progressRows: Iterable<CardProgressRow | null | undefined>,
  now = new Date(),
): Date | null {
  let next: Date | null = null;

  for (const progress of progressRows) {
    const due = getEffectiveDueDate(progress);
    if (!due || due.getTime() <= now.getTime()) continue;
    if (!next || due.getTime() < next.getTime()) {
      next = due;
    }
  }

  return next;
}

export function formatNextDueLabel(due: Date, now = new Date()): string {
  const ms = due.getTime() - now.getTime();
  if (ms <= 0) return "now";

  const days = ms / MS_PER_DAY;
  if (days >= 7) {
    return due.toLocaleDateString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
    });
  }

  return `in ${formatIntervalUntil(due, now)}`;
}

export function isCardDue(
  progress: CardProgressRow | null | undefined,
  now = new Date(),
): boolean {
  // If no progress record exists, card is new and should be due for initial review
  if (!progress) return true;

  const due = getEffectiveDueDate(progress);
  if (!due) return false;

  return due.getTime() <= now.getTime();
}

export { Rating, State };
