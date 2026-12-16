import type { EnglishPins, FetchFile, Pin } from "./vocab-build.d.mts";
export const ENGLISH_PINS: EnglishPins;
export function buildEnglishVocab(options: { cacheDirectory: string; outputDirectory?: string; stagingDirectory?: string; fetchFile: FetchFile; pins?: EnglishPins; pinnedBytes?: (pin: Pin, cacheDirectory: string, fetchFile: FetchFile) => Promise<Uint8Array> }): Promise<void>;
export function normalizeSurface(surface: string): string;
export function readCefrWorkbook(buffer: Uint8Array): [string, string][];
export function buildEnglishTable(rows: [string, string][], ecdictRows: { word: string; phonetic: string; glosses: string[]; forms: string[] }[]): { json: [string, number, string, string[]][]; aliases: Map<string, { headword: string; band: number }>; inflections: Map<string, { headword: string; band: number }> };
export function parseEcdict(csv: string): { word: string; phonetic: string; glosses: string[]; forms: string[] }[];
