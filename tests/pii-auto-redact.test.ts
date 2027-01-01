import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PNG } from 'pngjs';
import { openDb } from '../src/main/db';
import { HistoryStore } from '../src/main/history/store';
import { EventLog } from '../src/main/events/log';
import { entitlementsFor } from '../src/main/entitlements';
import { contextualise } from '../src/main/pipeline';
import { autoRedactCapture, redactPngBuffer } from '../src/main/pii-auto-redact';
import { isPiiAutoRedactEnabled, setPiiAutoRedactEnabled } from '../src/main/prefs/pii-auto-redact';
import { buildRedactedUploadPayload } from '../src/main/evidence/agent';
import type { Capture } from '../src/shared/types';

const WS = 'ws_auto_redact';
const W = 240;
const H = 40;

function makeImage(path: string): void {
  const png = new PNG({ width: W, height: H });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 200; png.data[i + 1] = 210; png.data[i + 2] = 220; png.data[i + 3] = 255;
  }
  writeFileSync(path, PNG.sync.write(png));
}

function px(png: PNG, x: number, y: number): [number, number, number] {
  const i = (png.width * y + x) * 4;
  return [png.data[i], png.data[i + 1], png.data[i + 2]];
}

const emailOcr = async () => ({
  text: 'Email test@example.com today',
  words: [
    { text: 'Email', bbox: { x0: 0, y0: 10, x1: 40, y1: 22 } },
    { text: 'test@example.com', bbox: { x0: 60, y0: 10, x1: 160, y1: 22 } },
    { text: 'today', bbox: { x0: 180, y0: 10, x1: 230, y1: 22 } },
  ],
});
const plainOcr = async () => ({ text: 'nothing sensitive here', words: [] });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pii-auto-'));
  const db = openDb(join(dir, 'snap.db'));
  const history = new HistoryStore(db);
  const events = new EventLog(db);
  const imagePath = join(dir, 'orig.png');
  makeImage(imagePath);
  const cap: Capture = {
    id: 'orig', workspaceId: WS, filename: 'Capture 1', imagePath,
    kind: 'screenshot', tag: null, ocrText: '', hasPii: false, createdAt: Date.now(),
  };
  history.insert(cap);
  return { dir, db, history, events, cap };
}

describe('PII auto-redact on capture', () => {
  it('setting defaults to OFF and round-trips', () => {
    const { db } = setup();
    assert.equal(isPiiAutoRedactEnabled(db), false);
    setPiiAutoRedactEnabled(db, true);
    assert.equal(isPiiAutoRedactEnabled(db), true);
    setPiiAutoRedactEnabled(db, false);
    assert.equal(isPiiAutoRedactEnabled(db), false);
  });

  it('redactPngBuffer changes pixels inside boxes (with padding) and leaves outside pixels unchanged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pii-px-'));
    const p = join(dir, 'a.png');
    makeImage(p);
    const out = PNG.sync.read(redactPngBuffer(readFileSync(p), [{ x0: 60, y0: 10, x1: 160, y1: 22 }]));
    assert.deepEqual(px(out, 100, 15), [17, 17, 17], 'inside box');
    assert.deepEqual(px(out, 57, 7), [17, 17, 17], 'inside 4px padding');
    assert.deepEqual(px(out, 163, 25), [17, 17, 17], 'inside 4px padding');
    assert.deepEqual(px(out, 55, 15), [200, 210, 220], 'left of padding');
    assert.deepEqual(px(out, 165, 15), [200, 210, 220], 'right of padding');
    assert.deepEqual(px(out, 100, 5), [200, 210, 220], 'above padding');
    assert.deepEqual(px(out, 100, 27), [200, 210, 220], 'below padding');
    assert.deepEqual(px(out, 5, 35), [200, 210, 220], 'far corner');
  });

  it('setting OFF: no redacted copy is created and the original is unchanged', async () => {
    const { dir, db, history, events, cap } = setup();
    const before = readFileSync(cap.imagePath);
    const enriched = await contextualise(cap, entitlementsFor('pro'), history, events, emailOcr);
    assert.equal(enriched.hasPii, true);
    const copy = await autoRedactCapture(enriched, entitlementsFor('pro'), history, events, {
      enabled: isPiiAutoRedactEnabled(db), outputDir: dir, ocrFn: emailOcr,
    });
    assert.equal(copy, null);
    assert.equal(history.list(WS).length, 1);
    assert.deepEqual(readFileSync(cap.imagePath), before);
  });

  it('setting ON: saves a redacted copy beside the untouched original', async () => {
    const { dir, db, history, events, cap } = setup();
    setPiiAutoRedactEnabled(db, true);
    const before = readFileSync(cap.imagePath);
    const enriched = await contextualise(cap, entitlementsFor('free'), history, events, emailOcr);
    // Locate pass sees the email; the re-scan of the masked copy sees clean text.
    const ocrByPath = async (path: string) => (path === cap.imagePath ? emailOcr() : plainOcr());
    const copy = await autoRedactCapture(enriched, entitlementsFor('free'), history, events, {
      enabled: isPiiAutoRedactEnabled(db), outputDir: dir, ocrFn: ocrByPath,
    });
    assert.ok(copy, 'expected a redacted copy');
    assert.equal(copy!.piiRedactedApplied, true);
    assert.equal(copy!.filename, 'Capture 1 redacted');
    assert.notEqual(copy!.id, cap.id);
    assert.deepEqual(readFileSync(cap.imagePath), before, 'original untouched');

    const red = PNG.sync.read(readFileSync(copy!.imagePath));
    assert.deepEqual(px(red, 100, 15), [17, 17, 17], 'email region masked');
    // The existing locator's box for this email spans from x=0 (includes the 'Email' label word).
    assert.deepEqual(px(red, 20, 30), [200, 210, 220], 'below the masked line untouched');
    assert.deepEqual(px(red, 200, 15), [200, 210, 220], 'non-PII word untouched');

    const all = history.list(WS);
    assert.equal(all.length, 2);
    const stored = all.find(c => c.id === copy!.id)!;
    assert.equal(stored.hasPii, false, 'redacted copy re-scanned clean');
  });

  it('setting ON but no PII: nothing is created', async () => {
    const { dir, history, events, cap } = setup();
    const enriched = await contextualise(cap, entitlementsFor('pro'), history, events, plainOcr);
    const copy = await autoRedactCapture(enriched, entitlementsFor('pro'), history, events, {
      enabled: true, outputDir: dir, ocrFn: plainOcr,
    });
    assert.equal(copy, null);
    assert.equal(history.list(WS).length, 1);
  });

  it('does not redact an already-redacted copy again', async () => {
    const { dir, history, events, cap } = setup();
    const copy = await autoRedactCapture({ ...cap, hasPii: true, piiRedactedApplied: true }, entitlementsFor('pro'), history, events, {
      enabled: true, outputDir: dir, ocrFn: emailOcr,
    });
    assert.equal(copy, null);
  });

  it('evidence upload payload carries the redacted copy bytes, not the original', async () => {
    const { dir, history, events, cap } = setup();
    const enriched = await contextualise(cap, entitlementsFor('pro'), history, events, emailOcr);
    const copy = await autoRedactCapture(enriched, entitlementsFor('pro'), history, events, {
      enabled: true, outputDir: dir, ocrFn: emailOcr,
    });
    assert.ok(copy);
    const payload = buildRedactedUploadPayload({
      captureId: copy!.id,
      imagePath: copy!.imagePath,
      piiRedacted: true,
      clientCapturedAt: new Date(0).toISOString(),
      itemId: 'item-1',
    });
    const uploaded = Buffer.from(String(payload.redactedPngBase64), 'base64');
    assert.deepEqual(uploaded, readFileSync(copy!.imagePath));
    assert.notDeepEqual(uploaded, readFileSync(cap.imagePath));
    assert.equal(payload.includesUnredactedOriginal, false);
    assert.equal(payload.includesOcrText, false);
    const up = PNG.sync.read(uploaded);
    assert.deepEqual(px(up, 100, 15), [17, 17, 17]);
    assert.ok(readdirSync(dir).filter(f => f.endsWith('.png')).length === 2);
  });
});
