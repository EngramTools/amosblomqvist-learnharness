import type { PitchOverlay } from "./read-aloud-contract.ts";

/** Small per-syllable pitch charts; geometry kept tiny so the card stays readable. */
const SVG_WIDTH = 160;
const SVG_HEIGHT = 60;
const SEMITONE_RANGE = 12;

function pointsAttribute(curve: (number | null)[]): string | undefined {
  const voiced = curve
    .map((value, index) => value === null ? null : { x: (index + 0.5) * (SVG_WIDTH / curve.length), y: SVG_HEIGHT / 2 - value * (SVG_HEIGHT / 2 / SEMITONE_RANGE) })
    .filter((point): point is { x: number; y: number } => point !== null);
  if (voiced.length === 0) return undefined;
  // A null gap ends one polyline and the next voiced frame starts a new one, so gaps never draw a line.
  const runs: { x: number; y: number }[][] = [[]];
  let previous: number | undefined;
  for (const point of voiced) {
    if (previous !== undefined && point.x - previous > SVG_WIDTH / curve.length + 0.01) runs.push([]);
    runs.at(-1)!.push(point);
    previous = point.x;
  }
  return runs
    .filter(run => run.length > 1 || runs.length === 1)
    .map(run => run.map(point => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" "))
    .join(" ");
}

function polyline(document: Document, curve: (number | null)[], className: string): SVGElement | undefined {
  const points = pointsAttribute(curve);
  if (points === undefined) return undefined;
  const line = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
  line.setAttribute("class", className);
  line.setAttribute("points", points);
  line.setAttribute("fill", "none");
  line.setAttribute("stroke-width", "2");
  return line;
}

function chartLabel(document: Document, label: string): HTMLElement {
  const title = document.createElement("figcaption");
  title.textContent = label;
  return title;
}

function chartSvg(document: Document, learner: (number | null)[], reference?: (number | null)[]): SVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`);
  svg.setAttribute("class", "lh-coach-pitch__svg");
  const voiced = learner.some(value => value !== null) || (reference ?? []).some(value => value !== null);
  if (!voiced) {
    svg.append(document.createTextNode("no pitch detected"));
    return svg;
  }
  if (reference !== undefined) {
    const line = polyline(document, reference, "lh-coach-pitch__reference");
    if (line) svg.append(line);
  }
  const line = polyline(document, learner, "lh-coach-pitch__learner");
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
