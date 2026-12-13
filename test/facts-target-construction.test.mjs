// OperationTarget 构造与消费的回归：单一构造函数，字段显式保留，坏 exact 失败关闭，
// 外部输入经同一构造函数并保留上限。
import test from 'node:test'
import assert from 'node:assert/strict'
import { constructOperationTarget } from '../dist/src/core/facts.js'
import { decide } from '../dist/src/core/decision.js'

test('pattern 保留 base/pattern/glob/dialect；丢弃未声明的附加属性', () => {
  const t = constructOperationTarget({
    kind: 'pattern',
    base: '/l',
    pattern: '*.log',
    glob: '*.log',
    dialect: 'posix',
    evil: { x: 1 },
  })
  assert.deepEqual(t, { kind: 'pattern', base: '/l', pattern: '*.log', glob: '*.log', dialect: 'posix' })
})

test('subtree 保留合法 maxDepth；非法 maxDepth 丢弃', () => {
  assert.deepEqual(constructOperationTarget({ kind: 'subtree', root: '/r', maxDepth: 3 }), {
    kind: 'subtree',
    root: '/r',
    maxDepth: 3,
  })
  assert.deepEqual(constructOperationTarget({ kind: 'subtree', root: '/r', maxDepth: null }), {
    kind: 'subtree',
    root: '/r',
    maxDepth: null,
  })
  assert.deepEqual(constructOperationTarget({ kind: 'subtree', root: '/r', maxDepth: -1, junk: 1 }), {
    kind: 'subtree',
    root: '/r',
  })
  assert.deepEqual(constructOperationTarget({ kind: 'subtree', root: '/r', maxDepth: 1.5 }), {
    kind: 'subtree',
    root: '/r',
  })
})

test('exact 含任一非字符串/空串即整体降级 unknown，绝不部分过滤后当完整', () => {
  assert.deepEqual(constructOperationTarget({ kind: 'exact', paths: ['/a', ''] }), {
    kind: 'unknown',
    reason: 'exact target carried a non-text path',
  })
  assert.deepEqual(constructOperationTarget({ kind: 'exact', paths: ['/a', null] }), {
    kind: 'unknown',
    reason: 'exact target carried a non-text path',
  })
  assert.deepEqual(constructOperationTarget({ kind: 'exact', paths: ['/a', 5] }), {
    kind: 'unknown',
    reason: 'exact target carried a non-text path',
  })
  assert.deepEqual(constructOperationTarget({ kind: 'exact', paths: [] }), {
    kind: 'unknown',
    reason: 'exact target carried no paths',
  })
  // 有效 exact 原样保留。
  assert.deepEqual(constructOperationTarget({ kind: 'exact', paths: ['/a', '/b'] }), {
    kind: 'exact',
    paths: ['/a', '/b'],
  })
})

test('unknown 仅在提供者给出字符串数组时保留 knownScope，不凭空添加', () => {
  assert.deepEqual(constructOperationTarget({ kind: 'unknown', reason: 'x' }), { kind: 'unknown', reason: 'x' })
  assert.equal('knownScope' in constructOperationTarget({ kind: 'unknown', reason: 'x' }), false)
  assert.deepEqual(constructOperationTarget({ kind: 'unknown', reason: 'x', knownScope: ['s', 3] }), {
    kind: 'unknown',
    reason: 'x',
    knownScope: ['s'],
  })
})

test('对已归一目标幂等', () => {
  for (const raw of [
    { kind: 'exact', paths: ['/a'] },
    { kind: 'subtree', root: '/r', maxDepth: 2 },
    { kind: 'pattern', base: '/l', pattern: '*', glob: '*', dialect: 'posix' },
    { kind: 'unknown', reason: 'r', knownScope: ['s'] },
  ]) {
    const once = constructOperationTarget(raw)
    assert.deepEqual(constructOperationTarget(once), once)
  }
})

const ev = (operations) => ({
  analysisStatus: 'complete',
  operations,
  candidates: [],
  gaps: [],
  identities: [],
  inventory: null,
  protectedHits: [],
  exemptions: [],
  issues: [],
})

test('判定消费外部动态输入经同一构造函数：坏 exact 失败关闭为未知（绝不放行完整确证）', () => {
  const decision = decide(
    ev([{ action: 'delete', target: { kind: 'exact', paths: ['/work/a', ''] }, recursive: false, preview: false }]),
    {},
  )
  // 目标降级为 unknown，删除目标不可枚举：绝不当作“已证一处”放行（allow）。
  assert.notEqual(decision.kind, 'allow')
})

test('判定对超大 exact 输入保留既有上限（不因外部输入扩张）', () => {
  const many = Array.from({ length: 9000 }, (_, i) => `/p/${i}`)
  const decision = decide(
    ev([{ action: 'delete', target: { kind: 'exact', paths: many }, recursive: false, preview: false }]),
    {},
  )
  assert.ok(decision.kind === 'confirm' || decision.kind === 'deny', decision.kind)
  assert.equal(constructOperationTarget({ kind: 'exact', paths: many }).paths.length, 9000, '内部盘存不截断')
  const bounded = many.slice(0, 8192)
  assert.equal(constructOperationTarget({ kind: 'exact', paths: bounded }, 8192).paths.length, 8192)
  Object.defineProperty(many, 8192, {
    get() {
      throw new Error('读取越界')
    },
  })
  assert.equal(constructOperationTarget({ kind: 'exact', paths: many }, 8192).kind, 'unknown')
  assert.equal(constructOperationTarget({ kind: 'unknown', knownScope: many }, 8192).knownScope, undefined)
  const again = decide(
    ev([{ action: 'delete', target: { kind: 'exact', paths: many }, recursive: false, preview: false }]),
    {},
  )
  assert.deepEqual(again, decision)
})
