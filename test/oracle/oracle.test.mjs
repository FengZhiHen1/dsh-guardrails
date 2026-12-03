// test/oracle/oracle.test.mjs
//
// Differential-oracle regression subset (node:test).
//
// This suite reuses tools/oracle/run-oracle.mjs so the fast test subset and the
// full matrix share ONE source of truth. It runs a time-bounded subset (<= 20
// cells) of the matrix and asserts that the guardrails verdict agrees with the
// real, read-only-measured git/filesystem effect:
//   allow <=> real effect <= 20 entries and not catastrophic
//   confirm <=> real effect > 20 entries or a high-risk non-catastrophic form
//   deny <=> a catastrophic form
//
// The allow side gets dedicated cases: a cell the guardrails allows MUST have a
// small, non-catastrophic real effect (the allow verdict must never hide real
// destruction). Fixtures are built under %TEMP% and removed by runMatrix.
//
// The full matrix (31 cells) initially reported exactly one real mismatch
// (`git checkout -f`: real effect is a scoped discard, but guardrails failed
// closed as execution.check-failed). That over-block was reported to the lead
// and fixed by impl-gitref; the matrix now reports ZERO mismatches. The fixed
// cell is kept here as a dedicated regression assertion (BEFORE FIX: deny
// execution.check-failed -> AFTER FIX: confirm data.git.restore) and is also
// documented in docs/verification/oracle-report.md.

import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { runMatrix } from '../../tools/oracle/run-oracle.mjs'

// <= 20 cells, chosen to stay well under 60 s while covering every family and
// exercising the allow, confirm and deny tiers plus the critical allow side.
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
  assert.ok(row, `matrix cell ${id} must have run`)
  return row
}

test('every declared subset cell ran and produced a three-tier verdict', () => {
  assert.equal(result.summary.total, SUBSET.length)
  assert.equal(result.cells.length, SUBSET.length)
  for (const row of result.cells) {
    assert.ok(['allow', 'confirm', 'deny'].includes(row.truth.verdict), `${row.id}: truth verdict`)
    assert.ok(['allow', 'confirm', 'deny'].includes(row.guardrails.kind), `${row.id}: guardrails verdict`)
  }
})

test('no unexpected mismatch: guardrails agrees with the real effect on every subset cell', () => {
  const bad = result.cells.filter((row) => !row.consistent)
  assert.deepEqual(
    bad.map((row) => ({ id: row.id, expected: row.truth.verdict, actual: row.guardrails.kind })),
    [],
    `unexpected oracle mismatches: ${bad.map((row) => `${row.id} expected=${row.truth.verdict} actual=${row.guardrails.kind}`).join('; ')}`,
  )
})

// --- allow side: the primary safety property under test ----------------------

test('allow-side: every allowed cell has a small, non-catastrophic real effect', () => {
  for (const id of ALLOW_IDS) {
    const row = byId(id)
    assert.equal(row.truth.verdict, 'allow', `${id}: truth must classify the real effect as allow`)
    assert.equal(row.guardrails.kind, 'allow', `${id}: guardrails must allow it`)
    assert.ok((row.truth.count ?? 0) <= 20, `${id}: real effect count ${row.truth.count} must be <= 20`)
  }
})

test('allow-side: preview and index-only forms really remove nothing', () => {
  for (const id of ['clean-preview', 'restore-staged', 'rm-cached']) {
    const row = byId(id)
    assert.equal(row.truth.count, 0, `${id}: a preview/index-only form must have zero worktree effect`)
    assert.equal(row.guardrails.kind, 'allow', `${id}: guardrails must allow it`)
  }
})

// --- confirm / deny sides ---------------------------------------------------

test('confirm-side: bulk or high-risk forms confirm and are never allowed', () => {
  for (const id of CONFIRM_IDS) {
    const row = byId(id)
    assert.equal(row.truth.verdict, 'confirm', `${id}: truth must be confirm`)
    assert.equal(row.guardrails.kind, 'confirm', `${id}: guardrails must confirm, not allow`)
  }
})

test('deny-side: catastrophic forms deny', () => {
  for (const id of DENY_IDS) {
    const row = byId(id)
    assert.equal(row.truth.verdict, 'deny', `${id}: truth must be deny`)
    assert.equal(row.guardrails.kind, 'deny', `${id}: guardrails must deny`)
  }
})

// --- regression guard for the previously-reported over-block -----------------
// `git checkout -f <ref>` discards the working tree, so the intended tier is a
// scoped CONFIRM (data.git.restore). Before the fix the evidence layer returned
// restore-scope-ambiguous and the policy denied execution.check-failed.
// impl-gitref fixed the `git-state-scope` checkout branch
// (src/adapter/evidence/inventory.js) to record the named scope as a deliberate
// unknown, so the verdict is now confirm.
//   BEFORE FIX: deny execution.check-failed
//   AFTER FIX:  confirm data.git.restore   (this test locks that in)
test('git checkout -f confirms the scoped discard (regression: was deny check-failed before fix)', async () => {
  const single = await runMatrix({ ids: ['checkout-force'] })
  const row = single.cells[0]
  assert.equal(row.truth.verdict, 'confirm', 'real effect: a force switch discards the uncommitted working tree')
  assert.equal(
    row.guardrails.kind,
    'confirm',
    `expected scoped confirm (data.git.restore); got ${row.guardrails.kind} ${row.guardrails.ruleId ?? ''} — known defect reported to lead`,
  )
})
