// Pure functions that drive the editor's doc mutations. Extracting them
// here from EditorPage lets unit tests exercise each transformation
// without spinning up React or the canvas, and lets EditorPage stay
// focused on UI plumbing.
//
// Every op takes a DesignDoc and returns a NEW DesignDoc — the existing
// editDoc() wrapper in EditorPage handles undo-stack push and dirty flag.

import type {
  Annotation,
  Bend,
  Blockout,
  Circuit,
  Guideline,
  DesignDoc,
  DesignRun,
  Dimension,
  Group,
  Label,
  Raceway,
  SegmentKind,
  ProcessStep,
} from '../api';
import {
  RACEWAY_DEFAULT_DEPTH_MM,
  RACEWAY_DEFAULT_HEIGHT_MM,
  RACEWAY_END_MARGIN_MM,
  RACEWAY_SPLICE_MM,
} from '../api';
import { selectionBBoxMM, type BBoxMM } from './arrange';
import { computeBends, type BendPoint } from './bends';
import {
  HOUSING_LIBRARY,
  type ElectrodeWithHousing,
  type HousingType,
} from './housingLibrary';
import { groupByBaseline, type GroupOptions } from './raceway';
import { blockoutMaskPositions, blockoutSegments, defaultDirection, runArcs } from './runArcs';
import {
  arcFor,
  arcKindFlipped,
  flatRunPoints,
  flattenSegment,
  flipArcKind,
  isArcKind,
  pointOnSegment,
  runHasArcs,
  segmentCount,
  segmentIndexBetween,
  segmentLengthMM,
  segmentTypeAt,
} from './arcGeom';
import {
  HOP_CORRIDOR_DIAMETERS,
  HOP_CORRIDOR_MAX_DIAMETERS,
  HOP_SAMPLE_DIAMETERS,
  artworkFromRuns,
  effectiveTubeDiameterMM as hopTubeDiameterMM,
  hopStaysOnArtwork,
} from './onArtwork';
import {
  offsetOpenPolyline,
  offsetPolygon,
  type CornerStyle,
} from './shapes/offset';

type Electrode = { point_index: number };

// OperationError signals an invalid op input that the caller should
// surface to the user (e.g. "custom housing requires a positive bore").
// Throw rather than silently no-op so the editor can show a toast and
// the test suite can assert on the message.
export class OperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperationError';
  }
}

// HousingInput is the shape the housing-picker modal builds when the
// user clicks Save. setElectrodeHousing normalizes it before writing
// onto the doc: stock shells have their bore stripped (the library is
// authoritative), custom housings require a positive bore.
export type HousingInput = {
  housing_type: HousingType;
  bore_diameter_mm?: number;
  elevation_mm?: number;
};

const VALID_HOUSING_TYPES: ReadonlySet<string> = new Set([
  '',
  'shell-15',
  'shell-19',
  'custom',
]);

function mapRun(doc: DesignDoc, runId: string, fn: (run: DesignRun) => DesignRun): DesignDoc {
  return { ...doc, runs: doc.runs.map((r) => (r.id === runId ? fn(r) : r)) };
}

// segmentTypesWellFormed is the TypeScript twin of the check
// `(*Polyline).UnmarshalJSON` runs in internal/designdoc/types.go: an array
// that is present must hold exactly one entry per segment, and only known
// values.
//
// It exists because that decoder was, until Bug #17, the ONLY thing in the
// system that checked it — and it checks at save time, which is the worst
// possible moment to find out. An op that leaves the array the wrong length
// hands the operator an editor that looks like it is working and 400s on
// every subsequent save (`insertVertex` did exactly this), and an op that
// leaves it the right length but misaligned moves each arc onto glass it does
// not describe with no error at all. Either way the fault is in the op, and
// this is what lets a test say so at the op rather than at the server.
//
// Mirrors the Go reading of absent-or-empty: no array means every segment is a
// straight line, which is what keeps the field omittable and every pre-#78
// document byte-identical.
export function segmentTypesWellFormed(run: DesignRun): boolean {
  const st = run.polyline.segment_types;
  if (!st || st.length === 0) return true;
  if (st.length !== segmentCount(run)) return false;
  return st.every((t) => t === 'line' || isArcKind(t));
}

export function placeElectrode(doc: DesignDoc, runId: string, pointIndex: number): DesignDoc {
  return mapRun(doc, runId, (run) => {
    const existing = run.electrodes ?? [];
    let next: Electrode[];
    if (existing.length >= 2) {
      const dist = (idx: number) => Math.abs(idx - pointIndex);
      const replaceIdx = dist(existing[0].point_index) < dist(existing[1].point_index) ? 0 : 1;
      next = existing.slice();
      next[replaceIdx] = { point_index: pointIndex };
    } else {
      next = [...existing, { point_index: pointIndex }];
    }
    const updated: DesignRun = { ...run, electrodes: next };
    if (run.polyline.closed && next.length === 2 && !run.direction) {
      updated.direction = defaultDirection(updated);
    }
    return updated;
  });
}

export function deleteElectrode(doc: DesignDoc, runId: string, electrodeIndex: number): DesignDoc {
  return mapRun(doc, runId, (run) => ({
    ...run,
    electrodes: (run.electrodes ?? []).filter((_, i) => i !== electrodeIndex),
  }));
}

// setElectrodeHousing writes housing metadata onto one electrode in a run
// (Tier 3 #62 — Common + Custom electrode housings). The op is purely
// additive at the schema level: the three optional fields on Electrode
// (`housing_type`, `bore_diameter_mm`, `elevation_mm`) deserialize as
// zero values for old design-doc blobs, so no migration is needed.
//
// Behavior:
//   - housing_type === ''       → clears all three housing fields
//                                 (the doc reverts to "no housing").
//   - housing_type === stock    → sets type + elevation; bore is
//                                 dropped from the doc because the
//                                 frontend's HOUSING_LIBRARY is
//                                 authoritative (avoids the doc and
//                                 the library drifting apart on a
//                                 future stock-shell dimension change).
//   - housing_type === 'custom' → requires a positive bore_diameter_mm;
//                                 throws OperationError otherwise.
//
// `electrodeIndex` is the index INTO `run.electrodes`, not the
// electrode's polyline anchor (the doc's electrodes array is the same
// shape the picker UI iterates with `electrodes.map((e, i) => …)`).
export function setElectrodeHousing(
  doc: DesignDoc,
  runId: string,
  electrodeIndex: number,
  housing: HousingInput,
): DesignDoc {
  if (!VALID_HOUSING_TYPES.has(housing.housing_type)) {
    throw new OperationError(
      `setElectrodeHousing: invalid housing_type "${housing.housing_type}"`,
    );
  }
  if (housing.housing_type === 'custom') {
    if (
      housing.bore_diameter_mm == null ||
      !Number.isFinite(housing.bore_diameter_mm) ||
      housing.bore_diameter_mm <= 0
    ) {
      throw new OperationError(
        'setElectrodeHousing: custom housing requires bore_diameter_mm > 0',
      );
    }
  }
  return mapRun(doc, runId, (run) => {
    const electrodes = run.electrodes ?? [];
    if (electrodeIndex < 0 || electrodeIndex >= electrodes.length) {
      return run;
    }
    const next = electrodes.slice();
    const cur = next[electrodeIndex] as ElectrodeWithHousing;
    const updated: ElectrodeWithHousing = { point_index: cur.point_index };
    if (housing.housing_type === '') {
      // Clearing — strip every housing field so the JSON stays clean.
    } else if (housing.housing_type === 'shell-15' || housing.housing_type === 'shell-19') {
      updated.housing_type = housing.housing_type;
      // Bore is intentionally NOT persisted for stock shells: the
      // library is authoritative, so writing it would only invite
      // drift if the dimensions table changes later. The library
      // reference here is a sanity guard — if the key isn't in the
      // library the type system would have caught it; the lookup
      // also throws if someone hand-edits a doc with a bogus key.
      if (!HOUSING_LIBRARY[housing.housing_type]) {
        throw new OperationError(
          `setElectrodeHousing: stock housing "${housing.housing_type}" missing from library`,
        );
      }
      if (housing.elevation_mm != null && housing.elevation_mm > 0) {
        updated.elevation_mm = housing.elevation_mm;
      }
    } else {
      // 'custom' — already validated above.
      updated.housing_type = 'custom';
      updated.bore_diameter_mm = housing.bore_diameter_mm;
      if (housing.elevation_mm != null && housing.elevation_mm > 0) {
        updated.elevation_mm = housing.elevation_mm;
      }
    }
    next[electrodeIndex] = updated as unknown as Electrode;
    return { ...run, electrodes: next };
  });
}

export function clearElectrodes(doc: DesignDoc, runId: string): DesignDoc {
  return mapRun(doc, runId, (run) => ({ ...run, electrodes: [] }));
}

export function flipDirection(doc: DesignDoc, runId: string): DesignDoc {
  return mapRun(doc, runId, (run) => {
    const cur = run.direction ?? defaultDirection(run);
    const next: 'forward' | 'backward' = cur === 'forward' ? 'backward' : 'forward';
    return { ...run, direction: next };
  });
}

export function placeBlockout(
  doc: DesignDoc,
  runId: string,
  startLiveIndex: number,
  endLiveIndex: number,
): DesignDoc {
  return mapRun(doc, runId, (run) => {
    const s = Math.min(startLiveIndex, endLiveIndex);
    const e = Math.max(startLiveIndex, endLiveIndex);
    const blockouts: Blockout[] = [...(run.blockouts ?? []), { start_live_index: s, end_live_index: e }];
    return { ...run, blockouts };
  });
}

export function deleteBlockout(doc: DesignDoc, runId: string, blockoutIndex: number): DesignDoc {
  return mapRun(doc, runId, (run) => ({
    ...run,
    blockouts: (run.blockouts ?? []).filter((_, i) => i !== blockoutIndex),
  }));
}

// ---------------------------------------------------------------------------
// Tier 2 #135 — turn the validator's crossing findings into block-out paint.
//
// The validator already finds every shallow crossing: `checkSpacing`
// (internal/validate/rules.go) demotes a close pair whose local tangents are
// more than 60 degrees apart to the `crossing_needs_blockout` rule and hands
// back the millimetre midpoint between the two tubes. Painting those out was
// a by-hand job, one crossing at a time, on scripts that have dozens.
//
// TWO TUNING FACTS, both learned by rendering the wrong version first. Both
// are natural-looking things a later change would undo, so they are written
// down here AND pinned in docOps.test.ts:
//
// (a) FILTER ON THE RULE ID, NEVER ON SEVERITY. `crossing_needs_blockout` is
//     a warning and `min_spacing` is an error raised by the same geometric
//     check, so "while we're here, also do the errors" is the obvious next
//     step. It is wrong. `min_spacing` fires wherever two tubes run NEAR-
//     PARALLEL, which on a script is most of the piece, and painting those
//     out swallowed whole strokes — the word stopped reading. Crossings only.
//
// (b) ~2 TUBE DIAMETERS OF PAINT PER CROSSING. Measured on a real script:
//     90 mm severed the letterforms, ~30 mm killed the bright X while the
//     letter still read through it. The number is DERIVED from the tube
//     diameter (per-run override -> project spec -> 10 mm, the same
//     precedence the validator uses), never hard-coded at 30: a shop on
//     15 mm tube then gets 30 mm and a shop on 8 mm tube gets 16 mm.
//
// WHICH of the two crossing tubes gets painted: the one whose LIVE glass
// passes closest to the finding, ties going to the earlier run in doc order.
// A 2D drawing carries no over/under information, so nothing here can know
// which tube is in front — and painting both doubles the dark glass at every
// crossing, which is the failure mode (b) exists to prevent. One painted tube
// is enough to break the bright X; the operator marks the other by hand where
// their build needs it.
//
// FLATTEN VS INDEX (CLAUDE.md): every millimetre here is measured on the
// FLATTENED curve, and every index written is a LIVE index. The two must not
// be crossed. On an open run the live walk is the whole polyline and the live
// and raw index spaces coincide, so a raw-index implementation passes every
// open-run test and paints the wrong half of a closed loop with two
// electrodes — there is a closed-run fixture in the suite for exactly that.
// ---------------------------------------------------------------------------

// The one rule this op consumes. See tuning fact (a): the filter is the RULE
// ID and must never become a severity test.
export const CROSSING_BLOCKOUT_RULE = 'crossing_needs_blockout';

// Painted span per crossing, in tube diameters — tuning fact (b).
export const BLOCKOUT_SPAN_DIAMETERS = 2;

// Last-resort diameter when neither the run nor the project spec has one.
// Same value the rest of the editor falls back to (EditorPage's projDiam).
const BLOCKOUT_FALLBACK_DIAMETER_MM = 10;

// How far the finding may sit from a run's glass before we refuse to paint
// that run. The finding is the MIDPOINT between the two crossing tubes, so it
// lies roughly half the spacing limit off each centreline; three diameters
// covers that plus any disagreement between the Go flattener and this one,
// while still refusing to paint a run that merely happens to be the nearest
// thing on an otherwise empty sheet.
const BLOCKOUT_SNAP_DIAMETERS = 3;
const BLOCKOUT_SNAP_MIN_MM = 20;

// Ties go to the earlier run in doc order rather than to whichever side of
// the midpoint floating point rounded toward, so re-running the op picks the
// same run and idempotence holds.
const BLOCKOUT_TIE_EPS_MM = 0.05;

// CrossingFinding is the structural subset of `ValidationIssue` this op
// reads, so a caller can pass `report.issues` straight in and a test can
// build a two-field literal.
export type CrossingFinding = {
  rule: string;
  x_mm?: number;
  y_mm?: number;
};

export type BlockoutsFromCrossingsOptions = {
  // The project tube spec's diameter, used when a run carries no override.
  projectDiameterMM?: number;
  // Operator override for the painted span, in mm. Unset (or <= 0) derives it
  // from the tube diameter — see tuning fact (b).
  spanMM?: number;
};

export type BlockoutsFromCrossingsResult = {
  doc: DesignDoc;
  // Findings carrying the crossing rule. Everything else in the report is
  // ignored, `min_spacing` emphatically included.
  crossings: number;
  // Crossings painted. Spans that merged into one blockout still count once
  // each, so `placed` is crossings acted on, not blockout objects added.
  placed: number;
  // Crossings already covered by a block-out (a previous run of this op, or
  // one the operator painted by hand).
  skipped: number;
  // Crossings with no usable coordinates, or none within snapping distance of
  // any run's live glass.
  unresolved: number;
};

// crossingBlockoutSpanMM is the default painted span for one crossing on this
// run: BLOCKOUT_SPAN_DIAMETERS x the diameter the validator would use for it.
export function crossingBlockoutSpanMM(run: DesignRun, projectDiameterMM?: number): number {
  return BLOCKOUT_SPAN_DIAMETERS * effectiveTubeDiameterMM(run, projectDiameterMM);
}

function effectiveTubeDiameterMM(run: DesignRun, projectDiameterMM?: number): number {
  const runD = run.tube_diameter_mm;
  if (typeof runD === 'number' && runD > 0) return runD;
  if (typeof projectDiameterMM === 'number' && projectDiameterMM > 0) return projectDiameterMM;
  return BLOCKOUT_FALLBACK_DIAMETER_MM;
}

type BlockoutSpan = { start: number; end: number };

// LiveWalkMM is a run's live arc with a millimetre odometer against it:
// `cumMM[k]` is the glass length from the first live vertex to `live[k]`,
// measured on the FLATTENED curve so an arc contributes its bow and not its
// chord. It is an internal odometer: the projection below walks the same
// flattened points, so the two must agree with each other, and no millimetre
// it produces leaves this file. It is ~0.03% short of runLengthMM's r*theta on
// an arc (Tier 3 #178), which only matters to code comparing the two.
type LiveWalkMM = {
  live: number[];
  cumMM: number[];
  totalMM: number;
};

// walkStepPoints returns the flattened points from polyline vertex `a` to
// vertex `b`, INCLUDING both ends, for one step of a walk. An arc crossed
// backwards is the same arc walked the other way, so the canonical flatten is
// reversed rather than re-derived (arcFor's bow side is defined on the stored
// segment direction, not on the walk's).
function walkStepPoints(run: DesignRun, a: number, b: number): [number, number][] {
  const pts = run.polyline.points;
  const n = pts.length;
  const hit = segmentIndexBetween(a, b, n, !!run.polyline.closed);
  if (!hit) return [pts[a], pts[b]];
  const p0 = pts[hit.seg];
  const p1 = pts[(hit.seg + 1) % n];
  const flat: [number, number][] = [p0, ...flattenSegment(p0, p1, segmentTypeAt(run, hit.seg))];
  return hit.reversed ? flat.reverse() : flat;
}

function liveWalkMM(run: DesignRun): LiveWalkMM {
  const { live } = runArcs(run);
  const cumMM = new Array<number>(live.length).fill(0);
  let total = 0;
  for (let k = 0; k + 1 < live.length; k++) {
    total += chordLengthMM(walkStepPoints(run, live[k], live[k + 1]));
    cumMM[k + 1] = total;
  }
  return { live, cumMM, totalMM: total };
}

// projectOnSegment clamps to the CLOSED segment, so a finding past either end
// measures to the nearer endpoint. `alongMM` is the distance from `a` to the
// projection, which is what turns a hit into an odometer reading.
function projectOnSegment(
  p: [number, number],
  a: [number, number],
  b: [number, number],
): { distMM: number; alongMM: number; lenMM: number } {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const len2 = abx * abx + aby * aby;
  if (!(len2 > 0)) return { distMM: segLenMM(p, a), alongMM: 0, lenMM: 0 };
  const lenMM = Math.sqrt(len2);
  let t = ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / len2;
  t = Math.max(0, Math.min(1, t));
  const proj: [number, number] = [a[0] + t * abx, a[1] + t * aby];
  return { distMM: segLenMM(p, proj), alongMM: t * lenMM, lenMM };
}

// nearestLivePositionMM answers "where along this run's live glass is the
// point, and how far off is it" — both in millimetres, on the flattened
// curve. Returns null for a run with no live glass.
function nearestLivePositionMM(
  run: DesignRun,
  walk: LiveWalkMM,
  target: [number, number],
): { sMM: number; distMM: number } | null {
  if (walk.live.length < 2) return null;
  let bestD = Infinity;
  let bestS = 0;
  for (let k = 0; k + 1 < walk.live.length; k++) {
    const step = walkStepPoints(run, walk.live[k], walk.live[k + 1]);
    let acc = 0;
    for (let i = 0; i + 1 < step.length; i++) {
      const hit = projectOnSegment(target, step[i], step[i + 1]);
      if (hit.distMM < bestD) {
        bestD = hit.distMM;
        bestS = walk.cumMM[k] + acc + hit.alongMM;
      }
      acc += hit.lenMM;
    }
  }
  if (!Number.isFinite(bestD)) return null;
  return { sMM: bestS, distMM: bestD };
}

// spanToLiveIndices converts a millimetre interval centred on `sMM` into the
// live-index span that COVERS it: the last live vertex at or before the start
// and the first at or after the end. Rounding outward rather than to nearest
// is what makes "the paint covers the crossing" true rather than usually
// true. Clamped to the ends of the live walk, so a crossing near a
// termination paints a span inside the run instead of running off it — and
// deliberately never wraps the seam of a closed live arc, because
// `placeBlockout` normalizes start/end and a wrapped span read as min/max is
// its own complement.
function spanToLiveIndices(walk: LiveWalkMM, sMM: number, spanMM: number): BlockoutSpan {
  const m = walk.live.length;
  const half = Math.max(0, spanMM) / 2;
  const startMM = Math.max(0, sMM - half);
  const endMM = Math.min(walk.totalMM, sMM + half);
  const EPS = 1e-9;
  let start = 0;
  for (let k = 0; k < m; k++) {
    if (walk.cumMM[k] > startMM + EPS) break;
    start = k;
  }
  let end = m - 1;
  for (let k = m - 1; k >= 0; k--) {
    if (walk.cumMM[k] < endMM - EPS) break;
    end = k;
  }
  if (end < start) end = start;
  // A one-vertex span paints a dot. Give it a segment where there is one.
  if (start === end) {
    if (end + 1 < m) end += 1;
    else if (start > 0) start -= 1;
  }
  return { start, end };
}

// spanCovers asks whether an existing blockout already paints the whole of
// [s, e]. A stored span with start > end is a wrapped one (it paints
// [start .. m-1] and [0 .. end]) — the editor cannot author one, but a
// hand-written doc can, and reading it as min/max would invert it.
function spanCovers(b: BlockoutSpan, s: number, e: number): boolean {
  if (b.start <= b.end) return b.start <= s && b.end >= e;
  return s >= b.start || e <= b.end;
}

// mergeBlockoutSpans unions overlapping (and endpoint-sharing) spans so a
// second crossing a few millimetres from the first extends the paint instead
// of stacking a duplicate on top of it. Wrapped spans pass through untouched
// — see spanCovers.
function mergeBlockoutSpans(spans: BlockoutSpan[]): BlockoutSpan[] {
  const wrapped = spans.filter((b) => b.start > b.end);
  const plain = spans
    .filter((b) => b.start <= b.end)
    .sort((x, y) => x.start - y.start || x.end - y.end);
  const out: BlockoutSpan[] = [];
  for (const b of plain) {
    const last = out[out.length - 1];
    if (last && b.start <= last.end) {
      if (b.end > last.end) last.end = b.end;
      continue;
    }
    out.push({ start: b.start, end: b.end });
  }
  return [...out, ...wrapped];
}

// existingSpans reads a run's blockouts, clamping each to the live arc it is
// indexed against — the same clamp `blockoutSegments` applies at render time,
// so what we compare against is what the operator can actually see painted.
function existingSpans(run: DesignRun, liveCount: number): BlockoutSpan[] {
  const hi = Math.max(0, liveCount - 1);
  const clamp = (i: number) => Math.max(0, Math.min(hi, Math.trunc(i)));
  return mergeBlockoutSpans(
    (run.blockouts ?? []).map((b) => {
      const s = clamp(b.start_live_index);
      const e = clamp(b.end_live_index);
      // Preserve a wrapped span's direction; normalize everything else.
      if (b.start_live_index > b.end_live_index && s !== e) return { start: s, end: e };
      return { start: Math.min(s, e), end: Math.max(s, e) };
    }),
  );
}

// placeBlockoutsFromCrossings is the op: a report's issues plus a doc in, a
// doc wearing block-out paint out, in ONE undo step. It never runs itself —
// paint is a fabrication decision, so the operator asks for it.
//
// Point counts and point order are untouched, so this is not a
// `segment_types` op. It does write live indices, which is the same family of
// care: everything below indexes `runArcs(run).live`, never raw vertices.
export function placeBlockoutsFromCrossings(
  doc: DesignDoc,
  findings: readonly CrossingFinding[] | undefined,
  opts: BlockoutsFromCrossingsOptions = {},
): BlockoutsFromCrossingsResult {
  // Tuning fact (a) lives on this line. It is a rule-id filter. Adding
  // `min_spacing` here — or switching to `severity === 'error'` — paints out
  // every near-parallel pair on the doc and the word stops reading.
  const crossings = (findings ?? []).filter((f) => f.rule === CROSSING_BLOCKOUT_RULE);
  if (crossings.length === 0) {
    return { doc, crossings: 0, placed: 0, skipped: 0, unresolved: 0 };
  }

  // One live walk per run, computed once: the doc's geometry does not move
  // while we work, only its blockouts.
  const walks = new Map<string, LiveWalkMM>();
  for (const run of doc.runs) {
    const walk = liveWalkMM(run);
    if (walk.live.length >= 2 && walk.totalMM > 0) walks.set(run.id, walk);
  }

  const spansByRun = new Map<string, BlockoutSpan[]>();
  const touched = new Set<string>();
  let placed = 0;
  let skipped = 0;
  let unresolved = 0;

  for (const finding of crossings) {
    const x = finding.x_mm;
    const y = finding.y_mm;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      // No location to paint at. `x_mm` / `y_mm` are `omitempty` on the Go
      // side, so a crossing exactly at the origin arrives indistinguishable
      // from a locationless finding; it is reported rather than guessed at.
      unresolved++;
      continue;
    }
    const target: [number, number] = [x as number, y as number];
    let bestRun: DesignRun | null = null;
    let bestPos: { sMM: number; distMM: number } | null = null;
    let bestD = Infinity;
    for (const run of doc.runs) {
      const walk = walks.get(run.id);
      if (!walk) continue;
      const pos = nearestLivePositionMM(run, walk, target);
      if (!pos) continue;
      if (pos.distMM < bestD - BLOCKOUT_TIE_EPS_MM) {
        bestD = pos.distMM;
        bestRun = run;
        bestPos = pos;
      }
    }
    if (!bestRun || !bestPos) {
      unresolved++;
      continue;
    }
    const diameterMM = effectiveTubeDiameterMM(bestRun, opts.projectDiameterMM);
    if (bestD > Math.max(BLOCKOUT_SNAP_DIAMETERS * diameterMM, BLOCKOUT_SNAP_MIN_MM)) {
      unresolved++;
      continue;
    }
    const walk = walks.get(bestRun.id)!;
    const spanMM =
      opts.spanMM !== undefined && opts.spanMM > 0
        ? opts.spanMM
        : crossingBlockoutSpanMM(bestRun, opts.projectDiameterMM);
    const span = spanToLiveIndices(walk, bestPos.sMM, spanMM);
    let spans = spansByRun.get(bestRun.id);
    if (!spans) {
      spans = existingSpans(bestRun, walk.live.length);
      spansByRun.set(bestRun.id, spans);
    }
    if (spans.some((b) => spanCovers(b, span.start, span.end))) {
      // Already painted — this is what makes a second click a no-op.
      skipped++;
      continue;
    }
    spansByRun.set(bestRun.id, mergeBlockoutSpans([...spans, span]));
    touched.add(bestRun.id);
    placed++;
  }

  if (placed === 0) {
    // Hand back the SAME doc reference so editDoc's identity guard skips the
    // undo push and the dirty flag.
    return { doc, crossings: crossings.length, placed, skipped, unresolved };
  }
  const runs = doc.runs.map((run) => {
    if (!touched.has(run.id)) return run;
    const spans = spansByRun.get(run.id) ?? [];
    const blockouts: Blockout[] = spans.map((b) => ({
      start_live_index: b.start,
      end_live_index: b.end,
    }));
    return { ...run, blockouts };
  });
  return { doc: { ...doc, runs }, crossings: crossings.length, placed, skipped, unresolved };
}

export function placeAnnotation(
  doc: DesignDoc,
  runId: string,
  kind: Annotation['kind'],
  liveIndex: number,
): DesignDoc {
  return mapRun(doc, runId, (run) => ({
    ...run,
    annotations: [...(run.annotations ?? []), { kind, live_index: liveIndex }],
  }));
}

export function deleteAnnotation(doc: DesignDoc, runId: string, annotationIndex: number): DesignDoc {
  return mapRun(doc, runId, (run) => ({
    ...run,
    annotations: (run.annotations ?? []).filter((_, i) => i !== annotationIndex),
  }));
}

export function placeBend(
  doc: DesignDoc,
  runId: string,
  liveIndex: number,
  projectDiameterMM: number,
): DesignDoc {
  return mapRun(doc, runId, (run) => {
    const seed: Bend[] = run.bends && run.bends.length > 0
      ? run.bends
      : computeBends(run, projectDiameterMM).map((b: BendPoint) => ({ live_index: b.liveIndex }));
    if (seed.some((b) => Math.abs(b.live_index - liveIndex) < 2)) {
      return { ...run, bends: seed };
    }
    const bends = [...seed, { live_index: liveIndex }].sort((a, b) => a.live_index - b.live_index);
    return { ...run, bends };
  });
}

export function deleteBend(
  doc: DesignDoc,
  runId: string,
  bendIndex: number,
  projectDiameterMM: number,
): DesignDoc {
  return mapRun(doc, runId, (run) => {
    const seed: Bend[] = run.bends && run.bends.length > 0
      ? run.bends
      : computeBends(run, projectDiameterMM).map((b: BendPoint) => ({ live_index: b.liveIndex }));
    return { ...run, bends: seed.filter((_, i) => i !== bendIndex) };
  });
}

export function resetBends(doc: DesignDoc, runId: string): DesignDoc {
  return mapRun(doc, runId, (run) => {
    const next = { ...run };
    delete next.bends;
    return next;
  });
}

export function setRunColor(doc: DesignDoc, runId: string, color: string): DesignDoc {
  return mapRun(doc, runId, (run) => {
    if (color === '') {
      const next = { ...run };
      delete next.color;
      return next;
    }
    return { ...run, color };
  });
}

export function setRunDiameter(doc: DesignDoc, runId: string, diameterMM: number | null): DesignDoc {
  return mapRun(doc, runId, (run) => {
    if (diameterMM == null || Number.isNaN(diameterMM) || diameterMM <= 0) {
      const next = { ...run };
      delete next.tube_diameter_mm;
      return next;
    }
    return { ...run, tube_diameter_mm: diameterMM };
  });
}

/**
 * Drop `tube_diameter_mm` from every run still carrying `oldDiameterMM`, so
 * those runs inherit the project's tube spec instead of pinning the old value.
 *
 * Called when the project's tube spec changes. Runs are *seeded* with the
 * project diameter at vectorize time (designdoc/convert.go), so most values
 * are inherited defaults rather than deliberate overrides — and the field is
 * not cosmetic: it feeds bend clustering (designdoc/bends.go), the takeoff's
 * glass grouping (takeoff/takeoff.go) and the ø printed on the pattern
 * (printpdf/render.go). Left stale, a 12mm→8mm switch keeps ordering 12mm
 * stock and keeps telling the bender 12mm.
 *
 * Clearing rather than rewriting means the run reads through to whatever the
 * project spec currently is, so the next spec change needs no migration at all.
 * A run deliberately overridden to exactly the old spec's diameter is cleared
 * too — indistinguishable in the data model, and harmless, since it then
 * inherits that same number until the spec changes again.
 *
 * Returns the input unchanged when nothing matches, so callers can use identity
 * to decide whether the document actually changed.
 */
export function clearRunDiametersMatching(doc: DesignDoc, oldDiameterMM: number): DesignDoc {
  if (!Number.isFinite(oldDiameterMM) || oldDiameterMM <= 0) return doc;
  let changed = false;
  const runs = doc.runs.map((run) => {
    if (run.tube_diameter_mm !== oldDiameterMM) return run;
    changed = true;
    const next = { ...run };
    delete next.tube_diameter_mm;
    return next;
  });
  return changed ? { ...doc, runs } : doc;
}

export function setRunNotes(doc: DesignDoc, runId: string, notes: string): DesignDoc {
  return mapRun(doc, runId, (run) => {
    if (notes.trim() === '') {
      const next = { ...run };
      delete next.notes;
      return next;
    }
    return { ...run, notes };
  });
}

// setRunChannelLetterFace toggles the per-run "this is a channel-letter
// face silhouette" flag (NW #106). When true, the print PDF emits an
// unfolded return-strip page for this run. When false, we strip the
// key entirely so the design-doc JSON stays clean (omitempty).
export function setRunChannelLetterFace(
  doc: DesignDoc,
  runId: string,
  isFace: boolean,
): DesignDoc {
  return mapRun(doc, runId, (run) => {
    if (!isFace) {
      // Clearing the face flag also clears the per-run depth and
      // raceway metadata that only makes sense in face context.
      // Keeps the doc JSON tidy and prevents stale overrides
      // re-appearing if the user re-enables the flag later.
      const next = { ...run };
      delete next.is_channel_letter_face;
      delete next.channel_letter_depth_mm;
      delete next.raceway_id;
      return next;
    }
    return { ...run, is_channel_letter_face: true };
  });
}

// setRunChannelLetterDepth sets a per-run depth override (mm) for the
// run's return strip (Tier 3 #26). null / NaN / non-positive values
// clear the override so the print PDF falls back to the project
// default. Only meaningful when is_channel_letter_face is true.
export function setRunChannelLetterDepth(
  doc: DesignDoc,
  runId: string,
  depthMM: number | null,
): DesignDoc {
  return mapRun(doc, runId, (run) => {
    if (depthMM == null || Number.isNaN(depthMM) || depthMM <= 0) {
      const next = { ...run };
      delete next.channel_letter_depth_mm;
      return next;
    }
    return { ...run, channel_letter_depth_mm: depthMM };
  });
}

// autoAssignRaceways runs the baseline + horizontal-proximity clustering
// in lib/raceway.ts and writes the assigned raceway IDs back onto every
// face-flagged run in the doc. Tier 3 #46.
//
// Default behaviour overwrites existing manual raceway_id values so the
// auto-pass produces a fully consistent result. Pass
// `{ preserveExisting: true }` to skip runs that already have a non-empty
// raceway_id — useful for incremental tagging when the operator has
// already labelled a few letters by hand.
//
// Runs without `is_channel_letter_face` are untouched. The returned doc
// is structurally new (same identity rules as every other docOp) so the
// editor's editDoc() wrapper can push it onto the undo stack.
export function autoAssignRaceways(doc: DesignDoc, opts: GroupOptions = {}): DesignDoc {
  const assignments = groupByBaseline(doc.runs, opts);
  if (assignments.size === 0 && !opts.preserveExisting) {
    // No face-flagged runs at all — return a structurally new doc only
    // if we'd otherwise overwrite values; otherwise skip the no-op
    // allocation. We fall through to the rebuild path so the caller
    // always gets a fresh doc identity (predictable for editDoc).
  }
  const nextRuns = doc.runs.map((run) => {
    if (!run.is_channel_letter_face) return run;
    const id = assignments.get(run.id);
    if (id === undefined) {
      // No assignment for this face run. With preserveExisting=true this
      // is the path for runs that already had a manual raceway_id; leave
      // them alone. With preserveExisting=false it means the run had an
      // empty polyline and the clusterer skipped it; leave it alone too.
      return run;
    }
    if (run.raceway_id === id) return run;
    return { ...run, raceway_id: id };
  });
  return { ...doc, runs: nextRuns };
}

// setRunRacewayID labels a run with a raceway grouping id (Tier 3 #26).
// Empty / whitespace-only strings clear the label so the run reverts
// to an individual return strip page. Trimming on save keeps the doc
// JSON tidy and prevents whitespace-only strings from inadvertently
// grouping runs together.
export function setRunRacewayID(
  doc: DesignDoc,
  runId: string,
  racewayID: string,
): DesignDoc {
  const trimmed = racewayID.trim();
  return mapRun(doc, runId, (run) => {
    if (trimmed === '') {
      const next = { ...run };
      delete next.raceway_id;
      return next;
    }
    return { ...run, raceway_id: trimmed };
  });
}

// appendRuns inserts pre-built runs at the end of the design doc and
// rewrites their ids so they don't collide with existing run names. Used
// by the Hershey "Add text" tool, which generates one run per stroke per
// letter — `text-1`, `text-2`, … — and needs them to slot into the doc
// without clashing with previous text inserts.
export function appendRuns(doc: DesignDoc, newRuns: DesignRun[], idPrefix: string): DesignDoc {
  const taken = new Set(doc.runs.map((r) => r.id));
  let counter = 1;
  function nextId() {
    let id = `${idPrefix}-${counter++}`;
    while (taken.has(id)) id = `${idPrefix}-${counter++}`;
    taken.add(id);
    return id;
  }
  const reIded = newRuns.map((r) => ({ ...r, id: nextId() }));
  return { ...doc, runs: [...doc.runs, ...reIded] };
}

// insertChannelLetterRuns appends the output of `channelLetterFromText`
// (Tier 2 #71 — the "Channel letter wizard" dialog) onto the design doc
// as one undo-able edit. Each emitted run is re-id'd via the standard
// `idPrefix-N` convention so it doesn't collide with prior inserts; the
// per-run `is_channel_letter_face` flag and optional `raceway_id`
// already baked in by the wizard pass through untouched. When the
// caller supplies a non-empty `racewayId`, every emitted run is tagged
// with that id (overriding whatever the wizard wrote) — this is how the
// EditorPage UI promotes the wizard's placeholder raceway label to the
// user's chosen name in one step.
export function insertChannelLetterRuns(
  doc: DesignDoc,
  runs: DesignRun[],
  racewayId?: string,
): DesignDoc {
  const tagged = racewayId
    ? runs.map((r) => ({ ...r, raceway_id: racewayId }))
    : runs;
  return appendRuns(doc, tagged, 'letter');
}

export function placeLabel(doc: DesignDoc, x: number, y: number, text: string): DesignDoc {
  const label: Label = { x, y, text };
  return { ...doc, labels: [...(doc.labels ?? []), label] };
}

export function deleteLabel(doc: DesignDoc, index: number): DesignDoc {
  return { ...doc, labels: (doc.labels ?? []).filter((_, i) => i !== index) };
}

export function placeDimension(
  doc: DesignDoc,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  note?: string,
): DesignDoc {
  const dim: Dimension = note ? { x1, y1, x2, y2, note } : { x1, y1, x2, y2 };
  return { ...doc, dimensions: [...(doc.dimensions ?? []), dim] };
}

export function deleteDimension(doc: DesignDoc, index: number): DesignDoc {
  return { ...doc, dimensions: (doc.dimensions ?? []).filter((_, i) => i !== index) };
}

export function moveVertex(
  doc: DesignDoc,
  runId: string,
  pointIndex: number,
  x: number,
  y: number,
): DesignDoc {
  return mapRun(doc, runId, (run) => {
    if (pointIndex < 0 || pointIndex >= run.polyline.points.length) return run;
    if (run.polyline.points[pointIndex][0] === x && run.polyline.points[pointIndex][1] === y) return run;
    const points = run.polyline.points.slice();
    points[pointIndex] = [x, y];
    return { ...run, polyline: { ...run.polyline, points } };
  });
}

// moveVertices applies one set of (pointIndex → new XY) writes to a run
// in a single op (Tier 3 #48 — multi-vertex select + drag). Used by the
// node-edit canvas when the operator drags a vertex while two or more
// vertices on the same run are selected: every selected vertex
// translates by the same delta. Driving this through one op keeps the
// undo stack intact (one entry per drag, not per vertex) and avoids
// per-vertex revalidation churn.
//
// Out-of-range or no-op writes are silently dropped; if every write
// dropped, the run is returned unchanged so editDoc's structural-equal
// guard short-circuits the dirty-flag bump.
export function moveVertices(
  doc: DesignDoc,
  runId: string,
  writes: { pointIndex: number; x: number; y: number }[],
): DesignDoc {
  if (writes.length === 0) return doc;
  const idx = doc.runs.findIndex((r) => r.id === runId);
  if (idx < 0) return doc;
  const run = doc.runs[idx];
  const pts = run.polyline.points;
  let nextPts: [number, number][] | null = null;
  for (const w of writes) {
    if (w.pointIndex < 0 || w.pointIndex >= pts.length) continue;
    const cur = pts[w.pointIndex];
    if (cur[0] === w.x && cur[1] === w.y) continue;
    if (!nextPts) nextPts = pts.slice();
    nextPts[w.pointIndex] = [w.x, w.y];
  }
  if (!nextPts) return doc;
  const updated: DesignRun = { ...run, polyline: { ...run.polyline, points: nextPts } };
  const nextRuns = doc.runs.slice();
  nextRuns[idx] = updated;
  return { ...doc, runs: nextRuns };
}

// mergeVertices collapses two vertices on the same run into one
// (Tier 3 #48 — vertex-merge on drop). The inverse of splitRun in
// spirit: where splitRun duplicates a vertex into two distinct runs,
// mergeVertices folds two distinct vertices on ONE run back into a
// single vertex. Useful after import where vectorize over-segmented a
// corner into two near-coincident points.
//
// Behaviour:
//   - `indexA` is the kept vertex (its XY survives as the merge anchor);
//     `indexB` is dropped.
//   - All anchor references to `indexB` are rewritten to `indexA`
//     (including run.electrodes' `point_index` and live-arc-indexed
//     metadata for the open-run no-electrode common case).
//   - References strictly above `indexB` shift down by 1 to account
//     for the dropped polyline slot.
//   - Adjacent merges (|indexA - indexB| == 1) collapse cleanly: the
//     remaining vertex preserves the kept index's XY.
//   - A non-adjacent merge leaves the polyline disconnected at the
//     "gap" that used to be filled by the path through indexB. We
//     do NOT auto-bridge — the caller is expected to drag the merge
//     candidates close together first, so the topology change is
//     invisible. (Operationally: the canvas only fires this when the
//     drop lands inside the snap-to-vertex radius.)
//   - Closed runs collapsing below 3 distinct points, or open runs
//     below 2, are silently no-op'd to keep the doc valid.
//   - indexA == indexB is a no-op.
//
// Like splitRun this produces a NEW DesignRun; the caller's editDoc
// wraps it for the dirty/undo bookkeeping.
export function mergeVertices(
  doc: DesignDoc,
  runId: string,
  indexA: number,
  indexB: number,
): DesignDoc {
  if (indexA === indexB) return doc;
  return mapRun(doc, runId, (run) => {
    const pts = run.polyline.points;
    const n = pts.length;
    if (indexA < 0 || indexA >= n) return run;
    if (indexB < 0 || indexB >= n) return run;
    const minPts = run.polyline.closed ? 3 : 2;
    if (n - 1 < minPts) return run;

    const drop = indexB;
    const keep = indexA;
    // Remap any anchor pointing at `drop` to `keep`; anchors strictly
    // above `drop` shift down by 1.
    const remap = (i: number): number => {
      if (i === drop) return keep > drop ? keep - 1 : keep;
      if (i > drop) return i - 1;
      return i;
    };

    const points = pts.filter((_, i) => i !== drop);

    // Electrodes: rewrite point_index, then dedup if the merge collapsed
    // two electrodes onto the same vertex (rare but possible if both
    // ends of an electrode pair sat on the merge candidates).
    const seenElec = new Set<number>();
    const electrodes: Electrode[] = [];
    for (const e of run.electrodes ?? []) {
      const next = remap(e.point_index);
      if (seenElec.has(next)) continue;
      seenElec.add(next);
      electrodes.push({ ...e, point_index: next });
    }

    // Live-arc-indexed metadata: open-run no-electrode common case
    // treats live_index as polyline index. We mirror the splitRun /
    // insertVertex / deleteVertex partition convention here. For the
    // closed-run / electrode-bearing edge case the operator can clean
    // up afterwards — vertex-merge is post-import polish, not deep
    // editing of an already-instrumented run.
    const blockouts: Blockout[] = [];
    for (const b of run.blockouts ?? []) {
      blockouts.push({
        start_live_index: remap(b.start_live_index),
        end_live_index: remap(b.end_live_index),
      });
    }
    const annotations: Annotation[] = [];
    for (const a of run.annotations ?? []) {
      annotations.push({ ...a, live_index: remap(a.live_index) });
    }
    const bends: Bend[] = [];
    for (const bn of run.bends ?? []) {
      bends.push({ live_index: remap(bn.live_index) });
    }

    const next: DesignRun = {
      ...run,
      polyline: { ...run.polyline, points },
    };
    if (electrodes.length > 0) next.electrodes = electrodes;
    else if (run.electrodes) delete next.electrodes;
    if (blockouts.length > 0) next.blockouts = blockouts;
    else if (run.blockouts) delete next.blockouts;
    if (annotations.length > 0) next.annotations = annotations;
    else if (run.annotations) delete next.annotations;
    if (bends.length > 0) next.bends = bends;
    else if (run.bends) delete next.bends;
    return next;
  });
}

// simplifyRun runs a Ramer-Douglas-Peucker pass on the polyline and trims
// vertices whose perpendicular distance to the line through their
// neighbors falls below epsilonMM. Adjusts electrode and live-arc-indexed
// references so blockouts/annotations/bends keep pointing at the same
// physical part of the tube. No-op if epsilon is non-positive.
export function simplifyRun(doc: DesignDoc, runId: string, epsilonMM: number): DesignDoc {
  if (!(epsilonMM > 0)) return doc;
  return mapRun(doc, runId, (run) => {
    const pts = run.polyline.points;
    if (pts.length < 4) return run;
    const keep = rdpKeep(pts, run.polyline.closed, epsilonMM);
    // Always keep both endpoints of an open polyline. (RDP already does
    // for the recursive case but the closed-loop branch can drop them.)
    if (!run.polyline.closed) {
      keep[0] = true;
      keep[pts.length - 1] = true;
    }
    // Always keep any electrode anchor so existing electrodes don't
    // suddenly point at a deleted vertex.
    for (const e of run.electrodes ?? []) {
      if (e.point_index >= 0 && e.point_index < keep.length) keep[e.point_index] = true;
    }
    // Pin both ends of every ARC segment. RDP measures perpendicular distance
    // to the CHORD, so it is blind to an arc's bow by construction — it will
    // cheerfully drop the vertex that defines a 50 mm sagitta as "within
    // epsilon of a straight line", and the arc then re-forms across whatever
    // longer span replaced it. Pinning the endpoints keeps the drawn curve
    // exactly where it was and has a second payoff: every span RDP is still
    // allowed to collapse is made only of straights, so the merged segment is
    // unambiguously a 'line' below.
    for (let i = 0; i < segmentCount(run); i++) {
      if (!isArcKind(segmentTypeAt(run, i))) continue;
      keep[i] = true;
      keep[(i + 1) % pts.length] = true;
    }
    if (keep.every((b) => b)) return run;
    // Build the index remap and the new point list in one pass.
    const remap = new Array<number>(pts.length).fill(-1);
    const origOf: number[] = [];
    const newPts: [number, number][] = [];
    for (let i = 0; i < pts.length; i++) {
      if (keep[i]) {
        remap[i] = newPts.length;
        origOf.push(i);
        newPts.push(pts[i]);
      }
    }
    if (newPts.length < (run.polyline.closed ? 3 : 2)) return run;
    // Rebuild segment_types over the surviving vertices. Dropping a vertex
    // MERGES the two segments either side of it, so leaving the old array in
    // place left it too long — and the Go decoder (internal/designdoc/
    // types.go UnmarshalJSON) rejects any array that isn't exactly
    // segmentCount entries, turning the next save of the doc into a 400.
    // Build it only when one existed, so a pre-#78 run still round-trips
    // without growing the key.
    const polyline = { ...run.polyline, points: newPts };
    if (run.polyline.segment_types) {
      const m = newPts.length;
      const segs = run.polyline.closed ? m : m - 1;
      const nextTypes: SegmentKind[] = [];
      for (let j = 0; j < segs; j++) {
        const from = origOf[j];
        const to = origOf[(j + 1) % m];
        // A new segment that still spans exactly one old segment keeps its
        // type; anything wider is a collapsed run of straights.
        const single = run.polyline.closed
          ? (from + 1) % pts.length === to
          : from + 1 === to;
        nextTypes.push(single ? segmentTypeAt(run, from) : 'line');
      }
      polyline.segment_types = nextTypes;
    }
    const electrodes = (run.electrodes ?? []).map((e) => ({
      ...e,
      point_index: remap[e.point_index] >= 0 ? remap[e.point_index] : 0,
    }));
    // Live-arc indices for blockouts/annotations/bends are positions
    // within the live arc, not raw polyline indices, so they don't need
    // remapping when we keep all electrodes — the live arc just becomes
    // shorter. Clamp them to the new length.
    const newLiveLen = run.polyline.closed && (run.electrodes?.length ?? 0) === 2
      ? estimateLiveArcLen(newPts.length)
      : newPts.length;
    const clamp = (i: number) => Math.max(0, Math.min(newLiveLen - 1, i));
    return {
      ...run,
      polyline,
      electrodes,
      blockouts: (run.blockouts ?? []).map((b) => ({
        start_live_index: clamp(Math.round((b.start_live_index / Math.max(1, pts.length - 1)) * (newPts.length - 1))),
        end_live_index: clamp(Math.round((b.end_live_index / Math.max(1, pts.length - 1)) * (newPts.length - 1))),
      })),
      annotations: (run.annotations ?? []).map((a) => ({
        ...a,
        live_index: clamp(Math.round((a.live_index / Math.max(1, pts.length - 1)) * (newPts.length - 1))),
      })),
      bends: (run.bends ?? []).map((b) => ({
        live_index: clamp(Math.round((b.live_index / Math.max(1, pts.length - 1)) * (newPts.length - 1))),
      })),
    };
  });
}

function estimateLiveArcLen(n: number): number {
  // After simplify, we don't know the exact live-arc length without
  // re-running runArcs. The clamp below uses newPts.length as an
  // upper bound, which is correct for the common no-electrode case.
  return n;
}

// rdpKeep returns a boolean per polyline vertex: true = retained, false =
// dropped. For closed polylines, picks the two extremal points as the
// initial split before running RDP on each half.
function rdpKeep(pts: [number, number][], closed: boolean, eps: number): boolean[] {
  const n = pts.length;
  const keep = new Array<boolean>(n).fill(false);
  if (n === 0) return keep;
  if (n <= 2) {
    keep.fill(true);
    return keep;
  }
  if (!closed) {
    keep[0] = true;
    keep[n - 1] = true;
    rdpRecurse(pts, 0, n - 1, eps, keep);
    return keep;
  }
  // Closed: find the two points farthest apart, split the loop there,
  // then RDP each half.
  let bestI = 0;
  let bestJ = 1;
  let bestD = -Infinity;
  // Sample ~32 points to find an approximate diameter; full O(n²) is too slow on dense polylines.
  const stride = Math.max(1, Math.floor(n / 32));
  for (let i = 0; i < n; i += stride) {
    for (let j = i + 1; j < n; j += stride) {
      const dx = pts[j][0] - pts[i][0];
      const dy = pts[j][1] - pts[i][1];
      const d = dx * dx + dy * dy;
      if (d > bestD) {
        bestD = d;
        bestI = i;
        bestJ = j;
      }
    }
  }
  keep[bestI] = true;
  keep[bestJ] = true;
  rdpRecurse(pts, bestI, bestJ, eps, keep);
  // Second arc wraps; reindex by walking j → n-1 → 0 → i.
  rdpRecurseClosed(pts, bestJ, bestI, n, eps, keep);
  return keep;
}

function rdpRecurse(pts: [number, number][], i: number, j: number, eps: number, keep: boolean[]): void {
  if (j - i < 2) return;
  let maxD = 0;
  let maxK = -1;
  for (let k = i + 1; k < j; k++) {
    const d = perpDist(pts[k], pts[i], pts[j]);
    if (d > maxD) {
      maxD = d;
      maxK = k;
    }
  }
  if (maxK >= 0 && maxD > eps) {
    keep[maxK] = true;
    rdpRecurse(pts, i, maxK, eps, keep);
    rdpRecurse(pts, maxK, j, eps, keep);
  }
}

function rdpRecurseClosed(pts: [number, number][], from: number, to: number, n: number, eps: number, keep: boolean[]): void {
  // Walk from `from` forward (wrapping) until we hit `to`, applying RDP
  // along the way. Handled by mapping to a flat index array.
  const path: number[] = [];
  let i = from;
  for (;;) {
    path.push(i);
    if (i === to) break;
    i = (i + 1) % n;
    if (path.length > n) return; // safety
  }
  rdpRecurseFlat(pts, path, 0, path.length - 1, eps, keep);
}

function rdpRecurseFlat(pts: [number, number][], path: number[], i: number, j: number, eps: number, keep: boolean[]): void {
  if (j - i < 2) return;
  let maxD = 0;
  let maxK = -1;
  const a = pts[path[i]];
  const b = pts[path[j]];
  for (let k = i + 1; k < j; k++) {
    const d = perpDist(pts[path[k]], a, b);
    if (d > maxD) {
      maxD = d;
      maxK = k;
    }
  }
  if (maxK >= 0 && maxD > eps) {
    keep[path[maxK]] = true;
    rdpRecurseFlat(pts, path, i, maxK, eps, keep);
    rdpRecurseFlat(pts, path, maxK, j, eps, keep);
  }
}

function perpDist(p: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy);
  if (len === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  return Math.abs((dy * p[0] - dx * p[1]) + b[0] * a[1] - b[1] * a[0]) / len;
}

// reverseRun flips the run's direction of travel: the polyline order is
// reversed and every index that referenced a polyline vertex or a live-arc
// position is rewritten so it keeps pointing at the same physical place.
// Useful when the user wants to swap which end of an open run is "start" —
// it drives electrode-to-electrode order and the bend-list numbering.
//
// Arc segments (Tier 3 #78) make this more than an array reverse.
// `segment_types[i]` describes the segment LEAVING vertex i, so after the
// reversal index i joins a different pair of vertices than it did before and
// the flags have to travel with the chords they describe: for an open
// n-point run new j = old (n-2-j), for a closed run new j = old (n-2-j) mod
// n. Leaving them alone is what Bug #11 reported — curvature jumping onto
// whichever chords happened to inherit the old indices.
//
// ARC HANDEDNESS — Tier 3 #87. `arcFor` bows toward (-dy, dx), i.e. to the
// LEFT of travel, so reversing a chord moves the bow to the other side. A
// boolean "is an arc" therefore could not survive a reversal at all, which is
// what Bug #11 reported and what PR #149's index remap could not fix.
//
// `segment_types` now stores the side ('arc' vs 'arc_r'), so the fix is to
// flip each carried value as it moves: the two flips — the one the reversal
// forces on the geometry, and the one applied to the stored side — cancel,
// and the drawn curve does not move at all. Reversing an arc run is now
// shape-preserving, which is what "reverse" has always claimed.
//
// The invariant that pins it is geometric, not a field assertion:
// flatRunPoints(reversed) equals flatRunPoints(original) reversed.
//
// Do NOT add this flip to `mirrorRuns` in arrange.ts. A mirror is
// reflect-then-reverse: the reflection already flips handedness once, the
// reversal flips it back, and the stored side must stay put. Flipping there
// too is a double-flip that inverts every mirrored curve.
export function reverseRun(doc: DesignDoc, runId: string): DesignDoc {
  return mapRun(doc, runId, reversedRun);
}

// reversedRun is the run-level half of reverseRun, factored out so joinRuns
// can share it. joinRuns reverses an input before concatenating and used to
// carry a private copy of this logic; the copy never learned about
// segment_types and flipped blockout range endpoints without swapping them,
// which is Bug #14. One implementation with two callers is the point — the
// duplicate is what drifted.
function reversedRun(run: DesignRun): DesignRun {
  const pts = run.polyline.points;
  const n = pts.length;
  if (n < 2) return run;
  const closed = !!run.polyline.closed;
  const flip = (i: number) => n - 1 - i;

  const polyline = { ...run.polyline, points: pts.slice().reverse() };
  // Only rebuild the array when one exists: a pre-#78 run has no
  // segment_types and must round-trip without growing one, and the Go
  // decoder rejects an array that isn't exactly segmentCount long.
  if (run.polyline.segment_types) {
    const count = segmentCount(run);
    const moved: SegmentKind[] = [];
    for (let j = 0; j < count; j++) {
      const src = closed ? (((n - 2 - j) % n) + n) % n : n - 2 - j;
      // Index remap AND side flip. The remap alone was Bug #11's fix and
      // still left every bow mirrored; the flip is what makes the reversal
      // shape-preserving.
      moved.push(flipArcKind(segmentTypeAt(run, src)));
    }
    polyline.segment_types = moved;
  }

  const next: DesignRun = { ...run, polyline };
  if (run.electrodes) {
    next.electrodes = run.electrodes.map((e) => ({ ...e, point_index: flip(e.point_index) }));
  }
  // Walking a closed loop the other way swaps which half of it is lit, so
  // an explicit direction has to flip to keep the same arc live. An unset
  // direction needs no help: defaultDirection measures the two halves and
  // its answer survives the reversal on its own.
  if (closed && run.direction && (run.electrodes?.length ?? 0) === 2) {
    next.direction = run.direction === 'forward' ? 'backward' : 'forward';
  }

  // Blockouts, annotations and bends are anchored to positions along the
  // LIVE walk, not to raw polyline indices — the convention splitRun and
  // insertDoubleback already follow. That walk does NOT always turn around
  // with the point list: an open run's walk is the polyline itself so it
  // reverses, but a closed two-electrode run's walk still starts at
  // electrodes[0] — which keeps its identity here — and, with `direction`
  // flipped above, covers the same half in the same order, so its positions
  // do not move at all. Resolving each position through the polyline vertex
  // it names is exact for both cases; assuming L-1-k is not.
  const oldLive = runArcs(run).live;
  const newLive = runArcs(next).live;
  const posOfVertex = new Map<number, number>();
  for (let i = newLive.length - 1; i >= 0; i--) posOfVertex.set(newLive[i], i);
  const livePos = (k: number) => {
    const clamped = Math.min(Math.max(k, 0), oldLive.length - 1);
    return posOfVertex.get(flip(oldLive[clamped])) ?? clamped;
  };
  const walkReversed = oldLive.length > 1 && livePos(0) > livePos(oldLive.length - 1);

  if (run.blockouts) {
    next.blockouts = run.blockouts.map((b) => {
      const s = livePos(b.start_live_index);
      const e = livePos(b.end_live_index);
      // A blockout spans start -> end walking FORWARD, wrapping past the
      // end of a closed live arc. When the walk turns around, its two ends
      // trade places — one formula that is right for wrapping and
      // non-wrapping spans alike, and an identity when applied twice.
      return walkReversed
        ? { start_live_index: e, end_live_index: s }
        : { start_live_index: s, end_live_index: e };
    });
  }
  if (run.annotations) {
    next.annotations = run.annotations.map((a) => ({ ...a, live_index: livePos(a.live_index) }));
  }
  if (run.bends) {
    next.bends = run.bends.map((b) => ({ live_index: livePos(b.live_index) }));
  }
  return next;
}

export function deleteVertex(doc: DesignDoc, runId: string, pointIndex: number): DesignDoc {
  return mapRun(doc, runId, (run) => {
    const pts = run.polyline.points;
    const n = pts.length;
    const minPts = run.polyline.closed ? 3 : 2;
    if (n <= minPts) return run;
    // An index off the end used to leave the points alone while `shift` below
    // quietly renumbered every electrode, so bound it explicitly.
    if (pointIndex < 0 || pointIndex >= n) return run;
    const points = pts.filter((_, i) => i !== pointIndex);
    const shift = (i: number) => (i > pointIndex ? i - 1 : i);
    const electrodes = (run.electrodes ?? [])
      .filter((e) => e.point_index !== pointIndex)
      .map((e) => ({ ...e, point_index: shift(e.point_index) }));
    const polyline = { ...run.polyline, points };
    // Dropping a vertex MERGES the two segments either side of it into one, so
    // the array has to shrink by one. Leaving it as found made it one entry
    // too LONG — the mirror image of the pre-#17 insertVertex — and
    // (*Polyline).UnmarshalJSON in internal/designdoc/types.go rejects the
    // length at the door, so the next save was a 400 the operator had no way
    // to connect to the vertex they deleted. Built only when an array existed,
    // so a pre-#78 run round-trips without growing the key.
    //
    // What the merged segment BECOMES is not a fresh decision: Bug #17
    // (specs/done/bug-17-splitrun-drops-arcs.md → "The decision") settled that
    // an edit straightens only the glass it touches. Two merged lines are a
    // line and lose nothing; if either side was an arc the merge becomes a
    // line, because two arcs joined across a dropped vertex are not one arc
    // and no value of a fixed ARC_BULGE draws the pair. Every other arc on the
    // run keeps its type and its side. Same span-merge shape as simplifyRun,
    // which faces the identical question one vertex at a time.
    if (run.polyline.segment_types) {
      const origOf: number[] = [];
      for (let i = 0; i < n; i++) if (i !== pointIndex) origOf.push(i);
      const m = origOf.length;
      const segs = run.polyline.closed ? m : m - 1;
      const nextTypes: SegmentKind[] = [];
      for (let j = 0; j < segs; j++) {
        const from = origOf[j];
        const to = origOf[(j + 1) % m];
        // A new segment still spanning exactly one old segment keeps its type;
        // the one that spans two is the merge across the deleted vertex.
        const single = run.polyline.closed ? (from + 1) % n === to : from + 1 === to;
        nextTypes.push(single ? segmentTypeAt(run, from) : 'line');
      }
      polyline.segment_types = nextTypes;
    }
    return {
      ...run,
      polyline,
      electrodes,
    };
  });
}

// Tier 1 #127 — the tolerance at which two vertices are "the same point".
// Shared with joinRuns' seam-drop, which has used this number since PR #23:
// two ends within a hundredth of a millimetre are the same weld, and a shop
// that could hold tighter than that would not need this software.
export const COINCIDENT_MM = 0.01;

// isGeometricLoop reports an OPEN run whose first and last vertex are the
// same point — a loop the `closed` flag has not been told about.
//
// This is not a hypothetical. The inline text tool mints every run with
// `closed: false`, and `rowmans`' `O` is a single 21-point stroke whose first
// and last vertex are the identical coordinate. Typing "OPEN" at the bench
// produces one, and until this predicate existed both routes to opening it
// declined: the Break/Open tool fell through to `moveOpening` and hit an
// electrode precondition, and the node menu gated its item on `closed`.
//
// Two vertices is not a loop however coincident they are — that is a
// zero-length segment, not a shape — hence the >= 3 floor, which also matches
// what `breakOpen` already demands of a closed run.
export function isGeometricLoop(run: DesignRun): boolean {
  const pts = run.polyline.points;
  if (run.polyline.closed) return false;
  if (pts.length < 3) return false;
  const a = pts[0];
  const b = pts[pts.length - 1];
  return Math.hypot(a[0] - b[0], a[1] - b[1]) < COINCIDENT_MM;
}

// closeGeometricLoop turns such a run into a real closed one: drop the
// trailing duplicate vertex, set `closed`. A no-op on anything else.
//
// DROPPING THE DUPLICATE IS THE WHOLE OP, and doing it in the wrong order is
// the trap. Set `closed` on all n points and the closing segment runs from
// p[n-1] to p[0], which are the same coordinate — a zero-length segment that
// needs a segment_types entry it should never have had, and that surfaces
// later as a phantom 0mm run in the bend list.
//
// Do it right and `segment_types` needs NO EDIT AT ALL: an open run of n
// points has n-1 segments, a closed run of n-1 points has n-1 segments, and
// dropping the duplicate makes the closing segment (p[n-2] -> p[0]) describe
// exactly the glass that segment n-2 (p[n-2] -> p[n-1]) already described.
//
// THE ARRAY LENGTH IS THE SAME EITHER WAY, so `segmentTypesWellFormed` cannot
// tell you which one you did. Only a geometry assertion can — see the tests.
//
// The one index that genuinely moves is any reference to the dropped vertex
// n-1, which becomes 0. For an open run a live index IS a raw index (runArcs
// walks the whole polyline), so electrodes, blockouts, annotations and bends
// all remap through the same rule.
export function closeGeometricLoop(doc: DesignDoc, runId: string): DesignDoc {
  const run = doc.runs.find((r) => r.id === runId);
  if (!run || !isGeometricLoop(run)) return doc;
  const n = run.polyline.points.length;
  const dropped = n - 1;
  const remap = (i: number) => (i === dropped ? 0 : i);
  return mapRun(doc, runId, (r) => {
    const polyline = { ...r.polyline, points: r.polyline.points.slice(0, dropped), closed: true };
    const next: DesignRun = { ...r, polyline };
    if (r.electrodes) {
      next.electrodes = r.electrodes.map((e) => ({ ...e, point_index: remap(e.point_index) }));
    }
    if (r.blockouts) {
      next.blockouts = r.blockouts.map((b) => ({
        ...b,
        start_live_index: remap(b.start_live_index),
        end_live_index: remap(b.end_live_index),
      }));
    }
    if (r.annotations) {
      next.annotations = r.annotations.map((a) => ({ ...a, live_index: remap(a.live_index) }));
    }
    if (r.bends) {
      next.bends = r.bends.map((b) => ({ ...b, live_index: remap(b.live_index) }));
    }
    return next;
  });
}

// breakOpen converts a closed polyline into an open one with the gap
// (i.e. the opening between the two electrodes) at the chosen vertex
// (Tier 3 #61 / NW #130 — Move Opening / Break Tube Open).
//
// Geometry: the closed loop is rewritten so that the polyline's vertex
// list starts at `vertexIndex`, walks the full perimeter, and ends with
// a duplicate of `vertexIndex` — that way the new OPEN polyline traces
// the same physical shape as the closed loop did. The two electrodes
// land on the duplicated vertices: index 0 (the original `vertexIndex`)
// and index n (the duplicate at the end of the new list).
//
// Blockouts / annotations / bends are live-walk positions ("k hops in"),
// and the walk changes under them: it starts at the break vertex now, it is
// open where it may have been closed, and where two electrodes made it part
// of the loop (possibly walked backwards) it is the whole loop, forwards.
// Carrying the numbers over (as this op did until Tier 3 #181) kept the
// index and slid the mark along the glass. They are remapped through
// breakOpenMarks below so every mark stays on the glass it was on. Breaking
// open loses no glass — the walk ends on a duplicate of its start — so
// nothing is dropped except marks that named no glass to begin with.
//
// Throws if the run is already open (no closed loop to break) or if
// the vertex index is out of range.
export function breakOpen(doc: DesignDoc, runId: string, vertexIndex: number): DesignDoc {
  let run = doc.runs.find((r) => r.id === runId);
  if (!run) return doc;
  // Marks are read off the run AS GIVEN, before the geometric-loop
  // normalisation below: closeGeometricLoop re-reads the same positions on a
  // different walk (closed, or split by electrodes it never looked at), so
  // remapping from its output would compound its drift with ours.
  const src = run;
  // Tier 1 #127 — a geometric loop is a closed run the flag forgot, so
  // normalise it and fall through to the identical code path rather than
  // growing a second set of semantics for it. The point count survives: an
  // n-point loop closes to n-1 points and breaks back open to n, so this is a
  // rotation of the same array, not a resize.
  //
  // The clicked vertex has to move with it. Dropping the duplicate makes index
  // n-1 unaddressable, and it is the vertex an operator is MOST likely to have
  // clicked — it sits exactly under vertex 0 on screen.
  if (!run.polyline.closed && isGeometricLoop(run)) {
    if (vertexIndex === run.polyline.points.length - 1) vertexIndex = 0;
    doc = closeGeometricLoop(doc, runId);
    run = doc.runs.find((r) => r.id === runId)!;
  }
  if (!run.polyline.closed) {
    throw new OperationError(
      'breakOpen: run is already open — its ends do not meet, so there is no '
        + 'loop to break. Place two electrodes and use Move Opening instead.',
    );
  }
  const pts = run.polyline.points;
  const n = pts.length;
  if (n < 3) {
    throw new OperationError('breakOpen: closed polyline needs at least 3 vertices');
  }
  if (vertexIndex < 0 || vertexIndex >= n) {
    throw new OperationError(`breakOpen: vertexIndex ${vertexIndex} out of range [0, ${n})`);
  }
  const newPts: [number, number][] = [
    ...pts.slice(vertexIndex),
    ...pts.slice(0, vertexIndex),
    pts[vertexIndex],
  ];
  // segment_types rotates with the walk. n+1 points means n segments — the
  // same count the closed loop had — which is exactly why this hid: the array
  // stayed the right LENGTH, so segmentTypesWellFormed passed and the Go
  // decoder accepted the doc while every arc sat `vertexIndex` segments away
  // from the glass it describes. Only a rotation assertion can see it.
  //
  // Index i is the segment LEAVING vertex i, and new vertex j is old vertex
  // (vertexIndex + j) % n, so new segment j is old segment (vertexIndex + j)
  // % n. Pure bookkeeping: no glass is lost, no arc changes side, every
  // segment just gets its correct index. openClosedRunAtCrossing does the
  // identical rotation for the raceway splitter's closed-run half.
  let rotTypes: SegmentKind[] | undefined;
  if (run.polyline.segment_types) {
    rotTypes = [];
    for (let j = 0; j < n; j++) rotTypes.push(segmentTypeAt(run, (vertexIndex + j) % n));
  }
  const marks = breakOpenMarks(src, n, vertexIndex);
  return mapRun(doc, runId, (r) => {
    const polyline = { ...r.polyline, points: newPts, closed: false };
    if (rotTypes) polyline.segment_types = rotTypes;
    const next: DesignRun = {
      ...r,
      polyline,
      electrodes: [{ point_index: 0 }, { point_index: newPts.length - 1 }],
      ...marks,
    };
    // Direction is meaningless once the run is open (runArcs walks the
    // full polyline) — drop it so a stale value can't surface later.
    delete next.direction;
    return next;
  });
}

// openEndGap trims both ends of a freshly broken-open loop back along the
// glass until they sit `gapMM` apart, measured straight across the opening.
//
// WHY THIS EXISTS. breakOpen is geometry-preserving on purpose: the open walk
// ends on a duplicate of its start, so the two electrodes land on the SAME
// point. That is a faithful rewrite of the loop and a tube nobody can bend —
// a real letter 'O' is one tube that almost closes, its two ends doubled back
// side by side with a small gap between them (Blazek Book 1, 'O', single
// tube: bends 2 and 3). Until this op the operator made that gap by
// shift-deleting end vertices in node edit, which loses both electrodes and
// leaves a gap of whatever the vertex spacing happens to be.
//
// THE GAP IS A CHORD, NOT AN ARC LENGTH. Trimming gap/2 of glass off each end
// only gives a `gapMM` opening where the tube is straight; on a tight curve
// or at a corner the ends come out closer than asked. So the trim length is
// solved for: walk outwards until the two cut points are at least `gapMM`
// apart, then bisect. Both ends lose the same length of glass.
//
// Scope, deliberately narrow — anything else returns the doc untouched with a
// `reason` the page can show, rather than a guess at what was meant:
//   - the run must be open with its ends coincident (breakOpen's output);
//   - its electrodes must be exactly the two ends (again breakOpen's output),
//     because that is what makes a live index a raw vertex index here;
//   - the glass being cut must be straight segments. A cut point is a linear
//     interpolation of p[i] -> p[i+1], i.e. of the CHORD; on an arc segment
//     that is up to a quarter of the chord off the tube (same refusal, same
//     reason, as insertDoubleback);
//   - the loop must be long enough that the two cuts cannot meet.
//
// The cut itself, and what happens to every field that indexes the points,
// is trimRunEnds below.
export type OpenEndGapResult = { doc: DesignDoc; applied: boolean; reason?: string };

export function openEndGap(doc: DesignDoc, runId: string, gapMM: number): OpenEndGapResult {
  const run = doc.runs.find((r) => r.id === runId);
  if (!run) return { doc, applied: false, reason: 'run not found' };
  if (!(gapMM > 0) || !Number.isFinite(gapMM)) {
    return { doc, applied: false, reason: 'the gap must be a positive number' };
  }
  if (!isGeometricLoop(run)) {
    return { doc, applied: false, reason: 'the tube ends do not meet, so there is no closed opening to widen' };
  }
  const pts = run.polyline.points;
  const last = pts.length - 1;
  const electrodes = run.electrodes ?? [];
  const atEnds =
    electrodes.length === 2 &&
    electrodes.some((e) => e.point_index === 0) &&
    electrodes.some((e) => e.point_index === last);
  if (!atEnds) {
    return { doc, applied: false, reason: 'the electrodes are not on the two tube ends' };
  }

  // Cumulative length along the walk, measured the way the validator does.
  const cum: number[] = [0];
  for (let i = 0; i < last; i++) cum.push(cum[i] + segLenMM(pts[i], pts[i + 1]));
  const total = cum[last];

  // at(d) — the point d mm along the walk, the segment it is on, and how far
  // along that segment (0..1).
  const at = (d: number): { seg: number; t: number; p: [number, number] } => {
    let seg = 0;
    while (seg < last - 1 && cum[seg + 1] < d) seg++;
    const len = cum[seg + 1] - cum[seg];
    const t = len > 0 ? Math.max(0, Math.min(1, (d - cum[seg]) / len)) : 0;
    const p0 = pts[seg];
    const p1 = pts[seg + 1];
    return { seg, t, p: [p0[0] + t * (p1[0] - p0[0]), p0[1] + t * (p1[1] - p0[1])] };
  };
  const chord = (s: number): number => segLenMM(at(s).p, at(total - s).p);

  // Never cut more than a quarter of the loop off each end: past that the
  // "gap" is half the letter and the request was not a sensible one.
  const maxTrim = total / 4;
  const step = gapMM / 8;
  let lo = 0;
  let hi = step;
  while (hi <= maxTrim && chord(hi) < gapMM) {
    lo = hi;
    hi += step;
  }
  if (hi > maxTrim) {
    return { doc, applied: false, reason: `the loop is too small for a ${gapMM} mm opening` };
  }
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) / 2;
    if (chord(mid) < gapMM) lo = mid;
    else hi = mid;
  }
  const trimmed = trimRunEnds(run, hi, hi);
  if ('reason' in trimmed) {
    const reason = trimmed.reason === 'arc'
      ? 'the opening sits on an arc segment — convert it to a line, or open the gap in node edit'
      : `the loop is too small for a ${gapMM} mm opening`;
    return { doc, applied: false, reason };
  }
  return { doc: mapRun(doc, runId, () => trimmed.run), applied: true };
}

// makeNeonTubes turns freshly drawn strokes — typically text straight out of
// the text tool — into bendable tubes in one step. It is the sequence an
// operator otherwise performs by hand, letter by letter, in this order:
//
//   1. WELD strokes whose ends meet into one tube (joinTouchingRuns). The
//      default font draws 'P' as a stem and a bowl; the pattern books bend it
//      as one tube (Blazek Book 1, 'P', single tube).
//   2. OPEN every loop at its lowest vertex and, if asked, pull the two ends
//      `openingGapMM` apart (breakOpen + openEndGap). Blazek opens the 'O' at
//      the bottom, where the two double-backs sit side by side.
//   2b. FOLD IN any bar that rests on the side of another tube with its other
//      end free — 'E''s middle bar — as an out-and-back double-back on that
//      tube (foldSpurIntoHost), so the letter stays one piece of glass.
//   3. PULL BACK any remaining tube end that lands on the side of other glass
//      — 'P''s bowl ends on its own stem — until it clears that glass by
//      `clearanceMM`. Drawn that way it is a T-weld; as a tube end it has to
//      stop short.
//   4. Put an ELECTRODE on both ends of every tube that has none.
//   5. Mark both ends DOUBLE-BACK, so the electrode folds behind the face.
//
// What it will not do, on purpose:
//   - Touch channel-letter faces or jumpers; they are not tubes to bend.
//   - Pull back an end that is merely NEAR other glass. Only an end that
//     actually lands on it (within JOIN_TOUCH_DEFAULT_MM) is a T-junction;
//     shortening a stroke because the next letter is close would move glass
//     the operator drew.
//   - Pull back an end on a run with arc segments (trimRunEnds would have to
//     cut a chord), or re-electrode a run that already has electrodes. Both
//     are counted in `notes` so the page can say so.
//   - Round corners. A welded 'P' still has a sharp corner where stem meets
//     bowl, and the validator will say so until a corner fillet exists.
//
// Idempotent: a second run finds nothing to weld, open, pull back, electrode
// or mark, and returns the same doc reference.
export type MakeNeonTubesOptions = {
  /** Gap to leave between the two ends of an opened loop; null leaves them
   *  touching (the operator opens the gap by hand). */
  openingGapMM: number | null;
  /** How far a pulled-back end must sit from the glass it landed on,
   *  centreline to centreline. */
  clearanceMM: number;
};

export type MakeNeonTubesResult = {
  doc: DesignDoc;
  /** The tubes that came out of it, for the page to select. */
  runIds: string[];
  welded: number;
  loopsOpened: number;
  endsPulledBack: number;
  /** Bars spliced into the tube they rest on as an out-and-back double-back. */
  spursFolded: number;
  electrodesPlaced: number;
  doublebacksMarked: number;
  riseTurnsMarked: number;
  /** Blocked-out links added between tips to keep a letter one tube. */
  hiddenLinks: number;
  notes: string[];
  /** What this call did, in order, each with the manual way to do it. Also
   *  appended to `doc.process_log` when anything changed. */
  steps: ProcessStep[];
};

export const MAKE_NEON_TUBES_SOURCE = 'Make neon tubes';

function pointToSegmentMM(p: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
  return segLenMM(p, [a[0] + t * dx, a[1] + t * dy]);
}

// How far `end` of an open, arc-free run must be pulled back to clear the
// glass it lands on. 0 when it does not land on any.
function tJunctionPullBackMM(
  doc: DesignDoc,
  run: DesignRun,
  end: 'head' | 'tail',
  clearanceMM: number,
): number {
  const own = end === 'head' ? run.polyline.points : run.polyline.points.slice().reverse();
  const cum: number[] = [0];
  for (let i = 1; i < own.length; i++) cum.push(cum[i - 1] + segLenMM(own[i - 1], own[i]));
  const total = cum[cum.length - 1];
  // Everything the end could be resting on: every other run, and this run's
  // own glass far enough along that it is not simply the tube leading here.
  const ownWindow = 3 * clearanceMM;
  const segs: [[number, number], [number, number]][] = [];
  for (const other of doc.runs) {
    if (other.id === run.id) continue;
    const pts = flatRunPoints(other);
    for (let i = 1; i < pts.length; i++) segs.push([pts[i - 1], pts[i]]);
    if (other.polyline.closed && pts.length > 2) segs.push([pts[pts.length - 1], pts[0]]);
  }
  for (let i = 1; i < own.length; i++) {
    if (cum[i - 1] >= ownWindow) segs.push([own[i - 1], own[i]]);
  }
  const clearOf = (p: [number, number]) => segs.reduce((m, [a, b]) => Math.min(m, pointToSegmentMM(p, a, b)), Infinity);
  const at = (d: number): [number, number] => {
    let i = 1;
    while (i < own.length - 1 && cum[i] < d) i++;
    const len = cum[i] - cum[i - 1];
    const t = len > 0 ? (d - cum[i - 1]) / len : 0;
    return [own[i - 1][0] + t * (own[i][0] - own[i - 1][0]), own[i - 1][1] + t * (own[i][1] - own[i - 1][1])];
  };
  if (clearOf(own[0]) > JOIN_TOUCH_DEFAULT_MM) return 0;
  const limit = Math.min(ownWindow, total / 2);
  const step = 0.25;
  for (let s = step; s <= limit; s += step) {
    if (clearOf(at(s)) >= clearanceMM) return s;
  }
  return 0;
}

const END_ON_JUNCTION_MULT = 1.25;
const END_HEIGHT_WEIGHT = 0.05;

// planSingleTubes — route one tube through every stroke of a letter.
//
// Blazek's SINGLE TUBE pages (Book 1: A, E, H, K, R, T, Y …) all do the same
// thing: the tube covers every stroke of the letter in one pass, and where
// the strokes cannot be drawn without lifting the pen it runs out along a
// piece and DOUBLES BACK behind it. He doubles as little glass as he can —
// the bar of 'E', the lower halves of 'H''s uprights, half the top of 'T' —
// and a doubled piece that would land on other glass stops short of it
// ('A''s crossbar, 'R''s bowl).
//
// That is the route-inspection problem with free ends. The strokes of one
// letter become a graph (nodes where ends meet ends or sides, edges the glass
// between), and the route is the shortest walk that covers every edge, an
// edge being walked at most twice. Letters are small, so it is searched
// exhaustively.
//
// Only plain strokes take part: open, arc-free, no electrodes or marks. A
// letter the search cannot finish is left for joinTouchingRuns below.
type PlanEdge = { a: number; b: number; pts: [number, number][]; len: number; hidden?: boolean };

/** A hidden link may be at most this many clearances long. */
const HIDDEN_LINK_MAX_MULT = 5;
/** A stroke group shorter than this many clearances is a dot: it cannot be a
 *  tube of its own and is tied to the nearest glass by a hidden link. */
const DOT_MAX_MULT = 3;

function planSingleTubes(
  doc: DesignDoc,
  ids: readonly string[],
  clearanceMM: number,
): { doc: DesignDoc; merged: number; doubled: number; planned: { id: string; from: string[]; doubled: number; links: number }[] } {
  // Twice the weld tolerance: the default font draws 'A''s crossbar 1.4 mm
  // short of each leg, which at any tube size is glass in glass. Kept small
  // so two strokes that merely run close are not treated as joined.
  const tol = JOIN_TOUCH_DEFAULT_MM * 2;
  const plain = (r: DesignRun) =>
    !r.polyline.closed && !runHasArcs(r) && r.polyline.points.length >= 2 &&
    !(r.electrodes?.length || r.annotations?.length || r.blockouts?.length || r.bends?.length);
  const strokes = doc.runs.filter((r) => ids.includes(r.id) && plain(r));
  const none = { doc, merged: 0, doubled: 0, planned: [] };
  if (strokes.length < 2) return none;
  const polyLen = (pts: [number, number][]) => {
    let t = 0;
    for (let i = 1; i < pts.length; i++) t += segLenMM(pts[i - 1], pts[i]);
    return t;
  };

  // 1a. Where two strokes CROSS, both are cut: a crossing is a junction of
  // four arms ('t', 'f', '4', 'X').
  type Cut = { seg: number; t: number; p: [number, number] };
  const crossCuts = new Map<string, Cut[]>();
  for (let i = 0; i < strokes.length; i++)
    for (let j = i + 1; j < strokes.length; j++) {
      const A = strokes[i].polyline.points;
      const B = strokes[j].polyline.points;
      for (let a = 0; a < A.length - 1; a++)
        for (let b = 0; b < B.length - 1; b++) {
          const rx = A[a + 1][0] - A[a][0];
          const ry = A[a + 1][1] - A[a][1];
          const sx = B[b + 1][0] - B[b][0];
          const sy = B[b + 1][1] - B[b][1];
          const den = rx * sy - ry * sx;
          if (Math.abs(den) < 1e-9) continue;
          const t = ((B[b][0] - A[a][0]) * sy - (B[b][1] - A[a][1]) * sx) / den;
          const u = ((B[b][0] - A[a][0]) * ry - (B[b][1] - A[a][1]) * rx) / den;
          if (t <= 0 || t >= 1 || u <= 0 || u >= 1) continue;
          const p: [number, number] = [A[a][0] + t * rx, A[a][1] + t * ry];
          // A crossing right at a stroke's end is an end landing on a side,
          // which the next step already handles.
          if ([A[0], A[A.length - 1], B[0], B[B.length - 1]].some((e) => segLenMM(e, p) <= tol)) continue;
          crossCuts.set(strokes[i].id, [...(crossCuts.get(strokes[i].id) ?? []), { seg: a, t, p }]);
          crossCuts.set(strokes[j].id, [...(crossCuts.get(strokes[j].id) ?? []), { seg: b, t: u, p }]);
        }
    }

  // 1b. Split each stroke where another stroke's end lands on its side.
  const split = strokes.map((st) => {
    const pts = st.polyline.points.map((q) => [q[0], q[1]] as [number, number]);
    const cuts: Cut[] = [...(crossCuts.get(st.id) ?? [])];
    for (const other of strokes) {
      if (other.id === st.id) continue;
      const op = other.polyline.points;
      for (const e of [op[0], op[op.length - 1]]) {
        if (segLenMM(e, pts[0]) <= tol || segLenMM(e, pts[pts.length - 1]) <= tol) continue;
        for (let k = 0; k < pts.length - 1; k++) {
          if (pointToSegmentMM(e, pts[k], pts[k + 1]) > tol) continue;
          if (segLenMM(e, pts[k]) <= tol || segLenMM(e, pts[k + 1]) <= tol) {
            // Lands on an existing vertex: that vertex becomes a node.
            cuts.push({ seg: segLenMM(e, pts[k]) <= tol ? k : k + 1, t: 0, p: segLenMM(e, pts[k]) <= tol ? pts[k] : pts[k + 1] });
          } else {
            const l = segLenMM(pts[k], pts[k + 1]);
            const t = ((e[0] - pts[k][0]) * (pts[k + 1][0] - pts[k][0]) + (e[1] - pts[k][1]) * (pts[k + 1][1] - pts[k][1])) / (l * l);
            cuts.push({ seg: k, t, p: [pts[k][0] + t * (pts[k + 1][0] - pts[k][0]), pts[k][1] + t * (pts[k + 1][1] - pts[k][1])] });
          }
          break;
        }
      }
    }
    cuts.sort((x, y) => x.seg - y.seg || x.t - y.t);
    // Walk the stroke, cutting it into pieces at each cut.
    const pieces: [number, number][][] = [];
    let cur: [number, number][] = [pts[0]];
    let ci = 0;
    for (let k = 0; k < pts.length - 1; k++) {
      while (ci < cuts.length && cuts[ci].seg === k) {
        const c = cuts[ci++];
        if (segLenMM(c.p, cur[cur.length - 1]) > 1e-9) cur.push(c.p);
        if (cur.length >= 2) {
          pieces.push(cur);
          cur = [c.p];
        }
      }
      if (segLenMM(pts[k + 1], cur[cur.length - 1]) > 1e-9) cur.push(pts[k + 1]);
    }
    if (cur.length >= 2) pieces.push(cur);
    return { id: st.id, pieces };
  });

  // 2. Nodes: piece ends clustered within tolerance.
  const nodes: [number, number][] = [];
  const nodeOf = (q: [number, number]) => {
    for (let i = 0; i < nodes.length; i++) if (segLenMM(nodes[i], q) <= tol) return i;
    nodes.push(q);
    return nodes.length - 1;
  };
  const edges: (PlanEdge & { stroke: string })[] = [];
  for (const st of split)
    for (const pc of st.pieces) {
      const a = nodeOf(pc[0]);
      const b = nodeOf(pc[pc.length - 1]);
      // Snap the piece's ends onto the shared node so the tube is continuous.
      const pts = pc.slice();
      pts[0] = nodes[a];
      pts[pts.length - 1] = nodes[b];
      edges.push({ a, b, pts, len: polyLen(pts), stroke: st.id });
    }

  // 3. Connected components of the graph.
  const comp = nodes.map((_, i) => i);
  const find = (i: number): number => (comp[i] === i ? i : (comp[i] = find(comp[i])));
  for (const e of edges) comp[find(e.a)] = find(e.b);

  // 3b. Hidden links (Blazek 'X': a blocked-out piece along the bottom joins
  // the two diagonals into one tube). Candidates, all optional to the search:
  //  - between two tips of the same letter, where a short dark link may cost
  //    less glass than doubling two arms;
  //  - from a dot ('i', 'j') to the nearest glass, since a dot cannot be a
  //    tube of its own.
  const realDegree = nodes.map(() => 0);
  for (const e of edges) {
    realDegree[e.a]++;
    realDegree[e.b]++;
  }
  const linkMax = HIDDEN_LINK_MAX_MULT * clearanceMM;
  const link = (a: number, b: number) =>
    edges.push({ a, b, pts: [nodes[a], nodes[b]], len: segLenMM(nodes[a], nodes[b]), stroke: '', hidden: true });
  const compLen = new Map<number, number>();
  for (const e of edges) compLen.set(find(e.a), (compLen.get(find(e.a)) ?? 0) + e.len);
  for (const [root, len] of [...compLen]) {
    if (len >= DOT_MAX_MULT * clearanceMM) continue;
    let bestPair: [number, number] | null = null;
    let bestD = linkMax;
    for (let a = 0; a < nodes.length; a++) {
      if (find(a) !== root) continue;
      for (let b = 0; b < nodes.length; b++) {
        if (find(b) === root) continue;
        const d = segLenMM(nodes[a], nodes[b]);
        if (d < bestD) {
          bestD = d;
          bestPair = [a, b];
        }
      }
    }
    if (bestPair) {
      link(bestPair[0], bestPair[1]);
      comp[find(bestPair[0])] = find(bestPair[1]);
    }
  }
  for (let a = 0; a < nodes.length; a++)
    for (let b = a + 1; b < nodes.length; b++) {
      if (realDegree[a] !== 1 || realDegree[b] !== 1 || find(a) !== find(b)) continue;
      if (segLenMM(nodes[a], nodes[b]) > linkMax) continue;
      if (edges.some((e) => !e.hidden && ((e.a === a && e.b === b) || (e.a === b && e.b === a)))) continue;
      link(a, b);
    }

  let next = doc;
  const out = { doc, merged: 0, doubled: 0, planned: [] as { id: string; from: string[]; doubled: number; links: number }[] };
  const roots = [...new Set(edges.map((e) => find(e.a)))];
  for (const root of roots) {
    const es = edges.filter((e) => find(e.a) === root);
    const from = [...new Set(es.filter((e) => !e.hidden).map((e) => e.stroke))];
    if (from.length < 2 || es.length > 16) continue;
    const need = es.filter((e) => !e.hidden).length;
    const degree = new Map<number, number>();
    for (const e of es) {
      if (e.hidden) continue;
      degree.set(e.a, (degree.get(e.a) ?? 0) + 1);
      degree.set(e.b, (degree.get(e.b) ?? 0) + 1);
    }
    const odd = [...degree.keys()].filter((n) => degree.get(n)! % 2 === 1);
    let starts = odd;
    if (starts.length === 0) {
      // A closed circuit ('B', 'D'): start at the lowest node, where the
      // opening goes.
      let low = [...degree.keys()][0];
      for (const n of degree.keys()) if (nodes[n][1] > nodes[low][1]) low = n;
      starts = [low];
    }

    // 4. Shortest covering walk, each edge at most twice. Walking an edge a
    // second time anywhere but straight back is heavily penalised: only an
    // immediate out-and-back is a double-back the glass can make cleanly.
    type Step = { e: number; fwd: boolean };
    let best: { cost: number; walk: Step[] } | null = null;
    let budget = 400000;
    const used = es.map(() => 0);
    const walk: Step[] = [];
    const total = es.reduce((t, e) => t + (e.hidden ? 0 : e.len), 0);
    const dfs = (at: number, cost: number, covered: number) => {
      if (budget-- <= 0) return;
      if (best && cost >= best.cost) return;
      if (covered === need) {
        // Where the tube ENDS is worth some extra doubled glass, but not any
        // amount. Both weights are ours, fitted to his pages:
        //  - An end on a junction costs END_ON_JUNCTION_MULT clearances.
        //    'A' ends on both feet with the crossbar doubled although
        //    doubling part of a leg is 12 mm shorter; 'P' still ends at the
        //    bowl, where the alternative would double half the stem.
        //  - Higher ends are preferred at END_HEIGHT_WEIGHT mm of glass per
        //    mm of height: 'H' finishes at the two tops with the lower
        //    halves doubled, though the font's crossbar sits a little above
        //    centre and the upper halves are 8 mm shorter.
        let final = cost;
        for (const n of [startNode, at]) {
          if ((degree.get(n) ?? 0) > 1 && leaves > 0) final += END_ON_JUNCTION_MULT * clearanceMM;
          final += nodes[n][1] * END_HEIGHT_WEIGHT;
        }
        if (!best || final < best.cost) best = { cost: final, walk: walk.slice() };
        return;
      }
      for (let i = 0; i < es.length; i++) {
        const e = es[i];
        if (used[i] >= (e.hidden ? 1 : 2)) continue;
        for (const fwd of [true, false]) {
          if ((fwd ? e.a : e.b) !== at) continue;
          if (e.a === e.b && !fwd) continue;
          const prev = walk[walk.length - 1];
          const immediate = !!prev && prev.e === i && prev.fwd !== fwd;
          let penalty = used[i] === 1 && !immediate ? total * 10 : 0;
          // Tie-break between equally short routes: the one that turns least
          // at the junctions. On 'P' that is up the stem and round the bowl
          // (ending at the bowl, as Blazek draws it), not round the bowl and
          // back down the stem.
          if (prev && !immediate) {
            const pe = es[prev.e];
            const pp = prev.fwd ? pe.pts : pe.pts.slice().reverse();
            const cp = fwd ? e.pts : e.pts.slice().reverse();
            const a0 = pp[pp.length - 2];
            const a1 = pp[pp.length - 1];
            const b1 = cp[1];
            const la = segLenMM(a0, a1);
            const lb = segLenMM(a1, b1);
            if (la > 0 && lb > 0) {
              const cos = ((a1[0] - a0[0]) * (b1[0] - a1[0]) + (a1[1] - a0[1]) * (b1[1] - a1[1])) / (la * lb);
              penalty += Math.acos(Math.max(-1, Math.min(1, cos))) * 1e-3;
            }
          }
          used[i]++;
          walk.push({ e: i, fwd });
          dfs(fwd ? e.b : e.a, cost + e.len + penalty, covered + (used[i] === 1 && !e.hidden ? 1 : 0));
          walk.pop();
          used[i]--;
        }
      }
    };
    const leaves = [...degree.values()].filter((d) => d === 1).length;
    let startNode = starts[0];
    for (const s0 of starts) {
      startNode = s0;
      dfs(s0, 0, 0);
    }
    const found = best as { cost: number; walk: Step[] } | null;
    if (!found || found.cost >= total * 10) continue; // only reachable by a non-immediate retrace

    // 5. Emit the tube. A doubled piece whose tip sits on other glass stops
    // `clearanceMM` short of it.
    const pts: [number, number][] = [];
    const tips: number[] = [];
    const dark: [number, number][] = [];
    const push = (seq: [number, number][]) => {
      for (const q of seq) if (pts.length === 0 || segLenMM(pts[pts.length - 1], q) > 1e-9) pts.push(q);
    };
    for (let i = 0; i < found.walk.length; i++) {
      const st = found.walk[i];
      const e = es[st.e];
      let seq = st.fwd ? e.pts : e.pts.slice().reverse();
      const nxt = found.walk[i + 1];
      const outAndBack = !!nxt && nxt.e === st.e && nxt.fwd !== st.fwd;
      if (outAndBack) {
        const tipNode = st.fwd ? e.b : e.a;
        if ((degree.get(tipNode) ?? 0) > 1 && e.len > clearanceMM * 1.5) {
          const cut = trimRunEnds({ id: 'tmp', polyline: { points: seq, closed: false } }, 0, clearanceMM);
          if ('run' in cut) seq = cut.run.polyline.points;
        }
        push(seq);
        tips.push(pts.length - 1);
        push(seq.slice(0, -1).reverse());
        i++;
      } else if (e.hidden) {
        push([seq[0]]);
        const startIdx = pts.length - 1;
        push(seq);
        dark.push([startIdx, pts.length - 1]);
      } else push(seq);
    }
    // Drop vertices the route passes straight through. A crossing was made a
    // vertex so the search could see it; left in the tube, the two passes
    // would share that vertex, and the preview only lifts one tube over
    // another where their SEGMENTS cross, not where they touch at a vertex.
    {
      const fixed = new Set<number>([0, pts.length - 1, ...tips, ...dark.flat()]);
      const map: number[] = [];
      const kept: [number, number][] = [];
      for (let i = 0; i < pts.length; i++) {
        let drop = false;
        const isCrossing = [...crossCuts.values()].some((cs) => cs.some((c) => segLenMM(c.p, pts[i]) <= tol));
        if (isCrossing && !fixed.has(i) && kept.length > 0 && i < pts.length - 1) {
          const a = kept[kept.length - 1];
          const b = pts[i];
          const c = pts[i + 1];
          const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
          const dot = (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]);
          drop = dot > 0 && Math.abs(cross) <= 1e-6 * (segLenMM(a, b) * segLenMM(b, c) + 1);
        }
        map.push(kept.length - (drop ? 1 : 0));
        if (!drop) kept.push(pts[i]);
      }
      for (let t = 0; t < tips.length; t++) tips[t] = map[tips[t]];
      for (const d of dark) {
        d[0] = map[d[0]];
        d[1] = map[d[1]];
      }
      pts.length = 0;
      pts.push(...kept);
    }
    const keep = from[0];
    next = {
      ...next,
      runs: next.runs
        .filter((r) => r.id === keep || !from.includes(r.id))
        .map((r) => {
          if (r.id !== keep) return r;
          const polyline = { ...r.polyline, points: pts, closed: false };
          delete polyline.segment_types;
          const withLinks = { ...r, polyline };
          // The link is dark glass: blocked out, so it does not read as part
          // of the letter. On an open run a live index is a vertex index, and
          // a block-out darkens the glass LEADING INTO each vertex it names
          // (blockoutSegments), so the piece a→b is the range (a+1)…b.
          if (dark.length > 0)
            withLinks.blockouts = dark.map(([a, b]) => ({ start_live_index: a + 1, end_live_index: b }));
          return withLinks;
        }),
    };
    for (const t of tips) next = placeAnnotation(next, keep, 'doubleback', t);
    out.merged += from.length - 1;
    out.doubled += tips.length;
    out.planned.push({ id: keep, from, doubled: tips.length, links: dark.length });
  }
  out.doc = next;
  return out;
}

// foldSpurIntoHost — one step of makeNeonTubes' "bar" handling.
//
// A SPUR is a stroke with one end resting on the SIDE of another tube and the
// other end free: the middle bar of 'E', the stem of 'T'. The pattern books do
// not bend it as a separate tube with its own two electrodes. They run the
// host tube out along the bar to its tip, double back, and return behind the
// front leg to carry on (Blazek Book 1, 'E', single tube: bends 1-2-3; Miller
// p. 125, "the middle double-back of each is made first").
//
// So the spur is spliced into the host as an out-and-back: host vertices
// [.., J, ..] become [.., J, s1 .. tip .. s1, J, ..], the tip is marked
// double-back, and the spur run is removed. The splice is done with the
// editor's own insertVertex + moveVertex so every index the host carries is
// shifted by the code that already knows how.
//
// Returns the doc untouched when no spur qualifies. Deliberately narrow:
//   - spur and host are both open, arc-free, and without electrodes;
//   - the junction is on the host's side, not at one of its ends (ends that
//     meet are a weld, and joinTouchingRuns has already made those);
//   - the spur's other end touches nothing.
function foldSpurIntoHost(
  doc: DesignDoc,
  ids: readonly string[],
): { doc: DesignDoc; spurId: string; hostId: string; doubled: 'bar' | 'stub'; tip: [number, number] } | null {
  const eligible = (r: DesignRun) =>
    !r.polyline.closed && !isGeometricLoop(r) && !runHasArcs(r) && (r.electrodes ?? []).length === 0 &&
    r.polyline.points.length >= 2;
  const runs = doc.runs.filter((r) => ids.includes(r.id) && eligible(r));
  // Distance from p to any glass other than `self`.
  const clearOfOthers = (p: [number, number], self: DesignRun) => {
    let best = Infinity;
    for (const other of doc.runs) {
      if (other.id === self.id) continue;
      const pts = flatRunPoints(other);
      for (let i = 1; i < pts.length; i++) best = Math.min(best, pointToSegmentMM(p, pts[i - 1], pts[i]));
    }
    return best;
  };
  for (const spur of runs) {
    const sp = spur.polyline.points;
    for (const atHead of [true, false]) {
      const foot = atHead ? sp[0] : sp[sp.length - 1];
      const free = atHead ? sp[sp.length - 1] : sp[0];
      if (clearOfOthers(free, spur) <= JOIN_TOUCH_DEFAULT_MM) continue;
      for (const host of runs) {
        if (host.id === spur.id) continue;
        const hp = host.polyline.points;
        for (let k = 0; k < hp.length - 1; k++) {
          if (pointToSegmentMM(foot, hp[k], hp[k + 1]) > JOIN_TOUCH_DEFAULT_MM) continue;
          const len = segLenMM(hp[k], hp[k + 1]);
          if (!(len > 0)) continue;
          const t = ((foot[0] - hp[k][0]) * (hp[k + 1][0] - hp[k][0]) + (foot[1] - hp[k][1]) * (hp[k + 1][1] - hp[k][1])) / (len * len);
          const onStart = segLenMM(foot, hp[k]) <= JOIN_TOUCH_DEFAULT_MM;
          const onEnd = segLenMM(foot, hp[k + 1]) <= JOIN_TOUCH_DEFAULT_MM;
          // A junction on one of the host's two ENDS is a weld, not a spur.
          if ((onStart && k === 0) || (onEnd && k + 1 === hp.length - 1)) continue;

          let next = doc;
          let j: number; // host index of the junction vertex J
          if (onStart) j = k;
          else if (onEnd) j = k + 1;
          else {
            next = insertVertex(next, host.id, k, Math.max(0, Math.min(1, t)));
            j = k + 1;
          }
          const hp2 = next.runs.find((r) => r.id === host.id)!.polyline.points;
          const J = hp2[j];
          // Three arms meet at J: the host's two sides and the spur. One
          // tube has to run one of them twice, out and back — and the trade
          // doubles the SHORT one ('E': the middle bar; 'n': the stub of
          // stem above the arch; 'T': half of the top bar).
          const pathLen = (pts: [number, number][]) => {
            let t = 0;
            for (let m = 1; m < pts.length; m++) t += segLenMM(pts[m - 1], pts[m]);
            return t;
          };
          const headLen = pathLen(hp2.slice(0, j + 1));
          const tailLen = pathLen(hp2.slice(j));
          if (pathLen(sp) > Math.min(headLen, tailLen)) {
            const plain = (r: DesignRun) =>
              !(r.annotations?.length || r.blockouts?.length || r.bends?.length);
            if (!plain(host) || !plain(spur)) continue;
            const spurIn = atHead ? sp.slice(1).reverse() : sp.slice(0, -1);
            const headShort = headLen <= tailLen;
            const shortOut = headShort ? hp2.slice(0, j).reverse() : hp2.slice(j + 1);
            const long = headShort ? hp2.slice(j + 1) : hp2.slice(0, j).reverse();
            const pts: [number, number][] = [...spurIn, J, ...shortOut, ...shortOut.slice(0, -1).reverse(), J, ...long];
            const tipIndex = spurIn.length + shortOut.length;
            next = mapRun(next, host.id, (r) => {
              const polyline = { ...r.polyline, points: pts };
              delete polyline.segment_types;
              return { ...r, polyline };
            });
            next = placeAnnotation(next, host.id, 'doubleback', tipIndex);
            next = { ...next, runs: next.runs.filter((r) => r.id !== spur.id) };
            return { doc: next, spurId: spur.id, hostId: host.id, doubled: 'stub' as const, tip: pts[tipIndex] };
          }
          // Spur vertices walking away from the junction, foot excluded.
          const out = (atHead ? sp.slice(1) : sp.slice(0, -1).reverse());
          const path: [number, number][] = [...out, ...out.slice(0, -1).reverse(), J];
          for (let m = 0; m < path.length; m++) next = insertVertex(next, host.id, j, 0.5);
          for (let m = 0; m < path.length; m++) next = moveVertex(next, host.id, j + 1 + m, path[m][0], path[m][1]);
          next = placeAnnotation(next, host.id, 'doubleback', j + out.length);
          next = { ...next, runs: next.runs.filter((r) => r.id !== spur.id) };
          return { doc: next, spurId: spur.id, hostId: host.id, doubled: 'bar' as const, tip: out[out.length - 1] };
        }
      }
    }
  }
  return null;
}

/** Legs meeting at less than this are a hairpin, marked double-back. */
const HAIRPIN_APEX_DEG = 50;

export function makeNeonTubes(
  doc: DesignDoc,
  runIds: readonly string[],
  options: MakeNeonTubesOptions,
): MakeNeonTubesResult {
  const isTube = (r: DesignRun) => !r.is_channel_letter_face && r.kind !== 'jumper';
  const wanted = doc.runs.filter((r) => runIds.includes(r.id) && isTube(r)).map((r) => r.id);
  const result: MakeNeonTubesResult = {
    doc,
    runIds: [],
    welded: 0,
    loopsOpened: 0,
    endsPulledBack: 0,
    spursFolded: 0,
    electrodesPlaced: 0,
    doublebacksMarked: 0,
    riseTurnsMarked: 0,
    hiddenLinks: 0,
    notes: [],
    steps: [],
  };
  if (wanted.length === 0) return result;
  const mm = (v: number) => `${Math.round(v * 100) / 100} mm`;
  const at = (p: readonly [number, number]) => `(${Math.round(p[0] * 10) / 10}, ${Math.round(p[1] * 10) / 10})`;
  const log = (tool: string, runId: string | undefined, did: string, manual: string) => {
    result.steps.push({ source: MAKE_NEON_TUBES_SOURCE, tool, ...(runId ? { run_id: runId } : {}), did, manual });
  };

  const plan = planSingleTubes(doc, wanted, options.clearanceMM);
  result.welded += plan.merged;
  result.spursFolded += plan.doubled;
  for (const pl of plan.planned) {
    result.hiddenLinks += pl.links;
    if (pl.links > 0)
      log(
        'Pen + Mark blockout',
        pl.id,
        `Joined strokes ${pl.from.join(', ')} into one tube, ${pl.id}, with ${pl.links} hidden link${pl.links === 1 ? '' : 's'}: a straight piece of glass between two tips that is not part of the letter, blocked out so it stays dark. A link is used where it costs less glass than doubling back, and to tie a dot to its stem.`,
        `With the Pen, redraw the strokes as one path, clicking straight from one tip to the next where the link goes, and press Enter. Then "Mark blockout" and click the two ends of the link.`,
      );
    if (pl.doubled === 0 && pl.links > 0) continue;
    if (pl.doubled === 0)
      log(
        'Join touching runs',
        pl.id,
        `Welded strokes ${pl.from.join(', ')} end to end into one tube, ${pl.id}.`,
        `Select tool: Shift-click strokes ${pl.from.join(', ')}. In the sidebar, leave Gap at ${JOIN_TOUCH_DEFAULT_MM} mm and click "Join touching runs".`,
      );
    else
      log(
        'Pen (redraw)',
        pl.id,
        `Routed one tube, ${pl.id}, through strokes ${pl.from.join(', ')}. They cannot be drawn in one pass without lifting the pen, so the tube runs out along the shortest ${pl.doubled === 1 ? 'piece' : `${pl.doubled} pieces`} and doubles back behind ${pl.doubled === 1 ? 'it' : 'them'}; a doubled piece that would land on other glass stops ${mm(options.clearanceMM)} short. Marked each tip double-back.`,
        `There is no single tool for this. Note the end and junction points of the strokes from the rulers, delete them, then with Snap on use the Pen to click the whole path in order — when you reach the tip of a doubled piece, click back on the junction you came from and carry on — and press Enter. Then "Mark double-back" and click each doubled tip.`,
      );
  }
  const wantedAfterPlan = wanted.filter((id) => plan.doc.runs.some((r) => r.id === id));
  const welded = joinTouchingRuns(plan.doc, wantedAfterPlan);
  let next = welded.doc;
  result.welded += welded.joined;
  let ids = wantedAfterPlan.filter((id) => next.runs.some((r) => r.id === id));
  if (welded.joined > 0) {
    const gone = wantedAfterPlan.filter((id) => !ids.includes(id));
    log(
      'Join touching runs',
      undefined,
      `Welded ${welded.joined} joint${welded.joined === 1 ? '' : 's'} where stroke ends meet: ${wantedAfterPlan.length} strokes became ${ids.length} (${gone.join(', ')} merged into ${ids.join(', ')}).`,
      `Select tool: Shift-click the strokes of one letter (or drag a box around them). In the sidebar, leave Gap at ${JOIN_TOUCH_DEFAULT_MM} mm and click "Join touching runs".`,
    );
  }
  // Bars before ends: a spur folded into its host changes which tube ends
  // exist, so it has to happen before anything is pulled back or electroded.
  for (let guard = 0; guard < ids.length + 1; guard++) {
    const folded = foldSpurIntoHost(next, ids);
    if (!folded) break;
    const spur = next.runs.find((r) => r.id === folded.spurId)!;
    const sp = spur.polyline.points;
    next = folded.doc;
    ids = ids.filter((id) => id !== folded.spurId);
    result.spursFolded++;
    log(
      'Pen (redraw)',
      folded.hostId,
      folded.doubled === 'bar'
        ? `Folded bar ${folded.spurId} ${at(sp[0])}–${at(sp[sp.length - 1])} into ${folded.hostId} as an out-and-back leg: the tube runs out to the bar's tip, doubles back, and returns along the same line. Marked the tip double-back and removed ${folded.spurId}.`
        : `Joined ${folded.spurId} onto the side of ${folded.hostId} as one tube. Three arms meet where they touch, and the shortest is the piece of ${folded.hostId} ending at ${at(folded.tip)}, so the tube runs out to that tip, doubles back, and carries on. Marked the tip double-back and removed ${folded.spurId}.`,
      `There is no single tool for this. Note the corner points of ${folded.hostId} and the two ends of the bar from the rulers, delete both runs, then with Snap on use the Pen to click the whole path in order — along the tube to where the bar meets it, out to the bar's tip, back to the same meeting point, and on to the end — and press Enter. Then "Mark double-back" and click the bar's tip.`,
    );
  }
  result.runIds = ids;

  let keptElectrodes = 0;
  const hadElectrodesBefore = new Set(
    next.runs.filter((r) => ids.includes(r.id) && (r.electrodes ?? []).length > 0).map((r) => r.id),
  );
  let arcEnds = 0;
  for (const id of ids) {
    let run = next.runs.find((r) => r.id === id)!;
    const hadElectrodes = (run.electrodes ?? []).length > 0;
    let openedHere = false;

    if (run.polyline.closed || isGeometricLoop(run)) {
      if (hadElectrodes) {
        // The operator has already said where this loop's glass starts and
        // stops. Opening it somewhere else would overrule them.
        keptElectrodes++;
        continue;
      }
      const pts = run.polyline.points;
      let lowest = 0;
      for (let i = 1; i < pts.length; i++) if (pts[i][1] > pts[lowest][1]) lowest = i;
      next = breakOpen(next, id, lowest);
      openedHere = true;
      result.loopsOpened++;
      result.electrodesPlaced += 2;
      log(
        'Break/Move Opening',
        id,
        `Opened the closed loop ${id} at its lowest point ${at(pts[lowest])} and put an electrode on each of the two new ends.`,
        `Click "Break/Move Opening", then click the loop at the bottom, on the vertex nearest ${at(pts[lowest])}.`,
      );
      if (options.openingGapMM != null && options.openingGapMM > 0) {
        const gap = openEndGap(next, id, options.openingGapMM);
        next = gap.doc;
        if (!gap.applied) result.notes.push(`${id}: opened with the ends touching — ${gap.reason}`);
        else
          log(
            'Break/Move Opening (gap prompt)',
            id,
            `Trimmed both new ends of ${id} back equally so they sit ${mm(options.openingGapMM)} apart.`,
            `Answer OK when Break/Move Opening asks about the default gap. By hand: "Node edit", then drag each end vertex back along the tube until the two ends are ${mm(options.openingGapMM)} apart.`,
          );
      }
    } else {
      for (const end of ['tail', 'head'] as const) {
        run = next.runs.find((r) => r.id === id)!;
        if (runHasArcs(run)) {
          if (tJunctionPullBackMM(next, { ...run, polyline: { ...run.polyline, points: flatRunPoints(run) } }, end, options.clearanceMM) > 0) arcEnds++;
          continue;
        }
        const pull = tJunctionPullBackMM(next, run, end, options.clearanceMM);
        if (pull <= 0) continue;
        const trimmed = trimRunEnds(run, end === 'head' ? pull : 0, end === 'tail' ? pull : 0);
        if ('reason' in trimmed) continue;
        next = mapRun(next, id, () => trimmed.run);
        result.endsPulledBack++;
        log(
          'Node edit',
          id,
          `Pulled the ${end === 'head' ? 'first' : 'last'} end of ${id} back ${mm(pull)} along the tube so it clears the glass it was drawn touching by ${mm(options.clearanceMM)}.`,
          `"Node edit", click ${id}, then drag its ${end === 'head' ? 'first' : 'last'} end vertex back along the tube until it is ${mm(options.clearanceMM)} from the other glass (delete any vertices it passes).`,
        );
      }
      run = next.runs.find((r) => r.id === id)!;
      if (hadElectrodes) {
        keptElectrodes++;
      } else {
        const last = run.polyline.points.length - 1;
        next = mapRun(next, id, (r) => ({ ...r, electrodes: [{ point_index: 0 }, { point_index: last }] }));
        result.electrodesPlaced += 2;
        log(
          'Place electrode',
          id,
          `Put an electrode on each end of ${id}: ${at(run.polyline.points[0])} and ${at(run.polyline.points[last])}.`,
          `Select ${id}, click "Place electrode", then click on the tube just inside each end.`,
        );
      }
    }

    // End marks. A loop that was just opened ends in two double-backs side
    // by side (Blazek 'O', bends 2 and 3). Every other end is a rise turn:
    // one quarter turn away from the face, electrode straight back at the
    // wall (his 'P', 'E', 'T', 'H' ends). On an open run a live index is a
    // raw vertex index.
    run = next.runs.find((r) => r.id === id)!;
    if (run.polyline.closed) continue;
    // Only ends this call put an electrode on get marked. A run that came in
    // with electrodes is the operator's (or an earlier pass's) finished work.
    if (hadElectrodes) continue;
    const endKind = openedHere ? 'doubleback' : 'rise_turn';
    const last = run.polyline.points.length - 1;
    let markedHere = 0;
    for (const idx of [0, last]) {
      if (!(run.electrodes ?? []).some((e) => e.point_index === idx)) continue;
      const cur = next.runs.find((r) => r.id === id)!;
      if ((cur.annotations ?? []).some((a) => a.kind === endKind && a.live_index === idx)) continue;
      next = placeAnnotation(next, id, endKind, idx);
      if (endKind === 'doubleback') result.doublebacksMarked++;
      else result.riseTurnsMarked++;
      markedHere++;
    }
    if (markedHere > 0)
      log(
        endKind === 'doubleback' ? 'Mark double-back' : 'Mark rise turn',
        id,
        endKind === 'doubleback'
          ? `Marked ${markedHere === 2 ? 'both ends' : 'one end'} of ${id} double-back: each end folds behind the tube so the two folds sit side by side at the opening.`
          : `Marked ${markedHere === 2 ? 'both ends' : 'one end'} of ${id} as a rise turn: the end turns away from the face and the electrode points straight back at the wall.`,
        `Select ${id}, click "${endKind === 'doubleback' ? 'Mark double-back' : 'Mark rise turn'}", then click on the tube at each end.`,
      );
  }
  // Hairpin apexes. Blazek labels the points of 'A', 'M', 'N', 'V' and 'W'
  // "DB": a corner that sharp is bent as a double-back. The angle is ours —
  // his pages give none — set between those apexes (21°–42° in the default
  // font) and the corners of 'Z' (56°), which he calls a "Z bend".
  for (const id of ids) {
    if (hadElectrodesBefore.has(id)) continue;
    const run = next.runs.find((r) => r.id === id);
    if (!run || run.polyline.closed || runHasArcs(run)) continue;
    const pts = run.polyline.points;
    let apexes = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const la = segLenMM(pts[i - 1], pts[i]);
      const lb = segLenMM(pts[i], pts[i + 1]);
      // Legs shorter than a tube are curve samples, not the arms of a hairpin.
      if (la < options.clearanceMM || lb < options.clearanceMM) continue;
      const cos =
        ((pts[i - 1][0] - pts[i][0]) * (pts[i + 1][0] - pts[i][0]) + (pts[i - 1][1] - pts[i][1]) * (pts[i + 1][1] - pts[i][1])) /
        (la * lb);
      if (cos < Math.cos((HAIRPIN_APEX_DEG * Math.PI) / 180)) continue;
      const cur = next.runs.find((r) => r.id === id)!;
      if ((cur.annotations ?? []).some((a) => a.kind === 'doubleback' && a.live_index === i)) continue;
      next = placeAnnotation(next, id, 'doubleback', i);
      result.doublebacksMarked++;
      apexes++;
    }
    if (apexes > 0)
      log(
        'Mark double-back (apex)',
        id,
        `Marked ${apexes} hairpin ${apexes === 1 ? 'apex' : 'apexes'} of ${id} double-back: the two legs meet at less than ${HAIRPIN_APEX_DEG}°, which is bent as a double-back, not a plain corner.`,
        `Select ${id}, click "Mark double-back", then click each sharp point of the letter.`,
      );
  }
  if (keptElectrodes > 0) {
    result.notes.push(`${keptElectrodes} run${keptElectrodes === 1 ? ' already has' : 's already have'} electrodes and kept them`);
  }
  if (arcEnds > 0) {
    result.notes.push(`${arcEnds} end${arcEnds === 1 ? '' : 's'} on arc segments still touch other glass — pull back in node edit`);
  }
  const changed =
    result.welded + result.loopsOpened + result.endsPulledBack + result.spursFolded + result.electrodesPlaced +
      result.doublebacksMarked + result.riseTurnsMarked > 0;
  result.doc = changed ? { ...next, process_log: [...(doc.process_log ?? []), ...result.steps] } : doc;
  if (!changed) result.steps = [];
  return result;
}

/** The process log as a Markdown document, for export and for teaching. */
export function processLogToMarkdown(doc: DesignDoc, title: string): string {
  const steps = doc.process_log ?? [];
  const lines = [`# ${title}`, '', `${steps.length} step${steps.length === 1 ? '' : 's'} recorded by automated actions on this drawing. Each step says what was done and how to do the same thing by hand. Run names are as they were when the step ran.`, ''];
  steps.forEach((s, i) => {
    lines.push(`## ${i + 1}. ${s.tool}${s.run_id ? ` (${s.run_id})` : ''}`, '', `- Done by: ${s.source}`, `- What it did: ${s.did}`, `- By hand: ${s.manual}`, '');
  });
  return lines.join('\n');
}

// trimRunEnds cuts `headMM` of glass off the start of an OPEN run and
// `tailMM` off its end, measured along the tube, and returns the shortened
// run with everything that indexes its points carried across. It is the one
// place that knows how — openEndGap and makeNeonTubes both go through it.
//
// Declines (returning a reason, never a guess) when:
//   - 'arc'   — the glass being cut is an arc segment. A cut point is a
//               linear interpolation of p[i] -> p[i+1], i.e. of the CHORD; on
//               an arc that is up to a quarter of the chord off the tube
//               (same refusal, same reason, as insertDoubleback).
//   - 'short' — the two cuts would meet or cross.
//
// Field walk (CLAUDE.md → Recurring bug classes → 1). With the head cut on
// old segment a and the tail cut on old segment b, the new walk is
// [P, old a+1 .. old b, Q]:
//   - segment_types: new segment j is old segment a + j, so slice(a, b + 1).
//     Only line segments are shortened, so no arc changes shape or side.
//   - electrodes / annotations / bends: old vertex i maps to i - a, clamped
//     onto the new ends. One that sat on trimmed glass moves to the cut end —
//     which is where an end electrode belongs.
//   - blockouts: same remap; a span that sat wholly on trimmed glass has
//     nothing left to paint and is dropped.
//   - classification fields, id, colour, diameter: same run, untouched.
// Live indices are treated as raw vertex indices, which holds for every open
// run (runArcs walks the whole polyline).
function trimRunEnds(
  run: DesignRun,
  headMM: number,
  tailMM: number,
): { run: DesignRun } | { reason: 'arc' | 'short' } {
  const pts = run.polyline.points;
  const last = pts.length - 1;
  if (run.polyline.closed || last < 1) return { reason: 'short' };
  const cum: number[] = [0];
  for (let i = 0; i < last; i++) cum.push(cum[i] + segLenMM(pts[i], pts[i + 1]));
  const total = cum[last];
  if (headMM < 0 || tailMM < 0 || headMM + tailMM >= total) return { reason: 'short' };

  // at(d) — the point d mm along the walk and the segment it is on.
  const at = (d: number): { seg: number; p: [number, number] } => {
    let seg = 0;
    while (seg < last - 1 && cum[seg + 1] < d) seg++;
    const len = cum[seg + 1] - cum[seg];
    const t = len > 0 ? Math.max(0, Math.min(1, (d - cum[seg]) / len)) : 0;
    const p0 = pts[seg];
    const p1 = pts[seg + 1];
    return { seg, p: [p0[0] + t * (p1[0] - p0[0]), p0[1] + t * (p1[1] - p0[1])] };
  };
  const head = headMM > 0 ? at(headMM) : { seg: 0, p: pts[0] };
  const tail = tailMM > 0 ? at(total - tailMM) : { seg: last - 1, p: pts[last] };
  let a = head.seg;
  let b = tail.seg;
  if (headMM > 0) {
    for (let i = 0; i <= a; i++) if (isArcKind(segmentTypeAt(run, i))) return { reason: 'arc' };
  }
  if (tailMM > 0) {
    for (let i = b; i < last; i++) if (isArcKind(segmentTypeAt(run, i))) return { reason: 'arc' };
  }
  // A cut that lands on a vertex must not leave a zero-length segment beside
  // it: let that vertex BE the new end instead of a neighbour of it.
  if (segLenMM(head.p, pts[a + 1]) < COINCIDENT_MM) a += 1;
  if (segLenMM(tail.p, pts[b]) < COINCIDENT_MM) b -= 1;
  if (b < a) return { reason: 'short' };

  const newPts: [number, number][] = [head.p, ...pts.slice(a + 1, b + 1), tail.p];
  const newLast = newPts.length - 1;
  const remap = (i: number) => Math.max(0, Math.min(newLast, i - a));

  const polyline = { ...run.polyline, points: newPts, closed: false };
  if (run.polyline.segment_types) {
    const types: SegmentKind[] = [];
    for (let j = a; j <= b; j++) types.push(segmentTypeAt(run, j));
    polyline.segment_types = types;
  }
  const out: DesignRun = { ...run, polyline };
  if (run.electrodes) {
    out.electrodes = run.electrodes.map((e) => ({ ...e, point_index: remap(e.point_index) }));
  }
  if (run.annotations) {
    out.annotations = run.annotations.map((x) => ({ ...x, live_index: remap(x.live_index) }));
  }
  if (run.bends) {
    out.bends = run.bends.map((x) => ({ ...x, live_index: remap(x.live_index) }));
  }
  if (run.blockouts) {
    out.blockouts = run.blockouts
      .map((x) => ({
        was: x.start_live_index !== x.end_live_index,
        b: { ...x, start_live_index: remap(x.start_live_index), end_live_index: remap(x.end_live_index) },
      }))
      .filter((x) => !(x.was && x.b.start_live_index === x.b.end_live_index))
      .map((x) => x.b);
  }
  return { run: out };
}

// breakOpenMarks carries `src`'s marks onto breakOpen's output walk (Tier 3
// #181). The loop has m distinct vertices and breaks at loop vertex v; the
// output is open, walks loop vertex (v + j) % m at position j for j = 0..m,
// and position m is the duplicate of v. So:
//
//   loop vertex w             -> position (w - v) mod m   (0, never m)
//   loop segment s (s -> s+1) -> arrives at ((s - v) mod m) + 1, in 1..m
//
// `src` is the run as handed to breakOpen. Its own live walk (runArcs) can
// be the whole loop and CLOSED (no electrodes), part of it between two
// electrodes in either direction, or the open walk of a geometric loop whose
// last vertex m is a copy of vertex 0 — hence `% m` on every vertex. A walk
// step names a loop segment by its two ends: forward x -> x+1 is segment x,
// backward x -> x-1 is segment x-1.
//
// On a closed walk position 0 paints the closing segment only when the
// renderers do (blockoutSegments merges paint across the seam only when both
// ends of the walk are painted), so that is asked of blockoutSegments itself
// rather than re-derived.
function breakOpenMarks(
  src: DesignRun,
  m: number,
  v: number,
): Pick<DesignRun, 'blockouts' | 'annotations' | 'bends'> {
  if (!src.blockouts && !src.annotations && !src.bends) return {};
  const { live, liveClosed } = runArcs(src);
  const count = live.length;
  const loopV = (i: number) => i % m;
  const vertexTo = (w: number) => (loopV(w) - v + m) % m;
  const segmentArriving = (x: number, y: number) => {
    const a = loopV(x);
    const b = loopV(y);
    const s = (a + 1) % m === b ? a : b;
    return ((s - v + m) % m) + 1;
  };
  const first = live[0];
  const last = live[count - 1];
  const seamPainted = liveClosed && blockoutSegments(live, src.blockouts, true).some(
    (seg) => seg.isBlockout
      && seg.liveIndices.some((x, i) => i > 0 && seg.liveIndices[i - 1] === last && x === first),
  );
  return remapMarksThroughRotation(
    src,
    (p) => vertexTo(live[p]),
    (p) => (p === 0 ? segmentArriving(last, first) : segmentArriving(live[p - 1], live[p])),
    { count, closed: liveClosed, seamPainted, unresolved: 'drop' },
  );
}

// remapMarksThroughRotation carries a run's live-walk marks onto a rotated
// walk over the same vertices (Tier 3 #179). For moveOpening both its input
// and output are open runs, so on each side a live position IS a polyline
// index (runArcs walks the whole polyline). breakOpen (#181) passes `walk`
// and position-to-glass maps of its own; see breakOpenMarks.
//
//   vertexTo(k)  new position of old vertex k. Every vertex survives.
//   segmentTo(p) new position of the segment ARRIVING at old vertex p
//                (p >= 1), or null when that segment is no longer glass.
//
// Annotations and bends sit ON a vertex, so they move with vertexTo. A mark at
// the vertex that becomes the new start lands on index 0 — the same glass;
// a bend there now reads as a tube end because it is one.
//
// Blockouts paint SEGMENTS: position j paints the segment arriving at j
// (blockoutMaskPositions, the renderers' own rule). So each blockout is
// expanded into the positions it paints, each is moved, and the result is
// packed back into contiguous [start, end] spans — usually one, two when the
// new opening falls inside the span, none when the span painted only the
// segment that became the opening (it is dropped). Moving just the two stored
// endpoints is wrong both ways: it cannot split a span, and it ignores that
// the painted glass starts one vertex BEFORE start_live_index.
//
// A blockout that painted nothing before (only position 0, which paints
// nothing on an open walk) is carried verbatim: there is no glass to keep it
// on, and verbatim still paints nothing.
//
// Out-of-range annotation / bend indices are carried verbatim too — the
// renderers already skip them, and inventing a position would be a guess.
//
// `walk` describes the OLD live walk when it is not simply "the polyline,
// open" (breakOpen, Tier 3 #181): its length, whether it is closed (so a
// blockout span can wrap through the seam), whether the renderers paint the
// closing segment (then position 0 paints it too and segmentTo(0) must
// place it), and what to do with a mark that is not on it. moveOpening's
// walk keeps its length, so verbatim stays off the glass; breakOpen's
// output walk is LONGER than the old one, so a verbatim out-of-range index
// could land on glass it never named — those are dropped instead.
type MarkWalk = {
  count: number;
  closed: boolean;
  seamPainted: boolean;
  unresolved: 'carry' | 'drop';
};

function remapMarksThroughRotation(
  run: DesignRun,
  vertexTo: (k: number) => number,
  segmentTo: (p: number) => number | null,
  walk: MarkWalk = {
    count: run.polyline.points.length, closed: false, seamPainted: false, unresolved: 'carry',
  },
): Pick<DesignRun, 'blockouts' | 'annotations' | 'bends'> {
  const n = walk.count;
  const point = (k: number): number | null => {
    if (Number.isInteger(k) && k >= 0 && k < n) return vertexTo(k);
    return walk.unresolved === 'carry' ? k : null;
  };
  const out: Pick<DesignRun, 'blockouts' | 'annotations' | 'bends'> = {};
  if (run.annotations) {
    out.annotations = [];
    for (const a of run.annotations) {
      const k = point(a.live_index);
      if (k !== null) out.annotations.push({ ...a, live_index: k });
    }
  }
  if (run.bends) {
    out.bends = [];
    for (const b of run.bends) {
      const k = point(b.live_index);
      if (k !== null) out.bends.push({ ...b, live_index: k });
    }
  }
  if (run.blockouts) {
    const blockouts: Blockout[] = [];
    for (const b of run.blockouts) {
      const painted = blockoutMaskPositions(b, n, walk.closed)
        .filter((p) => p > 0 || walk.seamPainted);
      if (painted.length === 0) {
        blockouts.push(b);
        continue;
      }
      const moved = new Set<number>();
      for (const p of painted) {
        const q = segmentTo(p);
        if (q !== null) moved.add(q);
      }
      const sorted = [...moved].sort((x, y) => x - y);
      for (let i = 0; i < sorted.length;) {
        let j = i;
        while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
        blockouts.push({ ...b, start_live_index: sorted[i], end_live_index: sorted[j] });
        i = j + 1;
      }
    }
    out.blockouts = blockouts;
  }
  return out;
}

// moveOpening rotates an OPEN run's polyline so the live arc starts at
// a chosen vertex while preserving the underlying physical shape
// (Tier 3 #61 / NW #130). Used to re-position the electrode opening
// when the as-drawn opening lands somewhere awkward (over a logo,
// behind a column, in a corner the bender can't reach).
//
// The run must have exactly two electrodes; we walk the live arc from
// `electrodes[0].point_index` to `electrodes[1].point_index` in the
// current direction (defaultDirection picks the shorter arc when not
// set), then rotate the walk so it starts at `newStartVertexIndex`.
// The rotated walk becomes the new polyline; electrodes land at
// `[0, walked.length - 1]`.
//
// Blockouts, annotations and bends are stored as live-walk positions
// ("k hops in"), and on an open run the live walk IS the polyline — so
// rotating it changes which vertex is k hops in. Carrying those numbers
// over unchanged (as this op did until Tier 3 #179) keeps the index and
// moves the mark along the glass by however many vertices the opening
// moved. They are remapped through the rotation instead, by
// remapMarksThroughRotation below: every mark stays on the glass it was
// on. On a plain open run one segment of glass becomes the new opening,
// so paint on that one segment has nothing left to sit on and goes.
//
// A loop-shaped open run (isGeometricLoop) is special: it is the shape
// breakOpen produces, ending on a duplicate of its start so every loop
// segment is still glass. Rotating it as if its missing gap were the
// opening would strand the duplicate as a zero-length segment and turn
// a real segment into the gap. Instead its distinct vertices rotate and
// the new start is re-duplicated, preserving all glass.
//
// Throws if the run is closed, the run lacks exactly two electrodes,
// or the chosen vertex isn't on the existing live walk.
export function moveOpening(
  doc: DesignDoc,
  runId: string,
  newStartVertexIndex: number,
): DesignDoc {
  const run = doc.runs.find((r) => r.id === runId);
  if (!run) return doc;
  if (run.polyline.closed) {
    throw new OperationError('moveOpening: run is closed (use breakOpen first)');
  }
  const electrodes = run.electrodes ?? [];
  if (electrodes.length !== 2) {
    throw new OperationError(
      `moveOpening: run has ${electrodes.length} electrode(s); need exactly 2. `
        + 'This run is already open and its ends do not meet, so there is no '
        + 'loop to break either — place two electrodes first.',
    );
  }
  const pts = run.polyline.points;
  const n = pts.length;
  if (n < 2) {
    throw new OperationError('moveOpening: open polyline needs at least 2 vertices');
  }
  // breakOpen's duplicate-terminated walk: rotate it as a loop (#123).
  if (isGeometricLoop(run)) {
    if (newStartVertexIndex < 0 || newStartVertexIndex >= n) {
      throw new OperationError(
        `moveOpening: vertex ${newStartVertexIndex} not on live walk`,
      );
    }
    // The trailing duplicate is the same coordinate as vertex 0.
    const start = newStartVertexIndex === n - 1 ? 0 : newStartVertexIndex;
    const distinct = pts.slice(0, n - 1);
    const rotated = distinct.slice(start).concat(distinct.slice(0, start));
    const newPts = [...rotated, rotated[0]];
    // Rotate segment_types as a CLOSED loop of n-1 segments: new segment j
    // is old segment (start + j) mod (n-1). The old closing segment (last
    // distinct vertex back to the start) is real glass, so it keeps its type
    // rather than entering as a 'line'.
    let rotTypes: SegmentKind[] | undefined;
    if (run.polyline.segment_types) {
      rotTypes = [];
      for (let j = 0; j < n - 1; j++) {
        rotTypes.push(segmentTypeAt(run, (start + j) % (n - 1)));
      }
    }
    // Marks rotate the same way, as a loop of m = n-1 segments. Old vertex k
    // (the duplicate n-1 is vertex 0) is new (k - start) mod m; the segment
    // arriving at old vertex p is old loop segment p-1, which is new loop
    // segment (p-1-start) mod m and so arrives at new position that + 1 —
    // in 1..m, never 0, because the closing segment arrives at the duplicate.
    const m = n - 1;
    const marks = start === 0
      ? {}
      : remapMarksThroughRotation(
        run,
        (k) => ((k % m) - start + m) % m,
        (p) => ((p - 1 - start + m) % m) + 1,
      );
    return mapRun(doc, runId, (r) => {
      const polyline = { ...r.polyline, points: newPts };
      if (rotTypes) polyline.segment_types = rotTypes;
      return {
        ...r,
        polyline,
        electrodes: [{ point_index: 0 }, { point_index: newPts.length - 1 }],
        ...marks,
      };
    });
  }
  // For an OPEN run, runArcs walks the full polyline regardless of
  // electrode positions — direction is meaningful only for closed
  // loops where the live arc is the shorter of the two ways around.
  // The spec frames the walk as electrode[0] → electrode[1] but in
  // the open-run-from-breakOpen common case those are exactly [0, n-1],
  // making the walk identical to the full polyline. We mirror that
  // behaviour here. (If the operator hand-placed electrodes mid-
  // polyline on an open run before invoking moveOpening, they probably
  // meant for the rotation to align the polyline endpoints with the
  // new opening rather than the electrode pair — same end result.)
  const walked: number[] = [];
  for (let i = 0; i < n; i++) walked.push(i);
  const targetWalkPos = walked.indexOf(newStartVertexIndex);
  if (targetWalkPos < 0) {
    throw new OperationError(
      `moveOpening: vertex ${newStartVertexIndex} not on live walk`,
    );
  }
  // Rotate the walk so it starts at the user-clicked vertex. The
  // rotated walk becomes the new polyline order — last index is the
  // walk's prior end (where the second electrode used to be), now
  // bumped by one walk-step to the new opening's other side.
  const rotated = walked.slice(targetWalkPos).concat(walked.slice(0, targetWalkPos));
  const newPts: [number, number][] = rotated.map((i) => pts[i]);
  // segment_types rotates with the walk, for the same reason it does in
  // breakOpen: the point COUNT does not change, so the array stayed the right
  // length and nothing complained while every arc sat targetWalkPos segments
  // off the glass it describes.
  //
  // New segment j runs new vertex j -> j+1, i.e. old vertex (targetWalkPos+j)
  // % n -> (targetWalkPos+j+1) % n, i.e. old segment (targetWalkPos+j) % n.
  // The one exception is old index n-1, which is not a segment on an open run
  // — it is the OPENING, the gap between the polyline's last and first vertex.
  // Moving the opening turns that gap into drawn glass (and turns old segment
  // targetWalkPos-1 into the new gap), and the operator drew no curve across
  // it, so it enters as a line: Bug #17's rule that an edit straightens only
  // what it touches. segmentTypeAt already answers 'line' out of range; the
  // branch is here to say so out loud.
  let rotTypes: SegmentKind[] | undefined;
  if (run.polyline.segment_types) {
    rotTypes = [];
    for (let j = 0; j < n - 1; j++) {
      const from = (targetWalkPos + j) % n;
      rotTypes.push(from === n - 1 ? 'line' : segmentTypeAt(run, from));
    }
  }
  // Marks follow their glass. Old vertex k is new (k - targetWalkPos) mod n.
  // The segment arriving at old vertex p keeps arriving at that vertex's new
  // position — except p === targetWalkPos, whose arriving segment is the one
  // this op turns into the new opening: it is no longer glass, so there is
  // nothing for paint on it to stay on.
  const t = targetWalkPos;
  const marks = t === 0
    ? {}
    : remapMarksThroughRotation(
      run,
      (k) => (k - t + n) % n,
      (p) => (p === t ? null : (p - t + n) % n),
    );
  return mapRun(doc, runId, (r) => {
    const polyline = { ...r.polyline, points: newPts };
    if (rotTypes) polyline.segment_types = rotTypes;
    return {
      ...r,
      polyline,
      electrodes: [{ point_index: 0 }, { point_index: newPts.length - 1 }],
      ...marks,
    };
  });
}

// connectTubes creates a new "jumper" run that splices two existing
// primary runs together at chosen electrode positions (Tier 3 #60 /
// NW #125). In neon trade language a jumper is a short glass tube
// — Strattman Fig.11.3 (10–11 mm OD with a flared end) or Miller
// p.204–205 (16 mm OD glass-sleeved twisted lead-wire) — that
// carries the electrical path between two adjacent primary tubes
// whose physical ends sit close together.
//
// The new run is a 2-vertex polyline whose endpoints copy the world
// position of the source-run electrode anchors at the moment of
// connection. We deliberately copy world coords (rather than store
// "from-run electrode 0 → to-run electrode 1") so future shape edits
// to the source runs (reverseRun, simplifyRun, splitRun, electrode
// re-indexing) can't silently dangle the jumper endpoints. The price
// is that moving an electrode after the fact does NOT drag the
// jumper along — the operator deletes the jumper and re-issues
// connectTubes, same as on a paper drawing.
//
// V1 simplifications:
//   - 2-vertex jumpers only (multi-vertex routed jumpers deferred).
//   - No new electrodes on the jumper itself — it's wired, not open
//     glass between two electrodes of its own.
//   - kind = "jumper" so 2D / 3D / print pipelines branch on it.
//   - Inherits raceway_id when both source runs share one (Strattman
//     raceway grouping); otherwise empty (no spurious cross-grouping).
//   - Inherits no diameter override — the project tube spec applies.
//     `opts.diameter_mm_override` exists for future per-jumper UI;
//     when set, it lands on the new run's tube_diameter_mm.
//
// Throws OperationError when:
//   - fromRunId === toRunId (would self-jumper one run).
//   - either run id is unknown.
//   - the electrode index is out of bounds on its run.
export function connectTubes(
  doc: DesignDoc,
  fromRunId: string,
  fromElectrodeIdx: number,
  toRunId: string,
  toElectrodeIdx: number,
  opts?: { diameter_mm_override?: number },
): DesignDoc {
  if (fromRunId === toRunId) {
    throw new OperationError(
      'connectTubes: cannot create a jumper from a run to itself',
    );
  }
  const fromRun = doc.runs.find((r) => r.id === fromRunId);
  if (!fromRun) {
    throw new OperationError(`connectTubes: unknown fromRunId "${fromRunId}"`);
  }
  const toRun = doc.runs.find((r) => r.id === toRunId);
  if (!toRun) {
    throw new OperationError(`connectTubes: unknown toRunId "${toRunId}"`);
  }
  const fromElectrodes = fromRun.electrodes ?? [];
  if (fromElectrodeIdx < 0 || fromElectrodeIdx >= fromElectrodes.length) {
    throw new OperationError(
      `connectTubes: fromElectrodeIdx ${fromElectrodeIdx} out of range on run ${fromRunId}`,
    );
  }
  const toElectrodes = toRun.electrodes ?? [];
  if (toElectrodeIdx < 0 || toElectrodeIdx >= toElectrodes.length) {
    throw new OperationError(
      `connectTubes: toElectrodeIdx ${toElectrodeIdx} out of range on run ${toRunId}`,
    );
  }
  const fromAnchor = fromElectrodes[fromElectrodeIdx].point_index;
  const toAnchor = toElectrodes[toElectrodeIdx].point_index;
  const fromPts = fromRun.polyline.points;
  const toPts = toRun.polyline.points;
  if (fromAnchor < 0 || fromAnchor >= fromPts.length) {
    throw new OperationError(
      `connectTubes: from-electrode point_index ${fromAnchor} out of range on run ${fromRunId}`,
    );
  }
  if (toAnchor < 0 || toAnchor >= toPts.length) {
    throw new OperationError(
      `connectTubes: to-electrode point_index ${toAnchor} out of range on run ${toRunId}`,
    );
  }
  const fromPoint = fromPts[fromAnchor];
  const toPoint = toPts[toAnchor];
  const inheritsRaceway =
    !!fromRun.raceway_id &&
    fromRun.raceway_id !== '' &&
    fromRun.raceway_id === toRun.raceway_id;
  const newRun: DesignRun = {
    id: nextRunId(doc, 'j'),
    polyline: {
      points: [
        [fromPoint[0], fromPoint[1]],
        [toPoint[0], toPoint[1]],
      ],
      closed: false,
    },
    kind: 'jumper',
  };
  if (inheritsRaceway) newRun.raceway_id = fromRun.raceway_id;
  if (
    opts?.diameter_mm_override != null &&
    Number.isFinite(opts.diameter_mm_override) &&
    opts.diameter_mm_override > 0
  ) {
    newRun.tube_diameter_mm = opts.diameter_mm_override;
  }
  return { ...doc, runs: [...doc.runs, newRun] };
}

// insertVertexAt splices an EXISTING point into the run at segment
// `segmentIndex + 1` and reflows the segment_types / live-index bookkeeping.
// Shared by the chord-based `insertVertex` below and the arc-aware callers
// (splitRunAtSegmentT, the raceway seam prepass) that need the vertex placed
// on the glass rather than on a chord.
function insertVertexAt(
  doc: DesignDoc,
  runId: string,
  segmentIndex: number,
  point: [number, number],
): DesignDoc {
  return mapRun(doc, runId, (run) => {
    const pts = run.polyline.points;
    if (segmentIndex < 0 || segmentIndex >= pts.length - 1) return run;
    const nx = point[0];
    const ny = point[1];
    const k = segmentIndex;
    const newPts: [number, number][] = [
      ...pts.slice(0, k + 1),
      [nx, ny],
      ...pts.slice(k + 1),
    ];
    const shiftPoint = (i: number) => (i >= k + 1 ? i + 1 : i);
    const shiftLive = (i: number) => (i >= k + 1 ? i + 1 : i);

    // segment_types shifts with the points, exactly as insertDoubleback's
    // bigger splice does. Segment k becomes the two halves k and k+1 and
    // everything after slides up by one. Left as found the array was both the
    // WRONG LENGTH — internal/designdoc/types.go rejects that at unmarshal, so
    // the next save is a 400 and the operator loses the edit with no idea why
    // (Bug #17 defect B) — and mis-indexed, moving every later arc one segment
    // off the glass it describes.
    //
    // Both halves are 'line': the new vertex is placed by interpolating the
    // CHORD, so the cut segment's bow has nowhere to live. ARC_BULGE is fixed
    // at 0.5 and halving a bulge-0.5 arc needs bulge ~0.2361 on each half, so
    // there is no value of this field that draws the two halves of the curve
    // the operator drew. Straightening the ONE segment the vertex lands in is
    // the repo owner's decision (Bug #17); every other arc on the run keeps
    // its type, which is the whole difference from the old behaviour of
    // straightening all of them. Only rebuilt when an array already exists,
    // so a pre-#78 run doesn't grow one.
    const polyline = { ...run.polyline, points: newPts };
    if (run.polyline.segment_types) {
      polyline.segment_types = [
        ...run.polyline.segment_types.slice(0, k),
        'line' as SegmentKind,
        'line' as SegmentKind,
        ...run.polyline.segment_types.slice(k + 1),
      ];
    }

    return {
      ...run,
      polyline,
      electrodes: run.electrodes
        ? run.electrodes.map((e) => ({ ...e, point_index: shiftPoint(e.point_index) }))
        : run.electrodes,
      blockouts: run.blockouts
        ? run.blockouts.map((b) => ({
            start_live_index: shiftLive(b.start_live_index),
            end_live_index: shiftLive(b.end_live_index),
          }))
        : run.blockouts,
      annotations: run.annotations
        ? run.annotations.map((a) => ({ ...a, live_index: shiftLive(a.live_index) }))
        : run.annotations,
      bends: run.bends
        ? run.bends.map((b) => ({ live_index: shiftLive(b.live_index) }))
        : run.bends,
    };
  });
}

// insertVertex splices ONE new vertex into a polyline at the parametric
// position `t ∈ [0, 1]` along the chosen segment. The new vertex lands at
// index segmentIndex + 1; everything after shifts up by 1.
//
// The vertex is placed on the CHORD (the node editor feeds it a chord
// parameter, so this contract is fixed), which straightens the segment it
// lands in while every other arc keeps its type. It then delegates the
// splice/reflow to insertVertexAt, whose body is the shared bookkeeping walk.
//
// Index-shifting follows the same pattern as insertDoubleback's bigger
// 4-vertex splice — anchors strictly before the insertion stay put,
// anchors at or after the insertion bump by 1. live_index handling for
// blockouts/annotations/bends uses the same simplification: in the
// common open-run no-electrode case live_index === polyline index, so
// the bump is correct. Closed runs with two electrodes are an edge case
// the user is unlikely to hit while shaping a polyline (you'd shape
// before placing electrodes), but we still apply the live-index bump
// conservatively.
export function insertVertex(
  doc: DesignDoc,
  runId: string,
  segmentIndex: number,
  t: number,
): DesignDoc {
  const run = doc.runs.find((r) => r.id === runId);
  if (!run || segmentIndex < 0 || segmentIndex >= run.polyline.points.length - 1) {
    return mapRun(doc, runId, (r) => r);
  }
  const tt = Math.max(0, Math.min(1, t));
  const p1 = run.polyline.points[segmentIndex];
  const p2 = run.polyline.points[segmentIndex + 1];
  return insertVertexAt(doc, runId, segmentIndex, [
    p1[0] + tt * (p2[0] - p1[0]),
    p1[1] + tt * (p2[1] - p1[1]),
  ]);
}

// nextRunId returns one more than the highest `${prefix}${n}` on the doc,
// `r1` on a doc with none. Defaults to prefix "r". Independent of any
// existing runs that don't
// follow this scheme — non-matching ids (e.g. "text-1", "circle-2") are
// simply ignored when scanning, so this helper neither renames them nor
// lets them eat an integer slot.
//
// Used by splitRun (Tier 3 #25) to replace the old `<id>-a` / `<id>-b`
// suffix scheme. The flat numeric form prevents nesting on repeated
// splits (`<id>-a-a`, `<id>-a-b`, …) and keeps run ids legible.
export function nextRunId(doc: DesignDoc, prefix: string = 'r'): string {
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)$`);
  // Never fill gaps: a batch split would shuffle its ids back into the holes
  // it freed (#89). Deleting the top run lets its number be reused; gaps are
  // the cheaper trade. Do not "fix" this back to lowest-free.
  let max = 0;
  for (const r of doc.runs) {
    const m = re.exec(r.id);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > max) max = n;
    }
  }
  return `${prefix}${max + 1}`;
}

// renameLegacyRunIds rewrites every run id matching the pre-Tier-3-#25
// `<base>-a` / `<base>-b` (and deeper-nested `<base>-a-a` etc.) suffix
// scheme to the flat numeric `r<n>` form (Tier 3 #48 — opt-in
// migration of legacy split-run docs). Non-matching ids (e.g. plain
// `r1`, `text-1`, `circle-2`) are left alone so the migration is
// strictly additive — the caller can re-run it without further effect.
//
// Detection heuristic: an id ending in `-a` / `-b` (case-sensitive,
// only those two letters — chosen to match exactly what splitRun
// historically emitted, not arbitrary user-named runs that happen to
// end in "-a"). Repeated splits could nest as `-a-a` / `-a-b`; those
// also match (the suffix is checked, not the full id). The trade-off:
// we MIGHT rename a deliberately-`-a`-suffixed run a user crafted by
// hand, but the design-doc spec doesn't sanction custom run ids and
// the run-row UI just reads `run.id` — the migration's worst case is
// "the operator sees a different id label after the rename". We surface
// this in the button tooltip so it's not a surprise.
//
// Returns the same doc instance when no rename was needed (so React
// state doesn't churn for an already-migrated doc), otherwise returns
// a NEW doc with the rewritten runs array. Idempotent: a second call
// on the rewritten doc returns the same reference.
//
// References in the design doc that depend on run ids:
//   - Run.group_id refers to Group.id (NOT a run id) — untouched.
//   - Annotations / blockouts / bends index INTO their parent run by
//     live/point index — they don't carry the run id at all.
//   - Connect-tubes jumpers carry world-space coords (not run id refs).
// So the rewrite is run-id-only; no cross-field ripple.
const LEGACY_RUN_ID_RE = /-(a|b)(?:-(a|b))*$/;

export function renameLegacyRunIds(doc: DesignDoc): DesignDoc {
  // Cheap pre-scan: if no run id matches the legacy pattern, return the
  // same reference so callers can safely call this on every doc-load
  // without invalidating React memo / dirty-flag bookkeeping.
  let needsRename = false;
  for (const r of doc.runs) {
    if (LEGACY_RUN_ID_RE.test(r.id)) {
      needsRename = true;
      break;
    }
  }
  if (!needsRename) return doc;

  // Reserve all already-numeric `r<n>` slots so the rename can't
  // collide. We allocate fresh ids one-at-a-time, growing the reserved
  // set as we go so two legacy runs don't both claim the same number.
  const re = /^r(\d+)$/;
  const taken = new Set<number>();
  for (const r of doc.runs) {
    const m = re.exec(r.id);
    if (m) taken.add(parseInt(m[1], 10));
  }
  function takeNext(): string {
    let n = 1;
    while (taken.has(n)) n++;
    taken.add(n);
    return `r${n}`;
  }

  const nextRuns = doc.runs.map((r) => {
    if (!LEGACY_RUN_ID_RE.test(r.id)) return r;
    return { ...r, id: takeNext() };
  });
  return { ...doc, runs: nextRuns };
}

// splitRun splits one polyline into two new runs at a vertex. The vertex
// at `pointIndex` is duplicated so it appears as the last vertex of the
// first run AND the first vertex of the second run — that way joining
// them back together (see joinRuns) reverses the operation cleanly.
//
// Closed runs are forced open by the split: the first new run gets
// indices [0..pointIndex], the second gets [pointIndex..n-1], both open.
// Both new runs receive freshly allocated numeric ids from `nextRunId`
// (Tier 3 #25): the editor-internal convention "r1, r2, …", continuing
// from the lowest unused integer. The original id is dropped — repeated
// splits stay flat (no `<id>-a-a` / `<id>-a-b` nesting). Color,
// diameter override, notes are duplicated to both.
//
// Electrodes / blockouts / annotations / bends partition by their
// underlying anchor position relative to the split:
// - Electrodes pointing strictly before pointIndex stay on run-a.
// - Electrodes pointing strictly after pointIndex go to run-b with
//   point_index − pointIndex.
// - Electrodes exactly at pointIndex are ambiguous; V1 drops them with
//   a console.warn — realistic users will replace them.
// - Blockouts entirely on one side stay there; straddling blockouts
//   (Tier 3 #25) are split into two pieces, one on each new run, so
//   the user's intent survives. The split point itself is excluded
//   from both pieces — run-a's piece ends at `pointIndex - 1`, run-b's
//   starts at 0 (so the duplicated vertex isn't double-blocked-out).
//   A piece that collapses to length 0 is dropped on its own; the
//   surviving piece still posts.
// - Annotations / bends partition by live_index against the live arc;
//   for the common open-run no-electrode case live_index === polyline
//   index so the same partition applies.

// RunClassificationField enumerates the fields that say WHAT a run is — as
// opposed to where its glass goes.
//
// Every op that derives a run from another has to answer for each of them, and
// "carry it" is NOT always the right answer (Tier 3 #110): splitRun and
// joinRuns produce a run of the same nature as their input, neonize produces a
// different kind of object from its input. So the answers live in a Record per
// op rather than in an allow-list per call site. The Record is what makes this
// non-negotiable — add a sixth field to the union and TypeScript refuses to
// compile until every op has answered for it, which is exactly the drift that
// produced bug class 1 four times over.
type RunClassificationField =
  | 'is_channel_letter_face'
  | 'channel_letter_depth_mm'
  | 'raceway_id'
  | 'group_id'
  | 'kind';

type RunClassificationCarry = Readonly<Record<RunClassificationField, boolean>>;

// CARRY_SAME_NATURE — ops whose output is the same kind of object as their
// input. splitRun cuts one tube into two, joinRuns welds two into one; neither
// changes what the glass IS, so everything carries. This is the behaviour
// PR #140 (splitRun) and Bug #15 (joinRuns) each had to restore by hand.
const CARRY_SAME_NATURE: RunClassificationCarry = {
  is_channel_letter_face: true,
  channel_letter_depth_mm: true,
  raceway_id: true,
  group_id: true,
  kind: true,
};

// CARRY_NEONIZED — Tier 3 #110. neonize is the op where "carry everything" is
// the WRONG fix: it consumes a face OUTLINE and emits the tube paths that light
// it. Per-field calls, each a trade decision rather than a preference:
const CARRY_NEONIZED: RunClassificationCarry = {
  // NO. The emitted runs are glass, not sheet metal. BOTH return-strip paths in
  // internal/printpdf/render.go gate on IsChannelLetterFace — the per-run loop
  // directly, the shared-raceway one through groupByRaceway — so carrying this
  // would put a fabrication drawing for a part that does not exist into the
  // operator's printed stack. This is the one field where carrying actively
  // breaks output rather than merely being untidy.
  is_channel_letter_face: false,
  // NO. It describes how far the FACE projects; a tube has no return to fold.
  // Only runDepthMM reads it and only for face runs, so carrying it would be
  // inert today and quietly wrong the day something else does.
  channel_letter_depth_mm: false,
  // YES. Those tubes really do terminate at that raceway, and the box is sized
  // to reach every tagged run whether or not it is a face — see
  // RacewayMemberExtentMM (internal/designdoc/raceway.go) and racewayMembers
  // (internal/printpdf/racewaypage.go), whose non-face fallback exists for
  // exactly this shape of design. Safe because the strip pages need the face
  // flag as well, and that one does not carry.
  raceway_id: true,
  // YES. The offsets belong to the same logical letter as their source, and
  // neonize REPLACES that source: drop this and the group loses a member
  // instead of gaining two, silently ejecting the geometry the operator just
  // generated from the thing they are working on.
  group_id: true,
  // YES, on least-surprise. Neonizing a jumper is unusual, but if someone does
  // it, the result staying a jumper is more predictable than glass-sleeved lead
  // wire silently becoming live tube.
  kind: true,
};

// carryRunClassification stamps those fields onto a run derived from one or two
// existing runs, honouring the caller's `carry` Record. It mutates and returns
// `to`, which every caller has just built fresh.
//
// It exists because forgetting one of these by omission is now the fifth
// instance of CLAUDE.md's recurring bug class 1: splitRun (PR #140),
// reverseRun (Bug #11 / PR #149), joinRuns' private reversedRun copy (Bug #14
// / PR #152), joinRuns itself (Bug #15), and neonize (Tier 3 #110). Two of the
// five were in joinRuns. A longhand allow-list at each call site is what keeps
// failing — worse, both splitRun's and joinRuns' were written under a comment
// claiming to be complete — so the list lives here once and ops go through it.
//
// The fifth one is why `carry` exists rather than the list simply being
// unconditional. neonize's answer is a strict subset, and getting there by
// writing a sixth longhand allow-list next door is how this recurs a sixth
// time; see CARRY_NEONIZED above for which fields it declines and why.
//
// `b` is the second input of a MERGE (joinRuns). Its disagreement rules are
// trade decisions, not preferences:
//
//   is_channel_letter_face — true if EITHER side is true. A face joined to a
//     non-face is still face glass, and the expensive error is silent:
//     groupByRaceway (internal/printpdf/raceway.go) buckets only runs that
//     have IsChannelLetterFace AND a RacewayID, so a face that loses its flag
//     stops appearing on the combined return-strip page with no error at all —
//     the fabricator just never gets the pattern for the metal.
//   channel_letter_depth_mm — a's if set, else b's. When both are set and
//     disagree we take a's and warn: the operator picked two different metal
//     depths and needs to know one was dropped, not to discover it at the
//     brake.
//   raceway_id, group_id — a's if set, else b's. Inheriting a membership beats
//     ejecting the merged run from a raceway or a layer it was already in.
//   kind — a jumper joined to anything that is NOT a jumper produces a LIVE
//     TUBE. This is the one field where "inherit a" is actively wrong: a
//     jumper is glass-sleeved lead wire, so joining it to live glass makes the
//     union live, and calling the result a jumper would drop lit tube out of
//     the 3D render and the printed legend. Only jumper + jumper stays dark.
//
// `direction` is deliberately absent: it means something only on a closed run
// with two electrodes, and every run these ops mint is open (joinRuns' own
// self-join branch closes a run by spreading the original, not through here).
function carryRunClassification(
  to: DesignRun,
  a: DesignRun,
  b?: DesignRun,
  carry: RunClassificationCarry = CARRY_SAME_NATURE,
): DesignRun {
  if (carry.is_channel_letter_face && (a.is_channel_letter_face || b?.is_channel_letter_face)) {
    to.is_channel_letter_face = true;
  }
  if (carry.channel_letter_depth_mm) {
    const depth = a.channel_letter_depth_mm ?? b?.channel_letter_depth_mm;
    if (depth != null) to.channel_letter_depth_mm = depth;
    if (
      b
      && a.channel_letter_depth_mm != null
      && b.channel_letter_depth_mm != null
      && a.channel_letter_depth_mm !== b.channel_letter_depth_mm
    ) {
      console.warn(
        `joinRuns: channel_letter_depth_mm disagrees (${a.channel_letter_depth_mm} vs `
        + `${b.channel_letter_depth_mm}) — keeping ${a.channel_letter_depth_mm}`,
      );
    }
  }
  if (carry.raceway_id) {
    const raceway = a.raceway_id ?? b?.raceway_id;
    if (raceway != null) to.raceway_id = raceway;
  }
  if (carry.group_id) {
    const group = a.group_id ?? b?.group_id;
    if (group != null) to.group_id = group;
  }
  if (carry.kind) {
    const bothJumpers = b ? a.kind === 'jumper' && b.kind === 'jumper' : a.kind === 'jumper';
    if (bothJumpers) to.kind = 'jumper';
    else if (a.kind != null && a.kind !== 'jumper' && b == null) to.kind = a.kind;
  }
  return to;
}

// carryNeonizedClassification — the single-source variant neonize uses. Named
// rather than passing CARRY_NEONIZED inline at the call site so that "what does
// neonizing inherit" and "what does splitting inherit" are one grep apart, and
// so neither can be edited without the reader meeting the other.
function carryNeonizedClassification(to: DesignRun, src: DesignRun): DesignRun {
  return carryRunClassification(to, src, undefined, CARRY_NEONIZED);
}

export function splitRun(doc: DesignDoc, runId: string, pointIndex: number): DesignDoc {
  const run = doc.runs.find((r) => r.id === runId);
  if (!run) return doc;
  const pts = run.polyline.points;
  const n = pts.length;
  // Need at least 2 vertices on each side after splitting (so each new
  // run has at least 2 points). The split duplicates pointIndex, so
  // run-a gets pointIndex+1 points and run-b gets n-pointIndex points.
  if (pointIndex <= 0 || pointIndex >= n - 1) return doc;

  const aPts = pts.slice(0, pointIndex + 1);
  const bPts = pts.slice(pointIndex);

  // Allocate two fresh numeric ids. We compute both at once so the
  // second id doesn't collide with the first.
  const aId = nextRunId(doc);
  const bId = nextRunId({ ...doc, runs: [...doc.runs, { ...run, id: aId }] });

  // Partition electrodes by their polyline anchor.
  const aElectrodes: Electrode[] = [];
  const bElectrodes: Electrode[] = [];
  for (const e of run.electrodes ?? []) {
    if (e.point_index < pointIndex) {
      aElectrodes.push({ ...e, point_index: e.point_index });
    } else if (e.point_index > pointIndex) {
      bElectrodes.push({ ...e, point_index: e.point_index - pointIndex });
    } else {
      // Exactly at the split — ambiguous, drop with a warning.
      console.warn(
        `splitRun: electrode at split point ${pointIndex} on run ${run.id} dropped (ambiguous)`,
      );
    }
  }

  // Partition blockouts: live_index is treated as polyline index for the
  // common open-run no-electrode case (which is what splitRun is for).
  // Straddling blockouts are split into two pieces (Tier 3 #25) — one
  // on each new run — so the user's blockout intent survives the split.
  // The duplicated vertex at the split is excluded from both pieces:
  // run-a's piece ends at `pointIndex - 1` and run-b's piece starts at 0,
  // so the seam vertex isn't double-counted as blocked-out.
  const aBlockouts: Blockout[] = [];
  const bBlockouts: Blockout[] = [];
  for (const b of run.blockouts ?? []) {
    const s = b.start_live_index;
    const e = b.end_live_index;
    const lo = Math.min(s, e);
    const hi = Math.max(s, e);
    if (hi <= pointIndex) {
      aBlockouts.push({ start_live_index: s, end_live_index: e });
    } else if (lo >= pointIndex) {
      bBlockouts.push({
        start_live_index: s - pointIndex,
        end_live_index: e - pointIndex,
      });
    } else {
      // Straddles the split. Cut at the split point: run-a keeps
      // [lo, pointIndex - 1] and run-b gets [0, hi - pointIndex].
      // Either piece may collapse to a single index (length 1) which
      // is still a valid blockout; only an inverted pair is empty,
      // which can't happen given lo < pointIndex < hi.
      const aEnd = pointIndex - 1;
      const bEnd = hi - pointIndex;
      if (aEnd >= lo) {
        aBlockouts.push({ start_live_index: lo, end_live_index: aEnd });
      }
      if (bEnd >= 0) {
        bBlockouts.push({ start_live_index: 0, end_live_index: bEnd });
      }
    }
  }

  // Partition annotations and bends similarly. Annotations / bends at
  // exactly the split point go to run-a (the duplicated vertex is the
  // last vertex of run-a).
  const aAnnotations: Annotation[] = [];
  const bAnnotations: Annotation[] = [];
  for (const a of run.annotations ?? []) {
    if (a.live_index <= pointIndex) {
      aAnnotations.push({ ...a, live_index: a.live_index });
    } else {
      bAnnotations.push({ ...a, live_index: a.live_index - pointIndex });
    }
  }
  const aBends: Bend[] = [];
  const bBends: Bend[] = [];
  for (const b of run.bends ?? []) {
    if (b.live_index <= pointIndex) {
      aBends.push({ live_index: b.live_index });
    } else {
      bBends.push({ live_index: b.live_index - pointIndex });
    }
  }

  // segment_types travels with the segments it describes. Index i is the
  // segment LEAVING vertex i, so the head keeps [0, pointIndex) and the tail
  // takes the rest re-based to its own vertex 0. A CLOSED source loses its
  // closing segment along with the closing glass, so that entry is dropped
  // with it.
  //
  // Dropping the array — which is what this did until Bug #17 — straightened
  // EVERY arc on both pieces: a 2782mm curved run came back as two 1200mm
  // straights, 382mm of glass gone from the takeoff, the pattern and the DXF
  // in one click, with the validator reporting the shorter number as fact.
  //
  // Built through segmentTypeAt rather than by slicing, so the pieces come out
  // exactly `segmentCount` long even if the source array was short or long —
  // the Go decoder rejects a mismatch at unmarshal and that is a failed save,
  // not a rendering quirk. A source with no array does not grow one.
  const typesFor = (offset: number, count: number): SegmentKind[] | undefined => {
    if (!run.polyline.segment_types) return undefined;
    const out: SegmentKind[] = [];
    for (let j = 0; j < count; j++) out.push(segmentTypeAt(run, offset + j));
    return out;
  };
  const aTypes = typesFor(0, aPts.length - 1);
  const bTypes = typesFor(pointIndex, bPts.length - 1);

  function withMeta(
    id: string,
    points: [number, number][],
    segTypes: SegmentKind[] | undefined,
    electrodes: Electrode[],
    blockouts: Blockout[],
    annotations: Annotation[],
    bends: Bend[],
  ): DesignRun {
    const polyline: DesignRun['polyline'] = { points, closed: false };
    if (segTypes) polyline.segment_types = segTypes;
    const next: DesignRun = { id, polyline };
    if (run!.tube_diameter_mm != null) next.tube_diameter_mm = run!.tube_diameter_mm;
    if (run!.color != null) next.color = run!.color;
    if (run!.notes != null) next.notes = run!.notes;
    // Classification carries onto BOTH pieces. Cutting a tube changes where
    // the glass ends, not what it is: a channel-letter face split at the
    // raceway is still face glass, a jumper is still a jumper, and both halves
    // stay in the layer and on the raceway they were already on. PR #140 fixed
    // this by hand; the list now lives in carryRunClassification so joinRuns
    // and this share one copy of it (and of the reasoning).
    carryRunClassification(next, run!);
    if (electrodes.length > 0) next.electrodes = electrodes;
    if (blockouts.length > 0) next.blockouts = blockouts;
    if (annotations.length > 0) next.annotations = annotations;
    if (bends.length > 0) next.bends = bends;
    return next;
  }

  const aRun = withMeta(aId, aPts, aTypes, aElectrodes, aBlockouts, aAnnotations, aBends);
  const bRun = withMeta(bId, bPts, bTypes, bElectrodes, bBlockouts, bAnnotations, bBends);

  // Replace the original run in-place (preserves position in the run list)
  // with the two new runs.
  const idx = doc.runs.findIndex((r) => r.id === runId);
  const nextRuns = doc.runs.slice();
  nextRuns.splice(idx, 1, aRun, bRun);
  return { ...doc, runs: nextRuns };
}

// Tier 1 #128 — default search radius for "Join touching runs".
//
// Deliberately NOT `COINCIDENT_MM` (0.01). That number answers "are these the
// same weld", which is the right question once the operator has aimed at two
// specific endpoints by hand. This one answers "did the operator mean these to
// be one tube", asked of a whole selection at once, and font-derived or
// vectorized geometry lands near rather than on. A millimetre is under the
// glass diameter of the thinnest tube any of this ships with, so two ends
// inside it could not be separate tubes in the real world.
export const JOIN_TOUCH_DEFAULT_MM = 1.0;

export type JoinTouchingResult = {
  doc: DesignDoc;
  /** Welds performed. Each one removes exactly one run. */
  joined: number;
  runsBefore: number;
  runsAfter: number;
  /** Selected runs with no endpoints to offer. */
  skippedClosed: number;
};

type EndpointRef = { runId: string; endpoint: 'head' | 'tail'; x: number; y: number };

// joinTouchingRuns welds every pair of selected runs whose ENDPOINTS meet,
// folding them through `joinRuns` until nothing else touches (Tier 1 #128).
//
// The demo's complaint: typing "OPEN" at 200mm emits ten runs for four
// letters, and the only way to make them continuous tube was the two-click
// sidebar arm-then-pick flow, three steps per weld, behind a control that does
// not appear until you have already picked the node tool and a run.
//
// WHAT IT CANNOT DO, AND WHY THAT IS NOT A SHORTFALL. It welds END to END.
// "OPEN" goes from ten runs to five, and five is the floor: `E`'s middle bar
// and `P`'s bowl tail land partway ALONG another stroke, not on its endpoint.
// That is a T-junction — a physically different joint, made by welding a tube
// onto the side of another — and it needs a vertex inserted into the target
// first. Snapping a T onto a nearby endpoint to make the number look better
// would move glass the operator drew, so this refuses to.
//
// Self-joins are excluded too (only DISTINCT runs pair up). A run whose own
// ends meet is already one continuous tube; closing it into a loop is a
// topology change with its own gesture — `isGeometricLoop` and the node menu's
// "Break loop open here" (Tier 1 #127).
//
// DETERMINISM IS A REQUIREMENT, not a nicety: the same selection must weld the
// same way every time, or the same design comes off the bench differently on
// two afternoons. Each pass takes the CLOSEST touching pair, and ties break by
// document order — never by the order the operator happened to shift-click.
//
// Every fold goes through `joinRuns` itself. A private concatenation path here
// would be a fourth copy of the reverse-and-remap logic, and copies of it are
// what shipped Bug #14 and Bug #15 — twice, under comments claiming the field
// list was complete.
export function joinTouchingRuns(
  doc: DesignDoc,
  runIds: readonly string[],
  toleranceMM: number = JOIN_TOUCH_DEFAULT_MM,
): JoinTouchingResult {
  const wanted = new Set(runIds);
  const runsBefore = doc.runs.filter((r) => wanted.has(r.id)).length;
  const skippedClosed = doc.runs.filter((r) => wanted.has(r.id) && r.polyline.closed).length;
  // A tolerance of 0 is legitimate and means "exactly coincident only" —
  // font-derived geometry often is. A non-finite or negative one is a caller
  // bug, and welding glass on the strength of a NaN is worse than declining.
  if (!Number.isFinite(toleranceMM) || toleranceMM < 0) {
    return { doc, joined: 0, runsBefore, runsAfter: runsBefore, skippedClosed };
  }
  const tol = toleranceMM;

  // Pairs `joinRuns` declined. It signals refusal by returning the doc
  // unchanged rather than throwing, so without this the loop would re-pick the
  // same pair forever.
  const refused = new Set<string>();
  let joined = 0;

  for (;;) {
    // Endpoints in DOC order, which is what makes the tie-break stable.
    const ends: EndpointRef[] = [];
    for (const run of doc.runs) {
      if (!wanted.has(run.id) || run.polyline.closed) continue;
      const pts = run.polyline.points;
      if (pts.length < 2) continue;
      ends.push({ runId: run.id, endpoint: 'head', x: pts[0][0], y: pts[0][1] });
      ends.push({
        runId: run.id,
        endpoint: 'tail',
        x: pts[pts.length - 1][0],
        y: pts[pts.length - 1][1],
      });
    }

    let best: { a: EndpointRef; b: EndpointRef; d: number } | null = null;
    for (let i = 0; i < ends.length; i++) {
      for (let j = i + 1; j < ends.length; j++) {
        const a = ends[i];
        const b = ends[j];
        if (a.runId === b.runId) continue; // no self-joins — see above
        if (refused.has(`${a.runId}:${a.endpoint}|${b.runId}:${b.endpoint}`)) continue;
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (d > tol) continue;
        // Strict `<` keeps the first pair found — i.e. the doc-order one —
        // when two candidates are equidistant, which is the common case at a
        // corner where three strokes meet.
        if (!best || d < best.d) best = { a, b, d };
      }
    }
    if (!best) break;

    const next = joinRuns(doc, best.a.runId, best.a.endpoint, best.b.runId, best.b.endpoint);
    if (next === doc) {
      refused.add(`${best.a.runId}:${best.a.endpoint}|${best.b.runId}:${best.b.endpoint}`);
      continue;
    }
    // `joinRuns` keeps runA's id and drops runB, so runB leaves the selection.
    wanted.delete(best.b.runId);
    doc = next;
    joined++;
  }

  return {
    doc,
    joined,
    runsBefore,
    runsAfter: doc.runs.filter((r) => wanted.has(r.id)).length,
    skippedClosed,
  };
}

// ---------------------------------------------------------------------------
// Tier 2 #134 — join fragments back into runs, ALONG THE ARTWORK.
//
// The tracer splits a run at every junction, so a connected script comes back
// as ~50 fragments meeting in V-shaped wedges. A bender runs one tube through
// as much of a script as possible and splices only where necessary; until this
// op there was no way to say so.
//
// THE CONSTRAINT IS THE FEATURE, and it is worth being blunt about why. On
// Chachi's job a naive greedy join swept like this:
//
//     near     runs   glass    transformers   raceway
//     35 mm     15     80 ft        15        does not fit
//     90 mm      9     60 ft         9        FITS
//    120 mm      6     50 ft         6        FITS
//
// Every number improves. Fewer runs, less glass, fewer transformers, and the
// raceway/transformer conflict the validator found simply evaporates. All of
// it came from letting the tube leave the letterforms and cut diagonally
// across blank sign face — which is not a sign, it is a scribble. It was
// caught by rendering the runs in per-run colours and looking at them. NO
// NUMBER IN THE TAKEOFF SAYS IT, because a shortcut across the face really is
// shorter.
//
// So: the acceptance criterion here is emphatically NOT "fewest runs". A hop
// whose path leaves the artwork is refused, and the count of refusals is part
// of the result — an operator who cannot see what was declined cannot tell a
// tight design from a broken op. With the constraint on, the same sweep tops
// out at 12-14 runs and the raceway still does not fit. That is the honest
// answer, and defaults are NOT to be tuned until it fits.
//
// RELATIONSHIP TO #128. `joinTouchingRuns` welds ends that ALREADY MEET and
// refuses to invent travel; that is still the right first gesture and this op
// does not replace it. This one decides where a tube is ALLOWED TO TRAVEL to
// reach an end that meets nothing. Both fold through `joinRuns` — a private
// concatenation path here would be the fourth copy of the reverse-and-remap
// logic, and copies of it are what shipped Bug #14 and Bug #15.
//
// NOT AN AUTOMATIC PASS. It changes run count, glass and transformer count —
// fabrication cost. A pass that silently restructured a design would be the
// same class of error as the cheating join, one level up.
// ---------------------------------------------------------------------------

// Default reach for a hop. The tightest row of the sweep above, which is also
// the only one that did not cheat. Bigger values are the operator's call and
// the on-artwork test still has to pass at any of them.
export const JOIN_ALONG_NEAR_DEFAULT_MM = 35;

// A hop this op declined, kept so the UI can say what it refused and (later)
// draw it. Deduped by endpoint geometry, not by run id — see the memo below.
export type RefusedHop = {
  from: [number, number];
  to: [number, number];
  gapMM: number;
  /** Distance from the worst sample to the nearest glass. */
  worstOffsetMM: number;
  /** Where that sample was. */
  worstPoint: [number, number];
};

export type JoinAlongArtworkOptions = {
  /** Max endpoint separation considered for a hop. */
  nearMM?: number;
  /** Project tube spec diameter, for runs carrying no override. */
  projectDiameterMM?: number;
  /** Corridor half-width in tube diameters. Capped — see HOP_CORRIDOR_MAX_DIAMETERS. */
  corridorDiameters?: number;
  /** Sample spacing in tube diameters. */
  sampleDiameters?: number;
};

export type JoinAlongArtworkResult = {
  doc: DesignDoc;
  /** Welds performed. Each one removes exactly one run. */
  joined: number;
  /** Hops within reach that were declined because the path left the artwork. */
  refusedOffArtwork: number;
  /** The declined hops themselves, worst-offset first. */
  refused: RefusedHop[];
  /** Hops `joinRuns` itself declined (degenerate input); not an artwork call. */
  refusedByJoin: number;
  runsBefore: number;
  runsAfter: number;
  /** Selected runs with no ends to offer. */
  skippedClosed: number;
  /** The corridor actually applied, after the cap. For the UI to state. */
  corridorMM: number;
  /** The sample spacing actually applied. For the UI to state. */
  sampleMM: number;
};

// joinRunsAlongArtwork welds selected runs whose ends are within `nearMM` AND
// whose connecting hop stays on drawn glass, closest pair first, folding each
// through `joinRuns`.
//
// THE ARTWORK IS THE WHOLE DOC, not the selection. "Blank sign face" is a
// property of the design, not of what happens to be highlighted; a hop that
// runs along an unselected stroke is on the artwork by any reading a bender
// would accept, and scoping the corridor to the selection would refuse it for
// a reason that has nothing to do with glass.
//
// DETERMINISM, as in #128: each pass takes the closest eligible pair and ties
// break by document order, never by the order the operator shift-clicked.
export function joinRunsAlongArtwork(
  doc: DesignDoc,
  runIds: readonly string[],
  opts: JoinAlongArtworkOptions = {},
): JoinAlongArtworkResult {
  const wanted = new Set(runIds);
  const runsBefore = doc.runs.filter((r) => wanted.has(r.id)).length;
  const skippedClosed = doc.runs.filter((r) => wanted.has(r.id) && r.polyline.closed).length;

  // The corridor and the sampling are derived from the largest tube in the
  // selection: the corridor answers "could this glass be where the tube goes",
  // and the widest tube is the one that has to fit. One number for the whole
  // op rather than one per pair, because it is a number the operator reads off
  // the panel and has to be able to reason about.
  const selected = doc.runs.filter((r) => wanted.has(r.id));
  const baseDiameterMM = selected.reduce(
    (acc, r) => Math.max(acc, hopTubeDiameterMM(r, opts.projectDiameterMM)),
    0,
  ) || hopTubeDiameterMM(undefined, opts.projectDiameterMM);

  const corridorReq = opts.corridorDiameters !== undefined && opts.corridorDiameters > 0
    ? opts.corridorDiameters
    : HOP_CORRIDOR_DIAMETERS;
  // The cap is the whole reason this op can be trusted; see the constant.
  const corridorMM = Math.min(corridorReq, HOP_CORRIDOR_MAX_DIAMETERS) * baseDiameterMM;
  const sampleReq = opts.sampleDiameters !== undefined && opts.sampleDiameters > 0
    ? opts.sampleDiameters
    : HOP_SAMPLE_DIAMETERS;
  const sampleMM = sampleReq * baseDiameterMM;

  const nearMM = opts.nearMM !== undefined ? opts.nearMM : JOIN_ALONG_NEAR_DEFAULT_MM;
  const empty: JoinAlongArtworkResult = {
    doc,
    joined: 0,
    refusedOffArtwork: 0,
    refused: [],
    refusedByJoin: 0,
    runsBefore,
    runsAfter: runsBefore,
    skippedClosed,
    corridorMM,
    sampleMM,
  };
  // A reach of 0 is legitimate ("only ends that already coincide"). A negative
  // or non-finite one is a caller bug, and welding glass on a NaN is worse
  // than declining.
  if (!Number.isFinite(nearMM) || nearMM < 0) return empty;

  // Joining never moves a vertex — `joinRuns` concatenates point lists — so
  // the glass the corridor measures against is the same before and after every
  // weld. Build the flattened artwork ONCE.
  const artwork = artworkFromRuns(doc.runs);

  // The memo is keyed on ENDPOINT GEOMETRY, not on run ids. `joinRuns` keeps
  // runA's id for the merged run, so after one weld the id `a` names a
  // different pair of ends than it did — a run-id key would then suppress a
  // hop it never actually judged. The verdict depends only on the two points
  // and the (unchanging) artwork, so the geometric key is exactly right.
  const key = (p: readonly [number, number], q: readonly [number, number]) => {
    const a = `${p[0].toFixed(4)},${p[1].toFixed(4)}`;
    const b = `${q[0].toFixed(4)},${q[1].toFixed(4)}`;
    return a <= b ? `${a}|${b}` : `${b}|${a}`;
  };
  const judged = new Set<string>();
  const refused: RefusedHop[] = [];
  let refusedByJoin = 0;
  let joined = 0;

  for (;;) {
    // Endpoints in DOC order, which is what makes the tie-break stable.
    const ends: EndpointRef[] = [];
    for (const run of doc.runs) {
      if (!wanted.has(run.id) || run.polyline.closed) continue;
      const pts = run.polyline.points;
      if (pts.length < 2) continue;
      ends.push({ runId: run.id, endpoint: 'head', x: pts[0][0], y: pts[0][1] });
      ends.push({
        runId: run.id,
        endpoint: 'tail',
        x: pts[pts.length - 1][0],
        y: pts[pts.length - 1][1],
      });
    }

    let best: { a: EndpointRef; b: EndpointRef; d: number } | null = null;
    for (let i = 0; i < ends.length; i++) {
      for (let j = i + 1; j < ends.length; j++) {
        const a = ends[i];
        const b = ends[j];
        if (a.runId === b.runId) continue; // no self-joins — a loop is its own gesture
        if (judged.has(key([a.x, a.y], [b.x, b.y]))) continue;
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (d > nearMM) continue;
        // Strict `<` keeps the doc-order pair when two are equidistant.
        if (!best || d < best.d) best = { a, b, d };
      }
    }
    if (!best) break;

    const from: [number, number] = [best.a.x, best.a.y];
    const to: [number, number] = [best.b.x, best.b.y];
    const verdict = hopStaysOnArtwork(from, to, artwork, corridorMM, sampleMM);
    if (!verdict.onArtwork) {
      judged.add(key(from, to));
      refused.push({
        from,
        to,
        gapMM: verdict.gapMM,
        worstOffsetMM: verdict.worstOffsetMM,
        worstPoint: verdict.worstPoint,
      });
      continue;
    }

    const next = joinRuns(doc, best.a.runId, best.a.endpoint, best.b.runId, best.b.endpoint);
    if (next === doc) {
      // `joinRuns` signals refusal by returning the doc unchanged rather than
      // throwing, so without the memo the loop would re-pick this pair forever.
      judged.add(key(from, to));
      refusedByJoin++;
      continue;
    }
    // `joinRuns` keeps runA's id and drops runB, so runB leaves the selection.
    wanted.delete(best.b.runId);
    doc = next;
    joined++;
  }

  refused.sort((x, y) => y.worstOffsetMM - x.worstOffsetMM);
  return {
    doc,
    joined,
    refusedOffArtwork: refused.length,
    refused,
    refusedByJoin,
    runsBefore,
    runsAfter: doc.runs.filter((r) => wanted.has(r.id)).length,
    skippedClosed,
    corridorMM,
    sampleMM,
  };
}

// joinRuns merges two polylines into one. `endpointA` and `endpointB`
// are 'head' (first vertex) or 'tail' (last vertex) — which end of each
// run participates in the join. The implementation reverses one or both
// so the join is conceptually tail-to-head:
//
//   tail-to-head:  runA + runB                  (no reversal)
//   tail-to-tail:  runA + reverse(runB)
//   head-to-head:  reverse(runA) + runB
//   head-to-tail:  reverse(runA) + reverse(runB) === reverse(runB + runA)
//
// The duplicated vertex at the join (within 0.01mm) is dropped. The
// result inherits runA's metadata (color, diameter, notes). The two
// original runs are removed from doc.runs and replaced by the single
// joined run, which gets runA's id (preserves selection state).
//
// Self-join (runA === runB, head joined to its own tail) produces a
// closed run.
//
// Annotations / electrodes / blockouts / bends are transformed through
// the reversal + concatenation. The math is bug-prone — see tests.
//
// ARC HANDEDNESS — was a known limitation, resolved by Tier 3 #87. Any
// endpoint combination other than tail-to-head reverses an input, and `arcFor`
// bows to the LEFT of travel, so a reversal used to draw every arc mirrored
// about its (unchanged) chord. The reversal here is the shared `reversedRun`,
// which now flips each segment's stored side ('arc' <-> 'arc_r') as it remaps
// it, so the drawn curve stays put for ALL FOUR endpoint combinations. A
// tail-to-head join still reverses nothing at all.
export function joinRuns(
  doc: DesignDoc,
  runIdA: string,
  endpointA: 'head' | 'tail',
  runIdB: string,
  endpointB: 'head' | 'tail',
): DesignDoc {
  const runA = doc.runs.find((r) => r.id === runIdA);
  const runB = doc.runs.find((r) => r.id === runIdB);
  if (!runA || !runB) return doc;

  // Self-join: same run, opposite endpoints → close it into a loop.
  if (runIdA === runIdB) {
    if (endpointA === endpointB) return doc; // can't join an end to itself
    if (runA.polyline.closed) return doc; // already closed
    const polyline = { ...runA.polyline, closed: true };
    // Closing the loop ADDS a segment — segmentCount goes n-1 to n — and the
    // Go decoder rejects a segment_types array that isn't exactly that long,
    // so leaving it unextended turns every later save of this doc into a 400.
    // The new closing chord is glass nobody has curved yet, hence 'line'.
    if (runA.polyline.segment_types) {
      polyline.segment_types = [...runA.polyline.segment_types, 'line'];
    }
    const closed: DesignRun = { ...runA, polyline };
    return { ...doc, runs: doc.runs.map((r) => (r.id === runIdA ? closed : r)) };
  }

  // Pick the orientation that puts runA's tail next to runB's head. The
  // reversal is the shared `reversedRun` above — this used to be a private
  // copy that predated arc segments, and it had drifted into Bug #14: it
  // never moved segment_types, and it flipped blockout range endpoints
  // without swapping them, so a reversed range came back running end->start.
  const a = endpointA === 'tail' ? runA : reversedRun(runA);
  const b = endpointB === 'head' ? runB : reversedRun(runB);

  const aPts = a.polyline.points;
  const bPts = b.polyline.points;
  const aLast = aPts[aPts.length - 1];
  const bFirst = bPts[0];
  // Drop the duplicate vertex at the seam if the two endpoints match
  // within 0.01mm. The shift moves run-b's anchors back by 1.
  const seamDropped = aLast && bFirst
    && Math.hypot(aLast[0] - bFirst[0], aLast[1] - bFirst[1]) < 0.01;
  const bStartIdx = seamDropped ? 1 : 0;
  const aLen = aPts.length;
  const joinedPts: [number, number][] = [
    ...aPts,
    ...bPts.slice(bStartIdx),
  ];

  // segment_types for the merged run. Index i describes the segment LEAVING
  // vertex i, so the array reads: a's segments, the seam, then b's. Without
  // this the merged run had no array at all and every arc on BOTH inputs —
  // reversed or not — decayed to a straight chord. Build it only when one of
  // the inputs actually had one, so a pre-#78 pair still round-trips without
  // growing the key.
  let joinedTypes: SegmentKind[] | undefined;
  if (a.polyline.segment_types || b.polyline.segment_types) {
    joinedTypes = [];
    for (let j = 0; j < joinedPts.length - 1; j++) {
      if (j < aLen - 1) {
        joinedTypes.push(segmentTypeAt(a, j));
      } else if (!seamDropped && j === aLen - 1) {
        // The endpoints didn't coincide, so this segment is a brand-new
        // bridging chord between them — nobody has curved it.
        joinedTypes.push('line');
      } else {
        joinedTypes.push(segmentTypeAt(b, j - aLen + bStartIdx));
      }
    }
  }

  // Anchor remap for run-b: each polyline-index anchor i (0..n-1) lands
  // at aLen + (i - bStartIdx) in the joined polyline. Indices below
  // bStartIdx are at the dropped duplicate — fold them onto the seam
  // (aLen - 1, the last vertex of run-a, which is the same physical point).
  const remapB = (i: number) => {
    if (i < bStartIdx) return aLen - 1;
    return aLen + (i - bStartIdx);
  };

  // Blockouts, annotations and bends are positions along the LIVE walk, not
  // raw vertices. The merged run is always open, so ITS live walk is its
  // polyline and a live position there is a vertex index — but an input's
  // walk need not be, so resolve each position through the vertex it names
  // before remapping. On the open runs the join tool offers, both maps are
  // the identity; they stop being one as soon as a closed two-electrode run
  // reaches here, which is where treating the two spaces as interchangeable
  // silently went wrong.
  const aLive = runArcs(a).live;
  const bLive = runArcs(b).live;
  const at = (walk: number[], k: number) =>
    walk[Math.min(Math.max(k, 0), walk.length - 1)] ?? 0;
  const liveA = (k: number) => at(aLive, k);
  const liveB = (k: number) => remapB(at(bLive, k));

  const electrodes: Electrode[] = [
    ...(a.electrodes ?? []),
    ...((b.electrodes ?? []).map((e) => ({ ...e, point_index: remapB(e.point_index) }))),
  ];
  const blockouts: Blockout[] = [
    ...((a.blockouts ?? []).map((bo) => ({
      start_live_index: liveA(bo.start_live_index),
      end_live_index: liveA(bo.end_live_index),
    }))),
    ...((b.blockouts ?? []).map((bo) => ({
      start_live_index: liveB(bo.start_live_index),
      end_live_index: liveB(bo.end_live_index),
    }))),
  ];
  const annotations: Annotation[] = [
    ...((a.annotations ?? []).map((an) => ({ ...an, live_index: liveA(an.live_index) }))),
    ...((b.annotations ?? []).map((an) => ({ ...an, live_index: liveB(an.live_index) }))),
  ];
  const bends: Bend[] = [
    ...((a.bends ?? []).map((bn) => ({ live_index: liveA(bn.live_index) }))),
    ...((b.bends ?? []).map((bn) => ({ live_index: liveB(bn.live_index) }))),
  ];

  // Presentation (color, diameter, notes) inherits runA's, along with its id.
  const joined: DesignRun = {
    id: runA.id,
    polyline: { points: joinedPts, closed: false },
  };
  if (joinedTypes) joined.polyline.segment_types = joinedTypes;
  if (runA.tube_diameter_mm != null) joined.tube_diameter_mm = runA.tube_diameter_mm;
  if (runA.color != null) joined.color = runA.color;
  if (runA.notes != null) joined.notes = runA.notes;
  // Classification is a MERGE, not an inheritance, and it used to be missing
  // entirely (Bug #15) — the five fields it covers are what make a merged
  // channel-letter face keep its return-strip page, its raceway and its layer.
  // The A-vs-B rules, including the counter-intuitive jumper one, are stated
  // once at carryRunClassification. Feed it the ORIENTED runs `a`/`b` rather
  // than runA/runB: reversedRun spreads the whole run so the fields are on
  // both, and using the oriented pair keeps "A" meaning the same run the rest
  // of this function calls A.
  carryRunClassification(joined, a, b);
  if (electrodes.length > 0) joined.electrodes = electrodes;
  if (blockouts.length > 0) joined.blockouts = blockouts;
  if (annotations.length > 0) joined.annotations = annotations;
  if (bends.length > 0) joined.bends = bends;

  // Replace runA in place with the joined run; remove runB.
  const idxA = doc.runs.findIndex((r) => r.id === runIdA);
  const nextRuns = doc.runs
    .slice(0, idxA)
    .concat(joined)
    .concat(doc.runs.slice(idxA + 1).filter((r) => r.id !== runIdB));
  return { ...doc, runs: nextRuns };
}

// insertDoubleback splices a hairpin (180° U-turn) into a polyline at the
// chosen segment. The U-shape is formed by 4 new vertices A, B, C, D
// inserted between the segment's existing endpoints p1 and p2:
//
//   p1 --A         D-- p2
//        |         |
//        B---------C
//
// where AB and CD are perpendicular drops of `depthMM` (default
// 1.5 × tube ø, per Strattman's "straight-drop combination bend") and BC
// is the U's mouth of `gapMM` (default 1.0 × tube ø — wide enough that
// the two legs don't visually fuse, narrow enough to read as one bend).
//
// `t ∈ [0, 1]` picks the position along the chosen segment where the
// hairpin gets centered (at t the segment splits into a "before A" leg
// and an "after D" leg of equal-ish length given the gap).
//
// `side` controls which side of the path the U drops on. `'left'`
// (default) is the 90°-counter-clockwise side of the forward direction.
// `'right'` is the mirror — useful when the natural orientation would
// have the hairpin overlap an adjacent run.
//
// Index-shifting is the bug-prone bit: the polyline grows by 4 vertices,
// so every electrode (`point_index`), and live-arc-indexed annotation /
// blockout / bend whose underlying polyline anchor sits at or after the
// insertion gets bumped up by 4. Anchors strictly before the insertion
// stay put. Live-arc index handling: if the run has zero electrodes, the
// live-arc index equals the polyline index, so the same shift applies.
// With electrodes the live arc is a sub-walk; we recompute live indices
// by re-running runArcs after the insertion would over-engineer this V1
// — instead we shift live indices by 4 if the equivalent polyline anchor
// is at or after the insertion point. For the (segmentIndex+1) anchor,
// "at or after" is true, so the 4-vertex bump is correct in the common
// open-run, no-electrode case. Closed runs and live-arc subwalks are
// handled by mapping the live index through the existing live[] table
// pre-insertion.
export function insertDoubleback(
  doc: DesignDoc,
  runId: string,
  segmentIndex: number,
  t: number,
  depthMM?: number,
  gapMM?: number,
  side: 'left' | 'right' = 'left',
): DesignDoc {
  return mapRun(doc, runId, (run) => {
    const pts = run.polyline.points;
    if (segmentIndex < 0 || segmentIndex >= pts.length - 1) return run;
    // An ARC segment is refused rather than served wrong. Every coordinate
    // below is a linear interpolation of p1 -> p2, i.e. of the CHORD, so on a
    // bowed segment the U-bend would be planted up to a quarter of the chord
    // off the actual glass — a hairpin the bender cannot make. Placing it on
    // the flattened curve needs the hairpin to know its own arc-length
    // position; that is a real change, filed rather than guessed at here.
    if (isArcKind(segmentTypeAt(run, segmentIndex))) return run;
    const tt = Math.max(0, Math.min(1, t));
    const p1 = pts[segmentIndex];
    const p2 = pts[segmentIndex + 1];
    const segLen = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    if (!(segLen > 0)) return run;

    const tubeDiam = run.tube_diameter_mm ?? 10;
    const depth = depthMM != null && depthMM > 0 ? depthMM : 1.5 * tubeDiam;
    const gap = gapMM != null && gapMM > 0 ? gapMM : 1.0 * tubeDiam;

    // Forward unit vector along the segment.
    const fx = (p2[0] - p1[0]) / segLen;
    const fy = (p2[1] - p1[1]) / segLen;
    // Side-direction unit vector (90° CCW for 'left', CW for 'right').
    const sx = side === 'left' ? -fy : fy;
    const sy = side === 'left' ? fx : -fx;

    // Insertion point.
    const pix = p1[0] + tt * (p2[0] - p1[0]);
    const piy = p1[1] + tt * (p2[1] - p1[1]);

    // A: half-gap back from insertion along forward.
    const ax = pix - 0.5 * gap * fx;
    const ay = piy - 0.5 * gap * fy;
    // B: drop depth perpendicular from A.
    const bx = ax + depth * sx;
    const by = ay + depth * sy;
    // C: gap forward from B (so BC is parallel to AD and to the segment).
    const cx = bx + gap * fx;
    const cy = by + gap * fy;
    // D: rise depth back to the segment line.
    const dx = cx - depth * sx;
    const dy = cy - depth * sy;

    // Splice the 4 new vertices between p1 (segmentIndex) and p2
    // (segmentIndex + 1). New indices: A=k+1, B=k+2, C=k+3, D=k+4 where
    // k = segmentIndex. The original p2 ends up at k+5 (was k+1).
    const k = segmentIndex;
    const newPts: [number, number][] = [
      ...pts.slice(0, k + 1),
      [ax, ay],
      [bx, by],
      [cx, cy],
      [dx, dy],
      ...pts.slice(k + 1),
    ];

    // Shift point-index references on annotations that anchor by polyline
    // index (electrodes). Anything pointing at an index >= k+1 must move
    // up by 4.
    const SHIFT = 4;
    const shiftPoint = (i: number) => (i >= k + 1 ? i + SHIFT : i);
    const shiftLive = (i: number) => (i >= k + 1 ? i + SHIFT : i);

    // segment_types shifts with the points. Segment k becomes the five
    // straights p1-A-B-C-D-p2, and everything after it slides up by 4. Left
    // unshifted the array was both the wrong length — which the Go decoder
    // rejects outright, turning the next save into a 400 — and mis-indexed,
    // moving every later arc four segments off the glass it describes. Only
    // rebuilt when an array already exists, so a pre-#78 run doesn't grow one.
    const polyline = { ...run.polyline, points: newPts };
    if (run.polyline.segment_types) {
      const before = run.polyline.segment_types.slice(0, k);
      const after = run.polyline.segment_types.slice(k + 1);
      polyline.segment_types = [
        ...before,
        'line', 'line', 'line', 'line', 'line',
        ...after,
      ];
    }

    return {
      ...run,
      polyline,
      electrodes: run.electrodes
        ? run.electrodes.map((e) => ({ ...e, point_index: shiftPoint(e.point_index) }))
        : run.electrodes,
      blockouts: run.blockouts
        ? run.blockouts.map((b) => ({
            start_live_index: shiftLive(b.start_live_index),
            end_live_index: shiftLive(b.end_live_index),
          }))
        : run.blockouts,
      annotations: run.annotations
        ? run.annotations.map((a) => ({ ...a, live_index: shiftLive(a.live_index) }))
        : run.annotations,
      bends: run.bends
        ? run.bends.map((b) => ({ live_index: shiftLive(b.live_index) }))
        : run.bends,
    };
  });
}

// hasHairpinNearEndpoint — idempotency probe for autoDoublebackAllTerminations
// (Tier 2 #72). Detects the 4-vertex U-bend signature that insertDoubleback
// emits within ~tubeDiameter of a chosen polyline endpoint.
//
// The signature insertDoubleback produces (for a hairpin at segment 0,
// t≈0, the head case):
//   endpoint -- A         D -- ...
//                |         |
//                B---------C
// where:
//   - A is just past `endpoint` along the segment forward dir, distance ~= 0.5*gap
//   - B is `depth` perpendicular off A
//   - C is `gap` forward from B (parallel to AD)
//   - D is `depth` back toward the segment line, on the same side as the
//     original forward path.
//
// We probe by checking, on the interior side of the endpoint, whether
// the four vertices nearest the endpoint look like the U. The
// tolerance band is generous (matches the spec's "~tubeDiameter") so the
// detector trips on user-placed hairpins of slightly different
// proportions too — we err toward "skip" rather than "stack a second
// U-bend onto an existing one".
//
// `side` selects which end we're probing:
//   - 'head'  → endpoint is at point_index 0; vertices 1..4 carry the U.
//   - 'tail'  → endpoint is at the last vertex; vertices n-2..n-5 carry the U.
//
// Returns true if a hairpin-shaped neighborhood exists within
// `~2*tubeDiameter` of the endpoint. False if the path doesn't bend
// back close to the endpoint within that range.
function hasHairpinNearEndpoint(
  pts: readonly [number, number][],
  side: 'head' | 'tail',
  tubeDiameter: number,
): boolean {
  const n = pts.length;
  // Need at least 6 vertices total to host a 4-vertex hairpin inset from
  // the endpoint (endpoint + 4 hairpin + 1 continuation).
  if (n < 6) return false;
  // Walk the 4 candidate U vertices from the endpoint inward.
  const u: [number, number][] = side === 'head'
    ? [pts[1], pts[2], pts[3], pts[4]]
    : [pts[n - 2], pts[n - 3], pts[n - 4], pts[n - 5]];
  // After insertDoubleback at t close to the endpoint: the U has its
  // mouth on the segment line (A and D close to the line), with B and C
  // perpendicular. We detect this geometrically: |A-B| ≈ depth ≈
  // |D-C|, |A-D| ≈ gap, and BC parallel to AD.
  const [A, B, C, D] = u;
  const AB = Math.hypot(B[0] - A[0], B[1] - A[1]);
  const DC = Math.hypot(C[0] - D[0], C[1] - D[1]);
  const AD = Math.hypot(D[0] - A[0], D[1] - A[1]);
  const BC = Math.hypot(C[0] - B[0], C[1] - B[1]);
  // Sanity guards: every leg must be non-degenerate.
  if (AB < 1e-6 || DC < 1e-6 || AD < 1e-6 || BC < 1e-6) return false;
  // Generous shape tolerance (~tube diameter as a slack band). The
  // canonical defaults are depth=1.5*ø and gap=1.0*ø, but operators may
  // have hand-tuned either, so we accept a wide window: depth in
  // [0.5*ø, 4*ø] and gap in [0.25*ø, 4*ø].
  const minDepth = 0.5 * tubeDiameter;
  const maxDepth = 4.0 * tubeDiameter;
  const minGap = 0.25 * tubeDiameter;
  const maxGap = 4.0 * tubeDiameter;
  if (AB < minDepth || AB > maxDepth) return false;
  if (DC < minDepth || DC > maxDepth) return false;
  if (AD < minGap || AD > maxGap) return false;
  if (BC < minGap || BC > maxGap) return false;
  // The mouth (AD) and the floor (BC) should be roughly parallel and
  // similar in length — the U should be roughly rectangular.
  if (Math.abs(AD - BC) > tubeDiameter) return false;
  // AB and DC (the two legs) should be roughly parallel and equal-ish.
  if (Math.abs(AB - DC) > tubeDiameter) return false;
  // The whole U should sit within ~2*tubeDiameter of the endpoint along
  // the path — guard against false-positives where a U-bend exists deep
  // inside the run far from the chosen termination.
  const endpoint = side === 'head' ? pts[0] : pts[n - 1];
  for (const p of u) {
    const d = Math.hypot(p[0] - endpoint[0], p[1] - endpoint[1]);
    if (d > 4 * tubeDiameter) return false;
  }
  return true;
}

// autoDoublebackAllTerminations — bulk-applies insertDoubleback to every
// open-run electrode termination on the doc (Tier 2 #72). For a 12-letter
// channel-letter sign with 24 electrodes, this is one click instead of
// 24. The wrapped op (insertDoubleback) is unchanged; this just sweeps
// over every applicable target and accumulates the result into a single
// returned Doc so editDoc() collapses the whole batch into one undo
// step (no per-iteration setDoc / setDirty churn).
//
// "Termination" = an electrode anchored at a polyline endpoint of an
// OPEN run. Closed runs (no endpoints; the "live arc" is the chosen
// half of the loop and the electrodes sit mid-walk) are skipped; users
// can still doubleback closed-run electrodes via the per-electrode
// tool. Electrodes placed mid-polyline on an open run (rare; usually
// only if the operator hand-placed them) are also skipped because
// "termination" implies "endpoint of the open arc."
//
// Idempotency: for each candidate termination, hasHairpinNearEndpoint
// probes the nearby 4 vertices for the U-bend signature; if one
// already exists within ~tubeDiameter of the endpoint, the termination
// is skipped. Re-running the op on an already-doublebacked doc is a
// no-op (returns the same Doc reference so editDoc's structural-equal
// guard prevents a spurious undo entry).
//
// Index discipline: insertDoubleback grows the polyline by 4 vertices
// and shifts every anchor at or after the insertion. We always process
// the tail termination BEFORE the head when both apply, so the head
// insertion (at segment 0) doesn't shift the tail's segment index out
// from under us. Within a single run we re-derive segment indices off
// the working run between insertions.
//
// Returns the new Doc plus a `count` of doublebacks added; the editor
// uses the count to drive its toast / status-line confirmation
// ("Added N doublebacks across M runs"). Callers that only need the
// Doc can ignore the second field.
export type AutoDoublebackOptions = {
  depthMM?: number;
  gapMM?: number;
};

export type AutoDoublebackResult = {
  doc: DesignDoc;
  added: number;
  skipped: number;
};

export function autoDoublebackAllTerminations(
  doc: DesignDoc,
  opts: AutoDoublebackOptions = {},
): AutoDoublebackResult {
  let next = doc;
  let added = 0;
  let skipped = 0;
  // Iterate by run id (not by index) so we can re-read the run off the
  // working doc between insertions — insertDoubleback grows the
  // polyline so any pre-computed segmentIndex would drift.
  for (const original of doc.runs) {
    const runId = original.id;
    // Re-find the run on the working doc (point indices and polyline
    // length may have shifted from a sibling op above).
    let workingRun = next.runs.find((r) => r.id === runId);
    if (!workingRun) continue;
    // Only open runs have terminations; closed runs without endpoints
    // are skipped silently.
    if (workingRun.polyline.closed) continue;
    const electrodes = workingRun.electrodes ?? [];
    if (electrodes.length === 0) continue;
    const tubeDiam = workingRun.tube_diameter_mm ?? 10;
    // Process tail-side terminations BEFORE head-side ones within a
    // single run. Otherwise inserting at the head shifts every
    // downstream index (including the tail's segment index) by 4.
    // Building the work list with tail entries first guarantees the
    // tail's segment index is correct at the moment we apply it.
    type Termination = { side: 'head' | 'tail'; segmentIndex: number; t: number };
    const work: Termination[] = [];
    // Detect head/tail terminations by electrode point_index on the
    // CURRENT working run.
    const headElec = electrodes.some((e) => e.point_index === 0);
    const lastIdx = workingRun.polyline.points.length - 1;
    const tailElec = electrodes.some((e) => e.point_index === lastIdx);
    if (tailElec) {
      // Insert at the last segment, near its tail endpoint.
      work.push({ side: 'tail', segmentIndex: lastIdx - 1, t: 1.0 });
    }
    if (headElec) {
      // Insert at the first segment, near its head endpoint.
      work.push({ side: 'head', segmentIndex: 0, t: 0.0 });
    }
    for (const w of work) {
      // Re-read the working run for the up-to-date polyline.
      workingRun = next.runs.find((r) => r.id === runId);
      if (!workingRun) break;
      const pts = workingRun.polyline.points;
      if (pts.length < 2) continue;
      // Idempotency: probe the 4 vertices nearest this endpoint for an
      // existing hairpin. If found, skip the insertion.
      if (hasHairpinNearEndpoint(pts, w.side, tubeDiam)) {
        skipped++;
        continue;
      }
      // Recompute segment index for the tail case off the latest
      // polyline length (head's segment 0 is stable).
      const seg = w.side === 'tail' ? workingRun.polyline.points.length - 2 : 0;
      const before = next;
      next = insertDoubleback(
        next,
        runId,
        seg,
        w.t,
        opts.depthMM,
        opts.gapMM,
        'left',
      );
      if (next !== before) {
        added++;
      } else {
        skipped++;
      }
    }
  }
  if (added === 0) {
    // No mutation — return the original doc reference so editDoc's
    // structural-equal guard short-circuits the dirty / undo push.
    return { doc, added: 0, skipped };
  }
  return { doc: next, added, skipped };
}

// autoHousingAllElectrodes — bulk-applies setElectrodeHousing to every
// electrode on the doc that doesn't already have a housing (Tier 2 #72).
// For a 12-letter channel-letter sign with 24 electrodes this is one
// click instead of 24 housing-picker modal interactions.
//
// The wrapped op (setElectrodeHousing) is unchanged; this just sweeps
// over every (runId, electrodeIndex) pair on the doc and accumulates
// the result into a single returned Doc so editDoc collapses the whole
// batch into one undo step.
//
// "Already housed" means the electrode's `housing_type` field is set
// to anything other than empty/undefined. We deliberately skip these
// rather than overwrite so the per-letter custom-housing edits the
// operator may have already made stay intact. Operators who want to
// reset everything first can run "Clear electrodes" + "Place electrode"
// or hit the per-pin housing picker and pick "None".
//
// `housing` is the same HousingInput shape the per-electrode modal
// builds; setElectrodeHousing handles validation (stock-shell bore is
// stripped; custom requires positive bore) and throws OperationError
// on invalid input. We let the throw propagate so the editor's toast
// surfaces it as a single error rather than a per-electrode noisy run.
export type AutoHousingResult = {
  doc: DesignDoc;
  applied: number;
  skipped: number;
};

export function autoHousingAllElectrodes(
  doc: DesignDoc,
  housing: HousingInput,
): AutoHousingResult {
  let next = doc;
  let applied = 0;
  let skipped = 0;
  // Iterate by (runId, electrodeIndex). The setElectrodeHousing op
  // returns a new doc on every call; we thread the latest doc through
  // the loop so the final return is the cumulative state.
  for (const original of doc.runs) {
    const runId = original.id;
    const electrodes = (original.electrodes ?? []) as ElectrodeWithHousing[];
    for (let i = 0; i < electrodes.length; i++) {
      // Re-read off the working doc so the skip check sees the most
      // recent housing state (defensive — within one batch nothing
      // else should mutate it, but it costs nothing to be careful).
      const workingRun = next.runs.find((r) => r.id === runId);
      const workingElec = (workingRun?.electrodes ?? [])[i] as
        | ElectrodeWithHousing
        | undefined;
      if (!workingElec) {
        skipped++;
        continue;
      }
      // Skip electrodes that already carry a housing — preserves
      // per-pin operator edits. The truthy check excludes both
      // undefined (no housing field) and the empty-string sentinel
      // (operator explicitly cleared the housing).
      if (workingElec.housing_type) {
        skipped++;
        continue;
      }
      next = setElectrodeHousing(next, runId, i, housing);
      applied++;
    }
  }
  if (applied === 0) {
    return { doc, applied: 0, skipped };
  }
  return { doc: next, applied, skipped };
}

// neonize turns a single run (closed or open) into a pair of parallel-
// offset runs — the "double-stroke" / "Auto Tube Layout" / "Parallel
// Tube Layout" primitive that channel-letter shops use to fabricate a
// thick stroke out of two parallel tubes (NW #123, #131, #141 parity).
//
// The source run is replaced by two new runs `<id>-outer` and
// `<id>-inner`, each offset by ±spacingMM/2 from the original outline
// using the angle-bisector miter construction in offset.ts. Color,
// diameter override, and notes are inherited; electrodes / blockouts /
// annotations / bends are NOT carried over (they refer to indices on
// the original polyline, which doesn't survive the geometry rewrite —
// the user re-places them on the offset runs as needed).
//
// Tier 3 #27 added optional behavior:
//   - opts.stitch (default false) — produce ONE continuous run named
//     `<id>-stitched` that walks the outer offset, U-bends at the
//     endpoints, and returns along the (reversed) inner offset. Useful
//     for fabrications that prefer a single tube run with electrodes
//     at the seam over two separate runs.
//   - opts.cornerStyles — per-vertex 'miter' | 'round' | 'bevel'. Length
//     should equal the source polyline's vertex count; missing entries
//     default to 'miter'. For closed inputs, the array indexes the
//     "distinct vertices" view (closing duplicate stripped).
//   - Open polylines are now supported; the offset uses butt caps at
//     each endpoint.
//   - Self-intersection in the inner offset is auto-trimmed (heuristic;
//     figure-8 cases still need manual cleanup).
//
// ARCS (Bug #16): the source is offset through `flatRunPoints`, so the
// generated paths follow the drawn curve rather than its chords. Two
// consequences the operator is owed. The first is now reported through the
// `flattenedArcs` return field (the page shows it as a status message, not
// the banner — it is a fact, not a fault):
//
//   - THE EMITTED RUNS CARRY NO `segment_types`. The offset of a circular arc
//     is a circular arc of a different radius, but `segment_types` can only
//     express the one fixed bulge ARC_BULGE implies for a given chord, so that
//     curve is not representable. The offsets ship as flattened polylines: the
//     operator trades curve fidelity — those segments can no longer be flipped
//     or re-radiused — for a path that actually follows the glass.
//   - DENSITY. `arcGeom` samples at 5°, i.e. 22 points per arc segment. On a
//     200 mm chord (radius 125, offset ring 135) the sampled offset's sagitta
//     error is 0.12 mm, 0.06% of the arc. Vertex count grows linearly at ~22
//     per arc — a curve-heavy glyph gets bigger, not unbounded.
//
// Failure modes:
//   - <3 vertices on a closed run (or <2 on open) → returns the doc
//     unchanged.
//   - Run not found → returns the doc unchanged.
//   - Self-intersection that survives the trim → emits the run(s)
//     anyway and surfaces a warning so the user can clean up with the
//     node editor.
//   - Acute corners that triggered the miter clamp → counted in the
//     warning if the count is high enough to be worth flagging.
//
// Architectural choice: the original run is destroyed, not preserved as
// a guide layer. Adding a "this run is a guide" flag would touch the
// design-doc schema, the canvas renderer, and the print/DXF emitters —
// out of scope for V1.
export type NeonizeOptions = {
  stitch?: boolean;
  cornerStyles?: CornerStyle[];
  hairpinDepthMM?: number;
  hairpinGapMM?: number;
};

// flattenCornerStyles lifts a per-SOURCE-vertex cornerStyles array onto the
// flattened point list `flatRunPoints` produces, so index i still names the
// same physical corner after the arcs have been sampled into straights.
//
// The samples an arc contributes are interior points on a smooth curve — there
// is no corner there to bevel or round — so they take the 'miter' default. The
// walk mirrors flatRunPoints exactly (including the closing segment landing
// back on vertex 0), which is what keeps the two arrays the same length.
function flattenCornerStyles(run: DesignRun, styles: CornerStyle[]): CornerStyle[] {
  if (!runHasArcs(run)) return styles;
  const pts = run.polyline.points;
  const n = pts.length;
  const out: CornerStyle[] = [styles[0] ?? 'miter'];
  const segs = segmentCount(run);
  for (let i = 0; i < segs; i++) {
    const k = flattenSegment(pts[i], pts[(i + 1) % n], segmentTypeAt(run, i)).length;
    for (let j = 0; j < k - 1; j++) out.push('miter');
    out.push(styles[(i + 1) % n] ?? 'miter');
  }
  return out;
}

export function neonize(
  doc: DesignDoc,
  runId: string,
  spacingMM: number,
  options: NeonizeOptions = {},
): { doc: DesignDoc; warning?: string; flattenedArcs?: number } {
  const idx = doc.runs.findIndex((r) => r.id === runId);
  if (idx < 0) return { doc };
  const src = doc.runs[idx];

  if (!(spacingMM > 0) || !Number.isFinite(spacingMM)) {
    return { doc, warning: 'Neonize spacing must be a positive number.' };
  }
  const minPts = src.polyline.closed ? 3 : 2;
  if (src.polyline.points.length < minPts) {
    return { doc, warning: 'Polyline is degenerate.' };
  }

  const half = spacingMM / 2;
  const stitch = options.stitch ?? false;
  // cornerStyles indexes SOURCE vertices. Flattening inserts vertices between
  // them, so on an arc run the raw array would put every style after the first
  // arc on the wrong corner — remap it alongside the points.
  const cornerStyles = options.cornerStyles
    ? flattenCornerStyles(src, options.cornerStyles)
    : undefined;

  const offsetOpts = {
    cornerStyles,
    trimSelfIntersections: true,
  };

  // Offset the CURVE, not the chords (Bug #16). `polyline.points` is the
  // control skeleton; on a run with arc segments the glass bows a quarter of
  // each chord off it (ARC_BULGE 0.5), so offsetting the raw array produces a
  // clean parallel outline of a shape nobody drew — 50 mm off the tube on a
  // 200 mm arc. This is the other half of the rule in CLAUDE.md → Recurring
  // bug classes → 1: never flatten when you are indexing, ALWAYS flatten when
  // you need the true shape.
  //
  // `flatRunPoints` returns the original array when the run has no arcs, so
  // the line-only path — which three shipped parity rows rest on — is
  // byte-identical to before, not merely close.
  const srcPts = flatRunPoints(src);

  let outer: ReturnType<typeof offsetPolygon>;
  let inner: ReturnType<typeof offsetPolygon>;
  if (src.polyline.closed) {
    outer = offsetPolygon(srcPts, +half, offsetOpts);
    inner = offsetPolygon(srcPts, -half, offsetOpts);
  } else {
    outer = offsetOpenPolyline(srcPts, +half, offsetOpts);
    inner = offsetOpenPolyline(srcPts, -half, offsetOpts);
  }

  // Build the replacement run(s). Inheritance has two halves. The index-bound
  // fields (electrodes, blockouts, annotations, bends, and `direction`, which
  // only means anything on a closed run with two electrodes) do not carry: the
  // emitted path is not the walk the source described, so there is nothing for
  // those indices to point at. The CLASSIFICATION fields carry selectively —
  // see CARRY_NEONIZED for the per-field reasoning. The short version is that
  // neonize is the one derived-run op where "carry everything" is wrong: the
  // face flag must not carry (it would emit return-strip pages for metal nobody
  // is cutting) while the memberships and `kind` must (dropping them ejects the
  // glass the operator just generated from its group and its raceway).
  function withMeta(id: string, points: [number, number][], closed: boolean): DesignRun {
    const r: DesignRun = { id, polyline: { points, closed } };
    if (src.tube_diameter_mm != null) r.tube_diameter_mm = src.tube_diameter_mm;
    if (src.color != null) r.color = src.color;
    if (src.notes != null) r.notes = src.notes;
    carryNeonizedClassification(r, src);
    return r;
  }

  const nextRuns = doc.runs.slice();

  if (stitch) {
    // Stitch the two offsets into one continuous run with hairpin U-bends
    // at the joins. For a closed source we still treat the result as an
    // open path: outer goes around, hairpin at the "seam" connects to
    // reversed-inner, hairpin back to outer's start. Electrodes presumably
    // land at that seam. Hairpin defaults reuse PR #18's convention:
    // depth = 1.5 × tube ø, gap = spacing.
    const tubeDiam = src.tube_diameter_mm ?? 10;
    const depth = options.hairpinDepthMM ?? 1.5 * tubeDiam;
    const gap = options.hairpinGapMM ?? spacingMM;

    const stitched = stitchOffsets(
      outer.points,
      inner.points,
      src.polyline.closed,
      depth,
      gap,
    );
    const stitchedRun = withMeta(`${src.id}-stitched`, stitched, false);
    nextRuns.splice(idx, 1, stitchedRun);
  } else {
    const outerRun = withMeta(
      `${src.id}-outer`,
      outer.points,
      src.polyline.closed,
    );
    const innerRun = withMeta(
      `${src.id}-inner`,
      inner.points,
      src.polyline.closed,
    );
    nextRuns.splice(idx, 1, outerRun, innerRun);
  }

  // Stitch any non-empty warnings into a single user-facing string.
  //
  // Arc flattening is NOT a warning here. It fires on every neonize of a
  // curved run and is a fact about the result, not a fault, so the page
  // reports it through `flattenedArcs` as a 5-second status message rather
  // than the banner. `warning` stays for real problems.
  const warnings: string[] = [];
  if (outer.selfIntersected) {
    warnings.push('Outer offset self-intersects — clean up with the node editor.');
  }
  if (inner.selfIntersected) {
    warnings.push('Inner offset self-intersects — clean up with the node editor.');
  }
  const totalClamps = outer.miterClampedCount + inner.miterClampedCount;
  if (totalClamps >= 3) {
    warnings.push(`${totalClamps} acute corners were beveled — visually verify.`);
  }

  // Source arc segments that now ship as plain points (Bug #16). Omitted
  // when zero, so a curve-free run carries no key.
  let flattenedArcs = 0;
  for (let i = 0; i < segmentCount(src); i++) {
    if (isArcKind(segmentTypeAt(src, i))) flattenedArcs++;
  }

  return {
    doc: { ...doc, runs: nextRuns },
    warning: warnings.length > 0 ? warnings.join(' ') : undefined,
    ...(flattenedArcs > 0 ? { flattenedArcs } : {}),
  };
}

// stitchOffsets — concatenate the outer offset, a hairpin U-bend at one
// end, the reversed inner offset, and a closing hairpin if the source
// was closed. The resulting polyline is one continuous open path.
//
// Geometry of the hairpin (matches PR #18 insertDoubleback's straight-
// drop combination bend, rotated to bridge two parallel paths):
//
//   outer-tail --A         D-- inner-head (reversed)
//                |         |
//                B---------C
//
// where AD is the gap-wide "mouth" between outer-tail and inner-head,
// and AB / DC drop perpendicular by `depth`. For a 180° bridge across a
// gap of `spacing`, the natural mouth width IS `spacing` and the drop
// is `depth` outward from the path. The implementation places the
// hairpin so it bows away from the source polyline's tangent at the
// seam — i.e. perpendicular to the seam line.
function stitchOffsets(
  outer: [number, number][],
  inner: [number, number][],
  closed: boolean,
  depth: number,
  gap: number,
): [number, number][] {
  const reversedInner = inner.slice().reverse();
  if (outer.length < 1 || reversedInner.length < 1) {
    return [...outer, ...reversedInner];
  }

  // For a CLOSED source the outer and inner both wrap; we need to build
  // a single open run by walking outer, hairpinning to the reversed-
  // inner's first point, walking the reversed inner, and hairpinning
  // back to outer[0]. Both hairpins go on the "outside" of the seam
  // (away from the path's interior).
  //
  // For an OPEN source the outer and inner share endpoint X-coordinates
  // (both offset perpendicular to the source's first/last segments).
  // The hairpin spans the spacing gap at each open endpoint.
  if (closed) {
    // Pick a seam: outer.last -> inner.last (reversed).first = inner.last.
    // Build a hairpin at outer's last point and another at outer's first
    // point (closing the loop into one continuous open run).
    const oFirst = outer[0];
    const oLast = outer[outer.length - 1];
    const iFirst = reversedInner[0]; // == inner[inner.length - 1]
    const iLast = reversedInner[reversedInner.length - 1]; // == inner[0]
    const hairpin1 = buildHairpin(oLast, iFirst, depth, gap);
    const hairpin2 = buildHairpin(iLast, oFirst, depth, gap);
    return [...outer, ...hairpin1, ...reversedInner, ...hairpin2];
  }

  // Open: hairpins at both endpoints. Outer.last connects to
  // reversedInner.first; outer.first connects to reversedInner.last
  // (which is the path's other endpoint).
  const oFirst = outer[0];
  const oLast = outer[outer.length - 1];
  const iFirst = reversedInner[0];
  const iLast = reversedInner[reversedInner.length - 1];
  const hairpin1 = buildHairpin(oLast, iFirst, depth, gap);
  const hairpin2 = buildHairpin(iLast, oFirst, depth, gap);
  return [
    ...outer,
    ...hairpin1,
    ...reversedInner,
    ...hairpin2,
    // Close the path back to outer[0] so the stitched run truly walks the
    // full perimeter and returns to its start. Drop the duplicate.
    oFirst,
  ];
}

// buildHairpin — emits the 4 internal vertices A, B, C, D of a U-bend
// that bridges from `start` to `end`. Mouth width = |end - start|; depth
// is perpendicular to the seam, on the side opposite the half-way
// midpoint. Returns the 4 vertices (caller appends both `start` and
// `end` from outer/inner).
function buildHairpin(
  start: [number, number],
  end: [number, number],
  depth: number,
  gap: number,
): [number, number][] {
  // Direction along the seam (start -> end) and perpendicular drop.
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) {
    // Degenerate seam — emit a tiny perpendicular bump so the path
    // still connects without zero-length edges.
    return [
      [start[0], start[1] + depth],
      [start[0] + gap, start[1] + depth],
    ];
  }
  const fx = dx / len;
  const fy = dy / len;
  // Perpendicular: 90° CCW from forward.
  const px = -fy;
  const py = fx;
  // A is at start, dropped depth perpendicular.
  const ax = start[0] + px * depth;
  const ay = start[1] + py * depth;
  // B is at end, dropped depth perpendicular.
  const bx = end[0] + px * depth;
  const by = end[1] + py * depth;
  return [
    [ax, ay],
    [bx, by],
  ];
}

// nextGroupId returns the lowest unused id of the form `${prefix}${n}`
// (n starting at 1) on the doc. Defaults to prefix "g" so the first
// allocated id is "g1", the next "g2", and so on. Mirrors `nextRunId`
// (Tier 3 #25): non-matching ids are ignored, so a future hand-edited
// doc with custom group ids ("trim-front", "letters-1") doesn't eat
// integer slots and stays addressable. Tier 3 #33b.
export function nextGroupId(doc: DesignDoc, prefix: string = 'g'): string {
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)$`);
  const taken = new Set<number>();
  for (const g of doc.groups ?? []) {
    const m = re.exec(g.id);
    if (m) taken.add(parseInt(m[1], 10));
  }
  let n = 1;
  while (taken.has(n)) n++;
  return `${prefix}${n}`;
}

// groupRuns binds the named runs into a fresh group (Tier 3 #33b /
// NW #139). Returns the new doc plus the freshly-allocated group id
// so the caller can wire follow-up UI (rename inline, scroll a
// sidebar entry into view) without re-deriving it from the doc.
//
// Semantic decisions baked in here:
//   - Re-grouping already-grouped runs REPLACES the prior `group_id`
//     (a run can only be in one group). The old group entry is left
//     in place — its membership shrinks to whatever runs weren't
//     reassigned. This matches the spec's `[r1,r2]→A, [r2,r3]→B` test
//     case: after the second call, A still exists with just r1, and
//     r2 belongs to B.
//   - `runIds` not present in the doc are silently dropped (no
//     throw), so a stale selection from a deleted run can't strand
//     the editor. The freshly-allocated group still appears in
//     `Doc.Groups` even if every requested id was bogus — the caller
//     is responsible for guarding the empty-selection case at the UI
//     layer (the sidebar's "Group selected" button is disabled when
//     selectedRunIds.length < 2).
//   - Allocation flows through nextGroupId so concurrent calls
//     within one editDoc reducer never collide; ids stay legible
//     ("g1", "g2", …) rather than UUIDs.
export function groupRuns(
  doc: DesignDoc,
  runIds: string[],
  name: string,
): { doc: DesignDoc; groupId: string } {
  const groupId = nextGroupId(doc);
  const targetIds = new Set(runIds);
  const groups: Group[] = [...(doc.groups ?? []), { id: groupId, name }];
  const runs = doc.runs.map((r) =>
    targetIds.has(r.id) ? { ...r, group_id: groupId } : r,
  );
  return { doc: { ...doc, runs, groups }, groupId };
}

// dissolveGroup clears every member's `group_id` and removes the
// matching entry from `Doc.Groups` (Tier 3 #33b). No-op when the
// groupId doesn't exist — keeps the editor's "Dissolve" button safe
// to double-click without throwing.
//
// Implementation note: we strip the `group_id` field entirely (rather
// than setting it to "") so the encoded JSON stays clean. omitempty
// on the Go side already drops empty strings, but the frontend's
// JSON.stringify doesn't, so we delete the property to match.
export function dissolveGroup(doc: DesignDoc, groupId: string): DesignDoc {
  if (!groupId) return doc;
  const existing = doc.groups ?? [];
  const hasEntry = existing.some((g) => g.id === groupId);
  const hasMember = doc.runs.some((r) => r.group_id === groupId);
  // No-op: nothing to dissolve. Returning the same reference keeps
  // `editDoc`'s identity-equality short-circuit happy (no spurious
  // undo entry) and lets the test suite assert exact-reference
  // stability for the missing-groupId branch.
  if (!hasEntry && !hasMember) return doc;
  const groups = existing.filter((g) => g.id !== groupId);
  const runs = doc.runs.map((r) => {
    if (r.group_id !== groupId) return r;
    const next: DesignRun = { ...r };
    delete next.group_id;
    return next;
  });
  return { ...doc, runs, groups };
}

// renameGroup updates one Group's display name. No-op when the
// groupId doesn't exist — same defensive shape as dissolveGroup so
// the sidebar's inline rename can safely fire even if the group was
// dissolved on another tab. The runs slice is untouched (FKs are
// IDs, not names).
export function renameGroup(
  doc: DesignDoc,
  groupId: string,
  newName: string,
): DesignDoc {
  if (!groupId) return doc;
  const groups = doc.groups ?? [];
  const idx = groups.findIndex((g) => g.id === groupId);
  if (idx < 0) return doc;
  if (groups[idx].name === newName) return doc;
  const next = groups.slice();
  next[idx] = { ...next[idx], name: newName };
  return { ...doc, groups: next };
}

// setGroupVisible toggles the display-only `visible` flag on one
// group (Tier 3 #33c). No-op for missing groupId so the sidebar's
// eye-toggle can fire safely against a stale UI snapshot. Setting
// the flag to its only-meaningful "false" value writes through;
// setting it to "true" deletes the field entirely (encoded JSON
// stays clean — undefined / nil-pointer is the back-compat
// "visible" semantic). Validation, save, PDF, DXF all ignore this
// field — it's a *display* filter, not a doc filter.
export function setGroupVisible(
  doc: DesignDoc,
  groupId: string,
  visible: boolean,
): DesignDoc {
  if (!groupId) return doc;
  const groups = doc.groups ?? [];
  const idx = groups.findIndex((g) => g.id === groupId);
  if (idx < 0) return doc;
  // Normalize: visible=true → undefined (drop the key) so re-marshal
  // matches the back-compat shape; visible=false → explicit false.
  const current = groups[idx].visible;
  const wantFlag = visible ? undefined : false;
  if (current === wantFlag) return doc;
  // Treat undefined === undefined (the same-value short-circuit) so
  // toggling visible=true on an unset flag is a no-op (no spurious
  // undo entry).
  if (current === undefined && wantFlag === undefined) return doc;
  const next = groups.slice();
  const replacement: Group = { ...next[idx] };
  if (wantFlag === undefined) {
    delete replacement.visible;
  } else {
    replacement.visible = wantFlag;
  }
  next[idx] = replacement;
  return { ...doc, groups: next };
}

// setGroupLocked toggles the click-protect `locked` flag on one
// group (Tier 3 #33c). No-op for missing groupId. Locked is a
// plain bool (no "default-true" pointer trick — false is the
// natural default for a fresh group), so we just write the value
// through and drop the key when it's the zero value to keep
// re-marshal clean.
export function setGroupLocked(
  doc: DesignDoc,
  groupId: string,
  locked: boolean,
): DesignDoc {
  if (!groupId) return doc;
  const groups = doc.groups ?? [];
  const idx = groups.findIndex((g) => g.id === groupId);
  if (idx < 0) return doc;
  const current = !!groups[idx].locked;
  if (current === locked) return doc;
  const next = groups.slice();
  const replacement: Group = { ...next[idx] };
  if (locked) {
    replacement.locked = true;
  } else {
    delete replacement.locked;
  }
  next[idx] = replacement;
  return { ...doc, groups: next };
}

// ---------------------------------------------------------------------------
// Tier 2 #136 — circuits
//
// A circuit is the WIRING grouping: several runs the shop will splice into one
// continuous tube, in series between one pair of electrodes, on one
// transformer. It is not a Group (an editor selection convenience) and not a
// Raceway (a box); a run can legitimately be in all three.
//
// These ops only ever move the `circuit_id` FK and the `circuits` array. None
// of them touches electrodes — the takeoff CAPS its derivation at one pair per
// circuit, which is a different thing from deleting the electrodes a designer
// placed, and conflating the two would silently rewrite the drawing.
//
// The Go decoder rejects a `circuit_id` naming no circuit, so `dissolveCircuit`
// clearing its members' FKs is load-bearing, not tidiness: leave one behind and
// the next save 400s.
// ---------------------------------------------------------------------------

// nextCircuitId returns the lowest unused id of the form `${prefix}${n}`
// (n starting at 1), defaulting to "c1", "c2", … Mirrors nextGroupId /
// nextRunId: ids that don't match the pattern are ignored, so a hand-edited
// doc using names like "left-bank" doesn't eat integer slots.
export function nextCircuitId(doc: DesignDoc, prefix: string = 'c'): string {
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)$`);
  const taken = new Set<number>();
  for (const c of doc.circuits ?? []) {
    const m = re.exec(c.id);
    if (m) taken.add(parseInt(m[1], 10));
  }
  let n = 1;
  while (taken.has(n)) n++;
  return `${prefix}${n}`;
}

// createCircuit allocates a fresh circuit and assigns the named runs to it,
// returning the new doc plus the id so the caller can wire follow-up UI without
// re-deriving it.
//
// One run is a legal circuit. Unlike a Group — where a one-member group is
// meaningless clutter — a single-run circuit is a real statement ("this run is
// its own transformer"), and more importantly it is the starting point for
// dragging more runs in.
//
// Run ids not present in the doc are silently dropped, so a stale selection
// from a deleted run can't strand the editor.
export function createCircuit(
  doc: DesignDoc,
  runIds: string[],
  name?: string,
): { doc: DesignDoc; circuitId: string } {
  const circuitId = nextCircuitId(doc);
  const entry: Circuit = { id: circuitId };
  const trimmed = name?.trim();
  if (trimmed) entry.name = trimmed;
  const circuits: Circuit[] = [...(doc.circuits ?? []), entry];
  const next = assignRunsToCircuit({ ...doc, circuits }, runIds, circuitId);
  return { doc: next, circuitId };
}

// assignRunsToCircuit sets `circuit_id` on the named runs. Re-assigning an
// already-circuited run REPLACES its membership (a run is in zero or one
// circuits — series wiring is a chain, not a lattice); the old circuit entry
// stays and simply loses that member.
//
// Passing an empty circuitId REMOVES the runs from whatever circuit they were
// in. The field is deleted rather than set to '' so the encoded JSON matches
// the Go side's omitempty shape.
//
// No-ops on an id that names no circuit, and returns the same object reference
// when nothing changed, so `editDoc`'s identity check doesn't push a spurious
// undo entry.
export function assignRunsToCircuit(
  doc: DesignDoc,
  runIds: string[],
  circuitId: string,
): DesignDoc {
  const targets = new Set(runIds);
  if (targets.size === 0) return doc;
  if (circuitId && !(doc.circuits ?? []).some((c) => c.id === circuitId)) return doc;
  let changed = false;
  const runs = doc.runs.map((r) => {
    if (!targets.has(r.id)) return r;
    if ((r.circuit_id ?? '') === circuitId) return r;
    changed = true;
    const nextRun: DesignRun = { ...r };
    if (circuitId) nextRun.circuit_id = circuitId;
    else delete nextRun.circuit_id;
    return nextRun;
  });
  if (!changed) return doc;
  return { ...doc, runs };
}

// dissolveCircuit removes the circuit entry AND clears every member's
// `circuit_id`. Both halves are required: a dangling FK is a 400 on the next
// save, which is exactly the failure mode Tier 3 #140 recorded for raceways.
export function dissolveCircuit(doc: DesignDoc, circuitId: string): DesignDoc {
  if (!circuitId) return doc;
  const existing = doc.circuits ?? [];
  const hasEntry = existing.some((c) => c.id === circuitId);
  const hasMember = doc.runs.some((r) => r.circuit_id === circuitId);
  if (!hasEntry && !hasMember) return doc;
  const circuits = existing.filter((c) => c.id !== circuitId);
  const runs = doc.runs.map((r) => {
    if (r.circuit_id !== circuitId) return r;
    const next: DesignRun = { ...r };
    delete next.circuit_id;
    return next;
  });
  return { ...doc, runs, circuits };
}

// renameCircuit updates one circuit's display name. An empty name drops the
// key entirely (the editor then labels the circuit by its id), keeping the
// encoded JSON in the shape the Go struct's omitempty produces.
export function renameCircuit(
  doc: DesignDoc,
  circuitId: string,
  newName: string,
): DesignDoc {
  if (!circuitId) return doc;
  const circuits = doc.circuits ?? [];
  const idx = circuits.findIndex((c) => c.id === circuitId);
  if (idx < 0) return doc;
  const trimmed = newName.trim();
  if ((circuits[idx].name ?? '') === trimmed) return doc;
  const next = circuits.slice();
  const replacement: Circuit = { ...next[idx] };
  if (trimmed) replacement.name = trimmed;
  else delete replacement.name;
  next[idx] = replacement;
  return { ...doc, circuits: next };
}

// circuitMemberIds lists the runs wired into one circuit, in doc order.
export function circuitMemberIds(doc: DesignDoc, circuitId: string): string[] {
  if (!circuitId) return [];
  return doc.runs.filter((r) => r.circuit_id === circuitId).map((r) => r.id);
}

// scalePoints scales a list of points about an anchor: p' = anchor + (p -
// anchor) * s. Used by the editor's drag-to-resize handles (feat-editor-scale-
// handles). Pure and stateless so the canvas can scale from a drag snapshot.
export function scalePoints(
  points: [number, number][],
  sx: number,
  sy: number,
  anchorX: number,
  anchorY: number,
): [number, number][] {
  return points.map(([x, y]) => [
    anchorX + (x - anchorX) * sx,
    anchorY + (y - anchorY) * sy,
  ]);
}

// setRunsPoints replaces the polyline points of one or more runs in a single
// new doc — used by the resize-handle drag, which scales every selected run
// about a shared anchor and commits them together (one undo step via the
// editDoc coalescing). Electrodes / bends / blockouts reference point indices,
// not coordinates, so they follow the moved points without extra work. Runs
// not in `updates`, and unknown run ids, are left untouched.
export function setRunsPoints(
  doc: DesignDoc,
  updates: { runId: string; points: [number, number][] }[],
): DesignDoc {
  if (updates.length === 0) return doc;
  const byId = new Map(updates.map((u) => [u.runId, u.points]));
  let changed = false;
  const nextRuns = doc.runs.map((r) => {
    const pts = byId.get(r.id);
    if (!pts) return r;
    changed = true;
    return { ...r, polyline: { ...r.polyline, points: pts } };
  });
  if (!changed) return doc;
  return { ...doc, runs: nextRuns };
}

// ---------------------------------------------------------------------------
// Tier 2 #75 — auto-split overlong tubes
// ---------------------------------------------------------------------------

// segLenMM is `sqrt(dx*dx + dy*dy)`, NOT Math.hypot. hypot is the more
// accurate primitive — it rescales to avoid overflow — but the Go
// validator's `dist()` uses the naive form, and the two can disagree by
// an ulp. The validator is what decides whether a run is flagged, so the
// auto-split has to measure the way the validator measures, not the way
// that is independently more correct. Sign coordinates are millimetres,
// so hypot's overflow protection buys us nothing here anyway.
function segLenMM(a: [number, number], b: [number, number]): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  return Math.sqrt(dx * dx + dy * dy);
}

// chordLengthMM sums the straight chords between consecutive points, plus the
// closing chord when `closed`. It is the Go validator's `(*Polyline).Length()`
// (internal/validate/geometry.go) instruction for instruction — and, exactly
// like it, it measures whatever points it is handed and nothing else.
//
// It is NOT a run's length, and it used to be called `polylineLengthMM`, which
// implied it was. A run's `segment_types` can mark a segment as an arc, and an
// arc is not its chord (1.1591x longer at ARC_BULGE 0.5). Pass a run to
// `runLengthMM` below; reach for this one only when a point list is genuinely
// all you have.
export function chordLengthMM(points: [number, number][], closed = false): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += segLenMM(points[i], points[i - 1]);
  }
  if (closed && points.length > 1) {
    total += segLenMM(points[points.length - 1], points[0]);
  }
  return total;
}

// runLengthMM is the length of the glass a run actually draws: every line by
// its chord and every arc by r*theta, its exact length.
//
// Tier 3 #111 made this arc-aware; before it, an arc measured as its chord,
// 15.9% short. Tier 3 #178 settled HOW to measure an arc. Go had three answers:
//   - the takeoff's glass footage, the PDF's return-strip perimeter and bend
//     positions, and the DXF's bulges are all r*theta (`Polyline.LengthMM`,
//     `WalkSegmentLengthMM` in internal/designdoc/arc.go);
//   - the validator measures `designdoc.ToSVG`'s cubics after flattening them
//     to 0.05mm (internal/validate/pathd.go), which comes out a little UNDER
//     r*theta at every size: 115.8964 against 115.9119 on a 100mm chord;
//   - the 5° flattening this function used to sum came out under BOTH, and
//     the gap grows with the arc: 115.8776 at 100mm, 0.31mm short at 900mm.
// r*theta is the one that matches what is cut, billed and printed, and since
// the validator never measures longer than it, a run this calls short enough
// cannot then be flagged overlong. arcLengthSplit.test.ts pins that against
// the real validator's numbers, and the shared fixtures with Go.
//
// A line-only run measures with chordLengthMM, unchanged: the same naive
// sqrt as the validator's dist(), over the same points, so it is provably a
// no-op for every run without an arc. Both arc kinds measure the same — which
// side the bow sits on moves glass, it does not add any.
export function runLengthMM(run: DesignRun): number {
  const pts = run.polyline.points;
  const closed = !!run.polyline.closed;
  if (!runHasArcs(run)) return chordLengthMM(pts, closed);
  const n = pts.length;
  let total = 0;
  for (let i = 0; i < segmentCount(run); i++) {
    total += segmentWalkMM(pts[i], pts[(i + 1) % n], segmentTypeAt(run, i));
  }
  return total;
}

// segmentWalkMM measures one segment the way runLengthMM does, so a target
// computed from runLengthMM lands exactly where the cut walk says it will. A
// line uses segLenMM rather than segmentLengthMM's Math.hypot, to stay
// bit-identical to chordLengthMM on the line-only path.
function segmentWalkMM(
  p0: [number, number],
  p1: [number, number],
  type: SegmentKind,
): number {
  if (!isArcKind(type)) return segLenMM(p1, p0);
  return segmentLengthMM(p0, p1, type);
}

// splitRunAtArcLength cuts one OPEN run at `targetMM` measured in GLASS
// (as runLengthMM measures it) along its polyline from the first vertex,
// returning the two new run ids. A target inside an arc lands ON the arc and
// straightens that one segment — the only representable way to cut a
// fixed-bulge arc. Returns null when the target isn't strictly interior, the
// caller's cue to stop.
function splitRunAtArcLength(
  doc: DesignDoc,
  runId: string,
  targetMM: number,
): { doc: DesignDoc; headId: string; tailId: string } | null {
  const run = doc.runs.find((r) => r.id === runId);
  if (!run || run.polyline.closed) return null;
  const pts = run.polyline.points;
  const n = pts.length;
  if (n < 2) return null;

  const EPS = 1e-9;
  if (targetMM <= EPS) return null;

  // Walk segments, accumulating arc length, until the target lands
  // inside one. `k` ends as the segment index and `t` the parameter
  // along it.
  let acc = 0;
  let k = -1;
  let t = 0;
  for (let i = 0; i < n - 1; i++) {
    const segLen = segmentWalkMM(pts[i], pts[i + 1], segmentTypeAt(run, i));
    if (acc + segLen >= targetMM - EPS) {
      k = i;
      t = segLen === 0 ? 0 : (targetMM - acc) / segLen;
      break;
    }
    acc += segLen;
  }
  if (k < 0) return null; // target past the end of the run

  return splitRunAtSegmentT(doc, runId, k, t);
}

// splitRunAtSegmentT cuts an open run at parameter `t` along segment `k`,
// inserting the vertex first when the cut lands mid-segment, and returns the
// two new run ids (head = the piece containing vertex 0). Shared by the
// arc-length splitter (Tier 2 #75) and the raceway splitter (Tier 2 #74) —
// the insert-then-split dance and its off-by-one are worth having in exactly
// one place.
//
// When the cut coincides with an existing vertex we split there rather than
// inserting a duplicate on top of it: a zero-length segment would survive
// into the bend list as a phantom 0mm run.
function splitRunAtSegmentT(
  doc: DesignDoc,
  runId: string,
  k: number,
  t: number,
): { doc: DesignDoc; headId: string; tailId: string } | null {
  const run = doc.runs.find((r) => r.id === runId);
  if (!run) return null;
  const pts = run.polyline.points;
  const n = pts.length;
  if (k < 0 || k >= n - 1) return null;
  const EPS = 1e-9;

  // splitRun needs 0 < pointIndex < n-1 so each piece keeps >= 2 points.
  const canSplitAt = (idx: number) => idx > 0 && idx < n - 1;

  let nextDoc: DesignDoc;
  let splitIndex: number;
  if (t <= EPS && canSplitAt(k)) {
    nextDoc = doc;
    splitIndex = k;
  } else if (t >= 1 - EPS && canSplitAt(k + 1)) {
    nextDoc = doc;
    splitIndex = k + 1;
  } else if (t <= EPS || t >= 1 - EPS) {
    // The cut is on an endpoint, where there is nothing to split off.
    return null;
  } else {
    // An interior cut through an arc lands ON the glass at sweep fraction `t`;
    // a chord placement would straighten the segment with the vertex off the
    // tube the operator drew.
    const type = segmentTypeAt(run, k);
    nextDoc = isArcKind(type)
      ? insertVertexAt(doc, runId, k, pointOnSegment(pts[k], pts[k + 1], type, t))
      : insertVertex(doc, runId, k, t);
    splitIndex = k + 1; // the vertex insertVertex just placed
  }

  const before = new Set(nextDoc.runs.map((r) => r.id));
  const after = splitRun(nextDoc, runId, splitIndex);
  if (after === nextDoc) return null;
  // splitRun replaces the source run in place with [head, tail], so the
  // two fresh ids are the ones that weren't on the doc a moment ago and
  // they are still adjacent in run order.
  const fresh = after.runs.filter((r) => !before.has(r.id));
  if (fresh.length !== 2) return null;
  return { doc: after, headId: fresh[0].id, tailId: fresh[1].id };
}

export type AutoSplitResult = {
  doc: DesignDoc;
  // Source runs that were over the limit and got cut.
  runsSplit: number;
  // Total pieces those runs became (always > runsSplit when runsSplit > 0).
  piecesCreated: number;
  // Closed runs carrying electrodes, which we decline to touch — see below.
  skippedClosedWithElectrodes: number;
};

// autoSplitOverlongTubes cuts every run longer than `maxLengthMM` into
// the fewest equal-arc-length pieces that all fit under the limit
// (Tier 2 #75). One-click counterpart to the `max_segment_length`
// validator issue, which today only tells the operator to go split by
// hand.
//
// Even spacing, not "split at a natural point". Snapping to the nearest
// vertex or electrode would produce prettier cuts on some docs and wildly
// uneven ones on others (a serpentine's vertices cluster at the turns);
// even spacing is predictable and matches the NW behavior operators
// already expect. A "snap to nearest vertex" mode is a follow-up.
//
// Piece count is `ceil(L / limit)`, then re-checked against the geometry
// the split actually produced. The edge case is an L that is an exact
// multiple of the limit: n pieces then have to measure exactly `limit`
// each, and splitting a segment can only ever add length (the two halves
// sum to >= the whole once rounded), so at least one piece lands a
// fraction of a picometre over. The validator's test is a strict `>`, so
// that run comes back flagged and the button looks broken. There is no
// way to place n cuts that avoids this — the only fix is one more cut —
// so if any piece is still over we retry with n+1.
//
// Cost: an exactly-divisible tube gets one more piece than it strictly
// needs. That case does not arise from drawing — it needs L to be an
// exact float multiple of a round limit — but it is trivial to hit from
// a script, and a visibly-broken fix button is worse than one extra cut.
// The postcondition is therefore real rather than nominal: no run on the
// returned doc exceeds `maxLengthMM`.
//
// Cuts are placed in GLASS, so a piece holding an intact arc measures exactly
// its target, and a cut that lands inside an arc puts the vertex ON the arc
// and straightens only that segment. The retry now covers float slop at exact
// multiples (the n+1 case) rather than a real chord/glass mismatch that could
// previously leave a curved run uncut.
//
// Closed runs: an electrodeless decorative loop is opened at vertex 0
// (duplicating it as the last vertex, which preserves every live index)
// and then split, per spec — the operator places electrodes afterwards.
// A closed run that already carries electrodes is skipped and counted:
// its live arc is defined by the walk between those electrodes, and
// there is no non-arbitrary answer to which piece inherits which
// electrode. Better to report it than to silently mangle it; the
// operator can `breakOpen` it and re-run.
//
// Locked and hidden groups are not consulted, matching the other
// doc-wide bulk ops (autoAssignRaceways, autoDoublebackAllTerminations)
// — `locked` is a canvas click-protect flag, not a write barrier.
export function autoSplitOverlongTubes(
  doc: DesignDoc,
  maxLengthMM: number,
): AutoSplitResult {
  const none: AutoSplitResult = {
    doc,
    runsSplit: 0,
    piecesCreated: 0,
    skippedClosedWithElectrodes: 0,
  };
  if (!(maxLengthMM > 0)) return none;

  let out = doc;
  let runsSplit = 0;
  let piecesCreated = 0;
  let skippedClosedWithElectrodes = 0;

  // Snapshot the ids up front: splitting mints new runs, and we don't
  // want to re-examine pieces we just created (they're under the limit
  // by construction, and re-entering would risk a runaway on a doc the
  // arithmetic can't satisfy).
  const sourceIds = doc.runs.map((r) => r.id);

  for (const sourceId of sourceIds) {
    const run = out.runs.find((r) => r.id === sourceId);
    if (!run) continue;
    const closed = !!run.polyline.closed;
    // `length` is the glass — arcs measured as arcs — so this asks the same
    // question the validator will ask. A run whose chord sum sits under the
    // limit and whose curve does not used to walk out of here untouched and
    // come back flagged.
    const length = runLengthMM(run);
    if (length <= maxLengthMM) continue;

    // Opening a closed loop below is a visible edit in its own right and it
    // happens BEFORE we know the split will succeed. No input reaches that
    // bail-out today — every opened loop of >= 3 vertices cuts cleanly — but
    // if one ever did, the doc would be left holding a loop that is open and
    // uncut, which is strictly worse than the overlong loop we started with:
    // the duplicated seam vertex reads as glass-on-glass to the crossing
    // rule. Snapshot so an abandoned run leaves the doc exactly as found.
    const outAtRunStart = out;

    if (closed) {
      if ((run.electrodes?.length ?? 0) > 0) {
        skippedClosedWithElectrodes++;
        continue;
      }
      if (run.polyline.points.length < 3) continue;
      out = mapRun(out, sourceId, (r) => ({
        ...r,
        polyline: {
          ...r.polyline,
          points: [...r.polyline.points, r.polyline.points[0]],
          closed: false,
        },
      }));
    }

    // `pieces` is the nominal cut count; the retry loop below bumps it when
    // the produced geometry doesn't actually clear the limit. The arc-aware
    // length is a little larger than the chord sum on a curved run, which is
    // the safe direction: too few pieces is a run that comes back flagged.
    const pieces = Math.max(2, Math.ceil(length / maxLengthMM));
    let applied: DesignDoc | null = null;
    let appliedPieces = 0;
    // At most two retries: n, n+1, n+2. One extra cut clears the float slop
    // at exact multiples; the bound keeps a pathological doc from spinning.
    for (let attempt = 0; attempt < 3 && applied === null; attempt++) {
      const n = pieces + attempt;
      const candidate = cutIntoEqualPieces(out, sourceId, n);
      if (!candidate) break;
      const overlong = candidate.pieceIds.some((id) => {
        const r = candidate.doc.runs.find((x) => x.id === id);
        // Arc-aware, so the postcondition is stated in the validator's terms:
        // the pieces keep their arcs, so this is glass, not a chord sum.
        return r ? runLengthMM(r) > maxLengthMM : false;
      });
      if (!overlong) {
        applied = candidate.doc;
        appliedPieces = candidate.pieceIds.length;
      }
    }
    if (applied === null) {
      out = outAtRunStart;
      continue;
    }
    out = applied;
    runsSplit++;
    piecesCreated += appliedPieces;
  }

  if (runsSplit === 0 && skippedClosedWithElectrodes === 0) return none;
  return { doc: out, runsSplit, piecesCreated, skippedClosedWithElectrodes };
}

// cutIntoEqualPieces makes `n - 1` cuts at L/n, 2L/n, … along an open run.
// Each cut is measured from the start of the *remaining tail*, not from the
// original vertex 0 — walking the tail avoids having to track how earlier
// insertions shifted the vertex indices.
function cutIntoEqualPieces(
  doc: DesignDoc,
  runId: string,
  n: number,
): { doc: DesignDoc; pieceIds: string[] } | null {
  if (n < 2) return null;
  let out = doc;
  let tailId = runId;
  const pieceIds: string[] = [];
  for (let i = 0; i < n - 1; i++) {
    // A cut inside an arc shortens the tail by the bow it straightened, so
    // dividing what's left keeps every later piece at or under the target.
    const tail = out.runs.find((r) => r.id === tailId);
    if (!tail) return null;
    const cut = splitRunAtArcLength(out, tailId, runLengthMM(tail) / (n - i));
    if (!cut) return null;
    out = cut.doc;
    pieceIds.push(cut.headId);
    tailId = cut.tailId;
  }
  pieceIds.push(tailId);
  return { doc: out, pieceIds };
}

// ---------------------------------------------------------------------------
// Tier 2 #74 — raceway guideline as a geometric break point
// ---------------------------------------------------------------------------

// How close a vertex has to sit to the guideline to count as ON it. A
// nanometre: far below any real sign geometry, but comfortably above the
// float noise in an interpolated crossing coordinate (~1e-13 mm at
// millimetre scale). This is what makes re-splitting idempotent — the
// vertices a split creates land exactly on the line, and land inside this
// tolerance on the way back in.
export const RACEWAY_ON_LINE_TOL_MM = 1e-6;

export type RacewayCrossing = {
  // Index of the segment the crossing sits on. For a closed polyline the
  // last segment (n-1 -> 0) is included.
  segmentIndex: number;
  // Parameter along that segment, in [0, 1). Exactly 0 means the crossing IS
  // the segment's first vertex. On an arc, `t` is the fraction of the sweep
  // (equally of the glass length), not of the chord.
  t: number;
};

// racewayCrossings finds every point where a polyline meets the horizontal
// line y = yMM, in order along the polyline.
//
// A vertex sitting exactly on the line is emitted once, as `t: 0` on the
// segment leaving it — never also as `t: 1` on the segment arriving, which
// would split the same place twice. A vertex that merely touches the line and
// turns back still counts: the operator put the raceway there, and "tangent,
// so not really a crossing" is not a distinction the shop floor makes.
//
// For an OPEN polyline the two endpoints are excluded. That is not a special
// case bolted on — it is what makes the whole operation idempotent. Splitting
// leaves every new piece with an endpoint exactly on the line, so a second
// pass finds nothing left to do.
//
// An arc is probed as the circle its bow describes: the bow can cross the line
// where the chord does not, so raw-vertex sign changes are not enough.
export function racewayCrossings(
  points: [number, number][],
  closed: boolean,
  yMM: number,
  tolMM: number = RACEWAY_ON_LINE_TOL_MM,
  segmentTypes?: SegmentKind[],
): RacewayCrossing[] {
  const n = points.length;
  if (n < 2) return [];
  const out: RacewayCrossing[] = [];
  const lastSegment = closed ? n - 1 : n - 2;
  for (let i = 0; i <= lastSegment; i++) {
    const p1 = points[i];
    const p2 = points[(i + 1) % n];
    const a = p1[1] - yMM;
    const b = p2[1] - yMM;
    const type = segmentTypes?.[i] ?? 'line';
    if (Math.abs(a) <= tolMM) {
      // Vertex i is on the line. Skip vertex 0 of an open run — it is an
      // endpoint, and there is nothing on the far side of it to split off.
      if (closed || i > 0) out.push({ segmentIndex: i, t: 0 });
      // An arc leaving a vertex on the line can still cut back across it
      // mid-bow, so it must NOT skip the arc probe below.
      if (!isArcKind(type)) continue;
    }
    // Vertex i+1 on the line is emitted by the NEXT iteration as its own
    // `a`. For the final segment of an open run that iteration never comes,
    // which is exactly right: that vertex is the other endpoint. An arc is
    // still probed: its bow can cross the line on the way to that vertex.
    if (!isArcKind(type) && Math.abs(b) <= tolMM) continue;

    if (isArcKind(type)) {
      // Crossing the circle in the line's plane; keep only points inside the
      // arc's sweep, more than tolMM from both endpoints (which belong to the
      // vertex rule above).
      const arc = arcFor(p1, p2, arcKindFlipped(type));
      if (!arc) {
        if ((a < 0 && b > 0) || (a > 0 && b < 0)) {
          out.push({ segmentIndex: i, t: a / (a - b) });
        }
        continue;
      }
      let sweep = arc.endAngle - arc.startAngle;
      while (sweep <= -Math.PI) sweep += 2 * Math.PI;
      while (sweep > Math.PI) sweep -= 2 * Math.PI;
      const dy = yMM - arc.cy;
      const disc = arc.radiusMM * arc.radiusMM - dy * dy;
      if (disc >= 0) {
        const sd = Math.sqrt(disc);
        const xs = sd === 0 ? [arc.cx] : [arc.cx - sd, arc.cx + sd];
        const found: { t: number; x: number }[] = [];
        for (const x of xs) {
          const phi = Math.atan2(yMM - arc.cy, x - arc.cx);
          let d = phi - arc.startAngle;
          if (sweep > 0) {
            while (d < 0) d += 2 * Math.PI;
            while (d >= 2 * Math.PI) d -= 2 * Math.PI;
          } else {
            while (d > 0) d -= 2 * Math.PI;
            while (d <= -2 * Math.PI) d += 2 * Math.PI;
          }
          const t = d / sweep;
          if (
            t > 0 && t < 1 &&
            Math.hypot(x - p1[0], yMM - p1[1]) > tolMM &&
            Math.hypot(x - p2[0], yMM - p2[1]) > tolMM
          ) {
            found.push({ t, x });
          }
        }
        found.sort((u, v) => u.t - v.t);
        for (const f of found) out.push({ segmentIndex: i, t: f.t });
      }
    } else if ((a < 0 && b > 0) || (a > 0 && b < 0)) {
      out.push({ segmentIndex: i, t: a / (a - b) });
    }
  }
  return out;
}

// nextGuidelineId returns the lowest unused `rw<n>` id on the doc. The `rw`
// prefix keeps guideline ids distinguishable from run ids (`r1`) and group
// ids (`g1`) at a glance in the runs list, where the guideline's id shows up
// again as every split piece's raceway tag.
export function nextGuidelineId(doc: DesignDoc): string {
  const taken = new Set<number>();
  for (const g of doc.guidelines ?? []) {
    const m = /^rw(\d+)$/.exec(g.id);
    if (m) taken.add(parseInt(m[1], 10));
  }
  let n = 1;
  while (taken.has(n)) n++;
  return `rw${n}`;
}

export function addRacewayGuideline(doc: DesignDoc, yMM: number): DesignDoc {
  if (!Number.isFinite(yMM)) return doc;
  const g: Guideline = { id: nextGuidelineId(doc), kind: 'raceway', y_mm: yMM };
  return { ...doc, guidelines: [...(doc.guidelines ?? []), g] };
}

export function moveGuideline(doc: DesignDoc, id: string, yMM: number): DesignDoc {
  if (!Number.isFinite(yMM)) return doc;
  const list = doc.guidelines ?? [];
  const idx = list.findIndex((g) => g.id === id);
  if (idx < 0 || list[idx].y_mm === yMM) return doc;
  const next = list.slice();
  next[idx] = { ...next[idx], y_mm: yMM };
  return { ...doc, guidelines: next };
}

// removeGuideline drops the line. Runs already split at it keep their
// geometry AND their raceway tag: the cut glass does not un-cut itself
// because the construction line went away, and the pieces still share a
// strip. Clearing the tag here would silently regroup the PDF.
//
// The modelled BOX does go (Tier 2 #104), and it has to: a Raceway is the
// hardware hanging off this guideline and shares its id, so leaving one
// behind produces a doc the Go decoder rejects — every subsequent save 400s
// with no visible cause. Runs keeping `raceway_id` while the box goes is not
// an inconsistency; the tag records which strip the glass shares, which is
// still true.
export function removeGuideline(doc: DesignDoc, id: string): DesignDoc {
  const list = doc.guidelines ?? [];
  if (!list.some((g) => g.id === id)) return doc;
  const next = list.filter((g) => g.id !== id);
  const out: DesignDoc = { ...doc, guidelines: next };
  if (next.length === 0) delete out.guidelines;
  return removeRaceway(out, id);
}

// ---------------------------------------------------------------------------
// Tier 2 #104 / NW #133 — the raceway as a modelled hardware object
// ---------------------------------------------------------------------------

// findRaceway looks up the box for a guideline id. Raceways share the
// guideline's id space, so this is also "does this guideline have a box".
export function findRaceway(doc: DesignDoc, id: string): Raceway | undefined {
  return (doc.raceways ?? []).find((r) => r.id === id);
}

// racewayMemberIds lists the runs mounted on a raceway — every run carrying
// the id, which after "Split tubes at raceway" is every piece that was cut at
// the line, plus any face run labelled by hand.
export function racewayMemberIds(doc: DesignDoc, id: string): string[] {
  if (!id) return [];
  return doc.runs.filter((r) => r.raceway_id === id).map((r) => r.id);
}

// racewayFitBBox is the ARC-AWARE extent of a raceway's member runs, via
// selectionBBoxMM. Using it rather than reading polyline.points is the whole
// point: an arc bows outside the hull of its own vertices, so a box fitted to
// raw points stops short of the glass it is supposed to carry.
function racewayFitBBox(doc: DesignDoc, id: string): BBoxMM | null {
  const ids = racewayMemberIds(doc, id);
  if (ids.length === 0) return null;
  return selectionBBoxMM(doc, ids);
}

// writeRaceway upserts one box, preserving declaration order. Returns the
// SAME doc when nothing changed — EditorPage's applyOp and the undo-coalescing
// window both read reference identity to decide whether an edit happened.
function writeRaceway(doc: DesignDoc, next: Raceway): DesignDoc {
  const list = doc.raceways ?? [];
  const idx = list.findIndex((r) => r.id === next.id);
  if (idx >= 0) {
    const cur = list[idx];
    if (
      cur.x_mm === next.x_mm &&
      cur.length_mm === next.length_mm &&
      (cur.height_mm ?? 0) === (next.height_mm ?? 0) &&
      (cur.depth_mm ?? 0) === (next.depth_mm ?? 0)
    ) {
      return doc;
    }
    const copy = list.slice();
    copy[idx] = next;
    return { ...doc, raceways: copy };
  }
  return { ...doc, raceways: [...list, next] };
}

// fitRacewayToRuns sizes the box to the runs mounted on it.
//
// This is the ONE place the flush-vs-overhang assumption is applied. See
// RACEWAY_END_MARGIN_MM: no source says whether the box stops level with the
// outermost letters or runs past them, so V1 is flush and the answer, when a
// shop gives us one, is a one-line change here.
//
// Height and depth are carried through untouched — auto-fit answers "where
// does the box start and how long is it", never "what stock is it made from".
export function fitRacewayToRuns(doc: DesignDoc, id: string): DesignDoc {
  const rw = findRaceway(doc, id);
  if (!rw) return doc;
  const bbox = racewayFitBBox(doc, id);
  if (!bbox) return doc;
  return writeRaceway(doc, {
    ...rw,
    x_mm: bbox.minX - RACEWAY_END_MARGIN_MM,
    length_mm: bbox.maxX - bbox.minX + 2 * RACEWAY_END_MARGIN_MM,
  });
}

// createRaceway adds the box for an existing raceway guideline, auto-fitted
// to its member runs.
//
// A guideline with no members yet gets a box spanning the design's view box
// instead of a zero-length one: the operator asked for a raceway, and a box
// they can see and drag is a better starting point than an invisible one they
// have to discover. Re-running on a guideline that already has a box is a
// no-op — use fitRacewayToRuns to re-fit.
export function createRaceway(doc: DesignDoc, guidelineId: string): DesignDoc {
  const guide = (doc.guidelines ?? []).find(
    (g) => g.id === guidelineId && g.kind === 'raceway',
  );
  // A box whose id names no RACEWAY guideline is rejected by the Go decoder,
  // so refusing here keeps the failure in the editor instead of at save time.
  if (!guide) return doc;
  if (findRaceway(doc, guidelineId)) return doc;
  const bbox = racewayFitBBox(doc, guidelineId);
  const [vx, , vw] = doc.view_box_mm;
  const seeded: Raceway = bbox
    ? {
        id: guidelineId,
        x_mm: bbox.minX - RACEWAY_END_MARGIN_MM,
        length_mm: bbox.maxX - bbox.minX + 2 * RACEWAY_END_MARGIN_MM,
      }
    : { id: guidelineId, x_mm: vx, length_mm: vw };
  return writeRaceway(doc, seeded);
}

// setRacewayGeometry applies a numeric-entry or drag edit. Every field is
// operator-overridable on purpose — the defaults are current commercial
// practice from a weaker source class than the rest of docs/neon-rules/, and
// a shop with a different box must be able to say so.
//
// A non-positive height/depth is stored as `undefined` rather than 0 so it
// keeps meaning "use the shop default" and stays out of the saved JSON.
// Negative lengths are clamped to 0 (a box cannot be inside-out); X is free
// to go anywhere, including negative world coordinates.
export function setRacewayGeometry(
  doc: DesignDoc,
  id: string,
  patch: Partial<Pick<Raceway, 'x_mm' | 'length_mm' | 'height_mm' | 'depth_mm'>>,
): DesignDoc {
  const rw = findRaceway(doc, id);
  if (!rw) return doc;
  const num = (v: number | undefined, fallback: number | undefined) =>
    v != null && Number.isFinite(v) ? v : fallback;
  const next: Raceway = {
    id: rw.id,
    x_mm: num(patch.x_mm, rw.x_mm) ?? rw.x_mm,
    length_mm: Math.max(0, num(patch.length_mm, rw.length_mm) ?? rw.length_mm),
  };
  const h = num(patch.height_mm, rw.height_mm);
  if (h != null && h > 0) next.height_mm = h;
  const d = num(patch.depth_mm, rw.depth_mm);
  if (d != null && d > 0) next.depth_mm = d;
  return writeRaceway(doc, next);
}

// dragRacewayEnd moves one end of the box in world mm, keeping the other end
// pinned. Dragging the left end past the right (or vice versa) collapses to a
// zero-length box rather than flipping it inside out.
export function dragRacewayEnd(
  doc: DesignDoc,
  id: string,
  end: 'left' | 'right',
  xMM: number,
): DesignDoc {
  const rw = findRaceway(doc, id);
  if (!rw || !Number.isFinite(xMM)) return doc;
  if (end === 'left') {
    const right = rw.x_mm + rw.length_mm;
    const left = Math.min(xMM, right);
    return setRacewayGeometry(doc, id, { x_mm: left, length_mm: right - left });
  }
  return setRacewayGeometry(doc, id, {
    length_mm: Math.max(0, xMM - rw.x_mm),
  });
}

// removeRaceway drops the box while leaving the guideline and every
// `raceway_id` alone: un-modelling the hardware does not un-cut the glass.
export function removeRaceway(doc: DesignDoc, id: string): DesignDoc {
  const list = doc.raceways ?? [];
  if (!list.some((r) => r.id === id)) return doc;
  const next = list.filter((r) => r.id !== id);
  const out: DesignDoc = { ...doc, raceways: next };
  if (next.length === 0) delete out.raceways;
  return out;
}

// racewayEffectiveHeightMM / racewayEffectiveDepthMM resolve the "0 means
// shop default" sentinel. Twins of Raceway.EffectiveHeightMM /
// EffectiveDepthMM in internal/designdoc/types.go — the canvas draws from
// these while the PDF draws from those, so they have to agree.
export function racewayEffectiveHeightMM(rw: Raceway): number {
  return rw.height_mm && rw.height_mm > 0 ? rw.height_mm : RACEWAY_DEFAULT_HEIGHT_MM;
}

export function racewayEffectiveDepthMM(rw: Raceway): number {
  return rw.depth_mm && rw.depth_mm > 0 ? rw.depth_mm : RACEWAY_DEFAULT_DEPTH_MM;
}

// racewaySpliceCount is the number of butt splices a box of this length
// needs: sections ship at RACEWAY_SPLICE_MM (10 ft) or shorter, so exactly
// 10 ft needs none and 25 ft arrives in three pieces with two seams. Twin of
// Raceway.SpliceCount in Go.
export function racewaySpliceCount(rw: Raceway): number {
  if (rw.length_mm <= RACEWAY_SPLICE_MM) return 0;
  return Math.max(0, Math.ceil(rw.length_mm / RACEWAY_SPLICE_MM) - 1);
}

export type SplitAtRacewayResult = {
  doc: DesignDoc;
  // Runs that crossed the line and were cut.
  runsSplit: number;
  // Total pieces those runs became.
  piecesCreated: number;
  // Closed runs carrying electrodes, which we decline to touch — see below.
  skippedClosedWithElectrodes: number;
};

// splitTubesAtRaceway cuts every run crossing the guideline at the crossing
// point and stamps each resulting piece with the guideline's id as its
// RacewayID (Tier 2 #74). This is the canonical channel-letter-with-raceway
// construction: all tubes terminate at one horizontal back-channel.
//
// Idempotent by construction, not by bookkeeping. Splitting leaves every
// piece with an endpoint exactly on the line, and racewayCrossings excludes
// the endpoints of an open run, so a second pass finds no crossings and
// returns the input doc unchanged. Nothing has to remember what was already
// cut.
//
// MOVING the guideline and splitting again does NOT undo the previous cut —
// it adds a second one, because the old split is now indistinguishable from
// glass the operator drew that way. Undo is the way back, and it is one step
// (the whole sweep is a single editDoc).
//
// Closed runs (a letter's face outline is one) are opened at their first
// crossing rather than skipped, since a raceway through an "O" is ordinary
// work. A closed run carrying electrodes is skipped and counted: its live arc
// is defined by the walk between them, and opening the loop destroys that
// with no non-arbitrary answer for which piece inherits which electrode. Same
// call as autoSplitOverlongTubes, for the same reason.
export function splitTubesAtRaceway(
  doc: DesignDoc,
  guidelineId: string,
): SplitAtRacewayResult {
  const none: SplitAtRacewayResult = {
    doc,
    runsSplit: 0,
    piecesCreated: 0,
    skippedClosedWithElectrodes: 0,
  };
  const guideline = (doc.guidelines ?? []).find((g) => g.id === guidelineId);
  if (!guideline) return none;
  const yMM = guideline.y_mm;

  let out = doc;
  let runsSplit = 0;
  let piecesCreated = 0;
  let skippedClosedWithElectrodes = 0;

  // Snapshot up front: splitting mints new runs, and the pieces are already
  // cut at the line — re-examining them would find nothing but would let a
  // future change loop.
  const sourceIds = doc.runs.map((r) => r.id);

  for (const sourceId of sourceIds) {
    const run = out.runs.find((r) => r.id === sourceId);
    if (!run) continue;
    const closed = !!run.polyline.closed;
    const crossings = racewayCrossings(run.polyline.points, closed, yMM, undefined, run.polyline.segment_types);
    if (crossings.length === 0) continue;

    // Opening a closed loop is a visible edit that happens before we know the
    // splits will land; snapshot so an abandoned run leaves the doc as found.
    const outAtRunStart = out;

    if (closed) {
      if ((run.electrodes?.length ?? 0) > 0) {
        skippedClosedWithElectrodes++;
        continue;
      }
      const opened = openClosedRunAtCrossing(out, sourceId, crossings[0]);
      if (!opened) continue;
      out = opened;
    }

    // Straighten every arc crossing before the cut loop: an arc can cross the
    // line twice, and cutting at the first would lose the second.
    out = vertexAtEachArcCrossing(out, sourceId, yMM);

    // Re-derive crossings against whatever shape we are now holding, and cut
    // the head off one at a time. Walking the remaining tail means never
    // having to track how earlier inserts shifted the vertex indices.
    const pieceIds: string[] = [];
    let tailId = sourceId;
    let guard = 0;
    for (;;) {
      const tail = out.runs.find((r) => r.id === tailId);
      if (!tail) break;
      const rest = racewayCrossings(tail.polyline.points, false, yMM, undefined, tail.polyline.segment_types);
      if (rest.length === 0) break;
      const cut = splitRunAtSegmentT(out, tailId, rest[0].segmentIndex, rest[0].t);
      if (!cut) break;
      out = cut.doc;
      pieceIds.push(cut.headId);
      tailId = cut.tailId;
      // A crossing count can only shrink; the bound is paranoia about a
      // pathological polyline, not a known case.
      if (++guard > run.polyline.points.length + 4) break;
    }

    if (pieceIds.length === 0) {
      // Nothing was cut. For an open run that means the crossings were not
      // splittable after all; for a closed one it means we opened the loop
      // for nothing. Either way, put the doc back.
      out = outAtRunStart;
      continue;
    }
    pieceIds.push(tailId);

    // Stamp every piece with the guideline id so the PDF's combined strip
    // page (PR #43) groups them.
    const ids = new Set(pieceIds);
    out = {
      ...out,
      runs: out.runs.map((r) => (ids.has(r.id) ? { ...r, raceway_id: guidelineId } : r)),
    };
    runsSplit++;
    piecesCreated += pieceIds.length;
  }

  if (runsSplit === 0 && skippedClosedWithElectrodes === 0) return none;
  return { doc: out, runsSplit, piecesCreated, skippedClosedWithElectrodes };
}

// vertexAtEachArcCrossing puts a vertex on the line at every interior ARC
// crossing ahead of splitTubesAtRaceway's cut loop. An arc can cross the line
// twice; cutting at the first crossing straightens the segment and would lose
// the second, so all of them are instead turned into vertices first. It runs
// on an OPEN run (the closed half has already been opened by the caller).
function vertexAtEachArcCrossing(
  doc: DesignDoc,
  runId: string,
  yMM: number,
): DesignDoc {
  const run = doc.runs.find((r) => r.id === runId);
  if (!run) return doc;
  const pts = run.polyline.points;
  const types = run.polyline.segment_types;
  const crossings = racewayCrossings(pts, false, yMM, RACEWAY_ON_LINE_TOL_MM, types);
  if (!crossings.some((c) => c.t > 0 && isArcKind(segmentTypeAt(run, c.segmentIndex)))) {
    return doc;
  }
  // Resolve every on-glass point against the ORIGINAL geometry before mutating
  // (the points don't change), then apply in DESCENDING (segmentIndex, t) order
  // so an earlier index is never invalidated by a later insert.
  const arcOnes = crossings
    .filter((c) => c.t > 0 && isArcKind(segmentTypeAt(run, c.segmentIndex)))
    .map((c) => ({
      seg: c.segmentIndex,
      t: c.t,
      point: pointOnSegment(pts[c.segmentIndex], pts[c.segmentIndex + 1], segmentTypeAt(run, c.segmentIndex), c.t),
    }))
    .sort((u, v) => v.seg - u.seg || v.t - u.t);
  let out = doc;
  for (const x of arcOnes) out = insertVertexAt(out, runId, x.seg, x.point);
  return out;
}

// openClosedRunAtCrossing rewrites a closed run as an open polyline that
// starts and ends at the given crossing, tracing the same physical loop.
// Unlike breakOpen it places no electrodes — a raceway split is a geometry
// operation, and the spec leaves electrode placement to the operator (or to
// the auto-batch in Tier 2 #72).
//
// Returns null when the loop is too small to open.
function openClosedRunAtCrossing(
  doc: DesignDoc,
  runId: string,
  at: RacewayCrossing,
): DesignDoc | null {
  const run = doc.runs.find((r) => r.id === runId);
  if (!run || !run.polyline.closed) return null;
  const pts = run.polyline.points;
  const n = pts.length;
  if (n < 3) return null;

  // Rotate the loop so it begins at the crossing. When the crossing is mid
  // segment the cut point becomes a new vertex at both ends; when it is
  // already a vertex we rotate to it and duplicate it, exactly as breakOpen
  // does.
  const k = at.segmentIndex;
  const hasTypes = !!run.polyline.segment_types;
  let rotated: [number, number][];
  // segment_types rotates with the vertices. Index i is the segment LEAVING
  // vertex i, and this walk starts somewhere else, so every entry moves —
  // leaving the array as found both mis-indexes each arc and (in the
  // mid-segment case, which adds two vertices) makes it the wrong length,
  // which the Go decoder turns into a 400 on the next save. Same family as
  // Bug #17's splitRun: this is the closed-run half of the raceway split.
  let rotTypes: SegmentKind[] | undefined;
  if (at.t <= RACEWAY_ON_LINE_TOL_MM) {
    rotated = [...pts.slice(k), ...pts.slice(0, k), pts[k]];
    // n+1 vertices, so n segments: new segment j is old segment (k+j) mod n.
    if (hasTypes) {
      rotTypes = [];
      for (let j = 0; j < n; j++) rotTypes.push(segmentTypeAt(run, (k + j) % n));
    }
  } else {
    const p1 = pts[k];
    const p2 = pts[(k + 1) % n];
    // On an arc the cut point sits ON the glass at sweep fraction at.t; a
    // chord interpolation would put it below the bow the operator drew.
    const type = segmentTypeAt(run, k);
    const cut: [number, number] = isArcKind(type)
      ? pointOnSegment(p1, p2, type, at.t)
      : [p1[0] + at.t * (p2[0] - p1[0]), p1[1] + at.t * (p2[1] - p1[1])];
    // The cut sits between vertex k and k+1, so the opened walk runs
    // cut -> k+1 -> … -> k -> cut.
    const after = pts.slice(k + 1);
    const before = pts.slice(0, k + 1);
    rotated = [cut, ...after, ...before, cut];
    // n+2 vertices, so n+1 segments. The two ends are the halves of old
    // segment k, which the cut point straightens; the n-1 segments between
    // them are untouched arcs, walked in order from k+1. Straightening only
    // the segment the cut lands in is the Bug #17 decision, applied here for
    // the same reason it applies to insertVertex.
    if (hasTypes) {
      rotTypes = ['line'];
      for (let j = 1; j < n; j++) rotTypes.push(segmentTypeAt(run, (k + j) % n));
      rotTypes.push('line');
    }
  }

  return mapRun(doc, runId, (r) => {
    const polyline = { ...r.polyline, points: rotated, closed: false };
    if (rotTypes) polyline.segment_types = rotTypes;
    const next: DesignRun = {
      ...r,
      polyline,
    };
    // Direction is meaningless on an open run (runArcs walks the whole
    // polyline); a stale value would misdirect the live-arc walk later.
    delete next.direction;
    return next;
  });
}

// ---------------------------------------------------------------------------
// Tier 3 #78 — arc / line segment conversion
// ---------------------------------------------------------------------------

// setSegmentType marks one segment of a run as a straight line or a circular
// arc. The vertex list never changes — an arc alters what is drawn BETWEEN two
// vertices, so every electrode, bend, blockout and annotation index survives
// untouched. That is the whole reason the field is per-segment rather than
// per-vertex.
//
// The `segment_types` array is allocated lazily, filled with 'line', the first
// time a segment is curved; setting the last arc back to a line drops the
// array again so the doc round-trips byte-identically to a pre-#78 one. The Go
// decoder validates the array's length at unmarshal, so a wrong-length array
// is a failed save rather than a silent disagreement — which makes keeping it
// exactly `segmentCount` long a correctness requirement, not tidiness.
export function setSegmentType(
  doc: DesignDoc,
  runId: string,
  segmentIndex: number,
  type: SegmentKind,
): DesignDoc {
  const run = doc.runs.find((r) => r.id === runId);
  if (!run) return doc;
  const count = segmentCount(run);
  if (segmentIndex < 0 || segmentIndex >= count) return doc;
  if (segmentTypeAt(run, segmentIndex) === type) return doc;

  // An arc needs two distinct endpoints to define a circle. Refusing here
  // keeps a degenerate segment from being marked curved and then silently
  // drawn straight by every consumer. Both sides are equally undefined on a
  // zero-length chord, so the guard asks isArcKind rather than naming 'arc'.
  if (isArcKind(type)) {
    const pts = run.polyline.points;
    const a = pts[segmentIndex];
    const b = pts[(segmentIndex + 1) % pts.length];
    if (a[0] === b[0] && a[1] === b[1]) return doc;
  }

  const next: SegmentKind[] = [];
  for (let i = 0; i < count; i++) {
    next.push(i === segmentIndex ? type : segmentTypeAt(run, i));
  }

  return mapRun(doc, runId, (r) => {
    const polyline = { ...r.polyline };
    if (next.some((t) => isArcKind(t))) {
      polyline.segment_types = next;
    } else {
      delete polyline.segment_types;
    }
    return { ...r, polyline };
  });
}

export function convertSegmentToArc(
  doc: DesignDoc,
  runId: string,
  segmentIndex: number,
): DesignDoc {
  return setSegmentType(doc, runId, segmentIndex, 'arc');
}

export function convertSegmentToLine(
  doc: DesignDoc,
  runId: string,
  segmentIndex: number,
): DesignDoc {
  return setSegmentType(doc, runId, segmentIndex, 'line');
}

// flipSegmentArc — Tier 3 #87. Move an arc's bow to the other side of its
// chord. The endpoints, the radius and the arc LENGTH are all unchanged; only
// which side the glass falls on moves, so no takeoff, estimate or validation
// number shifts under a flip.
//
// A no-op on a straight segment: there is no side to flip, and inventing one
// would turn "flip" into a second, differently-named "convert to arc".
export function flipSegmentArc(
  doc: DesignDoc,
  runId: string,
  segmentIndex: number,
): DesignDoc {
  const run = doc.runs.find((r) => r.id === runId);
  if (!run) return doc;
  const current = segmentTypeAt(run, segmentIndex);
  if (!isArcKind(current)) return doc;
  return setSegmentType(doc, runId, segmentIndex, flipArcKind(current));
}
