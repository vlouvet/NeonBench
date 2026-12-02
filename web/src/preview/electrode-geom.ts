// Electrode geometry for the 3D preview — pure functions, no three.js, so
// the layout is testable in plain node (see electrode-geom.test.ts).
//
// WHAT AN ELECTRODE IS, PHYSICALLY. Not a cap on the tube. It is a glass
// jacket about as wide as the tube and 50–70 mm long, with a metal shell
// inside it and two lead wires leaving through a pinch seal at the far end.
// The previous render drew a 6 mm nickel stub — a tenth of the real length —
// which is why two electrodes facing each other across a letter's opening
// read as a grey blob closing the loop.
//
// DIMENSIONS are EGL's published table for the Advantage line
// (https://www.egl-lighting.com/electrodes/, read 2026-12-02), converted to
// millimetres. Lead-wire length and the shape of the pinch are NOT published
// there; those two are generic and marked as such below.
//
// WHERE IT GOES. An electrode on a plain tube end continues straight out
// along the tube. On an end marked double-back it does what the pattern
// books draw (Blazek Book 1, 'O', single tube, bends 2 and 3; Miller p. 120):
// the tube folds back on itself with the return leg directly BEHIND the
// front leg; the glass then turns away from the face and the electrode points
// straight back toward the wall, hidden from the front. The fold is placed so its outermost glass lands on the drawn tube
// end — the pattern's end gap stays the gap between the two folds.

import type { DesignRun } from '../api';
import { runArcs } from '../lib/runArcs';

export type ElectrodeSpec = {
  /** EGL model the dimensions come from. */
  model: string;
  /** Largest tube diameter this row is used for, mm. */
  maxTubeMM: number;
  shellDiameterMM: number;
  shellLengthMM: number;
  glassDiameterMM: number;
  glassLengthMM: number;
};

const IN = 25.4;

// One row per glass size. Where EGL lists a short (CM) and a long (CL) shell
// for the same glass, the long one is used: it is the general-purpose part,
// the short one is for housings and tight returns.
export const ELECTRODE_SPECS: ReadonlyArray<ElectrodeSpec> = [
  { model: '10C', maxTubeMM: 10.5, shellDiameterMM: IN / 4, shellLengthMM: 0.75 * IN, glassDiameterMM: 10, glassLengthMM: 2 * IN },
  { model: '12CL', maxTubeMM: 13.5, shellDiameterMM: (5 / 16) * IN, shellLengthMM: (17 / 16) * IN, glassDiameterMM: 12, glassLengthMM: 2.375 * IN },
  { model: '15CL', maxTubeMM: Infinity, shellDiameterMM: (3 / 8) * IN, shellLengthMM: 1.25 * IN, glassDiameterMM: 15, glassLengthMM: 2.625 * IN },
];

/** Generic — not from the EGL table. */
export const LEAD_WIRE_LENGTH_MM = 20;
export const LEAD_WIRE_RADIUS_MM = 0.4;

export function electrodeSpecForTube(tubeDiameterMM: number): ElectrodeSpec {
  return ELECTRODE_SPECS.find((s) => tubeDiameterMM <= s.maxTubeMM) ?? ELECTRODE_SPECS[ELECTRODE_SPECS.length - 1];
}

// Fold geometry, in tube diameters. The return leg's centreline sits
// 2 × FOLD_RADIUS_MULT diameters behind the front leg's: at 0.75 that leaves
// half a diameter of air between the two legs — tight, as the trade bends it,
// without the two glass surfaces interpenetrating in the render.
export const FOLD_RADIUS_MULT = 0.75;
/** Straight glass between the end of the fold and the electrode, diameters. */
export const FOLD_LEG_MULT = 0.5;
const FOLD_SAMPLES = 12;

type P2 = readonly [number, number];
/** Scene coordinates: x right, y UP (doc y is down), z toward the viewer. */
export type P3 = [number, number, number];

export type ElectrodeLayout = {
  /** 'straight' — out along the tube. 'fold' — doubled back behind the
   *  tube end. 'behind' — marked double-back somewhere a fold cannot be
   *  drawn (mid-run, closed loop): the electrode points straight back. */
  kind: 'straight' | 'fold' | 'turn' | 'behind';
  /** Centreline of the folded glass (fold + return leg), scene coords.
   *  Empty unless kind === 'fold'. */
  foldPath: P3[];
  /** How much of the drawn tube end the fold replaces, mm along the glass.
   *  The tube renderer trims this off so fold and tube do not overlap. */
  trimMM: number;
  /** Where the electrode's glass jacket starts, and the unit direction it
   *  runs in, scene coords. */
  origin: P3;
  axis: P3;
};

const dist = (a: P2, b: P2) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/**
 * Outward unit tangent at the `end` of a polyline, in DOC coordinates.
 *
 * Measured against a point at least `spanMM` back along the path, not the
 * neighbouring vertex: an end produced by a trim can sit a fraction of a
 * millimetre from the next vertex, and a tangent taken across that is noise.
 */
export function endTangent(points: ReadonlyArray<P2>, end: 'head' | 'tail', spanMM: number): [number, number] {
  const n = points.length;
  if (n < 2) return [0, -1];
  const at = end === 'head' ? 0 : n - 1;
  const step = end === 'head' ? 1 : -1;
  let i = at + step;
  let walked = dist(points[at], points[i]);
  while (walked < spanMM && i + step >= 0 && i + step < n) {
    walked += dist(points[i], points[i + step]);
    i += step;
  }
  const dx = points[at][0] - points[i][0];
  const dy = points[at][1] - points[i][1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return [0, -1];
  return [dx / len, dy / len];
}

/**
 * True when a double-back mark sits on (or within a diameter and a half of)
 * this electrode. The slack is deliberate: the operator marks "the end", and
 * the vertex the click snapped to may be the one next to it.
 */
export function isDoubledBack(run: DesignRun, electrodeIndex: number, tubeDiameterMM: number): boolean {
  return endMark(run, electrodeIndex, tubeDiameterMM) === 'doubleback';
}

/** The end treatment marked on (or right beside) this electrode. A rise turn
 *  on the electrode's own vertex wins over a double-back nearby. */
export function endMark(run: DesignRun, electrodeIndex: number, tubeDiameterMM: number): 'doubleback' | 'rise_turn' | null {
  const electrode = run.electrodes?.[electrodeIndex];
  const pts = run.polyline.points;
  if (!electrode || !run.annotations?.length) return null;
  const here = pts[electrode.point_index];
  if (!here) return null;
  const live = runArcs(run).live;
  const near = (kind: string, reachMM: number) =>
    run.annotations!.some((a) => {
      if (a.kind !== kind) return false;
      const p = pts[live[a.live_index]];
      return p !== undefined && dist(p, here) <= reachMM;
    });
  if (near('rise_turn', 0.01)) return 'rise_turn';
  if (near('doubleback', 1.5 * tubeDiameterMM)) return 'doubleback';
  return null;
}

/** Which end of an OPEN run this electrode terminates, if either. */
export function electrodeEnd(run: DesignRun, electrodeIndex: number): 'head' | 'tail' | null {
  const electrode = run.electrodes?.[electrodeIndex];
  if (!electrode || run.polyline.closed) return null;
  if (electrode.point_index === 0) return 'head';
  if (electrode.point_index === run.polyline.points.length - 1) return 'tail';
  return null;
}

/**
 * Lay out one electrode.
 *
 * `path` is the glass as RENDERED at that end — the first or last tube
 * segment's points, which differ from `run.polyline.points` on a run with
 * arc segments — or the whole polyline when the electrode is not on an end.
 */
export function electrodeLayout(
  path: ReadonlyArray<P2>,
  end: 'head' | 'tail' | null,
  anchor: P2,
  doubledBack: boolean,
  tubeDiameterMM: number,
  riseTurn = false,
): ElectrodeLayout {
  const here: P3 = [anchor[0], -anchor[1], 0];
  if (end === null) {
    // Mid-run / closed loop. No end to fold, so the only honest directions
    // are "along the glass" (handled by the caller's tangent) or "back".
    return { kind: doubledBack ? 'behind' : 'straight', foldPath: [], trimMM: 0, origin: here, axis: [0, 0, -1] };
  }
  const [tx, ty] = endTangent(path, end, tubeDiameterMM);
  const t: P3 = [tx, -ty, 0]; // doc → scene: flip y
  const R = tubeDiameterMM / 2;
  const rb = FOLD_RADIUS_MULT * tubeDiameterMM;
  if (riseTurn) {
    // One quarter turn away from the face; the outermost glass lands on the
    // drawn end, as with the fold.
    const trim = rb + R;
    const start: P3 = [here[0] - t[0] * trim, here[1] - t[1] * trim, 0];
    const foldPath: P3[] = [];
    for (let k = 0; k <= FOLD_SAMPLES / 2; k++) {
      const th = (Math.PI / 2) * (k / (FOLD_SAMPLES / 2));
      foldPath.push([start[0] + t[0] * rb * Math.sin(th), start[1] + t[1] * rb * Math.sin(th), -rb * (1 - Math.cos(th))]);
    }
    return { kind: 'turn', foldPath, trimMM: trim, origin: foldPath[foldPath.length - 1], axis: [0, 0, -1] };
  }
  if (!doubledBack) {
    return { kind: 'straight', foldPath: [], trimMM: 0, origin: here, axis: t };
  }

  // The fold's outermost glass (centreline apex + tube radius) lands on the
  // drawn end, so the fold starts rb + R back along the tube.
  const trim = rb + R;
  const start: P3 = [here[0] - t[0] * trim, here[1] - t[1] * trim, 0];
  const foldPath: P3[] = [];
  for (let k = 0; k <= FOLD_SAMPLES; k++) {
    const th = (Math.PI * k) / FOLD_SAMPLES;
    const along = rb * Math.sin(th);
    const back = rb * (1 - Math.cos(th));
    foldPath.push([start[0] + t[0] * along, start[1] + t[1] * along, -back]);
  }
  // Return leg: runs back the way the tube came, directly behind it.
  const leg = FOLD_LEG_MULT * tubeDiameterMM;
  const foldEnd = foldPath[foldPath.length - 1];
  const legEnd: P3 = [foldEnd[0] - t[0] * leg, foldEnd[1] - t[1] * leg, foldEnd[2]];
  // Then a quarter turn away from the face, so the electrode points straight
  // back toward the wall. Laid along the return leg instead, a 60 mm
  // electrode ran out past the end of any bar shorter than itself and the
  // two electrodes of a short stroke ('I') met behind it.
  for (let k = 0; k <= FOLD_SAMPLES / 2; k++) {
    const th = (Math.PI / 2) * (k / (FOLD_SAMPLES / 2));
    const along = rb * Math.sin(th);
    const back = rb * (1 - Math.cos(th));
    foldPath.push([legEnd[0] - t[0] * along, legEnd[1] - t[1] * along, legEnd[2] - back]);
  }
  const origin = foldPath[foldPath.length - 1];
  return { kind: 'fold', foldPath, trimMM: trim, origin, axis: [0, 0, -1] };
}

/**
 * Shorten a polyline by `trimMM` at one end, returning the new points and
 * how many leading vertices were removed (so segment-local indices — jumps,
 * drop bends — can be shifted to match). Never trims a path down to nothing:
 * a path shorter than the trim is returned unchanged.
 */
export function trimPathEnd(
  points: ReadonlyArray<P2>,
  end: 'head' | 'tail',
  trimMM: number,
): { points: [number, number][]; removedFromHead: number } {
  const same = { points: points.map((p) => [p[0], p[1]] as [number, number]), removedFromHead: 0 };
  if (!(trimMM > 0) || points.length < 2) return same;
  const ordered = end === 'head' ? same.points : same.points.slice().reverse();
  let total = 0;
  for (let i = 1; i < ordered.length; i++) total += dist(ordered[i - 1], ordered[i]);
  if (total <= trimMM * 1.5) return same;
  let walked = 0;
  let i = 0;
  while (walked + dist(ordered[i], ordered[i + 1]) < trimMM) {
    walked += dist(ordered[i], ordered[i + 1]);
    i++;
  }
  const segLen = dist(ordered[i], ordered[i + 1]);
  const f = (trimMM - walked) / segLen;
  const cut: [number, number] = [
    ordered[i][0] + f * (ordered[i + 1][0] - ordered[i][0]),
    ordered[i][1] + f * (ordered[i + 1][1] - ordered[i][1]),
  ];
  // `i` whole vertices went, and vertex i is replaced by the cut point.
  const kept = [cut, ...ordered.slice(i + 1)];
  return end === 'head'
    ? { points: kept, removedFromHead: i }
    : { points: kept.reverse(), removedFromHead: 0 };
}
