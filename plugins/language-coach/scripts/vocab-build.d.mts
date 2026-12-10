export type Pin = { name: string; url: string; sha256: string };
export type MandarinPins = { hsk: Pin; cedict: Pin };
export type FetchFile = (url: string) => Promise<Uint8Array>;
export const MANDARIN_PINS: MandarinPins;
export function buildMandarinVocab(options: { cacheDirectory: string; outputDirectory: string; fetchFile: FetchFile; pins?: MandarinPins }): Promise<void>;
