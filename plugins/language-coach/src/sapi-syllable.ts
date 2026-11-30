import { convert } from "pinyin-pro";
import type { SyllableAssessment } from "./judge-types.ts";

type Entry = Record<string, unknown>;

/** Space-separated SAPI label from a compact id, for example `"ni3"` → `"ni 3"`. */
export function sapiPhonemeFromCompact(compact: string): string {
  const tone = compact.at(-1);
  if (!tone || !/^[0-5]$/.test(tone)) return compact;
  return `${compact.slice(0, -1)} ${tone}`;
}

/** Compact Azure SAPI syllable id without the space, for example `"ni3"`. */
export function compactSapiLabel(phoneme: string): string | undefined {
  const parts = phoneme.trim().split(/\s+/);
  const tone = parts.at(-1);
  if (!tone || !/^[0-5]$/.test(tone) || parts.length < 2) return undefined;
  return `${parts.slice(0, -1).join("")}${tone}`;
}

/** Tone-marked pinyin from a compact SAPI id; Azure's neutral tone 5 is unmarked. */
export function toneMarkedPinyin(compact: string): string {
  if (compact.endsWith("5")) {
    return convert(`${compact.slice(0, -1)}0`, { format: "numToSymbol" });
  }
  return convert(compact, { format: "numToSymbol" });
}

export function mapSapiSyllable(phoneme: Entry, readScore: (entry: Entry) => number): SyllableAssessment | undefined {
  const label = typeof phoneme.Phoneme === "string" ? phoneme.Phoneme : "";
  const compact = compactSapiLabel(label);
  if (!compact) return undefined;
  return { syllable: compact, pinyin: toneMarkedPinyin(compact), score: readScore(phoneme) };
}