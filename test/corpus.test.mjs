import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { replayCredentialCorpus } from '../verify/corpus-replay.mjs'

async function loadReport() {
  const source = await readFile(new URL('./fixtures/review-corpus/credential-cases.json', import.meta.url), 'utf8')
  return replayCredentialCorpus(JSON.parse(source))
}

test('credential corpus retains independent masking expectations', async () => {
  const report = await loadReport()
  assert.ok(report.checked > 0)
  assert.equal(report.mismatched, 0, JSON.stringify(report.results.filter((entry) => entry.mismatches.length)))
  const ids = report.results.map(({ id }) => id)
  assert.equal(new Set(ids).size, ids.length)
  // Every checked case proves the full masking oracle, split by verification depth.
  assert.equal(report.strict + report.basic, report.checked)
  assert.ok(report.strict > 0)
  for (const entry of report.results.filter(({ status }) => status === 'checked')) {
    assert.ok(['strict', 'basic'].includes(entry.verdict))
    assert.equal(entry.mismatches.length, 0)
  }
  // `kinds` is checked for every case whose text actually changes.
  const changedChecked = report.results.filter(({ status, changed }) => status === 'checked' && changed).length
  assert.equal(report.kindsChecked, changedChecked)
  assert.ok(report.kindsChecked > 0)
})

test('command cases are disclosed as out of scope with their distribution', async () => {
  const report = await loadReport()
  assert.equal(report.commandCases.inScope, 0)
  assert.ok(report.commandCases.total > 0)
  const distributed = Object.values(report.commandCases.distribution).reduce((sum, count) => sum + count, 0)
  assert.equal(distributed, report.commandCases.total)
  assert.match(report.commandCases.note, /out of scope/)
})

test('the replay oracle rejects a case whose text contradicts its expectation', () => {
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
