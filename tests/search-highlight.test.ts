import { test } from 'node:test';
import assert from 'node:assert/strict';
import { highlightSegments, matchRanges, matchSnippet, searchTerms } from '../src/shared/search-highlight';

const matched = (text: string, query: string) => highlightSegments(text, query).filter(s => s.match).map(s => s.text);

test('searchTerms mirrors the FTS tokenisation and drops duplicates', () => {
  assert.deepEqual(searchTerms('Border-Radius, border!'), ['border', 'radius']);
  assert.deepEqual(searchTerms('  *** '), []);
});

test('highlights each term of a multi-word query independently', () => {
  const text = 'TypeError: cannot read radius of undefined near border';
  assert.deepEqual(matched(text, 'border radius'), ['radius', 'border']);
});

test('highlights prefix matches as whole words, case-insensitively', () => {
  assert.deepEqual(matched('NullPointerException in main', 'nullp'), ['NullPointerException']);
  assert.deepEqual(matched('ERROR error Error', 'err'), ['ERROR', 'error', 'Error']);
});

test('does not highlight a term that only appears inside a word', () => {
  assert.deepEqual(matched('concatenate', 'cat'), []);
  assert.deepEqual(matchRanges('concatenate', 'cat'), []);
});

test('segments rejoin to the original text', () => {
  const text = 'alpha beta_1 gamma alpha';
  assert.equal(highlightSegments(text, 'alpha beta').map(s => s.text).join(''), text);
  assert.equal(highlightSegments(text, 'zzz').map(s => s.text).join(''), text);
  assert.deepEqual(highlightSegments('', 'alpha'), []);
});

test('snippet centres on the first matching term instead of the start of the text', () => {
  const text = 'x '.repeat(200) + 'NullPointerException at line 42 ' + 'y '.repeat(200);
  const snip = matchSnippet(text, 'nullp');
  assert.ok(snip.includes('NullPointerException'), snip);
  assert.ok(snip.startsWith('…') && snip.endsWith('…'), snip);
});

test('snippet for a multi-word query uses whichever term appears first', () => {
  const text = 'start ' + 'filler '.repeat(60) + 'radius here ' + 'filler '.repeat(60) + 'border';
  const snip = matchSnippet(text, 'border radius');
  assert.ok(snip.includes('radius here'), snip);
});

test('snippet falls back to the start when no term matches the OCR text', () => {
  const text = 'a'.repeat(300);
  const snip = matchSnippet(text, 'missing');
  assert.equal(snip, 'a'.repeat(120) + '…');
  assert.equal(matchSnippet('short text', 'missing'), 'short text');
  assert.equal(matchSnippet('', 'anything'), '');
});
