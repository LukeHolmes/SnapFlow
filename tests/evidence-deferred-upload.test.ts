import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/main/db';
import { createEngine, type Engine } from '../src/main/engine';
import { enqueueEvidenceOutbox, upsertLocalLink, dueOutbox } from '../src/main/evidence/outbox';
import { setEvidenceCloudSyncOptIn } from '../src/main/evidence/prefs';
import {
  buildRedactedUploadPayload,
  queueRedactedUpload,
  runEvidenceOutbox,
} from '../src/main/evidence/agent';

type Call = { method: string; path: string; body: Record<string, unknown> };

const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ['SNAPFLOW_TIER', 'SNAPFLOW_CLOUD_URL', 'SNAPFLOW_API_TOKEN'];

function setup(): { engine: Engine; imagePath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ev-deferred-'));
  const engine = createEngine(openDb(join(dir, 'snap.db')));
  setEvidenceCloudSyncOptIn(engine.db, true);
  const imagePath = join(dir, 'cap-1.png');
  writeFileSync(imagePath, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  return { engine, imagePath };
}

/** Mock BFF: records calls; `online` toggles network availability. */
function mockBackend(state: { online: boolean }): Call[] {
  const calls: Call[] = [];
  let n = 0;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!state.online) throw new TypeError('fetch failed');
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ method: init?.method ?? 'GET', path, body });
    if (path === '/v1/evidence/items') {
      n++;
      return new Response(JSON.stringify({ id: `item-${n}` }), { status: 201 });
    }
    if (/^\/v1\/evidence\/items\/[^/]+\/versions$/.test(path)) {
      return new Response(JSON.stringify({ versionId: 'ver-1' }), { status: 201 });
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
  }) as typeof fetch;
  return calls;
}

function linkOffline(engine: Engine, imagePath: string, captureId = 'cap-1'): void {
  // Mirrors the evidenceLinkCapture handler: enqueue create_item, try a flush,
  // then queue the redacted upload whether or not the cloud item exists yet.
  enqueueEvidenceOutbox(engine.db, {
    operation: 'create_item',
    idempotencyKey: `${captureId}:create_item:h`,
    captureId,
    payload: { organisationId: 'org-1', localCaptureId: captureId, testStepId: 'step-1' },
  });
  upsertLocalLink(engine.db, { captureId, organisationId: 'org-1', testStepId: 'step-1' });
}

function queueUpload(engine: Engine, imagePath: string, cloudItemId?: string, captureId = 'cap-1'): void {
  queueRedactedUpload(engine, {
    captureId,
    idempotencyKey: `${captureId}:upload_version:h`,
    cloudItemId,
    payload: buildRedactedUploadPayload({
      captureId,
      imagePath,
      piiRedacted: true,
      clientCapturedAt: new Date(0).toISOString(),
      itemId: cloudItemId,
    }),
  });
}

function pendingCount(engine: Engine): number {
  return (engine.db.prepare(`SELECT COUNT(*) n FROM evidence_pending_uploads`).get() as { n: number }).n;
}

function outboxCount(engine: Engine): number {
  return (engine.db.prepare(`SELECT COUNT(*) n FROM evidence_outbox`).get() as { n: number }).n;
}

function makeDue(engine: Engine): void {
  engine.db.prepare(`UPDATE evidence_outbox SET next_attempt_at = 0`).run();
}

describe('GxP evidence outbox: deferred redacted upload', () => {
  beforeEach(() => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env.SNAPFLOW_TIER = 'pro';
    process.env.SNAPFLOW_CLOUD_URL = 'https://backend.test.invalid';
    process.env.SNAPFLOW_API_TOKEN = 'test-token';
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('uploads the redacted image on a later sync when linking happened offline', async () => {
    const { engine, imagePath } = setup();
    const state = { online: false };
    const calls = mockBackend(state);

    linkOffline(engine, imagePath);
    const first = await runEvidenceOutbox(engine);
    assert.equal(first.processed, 0);
    assert.equal(first.errors, 1);
    queueUpload(engine, imagePath, undefined);
    assert.equal(pendingCount(engine), 1);

    state.online = true;
    makeDue(engine);
    const second = await runEvidenceOutbox(engine);
    assert.equal(second.errors, 0);
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.path}`),
      ['POST /v1/evidence/items', 'POST /v1/evidence/items/item-1/versions'],
    );
    const upload = calls[1].body;
    assert.equal(upload.piiRedacted, true);
    assert.equal(upload.includesUnredactedOriginal, false);
    assert.equal(upload.includesOcrText, false);
    assert.equal(typeof upload.redactedPngBase64, 'string');
    assert.equal(pendingCount(engine), 0);
    assert.equal(outboxCount(engine), 0);
  });

  it('still uploads immediately when the cloud item is created during linking', async () => {
    const { engine, imagePath } = setup();
    const calls = mockBackend({ online: true });

    linkOffline(engine, imagePath);
    await runEvidenceOutbox(engine);
    queueUpload(engine, imagePath, 'item-1');
    await runEvidenceOutbox(engine);

    assert.deepEqual(
      calls.map((c) => c.path),
      ['/v1/evidence/items', '/v1/evidence/items/item-1/versions'],
    );
    assert.equal(pendingCount(engine), 0);
    assert.equal(outboxCount(engine), 0);
  });

  it('keeps the upload pending while create_item keeps failing, and does not duplicate it', async () => {
    const { engine, imagePath } = setup();
    const state = { online: false };
    const calls = mockBackend(state);

    linkOffline(engine, imagePath);
    queueUpload(engine, imagePath, undefined);
    queueUpload(engine, imagePath, undefined);
    await runEvidenceOutbox(engine);
    makeDue(engine);
    await runEvidenceOutbox(engine);
    assert.equal(pendingCount(engine), 1);
    assert.equal(calls.length, 0);

    state.online = true;
    makeDue(engine);
    await runEvidenceOutbox(engine);
    assert.equal(calls.filter((c) => c.path.endsWith('/versions')).length, 1);
    assert.equal(calls.filter((c) => c.path === '/v1/evidence/items').length, 1);
  });

  it('retries a failed upload later without re-creating the item', async () => {
    const { engine, imagePath } = setup();
    const state = { online: false };
    const calls = mockBackend(state);

    linkOffline(engine, imagePath);
    queueUpload(engine, imagePath, undefined);
    // Back online for create only: upload fails once.
    let failUpload = true;
    const inner = globalThis.fetch;
    state.online = true;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (failUpload && String(url).endsWith('/versions')) throw new TypeError('fetch failed');
      return inner(url as string, init);
    }) as typeof fetch;

    await runEvidenceOutbox(engine);
    assert.equal(calls.filter((c) => c.path === '/v1/evidence/items').length, 1);
    assert.equal(dueOutbox(engine.db).length, 0, 'failed upload is backed off');
    assert.equal(outboxCount(engine), 1);

    failUpload = false;
    makeDue(engine);
    await runEvidenceOutbox(engine);
    assert.equal(calls.filter((c) => c.path === '/v1/evidence/items').length, 1);
    assert.equal(calls.filter((c) => c.path.endsWith('/versions')).length, 1);
    assert.equal(outboxCount(engine), 0);
  });

  it('processes create_item before upload_version when both are due', () => {
    const { engine } = setup();
    enqueueEvidenceOutbox(engine.db, {
      operation: 'upload_version',
      idempotencyKey: 'u',
      captureId: 'cap-2',
      payload: { itemId: 'item-x' },
    });
    enqueueEvidenceOutbox(engine.db, {
      operation: 'create_item',
      idempotencyKey: 'c',
      captureId: 'cap-2',
      payload: { localCaptureId: 'cap-2' },
    });
    assert.deepEqual(
      dueOutbox(engine.db).map((r) => r.operation),
      ['create_item', 'upload_version'],
    );
  });

  it('orders create_item first even when the upload became due a millisecond earlier', () => {
    const { engine } = setup();
    enqueueEvidenceOutbox(engine.db, {
      operation: 'upload_version',
      idempotencyKey: 'u-earlier',
      captureId: 'cap-3',
      payload: { itemId: 'item-y' },
    });
    enqueueEvidenceOutbox(engine.db, {
      operation: 'create_item',
      idempotencyKey: 'c-later',
      captureId: 'cap-3',
      payload: { localCaptureId: 'cap-3' },
    });
    // Force the timestamps apart instead of relying on the clock crossing a millisecond.
    engine.db.prepare('UPDATE evidence_outbox SET next_attempt_at = 1000, created_at = 1000 WHERE idempotency_key = ?').run('u-earlier');
    engine.db.prepare('UPDATE evidence_outbox SET next_attempt_at = 1001, created_at = 1001 WHERE idempotency_key = ?').run('c-later');
    assert.deepEqual(
      dueOutbox(engine.db).map((r) => r.operation),
      ['create_item', 'upload_version'],
    );
  });

  it('keeps retry order within the same operation', () => {
    const { engine } = setup();
    for (const [key, due] of [['u-b', 2000], ['u-a', 1500]] as const) {
      enqueueEvidenceOutbox(engine.db, { operation: 'upload_version', idempotencyKey: key, captureId: key, payload: { itemId: key } });
      engine.db.prepare('UPDATE evidence_outbox SET next_attempt_at = ? WHERE idempotency_key = ?').run(due, key);
    }
    assert.deepEqual(dueOutbox(engine.db).map((r) => r.idempotency_key), ['u-a', 'u-b']);
  });

  it('skips entirely when evidence cloud sync is not opted in', async () => {
    const { engine, imagePath } = setup();
    const calls = mockBackend({ online: true });
    setEvidenceCloudSyncOptIn(engine.db, false);
    linkOffline(engine, imagePath);
    queueUpload(engine, imagePath, undefined);
    const r = await runEvidenceOutbox(engine);
    assert.equal(r.skipped, true);
    assert.equal(calls.length, 0);
    assert.equal(pendingCount(engine), 1);
  });
});
