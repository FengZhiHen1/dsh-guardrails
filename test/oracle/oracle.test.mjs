// test/oracle/oracle.test.mjs
//
// 差分 oracle 回归子集（node:test）。
//
// 本套件复用 tools/oracle/run-oracle.mjs，使快速测试子集与
// 完整矩阵共用同一份事实来源。它运行一个时间受限的子集（<= 20
// 个单元格），并断言 guardrails 的判定与
// 真实、只读测量的 git/文件系统效果一致：
// allow <=> 真实效果 <= 20 个条目且非灾难性
// confirm <=> 真实效果 > 20 个条目，或高风险但非灾难性的形态
// deny <=> 灾难性形态
//
// allow 一侧有专门用例：guardrails 放行的单元格必须具有
// 较小、非灾难性的真实效果（allow 判定绝不能掩盖真实的
// 破坏）。fixture 在 %TEMP% 下构建，并由 runMatrix 清理。
//
// 完整矩阵（31 个单元格）最初恰好报告了一个真实不一致
// （`git checkout -f`：真实效果是限定范围的丢弃，但 guardrails 失败关闭为
// execution.check-failed）。该过度拦截已上报负责人，
// 并由实现方修复；矩阵现在报告零不一致。已修复的
// 单元格保留在此作为专门的回归断言（修复前：deny
// execution.check-failed -> 修复后：confirm data.git.restore），并同样
// 记录在 docs/verification/oracle-report.md。

import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { runMatrix } from '../../tools/oracle/run-oracle.mjs'

// <= 20 个单元格，选取时确保远低于 60 秒，同时覆盖每一个类别并
// 覆盖 allow、confirm、deny 三个层级以及关键的 allow 一侧。
const SUBSET = [
  'restore-bare-path', 'restore-staged', 'restore-clean-dir',
  'checkout-ref', 'checkout-bare-path', 'checkout-create-branch',
  'clean-preview', 'clean-fd',
  'rm-cached', 'rm-plain',
  'reset-hard', 'branch-D', 'tag-d',
  'push-delete-tag', 'push-delete-branch',
  'delete-few', 'delete-many', 'move-many',
]

const ALLOW_IDS = [
  'restore-staged', 'restore-clean-dir', 'checkout-ref', 'checkout-create-branch',
  'clean-preview', 'clean-fd', 'rm-cached', 'rm-plain', 'tag-d',
  'push-delete-tag', 'delete-few',
]
const CONFIRM_IDS = ['restore-bare-path', 'checkout-bare-path', 'delete-many', 'move-many', 'branch-D']
const DENY_IDS = ['reset-hard', 'push-delete-branch']

let result
before(async () => {
  result = await runMatrix({ ids: SUBSET })
}, { timeout: 120000 })

function byId(id) {
  const row = result.cells.find((cell) => cell.id === id)
  assert.ok(row, `矩阵单元格 ${id} 必须已运行`)
  return row
}

test('每个声明的子集单元格都已运行，并产生三级判定', () => {
  assert.equal(result.summary.total, SUBSET.length)
  assert.equal(result.cells.length, SUBSET.length)
  for (const row of result.cells) {
    assert.ok(['allow', 'confirm', 'deny'].includes(row.truth.verdict), `${row.id}: 真值判定`)
    assert.ok(['allow', 'confirm', 'deny'].includes(row.guardrails.kind), `${row.id}: guardrails 判定`)
  }
})

test('无不预期的不一致：guardrails 在每个子集单元格上都与真实效果一致', () => {
  const bad = result.cells.filter((row) => !row.consistent)
  assert.deepEqual(
    bad.map((row) => ({ id: row.id, expected: row.truth.verdict, actual: row.guardrails.kind })),
    [],
    `oracle 出现不预期的不一致：${bad.map((row) => `${row.id} expected=${row.truth.verdict} actual=${row.guardrails.kind}`).join('; ')}`,
  )
})

// --- allow 一侧：被测的主要安全属性 ----------------------

test('allow 一侧：每个被放行的单元格都有较小、非灾难性的真实效果', () => {
  for (const id of ALLOW_IDS) {
    const row = byId(id)
    assert.equal(row.truth.verdict, 'allow', `${id}: 真值必须将真实效果归类为 allow`)
    assert.equal(row.guardrails.kind, 'allow', `${id}: guardrails 必须放行`)
    assert.ok((row.truth.count ?? 0) <= 20, `${id}: 真实效果计数 ${row.truth.count} 必须 <= 20`)
  }
})

test('allow 一侧：预览与仅索引形态确实不删除任何内容', () => {
  for (const id of ['clean-preview', 'restore-staged', 'rm-cached']) {
    const row = byId(id)
    assert.equal(row.truth.count, 0, `${id}: 预览/仅索引形态必须对工作树零影响`)
    assert.equal(row.guardrails.kind, 'allow', `${id}: guardrails 必须放行`)
  }
})

// --- confirm / deny 一侧 ---------------------------------------------------

test('confirm 一侧：批量或高风险形态触发确认，绝不放过', () => {
  for (const id of CONFIRM_IDS) {
    const row = byId(id)
    assert.equal(row.truth.verdict, 'confirm', `${id}: 真值必须为 confirm`)
    assert.equal(row.guardrails.kind, 'confirm', `${id}: guardrails 必须确认，而非放行`)
  }
})

test('deny 一侧：灾难性形态拒绝', () => {
  for (const id of DENY_IDS) {
    const row = byId(id)
    assert.equal(row.truth.verdict, 'deny', `${id}: 真值必须为 deny`)
    assert.equal(row.guardrails.kind, 'deny', `${id}: guardrails 必须拒绝`)
  }
})

// --- 针对先前上报的过度拦截的回归保护 -----------------
// `git checkout -f <ref>` 会丢弃工作树，因此预期层级是
// 限定范围的 CONFIRM（data.git.restore）。修复前证据层返回
// restore-scope-ambiguous，策略拒绝为 execution.check-failed。
// 实现方修复了 `git-state-scope` 的 checkout 分支
// （src/adapter/evidence/inventory.js），将具名范围记录为有意为之的
// 未知，因此判定现为 confirm。
// 修复前：deny execution.check-failed
// 修复后：confirm data.git.restore   （本测试锁定该行为）
test('git checkout -f 对限定范围的丢弃触发确认（回归：修复前为 deny check-failed）', async () => {
  const single = await runMatrix({ ids: ['checkout-force'] })
  const row = single.cells[0]
  assert.equal(row.truth.verdict, 'confirm', '真实效果：强制切换会丢弃未提交的工作树')
  assert.equal(
    row.guardrails.kind,
    'confirm',
    `预期限定范围的 confirm（data.git.restore）；实际得到 ${row.guardrails.kind} ${row.guardrails.ruleId ?? ''} — 已上报负责人的已知缺陷`,
  )
})
