import type { PluginFrontendContext } from "learnharness-plugin-api";
import type { NeedsLevel } from "./passage-contract.ts";

export type LevelPickerOptions = NeedsLevel["needsLevel"] & {
  call: PluginFrontendContext["call"];
  /** Runs once, after the chosen level is saved. */
  onSaved: () => void;
};

const INTRO = "Choose your level; you can change it later in Language coach settings.";
const SAVE_FAILED = "The level could not be saved.";
const PLACEHOLDER = "Choose your level";

/** The unpickable first entry, so no level is ever saved without the learner choosing it. */
function placeholderOption(document: Document): HTMLOptionElement {
  const option = document.createElement("option");
  option.value = "";
  option.textContent = PLACEHOLDER;
  option.disabled = true;
  option.selected = true;
  return option;
}

function buildPicker(document: Document, options: LevelPickerOptions) {
  const root = document.createElement("div");
  root.className = "lh-coach-read-or-listen__level-picker";
  const intro = document.createElement("p");
  intro.textContent = INTRO;
  const field = document.createElement("label");
  const title = document.createElement("span");
  title.textContent = "Working level";
  const select = document.createElement("select");
  select.className = "lh-coach-select";
  select.append(placeholderOption(document));
  for (const { level, label } of options.levelOptions) {
    const option = document.createElement("option");
    option.value = String(level);
    option.textContent = label;
    select.append(option);
  }
  field.append(title, select);
  const start = document.createElement("button");
  start.type = "button";
  start.className = "lh-coach-button lh-coach-button--primary";
  start.textContent = "Start";
  start.disabled = true;
  const error = document.createElement("p");
  error.className = "lh-coach-read-or-listen__error";
  error.setAttribute("role", "alert");
  root.append(intro, field, start, error);
  return { root, select, start, error };
}

/** The selected option's value; empty while the placeholder is selected. */
function chosenValue(select: HTMLSelectElement): string {
  return Array.from(select.options).find(option => option.selected)?.value ?? "";
}

/** The first-run level choice: save the working level (interests and word bank stay), then report it. */
export function mountLevelPicker(container: HTMLElement, options: LevelPickerOptions): () => void {
  const { root, select, start, error } = buildPicker(container.ownerDocument, options);
  container.append(root);
  let live = true;

  const setSaving = (saving: boolean) => {
    start.disabled = saving;
    select.disabled = saving;
  };

  const save = async () => {
    if (start.disabled) return;
    setSaving(true);
    error.textContent = "";
    const workingLevel = Number(chosenValue(select));
    try {
      await options.call("save-learner-profile", { locale: options.locale, workingLevel });
      if (live) options.onSaved();
    } catch (failure) {
      error.textContent = failure instanceof Error ? failure.message : SAVE_FAILED;
      setSaving(false);
    }
  };

  select.addEventListener("change", () => { start.disabled = !chosenValue(select); });
  start.addEventListener("click", () => void save());

  return () => {
    live = false;
    root.remove();
  };
}
