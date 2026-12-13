// Issue #9 阶段 B 的进程内测试：对
// `plugin_manager` 工具向量的最小自我保护。裸 Node、合成且无害：伪造的 Cordis
// 上下文、注入的伪造分析管道，以及合成工具调用。不启动 DSH
// 实例、不写 profile、不运行真实工具主体。
//
// 覆盖：
//   - 纯目标/动作分类（guardrails 身份 + 弱化矩阵）
//   - ① plugin_manager 禁用 guardrails + 人工通道 → 确认一次：
//        允许一次即放行本次调用；拒绝则以 0 派发拒绝
//   - ② 无人工通道 → 失败关闭式拒绝；委派会话 → 拒绝
//   - ③ 启用 guardrails → 通过，不询问
//   - ④ 无关插件禁用/移除 → 通过，不询问
//   - ⑤ list_* 只读动作 → 通过，不询问
//   - ⑥ 非 plugin_manager 工具保持其既有管道行为
//   - ⑦ 强制/不可配置：minimal 预设 + 尝试禁用，并且
//        alwaysAsk 关闭，仍绝不自动放行弱化调用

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
// 最小伪造 Cordis 上下文 + 注入的伪造管道（镜像 target-host）。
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
    readEffectiveConfig() { return { policy, domainPacks: [] } },
    isProtectedPath() { return false },
  }
}

function preExecuteOf(state) {
  const entry = state.listeners.find((listener) => listener.event === 'tools/pre-execute')
  assert.ok(entry, '门禁必须注册 tools/pre-execute')
  return entry.listener
}

function guardOf(state) {
  assert.equal(state.guards.length, 1, '门禁必须恰好注册一个单调守卫')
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
// 纯分类：guardrails 身份
// ---------------------------------------------------------------------------

test('selfprotect：身份辅助函数识别 guardrails 并拒绝仿冒者', () => {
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
// 纯分类：弱化矩阵
// ---------------------------------------------------------------------------

test('selfprotect：针对 guardrails 的弱化动作被分类', () => {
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

test('selfprotect：非弱化动作从不被分类', () => {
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
// ① 人工通道 → 确认一次（授予放行本次调用 / 拒绝则拒绝）
// ---------------------------------------------------------------------------

test('selfprotect ①：允许一次恰好放行本次 plugin_manager 调用', async () => {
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
  // 未被分析的管理调用原样通过单调守卫。
  assert.equal(guard(execution), undefined)
  // 第二次、独立的弱化调用会再次询问（绝不成为长期授权）。
  const second = exec({ args: { action: 'remove_bundle', target: 'dsh-guardrails' } })
  const again = await run(second)
  assert.equal(again.decision.kind, 'allow')
  assert.equal(requests.length, 2)
  assert.ok(state.effects.length >= 1)
})

test('selfprotect：有效配置快照无效时自保护失败关闭（拒绝，不放行）', async () => {
  const { ctx, state } = fakeCtx({
    services: { approval: { config: { policy: 'ask' }, request: async () => 'allowed-once' } },
  })
  installGate(ctx, {
    analyzer: {
      async analyze() {
        return { status: 'complete', operations: [], candidates: [], gaps: [] }
      },
      dispose() {},
    },
    collectEvidence(analysis) {
      return { analysis, inventory: { fingerprint: 'fp-1' } }
    },
    decide() {
      return { kind: 'allow' }
    },
    renderDecision,
    // 无效快照：domainPacks 非字符串数组。自保护需读策略，应失败关闭而非放行。
    readEffectiveConfig: () => ({ policy: { askTimeoutMs: 50, alwaysAsk: true }, domainPacks: 'not-an-array' }),
    isProtectedPath: () => false,
  })
  let nexted = false
  const decision = await preExecuteOf(state)(
    exec({ args: { action: 'set_plugin', target: 'guardrails', enabled: false } }),
    async () => {
      nexted = true
      return { kind: 'allow' }
    },
  )
  assert.equal(decision.kind, 'deny', '无效快照下自保护必须拒绝')
  assert.equal(nexted, false, '无效快照下绝不放行弱化调用')
})

test('selfprotect ①：被拒绝的确认以 0 派发拒绝', async () => {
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
// ② 无人工通道 → 失败关闭；委派 → 拒绝
// ---------------------------------------------------------------------------

test('selfprotect ②：无人工通道以 0 派发失败关闭式拒绝', async () => {
  const { run } = mount({ policy: { askTimeoutMs: 50, alwaysAsk: true }, services: {} })
  const { decision, nexted } = await run(exec({ args: { action: 'set_plugin', target: 'guardrails', enabled: false } }))
  assert.equal(decision.kind, 'deny')
  assert.equal(nexted, false)
  assert.match(decision.reason, /APPROVAL_UNAVAILABLE/)
})

test('selfprotect ②：被委派的子代理会话无法询问并被拒绝', async () => {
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
// ③ 启用 guardrails → 通过；④ 无关目标 → 通过；⑤ list_* → 通过
// ---------------------------------------------------------------------------

test('selfprotect ③④⑤：启用/无关/只读调用一律通过，无需任何询问', async () => {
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
  assert.equal(requests.length, 0, '非弱化调用不请求确认')
})

// ---------------------------------------------------------------------------
// ⑥ 非 plugin_manager 工具保持现有管道行为
// ---------------------------------------------------------------------------

test('selfprotect ⑥：非 plugin_manager 工具不受影响（分析管道完好）', async () => {
  // 放行路径：分析管道运行且到达派发。
  const allow = mount({
    definitions: { pwsh: officialDefinition('pwsh', 'command') },
    verdict: { kind: 'allow' },
  })
  const allowed = await allow.run(exec({ name: 'pwsh', args: { command: 'Get-Content ./a' } }))
  assert.equal(allowed.decision.kind, 'allow')
  assert.equal(allowed.nexted, true)
  assert.equal(allow.deps.analyzer.analyzeCalls, 1) // 分析管道确实运行了
  // 拒绝路径：同一管道仍以 0 派发拒绝灾难性调用。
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
// ⑦ 强制/不可配置：minimal 预设 + 禁用尝试仍保护
// ---------------------------------------------------------------------------

test('selfprotect ⑦：该规则在策略模型中不可配置', () => {
  assert.equal(SELFPROTECT_RULES.has(SELFPROTECT_RULE_ID), true)
  assert.equal(NONCONFIGURABLE_RULES.has(SELFPROTECT_RULE_ID), true)
  assert.equal(SELFPROTECT_FORCED_RULES.includes(SELFPROTECT_RULE_ID), true)

  // Profile 无法通过 rules.<id> 禁用它，也无法将其纳入 allowOnce，更无法
  // 放宽 tightenOnly。Profile 模式会拒绝整个 allowOnce 键。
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

  // 即便在调用级清洗下，逐调用 allowOnce 也不能豁免它。
  const callScoped = normalizePolicy({ allowOnce: [SELFPROTECT_RULE_ID] }, { callScoped: true })
  assert.ok(callScoped.configIssues.some((issue) => issue.code === 'allow-once-not-configurable'))
  assert.equal(callScoped.allowOnce.includes(SELFPROTECT_RULE_ID), false)

  // 即便预设 "minimal" 加禁用尝试，它仍留在强制集内。
  const effective = resolveEffectiveConfig({
    preset: 'minimal',
    rules: { [SELFPROTECT_RULE_ID]: { enabled: false } },
  })
  assert.ok(effective.diagnostics.some((issue) => issue.code === 'rule-override-not-configurable'))
})

test('selfprotect ⑦：minimal 预设 + alwaysAsk 关闭仍绝不自动放行', async () => {
  const policy = resolveEffectiveConfig({
    preset: 'minimal',
    rules: { [SELFPROTECT_RULE_ID]: { enabled: false } },
    alwaysAsk: false,
  }).policy
  // 无人工通道且询问关闭：弱化调用被拒绝，绝不放行。
  const { run } = mount({ policy, services: {} })
  const { decision, nexted } = await run(exec({ args: { action: 'set_plugin', target: 'guardrails', enabled: false } }))
  assert.equal(decision.kind, 'deny')
  assert.equal(nexted, false)
  assert.match(decision.reason, /APPROVAL_POLICY_NEVER/)
})
