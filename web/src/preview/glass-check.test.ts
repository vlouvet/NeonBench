import { describe, expect, it } from 'vitest';
import type { DesignDoc } from '../api';
import * as ops from '../lib/docOps';
import { hersheyTextToRuns } from '../lib/hershey/text';
import { closestGlass } from './glass-check';

const D = 12;
// No @types/node in this project: reach the two node things by name.
const env = ((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {});
const fsName = 'node:fs';
const opts = { openingGapMM: 6.35, clearanceMM: 14.5 };

function glyphDoc(text: string, originX = 0, originY = 200, prefix = 't'): DesignDoc {
  const strokes = hersheyTextToRuns({ text, font: 'rowmans', capHeightMM: 100, originX, originY });
  return {
    version: 1,
    view_box_mm: [0, 0, 1000, 500],
    runs: strokes.map((r, i) => ({ id: `${prefix}-${i + 1}`, polyline: { points: r.points, closed: false }, tube_diameter_mm: D })),
  };
}

describe('closestGlass', () => {
  it('flags two tubes drawn across each other', () => {
    const doc: DesignDoc = {
      version: 1,
      view_box_mm: [0, 0, 1000, 500],
      runs: [
        { id: 'a', polyline: { points: [[0, 50], [100, 50]], closed: false }, tube_diameter_mm: D },
        { id: 'b', polyline: { points: [[50, 0], [50, 100]], closed: false }, tube_diameter_mm: D },
      ],
    };
    expect(closestGlass(doc, D)!.distanceMM).toBeLessThan(D);
  });

  it('finds the E clear once Make neon tubes has folded its bar behind', () => {
    const typed = glyphDoc('E');
    // Negative control: as typed, the bars sit on the upright.
    expect(closestGlass(typed, D)!.distanceMM).toBeLessThan(D);
    const made = ops.makeNeonTubes(typed, typed.runs.map((r) => r.id), opts).doc;
    expect(made.runs.length).toBe(1);
    expect(closestGlass(made, D)!.distanceMM).toBeGreaterThanOrEqual(D);
  });
});

// Report, not a test: every glyph of the default font through Make neon
// tubes. Run with OUT=/path/report.json to write it.
describe.runIf(!!env.OUT)('alphabet sweep', () => {
  it('writes the report', async () => {
    const sets = {
      upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      lower: 'abcdefghijklmnopqrstuvwxyz',
      digits: '0123456789',
    };
    const rows: unknown[] = [];
    const docs: Record<string, DesignDoc> = {};
    for (const [set, chars] of Object.entries(sets)) {
      const sheet: DesignDoc = { version: 1, view_box_mm: [0, 0, 1700, 620], runs: [] };
      [...chars].forEach((ch, n) => {
        const typed = glyphDoc(ch, 60 + (n % 9) * 180, 150 + Math.floor(n / 9) * 190, `g${n}`);
        const res = ops.makeNeonTubes(typed, typed.runs.map((r) => r.id), opts);
        const hit = closestGlass(res.doc, D);
        rows.push({
          set, ch, strokes: typed.runs.length, tubes: res.doc.runs.length,
          closestMM: hit ? Math.round(hit.distanceMM * 10) / 10 : null,
          gapMM: hit ? Math.round((hit.distanceMM - D) * 10) / 10 : null,
          between: hit ? (hit.runA === hit.runB ? 'same tube' : 'two tubes') : null,
          at: hit ? hit.at.map((v) => Math.round(v)) : null,
          steps: res.steps.map((s) => s.tool),
        });
        sheet.runs.push(...res.doc.runs.map((r) => ({ ...r, color: 'classic-red' })));
      });
      docs[set] = sheet;
    }
    const { writeFileSync } = await import(/* @vite-ignore */ fsName);
    writeFileSync(env.OUT!, JSON.stringify({ rows, docs }));
    expect(rows.length).toBe(62);
  });
});
