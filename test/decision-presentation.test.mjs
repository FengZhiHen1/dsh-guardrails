// decision-presentation — Issue #5 验收（结构化判定与确认）。
//
// 机器逻辑消费结构化的 Decision/Scope；用户卡片与
// agent 固定块只是该结构的渲染（仅用于展示），绝不回解析。
// 覆盖：双语文案、分隔符 / Windows 盘符路径、长清单（截断
// 不得丢失结构绑定）、未知范围、失败阶段、受保护目标，
// 以及任一展示面都不得泄漏凭据值。

import test from 'node:test'
import assert from 'node:assert/strict'
import { decide, renderDecision } from '../dist/src/core/decision.js'
import { confirmSummary } from '../dist/src/adapter/confirm-text.js'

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

test('#5 双语：结构化确认渲染为一段人读段落（en + zh），不含内部字段', () => {
  const decision = decide({ ...CLEAN, protectedHits: [{ path: 'C:/Users/me/.ssh/id_rsa', action: 'read-content' }] }, {})
  assert.equal(decision.kind, 'confirm')
  const { en, zh } = confirmSummary(decision.scope, decision.ruleIds)
  assert.ok(zh.includes('需要你确认（仅本次）'), zh)
  assert.ok(zh.includes('受保护文件'), zh)
  assert.ok(zh.includes('id_rsa'), zh)
  assert.ok(zh.includes('规则 credential.file.read'), zh)
  assert.ok(en.includes('Confirmation needed (this call only)'), en)
  assert.ok(en.includes('protected files'), en)
  assert.ok(en.includes('id_rsa'), en)
  assert.doesNotMatch(zh, /non-exempt entries|范围：/, zh)
  assert.doesNotMatch(en, /non-exempt entries:/, en)
})

test('#5 Windows 盘符路径与内嵌分隔符保持完整（按结构，绝不按文本拆分）', () => {
  // 第二个路径包含 "; " —— 文本往返会把它拆成两个目标。
  const paths = ['C:\\ws\\a.txt', 'C:\\ws\\b; c.txt', 'C:\\ws\\d.txt']
  const { zh, en } = confirmSummary({ count: 3, countKind: 'exact', files: paths }, ['data.delete.bulk'])
  for (const path of paths) assert.ok(zh.includes(path), `zh 必须保留 ${path}: ${zh}`)
  for (const path of paths) assert.ok(en.includes(path), `en 必须保留 ${path}: ${en}`)
  assert.doesNotMatch(zh, /C：/, '盘符不得变成伪标签')
  assert.match(zh, /将删除 3 个条目/)
})

test('#5 长清单：agent 块有上限，但用户卡片保留结构化计数与不可枚举的尾部', () => {
  const files = Array.from({ length: 40 }, (_, index) => `C:\\big\\file-${index}.txt`)
  const scope = { count: 40, countKind: 'exact', files, unknown: ['glob leftover under C:\\big'] }
  const decision = { kind: 'confirm', ruleId: 'data.delete.bulk', ruleIds: ['data.delete.bulk'], reason: 'bulk delete', scope }
  const block = renderDecision(decision)
  // agent 技术块会截断其展示用 Scope 行（有界展示）。
  assert.ok(block.length < 2600, `agent 块保持有界：${block.length}`)
  // 卡片由结构渲染，因此位于截断展示行之后、
  // 无法枚举的剩余部分仍会被披露。若对截断的
  // Scope 行做回解析则会丢失它。
  const { zh, en } = confirmSummary(scope, ['data.delete.bulk'])
  assert.ok(zh.includes('另含无法枚举的部分'), zh)
  assert.ok(zh.includes('glob leftover under'), zh)
  assert.match(en, /Not enumerable:/)
  // 机器绑定是结构化 scope：与自身相等，且与展示无关。
  assert.equal(scope.files.length, 40)
  assert.deepEqual(scope.files[39], 'C:\\big\\file-39.txt')
})

test('#5 未知范围：空/未定义 scope 产生安全回退，绝不返回 undefined', () => {
  for (const scope of [undefined, null, {}, []]) {
    const { zh, en } = confirmSummary(scope, ['credential.file.read'])
    assert.ok(typeof zh === 'string' && zh.length > 0, `zh 针对 ${JSON.stringify(scope)}`)
    assert.ok(typeof en === 'string' && en.length > 0, `en 针对 ${JSON.stringify(scope)}`)
    assert.ok(!zh.includes('undefined'), zh)
    assert.ok(!en.includes('undefined'), en)
    assert.ok(zh.includes('该操作'), zh)
  }
})

test('#5 失败阶段：check-failed 判定渲染出确切的阶段效果与「未执行」', () => {
  const decision = decide({ ...CLEAN, analysisStatus: 'fault', gaps: [{ code: 'GUARD_PATCH_PARSE_FAILED' }] }, {})
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'execution.check-failed')
  const block = renderDecision(decision)
  assert.match(block, /^\[GUARDRAILS\] DENY execution\.check-failed/)
  assert.match(block, /Trigger:.*GUARD_PATCH_PARSE_FAILED/)
  assert.match(block, /patch or target could not be parsed/i)
  assert.match(block, /Nothing was executed\./)
})

test('#5 受保护目标：卡片列出受保护文件，绝不列出凭据值', () => {
  const decision = decide({ ...CLEAN, protectedHits: [{ path: 'C:/Users/me/.ssh/id_rsa', action: 'read-content' }] }, {})
  const { zh, en } = confirmSummary(decision.scope, decision.ruleIds)
  assert.ok(zh.includes('id_rsa'), zh)
  assert.ok(zh.includes('受保护文件'), zh)
  assert.ok(en.includes('protected files'), en)
  assert.doesNotMatch(zh, /PRIVATE KEY/)
})

test('#5 无凭据泄漏：scope 说明中被识别的凭据在两个展示面均被遮罩', () => {
  const token = `sk-${'Ab7Q'.repeat(12)}`
  const scope = { count: 1, countKind: 'exact', files: ['/a'], unknown: [`leaked ${token}`] }
  const { zh, en } = confirmSummary(scope, ['data.delete.bulk'])
  assert.ok(!zh.includes(token), zh)
  assert.ok(!en.includes(token), en)
  assert.match(zh, /\[REDACTED:/)
  assert.match(en, /\[REDACTED:/)
  const block = renderDecision({ kind: 'confirm', ruleId: 'data.delete.bulk', ruleIds: ['data.delete.bulk'], reason: 'x', scope })
  assert.ok(!block.includes(token), block)
  assert.match(block, /\[REDACTED:/)
  // 遮罩仅作用于展示：机器 scope 仍携带原始值。
  assert.ok(scope.unknown[0].includes(token))
})
