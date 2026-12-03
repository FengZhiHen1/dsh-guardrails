// Feasibility check for Issue #2 question 2: does the SHIPPED delivery entry (the
// installed package's index.js, i.e. the real tarball artifact) activate in the real DSH
// 0.2.2-rc.2 runtime and behave correctly on the four observable paths?
//
// Run (from the plugin root):
//   $env:GR_DELIVERY_ENTRY = '<abs path to installed|extracted package/index.js>'
//   $env:DSH_RUNTIME_PATH = '<target DSH package.json>'
//   node --test spike/delivery-smoke/verify-delivery.mjs
//
// No DSH instance is started and no profile is written: this mounts the real runtime
// in-process through test/fixtures/target-runtime/runtime-harness.mjs. Every fixture is a
// managed mkdtemp directory and every tool body is a counting no-op; nothing destructive
// is ever executed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as harness from '../../test/fixtures/target-runtime/runtime-harness.mjs'

const entryPath = process.env.GR_DELIVERY_ENTRY
const skip = !harness.runtime
  ? harness.runtimeSkipReason
  : !entryPath
    ? 'Set GR_DELIVERY_ENTRY to the packaged/installed index.js'
    : undefined

let gate
let gateImportError
if (!skip) {
  try {
    gate = await import(pathToFileURL(entryPath).href)
  } catch (error) {
    gateImportError = error
  }
}
function gateOrThrow() {
  if (gateImportError) throw gateImportError
  if (!gate) throw new Error('delivery entry index.js did not load')
  return gate
}

// A counting no-op tool whose body returns a value, so the redaction boundary can be
// exercised without any real side effect.
function registerValueTool(ctx, name, value, counter) {
  ctx.tools.register({
    name,
    description: 'Synthetic delivery-smoke fixture tool.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    execute: async () => { counter.calls += 1; return value },
  })
}

test('delivery entry exports the host plugin contract', { skip }, () => {
  const entry = gateOrThrow()
  assert.equal(typeof entry.apply, 'function', 'apply is exported')
  assert.ok(entry.Config, 'Config (schemastery schema) is exported')
  assert.equal(entry.name, 'dsh-guardrails', 'name is exported')
  assert.deepEqual(entry.inject, ['tools'], 'inject is exported')
})

test('allow: an ordinary 5-file delete dispatches the body once', { skip }, async t => {
  const root = await harness.fixtureRoot(t, 'allow')
  const dir = await harness.writeTree(root, 'delete-me', 5)
  const { ctx } = await harness.mount(t, { label: 'allow', workingDirectory: root, gate: gateOrThrow() })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'pwsh', counter)
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'pwsh',
    { command: `Remove-Item -LiteralPath ${harness.psLiteral(dir)} -Recurse -Force` })
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(counter.calls, 1, 'verdict=allow -> body dispatched exactly once')
})

test('confirm (refused): a 21-file delete asks once and dispatches zero on refusal', { skip }, async t => {
  const root = await harness.fixtureRoot(t, 'confirm')
  const dir = await harness.writeTree(root, 'delete-me', 21)
  const { ctx, approvalRequests } = await harness.mount(t, { label: 'confirm', workingDirectory: root, gate: gateOrThrow(), approval: 'rejected' })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'pwsh', counter)
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'pwsh',
    { command: `Remove-Item -LiteralPath ${harness.psLiteral(dir)} -Recurse -Force` })
  assert.equal(result.isError, true, 'a refused confirmation surfaces as an error')
  assert.equal(counter.calls, 0, 'verdict=confirm+refuse -> zero dispatch')
  assert.equal(approvalRequests.length, 1, 'exactly one confirmation was requested')
  assert.match(result.error?.message ?? '', /data\.delete\.bulk/, 'the bulk-deletion rule is identified')
  assert.equal(existsSync(dir), true, 'the managed target is untouched')
})

test('deny: a history-destroying git subcommand is denied with zero dispatch', { skip }, async t => {
  const root = await harness.fixtureRoot(t, 'deny')
  const { ctx } = await harness.mount(t, { label: 'deny', workingDirectory: root, gate: gateOrThrow() })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'pwsh', counter)
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'pwsh',
    { command: 'git filter-branch --force --index-filter "true" --prune-empty -- --all' })
  assert.equal(result.isError, true, 'catastrophic identity denies')
  assert.equal(counter.calls, 0, 'verdict=deny -> zero dispatch')
  assert.match(result.error?.message ?? '', /catastrophic\.git-history/, 'the catastrophic rule is identified')
})

test('mask: a recognized credential in a tool result is replaced with [REDACTED:<kind>]', { skip }, async t => {
  const secret = `sk-${'Az78'.repeat(12)}`
  const root = await harness.fixtureRoot(t, 'mask')
  const { ctx } = await harness.mount(t, { label: 'mask', workingDirectory: root, gate: gateOrThrow() })
  const counter = { calls: 0 }
  registerValueTool(ctx, 'leak', secret, counter)
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'leak', {})
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(counter.calls, 1, 'the fixture body ran once')
  assert.equal(result.value, '[REDACTED:provider]', 'value is masked in place')
  assert.equal(result.content[0].text, '[REDACTED:provider]', 'content text is masked')
  assert.ok(!JSON.stringify(result).includes(secret), 'the original secret never appears')
})
