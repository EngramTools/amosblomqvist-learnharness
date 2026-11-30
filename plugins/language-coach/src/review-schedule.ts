import { createEmptyCard, fsrs, generatorParameters, Rating, type Card, type Grade } from "ts-fsrs";

export type { Grade } from "ts-fsrs";

/** Provider scores at or above this are not weak evidence. Mirrors the result view's low-score mark. */
export const WEAKNESS_THRESHOLD = 60;
/** A review score this high earns Easy; Good covers the range from the weakness threshold to here. */
export const EASY_THRESHOLD = 85;

/** The JSON-safe FSRS card the plugin persists. Dates are epoch milliseconds. */
export type ReviewSchedule = {
  due: number;
  stability: number;
  difficulty: number;
  elapsed_days: number;
  scheduled_days: number;
  learning_steps: number;
  reps: number;
  lapses: number;
  state: number;
  last_review: number | null;
};

const engine = fsrs(generatorParameters({ enable_fuzz: false }));

function scheduleFromCard(card: Card): ReviewSchedule {
  return {
    due: card.due.getTime(),
    stability: card.stability,
    difficulty: card.difficulty,
    elapsed_days: card.elapsed_days,
    scheduled_days: card.scheduled_days,
    learning_steps: card.learning_steps,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state,
    last_review: card.last_review?.getTime() ?? null,
  };
}

function cardFromSchedule(schedule: ReviewSchedule): Card {
  const card: Card = {
    due: new Date(schedule.due),
    stability: schedule.stability,
    difficulty: schedule.difficulty,
    elapsed_days: schedule.elapsed_days,
    scheduled_days: schedule.scheduled_days,
    learning_steps: schedule.learning_steps,
    reps: schedule.reps,
    lapses: schedule.lapses,
    // Stored schedules only carry states 0–3 from this same FSRS card shape.
    state: schedule.state as Card["state"],
  };
  if (schedule.last_review !== null) card.last_review = new Date(schedule.last_review);
  return card;
}

/** Schedule a newly stored weak item: the weak evidence itself is the first Again review. */
export function initialWeakSchedule(now: number): ReviewSchedule {
  return rateReviewSchedule(scheduleFromCard(createEmptyCard(now)), Rating.Again, now);
}

/** Apply one FSRS review; the returned schedule is plain JSON. */
export function rateReviewSchedule(schedule: ReviewSchedule, rating: Grade, now: number): ReviewSchedule {
  return scheduleFromCard(engine.next(cardFromSchedule(schedule), now, rating).card);
}

export function isReviewDue(schedule: ReviewSchedule, now: number): boolean {
  return schedule.due <= now;
}

/** Map a drill's target-sound score onto the review ratings the ticket asks for. */
export function ratingForScore(score: number): Grade {
  if (score < WEAKNESS_THRESHOLD) return Rating.Again;
  return score < EASY_THRESHOLD ? Rating.Good : Rating.Easy;
}

export function reviewRatingLabel(rating: Grade): "Again" | "Good" | "Easy" {
  if (rating === Rating.Again) return "Again";
  return rating === Rating.Easy ? "Easy" : "Good";
}
