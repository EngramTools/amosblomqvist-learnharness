import { isRecord } from "./json-record.ts";
import type { PluginFrontendContext, PluginQuestionEditorHandle, PluginQuestionRenderer } from "learnharness-plugin-api";
import { mountReadAloudEditor } from "./read-aloud-editor.ts";
import { mountReadAloudQuestion } from "./read-aloud-question-view.ts";
import { mountPronunciationLessonQuestion } from "./pronunciation-lesson-question-view.ts";
import { mountPronunciationLessonEditor } from "./pronunciation-lesson-editor.ts";
import { mountReadAloudResult } from "./read-aloud-result-view.ts";
import { QUESTION_TYPE_ID, type ReadAloudAnswer, type ReadAloudPayload } from "./read-aloud-contract.ts";
import { CONTRACT_VERSION as LESSON_CONTRACT_VERSION, QUESTION_TYPE_ID as LESSON_TYPE_ID, type PronunciationLessonAnswer, type PronunciationLessonPayload } from "./pronunciation-lesson-contract.ts";
import { QUESTION_TYPE_ID as PASSAGE_TYPE_ID, type PassageAnswer, type PassagePayload, type PassageResult } from "./passage-contract.ts";
import { mountPassageQuestions, mountPassageResult, mountPassagePlay, mountPassageText, passageChoicesOf } from "./passage-flow-view.ts";
import { mountPassageSpeakingOffer } from "./passage-speaking-view.ts";
import { mountLanguageCoachSettings } from "./settings-view.ts";
import { mountReadOrListenView } from "./read-or-listen-view.ts";
import { spokenReviewRenderer } from "./spoken-review-renderer.ts";
import { mountPlacementEditor, mountPlacementQuestion, mountPlacementResult } from "./placement-question-view.ts";
import { QUESTION_TYPE_ID as PLACEMENT_TYPE_ID, type PlacementAnswer, type PlacementPayload, type PlacementResult } from "./placement-contract.ts";
import { wordReviewRenderer } from "./word-review-renderer.ts";

function isPlacementResult(value: unknown): value is PlacementResult {
  if (!isRecord(value)) return false;
  if (value.status === "unavailable") return typeof value.reason === "string";
  return value.status === "ok" && value.version === 1 && Number.isInteger(value.workingLevel)
    && Number.isInteger(value.knownAdded) && Array.isArray(value.bands)
    && value.bands.every(band => isRecord(band) && Number.isInteger(band.band)
      && Number.isInteger(band.correct) && Number.isInteger(band.total));
}

export type LanguageCoachFrontendOptions = { /** Test seam for the word card Play button. */ playAudio?: (source: string) => Promise<void> };

export function activate(ctx: PluginFrontendContext, options: LanguageCoachFrontendOptions = {}): () => void {
  const cleanups = [
    ctx.registerQuestionRenderer({
      id: QUESTION_TYPE_ID,
      supportedContractVersions: [1],
      mountQuestion(container, props) {
        return mountReadAloudQuestion(container, ctx.ui, props, ctx.call);
      },
      mountAnswerEditor(container: HTMLElement, props: Parameters<NonNullable<PluginQuestionRenderer["mountAnswerEditor"]>>[1]): PluginQuestionEditorHandle {
        return mountReadAloudEditor(container, props, ctx.call);
      },
      mountAnswered(container, props) {
        const outcome = props.grading;
        if (!outcome) return () => {};
        const closeCard = mountReadAloudResult(container, outcome, { call: ctx.call, locale: props.input.payload.language, playAudio: options.playAudio });
        const remove = () => {
          closeCard();
          container.querySelector(".lh-coach-read-aloud")?.remove();
        };
        props.signal.addEventListener("abort", remove, { once: true });
        return () => {
          props.signal.removeEventListener("abort", remove);
          remove();
        };
      },
    } satisfies PluginQuestionRenderer<ReadAloudPayload, ReadAloudAnswer>),
    ctx.registerQuestionRenderer({
      id: LESSON_TYPE_ID,
      supportedContractVersions: [LESSON_CONTRACT_VERSION],
      mountQuestion(container, props) {
        return mountPronunciationLessonQuestion(container, { ...props, call: ctx.call, ui: ctx.ui });
      },
      mountAnswerEditor(container, props) {
        return mountPronunciationLessonEditor(container, props);
      },
      mountAnswered(container, props) {
        return mountPronunciationLessonQuestion(container, { ...props, call: ctx.call, ui: ctx.ui }, { prompt: false });
      },
    } satisfies PluginQuestionRenderer<PronunciationLessonPayload, PronunciationLessonAnswer>),
    ctx.registerQuestionRenderer({
      id: PASSAGE_TYPE_ID,
      supportedContractVersions: [1],
      mountQuestion(container, props) {
        const payload = props.input.payload;
        // A listen-first passage withholds its text until the answers are in; the reader never highlights planned words before that.
        const dispose = payload.mode === "listen-first"
          ? mountPassagePlay(container, { call: ctx.call, language: payload.language, text: payload.text, playAudio: options.playAudio })
          : mountPassageText(container, {
              call: ctx.call,
              language: payload.language,
              text: payload.text,
              plannedWords: payload.plannedWords,
              highlightPlanned: false,
              signal: props.signal,
            });
        props.signal.addEventListener("abort", dispose, { once: true });
        return () => {
          props.signal.removeEventListener("abort", dispose);
          dispose();
        };
      },
      mountAnswerEditor(container, props) {
        // A partial selection is published as unready, so the draft the host hands back to update() keeps it.
        const questions = mountPassageQuestions(container, props.input.payload.questions, choices => {
          props.onChange({ status: choices.includes(null) ? "unready" : "ready", value: { choices } });
        }, { choices: passageChoicesOf(props.answer), active: props.active });
        return {
          update(next) {
            questions.update({ choices: next.answer.status === "empty" ? null : passageChoicesOf(next.answer), active: next.active });
          },
          focus() {},
          dispose: questions.dispose,
        };
      },
      mountAnswered(container, props) {
        const outcome = props.grading;
        if (!outcome) return () => {};
        const result: PassageResult = "error" in outcome ? { status: "unavailable", reason: outcome.error } : outcome.result as PassageResult;
        const payload = props.input.payload;
        const disposeResult = mountPassageResult(container, result);
        // After the answers: the passage text is revealed with its planned words highlighted, in both modes.
        const disposeText = mountPassageText(container, {
          call: ctx.call,
          language: payload.language,
          text: payload.text,
          plannedWords: payload.plannedWords,
          highlightPlanned: true,
          signal: props.signal,
        });
        const disposePlay = mountPassagePlay(container, { call: ctx.call, language: payload.language, text: payload.text, playAudio: options.playAudio });
        const disposeSpeaking = result.status === "ok"
          ? mountPassageSpeakingOffer(container, { call: ctx.call, locale: payload.language, plannedWords: result.plannedWords, signal: props.signal })
          : () => {};
        const dispose = () => { disposeSpeaking(); disposePlay(); disposeText(); disposeResult(); };
        const remove = () => {
          dispose();
          container.querySelector(".lh-coach-passage-result")?.remove();
        };
        props.signal.addEventListener("abort", remove, { once: true });
        return () => {
          props.signal.removeEventListener("abort", remove);
          remove();
        };
      },
    } satisfies PluginQuestionRenderer<PassagePayload, PassageAnswer>),
    ctx.registerQuestionRenderer({
      id: PLACEMENT_TYPE_ID,
      supportedContractVersions: [1],
      mountQuestion(container) {
        return mountPlacementQuestion(container);
      },
      mountAnswerEditor(container, props) {
        return mountPlacementEditor(container, { ...props, call: ctx.call });
      },
      mountAnswered(container, props) {
        const outcome = props.grading;
        if (!outcome) return () => {};
        const result: PlacementResult = "error" in outcome ? { status: "unavailable", reason: outcome.error } : isPlacementResult(outcome.result) ? outcome.result : { status: "unavailable", reason: "The placement result is unavailable." };
        return mountPlacementResult(container, result);
      },
    } satisfies PluginQuestionRenderer<PlacementPayload, PlacementAnswer>),
    ctx.registerSettings((container, signal) => {
      return mountLanguageCoachSettings(container, ctx, signal);
    }),
    ctx.registerAction({ id: "read-or-listen", name: "Read or listen", run: () => ctx.app.openView("read-or-listen") }),
    ctx.placeAction({ id: "read-or-listen-top-bar", actionId: "read-or-listen", location: "top-bar", sessions: ["practice"] }),
    ctx.registerView({
      id: "read-or-listen",
      name: "Read or listen",
      mount(container, signal) {
        return mountReadOrListenView(container, ctx, signal, options);
      },
    }),
    ctx.registerProblemRenderer(spokenReviewRenderer(ctx.call)),
    ctx.registerProblemRenderer(wordReviewRenderer(ctx.call, options.playAudio)),
  ];
  return () => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  };
}
