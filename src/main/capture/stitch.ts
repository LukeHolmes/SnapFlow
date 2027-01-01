// Pure PNG scroll-stitch helpers (guided scrolling capture; v2 adds duplicate-frame
// skipping, sticky header/footer handling and pixel-accurate overlap refinement).
// Kept separate from Electron so unit tests can validate overlap logic headlessly.

import { PNG } from 'pngjs';

export interface ScrollStitchResult {
  png: PNG;
  confidence: number;
  frameCount: number;
  width: number;
  height: number;
  warnings: string[];
}

/** Rows at the top of every frame that stay fixed while the page scrolls (e.g. a sticky nav bar). */
export interface StitchOptions {
  /** Detect and de-duplicate sticky headers/footers. Default true. */
  detectFixedBands?: boolean;
}

/** Vertically stitch sample frames, deduplicating scroll overlap between consecutive bands. */
export function stitchScrollFrames(pngs: PNG[], options: StitchOptions = {}): ScrollStitchResult {
  const input = pngs.filter(png => png.width > 0 && png.height > 0);
  if (!input.length) throw new Error('No frames captured for scrolling capture');

  const warnings: string[] = [];
  const width = Math.min(...input.map(png => png.width));

  // Frames captured while the user paused scrolling are identical to the previous
  // sample; keeping them adds nothing and can confuse alignment.
  const frames: PNG[] = [input[0]];
  let duplicates = 0;
  for (let i = 1; i < input.length; i += 1) {
    if (framesIdentical(frames[frames.length - 1], input[i], width)) {
      duplicates += 1;
      continue;
    }
    frames.push(input[i]);
  }
  if (duplicates) warnings.push(`Skipped ${duplicates} duplicate frame${duplicates === 1 ? '' : 's'} (no scroll between samples).`);

  const detectFixed = options.detectFixedBands !== false && frames.length > 1;
  const header = detectFixed ? detectFixedBand(frames, width, 'top') : 0;
  const footer = detectFixed ? detectFixedBand(frames, width, 'bottom') : 0;
  if (header) warnings.push(`Ignored a fixed ${header}px header when aligning frames.`);
  if (footer) warnings.push(`Ignored a fixed ${footer}px footer when aligning frames.`);

  const overlapResults: Array<{ overlap: number; score: number; reliable: boolean }> = [];
  for (let i = 1; i < frames.length; i += 1) {
    const result = findOverlap(frames[i - 1], frames[i], width, header, footer);
    overlapResults.push(result);
    if (!result.reliable) warnings.push(`Low-confidence alignment between frames ${i} and ${i + 1}; appended with minimal dedupe.`);
  }

  // Each later frame contributes its rows below the fixed header, minus the
  // overlap and minus its fixed footer. The footer is appended once at the end.
  const contentBottom = (png: PNG) => png.height - footer;
  const height = contentBottom(frames[0]) + frames.slice(1).reduce((sum, png, idx) => {
    const added = contentBottom(png) - header - overlapResults[idx].overlap;
    return sum + Math.max(1, added);
  }, 0) + footer;
  const out = new PNG({ width, height, colorType: 6 });
  out.data.fill(255);

  let yOffset = 0;
  copyRows(frames[0], out, 0, yOffset, contentBottom(frames[0]), width);
  yOffset += contentBottom(frames[0]);

  for (let i = 1; i < frames.length; i += 1) {
    const overlap = overlapResults[i - 1].overlap;
    const srcY = header + overlap;
    const copyHeight = Math.max(1, contentBottom(frames[i]) - srcY);
    copyRows(frames[i], out, srcY, yOffset, copyHeight, width);
    yOffset += copyHeight;
  }
  if (footer) {
    const last = frames[frames.length - 1];
    copyRows(last, out, last.height - footer, yOffset, footer, width);
    yOffset += footer;
  }

  const reliable = overlapResults.filter(r => r.reliable);
  const confidence = overlapResults.length
    ? Math.round((overlapResults.reduce((sum, r) => sum + scoreToConfidence(r.score, r.reliable), 0) / overlapResults.length) * 100) / 100
    : 1;
  if (!reliable.length && frames.length > 1) warnings.push('No strong overlaps found; result may include duplicate bands.');

  return {
    png: out,
    confidence,
    frameCount: frames.length,
    width,
    height,
    warnings,
  };
}

function framesIdentical(a: PNG, b: PNG, width: number): boolean {
  if (a.height !== b.height) return false;
  for (let y = 0; y < a.height; y += 1) {
    const aStart = y * a.width * 4;
    const bStart = y * b.width * 4;
    for (let x = 0; x < width; x += 1) {
      const ai = aStart + x * 4;
      const bi = bStart + x * 4;
      if (a.data[ai] !== b.data[bi] || a.data[ai + 1] !== b.data[bi + 1] || a.data[ai + 2] !== b.data[bi + 2]) return false;
    }
  }
  return true;
}

function rowAt(png: PNG, edge: 'top' | 'bottom', offset: number): number {
  return edge === 'top' ? offset : png.height - 1 - offset;
}

function rowDiff(a: PNG, ay: number, b: PNG, by: number, width: number): number {
  let diff = 0;
  const stepX = Math.max(1, Math.floor(width / 240));
  let samples = 0;
  for (let x = 0; x < width; x += stepX) {
    const ai = (ay * a.width + x) * 4;
    const bi = (by * b.width + x) * 4;
    diff += Math.abs(a.data[ai] - b.data[bi]) + Math.abs(a.data[ai + 1] - b.data[bi + 1]) + Math.abs(a.data[ai + 2] - b.data[bi + 2]);
    samples += 3;
  }
  return samples ? diff / samples : Number.POSITIVE_INFINITY;
}

function rowVariance(png: PNG, y: number, width: number): number {
  let min = 255;
  let max = 0;
  const stepX = Math.max(1, Math.floor(width / 240));
  for (let x = 0; x < width; x += stepX) {
    const i = (y * png.width + x) * 4;
    const lum = (png.data[i] + png.data[i + 1] + png.data[i + 2]) / 3;
    if (lum < min) min = lum;
    if (lum > max) max = lum;
  }
  return max - min;
}

/**
 * Height of a band at the top (or bottom) edge that is the same in every frame
 * while the rest of the frame changes, i.e. a sticky header/footer.
 * Returns 0 when no such band exists. Requires the band to contain some detail
 * and the frames to differ just inside it, so plain uniform margins are not
 * mistaken for fixed bars.
 */
function detectFixedBand(frames: PNG[], width: number, edge: 'top' | 'bottom'): number {
  const minHeight = Math.min(...frames.map(f => f.height));
  const maxBand = Math.floor(minHeight * 0.25);
  if (maxBand < 4) return 0;
  let band = maxBand;
  for (let i = 1; i < frames.length; i += 1) {
    const a = frames[i - 1];
    const b = frames[i];
    let same = 0;
    while (same < maxBand && rowDiff(a, rowAt(a, edge, same), b, rowAt(b, edge, same), width) < 6) same += 1;
    band = Math.min(band, same);
    if (band < 4) return 0;
  }
  // The band must end: the row just inside it differs between at least one pair.
  let boundaryDiffers = false;
  for (let i = 1; i < frames.length && !boundaryDiffers; i += 1) {
    const a = frames[i - 1];
    const b = frames[i];
    if (band < Math.min(a.height, b.height) && rowDiff(a, rowAt(a, edge, band), b, rowAt(b, edge, band), width) >= 6) boundaryDiffers = true;
  }
  if (!boundaryDiffers) return 0;
  // Plain uniform margins (for example white page backgrounds) are not sticky bars.
  // A uniform-across-x bar still counts if it contrasts with the adjacent content
  // in every frame; otherwise require some horizontal detail in the band.
  for (let k = 0; k < band; k += 1) {
    if (rowVariance(frames[0], rowAt(frames[0], edge, k), width) > 24) return band;
  }
  let contrasts = true;
  for (let i = 0; i < frames.length && contrasts; i += 1) {
    const f = frames[i];
    if (rowDiff(f, rowAt(f, edge, band - 1), f, rowAt(f, edge, band), width) < 24) contrasts = false;
  }
  return contrasts ? band : 0;
}

function copyRows(src: PNG, dest: PNG, srcY: number, destY: number, height: number, width: number): void {
  for (let y = 0; y < height; y += 1) {
    const srcStart = ((srcY + y) * src.width) * 4;
    const destStart = ((destY + y) * dest.width) * 4;
    src.data.copy(dest.data, destStart, srcStart, srcStart + width * 4);
  }
}

function rowSignature(png: PNG, width: number): Uint8Array {
  const cols = Math.min(width, 12);
  const sig = new Uint8Array(png.height * cols * 3);
  let o = 0;
  for (let y = 0; y < png.height; y += 1) {
    for (let c = 0; c < cols; c += 1) {
      const x = Math.min(width - 1, Math.floor(((c + 0.5) * width) / cols));
      const i = (y * png.width + x) * 4;
      sig[o++] = png.data[i];
      sig[o++] = png.data[i + 1];
      sig[o++] = png.data[i + 2];
    }
  }
  return sig;
}

function findOverlap(prev: PNG, next: PNG, width: number, header = 0, footer = 0): { overlap: number; score: number; reliable: boolean } {
  const prevContent = prev.height - footer;
  const nextContent = next.height - footer;
  const usable = Math.max(1, Math.min(prevContent - header, nextContent - header));
  // Allow larger overlaps than the MVP (75%) so small scroll steps still align.
  const maxOverlap = Math.min(usable - 1, Math.max(24, Math.floor(usable * 0.9)));
  const minOverlap = Math.min(Math.max(1, maxOverlap), Math.max(24, Math.floor(usable * 0.06)));
  let best = { overlap: 0, score: Number.POSITIVE_INFINITY, reliable: false };

  // Score every possible overlap on compact row signatures. Text lines are often
  // shorter than the old 8px search step, so a coarser search can miss the match.
  const prevSig = rowSignature(prev, width);
  const nextSig = rowSignature(next, width);
  const rowLen = prev.height ? prevSig.length / prev.height : 0;
  const candidates: Array<{ overlap: number; score: number }> = [];

  for (let overlap = minOverlap; overlap <= maxOverlap; overlap += 1) {
    const samplesY = Math.min(overlap, 48);
    const prevStart = prevContent - overlap;
    let diff = 0;
    for (let k = 0; k < samplesY; k += 1) {
      const y = Math.floor((k * overlap) / samplesY);
      const a = (prevStart + y) * rowLen;
      const b = (header + y) * rowLen;
      for (let c = 0; c < rowLen; c += 1) diff += Math.abs(prevSig[a + c] - nextSig[b + c]);
    }
    candidates.push({ overlap, score: rowLen && samplesY ? diff / (rowLen * samplesY) : Number.POSITIVE_INFINITY });
  }

  candidates.sort((a, b) => a.score - b.score || b.overlap - a.overlap);
  let bestScore = Number.POSITIVE_INFINITY;
  for (const c of candidates.slice(0, 12)) {
    const score = bandDiff(prev, next, width, c.overlap, header, footer);
    if (score < bestScore - 0.01 || (Math.abs(score - bestScore) <= 0.01 && c.overlap > best.overlap)) {
      bestScore = score;
      best = { overlap: c.overlap, score, reliable: score < 24 };
    }
  }

  if (!best.reliable) {
    return { overlap: Math.min(32, Math.max(0, Math.floor(usable * 0.05))), score: best.score, reliable: false };
  }
  return best;
}

function bandDiff(prev: PNG, next: PNG, width: number, overlap: number, header = 0, footer = 0): number {
  const stepX = Math.max(1, Math.floor(width / 160));
  const stepY = Math.max(1, Math.floor(overlap / 80));
  let diff = 0;
  let samples = 0;
  // Compare the bottom `overlap` rows of prev's scrolling area with the rows of
  // next just below its fixed header.
  const prevStartY = prev.height - footer - overlap;
  const nextStartY = header;

  for (let y = 0; y < overlap; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const a = ((prevStartY + y) * prev.width + x) * 4;
      const b = ((nextStartY + y) * next.width + x) * 4;
      diff += Math.abs(prev.data[a] - next.data[b]);
      diff += Math.abs(prev.data[a + 1] - next.data[b + 1]);
      diff += Math.abs(prev.data[a + 2] - next.data[b + 2]);
      samples += 3;
    }
  }

  return samples ? diff / samples : Number.POSITIVE_INFINITY;
}

function scoreToConfidence(score: number, reliable: boolean): number {
  if (!Number.isFinite(score)) return 0;
  const raw = Math.max(0, Math.min(1, 1 - score / 64));
  return reliable ? raw : raw * 0.45;
}
