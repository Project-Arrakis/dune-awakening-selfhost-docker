/**
 * The edge of one hazard area as the game's own map draws it. An area is circles and turned boxes, joined by the
 * game's area material: each shape is a signed distance, the distances are joined in the asset's order (circles,
 * then boxes) by a smooth union, and the area is where the result is under a margin. The edge is found by marching
 * squares and then simplified. The same method, and for one grid the same points, as Kynes's
 * scripts/hazard-outline.js, so that the two maps draw an area closely alike.
 */

// Margin and roundness are the material's settings. The join's reach is a fit against the game's map, not read from its files.
const GAME = { margin: 1000, roundness: 4000, smooth: 6000 };
// World units (cm). Twice Kynes's grid of 250, for about half the time. On the shipped areas no edge is further than 94 units from
// the one Kynes draws, measured both ways along every line (50 or less for all areas but one): a pixel of the map's picture.
const CELL = 500;
const TOLERANCE = 30; // how far the simplified edge may lie from the sampled one
const ROUND = 10; // coordinates are rounded to this
const BLOCK = 8; // cells a side of a block that is passed over when the edge cannot reach it
const ROWS = 16; // rows of cells traced in one step
const MAX_SAMPLES = 4_000_000;

type Distance = (x: number, y: number) => number;
type Point = [number, number];
type Grid = { values: Float64Array; nx: number; ny: number };

function smoothUnion(a: number, b: number): number {
  const h = Math.max(GAME.smooth - Math.abs(a - b), 0) / GAME.smooth;
  return Math.min(a, b) - (h * h * GAME.smooth) / 4;
}

/** The joined distance of an area's shapes at a point. Circles are [x, y, radius]; boxes [x, y, width, height, yaw]: whole sides, degrees. */
export function joinedDistance(circles: number[][], boxes: number[][]): Distance {
  const turned = boxes.map(([x, y, w, h, yaw]) => {
    const a = (yaw * Math.PI) / 180;
    return [x, y, w / 2, h / 2, Math.cos(a), Math.sin(a)];
  });
  // Plain square roots: Math.hypot takes about twice the time here, and this runs some hundred thousand times.
  return (px, py) => {
    let d = Infinity;
    for (const [x, y, r] of circles) d = smoothUnion(d, Math.sqrt((px - x) ** 2 + (py - y) ** 2) - r);
    for (const [x, y, hw, hh, cos, sin] of turned) {
      // Yaw turns a box's own X toward world +Y.
      const qx = Math.abs((px - x) * cos + (py - y) * sin) - hw;
      const qy = Math.abs(-(px - x) * sin + (py - y) * cos) - hh;
      d = smoothUnion(d, Math.sqrt(Math.max(qx, 0) ** 2 + Math.max(qy, 0) ** 2) + Math.min(Math.max(qx, qy), 0) - GAME.roundness);
    }
    return d;
  };
}

/** A rectangle that holds the whole area, on the sampling grid. */
function boundsOf(circles: number[][], boxes: number[][], cell: number): [number, number, number, number] {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const take = (x: number, y: number, r: number) => {
    minX = Math.min(minX, x - r); minY = Math.min(minY, y - r);
    maxX = Math.max(maxX, x + r); maxY = Math.max(maxY, y + r);
  };
  for (const [x, y, r] of circles) take(x, y, r);
  for (const [x, y, w, h] of boxes) take(x, y, Math.hypot(w, h) / 2 + GAME.roundness);
  const pad = GAME.margin + GAME.smooth + cell; // the join reaches further than any one shape, by less than its own reach
  const down = (v: number) => Math.floor((v - pad) / cell) * cell;
  const up = (v: number) => Math.ceil((v + pad) / cell) * cell;
  return [down(minX), down(minY), up(maxX), up(maxY)];
}

/**
 * Distance less margin on the grid: negative inside. The distance changes no faster than the point moves, so a block
 * whose middle is further from the edge than its corners are from its middle has no edge in it, and is not sampled.
 */
function* sample(f: Distance, [minX, minY, maxX, maxY]: [number, number, number, number], cell: number): Generator<void, Grid> {
  const nx = Math.round((maxX - minX) / cell) + 1, ny = Math.round((maxY - minY) / cell) + 1;
  if (!(nx * ny <= MAX_SAMPLES)) throw new RangeError("a hazard area is too large to outline");
  const values = new Float64Array(nx * ny).fill(NaN);
  const fill = (bi: number, bj: number, ei: number, ej: number, value: (i: number, j: number) => number) => {
    for (let j = bj; j <= ej; j += 1) {
      for (let i = bi; i <= ei; i += 1) if (Number.isNaN(values[j * nx + i])) values[j * nx + i] = value(i, j);
    }
  };
  const passed: [number, number, number, number, number][] = [];
  for (let bj = 0; bj < ny - 1; bj += BLOCK) {
    for (let bi = 0; bi < nx - 1; bi += BLOCK) {
      const ei = Math.min(bi + BLOCK, nx - 1), ej = Math.min(bj + BLOCK, ny - 1);
      const middle = f(minX + ((bi + ei) / 2) * cell, minY + ((bj + ej) / 2) * cell) - GAME.margin;
      if (Math.abs(middle) > (Math.hypot(ei - bi, ej - bj) / 2) * cell + 1) passed.push([bi, bj, ei, ej, Math.sign(middle)]);
      else fill(bi, bj, ei, ej, (i, j) => f(minX + i * cell, minY + j * cell) - GAME.margin);
    }
    yield; // a row of blocks
  }
  // After the sampled blocks, whose shared sides hold the true values.
  for (const [bi, bj, ei, ej, side] of passed) fill(bi, bj, ei, ej, () => side);
  return { values, nx, ny };
}

// The segments of each kind of cell, from side to side with the inside on the left. A cell's corners are numbered 1
// (low x, low y), 2, 4 and 8, going round; its sides are B (between 1 and 2), R, T and L. Two kinds have two readings.
const SEGMENTS = ["", "BL", "RB", "RL", "TR", "", "TB", "TL", "LT", "BT", "", "RT", "LR", "BR", "LB", ""];
const SADDLES: Record<number, { inside: string[]; outside: string[] }> = {
  5: { inside: ["BR", "TL"], outside: ["BL", "TR"] },
  10: { inside: ["LB", "RT"], outside: ["RB", "LT"] }
};

/** The closed edges of the sampled area, as lists of points. */
function* march({ values, nx, ny }: Grid, f: Distance, minX: number, minY: number, cell: number): Generator<void, Point[][]> {
  const next = new Map<number, number>(); // edge of the grid -> the edge the outline goes to from there
  const at = new Map<number, Point>(); // edge of the grid -> the point where the outline crosses it
  const cross = (i: number, j: number, upright: boolean) => {
    const id = 2 * (j * nx + i) + (upright ? 1 : 0);
    if (!at.has(id)) {
      const a = values[j * nx + i], b = values[upright ? (j + 1) * nx + i : j * nx + i + 1];
      const t = a / (a - b);
      at.set(id, [minX + (i + (upright ? 0 : t)) * cell, minY + (j + (upright ? t : 0)) * cell]);
    }
    return id;
  };
  for (let j = 0; j < ny - 1; j += 1) {
    for (let i = 0; i < nx - 1; i += 1) {
      const o = j * nx + i;
      const kind = (values[o] < 0 ? 1 : 0) | (values[o + 1] < 0 ? 2 : 0) | (values[o + nx + 1] < 0 ? 4 : 0) | (values[o + nx] < 0 ? 8 : 0);
      if (kind === 0 || kind === 15) continue;
      const saddle = SADDLES[kind];
      const segments = !saddle ? [SEGMENTS[kind]]
        : f(minX + (i + 0.5) * cell, minY + (j + 0.5) * cell) < GAME.margin ? saddle.inside : saddle.outside;
      const side = (s: string) => s === "B" ? cross(i, j, false) : s === "T" ? cross(i, j + 1, false) : s === "L" ? cross(i, j, true) : cross(i + 1, j, true);
      for (const [from, to] of segments) next.set(side(from), side(to));
    }
    if (j % ROWS === ROWS - 1) yield;
  }
  const rings: Point[][] = [];
  for (const start of [...next.keys()]) {
    const ring: Point[] = [];
    for (let id = start, to = next.get(id); to !== undefined; id = to, to = next.get(id)) {
      ring.push(at.get(id)!);
      next.delete(id);
    }
    if (ring.length) rings.push(ring); // empty: already part of a ring
  }
  return rings;
}

function fromSegment([px, py]: Point, [ax, ay]: Point, [bx, by]: Point): number {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

/** Douglas-Peucker on a closed ring, cut at its first point and the point furthest from it. */
function simplify(ring: Point[], tolerance: number): Point[] {
  const points = [...ring, ring[0]];
  let far = 0, reach = -1;
  ring.forEach(([x, y], i) => {
    const d = Math.hypot(x - ring[0][0], y - ring[0][1]);
    if (d > reach) { far = i; reach = d; }
  });
  const keep = new Set([0, far]);
  const spans = [[0, far], [far, points.length - 1]];
  for (let span = spans.pop(); span; span = spans.pop()) {
    const [a, b] = span;
    let worst = tolerance, split = -1;
    for (let i = a + 1; i < b; i += 1) {
      const d = fromSegment(points[i], points[a], points[b]);
      if (d > worst) { worst = d; split = i; }
    }
    if (split < 0) continue;
    keep.add(split);
    spans.push([a, split], [split, b]);
  }
  return [...keep].filter((i) => i < ring.length).sort((a, b) => a - b).map((i) => ring[i]);
}

function doubleArea(ring: Point[]): number {
  return ring.reduce((sum, [x, y], i) => {
    const [u, v] = ring[(i + 1) % ring.length];
    return sum + x * v - u * y;
  }, 0);
}

/**
 * The area's edges in world units: rings, each a flat list x, y, x, y, ... An outer edge goes one way round and the
 * edge of a hole the other, so a nonzero fill leaves the holes open and fills where two areas lie over one another.
 */
export function outlineOf(circles: number[][], boxes: number[][], options: { cell?: number; tolerance?: number } = {}): number[][] {
  const steps = outlineSteps(circles, boxes, options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** outlineOf as a series of short steps, so that a page can do other things between them. */
export function* outlineSteps(circles: number[][], boxes: number[][], { cell = CELL, tolerance = TOLERANCE } = {}): Generator<void, number[][]> {
  if (!circles.length && !boxes.length) return [];
  const f = joinedDistance(circles, boxes);
  const bounds = boundsOf(circles, boxes, cell);
  const rings: number[][] = [];
  const grid = yield* sample(f, bounds, cell);
  const traced = yield* march(grid, f, bounds[0], bounds[1], cell);
  yield;
  for (const raw of traced) {
    const points = simplify(raw, tolerance).map(([x, y]): Point => [Math.round(x / ROUND) * ROUND + 0, Math.round(y / ROUND) * ROUND + 0]); // + 0: no negative zero
    const ring = points.filter(([x, y], i) => { const [u, v] = points[(i + 1) % points.length]; return x !== u || y !== v; });
    if (ring.length >= 3 && Math.abs(doubleArea(ring)) >= 2 * cell * cell) rings.push(ring.flat()); // a speck smaller than a sample is dropped
    yield;
  }
  return rings;
}
