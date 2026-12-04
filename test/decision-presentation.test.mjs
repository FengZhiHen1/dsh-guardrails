// decision-presentation — Issue #5 acceptance (structured decision & confirmation).
//
// The machine logic consumes the structured Decision/Scope; the user card and the
// agent fixed block are renders of that structure (display only), never parsed back.
// Covers: bilingual copy, separators / Windows drive paths, long lists (truncation
// must not lose structure binding), unknown scope, failed stage, protected targets,
// and that no credential value leaks from either display surface.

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

test('#5 bilingual: a structured confirm renders one human paragraph (en + zh), no internal fields', () => {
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

test('#5 Windows drive paths and embedded separators stay whole (structure, never text split)', () => {
  // The second path contains "; " — a text round-trip would split it into two targets.
  const paths = ['C:\\ws\\a.txt', 'C:\\ws\\b; c.txt', 'C:\\ws\\d.txt']
  const { zh, en } = confirmSummary({ count: 3, countKind: 'exact', files: paths }, ['data.delete.bulk'])
  for (const path of paths) assert.ok(zh.includes(path), `zh must keep ${path}: ${zh}`)
  for (const path of paths) assert.ok(en.includes(path), `en must keep ${path}: ${en}`)
  assert.doesNotMatch(zh, /C：/, 'a drive letter must not become a pseudo label')
  assert.match(zh, /将删除 3 个条目/)
})

test('#5 long list: the agent block is capped, but the user card keeps the structured count and unenumerable tail', () => {
  const files = Array.from({ length: 40 }, (_, index) => `C:\\big\\file-${index}.txt`)
  const scope = { count: 40, countKind: 'exact', files, unknown: ['glob leftover under C:\\big'] }
  const decision = { kind: 'confirm', ruleId: 'data.delete.bulk', ruleIds: ['data.delete.bulk'], reason: 'bulk delete', scope }
  const block = renderDecision(decision)
  // The agent technical block truncates its display Scope line (bounded display).
  assert.ok(block.length < 2600, `agent block stays bounded: ${block.length}`)
  // The card is rendered from the structure, so the unenumerable remainder that sits
  // past the truncated display line is still disclosed. A parse-back of the truncated
  // Scope line would have dropped it.
  const { zh, en } = confirmSummary(scope, ['data.delete.bulk'])
  assert.ok(zh.includes('另含无法枚举的部分'), zh)
  assert.ok(zh.includes('glob leftover under'), zh)
  assert.match(en, /Not enumerable:/)
  // Machine binding is the structured scope: equal to itself, independent of display.
  assert.equal(scope.files.length, 40)
  assert.deepEqual(scope.files[39], 'C:\\big\\file-39.txt')
})

test('#5 unknown scope: an empty/undefined scope yields a safe fallback, never undefined', () => {
  for (const scope of [undefined, null, {}, []]) {
    const { zh, en } = confirmSummary(scope, ['credential.file.read'])
    assert.ok(typeof zh === 'string' && zh.length > 0, `zh for ${JSON.stringify(scope)}`)
    assert.ok(typeof en === 'string' && en.length > 0, `en for ${JSON.stringify(scope)}`)
    assert.ok(!zh.includes('undefined'), zh)
    assert.ok(!en.includes('undefined'), en)
    assert.ok(zh.includes('该操作'), zh)
  }
})

test('#5 failed stage: a check-failed decision renders the exact stage effect and nothing-executed', () => {
  const decision = decide({ ...CLEAN, analysisStatus: 'fault', gaps: [{ code: 'GUARD_PATCH_PARSE_FAILED' }] }, {})
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'execution.check-failed')
  const block = renderDecision(decision)
  assert.match(block, /^\[GUARDRAILS\] DENY execution\.check-failed/)
  assert.match(block, /Trigger:.*GUARD_PATCH_PARSE_FAILED/)
  assert.match(block, /patch or target could not be parsed/i)
  assert.match(block, /Nothing was executed\./)
})

test('#5 protected target: the card lists the protected file, never a credential value', () => {
  const decision = decide({ ...CLEAN, protectedHits: [{ path: 'C:/Users/me/.ssh/id_rsa', action: 'read-content' }] }, {})
  const { zh, en } = confirmSummary(decision.scope, decision.ruleIds)
  assert.ok(zh.includes('id_rsa'), zh)
  assert.ok(zh.includes('受保护文件'), zh)
  assert.ok(en.includes('protected files'), en)
  assert.doesNotMatch(zh, /PRIVATE KEY/)
})

test('#5 no credential leak: a recognized credential in a scope note is redacted on both surfaces', () => {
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
  // Redaction is display-only: the machine scope still carries the raw value.
  assert.ok(scope.unknown[0].includes(token))
})
