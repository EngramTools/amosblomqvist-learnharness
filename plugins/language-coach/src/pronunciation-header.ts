import type { CoachLocale } from "./judge-types.ts";

type PronunciationHeader = {
  ReferenceText: string;
  GradingSystem: "HundredMark";
  Granularity: "Phoneme";
  Dimension: "Comprehensive";
  EnableMiscue: boolean;
  PhonemeAlphabet: "IPA" | "SAPI";
  NBestPhonemeCount: number;
  EnableProsodyAssessment?: boolean;
};

function buildHeader(referenceText: string, locale: CoachLocale, enableMiscue: boolean): string {
  const header: PronunciationHeader = {
    ReferenceText: referenceText,
    GradingSystem: "HundredMark",
    Granularity: "Phoneme",
    Dimension: "Comprehensive",
    EnableMiscue: enableMiscue,
    PhonemeAlphabet: locale === "zh-CN" ? "SAPI" : "IPA",
    NBestPhonemeCount: 5,
  };
  if (locale === "en-US") header.EnableProsodyAssessment = true;
  // Azure's short-audio REST contract wants Base64-encoded UTF-8 JSON in this header.
  return Buffer.from(JSON.stringify(header), "utf8").toString("base64");
}

export function buildPronunciationAssessmentHeader(referenceText: string, locale: CoachLocale): string {
  return buildHeader(referenceText, locale, true);
}

/** Unscripted assessment: an empty reference text and no miscue detection, since there is nothing to compare against. */
export function buildUnscriptedAssessmentHeader(locale: CoachLocale): string {
  return buildHeader("", locale, false);
}
