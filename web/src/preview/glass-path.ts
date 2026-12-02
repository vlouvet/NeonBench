// Shaping a run's centreline into the path the glass actually takes, for the
// 3D preview. Pure functions on [x, y, z] points in DOC coordinates (y down,
// z toward the viewer); no three.js, so it is testable in plain node.
//
// The drawn pattern is flat and made of straight chords. Glass is neither:
//
//   1. A DOUBLE-BACK in the middle of a tube — the bar of an 'E' — is drawn as
//      the path running out to a tip and straight back over itself. Drawn
//      literally, both legs occupy the same space. The trade bends it with the
//      return leg directly BEHIND the front leg ("care should be taken to see
//      that the rear part of the bend lies directly behind the front part",
//      Miller p. 120), then brings the tube back up to the face where it
//      leaves the doubled stretch (Blazek's "drop turn" / "rise" at that
//      point on the 'E'). `foldDoublebacks` does that.
//
//   2. A CORNER is drawn as two chords meeting at a point. A spline through
//      such a point overshoots — a 100 mm stem followed by half-millimetre
//      bowl samples made the top of the 'P' loop over itself — and no tube
//      turns a corner at a point anyway. `roundCorners` swaps each corner for
//      a short arc, and `densify` keeps the spline on the straights.
//
// None of this touches the design: the saved pattern, the validator and the
// printed sheet still see the flat polyline. It is how the preview reads it.

import { FOLD_RADIUS_MULT } from './electrode-geom';

export type P3 = [number, number, number];

const sub = (a: P3, b: P3): P3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: P3, b: P3): P3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: P3, k: number): P3 => [a[0] * k, a[1] * k, a[2] * k];
const len = (a: P3) => Math.hypot(a[0], a[1], a[2]);
const dist = (a: P3, b: P3) => len(sub(a, b));
const lenXY = (a: P3) => Math.hypot(a[0], a[1]);
const unitXY = (a: P3): P3 => {
  const l = lenXY(a);
  return l > 0 ? [a[0] / l, a[1] / l, 0] : [0, 0, 0];
};

function pointToSegmentXY(p: P3, a: P3, b: P3): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** A reversal sharper than this (cosine of the turn) counts as doubling back. */
const REVERSAL_COS = -0.8;
/** How close the return leg must track the outbound one to be "behind" it. */
const RETRACE_TOL_MM = 1.0;
/** Length of the climb back to the face after a doubled stretch, diameters. */
export const RISE_LENGTH_MULT = 2.5;
const FOLD_SAMPLES = 12;

/**
 * Put the return leg of every marked mid-run double-back behind its front
 * leg. `indices` are positions in `points` carrying a double-back mark.
 *
 * Only a mark on a real reversal does anything: the path must turn back on
 * itself there, and the stretch that follows must retrace the stretch before
 * it. A mark on an ordinary bend, or on an end, is left to its other meanings
 * (the validator's exemption; the electrode fold).
 */
export function foldDoublebacks(points: ReadonlyArray<P3>, indices: ReadonlyArray<number>, tubeDiameterMM: number): P3[] {
  const R = tubeDiameterMM / 2;
  const rb = FOLD_RADIUS_MULT * tubeDiameterMM;
  const marks = [...new Set(indices)].filter((i) => i > 0 && i < points.length - 1).sort((a, b) => a - b);
  const out: P3[] = [];
  let cursor = 0; // next source index to copy

  const pushWithRise = (i: number) => {
    out.push([points[i][0], points[i][1], points[i][2]]);
  };

  for (const tipIdx of marks) {
    if (tipIdx < cursor) continue; // swallowed by an earlier fold's return leg
    const tip = points[tipIdx];
    const u = unitXY(sub(tip, points[tipIdx - 1]));
    const v = unitXY(sub(points[tipIdx + 1], tip));
    if (u[0] * v[0] + u[1] * v[1] > REVERSAL_COS) continue;
    // How far the return leg retraces the outbound path.
    let k = tipIdx;
    while (k + 1 < points.length) {
      const q = points[k + 1];
      let near = false;
      for (let s = Math.max(cursor, 0); s < tipIdx; s++) {
        if (pointToSegmentXY(q, points[s], points[s + 1]) <= RETRACE_TOL_MM) {
          near = true;
          break;
        }
      }
      if (!near) break;
      k++;
    }
    if (k === tipIdx) continue;

    // Outbound leg, stopping short of the tip so the fold's outermost glass
    // lands on the drawn tip (same convention as the electrode fold).
    for (let i = cursor; i < tipIdx; i++) pushWithRise(i);
    const lastOut = points[tipIdx - 1];
    const legLen = lenXY(sub(tip, lastOut));
    const back = Math.min(rb + R, legLen * 0.6);
    const r = back < rb + R ? Math.max(back - R, back / 2) : rb;
    const d = back < rb + R ? r : rb;
    const start: P3 = [tip[0] - u[0] * back, tip[1] - u[1] * back, tip[2]];
    const foldDepth = 2 * d;
    for (let s = 0; s <= FOLD_SAMPLES; s++) {
      const th = (Math.PI * s) / FOLD_SAMPLES;
      out.push([start[0] + u[0] * r * Math.sin(th), start[1] + u[1] * r * Math.sin(th), start[2] - d * (1 - Math.cos(th))]);
    }
    // Return leg, behind.
    for (let i = tipIdx + 1; i <= k; i++) out.push([points[i][0], points[i][1], points[i][2] - foldDepth]);
    cursor = k + 1;

    // Climb back to the face along whatever comes next.
    if (cursor < points.length) {
      const riseLen = RISE_LENGTH_MULT * tubeDiameterMM;
      let walked = 0;
      let prev = points[k];
      let i = cursor;
      const smooth = (x: number) => x * x * (3 - 2 * x);
      while (i < points.length && walked < riseLen) {
        const segLen = lenXY(sub(points[i], prev));
        const steps = Math.max(1, Math.ceil(Math.min(segLen, riseLen - walked) / (tubeDiameterMM / 3)));
        const usable = Math.min(segLen, riseLen - walked);
        for (let s = 1; s <= steps; s++) {
          const along = (usable * s) / steps;
          const f = segLen > 0 ? along / segLen : 1;
          const z = -foldDepth * (1 - smooth(Math.min(1, (walked + along) / riseLen)));
          out.push([prev[0] + f * (points[i][0] - prev[0]), prev[1] + f * (points[i][1] - prev[1]), points[i][2] + z]);
        }
        walked += usable;
        if (usable < segLen) break; // finished the climb partway along this segment
        prev = points[i];
        i++;
        cursor = i;
      }
    }
  }
  for (let i = cursor; i < points.length; i++) pushWithRise(i);
  return out;
}

/**
 * Replace each corner with an arc of `radiusMM`, shrinking the radius where
 * the neighbouring straights are too short to take it. Turns gentler than
 * `minTurnDeg` are curve samples, not corners, and reversals are folds — both
 * are left alone. The first and last points never move.
 */
export function roundCorners(points: ReadonlyArray<P3>, radiusMM: number, minTurnDeg = 25): P3[] {
  if (points.length < 3) return points.map((p) => [p[0], p[1], p[2]] as P3);
  const out: P3[] = [[points[0][0], points[0][1], points[0][2]]];
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i];
    const a = sub(points[i - 1], p);
    const b = sub(points[i + 1], p);
    const la = len(a);
    const lb = len(b);
    if (!(la > 0) || !(lb > 0)) {
      out.push([p[0], p[1], p[2]]);
      continue;
    }
    const ua = mul(a, 1 / la);
    const ub = mul(b, 1 / lb);
    const cos = Math.max(-1, Math.min(1, ua[0] * ub[0] + ua[1] * ub[1] + ua[2] * ub[2]));
    const interior = Math.acos(cos); // angle between the two legs at p
    const turn = Math.PI - interior;
    if (turn < (minTurnDeg * Math.PI) / 180 || interior < (20 * Math.PI) / 180) {
      out.push([p[0], p[1], p[2]]);
      continue;
    }
    // Tangent length for radius r is r / tan(interior / 2).
    const maxTangent = 0.45 * Math.min(la, lb);
    const tangent = Math.min(radiusMM / Math.tan(interior / 2), maxTangent);
    const r = tangent * Math.tan(interior / 2);
    const t1 = add(p, mul(ua, tangent));
    const t2 = add(p, mul(ub, tangent));
    // Centre lies on the bisector, r / sin(interior / 2) from the corner.
    const bis = add(ua, ub);
    const lbis = len(bis);
    if (!(lbis > 0) || !(r > 0)) {
      out.push([p[0], p[1], p[2]]);
      continue;
    }
    const centre = add(p, mul(bis, r / Math.sin(interior / 2) / lbis));
    const e1 = sub(t1, centre);
    const e2 = sub(t2, centre);
    const steps = Math.max(2, Math.ceil(turn / ((12 * Math.PI) / 180)));
    for (let s = 0; s <= steps; s++) {
      // Slerp from e1 to e2 about the centre.
      const f = s / steps;
      const w1 = Math.sin((1 - f) * turn) / Math.sin(turn);
      const w2 = Math.sin(f * turn) / Math.sin(turn);
      out.push(add(centre, add(mul(e1, w1), mul(e2, w2))));
    }
  }
  const last = points[points.length - 1];
  out.push([last[0], last[1], last[2]]);
  return out;
}

/** Split any stretch longer than `stepMM` so a spline cannot wander off it. */
export function densify(points: ReadonlyArray<P3>, stepMM: number): P3[] {
  if (points.length === 0) return [];
  const out: P3[] = [[points[0][0], points[0][1], points[0][2]]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const n = Math.max(1, Math.ceil(dist(a, b) / stepMM));
    for (let s = 1; s <= n; s++) out.push(add(a, mul(sub(b, a), s / n)));
  }
  return out;
}

/** Drop consecutive points closer than `tolMM`; splines need distinct knots. */
export function dedupe(points: ReadonlyArray<P3>, tolMM = 1e-4): P3[] {
  const out: P3[] = [];
  for (const p of points) {
    if (out.length === 0 || dist(out[out.length - 1], p) > tolMM) out.push([p[0], p[1], p[2]]);
  }
  return out;
}

/** The whole treatment, in the order it has to happen. */
export function shapeGlassPath(
  points: ReadonlyArray<P3>,
  doublebackIndices: ReadonlyArray<number>,
  tubeDiameterMM: number,
): P3[] {
  const folded = foldDoublebacks(points, doublebackIndices, tubeDiameterMM);
  const rounded = roundCorners(dedupe(folded), tubeDiameterMM);
  return dedupe(densify(rounded, 4));
}

export function pathLength(points: ReadonlyArray<P3>): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += dist(points[i - 1], points[i]);
  return total;
}
