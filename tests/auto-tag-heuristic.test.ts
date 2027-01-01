import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heuristicTag } from '../src/main/ai/proxy-client';

const prose: string[] = [
  'Let me know if the meeting works for you tomorrow',
  'Please select a class from the dropdown',
  'Error: your session has expired. Please sign in again.',
  'Terms and conditions apply; see details',
  'function of the department is to review requests',
  'import duties are calculated at checkout',
  'undefined behaviour may occur',
  'Please select an option from the list where possible',
];

const code: string[] = [
  'const x = 1;',
  'let y = 2;',
  'function add(a, b) { return a + b; }',
  'import React from "react";',
  'public class Main { public static void main(String[] args) {} }',
  'def greet(name):\n    print(name)',
  'from os import path',
  'Traceback (most recent call last):\n  File "app.py", line 3',
  'TypeError: Cannot read properties of undefined (reading "id")\n    at render (app.js:12:5)',
  'SELECT id, name FROM users WHERE active = 1',
  'select id from users limit 10',
  'npm run build',
  'git commit -m "fix"',
  'if (ready) {\n  start();\n}',
];

test('plain English with code-like words is not tagged as code', () => {
  for (const s of prose) assert.notEqual(heuristicTag(s), 'code', s);
});

test('code, stack traces, SQL and terminal commands are tagged as code', () => {
  for (const s of code) assert.equal(heuristicTag(s), 'code', s);
});

test('non-code categories are unchanged', () => {
  assert.equal(heuristicTag('Total: $42.00  Thank you for your order'), 'chart');
  assert.equal(heuristicTag('Visit example.com for details'), 'web');
  assert.equal(heuristicTag(''), 'ui');
});
