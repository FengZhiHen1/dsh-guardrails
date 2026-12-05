// 浏览器入口在 VM 中加载；不启动浏览器、不写 profile、也不派发 shell 命令。
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../dist/src/client/settings.js', import.meta.url), 'utf8')
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
let plugin
vm.runInNewContext(source, { window: { __ModuleLoader__: { load(entry) {
  plugin = entry.factory(name => {
    assert.equal(name, 'react')
    return { createElement(type, props, ...children) { return { type, props: props ?? {}, children } } }
  })
} } } })

const display = {
  question: { en: 'Allow this guarded operation once?', zh: '是否允许本次受保护操作？（仅本次）' },
  detail: { en: 'Read the protected file', zh: '读取受保护文件' },
  approve: { en: 'Allow once', zh: '允许一次' },
}
const questionItem = () => ({
  id: 'guardrails-confirm',
  question: 'Allow this guarded operation once?',
  detail: 'Read the protected file',
  options: [{ label: 'Allow once' }, { label: 'Reject' }],
  intent: { kind: 'approval', approve: 'Allow once', reject: 'Reject', display },
})
function pendingQuestion(overrides = {}) {
  const answers = []
  const value = {
    kind: 'question',
    key: 'question:1',
    questions: [questionItem()],
    answer: async answer => { answers.push(answer) },
    snapshot: () => ({ channel: 'waterfall', closed: false }),
    ...overrides,
  }
  return { value, answers }
}
// 针对合成上下文应用，使断言能够检验真实注册逻辑。
function mount() {
  const entries = []
  plugin.apply({
    effect(callback) { callback() },
    locale: {
      register() { return () => {} },
      resolveText: text => text.zh,
    },
    slots: {
      inject(name, callback) { callback() },
      register(options, render) { entries.push({ options, render }) },
    },
  })
  const entry = entries.find(candidate => candidate.options.name === 'conversation.composer')
  assert.ok(entry, '缺少 composer 注册')
  return entry
}
function mountShared() {
  const entry = mount()
  const calls = []
  const render = (matched, extra = {}) => entry.render({
    matched,
    resolveText: entry.options.inject().resolveText,
    renderFactorySlot: (name, props, options) => { calls.push({ name, props, options }); return { type: 'approval-card', props, options } },
    t: key => `t:${key}`,
    ...extra,
  })
  return { entry, calls, render }
}
const nodes = (node, found = []) => {
  if (node === null || typeof node !== 'object') return found
  found.push(node)
  for (const child of node.children ?? []) nodes(child, found)
  return found
}
const buttons = element => nodes(element).filter(node => node.type === 'button')
// 应答批次创建于 VM realm 内；比较其数据，而非其原型。
const plain = value => JSON.parse(JSON.stringify(value))

test('选择器只收窄 guardrails 的审批问题', () => {
  const { value } = pendingQuestion()
  const matched = plugin.selectGuardrailsApproval(value)
  assert.equal(matched.pending, value)
  assert.equal(matched.item, value.questions[0])
  assert.equal(matched.intent, value.questions[0].intent)
  const rejected = [
    undefined,
    { kind: 'approval' },
    { kind: 'question' },
    { kind: 'question', questions: [] },
    { kind: 'question', questions: [questionItem(), questionItem()] },
    { kind: 'question', questions: [{ ...questionItem(), id: 'cua-app-access' }] },
    { kind: 'question', questions: [{ ...questionItem(), intent: { kind: 'plan-review', approve: 'Allow once' } }] },
    { kind: 'question', questions: [{ ...questionItem(), intent: undefined }] },
  ]
  for (const candidate of rejected) assert.equal(plugin.selectGuardrailsApproval(candidate), null)
})

test('审批渲染共享决策卡，带本地化文案与原始标签', async () => {
  const { entry, calls, render } = mountShared()
  const { value, answers } = pendingQuestion()
  const matched = entry.options.select({ pendingInteraction: value })
  const element = render(matched)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'conversation.approval.card')
  // 框架总会注入 factory，因此未命中时必须渲染我们的卡片，而不是空白槽。
  assert.ok(calls[0].options, 'renderFactorySlot 必须收到回退选项')
  assert.equal(buttons(calls[0].options.fallback).length, 2)
  const props = calls[0].props
  assert.equal(props.requestKey, 'question:1')
  assert.equal(props.title, display.question.zh)
  assert.equal(props.description, display.detail.zh)
  assert.equal(props.allowLabel, display.approve.zh)
  assert.equal(props.canAnswer(), true)
  assert.equal(element.type, 'approval-card')
  await props.onAllow()
  await props.onReject()
  assert.deepEqual(plain(answers), [
    { answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] },
    { answers: [{ id: 'guardrails-confirm', selected: ['Reject'] }] },
  ])
})

test('待处理通道关闭或消失后，审批拒绝回答', () => {
  const { entry, calls, render } = mountShared()
  for (const snapshot of [() => ({ channel: 'none', closed: false }), () => ({ channel: 'waterfall', closed: true }), undefined]) {
    const { value } = pendingQuestion({ snapshot })
    render(entry.options.select({ pendingInteraction: value }))
    assert.equal(calls.at(-1).props.canAnswer(), false)
  }
})

test('审批回退到原生卡片，带双语操作标签', async () => {
  const entry = mount()
  const t = key => ({ approvalAllow: '允许一次', approvalReject: '拒绝' })[key]
  const { value, answers } = pendingQuestion()
  const element = entry.render({
    matched: entry.options.select({ pendingInteraction: value }),
    resolveText: entry.options.inject().resolveText,
    t,
  })
  assert.ok(element)
  const actions = buttons(element)
  assert.equal(actions.length, 2)
  assert.deepEqual(actions.map(button => button.children[0]), ['拒绝', '允许一次'])
  assert.equal(actions.some(button => button.props.disabled), false)
  assert.match(nodes(element).find(node => node.type === 'p' && node.props.className === 'gr-approval-title').children[0], /是否允许本次受保护操作/)
  await actions[0].props.onClick()
  await actions[1].props.onClick()
  assert.deepEqual(plain(answers), [
    { answers: [{ id: 'guardrails-confirm', selected: ['Reject'] }] },
    { answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] },
  ])
})

test('无回答通道时回退操作保持禁用', () => {
  const entry = mount()
  const { value } = pendingQuestion({ snapshot: undefined })
  const element = entry.render({ matched: entry.options.select({ pendingInteraction: value }), t: String })
  const actions = buttons(element)
  assert.equal(actions.length, 2)
  assert.deepEqual(actions.map(button => button.props.disabled), [true, true])
})

test('locale 座位返回空时，回退标签使用原始选项文本', () => {
  const entry = mount()
  const { value } = pendingQuestion()
  const element = entry.render({ matched: entry.options.select({ pendingInteraction: value }), t: () => undefined })
  assert.deepEqual(buttons(element).map(button => button.children[0]), ['Reject', 'Allow once'])
})

test('已关闭通道的拒绝绝不会外泄为未处理的拒绝', async () => {
  const entry = mount()
  const { value } = pendingQuestion({ answer: () => Promise.reject(new Error('channel closed')) })
  const element = entry.render({ matched: entry.options.select({ pendingInteraction: value }), resolveText: entry.options.inject().resolveText, t: String })
  const seen = []
  const onRejection = reason => seen.push(reason)
  process.on('unhandledRejection', onRejection)
  try {
    await buttons(element)[0].props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(seen, [])
  } finally {
    process.off('unhandledRejection', onRejection)
  }
})

test('同步回答失败被吞掉，两个操作仍可点击', () => {
  const entry = mount()
  const { value } = pendingQuestion({ answer: () => { throw new Error('already settled') } })
  const element = entry.render({ matched: entry.options.select({ pendingInteraction: value }), resolveText: entry.options.inject().resolveText, t: String })
  const actions = buttons(element)
  assert.doesNotThrow(() => actions[0].props.onClick())
  assert.doesNotThrow(() => actions[1].props.onClick())
})

test('client 侧从不依赖 Harness Client 包，并保持仅用 token 的样式', () => {
  assert.doesNotMatch(source, /require\('@deepseek-ai\//)
  assert.doesNotMatch(source, /from '@deepseek-ai\//)
  assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b/)
  assert.doesNotMatch(source, /(?:rgba?|hsla?)\(/)
  // 共享 factory 在缺少卡片 factory 时渲染所供给的回退内容。
  assert.match(source, /'conversation\.approval\.card', \{[\s\S]*?\}, \{ fallback: renderMinimalCard\(\) \}\)/)
  assert.match(source, /return renderMinimalCard\(\)/)
  assert.match(source, /settled\.catch\(\(\) => \{\}\)/)
})

test('client 激活顺序覆盖共享审批卡 provider', () => {
  assert.deepEqual(manifest.dsh.client.inject, [
    '@deepseek-ai/dsh-client-ui-plugin-manager',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-user-questions',
    '@deepseek-ai/dsh-client-ui-approval',
    '@deepseek-ai/dsh-client-ui-conversation',
  ])
})
