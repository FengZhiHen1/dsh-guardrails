// coverage-corpus — table-driven baseline over the CURRENT execution analysis.
//
// Every case in ./fixtures/coverage-corpus/operations.json feeds synthetic command
// text or an argument vector to the real analyzer (createExecutionAnalyzer) and is
// asserted against the recorded fact signature, coverage status, gaps, candidates and
// the pure decision tier. Nothing here executes a command; the input is data only.
//
// This suite intentionally records existing behavior. It never mutates src/ rules or
// the default coverage; a failing case means the implementation changed, not that the
// expectation should be "fixed" to match a new intent.

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createExecutionAnalyzer } from '../dist/src/adapter/analysis/index.js'
import { decide } from '../dist/src/core/decision.js'

const CORPUS_URL = new URL('./fixtures/coverage-corpus/operations.json', import.meta.url)
const DOMAINS = ['filesystem', 'git', 'system-infra', 'network-remote', 'cloud-db', 'containers']
const DEFAULT_CONTEXT = { domain: 'host', platform: 'linux', cwd: '/fixture' }
/** The evidence layer delivers an inventory for deletion calls; the corpus declares it. */
const EMPTY_INVENTORY = { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] }

const corpus = JSON.parse(await readFile(CORPUS_URL, 'utf8'))
const analyzer = createExecutionAnalyzer()
test.after(() => analyzer.dispose())

/** Resolve one case into a root analysis unit (inline text or direct argv). */
function unitOf(entry) {
  const context = entry.context ?? DEFAULT_CONTEXT
  if (entry.mode === 'argv') {
    return { source: { kind: 'argv', executable: entry.executable, args: entry.args }, language: 'unknown', context, origin: { entry: 'coverage-corpus' } }
  }
  return { source: { kind: 'inline', text: entry.text }, language: entry.language ?? 'bash', context, origin: { entry: 'coverage-corpus' } }
}

/** Project fact objects to the fields the corpus records (context/origin/condition excluded). */
function projectOperations(operations) {
  return operations.map((operation) => ({
    action: operation.action,
    target: operation.target,
    recursive: operation.recursive,
    preview: operation.preview,
    ...(operation.details ? { details: operation.details } : {}),
  }))
}

function projectCandidates(candidates) {
  return candidates.map((candidate) => ({
    kind: candidate.kind,
    ...(candidate.reason ? { reason: candidate.reason } : {}),
    ...(candidate.knownScope && candidate.knownScope.length ? { knownScope: candidate.knownScope } : {}),
  }))
}

async function evaluate(entry) {
  const analysis = await analyzer.analyze(unitOf(entry))
  const decision = decide(
    {
      analysisStatus: analysis.status,
      operations: analysis.operations,
      candidates: analysis.candidates,
      gaps: analysis.gaps,
      identities: entry.identities ?? [],
      inventory: entry.inventory ?? EMPTY_INVENTORY,
      protectedHits: entry.protectedHits ?? [],
      exemptions: [],
      issues: [],
    },
    {},
  )
  return { analysis, decision }
}

function gapKinds(analysis) {
  return [...new Set(analysis.gaps.map((gap) => gap.kind))].sort()
}

async function assertCase(entry) {
  const { analysis, decision } = await evaluate(entry)
  assert.equal(analysis.status, entry.expect.status, `${entry.id}: status`)
  assert.deepEqual(projectOperations(analysis.operations), entry.expect.operations, `${entry.id}: operations`)
  assert.deepEqual(projectCandidates(analysis.candidates), entry.expect.candidates, `${entry.id}: candidates`)
  assert.deepEqual(gapKinds(analysis), entry.expect.gaps, `${entry.id}: gaps`)
  if (entry.expect.decision) {
    assert.equal(decision.kind, entry.expect.decision.kind, `${entry.id}: decision.kind`)
    assert.equal(decision.ruleId ?? undefined, entry.expect.decision.ruleId ?? undefined, `${entry.id}: decision.ruleId`)
  }
}

test('coverage corpus is well formed and spans the required domains', () => {
  assert.ok(Array.isArray(corpus), 'corpus must be an array')
  assert.ok(corpus.length >= 90, `expected a substantial corpus, got ${corpus.length}`)
  const ids = corpus.map((entry) => entry.id)
  assert.equal(new Set(ids).size, ids.length, 'case ids must be unique')

  const counts = Object.fromEntries(DOMAINS.map((domain) => [domain, 0]))
  for (const entry of corpus) {
    assert.ok(DOMAINS.includes(entry.domain), `${entry.id}: unknown domain ${entry.domain}`)
    counts[entry.domain] += 1
    assert.ok(entry.mode === 'inline' || entry.mode === 'argv', `${entry.id}: bad mode`)
    if (entry.mode === 'argv') assert.equal(typeof entry.executable, 'string', `${entry.id}: argv needs executable`)
    else assert.equal(typeof entry.text, 'string', `${entry.id}: inline needs text`)
    assert.equal(typeof entry.evidence, 'string', `${entry.id}: needs evidence note`)
    assert.ok(entry.expect && typeof entry.expect.status === 'string', `${entry.id}: needs expect.status`)
    for (const operation of entry.expect.operations) {
      assert.ok(typeof operation.action === 'string', `${entry.id}: operation action`)
      assert.ok(operation.target && typeof operation.target.kind === 'string', `${entry.id}: operation target.kind`)
    }
    for (const candidate of entry.expect.candidates) assert.ok(typeof candidate.kind === 'string', `${entry.id}: candidate kind`)
  }
  for (const domain of DOMAINS) assert.ok(counts[domain] > 0, `domain ${domain} must have cases`)
  // Shape coverage: positives, negatives, complete and partial analyses all exist.
  assert.ok(corpus.some((entry) => entry.expect.operations.length > 0), 'need positive cases')
  assert.ok(corpus.some((entry) => entry.expect.operations.length === 0), 'need no-hit cases')
  assert.ok(corpus.some((entry) => entry.expect.status === 'partial'), 'need partial-coverage cases')
  assert.ok(corpus.some((entry) => entry.expect.status === 'complete'), 'need complete-coverage cases')
})

for (const domain of DOMAINS) {
  test(`coverage corpus: ${domain}`, async (t) => {
    const entries = corpus.filter((entry) => entry.domain === domain)
    t.diagnostic(`${domain}: ${entries.length} cases`)
    for (const entry of entries) await assertCase(entry)
  })
}
