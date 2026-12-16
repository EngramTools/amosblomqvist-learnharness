import type {
  AssessmentOk,
  AssessmentUnavailable,
  AssessmentResult,
  AssessmentScores,
  CoachLocale,
  PhonemeAssessment,
  SyllableAssessment,
  WordAssessment,
} from "./judge-types.ts";
import { mapSapiSyllable } from "./sapi-syllable.ts";

const UNEXPECTED_PAYLOAD = "Azure returned an unexpected pronunciation payload.";

/** Readable reasons for the non-Success statuses the short-audio endpoint reports. */
const STATUS_REASONS = new Map<string, string>([
  ["NoMatch", "Azure could not recognise any speech in the recording."],
  ["InitialSilenceTimeout", "Azure heard only silence at the start of the recording."],
  ["BabbleTimeout", "Azure heard only background noise in the recording."],
  ["Error", "Azure could not process the recording."],
]);

/** A 200 response that lacks a score is not an assessment; it must never become a zero score. */
class PayloadError extends Error {
  constructor() {
    super(UNEXPECTED_PAYLOAD);
  }
}

type Entry = Record<string, unknown>;

function record(value: unknown): value is Entry {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function required(value: number | undefined): number {
  if (value === undefined) throw new PayloadError();
  return value;
}

/** The SDK nests the scores under PronunciationAssessment; the REST endpoint reports them flat. */
function scoreSource(entry: Entry): Entry {
  return record(entry.PronunciationAssessment) ? entry.PronunciationAssessment : entry;
}

function readScore(entry: Entry): number {
  const nested = scoreSource(entry).AccuracyScore;
  return required(readNumber(entry.AccuracyScore) ?? readNumber(nested));
}

function mapScores(entry: Entry): AssessmentScores {
  const source = scoreSource(entry);
  const scores: AssessmentScores = {
    accuracy: required(readNumber(source.AccuracyScore)),
    fluency: required(readNumber(source.FluencyScore)),
    completeness: required(readNumber(source.CompletenessScore)),
  };
  const prosody = readNumber(source.ProsodyScore);
  if (prosody !== undefined) scores.prosody = prosody;
  return scores;
}

function records(values: unknown): Entry[] {
  return Array.isArray(values) ? values.filter(record) : [];
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * The sounds Azure heard, best first. Azure documents NBestPhonemes under the phoneme's
 * PronunciationAssessment; the flat location is read too. An alternative without a score cannot be ranked, so it is left out.
 */
function mapHeard(phoneme: Entry): string[] {
  const nbest = phoneme.NBestPhonemes ?? scoreSource(phoneme).NBestPhonemes;
  return records(nbest)
    .flatMap(entry => typeof entry.Phoneme === "string" && readNumber(entry.Score) !== undefined ? [{ sound: entry.Phoneme, score: readNumber(entry.Score)! }] : [])
    .sort((left, right) => right.score - left.score)
    .map(entry => entry.sound);
}

function isOmitted(word: Entry): boolean {
  return (word.ErrorType ?? scoreSource(word).ErrorType) === "Omission";
}

function mapPhonemes(words: unknown): PhonemeAssessment[] {
  return records(words).flatMap(word => records(word.Phonemes)).flatMap(phoneme => typeof phoneme.Phoneme === "string"
    ? [{ phoneme: phoneme.Phoneme, score: readScore(phoneme), heard: mapHeard(phoneme) }]
    : []);
}

function mapSapiSyllables(words: unknown): SyllableAssessment[] {
  return records(words).flatMap(word => records(word.Phonemes)).flatMap(phoneme => {
    const mapped = mapSapiSyllable(phoneme, readScore);
    return mapped ? [mapped] : [];
  });
}

function mapWords(words: unknown, locale: CoachLocale): WordAssessment[] {
  return records(words).map(word => {
    // An omitted word was never spoken: Azure's zero for it is not a measured score.
    if (isOmitted(word)) return { word: text(word.Word), omitted: true };
    const entry: WordAssessment = { word: text(word.Word), score: readScore(word) };
    const wordPhonemes = records(word.Phonemes);
    if (locale === "zh-CN") {
      const syllables = wordPhonemes.flatMap(phoneme => {
        const mapped = mapSapiSyllable(phoneme, readScore);
        return mapped ? [mapped] : [];
      });
      if (syllables.length > 0) entry.syllables = syllables;
    } else if (wordPhonemes.length > 0) {
      entry.phonemes = wordPhonemes.map(phoneme => ({
        phoneme: typeof phoneme.Phoneme === "string" ? phoneme.Phoneme : "",
        score: readScore(phoneme),
        heard: mapHeard(phoneme),
      }));
    }
    return entry;
  });
}

function statusReason(body: Entry): string | undefined {
  const status = body.RecognitionStatus;
  if (typeof status !== "string" || status === "Success") return undefined;
  return STATUS_REASONS.get(status) ?? `Azure recognition status was ${status}.`;
}

function bestEntry(body: Entry): Entry {
  const best = Array.isArray(body.NBest) ? body.NBest[0] : undefined;
  if (!record(best)) throw new PayloadError();
  return best;
}

function mapBody(body: unknown, locale: CoachLocale): AssessmentResult {
  if (!record(body)) throw new PayloadError();
  const reason = statusReason(body);
  if (reason) return { status: "unavailable", reason };
  const best = bestEntry(body);
  const result: AssessmentOk = { status: "ok", words: mapWords(best.Words, locale), scores: mapScores(best) };
  const spoken = records(best.Words).filter(word => !isOmitted(word));
  if (locale === "en-US") result.phonemes = mapPhonemes(spoken);
  else result.syllables = mapSapiSyllables(spoken);
  return result;
}

/** Maps a short-audio response to an assessment, or to the reason Azure could not assess the clip. */
export function mapAzurePronunciationResponse(body: unknown, locale: CoachLocale): AssessmentResult {
  try {
    return mapBody(body, locale);
  } catch (error) {
    if (error instanceof PayloadError) return { status: "unavailable", reason: UNEXPECTED_PAYLOAD };
    throw error;
  }
}


/** What an unscripted clip yields: the recognised text and the Azure scores, with no completeness (there is no reference). */
export type UnscriptedAssessment = {
  status: "ok";
  recognised: string;
  scores: AssessmentScores;
  words: WordAssessment[];
};

function mapUnscripted(body: unknown, locale: CoachLocale): UnscriptedAssessment | AssessmentUnavailable {
  if (!record(body)) throw new PayloadError();
  const reason = statusReason(body);
  if (reason) return { status: "unavailable", reason };
  const best = bestEntry(body);
  const source = scoreSource(best);
  const scores: AssessmentScores = { accuracy: required(readNumber(source.AccuracyScore)), fluency: required(readNumber(source.FluencyScore)) };
  const prosody = readNumber(source.ProsodyScore);
  if (prosody !== undefined) scores.prosody = prosody;
  const recognised = text(body.DisplayText, text(best.Display));
  return { status: "ok", recognised, scores, words: mapWords(best.Words, locale) };
}

/** Maps an unscripted short-audio response; a payload without scores is unavailable, never a zero. */
export function mapAzureUnscriptedResponse(body: unknown, locale: CoachLocale): UnscriptedAssessment | AssessmentUnavailable {
  try {
    return mapUnscripted(body, locale);
  } catch (error) {
    if (error instanceof PayloadError) return { status: "unavailable", reason: UNEXPECTED_PAYLOAD };
    throw error;
  }
}
