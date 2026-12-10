import type { PluginFrontendContext } from "learnharness-plugin-api";
import type { CoachLocale } from "./judge-types.ts";
import { isRecord } from "./json-record.ts";
import type { LearnerProfileView, LevelOption } from "./learner-store.ts";
import { button, selectField, textField } from "./settings-fields.ts";

type ProfileCall = Pick<PluginFrontendContext, "call">["call"];

export type LearnerSectionOptions = {
  call: ProfileCall;
  isLive: () => boolean;
  /** The target language currently selected in the settings form, if any. */
  targetLanguage: () => string;
};

export type LearnerProfileSection = {
  element: HTMLElement;
  reload: (locale?: CoachLocale) => void;
};

const READ_FAILED = "The learner profile could not be read.";
const SAVED = "Profile saved.";
const FORM_ID = "lh-language-coach-learner-form";
const INTERESTS_ID = "lh-language-coach-learner-interests";
const LEVEL_ID = "lh-language-coach-learner-level";

type SectionUi = {
  form: HTMLFormElement;
  interests: HTMLInputElement;
  level: HTMLSelectElement;
  save: HTMLButtonElement;
  status: HTMLParagraphElement;
};

function isLocale(value: unknown): value is CoachLocale {
  return value === "en-US" || value === "zh-CN";
}

function isLevelOption(value: unknown): value is LevelOption {
  return isRecord(value) && typeof value.level === "number" && typeof value.label === "string";
}

function isWorkingLevel(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isInteger(value));
}

function isOptionalString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

/** The backend payload is untrusted transport data: validate before it reaches the form. */
function readProfile(value: unknown): LearnerProfileView {
  if (!isRecord(value)) throw new Error(READ_FAILED);
  const { locale, workingLevel, levelLabel, interests, needsInterests, levelOptions } = value;
  if (!isLocale(locale) || !isWorkingLevel(workingLevel) || !isOptionalString(levelLabel)) throw new Error(READ_FAILED);
  if (!isStringList(interests) || typeof needsInterests !== "boolean") throw new Error(READ_FAILED);
  if (!Array.isArray(levelOptions) || !levelOptions.every(isLevelOption)) throw new Error(READ_FAILED);
  return { locale, workingLevel, levelLabel, interests, needsInterests, levelOptions };
}

function buildSection(document: Document): SectionUi {
  const form = document.createElement("form");
  form.id = FORM_ID;
  form.className = "lh-language-coach-settings__learner";
  const title = document.createElement("h3");
  title.textContent = "Learning profile";
  const interests = textField(document, "Interests", INTERESTS_ID, "Football, cooking, music");
  const level = selectField(document, "Working level", LEVEL_ID, [{ value: "", label: "Not set" }]);
  const save = button(document, "submit", "Save");
  const status = document.createElement("p");
  status.className = "lh-language-coach-settings__learner-status";
  status.setAttribute("role", "status");
  form.append(title, interests.field, level.field, save, status);
  return { form, interests: interests.input, level: level.input, save, status };
}

function optionElement(document: Document, value: string, label: string, selected: boolean): HTMLOptionElement {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  option.selected = selected;
  return option;
}

function applyLevelOptions(document: Document, select: HTMLSelectElement, options: LevelOption[], workingLevel: number | null): void {
  select.replaceChildren(optionElement(document, "", "Not set", workingLevel === null));
  for (const option of options) {
    select.append(optionElement(document, String(option.level), option.label, option.level === workingLevel));
  }
}

function applyProfile(document: Document, ui: SectionUi, profile: LearnerProfileView): void {
  ui.interests.value = profile.interests.join(", ");
  applyLevelOptions(document, ui.level, profile.levelOptions, profile.workingLevel);
}

function selectedValue(select: HTMLSelectElement): string {
  return Array.from(select.options).find(item => item.selected)?.value ?? "";
}

function selectedLevel(select: HTMLSelectElement): number | null {
  const level = Number(selectedValue(select));
  return Number.isInteger(level) && level > 0 ? level : null;
}

function selectedLocale(current: LearnerProfileView | undefined, target: string): CoachLocale {
  if (isLocale(target)) return target;
  return current?.locale ?? "en-US";
}

/**
 * Untouched text equals the loaded interests joined for display, so omit it instead of splitting
 * commas a single saved interest may contain. A blank field on a never-saved profile is also omitted,
 * so setting a level does not suppress the one-time ask.
 */
function interestsPayload(text: string, profile: LearnerProfileView | undefined): { interests?: string[] } {
  if (profile && text === profile.interests.join(", ")) return {};
  const parts = text.split(",");
  if ((profile?.needsInterests ?? true) && parts.every(part => !part.trim())) return {};
  return { interests: parts };
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : READ_FAILED;
}

export function mountLearnerProfileSection(container: HTMLElement, options: LearnerSectionOptions): LearnerProfileSection {
  const document = container.ownerDocument;
  const ui = buildSection(document);
  container.append(ui.form);

  let profile: LearnerProfileView | undefined;
  // The form text last written by a load or save: a difference means the learner has an unsaved edit.
  let loadedInterests = "";
  let loadedLevel = "";
  let saving = false;
  let request = 0;

  const setStatus = (message: string, error = false) => {
    ui.status.textContent = message;
    ui.status.classList.toggle("lh-language-coach-settings__status-error", error);
  };

  /** Save acts on the target locale, so it waits until that locale's profile has loaded. */
  const ready = () => {
    const target = options.targetLanguage();
    return profile !== undefined && (!isLocale(target) || profile.locale === target);
  };
  const refreshSave = () => { ui.save.disabled = saving || !ready(); };

  const showProfile = (next: LearnerProfileView) => {
    profile = next;
    applyProfile(document, ui, next);
    loadedInterests = ui.interests.value;
    loadedLevel = selectedValue(ui.level);
    refreshSave();
  };

  const reload = (locale?: CoachLocale) => {
    const current = ++request;
    // A pending locale switch must not leave Save pointing at the old locale's values.
    refreshSave();
    const requested = locale ?? options.targetLanguage();
    const input = isLocale(requested) ? { locale: requested } : undefined;
    void options.call("get-learner-profile", input).then(value => {
      if (!options.isLive() || current !== request) return;
      const next = readProfile(value);
      // Until the first profile arrives there is no locale to switch away from, so early edits survive.
      const sameLocale = profile === undefined || profile.locale === next.locale;
      const interestsText = ui.interests.value;
      const levelValue = selectedValue(ui.level);
      const keepInterests = sameLocale && interestsText !== loadedInterests;
      const keepLevel = sameLocale && levelValue !== loadedLevel;
      const preservedLevel = keepLevel ? selectedLevel(ui.level) : next.workingLevel;
      profile = next;
      ui.interests.value = keepInterests ? interestsText : next.interests.join(", ");
      applyLevelOptions(document, ui.level, next.levelOptions, preservedLevel);
      if (!keepInterests) loadedInterests = ui.interests.value;
      if (!keepLevel) loadedLevel = selectedValue(ui.level);
      refreshSave();
      setStatus("");
    }).catch((error: unknown) => {
      if (!options.isLive() || current !== request) return;
      setStatus(errorMessage(error), true);
    });
  };

  const save = async () => {
    const current = profile;
    if (saving || !current || !ready() || !options.isLive()) return;
    saving = true;
    refreshSave();
    try {
      const locale = selectedLocale(current, options.targetLanguage());
      const payload = {
        locale,
        workingLevel: selectedLevel(ui.level),
        ...interestsPayload(ui.interests.value, current),
      };
      const saved = await options.call("save-learner-profile", payload);
      // A target change while the save was in flight makes this response stale.
      if (!options.isLive() || selectedLocale(profile, options.targetLanguage()) !== locale) return;
      showProfile(readProfile(saved));
      setStatus(SAVED);
    } catch (error) {
      if (options.isLive()) setStatus(errorMessage(error), true);
    } finally {
      saving = false;
      if (options.isLive()) refreshSave();
    }
  };

  ui.form.addEventListener("submit", event => {
    event.preventDefault();
    void save();
  });

  refreshSave();
  return { element: ui.form, reload };
}
