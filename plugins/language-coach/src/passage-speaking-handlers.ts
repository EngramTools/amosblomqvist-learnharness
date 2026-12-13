import type { PluginBackendContext } from "learnharness-plugin-api";
import { assessUnscripted } from "./azure-unscripted.ts";
import type { AzureJudgeOptions } from "./azure-judge.ts";
import { readRecording, readSentenceRecording } from "./audio-input.ts";
import { isRecord } from "./json-record.ts";
import type { AssessmentUnavailable, CoachLocale, PronunciationJudge } from "./judge-types.ts";
import { MANDARIN_UNAVAILABLE, type PassageSegmenter } from "./passage-coverage.ts";
import { findTargetWord, readTarget } from "./passage-understood.ts";
import { gradeReadAloud, splitWords } from "./read-aloud-grade.ts";
import { normalizeTargetLanguage } from "./settings-store.ts";
import type { Vocabulary } from "./vocab-lookup.ts";

export type PassageSpeakingDeps = {
  ctx: PluginBackendContext;
  assertActive: () => void;
  /** The scripted judge the read-aloud drill uses for a locale. */
  judgeFor: (locale: CoachLocale) => PronunciationJudge;
  /** Azure credentials plus test runtime; the free sentence always goes to Azure. */
  azure: () => AzureJudgeOptions;
  vocabulary: Vocabulary;
  segmenter?: PassageSegmenter;
};

function field(input: unknown, name: string): unknown {
  return isRecord(input) ? input[name] : undefined;
}

async function gradePassageWord(deps: PassageSpeakingDeps, input: unknown) {
  const locale = normalizeTargetLanguage(field(input, "locale"));
  const text = typeof field(input, "word") === "string" ? splitWords(field(input, "word") as string).join(" ") : "";
  if (!text) throw new Error("Expected a word.");
  const clip = readRecording({ recording: field(input, "recording") });
  return gradeReadAloud(text, locale, await deps.judgeFor(locale).assess(clip, text, locale));
}

async function assessOwnSentence(deps: PassageSpeakingDeps, input: unknown) {
  const locale = normalizeTargetLanguage(field(input, "locale"));
  const target = readTarget(field(input, "targetWord"));
  const clip = readSentenceRecording({ recording: field(input, "recording") });
  const judged = await assessUnscripted(clip, locale, deps.azure());
  if (judged.status !== "ok") return judged;
  try {
    const { understood, word } = findTargetWord({ locale, recognised: judged.recognised, words: judged.words, targetWord: target, vocabulary: deps.vocabulary, segmenter: deps.segmenter });
    return { status: "ok" as const, recognised: judged.recognised, understood, word, scores: judged.scores, words: judged.words };
  } catch {
    return { status: "unavailable", reason: MANDARIN_UNAVAILABLE } satisfies AssessmentUnavailable;
  }
}

/** The speaking step's handlers. Results go to the learner only; nothing here writes to the learner or review stores. */
export function passageSpeakingHandlers(deps: PassageSpeakingDeps): (() => void)[] {
  const { ctx, assertActive } = deps;
  return [
    ctx.handle("grade-passage-word", input => {
      assertActive();
      return gradePassageWord(deps, input);
    }),
    ctx.handle("assess-own-sentence", input => {
      assertActive();
      return assessOwnSentence(deps, input);
    }),
  ];
}
