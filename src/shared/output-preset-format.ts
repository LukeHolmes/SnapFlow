/**
 * Output preset text payloads (Capture -> Context -> Deliver).
 *
 * Builds copy-ready text for each v1.0 output preset from a capture's
 * filename, tag, timestamp and OCR text. Pure and local: no Electron, no
 * network, and no dependency on the integration modules, so core capture and
 * the renderer can both use it.
 *
 *   slack      Slack mrkdwn
 *   notion     Markdown
 *   jira       Jira wiki markup
 *   email      plain text, with a separate subject line
 *   clipboard  plain text
 */

export type OutputPresetTarget = 'slack' | 'jira' | 'notion' | 'email' | 'clipboard';

export const OUTPUT_PRESET_TARGETS: readonly OutputPresetTarget[] = ['slack', 'jira', 'notion', 'email', 'clipboard'];

export interface OutputPresetCapture {
  filename: string;
  tag?: string | null;
  ocrText?: string | null;
  createdAt: number;
  hasPii?: boolean;
  piiRedactedApplied?: boolean;
}

export interface OutputPresetPayload {
  target: OutputPresetTarget;
  /** Markup the text is written in. */
  format: 'slack-mrkdwn' | 'markdown' | 'jira-wiki' | 'plain';
  /** Email subject; undefined for other targets. */
  subject?: string;
  text: string;
}

export interface OutputPresetOptions {
  /** Include the OCR text block. Default true. */
  includeOcr?: boolean;
  /** Include the tag / time / PII metadata line. Default true. */
  includeMetadata?: boolean;
}

function isoMinute(ms: number): string {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function title(c: OutputPresetCapture): string {
  return (c.filename || 'Capture').trim() || 'Capture';
}

function piiLabel(c: OutputPresetCapture): string {
  if (c.piiRedactedApplied) return 'redacted';
  if (c.hasPii) return 'PII detected, not redacted';
  return 'none detected';
}

function metaParts(c: OutputPresetCapture): [string, string][] {
  const parts: [string, string][] = [['Tag', c.tag ?? 'untagged']];
  const when = isoMinute(c.createdAt);
  if (when) parts.push(['Captured', when]);
  parts.push(['PII', piiLabel(c)]);
  return parts;
}

function ocrOf(c: OutputPresetCapture, opts: OutputPresetOptions): string {
  if (opts.includeOcr === false) return '';
  return (c.ocrText ?? '').replace(/\r\n?/g, '\n').trim();
}

/** Escape Slack mrkdwn control characters in plain text. */
export function escapeSlack(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Escape Markdown inline syntax in text. */
export function escapeMarkdown(s: string): string {
  return s.replace(/([\\`*_{}\[\]()#+\-.!|>~])/g, '\\$1');
}

/** Neutralise Jira wiki markup in text. */
export function escapeJira(s: string): string {
  return s.replace(/([*_+\-^~{}\[\]|\\])/g, '\\$1');
}

/** Fence longer than any backtick run inside the text (at least 3). */
function fenceFor(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const longest = runs.reduce((m, r) => Math.max(m, r.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

/** Jira {code} cannot contain a literal {code}; break it harmlessly. */
function jiraSafeCode(text: string): string {
  return text.replace(/\{code/gi, '{ code').replace(/code\}/gi, 'code }');
}

function block(fence: string, body: string): string {
  return fence + '\n' + body + '\n' + fence;
}

export function formatOutputPreset(
  target: OutputPresetTarget,
  capture: OutputPresetCapture,
  opts: OutputPresetOptions = {},
): OutputPresetPayload {
  const name = title(capture);
  const meta = opts.includeMetadata === false ? [] : metaParts(capture);
  const ocr = ocrOf(capture, opts);
  const lines: string[] = [];

  switch (target) {
    case 'slack': {
      lines.push('*' + escapeSlack(name) + '*');
      if (meta.length) lines.push(meta.map(([k, v]) => k + ': ' + escapeSlack(v)).join(' • '));
      if (ocr) lines.push(block(fenceFor(ocr), escapeSlack(ocr)));
      return { target, format: 'slack-mrkdwn', text: lines.join('\n') };
    }
    case 'notion': {
      lines.push('### ' + escapeMarkdown(name));
      if (meta.length) lines.push(meta.map(([k, v]) => '**' + k + ':** ' + escapeMarkdown(v)).join(' · '));
      if (ocr) lines.push(block(fenceFor(ocr), ocr));
      return { target, format: 'markdown', text: lines.join('\n\n') };
    }
    case 'jira': {
      lines.push('h3. ' + escapeJira(name));
      if (meta.length) lines.push(meta.map(([k, v]) => '*' + k + ':* ' + escapeJira(v)).join(' | '));
      if (ocr) lines.push('{code}\n' + jiraSafeCode(ocr) + '\n{code}');
      return { target, format: 'jira-wiki', text: lines.join('\n\n') };
    }
    case 'email': {
      if (meta.length) lines.push(meta.map(([k, v]) => k + ': ' + v).join('\n'));
      if (ocr) lines.push('Text in capture:\n' + ocr);
      lines.push('Attachment: ' + name);
      return { target, format: 'plain', subject: 'SnapFlow capture: ' + name, text: lines.join('\n\n') };
    }
    case 'clipboard':
    default: {
      lines.push(name);
      if (meta.length) lines.push(meta.map(([k, v]) => k + ': ' + v).join(' | '));
      if (ocr) lines.push(ocr);
      return { target: 'clipboard', format: 'plain', text: lines.join('\n') };
    }
  }
}

/** Format the same capture for every preset, e.g. for a preset picker preview. */
export function formatAllOutputPresets(
  capture: OutputPresetCapture,
  opts: OutputPresetOptions = {},
): Record<OutputPresetTarget, OutputPresetPayload> {
  return Object.fromEntries(
    OUTPUT_PRESET_TARGETS.map((t) => [t, formatOutputPreset(t, capture, opts)]),
  ) as Record<OutputPresetTarget, OutputPresetPayload>;
}
