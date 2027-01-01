import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OUTPUT_PRESET_TARGETS,
  formatAllOutputPresets,
  formatOutputPreset,
} from '../src/shared/output-preset-format';

const cap = {
  filename: 'checkout-error.png',
  tag: 'code',
  ocrText: 'TypeError: cannot read id\r\nof undefined',
  createdAt: Date.UTC(2026, 11, 30, 4, 5, 6),
  hasPii: false,
};

test('slack payload uses mrkdwn bold title, metadata and a code block', () => {
  const p = formatOutputPreset('slack', cap);
  assert.equal(p.format, 'slack-mrkdwn');
  assert.equal(
    p.text,
    '*checkout-error.png*\nTag: code • Captured: 2026-12-30T04:05:06Z • PII: none detected\n@@@\nTypeError: cannot read id\nof undefined\n@@@'.replace(/@@@/g, '\`\`\`'),
  );
});

test('slack escapes &, < and > in OCR text', () => {
  const p = formatOutputPreset('slack', { ...cap, ocrText: 'a < b && c > d' });
  assert.ok(p.text.includes('a &lt; b &amp;&amp; c &gt; d'));
});

test('notion payload is markdown with an escaped title', () => {
  const p = formatOutputPreset('notion', { ...cap, filename: 'report_v2 [final].png' });
  assert.equal(p.format, 'markdown');
  assert.ok(p.text.startsWith('### report\\_v2 \\[final\\]\\.png'), p.text);
});

test('code fences grow past backtick runs inside the OCR text', () => {
  const p = formatOutputPreset('notion', { ...cap, ocrText: 'use \`\`\`code\`\`\` here' });
  assert.ok(p.text.includes('\`\`\`\`\nuse \`\`\`code\`\`\` here\n\`\`\`\`'), p.text);
});

test('jira payload uses wiki markup and neutralises nested {code}', () => {
  const p = formatOutputPreset('jira', { ...cap, filename: 'bug_1.png', ocrText: 'x {code} y' });
  assert.equal(p.format, 'jira-wiki');
  assert.ok(p.text.startsWith('h3. bug\\_1.png'), p.text);
  assert.ok(p.text.includes('*Tag:* code | *Captured:*'));
  assert.ok(p.text.includes('x { code } y'), p.text);
  assert.equal((p.text.match(/\{code\}/g) ?? []).length, 2);
});

test('email payload has a subject and plain-text body naming the attachment', () => {
  const p = formatOutputPreset('email', cap);
  assert.equal(p.subject, 'SnapFlow capture: checkout-error.png');
  assert.equal(p.format, 'plain');
  assert.ok(p.text.includes('Tag: code\nCaptured: 2026-12-30T04:05:06Z\nPII: none detected'));
  assert.ok(p.text.endsWith('Attachment: checkout-error.png'));
});

test('clipboard payload is plain text', () => {
  const p = formatOutputPreset('clipboard', cap);
  assert.equal(p.format, 'plain');
  assert.equal(p.subject, undefined);
  assert.equal(p.text, 'checkout-error.png\nTag: code | Captured: 2026-12-30T04:05:06Z | PII: none detected\nTypeError: cannot read id\nof undefined');
});

test('PII status distinguishes redacted, detected and none', () => {
  assert.ok(formatOutputPreset('clipboard', { ...cap, piiRedactedApplied: true, hasPii: true }).text.includes('PII: redacted'));
  assert.ok(formatOutputPreset('clipboard', { ...cap, hasPii: true }).text.includes('PII: PII detected, not redacted'));
});

test('captures without OCR text omit the text block', () => {
  for (const target of OUTPUT_PRESET_TARGETS) {
    const p = formatOutputPreset(target, { ...cap, ocrText: '' });
    assert.ok(!p.text.includes('\`\`\`'), target);
    assert.ok(!p.text.includes('{code}'), target);
    assert.ok(!p.text.includes('Text in capture'), target);
  }
});

test('options can drop OCR text or metadata', () => {
  const noOcr = formatOutputPreset('slack', cap, { includeOcr: false });
  assert.ok(!noOcr.text.includes('TypeError'));
  const noMeta = formatOutputPreset('clipboard', cap, { includeMetadata: false });
  assert.equal(noMeta.text, 'checkout-error.png\nTypeError: cannot read id\nof undefined');
});

test('formatAllOutputPresets returns every target', () => {
  const all = formatAllOutputPresets(cap);
  assert.deepEqual(Object.keys(all).sort(), [...OUTPUT_PRESET_TARGETS].sort());
});

test('missing filename and invalid timestamp fall back safely', () => {
  const p = formatOutputPreset('clipboard', { filename: '', createdAt: Number.NaN, tag: null });
  assert.equal(p.text, 'Capture\nTag: untagged | PII: none detected');
});
