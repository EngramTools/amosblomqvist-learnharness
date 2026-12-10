import type { FetchFile, MandarinPins } from "./vocab-build.mjs";
export function runBuild(options?: { rootDirectory?: string; distDirectory?: string; cacheDirectory?: string; pins?: MandarinPins; fetchFile?: FetchFile }): Promise<void>;
