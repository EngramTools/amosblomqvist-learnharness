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

/** The three comprehension questions, one radio group each; `onChange` fires only once every question has a choice. */
export function mountPassageQuestions(
  container: HTMLElement,
  questions: PassageQuestion[],
  onChange: (choices: number[]) => void,
): () => void {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-passage-questions";
  const choices: Array<number | undefined> = questions.map(() => undefined);
  questions.forEach((question, questionIndex) => {
    const item = document.createElement("fieldset");
    item.className = "lh-coach-passage-questions__item";
    const legend = document.createElement("legend");
    legend.className = "lh-coach-passage-questions__prompt";
    legend.textContent = question.question;
    item.append(legend);
    question.options.forEach((option, optionIndex) => {
      const row = document.createElement("label");
      row.className = "lh-coach-passage-questions__option";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = `lh-coach-passage-question-${questionIndex}`;
      radio.addEventListener("change", () => {
        choices[questionIndex] = optionIndex;
        if (choices.every(choice => choice !== undefined)) onChange(choices as number[]);
      });
      const text = document.createElement("span");
      text.textContent = option;
      row.append(radio, text);
      item.append(row);
    });
    root.append(item);
  });
  container.append(root);
  return () => root.remove();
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
