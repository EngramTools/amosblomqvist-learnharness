export type CoachLocale = "en-US" | "zh-CN";

/** Providers leave a score out when they do not measure it; a missing score is never a zero. */
export type AssessmentScores = {
  accuracy: number;
  fluency?: number;
  completeness?: number;
  prosody?: number;
};

export type PhonemeAssessment = {
  phoneme: string;
  score: number;
  /** What the provider heard instead, best match first; empty when it reported no ranked alternatives. */
  heard: string[];
};

/** One initial, final or tone row of a Mandarin syllable as the provider scored it. */
export type SyllableUnitAssessment = {
  expected: string | number | null;
  heard: string | number | null;
  score: number | null;
  /** Provider verdict; act on this rather than on the score band. */
  decision: string | null;
};

export type SyllableAssessment = {
  syllable: string;
  pinyin: string;
  /** Absent when the provider did not score that syllable. */
  score?: number;
  initial?: SyllableUnitAssessment;
  final?: SyllableUnitAssessment;
  tone?: SyllableUnitAssessment;
  /** Seconds from the clip start when the provider reports boundaries. */
  start?: number;
  end?: number;
};

/** One syllable boundary in seconds from the clip start. */
export type SyllableTiming = { start: number; end: number };

export type WordAssessment = {
  word: string;
  /** Absent for an omitted word: nothing was spoken, so there is nothing to score. */
  score?: number;
  /** The provider reports the word as missing from the recording. */
  omitted?: true;
  /** Per-phoneme scores for this word, on ok en-US results. */
  phonemes?: PhonemeAssessment[];
  /** Per-syllable scores for this word, on ok zh-CN results. */
  syllables?: SyllableAssessment[];
};

export type AssessmentOk = {
  status: "ok";
  words: WordAssessment[];
  phonemes?: PhonemeAssessment[];
  syllables?: SyllableAssessment[];
  scores: AssessmentScores;
};

export type AssessmentUnavailable = {
  status: "unavailable";
  reason: string;
};

export type AssessmentResult = AssessmentOk | AssessmentUnavailable;

export interface PronunciationJudge {
  assess(clip: Uint8Array, referenceText: string, locale: CoachLocale, signal?: AbortSignal): Promise<AssessmentResult>;
}