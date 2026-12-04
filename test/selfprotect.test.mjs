// Process-in tests for Issue #9 stage B: minimal self-protection of the
// `plugin_manager` tool vector. Bare Node, synthetic and harmless: a fake Cordis
// context, an injected fake analysis pipeline, and synthetic tool calls. No DSH
// instance is started, no profile is written, no real tool body runs.
//
// Coverage:
//   - pure target/action classification (guardrails identity + weakening matrix)
//   - ① plugin_manager disabling guardrails + human channel → confirm once:
//        allowed-once releases this call; rejected refuses with 0 dispatch
//   - ② no human channel → refuse fail-closed; delegated session → refuse
//   - ③ enabling guardrails → pass, no ask
//   - ④ unrelated plugin disable / remove → pass, no ask
//   - ⑤ list_* read-only actions → pass, no ask
//   - ⑥ non-plugin_manager tools keep their pre-existing pipeline behavior
//   - ⑦ forced / non-configurable: minimal preset + attempts to disable, and
//        alwaysAsk off, still never auto-allow a weakening call

import test from 'node:test'
import assert from 'node:assert/strict'

import { installGate } from '../dist/src/adapter/dsh-gate.js'
import {
  classifyPluginManagerCall,
  isGuardrailsBundle,
  isGuardrailsEntryId,
  isGuardrailsInstallSpec,
} from '../dist/src/adapter/selfprotect.js'
import {
  NONCONFIGURABLE_RULES,
  SELFPROTECT_RULE_ID,
  SELFPROTECT_RULES,
  normalizePolicy,
  renderDecision,
} from '../dist/src/core/decision.js'
import { resolveEffectiveConfig, SELFPROTECT_FORCED_RULES } from '../dist/src/core/presets.js'

// ---------------------------------------------------------------------------
// Minimal fake Cordis context + injected fake pipeline (mirrors target-host).
// ---------------------------------------------------------------------------

function fakeCtx({ services = {}, definitions = {} } = {}) {
  const state = { listeners: [], guards: [], effects: [] }
  const ctx = {
    logger: { warn() {} },
    effect(fn) {
      const disposer = fn()
      state.effects.push(disposer)
      return disposer
    },
    on(event, listener) {
      state.listeners.push({ event, listener })
      return () => {
        const index = state.listeners.findIndex((entry) => entry.event === event && entry.listener === listener)
        if (index >= 0) state.listeners.splice(index, 1)
      }
    },
    tools: {
      guard(fn) {
        state.guards.push(fn)
        return () => {}
      },
      executable(name) {
        return definitions[name]
      },
    },
    get(key) {
      return services[key]
    },
  }
  return { ctx, state }
}

function officialDefinition(name, param) {
  return {
    name,
    execute: async () => ({}),
    ...(param !== undefined
      ? { parameters: { type: 'object', properties: { [param]: { type: 'string' } }, required: [param] } }
      : {}),
  }
}

function fakeDeps({ policy = { askTimeoutMs: 50, alwaysAsk: true }, verdict = { kind: 'allow' } } = {}) {
  const analyzer = {
    analyzeCalls: 0,
    async analyze() { analyzer.analyzeCalls += 1; return { status: 'complete', operations: [], candidates: [], gaps: [] } },
    dispose() {},
  }
  return {
    analyzer,
    collectEvidence(analysis) {
      return { analysisStatus: analysis.status, operations: analysis.operations, candidates: analysis.candidates, gaps: analysis.gaps, inventory: { fingerprint: 'fp-1' } }
    },
    decide() { return verdict },
    renderDecision,
    readPolicy() { return policy },
    isProtectedPath() { return false },
  }
}

function preExecuteOf(state) {
  const entry = state.listeners.find((listener) => listener.event === 'tools/pre-execute')
  assert.ok(entry, 'gate must register tools/pre-execute')
  return entry.listener
}

function guardOf(state) {
  assert.equal(state.guards.length, 1, 'gate must register exactly one monotonic guard')
  return state.guards[0]
}

function exec({ name = 'plugin_manager', args, signal } = {}) {
  const controller = new AbortController()
  return {
    callId: 'call-1',
    rootCallId: 'call-1',
    name,
    arguments: args,
    agent: { session: { id: 'sess-1', header: { cwd: 'E:/ws' } } },
    signal: signal ?? controller.signal,
  }
}

/** Install the gate and return a runner that invokes the pre-execute listener and
 * reports whether the downstream `next()` (dispatch path) was reached. */
function mount(opts = {}) {
  const { ctx, state } = fakeCtx(opts)
  const deps = fakeDeps(opts)
  installGate(ctx, deps)
  const listener = preExecuteOf(state)
  const run = async (execution) => {
    let nexted = false
    const decision = await listener(execution, async () => { nexted = true; return { kind: 'allow' } })
    return { decision, nexted }
  }
  return { ctx, state, deps, listener, run, guard: guardOf(state) }
}

// ---------------------------------------------------------------------------
// Pure classification: guardrails identity
// ---------------------------------------------------------------------------

test('selfprotect: identity helpers recognise guardrails and reject look-alikes', () => {
  assert.equal(isGuardrailsEntryId('guardrails'), true)
  assert.equal(isGuardrailsEntryId(' Guardrails '), true)
  assert.equal(isGuardrailsEntryId('dsh-guardrails'), false)
  assert.equal(isGuardrailsBundle('dsh-guardrails'), true)
  assert.equal(isGuardrailsBundle('DSH-Guardrails'), true)
  assert.equal(isGuardrailsBundle('@scope/dsh-guardrails'), true)
  assert.equal(isGuardrailsBundle('dsh-guardrails-lite'), false)
  assert.equal(isGuardrailsBundle('other-bundle'), false)
  for (const spec of ['dsh-guardrails', 'dsh-guardrails@0.3.0', 'npm:dsh-guardrails@1.0.0', 'npm:@scope/dsh-guardrails@2.0.0', 'github:FengZhiHen1/dsh-guardrails#abc123', 'git+https://example.com/x/dsh-guardrails.git#deadbeef']) {
    assert.equal(isGuardrailsInstallSpec(spec), true, spec)
  }
  for (const spec of ['other-plugin', 'foo@1.0.0', 'github:someone/other-repo', 'github:FengZhiHen1/dsh-guardrails-lite']) {
    assert.equal(isGuardrailsInstallSpec(spec), false, spec)
  }
})

// ---------------------------------------------------------------------------
// Pure classification: weakening matrix
// ---------------------------------------------------------------------------

test('selfprotect: weakening actions targeting guardrails are classified', () => {
  const weakening = [
    [{ action: 'set_plugin', target: 'guardrails', enabled: false }, 'set_plugin'],
    [{ action: 'set_plugin', target: 'dsh-guardrails', enabled: false }, 'set_plugin'],
    [{ action: 'set_bundle', target: 'dsh-guardrails', enabled: false }, 'set_bundle'],
    [{ action: 'remove_bundle', target: 'dsh-guardrails' }, 'remove_bundle'],
    [{ action: 'install_bundle', target: 'dsh-guardrails' }, 'install_bundle'],
    [{ action: 'install_bundle', target: 'dsh-guardrails', enabled: true }, 'install_bundle'],
    [{ action: 'install_bundle', target: 'npm:dsh-guardrails@2.0.0' }, 'install_bundle'],
  ]
  for (const [args, action] of weakening) {
    const hit = classifyPluginManagerCall(args)
    assert.ok(hit, JSON.stringify(args))
    assert.equal(hit.ruleId, SELFPROTECT_RULE_ID)
    assert.equal(hit.action, action)
  }
})

test('selfprotect: non-weakening actions are never classified', () => {
  const benign = [
    { action: 'list_plugins' },
    { action: 'list_bundles' },
    { action: 'list_version_exemptions' },
    { action: 'set_plugin', target: 'guardrails', enabled: true },
    { action: 'set_bundle', target: 'dsh-guardrails', enabled: true },
    { action: 'set_plugin', target: 'some-other-plugin', enabled: false },
    { action: 'set_bundle', target: 'other-bundle', enabled: false },
    { action: 'remove_bundle', target: 'other-bundle' },
    { action: 'install_bundle', target: 'other-plugin@1.0.0' },
    { action: 'set_version_exemption', target: 'dsh-guardrails@1.0.0#0.2.2-rc.2', enabled: true },
    { action: 'set_plugin', target: 'dsh-guardrails-lite', enabled: false },
  ]
  for (const args of benign) {
    assert.equal(classifyPluginManagerCall(args), null, JSON.stringify(args))
  }
  assert.equal(classifyPluginManagerCall(null), null)
  assert.equal(classifyPluginManagerCall('nope'), null)
})

// ---------------------------------------------------------------------------
// ① human channel → confirm once (grant releases this call / deny refuses)
// ---------------------------------------------------------------------------

test('selfprotect ①: allowed-once releases this plugin_manager call exactly once', async () => {
  const requests = []
  const { run, guard, state } = mount({
    services: { approval: { config: { policy: 'ask' }, request: async (options) => { requests.push(options); return 'allowed-once' } } },
  })
  const execution = exec({ args: { action: 'set_plugin', target: 'guardrails', enabled: false } })
  const { decision, nexted } = await run(execution)
  assert.equal(decision.kind, 'allow')
  assert.equal(nexted, true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].toolName, 'plugin_manager')
  // A non-analyzed management call passes the monotonic guard untouched.
  assert.equal(guard(execution), undefined)
  // A second, separate weakening call asks again (never a standing authorization).
  const second = exec({ args: { action: 'remove_bundle', target: 'dsh-guardrails' } })
  const again = await run(second)
  assert.equal(again.decision.kind, 'allow')
  assert.equal(requests.length, 2)
  assert.ok(state.effects.length >= 1)
})

test('selfprotect ①: rejected confirmation refuses with 0 dispatch', async () => {
  const requests = []
  const { run } = mount({
    services: { approval: { config: { policy: 'ask' }, request: async (options) => { requests.push(options); return 'rejected' } } },
  })
  const { decision, nexted } = await run(exec({ args: { action: 'set_bundle', target: 'dsh-guardrails', enabled: false } }))
  assert.equal(decision.kind, 'deny')
  assert.equal(nexted, false)
  assert.equal(requests.length, 1)
  assert.match(decision.reason, /APPROVAL_REJECTED/)
})

// ---------------------------------------------------------------------------
// ② no human channel → fail-closed; delegated → refuse
// ---------------------------------------------------------------------------

test('selfprotect ②: no human channel refuses fail-closed with 0 dispatch', async () => {
  const { run } = mount({ policy: { askTimeoutMs: 50, alwaysAsk: true }, services: {} })
  const { decision, nexted } = await run(exec({ args: { action: 'set_plugin', target: 'guardrails', enabled: false } }))
  assert.equal(decision.kind, 'deny')
  assert.equal(nexted, false)
  assert.match(decision.reason, /APPROVAL_UNAVAILABLE/)
})

test('selfprotect ②: a delegated subagent session cannot ask and is refused', async () => {
  const { run } = mount({
    policy: { askTimeoutMs: 50, alwaysAsk: true },
    services: {
      approval: { config: { policy: 'never' } },
      userQuestions: { ask: async () => { throw Object.assign(new Error('delegated'), { code: 'DELEGATED_CALLER' }) } },
    },
  })
  const { decision, nexted } = await run(exec({ args: { action: 'remove_bundle', target: 'dsh-guardrails' } }))
  assert.equal(decision.kind, 'deny')
  assert.equal(nexted, false)
  assert.match(decision.reason, /APPROVAL_DELEGATED/)
})

// ---------------------------------------------------------------------------
// ③ enabling guardrails → pass; ④ unrelated target → pass; ⑤ list_* → pass
// ---------------------------------------------------------------------------

test('selfprotect ③④⑤: enabling / unrelated / read-only calls pass without any ask', async () => {
  const requests = []
  const { run } = mount({
    services: { approval: { config: { policy: 'ask' }, request: async (options) => { requests.push(options); return 'rejected' } } },
  })
  const passCases = [
    { action: 'set_plugin', target: 'guardrails', enabled: true },
    { action: 'set_bundle', target: 'dsh-guardrails', enabled: true },
    { action: 'set_plugin', target: 'other', enabled: false },
    { action: 'set_bundle', target: 'other', enabled: false },
    { action: 'remove_bundle', target: 'other' },
    { action: 'list_plugins' },
    { action: 'list_bundles' },
    { action: 'list_version_exemptions' },
  ]
  for (const args of passCases) {
    const { decision, nexted } = await run(exec({ args }))
    assert.equal(decision.kind, 'allow', JSON.stringify(args))
    assert.equal(nexted, true, JSON.stringify(args))
  }
  assert.equal(requests.length, 0, 'no confirmation is asked for non-weakening calls')
})

// ---------------------------------------------------------------------------
// ⑥ non-plugin_manager tools keep the existing pipeline behavior
// ---------------------------------------------------------------------------

test('selfprotect ⑥: a non-plugin_manager tool is unaffected (analysis pipeline intact)', async () => {
  // Allow path: the analysis pipeline runs and dispatch is reached.
  const allow = mount({
    definitions: { pwsh: officialDefinition('pwsh', 'command') },
    verdict: { kind: 'allow' },
  })
  const allowed = await allow.run(exec({ name: 'pwsh', args: { command: 'Get-Content ./a' } }))
  assert.equal(allowed.decision.kind, 'allow')
  assert.equal(allowed.nexted, true)
  assert.equal(allow.deps.analyzer.analyzeCalls, 1) // the analysis pipeline actually ran
  // Deny path: the same pipeline still refuses a catastrophic call with 0 dispatch.
  const deny = mount({
    definitions: { pwsh: officialDefinition('pwsh', 'command') },
    verdict: { kind: 'deny', ruleId: 'catastrophic.device', reason: 'catastrophic device identity' },
  })
  const denied = await deny.run(exec({ name: 'pwsh', args: { command: 'dd if=/dev/zero of=/dev/sda' } }))
  assert.equal(denied.decision.kind, 'deny')
  assert.equal(denied.nexted, false)
  assert.match(denied.decision.reason, /DENY catastrophic\.device/)
})

// ---------------------------------------------------------------------------
// ⑦ forced / non-configurable: minimal preset + disable attempts still protect
// ---------------------------------------------------------------------------

test('selfprotect ⑦: the rule is non-configurable in the policy model', () => {
  assert.equal(SELFPROTECT_RULES.has(SELFPROTECT_RULE_ID), true)
  assert.equal(NONCONFIGURABLE_RULES.has(SELFPROTECT_RULE_ID), true)
  assert.equal(SELFPROTECT_FORCED_RULES.includes(SELFPROTECT_RULE_ID), true)

  // A profile cannot disable it via rules.<id>, nor carry it in allowOnce, nor
  // loosen tightenOnly. Profile mode rejects the whole allowOnce key.
  const policy = normalizePolicy({
    rules: { [SELFPROTECT_RULE_ID]: { enabled: false } },
    allowOnce: [SELFPROTECT_RULE_ID],
    tightenOnly: false,
  })
  const codes = policy.configIssues.map((issue) => issue.code)
  assert.ok(codes.includes('rule-override-not-configurable'))
  assert.ok(codes.includes('allow-once-not-profile-key'))
  assert.ok(codes.includes('tighten-only-false-rejected'))
  assert.equal(Object.hasOwn(policy.rules, SELFPROTECT_RULE_ID), false)
  assert.equal(policy.allowOnce.includes(SELFPROTECT_RULE_ID), false)

  // Even under call-scoped sanitization a per-call allowOnce cannot waive it.
  const callScoped = normalizePolicy({ allowOnce: [SELFPROTECT_RULE_ID] }, { callScoped: true })
  assert.ok(callScoped.configIssues.some((issue) => issue.code === 'allow-once-not-configurable'))
  assert.equal(callScoped.allowOnce.includes(SELFPROTECT_RULE_ID), false)

  // Even a preset "minimal" plus a disable attempt keeps it in the forced set.
  const effective = resolveEffectiveConfig({
    preset: 'minimal',
    rules: { [SELFPROTECT_RULE_ID]: { enabled: false } },
  })
  assert.ok(effective.diagnostics.some((issue) => issue.code === 'rule-override-not-configurable'))
})

test('selfprotect ⑦: minimal preset + alwaysAsk off still never auto-allows', async () => {
  const policy = resolveEffectiveConfig({
    preset: 'minimal',
    rules: { [SELFPROTECT_RULE_ID]: { enabled: false } },
    alwaysAsk: false,
  }).policy
  // No human channel and ask disabled: a weakening call is refused, never allowed.
  const { run } = mount({ policy, services: {} })
  const { decision, nexted } = await run(exec({ args: { action: 'set_plugin', target: 'guardrails', enabled: false } }))
  assert.equal(decision.kind, 'deny')
  assert.equal(nexted, false)
  assert.match(decision.reason, /APPROVAL_POLICY_NEVER/)
})
