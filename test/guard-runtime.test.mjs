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
  const [cordis, tools, prompt, approval, native, session, sessionStore, sessionData, projections] = await Promise.all(['@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-user-approval', '@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session-data-persisted', '@deepseek-ai/dsh-session-projection'].map(load))
  runtime = { cordis, tools, prompt, approval, native, session, sessionStore, sessionData, projections }
} catch (error) { if (anchor || error.code !== 'MODULE_NOT_FOUND') throw error }

async function setup(t, policy = 'never', { withApproval = true } = {}) {
  const ctx = new runtime.cordis.Context()
  t.after(() => ctx.fiber.dispose())
  // 0.3.0：SystemPrompt 的 sessionProjections 依赖与 sessionData 服务须先于它挂载。
  await ctx.plugin(runtime.sessionData.default)
  await ctx.plugin(runtime.projections.default)
  await ctx.plugin(runtime.prompt.default)
  await ctx.plugin(runtime.tools.default)
  // 0.3.0 的根注册表模型：native 插件以 ctx.tools.setRoot() 安装 NativeToolRegistry。
  await ctx.plugin(runtime.native)
  if (withApproval) {
    await ctx.plugin(runtime.approval.default, { policy })
  }
  return ctx
}

const call = (ctx, name, id, args, signal) => ctx.tools.execute({
  signal,
  calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
})

/** Real session with one open turn, for the never-policy audit assertion. */
async function realSession(ctx, id) {
  const data = await ctx.sessionData.create(id)
  const session = runtime.sessionStore.Session.fromData(data, { mode: 'create' })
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
  const session = await realSession(ctx, 'guardrails-never-audit')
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

// 生产包入口 dist/index.js 的 apply + 真实 Cordis/ToolRuntime，配合合成 approval（仅模拟通道结果）
// 与合成 plugin_manager（execute 仅计数）。不挂真实 ApprovalService，也不代表任何真人身份。
async function mountEntry(t, { outcomes } = {}) {
  const ctx = await setup(t, 'never', { withApproval: false })
  const requests = []
  if (outcomes) {
    const pending = [...outcomes]
    ctx.provide('approval', {
      async request(options) {
        requests.push(options)
        return pending.length > 1 ? pending.shift() : (pending[0] ?? 'rejected')
      },
    })
  }
  await ctx.plugin(entry)
  return { ctx, requests }
}

function fixedAgent(ctx) {
  return { session: { id: 'guardrails-entry-session', header: { cwd: process.cwd() }, append() {} }, ctx }
}

function runPluginManager(ctx, agent, args, id) {
  return ctx.tools.execute({
    signal: new AbortController().signal,
    agent,
    calls: [{ type: 'tool-call', id, name: 'plugin_manager', arguments: JSON.stringify(args) }],
  })
}

test('生产入口：只读 plugin_manager 通过自保护并派发一次，无需确认', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  assert.equal(typeof entry.apply, 'function', '包入口导出 apply')
  assert.equal(entry.name, 'dsh-guardrails', '包入口导出 name')
  assert.deepEqual(entry.inject, ['tools'], '包入口导出 inject')
  const { ctx, requests } = await mountEntry(t)
  const executed = { count: 0 }
  registerPluginManager(ctx, executed)
  const result = (await runPluginManager(ctx, fixedAgent(ctx), { action: 'list_plugins' }, 'ro-1')).results[0].result
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(executed.count, 1, '只读调用派发一次')
  assert.equal(requests.length, 0, '只读调用无需确认')
})

test('生产入口：削弱 plugin_manager 无应答通道时以 APPROVAL_UNAVAILABLE 拒绝、零派发', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  const { ctx } = await mountEntry(t)
  const executed = { count: 0 }
  registerPluginManager(ctx, executed)
  const result = (await runPluginManager(ctx, fixedAgent(ctx), { action: 'set_plugin', target: 'guardrails', enabled: false }, 'nohit-1')).results[0].result
  assert.equal(result.isError, true, '无应答通道的削弱调用被拒')
  assert.match(result.error.message, /^APPROVAL_UNAVAILABLE/)
  assert.equal(executed.count, 0, '被拒的削弱调用绝不派发主体')
})

test('生产入口：削弱 plugin_manager 允许一次后派发一次，第二次相同调用被拒（授权不复用）', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  const { ctx, requests } = await mountEntry(t, { outcomes: ['allowed-once', 'rejected'] })
  const executed = { count: 0 }
  registerPluginManager(ctx, executed)
  const agent = fixedAgent(ctx)
  const weaken = { action: 'set_plugin', target: 'guardrails', enabled: false }
  const first = (await runPluginManager(ctx, agent, weaken, 'once-1')).results[0].result
  assert.equal(first.isError, false, first.error?.message)
  assert.equal(executed.count, 1, '允许一次后派发一次')
  assert.equal(requests.length, 1, '恰好请求一次确认')
  assert.equal(requests[0].toolName, 'plugin_manager')
  const second = (await runPluginManager(ctx, agent, weaken, 'once-2')).results[0].result
  assert.equal(second.isError, true, '第二次相同调用不得复用第一次放行')
  assert.match(second.error.message, /^APPROVAL_REJECTED/)
  assert.equal(executed.count, 1, '第二次被拒绝不派发主体')
  assert.equal(requests.length, 2, '第二次重新请求确认')
})

test('生产入口：削弱 plugin_manager 被拒绝时零派发', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  const { ctx, requests } = await mountEntry(t, { outcomes: ['rejected'] })
  const executed = { count: 0 }
  registerPluginManager(ctx, executed)
  const result = (await runPluginManager(ctx, fixedAgent(ctx), { action: 'remove_bundle', target: 'dsh-guardrails' }, 'rej-1')).results[0].result
  assert.equal(result.isError, true, '被拒绝的削弱调用被拒')
  assert.match(result.error.message, /^APPROVAL_REJECTED/)
  assert.equal(executed.count, 0, '被拒绝绝不派发主体')
  assert.equal(requests.length, 1, '恰好请求一次确认')
})

test('生产入口：削弱 plugin_manager 被取消时零派发', { skip: !runtime && 'Set DSH_RUNTIME_PATH' }, async t => {
  const { ctx, requests } = await mountEntry(t, { outcomes: ['cancelled'] })
  const executed = { count: 0 }
  registerPluginManager(ctx, executed)
  const result = (await runPluginManager(ctx, fixedAgent(ctx), { action: 'install_bundle', target: 'dsh-guardrails' }, 'cancel-1')).results[0].result
  assert.equal(result.isError, true, '被取消的削弱调用被拒')
  assert.match(result.error.message, /^APPROVAL_CANCELLED/)
  assert.equal(executed.count, 0, '被取消绝不派发主体')
  assert.equal(requests.length, 1, '恰好请求一次确认')
})
