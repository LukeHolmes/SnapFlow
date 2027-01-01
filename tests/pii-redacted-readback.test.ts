import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDb } from '../src/main/db';
import { HistoryStore } from '../src/main/history/store';
import { evidencePiiBlocked } from '../src/main/evidence/pii-gate';
import { cloudAiGate } from '../src/main/ai/cloud-guard';
import type { Capture } from '../src/shared/types';

const WS = 'ws_redacted';

function fresh() {
  const db = openDb(join(tmpdir(), 'snapflow-redflag-' + randomUUID() + '.db'));
  return { db, history: new HistoryStore(db) };
}
const cap = (over: Partial<Capture>): Capture => ({
  id: randomUUID(), workspaceId: WS, filename: 'shot', imagePath: '/x.png',
  kind: 'screenshot', tag: 'ui', ocrText: '', hasPii: false, createdAt: Date.now(), ...over,
});

describe('History reads back the PII redaction flag', () => {
  it('a manually redacted copy round-trips piiRedactedApplied through get, list, search and guides', () => {
    const { history } = fresh();
    const original = cap({ filename: 'Login screen', hasPii: true, ocrText: 'contact test@example.com' });
    // Mirrors captureSaveRedacted: a new capture saved with piiRedactedApplied = true.
    const redacted = cap({ filename: 'Login screen redacted', hasPii: true, ocrText: 'contact redacted', piiRedactedApplied: true });
    history.insert(original);
    history.insert(redacted);

    assert.equal(history.get(WS, redacted.id)!.piiRedactedApplied, true);
    assert.equal(history.get(WS, original.id)!.piiRedactedApplied, false);

    const listed = history.list(WS);
    assert.equal(listed.find(c => c.id === redacted.id)!.piiRedactedApplied, true);
    assert.equal(listed.find(c => c.id === original.id)!.piiRedactedApplied, false);

    const found = history.search(WS, 'redacted');
    assert.ok(found.some(c => c.id === redacted.id));
    assert.equal(found.find(c => c.id === redacted.id)!.piiRedactedApplied, true);

    const guide = history.createGuide(WS, { title: 'G', type: 'sop', captureIds: [redacted.id] });
    const step = history.getGuide(WS, guide.id)!.steps[0];
    assert.equal(step.capture?.piiRedactedApplied, true);
  });

  it('the flag survives re-analysis (updateAnalysis does not clear it)', () => {
    const { history } = fresh();
    const redacted = cap({ piiRedactedApplied: true });
    history.insert(redacted);
    history.updateAnalysis(redacted.id, 'Luke Holmes', 'ui', true);
    const got = history.get(WS, redacted.id)!;
    assert.equal(got.hasPii, true);
    assert.equal(got.piiRedactedApplied, true);
  });

  it('evidence linking allows a redacted copy whose OCR still trips PII detection', () => {
    const { history } = fresh();
    // Redacted copy whose remaining text (e.g. a visible name) still trips PII detection.
    const redacted = cap({ filename: 'Patient form redacted', piiRedactedApplied: true });
    history.insert(redacted);
    history.updateAnalysis(redacted.id, 'Patient name: Sarah', 'document', true);
    const loaded = history.get(WS, redacted.id)!;
    assert.equal(loaded.hasPii, true);
    assert.equal(evidencePiiBlocked(loaded), false, 'redacted copy must be linkable');
  });

  it('evidence linking still blocks an unredacted capture with PII', () => {
    const { history } = fresh();
    const plain = cap({ hasPii: true });
    history.insert(plain);
    assert.equal(evidencePiiBlocked(history.get(WS, plain.id)!), true);
    const clean = cap({ hasPii: false });
    history.insert(clean);
    assert.equal(evidencePiiBlocked(history.get(WS, clean.id)!), false);
  });

  it('cloud AI gate sees a stored redacted copy as redacted', () => {
    const { db, history } = fresh();
    const redacted = cap({ hasPii: true, piiRedactedApplied: true });
    history.insert(redacted);
    db.prepare("INSERT INTO app_prefs (key, value) VALUES ('ai_tagging_opt_in', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
    const ent = { aiEnabled: true } as never;
    const gate = cloudAiGate(db, ent, [history.get(WS, redacted.id)!]);
    assert.notEqual((gate as { reason?: string }).reason, 'pii');
  });
});
