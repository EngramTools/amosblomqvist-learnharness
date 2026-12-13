import type { AssessmentUnavailable, CoachLocale } from "./judge-types.ts";
import { postAzureClip, type AzureJudgeOptions } from "./azure-judge.ts";
import { mapAzureUnscriptedResponse, type UnscriptedAssessment } from "./azure-mapper.ts";
import { buildUnscriptedAssessmentHeader } from "./pronunciation-header.ts";

/** Judges a free sentence over the short-audio REST endpoint with an empty reference text. */
export function assessUnscripted(
  clip: Uint8Array,
  locale: CoachLocale,
  options: AzureJudgeOptions,
): Promise<UnscriptedAssessment | AssessmentUnavailable> {
  return postAzureClip(options, {
    clip,
    locale,
    header: buildUnscriptedAssessmentHeader(locale),
    map: body => mapAzureUnscriptedResponse(body, locale),
    // A 400 here is how Azure refusing an empty ReferenceText would show up, so the status is named.
    httpFailure: status => `Azure returned HTTP ${status}`,
  });
}
