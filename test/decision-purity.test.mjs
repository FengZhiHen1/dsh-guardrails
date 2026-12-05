// #10：判定只读与幂等回归。decide 是纯函数：相同输入必得相同裁决，且绝不改写输入证据
// （深冻结后调用两次仍成功、结论一致、输入逐字不变）。

import assert from 'node:assert/strict'
import test from 'node:test'
import { decide } from '../dist/src/core/decision.js'

function deepFreeze(value, seen = new Set()) {
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value)
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key], seen)
  }
  return value
}

test('decide 对冻结输入幂等且不改写输入（#10 判定只读）', () => {
  const files = Array.from({ length: 25 }, (_, index) => `/x/f${index}.txt`)
  const evidence = {
    analysisStatus: 'complete',
    operations: [{ action: 'delete', target: { kind: 'exact', paths: ['/x/a'] }, recursive: true, preview: false }],
    candidates: [],
    gaps: [],
    identities: [],
    inventory: { kind: 'exact', count: 25, files, links: [], directories: [], roots: [], unknown: [] },
    protectedHits: [],
    issues: [],
  }
  const before = JSON.stringify(evidence)
  deepFreeze(evidence)
  const first = decide(evidence, {})
  const second = decide(evidence, {})
  assert.equal(first.kind, 'confirm', '25 项精确删除超过阈值应确认')
  assert.deepEqual(second, first, '相同输入应得到相同裁决（幂等）')
  assert.equal(JSON.stringify(evidence), before, 'decide 不得改写输入证据')
})
