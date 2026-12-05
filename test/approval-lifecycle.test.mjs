// 调用级授权生命周期的状态迁移测试（#15）。
//
// 这些用例以裸 Node 针对注入的伪造适配器运行，只观察门禁对外契约：一次调用的
// 直接放行/批准/拒绝/取消/超时/迟到/重复消费/证据变化/配置变化/重新确认/卸载/下游拒绝，
// 以及缺失有效配置依赖的安装期告警。用可控时钟与注入依赖减少对真实时间的依赖。

import test from 'node:test'
import assert from 'node:assert/strict'

import { installGate } from '../dist/src/adapter/dsh-gate.js'

// ---------------------------------------------------------------------------
// 最小伪造 Cordis 上下文与管道
// ---------------------------------------------------------------------------

function fakeCtx({ services = {}, definitions = {} } = {}) {
  const state = { effects: [], guards: [], listeners: [], warnings: [] }
  services.fs = services.fs ?? {
    async resolve(target, options) {
      return { resolved: target, cwd: options?.cwd }
    },
    async stat(target) {
      return { target }
    },
  }
  const ctx = {
    logger: { warn: (message) => state.warnings.push(message) },
    fs: services.fs,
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
        return () => {
          const index = state.guards.indexOf(fn)
          if (index >= 0) state.guards.splice(index, 1)
        }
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

function bashDefinition() {
  return {
    name: 'bash',
    execute: async () => ({}),
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  }
}

function execution({ name = 'bash', args = { command: 'x' }, signal, agent } = {}) {
  return {
    callId: 'call-1',
    rootCallId: 'call-1',
    name,
    arguments: args,
    agent: agent ?? { session: { header: { cwd: 'E:/ws' } } },
    signal: signal ?? new AbortController().signal,
  }
}

function preExecuteOf(state) {
  const entry = state.listeners.find((listener) => listener.event === 'tools/pre-execute')
  assert.ok(entry, '门禁必须注册 tools/pre-execute')
  return entry.listener
}

function postExecuteOf(state) {
  const entry = state.listeners.find((listener) => listener.event === 'tools/post-execute')
  assert.ok(entry, '门禁必须注册 tools/post-execute')
  return entry.listener
}

function guardOf(state) {
  assert.equal(state.guards.length, 1, '门禁必须恰好注册一个单调守卫')
  return state.guards[0]
}

/** 审批缝隙替身：request 依次消费 outcomes；函数型 outcome 可自定义时序。 */
function approvalService(outcomes, log = []) {
  return {
    request(request) {
      log.push(request)
      const next = outcomes.shift()
      if (next instanceof Error) throw next
      if (typeof next === 'function') return next(request)
      return Promise.resolve(next ?? 'rejected')
    },
  }
}

const CONFIRM = {
  kind: 'confirm',
  ruleId: 'data.delete.bulk',
  scope: { count: 1, countKind: 'exact', files: ['./build'], directories: ['./build'], roots: ['./build'] },
}

/** 可配置的伪造管道；policies 按读取次序取值，verdicts 按判定次序取值。 */
function makeDeps({
  analyses = [{ status: 'complete', operations: [] }],
  verdicts = [{ kind: 'allow' }],
  fingerprints = ['fp-1'],
  policies = [{ askTimeoutMs: 120000 }],
  readEffectiveConfig,
  now,
} = {}) {
  const analyzer = {
    analyzeCalls: 0,
    analyze() {
      const index = analyzer.analyzeCalls
      analyzer.analyzeCalls += 1
      return Promise.resolve(analyses[Math.min(index, analyses.length - 1)])
    },
    dispose() {},
  }
  let collect = 0
  let decided = 0
  let policyRead = 0
  const deps = {
    analyzer,
    collectEvidenceCalls: [],
    collectEvidence(analysis, options) {
      deps.collectEvidenceCalls.push({ analysis, options })
      const fingerprint = fingerprints[Math.min(collect, fingerprints.length - 1)]
      collect += 1
      return { analysis, options, inventory: { fingerprint } }
    },
    decideCalls: [],
    decide(evidence, policy) {
      deps.decideCalls.push({ evidence, policy })
      const verdict = verdicts[Math.min(decided, verdicts.length - 1)]
      decided += 1
      return verdict
    },
    renderDecision: (verdict) => `[GUARDRAILS] ${String(verdict.kind).toUpperCase()} ${verdict.ruleId ?? ''}\n${verdict.reason ?? ''}`.trim(),
    readPolicyCalls: 0,
    readPolicy() {
      deps.readPolicyCalls = policyRead += 1
      return policies[Math.min(policyRead - 1, policies.length - 1)]
    },
    isProtectedPath() {
      return false
    },
  }
  if (readEffectiveConfig) deps.readEffectiveConfig = readEffectiveConfig
  if (now) deps.now = now
  return deps
}

function mount({ services = {}, definitions = { bash: bashDefinition() }, deps } = {}) {
  const { ctx, state } = fakeCtx({ services, definitions })
  installGate(ctx, deps)
  return { ctx, state, pre: preExecuteOf(state), post: postExecuteOf(state), guard: guardOf(state) }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// 直接放行与重复消费
// ---------------------------------------------------------------------------

test('生命周期：直接放行不询问，且一次性决策只被消费一次', async () => {
  const approval = { calls: 0, request() { approval.calls += 1; return Promise.resolve('allowed-once') } }
  const deps = makeDeps({ verdicts: [{ kind: 'allow' }] })
  const { state, pre, guard } = mount({ services: { approval }, deps })
  const exec = execution()
  const decision = await pre(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  assert.equal(approval.calls, 0, '直接放行不需要审批')
  assert.equal(guard(exec), undefined, '第一次派发放行')
  assert.match(guard(exec).reason, /ANALYSIS_MISSING/, '重复派发尝试被有界拒绝')
})

// ---------------------------------------------------------------------------
// 批准：一次性授予 + 通知只注入一次
// ---------------------------------------------------------------------------

test('生命周期：批准一次性授予放行，post-execute 通知只注入一次', async () => {
  const deps = makeDeps({ verdicts: [CONFIRM] })
  const { state, pre, post, guard } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  const exec = execution()
  const decision = await pre(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  assert.equal(guard(exec), undefined)

  const merged = await post(exec, { isError: false, content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(merged.additionalContexts.length, 1, '确认后恰好一条通知')
  assert.match(merged.additionalContexts[0].content[0].text, /Approved once for this call/)
  const again = await post(exec, { isError: false, content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(again.additionalContexts, undefined, '同一执行的通知只注入一次')
})

// ---------------------------------------------------------------------------
// 拒绝 / 取消 / 超时 / 迟到
// ---------------------------------------------------------------------------

test('生命周期：拒绝以 0 派发收尾且不产生通知', async () => {
  const deps = makeDeps({ verdicts: [CONFIRM] })
  const { pre, post } = mount({ services: { approval: approvalService(['rejected']) }, deps })
  const exec = execution()
  const decision = await pre(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_REJECTED/)
  const merged = await post(exec, { isError: true, content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(merged.additionalContexts, undefined)
})

test('生命周期：取消映射到 APPROVAL_CANCELLED', async () => {
  const deps = makeDeps({ verdicts: [CONFIRM] })
  const { pre } = mount({ services: { approval: approvalService(['cancelled']) }, deps })
  const decision = await pre(execution(), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_CANCELLED/)
})

test('生命周期：等待超时映射到 APPROVAL_TIMEOUT', async () => {
  const deps = makeDeps({ verdicts: [CONFIRM], policies: [{ askTimeoutMs: 20 }] })
  const { pre } = mount({ services: { approval: approvalService([() => new Promise(() => {})]) }, deps })
  const decision = await pre(execution(), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_TIMEOUT/)
})

test('生命周期：超时后迟到的 allowed-once 绝不重新激活或派发', async () => {
  const deps = makeDeps({ verdicts: [CONFIRM], policies: [{ askTimeoutMs: 20 }] })
  const late = () => new Promise((resolve) => setTimeout(() => resolve('allowed-once'), 120))
  const { pre, guard } = mount({ services: { approval: approvalService([late]) }, deps })
  const exec = execution()
  const decision = await pre(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_TIMEOUT/)
  await sleep(150) // 让迟到结果落定
  // 迟到的授予绝不改写该调用已记录的拒绝；最终守卫仍拒绝，且只在首次消费时给出同一原因。
  assert.match(guard(exec).reason, /APPROVAL_TIMEOUT/, '迟到的授予不产生放行决策')
  assert.match(guard(exec).reason, /ANALYSIS_MISSING/, '已拒绝的决策同样只被消费一次')
})

// ---------------------------------------------------------------------------
// 证据变化 / 配置变化
// ---------------------------------------------------------------------------

test('生命周期：证据版本变化使复查拒绝（GUARD_SCOPE_CHANGED）', async () => {
  const deps = makeDeps({ verdicts: [CONFIRM, { kind: 'allow' }], fingerprints: ['fp-1', 'fp-2'] })
  const { pre } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  const decision = await pre(execution(), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /GUARD_SCOPE_CHANGED/)
})

test('生命周期：复查读取最新有效配置（readEffectiveConfig 调用两次）', async () => {
  const snapshots = [
    { policy: { askTimeoutMs: 120000 }, domainPacks: [] },
    { policy: { askTimeoutMs: 120000 }, domainPacks: ['native.pulumi'] },
  ]
  let reads = 0
  const deps = makeDeps({
    verdicts: [CONFIRM, { kind: 'allow' }],
    readEffectiveConfig() {
      const snapshot = snapshots[Math.min(reads, snapshots.length - 1)]
      reads += 1
      return snapshot
    },
  })
  const { pre } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  const decision = await pre(execution(), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  assert.equal(reads, 2, '审批前读一次、复查再读一次最新配置')
})

// ---------------------------------------------------------------------------
// 重新确认 + M1：再询问预算取复查时最新配置
// ---------------------------------------------------------------------------

test('M1：再询问等待预算取复查时最新配置，而非首次配置', async () => {
  // 首次配置预算极小（40ms）；复查时配置把上限提高到 60s。再询问的应答在 200ms 后到达：
  // 旧实现用首次预算算出约 40ms 剩余而超时拒绝，新实现用最新预算等待并放行。
  const deps = makeDeps({
    verdicts: [CONFIRM, { kind: 'confirm', ruleId: 'credential.file.read', scope: { files: ['s'] } }],
    policies: [{ askTimeoutMs: 40 }, { askTimeoutMs: 60000 }],
  })
  const second = () => new Promise((resolve) => setTimeout(() => resolve('allowed-once'), 200))
  const { pre } = mount({ services: { approval: approvalService(['allowed-once', second]) }, deps })
  const decision = await pre(execution(), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  assert.equal(deps.decideCalls.length, 3, '首次判定 + 两轮复查')
})

test('生命周期：再确认在最新预算内重新询问并在第二次授予后放行', async () => {
  const log = []
  const deps = makeDeps({
    verdicts: [CONFIRM, { kind: 'confirm', ruleId: 'credential.file.read', scope: { files: ['s'] } }],
  })
  const { pre } = mount({ services: { approval: approvalService(['allowed-once', 'allowed-once'], log) }, deps })
  const decision = await pre(execution(), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  assert.equal(log.length, 2, '恰好两次询问')
  assert.match(log[1].reason, /credential\.file\.read/, '第二次询问针对新范围')
})

// ---------------------------------------------------------------------------
// 卸载 / 下游拒绝
// ---------------------------------------------------------------------------

test('生命周期：审批等待期间卸载以取消收尾，绝不派发', async () => {
  const deps = makeDeps({ verdicts: [CONFIRM], policies: [{ askTimeoutMs: 60000 }] })
  const { state, pre } = mount({ services: { approval: approvalService([() => new Promise(() => {})]) }, deps })
  const pending = pre(execution(), async () => ({ kind: 'allow' }))
  await sleep(10)
  state.effects.forEach((disposer) => disposer()) // 卸载插件 → 中止生命周期
  const decision = await pending
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_CANCELLED/)
})

test('生命周期：下游 block 判定不产生确认通知', async () => {
  const deps = makeDeps({ verdicts: [CONFIRM] })
  const { pre, post } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  const exec = execution()
  await pre(exec, async () => ({ kind: 'allow' }))
  const merged = await post(exec, { isError: false, content: [] }, async () => ({ kind: 'block' }))
  assert.equal(merged.additionalContexts, undefined)
})

// ---------------------------------------------------------------------------
// 自保护复用同一生命周期：授予 → 派发 → 同一通知机制
// ---------------------------------------------------------------------------

test('生命周期：自保护经同一机制授予一次并产生同格式通知', async () => {
  const log = []
  const deps = makeDeps()
  const { pre, post } = mount({ services: { approval: approvalService(['allowed-once', 'allowed-once'], log) }, deps })
  const exec = execution({ name: 'plugin_manager', args: { action: 'set_plugin', target: 'guardrails', enabled: false } })
  let nexted = 0
  const decision = await pre(exec, async () => {
    nexted += 1
    return { kind: 'allow' }
  })
  assert.equal(decision.kind, 'allow')
  assert.equal(nexted, 1)
  const merged = await post(exec, { isError: false, content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(merged.additionalContexts.length, 1)
  assert.match(merged.additionalContexts[0].content[0].text, /rule=selfprotect\.guardrails-disable/)
  // 第二次独立的弱化调用会再次询问：一次性授权绝不跨调用复用。
  const second = execution({ name: 'plugin_manager', args: { action: 'remove_bundle', target: 'dsh-guardrails' } })
  const again = await pre(second, async () => ({ kind: 'allow' }))
  assert.equal(again.kind, 'allow')
  assert.equal(log.length, 2)
})

// ---------------------------------------------------------------------------
// M2：缺失 readEffectiveConfig 不再静默
// ---------------------------------------------------------------------------

test('M2：缺失 readEffectiveConfig 时安装期告警一次，提供时不告警', () => {
  const without = fakeCtx({})
  installGate(without.ctx, makeDeps())
  const missing = without.state.warnings.filter((message) => /readEffectiveConfig/.test(message))
  assert.equal(missing.length, 1, '缺失依赖在安装期告警一次')

  const withConfig = fakeCtx({})
  installGate(withConfig.ctx, makeDeps({ readEffectiveConfig: () => ({ policy: { askTimeoutMs: 120000 } }) }))
  const provided = withConfig.state.warnings.filter((message) => /readEffectiveConfig/.test(message))
  assert.equal(provided.length, 0, '提供依赖时不告警')
})
