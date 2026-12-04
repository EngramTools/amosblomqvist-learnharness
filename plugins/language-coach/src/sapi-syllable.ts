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

/** A compact SAPI syllable id: base letters and the tone digit, for example `"ma1"`. */
export function isToneSyllable(label: string): boolean {
  return /^[a-züêv]+[0-5]$/.test(label.trim());
}

/**
 * Pinyin spelling of a SAPI base: Azure writes ü as `v`, and writes üe as `ue` after l or n
 * (`lue 4` for 略), where pinyin-pro needs the ü to tell it from the plain `ue` of j, q, x and y.
 */
function pinyinBase(base: string): string {
  return base.replace(/v/g, "ü").replace(/^([ln])ue/, "$1üe");
}

/** Tone-marked pinyin from a compact SAPI id; Azure's neutral tone 5 is unmarked. */
export function toneMarkedPinyin(compact: string): string {
  const label = compact.trim();
  // Only a syllable label is converted; anything else is shown as it came.
  if (!isToneSyllable(label)) return label;
  const tone = label.endsWith("5") ? "0" : label.slice(-1);
  return convert(`${pinyinBase(label.slice(0, -1))}${tone}`, { format: "numToSymbol" });
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function timingFromTicks(phoneme: Entry): { start?: number; end?: number } {
  const offset = readFiniteNumber(phoneme.Offset);
  const duration = readFiniteNumber(phoneme.Duration);
  if (offset === undefined || duration === undefined) return {};
  return { start: offset / 1e7, end: (offset + duration) / 1e7 };
}

export function mapSapiSyllable(phoneme: Entry, readScore: (entry: Entry) => number): SyllableAssessment | undefined {
  const label = typeof phoneme.Phoneme === "string" ? phoneme.Phoneme : "";
  const compact = compactSapiLabel(label);
  if (!compact) return undefined;
  return { syllable: compact, pinyin: toneMarkedPinyin(compact), score: readScore(phoneme), ...timingFromTicks(phoneme) };
}