import { describe, expect, it } from 'vitest';
import { densify, foldDoublebacks, pathLength, roundCorners, shapeGlassPath, type P3 } from './glass-path';

const D = 12;
// The 'E' as Make neon tubes leaves it: top tip → corner → junction → middle
// tip → junction → bottom corner → bottom tip. Doc coords, y down.
const E: P3[] = [
  [62, 0, 0], [0, 0, 0], [0, 47.6, 0], [38.1, 47.6, 0], [0, 47.6, 0], [0, 100, 0], [62, 100, 0],
];

/** Smallest distance between two stretches of a path, sampled. */
function minGap(a: P3[], b: P3[]): number {
  let best = Infinity;
  for (const p of a) for (const q of b) best = Math.min(best, Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]));
  return best;
}

describe('foldDoublebacks', () => {
  it('puts the return leg of the E middle bar a full tube behind the front leg', () => {
    // Negative control: unfolded, the two legs of the bar are the same line.
    const flat = densify(E, 2);
    const out = flat.filter((p) => p[1] === 47.6 && p[0] > 12);
    expect(out.length).toBeGreaterThan(20);
    expect(new Set(out.map((p) => p[2])).size).toBe(1);

    const folded = densify(foldDoublebacks(E, [3], D), 2);
    const bar = folded.filter((p) => Math.abs(p[1] - 47.6) < 1e-6 && p[0] > 12 && p[0] < 24);
    const front = bar.filter((p) => p[2] > -1);
    const back = bar.filter((p) => p[2] < -1);
    expect(front.length).toBeGreaterThan(0);
    expect(back.length).toBeGreaterThan(0);
    // Centrelines at least one diameter apart: the glass does not overlap.
    expect(minGap(front, back)).toBeGreaterThanOrEqual(D);
  });

  it('keeps the fold inside the drawn bar and returns to the face afterwards', () => {
    const folded = foldDoublebacks(E, [3], D);
    // Outermost glass (centreline + radius) lands on the drawn tip.
    const reach = Math.max(...folded.filter((p) => Math.abs(p[1] - 47.6) < 1e-6).map((p) => p[0]));
    expect(reach + D / 2).toBeCloseTo(38.1, 6);
    // Ends untouched, and the far end is back on the face.
    expect(folded[0]).toEqual(E[0]);
    expect(folded[folded.length - 1]).toEqual(E[E.length - 1]);
    // The bottom corner is past the climb.
    const corner = folded.find((p) => p[0] === 0 && p[1] === 100)!;
    expect(corner[2]).toBe(0);
  });

  it('ignores a mark on an ordinary corner or on an end', () => {
    expect(foldDoublebacks(E, [1], D)).toEqual(E);
    expect(foldDoublebacks(E, [0, 6], D)).toEqual(E);
  });
});

describe('roundCorners', () => {
  it('swaps a right-angle corner for an arc of the asked radius', () => {
    const L: P3[] = [[0, 0, 0], [100, 0, 0], [100, 100, 0]];
    const out = roundCorners(L, 12);
    // The corner point itself is gone …
    expect(out.some((p) => p[0] === 100 && p[1] === 0)).toBe(false);
    // … every arc sample is 12 mm from the arc's centre (88, 12) …
    const arc = out.slice(1, -1);
    for (const p of arc) expect(Math.hypot(p[0] - 88, p[1] - 12)).toBeCloseTo(12, 6);
    // … and the ends have not moved.
    expect(out[0]).toEqual(L[0]);
    expect(out[out.length - 1]).toEqual(L[2]);
  });

  it('leaves curve samples and reversals alone', () => {
    const gentle: P3[] = [[0, 0, 0], [10, 0, 0], [20, 1, 0]];
    expect(roundCorners(gentle, 12)).toEqual(gentle);
    const reversal: P3[] = [[0, 0, 0], [10, 0, 0], [0, 0, 0]];
    expect(roundCorners(reversal, 12)).toEqual(reversal);
  });

  it('shrinks the radius where a leg is too short for it', () => {
    const short: P3[] = [[0, 0, 0], [6, 0, 0], [6, 100, 0]];
    const out = roundCorners(short, 12);
    for (const p of out) {
      expect(p[0]).toBeGreaterThanOrEqual(-1e-9);
      expect(p[0]).toBeLessThanOrEqual(6 + 1e-9);
    }
  });
});

describe('shapeGlassPath', () => {
  it('never puts two far-apart stretches of the E inside each other', () => {
    const path = shapeGlassPath(E, [3], D);
    // Walk the path; any two points more than 3 diameters apart along the
    // glass must be at least 0.9 diameters apart in space.
    const arc: number[] = [0];
    for (let i = 1; i < path.length; i++) arc.push(arc[i - 1] + pathLength([path[i - 1], path[i]]));
    let worst = Infinity;
    for (let i = 0; i < path.length; i++) {
      for (let j = i + 1; j < path.length; j++) {
        if (arc[j] - arc[i] < 3 * D) continue;
        worst = Math.min(worst, Math.hypot(path[i][0] - path[j][0], path[i][1] - path[j][1], path[i][2] - path[j][2]));
      }
    }
    expect(worst).toBeGreaterThanOrEqual(0.9 * D);
  });
});
