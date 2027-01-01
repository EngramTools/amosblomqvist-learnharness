import path from "node:path";
import type { PluginBackendContext, PluginQuestionGradingContext, PluginQuestionTypeDefinition } from "learnharness-plugin-api";
import type { SyllableTiming } from "./judge-types.ts";
import type { AssessmentResult, CoachLocale, PronunciationJudge } from "./judge-types.ts";
import { assess, createAzureJudge, type AzureJudgeRuntime } from "./azure-judge.ts";
import { createTonePerfectJudge, type TonePerfectJudgeRuntime } from "./toneperfect-judge.ts";
import { assessmentService } from "./assessment-service.ts";
import { decodeClip, readRecording } from "./audio-input.ts";
import { readPitch, saveClip, storePitch } from "./clip-store.ts";
import { isRecord } from "./json-record.ts";
import { drillHints } from "./drill-hints.ts";
import { definition as readAloudDefinition, type ReadAloudAnswer, type ReadAloudPayload, type ReadAloudResult } from "./read-aloud-contract.ts";
import { definition as pronunciationLessonDefinition, LESSON_PAIRS_OPERATION, pronunciationLessonInstructions } from "./pronunciation-lesson-contract.ts";
import { isPronunciationContrast } from "./pronunciation-contrasts.ts";
import { generateLessonPairs } from "./pronunciation-pairs.ts";
import { gradeReadAloud, splitWords } from "./read-aloud-grade.ts";
import { openingInstructions, pronunciationMethod, readAloudInstructions } from "./read-aloud-contract.ts";
import { definition as passageDefinition, passageInstructions } from "./passage-contract.ts";
import type { PassageSegmenter } from "./passage-coverage.ts";
import { placementHandlers, placementQuestionType } from "./placement-question.ts";
import { placementInstructions } from "./placement-contract.ts";
import { tokenizePassageText } from "./passage-tokens.ts";
import { synthesizePassage, PASSAGE_TTS_TIMEOUT_MS, type PassageAudioResult } from "./passage-tts.ts";
import { passageQuestionType } from "./passage-question.ts";
import { gradePassageAnswerHandler, passageAgentHandlers } from "./passage-agent.ts";
import {
  synthesizeReference,
  type ReferenceAudioResult,
  type ReferenceTtsRuntime,
} from "./reference-tts.ts";
import { passageSpeakingHandlers } from "./passage-speaking-handlers.ts";
import { LearnerStore } from "./learner-store.ts";
import { LEARNER_PROFILE_INSTRUCTIONS, learnerProfileTools } from "./learner-profile-tools.ts";
import { ReviewStore } from "./review-store.ts";
import { createSpokenReviewProblem } from "./spoken-review-problem.ts";
import { spokenReviewInstructions } from "./spoken-review-contract.ts";
import { dueSpokenReviewTool } from "./spoken-review-tool.ts";
import { createWordReviewProblem, wordReviewOptions } from "./word-review-problem.ts";
import { wordReviewInstructions } from "./word-review-contract.ts";
import { dueWordReviewTool } from "./word-review-tool.ts";
import { attachReferenceTimings, referenceJudgeFor, resolveReferenceTimings } from "./reference-timings.ts";
import { acceptTimings, alignedSyllableTimings, computePitchOverlay } from "./read-aloud-pitch.ts";
import type { PitchOverlay } from "./read-aloud-contract.ts";
import { pronunciationFor } from "./pronunciation.ts";
import { setMandarinReadings } from "./mandarin-readings.ts";
import { normalizeVoice } from "./voice-config.ts";
import { loadVocabulary, lookupWord, type Vocabulary } from "./vocab-lookup.ts";
import { weakObservations } from "./weak-sounds.ts";
import {
  loadSettings,
  normalizeFirstLanguage,
  normalizeRegion,
  normalizeTargetLanguage,
  coachProfile,
  publicSettings,
  readSpeechKey,
  readTonePerfectKey,
  saveSettings,
  voiceFor,
  type CoachProfile,
  type PublicSettings,
  type StoredSettings,
} from "./settings-store.ts";

export type LanguageCoachBackendOptions = {
  judge?: AzureJudgeRuntime;
  tonePerfectJudge?: TonePerfectJudgeRuntime;
  referenceTts?: ReferenceTtsRuntime;
  /** Injectable clock for tests; production uses Date.now. */
  now?: () => number;
  /** Overrides the zh-CN passage segmenter (tests only); production uses pinyin-pro with the modern dictionary. */
  segmenter?: PassageSegmenter;
};

/** Azure assesses at most 30 s of speech, so a longer reference text can never be read in one clip. */
const REFERENCE_TEXT_MAX_LENGTH = 500;

/** The teacher gets this line with the passage instructions; the practice agent poses questions too, so it needs the line as well. */
const PRACTICE_PASSAGE_MODE_INSTRUCTION = "Use the mode that learner_profile reports as nextPassageMode and ask for nothing else: the plugin schedules it and rejects any other mode.";

function readText(input: unknown, field: "referenceText" | "text"): string {
  if (!isRecord(input) || typeof input[field] !== "string") throw new Error("Expected reference text.");
  const text = input[field].trim();
  if (!text) throw new Error("The reference text must not be blank.");
  if (text.length > REFERENCE_TEXT_MAX_LENGTH) {
    throw new Error(`The reference text must be at most ${REFERENCE_TEXT_MAX_LENGTH} characters.`);
  }
  return text;
}

function readLocale(input: unknown, settings: StoredSettings): CoachLocale {
  if (isRecord(input) && input.locale !== undefined) return normalizeTargetLanguage(input.locale);
  return settings.targetLanguage ?? "en-US";
}

/** Only a lesson-card drill opts in; the settings view's provider test is not a drill and must not feed the review queue. */
function requestsWeakSoundTracking(input: unknown): boolean {
  return isRecord(input) && input.recordWeakSounds === true;
}

/** The registered read-aloud question: gradeAnswer runs the pronunciation judge
 *  on the saved recording and merges per-sound results with dictionary expectations. */
export function readAloudQuestionType(
  options: LanguageCoachBackendOptions,
  settings: () => StoredSettings,
  dataDirectory: string,
  reviews?: ReviewStore,
): PluginQuestionTypeDefinition {
  return {
    ...readAloudDefinition,
    gradeAnswer: async (context: PluginQuestionGradingContext<unknown, unknown>) => {
      const gradingContext = context as unknown as PluginQuestionGradingContext<ReadAloudPayload, ReadAloudAnswer>;
      gradingContext.signal.throwIfAborted();
      const locale = normalizeTargetLanguage(gradingContext.input.payload.language);
      const text = splitWords(gradingContext.input.payload.text).join(" ");
      if (!text) throw new Error("The drill text must contain at least one word.");
      const clip = readRecording(gradingContext.answer, dataDirectory);
      const judged = await judgeFor(settings(), locale, options).assess(clip, text, locale, gradingContext.signal);
      const result = gradeReadAloud(text, locale, judged);
      recordWeakSounds(reviews, locale, result, options.now ?? Date.now);
      // Pitch is additive and only exists for a graded drill: an unavailable judge saves no pitch.
      if (result.status !== "ok") return result;
      const pitch = await pitchOverlayFor(gradingContext, locale, text, judged, clip, settings(), options, dataDirectory);
      return pitch === undefined ? result : { ...result, pitch: storePitch(dataDirectory, pitch) };
    },
  };
}

/** Pitch is additive: any failure on the way leaves the graded words untouched. */
async function pitchOverlayFor(
  context: PluginQuestionGradingContext<ReadAloudPayload, ReadAloudAnswer>,
  locale: CoachLocale,
  text: string,
  judged: AssessmentResult,
  clip: Uint8Array,
  settings: StoredSettings,
  options: LanguageCoachBackendOptions,
  dataDirectory: string,
): Promise<PitchOverlay | undefined> {
  if (locale !== "zh-CN") return undefined;
  // A stopped drill asks for nothing more: no reference request is started.
  if (context.signal.aborted) return undefined;
  try {
    const reference = await resolveReferenceForPitch(text, locale, settings, options, dataDirectory, context.signal);
    return computePitchOverlay({
      learnerWav: clip,
      referenceWav: reference?.audio,
      learnerTimings: alignedSyllableTimings(judged, text, locale),
      referenceTimings: reference?.timings ?? null,
      text,
      locale,
    });
  } catch {
    return { mode: "unavailable", reason: "The pitch overlay could not be computed." };
  }
}

/** The grading signal reaches the reference request: a stopped drill never waits for Azure. */
function signalForwardingFetch(base: typeof fetch | undefined, signal: AbortSignal): typeof fetch {
  const http = base ?? fetch;
  return (input, init) => {
    const signals = [init?.signal, signal].filter((value): value is AbortSignal => value !== undefined && value !== null);
    return http(input, { ...init, signal: AbortSignal.any(signals) });
  };
}

/** The cached reference clip with its #48 timings, or undefined when unavailable. */
async function resolveReferenceForPitch(
  text: string,
  locale: CoachLocale,
  settings: StoredSettings,
  options: LanguageCoachBackendOptions,
  dataDirectory: string,
  signal: AbortSignal,
): Promise<{ audio: Uint8Array; timings: SyllableTiming[] | null } | undefined> {
  const voice = voiceFor(settings, locale);
  const cacheDirectory = path.join(dataDirectory, "reference-audio");
  const synthesized = await synthesizeReference({
    subscriptionKey: settings.azureSpeechKey ?? "",
    region: settings.azureRegion ?? "",
    voice,
    text,
    locale,
    cacheDirectory,
    ...options.referenceTts,
    fetch: signalForwardingFetch(options.referenceTts?.fetch, signal),
  });
  if (synthesized.status !== "ok") return undefined;
  const audio = Buffer.from(synthesized.audioBase64, "base64");
  const pronunciation = pronunciationFor(text, locale);
  if (pronunciation.status !== "ok") return { audio, timings: null };
  const judgeClient = judgeFor(settings, locale, options);
  const timings = await resolveReferenceTimings(audio, {
    text,
    locale,
    voice,
    pronunciation: pronunciation.value,
    cacheDirectory,
    judge: referenceJudgeFor(settings, locale),
    // The reference assessment runs under the grading signal too.
    judgeClient: {
      assess: (clip, referenceText, judgeLocale) => judgeClient.assess(clip, referenceText, judgeLocale, signal),
    },
  });
  return { audio, timings: acceptTimings(timings, text, locale) };
}



/** Weak-sound tracking is a side effect of grading: a ledger that cannot be written never fails a graded drill. */
function recordWeakSounds(reviews: ReviewStore | undefined, locale: CoachLocale, result: ReadAloudResult, now: () => number): void {
  try {
    reviews?.observe(weakObservations(locale, result), now());
  } catch {
    // The drill was graded; the sounds are noticed again on the next weak drill.
  }
}

function judgeFor(settings: StoredSettings, locale: CoachLocale, options: LanguageCoachBackendOptions): PronunciationJudge {
  const tonePerfectKey = settings.tonePerfectKey ?? "";
  if (assessmentService(locale, Boolean(tonePerfectKey)) === "TonePerfect") {
    return createTonePerfectJudge({
      apiKey: tonePerfectKey,
      redactKeys: [settings.azureSpeechKey ?? ""],
      ...options.tonePerfectJudge,
    });
  }
  return createAzureJudge({
    subscriptionKey: settings.azureSpeechKey ?? "",
    region: settings.azureRegion ?? "",
    ...options.judge,
  });
}

/** Apply only the fields the caller sent, validating each one. */
function mergeSettings(settings: StoredSettings, input: Record<string, unknown>): StoredSettings {
  const next: StoredSettings = { ...settings };
  if (input.key !== undefined) next.azureSpeechKey = readSpeechKey(input);
  if (typeof input.region === "string") next.azureRegion = normalizeRegion(input.region);
  applyTonePerfectKey(next, input);
  if (input.targetLanguage !== undefined) next.targetLanguage = normalizeTargetLanguage(input.targetLanguage);
  if (input.firstLanguage !== undefined) next.firstLanguage = normalizeFirstLanguage(input.firstLanguage);
  if (input.enVoice !== undefined) next.enVoice = normalizeVoice(input.enVoice, "en-US");
  if (input.zhVoice !== undefined) next.zhVoice = normalizeVoice(input.zhVoice, "zh-CN");
  return next;
}

/** A removal payload may omit the key or send blanks, but never set a new key while deleting. */
function applyTonePerfectKey(next: StoredSettings, input: Record<string, unknown>): void {
  if (input.clearTonePerfectKey !== true) {
    if (input.tonePerfectKey !== undefined) next.tonePerfectKey = readTonePerfectKey(input);
    return;
  }
  const supplied = input.tonePerfectKey;
  if (supplied !== undefined) {
    if (typeof supplied !== "string") throw new Error("Expected a TonePerfect key.");
    if (supplied.trim()) throw new Error("A TonePerfect key cannot be saved while removing the saved key.");
  }
  delete next.tonePerfectKey;
}

/** The recorder and result view's side of the clip store: recordings and curves never travel in a message. */
function clipHandlers(ctx: PluginBackendContext, assertActive: () => void): (() => void)[] {
  return [
    ctx.handle("save-clip", input => {
      assertActive();
      return { ref: saveClip(ctx.dataDirectory, decodeClip(input)) };
    }),
    ctx.handle("load-pitch", input => {
      assertActive();
      const ref = isRecord(input) ? input.ref : undefined;
      if (typeof ref !== "string") throw new Error("Expected a pitch reference.");
      return readPitch(ctx.dataDirectory, ref);
    }),
  ];
}

/** The learner profile is read from disk per call, so a damaged file rejects instead of being overwritten. */
function learnerHandlers(ctx: PluginBackendContext, settings: StoredSettings, assertActive: () => void): (() => void)[] {
  return [
    ctx.handle("get-learner-profile", input => {
      assertActive();
      return LearnerStore.load(ctx.dataDirectory).read(readLocale(input, settings));
    }),
    ctx.handle("save-learner-profile", input => {
      assertActive();
      return LearnerStore.load(ctx.dataDirectory).save(readLocale(input, settings), isRecord(input) ? input : {});
    }),
  ];
}

function settingsHandlers(ctx: PluginBackendContext, settings: StoredSettings, assertActive: () => void): (() => void)[] {
  return [
    ctx.handle("get-settings", () => {
      assertActive();
      return publicSettings(settings);
    }),
    ctx.handle("get-coach-profile", () => {
      assertActive();
      return coachProfile(settings);
    }),
    ctx.handle("save-settings", input => {
      assertActive();
      if (!isRecord(input)) throw new Error("Expected language coach settings.");
      const next = mergeSettings(settings, input);
      saveSettings(ctx.dataDirectory, next);
      Object.assign(settings, next);
      // A cleared key is absent from `next`, so copying alone would leave the old property in place.
      if (next.tonePerfectKey === undefined) delete settings.tonePerfectKey;
      const published: PublicSettings = publicSettings(settings);
      ctx.events.emit("settings-changed", { ...published, ...coachProfile(settings) });
      return { ...published, ...coachProfile(settings) };
    }),
  ];
}

type AssessmentHandlerDeps = {
  ctx: PluginBackendContext;
  settings: StoredSettings;
  options: LanguageCoachBackendOptions;
  assertActive: () => void;
  reviews: ReviewStore | undefined;
  now: () => number;
};

function assessmentHandlers(deps: AssessmentHandlerDeps): (() => void)[] {
  const { ctx, settings, options, assertActive, reviews, now } = deps;
  return [
    ctx.handle("assess-pronunciation", async (input): Promise<AssessmentResult> => {
      assertActive();
      const clip = decodeClip(input);
      const referenceText = readText(input, "referenceText");
      const locale = readLocale(input, settings);
      const judged = await judgeFor(settings, locale, options).assess(clip, referenceText, locale);
      if (requestsWeakSoundTracking(input)) {
        // Same grading and observations as the read-aloud question, so both paths share one key scheme.
        recordWeakSounds(reviews, locale, gradeReadAloud(referenceText, locale, judged), now);
      }
      return judged;
    }),
    ctx.handle("get-reference-audio", async (input): Promise<ReferenceAudioResult> => {
      assertActive();
      const text = readText(input, "text");
      const locale = readLocale(input, settings);
      const cacheDirectory = path.join(ctx.dataDirectory, "reference-audio");
      const voice = voiceFor(settings, locale);
      const synthesized = await synthesizeReference({
        subscriptionKey: settings.azureSpeechKey ?? "",
        region: settings.azureRegion ?? "",
        voice,
        text,
        locale,
        cacheDirectory,
        ...options.referenceTts,
      });
      if (synthesized.status !== "ok" || locale !== "zh-CN") return synthesized;
      const pronunciation = pronunciationFor(text, locale);
      if (pronunciation.status !== "ok") return synthesized;
      return attachReferenceTimings(synthesized, {
        text,
        locale,
        voice,
        pronunciation: pronunciation.value,
        cacheDirectory,
        judge: referenceJudgeFor(settings, locale),
        judgeClient: judgeFor(settings, locale, options),
      });
    }),
    ctx.handle("get-passage-audio", async (input): Promise<PassageAudioResult> => {
      assertActive();
      const record = isRecord(input) ? input : {};
      const language = normalizeTargetLanguage(record.language);
      return synthesizePassage({
        subscriptionKey: settings.azureSpeechKey ?? "",
        region: settings.azureRegion ?? "",
        voice: voiceFor(settings, language),
        text: typeof record.text === "string" ? record.text : "",
        locale: language,
        cacheDirectory: path.join(ctx.dataDirectory, "passage-audio"),
        ...options.referenceTts,
        timeoutMs: options.referenceTts?.timeoutMs ?? PASSAGE_TTS_TIMEOUT_MS,
      });
    }),
    ctx.handle(LESSON_PAIRS_OPERATION, input => {
      assertActive();
      const language = normalizeTargetLanguage(isRecord(input) ? input.language : undefined);
      const contrast = isRecord(input) ? input.contrast : undefined;
      if (typeof contrast !== "string" || !isPronunciationContrast(language, contrast)) {
        throw new Error("Expected a pronunciation contrast that matches the language.");
      }
      return generateLessonPairs(language, contrast);
    }),
  ];
}

function vocabularyHandlers(ctx: PluginBackendContext, vocabulary: Vocabulary, assertActive: () => void): (() => void)[] {
  return [
    ctx.handle("lookup-word", input => {
      assertActive();
      const word = isRecord(input) ? input.word : undefined;
      if (typeof word !== "string" || !word.trim()) throw new Error("Expected a word.");
      return lookupWord(vocabulary, normalizeTargetLanguage(isRecord(input) ? input.locale : undefined), word);
    }),
    ctx.handle("get-drill-hints", input => {
      assertActive();
      return drillHints(vocabulary, readText(input, "text"), normalizeTargetLanguage(isRecord(input) ? input.locale : undefined));
    }),
  ];
}

/** The failure the reader ignores: a tapped list word could not be saved to the bank. */
const RECORD_TAPPED_WORD_UNAVAILABLE = "The learner record could not be saved.";

/** The passage reader's handlers: segmentation for the tappable text, tapped-word banking, and the pinyin preference. */
function passageReaderHandlers(
  ctx: PluginBackendContext,
  vocabulary: Vocabulary,
  options: LanguageCoachBackendOptions,
  assertActive: () => void,
): (() => void)[] {
  return [
    ctx.handle("tokenize-passage", input => {
      assertActive();
      const record = isRecord(input) ? input : {};
      const language = normalizeTargetLanguage(record.language);
      if (typeof record.text !== "string") throw new Error("Expected a passage text.");
      const plannedWords = record.plannedWords;
      if (!Array.isArray(plannedWords) || plannedWords.some(word => typeof word !== "string")) {
        throw new Error("Expected planned words.");
      }
      const tokens = tokenizePassageText({
        locale: language,
        text: record.text,
        lookup: surface => lookupWord(vocabulary, language, surface),
        plannedWords,
        segmenter: options.segmenter,
      });
      return { tokens };
    }),
    ctx.handle("record-tapped-word", input => {
      assertActive();
      const record = isRecord(input) ? input : {};
      const language = normalizeTargetLanguage(record.language);
      const word = record.word;
      if (typeof word !== "string" || !word.trim()) throw new Error("Expected a word.");
      const entry = lookupWord(vocabulary, language, word);
      if (entry.status !== "found") return { status: "no-entry" };
      try {
        LearnerStore.load(ctx.dataDirectory).addLearning(language, entry.headword);
        return { status: "saved" };
      } catch {
        // The card still opens; the reader ignores this result.
        return { status: "unavailable", reason: RECORD_TAPPED_WORD_UNAVAILABLE };
      }
    }),
    ctx.handle("get-reader-preferences", () => {
      assertActive();
      return LearnerStore.load(ctx.dataDirectory).readerPreferences();
    }),
    ctx.handle("set-reader-preferences", input => {
      assertActive();
      const showPinyin = isRecord(input) ? input.showPinyin : undefined;
      if (typeof showPinyin !== "boolean") throw new Error("Expected showPinyin to be true or false.");
      return LearnerStore.load(ctx.dataDirectory).saveReaderPreferences({ showPinyin });
    }),
  ];
}

/** The weak-sound ledger, or nothing when its file is unreadable: spoken review is then off, but the coach still works. */
function loadReviews(directory: string): ReviewStore | undefined {
  try {
    return ReviewStore.load(directory);
  } catch {
    return undefined;
  }
}

/** Each registration is pushed as it succeeds, so a failure part-way leaves every earlier one disposable. */
function registerSpokenReview(
  ctx: PluginBackendContext,
  disposers: (() => void)[],
  reviews: ReviewStore,
  settings: StoredSettings,
  options: LanguageCoachBackendOptions,
  now: () => number,
): void {
  disposers.push(ctx.registerProblemType(createSpokenReviewProblem({
    store: reviews,
    dataDirectory: ctx.dataDirectory,
    judge: locale => judgeFor(settings, locale, options),
    now,
  })));
  disposers.push(ctx.registerInstructions({ agents: ["practice"], text: spokenReviewInstructions }));
  disposers.push(ctx.registerTools({
    agents: ["practice"],
    create: () => [dueSpokenReviewTool(reviews, () => coachProfile(settings).targetLanguage, now)],
  }));
}

/** Register the word-bank practice problem, its options bridge, and the due-word queue tool. */
function registerWordReview(
  ctx: PluginBackendContext,
  disposers: (() => void)[],
  vocabulary: Vocabulary,
  settings: StoredSettings,
  options: LanguageCoachBackendOptions,
  now: () => number,
  assertActive: () => void,
): void {
  const dataDirectory = ctx.dataDirectory;
  disposers.push(ctx.registerProblemType(createWordReviewProblem({
    dataDirectory,
    vocabulary,
    judge: locale => judgeFor(settings, locale, options),
    now,
  })));
  disposers.push(ctx.handle("word-review-options", input => {
    assertActive();
    const language = normalizeTargetLanguage(isRecord(input) ? input.language : undefined);
    const headword = isRecord(input) ? input.headword : undefined;
    if (typeof headword !== "string" || !headword.trim()) throw new Error("Expected a word.");
    return wordReviewOptions(vocabulary, language, headword);
  }));
  disposers.push(ctx.registerInstructions({ agents: ["practice"], text: wordReviewInstructions }));
  disposers.push(ctx.registerTools({
    agents: ["practice"],
    create: () => [dueWordReviewTool(dataDirectory, () => coachProfile(settings).targetLanguage, now, settings, vocabulary)],
  }));
}

export function activate(ctx: PluginBackendContext, options: LanguageCoachBackendOptions = {}): () => void {
  const settings = loadSettings(ctx.dataDirectory);
  const reviews = loadReviews(ctx.dataDirectory);
  const now = options.now ?? Date.now;
  let disposed = false;
  const assertActive = () => {
    if (disposed || ctx.signal.aborted) throw new Error("Language coach is disabled.");
  };

  const canListen = () => Boolean(settings.azureSpeechKey?.trim() && settings.azureRegion?.trim());
  // One parse of the word lists per activation, shared by lookups, passages and word review.
  const vocabulary = loadVocabulary(ctx.directory);
  setMandarinReadings(vocabulary["zh-CN"]);

  const disposers = [
    ...settingsHandlers(ctx, settings, assertActive),
    ...clipHandlers(ctx, assertActive),
    ...learnerHandlers(ctx, settings, assertActive),
    ...vocabularyHandlers(ctx, vocabulary, assertActive),
    ...placementHandlers(ctx, vocabulary, assertActive),
    ...passageReaderHandlers(ctx, vocabulary, options, assertActive),
    ...passageAgentHandlers(ctx, { settings, options, dataDirectory: ctx.dataDirectory, vocabulary, canListen, assertActive }),
    ...gradePassageAnswerHandler(ctx, { settings, options, dataDirectory: ctx.dataDirectory, vocabulary, canListen, assertActive }),
    ...assessmentHandlers({ ctx, settings, options, assertActive, reviews, now }),
    ...passageSpeakingHandlers({
      ctx,
      assertActive,
      judgeFor: locale => judgeFor(settings, locale, options),
      azure: () => ({ subscriptionKey: settings.azureSpeechKey ?? "", region: settings.azureRegion ?? "", ...options.judge }),
      vocabulary,
      segmenter: options.segmenter,
    }),
  ];
  const disposeAll = () => {
    for (const dispose of disposers.splice(0).reverse()) dispose();
  };

  try {
    disposers.push(ctx.registerInstructions({ agents: ["prober"], text: openingInstructions }));
    disposers.push(ctx.registerInstructions({ agents: ["teacher"], text: `${pronunciationMethod}\n\n${readAloudInstructions} ${pronunciationLessonInstructions} ${passageInstructions} ${placementInstructions}` }));
    disposers.push(ctx.registerQuestionType(readAloudQuestionType(options, () => settings, ctx.dataDirectory, reviews)));
    disposers.push(ctx.registerQuestionType(placementQuestionType(vocabulary, ctx.dataDirectory)));
    disposers.push(ctx.registerQuestionType(pronunciationLessonDefinition));
    disposers.push(ctx.registerQuestionType(passageQuestionType(options, ctx.dataDirectory, vocabulary, canListen)));
    disposers.push(ctx.registerInstructions({ agents: ["teacher", "practice"], text: LEARNER_PROFILE_INSTRUCTIONS }));
    disposers.push(ctx.registerInstructions({ agents: ["practice"], text: PRACTICE_PASSAGE_MODE_INSTRUCTION }));
    disposers.push(ctx.registerTools({
      agents: ["teacher", "practice"],
      create: () => learnerProfileTools(ctx.dataDirectory, () => coachProfile(settings).targetLanguage, canListen),
    }));
    if (reviews) registerSpokenReview(ctx, disposers, reviews, settings, options, now);
    registerWordReview(ctx, disposers, vocabulary, settings, options, now, assertActive);
  } catch (error) {
    disposeAll();
    throw error;
  }

  return () => {
    if (disposed) return;
    disposed = true;
    disposeAll();
  };
}

export { assess };