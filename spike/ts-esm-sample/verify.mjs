// Feasibility check for Issue #2 question 1. Run after build.mjs:
//   node --test spike/ts-esm-sample/verify.mjs
// Part 1 proves the compiled output is a loadable ESM module with the expected exports.
// Part 2 mounts the COMPILED dist entry into the real DSH 0.2.2-rc.2 runtime through the
// shared runtime harness (no DSH instance is started, no profile is written) and proves
// the plugin activates and answers through its probe tool.
//
// DSH_RUNTIME_PATH must point at the installed runtime (see test/fixtures/target-runtime/README.md).
// Without it Part 2 skips with an explicit reason; a skip is never a pass.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as harness from '../../test/fixtures/target-runtime/runtime-harness.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const entry = join(here, 'dist', 'sample-plugin.js')
const entryUrl = pathToFileURL(entry).href

test('compiled TS output imports as ESM with the expected exports', async () => {
  const mod = await import(entryUrl)
  assert.equal(mod.name, 'ts-esm-sample')
  assert.equal(typeof mod.apply, 'function')
  assert.ok(mod.Config, 'the schemastery Config export exists')
  assert.deepEqual(mod.inject, ['tools'])
  assert.equal(mod.readResource(), 'guardrails-ts-sample-resource', 'the copied resource resolves through import.meta.url')
})

test('compiled TS plugin activates in the real DSH runtime and its probe tool runs', { skip: harness.runtimeSkipReason }, async (t) => {
  const mod = await import(entryUrl)
  const before = mod.state.activations
  const { ctx, root } = await harness.mount(t, { gate: mod, config: { greeting: 'ts-sample-active' }, label: 'ts-esm' })
  assert.equal(mod.state.activations, before + 1, 'apply() ran exactly once when mounted')
  const agent = harness.makeAgent(root, ctx).agent
  const result = await harness.runTool(ctx, agent, 'ts_esm_sample_probe', {})
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(mod.state.executions, 1, 'the probe tool body dispatched exactly once')
  assert.equal(mod.state.lastOutput, 'ts-sample-active | resource=guardrails-ts-sample-resource')
})
