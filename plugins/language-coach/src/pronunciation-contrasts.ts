import type { CoachLocale } from "./judge-types.ts";
import { ARPABET_TO_IPA } from "./pronunciation-pair-ipa.ts";

export type LessonWord = { text: string; hint: string };
export type LessonPair = { a: LessonWord; b: LessonWord };

export type EnglishContrast =
  | "th-s"
  | "dh-d"
  | "l-r"
  | "v-w"
  | "vowel-length"
  | "final-t-d";

export type MandarinContrast =
  | "tone-1-2"
  | "tone-2-3"
  | "tone-3-4"
  | "tone-4-neutral";

export type PronunciationContrast = EnglishContrast | MandarinContrast;

export type GeneratedLessonPairs = {
  pairs: LessonPair[];
  found: number;
  preferred: number;
  shortfall: boolean;
};

const EN_CONTRASTS = new Set<EnglishContrast>(["th-s", "dh-d", "l-r", "v-w", "vowel-length", "final-t-d"]);
const ZH_CONTRASTS = new Set<MandarinContrast>(["tone-1-2", "tone-2-3", "tone-3-4", "tone-4-neutral"]);

export const ENGLISH_CONTRAST_ALIASES: Record<EnglishContrast, { phonemeA: string; phonemeB: string; position?: "final" }> = {
  "th-s": { phonemeA: "TH", phonemeB: "S" },
  "dh-d": { phonemeA: "DH", phonemeB: "D" },
  "l-r": { phonemeA: "L", phonemeB: "R" },
  "v-w": { phonemeA: "V", phonemeB: "W" },
  "vowel-length": { phonemeA: "IH", phonemeB: "IY" },
  "final-t-d": { phonemeA: "T", phonemeB: "D", position: "final" },
};

export const MANDARIN_TONE_CONTRASTS: Record<MandarinContrast, [number, number]> = {
  "tone-1-2": [1, 2],
  "tone-2-3": [2, 3],
  "tone-3-4": [3, 4],
  "tone-4-neutral": [4, 0],
};

export function isPronunciationContrast(language: CoachLocale, contrast: string): contrast is PronunciationContrast {
  if (language === "en-US") return EN_CONTRASTS.has(contrast as EnglishContrast);
  return ZH_CONTRASTS.has(contrast as MandarinContrast);
}

export function contrastLabel(language: CoachLocale, contrast: PronunciationContrast): string {
  if (language === "en-US") {
    const { phonemeA, phonemeB, position } = ENGLISH_CONTRAST_ALIASES[contrast as EnglishContrast];
    const ipaA = ARPABET_TO_IPA[phonemeA] ?? phonemeA;
    const ipaB = ARPABET_TO_IPA[phonemeB] ?? phonemeB;
    const place = position === "final" ? " at the end of the word" : "";
    return `/${ipaA}/ versus /${ipaB}/${place}`;
  }
  const [toneA, toneB] = MANDARIN_TONE_CONTRASTS[contrast as MandarinContrast];
  const toneName = (tone: number) => (tone === 0 ? "neutral tone" : `tone ${tone}`);
  return `${toneName(toneA)} versus ${toneName(toneB)}`;
}

export function lessonPairCountMessage(result: Pick<GeneratedLessonPairs, "found" | "shortfall">): string | undefined {
  if (!result.shortfall) return undefined;
  const noun = result.found === 1 ? "pair" : "pairs";
  return `Only ${result.found} dictionary ${noun} matched this target; showing them without inventing more.`;
}
