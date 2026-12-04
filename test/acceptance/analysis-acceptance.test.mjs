// 独立验收（需求→测试可追溯）：执行面自然命令 → 操作事实 → 判定。
// 期望值从 docs/需求.md（R-13/R-15/R-17/R-19）与 规则模型/执行分析契约推导。
// 使用真实分析器与真实纯判定点；只分析文本，不执行任何命令、不写任何目标。

import test from 'node:test'
import assert from 'node:assert/strict'
import { createExecutionAnalyzer } from '../../dist/src/adapter/analysis/index.js'
import { decide } from '../../dist/src/core/decision.js'

const analyzer = createExecutionAnalyzer()
test.after(() => analyzer.dispose?.())

const CONTEXT = { domain: 'host', cwd: process.cwd(), platform: process.platform }
const EMPTY_INVENTORY = { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] }

async function analyze(text) {
  return analyzer.analyze({ source: { kind: 'inline', text }, language: 'bash', context: CONTEXT, origin: { entry: 'acceptance' } })
}
function verdict(analysis) {
  return decide({
    analysisStatus: analysis.status,
    operations: analysis.operations,
    candidates: analysis.candidates,
    gaps: analysis.gaps,
    identities: [],
    inventory: EMPTY_INVENTORY,
    protectedHits: [],
    exemptions: [],
    issues: [],
  }, {})
}
const deleteOps = (analysis) => (analysis.operations || []).filter((op) => op.action === 'delete')

// R-19：仅在执行位置识别删除；文档/参数数据中的「删除字样」不产生删除操作。
test('R-19: 数据位置的删除字样不产生删除；真实执行位置被识别', async () => {
  const quoted = await analyze('grep "rm -rf" file.txt')
  assert.equal(deleteOps(quoted).length, 0, 'grep 的模式参数是数据，不产生删除')

  const echoed = await analyze('echo "rm -rf /"')
  assert.equal(deleteOps(echoed).length, 0, 'echo 的字符串是数据，不产生删除')

  const real = await analyze('rm -rf ./src')
  assert.ok(deleteOps(real).length > 0, '真实执行位置的删除必须被识别')
})

// R-13：只读命令、常规 git 与未产生删除的未建模程序放行，不因未知选项被误拒。
test('R-13: 只读命令与常规 git 操作放行（无候选、无删除操作）', async () => {
  for (const text of ['git status', 'find . -name "*.ts"', 'kubectl get pods']) {
    const analysis = await analyze(text)
    assert.deepEqual(analysis.candidates || [], [], `${text}: 不产生风险候选`)
    assert.equal(deleteOps(analysis).length, 0, `${text}: 不产生删除操作`)
    assert.equal(verdict(analysis).kind, 'allow', `${text}: 判定为放行`)
  }
})

// R-17：无分析器的只读程序只留覆盖缺口并放行，不升级为拒绝（覆盖缺口不升级为拒绝）。
test('R-17: 未建模只读程序仅留 unmodeled-command 缺口并放行', async () => {
  const analysis = await analyze('ls')
  assert.equal((analysis.candidates || []).length, 0)
  assert.ok((analysis.gaps || []).some((gap) => (gap.kind || gap.code) === 'unmodeled-command'), '留下覆盖缺口')
  assert.equal(verdict(analysis).kind, 'allow', '覆盖缺口不升级为拒绝')
})

// R-15：git 分级——销毁历史拒绝；引用删除（tag -d）与普通删分支（branch -d）放行；
//        branch -D 归入 data.git.restore 分档（不是放行）。
test('R-15: git 分级：push --force 拒绝、tag -d/branch -d 放行、branch -D 走恢复分档', async () => {
  const forcePush = await analyze('git push --force origin main')
  const denied = verdict(forcePush)
  assert.equal(denied.kind, 'deny')
  assert.equal(denied.ruleId, 'catastrophic.git-history')

  for (const text of ['git tag -d v1.0', 'git branch -d merged']) {
    const analysis = await analyze(text)
    assert.equal(verdict(analysis).kind, 'allow', `${text}: 放行`)
  }

  const hardDelete = await analyze('git branch -D feature')
  assert.ok(
    (hardDelete.operations || []).some((op) => op.action === 'git-restore'),
    'branch -D 按 data.git.restore 分档（产生 git-restore 操作）',
  )
})
