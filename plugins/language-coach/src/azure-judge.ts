import type { AssessmentResult, AssessmentUnavailable, CoachLocale, PronunciationJudge } from "./judge-types.ts";
import { mapAzurePronunciationResponse } from "./azure-mapper.ts";
import { buildPronunciationAssessmentHeader } from "./pronunciation-header.ts";

/** One short clip per assessment; stall must not hold the UI open. */
export const AZURE_ASSESS_TIMEOUT_MS = 15_000;

export type AzureJudgeOptions = {
  subscriptionKey: string;
  region: string;
  endpointBase?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
};

export type AzureJudgeRuntime = Pick<AzureJudgeOptions, "endpointBase" | "timeoutMs" | "fetch">;

function speechEndpoint(region: string, locale: CoachLocale, base?: string): string {
  const host = base ?? `https://${region}.stt.speech.microsoft.com`;
  return `${host}/speech/recognition/conversation/cognitiveservices/v1?language=${encodeURIComponent(locale)}&format=detailed`;
}

function unavailable(reason: string): AssessmentUnavailable {
  return { status: "unavailable", reason };
}

async function discardBody(response: Response): Promise<void> {
  try { await response.arrayBuffer(); } catch { /* connection cleanup best-effort */ }
}

/** What one short-audio request needs beyond the credentials; the mapper decides what the body means. */
export type AzureRequest<T> = {
  clip: Uint8Array;
  locale: CoachLocale;
  header: string;
  signal?: AbortSignal;
  map: (body: unknown) => T | AssessmentUnavailable;
  httpFailure: (status: number) => string;
};

export async function postAzureClip<T>(options: AzureJudgeOptions, request: AzureRequest<T>): Promise<T | AssessmentUnavailable> {
  const timeoutMs = options.timeoutMs ?? AZURE_ASSESS_TIMEOUT_MS;
  const http = options.fetch ?? fetch;
  const key = options.subscriptionKey.trim();
  const region = options.region.trim();
  if (!key) return unavailable("Add an Azure Speech key in Language coach settings.");
  if (!region) return unavailable("Add an Azure Speech region in Language coach settings.");
  const controller = new AbortController();
  // A caller that stops grading aborts the request immediately, not only at the timeout.
  const requestSignal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await http(speechEndpoint(region, request.locale, options.endpointBase), {
      method: "POST",
      headers: {
        "Ocp-Apim-Subscription-Key": key,
        "Content-Type": "audio/wav; codecs=audio/pcm; samplerate=16000",
        Accept: "application/json",
        "Pronunciation-Assessment": request.header,
      },
      body: new Blob([Uint8Array.from(request.clip)]),
      signal: requestSignal,
    }).catch(() => null);
    if (!response) {
      return unavailable(timedOut ? "Azure pronunciation assessment timed out." : "Azure pronunciation assessment could not be reached.");
    }
    if (!response.ok) {
      await discardBody(response);
      return unavailable(request.httpFailure(response.status));
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return unavailable(timedOut ? "Azure pronunciation assessment timed out." : "Azure returned an unreadable pronunciation payload.");
    }
    return request.map(body);
  } finally {
    clearTimeout(timer);
  }
}

export function createAzureJudge(options: AzureJudgeOptions): PronunciationJudge {
  return {
    assess: (clip, referenceText, locale, signal) => postAzureClip(options, {
      clip,
      locale,
      signal,
      header: buildPronunciationAssessmentHeader(referenceText, locale),
      map: body => mapAzurePronunciationResponse(body, locale),
      httpFailure: status => `Azure pronunciation assessment failed (${status}).`,
    }) as Promise<AssessmentResult>,
  };
}

/** Direct entry for tests and callers that already hold credentials. */
export async function assess(
  clip: Uint8Array,
  referenceText: string,
  locale: CoachLocale,
  options: AzureJudgeOptions,
): Promise<AssessmentResult> {
  return createAzureJudge(options).assess(clip, referenceText, locale);
}