import { describe, expect, it } from 'vitest';
import type { DesignRun } from '../api';
import {
  ELECTRODE_SPECS,
  FOLD_RADIUS_MULT,
  electrodeEnd,
  electrodeLayout,
  electrodeSpecForTube,
  endTangent,
  isDoubledBack,
  trimPathEnd,
} from './electrode-geom';

const pathLen = (pts: ReadonlyArray<readonly [number, number]>) =>
  pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);

describe('electrodeSpecForTube', () => {
  it('picks the EGL row whose glass matches the tube', () => {
    expect(electrodeSpecForTube(8).model).toBe('10C');
    expect(electrodeSpecForTube(10).model).toBe('10C');
    expect(electrodeSpecForTube(12).model).toBe('12CL');
    expect(electrodeSpecForTube(13).model).toBe('12CL');
    expect(electrodeSpecForTube(15).model).toBe('15CL');
    expect(electrodeSpecForTube(18).model).toBe('15CL');
  });

  it('carries the published dimensions in millimetres', () => {
    // EGL 12CL: shell 5/16" x 1-1/16", glass 12 mm x 2.375".
    const s = electrodeSpecForTube(12);
    expect(s.shellDiameterMM).toBeCloseTo(7.9375, 4);
    expect(s.shellLengthMM).toBeCloseTo(26.9875, 4);
    expect(s.glassDiameterMM).toBe(12);
    expect(s.glassLengthMM).toBeCloseTo(60.325, 4);
    // A shell has to fit inside its own jacket, on every row.
    for (const row of ELECTRODE_SPECS) {
      expect(row.shellDiameterMM).toBeLessThan(row.glassDiameterMM);
      expect(row.shellLengthMM).toBeLessThan(row.glassLengthMM);
    }
  });
});

describe('endTangent', () => {
  it('ignores a sliver segment at the end and reads the direction of the glass', () => {
    // The last vertex sits 0.01 mm off a long horizontal run, kinked upward.
    const pts: [number, number][] = [[0, 0], [50, 0], [50.01, -0.01]];
    const [tx, ty] = endTangent(pts, 'tail', 12);
    expect(tx).toBeGreaterThan(0.999);
    expect(Math.abs(ty)).toBeLessThan(0.01);
    // Negative control: the neighbour-only tangent would be 45° off.
    expect(Math.abs(-0.01 / Math.hypot(0.01, 0.01))).toBeGreaterThan(0.7);
  });

  it('points outward at the head', () => {
    expect(endTangent([[0, 0], [100, 0]], 'head', 12)).toEqual([-1, 0]);
  });
});

describe('electrodeLayout', () => {
  // A horizontal tube ending at x = 100, travelling +x. Doc y is down.
  const path: [number, number][] = [[0, 50], [100, 50]];

  it('runs a plain electrode straight out along the tube', () => {
    const l = electrodeLayout(path, 'tail', [100, 50], false, 12);
    expect(l.kind).toBe('straight');
    expect(l.trimMM).toBe(0);
    expect(l.foldPath).toEqual([]);
    expect(l.origin).toEqual([100, -50, 0]);
    expect(l.axis[0]).toBeCloseTo(1, 9);
    expect(l.axis[1]).toBeCloseTo(0, 9);
    expect(l.axis[2]).toBe(0);
  });

  it('folds a doubled-back end behind the tube without passing the drawn end', () => {
    const D = 12;
    const rb = FOLD_RADIUS_MULT * D;
    const l = electrodeLayout(path, 'tail', [100, 50], true, D);
    expect(l.kind).toBe('fold');
    expect(l.trimMM).toBeCloseTo(rb + D / 2, 9);
    // The fold starts where the trimmed tube stops, in the plane of the face.
    expect(l.foldPath[0][0]).toBeCloseTo(100 - l.trimMM, 9);
    expect(l.foldPath[0][2]).toBeCloseTo(0, 9);
    // Its outermost GLASS (centreline + tube radius) lands on the drawn end:
    // the pattern's end gap is the gap between two folds.
    const apex = Math.max(...l.foldPath.map((p) => p[0]));
    expect(apex + D / 2).toBeCloseTo(100, 6);
    // Everything stays behind the face, and the return leg is directly
    // behind the front leg (same y), two fold radii back.
    for (const p of l.foldPath) {
      expect(p[2]).toBeLessThanOrEqual(1e-9);
      expect(p[1]).toBeCloseTo(-50, 9);
    }
    // After the return leg the glass turns a quarter away from the face …
    expect(l.origin[2]).toBeCloseTo(-3 * rb, 9);
    // … and the electrode points straight back toward the wall.
    expect(l.axis).toEqual([0, 0, -1]);
  });

  it('points a doubled-back electrode straight back when there is no end to fold', () => {
    const l = electrodeLayout(path, null, [40, 50], true, 12);
    expect(l.kind).toBe('behind');
    expect(l.axis).toEqual([0, 0, -1]);
  });
});

describe('trimPathEnd', () => {
  const path: [number, number][] = [[0, 0], [3, 0], [6, 0], [9, 0], [30, 0]];

  it('removes exactly the trim length from the tail and leaves the rest alone', () => {
    const r = trimPathEnd(path, 'tail', 15);
    expect(pathLen(r.points)).toBeCloseTo(pathLen(path) - 15, 9);
    expect(r.points).toEqual([[0, 0], [3, 0], [6, 0], [9, 0], [15, 0]]);
    expect(r.removedFromHead).toBe(0);
  });

  it('reports how many leading vertices a head trim consumed', () => {
    const r = trimPathEnd(path, 'head', 7);
    expect(r.points).toEqual([[7, 0], [9, 0], [30, 0]]);
    expect(r.removedFromHead).toBe(2);
    expect(pathLen(r.points)).toBeCloseTo(pathLen(path) - 7, 9);
  });

  it('leaves a path too short for the trim untouched', () => {
    const short: [number, number][] = [[0, 0], [10, 0]];
    expect(trimPathEnd(short, 'tail', 15).points).toEqual(short);
  });
});

describe('isDoubledBack / electrodeEnd', () => {
  const base: DesignRun = {
    id: 'r',
    polyline: { points: [[0, 0], [50, 0], [100, 0]], closed: false },
    electrodes: [{ point_index: 0 }, { point_index: 2 }],
  };

  it('is true only for the electrode that carries a double-back mark', () => {
    const run: DesignRun = { ...base, annotations: [{ kind: 'doubleback', live_index: 2 }] };
    expect(isDoubledBack(run, 1, 12)).toBe(true);
    expect(isDoubledBack(run, 0, 12)).toBe(false);
    // Negative controls: no mark, and a mark of a different kind.
    expect(isDoubledBack(base, 1, 12)).toBe(false);
    expect(isDoubledBack({ ...base, annotations: [{ kind: 'support', live_index: 2 }] }, 1, 12)).toBe(false);
  });

  it('names the end an electrode terminates, and none on a closed run', () => {
    expect(electrodeEnd(base, 0)).toBe('head');
    expect(electrodeEnd(base, 1)).toBe('tail');
    expect(electrodeEnd({ ...base, polyline: { ...base.polyline, closed: true } }, 0)).toBeNull();
    expect(electrodeEnd({ ...base, electrodes: [{ point_index: 1 }] }, 0)).toBeNull();
  });
});
