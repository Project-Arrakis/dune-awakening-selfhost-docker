import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { LiveMapConfig } from "../../api/liveMap";
import { outlineOf } from "./hazardOutline";
import { LiveMapHazards } from "./LiveMapHazards";
import { HAZARD_KINDS, hasLiveMapHazards, hazardAreaCounts, hazardPathFor, type HazardKind } from "./liveMapHazardSet";

// Invented areas, among them one that is listed twice, as the game lists some of its own.
vi.mock("./hazards/hagga-basin.json", () => ({
  default: {
    hazards: [
      { kind: "drumsand", circles: [[0, 0, 8000]], boxes: [] },
      // The order matters, and the first circle is there twice.
      { kind: "drumsand", circles: [[-50000, 0, 5000], [-43000, 0, 5000], [-46500, 6000, 5000], [-50000, 0, 5000]], boxes: [] },
      { kind: "quicksand", circles: [], boxes: [[100000, 0, 20000, 10000, 0]] },
      { kind: "quicksand", circles: [], boxes: [[100000, 0, 20000, 10000, 0]] },
      { kind: "quicksand", circles: [[-100000, 50000, 5000]], boxes: [] },
      { kind: "radiation-low", circles: [[0, 100000, 20000]], boxes: [] },
      { kind: "radiation-high", circles: [[0, 100000, 9000]], boxes: [] }
    ]
  }
}));
// Passes through; lets a test count how often the paths are made.
vi.mock("./liveMapHazardSet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./liveMapHazardSet")>();
  return { ...actual, hazardPathFor: vi.fn(actual.hazardPathFor) };
});

const hagga = { key: "HaggaBasin", label: "Hagga Basin", actorMap: "HaggaBasin", image: "", width: 4096, height: 4096, minX: -457200, maxX: 355600, minY: -457200, maxY: 355600, flipY: false } as LiveMapConfig;

/** Each ring's box on the picture, in map pixels: [left, top, right, bottom]. */
const boxesOf = (path: string) => path.split("M").slice(1).map((ring) => {
  const n = ring.replace("Z", "").split(/[ L]/).filter(Boolean).map(Number);
  const xs = n.filter((_, i) => i % 2 === 0), ys = n.filter((_, i) => i % 2 === 1);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
});
// 812,800 uu over 4096 px: a world point maps to (v + 457200) / 198.4375. An edge may be off by 75 uu, 0.4 px.
const px = (v: number) => (v + 457200) / 198.4375;
const near = (box: number[], world: number[]) => box.forEach((v, i) => expect(Math.abs(v - px(world[i]))).toBeLessThan(0.4));

describe("hazardPathFor", () => {
  it("has Hagga Basin's areas, and none for a map without them", () => {
    expect(hasLiveMapHazards("HaggaBasin")).toBe(true);
    expect(hasLiveMapHazards("DeepDesert")).toBe(false);
    for (const kind of HAZARD_KINDS) {
      expect(hazardPathFor(hagga, kind)).toMatch(/^M[-\d.]/);
      expect(hazardPathFor({ ...hagga, key: "DeepDesert" }, kind)).toBe("");
    }
  });

  it("draws a box at its whole size with the game's rounding and margin, in map pixels", () => {
    const [box] = boxesOf(hazardPathFor(hagga, "quicksand"));
    near(box, [85000, -10000, 115000, 10000]);
  });

  it("draws a circle grown by the game's margin", () => {
    near(boxesOf(hazardPathFor(hagga, "drumsand"))[0], [-9000, -9000, 9000, 9000]);
  });

  it("draws and counts an area once that the game lists twice", () => {
    expect(boxesOf(hazardPathFor(hagga, "quicksand"))).toHaveLength(2);
    expect(hazardAreaCounts("HaggaBasin")).toEqual({ Hazard_Drumsand: 2, Hazard_Quicksand: 2, Hazard_Radiation: 2 });
  });

  it("joins an area's circles in the file's order, repeats included", () => {
    const [ring] = outlineOf([[-50000, 0, 5000], [-43000, 0, 5000], [-46500, 6000, 5000], [-50000, 0, 5000]], []);
    const expected = ring.reduce((path, v, i) => path + (i % 2 ? " " : i ? "L" : "M") + px(v).toFixed(2), "");
    expect(hazardPathFor(hagga, "drumsand").split("Z")[1]).toBe(expected);
  });

  it("turns the map over where the picture does", () => {
    const [box] = boxesOf(hazardPathFor({ ...hagga, minY: -200000, maxY: 612800, flipY: true }, "drumsand"));
    expect(Math.abs((box[1] + box[3]) / 2 - 612800 / 198.4375)).toBeLessThan(0.4);
  });

  it("stretches with a picture whose pixels are not square in world units", () => {
    const [box] = boxesOf(hazardPathFor({ ...hagga, width: 8192 }, "drumsand"));
    expect((box[2] - box[0]) / (box[3] - box[1])).toBeCloseTo(2, 1);
  });
});

describe("LiveMapHazards", () => {
  const all = new Set<HazardKind>(HAZARD_KINDS);

  it("draws only the kinds that are switched on, with screen-constant lines", () => {
    const { container, rerender } = render(<LiveMapHazards config={hagga} zoom={2} kinds={all} />);
    const svg = container.querySelector("svg.live-map-hazards")!;
    expect(svg.getAttribute("width")).toBe("8192");
    expect([...svg.querySelectorAll("[data-kind]")].map((group) => group.getAttribute("data-kind"))).toEqual(HAZARD_KINDS);
    expect(svg.querySelector(".hazard-drumsand .edge")!.getAttribute("stroke-width")).toBe(String(6 / 2));
    // Only quicksand is striped.
    expect(svg.querySelectorAll(".stripes")).toHaveLength(1);
    rerender(<LiveMapHazards config={hagga} zoom={2} kinds={new Set<HazardKind>(["drumsand"])} />);
    expect([...container.querySelectorAll("[data-kind]")].map((group) => group.getAttribute("data-kind"))).toEqual(["drumsand"]);
  });

  it("points every mask and the stripe pattern at an element that exists", () => {
    const { container } = render(<LiveMapHazards config={hagga} zoom={1} kinds={all} />);
    const refs = [...container.querySelectorAll("[mask], [fill]")].map((el) => el.getAttribute("mask") || el.getAttribute("fill")!).filter((ref) => ref.startsWith("url("));
    expect(refs).toHaveLength(HAZARD_KINDS.length + 1);
    for (const ref of refs) {
      const id = /^url\(#(.+)\)$/.exec(ref)![1];
      expect(container.querySelector(`[id="${id}"]`)).not.toBeNull();
    }
  });

  it("draws each kind as one shape, however many areas it has", () => {
    const { container } = render(<LiveMapHazards config={hagga} zoom={1} kinds={all} />);
    for (const kind of HAZARD_KINDS) expect(container.querySelectorAll(`[data-kind="${kind}"] .fill path`)).toHaveLength(1);
    expect(container.querySelectorAll("ellipse, polygon")).toHaveLength(0);
  });

  it("makes the paths again only when the map's geometry changes, not for each poll's new object", () => {
    const calls = () => vi.mocked(hazardPathFor).mock.calls.length;
    const { rerender } = render(<LiveMapHazards config={hagga} zoom={1} kinds={all} />);
    const first = calls();
    rerender(<LiveMapHazards config={{ ...hagga }} zoom={1.5} kinds={all} />);
    expect(calls()).toBe(first);
    rerender(<LiveMapHazards config={{ ...hagga, maxX: 400000 }} zoom={1.5} kinds={all} />);
    expect(calls()).toBe(first + HAZARD_KINDS.length);
  });

  it("draws nothing with every kind off", () => {
    const { container } = render(<LiveMapHazards config={hagga} zoom={1} kinds={new Set()} />);
    expect(container.querySelector("svg")).toBeNull();
  });
});
