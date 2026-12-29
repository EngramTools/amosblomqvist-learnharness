/**
 * When a judge's "heard" evidence is a mistake. It errs towards silence: a doubtful difference is
 * treated as the same sound, so correct speech is not sent to review.
 */
import type { SyllableAssessment } from "./judge-types.ts";

/** Spellings of one sound that differ between the dictionary's IPA and a judge's. */
const SPELLINGS: Record<string, string> = { g: "ɡ", r: "ɹ", "ɫ": "l", "ʍ": "w", "ʧ": "tʃ", "ʤ": "dʒ", "ɚ": "ɝ", "ɜ": "ɝ", "ɒ": "ɑ", a: "ɑ" };

const VOWELS: Record<string, true> = {
  "ɑ": true, "æ": true, "ʌ": true, "ɔ": true, "aʊ": true, "aɪ": true, "ɛ": true, "ɝ": true, "eɪ": true, "ɪ": true,
  i: true, "oʊ": true, "ɔɪ": true, "ʊ": true, u: true, e: true, o: true, "ɐ": true, "ɨ": true,
};

/** Allophones and accent variants: flap and glottal t/d, merged or r-coloured vowels, short transcriptions. */
const VARIANTS: Record<string, true> = {
  "t d": true, "t ɾ": true, "d ɾ": true, "t ʔ": true, "ɑ ɔ": true, "e eɪ": true, "e ɛ": true, "o oʊ": true, "o ɔ": true, "ɝ ʌ": true, "ɝ ɹ": true,
};

/** A sound (first) that Azure reports as the one before it (second) in correct speech: "three", "and". */
const BLENDS: Record<string, true> = { "ɹ θ": true, "d n": true };

/** Drop stress, length and other marks, and the r that colours a vowel. */
function normalise(sound: string): string {
  const bare = sound.normalize("NFD").replace(/[\p{M}\p{Lm}ˈˌːˑ.\s]/gu, "").replace(/(?<=.)[ɹr]$/u, "");
  return SPELLINGS[bare] ?? bare;
}

/** Whether `heard` is a different sound from the expected one; `following` is the rest of the word, `previous` the sound before. */
export function isSubstitution(expected: string, heard: string | undefined, following: readonly string[] = [], previous?: string): boolean {
  if (heard === undefined) return false;
  const want = normalise(expected);
  const got = normalise(heard);
  if (!want || !got || want === got) return false;
  if (`${want} ${got}` in VARIANTS || `${got} ${want}` in VARIANTS) return false;
  if (previous !== undefined && normalise(previous) === got && `${want} ${got}` in BLENDS) return false;
  // A reduced vowel stands in for any vowel.
  if ((want === "ə" && got in VOWELS) || (got === "ə" && want in VOWELS)) return false;
  // Native speakers devoice a word-final z or v ("is", "of").
  if (following.length === 0 && ((want === "z" && got === "s") || (want === "v" && got === "f"))) return false;
  // The dictionary's final "happy" vowel, also before a plural or past ending, is often heard lax.
  const ending = following.length === 0 || (following.length === 1 && /^[zd]$/.test(following[0]!));
  return !(want === "i" && got === "ɪ" && ending);
}

export type SyllablePart = "initial" | "final" | "tone";

/**
 * The parts of a Mandarin syllable the judge told the learner to correct: a `review` verdict naming
 * something else as heard. `uncertain` is not a report of a mistake.
 */
export function wrongParts(syllable: SyllableAssessment): SyllablePart[] {
  return (["initial", "final", "tone"] as const).filter(part => {
    const unit = syllable[part];
    return unit?.decision === "review" && unit.heard !== null && unit.expected !== null && String(unit.heard) !== String(unit.expected);
  });
}
