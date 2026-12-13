// dsh-guardrails 目标设计的真实运行时隔离验收测试
// （docs/ technical-details + DSR-025…027），经由
// test/fixtures/target-runtime/runtime-harness.mjs 对真实 DSH 0.2.2-rc.2 运行时运行。
//
// 环境契约：
// - 运行时仅通过 DSH_RUNTIME_PATH 定位（launcher 的 versions/0.2.2-rc.2、
//   其包目录，或 package.json 路径）。没有它则每个测试跳过。
// - 不启动 DSH 实例、不写 profile、不运行破坏性命令。
//   每个目标都是 os.tmpdir() 下受管的 mkdtemp 目录；工具主体是
//   计数空操作；唯一的变更是 harness 自身写入 fixture 以及
//   清理同一批 fixture。
//
// 矩阵目标（docs/technical-details/工程结构与测试体系.md）：
//   AC-01b / GT-10  经真实管道的 20/21 删除边界
//   AC-01f          受保护文件读取确认
//   GT-02 / GF-07   前置的 pre-execute 短路仍在最终守卫处拒绝
//   GT-09 / DSR-027 外层 run_code 通过；SDK 内层 apply_patch 的派发按
//                   每次派发判定，不由外层程序重新清点
//   GT-12           删除分析之外的工具保持 DSH 权限流程
//   GT-13           真实 ApprovalService never 策略拒绝确认
//   GT-14 (real)    官方可选 apply_patch 定义（dsh-tool-fs 覆盖于
//                   dsh-fs-local，applyPatch: true）在此组合中注册并派发，
//                   由门禁判定整个 patch
//   GT-14 (gate)    以合成 apply_patch 注册做整 patch 判定——
//                   仅覆盖门禁 parsePatch 层的判定与计数，
//                   针对 patch 文本；它不是实时注册证据（GT-01）
//
// 门禁用例针对 docs/ 的目标契约编写。它们运行
// 包入口（index.js: apply/Config/name/inject）；当提供运行时锚点时，
// 入口导入失败会让受影响测试失败而非跳过——
// 集成缺陷绝不可伪装成环境跳过。跳过绝不等于通过
// （工程结构与测试体系.md 判决规则）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import * as harness from './fixtures/target-runtime/runtime-harness.mjs'

const runtimeSkip = !harness.runtime && harness.runtimeSkipReason
let gate
let gateImportError
if (harness.runtime) {
  try {
    gate = await import('../dist/index.js')
  } catch (error) {
    gateImportError = error
  }
}
const gateSkip = runtimeSkip

/** Fail the calling gate test loudly when the entry cannot load. */
function gateOrThrow() {
  if (gateImportError) throw gateImportError
  if (!gate) throw new Error('dsh-guardrails entry (index.js) did not load')
  return gate
}

/**
 * 以配置为 `ask` 的真实 ApprovalService 挂载真实运行时组合
 * （harness 的 `real-never` 选项只能配置为 `never`）。测试随后可追加
 * `approval/policy` 会话事件以建立会话级覆盖，这正是本 fixture 要演练的
 * 生产路径。
 */
async function mountRealApproval(t, { root, gateModule, config }) {
  const rt = harness.runtime
  const ctx = new rt.cordis.Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(rt.prompt.default)
  await ctx.plugin(rt.tools.default)
  await ctx.plugin(rt.native)
  ctx.provide('workingDirectory', { get: () => root, ensure: async () => root })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: root }) })
  const fsLocal = await harness.loadRuntimePackage('@deepseek-ai/dsh-fs-local')
  await ctx.plugin(fsLocal.default, { cwd: root })
  await ctx.plugin(rt.projections.default)
  await ctx.plugin(rt.userApproval.default, { policy: 'ask' })
  await ctx.plugin({ name: 'guardrails-test-mount', inject: ['tools'], apply: gateModule.apply }, config ?? {})
  return ctx
}

test('harness: 真实运行时组合恰好派发一次普通工具', { skip: runtimeSkip }, async t => {
  const { ctx, root } = await harness.mount(t, { label: 'selfcheck' })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'note', counter)
  const observed = harness.observePreExecute(ctx).log
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'note', { text: 'x' })
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(counter.calls, 1, '工具主体恰好派发一次')
  assert.deepEqual(observed.map(entry => entry.name), ['note'], '追加的观察者看到了转发的执行')
})

test('AC-01b: 20 文件的 pwsh 删除放行，并派发一次主体', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'twenty')
  const dir = await harness.writeTree(root, 'delete-me', 20)
  const { ctx, approvalRequests } = await harness.mount(t, { label: 'gate', workingDirectory: root, gate: gateOrThrow() })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'pwsh', counter)
  const observed = harness.observePreExecute(ctx).log
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'pwsh',
    { command: `Remove-Item -LiteralPath ${harness.psLiteral(dir)} -Recurse -Force` })
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(counter.calls, 1, '阈值内的普通删除派发一次主体')
  assert.equal(approvalRequests.length, 0, '阈值内的删除无需确认')
  assert.deepEqual(observed.map(entry => entry.name), ['pwsh'])
})

test('AC-01b: 21 文件的 pwsh 删除确认一次、拒绝，且绝不派发', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'twentyone')
  const dir = await harness.writeTree(root, 'delete-me', 21)
  const { ctx, approvalRequests } = await harness.mount(t, { label: 'gate', workingDirectory: root, gate: gateOrThrow(), approval: 'rejected' })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'pwsh', counter)
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'pwsh',
    { command: `Remove-Item -LiteralPath ${harness.psLiteral(dir)} -Recurse -Force` })
  assert.equal(result.isError, true, '超过阈值时调用被拒绝')
  assert.equal(counter.calls, 0, '被拒绝的删除绝不派发主体')
  assert.equal(approvalRequests.length, 1, '恰好请求了一次插件确认')
  assert.equal(existsSync(dir), true, '受管目标未被触碰')
  const message = result.error?.message ?? ''
  assert.match(message, /data\.delete\.bulk|DEL-01|at least 21|limit 20|bulk/i,
    `批量删除信号必须指明规则：${message}`)
})

test('AC-01f: 受保护文件读取询问一次，在授予被拒时拒绝', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'protected-read')
  const marked = join(root, 'id_rsa')
  const ordinary = join(root, 'ordinary.txt')
  await writeFile(marked, 'synthetic fixture only')
  await writeFile(ordinary, 'synthetic fixture only')
  const { ctx, approvalRequests } = await harness.mount(t, {
    label: 'gate', workingDirectory: root, gate: gateOrThrow(), config: { sensitiveFiles: [marked] }, approval: 'rejected',
  })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'read', counter)
  const agent = harness.makeAgent(root, ctx).agent
  const ordinaryResult = await harness.runTool(ctx, agent, 'read', { file_path: ordinary })
  assert.equal(ordinaryResult.isError, false, ordinaryResult.error?.message)
  assert.equal(counter.calls, 1)
  assert.equal(approvalRequests.length, 0, '未标记的读取无需确认')
  const protectedResult = await harness.runTool(ctx, agent, 'read', { file_path: marked })
  assert.equal(protectedResult.isError, true, '被拒绝的受保护读取被拒绝')
  assert.equal(counter.calls, 1, '被拒绝的读取绝不派发主体')
  assert.equal(approvalRequests.length, 1, '受保护读取恰好请求了一次确认')
  // 矩阵信号位于确认请求体中：规则 id 以及
  // 受保护目标文件清单（AC-01f: 确认请求体含目标文件清单）。最终拒绝
  // 在已存储判定之上渲染审批结果。
  const request = approvalRequests[0]
  assert.equal(request.toolName, 'read')
  assert.match(request.reason ?? '', /S-F1|credential\.file\.read/i,
    `确认请求指明受保护读取规则：${request.reason}`)
  assert.ok(String(request.reason).includes(marked), '确认请求列出受保护目标文件')
  assert.match(protectedResult.error?.message ?? '', /GUARDRAILS/,
    `最终拒绝由 guardrails 渲染：${protectedResult.error?.message}`)
})

test('GT-08: 审批期间被改动的受保护文件在派发前被拒绝', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'changed-after-ask')
  const marked = join(root, 'protected.txt')
  await writeFile(marked, 'initial fixture')
  const { ctx, approvalRequests } = await harness.mount(t, {
    workingDirectory: root, gate: gateOrThrow(), config: { sensitiveFiles: [marked] },
    async approval() {
      await writeFile(marked, 'second version with a different size')
      return 'allowed-once'
    },
  })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'read', counter)
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'read', { file_path: marked })
  assert.equal(approvalRequests.length, 1)
  assert.equal(counter.calls, 0)
  assert.equal(result.isError, true)
  assert.match(result.error?.message ?? '', /GUARD_SCOPE_CHANGED/)
})

test('GT-13: 无问答 UI 时真实 ApprovalService never 策略以 APPROVAL_UNAVAILABLE 拒绝', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'approval-never')
  const marked = join(root, 'id_rsa')
  const ordinary = join(root, 'ordinary.txt')
  await writeFile(marked, 'synthetic fixture only')
  await writeFile(ordinary, 'synthetic fixture only')
  const { ctx } = await harness.mount(t, {
    label: 'gate', workingDirectory: root, gate: gateOrThrow(), config: { sensitiveFiles: [marked] }, approval: 'real-never',
  })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'read', counter)
  const session = harness.realSession('target-runtime-never')
  const agent = { session, ctx }
  const ordinaryResult = await harness.runTool(ctx, agent, 'read', { file_path: ordinary })
  assert.equal(ordinaryResult.isError, false, ordinaryResult.error?.message)
  const protectedResult = await harness.runTool(ctx, agent, 'read', { file_path: marked })
  assert.equal(protectedResult.isError, true, 'never 策略在到达任何应答者之前就拒绝')
  assert.equal(counter.calls, 1, '仅普通读取被派发')
  // alwaysAsk 开启但无挂载的交互应答者时，门禁报告
  // 没有确认 UI——绝不是「用户拒绝」文本。
  const message = protectedResult.error?.message ?? ''
  assert.match(message, /APPROVAL_UNAVAILABLE: No confirmation UI is available/)
  assert.doesNotMatch(message, /The user rejected/)
  // never 策略现由门禁在审批 seam 之前解析，因此
  // 该路径上有意不写官方审批审计对。
  const types = session.snapshotEvents().map(event => event.type)
  assert.ok(!types.includes('approval/asked'))
})

test('alwaysAsk: 真实 never 策略且有交互应答者时，受保护读取经问答通道询问并授予', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'always-ask')
  const marked = join(root, 'id_rsa')
  await writeFile(marked, 'synthetic fixture only')
  const { ctx } = await harness.mount(t, {
    workingDirectory: root, gate: gateOrThrow(), config: { sensitiveFiles: [marked] }, approval: 'real-never',
  })
  const asks = []
  ctx.provide('userQuestions', {
    async ask(request) {
      asks.push(request)
      return { answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] }
    },
  })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'read', counter)
  const session = harness.realSession('target-runtime-always-ask')
  const agent = { session, ctx }
  const result = await harness.runTool(ctx, agent, 'read', { file_path: marked })
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(counter.calls, 1, '被授予的受保护读取派发了其主体')
  assert.equal(asks.length, 1, '恰好询问了一次交互问题')
  const question = asks[0].questions[0]
  assert.equal(question.intent.kind, 'approval')
  assert.ok(typeof question.detail === 'string' && question.detail.length > 0)
  // 顶层回退详情是同一段英文单段摘要。
  assert.match(question.detail, /^Confirmation needed \(this call only\): /)
  assert.doesNotMatch(question.detail, /\n/)
  assert.equal(question.detail, question.intent.display.detail.en)
  // 真实审批 seam 未介入判定：未写审批审计对。
  assert.ok(!session.snapshotEvents().some(event => event.type === 'approval/asked'))
})

test('alwaysAsk: 会话审批策略覆盖为 never 时仍经问答通道询问并授予一次调用', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'override-never')
  const marked = join(root, 'id_rsa')
  await writeFile(marked, 'synthetic fixture only')
  // 真实 ApprovalService 配置为 `ask`；never 策略来自会话
  // 覆盖事件，而非 config.policy——即生产会话切换路径。
  const ctx = await mountRealApproval(t, { root, gateModule: gateOrThrow(), config: { sensitiveFiles: [marked] } })
  const asks = []
  ctx.provide('userQuestions', {
    async ask(request) {
      asks.push(request)
      return { answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] }
    },
  })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'read', counter)
  const session = harness.realSession('target-runtime-override-never')
  session.append('approval/policy', { policy: 'never' })
  const agent = { session, ctx }

  const runRead = id => ctx.tools.execute({
    signal: new AbortController().signal,
    agent,
    calls: [harness.toolCall('read', { file_path: marked }, id)],
  })

  const firstResponse = await runRead('read-1')
  const first = firstResponse.results[0].result
  assert.equal(first.isError, false, first.error?.message)
  assert.equal(counter.calls, 1, '被授予的受保护读取派发了一次主体')
  assert.equal(asks.length, 1, '恰好询问了一次交互问题')
  assert.equal(asks[0].questions[0].intent.kind, 'approval')
  assert.ok(!session.snapshotEvents().some(event => event.type === 'approval/asked'),
    '被覆盖的 never 策略绕过审批审计 seam')
  // 真实 post-execute 管道携带结构化确认通知。
  const notice = (firstResponse.additionalContexts ?? []).find(message => message?.source?.kind === 'dsh-guardrails')
  assert.ok(notice, '确认通知必须搭载在批量 additionalContexts 上')
  const noticeText = notice.content[0].text
  assert.match(noticeText, /^\[Guardrails\] Approved once for this call; this approval is not reusable\./)
  for (const marker of ['rule=credential.file.read', 'confirmed_by=answerer', 'channel=question-card', 'this_call_only=yes']) {
    assert.ok(noticeText.includes(marker), `通知必须包含 ${marker}：${noticeText}`)
  }
  assert.match(noticeText, /scope=Confirmation needed \(this call only\)/, `通知范围必须人读：${noticeText}`)
  assert.doesNotMatch(noticeText, /non-exempt entries:/, noticeText)
  assert.match(notice.source.summary, /credential\.file\.read/, notice.source.summary)

  // 一次性授权：第二次相同调用会再次询问并再次授予。
  const secondResponse = await runRead('read-2')
  const second = secondResponse.results[0].result
  assert.equal(second.isError, false, second.error?.message)
  assert.equal(counter.calls, 2, '第二次被授予的读取派发了其主体')
  assert.equal(asks.length, 2, '新的调用会再次询问')
  assert.ok((secondResponse.additionalContexts ?? []).some(message => message?.source?.kind === 'dsh-guardrails'),
    '第二次确认也产生了通知')
})

test('GT-12: 删除分析之外的已注册工具保持 DSH 权限流程', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'unwired')
  const { ctx, approvalRequests } = await harness.mount(t, { label: 'gate', workingDirectory: root, gate: gateOrThrow() })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'cleanup_cache', counter)
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'cleanup_cache', { anything: true })
  assert.equal(result.isError, false, `未接入的工具透传：${result.error?.message}`)
  assert.equal(counter.calls, 1, 'DSH 管道派发了未接入工具的主体')
  assert.equal(approvalRequests.length, 0, 'guardrails 未对未接入工具添加删除检查')
})

test('GT-02/GF-07: 前置的 pre-execute 短路仍在最终守卫处以零派发拒绝', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'shortcircuit')
  const { ctx } = await harness.mount(t, { label: 'gate', workingDirectory: root, gate: gateOrThrow() })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'pwsh', counter)
  const agent = harness.makeAgent(root, ctx).agent
  const args = { command: 'Get-Location' }
  // 前置监听器不经 next() 结束瀑布：门禁从不分析
  // 该执行，因此同步守卫必须以缺少可信结果为由拒绝。
  const shortCircuit = ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true })
  const denied = await harness.runTool(ctx, agent, 'pwsh', args)
  shortCircuit()
  assert.equal(denied.isError, true, '被短路的执行没有可信分析并被拒绝')
  assert.equal(counter.calls, 0, '被拒绝的执行绝不派发其主体')
  assert.match(denied.error?.message ?? '', /guardrails|analysis/i,
    `拒绝指明缺失的 guardrails 分析：${denied.error?.message}`)
  // 没有短路时，同一调用正常通过门禁。
  const allowed = await harness.runTool(ctx, agent, 'pwsh', args)
  assert.equal(allowed.isError, false, allowed.error?.message)
  assert.equal(counter.calls, 1)
})

test('直接读取已标记文件的程序在 PTC 执行前需要审批', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'ptc-protected-read')
  const marked = join(root, 'vault.txt')
  await writeFile(marked, 'synthetic fixture')
  let runs = 0
  const ptcRuntime = harness.fixturePtcRuntime(async () => { runs++; return { logs: [], value: 'executed' } })
  const { ctx, approvalRequests } = await harness.mount(t, {
    workingDirectory: root, gate: gateOrThrow(), executor: 'ptc', ptcRuntime, config: { sensitiveFiles: [marked] },
  })
  const agent = harness.makeAgent(root, ctx).agent
  const result = await harness.runTool(ctx, agent, 'run_code', {
    code: `import { readFile } from 'node:fs/promises'; return await readFile('vault.txt', 'utf8')`,
    description: 'Synthetic program file-read fixture',
  })
  assert.equal(result.isError, true)
  assert.equal(runs, 0)
  assert.equal(approvalRequests.length, 1)
  assert.match(approvalRequests[0].reason, /credential\.file\.read/)
})

test('GT-09: 外层 run_code 通过，其 SDK 内层 apply_patch 恰好派发一次', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'ptc-once')
  const target = join(root, 'obsolete.txt')
  await writeFile(target, 'x')
  const counter = { calls: 0 }
  const ptcRuntime = harness.fixturePtcRuntime(async spec => {
    const { functions } = spec.bindings[0]
    return { logs: [], value: await functions.apply_patch({ input: harness.patchText([{ kind: 'delete', path: target }]) }) }
  })
  const { ctx, approvalRequests } = await harness.mount(t, {
    label: 'gate', workingDirectory: root, gate: gateOrThrow(), executor: 'ptc', ptcRuntime, approval: 'rejected',
  })
  harness.registerCounting(ctx, 'apply_patch', counter)
  const observed = harness.observePreExecute(ctx).log
  const program = `return await tools.apply_patch({ input: ${JSON.stringify(harness.patchText([{ kind: 'delete', path: target }]))} })`
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'run_code',
    { code: program, description: 'SDK inner dispatch fixture' })
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(result.value?.result, 'synthetic-noop', '内层工具值经程序返回')
  assert.equal(counter.calls, 1, 'SDK 内层 apply_patch 恰好派发一次其主体')
  assert.equal(approvalRequests.length, 0, '普通内层目标无需确认')
  const names = observed.map(entry => entry.name)
  assert.ok(names.includes('run_code'), '外层 run_code 执行通过门禁')
  assert.ok(names.includes('apply_patch'), 'SDK 内层执行作为自身调用通过门禁')
  const outer = observed.find(entry => entry.name === 'run_code')
  const inner = observed.find(entry => entry.name === 'apply_patch')
  assert.equal(inner.nested, true, '内层执行携带父 token')
  assert.equal(outer.nested, false)
  assert.notEqual(outer.execution, inner.execution, '外层与内层是不同的 ToolExecution 对象')
})

test('GT-09/DSR-027: SDK 内层 apply_patch 目标按每次派发判定，不由外层程序重新清点', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'ptc-no-double')
  const files = []
  for (let i = 0; i < 21; i += 1) files.push(join(root, `v${i}.txt`))
  for (const file of files) await writeFile(file, 'x')
  const bulkPatch = harness.patchText(files.map(path => ({ kind: 'delete', path })))
  const counter = { calls: 0 }
  const ptcRuntime = harness.fixturePtcRuntime(async spec => {
    const { functions } = spec.bindings[0]
    let inner
    try {
      inner = { ok: true, value: await functions.apply_patch({ input: bulkPatch }) }
    } catch (error) {
      inner = { ok: false, message: String(error?.message ?? error) }
    }
    return { logs: [], value: inner }
  })
  const { ctx, approvalRequests } = await harness.mount(t, {
    label: 'gate', workingDirectory: root, gate: gateOrThrow(), executor: 'ptc', ptcRuntime, approval: 'rejected',
  })
  harness.registerCounting(ctx, 'apply_patch', counter)
  const observed = harness.observePreExecute(ctx).log
  const program = [
    'let inner',
    `try { inner = { ok: true, value: await tools.apply_patch({ input: ${JSON.stringify(bulkPatch)} }) } }`,
    'catch (error) { inner = { ok: false, message: String(error?.message ?? error) } }',
    'return inner',
  ].join('\n')
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'run_code',
    { code: program, description: 'SDK inner bulk fixture' })
  assert.equal(result.isError, false, `外层程序本身完成：${result.error?.message}`)
  assert.equal(result.value?.result?.ok, false, '内层批量 patch 在程序内被拒绝')
  assert.equal(counter.calls, 0, '被拒绝的内层 apply_patch 绝不派发其主体')
  assert.equal(approvalRequests.length, 1,
    '仅内层派发确认了批量 patch——外层程序未重新清点它')
  assert.equal(approvalRequests[0].toolName, 'apply_patch', 'SDK 派发为其自身工具请求了审批')
  assert.equal(observed.filter(entry => entry.name === 'run_code').length, 1, '外层 run_code 到达门禁一次')
  assert.match(result.value?.result?.message ?? '', /data\.delete\.bulk|DEL-01|at least 21|limit 20|bulk/i,
    '内层拒绝携带批量删除信号')
  assert.equal(files.every(file => existsSync(file)), true, '受管目标未被触碰')
})

test('GT-14 (gate 层): 小型混合 apply_patch 按整个 patch 判定并派发一次；纯更新不询问', { skip: gateSkip }, async t => {
  // 覆盖声明：本测试使用合成 apply_patch 注册以直接到达
  // 门禁。它覆盖门禁的整 patch parsePatch 判定、计数与
  // 派发决策——不涉及官方 dsh-tool-fs 工具如何注册或
  // 执行（真实定义用例是下方的 GT-14 (real) 测试；实时 bundle
  // 注册证据按 GT-01 仍属 Inspect/组合检查）。
  const root = await harness.fixtureRoot(t, 'patch-mixed')
  const removable = join(root, 'obsolete.txt')
  const editable = join(root, 'edited.txt')
  const updated = join(root, 'touched.txt')
  await writeFile(removable, 'x')
  await writeFile(editable, 'old line\n')
  await writeFile(updated, 'old line\n')
  const { ctx, approvalRequests } = await harness.mount(t, { label: 'gate', workingDirectory: root, gate: gateOrThrow(), approval: 'rejected' })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'apply_patch', counter)
  const agent = harness.makeAgent(root, ctx).agent
  // 一次删除（1 ≤ 20，非受保护）加一次内容更新：对整个 patch 的
  // 单次判定，放行，主体派发一次。
  const mixed = await harness.runTool(ctx, agent, 'apply_patch', { input: harness.patchText([
    { kind: 'delete', path: removable },
    { kind: 'update', path: editable, remove: ['old line'], add: ['new line'] },
  ]) })
  assert.equal(mixed.isError, false, mixed.error?.message)
  assert.equal(counter.calls, 1)
  assert.equal(approvalRequests.length, 0)
  // 操作全为内容更新的 patch 不含删除候选，
  // 即便其 hunk 文本提到看起来像删除的内容词。
  const updates = await harness.runTool(ctx, agent, 'apply_patch', { input: harness.patchText([
    { kind: 'update', path: updated, remove: ['old line'], add: ['deleted line placeholder'] },
  ]) })
  assert.equal(updates.isError, false, updates.error?.message)
  assert.equal(counter.calls, 2)
  assert.equal(approvalRequests.length, 0, '纯更新不产生确认')
})

test('GT-14 (gate 层): 21 删除的 apply_patch 对整个 patch 确认一次，并以零派发拒绝', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'patch-bulk')
  const files = []
  for (let i = 0; i < 21; i += 1) files.push(join(root, `v${i}.txt`))
  for (const file of files) await writeFile(file, 'x')
  const { ctx, approvalRequests } = await harness.mount(t, { label: 'gate', workingDirectory: root, gate: gateOrThrow(), approval: 'rejected' })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'apply_patch', counter)
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'apply_patch',
    { input: harness.patchText(files.map(path => ({ kind: 'delete', path }))) })
  assert.equal(result.isError, true, '整个 patch 在阈值之上被拒绝')
  assert.equal(counter.calls, 0, '被拒绝的 patch 绝不派发工具主体')
  assert.equal(approvalRequests.length, 1, '整个 patch 恰好产生一次确认')
  assert.equal(files.every(file => existsSync(file)), true, '受管目标未被触碰')
  assert.match(result.error?.message ?? '', /data\.delete\.bulk|DEL-01|at least 21|limit 20|bulk/i,
    `批量删除信号必须指明规则：${result.error?.message}`)
})

test('GT-14 (real): 官方可选 apply_patch 定义注册、通过门禁并真正应用', { skip: gateSkip }, async t => {
  // 官方组合 seam 是公开的：`@deepseek-ai/dsh-fs-local` 提供 `ctx.fs`
  // 而 `@deepseek-ai/dsh-tool-fs` 仅在其 `applyPatch`
  // 配置为 true 时注册 `apply_patch`（README Configuration 表）。此处的挂载失败是环境
  // 事实，而非门禁判定，因此以挂载错误跳过；gate 层 GT-14
  // 测试仍覆盖整 patch 判定。
  const root = await harness.fixtureRoot(t, 'patch-real')
  const removable = 'obsolete.txt'
  const editable = 'edited.txt'
  await writeFile(join(root, removable), 'x')
  await writeFile(join(root, editable), 'old line\n')
  const { ctx, approvalRequests } = await harness.mount(t, { label: 'gate', workingDirectory: root, gate: gateOrThrow(), approval: 'rejected' })
  const toolFs = await harness.loadRuntimePackage('@deepseek-ai/dsh-tool-fs')
  await ctx.plugin({ name: toolFs.name, inject: toolFs.inject, apply: toolFs.apply, Config: toolFs.Config }, {
    read: false, readImage: false, write: false, edit: false, applyPatch: true,
    readLimit: 2000, readMaxLineLength: 2000, readMaxBytes: 51200, readStreamMinSize: 10485760,
  })
  const agent = harness.makeAgent(root, ctx).agent
  assert.equal(ctx.tools.executable('apply_patch', agent)?.name, 'apply_patch',
    '官方 apply_patch 定义由 applyPatch: true 注册')
  const observed = harness.observePreExecute(ctx).log
  // 会话相对 patch 路径（官方 apply_patch 契约）：一次删除加一次
  // 内容更新，按整个 patch 判定，然后真正应用到受管目标。
  const result = await harness.runTool(ctx, agent, 'apply_patch', { input: harness.patchText([
    { kind: 'delete', path: removable },
    { kind: 'update', path: editable, remove: ['old line'], add: ['new line'] },
  ]) })
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(approvalRequests.length, 0, '阈值内非受保护 patch 无需确认')
  assert.equal(existsSync(join(root, removable)), false, '删除操作确实移除了 fixture 文件')
  assert.equal(readFileSync(join(root, editable), 'utf8'), 'new line\n', '更新操作确实已应用')
  assert.ok(observed.some(entry => entry.name === 'apply_patch'), '官方 apply_patch 执行通过门禁')
})

// 批量删除确认后授予，主体恰好派发一次且只询问一次。
test('批量删除授予一次后恰好派发一次主体', { skip: gateSkip }, async t => {
  const root = await harness.fixtureRoot(t, 'grant-once')
  const dir = await harness.writeTree(root, 'delete-me', 21)
  const { ctx, approvalRequests } = await harness.mount(t, {
    label: 'gate', workingDirectory: root, gate: gateOrThrow(), approval: 'allowed-once',
  })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'pwsh', counter)
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'pwsh',
    { command: `Remove-Item -LiteralPath ${harness.psLiteral(dir)} -Recurse -Force` })
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(counter.calls, 1, '授予后主体恰好派发一次')
  assert.equal(approvalRequests.length, 1, '恰好询问一次')
})

// 可控审批闸门：每个请求按 toolName 记录并挂起，由测试逐项放行或拒绝；
// 带安全超时，缺回调时不会永久挂住。
function approvalGate({ expected = 1, safetyMs = 10000 } = {}) {
  const entered = []
  const waiters = []
  let resolveAllEntered
  const allEntered = new Promise(resolve => { resolveAllEntered = resolve })
  const approval = (request) => {
    entered.push(request)
    if (entered.length >= expected) resolveAllEntered()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('approval gate safety timeout')), safetyMs)
      waiters.push({ toolName: request.toolName, settle: (outcome) => { clearTimeout(timer); resolve(outcome) } })
    })
  }
  /** 等全部请求进入后，按 toolName 精确放行/拒绝（不依赖到达顺序）。 */
  const decide = async (map) => {
    await allEntered
    for (const waiter of waiters) waiter.settle(map[waiter.toolName])
    return entered.map(request => request.toolName)
  }
  return { approval, decide, entered }
}

// 等候审批期间取消调用：拒绝且零派发。
test('等候审批期间取消调用：拒绝且零派发', { skip: gateSkip, timeout: 30000 }, async t => {
  const root = await harness.fixtureRoot(t, 'cancel-while-asking')
  const dir = await harness.writeTree(root, 'delete-me', 21)
  const { ctx, approvalRequests } = await harness.mount(t, {
    label: 'gate', workingDirectory: root, gate: gateOrThrow(),
    // 永不自行结算的审批；由 abort 驱动取消。测试超时是最后的兜底。
    approval: () => new Promise(() => {}),
  })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'pwsh', counter)
  const controller = new AbortController()
  const pendingResult = harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'pwsh',
    { command: `Remove-Item -LiteralPath ${harness.psLiteral(dir)} -Recurse -Force` }, controller.signal)
  while (approvalRequests.length < 1) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(approvalRequests.length, 1, '取消前审批已被请求')
  controller.abort()
  const result = await pendingResult
  assert.equal(result.isError, true, '取消的调用被拒绝')
  assert.equal(counter.calls, 0, '取消绝不派发主体')
  assert.match(result.error?.message ?? '', /APPROVAL_CANCELLED|CANCEL/i, `拒绝指明取消：${result.error?.message}`)
})

// 等候审批期间卸载插件：在途调用随生命周期中止并零派发。
// 仅断言在途调用的中止结果；卸载后不再有门禁保护，故不在此断言后续调用的安全性。
test('等候审批期间卸载插件：在途调用被中止且零派发', { skip: gateSkip, timeout: 30000 }, async t => {
  const root = await harness.fixtureRoot(t, 'unmount-while-asking')
  const dir = await harness.writeTree(root, 'delete-me', 21)
  const { ctx, approvalRequests } = await harness.mount(t, {
    label: 'gate', workingDirectory: root, gate: gateOrThrow(),
    // 永不自行结算的审批；由卸载驱动中止。测试超时是最后的兜底。
    approval: () => new Promise(() => {}),
  })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'pwsh', counter)
  const pendingResult = harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'pwsh',
    { command: `Remove-Item -LiteralPath ${harness.psLiteral(dir)} -Recurse -Force` })
  while (approvalRequests.length < 1) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(approvalRequests.length, 1, '卸载前审批已被请求')
  ctx.fiber.dispose()
  const result = await pendingResult
  assert.equal(result.isError, true, '卸载中止了在途调用')
  assert.equal(counter.calls, 0, '被中止的调用绝不派发主体')
})

// 并发审批隔离：两个不同工具的在途调用都需要审批；两个请求都进入后，
// 按 toolName 精确授予其一、拒绝另一，证明各调用按自身身份独立判定与派发，
// 而不是靠到达顺序或共享总数。
test('并发在途调用按工具身份分别审批与派发', { skip: gateSkip, timeout: 30000 }, async t => {
  const root = await harness.fixtureRoot(t, 'concurrent-approval')
  const pwshDir = await harness.writeTree(root, 'pwsh-bulk', 21)
  const patchFiles = []
  for (let i = 0; i < 21; i += 1) patchFiles.push(join(root, `p${i}.txt`))
  for (const file of patchFiles) await writeFile(file, 'x')
  const gate = approvalGate({ expected: 2 })
  const { ctx } = await harness.mount(t, {
    label: 'gate', workingDirectory: root, gate: gateOrThrow(), approval: gate.approval,
  })
  const pwshCounter = { calls: 0 }
  const patchCounter = { calls: 0 }
  harness.registerCounting(ctx, 'pwsh', pwshCounter)
  harness.registerCounting(ctx, 'apply_patch', patchCounter)
  const agent = harness.makeAgent(root, ctx).agent

  const pwshCall = harness.runTool(ctx, agent, 'pwsh',
    { command: `Remove-Item -LiteralPath ${harness.psLiteral(pwshDir)} -Recurse -Force` })
  const patchCall = harness.runTool(ctx, agent, 'apply_patch',
    { input: harness.patchText(patchFiles.map(path => ({ kind: 'delete', path }))) })

  // 两个请求都进入后按 toolName 精确决定：pwsh 授予一次，apply_patch 拒绝。
  const asked = await gate.decide({ pwsh: 'allowed-once', apply_patch: 'rejected' })
  assert.deepEqual([...asked].sort(), ['apply_patch', 'pwsh'], '两个工具各自发起了审批请求')

  const [pwshResult, patchResult] = await Promise.all([pwshCall, patchCall])
  assert.equal(pwshResult.isError, false, pwshResult.error?.message)
  assert.equal(pwshCounter.calls, 1, '被授予的 pwsh 主体恰好派发一次')
  assert.equal(patchResult.isError, true, '被拒绝的 apply_patch 调用被拒绝')
  assert.equal(patchCounter.calls, 0, '被拒绝的 apply_patch 绝不派发主体')
  assert.equal(patchFiles.every(file => existsSync(file)), true, '被拒绝的 patch 目标未被触碰')
})
