import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/tests.yml', import.meta.url), 'utf8');

test('CI lists every node --test input before running it', () => {
  // node --test exits 0 when a pattern matches no file, so a renamed or moved suite would
  // otherwise turn this step green with zero tests. The two lines must list exactly the same
  // inputs: an input missing from the guard is unguarded, and an input missing from the run line
  // is coverage that silently stopped running.
  const block = workflow.match(/^ {6}- run: \|\n((?: {10}.*\n)+)/m);
  assert.ok(block, 'the frontend test step must be a block scalar');
  const lines = block[1].split('\n').filter(Boolean);
  assert.ok(lines.length >= 2, 'the block must hold an ls guard and a node --test line');
  const guardIndex = lines.findIndex((line) => /^\s*ls\s/.test(line));
  const runIndex = lines.findIndex((line) => /\bnode --test\b/.test(line));
  assert.ok(guardIndex !== -1, 'the block must guard its inputs with ls');
  assert.ok(runIndex !== -1, 'the block must run node --test');
  assert.ok(guardIndex < runIndex, 'the ls guard must come before node --test');
  const guardArgs = lines[guardIndex].replace(/^\s*ls\s+/, '').replace(/\s*>\s*\/dev\/null$/, '').trim().split(/\s+/);
  const runArgs = lines[runIndex].replace(/^\s*node --test\s+/, '').trim().split(/\s+/);
  assert.ok(runArgs.length > 0);
  assert.deepEqual(
    [...guardArgs].sort(),
    [...runArgs].sort(),
    'the ls guard must list exactly the inputs on the node --test line',
  );
});

test('CI runs the same required suites on pull requests and merge groups', () => {
  assert.match(workflow, /^ {2}pull_request:$/m);
  assert.match(workflow, /^ {2}merge_group:\n {4}types: \[checks_requested\]$/m);
  assert.match(workflow, /^ {4}name: FlyBot required checks\n {4}if: \$\{\{ always\(\) \}\}$/m);
});
