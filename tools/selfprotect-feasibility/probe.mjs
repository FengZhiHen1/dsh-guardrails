// Self-protection feasibility probe (Issue #9 phase A) — read-only, in-process.
//
// This is a manual reproduction aid for docs/verification/2026-12-04-selfprotect-feasibility.md.
// It is NOT part of the test suite (tools/ is excluded from `pnpm test`, lint and
// format). It starts no DSH instance, writes no profile, and touches only managed
// mkdtemp fixtures that it removes at exit. Run it with DSH_RUNTIME_PATH pointing at
// the installed DSH runtime package.json:
//
//   $env:DSH_RUNTIME_PATH = '<launcher>/versions/0.2.2-rc.2/node_modules/@deepseek-ai/dsh/package.json'
//   node tools/selfprotect-feasibility/probe.mjs
//
// E1: tools/pre-execute carries the ToolExecution fields (name, callId, arguments, agent).
// E2: fs/write-intent fires with actor === the ToolExecution and a throwing listener blocks
//     the write; a non-ctx.fs direct write (the shell black box) emits no intent.
// E6: the real ApprovalService returns one closed outcome string with no user identity.
// E8: approveEscalation returns immediately (no approval call) when requestedMode === effectiveMode.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, realpathSync, statSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const anchor = process.env.DSH_RUNTIME_PATH
if (!anchor) {
  console.log('SKIP: set DSH_RUNTIME_PATH to the installed DSH runtime package.json')
  process.exit(0)
}

/** Resolve a require anchored inside the runtime's real package tree. */
function anchorRequire(value) {
  const candidates = []
  try {
    if (statSync(value).isFile()) candidates.push(value)
  } catch {
    // Not a file path; try the directory shapes below.
  }
  candidates.push(
    join(value, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    join(value, 'package.json'),
  )
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      return createRequire(realpathSync(candidate))
    } catch {
      // Try the next candidate shape.
    }
  }
  throw new Error(`DSH_RUNTIME_PATH is not a usable runtime anchor: ${value}`)
}

const req = anchorRequire(anchor)
const load = async (name) => import(pathToFileURL(req.resolve(name)).href)

const harness = await import(new URL('../../test/fixtures/target-runtime/runtime-harness.mjs', import.meta.url).href)
if (!harness.runtime) {
  console.log(`SKIP: runtime packages unavailable: ${harness.runtimeSkipReason}`)
  process.exit(0)
}

const results = []
const record = (id, detail) => {
  results.push({ id, detail })
  console.log(`PASS ${id}: ${detail}`)
}

// A minimal node:test-like `t` so the harness can register its disposers.
const afters = []
const t = { after: (fn) => afters.push(fn) }

async function e1ToolExecutionFields() {
  const { ctx, root } = await harness.mount(t, { label: 'e1' })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'read', counter)
  const { log } = harness.observePreExecute(ctx)
  const { agent, session } = harness.makeAgent(root, ctx)
  const res = await harness.runTool(ctx, agent, 'read', { file_path: join(root, 'missing.txt') })
  const execution = log[0]?.execution
  assert.ok(execution, 'tools/pre-execute observed the call')
  assert.equal(execution.name, 'read')
  assert.equal(typeof execution.callId, 'string')
  assert.equal(typeof execution.arguments, 'object')
  assert.ok(execution.agent, 'execution.agent is present')
  const agentSessionId = execution.agent.session?.id ?? execution.agent.id
  assert.equal(agentSessionId, session.id, 'agent identity is the SessionId')
  assert.equal(execution.parent, undefined, 'a root call has no parent token')
  assert.equal(typeof execution.rootCallId, 'string')
  assert.equal(res.isError, false)
  record('E1', `name=read callId=string arguments=object agent.sessionId=${agentSessionId} parent=undefined rootCallId=string`)
}

async function mountWriteTool() {
  const { ctx, root } = await harness.mount(t, { label: 'e2' })
  const toolFs = await harness.loadRuntimePackage('@deepseek-ai/dsh-tool-fs')
  await ctx.plugin(
    { name: toolFs.name, inject: toolFs.inject, apply: toolFs.apply, Config: toolFs.Config },
    {
      read: false,
      readImage: false,
      write: true,
      edit: false,
      applyPatch: false,
      readLimit: 2000,
      readMaxLineLength: 2000,
      readMaxBytes: 51200,
      readStreamMinSize: 10485760,
    },
  )
  return { ctx, root }
}

async function e2FsWriteIntent() {
  // E2a: an intent fires and its actor is the write ToolExecution; the write is allowed.
  const a = await mountWriteTool()
  const intents = []
  a.ctx.on('fs/write-intent', (target, actor, next) => {
    intents.push({ target, actor })
    return next()
  })
  const agentA = harness.makeAgent(a.root, a.ctx).agent
  const targetA = join(a.root, 'e2a.txt')
  const resA = await harness.runTool(a.ctx, agentA, 'write', { file_path: targetA, content: 'hello' })
  assert.equal(intents.length, 1, 'fs/write-intent fired once')
  assert.equal(intents[0].actor?.name, 'write', 'actor is the write ToolExecution')
  assert.ok(intents[0].actor?.agent, 'actor carries the calling agent')
  assert.equal(resA.isError, false)
  assert.equal(readFileSync(targetA, 'utf8'), 'hello')

  // E2b: a throwing listener rejects the write before it lands.
  const b = await mountWriteTool()
  b.ctx.on('fs/write-intent', () => {
    throw new Error('policy denied: selfprotect probe')
  })
  const agentB = harness.makeAgent(b.root, b.ctx).agent
  const targetB = join(b.root, 'e2b.txt')
  const resB = await harness.runTool(b.ctx, agentB, 'write', { file_path: targetB, content: 'hello' })
  assert.equal(resB.isError, true, 'a throwing fs/write-intent listener blocks the write')
  assert.equal(existsSync(targetB), false, 'the blocked write never landed')

  // E2c: a direct node fs write (stand-in for the shell black box) emits no intent.
  const c = await harness.mount(t, { label: 'e2c' })
  const direct = []
  c.ctx.on('fs/write-intent', (target, actor, next) => {
    direct.push(target)
    return next()
  })
  c.ctx.tools.register({
    name: 'shellish',
    description: 'direct node fs write standing in for a shell command',
    parameters: {
      type: 'object',
      properties: { file_path: { type: 'string' }, content: { type: 'string' } },
      required: ['file_path', 'content'],
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async (args) => {
      writeFileSync(args.file_path, args.content)
      return 'wrote'
    },
  })
  const agentC = harness.makeAgent(c.root, c.ctx).agent
  const targetC = join(c.root, 'e2c.txt')
  const resC = await harness.runTool(c.ctx, agentC, 'shellish', { file_path: targetC, content: 'x' })
  assert.equal(resC.isError, false)
  assert.equal(direct.length, 0, 'a non-ctx.fs direct write emits no fs/write-intent (shell gap)')
  assert.equal(existsSync(targetC), true)

  record('E2', `write-intent actor=exec; throwing listener blocks (isError=true, file absent); direct node-fs write emits 0 intents (shell black box)`)
}

async function e6ApprovalOutcome() {
  const { ctx } = await harness.mount(t, { label: 'e6', approval: 'real-never' })
  const session = harness.realSession('e6-session')
  const agent = { session, ctx }
  const outcome = await ctx.approval.request({ agent, toolName: 'plugin_manager', reason: 'probe escalation' })
  assert.equal(typeof outcome, 'string', 'ApprovalOutcome is a primitive enum string')
  assert.ok(['allowed-once', 'rejected', 'cancelled', 'unavailable'].includes(outcome), `closed set: ${outcome}`)
  record('E6', `real ApprovalService (policy=never) returned outcome=${JSON.stringify(outcome)}; no user identity in the return value`)
}

async function e8EscalationShortCircuit() {
  const sandbox = await load('@deepseek-ai/dsh-sandbox')
  assert.equal(typeof sandbox.approveEscalation, 'function')

  const makeApprover = (outcome) => {
    const calls = { count: 0 }
    const approver = {
      request: async (request) => {
        calls.count += 1
        calls.lastReason = request.reason
        return outcome
      },
    }
    return { approver, calls }
  }

  // requestedMode === effectiveMode -> returns immediately, no approval call.
  const same = makeApprover('allowed-once')
  const granted = await sandbox.approveEscalation(
    { requestedMode: 'danger-full-access', effectiveMode: 'danger-full-access', justification: 'probe', subject: 'probe' },
    { approver: same.approver, agent: { id: 'agent' }, callId: 'call', toolName: 'plugin_manager' },
  )
  assert.equal(granted, 'danger-full-access')
  assert.equal(same.calls.count, 0, 'equal modes short-circuit without asking for approval')

  // Strictly wider mode -> approval is requested once.
  const wider = makeApprover('allowed-once')
  const grantedWide = await sandbox.approveEscalation(
    { requestedMode: 'danger-full-access', effectiveMode: 'workspace-write', justification: 'probe', subject: 'probe' },
    { approver: wider.approver, agent: { id: 'agent' }, callId: 'call', toolName: 'plugin_manager' },
  )
  assert.equal(grantedWide, 'danger-full-access')
  assert.equal(wider.calls.count, 1, 'a strictly wider mode asks for approval once')

  // A rejected approval throws before execution.
  await assert.rejects(
    sandbox.approveEscalation(
      { requestedMode: 'danger-full-access', effectiveMode: 'workspace-write', justification: 'probe', subject: 'probe' },
      { approver: makeApprover('rejected').approver, agent: { id: 'agent' }, callId: 'call', toolName: 'plugin_manager' },
    ),
    (error) => error.code === 'SANDBOX_ESCALATION_REJECTED',
  )

  record(
    'E8',
    'approveEscalation: mode==effectiveMode returns without calling the approver (0 calls); strictly wider mode asks once; rejected throws SANDBOX_ESCALATION_REJECTED',
  )
}

try {
  await e1ToolExecutionFields()
  await e2FsWriteIntent()
  await e6ApprovalOutcome()
  await e8EscalationShortCircuit()
  console.log(`\nALL PASS (${results.length} groups).`)
} finally {
  for (const fn of afters.reverse()) {
    try {
      await fn()
    } catch {
      // Fixture cleanup is best effort.
    }
  }
}
