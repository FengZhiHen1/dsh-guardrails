// 调用级授权生命周期的状态迁移测试：一次调用的直接放行/批准/拒绝/取消/超时/迟到/
// 重复消费/证据变化/配置变化/重新确认/卸载/下游拒绝，以及缺失有效配置依赖的安装期告警。
// 用可控时钟与注入依赖减少对真实时间的依赖。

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
    readEffectiveConfigCalls: 0,
    // 唯一配置来源：按读取次序返回 policies 快照，热更新场景据此观察复查时读到的最新值。
    readEffectiveConfig() {
      deps.readEffectiveConfigCalls = policyRead += 1
      return { policy: policies[Math.min(policyRead - 1, policies.length - 1)], domainPacks: [] }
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

test('预算：热更新只可收紧，中途调大预算不延长总等待（再确认仍受初次预算封顶）', async () => {
  // 初次配置预算 40ms，复查时配置把上限提高到 60s；应答在 200ms 后才到。总等待仍以初次预算
  // 封顶，因此绝不能借调大的配置延长到 60s——再确认在初次预算内超时拒绝。
  const deps = makeDeps({
    verdicts: [CONFIRM, { kind: 'confirm', ruleId: 'credential.file.read', scope: { files: ['s'] } }],
    policies: [{ askTimeoutMs: 40 }, { askTimeoutMs: 60000 }],
  })
  const second = () => new Promise((resolve) => setTimeout(() => resolve('allowed-once'), 200))
  const { pre } = mount({ services: { approval: approvalService(['allowed-once', second]) }, deps })
  const decision = await pre(execution(), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny', '调大预算不得延长总等待')
  assert.match(decision.reason, /APPROVAL_TIMEOUT/)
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
  const { pre, post, guard } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  const exec = execution()
  await pre(exec, async () => ({ kind: 'allow' }))
  // 通知凭据只在最终守卫成功消费 allow 时才登记；此处先消费，再令下游 block。
  assert.equal(guard(exec), undefined, '最终守卫成功消费一次性 allow')
  const merged = await post(exec, { isError: false, content: [] }, async () => ({ kind: 'block' }))
  assert.equal(merged.additionalContexts, undefined, '下游 block 不得产生确认通知')
})

// ---------------------------------------------------------------------------
// 自保护复用同一生命周期：授予 → 派发 → 同一通知机制
// ---------------------------------------------------------------------------

test('生命周期：自保护经同一机制授予一次并产生同格式通知', async () => {
  const log = []
  const deps = makeDeps()
  const { pre, post, guard } = mount({ services: { approval: approvalService(['allowed-once', 'allowed-once'], log) }, deps })
  const exec = execution({ name: 'plugin_manager', args: { action: 'set_plugin', target: 'guardrails', enabled: false } })
  let nexted = 0
  const decision = await pre(exec, async () => {
    nexted += 1
    return { kind: 'allow' }
  })
  assert.equal(decision.kind, 'allow')
  assert.equal(nexted, 1)
  // 通知凭据在最终守卫成功消费一次性自保护授权时才登记。
  assert.equal(guard(exec), undefined, '最终守卫消费自保护授权并放行')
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
// 预算封顶与到期不得放行
// ---------------------------------------------------------------------------

test('预算：复查耗时耗尽总预算时拒绝放行（到期不得释放）', async () => {
  // 注入可控单调时钟：初次预算 100ms；第一次询问后，把时钟推进到 150ms（已超总预算）。
  // 复查开始前剩余预算已耗尽：拒绝放行（GUARD_RECHECK_BUDGET）。
  let clock = 0
  const deps = makeDeps({
    verdicts: [CONFIRM, { kind: 'allow' }],
    policies: [{ askTimeoutMs: 100 }],
    now: () => clock,
  })
  const approval = {
    request() {
      clock = 150 // 授予返回时已超过 100ms 总预算
      return Promise.resolve('allowed-once')
    },
  }
  const { pre } = mount({ services: { approval }, deps })
  const decision = await pre(execution(), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny', '超总预算不得放行')
  assert.match(decision.reason, /GUARD_RECHECK_BUDGET|APPROVAL_TIMEOUT/)
})

test('卸载：复查挂起期间卸载以取消收尾，绝不放行', async () => {
  let reads = 0
  let disposeAll = () => {}
  const deps = makeDeps({
    verdicts: [CONFIRM, { kind: 'allow' }],
    // 复查开始时（第二次读取有效配置）触发卸载；此后即便复查给出 allow 也须被生命周期校验拦下。
    readEffectiveConfig() {
      reads += 1
      if (reads === 2) disposeAll()
      return { policy: { askTimeoutMs: 120000 }, domainPacks: [] }
    },
  })
  const { state, pre } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  disposeAll = () => state.effects.forEach((disposer) => disposer())
  const decision = await pre(execution(), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny', '复查期间卸载不得放行')
  assert.match(decision.reason, /cancelled/i)
})

// ---------------------------------------------------------------------------
// 自保护：最终守卫独立消费授权、重新归类并防止前置短路
// ---------------------------------------------------------------------------
test('自保护：批准后最终守卫按同一身份消费一次并放行，二次分发被拒', async () => {
  const deps = makeDeps()
  const { pre, guard } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  const exec = execution({ name: 'plugin_manager', args: { action: 'set_plugin', target: 'guardrails', enabled: false } })
  assert.equal((await pre(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal(guard(exec), undefined, '同一调用身份放行')
  assert.match(guard(exec).reason, /SELFPROTECT_UNAUTHORIZED/, '授权被一次性消费，二次分发拒绝')
})

test('自保护：安装来源、版本或构建权限改变时，原授权不能继续使用', async () => {
  for (const change of [
    { target: 'npm:dsh-guardrails@2' },
    { registry: 'https://other.invalid' },
    { approvedBuilds: ['example'] },
    { enabled: false },
  ]) {
    const { pre, guard } = mount({ services: { approval: approvalService(['allowed-once']) }, deps: makeDeps() })
    const exec = execution({ name: 'plugin_manager', args: { action: 'install_bundle', target: 'npm:dsh-guardrails@1' } })
    assert.equal((await pre(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    const approved = exec.arguments
    exec.arguments = { ...approved, ...change }
    assert.match(guard(exec)?.reason ?? '', /SELFPROTECT_UNAUTHORIZED/)
    exec.arguments = approved
    assert.match(guard(exec)?.reason ?? '', /SELFPROTECT_UNAUTHORIZED/)
  }
})

test('自保护：未经审批的削弱调用在最终守卫被拒（前置短路无效）', async () => {
  const deps = makeDeps()
  const { guard } = mount({ services: {}, deps })
  const exec = execution({ name: 'plugin_manager', args: { action: 'remove_bundle', target: 'dsh-guardrails' } })
  // 未经过 pre-execute 授权，直接命中最终守卫：必须 fail-closed。
  assert.match(guard(exec).reason, /SELFPROTECT_UNAUTHORIZED/)
})

test('自保护：非削弱 plugin_manager 调用保持既有行为（守卫不拦截）', async () => {
  const deps = makeDeps()
  const { guard } = mount({ services: {}, deps })
  const exec = execution({ name: 'plugin_manager', args: { action: 'list_plugins' } })
  assert.equal(guard(exec), undefined, '只读调用不属于拦截面')
})

test('自保护：批准窗口内参数被改写为另一削弱目标时复查拒绝', async () => {
  const deps = makeDeps()
  const exec = execution({ name: 'plugin_manager', args: { action: 'set_plugin', target: 'guardrails', enabled: false } })
  // 在审批应答返回的同时改写调用的 target（模拟批准期间参数变化）；复查重新归类后指纹不同 → 拒绝。
  const approval = {
    request() {
      exec.arguments.target = 'dsh-guardrails'
      return Promise.resolve('allowed-once')
    },
  }
  const { pre } = mount({ services: { approval }, deps })
  const decision = await pre(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny', '改写后的削弱调用不得沿用原授权')
  assert.match(decision.reason, /scope changed after approval/)
})

// ---------------------------------------------------------------------------
// 通知凭据绑定 completed：未消费 / 成功 / 下游拒绝 / 取消
// ---------------------------------------------------------------------------

test('通知：批准后未被最终守卫消费则不产生确认通知', async () => {
  const deps = makeDeps({ verdicts: [CONFIRM] })
  const { pre, post } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  const exec = execution()
  assert.equal((await pre(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
  // 未调用 guard（成功消费），post-execute 不得出现确认通知。
  const merged = await post(exec, { isError: false, content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(merged.additionalContexts, undefined, '未经最终守卫消费不得通知')
})

test('通知：守卫成功消费后下游 accept 才注入恰好一条确认通知', async () => {
  const deps = makeDeps({ verdicts: [CONFIRM] })
  const { pre, post, guard } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  const exec = execution()
  assert.equal((await pre(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal(guard(exec), undefined)
  const merged = await post(exec, { isError: false, content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(merged.additionalContexts.length, 1)
})

test('通知：守卫消费前因调用信号中止则不产生通知', async () => {
  const deps = makeDeps({ verdicts: [CONFIRM] })
  const { guard } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  const ac = new AbortController()
  const exec = { ...execution(), signal: ac.signal }
  ac.abort()
  assert.match(guard(exec).reason, /cancelled/i, '中止的调用由守卫拒绝')
})

// ---------------------------------------------------------------------------
// 自保护：授权后改为非削弱调用须消费旧授权防复用
// ---------------------------------------------------------------------------

test('自保护：授权后改为非削弱调用，最终守卫消费旧授权并拒绝', async () => {
  const deps = makeDeps()
  const { pre, guard } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  const exec = execution({ name: 'plugin_manager', args: { action: 'set_plugin', target: 'guardrails', enabled: false } })
  assert.equal((await pre(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
  // 批准后把调用改写为只读（非削弱）。守卫须消费旧授权并拒绝，防止旧授权被再次复用。
  exec.arguments.action = 'list_plugins'
  assert.match(guard(exec).reason, /GUARD_SCOPE_CHANGED/, '非削弱改写须拒绝')
  // 再次以原削弱调用分发：旧授权已被消费，不得复用。
  exec.arguments.action = 'set_plugin'
  exec.arguments.target = 'guardrails'
  assert.match(guard(exec).reason, /SELFPROTECT_UNAUTHORIZED/, '旧授权不得复用')
})

// ---------------------------------------------------------------------------
// 异步复查可主动中止（永不返回的复查不挂死）
// ---------------------------------------------------------------------------

test('复查：永不返回的复查在剩余总预算内被中止，不挂死', async () => {
  const deps = makeDeps({ verdicts: [CONFIRM], policies: [{ askTimeoutMs: 80 }] })
  // 让第二次取证（复查阶段）永不 resolve：验证 recheck 定时器按剩余预算主动中止，而非挂死。
  let collects = 0
  const origCollect = deps.collectEvidence
  deps.collectEvidence = (analysis, options) => {
    collects += 1
    if (collects === 2) return new Promise(() => {})
    return origCollect(analysis, options)
  }
  const { pre } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  const started = Date.now()
  const decision = await pre(execution(), async () => ({ kind: 'allow' }))
  assert.ok(Date.now() - started < 2000, '不得挂死')
  assert.equal(decision.kind, 'deny', '复查超预算应拒绝')
})

// ---------------------------------------------------------------------------
// 预算单调收紧：一轮收紧后，后续配置变大不得放宽（含复查等待按已收紧值）
// ---------------------------------------------------------------------------

test('预算单调收紧：复查配置先降后升，后续不得回宽，复查等待按已收紧值收口', async () => {
  // 初次预算 200ms；第一轮复查读到 50ms（收紧）；第二轮复查读到 500ms（试图放宽→必须无效）。
  // 时钟在第二轮复查读取时推进到 100ms：按已收紧值 50ms 已到期→拒绝；若回宽到 200ms 会误放行。
  let clock = 0
  const policies = [{ askTimeoutMs: 200 }, { askTimeoutMs: 50 }, { askTimeoutMs: 500 }]
  const approval = approvalService(['allowed-once', 'allowed-once'])
  const deps = makeDeps({
    verdicts: [CONFIRM, { kind: 'confirm', ruleId: 'credential.file.read', scope: { files: ['s'] } }, { kind: 'allow' }],
    now: () => clock,
  })
  let reads = 0
  deps.readEffectiveConfig = () => {
    reads += 1
    if (reads === 3) clock = 100 // 第二轮复查时已达 100ms
    return { policy: policies[Math.min(reads - 1, policies.length - 1)], domainPacks: [] }
  }
  const { pre } = mount({ services: { approval }, deps })
  const decision = await pre(execution(), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny', '一轮收紧后配置变大不得放宽，超已收紧预算应拒绝')
  assert.match(decision.reason, /GUARD_RECHECK_BUDGET|APPROVAL_TIMEOUT/)
})

// ---------------------------------------------------------------------------
// 复查等待上限取复查开始前的最新配置（批准期间缩短须及时停止，不回拖到旧时限）
// ---------------------------------------------------------------------------

test('复查：批准期间配置缩短时，挂起的复查按新上限及时停止（mock timers 确定性）', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // 初次预算 200ms；批准期间配置缩短为 50ms。复查开始前驱动读取一次最新快照，
  // 计时上限应按 min(200,50)=50ms：挂起的复查应在 50ms 停止，而非旧 200ms 时限。
  let clock = 0
  const policies = [{ askTimeoutMs: 200 }, { askTimeoutMs: 50 }]
  let reads = 0
  const deps = makeDeps({
    verdicts: [CONFIRM],
    now: () => clock,
    readEffectiveConfig() {
      reads += 1
      return { policy: policies[Math.min(reads - 1, policies.length - 1)], domainPacks: [] }
    },
  })
  // 让复查阶段的取证永不返回，复查只能靠计时器主动中止。
  let collects = 0
  const origCollect = deps.collectEvidence
  deps.collectEvidence = (analysis, options) => {
    collects += 1
    if (collects === 2) return new Promise(() => {})
    return origCollect(analysis, options)
  }
  const { pre } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  let settled = false
  let decision
  const pending = pre(execution(), async () => ({ kind: 'allow' })).then((d) => {
    settled = true
    decision = d
  })
  // 推进到复查计时器已设置（首次询问立即授予、复查开始、挂起于取证）。
  for (let i = 0; i < 5 && !settled; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(collects, 2, '复查已进入取证阶段并挂起')
  // 推进到 50ms：按缩短后的 50ms 上限必须已停止并拒绝；旧实现（沿用旧 200ms 上限）此刻仍不会停止。
  clock = 50
  t.mock.timers.tick(50)
  await new Promise((resolve) => setImmediate(resolve))
  const settledAtNewLimit = settled
  // 兜底推进到旧 200ms，令实现无论如何都能收敛，避免用例挂死（不掩盖断言）。
  clock = 200
  t.mock.timers.tick(150)
  await new Promise((resolve) => setImmediate(resolve))
  await pending
  assert.equal(settledAtNewLimit, true, '必须在缩短后的新上限 50ms 停止，而非拖到旧 200ms 时限')
  assert.equal(decision.kind, 'deny', '复查超新上限应拒绝')
  assert.match(decision.reason, /GUARD_RECHECK_BUDGET|APPROVAL_TIMEOUT/)
})

// ---------------------------------------------------------------------------
// 自保护身份绑定：批准时捕获的身份随返回值绑定，不在 await 后重取
// ---------------------------------------------------------------------------

test('自保护：批准期间改写为另一削弱目标，绑定保持批准时身份并拒绝（不复用）', async () => {
  const deps = makeDeps()
  const exec = execution({ name: 'plugin_manager', args: { action: 'set_plugin', target: 'guardrails', enabled: false } })
  // 审批应答返回时把 target 改写为另一削弱目标（entry→bundle，语义身份不同）。
  const approval = {
    request() {
      exec.arguments.target = 'dsh-guardrails'
      return Promise.resolve('allowed-once')
    },
  }
  const { pre, guard } = mount({ services: { approval }, deps })
  const decision = await pre(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny', '改写后的削弱调用不得沿用原授权')
  // 即便预执行曾被跳过，最终守卫也不会以改写后的身份通过（无匹配批准时身份的授权）。
  assert.match(guard(exec).reason, /SELFPROTECT_UNAUTHORIZED|GUARD_SCOPE_CHANGED/)
})

// ---------------------------------------------------------------------------
// 配置接口：readEffectiveConfig 为必填唯一来源
// ---------------------------------------------------------------------------

test('接口：缺失 readEffectiveConfig 时安装期即失败（唯一配置来源必填）', () => {
  const { ctx } = fakeCtx({})
  const deps = makeDeps()
  delete deps.readEffectiveConfig
  assert.throws(() => installGate(ctx, deps), /readEffectiveConfig/)
})

test('接口：有效配置不可读时分析路径失败关闭（CONFIG_UNAVAILABLE，绝不放行）', async () => {
  const deps = makeDeps({ readEffectiveConfig: () => ({ policy: undefined }) })
  const { pre } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  const decision = await pre(execution(), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny', '无效配置不得放行')
  assert.match(decision.reason, /CONFIG_UNAVAILABLE/)
})

test('接口：有效配置不可读时自保护路径失败关闭（不放行削弱调用）', async () => {
  const deps = makeDeps({ readEffectiveConfig: () => ({ policy: null }) })
  const { pre } = mount({ services: { approval: approvalService(['allowed-once']) }, deps })
  const exec = execution({ name: 'plugin_manager', args: { action: 'set_plugin', target: 'guardrails', enabled: false } })
  const decision = await pre(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_FAILED/)
})
