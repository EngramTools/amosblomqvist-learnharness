import type { PluginQuestionAnswerState } from "learnharness-plugin-api";
import { isRecord } from "./json-record.ts";
import type { CoachLocale } from "./judge-types.ts";
import type { PassageQuestion, PassageResult } from "./passage-contract.ts";

/** The passage card body: a label and the passage text the learner reads before answering. */
export function mountPassageText(container: HTMLElement, text: string, language: CoachLocale): () => void {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-passage";
  const label = document.createElement("div");
  label.className = "lh-coach-read-aloud__label";
  label.textContent = "Read this passage";
  const body = document.createElement("p");
  body.className = "lh-coach-passage__text";
  body.lang = language;
  body.textContent = text;
  root.append(label, body);
  container.append(root);
  return () => root.remove();
}

/** `choices`: undefined leaves the selection as it is, null clears it, an array selects each question's option. */
export type PassageQuestionsState = { choices?: readonly unknown[] | null; active: boolean };

export type PassageQuestionsHandle = { update(next: PassageQuestionsState): void; dispose(): void };

/** The choices a controlled answer carries: a ready `{ choices: [...] }`, or an unready partial one (`null` = unanswered). */
export function passageChoicesOf(answer: PluginQuestionAnswerState): readonly unknown[] | undefined {
  return answer.status !== "empty" && isRecord(answer.value) && Array.isArray(answer.value.choices) ? answer.value.choices : undefined;
}

let questionsMounts = 0;

/** The three comprehension questions, one radio group each. Every change publishes a fresh copy of the choices, `null`
 *  for a question not answered yet, so the host's draft always matches the radios; the initial state (a restored
 *  answer, an inactive card) is shown as given. */
export function mountPassageQuestions(
  container: HTMLElement,
  questions: PassageQuestion[],
  onChange: (choices: Array<number | null>) => void,
  initial: PassageQuestionsState = { active: true },
): PassageQuestionsHandle {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-passage-questions";
  // Radios with one name form one group across the whole document, so each mount gets its own names: two passage
  // cards on one page must never clear each other's choices.
  const groupPrefix = `lh-coach-passage-${++questionsMounts}`;
  const choices: Array<number | null> = questions.map(() => null);
  const radios: HTMLInputElement[][] = questions.map((question, questionIndex) => {
    const item = document.createElement("fieldset");
    item.className = "lh-coach-passage-questions__item";
    const legend = document.createElement("legend");
    legend.className = "lh-coach-passage-questions__prompt";
    legend.textContent = question.question;
    item.append(legend);
    const group = question.options.map((option, optionIndex) => {
      const row = document.createElement("label");
      row.className = "lh-coach-passage-questions__option";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = `${groupPrefix}-${questionIndex}`;
      radio.addEventListener("change", () => {
        choices[questionIndex] = optionIndex;
        onChange([...choices]);
      });
      const text = document.createElement("span");
      text.textContent = option;
      row.append(radio, text);
      item.append(row);
      return radio;
    });
    root.append(item);
    return group;
  });
  const update = (next: PassageQuestionsState) => {
    radios.forEach((group, questionIndex) => {
      if (next.choices !== undefined) {
        const choice = next.choices?.[questionIndex];
        choices[questionIndex] = typeof choice === "number" && Number.isInteger(choice) && choice >= 0 && choice < group.length ? choice : null;
      }
      group.forEach((radio, optionIndex) => {
        radio.checked = choices[questionIndex] === optionIndex;
        radio.disabled = !next.active;
      });
    });
  };
  update(initial);
  container.append(root);
  return { update, dispose: () => root.remove() };
}

/** The answered card: the score and the planned words, or the unavailable reason. */
export function mountPassageResult(container: HTMLElement, result: PassageResult): () => void {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-passage-result";
  if (result.status === "unavailable") {
    const notice = document.createElement("p");
    notice.className = "lh-coach-passage-result__notice";
    notice.setAttribute("role", "status");
    notice.textContent = result.reason;
    root.append(notice);
  } else {
    const score = document.createElement("p");
    score.className = "lh-coach-passage-result__score";
    score.textContent = `Score: ${result.correct.filter(Boolean).length} of 3`;
    const words = document.createElement("p");
    words.className = "lh-coach-passage-result__words";
    words.textContent = `New words: ${result.plannedWords.join(", ")}`;
    root.append(score, words);
  }
  container.append(root);
  return () => root.remove();
}
