import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addDict, removeDict, segment, OutputFormat } from "pinyin-pro";
import type { CoachLocale } from "./judge-types.ts";
import type { WordLookup } from "./vocab-lookup.ts";

/** The zh-CN segmenter: raw text in, one segment word per entry, so an override can feed deterministic segments. */
export type PassageSegmenter = (text: string) => string[];

export type PassageCheckInput = {
  locale: CoachLocale;
  text: string;
  plannedWords: string[];
  names: string[];
  /** Headwords the learner already knows: every list word below the working band plus the bank's known minus its learning. */
  known: ReadonlySet<string>;
  /** Resolves a surface form to its list entry, if the word list has one. */
  lookup: (surface: string) => WordLookup;
  workingLevel: number;
  /** Overrides the real pinyin-pro + modern-dictionary segmenter (tests only). */
  segmenter?: PassageSegmenter;
  /** Overrides the `modern` dictionary loader (tests only); a failed load is the Mandarin-unavailable problem. */
  dictionaryLoader?: () => unknown;
};

export type PassageCheckResult = { accepted: true } | { accepted: false; problems: string[] };

export const PASSAGE_MIN_COVERAGE = 95;
export const MANDARIN_UNAVAILABLE = "Mandarin word data is unavailable";

const EN_WORD_COUNT = { min: 120, max: 200 } as const;
const ZH_HAN_COUNT = { min: 100, max: 200 } as const;
const PLANNED_COUNT = { min: 3, max: 5 } as const;
const EN_TOKEN = /[A-Za-z]+(?:[-'’][A-Za-z]+)*|\d+/g;
const HAN_GLOBAL = /[\p{Script=Han}]/gu;
const HAN_SEGMENT = /^\p{Script=Han}+$/u;

const PASSAGE_DICTIONARY = "lh-passage";
/** The HSK list's longest headword is 4 characters (不好意思); merging stops well past it so a long run stays cheap. */
const MAX_MERGED_WORD_LENGTH = 8;

/** The `modern` segmentation dictionary: `{ word: [pinyin, rate, property] }`, the shape pinyin-pro's `addDict` takes. */
type ModernDictionary = Record<string, [string, number, string]>;

/** This module's directory: the bundle's directory in a build, the source directory in a checkout. */
const moduleDirectory = typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));

/** Where the dictionary file is: the copy the build ships next to the bundle, else the package's own file. */
function dictionaryFile(): string {
  const shipped = path.join(moduleDirectory, "modern.json");
  if (existsSync(shipped)) return shipped;
  return createRequire(path.join(moduleDirectory, "dictionary.js")).resolve("@pinyin-pro/data/modern.json");
}

let cachedDictionary: ModernDictionary | undefined;

/** The dictionary, read on first use. It is loaded lazily, so a missing or unreadable dictionary cannot keep the
 *  plugin from starting: the zh-CN check reports the Mandarin word data as unavailable instead. */
function loadModernDictionary(): ModernDictionary {
  if (!cachedDictionary) cachedDictionary = JSON.parse(readFileSync(dictionaryFile(), "utf8")) as ModernDictionary;
  return cachedDictionary;
}

/** Runs `use` with the `modern` dictionary installed under its own name, and removes it in `finally`:
 *  pinyin-pro's dictionaries are process-wide, and `modern` left installed would change every later `pinyin()`
 *  reading (read-aloud grading, drill hints, reference audio). Installing it costs about 35-40 ms per call. */
function withPassageDictionary<T>(dictionary: ModernDictionary, use: () => T): T {
  addDict(dictionary, PASSAGE_DICTIONARY);
  try {
    return use();
  } finally {
    removeDict(PASSAGE_DICTIONARY);
  }
}

/** The real zh-CN segmenter: pinyin-pro with the pinned `modern` dictionary from `@pinyin-pro/data`.
 *  `nonZh: "consecutive"` keeps Latin words and digit runs whole, so each is one token (unknown / known). */
export function mandarinSegments(text: string, dictionaryLoader: () => unknown = loadModernDictionary): string[] {
  return withPassageDictionary(dictionaryLoader() as ModernDictionary, () =>
    segment(text, { format: OutputFormat.AllArray, nonZh: "consecutive" }))
    .map(chars => chars.map(item => item.origin).join(""));
}

type WordToken = { kind: "word"; surface: string; entry: WordLookup };
type NumberToken = { kind: "number"; surface: string };
type PassageToken = WordToken | NumberToken;

type NameMatch = { name: string; occurrences: number };

type PlannedProblem = { surface: string; problem: string };

const isNumberToken = (token: PassageToken): token is NumberToken => token.kind === "number";
const isWordToken = (token: PassageToken): token is WordToken => token.kind === "word";

/** en-US: exact, case-sensitive, word-bounded, with a trailing possessive 's belonging to the name span. */
function matchEnglishName(text: string, name: string): Array<[number, number]> {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?<![A-Za-z])${escaped}(?:['’]s)?(?![A-Za-z])`, "g");
  return [...text.matchAll(pattern)].map(match => [match.index, match.index + match[0].length] as [number, number]);
}

/** zh-CN: a plain substring; the segmenter never sees the span. */
function matchChineseName(text: string, name: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let start = 0;
  for (;;) {
    const index = text.indexOf(name, start);
    if (index < 0) return spans;
    spans.push([index, index + name.length]);
    start = index + name.length;
  }
}

function maskSpans(text: string, spans: Array<[number, number]>): string {
  let masked = text;
  for (const [start, end] of [...spans].sort((a, b) => b[0] - a[0])) {
    masked = masked.slice(0, start) + " ".repeat(end - start) + masked.slice(end);
  }
  return masked;
}

/** Longest name first, so a shorter declared name never matches inside a longer one; each occurrence is one known token.
 *  A name listed twice is one name: matching it a second time would find nothing and report it as absent. */
function matchDeclaredNames(locale: CoachLocale, text: string, names: string[]): { matches: NameMatch[]; masked: string } {
  const matches: NameMatch[] = [];
  let masked = text;
  for (const name of [...new Set(names)].sort((a, b) => b.length - a.length)) {
    // A blank name would match zero-width everywhere (and never advance in zh-CN), so it matches nothing.
    const spans = !name.trim() ? [] : locale === "en-US" ? matchEnglishName(masked, name) : matchChineseName(masked, name);
    matches.push({ name, occurrences: spans.length });
    masked = maskSpans(masked, spans);
  }
  return { matches, masked };
}

/** en-US tokens: letter words (apostrophes and hyphens stay inside) and digit runs; names were masked out already. */
function tokenizeEnglish(masked: string, lookup: PassageCheckInput["lookup"]): PassageToken[] {
  const tokens: PassageToken[] = [];
  for (const match of masked.matchAll(EN_TOKEN)) {
    const surface = match[0];
    tokens.push(/\d/.test(surface) ? { kind: "number", surface } : { kind: "word", surface, entry: lookup(surface) });
  }
  return tokens;
}

const isHanCharacter = (character: string) => /\p{Script=Han}/u.test(character);
const isLatinCharacter = (character: string) => /\p{Script=Latin}/u.test(character);
const isDigitCharacter = (character: string) => /[0-9]/.test(character);

/** The list word token for `surface`, when the word list holds it. */
function listWordToken(surface: string, lookup: PassageCheckInput["lookup"]): WordToken | undefined {
  const entry = lookup(surface);
  return entry.status === "found" ? { kind: "word", surface, entry } : undefined;
}

/** Greedy longest match: the longest prefix of the run that is a list word; a char with no list word becomes one unknown token. */
function longestListWord(run: string, start: number, lookup: PassageCheckInput["lookup"]): WordToken | undefined {
  for (let end = run.length; end > start; end--) {
    const word = listWordToken(run.slice(start, end), lookup);
    if (word) return word;
  }
  return undefined;
}

/** A segment the word list does not hold is re-split: Han runs greedily against the list, digit runs are known numbers,
 *  Latin runs are unknown words, and punctuation and whitespace are not tokens. */
function reSplitSegment(segmentWord: string, lookup: PassageCheckInput["lookup"]): PassageToken[] {
  const tokens: PassageToken[] = [];
  let index = 0;
  while (index < segmentWord.length) {
    const character = segmentWord.charAt(index);
    if (isDigitCharacter(character)) {
      let end = index + 1;
      while (end < segmentWord.length && isDigitCharacter(segmentWord.charAt(end))) end++;
      tokens.push({ kind: "number", surface: segmentWord.slice(index, end) });
      index = end;
    } else if (isLatinCharacter(character)) {
      let end = index + 1;
      while (end < segmentWord.length && isLatinCharacter(segmentWord.charAt(end))) end++;
      tokens.push({ kind: "word", surface: segmentWord.slice(index, end), entry: { status: "no-entry" } });
      index = end;
    } else if (isHanCharacter(character)) {
      const word = longestListWord(segmentWord, index, lookup);
      if (word) {
        tokens.push(word);
        index += word.surface.length;
      } else {
        tokens.push({ kind: "word", surface: character, entry: { status: "no-entry" } });
        index += 1;
      }
    } else {
      index += 1;
    }
  }
  return tokens;
}

/** Greedy longest match across a run of adjacent Han segments: the longest list word made of whole segments from
 *  `start`, so a known word the segmenter split (分|钟, 不|客气) counts as that word. Boundaries inside a segment are
 *  never crossed, so 研究|生命 does not become 研究生|命. */
function longestSegmentRunWord(segments: string[], start: number, lookup: PassageCheckInput["lookup"]): { token: WordToken; next: number } | undefined {
  const first = segments[start]!;
  const single = listWordToken(first, lookup);
  let best = single && { token: single, next: start + 1 };
  let surface = first;
  // The merge only continues while the merged text stays all Han, so a non-Han segment is never merged.
  for (let end = start + 1; end < segments.length && HAN_SEGMENT.test(surface + segments[end]); end++) {
    surface += segments[end];
    if (surface.length > MAX_MERGED_WORD_LENGTH) break;
    const merged = listWordToken(surface, lookup);
    if (merged) best = { token: merged, next: end + 1 };
  }
  return best;
}

/** zh-CN tokens: the longest list word over adjacent segments, else the segment re-split; a failed segmenter is the
 *  single Mandarin-unavailable problem. */
function tokenizeMandarin(masked: string, input: PassageCheckInput): PassageToken[] | "unavailable" {
  let segments: string[];
  try {
    segments = input.segmenter ? input.segmenter(masked) : mandarinSegments(masked, input.dictionaryLoader);
  } catch {
    return "unavailable";
  }
  const tokens: PassageToken[] = [];
  for (let index = 0; index < segments.length;) {
    const word = longestSegmentRunWord(segments, index, input.lookup);
    if (word) {
      tokens.push(word.token);
      index = word.next;
    } else {
      tokens.push(...reSplitSegment(segments[index]!, input.lookup));
      index += 1;
    }
  }
  return tokens;
}

function declaredNameProblems(names: string[], matches: NameMatch[], lookup: PassageCheckInput["lookup"], workingLevel: number): string[] {
  const occurrencesOf = new Map(matches.map(match => [match.name, match.occurrences]));
  return [...new Set(names)]
    .sort()
    .flatMap(name => {
      if (occurrencesOf.get(name) === 0) return [`Declared name "${name}" does not appear in the text.`];
      const entry = lookup(name);
      if (entry.status === "found" && entry.band >= workingLevel) {
        return [`Declared name "${name}" is a list word at or above the learner's level.`];
      }
      return [];
    });
}

function lengthProblem(locale: CoachLocale, text: string, wordCount: number): string[] {
  if (locale === "en-US") {
    if (wordCount < EN_WORD_COUNT.min || wordCount > EN_WORD_COUNT.max) {
      return [`Text has ${wordCount} words, needs ${EN_WORD_COUNT.min} to ${EN_WORD_COUNT.max}.`];
    }
    return [];
  }
  const hanCharacters = text.match(HAN_GLOBAL)?.length ?? 0;
  if (hanCharacters < ZH_HAN_COUNT.min || hanCharacters > ZH_HAN_COUNT.max) {
    return [`Text has ${hanCharacters} characters, needs ${ZH_HAN_COUNT.min} to ${ZH_HAN_COUNT.max}.`];
  }
  return [];
}

/** The plan rules: 3 to 5 words, no duplicates after headword mapping, each in the list at or above the band, not known, used twice. */
function plannedWordProblems(
  plannedWords: string[],
  wordTokens: WordToken[],
  lookup: PassageCheckInput["lookup"],
  known: ReadonlySet<string>,
  workingLevel: number,
): { problems: string[]; plannedHeadwords: Set<string> } {
  const problems: string[] = [];
  if (plannedWords.length < PLANNED_COUNT.min || plannedWords.length > PLANNED_COUNT.max) {
    problems.push(`Plan ${PLANNED_COUNT.min} to ${PLANNED_COUNT.max} new words, got ${plannedWords.length}.`);
  }
  const entries = plannedWords.map(surface => {
    const entry = lookup(surface);
    return entry.status === "found"
      ? { surface, headword: entry.headword, band: entry.band }
      : { surface, headword: surface.toLowerCase(), band: undefined };
  });
  const perWord: PlannedProblem[] = [];
  const seenHeadwords = new Set<string>();
  const duplicatedHeadwords = new Set<string>();
  for (const entry of entries) {
    const key = entry.headword.toLowerCase();
    if (seenHeadwords.has(key)) duplicatedHeadwords.add(key);
    seenHeadwords.add(key);
  }
  // The canonical headword is named, so the message does not depend on which surface the model listed first.
  for (const headword of duplicatedHeadwords) perWord.push({ surface: headword, problem: `Planned word "${headword}" is duplicated.` });
  const plannedHeadwords = new Set(entries.filter(entry => entry.band !== undefined).map(entry => entry.headword));
  for (const entry of entries) {
    if (entry.band === undefined) {
      perWord.push({ surface: entry.surface, problem: `Planned word "${entry.surface}" is not in the word list.` });
    } else if (entry.band < workingLevel) {
      perWord.push({ surface: entry.surface, problem: `Planned word "${entry.surface}" is below the learner's level.` });
    } else if (known.has(entry.headword)) {
      perWord.push({ surface: entry.surface, problem: `Planned word "${entry.surface}" is already known.` });
    }
  }
  const usage = new Map<string, number>();
  for (const token of wordTokens) {
    if (token.entry.status !== "found" || !plannedHeadwords.has(token.entry.headword)) continue;
    usage.set(token.entry.headword, (usage.get(token.entry.headword) ?? 0) + 1);
  }
  for (const entry of entries) {
    if (entry.band === undefined) continue;
    const count = usage.get(entry.headword) ?? 0;
    if (count < 2) {
      perWord.push({ surface: entry.surface, problem: `Planned word "${entry.headword}" used ${count} ${count === 1 ? "time" : "times"}, needs 2.` });
    }
  }
  problems.push(...perWord.sort((a, b) => a.surface.localeCompare(b.surface)).map(entry => entry.problem));
  return { problems, plannedHeadwords };
}

/** A list word at or above the band that is neither known nor planned is its own problem; each surface is named once. */
function unknownListWordProblems(
  wordTokens: WordToken[],
  known: ReadonlySet<string>,
  workingLevel: number,
  plannedHeadwords: ReadonlySet<string>,
): string[] {
  const surfaces: string[] = [];
  for (const token of wordTokens) {
    if (token.entry.status !== "found") continue;
    const { headword, band } = token.entry;
    if (band < workingLevel || known.has(headword) || plannedHeadwords.has(headword)) continue;
    if (!surfaces.includes(token.surface)) surfaces.push(token.surface);
  }
  return surfaces.map(surface => `Unknown list word: "${surface}" (not planned).`);
}

/** Planned occurrences are exempt from both sides; names and numbers count as known. */
function coverageProblem(
  tokens: PassageToken[],
  nameTokens: number,
  known: ReadonlySet<string>,
  plannedHeadwords: ReadonlySet<string>,
): string[] {
  let remainingTotal = nameTokens;
  let remainingKnown = nameTokens;
  const unknownTokens: string[] = [];
  for (const token of tokens) {
    if (isNumberToken(token)) {
      remainingTotal += 1;
      remainingKnown += 1;
      continue;
    }
    if (token.entry.status === "found" && plannedHeadwords.has(token.entry.headword)) continue;
    remainingTotal += 1;
    if (token.entry.status === "found" && known.has(token.entry.headword)) {
      remainingKnown += 1;
    } else if (!unknownTokens.includes(token.surface)) {
      unknownTokens.push(token.surface);
    }
  }
  if (remainingTotal === 0) return [];
  const percentage = Math.floor((remainingKnown * 100) / remainingTotal);
  if (percentage >= PASSAGE_MIN_COVERAGE) return [];
  const names = unknownTokens.length > 0 ? ` Unknown tokens: ${unknownTokens.map(token => `"${token}"`).join(", ")}.` : "";
  return [`Coverage is ${percentage}%, needs ${PASSAGE_MIN_COVERAGE}%.${names}`];
}

/** Whether `passage` passes every rule; the returned problems tell the model exactly what to change. */
export function checkPassage(input: PassageCheckInput): PassageCheckResult {
  const { locale, text, plannedWords, names, known, lookup, workingLevel } = input;
  const { matches, masked } = matchDeclaredNames(locale, text, names);
  const tokens = locale === "en-US" ? tokenizeEnglish(masked, lookup) : tokenizeMandarin(masked, input);
  if (tokens === "unavailable") return { accepted: false, problems: [MANDARIN_UNAVAILABLE] };
  const wordTokens = tokens.filter(isWordToken);
  const nameTokens = [...matches.values()].reduce((sum, match) => sum + match.occurrences, 0);

  const plan = plannedWordProblems(plannedWords, wordTokens, lookup, known, workingLevel);
  const problems = [
    ...declaredNameProblems(names, matches, lookup, workingLevel),
    // A declared name is masked out of the tokens, but it is still a word of the passage.
    ...lengthProblem(locale, text, wordTokens.length + nameTokens),
    ...plan.problems,
    ...unknownListWordProblems(wordTokens, known, workingLevel, plan.plannedHeadwords),
    ...coverageProblem(tokens, nameTokens, known, plan.plannedHeadwords),
  ];
  return problems.length > 0 ? { accepted: false, problems } : { accepted: true };
}
