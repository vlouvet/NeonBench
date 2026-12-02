// Does any glass touch other glass? A numeric check on the SAME geometry the
// 3D preview draws: the shaped tube (glass-path.ts), the fold behind each
// doubled-back end and the electrode jacket on it (electrode-geom.ts).
//
// It is assembled by the renderer's own code (tube-assembly.ts), so it
// includes the automatic lift where one tube crosses another.
//
// "Touching" is centreline distance below one tube diameter between two
// stretches of glass that are not neighbours along the same tube. Neighbours
// are excluded out to NEIGHBOUR_ARC_MULT diameters of glass: inside a bend the
// two sides are always close, and that is the bend, not a collision.

import type { DesignDoc, DesignRun } from '../api';
import { findCrossings, overCrossingPointsByRun } from './crossings';
import { electrodeSpecForTube } from './electrode-geom';
import { densify, type P3 } from './glass-path';
import { crossingsBySegment, layoutRunGlass, segmentCentreline } from './tube-assembly';

export const NEIGHBOUR_ARC_MULT = 6;

/** One run's glass as a single chain — electrode, fold, tube, fold, electrode
 *  — in doc x/y (y down), z toward the viewer. Built by the renderer's own
 *  assembly (tube-assembly.ts). */
export function runGlassChain(
  run: DesignRun,
  tubeDiameterMM: number,
  crossingPoints?: ReadonlyArray<readonly [number, number]>,
): P3[] {
  const D = run.tube_diameter_mm ?? tubeDiameterMM;
  const { segments, electrodes } = layoutRunGlass(run, D, run.kind === 'jumper');
  const spec = electrodeSpecForTube(D);
  const flip = (p: P3): P3 => [p[0], -p[1], p[2]]; // layouts are y-up
  const last = run.polyline.points.length - 1;
  const ends: { head: P3[]; tail: P3[] } = { head: [], tail: [] };
  electrodes.forEach((e) => {
    if (!e || run.polyline.closed) return;
    const end = e.electrode.point_index === 0 ? 'head' : e.electrode.point_index === last ? 'tail' : null;
    if (!end) return;
    const { origin, axis, foldPath } = e.layout;
    const tip: P3 = [
      origin[0] + axis[0] * spec.glassLengthMM,
      origin[1] + axis[1] * spec.glassLengthMM,
      origin[2] + axis[2] * spec.glassLengthMM,
    ];
    ends[end] = [...foldPath, origin, tip].map(flip);
  });
  const tube: P3[] = [];
  const perSegment = crossingsBySegment(segments, crossingPoints, D / 2);
  segments.forEach((seg, i) => tube.push(...segmentCentreline(seg, D / 2, perSegment[i])));
  return [...ends.head.slice().reverse(), ...tube, ...ends.tail];
}

export type GlassContact = { runA: string; runB: string; distanceMM: number; at: P3 };

/** The closest approach of non-neighbouring glass in the doc. */
export function closestGlass(doc: DesignDoc, tubeDiameterMM: number, runIds?: readonly string[]): GlassContact | null {
  const D = tubeDiameterMM;
  const runs = doc.runs.filter((r) => !runIds || runIds.includes(r.id));
  const samples: { run: string; arc: number; p: P3 }[] = [];
  const over = overCrossingPointsByRun(findCrossings(runs));
  runs.forEach((run, runIndex) => {
    const chain = densify(runGlassChain(run, D, over.get(runIndex)), 2);
    let arc = 0;
    chain.forEach((p, i) => {
      if (i > 0) arc += Math.hypot(p[0] - chain[i - 1][0], p[1] - chain[i - 1][1], p[2] - chain[i - 1][2]);
      samples.push({ run: run.id, arc, p });
    });
  });
  let best: GlassContact | null = null;
  for (let i = 0; i < samples.length; i++) {
    const a = samples[i];
    for (let j = i + 1; j < samples.length; j++) {
      const b = samples[j];
      if (a.run === b.run && Math.abs(a.arc - b.arc) < NEIGHBOUR_ARC_MULT * D) continue;
      const d = Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1], a.p[2] - b.p[2]);
      if (!best || d < best.distanceMM) best = { runA: a.run, runB: b.run, distanceMM: d, at: a.p };
    }
  }
  return best;
}
