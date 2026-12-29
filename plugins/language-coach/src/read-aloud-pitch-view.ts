import type { PitchOverlay, StoredPitch } from "./read-aloud-contract.ts";

/** Small per-syllable pitch charts; geometry kept tiny so the card stays readable. */
const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_WIDTH = 160;
const SVG_HEIGHT = 60;
const SEMITONE_RANGE = 12;

type Point = { x: number; y: number };

/**
 * The voiced frames of a curve, one run per stretch of consecutive voiced frames: a null frame
 * ends the run, so no line is ever drawn across an unvoiced gap.
 */
function voicedRuns(curve: (number | null)[]): Point[][] {
  const step = curve.length > 0 ? SVG_WIDTH / curve.length : 0;
  const runs: Point[][] = [];
  let lastVoiced = -2;
  for (const [index, value] of curve.entries()) {
    if (value === null) continue;
    const point: Point = { x: (index + 0.5) * step, y: SVG_HEIGHT / 2 - value * (SVG_HEIGHT / 2 / SEMITONE_RANGE) };
    const run = runs.at(-1);
    if (run && lastVoiced === index - 1) run.push(point);
    else runs.push([point]);
    lastVoiced = index;
  }
  return runs;
}

/** One visible segment per voiced run: a line for a run of frames, a dot for a lone frame. */
function runSegment(document: Document, run: Point[]): SVGElement {
  const first = run[0]!;
  if (run.length === 1) {
    const dot = document.createElementNS(SVG_NS, "circle");
    dot.setAttribute("cx", first.x.toFixed(1));
    dot.setAttribute("cy", first.y.toFixed(1));
    dot.setAttribute("r", "2");
    return dot;
  }
  const line = document.createElementNS(SVG_NS, "polyline");
  line.setAttribute("points", run.map(point => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" "));
  return line;
}

/** The curve's segments, grouped so the whole curve keeps one themed class. */
function curveGroup(document: Document, curve: (number | null)[], className: string): SVGElement | undefined {
  const runs = voicedRuns(curve);
  if (runs.length === 0) return undefined;
  const group = document.createElementNS(SVG_NS, "g");
  group.setAttribute("class", className);
  group.setAttribute("fill", "none");
  group.setAttribute("stroke-width", "2");
  group.setAttribute("stroke-linecap", "round");
  for (const run of runs) group.append(runSegment(document, run));
  return group;
}

/** The silence message is a positioned SVG text: a bare text node renders nothing. */
function silenceText(document: Document): SVGElement {
  const text = document.createElementNS(SVG_NS, "text");
  text.setAttribute("x", "4");
  text.setAttribute("y", String(SVG_HEIGHT / 2));
  text.setAttribute("font-size", "8");
  text.textContent = "no pitch detected";
  return text;
}

function chartLabel(document: Document, label: string): HTMLElement {
  const title = document.createElement("figcaption");
  title.textContent = label;
  return title;
}

function chartSvg(document: Document, learner: (number | null)[], reference?: (number | null)[]): SVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`);
  svg.setAttribute("class", "lh-coach-pitch__svg");
  // The learner decides the message: a voiced reference never hides a silent learner.
  if (!learner.some(value => value !== null)) {
    svg.append(silenceText(document));
    const referenceLine = reference === undefined ? undefined : curveGroup(document, reference, "lh-coach-pitch__reference");
    if (referenceLine) svg.append(referenceLine);
    return svg;
  }
  if (reference !== undefined) {
    const line = curveGroup(document, reference, "lh-coach-pitch__reference");
    if (line) svg.append(line);
  }
  const line = curveGroup(document, learner, "lh-coach-pitch__learner");
  if (line) svg.append(line);
  return svg;
}

function oneChart(document: Document, label: string, learner: (number | null)[], reference?: (number | null)[]): HTMLElement {
  const figure = document.createElement("figure");
  figure.className = "lh-coach-pitch__chart";
  figure.append(chartLabel(document, label), chartSvg(document, learner, reference));
  return figure;
}

/** The pitch overlay section: one chart per syllable, or one chart for the whole phrase. */
export function mountPitchOverlay(document: Document, overlay: PitchOverlay): HTMLElement {
  const section = document.createElement("section");
  section.className = "lh-coach-pitch";
  const heading = document.createElement("div");
  heading.className = "lh-coach-read-aloud__label";
  heading.textContent = "Pitch";
  section.append(heading);
  if (overlay.mode === "unavailable") {
    const note = document.createElement("p");
    note.className = "lh-coach-pitch__note";
    note.textContent = overlay.reason;
    section.append(note);
    return section;
  }
  const charts = document.createElement("div");
  charts.className = "lh-coach-pitch__charts";
  if (overlay.mode === "phrase") {
    charts.append(oneChart(document, "whole phrase", overlay.learner, overlay.reference));
  } else {
    for (const syllable of overlay.syllables) charts.append(oneChart(document, syllable.pinyin, syllable.learner, syllable.reference));
  }
  section.append(charts);
  return section;
}

const PITCH_GONE: PitchOverlay = { mode: "unavailable", reason: "The pitch data could not be loaded." };

/** A result's pitch section: inline curves draw at once, stored ones when `call` has fetched them. */
export function mountResultPitch(
  document: Document,
  pitch: PitchOverlay | StoredPitch,
  call?: (operation: string, input?: unknown) => Promise<unknown>,
): HTMLElement {
  if (pitch.mode !== "stored") return mountPitchOverlay(document, pitch);
  const holder = document.createElement("div");
  const draw = (overlay: PitchOverlay) => holder.replaceChildren(mountPitchOverlay(document, overlay));
  if (!call) draw(PITCH_GONE);
  else call("load-pitch", { ref: pitch.ref }).then(overlay => draw(overlay as PitchOverlay)).catch(() => draw(PITCH_GONE));
  return holder;
}
