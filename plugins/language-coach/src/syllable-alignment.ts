import type { SyllableAssessment } from "./judge-types.ts";
import { isToneSyllable, toneMarkedPinyin } from "./sapi-syllable.ts";

// A gap beats a pair of unrelated syllables only when it saves a match: a substitution costs less than
// the two gaps replacing it. A differing tone only breaks ties between repeats of one base.
const GAP = 200;
const SUBSTITUTION = 300;
const OTHER_TONE = 1;

type Sound = { marked: string; base: string };

/** Pinyin without its tone mark; the diaeresis of ü is part of the letter and stays. */
function toneless(marked: string): string {
  return marked.normalize("NFD").replace(/[\u0300\u0301\u0304\u030c]/g, "").normalize("NFC");
}

/** The judge heard this syllable, whatever its tone, on its own or with an erhua 儿 fused on (`huir` for 会). */
function sameSyllable(expected: Sound, heard: Sound): boolean {
  return heard.base === expected.base || heard.base === `${expected.base}r`;
}

function pairCost(expected: Sound, heard: Sound): number {
  if (!sameSyllable(expected, heard)) return SUBSTITUTION;
  return heard.marked === expected.marked || heard.marked === `${expected.marked}r` ? 0 : OTHER_TONE;
}

/** `table[i][j]` is the cheapest alignment of `expected` from `i` with `heard` from `j`. */
function suffixCosts(expected: Sound[], heard: Sound[]): number[][] {
  const table = Array.from({ length: expected.length + 1 }, (_, i) =>
    Array.from({ length: heard.length + 1 }, (_, j) => (expected.length - i + heard.length - j) * GAP));
  for (let i = expected.length - 1; i >= 0; i--) {
    for (let j = heard.length - 1; j >= 0; j--) {
      table[i]![j] = Math.min(
        table[i + 1]![j + 1]! + pairCost(expected[i]!, heard[j]!),
        table[i + 1]![j]! + GAP,
        table[i]![j + 1]! + GAP,
      );
    }
  }
  return table;
}

/**
 * Pair a judge's syllables with the dictionary's when their counts differ (erhua, a skipped character):
 * one slot per expected syllable, empty where the judge has no matching one; any other judged syllable
 * is dropped. Gives nothing unless every judged syllable names itself and at least half of the expected
 * ones match, since anything less would hand scores to the wrong characters.
 */
export function alignSyllables(expected: string[], judged: SyllableAssessment[]): (SyllableAssessment | undefined)[] | undefined {
  const ids = judged.map(syllable => syllable.syllable.trim());
  if (!ids.every(isToneSyllable)) return undefined;
  const wanted = expected.map(marked => ({ marked, base: toneless(marked) }));
  const heard = ids.map(id => ({ marked: toneMarkedPinyin(id), base: toneMarkedPinyin(`${id.slice(0, -1)}5`) }));
  const table = suffixCosts(wanted, heard);
  const slots: (SyllableAssessment | undefined)[] = expected.map(() => undefined);
  let matched = 0;
  let i = 0;
  let j = 0;
  while (i < wanted.length && j < heard.length) {
    if (table[i]![j] === table[i + 1]![j + 1]! + pairCost(wanted[i]!, heard[j]!)) {
      if (sameSyllable(wanted[i]!, heard[j]!)) {
        matched++;
        slots[i] = judged[j];
      }
      i++;
      j++;
    } else if (table[i]![j] === table[i + 1]![j]! + GAP) i++;
    else j++;
  }
  return matched * 2 < expected.length ? undefined : slots;
}
