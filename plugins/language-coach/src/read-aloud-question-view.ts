import type { PluginFrontendContext, PluginQuestionMountContext } from "learnharness-plugin-api";
import { mountDrillHint, mountDrillReference } from "./drill-hint-view.ts";
import type { ReadAloudPayload } from "./read-aloud-contract.ts";

type MarkdownUi = Pick<PluginFrontendContext["ui"], "mountMarkdown">;
type QuestionProps = Pick<PluginQuestionMountContext<ReadAloudPayload>, "input" | "signal">;

/**
 * The question card: the teacher's prompt, then the text to read aloud. The host's default
 * presentation shows only the common `question`, so without this the learner would not see payload.text.
 * Under the text come its pinyin and meaning, and a reference example to listen to.
 */
export function mountReadAloudQuestion(
  container: HTMLElement,
  ui: MarkdownUi,
  props: QuestionProps,
  call: PluginFrontendContext["call"],
): () => void {
  const { input, signal } = props;
  if (signal.aborted) return () => {};
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-read-aloud-question";
  container.append(root);
  const prompt = document.createElement("div");
  prompt.className = "lh-coach-read-aloud-question__prompt";
  const label = document.createElement("div");
  label.className = "lh-coach-read-aloud__label";
  label.textContent = "Read this aloud";
  const target = document.createElement("p");
  target.className = "lh-coach-read-aloud-question__text";
  target.lang = input.payload.language;
  target.textContent = input.payload.text;
  root.append(prompt, label, target);
  let markdown: ReturnType<MarkdownUi["mountMarkdown"]> | undefined;
  const drillAids: (() => void)[] = [];
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener("abort", dispose);
    try { markdown?.dispose(); } catch {}
    for (const disposeAid of drillAids) disposeAid();
    root.remove();
  };
  signal.addEventListener("abort", dispose, { once: true });
  try {
    markdown = ui.mountMarkdown(prompt, { text: input.question }, { signal });
  } catch (error) {
    dispose();
    throw error;
  }
  const drill = { call, text: input.payload.text, locale: input.payload.language };
  drillAids.push(
    mountDrillHint(root, { ...drill, signal }),
    mountDrillReference(root, {
      ...drill,
      isLive: () => !disposed,
      onSettingsError: message => {
        const notice = document.createElement("p");
        notice.className = "lh-coach-lesson-drill__status lh-language-coach-settings__status-error";
        notice.textContent = message;
        root.append(notice);
      },
    }),
  );
  return dispose;
}
