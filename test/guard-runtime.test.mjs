// 真实 ToolRuntime 与 ApprovalService 集成，使用合成会话存储。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { resolve, extname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply } from '../dist/src/adapter/host.js'
import * as entry from '../dist/index.js'
import { installGate } from '../dist/src/adapter/dsh-gate.js'
import { normalizePolicy, renderDecision } from '../dist/src/core/decision.js'

const anchor = process.env.DSH_RUNTIME_PATH
const resolver = anchor ? createRequire(realpathSync(extname(anchor) ? resolve(anchor) : resolve(anchor, 'package.json'))) : createRequire(import.meta.url)
let runtime
try {
  const load = async name => import(pathToFileURL(resolver.resolve(name)).href)
  const [cordis, tools, prompt, approval, native, session, projections] = await Promise.all(['@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-user-approval', '@deepseek-ai/dsh-tool-executor-native', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-projection'].map(load))
  runtime = { cordis, tools, prompt, approval, native, session, projections }
} catch (error) { if (anchor || error.code !== 'MODULE_NOT_FOUND') throw error }

async function setup(t, policy = 'never') {
  const ctx = new runtime.cordis.Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(runtime.prompt.default)
  await ctx.plugin(runtime.tools.default)
  // 0.2.2 通过挂载的 executor 执行（而非 tools-service 的 `mode`）。
  await ctx.plugin(runtime.native)
  // 0.2.2 ApprovalService 为其持久审计投影注入 `sessionProjections`。
  await ctx.plugin(runtime.projections.default)
  await ctx.plugin(runtime.approval.default, { policy })
  return ctx
}

const call = (ctx, name, id, args, signal) => ctx.tools.execute({
  signal,
  calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
})

/** Real session with one open turn, for the never-policy audit assertion. */
function realSession(id) {
  const session = runtime.session.Session.create(id)
  session.append('turn/start', { turn: 1 })
  return session
}

test('真实 ToolRuntime 最终守卫拒绝被短路的预分析', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t)
  await ctx.plugin({ name: 'guardrails-test-mount', inject: ['tools'], apply })
  let calls = 0
  ctx.tools.register({ name: 'pwsh', description: 'Synthetic parser fixture.', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => { calls++; return 'safe' } })
  const signal = new AbortController().signal
  const accepted = (await call(ctx, 'pwsh', 'allowed', { command: "Write-Output 'safe'" }, signal)).results[0].result
  assert.equal(accepted.isError, false)
  assert.equal(calls, 1)
  const dispose = ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true })
  const denied = (await call(ctx, 'pwsh', 'short-circuit', { command: "Write-Output 'safe'" }, signal)).results[0].result
  assert.equal(denied.isError, true)
  // 最终守卫故障使用稳定的闭合失败规则 id；具体的
  // 阶段码保留在原因中以便诊断。
  assert.match(denied.error.message, /execution\.check-failed/)
  assert.match(denied.error.message, /ANALYSIS_MISSING/)
  assert.equal(calls, 1)
  dispose()
})

test('无问答 provider 时 never 策略返回 UNAVAILABLE，且不写审批审计', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t, 'never')
  await ctx.plugin({
    name: 'guardrails-never-audit-mount',
    inject: ['tools'],
    apply(inner) {
      installGate(inner, {
        analyzer: { async analyze() { return { status: 'complete', operations: [] } }, dispose() {} },
        collectEvidence: (analysis) => ({ analysis, inventory: { fingerprint: 'cov-1' } }),
        decide: () => ({ kind: 'confirm', ruleId: 'data.delete.bulk', scope: { count: 1, countKind: 'exact', files: ['./x'] } }),
        renderDecision,
        readEffectiveConfig: () => ({ policy: normalizePolicy({ askTimeoutMs: 500 }), domainPacks: [] }),
        isProtectedPath: () => false,
      })
    },
  })
  ctx.tools.register({
    name: 'bash',
    description: 'Synthetic never-audit fixture.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'noop',
  })
  const session = realSession('guardrails-never-audit')
  const response = await ctx.tools.execute({
    signal: new AbortController().signal,
    agent: { session, ctx },
    calls: [{ type: 'tool-call', id: 'never-1', name: 'bash', arguments: JSON.stringify({ command: 'rm -rf ./x' }) }],
  })
  const result = response.results[0].result
  assert.equal(result.isError, true)
  assert.match(result.error.message, /APPROVAL_UNAVAILABLE: No confirmation UI is available/)
  const types = session.snapshotEvents().map(event => event.type)
  assert.ok(!types.includes('approval/asked'), 'never 策略绕过审批 seam（无询问）')
  assert.ok(!types.includes('approval/decided'), 'never 策略绕过审批 seam（无判定）')
})

/** 以合成依赖装配门禁（配置经 readEffectiveConfig 提供），并用真实 ToolRuntime 派发。 */
async function mountSyntheticGate(t, policy = { askTimeoutMs: 500 }) {
  const ctx = await setup(t, 'never')
  await ctx.plugin({
    name: 'guardrails-selfprotect-mount',
    inject: ['tools'],
    apply(inner) {
      installGate(inner, {
        analyzer: { async analyze() { return { status: 'complete', operations: [] } }, dispose() {} },
        collectEvidence: (analysis) => ({ analysis, inventory: { fingerprint: 'cov-sp' } }),
        decide: () => ({ kind: 'allow' }),
        renderDecision,
        readEffectiveConfig: () => ({ policy, domainPacks: [] }),
        isProtectedPath: () => false,
      })
    },
  })
  return ctx
}

function registerPluginManager(ctx, executed) {
  ctx.tools.register({
    name: 'plugin_manager',
    description: 'Synthetic plugin_manager fixture; never performs a real management action.',
    parameters: { type: 'object', properties: { action: { type: 'string' }, target: { type: 'string' }, enabled: { type: 'boolean' } }, required: ['action'] },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => { executed.count += 1; return 'noop' },
  })
}

test('真实 ToolRuntime：削弱自身的 plugin_manager 无审批通道时失败关闭（不发生真实管理动作）', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await mountSyntheticGate(t)
  const executed = { count: 0 }
  registerPluginManager(ctx, executed)
  const response = await ctx.tools.execute({
    signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'sp-weaken', name: 'plugin_manager', arguments: JSON.stringify({ action: 'set_plugin', target: 'guardrails', enabled: false }) }],
  })
  const result = response.results[0].result
  assert.equal(result.isError, true, '无人类通道的削弱调用必须被拒')
  assert.match(result.error.message, /APPROVAL_UNAVAILABLE|APPROVAL_POLICY_NEVER/)
  assert.equal(executed.count, 0, '被拒的削弱调用绝不真正执行')
})

test('真实 ToolRuntime：非削弱 plugin_manager（只读）不被自保护拦截，正常派发', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await mountSyntheticGate(t)
  const executed = { count: 0 }
  registerPluginManager(ctx, executed)
  const response = await ctx.tools.execute({
    signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'sp-list', name: 'plugin_manager', arguments: JSON.stringify({ action: 'list_plugins' }) }],
  })
  const result = response.results[0].result
  assert.equal(result.isError, false, '只读调用不属于拦截面')
  assert.equal(executed.count, 1)
})

// ---------------------------------------------------------------------------
// #9/#16：经【生产 apply 入口】+ 真实 Cordis/ToolRuntime 的 plugin_manager 自保护。
// 应答者为合成 approval 缝隙（仅模拟通道结果，绝不当作真人身份）；plugin_manager
// 为合成无害实现（execute 仅计数，绝不执行真实插件管理动作）。
// ---------------------------------------------------------------------------

/**
 * 挂载生产入口 `apply`（真实 Cordis / ToolRuntime），并注入一个可控的合成
 * approval 缝隙。request 决定每次确认的结果（'allowed-once' | 'rejected' |
 * 'cancelled' | 函数）。绝不挂载真实 ApprovalService，也无真人身份。
 */
async function mountProductionEntry(t, { request } = {}) {
  const ctx = new runtime.cordis.Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(runtime.prompt.default)
  await ctx.plugin(runtime.tools.default)
  await ctx.plugin(runtime.native)
  const requests = []
  ctx.provide('approval', {
    async request(options) {
      requests.push(options)
      if (typeof request === 'function') return request(options)
      return request ?? 'rejected'
    },
  })
  // 生产入口：从已构建的包入口 dist/index.js 加载真实 apply（与交付一致的门禁装配）。
  await ctx.plugin({ name: 'guardrails-entry-mount', inject: entry.inject ?? ['tools'], apply: entry.apply })
  return { ctx, requests }
}

function makeAgentFor(ctx) {
  const session = { id: `entry-${Math.random().toString(36).slice(2)}`, header: { cwd: process.cwd() }, append() {} }
  return { session, ctx }
}

function runPluginManager(ctx, agent, args, id, signal = new AbortController().signal) {
  return ctx.tools.execute({
    signal,
    agent,
    calls: [{ type: 'tool-call', id, name: 'plugin_manager', arguments: JSON.stringify(args) }],
  })
}

test('生产入口：只读 plugin_manager 通过自保护并恰好派发一次，无需确认', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  // 覆盖实际包入口：dist/index.js 导出的宿主插件契约。
  assert.equal(typeof entry.apply, 'function', '包入口导出 apply')
  assert.equal(entry.name, 'dsh-guardrails', '包入口导出 name')
  assert.deepEqual(entry.inject, ['tools'], '包入口导出 inject')
  const { ctx, requests } = await mountProductionEntry(t)
  const executed = { count: 0 }
  registerPluginManager(ctx, executed)
  const response = await runPluginManager(ctx, makeAgentFor(ctx), { action: 'list_plugins' }, 'ro-1')
  const result = response.results[0].result
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(executed.count, 1, '只读调用派发一次')
  assert.equal(requests.length, 0, '只读调用无需确认')
})

test('生产入口：削弱 plugin_manager 无应答通道时失败关闭、零派发', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  // 不提供 approval 缝隙：没有人类通道。
  const ctx = new runtime.cordis.Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(runtime.prompt.default)
  await ctx.plugin(runtime.tools.default)
  await ctx.plugin(runtime.native)
  await ctx.plugin({ name: 'guardrails-entry-mount', inject: entry.inject ?? ['tools'], apply: entry.apply })
  const executed = { count: 0 }
  registerPluginManager(ctx, executed)
  const response = await runPluginManager(ctx, makeAgentFor(ctx), { action: 'set_plugin', target: 'guardrails', enabled: false }, 'nohit-1')
  const result = response.results[0].result
  assert.equal(result.isError, true, '无人类通道的削弱调用必须被拒')
  assert.match(result.error.message, /APPROVAL_UNAVAILABLE|APPROVAL_POLICY_NEVER/)
  assert.equal(executed.count, 0, '被拒的削弱调用绝不派发主体')
})

test('生产入口：削弱 plugin_manager 允许一次时恰好派发一次，第二次调用再询问', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  const { ctx, requests } = await mountProductionEntry(t, { request: 'allowed-once' })
  const executed = { count: 0 }
  registerPluginManager(ctx, executed)
  const agent = makeAgentFor(ctx)
  const weighArgs = { action: 'set_plugin', target: 'guardrails', enabled: false }
  const first = (await runPluginManager(ctx, agent, weighArgs, 'once-1')).results[0].result
  assert.equal(first.isError, false, first.error?.message)
  assert.equal(executed.count, 1, '允许一次后恰好派发一次')
  assert.equal(requests.length, 1, '恰好请求一次确认')
  assert.equal(requests[0].toolName, 'plugin_manager')
  // 一次性授权不跨调用复用：第二次相同削弱调用会再次询问。
  const second = (await runPluginManager(ctx, agent, weighArgs, 'once-2')).results[0].result
  assert.equal(second.isError, false, second.error?.message)
  assert.equal(executed.count, 2, '第二次允许一次后再次派发')
  assert.equal(requests.length, 2, '新调用再次请求确认')
})

test('生产入口：削弱 plugin_manager 被拒绝时零派发', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  const { ctx, requests } = await mountProductionEntry(t, { request: 'rejected' })
  const executed = { count: 0 }
  registerPluginManager(ctx, executed)
  const result = (await runPluginManager(ctx, makeAgentFor(ctx), { action: 'remove_bundle', target: 'dsh-guardrails' }, 'rej-1')).results[0].result
  assert.equal(result.isError, true, '被拒绝的削弱调用被拒')
  assert.match(result.error.message, /APPROVAL_REJECTED/)
  assert.equal(executed.count, 0, '被拒绝绝不派发主体')
  assert.equal(requests.length, 1, '恰好请求一次确认')
})

test('生产入口：削弱 plugin_manager 被取消时零派发', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  const { ctx, requests } = await mountProductionEntry(t, { request: 'cancelled' })
  const executed = { count: 0 }
  registerPluginManager(ctx, executed)
  const result = (await runPluginManager(ctx, makeAgentFor(ctx), { action: 'install_bundle', target: 'dsh-guardrails' }, 'cancel-1')).results[0].result
  assert.equal(result.isError, true, '被取消的削弱调用被拒')
  assert.match(result.error.message, /APPROVAL_CANCELLED/)
  assert.equal(executed.count, 0, '被取消绝不派发主体')
  assert.equal(requests.length, 1, '恰好请求一次确认')
})
