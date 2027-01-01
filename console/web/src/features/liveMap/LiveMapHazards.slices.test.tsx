import { act, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveMapConfig } from "../../api/liveMap";
import type { HazardKind } from "./liveMapHazardSet";

// Working the outlines out on the first switch-on, a slice at a time (#1886).

const AREA_MS = 4; // what one step of the work "takes" on the fake clock: one step an area, unless a test says more

const work = vi.hoisted(() => ({ now: 0, calls: [] as number[], fail: 0, big: 0 }));
// Invented areas: 2 radiation-low, 1 radiation-high, 5 drumsand, 7 quicksand. Each circle's x tells them apart.
const areas = vi.hoisted(() => {
  const of = (kind: string, count: number, from: number) => Array.from({ length: count }, (_, i) => ({ kind, circles: [[from + i * 30000, from, 5000]], boxes: [] as number[][] }));
  return [...of("quicksand", 7, -400000), ...of("drumsand", 5, -200000), ...of("radiation-low", 2, 0), ...of("radiation-high", 1, 100000)];
});
vi.mock("./hazards/hagga-basin.json", () => ({ default: { hazards: areas } }));
// The page's turns, on the fake clock.
vi.mock("./nextTurn", () => ({
  nextTurn: (run: () => void) => {
    const timer = setTimeout(run, 0);
    return () => clearTimeout(timer);
  }
}));
vi.mock("./hazardOutline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./hazardOutline")>();
  return {
    ...actual,
    outlineSteps: function* (circles: number[][], boxes: number[][]) {
      work.calls.push(circles[0][0]);
      for (let piece = circles[0][0] === work.big ? 20 : 1; piece > 1; piece -= 1) {
        work.now += AREA_MS;
        yield;
      }
      work.now += AREA_MS;
      if (circles[0][0] === work.fail) throw new RangeError("invented failure");
      return yield* actual.outlineSteps(circles, boxes);
    }
  };
});

const hagga = { key: "HaggaBasin", label: "Hagga Basin", actorMap: "HaggaBasin", image: "", width: 4096, height: 4096, minX: -457200, maxX: 355600, minY: -457200, maxY: 355600, flipY: false } as LiveMapConfig;
const KINDS: HazardKind[] = ["radiation-low", "radiation-high", "drumsand", "quicksand"];
const all = new Set<HazardKind>(KINDS);
const none = new Set<HazardKind>();
const drawn = (container: HTMLElement) => [...container.querySelectorAll("[data-kind]")].map((group) => group.getAttribute("data-kind"));
const turn = () => act(() => { vi.advanceTimersToNextTimer(); });
/** Gives the page its turns until nothing is left to do, and returns how many areas each turn worked out. */
function finish(): number[] {
  const slices: number[] = [];
  for (let i = 0; vi.getTimerCount() && i < 100; i += 1) {
    const before = work.calls.length;
    turn();
    slices.push(work.calls.length - before);
  }
  return slices;
}

/** A fresh module each time: the outlines are kept in it. */
async function load() {
  vi.resetModules();
  return (await import("./LiveMapHazards")).LiveMapHazards;
}

beforeEach(() => {
  work.now = 0;
  work.calls = [];
  work.fail = NaN;
  work.big = NaN;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockImplementation(() => work.now);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("hazard outlines worked out in turns", () => {
  it("works nothing out while it renders", async () => {
    const Hazards = await load();
    const { container } = render(<Hazards config={hagga} zoom={1} kinds={all} />);
    expect(work.calls).toHaveLength(0);
    expect(drawn(container)).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("gives the page a turn whenever about 10 ms have passed", async () => {
    const Hazards = await load();
    render(<Hazards config={hagga} zoom={1} kinds={all} />);
    const slices = finish();
    expect(Math.max(...slices)).toBe(Math.ceil(10 / AREA_MS));
    expect(work.calls).toHaveLength(areas.length);
  });

  it("gives the page its turns inside one large area too", async () => {
    const Hazards = await load();
    work.big = 0; // the first radiation-low area: 20 steps, 80 ms
    const { container } = render(<Hazards config={hagga} zoom={1} kinds={all} />);
    while (vi.getTimerCount()) {
      const before = work.now;
      turn();
      expect(work.now - before).toBeLessThanOrEqual(10 + AREA_MS);
    }
    expect(drawn(container)).toEqual(KINDS);
    expect(work.calls).toHaveLength(areas.length);
  });

  it("shows each kind when it is ready, bottom first, with the same points as the straight calculation", async () => {
    const Hazards = await load();
    const { container } = render(<Hazards config={hagga} zoom={1} kinds={all} />);
    const seen: string[] = [];
    while (vi.getTimerCount()) {
      turn();
      const now = drawn(container).join(" ");
      if (now && now !== seen[seen.length - 1]) seen.push(now);
    }
    expect(seen).toEqual([1, 2, 3, 4].map((n) => KINDS.slice(0, n).join(" ")));
    const { outlineOf } = await vi.importActual<typeof import("./hazardOutline")>("./hazardOutline");
    const px = (v: number) => ((v + 457200) * (4096 / 812800)).toFixed(2);
    for (const kind of KINDS) {
      const straight = areas.filter((area) => area.kind === kind).flatMap((area) => outlineOf(area.circles, area.boxes))
        .map((ring) => ring.reduce((path, v, i) => path + (i % 2 ? " " : i ? "L" : "M") + px(v), "") + "Z").join("");
      expect(container.querySelector(`[data-kind="${kind}"] .fill path`)!.getAttribute("d")).toBe(straight);
    }
  });

  it("stops when the layer is switched off, and carries on when it is switched on again", async () => {
    const Hazards = await load();
    const { container, rerender } = render(<Hazards config={hagga} zoom={1} kinds={all} />);
    turn();
    turn();
    turn();
    const before = work.calls.length;
    expect(before).toBeGreaterThan(0);
    rerender(<Hazards config={hagga} zoom={1} kinds={none} />);
    expect(vi.getTimerCount()).toBe(0);
    expect(drawn(container)).toEqual([]);
    rerender(<Hazards config={hagga} zoom={1} kinds={all} />);
    // What was finished is drawn at once.
    expect(drawn(container).length).toBeGreaterThan(0);
    finish();
    expect(drawn(container)).toEqual(KINDS);
    expect(work.calls).toHaveLength(areas.length);
    expect(new Set(work.calls).size).toBe(areas.length);
    // All of it is kept.
    rerender(<Hazards config={hagga} zoom={1} kinds={none} />);
    rerender(<Hazards config={hagga} zoom={1} kinds={all} />);
    expect(drawn(container)).toEqual(KINDS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops when the map changes", async () => {
    const Hazards = await load();
    const { container, rerender } = render(<Hazards config={hagga} zoom={1} kinds={all} />);
    turn();
    const before = work.calls.length;
    rerender(<Hazards config={{ ...hagga, key: "DeepDesert" }} zoom={1} kinds={all} />);
    expect(finish()).toEqual([]);
    expect(work.calls).toHaveLength(before);
    expect(drawn(container)).toEqual([]);
  });

  it("stops when the page is left", async () => {
    const Hazards = await load();
    const errors = vi.spyOn(console, "error");
    const { unmount } = render(<Hazards config={hagga} zoom={1} kinds={all} />);
    turn();
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(errors).not.toHaveBeenCalled();
  });

  it("does no double work under React's strict mode", async () => {
    const Hazards = await load();
    render(<StrictMode><Hazards config={hagga} zoom={1} kinds={all} /></StrictMode>);
    expect(vi.getTimerCount()).toBe(1);
    finish();
    expect(work.calls).toHaveLength(areas.length);
  });

  it("starts only when a kind is on, and not again for a poll or a zoom", async () => {
    const Hazards = await load();
    const { rerender } = render(<Hazards config={hagga} zoom={1} kinds={none} />);
    expect(vi.getTimerCount()).toBe(0);
    rerender(<Hazards config={hagga} zoom={1} kinds={new Set<HazardKind>(["drumsand"])} />);
    finish();
    expect(work.calls).toHaveLength(5);
    rerender(<Hazards config={{ ...hagga }} zoom={3} kinds={new Set<HazardKind>(["drumsand"])} />);
    expect(vi.getTimerCount()).toBe(0);
    expect(work.calls).toHaveLength(5);
  });

  it("draws the rest when an area cannot be worked out, and says so in the browser's console", async () => {
    const Hazards = await load();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    work.fail = -400000; // the first quicksand area
    const { container } = render(<Hazards config={hagga} zoom={1} kinds={all} />);
    finish();
    expect(drawn(container)).toEqual(KINDS);
    expect(container.querySelector(`[data-kind="quicksand"] .fill path`)!.getAttribute("d")!.split("Z")).toHaveLength(6 + 1);
    expect(work.calls).toHaveLength(areas.length);
    expect(errors).toHaveBeenCalledTimes(1);
  });
});
