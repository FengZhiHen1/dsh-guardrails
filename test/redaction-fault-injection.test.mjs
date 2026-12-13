// redaction-fault-injection — 真实遮罩器故障下确认卡与后执行通知不泄露的回归。
//
// 前一个测试文件的“故障注入”只覆盖 scope 值的字符串化异常；它无法鉴别“遮罩器本身
// （redactText）抛出时 confirm-text 是否错误地回退为未遮罩原文”，因为那条路径根本不经过
// redactText 的异常分支。这里用 `node:module` 的 `registerHooks` 在**测试进程内**改写
// adapter/confirm-text.js 的加载源，把它的 `redactText` 导入替换为一个必抛错的本地桩
// （不新增任何生产开关，也不影响 core/decision.js 的渲染器——后者仍用真实遮罩器，故门禁
// 仍能正常产出确认卡与通知），再用**真实 installGate** 的确认卡（pre-execute 询问）与
// 后执行通知（post-execute 注入）验证：呈现失败关闭、绝不抛出、绝不把凭据明文带出。
//
// 必须先注册 hook 再动态 import dsh-gate（其静态依赖 confirm-text），使被拦截的
// confirm-text.js 是本进程首次加载的版本。

import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

registerHooks({
  load(url, context, nextLoad) {
    if (/\/dist\/src\/adapter\/confirm-text\.js$/.test(url)) {
      // 取原始源，替换真正的 redactText 导入为抛错桩；保留 scopeCountText 等其余导入。
      const { source, format } = nextLoad(url, context)
      let text = typeof source === 'string' ? source : Buffer.from(source).toString('utf8')
      const importLine = "import { redactText } from '../core/redaction.js';"
      assert.ok(text.includes(importLine), 'confirm-text 源必须包含预期 redactText 导入')
      text = text.replace(
        importLine,
        "let __faultHits = 0; function redactText(){ globalThis.__grFaultHits = (globalThis.__grFaultHits||0)+1; throw new Error('injected-redactor-fault'); }",
      )
      return { format: format ?? 'module', shortCircuit: true, source: text }
    }
    return nextLoad(url, context)
  },
})

// hook 就绪后再加载门禁与其依赖（confirm-text 会被改写）。
const { installGate } = await import('../dist/src/adapter/dsh-gate.js')
const { normalizePolicy, renderDecision } = await import('../dist/src/core/decision.js')

// --- 最小伪造 Cordis 上下文（仅本文件所需部分） ---------------------------

function fakeCtx({ services = {}, definitions = {} } = {}) {
  const state = { effects: [], guards: [], listeners: [] }
  services.fs = services.fs ?? {
    async resolve(target, options) {
      return { resolved: target, cwd: options?.cwd }
    },
    async stat(target) {
      return { target }
    },
  }
  const ctx = {
    logger: { warn() {} },
    fs: services.fs,
    effect(fn) {
      state.effects.push(fn())
    },
    on(event, listener) {
      state.listeners.push({ event, listener })
    },
    tools: {
      guard(fn) {
        state.guards.push(fn)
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

const sessionAgent = (cwd = 'E:/ws') => ({ session: { header: { cwd } } })
const execution = ({ name, args, agent = sessionAgent() } = {}) => ({
  callId: 'call-1',
  rootCallId: 'call-1',
  name,
  arguments: args,
  agent,
  signal: new AbortController().signal,
})

const ALL_OFFICIAL = Object.fromEntries(
  ['pwsh', 'bash', 'terminal_send', 'web_fetch', 'read', 'read_image', 'write', 'edit', 'apply_patch', 'grep', 'glob'].map(
    (name) => [
      name,
      {
        name,
        execute: async () => ({}),
        parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      },
    ],
  ),
)

function fakeDeps({ verdict }) {
  return {
    analyzer: { async analyze() { return { status: 'complete', operations: [], candidates: [], gaps: [] } }, dispose() {} },
    collectEvidence: (analysis) => ({ analysis, inventory: { fingerprint: 'fp-1' } }),
    decide: () => verdict,
    renderDecision,
    readPolicy: () => normalizePolicy({ askTimeoutMs: 120000 }),
    isProtectedPath: () => false,
  }
}

function questionService(respond, log = []) {
  const service = {
    calls: 0,
    ask(request) {
      service.calls += 1
      log.push(request)
      return Promise.resolve().then(() => respond(request))
    },
  }
  return service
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

const TOKEN = `sk-${'Ab7Q'.repeat(12)}`
// scope 内的凭据分别位于列表成员与 notes，覆盖确认卡与通知两处渲染源。
const SECRET_SCOPE = {
  count: 1,
  countKind: 'exact',
  files: [`/tmp/${TOKEN}.txt`, `inline ${TOKEN}`],
  notes: [`credential ${TOKEN} referenced`],
}

test('真实遮罩器抛出时：确认卡 detail 不泄露、不抛出，且遮罩器注入确被触发', async () => {
  const askLog = []
  const userQuestions = questionService(
    () => ({ answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] }),
    askLog,
  )
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { userQuestions } })
  installGate(ctx, fakeDeps({ verdict: { kind: 'confirm', ruleId: 'data.delete.bulk', scope: SECRET_SCOPE } }))
  const decision = await preExecuteOf(state)(
    execution({ name: 'bash', args: { command: 'rm -rf ./build' } }),
    async () => ({ kind: 'allow' }),
  )
  assert.equal(decision.kind, 'allow', '确认卡渲染异常不得中断审批（应放行一次）')
  // 注入确实生效：confirm-text 的遮罩器被调用过并抛错。
  assert.ok((globalThis.__grFaultHits ?? 0) > 0, '遮罩器故障注入必须被实际触发')
  const display = askLog[0]?.questions?.[0]?.intent?.display
  assert.ok(display, '应产生确认卡 display')
  // 确认卡由 confirmSummary 渲染；遮罩器抛出时失败关闭，绝不把明文 token 带出。
  const cardText = JSON.stringify(display)
  assert.ok(!cardText.includes(TOKEN), `确认卡不得泄露凭据：${cardText}`)
})

test('真实遮罩器抛出时：后执行通知 scope= 不泄露、不抛出且仍是合法通知', async () => {
  const { ctx, state } = fakeCtx({
    definitions: ALL_OFFICIAL,
    services: { userQuestions: questionService(() => ({ answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] })) },
  })
  installGate(ctx, fakeDeps({ verdict: { kind: 'confirm', ruleId: 'data.delete.bulk', scope: SECRET_SCOPE } }))
  const exec = execution({ name: 'bash', args: { command: 'rm -rf ./build' } })
  const decision = await preExecuteOf(state)(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  const merged = await postExecuteOf(state)(exec, { isError: false, content: [] }, async () => ({ kind: 'accept' }))
  assert.ok(Array.isArray(merged.additionalContexts) && merged.additionalContexts.length === 1, '应注入一条通知')
  const notice = merged.additionalContexts[0]
  assert.equal(notice.source.form, 'notice')
  const text = notice.content[0].text
  assert.match(text, /^\[Guardrails\] Approved once for this call/, text)
  assert.ok(text.includes('rule=data.delete.bulk'), text)
  assert.ok(text.includes('this_call_only=yes'), text)
  // 关键：遮罩器抛出时，scope= 行（源自 confirmSummary.en）绝不携带明文 token。
  assert.ok(!text.includes(TOKEN), `通知不得泄露凭据：${text}`)
})
