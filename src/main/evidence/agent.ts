import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { Engine } from '../engine';
import { backendConfigured } from '../entitlements';
import { isEvidenceCloudSyncOptIn } from './prefs';
import { apiCreateEvidenceItem, apiUploadRedactedVersion } from './client';
import {
  addPendingUpload,
  dueOutbox,
  enqueueEvidenceOutbox,
  hasQueuedUpload,
  markOutboxFailure,
  markOutboxSuccess,
  readyPendingUploads,
  removePendingUpload,
  upsertLocalLink,
} from './outbox';

export type EvidenceSyncResult = { processed: number; errors: number; skipped?: boolean };

const MAX_PASSES = 5;

/**
 * Move uploads that were recorded before their cloud item existed into the outbox
 * once create_item has linked a cloud item id. Returns how many were promoted.
 */
export function promotePendingUploads(engine: Engine): number {
  const ready = readyPendingUploads(engine.db);
  for (const p of ready) {
    const payload = JSON.parse(p.payload_json) as Record<string, unknown>;
    if (!hasQueuedUpload(engine.db, p.capture_id)) {
      enqueueEvidenceOutbox(engine.db, {
        operation: 'upload_version',
        idempotencyKey: p.idempotency_key,
        captureId: p.capture_id,
        payload: { ...payload, itemId: p.cloud_item_id },
      });
    }
    removePendingUpload(engine.db, p.capture_id);
  }
  return ready.length;
}

/**
 * Record the redacted upload for a capture at link time. If the cloud item already
 * exists the upload goes straight to the outbox; otherwise it waits in
 * evidence_pending_uploads until a later run creates the item (offline-safe).
 */
export function queueRedactedUpload(
  engine: Engine,
  input: { captureId: string; idempotencyKey: string; payload: Record<string, unknown>; cloudItemId?: string },
): 'queued' | 'pending' {
  if (input.cloudItemId) {
    enqueueEvidenceOutbox(engine.db, {
      operation: 'upload_version',
      idempotencyKey: input.idempotencyKey,
      captureId: input.captureId,
      payload: { ...input.payload, itemId: input.cloudItemId },
    });
    return 'queued';
  }
  addPendingUpload(engine.db, {
    captureId: input.captureId,
    idempotencyKey: input.idempotencyKey,
    payload: input.payload,
  });
  return 'pending';
}

export async function runEvidenceOutbox(engine: Engine): Promise<EvidenceSyncResult> {
  const ent = engine.ent();
  if (!ent.cloudSync || !backendConfigured() || !isEvidenceCloudSyncOptIn(engine.db)) {
    return { processed: 0, errors: 0, skipped: true };
  }
  let processed = 0;
  let errors = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    promotePendingUploads(engine);
    const rows = dueOutbox(engine.db, 25);
    if (rows.length === 0) break;
    let progressed = false;
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        if (row.operation === 'create_item') {
          const created = await apiCreateEvidenceItem(payload);
          const captureId = String(payload.localCaptureId ?? row.capture_id ?? '');
          if (captureId) {
            upsertLocalLink(engine.db, {
              captureId,
              cloudItemId: created.id,
              organisationId: payload.organisationId ? String(payload.organisationId) : undefined,
              testStepId: payload.testStepId ? String(payload.testStepId) : undefined,
              changeRecordRef: payload.changeRecordId ? String(payload.changeRecordId) : undefined,
            });
          }
        } else if (row.operation === 'upload_version') {
          const itemId = String(payload.itemId);
          await apiUploadRedactedVersion(itemId, payload);
        } else {
          throw new Error(`unknown operation ${row.operation}`);
        }
        markOutboxSuccess(engine.db, row.id);
        processed++;
        progressed = true;
      } catch (e) {
        markOutboxFailure(engine.db, row.id, e instanceof Error ? e.message : String(e), row.attempts);
        errors++;
      }
    }
    // Only loop again if something succeeded, so promoted uploads run in this sync.
    if (!progressed) break;
  }
  promotePendingUploads(engine);
  return { processed, errors };
}

export function buildRedactedUploadPayload(input: {
  captureId: string;
  imagePath: string;
  piiRedacted: boolean;
  clientCapturedAt: string;
  itemId?: string;
  localOriginalSha256?: string;
}): Record<string, unknown> {
  const bytes = readFileSync(input.imagePath);
  return {
    ...(input.itemId ? { itemId: input.itemId } : {}),
    redactedPngBase64: bytes.toString('base64'),
    piiRedacted: input.piiRedacted,
    includesOcrText: false,
    includesUnredactedOriginal: false,
    clientCapturedAt: input.clientCapturedAt,
    localOriginalSha256: input.localOriginalSha256,
  };
}

export function localOriginalSha256FromPath(imagePath: string): string {
  return createHash('sha256').update(readFileSync(imagePath)).digest('hex');
}
