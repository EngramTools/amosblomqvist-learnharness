export type Pin = { name: string; url: string; sha256: string };
export type MandarinPins = { hsk: Pin; cedict: Pin };
export type EnglishPins = { cefrj: Pin; ecdict: Pin };
export type FetchFile = (url: string) => Promise<Uint8Array>;
export const MANDARIN_PINS: MandarinPins;
export const ENGLISH_PINS: EnglishPins;
export function buildMandarinVocab(options: { cacheDirectory: string; outputDirectory: string; fetchFile: FetchFile; pins?: MandarinPins }): Promise<void>;
export function buildEnglishVocab(options: { cacheDirectory: string; outputDirectory: string; fetchFile: FetchFile; pins?: EnglishPins }): Promise<void>;
export function buildVocab(options: { cacheDirectory: string; outputDirectory: string; fetchFile: FetchFile; pins?: MandarinPins; englishPins?: EnglishPins }): Promise<void>;
