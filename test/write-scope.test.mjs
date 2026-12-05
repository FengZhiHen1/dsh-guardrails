// #11：写入失效判定纯模块（write-scope）的确定性单元测试。无 I/O，跨平台稳定。

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { MUTATING_ACTIONS, knownScopeOf, scopesOverlap } from '../dist/src/adapter/evidence/write-scope.js'

const cwd = process.cwd()
const absFile = path.join(cwd, 'a.txt')
const absDir = path.join(cwd, 'dir')

test('knownScopeOf：精确目标解析为具体路径（非 unknown）', () => {
  const scope = knownScopeOf({ action: 'delete', target: { kind: 'exact', paths: [absFile] }, context: { domain: 'host', cwd } })
  assert.equal(scope.unknown, false)
  assert.deepEqual(scope.paths, [path.normalize(absFile)])
  assert.deepEqual(scope.roots, [])
})

test('knownScopeOf：pattern 基准与 subtree 根解析为 roots', () => {
  const pattern = knownScopeOf({ action: 'delete', target: { kind: 'pattern', base: absDir, pattern: '*' }, context: { domain: 'host', cwd } })
  assert.deepEqual(pattern, { unknown: false, paths: [], roots: [path.normalize(absDir)] })
  const subtree = knownScopeOf({ action: 'delete', target: { kind: 'subtree', root: absDir }, context: { domain: 'host', cwd } })
  assert.deepEqual(subtree, { unknown: false, paths: [], roots: [path.normalize(absDir)] })
})

test('knownScopeOf：fs 域与未知目标失败关闭为 unknown', () => {
  assert.equal(knownScopeOf({ action: 'delete', target: { kind: 'exact', paths: [absFile] }, context: { domain: 'fs' } }).unknown, true)
  assert.equal(knownScopeOf({ action: 'delete', target: { kind: 'unknown', reason: 'x' }, context: { domain: 'host', cwd } }).unknown, true)
  // 无 cwd 的相对目标无法解析 -> unknown。
  assert.equal(knownScopeOf({ action: 'delete', target: { kind: 'exact', paths: ['rel.txt'] }, context: { domain: 'host' } }).unknown, true)
})

test('scopesOverlap：任一未知即重叠；相同/包含重叠；不相交不重叠', () => {
  const known = (paths, roots = []) => ({ unknown: false, paths, roots })
  assert.equal(scopesOverlap({ unknown: true, paths: [], roots: [] }, known(['/a/b']), false), true)
  assert.equal(scopesOverlap(known(['/a/b']), { unknown: true, paths: [], roots: [] }, false), true)
  assert.equal(scopesOverlap(known(['/a/b']), known(['/a/b']), false), true)
  // 根目录包含删除目标（parent 包含 child）。
  assert.equal(scopesOverlap(known([], ['/d']), known(['/d/x']), false), true)
  // 完全不相交。
  assert.equal(scopesOverlap(known(['/a/b']), known(['/c/d']), false), false)
})

test('MUTATING_ACTIONS 仅含写入类动作', () => {
  assert.ok(MUTATING_ACTIONS.has('write-content'))
  assert.ok(MUTATING_ACTIONS.has('truncate-content'))
  assert.equal(MUTATING_ACTIONS.has('delete'), false)
})
