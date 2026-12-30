import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historyQueryTerms, matchesHistoryQuery } from '../src/shared/history-filter';

const cap = (filename: string, ocrText = '') => ({ filename, ocrText });

test('empty or whitespace query matches everything', () => {
  assert.equal(matchesHistoryQuery(cap('a.png'), ''), true);
  assert.equal(matchesHistoryQuery(cap('a.png'), '   '), true);
  assert.deepEqual(historyQueryTerms('  '), []);
});

test('single term keeps substring matching on filename or OCR text', () => {
  assert.equal(matchesHistoryQuery(cap('Invoice-042.png'), 'voice'), true);
  assert.equal(matchesHistoryQuery(cap('shot.png', 'Total due'), 'due'), true);
  assert.equal(matchesHistoryQuery(cap('shot.png', 'Total due'), 'refund'), false);
});

test('multiple terms match in any order', () => {
  const c = cap('report.png', 'Quarterly revenue grew 18 percent');
  assert.equal(matchesHistoryQuery(c, 'revenue quarterly'), true);
  assert.equal(matchesHistoryQuery(c, 'quarterly   revenue'), true);
});

test('terms may be split between filename and OCR text', () => {
  assert.equal(matchesHistoryQuery(cap('invoice-042.png', 'Status: paid'), 'invoice paid'), true);
});

test('all terms are required', () => {
  assert.equal(matchesHistoryQuery(cap('invoice-042.png', 'Status: paid'), 'invoice refund'), false);
});

test('matching is case-insensitive and supports prefixes', () => {
  assert.equal(matchesHistoryQuery(cap('Dashboard.png', 'Settings panel'), 'DASH sett'), true);
});

test('missing OCR text is treated as empty', () => {
  assert.equal(matchesHistoryQuery({ filename: 'notes.png', ocrText: null }, 'notes'), true);
  assert.equal(matchesHistoryQuery({ filename: 'notes.png' }, 'missing'), false);
});
