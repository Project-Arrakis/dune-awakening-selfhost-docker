import type { LiveMapConfig } from "../../api/liveMap";
import haggaBasin from "./hazards/hagga-basin.json";
import { outlineOf } from "./hazardOutline";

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

const outlines = new Map<string, number[][]>();

/** A kind's outlines on a map, in world units. Worked out when the kind is first shown, then kept: they never change. */
function outlinesFor(mapKey: string, kind: HazardKind): number[][] {
  const id = `${mapKey}/${kind}`;
  let rings = outlines.get(id);
  if (!rings) {
    rings = (HAZARD_SETS[mapKey] || []).filter((area) => area.kind === kind).flatMap((area) => outlineOf(area.circles, area.boxes));
    outlines.set(id, rings);
  }
  return rings;
}

/** A kind's areas as one SVG path in map pixels, to be filled nonzero; empty where the map has none. */
export function hazardPathFor(config: LiveMapConfig, kind: HazardKind): string {
  const sx = config.width / (config.maxX - config.minX);
  const sy = config.height / (config.maxY - config.minY);
  const px = (x: number) => ((x - config.minX) * sx).toFixed(2);
  const py = (y: number) => ((config.flipY ? config.maxY - y : y - config.minY) * sy).toFixed(2);
  let path = "";
  for (const ring of outlinesFor(config.key, kind)) {
    for (let i = 0; i < ring.length; i += 2) path += `${i ? "L" : "M"}${px(ring[i])} ${py(ring[i + 1])}`;
    path += "Z";
  }
  return path;
}
