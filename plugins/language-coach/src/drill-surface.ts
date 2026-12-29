import type { PluginUi, PluginWidgetHandle } from "learnharness-plugin-api";
import type { CoachLocale } from "./judge-types.ts";
import { createReferenceAudioPlayer } from "./reference-audio-player.ts";
import { createRecordingFlow } from "./recording-flow.ts";
import { assessmentLines, assessmentSummary } from "./assessment-details.ts";

type DrillCall = (operation: string, input?: unknown) => Promise<unknown>;

type OpenDrillDeps = {
  ui: Pick<PluginUi, "openSurface">;
  signal: AbortSignal;
  call: DrillCall;
  text: string;
  locale: CoachLocale;
};

function isLocale(value: string): value is CoachLocale {
  return value === "en-US" || value === "zh-CN";
}

/** Opens a page surface where the learner can play reference audio and record one drill. */
export function openReadAloudDrillSurface(deps: OpenDrillDeps): PluginWidgetHandle<unknown> | undefined {
  if (deps.signal.aborted) return undefined;
  const lifetime = new AbortController();
  const linked = () => !lifetime.signal.aborted && !deps.signal.aborted;

  const handle = deps.ui.openSurface({
    title: "Read-aloud drill",
    background: "dimmed",
    content(container, signal) {
      const document = container.ownerDocument;
      const root = document.createElement("div");
      root.className = "lh-coach-lesson-drill";
      const heading = document.createElement("p");
      heading.className = "lh-coach-lesson-drill__text";
      heading.lang = deps.locale;
      heading.textContent = deps.text;
      const play = document.createElement("button");
      play.type = "button";
      play.className = "lh-coach-button";
      play.textContent = "Play reference";
      const audioStatus = document.createElement("p");
      audioStatus.className = "lh-coach-lesson-drill__status";
      const audio = document.createElement("audio");
      const record = document.createElement("button");
      record.type = "button";
      record.className = "lh-coach-button";
      record.textContent = "Record";
      const stop = document.createElement("button");
      stop.type = "button";
      stop.className = "lh-coach-button";
      stop.textContent = "Stop";
      stop.disabled = true;
      const recordStatus = document.createElement("p");
      recordStatus.className = "lh-coach-lesson-drill__status";
      const details = document.createElement("ul");
      details.className = "lh-language-coach-settings__details";
      root.append(heading, play, audioStatus, audio, record, stop, recordStatus, details);
      container.append(root);

      const setRecordStatus = (message: string, error = false) => {
        recordStatus.textContent = message;
        recordStatus.classList.toggle("lh-language-coach-settings__status-error", error);
      };
      const showResult = (result: Record<string, unknown>) => {
        setRecordStatus(assessmentSummary(result));
        details.textContent = "";
        for (const line of assessmentLines(result)) {
          const item = document.createElement("li");
          item.textContent = line;
          details.append(item);
        }
      };
      const results = { show: showResult, clear: () => { details.textContent = ""; } };

      const player = createReferenceAudioPlayer({
        call: deps.call,
        button: play,
        status: audioStatus,
        audio,
        isLive: linked,
        readInput: () => ({ text: deps.text, locale: deps.locale }),
      });

      const flow = createRecordingFlow({
        call: deps.call,
        isLive: linked,
        setStatus: setRecordStatus,
        buttons: { record, stop },
        readInputs: () => ({ referenceText: deps.text, locale: isLocale(deps.locale) ? deps.locale : "en-US" }),
        showResult: results.show,
        clearResult: results.clear,
        recordWeakSounds: true,
      });

      play.addEventListener("click", () => { void player.play(); });
      record.addEventListener("click", () => { void flow.start(); });
      stop.addEventListener("click", () => { void flow.stop(); });

      void deps.call("get-settings").then(value => {
        if (!linked()) return;
        if (value && typeof value === "object") {
          const record = value as Record<string, unknown>;
          player.setAvailable({
            configured: record.configured === true,
            region: typeof record.region === "string" ? record.region : "",
          });
        }
      }).catch(() => {
        if (linked()) setRecordStatus("The saved settings could not be read.", true);
      });

      signal.addEventListener("abort", () => {
        flow.dispose();
        player.dispose();
        root.remove();
      }, { once: true });
    },
    onClose: () => lifetime.abort(),
  }, { signal: lifetime.signal });

  const onParentAbort = () => {
    lifetime.abort();
    handle.dispose();
  };
  deps.signal.addEventListener("abort", onParentAbort, { once: true });
  lifetime.signal.addEventListener("abort", () => deps.signal.removeEventListener("abort", onParentAbort), { once: true });

  return handle;
}