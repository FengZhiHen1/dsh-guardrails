// #11/#10：固化“分析事实只读”契约——取证与判定都不得改写分析结果。
// 做法：深冻结分析结果后运行 collectEvidence 与 decide；严格模式下任何原地写入都会抛错。

import assert from 'node:assert/strict'
import test from 'node:test'
import { createExecutionAnalyzer } from '../dist/src/adapter/analysis/index.js'
import { collectEvidence } from '../dist/src/adapter/evidence/index.js'
import { decide } from '../dist/src/core/decision.js'

/** 递归冻结对象图（不重复访问，容忍循环）。 */
function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const key of Object.keys(value)) deepFreeze(value[key], seen)
  return Object.freeze(value)
}

test('取证与判定不改写分析事实（#11/#10 只读契约）', async () => {
  const analyzer = createExecutionAnalyzer()
  try {
    const analysis = await analyzer.analyze({
      source: { kind: 'inline', text: 'rm -rf __guardrails_readonly_nonexistent__' },
      language: 'bash',
      context: { domain: 'host', platform: process.platform, cwd: process.cwd() },
      origin: { entry: 'readonly' },
    })
    assert.ok(analysis.operations.length > 0, '应识别出删除操作事实')
    const before = JSON.stringify(analysis)
    deepFreeze(analysis) // 冻结后任何原地写入在严格模式会抛 TypeError

    const evidence = await collectEvidence(analysis, {})
    assert.equal(JSON.stringify(analysis), before, '取证不得改写分析事实')
    // #11：证据快照的裁决证据部分为只读（冻结），下游误改会立即失败。
    assert.ok(Object.isFrozen(evidence.inventory), '证据盘存快照应冻结')
    assert.ok(Object.isFrozen(evidence.identities), '身份集合应冻结')
    assert.ok(Object.isFrozen(evidence.operationScopes), '逐操作观测应冻结')

    const decision = decide(evidence, {})
    assert.ok(['allow', 'confirm', 'deny'].includes(decision.kind), '判定应给出合法结论')
    assert.equal(JSON.stringify(analysis), before, '判定不得改写分析事实')
  } finally {
    await analyzer.dispose()
  }
})
