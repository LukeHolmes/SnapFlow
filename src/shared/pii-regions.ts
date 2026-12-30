// Pure helpers for the PII review modal's redaction regions.
// Shared by the renderer (drawing / preview) and the main process (validating
// manual regions sent over IPC). No Electron or DOM imports.

import type { RedactionBox } from './types';

export const MAX_MANUAL_BOXES = 50;
/** Smallest manual region (device pixels) accepted on either side. */
export const MIN_MANUAL_BOX_SIDE = 3;

export interface ImageSize {
  width: number;
  height: number;
}

function finite(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

/** Order corners so x0 <= x1 and y0 <= y1 (drag in any direction). */
export function normaliseBox(box: RedactionBox): RedactionBox {
  return {
    x0: Math.min(box.x0, box.x1),
    y0: Math.min(box.y0, box.y1),
    x1: Math.max(box.x0, box.x1),
    y1: Math.max(box.y0, box.y1),
  };
}

/** Clamp a box to the image bounds. */
export function clampBox(box: RedactionBox, size: ImageSize): RedactionBox {
  const b = normaliseBox(box);
  const w = Math.max(0, size.width);
  const h = Math.max(0, size.height);
  return {
    x0: Math.max(0, Math.min(w, b.x0)),
    y0: Math.max(0, Math.min(h, b.y0)),
    x1: Math.max(0, Math.min(w, b.x1)),
    y1: Math.max(0, Math.min(h, b.y1)),
  };
}

export function boxWidth(box: RedactionBox): number {
  return Math.max(0, box.x1 - box.x0);
}

export function boxHeight(box: RedactionBox): number {
  return Math.max(0, box.y1 - box.y0);
}

/**
 * Convert a drag on the displayed preview (CSS pixels relative to the image
 * element) into a device-pixel box on the source image.
 */
export function displayRectToImageBox(
  start: { x: number; y: number },
  end: { x: number; y: number },
  display: ImageSize,
  image: ImageSize,
): RedactionBox {
  const sx = display.width > 0 ? image.width / display.width : 1;
  const sy = display.height > 0 ? image.height / display.height : 1;
  return clampBox({ x0: start.x * sx, y0: start.y * sy, x1: end.x * sx, y1: end.y * sy }, image);
}

export function isUsableManualBox(box: RedactionBox): boolean {
  return boxWidth(box) >= MIN_MANUAL_BOX_SIDE && boxHeight(box) >= MIN_MANUAL_BOX_SIDE;
}

export class ManualBoxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManualBoxError';
  }
}

/**
 * Validate manual regions coming from the renderer. Rejects malformed input,
 * clamps to the image, drops regions that are too small to matter, and caps
 * the count.
 */
export function sanitiseManualBoxes(input: unknown, size: ImageSize): RedactionBox[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new ManualBoxError('Invalid manual redaction regions');
  if (input.length > MAX_MANUAL_BOXES) throw new ManualBoxError(`Too many manual redaction regions (max ${MAX_MANUAL_BOXES})`);
  const out: RedactionBox[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') throw new ManualBoxError('Invalid manual redaction region');
    const b = raw as Record<string, unknown>;
    if (!finite(b.x0) || !finite(b.y0) || !finite(b.x1) || !finite(b.y1)) {
      throw new ManualBoxError('Invalid manual redaction region');
    }
    const box = clampBox({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 }, size);
    if (isUsableManualBox(box)) out.push(box);
  }
  return out;
}

export interface RedactionSelection {
  /** Detection ids to redact. `undefined` keeps the legacy meaning "all detections". */
  selectedIds?: string[];
  manualBoxes?: RedactionBox[];
}

/**
 * Decide which detected regions to burn, preserving legacy behaviour:
 * a bare id, or an object without `selectedIds`, redacts every detection.
 * An explicit (possibly empty) `selectedIds` array is honoured exactly, so a
 * user can remove every pre-filled region and keep only manual ones.
 */
export function resolveSelectedIds(detections: Array<{ id: string }>, selection: RedactionSelection | undefined): string[] {
  if (!selection || selection.selectedIds === undefined) return detections.map(d => d.id);
  const known = new Set(detections.map(d => d.id));
  return selection.selectedIds.filter(id => known.has(id));
}

/** Combine detected boxes and manual boxes, dropping exact duplicates. */
export function combineRedactionBoxes(detected: RedactionBox[], manual: RedactionBox[]): RedactionBox[] {
  const seen = new Set<string>();
  const out: RedactionBox[] = [];
  for (const box of [...detected, ...manual]) {
    const key = `${Math.round(box.x0)}:${Math.round(box.y0)}:${Math.round(box.x1)}:${Math.round(box.y1)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(box);
  }
  return out;
}
