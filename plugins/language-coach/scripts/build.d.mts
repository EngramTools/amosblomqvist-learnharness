import type { EnglishPins, FetchFile, MandarinPins } from "./vocab-build.mjs";
export function runBuild(options?: { rootDirectory?: string; distDirectory?: string; cacheDirectory?: string; pins?: MandarinPins; englishPins?: EnglishPins; fetchFile?: FetchFile }): Promise<void>;
export function isBuildEntry(scriptPath?: string): boolean;
