// How one run's drawn polyline becomes the glass the 3D preview shows — the
// pure half of Tube.tsx, split out so the glass-contact check
// (glass-check.ts) measures exactly the geometry that is rendered.

import type { DesignRun } from '../api';
import {
  electrodeEnd,
  electrodeLayout,
  endTangent,
  endMark,
  isDoubledBack,
  trimPathEnd,
  type ElectrodeLayout,
} from './electrode-geom';
import { shapeGlassPath } from './glass-path';
import { splitRunBySegments, type RunSegment } from './segment-split';
import {
  AUTO_CROSSING_LIFT_SPAN_MULT,
  crossingArcPositions,
  densifyAroundArcs,
  liftPointsAtJumps,
} from './tube-geom';

export type LaidElectrode = { electrode: NonNullable<DesignRun['electrodes']>[number]; layout: ElectrodeLayout } | null;

/** Split the run into tube segments and lay out its electrodes, trimming the
 *  tube by whatever each double-back fold replaces. */
export function layoutRunGlass(
  run: DesignRun,
  diameterMM: number,
  isJumper: boolean,
): { segments: RunSegment[]; electrodes: LaidElectrode[] } {
    const split = splitRunBySegments(run);
    const out = split.slice();
    const laid = (run.electrodes ?? []).map((electrode, i) => {
      const anchor = run.polyline.points[electrode.point_index];
      if (!anchor || out.length === 0) return null;
      const end = electrodeEnd(run, i);
      const doubled = !isJumper && isDoubledBack(run, i, diameterMM);
      if (end === null) {
        // Mid-run or closed loop: point along the glass as it arrives here,
        // or straight back when marked double-back.
        const upTo = run.polyline.points.slice(0, electrode.point_index + 1);
        const layout = electrodeLayout(run.polyline.points, null, anchor, doubled, diameterMM);
        if (!doubled) {
          const [tx, ty] =
            upTo.length >= 2
              ? endTangent(upTo, 'tail', diameterMM)
              : endTangent(run.polyline.points, 'head', diameterMM);
          layout.axis = [tx, -ty, 0];
        }
        return { electrode, layout };
      }
      const segIdx = end === 'head' ? 0 : out.length - 1;
      const seg = out[segIdx];
      const mark = isJumper ? null : endMark(run, i, diameterMM);
      const layout = electrodeLayout(seg.points, end, anchor, mark === 'doubleback', diameterMM, mark === 'rise_turn');
      if (layout.trimMM > 0) {
        const trimmed = trimPathEnd(seg.points, end, layout.trimMM);
        const shift = (idx: number) => idx - trimmed.removedFromHead;
        const inRange = (idx: number) => idx >= 0 && idx < trimmed.points.length;
        out[segIdx] = {
          ...seg,
          points: trimmed.points,
          jumpPolylineIndices: seg.jumpPolylineIndices.map(shift).filter(inRange),
          dropBendPolylineIndices: seg.dropBendPolylineIndices.map(shift).filter(inRange),
          doublebackPolylineIndices: seg.doublebackPolylineIndices.map(shift).filter(inRange),
        };
      }
      return { electrode, layout };
    });
    return { segments: out, electrodes: laid };
}

/** The centreline of one tube segment as rendered: doc x/y (y down), z toward
 *  the viewer. Lifted at jumps and crossings, folded at mid-run double-backs,
 *  corners rounded. */
export function segmentCentreline(
  segment: RunSegment,
  radius: number,
  crossingPoints?: ReadonlyArray<readonly [number, number]>,
): [number, number, number][] {
    // Tier 3 #68 — lift the polyline at jump points before feeding to
    // the curve so the tube physically arcs out of plane there.
    // Tier 3 #77 — drop-bend indices apply a separate, shallower
    // lift kernel (0.5× diameter vs 2.5× for jumps). Composed via
    // max() per-point so a jump-adjacent-to-drop reads as the
    // taller jump silhouette plus a separate subtle dip.
    // Tolerance is half a radius: generous enough to match a crossing onto the
    // segment that owns it, tight enough not to claim a crossing on a
    // different tube passing close by.
    const crossingArcs = crossingPoints?.length
      ? crossingArcPositions(segment.points, crossingPoints, radius * 0.5)
      : [];
    // Z can only be expressed at vertices that exist. A crossing halfway along
    // a two-point line (Line / Rect tools) has none nearby, so without this the
    // lift silently evaluates to zero and the glass still interpenetrates.
    const halfSpan = (AUTO_CROSSING_LIFT_SPAN_MULT * radius * 2) / 2;
    const dense = crossingArcs.length
      ? densifyAroundArcs(segment.points, crossingArcs, halfSpan, halfSpan / 6)
      : null;
    const pts = dense ? dense.points : segment.points;
    const remap = (i: number) => (dense ? (dense.indexMap[i] ?? i) : i);
    const lifted = liftPointsAtJumps(
      pts,
      segment.jumpPolylineIndices.map(remap),
      radius * 2,
      segment.dropBendPolylineIndices.map(remap),
      crossingArcs,
    );
    // Fold mid-run double-backs behind, round the corners, and keep the
    // spline on the straights — see glass-path.ts. A closed loop has no ends
    // to anchor that treatment, so it keeps the plain spline.
    const shaped = segment.closed
      ? lifted
      : shapeGlassPath(lifted, segment.doublebackPolylineIndices.map(remap), radius * 2);
    return shaped;
}

/**
 * Hand each crossing point to ONE segment of the run. A run split by a
 * block-out (a hidden link) can cross itself with the two passes in different
 * segments; each segment matched the point on its own, both lifted, and the
 * glass still met in the middle. The first segment that passes through the
 * point takes it.
 */
export function crossingsBySegment(
  segments: ReadonlyArray<RunSegment>,
  crossingPoints: ReadonlyArray<readonly [number, number]> | undefined,
  radius: number,
): (readonly [number, number])[][] {
  const out: (readonly [number, number])[][] = segments.map(() => []);
  for (const c of crossingPoints ?? []) {
    for (let i = 0; i < segments.length; i++) {
      if (segments[i].points.length < 2) continue;
      if (crossingArcPositions(segments[i].points, [c], radius * 0.5).length > 0) {
        out[i].push(c);
        break;
      }
    }
  }
  return out;
}
