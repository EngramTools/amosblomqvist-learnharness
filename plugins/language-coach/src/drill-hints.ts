import type { CoachLocale } from "./judge-types.ts";
import { mandarinSegments } from "./passage-coverage.ts";
import { expectedPronunciation } from "./pronunciation.ts";
import { splitWords } from "./read-aloud-grade.ts";
import { lookupWord, type Vocabulary } from "./vocab-lookup.ts";

export type DrillHintWord = { text: string; pinyin: string; meaning?: string };
export type DrillHints = { words: DrillHintWord[] };

/** CC-CEDICT notes about the entry itself, which tell a learner nothing about what the word means. */
const NOTE_GLOSS = /^(?:CL:|see |used in |(?:also|Taiwan) pr\.|\(?(?:\w+ )?(?:variant of|surname) )/i;
const PRONUNCIATION_NOTE = /\s*\([^()]*\bpr\. \[[^\]]*\][^()]*\)/g;
const BRACKET_REFERENCE = /\s*\[[^\]]*\]/g;
/** The characters pronunciation.ts keeps of a token; it returns one pinyin entry for each. */
const SPOKEN_CHARACTER = /[\p{L}'’-]/gu;
const HAN = /\p{Script=Han}/u;

/** The first sense worth showing under a drill, without dictionary cross-references. */
function shortMeaning(glosses: string[]): string | undefined {
  for (const gloss of glosses) {
    if (NOTE_GLOSS.test(gloss)) continue;
    const meaning = gloss.replace(PRONUNCIATION_NOTE, "").replace(BRACKET_REFERENCE, "").trim();
    if (meaning) return meaning;
  }
  return undefined;
}

/** Read per whitespace token, exactly as grading reads the drill, so the shown pinyin is the graded pinyin. */
function gradedSyllables(text: string): string[] {
  return splitWords(text).flatMap(token => {
    const expected = expectedPronunciation(token, "zh-CN");
    return expected.kind === "syllables" ? expected.pinyin : [];
  });
}

/** Pinyin and a short meaning for each Mandarin word of a drill; English drills carry no hints. */
export function drillHints(vocabulary: Vocabulary, text: string, locale: CoachLocale): DrillHints {
  if (locale !== "zh-CN") return { words: [] };
  const syllables = gradedSyllables(text);
  const words: DrillHintWord[] = [];
  let next = 0;
  for (const segment of mandarinSegments(text)) {
    const count = segment.match(SPOKEN_CHARACTER)?.length ?? 0;
    const pinyin = syllables.slice(next, next += count).join("");
    if (!HAN.test(segment)) continue;
    const entry = lookupWord(vocabulary, locale, segment);
    const meaning = entry.status === "found" ? shortMeaning(entry.glosses) : undefined;
    words.push(meaning === undefined ? { text: segment, pinyin } : { text: segment, pinyin, meaning });
  }
  return { words };
}
