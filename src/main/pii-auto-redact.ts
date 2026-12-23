// Optional PII auto-redaction after capture (Capture -> Context stage).
// Local-only: uses the same on-device OCR word boxes + PII locator as the manual
// PII Redaction review. When enabled, saves a NEW redacted copy next to the
// untouched original, exactly like the manual "save redacted copy" flow, so the
// user can review it and re-do redaction from the original at any time.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PNG } from 'pngjs';
import type { Capture, Entitlements, RedactionBox } from '../shared/types';
import type { HistoryStore } from './history/store';
import type { EventLog } from './events/log';
import type { OcrResult } from './ocr';
import { runOcr } from './ocr';
import { locatePiiInOcr, boxesForDetections } from './ai/pii-locate';
import { redactBoxesOnPng } from './capture/redact-png';
import { contextualise } from './pipeline';
import { isPiiAutoRedactEnabled } from './prefs/pii-auto-redact';

/** Return a copy of the PNG bytes with solid redaction boxes painted (pure, testable). */
export function redactPngBuffer(pngBytes: Buffer, boxes: RedactionBox[]): Buffer {
  const png = PNG.sync.read(pngBytes);
  redactBoxesOnPng(png, boxes);
  return PNG.sync.write(png);
}

export type AutoRedactDeps = {
  enabled: boolean;
  outputDir: string;
  ocrFn?: (path: string) => Promise<OcrResult>;
  aiTaggingEnabled?: boolean;
};

/**
 * If auto-redaction is on and the capture has located PII, write a redacted copy
 * as a new history capture (piiRedactedApplied = true) and return it.
 * Returns null when nothing was done. Never modifies the original file.
 */
export async function autoRedactCapture(
  capture: Capture,
  ent: Entitlements,
  history: HistoryStore,
  events: EventLog,
  deps: AutoRedactDeps,
): Promise<Capture | null> {
  if (!deps.enabled) return null;
  if (!capture.hasPii || capture.piiRedactedApplied) return null;
  if (capture.kind && capture.kind !== 'screenshot') return null;
  try {
    const ocr = await (deps.ocrFn ?? runOcr)(capture.imagePath);
    const detections = locatePiiInOcr(ocr);
    const boxes = boxesForDetections(detections, detections.map(d => d.id));
    if (!boxes.length) {
      events.append(capture.workspaceId, 'pii', 'Auto-redact: PII detected but no regions located — review in PII Redaction');
      return null;
    }
    const id = randomUUID();
    const imagePath = join(deps.outputDir, `${id}.png`);
    writeFileSync(imagePath, redactPngBuffer(readFileSync(capture.imagePath), boxes));
    const copy: Capture = {
      id,
      workspaceId: capture.workspaceId,
      filename: `${capture.filename} redacted`,
      imagePath,
      kind: 'screenshot',
      tag: null,
      ocrText: '',
      hasPii: false,
      createdAt: Date.now(),
      piiRedactedApplied: true,
    };
    history.insert(copy);
    const enriched = await contextualise(copy, ent, history, events, deps.ocrFn ?? runOcr, {
      aiTaggingEnabled: deps.aiTaggingEnabled,
    });
    events.append(capture.workspaceId, 'pii', `Auto-redacted ${boxes.length} PII region(s) into a redacted copy`);
    return { ...enriched, piiRedactedApplied: true };
  } catch {
    // Best-effort: the original capture is already saved and flagged.
    return null;
  }
}

export { isPiiAutoRedactEnabled };
