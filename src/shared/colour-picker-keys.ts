// Keyboard navigation and recent-colour formatting for the colour picker.

import { formatColor, toSampledColor, type ColorFormat } from './color';

export interface Point { x: number; y: number }

/**
 * Move the colour picker cursor with an arrow key by one device pixel,
 * or ten CSS pixels with Shift. Returns null for other keys.
 */
export function movePickerCursor(
  current: Point | null,
  key: string,
  shiftKey: boolean,
  viewport: { width: number; height: number },
  devicePixelRatio = 1,
): Point | null {
  let dx = 0;
  let dy = 0;
  switch (key) {
    case 'ArrowLeft': dx = -1; break;
    case 'ArrowRight': dx = 1; break;
    case 'ArrowUp': dy = -1; break;
    case 'ArrowDown': dy = 1; break;
    default: return null;
  }
  const maxX = Math.max(0, viewport.width - 1);
  const maxY = Math.max(0, viewport.height - 1);
  if (!current) return { x: Math.floor(viewport.width / 2), y: Math.floor(viewport.height / 2) };
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const step = shiftKey ? 10 : 1 / dpr;
  return {
    x: Math.max(0, Math.min(maxX, current.x + dx * step)),
    y: Math.max(0, Math.min(maxY, current.y + dy * step)),
  };
}

/** Format a stored recent colour using the dashboard's selected copy format. */
export function formatRecentColour(c: { r: number; g: number; b: number; hex: string }, format: ColorFormat): string {
  const rgb = { r: c.r, g: c.g, b: c.b };
  if (![rgb.r, rgb.g, rgb.b].every(v => typeof v === 'number' && Number.isFinite(v))) return c.hex;
  return formatColor(toSampledColor(rgb), format);
}
