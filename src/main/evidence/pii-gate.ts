import type { Capture } from '../../shared/types';

/**
 * GxP evidence sync is redacted-only: a capture with detected PII may be linked
 * only if PII redaction was applied to its pixels. Relies on History reading
 * back pii_redacted (Capture.piiRedactedApplied).
 */
export function evidencePiiBlocked(cap: Pick<Capture, 'hasPii' | 'piiRedactedApplied'>): boolean {
  return !!cap.hasPii && !cap.piiRedactedApplied;
}
