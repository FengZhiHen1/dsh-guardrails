// src/core/path-check.js 的词法路径辅助函数单元测试。凭据清单匹配现已移至
// decision.js，由 credential-match.test.mjs 覆盖。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isAbsolutePath, segmentsOf, slash } from '../dist/src/core/path-check.js'

test('segmentsOf / slash / isAbsolutePath 基础行为', () => {
  assert.deepEqual(segmentsOf('a/b/c'), ['a', 'b', 'c'])
  assert.deepEqual(segmentsOf('a\\b\\c'), ['a', 'b', 'c'])
  assert.deepEqual(segmentsOf('./a/'), ['a'])
  assert.equal(slash('a\\b'), 'a/b')
  assert.equal(isAbsolutePath('C:/x'), true)
  assert.equal(isAbsolutePath('/x'), true)
  assert.equal(isAbsolutePath('x/y'), false)
})
