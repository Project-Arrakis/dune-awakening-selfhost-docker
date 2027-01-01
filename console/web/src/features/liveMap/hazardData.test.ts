import { expect, it } from "vitest";
import haggaBasin from "./hazards/hagga-basin.json";
import { outlineOf } from "./hazardOutline";

const areas = haggaBasin.hazards;

/** FNV-1a, enough to notice a change. */
const fingerprint = (text: string) => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(16);
};

// The game joins an area's circles in its own order, and a circle it lists twice counts twice: a file sorted or cleaned of
// repeats draws other edges. When the file is made again after a game patch, check the order first, then set these numbers.
it("keeps the game's order of each area's circles, and the one it lists twice", () => {
  expect(areas).toHaveLength(150);
  expect(new Set(areas.map((area) => JSON.stringify([area.kind, area.circles, area.boxes]))).size).toBe(122);
  const repeats = areas.flatMap((area, index) => (new Set(area.circles.map(String)).size < area.circles.length ? [[index, area.circles.length]] : []));
  expect(repeats).toEqual([[35, 7]]);
  expect(fingerprint(JSON.stringify(areas.map((area) => [area.circles, area.boxes])))).toBe("5b45fad2");
});

// The page leaves out an area it cannot work out, and only says so in the browser's console: every shipped one must work out.
it("has an outline for every shipped area", () => {
  const without = areas.flatMap((area, index) => (outlineOf(area.circles, area.boxes).length ? [] : [index]));
  expect(without).toEqual([]);
}, 30_000);
