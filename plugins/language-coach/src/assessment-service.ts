import type { CoachLocale } from "./judge-types.ts";

/** The speech service that assesses a clip in this target language. */
export type AssessmentService = "Azure" | "TonePerfect";

/** TonePerfect assesses Mandarin clips only when its key is saved; Azure covers everything else. */
export function assessmentService(targetLanguage: CoachLocale, tonePerfectConfigured: boolean): AssessmentService {
  return targetLanguage === "zh-CN" && tonePerfectConfigured ? "TonePerfect" : "Azure";
}
