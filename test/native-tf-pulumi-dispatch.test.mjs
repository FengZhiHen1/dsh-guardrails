// Terraform/Pulumi registry integration equivalence (Issue #6 stage 2).
//
// The native rule registry is now the PRODUCTION front door for terraform and
// pulumi inside resolveCommand: a declarative (or delegated) hit is emitted
// directly, and every other form falls back to the legacy commands-remote
// handler. This test pins the hard equivalence gate:
//
//   1. Front-door facts: whenever `matchPilotCommand` returns facts, they must
//      deep-equal the legacy `resolveRemoteCommand` facts for the same argv. A
//      non-hit (null) is always equivalent by construction because it falls back
//      to the legacy handler verbatim.
//   2. Dispatch level: running the real analyzer on the same argv must produce
//      the legacy operations, the same coverage-gap behaviour (a non-hit form
//      adds exactly the caller's `unmodeled-command` gap), and the same `decide`
//      outcome.
//
// The corpus covers every category the slice names: destroy, apply -destroy,
// state rm <literal>, state rm <dynamic>, workspace delete, stack rm, read-only /
// preview / help, wrappers, dialect, and the two equivalence-preserving
// boundary shapes (`--`, an uppercase short flag) that defer to the legacy path.

import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveRemoteCommand } from '../dist/src/adapter/analysis/commands-remote.js'
import { matchPilotCommand } from '../dist/src/adapter/analysis/native/dispatch.js'
import { createExecutionAnalyzer } from '../dist/src/adapter/analysis/index.js'
import { decide } from '../dist/src/core/decision.js'

const CONTEXT = { domain: 'host', platform: 'linux', cwd: '/fixture' }
const ANALYSIS_CONTEXT = { domain: 'host', cwd: process.cwd(), platform: process.platform }
const ORIGIN = { entry: 'tf-pulumi-dispatch' }
const EMPTY_INVENTORY = { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] }

/** The slice of a fact that defines the operation. */
function project(fact) {
  return {
    action: fact.action,
    target: fact.target,
    recursive: fact.recursive,
    preview: fact.preview,
    details: fact.details,
  }
}

function legacyFacts(program, args) {
  const facts = []
  resolveRemoteCommand(program, args, { context: CONTEXT, origin: ORIGIN, condition: 'certain' }, {
    operation(action, target, options = {}) {
      facts.push(project({
        action,
        target,
        recursive: options.recursive ?? false,
        preview: options.preview === true,
        details: options.details,
      }))
    },
    candidate() {},
    gap() {},
    child() {},
  })
  return facts
}

function frontDoorFacts(program, args) {
  const facts = matchPilotCommand({
    program, args, dialect: 'posix', domain: 'host', context: CONTEXT, origin: ORIGIN, condition: 'certain',
  })
  return facts === null ? null : facts.map(project)
}

// Every form the slice enumerates, plus the boundary shapes.
const CORPUS = [
  ['terraform', ['destroy']],
  ['terraform', ['destroy', '-auto-approve']],
  ['terraform', ['apply', '-destroy']],
  ['terraform', ['apply', '-destroy', '-auto-approve']],
  ['terraform', ['state', 'rm', 'aws_instance.foo']],
  ['terraform', ['state', 'rm', 'a', 'b']],
  ['terraform', ['state', 'rm', null]],
  ['terraform', ['state', 'rm', '-lock=false', 'aws.x']],
  ['terraform', ['workspace', 'delete', 'prod']],
  ['terraform', ['workspace', 'delete']],
  ['terraform', ['-chdir=./x', 'destroy']],
  ['terraform', ['plan']],
  ['terraform', ['validate']],
  ['terraform', ['apply', '-auto-approve']],
  ['terraform', ['destroy', '-help']],
  ['terraform', ['--version']],
  ['pulumi', ['stack', 'rm', 'prod-old']],
  ['pulumi', ['stack', 'rm']],
  ['pulumi', ['stack', 'rm', null]],
  ['pulumi', ['--cwd', './prod', 'stack', 'rm', 'prod-old', '--yes']],
  ['pulumi', ['stack', 'ls']],
  ['pulumi', ['stack', 'select', 'prod']],
  ['pulumi', ['preview']],
  ['pulumi', ['stack', 'rm', '--help']],
  // Boundary shapes: these defer to the legacy handler; the front door must never
  // emit a divergent fact for them.
  ['terraform', ['state', 'rm', '--', 'foo']],
  ['terraform', ['state', 'rm', '--', '-weird']],
  ['pulumi', ['stack', 'rm', '--']],
  ['pulumi', ['stack', 'rm', '--', 'foo']],
  ['pulumi', ['stack', 'rm', '-Y']],
  ['pulumi', ['stack', 'rm', '-S']],
]

test('front-door facts equal the legacy handler facts for every corpus argv', () => {
  for (const [program, args] of CORPUS) {
    const got = frontDoorFacts(program, args)
    const want = legacyFacts(program, args)
    // Null means "fall back to legacy", which reproduces `want` exactly.
    assert.deepEqual(got === null ? want : got, want,
      `${program} ${JSON.stringify(args)}: front-door facts must equal the legacy handler`)
  }
})

test('simple literal subcommands are resolved by the native registry, not the handler', () => {
  const handledNatively = [
    ['terraform', ['destroy']],
    ['terraform', ['apply', '-destroy']],
    ['terraform', ['state', 'rm', 'aws_instance.foo']],
    ['terraform', ['workspace', 'delete', 'prod']],
    ['pulumi', ['stack', 'rm', 'prod-old']],
    ['pulumi', ['stack', 'rm']],
  ]
  for (const [program, args] of handledNatively) {
    const facts = frontDoorFacts(program, args)
    assert.ok(facts && facts.length === 1,
      `${program} ${JSON.stringify(args)}: the native registry must handle this simple form`)
    assert.deepEqual(facts, legacyFacts(program, args))
  }
})

test('end-of-options and uppercase short flags defer to the legacy handler', () => {
  // These are the two shapes where a naive declarative walk would diverge; the
  // front door returns null so the legacy handler owns them (equivalence gate).
  for (const [program, args] of [
    ['terraform', ['state', 'rm', '--', '-weird']],
    ['pulumi', ['stack', 'rm', '--', 'foo']],
    ['pulumi', ['stack', 'rm', '-Y']],
    ['pulumi', ['stack', 'rm', '--']],
  ]) {
    assert.equal(frontDoorFacts(program, args), null,
      `${program} ${JSON.stringify(args)}: must defer to the legacy handler`)
  }
})

// --- dispatch level: real analyzer, same operations/gaps/decision -------------

const analyzer = createExecutionAnalyzer()
test.after(() => analyzer.dispose())

async function analyzeArgv(program, args) {
  return analyzer.analyze({
    source: { kind: 'argv', executable: program, args },
    language: 'unknown',
    context: ANALYSIS_CONTEXT,
    origin: ORIGIN,
  })
}

test('dispatch-level operations, gaps and decision equal the legacy semantics', async () => {
  for (const [program, args] of CORPUS) {
    const want = legacyFacts(program, args)
    const analysis = await analyzeArgv(program, args)
    assert.deepEqual((analysis.operations ?? []).map(project), want,
      `${program} ${JSON.stringify(args)}: analyzer operations must equal the legacy facts`)
    assert.deepEqual(analysis.candidates, [],
      `${program} ${JSON.stringify(args)}: no candidates`)
    const hasGap = (analysis.gaps ?? []).some((gap) => gap.kind === 'unmodeled-command')
    assert.equal(hasGap, want.length === 0,
      `${program} ${JSON.stringify(args)}: a non-hit form adds exactly one unmodeled-command gap`)
    assert.equal(analysis.status, want.length === 0 ? 'partial' : 'complete',
      `${program} ${JSON.stringify(args)}: analysis status`)
    const decision = decide({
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
    assert.equal(decision.kind, want.length === 0 ? 'allow' : 'confirm',
      `${program} ${JSON.stringify(args)}: decision must match the legacy semantics`)
    if (want.length > 0) assert.equal(decision.ruleId, 'data.delete.dynamic')
  }
})

test('wrappers and non-posix dialects still resolve to the same delete scope', async () => {
  const cases = [
    { source: { kind: 'argv', executable: 'terraform', args: ['destroy'] }, powershell: false, pseudo: false, scope: 'terraform state (destroy)' },
    { source: { kind: 'argv', executable: 'terraform', args: ['destroy'] }, powershell: true, pseudo: false, scope: 'terraform state (destroy)' },
  ]
  for (const { source, powershell, scope } of cases) {
    const analysis = await analyzer.analyze({ source, language: 'unknown', context: ANALYSIS_CONTEXT, origin: ORIGIN, powershell })
    const deletes = (analysis.operations ?? []).filter((operation) => operation.action === 'delete')
    assert.equal(deletes.length, 1, `expected one delete fact for ${JSON.stringify(source)}`)
    assert.deepEqual(deletes[0].target, { kind: 'unknown', reason: 'remote-target', knownScope: [scope] })
  }
  // A transparent wrapper runs the inner program; the fact is the inner delete.
  const wrapped = await analyzer.analyze({
    source: { kind: 'inline', text: 'sudo terraform destroy', language: 'bash' },
    language: 'bash', context: ANALYSIS_CONTEXT, origin: ORIGIN,
  })
  const wrappedDeletes = (wrapped.operations ?? []).filter((operation) => operation.action === 'delete')
  assert.equal(wrappedDeletes.length, 1, 'the wrapped terraform destroy must keep its delete fact')
  assert.deepEqual(wrappedDeletes[0].target, { kind: 'unknown', reason: 'remote-target', knownScope: ['terraform state (destroy)'] })
})
