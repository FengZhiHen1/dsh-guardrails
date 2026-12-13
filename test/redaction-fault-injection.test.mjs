// 遮罩器抛出时，确认卡与后执行通知必须失败关闭、不抛出、不泄露明文。
//
// 用 registerHooks.resolve：当 confirm-text.js（按 parentURL 精确匹配）解析其 redaction 相对
// 依赖时，重定向到一个 data: URL，其 redactText 必抛。不影响 core/decision 的渲染器，门禁仍
// 正常产出卡片与通知。须先注册 hook，再动态 import 门禁。

import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

const FAULT_URL =
  'data:text/javascript;base64,' +
  Buffer.from(
    "export function redactText() { globalThis.__redactFault = (globalThis.__redactFault || 0) + 1; throw new Error('redactor-fault'); }",
  ).toString('base64')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((context.parentURL ?? '').endsWith('/adapter/confirm-text.js') && specifier.includes('redaction')) {
      return { url: FAULT_URL, format: 'module', shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const { installGate } = await import('../dist/src/adapter/dsh-gate.js')
const { normalizePolicy, renderDecision } = await import('../dist/src/core/decision.js')

function fakeCtx(services = {}) {
  const state = { guards: [], listeners: [] }
  const fs = {
    async resolve(target, options) {
      return { resolved: target, cwd: options?.cwd }
    },
    async stat(target) {
      return { target }
    },
  }
  const definitions = Object.fromEntries(
    ['bash'].map((name) => [
      name,
      {
        name,
        execute: async () => ({}),
        parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      },
    ]),
  )
  const ctx = {
    logger: { warn() {} },
    fs,
    effect(fn) {
      fn()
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
      return key === 'fs' ? fs : services[key]
    },
  }
  return { ctx, state }
}

const exec = () => ({
  callId: 'call-1',
  rootCallId: 'call-1',
  name: 'bash',
  arguments: { command: 'rm -rf ./build' },
  agent: { session: { header: { cwd: 'E:/ws' } } },
  signal: new AbortController().signal,
})

function deps() {
  return {
    analyzer: {
      async analyze() {
        return { status: 'complete', operations: [], candidates: [], gaps: [] }
      },
      dispose() {},
    },
    collectEvidence: (analysis) => ({ analysis, inventory: { fingerprint: 'fp-1' } }),
    decide: () => VERDICT,
    renderDecision,
    readEffectiveConfig: () => ({ policy: normalizePolicy({ askTimeoutMs: 120000 }), domainPacks: [] }),
    isProtectedPath: () => false,
  }
}

const LISTENER = (state, event) => state.listeners.find((l) => l.event === event).listener
const SECRET = `sk-${'Ab7Q'.repeat(12)}`
const VERDICT = {
  kind: 'confirm',
  ruleId: 'data.delete.bulk',
  scope: { count: 1, countKind: 'exact', files: [`/tmp/${SECRET}.txt`], notes: [`ref ${SECRET}`] },
}
const approve = () => ({ answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] })

function install(services = {}) {
  const { ctx, state } = fakeCtx(services)
  installGate(ctx, deps())
  return state
}

test('遮罩器抛出时确认卡不泄露且不中断审批', async () => {
  const log = []
  const state = install({ userQuestions: { ask: (req) => (log.push(req), Promise.resolve(approve())) } })
  const decision = await LISTENER(state, 'tools/pre-execute')(exec(), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  assert.ok(globalThis.__redactFault > 0, '遮罩器注入必须被触发')
  const display = log[0]?.questions?.[0]?.intent?.display
  assert.ok(display, '应产生确认卡')
  assert.ok(!JSON.stringify(display).includes(SECRET), '确认卡不得泄露明文')
})

test('遮罩器抛出时后执行通知不泄露且真实产生', async () => {
  const state = install({ userQuestions: { ask: () => Promise.resolve(approve()) } })
  const e = exec()
  assert.equal((await LISTENER(state, 'tools/pre-execute')(e, async () => ({ kind: 'allow' }))).kind, 'allow')
  // 真实顺序：pre-execute → guard（最终守卫在此确认/消耗）→ post-execute。
  state.guards[0](e)
  const merged = await LISTENER(state, 'tools/post-execute')(e, { isError: false, content: [] }, async () => ({
    kind: 'accept',
  }))
  assert.equal(merged.additionalContexts?.length, 1, '应注入一条通知')
  const notice = merged.additionalContexts[0]
  assert.equal(notice.source.form, 'notice')
  const text = notice.content[0].text
  assert.match(text, /^\[Guardrails\] Approved once for this call/)
  assert.ok(text.includes('rule=data.delete.bulk'))
  assert.ok(text.includes('this_call_only=yes'))
  assert.ok(!text.includes(SECRET), '通知不得泄露明文')
})
