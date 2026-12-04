// 独立验收（需求→测试可追溯），不依赖既有单测的组织方式。
// 期望值只从 docs/需求.md、docs/decisions/DSR-*.md、docs/technical-details/规则模型.md 推导，
// 不读取实现反推期望。测试驱动规则模型声明的「单一纯判定点」decide/renderDecision 与
// 核心打码函数，输入为合成证据；不执行任何真实删除、不写 Profile、不启动实例。
//
// 覆盖需求：R-02 / R-03 / R-04 / R-07 / R-09 / R-10 / R-11 / R-18 / R-20 / R-23。
// 无法在本进程内判定的需求见 unverified-todo.test.mjs。

import test from 'node:test'
import assert from 'node:assert/strict'
import { decide, renderDecision, normalizePolicy } from '../../dist/src/core/decision.js'
import { redactText } from '../../dist/src/core/redaction.js'

// 规则模型：完整且干净的分析结果基线（无操作、无候选、无缺口、无命中）。
const CLEAN = {
  analysisStatus: 'complete',
  operations: [],
  candidates: [],
  gaps: [],
  identities: [],
  inventory: null,
  protectedHits: [],
  exemptions: [],
  issues: [],
}
const EMPTY_INVENTORY = { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] }
const deleteOps = (paths) => paths.map((path) => ({
  action: 'delete', target: { kind: 'exact', paths: [path] }, recursive: false, preview: false,
}))
const tierEvidence = (count) => {
  const files = Array.from({ length: count }, (_, i) => `E:/f${i}`)
  return { ...CLEAN, operations: deleteOps(files), inventory: { kind: 'exact', count, files, links: [], directories: [], roots: ['E:/'], unknown: [] } }
}

// R-02 / R-03：灾难身份绝对拒绝，给出规则号与「未执行」，且不可被配置或 allowOnce 覆盖。
test('R-02/R-03: 真实宿主设备删除绝对拒绝且不可配置覆盖', () => {
  const evidence = { ...CLEAN, identities: [{ ruleId: 'catastrophic.device', path: '\\\\.\\PHYSICALDRIVE0', action: 'delete' }] }
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'catastrophic.device')
  const block = renderDecision(decision)
  assert.match(block, /^\[GUARDRAILS\] DENY catastrophic\.device \(catastrophic\)/)
  assert.match(block, /Nothing was executed\./)

  const locked = decide(evidence, normalizePolicy({ rules: { 'catastrophic.device': { enabled: false } }, allowOnce: ['catastrophic.device'] }))
  assert.equal(locked.kind, 'deny', '灾难规则不可被 enabled/allowOnce 关闭')
  assert.equal(locked.ruleId, 'catastrophic.device')
})

// R-03 / R-15：销毁 git 历史的子命令为灾难身份；拒绝给出可行替代（restore / tag -d）。
test('R-03/R-15: 销毁 git 历史的子命令拒绝，并给出替代策略', () => {
  const decision = decide({
    ...CLEAN,
    operations: [{ action: 'git-history-destroy', target: { kind: 'unknown', reason: 'force-push', knownScope: [] }, preview: false }],
  }, {})
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'catastrophic.git-history')
  assert.match(renderDecision(decision), /git restore|git tag -d/, '保守拒绝必须写明替代策略')
})

// R-07：删除分档阈值——20 放行、21 确认；渲染范围只说「至少 21」，不声称精确总数。
test('R-07: 非豁免 ≤20 放行，>20 确认且范围表述为「至少 21」', () => {
  const twenty = decide(tierEvidence(20), {})
  assert.equal(twenty.kind, 'allow')
  assert.equal(twenty.ruleId, 'data.delete.ordinary')

  const twentyOne = decide(tierEvidence(21), {})
  assert.equal(twentyOne.kind, 'confirm')
  assert.equal(twentyOne.ruleId, 'data.delete.bulk')
  const block = renderDecision(twentyOne)
  assert.match(block, /at least 21/)
  assert.doesNotMatch(block, /exactly 21|precisely 21/i)
})

// R-07 / R-09：动态删除——能说明具体范围则确认并列范围；范围不可说明则拒绝。
test('R-07/R-09: 动态删除能说明范围则确认并列已知范围，范围不可说明则拒绝', () => {
  const withScope = decide({
    ...CLEAN,
    operations: [{ action: 'delete', target: { kind: 'unknown', reason: 'glob', knownScope: ['E:/logs'] } }],
    inventory: EMPTY_INVENTORY,
  }, {})
  assert.equal(withScope.kind, 'confirm')
  assert.equal(withScope.ruleId, 'data.delete.dynamic')
  assert.match(renderDecision(withScope), /E:\/logs/, '确认必须列出可核对范围')

  const noScope = decide({
    ...CLEAN,
    operations: [{ action: 'delete', target: { kind: 'unknown', reason: 'unresolved', knownScope: [] } }],
    inventory: EMPTY_INVENTORY,
  }, {})
  assert.equal(noScope.kind, 'deny', '范围无法说明时拒绝（失败语义）')
})

// R-04：受保护文件内容操作单次确认并列文件；仅元数据列举不触发。
test('R-04: 受保护文件内容操作确认并列文件；元数据列举放行', () => {
  const read = decide({ ...CLEAN, protectedHits: [{ path: 'C:/Users/me/.ssh/id_rsa', action: 'read-content' }] }, {})
  assert.equal(read.kind, 'confirm')
  assert.equal(read.ruleId, 'credential.file.read')
  assert.match(renderDecision(read), /id_rsa/, '确认必须列出涉及文件')

  const metadata = decide({ ...CLEAN, protectedHits: [{ path: '/a/.env', action: 'metadata' }] }, {})
  assert.equal(metadata.kind, 'allow', '元数据列举不因此触发确认')
})

// R-11：命令参数直接内联真实凭据 → 纠正型拒绝，并给出可行替代。
test('R-11: 内联真实凭据纠正型拒绝并给出替代（变量/环境变量）', () => {
  const decision = decide({ ...CLEAN, inlineCredential: true }, {})
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'credential.inline')
  assert.match(renderDecision(decision), /credential reference|environment variable/)
})

// R-18：按规则号放行（enabled / allowOnce）只作用于命中规则；灾难规则不受影响。
test('R-18: 规则号放行生效，且不改变灾难规则的拒绝', () => {
  const bulk = tierEvidence(25)
  assert.equal(decide(bulk, {}).kind, 'confirm')

  const disabled = decide(bulk, normalizePolicy({ rules: { 'data.delete.bulk': { enabled: false } } }))
  assert.equal(disabled.kind, 'allow')
  assert.deepEqual(disabled.waived, ['data.delete.bulk'])

  const once = decide(bulk, { allowOnce: ['data.delete.bulk'] })
  assert.equal(once.kind, 'allow', '一次性放行只作用当前调用')

  const catastrophe = decide(
    { ...CLEAN, identities: [{ ruleId: 'catastrophic.root', path: 'C:/', action: 'delete' }] },
    normalizePolicy({ rules: { 'catastrophic.root': { enabled: false } } }),
  )
  assert.equal(catastrophe.kind, 'deny')
})

// R-20：非法值/未知键配置降级为保护性默认，守卫仍生效。
test('R-20: 非法与未知键配置降级后保护仍生效', () => {
  const policy = normalizePolicy({ askTimeoutMs: -1, unknownKey: 1 })
  const decision = decide({ ...CLEAN, protectedHits: [{ path: '/a/.env', action: 'read-content' }] }, policy)
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'credential.file.read')
})

// R-23：拒绝块面向 agent——Trigger 用真实 stage/gap 码、无 not captured 占位、含未执行声明。
test('R-23: 拒绝块 Trigger 用真实码、无 not captured 占位、含未执行声明', () => {
  const decision = decide({ ...CLEAN, analysisStatus: 'fault', gaps: [{ code: 'GUARD_PATCH_PARSE_FAILED' }] }, {})
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'execution.check-failed')
  const block = renderDecision(decision)
  assert.match(block, /Trigger:.*GUARD_PATCH_PARSE_FAILED/)
  assert.doesNotMatch(block, /not captured/i)
  assert.match(block, /Nothing was executed\./)
})

// R-10 / R-23：遮罩标记带类别，且不保留凭据前后缀。
test('R-10/R-23: 高置信凭据遮罩为 [REDACTED:<kind>] 且不保留原文', () => {
  const token = `sk-${'Ab7Q'.repeat(12)}`
  const out = redactText(`prefix ${token} suffix`)
  const text = typeof out === 'string' ? out : out.text
  assert.match(text, /\[REDACTED:(pem|bearer|jwt|provider)\]/)
  assert.ok(!text.includes(token), '遮罩后不出现原凭据')
})
