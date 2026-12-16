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

function hasProfileIdentity(value: Record<string, unknown>): boolean {
  const { locale, interests, needsInterests } = value;
  return isLocale(locale) && isStringList(interests) && typeof needsInterests === "boolean";
}

function hasLevelOptions(value: unknown): value is LevelOption[] {
  return Array.isArray(value) && value.every(isLevelOption);
}

function hasProfileLevel(value: Record<string, unknown>): boolean {
  const { workingLevel, levelLabel, levelOptions } = value;
  return isWorkingLevel(workingLevel) && isOptionalString(levelLabel) && hasLevelOptions(levelOptions);
}

/** The backend payload is untrusted transport data: validate before it reaches the form. */
function isProfileView(value: unknown): value is LearnerProfileView {
  return isRecord(value) && hasProfileIdentity(value) && hasProfileLevel(value);
}

function readProfile(value: unknown): LearnerProfileView {
  if (!isProfileView(value)) throw new Error(READ_FAILED);
  return value;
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

function selectedValue(select: HTMLSelectElement): string {
  return Array.from(select.options).find(item => item.selected)?.value ?? "";
}

function selectedLevel(select: HTMLSelectElement): number | null {
  const level = Number(selectedValue(select));
  return Number.isInteger(level) && level > 0 ? level : null;
}

type FormState = { interests: string; level: string };

type ProfileWrite = { next: LearnerProfileView; baseline: FormState; preserveEdits: boolean };

/**
 * Write a profile into the form. A field the learner changed after `baseline` keeps their text,
 * so a late load or save reply cannot overwrite an edit made while it was in flight.
 * The returned state is what the untouched form now shows.
 */
function mergeProfile(document: Document, ui: SectionUi, write: ProfileWrite): FormState {
  const current = { interests: ui.interests.value, level: selectedValue(ui.level) };
  const keepInterests = write.preserveEdits && current.interests !== write.baseline.interests;
  const keepLevel = write.preserveEdits && current.level !== write.baseline.level;
  ui.interests.value = keepInterests ? current.interests : write.next.interests.join(", ");
  applyLevelOptions(
    document,
    ui.level,
    write.next.levelOptions,
    keepLevel ? selectedLevel(ui.level) : write.next.workingLevel,
  );
  return {
    interests: keepInterests ? write.baseline.interests : ui.interests.value,
    level: keepLevel ? write.baseline.level : selectedValue(ui.level),
  };
}

function selectedLocale(current: LearnerProfileView | undefined, target: string): CoachLocale {
  if (isLocale(target)) return target;
  return current?.locale ?? "en-US";
}

function isInterestSeparator(value: string | undefined): boolean {
  return value === "," || value === "，" || value === "、";
}

function knownInterestAt(text: string, index: number, known: readonly string[]): string | undefined {
  return known.find(item => {
    if (!item || !text.startsWith(item, index)) return false;
    const end = index + item.length;
    if (end === text.length) return true;
    let after = end;
    while (text[after] === " ") after += 1;
    return isInterestSeparator(text[after]);
  });
}

/**
 * Split on ASCII, full-width and enumeration commas, keeping a saved interest that contains a
 * comma whole when it is still present in the text. Otherwise adding one interest would split
 * every saved comma-containing interest and could push the list past the 10-interest cap.
 */
function splitInterests(text: string, known: readonly string[]): string[] {
  const candidates = [...known].sort((left, right) => right.length - left.length);
  const parts: string[] = [];
  let buffer = "";
  let index = 0;
  while (index < text.length) {
    if (!buffer.trim()) {
      const matched = knownInterestAt(text, index, candidates);
      if (matched) {
        parts.push(matched);
        buffer = "";
        index += matched.length;
        continue;
      }
    }
    const char = text[index];
    if (isInterestSeparator(char)) {
      parts.push(buffer);
      buffer = "";
    } else {
      buffer += char;
    }
    index += 1;
  }
  parts.push(buffer);
  return parts;
}

/**
 * Untouched text equals the loaded interests joined for display, so omit it instead of splitting
 * commas a single saved interest may contain. A blank field on a never-saved profile is also omitted,
 * so setting a level does not suppress the one-time ask.
 */
function interestsPayload(text: string, profile: LearnerProfileView | undefined): { interests?: string[] } {
  if (profile && text === profile.interests.join(", ")) return {};
  const parts = splitInterests(text, profile?.interests ?? []);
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
  let loaded: FormState = { interests: "", level: "" };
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

  /** Write a loaded profile, keeping fields the learner edited since the last load or save. */
  const applyLoaded = (next: LearnerProfileView) => {
    // Until the first profile arrives there is no locale to switch away from, so early edits survive.
    const preserveEdits = profile === undefined || profile.locale === next.locale;
    loaded = mergeProfile(document, ui, { next, baseline: loaded, preserveEdits });
    profile = next;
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
      applyLoaded(readProfile(value));
      setStatus("");
    }).catch((error: unknown) => {
      if (!options.isLive() || current !== request) return;
      setStatus(errorMessage(error), true);
    });
  };

  const canSave = () => {
    if (saving || !ready()) return false;
    return profile !== undefined && options.isLive();
  };

  const save = async () => {
    const current = profile;
    if (!current || !canSave()) return;
    saving = true;
    refreshSave();
    try {
      const locale = selectedLocale(current, options.targetLanguage());
      const sent = { interests: ui.interests.value, level: selectedValue(ui.level) };
      const payload = {
        locale,
        workingLevel: selectedLevel(ui.level),
        ...interestsPayload(ui.interests.value, current),
      };
      const saved = await options.call("save-learner-profile", payload);
      // A target change while the save was in flight makes this response stale.
      if (!options.isLive() || selectedLocale(profile, options.targetLanguage()) !== locale) return;
      const next = readProfile(saved);
      profile = next;
      // An edit made after the payload was built wins over the reply that saved the older text.
      loaded = mergeProfile(document, ui, { next, baseline: sent, preserveEdits: true });
      refreshSave();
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
