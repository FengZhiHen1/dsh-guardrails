// Lexical path-helper unit tests for src/core/path-check.js. Credential-list
// matching now lives in decision.js and is covered by credential-match.test.mjs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isAbsolutePath, segmentsOf, slash } from '../dist/src/core/path-check.js'

test('segmentsOf / slash / isAbsolutePath basics', () => {
  assert.deepEqual(segmentsOf('a/b/c'), ['a', 'b', 'c'])
  assert.deepEqual(segmentsOf('a\\b\\c'), ['a', 'b', 'c'])
  assert.deepEqual(segmentsOf('./a/'), ['a'])
  assert.equal(slash('a\\b'), 'a/b')
  assert.equal(isAbsolutePath('C:/x'), true)
  assert.equal(isAbsolutePath('/x'), true)
  assert.equal(isAbsolutePath('x/y'), false)
})
