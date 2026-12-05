import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { replayCredentialCorpus } from '../verify/corpus-replay.mjs'

async function loadReport() {
  const source = await readFile(new URL('./fixtures/review-corpus/credential-cases.json', import.meta.url), 'utf8')
  return replayCredentialCorpus(JSON.parse(source))
}

test('凭据语料保留独立的遮罩期望', async () => {
  const report = await loadReport()
  assert.ok(report.checked > 0)
  assert.equal(report.mismatched, 0, JSON.stringify(report.results.filter((entry) => entry.mismatches.length)))
  const ids = report.results.map(({ id }) => id)
  assert.equal(new Set(ids).size, ids.length)
  // 每个已校验用例都验证完整的遮罩 oracle，按验证深度区分。
  assert.equal(report.strict + report.basic, report.checked)
  assert.ok(report.strict > 0)
  for (const entry of report.results.filter(({ status }) => status === 'checked')) {
    assert.ok(['strict', 'basic'].includes(entry.verdict))
    assert.equal(entry.mismatches.length, 0)
  }
  // 对文本确实发生变化的每个用例校验 `kinds`。
  const changedChecked = report.results.filter(({ status, changed }) => status === 'checked' && changed).length
  assert.equal(report.kindsChecked, changedChecked)
  assert.ok(report.kindsChecked > 0)
})

test('命令类用例连同其分布一并披露为不在范围内', async () => {
  const report = await loadReport()
  assert.equal(report.commandCases.inScope, 0)
  assert.ok(report.commandCases.total > 0)
  const distributed = Object.values(report.commandCases.distribution).reduce((sum, count) => sum + count, 0)
  assert.equal(distributed, report.commandCases.total)
  assert.match(report.commandCases.note, /out of scope/)
})

test('重放 oracle 会拒绝文本与其期望相矛盾的用例', () => {
  const report = replayCredentialCorpus({
    textCases: [
      { id: 'neg-changed', text: 'no credential here', expectedChanged: true },
      { id: 'neg-equal', text: 'another plain text', expectedChanged: false },
    ],
  })
  assert.equal(report.checked, 2)
  assert.equal(report.mismatched, 1)
  assert.ok(report.results.find(({ id }) => id === 'neg-changed').mismatches.includes('redaction'))
  assert.deepEqual(report.results.find(({ id }) => id === 'neg-equal').mismatches, [])
})
