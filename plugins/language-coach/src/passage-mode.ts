export type PassageModeName = "read-first" | "listen-first";
export type PassageHistoryEntry = { mode: string; score: number; at: number };

/** Passages per mode that count toward its mean, and the history length at which scoring starts. */
const WINDOW = 6;

/** Mean of the last WINDOW scores of one mode; undefined when the mode has none. */
function recentMean(history: readonly PassageHistoryEntry[], mode: PassageModeName): number | undefined {
  const scores = history.filter(entry => entry.mode === mode).slice(-WINDOW).map(entry => entry.score);
  return scores.length === 0 ? undefined : scores.reduce((sum, score) => sum + score, 0) / scores.length;
}

/** Alternates until there is evidence, then practises the weaker skill (history is oldest first). */
export function nextPassageMode(history: readonly PassageHistoryEntry[]): PassageModeName {
  if (history.length < WINDOW) return history.length % 2 === 0 ? "listen-first" : "read-first";
  const listen = recentMean(history, "listen-first");
  const read = recentMean(history, "read-first");
  if (listen === undefined) return "listen-first";
  if (read === undefined) return "read-first";
  if (Math.abs(listen - read) > 1e-9) return listen < read ? "listen-first" : "read-first";
  return history[history.length - 1]?.mode === "listen-first" ? "read-first" : "listen-first";
}
