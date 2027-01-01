import type { PluginCleanup, PluginQuestionAnswerState, PluginQuestionEditorHandle, PluginQuestionEditorProps } from "learnharness-plugin-api";
import { isRecord } from "./json-record.ts";
import type { PlacementItem } from "./placement-items.ts";
import {
  PLACEMENT_BANDS,
  PLACEMENT_ITEM_COUNT,
  PLACEMENT_PASSING_CORRECT,
  type PlacementAnswer,
  type PlacementPayload,
  type PlacementResult,
} from "./placement-contract.ts";

type Call = (operation: string, input?: unknown) => Promise<unknown>;

/** One run's seed: drawn for an empty run, sent with every `placement-band` call and in the answer.
 *  A retake starts with an empty answer, so it gets a new seed. */
function newSeed(): number {
  const drawn = new Uint32Array(1);
  crypto.getRandomValues(drawn);
  return drawn[0]!;
}

const isChoiceIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3;

/** One handler item, narrowed once at this trust boundary. */
function isPlacementItem(value: unknown): value is PlacementItem {
  if (!isRecord(value) || typeof value.headword !== "string" || typeof value.hint !== "string") return false;
  if (!Array.isArray(value.options) || value.options.length !== 4) return false;
  if (!value.options.every(option => typeof option === "string")) return false;
  return isChoiceIndex(value.correct);
}

function itemsOf(reply: unknown): PlacementItem[] | undefined {
  if (!isRecord(reply) || !Array.isArray(reply.items)) return undefined;
  const items = reply.items.filter(isPlacementItem);
  return items.length === reply.items.length ? items : undefined;
}

function showMessage(root: HTMLElement, text: string, retry?: () => void): void {
  const paragraph = root.ownerDocument.createElement("p");
  paragraph.className = "lh-coach-placement__message";
  paragraph.textContent = text;
  root.replaceChildren(paragraph);
  if (!retry) return;
  const button = root.ownerDocument.createElement("button");
  button.type = "button";
  button.className = "lh-coach-placement__retry";
  button.textContent = "Try again";
  button.addEventListener("click", () => {
    // The button stays up until the reply lands: a second click must not start a second load.
    button.disabled = true;
    retry();
  });
  root.append(button);
}

/** One radio row: choosing it records that option for the item. */
function appendOption(
  fieldset: HTMLElement,
  args: { name: string; option: string; optionIndex: number; checked: boolean; active: boolean; onChoose: (optionIndex: number) => void },
): void {
  const row = fieldset.ownerDocument.createElement("label");
  row.className = "lh-coach-placement__option";
  const radio = fieldset.ownerDocument.createElement("input");
  radio.type = "radio";
  radio.name = args.name;
  radio.checked = args.checked;
  radio.disabled = !args.active;
  radio.addEventListener("change", () => args.onChoose(args.optionIndex));
  const text = fieldset.ownerDocument.createElement("span");
  text.textContent = args.option;
  row.append(radio, text);
  fieldset.append(row);
}

/** One meaning item: the headword, optional pinyin, and the four glosses. */
function appendItem(
  root: HTMLElement,
  args: {
    item: PlacementItem;
    itemIndex: number;
    seed: number;
    band: number;
    active: boolean;
    choice: number | null;
    onChoose: (itemIndex: number, optionIndex: number) => void;
  },
): void {
  const fieldset = root.ownerDocument.createElement("fieldset");
  fieldset.className = "lh-coach-placement__item";
  const legend = root.ownerDocument.createElement("legend");
  legend.textContent = args.item.headword;
  if (args.item.hint) {
    const hint = root.ownerDocument.createElement("span");
    hint.className = "lh-coach-placement__hint";
    hint.textContent = args.item.hint;
    legend.append(" ", hint);
  }
  fieldset.append(legend);
  const name = `lh-coach-placement-${args.seed}-band-${args.band}-item-${args.itemIndex}`;
  args.item.options.forEach((option, optionIndex) => {
    appendOption(fieldset, {
      name,
      option,
      optionIndex,
      active: args.active,
      checked: args.choice === optionIndex,
      onChoose: chosen => args.onChoose(args.itemIndex, chosen),
    });
  });
  root.append(fieldset);
}

/** The static prompt above the answer editor. */
export function mountPlacementQuestion(container: HTMLElement): PluginCleanup {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-placement lh-coach-placement--prompt";
  const heading = document.createElement("h3");
  heading.textContent = "Placement check";
  const intro = document.createElement("p");
  intro.textContent = "Choose the meaning that matches each word. The bands get harder; the check ends when a band is missed.";
  root.append(heading, intro);
  container.append(root);
  return () => root.remove();
}

/** The answered card: the recorded level and each band's score, or the reason nothing was recorded. */
export function mountPlacementResult(container: HTMLElement, result: PlacementResult): PluginCleanup {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-placement lh-coach-placement--result";
  if (result.status === "unavailable") {
    const reason = document.createElement("p");
    reason.textContent = result.reason;
    root.append(reason);
  } else {
    const heading = document.createElement("p");
    heading.textContent = `Working level: ${result.workingLevel}`;
    root.append(heading);
    for (const band of result.bands) {
      const line = document.createElement("p");
      line.textContent = `Band ${band.band}: ${band.correct} of ${band.total}`;
      root.append(line);
    }
    const added = document.createElement("p");
    added.textContent = `Newly known words: ${result.knownAdded}`;
    root.append(added);
  }
  container.append(root);
  return () => root.remove();
}

type BandState = { band: number; items: PlacementItem[]; choices: Array<number | null> };

type PlacementRun = {
  root: HTMLElement;
  language: PlacementPayload["language"];
  seed: number;
  call: Call;
  signal: AbortSignal;
  onChange: PluginQuestionEditorProps<PlacementPayload>["onChange"];
  answered: PlacementAnswer["bands"];
  current: BandState | undefined;
  active: boolean;
  finished: boolean;
  revision: number;
  answerKey: string;
};

function publishRun(run: PlacementRun): void {
  const bands = run.current ? [...run.answered, { band: run.current.band, chosen: [...run.current.choices] }] : [...run.answered];
  const answer = { status: run.finished ? "ready" as const : "unready" as const, value: { seed: run.seed, bands } };
  run.answerKey = JSON.stringify(answer);
  run.onChange(answer);
}

function renderBand(run: PlacementRun): void {
  const band = run.current!;
  const heading = run.root.ownerDocument.createElement("h3");
  heading.className = "lh-coach-placement__band";
  heading.textContent = `Band ${band.band} of ${PLACEMENT_BANDS[run.language]}`;
  run.root.replaceChildren(heading);
  band.items.forEach((item, itemIndex) => {
    appendItem(run.root, {
      item,
      itemIndex,
      seed: run.seed,
      band: band.band,
      active: run.active,
      choice: band.choices[itemIndex]!,
      onChoose: (index, optionIndex) => {
        if (run.current !== band || !run.active) return;
        band.choices[index] = optionIndex;
        if (band.choices.every(choice => choice !== null)) void completeBand(run);
        else publishRun(run);
      },
    });
  });
}

/** The completed band's radios are frozen: a late click cannot change the answer the run already published. */
function freezeBandRadios(root: HTMLElement): void {
  for (const radio of root.querySelectorAll<HTMLInputElement>('input[type="radio"]')) {
    radio.setAttribute("data-completed", "true");
    radio.disabled = true;
  }
}

/** Record this band and either stop or fetch the next; the tally is client-only. */
async function completeBand(run: PlacementRun): Promise<void> {
  const band = run.current;
  if (!band || run.finished) return;
  run.current = undefined;
  const tally = band.items.reduce((sum, item, index) => sum + (band.choices[index] === item.correct ? 1 : 0), 0);
  run.root.dataset.tally = String(tally);
  // The recorded choices are a copy: the band's own array stays free to change, the published answer does not.
  run.answered.push({ band: band.band, chosen: [...band.choices] as number[] });
  freezeBandRadios(run.root);
  const runOn = tally >= PLACEMENT_PASSING_CORRECT && band.band < PLACEMENT_BANDS[run.language];
  if (!runOn) {
    run.finished = true;
    showMessage(run.root, "The placement check is finished.");
    publishRun(run);
    return;
  }
  publishRun(run);
  await loadBand(run, band.band + 1);
}

async function loadBand(run: PlacementRun, band: number, choices?: Array<number | null>): Promise<void> {
  const revision = run.revision;
  if (run.signal.aborted) return;
  try {
    const reply = await run.call("placement-band", { language: run.language, band, seed: run.seed });
    if (run.signal.aborted || revision !== run.revision) return;
    const items = itemsOf(reply);
    if (!items || items.length !== PLACEMENT_ITEM_COUNT) {
      showMessage(run.root, "The placement items could not be read.", () => void loadBand(run, band, choices));
      return;
    }
    run.current = { band, items, choices: choices ? [...choices] : items.map(() => null) };
    renderBand(run);
    if (run.current.choices.every(isChoiceIndex)) await completeBand(run);
  } catch {
    if (run.signal.aborted || revision !== run.revision) return;
    showMessage(run.root, "The placement items could not be read.", () => void loadBand(run, band, choices));
  }
}

/** Restore controlled drafts without mutating the host's retained answer. */
function restoreRun(run: PlacementRun, answer: PluginQuestionAnswerState): void {
  const key = JSON.stringify(answer);
  if (key === run.answerKey) return;
  run.answerKey = key;
  run.revision++;
  run.current = undefined;
  run.answered = [];
  run.finished = false;
  run.root.replaceChildren();
  if (answer.status === "empty") {
    run.seed = newSeed();
    void loadBand(run, 1);
    return;
  }
  const value = answer.value;
  if (!isRecord(value) || typeof value.seed !== "number" || !Number.isInteger(value.seed)
    || value.seed < 0 || value.seed > 4294967295 || !Array.isArray(value.bands)
    || value.bands.length > PLACEMENT_BANDS[run.language]
    || !value.bands.every((band, index, bands) => isRecord(band) && band.band === index + 1
      && Array.isArray(band.chosen) && band.chosen.length === PLACEMENT_ITEM_COUNT
      && band.chosen.every(choice => isChoiceIndex(choice) || (index === bands.length - 1 && choice === null)))) {
    showMessage(run.root, "The placement draft could not be read.");
    return;
  }
  run.seed = value.seed;
  const bands = value.bands as Array<{ band: number; chosen: Array<number | null> }>;
  const last = bands.at(-1);
  run.answered = bands.slice(0, -1).map(band => ({ band: band.band, chosen: [...band.chosen] as number[] }));
  void loadBand(run, last?.band ?? 1, last?.chosen);
}

/** The answer editor: one band at a time, fetched through `placement-band` under the run's single seed.
 *  The client tally only decides whether to fetch the next band; the graded result comes from the
 *  choices and the seed alone, so tampering with the tally changes nothing. */
export function mountPlacementEditor(
  container: HTMLElement,
  props: PluginQuestionEditorProps<PlacementPayload> & { call: Call },
): PluginQuestionEditorHandle {
  const root = container.ownerDocument.createElement("div");
  root.className = "lh-coach-placement";
  container.append(root);
  const run: PlacementRun = {
    root,
    language: props.input.payload.language,
    seed: 0,
    call: props.call,
    signal: props.signal,
    onChange: props.onChange,
    answered: [],
    current: undefined,
    active: props.active,
    finished: false,
    revision: 0,
    answerKey: "",
  };
  restoreRun(run, props.answer);
  return {
    update(next) {
      run.active = next.active;
      restoreRun(run, next.answer);
      for (const radio of root.querySelectorAll<HTMLInputElement>('input[type="radio"]')) {
        radio.disabled = !run.active || radio.getAttribute("data-completed") === "true";
      }
    },
    focus() {
      root.querySelector<HTMLInputElement>('input[type="radio"]:not(:checked)')?.focus();
    },
    dispose: () => { run.revision++; root.remove(); },
  };
}
