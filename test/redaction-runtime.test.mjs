// 将 DSH_RUNTIME_PATH 设为运行时包目录、package.json 或 DSH bin。
// 否则从本项目解析已安装的运行时依赖。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { resolve, extname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installRedaction } from '../dist/src/adapter/redaction.js'

const anchor = process.env.DSH_RUNTIME_PATH
const runtimeRequire = anchor ? createRequire(realpathSync(extname(anchor) ? resolve(anchor) : resolve(anchor, 'package.json'))) : createRequire(import.meta.url)
let runtime
try {
  const load = async name => import(pathToFileURL(runtimeRequire.resolve(name)).href)
  // 0.2.2：tools 服务不再接受 `mode`；原生与 PTC 执行是
  // 分别挂载进组合的独立 executor 插件。
  const [cordis, tools, prompt, ptc, native] = await Promise.all(['@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-ptc-runtime', '@deepseek-ai/dsh-tool-executor-native'].map(load))
  runtime = { cordis, tools, prompt, ptc, native }
} catch (error) {
  if (anchor || error.code !== 'MODULE_NOT_FOUND') throw error
}

const secret = `sk-${'Az78'.repeat(12)}`
const signal = new AbortController().signal

async function setup(t, { ptc = false } = {}) {
  const ctx = new runtime.cordis.Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(runtime.prompt.default)
  await ctx.plugin(runtime.tools.default)
  // 0.2.2 通过挂载的 executor 选择执行，而非 tools-service 的 `mode`。
  // executor 包的模块命名空间本身就是 Cordis 插件（导出 apply）。
  // 每个 scope 只能注册一个 executor，因此只挂载被测的那一个。
  if (ptc) {
    const ptcExecutor = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/dsh-tool-executor-ptc')).href)
    await ctx.plugin(ptcExecutor)
  } else {
    await ctx.plugin(runtime.native)
  }
  // 从服务解析 Agent 工作目录与受限的 PTC 权限。
  ctx.provide('workingDirectory', { ensure: async () => process.cwd() })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: process.cwd() }) })
  installRedaction(ctx)
  return ctx
}
function register(ctx, name, value, schema = { type: 'string' }, extras = {}) {
  ctx.tools.register({
    name, description: 'Synthetic redaction boundary fixture.', parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema, render: (_args, val) => [{ type: 'text', text: typeof val === 'string' ? val : JSON.stringify(val) }] },
    execute: async () => value, ...extras,
  })
}
const execute = async (ctx, name, extra = {}) => {
  const { arguments: args = {}, ...rest } = extra
  const settled = await ctx.tools.execute({
    signal,
    calls: [{ type: 'tool-call', id: `redaction-${name}`, name, arguments: JSON.stringify(args) }],
    ...rest,
  })
  return settled.results[0].result
}

test('真实 ToolRuntime Native 遮罩纯字符串，并扣留无法遮罩的值', { skip: !runtime && 'Install runtime dependencies or set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t)
  register(ctx, 'string_result', secret)
  const clean = await execute(ctx, 'string_result')
  assert.equal(clean.isError, false)
  assert.equal(clean.value, '[REDACTED:provider]')
  assert.equal(clean.content[0].text, '[REDACTED:provider]')
  register(ctx, 'object_result', { token: secret }, { type: 'object', properties: { token: { type: 'string' } }, required: ['token'], additionalProperties: false })
  const object = await execute(ctx, 'object_result')
  assert.equal(object.isError, true)
  assert.ok(!Object.hasOwn(object, 'value'))
  assert.match(object.content[0].text, /withheld/)
  assert.ok(!JSON.stringify(object).includes(secret))
  register(ctx, 'enum_result', secret, { type: 'string', enum: [secret] })
  const constrained = await execute(ctx, 'enum_result')
  assert.equal(constrained.isError, true)
  assert.match(constrained.content[0].text, /withheld/)
  assert.doesNotMatch(constrained.error.message, /invalid output/)
  assert.ok(!JSON.stringify(constrained).includes(secret))
  register(ctx, 'meta_result', { token: secret }, { type: 'object' }, { output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: secret }], presentationMeta: () => ({ token: secret }) } })
  const meta = await execute(ctx, 'meta_result')
  assert.equal(meta.isError, true)
  assert.match(meta.content[0].text, /withheld/)
  assert.ok(!JSON.stringify(meta).includes(secret))
  register(ctx, 'failure', null, { type: 'null' }, { execute: async () => { throw new Error(secret) } })
  const failed = await execute(ctx, 'failure')
  assert.equal(failed.isError, true)
  assert.match(failed.content[0].text, /This error result was withheld/)
  assert.match(failed.error.message, /This error result was withheld/)
  assert.ok(!JSON.stringify(failed).includes(secret))
  assert.ok(!Object.hasOwn(failed, 'value'))
})

test('真实 ToolRuntime 组合扣留无法遮罩的替换值', { skip: !runtime && 'Install runtime dependencies or set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t)
  // 遮罩包裹后置处理器，因此由内层钩子提供被测的替换。
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const decision = await next()
    return { ...decision, value: exec.name === 'enum_result' ? secret : { token: secret, kept: 'unchanged' } }
  })
  register(ctx, 'object_result', { token: secret }, { type: 'object' })
  const object = await execute(ctx, 'object_result')
  assert.equal(object.isError, true)
  assert.match(object.content[0].text, /withheld/)
  assert.ok(!JSON.stringify(object).includes(secret))
  // 受限字符串替换先于运行时被扣留，避免运行时回显
  // 含原始值的非法输出校验错误。
  register(ctx, 'enum_result', secret, { type: 'string', enum: [secret] })
  const constrained = await execute(ctx, 'enum_result')
  assert.equal(constrained.isError, true)
  assert.match(constrained.content[0].text, /withheld/)
  assert.doesNotMatch(constrained.error.message, /invalid output/)
  assert.ok(!JSON.stringify(constrained).includes(secret))
})

test('真实 ToolRuntime 扣留不安全的错误结果', { skip: !runtime && 'Install runtime dependencies or set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t)
  register(ctx, 'error_hit', null, { type: 'null' }, { execute: async () => { throw new Error(secret) } })
  const hit = await execute(ctx, 'error_hit')
  assert.equal(hit.isError, true)
  assert.match(hit.content[0].text, /This error result was withheld/)
  assert.match(hit.error.message, /This error result was withheld/)
  assert.ok(!JSON.stringify(hit).includes(secret))
  register(ctx, 'error_clean', null, { type: 'null' }, { execute: async () => { throw new Error('boom') } })
  const clean = await execute(ctx, 'error_clean')
  assert.equal(clean.isError, true)
  assert.equal(clean.error.message, 'boom')
  assert.equal(clean.content[0].text, 'Error: boom')
  register(ctx, 'error_unknown', null, { type: 'null' }, { execute: async () => { throw new Error('x'.repeat(8 * 1024 * 1024 + 1)) } })
  const unknown = await execute(ctx, 'error_unknown')
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /This error result was withheld/)
  assert.ok(!JSON.stringify(unknown).includes('x'.repeat(1000)))
})

test('真实 ToolRuntime 用固定身份替换不安全的块信息', { skip: !runtime && 'Install runtime dependencies or set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t)
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const decision = await next()
    if (exec.name === 'info_hit') return { kind: 'block', feedback: [{ type: 'text', text: 'policy' }], info: { name: 'Fixture', code: 'E1', reason: secret } }
    if (exec.name === 'info_clean') return { kind: 'block', feedback: [{ type: 'text', text: 'policy' }], info: { name: 'Fixture', code: 'E1' } }
    if (exec.name === 'info_unknown') return { kind: 'block', feedback: [{ type: 'text', text: 'policy' }], info: { name: 'Fixture', code: 'E1', reason: 'x'.repeat(8 * 1024 * 1024 + 1) } }
    return decision
  })
  register(ctx, 'info_hit', 'ok')
  const hit = await execute(ctx, 'info_hit')
  assert.equal(hit.isError, true)
  assert.deepEqual(hit.error.info, { name: 'Guardrails', code: 'REDACTED' })
  assert.ok(!JSON.stringify(hit).includes(secret))
  register(ctx, 'info_clean', 'ok')
  const clean = await execute(ctx, 'info_clean')
  assert.equal(clean.isError, true)
  assert.deepEqual(clean.error.info, { name: 'Fixture', code: 'E1' })
  register(ctx, 'info_unknown', 'ok')
  const unknown = await execute(ctx, 'info_unknown')
  assert.equal(unknown.isError, true)
  assert.deepEqual(unknown.error.info, { name: 'Guardrails', code: 'REDACTED' })
})

test('真实 ToolRuntime 扣留不安全的 meta', { skip: !runtime && 'Install runtime dependencies or set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t)
  register(ctx, 'meta_hit', 'ok', { type: 'string' }, { output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }], presentationMeta: () => ({ token: secret }) } })
  const hit = await execute(ctx, 'meta_hit')
  assert.equal(hit.isError, true)
  assert.match(hit.content[0].text, /withheld/)
  assert.ok(!JSON.stringify(hit).includes(secret))
  register(ctx, 'meta_clean', 'ok', { type: 'string' }, { output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }], presentationMeta: () => ({ label: 'public' }) } })
  const clean = await execute(ctx, 'meta_clean')
  assert.equal(clean.isError, false)
  assert.deepEqual(clean.meta, { label: 'public' })
  assert.equal(clean.content[0].text, 'ok')
  let nested = { value: 'plain' }
  for (let level = 0; level < 40; level++) nested = { next: nested }
  register(ctx, 'meta_unknown', 'ok', { type: 'string' }, { output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }], presentationMeta: () => nested } })
  const unknown = await execute(ctx, 'meta_unknown')
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /withheld/)
})

test('真实 ToolRuntime 扣留针对不安全值的内容替换并清洗上下文', { skip: !runtime && 'Install runtime dependencies or set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t)
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const decision = await next()
    if (exec.name.startsWith('content_')) return { ...decision, content: [{ type: 'text', text: 'replacement' }] }
    if (exec.name === 'context_tool') {
      return {
        ...decision,
        additionalContexts: [
          { role: 'user', content: [{ type: 'text', text: secret }] },
          { role: 'user', content: [{ type: 'image', data: 'binary' }] },
          { role: 'user', content: [{ type: 'text', text: 'plain' }] },
        ],
      }
    }
    return decision
  })
  register(ctx, 'content_hit', { token: secret }, { type: 'object' })
  const hit = await execute(ctx, 'content_hit')
  assert.equal(hit.isError, true)
  assert.match(hit.content[0].text, /withheld/)
  assert.ok(!JSON.stringify(hit).includes(secret))
  register(ctx, 'content_clean', { count: 1 }, { type: 'object' })
  const clean = await execute(ctx, 'content_clean')
  assert.equal(clean.isError, false)
  assert.equal(clean.content[0].text, 'replacement')
  assert.deepEqual(clean.value, { count: 1 })
  let deep = { token: 'plain' }
  for (let level = 0; level < 40; level++) deep = { next: deep }
  register(ctx, 'content_unknown', deep, { type: 'object' })
  const unknown = await execute(ctx, 'content_unknown')
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /withheld/)
  register(ctx, 'context_tool', 'ok')
  const contexts = await execute(ctx, 'context_tool')
  assert.equal(contexts.isError, false)
  // 不安全消息被丢弃；干净的图片与文本消息被保留。
  assert.equal(contexts.additionalContexts.length, 2)
  assert.equal(contexts.additionalContexts[0].content[0].type, 'image')
  assert.equal(contexts.additionalContexts[1].content[0].text, 'plain')
  assert.ok(!JSON.stringify(contexts).includes(secret))
})

test('当钩子替换失败结果值时，真实 ToolRuntime 以无值结束', { skip: !runtime && 'Install runtime dependencies or set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t)
  // 另一钩子尝试附加替换值。要么本钩子的
  // 纵深防御，要么运行时自身的拒绝，必须不留下任何值。
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const decision = await next()
    if (exec.name === 'failure_value') return { ...decision, value: 'rejected' }
    if (exec.name === 'failure_secret_value') return { ...decision, value: secret }
    return decision
  })
  register(ctx, 'failure_value', null, { type: 'null' }, { execute: async () => { throw new Error('boom') } })
  const result = await execute(ctx, 'failure_value')
  assert.equal(result.isError, true)
  assert.match(result.error.message, /cannot replace the value of a failed result/)
  assert.ok(!Object.hasOwn(result, 'value'))
  assert.ok(!JSON.stringify(result).includes(secret))
  register(ctx, 'failure_secret_value', null, { type: 'null' }, { execute: async () => { throw new Error('boom') } })
  const defended = await execute(ctx, 'failure_secret_value')
  assert.equal(defended.isError, true)
  assert.match(defended.content[0].text, /This error result was withheld/)
  assert.ok(!Object.hasOwn(defended, 'value'))
  assert.ok(!JSON.stringify(defended).includes(secret))
})

test('真实 ToolRuntime 扣留不安全的工具提供上下文', { skip: !runtime && 'Install runtime dependencies or set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t)
  // 工具结果获得 additionalContexts 的真实途径是围绕派发的包装器。
  ctx.on('tools/execute', async (exec, next) => {
    const result = await next()
    const message = exec.name === 'contexts_secret' ? { role: 'user', content: [{ type: 'text', text: secret }] }
      : exec.name === 'contexts_clean' ? { role: 'user', content: [{ type: 'text', text: 'plain' }] }
      : exec.name === 'contexts_image' ? { role: 'user', content: [{ type: 'image', attachment: { name: 'shot.png' } }] }
      : exec.name === 'contexts_image_hit' ? { role: 'user', content: [{ type: 'image', attachment: { name: `shot ${secret}.png` } }] }
      : exec.name === 'contexts_sourced' ? { role: 'user', content: [{ type: 'text', text: 'ok' }], source: { summary: secret } }
      : exec.name === 'contexts_unknown' ? { role: 'user', content: [{ type: 'text', text: 'x'.repeat(8 * 1024 * 1024 + 1) }] }
      : undefined
    return message === undefined ? result : { ...result, additionalContexts: [message] }
  })
  // 判定上下文追加在工具提供的上下文之后，绝不替换。
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const decision = await next()
    if (exec.name !== 'contexts_clean') return decision
    return { ...decision, additionalContexts: [{ role: 'user', content: [{ type: 'text', text: 'policy' }] }] }
  })
  register(ctx, 'plain_result', 'ok')
  const plain = await execute(ctx, 'plain_result')
  assert.equal(plain.isError, false)
  assert.ok(!Object.hasOwn(plain, 'additionalContexts'))
  register(ctx, 'contexts_secret', 'ok')
  const hit = await execute(ctx, 'contexts_secret')
  assert.equal(hit.isError, true)
  assert.match(hit.content[0].text, /withheld/)
  assert.ok(!JSON.stringify(hit).includes(secret))
  register(ctx, 'contexts_sourced', 'ok')
  const sourced = await execute(ctx, 'contexts_sourced')
  assert.equal(sourced.isError, true)
  assert.match(sourced.content[0].text, /withheld/)
  assert.ok(!JSON.stringify(sourced).includes(secret))
  register(ctx, 'contexts_clean', 'ok')
  const clean = await execute(ctx, 'contexts_clean')
  assert.equal(clean.isError, false)
  assert.deepEqual(clean.additionalContexts.map(message => message.content[0].text), ['plain', 'policy'])
  // 当每个字段都可证明干净时，非文本上下文被允许。
  register(ctx, 'contexts_image', 'ok')
  const image = await execute(ctx, 'contexts_image')
  assert.equal(image.isError, false)
  assert.equal(image.additionalContexts[0].content[0].type, 'image')
  register(ctx, 'contexts_image_hit', 'ok')
  const imageHit = await execute(ctx, 'contexts_image_hit')
  assert.equal(imageHit.isError, true)
  assert.match(imageHit.content[0].text, /withheld/)
  assert.ok(!JSON.stringify(imageHit).includes(secret))
  register(ctx, 'contexts_unknown', 'ok')
  const unknown = await execute(ctx, 'contexts_unknown')
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /withheld/)
})

test('真实 ToolRuntime 遮罩推理与工具调用内容，并扣留未知块', { skip: !runtime && 'Install runtime dependencies or set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t)
  const results = []
  ctx.on('tools/result', (_exec, result) => results.push(result))
  register(ctx, 'reasoning_result', 'ok', { type: 'string' }, { output: { schema: { type: 'string' }, render: () => [{ type: 'reasoning', text: `thinking ${secret}` }] } })
  const reasoning = await execute(ctx, 'reasoning_result')
  assert.equal(reasoning.isError, false)
  assert.equal(reasoning.content[0].text, 'thinking [REDACTED:provider]')
  assert.ok(!JSON.stringify(reasoning).includes(secret))
  register(ctx, 'call_result', 'ok', { type: 'string' }, { output: { schema: { type: 'string' }, render: () => [{ type: 'tool-call', id: 'c1', name: 'echo', arguments: `{"token":"${secret}"}` }] } })
  const call = await execute(ctx, 'call_result')
  assert.equal(call.isError, false)
  assert.equal(call.content[0].arguments, '{"token":"[REDACTED:provider]"}')
  assert.ok(!JSON.stringify(call).includes(secret))
  register(ctx, 'unknown_result', 'ok', { type: 'string' }, { output: { schema: { type: 'string' }, render: () => [{ type: 'custom-block', payload: secret }] } })
  const unknown = await execute(ctx, 'unknown_result')
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /withheld/)
  assert.ok(!JSON.stringify(unknown).includes(secret))
  assert.ok(results.length >= 3)
  for (const result of results) assert.ok(!JSON.stringify(result).includes(secret))
})

test('真实 ToolRuntime 在提升后的扫描边界内接纳真实工具形状', { skip: !runtime && 'Install runtime dependencies or set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t)
  const maskedRender = () => [{ type: 'text', text: `ok ${secret}` }]
  register(ctx, 'large_array', Array.from({ length: 2000 }, () => 'plain'), { type: 'array' }, { output: { schema: { type: 'array' }, render: maskedRender } })
  const large = await execute(ctx, 'large_array')
  assert.equal(large.isError, false)
  assert.equal(large.value.length, 2000)
  assert.equal(large.content[0].text, 'ok [REDACTED:provider]')
  assert.ok(!JSON.stringify(large.content).includes(secret))
  assert.ok(!JSON.stringify(large.value).includes(secret))
  const manyKeys = Object.fromEntries(Array.from({ length: 1100 }, (_, index) => [`k${index}`, 'plain']))
  register(ctx, 'many_keys', manyKeys, { type: 'object' }, { output: { schema: { type: 'object' }, render: maskedRender } })
  const keys = await execute(ctx, 'many_keys')
  assert.equal(keys.isError, false)
  assert.equal(Object.keys(keys.value).length, 1100)
  assert.equal(keys.content[0].text, 'ok [REDACTED:provider]')
  assert.ok(!JSON.stringify(keys.content).includes(secret))
  let ten = { leaf: 'plain' }
  for (let level = 0; level < 10; level++) ten = { next: ten }
  register(ctx, 'nested_ten', ten, { type: 'object' }, { output: { schema: { type: 'object' }, render: maskedRender } })
  const tenResult = await execute(ctx, 'nested_ten')
  assert.equal(tenResult.isError, false)
  assert.deepEqual(tenResult.value, ten)
  assert.equal(tenResult.content[0].text, 'ok [REDACTED:provider]')
  let deep = { leaf: 'plain' }
  for (let level = 0; level < 40; level++) deep = { next: deep }
  register(ctx, 'nested_deep', deep, { type: 'object' }, { output: { schema: { type: 'object' }, render: maskedRender } })
  const deepResult = await execute(ctx, 'nested_deep')
  assert.equal(deepResult.isError, true)
  assert.match(deepResult.content[0].text, /This result was withheld/)
  assert.match(deepResult.error.message, /withheld/)
  assert.ok(!Object.hasOwn(deepResult, 'value'))
  assert.ok(!JSON.stringify(deepResult).includes(secret))
})

test('真实 ToolRuntime 在实测基线上投影 presentationMeta', { skip: !runtime && 'Install runtime dependencies and set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t)
  const counts = { clean: 0, replace: 0 }
  register(ctx, 'meta_clean', 'ok', { type: 'string' }, { output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }], presentationMeta: () => { counts.clean++; return { label: 'public' } } } })
  assert.equal((await execute(ctx, 'meta_clean')).isError, false)
  // 仅管道：为被接受的正文值投影一次。
  assert.equal(counts.clean, 1)
  register(ctx, 'meta_replace', secret, { type: 'string' }, { output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }], presentationMeta: () => { counts.replace++; return { label: 'public' } } } })
  assert.equal((await execute(ctx, 'meta_replace')).isError, false)
  // 管道 2（正文 + 替换）+ 本钩子 1 = 3；该钩子贡献一次调用。
  assert.equal(counts.replace, 3)
})

test('真实 ToolRuntime PTC 桥将程序值与持久内容分离；日志钩子独立运行', { skip: !runtime && 'Install runtime dependencies or set DSH_RUNTIME_PATH' }, async t => {
  const ctx = await setup(t, { ptc: true })
  // 0.2.2：PTC 执行是独立的 executor 插件（在上方挂载）。运行时
  // 类在构造时将自己注册为 `ptcRuntime`，并解析该服务。
  class FixturePtcRuntime extends runtime.ptc.PtcRuntime {
    language = 'typescript'
    isolation = 'synthetic-in-process'
    constructor(inner) { super(inner) }
    resolve(request) { return { ...request, cwd: process.cwd(), timeoutMs: 1000 } }
    async run(request) {
      const functions = request.bindings[0].functions
      assert.equal(await functions.string_result({}), '[REDACTED:provider]')
      await assert.rejects(functions.object_result({}), error => /withheld/.test(error.message) && !error.message.includes(secret))
      await assert.rejects(functions.failure({}), error => /withheld/.test(error.message) && !error.message.includes(secret))
      await assert.rejects(functions.custom_log({}), error => /withheld/.test(error.message) && !error.message.includes(secret))
      assert.equal(await functions.finalized({}), 'safe canonical value')
      return { logs: [], value: 'completed' }
    }
  }
  await ctx.plugin(FixturePtcRuntime)
  register(ctx, 'string_result', secret)
  register(ctx, 'object_result', { token: secret }, { type: 'object' })
  register(ctx, 'failure', null, { type: 'null' }, { execute: async () => { throw new Error(secret) } })
  // 未知块类型只以被扣留的结果内容形式进入持久 PTC 日志。
  register(ctx, 'custom_log', 'ok', { type: 'string' }, { output: { schema: { type: 'string' }, render: () => [{ type: 'custom-block', payload: secret }] } })
  // 定义定稿发生在 post 之后；独立日志钩子对其遮罩。
  register(ctx, 'finalized', 'safe canonical value', { type: 'string' }, { finalizeContent: () => [{ type: 'text', text: secret }] })
  const events = []
  // 0.2.2 为释放效果需要 Agent 上下文，以及一个工作目录服务。
  const agent = { ctx, session: { header: { cwd: process.cwd() }, append: (type, data) => events.push({ type, data }) } }
  const result = await execute(ctx, 'run_code', { arguments: { code: 'fixture', description: 'Redaction bridge fixture' }, agent })
  assert.equal(result.isError, false)
  const settled = events.filter(event => event.type === 'tool/ptc-dispatch')
  assert.equal(settled.length, 5)
  for (const event of settled) assert.ok(!JSON.stringify(event.data.content).includes(secret))
  assert.ok(settled.every(event => !Object.hasOwn(event.data, 'value')))
})
