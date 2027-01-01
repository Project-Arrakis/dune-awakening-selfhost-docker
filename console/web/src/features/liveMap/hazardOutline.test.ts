import { describe, expect, it } from "vitest";
import { joinedDistance, outlineOf, outlineSteps } from "./hazardOutline";

// Invented shapes. The expected edges are what outlineOf of Kynes v0.8.1 (scripts/hazard-outline.js) gives for them on the
// grid and tolerance each test names, so the two programs work an area out alike. (Kynes's converter writes Hagga Basin on 250 and 30.)
const SHAPES = { circles: [[0, 0, 5000], [9000, 2000, 3000]], boxes: [[-4000, 9000, 9000, 4000, 30]] };
const SHAPES_EDGE = [[-1710,-5750,0,-6000,1750,-5740,3250,-5080,6500,-3210,10500,-1800,11500,-1130,12310,-250,12800,750,13000,2000,12710,3500,11750,4900,10750,5610,8160,6750,7250,7560,5550,11500,2680,16250,1870,17000,1000,17520,0,17860,-1000,17980,-2250,17850,-3250,17500,-11750,12590,-12680,11750,-13250,10940,-13660,10000,-13890,8750,-13800,7500,-13370,6250,-11090,2250,-10360,1250,-4360,-4250,-3000,-5200]];
const RING = [[14000,0,5000],[9899,9899,5000],[0,14000,5000],[-9899,9899,5000],[-14000,0,5000],[-9899,-9899,5000],[0,-14000,5000],[9899,-9899,5000]];
const RING_EDGE = [[-2390,-19500,0,-20000,2000,-19660,7000,-16780,11500,-15690,13750,-14500,15300,-12500,16780,-7000,19450,-2500,19980,-500,19660,2000,16780,7000,15520,12000,14280,14000,12500,15300,7000,16780,2500,19450,500,19980,-2000,19660,-7000,16780,-12000,15520,-14000,14280,-15300,12500,-16780,7000,-19450,2500,-19980,500,-19660,-2000,-16780,-7000,-15690,-11500,-14500,-13750,-12500,-15300,-7000,-16780],[-1500,-7510,-4000,-6510,-6550,-4000,-7490,-1500,-7520,1500,-6520,4000,-4000,6550,-1500,7490,1500,7530,4000,6520,6560,4000,7530,1500,7490,-1500,6770,-3500,3500,-6640,1500,-7430]];

/** The edge's reach along +x from the origin: where a ray leaves the area. */
const reach = (circles: number[][], boxes: number[][], dx: number, dy: number) => {
  const f = joinedDistance(circles, boxes);
  let r = 0;
  while (f(dx * r, dy * r) < 1000) r += 10;
  return r;
};

/** How far the lines of one outline get from another, sampled every 100 units. */
function furthest(from: number[][], to: number[][]): number {
  const lines = (rings: number[][]) => rings.flatMap((r) => r.flatMap((_, i) => (i % 2 ? [] : [[r[i], r[i + 1], r[(i + 2) % r.length], r[(i + 3) % r.length]]])));
  const targets = lines(to);
  let worst = 0;
  for (const [x, y, u, v] of lines(from)) {
    const steps = Math.max(1, Math.ceil(Math.hypot(u - x, v - y) / 100));
    for (let k = 0; k < steps; k += 1) {
      const px = x + ((u - x) * k) / steps, py = y + ((v - y) * k) / steps;
      worst = Math.max(worst, Math.min(...targets.map(([ax, ay, bx, by]) => {
        const dx = bx - ax, dy = by - ay;
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
        return Math.hypot(px - ax - t * dx, py - ay - t * dy);
      })));
    }
  }
  return worst;
}

describe("outlineOf", () => {
  it("draws joined circles and a turned box exactly as Kynes does", () => {
    expect(outlineOf(SHAPES.circles, SHAPES.boxes, { cell: 250, tolerance: 100 })).toEqual(SHAPES_EDGE);
  });

  it("leaves the hole of a ring of circles open", () => {
    expect(outlineOf(RING, [], { cell: 500, tolerance: 300 })).toEqual(RING_EDGE);
  });

  it("grows a box by its rounding and the margin, and a circle by the margin only", () => {
    // A box's values are its whole sides: 20000 by 10000 reaches 10000 + 4000 + 1000 along x.
    expect(reach([], [[0, 0, 20000, 10000, 0]], 1, 0)).toBe(15000);
    expect(reach([], [[0, 0, 20000, 10000, 0]], 0, 1)).toBe(10000);
    expect(reach([[0, 0, 8000]], [], 1, 0)).toBe(9000);
    // Round corners: the corner of the grown rectangle is outside the area.
    expect(joinedDistance([], [[0, 0, 20000, 10000, 0]])(14900, 9900)).toBeGreaterThan(1000);
  });

  it("turns a box by its yaw, its own X toward world +Y", () => {
    expect(reach([], [[0, 0, 20000, 10000, 90]], 0, 1)).toBe(15000);
    expect(reach([], [[0, 0, 20000, 10000, 90]], 1, 0)).toBe(10000);
  });

  it("joins the shapes in the order they are given, and a shape given twice counts twice", () => {
    const [a, b, c] = [[0, 0, 5000], [7000, 0, 5000], [3500, 6000, 5000]];
    const edge = JSON.stringify(outlineOf([a, b, c], []));
    expect(JSON.stringify(outlineOf([c, b, a], []))).not.toBe(edge);
    expect(JSON.stringify(outlineOf([a, b, c, a], []))).not.toBe(edge);
  });

  it("stays close to the true edge on the grid the page uses, along every line and in every notch", () => {
    // Two circles that only just meet, which leaves two notches, beside the shapes above.
    const circles = [...SHAPES.circles, [30000, 0, 5000], [42500, 0, 5000]];
    const drawn = outlineOf(circles, SHAPES.boxes), fine = outlineOf(circles, SHAPES.boxes, { cell: 50, tolerance: 1 });
    expect(furthest(drawn, fine)).toBeLessThan(50);
    expect(furthest(fine, drawn)).toBeLessThan(50);
  });

  it("can be worked out a step at a time, paused between any two, with the same points", () => {
    // Large enough to take many steps, as the large radiation areas do.
    const circles = [[0, 0, 60000], [90000, 20000, 40000]];
    const first = outlineSteps(circles, []), second = outlineSteps(SHAPES.circles, SHAPES.boxes, { cell: 250, tolerance: 100 });
    const pauses = [0, 0];
    let a = first.next(), b = second.next();
    // Turn and turn about: neither may lean on anything the other changes.
    while (!a.done || !b.done) {
      if (!a.done) { pauses[0] += 1; a = first.next(); }
      if (!b.done) { pauses[1] += 1; b = second.next(); }
    }
    // Every pause: after each row of samples, each stretch of the trace, the trace and each ring. One that goes
    // missing makes a longer step and a smaller count. Set the numbers again when the grid or the pauses change.
    expect(pauses).toEqual([52, 30]);
    expect(a.value).toEqual(outlineOf(circles, []));
    expect(b.value).toEqual(SHAPES_EDGE);
  });

  it("has nothing to draw for an area without shapes, and refuses one too large to sample", () => {
    expect(outlineOf([], [])).toEqual([]);
    expect(() => outlineOf([[0, 0, 1e9]], [])).toThrow(RangeError);
  });
});
