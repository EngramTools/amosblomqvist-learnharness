import { dictionary } from "cmu-pronouncing-dictionary";
import { convert, pinyin } from "pinyin-pro";
import type { CoachLocale } from "./judge-types.ts";
import { HAN_CHARACTER, mandarinReadings } from "./mandarin-readings.ts";

export type PronunciationOk = { status: "ok"; value: string; markup: string };
export type PronunciationUnavailable = { status: "unavailable"; reason: string };
export type Pronunciation = PronunciationOk | PronunciationUnavailable;

/** An English word as typed in the reference text. */
type Word = string;
/** One CMUdict Arpabet phone with its optional stress digit, for example "AH0". */
type ArpabetPhone = string;
/** One pinyin-pro syllable with its numeric tone, for example "nü3". */
type PinyinSyllable = string;
/** Text that is safe to place in SSML. */
type Xml = string;

const ARPABET_TO_IPA: Record<string, string> = {
  AA: "ɑ", AE: "æ", AO: "ɔ", AW: "aʊ", AY: "aɪ", B: "b", CH: "tʃ", D: "d",
  DH: "ð", EH: "ɛ", EY: "eɪ", F: "f", G: "ɡ", HH: "h", IH: "ɪ", IY: "i",
  JH: "dʒ", K: "k", L: "l", M: "m", N: "n", NG: "ŋ", OW: "oʊ", OY: "ɔɪ",
  P: "p", R: "ɹ", S: "s", SH: "ʃ", T: "t", TH: "θ", UH: "ʊ", UW: "u",
  V: "v", W: "w", Y: "j", Z: "z", ZH: "ʒ",
};
const XML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

const EN_WORD = /[A-Za-z][A-Za-z'’]*/g;
const PINYIN_TONE = /^([a-züêv]+)([0-5])$/;
const PINYIN_OPTIONS = { toneType: "num", type: "array", nonZh: "spaced", toneSandhi: false } as const;

function escapeXml(text: string): Xml {
  return text.replace(/[&<>"']/g, character => XML_ESCAPES[character] ?? character);
}

function ipaPhone(phone: ArpabetPhone): string | undefined {
  const [, base = "", stress] = /^([A-Z]+)([0-2])?$/.exec(phone) ?? [];
  const unstressed = stress === "0";
  if (base === "AH") return unstressed ? "ə" : "ʌ";
  if (base === "ER") return unstressed ? "ɚ" : "ɝ";
  return ARPABET_TO_IPA[base];
}

function dictionaryPhones(word: Word): string | undefined {
  const key = word.replace(/’/g, "'").toLowerCase();
  return [key, `${key}(2)`].map(entry => (Object.hasOwn(dictionary, entry) ? dictionary[entry] : undefined)).find(Boolean);
}

function ipaPhonesForWord(word: Word): string[] | undefined {
  const ipa = dictionaryPhones(word)?.split(" ").map(ipaPhone);
  return ipa?.every(phone => phone !== undefined) ? (ipa as string[]) : undefined;
}

function ipaForWord(word: Word): string | undefined {
  return ipaPhonesForWord(word)?.join("");
}

function unavailable(reason: string): PronunciationUnavailable {
  return { status: "unavailable", reason };
}

/**
 * A closing quote belongs to the sentence, not to the word handed to CMUdict, unless the
 * dictionary has the apostrophe form itself (doin', ol', goin’), which stays whole.
 */
function splitClosingQuote(matched: Word): [Word, string] {
  const last = matched.at(-1);
  if ((last !== "'" && last !== "’") || ipaForWord(matched)) return [matched, ""];
  return [matched.slice(0, -1), last];
}

function englishPronunciation(text: string): Pronunciation {
  let cursor = 0;
  let markup = "";
  const values: string[] = [];
  for (const match of text.matchAll(EN_WORD)) {
    const index = match.index ?? cursor;
    const [word, closingQuote] = splitClosingQuote(match[0]);
    const ipa = ipaForWord(word);
    if (!ipa) return unavailable(`No CMUdict pronunciation for "${word}".`);
    markup += `${escapeXml(text.slice(cursor, index))}<phoneme alphabet="ipa" ph="${escapeXml(ipa)}">${escapeXml(word)}</phoneme>${escapeXml(closingQuote)}`;
    values.push(ipa);
    cursor = index + match[0].length;
  }
  markup += escapeXml(text.slice(cursor));
  return values.length ? { status: "ok", value: values.join(" "), markup } : unavailable("The reference text has no English words.");
}

/**
 * Azure's zh-CN `sapi` phone set writes the tone as its own token ("ni 3 hao 3"),
 * the neutral tone as 5, and ü as v (üe as ue). pinyin-pro emits "nü3", "lüe4" and "ma0".
 */
function sapiSyllable(syllable: PinyinSyllable): string | undefined {
  const match = PINYIN_TONE.exec(syllable);
  if (!match?.[1] || !match[2]) return undefined;
  const base = match[1].replace(/üe/g, "ue").replace(/ü/g, "v");
  return `${base} ${match[2] === "0" ? "5" : match[2]}`;
}

/** One entry per code point; a length mismatch would shift every phoneme, so fall back to per character. */
function alignedSyllables(text: string, characters: string[]): string[] {
  const syllables = pinyin(text, PINYIN_OPTIONS);
  return syllables.length === characters.length
    ? syllables
    : characters.map(character => pinyin(character, PINYIN_OPTIONS)[0] ?? "");
}

/** Puts the word list's reading over pinyin-pro's for each Han character that has one; counts never change. */
function withWordReadings(text: string, characters: string[], syllables: string[], format: (reading: string) => string): string[] {
  const readings = mandarinReadings(text);
  const hanCount = characters.filter(character => HAN_CHARACTER.test(character)).length;
  // Mixed-script or transformed tokens can shift the syllables; skip rather than misapply readings.
  if (!readings.length || syllables.length !== characters.length || readings.length !== hanCount) return syllables;
  let han = 0;
  return syllables.map((syllable, index) => {
    const reading = HAN_CHARACTER.test(characters[index] ?? "") ? readings[han++] : undefined;
    return reading === undefined ? syllable : format(reading);
  });
}

/** A run of consecutive Chinese characters, or one literal character with no syllables. */
type Segment = { text: string; syllables: string[] };

function segmentMandarin(characters: string[], syllables: string[]): Segment[] {
  const segments: Segment[] = [];
  characters.forEach((character, index) => {
    const syllable = sapiSyllable(syllables[index] ?? "");
    const run = segments.at(-1);
    if (!syllable) segments.push({ text: character, syllables: [] });
    else if (run?.syllables.length) {
      run.text += character;
      run.syllables.push(syllable);
    } else segments.push({ text: character, syllables: [syllable] });
  });
  return segments;
}

function segmentMarkup(segment: Segment): string {
  const text = escapeXml(segment.text);
  return segment.syllables.length ? `<phoneme alphabet="sapi" ph="${segment.syllables.join(" ")}">${text}</phoneme>` : text;
}

function mandarinPronunciation(text: string): Pronunciation {
  const characters = Array.from(text);
  const syllables = withWordReadings(text, characters, alignedSyllables(text, characters),
    // pinyin-pro's numeric form ("you0"), which the SAPI mapping reads.
    reading => convert(reading, { format: "symbolToNum" }));
  const segments = segmentMandarin(characters, syllables);
  const values = segments.flatMap(segment => segment.syllables);
  return values.length
    ? { status: "ok", value: values.join(" "), markup: segments.map(segmentMarkup).join("") }
    : unavailable("The reference text has no Chinese characters.");
}

/** Dictionary pronunciation for the SSML and the cache key, never a model-supplied guess. */
export function pronunciationFor(text: string, locale: CoachLocale): Pronunciation {
  return locale === "zh-CN" ? mandarinPronunciation(text) : englishPronunciation(text);
}

/** What a read-aloud drill expects for one learner-visible token, from the dictionaries only. */
export type ExpectedPronunciation =
  | { kind: "phonemes"; ipa: string[] }
  | { kind: "syllables"; pinyin: string[] }
  | { kind: "missing" };

/** A drill token without its surrounding punctuation; apostrophes and hyphens are part of the word. */
function dictionaryKey(token: string): string {
  return token.toLowerCase().replace(/[^\p{L}'’-]/gu, "");
}

/**
 * Per-word expectation for read-aloud grading: IPA phonemes from CMUdict for en-US, tone-marked
 * pinyin syllables for zh-CN (word list readings over pinyin-pro's). A word CMUdict lacks is `missing`, never guessed.
 */
export function expectedPronunciation(word: Word, locale: CoachLocale): ExpectedPronunciation {
  const key = dictionaryKey(word);
  if (!key) return { kind: "missing" };
  if (locale === "zh-CN") {
    // Base tones, like the reference audio: the drill shows "bù shì" because the audio says it.
    const read = pinyin(key, { type: "array", toneType: "symbol", toneSandhi: false });
    // Words are found in the token as written, so punctuation stripped from the key still separates them.
    const syllables = withWordReadings(word, Array.from(key), read, reading => reading);
    return syllables.length ? { kind: "syllables", pinyin: syllables } : { kind: "missing" };
  }
  const ipa = ipaPhonesForWord(splitClosingQuote(key)[0]);
  return ipa ? { kind: "phonemes", ipa } : { kind: "missing" };
}
