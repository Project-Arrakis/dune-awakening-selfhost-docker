import type { LiveMapConfig } from "../../api/liveMap";
import haggaBasin from "./hazards/hagga-basin.json";
import { outlineSteps } from "./hazardOutline";

export type HazardKind = "quicksand" | "drumsand" | "radiation-low" | "radiation-high";
type HazardArea = { kind: string; circles: number[][]; boxes: number[][] };

/** The game lists some areas twice, with the same shapes: one area. */
function distinct(areas: HazardArea[]): HazardArea[] {
  return [...new Map(areas.map((area) => [JSON.stringify([area.kind, area.circles, area.boxes]), area])).values()];
}

/** Hazard areas as the game's own map draws them, by map key. */
const HAZARD_SETS: Record<string, HazardArea[]> = { HaggaBasin: distinct(haggaBasin.hazards) };

/** The Hazard Zones sub-type (a dune.markers marker_type) each kind is toggled with. */
export const HAZARD_SUBTYPE: Record<HazardKind, string> = {
  quicksand: "Hazard_Quicksand",
  drumsand: "Hazard_Drumsand",
  "radiation-low": "Hazard_Radiation",
  "radiation-high": "Hazard_Radiation"
};

/** Bottom to top: the large radiation areas first, quicksand last. */
export const HAZARD_KINDS: HazardKind[] = ["radiation-low", "radiation-high", "drumsand", "quicksand"];

/** Areas per Hazard Zones sub-type, for the legend: on a map with areas they are what is drawn, not the markers. */
export function hazardAreaCounts(mapKey: string | undefined): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const area of (mapKey && HAZARD_SETS[mapKey]) || []) {
    const subtype = HAZARD_SUBTYPE[area.kind as HazardKind];
    if (subtype) counts[subtype] = (counts[subtype] || 0) + 1;
  }
  return counts;
}

/** The legend swatch class for a Hazard Zones sub-type: radiation's two kinds share one. */
export function hazardSwatchKind(subtype: string): string | null {
  const kind = (Object.keys(HAZARD_SUBTYPE) as HazardKind[]).find((k) => HAZARD_SUBTYPE[k] === subtype);
  return kind ? kind.replace(/-(low|high)$/, "") : null;
}

export function hasLiveMapHazards(mapKey: string | undefined): boolean {
  return Boolean(mapKey && HAZARD_SETS[mapKey]);
}

const outlines = new Map<string, number[][]>(); // kinds that are finished
// Kinds that are part done: the areas finished, their rings, and the area in hand.
const begun = new Map<string, { next: number; rings: number[][]; steps?: ReturnType<typeof outlineSteps> }>();

/** Whether there is nothing left to work out for a kind on a map: it is done, or the map has no areas. */
export function hazardReady(mapKey: string, kind: HazardKind): boolean {
  return !hasLiveMapHazards(mapKey) || outlines.has(`${mapKey}/${kind}`);
}

/**
 * Works out a kind's outlines on a map, in world units, until about budgetMs have passed: one short step at least, and
 * on from where it stopped the last time, if need be in the middle of an area. True when the kind is finished.
 * Finished kinds are kept: they never change.
 */
export function workOutHazards(mapKey: string, kind: HazardKind, budgetMs = Infinity): boolean {
  const id = `${mapKey}/${kind}`;
  if (outlines.has(id)) return true;
  const areas = (HAZARD_SETS[mapKey] || []).filter((area) => area.kind === kind);
  const work = begun.get(id) || { next: 0, rings: [] };
  const end = performance.now() + budgetMs;
  while (work.next < areas.length) {
    const area = areas[work.next];
    work.steps ||= outlineSteps(area.circles, area.boxes);
    try {
      const step = work.steps.next();
      if (step.done) {
        for (const ring of step.value) work.rings.push(ring);
        work.steps = undefined;
        work.next += 1;
      }
    } catch (error) {
      // Left out: one area must not keep the others off the map.
      console.error("A hazard area could not be drawn.", error);
      work.steps = undefined;
      work.next += 1;
    }
    if (work.next < areas.length && performance.now() >= end) {
      begun.set(id, work);
      return false;
    }
  }
  begun.delete(id);
  outlines.set(id, work.rings);
  return true;
}

/**
 * A kind's areas as one SVG path in map pixels, to be filled nonzero; empty where the map has none. Works out what is
 * not worked out yet, all at once: the page asks only for kinds that are ready.
 */
export function hazardPathFor(config: LiveMapConfig, kind: HazardKind): string {
  const sx = config.width / (config.maxX - config.minX);
  const sy = config.height / (config.maxY - config.minY);
  const px = (x: number) => ((x - config.minX) * sx).toFixed(2);
  const py = (y: number) => ((config.flipY ? config.maxY - y : y - config.minY) * sy).toFixed(2);
  let path = "";
  workOutHazards(config.key, kind);
  for (const ring of outlines.get(`${config.key}/${kind}`)!) {
    for (let i = 0; i < ring.length; i += 2) path += `${i ? "L" : "M"}${px(ring[i])} ${py(ring[i + 1])}`;
    path += "Z";
  }
  return path;
}
