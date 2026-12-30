// Pure selection of a capture source. No Electron dependency.

export interface SelectableSource { id: string }

/**
 * Choose the source to capture. An explicitly requested window or screen must
 * still exist: never fall back to another screen, because that would save
 * content the user did not choose to capture. Only an unspecified request uses
 * the default screen.
 */
export function selectCaptureSource<T extends SelectableSource>(sources: readonly T[], sourceId?: string): T {
  if (sourceId) {
    const requested = sources.find(s => s.id === sourceId);
    if (!requested) throw new Error('Capture source is no longer available. Reopen the picker and try again.');
    return requested;
  }
  const fallback = sources.find(s => s.id.startsWith('screen:')) ?? sources[0];
  if (!fallback) throw new Error('No capture source available (check screen-recording permission)');
  return fallback;
}

/** Map an explicitly requested screen source to its connected display. */
export function selectDisplayForScreen<T extends { id: number }, S extends { id: string; display_id?: string }>(
  displays: readonly T[],
  sources: readonly S[],
  sourceId: string,
): { display: T; source: S } {
  const source = selectCaptureSource(sources, sourceId);
  const exact = displays.find(d => String(d.id) === source.display_id);
  if (exact) return { display: exact, source };
  // Some platforms leave display_id empty; a single connected display is unambiguous.
  if (!source.display_id && displays.length === 1) return { display: displays[0], source };
  throw new Error('Capture display is no longer available. Reopen the picker and try again.');
}
