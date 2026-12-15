// target-host — DSH host 适配器的门控接线测试。
//
// 这些测试以裸 Node 针对注入的伪造适配器（analyzer、evidence、
// decision、renderer、policy）以及一个记录
// effects、guards 与 `tools/pre-execute` 监听器的最小伪造 Cordis 上下文运行。它们验证门禁的
// 可观察契约：前门分类（保留的 run_code 传输、
// 形状校验的定义）、分析管道（覆盖
// 官方 ctx.fs.resolve/stat 签名的 fsProvider 包装）、有界的插件自有
// 审批、审批后完整复查（重跑 planning/analysis + diff
// 语义 + 证据版本 + 实时策略，有界再审批），以及
// 最终带一次性消耗的单调 WeakMap 守卫。此处镜像的官方 DSH
// 契约来自 0.3.0-rc.2 运行时，并记录在
// src/adapter/dsh-input.js。

import test from 'node:test'
import assert from 'node:assert/strict'

import { installGate, displayReasonOf } from '../dist/src/adapter/dsh-gate.js'
import {
  planExecution,
  requiresAnalysis,
  hasInlineHttpCredential,
  sessionCwd,
  effectiveCwd,
  resolveDefinition,
} from '../dist/src/adapter/dsh-input.js'

// ---------------------------------------------------------------------------
// 最小伪造 Cordis 上下文

let activeDefinitions = {}

function fakeCtx({ services = {}, definitions = {} } = {}) {
  activeDefinitions = definitions
  const state = { effects: [], guards: [], listeners: [], calls: { fsResolve: [], fsStat: [] } }
  // 在真实运行时 ctx.fs 与 ctx.get('fs') 是同一个挂载的
  // FsProvider；在伪造中镜像该同一性。
  services.fs = services.fs ?? {
    async resolve(target, options) {
      state.calls.fsResolve.push({ target, options })
      return { resolved: target, cwd: options?.cwd }
    },
    async stat(target) {
      state.calls.fsStat.push(target)
      return { target }
    },
  }
  const ctx = {
    logger: { warn() {} },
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
    },
    get(key) {
      return services[key]
    },
  }
  return { ctx, state }
}

function sessionAgent(cwd = 'E:/ws') {
  return { session: { header: { cwd } } }
}

function execution({ name, args, agent = sessionAgent(), signal } = {}) {
  const definition = activeDefinitions[name]
  return {
    callId: 'call-1',
    rootCallId: 'call-1',
    name,
    arguments: args,
    agent,
    signal: signal ?? new AbortController().signal,
    ...(definition === undefined ? {} : { definition }),
  }
}

/** One official-shaped definition: declared required param plus an execute body. */
function officialDefinition(name, param) {
  return {
    name,
    execute: async () => ({}),
    ...param !== undefined
      ? { parameters: { type: 'object', properties: { [param]: { type: 'string' } }, required: [param] } }
      : {},
  }
}

const ALL_OFFICIAL = {
  pwsh: officialDefinition('pwsh', 'command'),
  bash: officialDefinition('bash', 'command'),
  terminal_send: officialDefinition('terminal_send', 'text'),
  web_fetch: officialDefinition('web_fetch', 'url'),
  read: officialDefinition('read', 'file_path'),
  read_image: officialDefinition('read_image', 'file_path'),
  write: officialDefinition('write', 'file_path'),
  edit: officialDefinition('edit', 'file_path'),
  apply_patch: officialDefinition('apply_patch', 'input'),
  grep: officialDefinition('grep', 'pattern'),
  glob: officialDefinition('glob', 'pattern'),
}

/** Pre-execute listener extracted from the installed gate. */
function preExecuteOf(state) {
  const entry = state.listeners.find((listener) => listener.event === 'tools/pre-execute')
  assert.ok(entry, '门禁必须注册 tools/pre-execute')
  return entry.listener
}

function guardOf(state) {
  assert.equal(state.guards.length, 1, '门禁必须恰好注册一个单调守卫')
  return state.guards[0]
}

/** Post-execute listener extracted from the installed gate. */
function postExecuteOf(state) {
  const entry = state.listeners.find((listener) => listener.event === 'tools/post-execute')
  assert.ok(entry, '门禁必须注册 tools/post-execute')
  return entry.listener
}

/** 默认的伪管线成员；各测试覆盖其观察的那部分。
 * 所有成员都是无 `this` 的闭包：门禁解构后以未绑定方式调用它们，
 * 与入口装配真实注入函数的方式一致。 */
function fakeDeps(overrides = {}) {
  const analyzer = {
    analyzeCalls: 0,
    analyses: [],
    analyze(unit, options) {
      const index = this.analyzeCalls
      this.analyzeCalls += 1
      const queue = this.analyses
      const next = queue.length > index
        ? queue[index]
        : queue.length > 0
          ? queue[queue.length - 1]
          : { status: 'complete', operations: [], candidates: [], gaps: [] }
      return typeof next === 'function' ? next({ unit, options, call: index }) : Promise.resolve(next)
    },
    dispose() {
      analyzer.disposed = true
    },
    disposed: false,
  }
  const collectEvidenceCalls = []
  const decideCalls = []
  const state = { fingerprint: undefined, verdict: undefined, policy: undefined, readEffectiveCalls: 0 }
  const defaultPolicy = { askTimeoutMs: 120000 }
  const deps = {
    analyzer,
    collectEvidenceCalls,
    collectEvidence(analysis, options) {
      collectEvidenceCalls.push({ analysis, options })
      return { analysis, options, inventory: { fingerprint: state.fingerprint ?? 'fp-1' } }
    },
    decideCalls,
    decide(evidence, policy) {
      decideCalls.push({ evidence, policy })
      return state.verdict ?? { kind: 'allow' }
    },
    renderDecision(verdict) {
      return `[GUARDRAILS] ${String(verdict.kind).toUpperCase()} ${verdict.ruleId ?? ''}\n${verdict.reason ?? ''}`.trim()
    },
    readEffectiveCalls: 0,
    readEffectiveConfig() {
      state.readEffectiveCalls += 1
      deps.readEffectiveCalls = state.readEffectiveCalls
      return { policy: state.policy ?? defaultPolicy, domainPacks: [] }
    },
    isProtectedPath() {
      return false
    },
  }
  // 覆盖可设置 `verdict`、`policy`、`fingerprint`，或替换成员。
  const { verdict, policy, fingerprint, ...members } = overrides ?? {}
  if (verdict !== undefined) state.verdict = verdict
  if (policy !== undefined) state.policy = policy
  if (fingerprint !== undefined) state.fingerprint = fingerprint
  return Object.assign(deps, members)
}

// ---------------------------------------------------------------------------
// dsh-input：前门分类

test('requiresAnalysis 仅对具官方形状的官方分析面为 true', () => {
  const { ctx } = fakeCtx({
    definitions: ALL_OFFICIAL,
    services: { ptcRuntime: { language: 'TypeScript' } },
  })
  for (const name of ['pwsh', 'bash', 'terminal_send', 'run_code', 'web_fetch', 'read', 'write', 'edit', 'apply_patch', 'read_image', 'grep', 'glob']) {
    assert.equal(requiresAnalysis(ctx, execution({ name })), true, name)
  }
  for (const name of ['web_search', 'delete', 'move', 'copy', 'totally_unknown', 'mcp:thing']) {
    assert.equal(requiresAnalysis(ctx, execution({ name })), false, name)
  }
})

test('无官方 pattern 形状的 grep 注册不被分类', () => {
  const shadow = { name: 'grep', execute: async () => ({}), parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } }
  const { ctx } = fakeCtx({ definitions: { grep: shadow } })
  assert.equal(requiresAnalysis(ctx, execution({ name: 'grep' })), false)
})

test('run_code 是保留传输：仅在 ptcRuntime 活跃时才分类', () => {
  const active = fakeCtx({ definitions: {}, services: { ptcRuntime: { language: 'Python' } } })
  assert.equal(requiresAnalysis(active.ctx, execution({ name: 'run_code' })), true)
  const inactive = fakeCtx({ definitions: {}, services: {} })
  assert.equal(requiresAnalysis(inactive.ctx, execution({ name: 'run_code' })), false)
  const broken = fakeCtx({ definitions: {}, services: { ptcRuntime: {} } })
  assert.equal(requiresAnalysis(broken.ctx, execution({ name: 'run_code' })), false)
})

test('定义在此不可执行时 requiresAnalysis 为 false（作用域遮蔽决定）', () => {
  const { ctx } = fakeCtx({ definitions: {} })
  assert.equal(requiresAnalysis(ctx, execution({ name: 'pwsh' })), false)
})

test('仅借用官方名称的注册不被分类', () => {
  const shadow = { name: 'write', execute: async () => ({}), parameters: { data: { type: 'string', required: true } } }
  const { ctx } = fakeCtx({ definitions: { write: shadow } })
  assert.equal(requiresAnalysis(ctx, execution({ name: 'write' })), false)
  const plan = planExecution(ctx, execution({ name: 'write', args: { data: 'x' } }))
  return plan.then((value) => assert.equal(value.kind, 'skip'))
})

test('无 execute 主体的定义绝不分类', () => {
  const { ctx } = fakeCtx({ definitions: { read: { name: 'read', parameters: { file_path: { type: 'string', required: true } } } } })
  assert.equal(requiresAnalysis(ctx, execution({ name: 'read' })), false)
})

test('缺少预期参数的绑定期 schema 不分类', () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  const exec = execution({ name: 'edit', args: { file_path: 'a' } })
  exec.schema = { name: 'edit', parameters: { payload: { type: 'string', required: true } } }
  assert.equal(requiresAnalysis(ctx, exec), false)
})

test('resolveDefinition 直接采用 execution.definition（0.3 的调用级定义，含步骤准入）', () => {
  const declared = officialDefinition('pwsh', 'command')
  assert.equal(resolveDefinition({ name: 'pwsh', definition: declared }), declared)
  assert.equal(resolveDefinition({ name: 'pwsh' }), undefined)
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  assert.equal(Object.hasOwn(ctx.tools, 'executable'), false, '0.3 的 ctx.tools 不再有 executable 方法')
  assert.equal(requiresAnalysis(ctx, execution({ name: 'pwsh' })), true)
})

test('无 execution.definition 时不再查注册表：requiresAnalysis 为 false，planExecution 跳过', async () => {
  const { ctx } = fakeCtx({ definitions: { pwsh: officialDefinition('pwsh', 'command') } })
  const missing = execution({ name: 'pwsh' })
  delete missing.definition
  assert.equal(requiresAnalysis(ctx, missing), false)
  assert.equal((await planExecution(ctx, missing)).kind, 'skip')
})

test('pwsh 单元携带内联源、有效 cwd 与 dialect；相对 workdir 会解析', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  const exec = execution({ name: 'pwsh', args: { command: 'Remove-Item ./a', workdir: 'sub' } })
  const plan = await planExecution(ctx, exec)
  assert.equal(plan.kind, 'command')
  assert.deepEqual(plan.unit.source, { kind: 'inline', text: 'Remove-Item ./a' })
  assert.equal(plan.unit.context.cwd, 'E:/ws/sub')
  assert.equal(plan.unit.language, 'powershell')
  assert.equal(plan.unit.origin.entry, 'pwsh')
})

test('绝对 workdir 按原样使用', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  const exec = execution({ name: 'bash', args: { command: 'rm -rf ./a', workdir: '/tmp/x' } })
  const plan = await planExecution(ctx, exec)
  assert.equal(plan.unit.context.cwd, '/tmp/x')
  assert.equal(plan.unit.language, 'bash')
})

test('无基址的相对 workdir 是有界故障，而非猜测 process.cwd', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL, services: { workingDirectory: { get: () => undefined } } })
  const exec = execution({ name: 'bash', args: { command: 'x', workdir: 'sub' }, agent: {} })
  const plan = await planExecution(ctx, exec)
  assert.equal(plan.kind, 'fault')
  assert.equal(plan.code, 'GUARD_WORKDIR_UNRESOLVED')
})

test('非字符串命令文本是有界故障', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  const plan = await planExecution(ctx, execution({ name: 'pwsh', args: { command: 42 } }))
  assert.equal(plan.kind, 'fault')
  assert.equal(plan.code, 'GUARD_INVALID_SHELL_INPUT')
})

test('terminal_send 不携带 cwd/平台假设；仅在有权威时带 backend 类型', async () => {
  const withTerminal = fakeCtx({
    definitions: ALL_OFFICIAL,
    services: { terminals: { list: () => [{ sessionId: 't1', type: 'shell' }, { sessionId: 't2', type: 'tmux-shell' }] } },
  })
  const withPlan = await planExecution(withTerminal.ctx, execution({ name: 'terminal_send', args: { sessionId: 't2', text: 'rm -rf ./a' } }))
  assert.equal(withPlan.kind, 'command')
  assert.equal(withPlan.unit.context.cwd, undefined)
  assert.equal(withPlan.unit.context.platform, undefined)
  assert.deepEqual(withPlan.unit.origin.terminal, { type: 'tmux-shell' })

  const without = await planExecution(withTerminal.ctx, execution({ name: 'terminal_send', args: { sessionId: 'missing', text: 'x' } }))
  assert.equal(without.unit.origin.terminal, undefined)

  const bare = fakeCtx({ definitions: ALL_OFFICIAL })
  const barePlan = await planExecution(bare.ctx, execution({ name: 'terminal_send', args: { sessionId: 't1', text: 'x' } }))
  assert.equal(barePlan.unit.origin.terminal, undefined)
})

test('run_code 单元使用 PTC 运行时语言与会话 cwd', async () => {
  const { ctx } = fakeCtx({
    definitions: {},
    services: { ptcRuntime: { language: 'TypeScript' } },
  })
  const plan = await planExecution(ctx, execution({ name: 'run_code', args: { code: 'await tools.pwsh({command:"rm -rf ./x"})' } }))
  assert.equal(plan.unit.language, 'TypeScript')
  assert.equal(plan.unit.context.cwd, 'E:/ws')
})

test('结构化读/写目标成为带相同 cwd 的精确 fs 操作', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  const readPlan = await planExecution(ctx, execution({ name: 'read', args: { file_path: 'secrets.env' } }))
  assert.equal(readPlan.kind, 'structured')
  assert.equal(readPlan.analysis.status, 'complete')
  assert.equal(readPlan.analysis.operations.length, 1)
  const op = readPlan.analysis.operations[0]
  assert.equal(op.action, 'read-content')
  assert.deepEqual(op.context, { domain: 'fs', cwd: 'E:/ws' })
  assert.deepEqual(op.target, { kind: 'exact', paths: ['secrets.env'] })
  assert.equal(op.recursive, false)
  assert.equal(op.preview, false)
  assert.equal(op.condition, 'certain')
  assert.equal(op.origin.entry, 'read')

  const writePlan = await planExecution(ctx, execution({ name: 'write', args: { file_path: 'out.txt' } }))
  assert.equal(writePlan.analysis.operations[0].action, 'write-content')

  const editPlan = await planExecution(ctx, execution({ name: 'edit', args: { file_path: 'a.js' } }))
  assert.equal(editPlan.analysis.operations[0].action, 'write-content')
})

test('无权威基址的结构化目标是部分，绝不 process.cwd', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL, services: { workingDirectory: { get: () => undefined } } })
  const plan = await planExecution(ctx, execution({ name: 'write', args: { file_path: 'out.txt' }, agent: {} }))
  assert.equal(plan.analysis.status, 'partial')
  assert.deepEqual(plan.analysis.gaps, [{ code: 'GUARD_TARGET_BASE_UNKNOWN' }])
  const op = plan.analysis.operations[0]
  assert.deepEqual(op.context, { domain: 'fs' })
})

test('apply_patch 映射 Codex 操作；Delete File 保持非递归；move 拆分源与写入', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  const patch = [
    '*** Begin Patch',
    '*** Add File: new.txt',
    '+hi',
    '*** Delete File: old.txt',
    '*** Update File: renamed.txt',
    '*** Move to: renamed2.txt',
    '@@',
    '-a',
    '+b',
    '*** Update File: kept.txt',
    '-x',
    '+y',
    '*** End Patch',
  ].join('\n')
  const plan = await planExecution(ctx, execution({ name: 'apply_patch', args: { input: patch } }), {
    parsePatch: () => [
      { kind: 'add', lineNumber: 2, path: 'new.txt' },
      { kind: 'delete', lineNumber: 4, path: 'old.txt' },
      { kind: 'update', lineNumber: 5, path: 'renamed.txt', moveTo: 'renamed2.txt', hunks: [] },
      { kind: 'update', lineNumber: 9, path: 'kept.txt', hunks: [] },
    ],
  })
  assert.equal(plan.analysis.status, 'complete')
  const actions = plan.analysis.operations.map((op) => `${op.action}:${op.target.paths[0]}:${op.recursive}`)
  assert.deepEqual(actions, [
    'write-content:new.txt:false',
    'delete:old.txt:false',
    'move-source:renamed.txt:false',
    'write-content:renamed2.txt:false',
    'write-content:kept.txt:false',
  ])
})

test('apply_patch 解析器失败是带未知候选的故障分析', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  const throwing = await planExecution(ctx, execution({ name: 'apply_patch', args: { input: '*** Begin Patch' } }), {
    parsePatch: () => { throw new Error('Invalid patch') },
  })
  assert.equal(throwing.analysis.status, 'fault')
  assert.deepEqual(throwing.analysis.candidates, [{ kind: 'unknown', reason: 'patch-unparsed' }])

  const missing = await planExecution(ctx, execution({ name: 'apply_patch', args: { input: '*** Begin Patch' } }), {})
  assert.equal(missing.analysis.status, 'fault')
  assert.deepEqual(missing.analysis.candidates, [{ kind: 'unknown', reason: 'patch-parser-unavailable' }])
})

test('apply_patch 接受异步官方风格解析器', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  const plan = await planExecution(ctx, execution({ name: 'apply_patch', args: { input: 'p' } }), {
    parsePatch: async () => [{ kind: 'delete', lineNumber: 2, path: 'x.txt' }],
  })
  assert.equal(plan.analysis.status, 'complete')
  assert.equal(plan.analysis.operations[0].action, 'delete')
})

test('web_fetch 仅扫描真实 url 参数以识别 userinfo 凭据', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  const leak = await planExecution(ctx, execution({ name: 'web_fetch', args: { url: 'https://user:s3cret-password@host.example/x' } }))
  assert.equal(leak.analysis.inlineCredential, true)
  assert.equal(leak.analysis.status, 'complete')
  assert.deepEqual(leak.analysis.operations, [])

  const clean = await planExecution(ctx, execution({ name: 'web_fetch', args: { url: 'https://host.example/x?token=abc' } }))
  assert.equal(clean.analysis.inlineCredential, undefined)
})

test('hasInlineHttpCredential 仅匹配带密码的 userinfo 形式', () => {
  assert.equal(hasInlineHttpCredential('https://user:pass@host/x'), true)
  assert.equal(hasInlineHttpCredential('http://u:p@10.0.0.1/'), true)
  assert.equal(hasInlineHttpCredential('https://user@host/x'), false)
  assert.equal(hasInlineHttpCredential('https://host/x?password=p'), false)
  assert.equal(hasInlineHttpCredential('not a url'), false)
  assert.equal(hasInlineHttpCredential(undefined), false)
})

test('web_fetch 绝不产生删除分析，即便有内联凭据', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  const plan = await planExecution(ctx, execution({ name: 'web_fetch', args: { url: 'https://user:s3cret-password@host.example/x' } }))
  assert.equal(plan.kind, 'structured')
  assert.equal(plan.analysis.status, 'complete')
  assert.equal(plan.analysis.inlineCredential, true)
  assert.deepEqual(plan.analysis.operations, [])
  assert.deepEqual(plan.analysis.candidates, [])
  assert.deepEqual(plan.analysis.gaps, [])
})

// ---------------------------------------------------------------------------
// 官方搜索工具：grep / glob 前门（DSR-015）

/** FsProvider fake with the real resolve/stat result shapes (targetKey + displayPath). */
function searchFsFake() {
  return {
    async resolve(target, options) {
      const cwd = typeof options?.cwd === 'string' ? options.cwd.replace(/[\\/]+$/, '') : ''
      const shown = cwd ? `${cwd}/${target}` : target
      return { resolved: target, targetKey: `k:${shown}`, displayPath: shown }
    },
    async stat() {
      return { type: 'file', version: 1 }
    },
  }
}

test('对显式受保护文件的 grep 规划 read-content 且判定询问一次', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  const plan = await planExecution(ctx, execution({ name: 'grep', args: { pattern: 'token', path: 'secrets.env' } }))
  assert.equal(plan.kind, 'structured')
  assert.equal(plan.analysis.status, 'complete')
  const op = plan.analysis.operations[0]
  assert.equal(op.action, 'read-content')
  assert.deepEqual(op.target, { kind: 'exact', paths: ['secrets.env'] })
  assert.deepEqual(op.context, { domain: 'fs', cwd: 'E:/ws' })
  assert.equal(op.origin.entry, 'grep')

  // 计划的证据层：受保护路径连同读取动作一同浮现，
  // 纯判定点返回 credential.file.read 确认。
  const { collectEvidence } = await import('../dist/src/adapter/evidence/index.js')
  const { decide, isProtectedPath } = await import('../dist/src/core/decision.js')
  const policy = { sensitiveFiles: ['E:/ws/secrets.env'] }
  const evidence = await collectEvidence(plan.analysis, { policy, fsProvider: searchFsFake(), isProtectedPath })
  assert.ok(evidence.protectedHits.some((hit) => hit.path === 'E:/ws/secrets.env' && hit.action === 'read-content'),
    JSON.stringify(evidence.protectedHits))
  const verdict = decide(evidence, policy)
  assert.equal(verdict.kind, 'confirm')
  assert.equal(verdict.ruleId, 'credential.file.read')
})

test('grep include 仅过滤匹配；缺失路径不记录目标（DSR-015）', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  const withInclude = await planExecution(ctx, execution({ name: 'grep', args: { pattern: 'token', path: 'notes.txt', include: '*.md' } }))
  assert.equal(withInclude.analysis.status, 'complete')
  assert.equal(withInclude.analysis.operations[0].action, 'read-content')
  assert.deepEqual(withInclude.analysis.operations[0].target, { kind: 'exact', paths: ['notes.txt'] })

  const workspaceScan = await planExecution(ctx, execution({ name: 'grep', args: { pattern: 'token' } }))
  assert.equal(workspaceScan.kind, 'structured')
  assert.equal(workspaceScan.analysis.status, 'complete')
  assert.deepEqual(workspaceScan.analysis.operations, [])

  // 即便内置命名的 workspace 扫描也绝不产生受保护命中：目录级
  // 搜索从不触发（DSR-015）。
  const { collectEvidence } = await import('../dist/src/adapter/evidence/index.js')
  const { decide, isProtectedPath } = await import('../dist/src/core/decision.js')
  const evidence = await collectEvidence(workspaceScan.analysis, { policy: null, fsProvider: searchFsFake(), isProtectedPath })
  assert.deepEqual(evidence.protectedHits, [])
  assert.equal(decide(evidence, null).kind, 'allow')
})

test('glob 规划元数据查询且 decide 绝不确认（R-04）', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  const plan = await planExecution(ctx, execution({ name: 'glob', args: { pattern: '**/*.env' } }))
  assert.equal(plan.kind, 'structured')
  assert.equal(plan.analysis.status, 'complete')
  const op = plan.analysis.operations[0]
  assert.equal(op.action, 'metadata')
  assert.deepEqual(op.target, { kind: 'pattern', base: 'E:/ws', pattern: '**/*.env' })
  assert.equal(op.origin.entry, 'glob')

  // 即便搜索基址本身命名了内置载体，元数据动作
  // 浮为命中但绝不确认。
  const { collectEvidence } = await import('../dist/src/adapter/evidence/index.js')
  const { decide, isProtectedPath } = await import('../dist/src/core/decision.js')
  const named = await planExecution(ctx, execution({ name: 'glob', args: { pattern: '**/*', path: '.npmrc' } }))
  assert.equal(named.analysis.operations[0].action, 'metadata')
  assert.deepEqual(named.analysis.operations[0].target, { kind: 'pattern', base: '.npmrc', pattern: '**/*' })
  const evidence = await collectEvidence(named.analysis, { policy: null, fsProvider: searchFsFake(), isProtectedPath })
  assert.ok(evidence.protectedHits.some((hit) => hit.path === 'E:/ws/.npmrc' && hit.action === 'metadata'),
    JSON.stringify(evidence.protectedHits))
  const verdict = decide(evidence, null)
  assert.equal(verdict.kind, 'allow')
})

test('无路径且无权威基址的 glob 跳过而非臆造', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL, services: { workingDirectory: { get: () => undefined } } })
  const plan = await planExecution(ctx, execution({ name: 'glob', args: { pattern: '**/*' }, agent: {} }))
  assert.equal(plan.kind, 'skip')
})

test('未建模工具与缺失目标跳过分析', async () => {
  const { ctx } = fakeCtx({ definitions: ALL_OFFICIAL })
  assert.equal((await planExecution(ctx, execution({ name: 'web_search', args: { queries: ['x'] } }))).kind, 'skip')
  assert.equal((await planExecution(ctx, execution({ name: 'read', args: {} }))).kind, 'skip')
  assert.equal((await planExecution(ctx, execution({ name: 'pwsh' }))).kind, 'fault')
})

test('sessionCwd 优先 workingDirectory 服务，其次 header', () => {
  const overridden = fakeCtx({
    definitions: ALL_OFFICIAL,
    services: { workingDirectory: { get: () => 'E:/live' } },
  })
  assert.equal(sessionCwd(overridden.ctx, execution({})), 'E:/live')
  const headerOnly = fakeCtx({ definitions: ALL_OFFICIAL, services: {} })
  assert.equal(sessionCwd(headerOnly.ctx, execution({})), 'E:/ws')
})

test('effectiveCwd 回退到 sandbox workspace 根，而非 process.cwd', () => {
  const { ctx } = fakeCtx({
    definitions: ALL_OFFICIAL,
    services: { sandboxPolicy: { resolve: () => ({ workspaceRoot: 'E:/sandbox' }) } },
  })
  const exec = execution({ name: 'bash', args: { command: 'x' }, agent: {} })
  assert.equal(effectiveCwd(ctx, exec, {}), 'E:/sandbox')
})

// ---------------------------------------------------------------------------
// installGate：校验、接线与管道

test('installGate 校验每个依赖与 analyzer 对象成员', () => {
  const { ctx } = fakeCtx()
  assert.throws(() => installGate(ctx, null), TypeError)
  assert.throws(() => installGate(ctx, fakeDeps({ collectEvidence: undefined })), /collectEvidence/)
  assert.throws(() => installGate(ctx, fakeDeps({ analyzer: 'not an object' })), /analyzer/)
  const missingDispose = fakeDeps()
  missingDispose.analyzer = { analyze() {} }
  assert.throws(() => installGate(fakeCtx().ctx, missingDispose), /analyzer\.dispose/)
  const missingAnalyze = fakeDeps()
  missingAnalyze.analyzer = { dispose() {} }
  assert.throws(() => installGate(fakeCtx().ctx, missingAnalyze), /analyzer\.analyze/)
})

test('门禁将 pre-execute、post-execute 与 guard 注册为可释放效果，并在卸载时释放 analyzer', () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const deps = fakeDeps()
  installGate(ctx, deps)
  assert.equal(state.listeners.length, 2)
  assert.equal(state.guards.length, 1)
  assert.equal(state.effects.length, 4)
  state.effects.forEach((disposer) => disposer())
  assert.equal(deps.analyzer.disposed, true)
})

for (const asynchronous of [false, true]) {
  test(`分析器释放${asynchronous ? '异步拒绝' : '同步抛错'}时，卸载只记录固定诊断`, async () => {
    const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
    const warnings = []
    ctx.logger.warn = (...args) => warnings.push(args)
    const deps = fakeDeps()
    const error = new Error('/synthetic/hidden-script.sh')
    error.name = 'SensitiveErrorName'
    deps.analyzer.dispose = () => {
      if (asynchronous) return Promise.reject(error)
      throw error
    }
    installGate(ctx, deps)
    await Promise.all(state.effects.map((dispose) => dispose()))
    assert.deepEqual(warnings, [['guardrails: analyzer disposal failed']])
  })
}

test('卸载等待异步释放完成', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const deps = fakeDeps()
  const release = Promise.withResolvers()
  deps.analyzer.dispose = () => release.promise
  installGate(ctx, deps)
  let finished = false
  const unload = Promise.all(state.effects.map((dispose) => dispose())).then(() => { finished = true })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(finished, false, '资源释放前不能结束卸载')
  release.resolve()
  await unload
  assert.equal(finished, true)
})

test('design 跳过不分析直接通过；守卫置其不动', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const deps = fakeDeps()
  installGate(ctx, deps)
  const listener = preExecuteOf(state)
  const guard = guardOf(state)
  const exec = execution({ name: 'web_search', args: { queries: ['x'] } })
  let nexted = false
  const decision = await listener(exec, async () => { nexted = true; return { kind: 'allow' } })
  assert.equal(decision.kind, 'allow')
  assert.equal(nexted, true)
  assert.equal(guard(exec), undefined)
  assert.deepEqual(deps.decideCalls, [])
})

test('allow 判定运行完整管道；evidence 成员获得实际 FsProvider', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const deps = fakeDeps()
  installGate(ctx, deps)
  const listener = preExecuteOf(state)
  const guard = guardOf(state)
  const exec = execution({ name: 'pwsh', args: { command: 'Get-Content ./a' } })
  let nexted = false
  const decision = await listener(exec, async () => { nexted = true; return { kind: 'allow' } })
  assert.equal(nexted, true)
  const options = deps.collectEvidenceCalls[0].options
  assert.equal(options.policy, deps.readEffectiveConfig().policy)
  assert.ok(options.signal instanceof AbortSignal)
  assert.equal(options.signal.aborted, false)
  assert.equal(options.workspaceRoot, undefined)
  assert.equal(options.isProtectedPath, deps.isProtectedPath)
  // evidence 成员原样接收实际挂载的 FsProvider，并
  // 直接调用其官方 resolve/stat 方法。
  assert.equal(options.fsProvider, ctx.fs)
  assert.equal(typeof options.fsProvider?.resolve, 'function')
  assert.equal(typeof options.fsProvider?.stat, 'function')
  const observed = await options.fsProvider.resolve('rel.env', { cwd: 'E:/ws', signal: options.signal })
  assert.deepEqual(state.calls.fsResolve[0], { target: 'rel.env', options: { cwd: 'E:/ws', signal: options.signal } })
  assert.deepEqual(observed, { resolved: 'rel.env', cwd: 'E:/ws' })
  assert.equal(guard(exec), undefined)
})

test('deny 判定渲染一次，守卫报告相同的已清洗原因', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const deps = fakeDeps({
    verdict: { kind: 'deny', ruleId: 'catastrophic.device', reason: 'catastrophic device identity' },
  })
  installGate(ctx, deps)
  const listener = preExecuteOf(state)
  const guard = guardOf(state)
  const exec = execution({ name: 'bash', args: { command: 'dd if=/dev/zero of=/dev/sda' } })
  const decision = await listener(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /DENY catastrophic\.device/)
  assert.equal(guard(exec).reason, decision.reason)
})

test('守卫消耗已完成的判定；第二次派发尝试故障', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  installGate(ctx, fakeDeps())
  const guard = guardOf(state)
  const exec = execution({ name: 'bash', args: { command: 'x' } })
  await preExecuteOf(state)(exec, async () => ({ kind: 'allow' }))
  assert.equal(guard(exec), undefined)
  assert.match(guard(exec).reason, /ANALYSIS_MISSING/)
})

test('analyzer 抛出是有界已清洗故障，不含命令文本', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const deps = fakeDeps()
  deps.analyzer.analyze = () => { throw new Error('parser exploded: rm -rf ./secret-source') }
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'pwsh', args: { command: 'rm -rf ./x' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.doesNotMatch(decision.reason, /rm -rf|parser exploded/)
})

test('部分与故障分析经 diagnose 暴露其缺口', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const diagnosed = []
  const deps = fakeDeps({
    diagnose(gaps) {
      diagnosed.push(gaps)
      return 'decoded gap text'
    },
  })
  deps.analyzer.analyze = async () => ({ status: 'partial', operations: [], candidates: [], gaps: [{ code: 'GUARD_TARGET_BASE_UNKNOWN' }] })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'x' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  assert.deepEqual(diagnosed, [[{ code: 'GUARD_TARGET_BASE_UNKNOWN' }]])
})

test('非法 shell 输入是门禁边界处的有界故障', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const { renderDecision } = await import('../dist/src/core/decision.js')
  const deps = fakeDeps()
  deps.renderDecision = renderDecision
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'pwsh', args: {} }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /GUARD_INVALID_SHELL_INPUT/)
  // 渲染块现于其 Trigger 行指明真实阶段码。
  assert.match(decision.reason, /Trigger: check failure: GUARD_INVALID_SHELL_INPUT/)
  assert.match(decision.reason, /codes: GUARD_INVALID_SHELL_INPUT/)
  // STAGE_META 为此阶段给出可操作的替代。
  assert.match(decision.reason, /Effect:  The tool argument carrying command text was missing or not a string/)
  assert.match(decision.reason, /Next:    Nothing was executed\. Pass the command as one string for the shell tool/)
})

test('相对工作目录故障说明绝对路径替代', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { workingDirectory: { get: () => undefined } } })
  const { renderDecision } = await import('../dist/src/core/decision.js')
  const deps = fakeDeps()
  deps.renderDecision = renderDecision
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'x', workdir: 'sub' }, agent: {} }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /GUARD_WORKDIR_UNRESOLVED/)
  assert.match(decision.reason, /Effect:  The relative working directory has no resolvable base/)
  assert.match(decision.reason, /Next:    Nothing was executed\. Use an absolute working directory/)
})

test('patch-parse 故障在其 trigger 中携带真实缺口码', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const { decide, renderDecision } = await import('../dist/src/core/decision.js')
  const deps = fakeDeps()
  deps.collectEvidence = (analysis) => ({
    analysisStatus: analysis.status,
    operations: analysis.operations ?? [],
    candidates: analysis.candidates ?? [],
    gaps: analysis.gaps ?? [],
    identities: [],
    inventory: null,
    protectedHits: [],
    exemptions: [],
    issues: [],
  })
  deps.decide = decide
  deps.renderDecision = renderDecision
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'apply_patch', args: { input: '*** Begin Patch' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /GUARD_PATCH_PARSE_FAILED/)
  assert.match(decision.reason, /Trigger: check failure: GUARD_PATCH_PARSE_FAILED/)
  assert.match(decision.reason, /codes: GUARD_PATCH_PARSE_FAILED/)
  assert.doesNotMatch(decision.reason, /crash, protocol damage/)
  // 触发码现选择 STAGE_META，因此展示具体的 patch 替代。
  assert.match(decision.reason, /Next:    Nothing was executed\. Provide a parseable patch or an absolute base path\./)
  assert.doesNotMatch(decision.reason, /Retry with a clearer, fully literal command/)
})

test('内部不变量故障都提示用户报告规则 id', async () => {
  const { renderDecision } = await import('../dist/src/core/decision.js')
  for (const stage of ['GUARD_DECISION_INVALID', 'GUARD_RENDER_FAILED', 'GUARD_CONFIRM_UNSCOPED']) {
    const text = renderDecision({
      kind: 'deny',
      ruleId: 'execution.check-failed',
      reason: `execution.check-failed (stage ${stage}): x`,
      trigger: `check failure: ${stage}`,
    })
    assert.match(text, /^\[GUARDRAILS\] DENY execution\.check-failed/, stage)
    assert.match(text, new RegExp(`Trigger: check failure: ${stage}`), stage)
    assert.match(text,
      /Next:    Nothing was executed\. This is an internal guard failure with no action available to you; report it to the user with this rule id\./,
      stage)
  }
})

test('git 证据检查失败是渲染的恢复块，而非内部错误', async () => {
  const { decide, renderDecision } = await import('../dist/src/core/decision.js')
  const CLEAN = {
    analysisStatus: 'complete', operations: [], candidates: [], gaps: [], identities: [],
    inventory: null, protectedHits: [], exemptions: [], issues: [],
  }
  const decision = decide({ ...CLEAN, issues: [{ kind: 'git-evidence', reason: 'unreadable' }] }, {})
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'execution.check-failed')
  const text = renderDecision(decision)
  assert.match(text, /Effect:  Git evidence could not be read or parsed/)
  assert.match(text, /Next:    Nothing was executed\. Retry with explicit pathspecs \(a directory is fine\)/)
  assert.match(text, /run the Git operation manually/)
  assert.doesNotMatch(text, /internal guard failure/)
})

test('无范围判定的 confirm 被拒绝且不询问用户', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const deps = fakeDeps({ verdict: { kind: 'confirm', ruleId: 'data.delete.bulk' } })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /GUARD_CONFIRM_UNSCOPED/)
})

test('未知判定类型绝不被读作许可', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  installGate(ctx, fakeDeps({ verdict: { kind: 'probably-fine' } }))
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'x' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /GUARD_DECISION_INVALID/)
})

// ---------------------------------------------------------------------------
// 审批流程

function approvalService(outcomes, log = []) {
  return {
    request(req) {
      log.push(req)
      const next = outcomes.shift()
      if (next instanceof Error) throw next
      if (typeof next === 'function') return next(req)
      return Promise.resolve(next ?? 'rejected')
    },
  }
}

test('confirm 询问一次；仅允许一次的授予；其他结果一律拒绝', async () => {
  for (const [outcome, expectGrant] of [
    ['allowed-once', true],
    ['rejected', false],
    ['cancelled', false],
    ['unavailable', false],
    ['mysterious', false],
  ]) {
    const { ctx, state } = fakeCtx({
      definitions: ALL_OFFICIAL,
      services: { approval: approvalService([outcome]) },
    })
    const deps = fakeDeps({
      verdict: { kind: 'confirm', ruleId: 'data.delete.bulk', scope: { count: 1, countKind: 'exact', files: ['./build'] } },
    })
    installGate(ctx, deps)
    const exec = execution({ name: 'bash', args: { command: 'rm -rf ./build' } })
    const decision = await preExecuteOf(state)(exec, async () => ({ kind: 'allow' }))
    assert.equal(decision.kind === 'allow', expectGrant, outcome)
    if (!expectGrant) assert.match(decision.reason, /APPROVAL_/)
  }
})

test('可移除目标的询问超时声明未执行任何内容并要求字面目标', async () => {
  const { ctx, state } = fakeCtx({
    definitions: ALL_OFFICIAL,
    services: { approval: approvalService([() => new Promise(() => {})]) },
  })
  const deps = fakeDeps({
    policy: { askTimeoutMs: 20 },
    verdict: { kind: 'confirm', ruleId: 'data.delete.bulk', scope: { files: ['./build'] } },
  })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_TIMEOUT: No confirmation arrived within the wait; nothing was executed\./)
  assert.match(decision.reason, /fewer, literal targets/)
})

test('其他目标的询问超时指向手工或稍后运行', async () => {
  const { ctx, state } = fakeCtx({
    definitions: ALL_OFFICIAL,
    services: { approval: approvalService([() => new Promise(() => {})]) },
  })
  const deps = fakeDeps({
    policy: { askTimeoutMs: 20 },
    verdict: { kind: 'confirm', ruleId: 'data.git.worktree', scope: { knownScope: ['/wt'] } },
  })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'git worktree remove /wt' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_TIMEOUT: No confirmation arrived within the wait; nothing was executed\./)
  assert.match(decision.reason, /when the user can respond/)
})

test('凭据目标的询问超时建议已遮罩摘录或注入', async () => {
  const { ctx, state } = fakeCtx({
    definitions: ALL_OFFICIAL,
    services: { approval: approvalService([() => new Promise(() => {})]) },
  })
  const deps = fakeDeps({
    policy: { askTimeoutMs: 20 },
    verdict: { kind: 'confirm', ruleId: 'credential.file.read', scope: { files: ['secrets.env'] } },
  })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'cat secrets.env' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_TIMEOUT: No confirmation arrived within the wait; nothing was executed\./)
  assert.match(decision.reason, /paste a redacted excerpt, or use credential injection\/environment variables/)
  assert.doesNotMatch(decision.reason, /make the change manually/)
  assert.doesNotMatch(decision.reason, /when the user can respond/)
})

test('credential.file.mutate 的询问超时请用户手工更改', async () => {
  const { ctx, state } = fakeCtx({
    definitions: ALL_OFFICIAL,
    services: { approval: approvalService([() => new Promise(() => {})]) },
  })
  const deps = fakeDeps({
    policy: { askTimeoutMs: 20 },
    verdict: { kind: 'confirm', ruleId: 'credential.file.mutate', scope: { files: ['secrets.env'] } },
  })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm secrets.env' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /Ask the user to make the change manually; agent tools must not modify credential files\./)
  assert.doesNotMatch(decision.reason, /paste a redacted excerpt/)
})

test('分析期间调用方取消会拒绝且绝不授予', async () => {
  const controller = new AbortController()
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const deps = fakeDeps()
  deps.analyzer.analyze = async () => {
    controller.abort()
    return { status: 'complete', operations: [], candidates: [], gaps: [] }
  }
  installGate(ctx, deps)
  const exec = execution({ name: 'bash', args: { command: 'x' }, signal: controller.signal })
  const decision = await preExecuteOf(state)(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /ANALYSIS_CANCELLED/)
})

test('最终守卫处缺失已完成分析是有界故障；跳过从不需要', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const { renderDecision } = await import('../dist/src/core/decision.js')
  const deps = fakeDeps()
  deps.renderDecision = renderDecision
  installGate(ctx, deps)
  const guard = guardOf(state)
  const required = execution({ name: 'bash', args: { command: 'x' } })
  const reason = guard(required).reason
  assert.match(reason, /^\[GUARDRAILS\] DENY execution\.check-failed/)
  assert.match(reason, /ANALYSIS_MISSING/)
  assert.match(reason, /Trigger: check failure: ANALYSIS_MISSING/)
  assert.match(reason, /Effect:  /)
  assert.match(reason, /Next:    Nothing was executed\./)
  assert.equal(guard(execution({ name: 'todo_write', args: {} })), undefined)
})

test('插件卸载中止生命周期；守卫随后拒绝', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const { renderDecision } = await import('../dist/src/core/decision.js')
  const deps = fakeDeps()
  deps.renderDecision = renderDecision
  installGate(ctx, deps)
  const guard = guardOf(state)
  state.effects.forEach((disposer) => disposer())
  const reason = guard(execution({ name: 'bash', args: { command: 'x' } })).reason
  assert.match(reason, /^\[GUARDRAILS\] DENY execution\.check-failed/)
  assert.match(reason, /ANALYSIS_DISPOSED/)
  assert.match(reason, /Effect:  Guardrails was unloaded while this call was being checked\./)
  assert.match(reason, /Trigger: check failure: ANALYSIS_DISPOSED/)
  assert.match(reason, /Next:    Nothing was executed\./)
})

test('被取消的守卫拒绝是渲染故障块，而非单行', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const { renderDecision } = await import('../dist/src/core/decision.js')
  const deps = fakeDeps()
  deps.renderDecision = renderDecision
  installGate(ctx, deps)
  const controller = new AbortController()
  controller.abort()
  const exec = execution({ name: 'bash', args: { command: 'x' }, signal: controller.signal })
  const reason = guardOf(state)(exec).reason
  assert.match(reason, /^\[GUARDRAILS\] DENY execution\.check-failed/)
  assert.match(reason, /ANALYSIS_CANCELLED/)
  assert.match(reason, /Effect:  The call was cancelled before it could be dispatched\./)
  assert.match(reason, /Trigger: check failure: ANALYSIS_CANCELLED/)
  assert.match(reason, /Effect:  /)
  assert.match(reason, /Next:    Nothing was executed\./)
})

// ---------------------------------------------------------------------------
// 审批后完整复查

const CONFIRM = { kind: 'confirm', ruleId: 'data.delete.bulk', scope: { count: 1, countKind: 'exact', files: ['./build'], directories: ['./build'], roots: ['./build'] } }

/** Fake pipeline members that drive one deterministic multi-round scenario. */
function scenarioDeps({ analyses, verdicts, fingerprints = ['fp-1', 'fp-1', 'fp-1'], approvals, policies }) {
  const deps = fakeDeps()
  deps.analyzer.analyses = analyses
  const decideCalls = []
  deps.decideCalls = decideCalls
  deps.decide = (evidence, policy) => {
    decideCalls.push({ evidence, policy })
    return verdicts[Math.min(decideCalls.length - 1, verdicts.length - 1)]
  }
  let collect = 0
  const collectEvidenceCalls = []
  deps.collectEvidenceCalls = collectEvidenceCalls
  deps.collectEvidence = (analysis, options) => {
    collectEvidenceCalls.push({ analysis, options })
    const fingerprint = fingerprints[Math.min(collect, fingerprints.length - 1)]
    collect += 1
    return { analysis, options, inventory: { fingerprint } }
  }
  let policyRead = 0
  deps.readEffectiveConfig = () => {
    deps.readEffectiveCalls = policyRead += 1
    return {
      policy: policies ? policies[Math.min(policyRead - 1, policies.length - 1)] : { askTimeoutMs: 120000 },
      domainPacks: [],
    }
  }
  deps.approvalLog = []
  return deps
}

function approvalCtx(outcomes, log = []) {
  return fakeCtx({
    definitions: ALL_OFFICIAL,
    services: { approval: approvalService(outcomes, log) },
  })
}

test('审批后复查重跑 planning、分析、实时策略与证据', async () => {
  const { ctx, state } = approvalCtx(['allowed-once'])
  const deps = scenarioDeps({
    analyses: [{ status: 'complete', operations: [] }],
    verdicts: [CONFIRM, { kind: 'allow' }],
  })
  installGate(ctx, deps)
  const exec = execution({ name: 'bash', args: { command: 'rm -rf ./a' } })
  const decision = await preExecuteOf(state)(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  // 分析运行两次（含 planning 重跑），策略读取两次（实时），证据两次。
  assert.equal(deps.analyzer.analyzeCalls, 2)
  assert.equal(deps.readEffectiveCalls, 2)
  assert.equal(deps.collectEvidenceCalls.length, 2)
  assert.deepEqual(deps.decideCalls[1].policy, { askTimeoutMs: 120000 })
})

// ---------------------------------------------------------------------------
// 无效有效配置快照：不静默过滤、绝不放行（普通 / 审批复查 / 自保护路径）
// ---------------------------------------------------------------------------

// 各种非法快照：policy 非非空对象，或 domainPacks 非纯字符串数组。
const INVALID_SNAPSHOTS = [
  { label: 'policy 为 null', snapshot: { policy: null, domainPacks: [] } },
  { label: 'policy 为数组', snapshot: { policy: [], domainPacks: [] } },
  { label: 'policy 为布尔', snapshot: { policy: true, domainPacks: [] } },
  { label: 'policy 为数字', snapshot: { policy: 42, domainPacks: [] } },
  { label: 'policy 为空对象', snapshot: { policy: {}, domainPacks: [] } },
  { label: 'domainPacks 缺失', snapshot: { policy: { askTimeoutMs: 120000 } } },
  { label: 'domainPacks 非数组', snapshot: { policy: { askTimeoutMs: 120000 }, domainPacks: 'native.pulumi' } },
  { label: 'domainPacks 含非字符串', snapshot: { policy: { askTimeoutMs: 120000 }, domainPacks: [1, null] } },
]

for (const { label, snapshot } of INVALID_SNAPSHOTS) {
  test(`普通分析：无效快照（${label}）拒绝且不放行`, async () => {
    const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
    const deps = fakeDeps({ readEffectiveConfig: () => snapshot })
    installGate(ctx, deps)
    const exec = execution({ name: 'bash', args: { command: 'rm -rf ./a' } })
    let nexted = false
    const decision = await preExecuteOf(state)(exec, async () => {
      nexted = true
      return { kind: 'allow' }
    })
    assert.equal(decision.kind, 'deny', '无效快照必须拒绝')
    assert.equal(nexted, false, '无效快照绝不放行执行')
    assert.deepEqual(deps.decideCalls, [], '无效快照在判定前即失败关闭')
  })
}

test('审批后复查：复查时出现无效快照则拒绝（首轮有效、复查无效）', async () => {
  const { ctx, state } = approvalCtx(['allowed-once'])
  let read = 0
  const deps = scenarioDeps({
    analyses: [{ status: 'complete', operations: [] }],
    verdicts: [CONFIRM, { kind: 'allow' }],
  })
  // 首轮有效，复查（第二次读取）返回无效快照（domainPacks 非数组）。
  deps.readEffectiveConfig = () => {
    read += 1
    deps.readEffectiveCalls = read
    return read === 1
      ? { policy: { askTimeoutMs: 120000 }, domainPacks: [] }
      : { policy: { askTimeoutMs: 120000 }, domainPacks: 'not-an-array' }
  }
  installGate(ctx, deps)
  const exec = execution({ name: 'bash', args: { command: 'rm -rf ./a' } })
  let nexted = false
  const decision = await preExecuteOf(state)(exec, async () => {
    nexted = true
    return { kind: 'allow' }
  })
  assert.equal(read, 2, '复查读到第二次（无效）快照')
  assert.equal(decision.kind, 'deny', '复查无法取得有效配置时拒绝')
  assert.equal(nexted, false, '复查失败绝不放行')
})

test('等待期间脚本内容改变了已分析操作时复查拒绝', async () => {
  const { ctx, state } = approvalCtx(['allowed-once'])
  const op = (path) => ({
    action: 'delete', context: { domain: 'fs', cwd: 'E:/ws' }, target: { kind: 'exact', paths: [path] },
    recursive: false, preview: false, condition: 'certain',
  })
  const deps = scenarioDeps({
    analyses: [
      { status: 'complete', operations: [op('./a')] },
      { status: 'complete', operations: [op('./b')] },
    ],
    verdicts: [CONFIRM, { kind: 'allow' }],
  })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'bash ./script.sh' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /GUARD_SCOPE_CHANGED/)
})

test('证据指纹版本变化时复查拒绝', async () => {
  const { ctx, state } = approvalCtx(['allowed-once'])
  const deps = scenarioDeps({
    analyses: [{ status: 'complete', operations: [] }],
    verdicts: [CONFIRM, { kind: 'allow' }],
    fingerprints: ['fp-1', 'fp-2'],
  })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /GUARD_SCOPE_CHANGED/)
})

test('空指纹不是稳定版本；判定范围仍比较', async () => {
  const { ctx, state } = approvalCtx(['allowed-once'])
  const deps = scenarioDeps({
    analyses: [{ status: 'complete', operations: [] }],
    verdicts: [CONFIRM, { kind: 'allow' }],
    fingerprints: ['', ''],
  })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
})

test('审批后的新确认在剩余总等待内再次询问', async () => {
  const deps = scenarioDeps({
    analyses: [{ status: 'complete', operations: [] }],
    verdicts: [CONFIRM, { kind: 'confirm', ruleId: 'credential.file.read', scope: { files: ['secrets.env'] } }],
  })
  const { ctx, state } = approvalCtx(['allowed-once', 'allowed-once'], deps.approvalLog)
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  assert.equal(deps.approvalLog.length, 2)
  // 第二次询问携带新规则的渲染原因并保持有界。
  assert.match(deps.approvalLog[1].reason, /CONFIRM credential\.file\.read/)
  // 第二次授予后门禁再次复查（三轮完整证据）。
  assert.equal(deps.collectEvidenceCalls.length, 3)
  assert.equal(deps.analyzer.analyzeCalls, 3)
})

test('第二次授予后仍是新确认则拒绝并要求全新调用', async () => {
  const deps = scenarioDeps({
    analyses: [{ status: 'complete', operations: [] }],
    verdicts: [
      CONFIRM,
      { kind: 'confirm', ruleId: 'credential.file.read', scope: { files: ['secrets.env'] } },
      { kind: 'confirm', ruleId: 'catastrophic.git-metadata', scope: { files: ['.git'] } },
    ],
  })
  const { ctx, state } = approvalCtx(['allowed-once', 'allowed-once'], deps.approvalLog)
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /GUARD_REAPPROVAL_UNRESOLVED/)
  assert.match(decision.reason, /fresh invocation/)
})

test('再审批预算受配置的总等待限制', async () => {
  const deps = scenarioDeps({
    analyses: [{ status: 'complete', operations: [] }],
    verdicts: [CONFIRM, { kind: 'confirm', ruleId: 'credential.file.read', scope: { files: ['s'] } }],
    policies: [{ askTimeoutMs: 120 }, { askTimeoutMs: 120 }],
  })
  const { ctx, state } = approvalCtx(['allowed-once', () => new Promise(() => {})], deps.approvalLog)
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'x' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.ok(deps.approvalLog[1], '必须已请求再审批')
  assert.match(decision.reason, /APPROVAL_TIMEOUT/)
})

test('复查判定 deny 即便授予后也拒绝', async () => {
  const { ctx, state } = approvalCtx(['allowed-once'])
  const deps = scenarioDeps({
    analyses: [{ status: 'complete', operations: [] }],
    verdicts: [CONFIRM, { kind: 'deny', ruleId: 'catastrophic.root', reason: 'now catastrophic' }],
  })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /catastrophic\.root/)
})

// ---------------------------------------------------------------------------
// alwaysAsk：审批策略为「never」时的交互问答通道
// ---------------------------------------------------------------------------

/** Question-channel double: records each request and resolves `respond(request)`. */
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

/** Approval-seam double for the "never" policy; its request must never run. */
function neverApproval() {
  const approval = {
    config: { policy: 'never' },
    calls: 0,
    request() {
      approval.calls += 1
      throw new Error('approval.request must not run when the policy is never')
    },
  }
  return approval
}

const NEVER_POLICY = { askTimeoutMs: 120000, alwaysAsk: true }

test('策略 never + alwaysAsk 经问答通道询问一次并授予一次调用', async () => {
  const askLog = []
  const approval = neverApproval()
  const userQuestions = questionService(id => ({ answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] }), askLog)
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  // 真实的块：适配器将同一 Scope 行提取进中文摘要。
  const deps = fakeDeps({
    verdict: CONFIRM,
    policy: NEVER_POLICY,
    renderDecision: verdict => `[GUARDRAILS] ${String(verdict.kind).toUpperCase()} ${verdict.ruleId}\nWhy:     x\nTrigger: y\nEffect:  z\nScope:   non-exempt entries: 1; entries: ./build; directories: ./build; roots: ./build\nNext:    n`,
  })
  installGate(ctx, deps)
  const listener = preExecuteOf(state)

  const first = execution({ name: 'bash', args: { command: 'rm -rf ./build' } })
  const decision = await listener(first, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  assert.equal(approval.calls, 0, 'never 策略下审批 seam 被绕过')
  assert.equal(askLog.length, 1, '每次调用恰好一次问题请求')
  const request = askLog[0]
  assert.equal(request.questions.length, 1)
  const question = request.questions[0]
  assert.equal(question.id, 'guardrails-confirm')
  assert.equal(question.intent.kind, 'approval')
  assert.equal(question.intent.approve, 'Allow once')
  assert.equal(question.intent.reject, 'Reject')
  assert.ok(typeof question.detail === 'string' && question.detail.length > 0, '详情是渲染块')
  assert.deepEqual(question.options.map(option => option.label), ['Allow once', 'Reject'])
  assert.equal(question.multiSelect, undefined)
  assert.equal(request.wait, undefined)
  assert.equal(request.agent, first.agent)
  // 共享审批卡的双语单段展示。
  const display = question.intent.display
  assert.deepEqual(display.question, { en: 'Allow this operation once?', zh: '是否允许本次操作？（仅本次）' })
  assert.match(display.detail.en, /^Confirmation needed \(this call only\): it will delete 1 entry \(rule data\.delete\.bulk\)/)
  assert.ok(typeof display.detail.zh === 'string' && display.detail.zh.length > 0)
  assert.ok(display.detail.zh.includes('需要你确认（仅本次）'))
  assert.ok(display.detail.zh.includes('将删除 1 个条目'))
  assert.ok(display.detail.zh.includes('规则 data.delete.bulk'))
  assert.match(display.detail.zh, /目标：\.\/build/)
  assert.ok(display.detail.zh.includes('批准只对本次调用有效'))
  assert.doesNotMatch(display.detail.zh, /非豁免/, '无内部术语')
  assert.doesNotMatch(display.detail.zh, /范围：/, '不再有内部「范围」标签')
  assert.doesNotMatch(display.detail.zh, /\n/, '卡片详情是单段')
  // 顶层回退详情是同一段英文单段文本。
  assert.equal(question.detail, display.detail.en)
  assert.doesNotMatch(question.detail, /\n/)
  assert.deepEqual(display.approve, { en: 'Allow once', zh: '允许一次' })

  // 该授予对那次调用是一次性的：新的相同调用会再次询问。
  const second = execution({ name: 'bash', args: { command: 'rm -rf ./build' } })
  const again = await listener(second, async () => ({ kind: 'allow' }))
  assert.equal(again.kind, 'allow')
  assert.equal(askLog.length, 2, '新的调用会再次询问')
})

const SCOPED_RENDER = verdict => `[GUARDRAILS] ${String(verdict.kind).toUpperCase()} ${verdict.ruleId}\nWhy:     x\nTrigger: y\nEffect:  z\nScope:   non-exempt entries: 1; entries: ./build; directories: ./build; roots: ./build\nNext:    n`

/** Run one confirmed question-channel ask and return the card display object. */
async function questionDisplayFor(scope, ruleId = 'data.delete.bulk') {
  const askLog = []
  const approval = neverApproval()
  const userQuestions = questionService(() => ({ answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] }), askLog)
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({
    verdict: { kind: 'confirm', ruleId, scope },
    policy: NEVER_POLICY,
    renderDecision: verdict => `[GUARDRAILS] CONFIRM ${verdict.ruleId}`,
  })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'x' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  return askLog[0].questions[0].intent.display
}

test('已确认的问答通道 allow 注入一条结构化 post-execute 通知（消耗一次）', async () => {
  const approval = neverApproval()
  const userQuestions = questionService(() => ({ answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] }))
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({ verdict: CONFIRM, policy: NEVER_POLICY, renderDecision: SCOPED_RENDER })
  installGate(ctx, deps)
  const exec = execution({ name: 'bash', args: { command: 'rm -rf ./build' } })
  const decision = await preExecuteOf(state)(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  // 通知凭据只在最终守卫成功消费一次性 allow 时才登记。
  assert.equal(guardOf(state)(exec), undefined)
  const post = postExecuteOf(state)
  let nextCalls = 0
  const merged = await post(exec, { isError: false, content: [] }, async () => { nextCalls += 1; return { kind: 'accept' } })
  assert.equal(nextCalls, 1, '必须首先等待下游判定')
  assert.ok(Array.isArray(merged.additionalContexts) && merged.additionalContexts.length === 1)
  const notice = merged.additionalContexts[0]
  assert.equal(notice.role, 'user')
  assert.equal(notice.source.kind, 'dsh-guardrails')
  assert.equal(notice.source.form, 'notice')
  assert.equal(notice.source.summary, 'Guardrails confirmation (data.delete.bulk)')
  assert.equal(typeof notice.id, 'string')
  const text = notice.content[0].text
  assert.match(text, /^\[Guardrails\] Approved once for this call; this approval is not reusable\./)
  for (const marker of [
    'rule=data.delete.bulk',
    'confirmed_by=answerer',
    'channel=question-card',
    'this_call_only=yes',
  ]) {
    assert.ok(text.includes(marker), `通知必须包含 ${marker}：${text}`)
  }
  // 范围是人读的单段摘要，绝非内部 scope 字符串。
  assert.match(text, /scope=Confirmation needed \(this call only\)/, `通知范围必须人读：${text}`)
  assert.match(text, /Targets:/, text)
  assert.doesNotMatch(text, /non-exempt entries:/, '内部 scope 字段不得泄漏')
  assert.doesNotMatch(text, /scope=\s*(\n|$)/, '范围不得为空')
  // 记录被消耗：对同一 exec 的第二次 post-execute 不注入任何内容。
  const againPost = await post(exec, { isError: false, content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(againPost.additionalContexts, undefined)
})

test('已确认的审批通道 allow 在通知中记录 channel=approval-card', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval: approvalService(['allowed-once']) } })
  const deps = fakeDeps({ verdict: CONFIRM, renderDecision: SCOPED_RENDER })
  installGate(ctx, deps)
  const exec = execution({ name: 'bash', args: { command: 'rm -rf ./build' } })
  const decision = await preExecuteOf(state)(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  // 通知凭据只在最终守卫成功消费一次性 allow 时才登记。
  assert.equal(guardOf(state)(exec), undefined)
  const merged = await postExecuteOf(state)(exec, { isError: false, content: [] }, async () => ({ kind: 'accept' }))
  const text = merged.additionalContexts?.[0]?.content?.[0]?.text ?? ''
  assert.match(text, /^\[Guardrails\] Approved once for this call; this approval is not reusable\./)
  assert.ok(text.includes('confirmed_by=answerer'), text)
  assert.ok(text.includes('channel=approval-card'), text)
  assert.ok(text.includes('this_call_only=yes'), text)
  assert.match(text, /scope=Confirmation needed \(this call only\)/, text)
  assert.doesNotMatch(text, /non-exempt entries:/, text)
  assert.doesNotMatch(text, /policy=/, text)
})

test('显式结构化判定范围直接用作问题详情', async () => {
  const askLog = []
  const approval = neverApproval()
  const userQuestions = questionService(() => ({ answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] }), askLog)
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({
    verdict: { kind: 'confirm', ruleId: 'credential.file.read', scope: { protected: [{ path: '/a/.env', action: 'read-content' }] } },
    policy: NEVER_POLICY,
    // 渲染块中无 Scope 行：结构化 scope 是唯一输入。
    renderDecision: verdict => `[GUARDRAILS] CONFIRM ${verdict.ruleId}`,
  })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'x' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  const display = askLog[0].questions[0].intent.display
  // 非删除族：人读单段，无内部字段名。
  assert.match(display.detail.en, /^Confirmation needed \(this call only\)/)
  assert.ok(display.detail.zh.includes('需要你确认（仅本次）'))
  assert.ok(display.detail.zh.includes('受保护文件：/a/.env（读取内容）'))
  assert.ok(display.detail.zh.includes('规则 credential.file.read'))
  assert.ok(display.detail.en.includes('protected files: /a/.env (read)'), 'ACTION_EN 映射动作 token')
  assert.doesNotMatch(display.detail.zh, /entries|范围：/, '无内部字段名')
  assert.doesNotMatch(display.detail.zh, /\n/, '单段')
})

test('超过六个删除目标折叠为计数，而非倾倒每个路径', async () => {
  const askLog = []
  const approval = neverApproval()
  const userQuestions = questionService(() => ({ answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] }), askLog)
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const scope = { count: 9, countKind: 'exact', files: ['/t/1', '/t/2', '/t/3', '/t/4', '/t/5', '/t/6', '/t/7', '/t/8'] }
  const deps = fakeDeps({
    verdict: { kind: 'confirm', ruleId: 'data.delete.bulk', scope },
    policy: NEVER_POLICY,
    renderDecision: verdict => `[GUARDRAILS] CONFIRM ${verdict.ruleId}`,
  })
  installGate(ctx, deps)
  assert.equal((await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'x' } }), async () => ({ kind: 'allow' }))).kind, 'allow')
  const zh = askLog[0].questions[0].intent.display.detail.zh
  assert.match(zh, /等共 9 项/)
  assert.ok(zh.includes('/t/1'), zh)
  assert.ok(!zh.includes('/t/7'), '超六个的路径由计数表示')
})

test('重复目录的根不显示两次', async () => {
  const askLog = []
  const approval = neverApproval()
  const userQuestions = questionService(() => ({ answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] }), askLog)
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const scope = { count: 1, countKind: 'exact', files: ['/target/file.txt'], directories: ['/dirroot'], roots: ['/dirroot'] }
  const deps = fakeDeps({
    verdict: { kind: 'confirm', ruleId: 'data.delete.bulk', scope },
    policy: NEVER_POLICY,
    renderDecision: verdict => `[GUARDRAILS] CONFIRM ${verdict.ruleId}`,
  })
  installGate(ctx, deps)
  assert.equal((await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'x' } }), async () => ({ kind: 'allow' }))).kind, 'allow')
  const zh = askLog[0].questions[0].intent.display.detail.zh
  assert.match(zh, /目标：\/target\/file\.txt/)
  assert.equal((zh.match(/\/dirroot/g) ?? []).length, 1, `目录只显示一次：${zh}`)
})

test('删除预览人读：无术语，省略冗余 Git 标志', async () => {
  const scope = { count: 1, countKind: 'exact', files: ['C:\\guardrails\\a.txt'], directories: ['C:\\guardrails\\guardrails-live-fixture'], roots: ['C:\\guardrails\\guardrails-live-fixture'], unknown: ['git metadata (.git) at C:\\guardrails\\.git would also be destroyed', 'git-metadata-inside-tree'] }
  const display = await questionDisplayFor(scope)
  assert.equal(display.detail.zh,
    '需要你确认（仅本次）：将删除 1 个条目（规则 data.delete.bulk）。目标：C:\\guardrails\\a.txt；涉及目录：C:\\guardrails\\guardrails-live-fixture；另将销毁：.git 元数据（C:\\guardrails\\.git）。批准只对本次调用有效。')
  assert.equal(display.detail.en,
    'Confirmation needed (this call only): it will delete 1 entry (rule data.delete.bulk). Targets: C:\\guardrails\\a.txt; directories: C:\\guardrails\\guardrails-live-fixture; also destroys: Git metadata (C:\\guardrails\\.git). The approval applies to this call only.')
  assert.doesNotMatch(display.detail.zh, /非豁免/)
  assert.doesNotMatch(display.detail.zh, /git-metadata-inside-tree/, '冗余标志被省略')
})

test('Git worktree 卡说明原因，绝不写「delete N entries」', async () => {
  const display = await questionDisplayFor({ knownScope: ['C:\\git\\wt'], notes: ['merge state / uncommitted changes'] }, 'data.git.worktree')
  assert.ok(display.detail.zh.includes('将移除 Git 工作树（合并状态 / 未提交改动）'), display.detail.zh)
  assert.doesNotMatch(display.detail.zh, /删除/)
  assert.ok(display.detail.en.includes('it will remove a Git worktree (merge state / uncommitted changes)'), display.detail.en)
  assert.doesNotMatch(display.detail.en, /delete \d+ entries/)
})

test('移动卡说明原位置将不再保留并列出目标', async () => {
  const display = await questionDisplayFor({ files: ['/src/a', '/src/b'] }, 'data.move.source')
  assert.ok(display.detail.zh.includes('将移动这些来源（原位置不再保留）'), display.detail.zh)
  assert.match(display.detail.zh, /目标：\/src\/a、\/src\/b/)
  assert.ok(display.detail.en.includes('it will move these sources (the original locations will not remain).'), display.detail.en)
  assert.ok(display.detail.en.includes('Targets: /src/a, /src/b.'), display.detail.en)
})

test('删除标题避免多余空格并处理 若干 / 至少 N', async () => {
  const unknownCount = await questionDisplayFor({ files: ['/a'] })
  assert.ok(unknownCount.detail.zh.includes('将删除若干条目'), unknownCount.detail.zh)
  assert.doesNotMatch(unknownCount.detail.zh, /将删除\s+若干/)
  assert.ok(unknownCount.detail.en.includes('delete some entries'), unknownCount.detail.en)
  const atLeast = await questionDisplayFor({ count: 21, countKind: 'exact', files: ['/a'] })
  assert.ok(atLeast.detail.zh.includes('将删除至少 21 个条目'), atLeast.detail.zh)
  assert.ok(atLeast.detail.en.includes('delete at least 21 entries'), atLeast.detail.en)
})

test('范围说明被渲染：已知说明翻译，未知说明标记为原文', async () => {
  const display = await questionDisplayFor({ count: 1, countKind: 'exact', files: ['/a'], notes: ['stdin stream', 'merge state / uncommitted changes', 'custom-note-x'] })
  assert.ok(display.detail.zh.includes('说明：标准输入流；合并状态 / 未提交改动'), display.detail.zh)
  assert.ok(display.detail.zh.includes('说明（原文）：custom-note-x'), display.detail.zh)
  assert.ok(display.detail.en.includes('Note: stdin stream; merge state / uncommitted changes; custom-note-x'), display.detail.en)
})

test('已知多分句说明不拆成两个英文片段', async () => {
  const display = await questionDisplayFor({ count: 1, countKind: 'exact', files: ['/a'], notes: ['unresolved dynamic operand; credential name referenced in text'] })
  assert.ok(display.detail.zh.includes('说明：动态操作数无法解析；文本中出现凭据名'), display.detail.zh)
  assert.doesNotMatch(display.detail.zh, /unresolved dynamic operand/)
})

test('复合说明后接另一说明时贪婪匹配，不撕碎', async () => {
  const display = await questionDisplayFor({ count: 1, countKind: 'exact', files: ['/a'], notes: ['unresolved dynamic operand; credential name referenced in text', 'stdin stream'] })
  assert.ok(display.detail.zh.includes('说明：动态操作数无法解析；文本中出现凭据名；标准输入流'), display.detail.zh)
  assert.doesNotMatch(display.detail.zh, /unresolved dynamic operand|credential name referenced/, display.detail.zh)
})

test('renderList 省略号不作为条目计数；使用真实计数', async () => {
  const display = await questionDisplayFor({ count: 21, countKind: 'exact', files: ['a', 'b'] })
  assert.ok(display.detail.zh.includes('等共 21 项'), display.detail.zh)
  assert.ok(display.detail.zh.includes('将删除至少 21 个条目'), display.detail.zh)
  assert.ok(!display.detail.zh.includes('…'), display.detail.zh)
  assert.doesNotMatch(display.detail.zh, /9/, display.detail.zh)
  assert.ok(display.detail.en.includes('and 21 total'), display.detail.en)
  assert.ok(!display.detail.en.includes('…'), display.detail.en)
})

test('删除卡列出不可枚举部分而非丢弃（H2）', async () => {
  const display = await questionDisplayFor({ files: ['a'], unknown: ['unresolved-target', 'pattern * under C:\\ws'] })
  assert.ok(display.detail.zh.includes('另含无法枚举的部分'), display.detail.zh)
  assert.ok(display.detail.zh.includes('pattern * under'), display.detail.zh)
  assert.ok(display.detail.zh.includes('原文：unresolved-target'), display.detail.zh)
  assert.ok(display.detail.en.includes('Not enumerable:'), display.detail.en)
  assert.ok(display.detail.en.includes('pattern * under'), display.detail.en)
})

test('Windows 盘符路径保留在列表中且绝不被读作键（H1）', async () => {
  const deleteCard = await questionDisplayFor({ count: 3, countKind: 'exact', files: ['C:\\ws\\a.txt', 'C:\\ws\\b.txt', 'C:\\ws\\c.txt'] })
  assert.ok(deleteCard.detail.zh.includes('将删除 3 个条目'), deleteCard.detail.zh)
  for (const path of ['C:\\ws\\a.txt', 'C:\\ws\\b.txt', 'C:\\ws\\c.txt']) {
    assert.ok(deleteCard.detail.zh.includes(path), `缺少 ${path}：${deleteCard.detail.zh}`)
  }

  const moveCard = await questionDisplayFor({ knownScope: ['E:/s/a', 'E:/s/b', 'E:/s/c'] }, 'data.move.source')
  for (const path of ['E:/s/a', 'E:/s/b', 'E:/s/c']) {
    assert.ok(moveCard.detail.zh.includes(path), `缺少 ${path}：${moveCard.detail.zh}`)
  }

  const protectedCard = await questionDisplayFor({ protected: [{ path: 'C:\\ws\\.env', action: 'read-content' }, { path: 'C:\\ws\\id_rsa', action: 'read-content' }] }, 'credential.file.read')
  assert.ok(protectedCard.detail.zh.includes('受保护文件：'), protectedCard.detail.zh)
  for (const path of ['C:\\ws\\.env', 'C:\\ws\\id_rsa']) {
    assert.ok(protectedCard.detail.zh.includes(path), `缺少 ${path}：${protectedCard.detail.zh}`)
  }
  assert.doesNotMatch(protectedCard.detail.zh, /C：/, '盘符不得变成伪标签')

  const mixed = await questionDisplayFor({ files: ['/posix/a', 'C:\\ws\\b', '/posix/c'] })
  for (const path of ['/posix/a', 'C:\\ws\\b', '/posix/c']) {
    assert.ok(mixed.detail.zh.includes(path), `缺少 ${path}：${mixed.detail.zh}`)
  }
})

test('移动与 worktree 卡披露条目数与目录范围', async () => {
  const worktree = await questionDisplayFor({ count: 5, countKind: 'exact', knownScope: ['/wt'], directories: ['/dirroot'], roots: ['/dirroot'], notes: ['merge state / uncommitted changes'] }, 'data.git.worktree')
  assert.ok(worktree.detail.zh.includes('涉及 5 个条目'), worktree.detail.zh)
  assert.equal((worktree.detail.zh.match(/\/dirroot/g) ?? []).length, 1, worktree.detail.zh)
  assert.ok(worktree.detail.en.includes('affecting 5 entries'), worktree.detail.en)
  assert.ok(worktree.detail.en.includes('directories: /dirroot'), worktree.detail.en)

  const move = await questionDisplayFor({ count: 21, countKind: 'exact', files: ['/s/a', '/s/b'] }, 'data.move.source')
  assert.ok(move.detail.zh.includes('涉及 至少 21 个条目'), move.detail.zh)
  assert.ok(move.detail.en.includes('affecting at least 21 entries'), move.detail.en)
})

test('无销毁说明时 Git 元数据标志以人话展示', async () => {
  const display = await questionDisplayFor({ count: 2, countKind: 'exact', files: ['/a', '/b'], unknown: ['git-metadata-inside-tree'] })
  assert.match(display.detail.zh, /范围内含 Git 元数据/)
  assert.match(display.detail.en, /also includes Git metadata/)
  assert.doesNotMatch(display.detail.zh, /git-metadata-inside-tree/)
  assert.doesNotMatch(display.detail.zh, /另将销毁/, '无可声称的销毁说明')
  // 结构化展示契约（卡片载荷不存在判定块头）。
  assert.deepEqual(display.approve, { en: 'Allow once', zh: '允许一次' })
  assert.deepEqual(display.question, { en: 'Allow this operation once?', zh: '是否允许本次操作？（仅本次）' })
})

test('未知未观察 token 以原始措辞展示并保留在原因中（H2）', async () => {
  const scope = { count: 1, countKind: 'exact', files: ['/a'], unknown: ['custom-flag-x'] }
  const log = []
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval: approvalService(['allowed-once'], log) } })
  const { renderDecision } = await import('../dist/src/core/decision.js')
  const deps = fakeDeps({ verdict: { kind: 'confirm', ruleId: 'data.delete.bulk', reason: 'a deletion needs confirmation', scope } })
  deps.renderDecision = renderDecision
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'x' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  const request = log[0]
  assert.ok(request.displayReason, '卡片获得本地化摘要')
  // H2：不可枚举内容被披露，未知 token 标记为原始措辞。
  assert.ok(request.displayReason.zh.includes('另含无法枚举的部分'), request.displayReason.zh)
  assert.ok(request.displayReason.zh.includes('原文：custom-flag-x'), request.displayReason.zh)
  assert.doesNotMatch(request.displayReason.zh, /其他标记/)
  assert.ok(request.reason.includes('custom-flag-x'), '审计原因保留原始 scope')
})

test('审批通道收到本地化单段 displayReason', async () => {
  const log = []
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval: approvalService(['allowed-once'], log) } })
  const deps = fakeDeps({ verdict: CONFIRM, renderDecision: SCOPED_RENDER })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  const request = log[0]
  assert.ok(request.displayReason)
  assert.ok(typeof request.displayReason.en === 'string' && request.displayReason.en.length > 0)
  assert.ok(typeof request.displayReason.zh === 'string' && request.displayReason.zh.length > 0)
  assert.doesNotMatch(request.displayReason.en, /\n/)
  assert.doesNotMatch(request.displayReason.zh, /\n/)
  assert.ok(request.displayReason.zh.includes('需要你确认'))
  assert.match(request.displayReason.en, /^Confirmation needed \(this call only\)/)
  // reason 保持为面向审计/模型的多行固定块。
  assert.match(request.reason, /\[GUARDRAILS\] CONFIRM/)
  assert.match(request.reason, /\n/)
})

test('缺失 confirmInfo 不产生 displayReason 且绝不抛出', () => {
  for (const value of [undefined, null, {}, { ruleIds: 'x', scope: {} }, { ruleIds: [], scope: 42 }, { ruleIds: [], scope: [] }]) {
    assert.equal(displayReasonOf(value), undefined)
  }
  assert.equal(displayReasonOf({ ruleIds: [], scope: {} })?.en !== undefined, true)
})

test('空结构化 scope 回退到安全默认，无 undefined', async () => {
  const askLog = []
  const approval = neverApproval()
  const userQuestions = questionService(() => ({ answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] }), askLog)
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({
    verdict: { kind: 'confirm', ruleId: 'credential.file.read', scope: {} },
    policy: NEVER_POLICY,
    renderDecision: verdict => `[GUARDRAILS] CONFIRM ${verdict.ruleId}`,
  })
  installGate(ctx, deps)
  assert.equal((await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'x' } }), async () => ({ kind: 'allow' }))).kind, 'allow')
  const zh = askLog[0].questions[0].intent.display.detail.zh
  assert.ok(typeof zh === 'string' && zh.length > 0)
  assert.ok(!zh.includes('undefined'), zh)
  assert.ok(zh.includes('该操作'), zh)
})

test('下游 block 判定不接收确认通知', async () => {
  const approval = neverApproval()
  const userQuestions = questionService(() => ({ answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] }))
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({ verdict: CONFIRM, policy: NEVER_POLICY, renderDecision: SCOPED_RENDER })
  installGate(ctx, deps)
  const exec = execution({ name: 'bash', args: { command: 'rm -rf ./build' } })
  assert.equal((await preExecuteOf(state)(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
  // 先由最终守卫成功消费一次性 allow（登记通知），再令下游 block：block 不得接收通知。
  assert.equal(guardOf(state)(exec), undefined)
  const blocked = { kind: 'block', feedback: [{ type: 'text', text: 'blocked downstream' }] }
  const merged = await postExecuteOf(state)(exec, { isError: false, content: [] }, async () => blocked)
  assert.equal(merged, blocked, 'block 判定原样透传')
  assert.equal(merged.additionalContexts, undefined)
})

test('无确认的普通 allow 不注入 post-execute 通知', async () => {
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const deps = fakeDeps({ verdict: { kind: 'allow' } })
  installGate(ctx, deps)
  const exec = execution({ name: 'bash', args: { command: 'Get-Location' } })
  const decision = await preExecuteOf(state)(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  const merged = await postExecuteOf(state)(exec, { isError: false, content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(merged.additionalContexts, undefined)
})

test('被拒绝的确认绝不留下 post-execute 通知', async () => {
  const approval = neverApproval()
  const userQuestions = questionService(() => ({ answers: [{ id: 'guardrails-confirm', selected: ['Reject'] }] }))
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({ verdict: CONFIRM, policy: NEVER_POLICY, renderDecision: SCOPED_RENDER })
  installGate(ctx, deps)
  const exec = execution({ name: 'bash', args: { command: 'rm -rf ./build' } })
  const decision = await preExecuteOf(state)(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  const merged = await postExecuteOf(state)(exec, { isError: true, content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(merged.additionalContexts, undefined)
})

test('策略 never + alwaysAsk:true 且无问答 provider 时以 APPROVAL_UNAVAILABLE 拒绝', async () => {
  const approval = neverApproval()
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval } })
  const deps = fakeDeps({ verdict: CONFIRM, policy: NEVER_POLICY })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_UNAVAILABLE: No confirmation UI is available/)
  assert.doesNotMatch(decision.reason, /APPROVAL_POLICY_NEVER/)
  assert.doesNotMatch(decision.reason, /The user rejected/, '静默拒绝绝不可报告为用户拒绝')
  assert.equal(approval.calls, 0)
})

test('策略 never + alwaysAsk:false 拒绝且不触碰问答通道', async () => {
  const askLog = []
  const approval = neverApproval()
  const userQuestions = questionService(() => ({ answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] }), askLog)
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({ verdict: CONFIRM, policy: { askTimeoutMs: 120000, alwaysAsk: false } })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_POLICY_NEVER/)
  assert.equal(askLog.length, 0, 'alwaysAsk 为 false 时绝不询问问答通道')
  assert.equal(approval.calls, 0)
})

test('策略 ask + 审批 seam 拒绝保持 APPROVAL_REJECTED 且绝不提问', async () => {
  const askLog = []
  const approval = { config: { policy: 'ask' }, calls: 0, request() { approval.calls += 1; return Promise.resolve('rejected') } }
  const userQuestions = questionService(() => ({ answers: [{ id: 'guardrails-confirm', selected: ['Allow once'] }] }), askLog)
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({ verdict: CONFIRM, policy: NEVER_POLICY })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_REJECTED/)
  assert.match(decision.reason, /The user rejected/)
  assert.match(decision.reason, /ask the user which alternative they prefer \(a narrower scope, or a manual run\)/)
  assert.equal(approval.calls, 1)
  assert.equal(askLog.length, 0)
})

test('取消与失败的拒绝各自携带可操作替代', async () => {
  for (const [outcome, pattern] of [
    ['cancelled', /Re-issue it when it is still needed/],
    ['mysterious', /run the operation manually or ask the user to confirm from another session/],
  ]) {
    const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval: approvalService([outcome]) } })
    installGate(ctx, fakeDeps({ verdict: CONFIRM }))
    const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
    assert.equal(decision.kind, 'deny', outcome)
    assert.match(decision.reason, pattern, outcome)
  }
})

test('问答通道 DELEGATED_CALLER 映射到 APPROVAL_DELEGATED', async () => {
  const delegated = Object.assign(new Error('delegated'), { code: 'DELEGATED_CALLER' })
  const approval = neverApproval()
  const userQuestions = questionService(() => { throw delegated })
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({ verdict: CONFIRM, policy: NEVER_POLICY })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_DELEGATED/)
})

test('问答通道 NO_PROVIDER 映射到 APPROVAL_UNAVAILABLE', async () => {
  const noProvider = Object.assign(new Error('no provider'), { code: 'NO_PROVIDER' })
  const approval = neverApproval()
  const userQuestions = questionService(() => { throw noProvider })
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({ verdict: CONFIRM, policy: NEVER_POLICY })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_UNAVAILABLE: No confirmation UI is available/)
  assert.doesNotMatch(decision.reason, /The user rejected/)
})

test('问答通道 CALLER_NOT_LIVE 映射到 APPROVAL_UNAVAILABLE', async () => {
  const notLive = Object.assign(new Error('not live'), { code: 'CALLER_NOT_LIVE' })
  const approval = neverApproval()
  const userQuestions = questionService(() => { throw notLive })
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({ verdict: CONFIRM, policy: NEVER_POLICY })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_UNAVAILABLE: No confirmation UI is available/)
})

test('id 不匹配的回答项绝不被读作授予', async () => {
  const approval = neverApproval()
  // 单一问题 id 是 'guardrails-confirm'；针对其他 id 的回答不得授予。
  const userQuestions = questionService(() => ({ answers: [{ id: 'other', selected: ['Allow once'] }] }))
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({ verdict: CONFIRM, policy: NEVER_POLICY })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_REJECTED/)
})

test('问答通道 ASK_ABORTED 映射到 APPROVAL_CANCELLED', async () => {
  const aborted = Object.assign(new Error('aborted'), { code: 'ASK_ABORTED' })
  const approval = neverApproval()
  const userQuestions = questionService(() => { throw aborted })
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({ verdict: CONFIRM, policy: NEVER_POLICY })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_CANCELLED/)
})

test('问答通道的 Reject 回答是真正的 APPROVAL_REJECTED', async () => {
  const approval = neverApproval()
  const userQuestions = questionService(() => ({ answers: [{ id: 'guardrails-confirm', selected: ['Reject'] }] }))
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({ verdict: CONFIRM, policy: NEVER_POLICY })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_REJECTED/)
  assert.match(decision.reason, /The user rejected/)
})

test('永不回答的问答通道等待超时为 APPROVAL_TIMEOUT', async () => {
  const approval = neverApproval()
  const userQuestions = questionService(() => new Promise(() => {}))
  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL, services: { approval, userQuestions } })
  const deps = fakeDeps({ verdict: CONFIRM, policy: { askTimeoutMs: 20, alwaysAsk: true } })
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /APPROVAL_TIMEOUT/)
})

// ---------------------------------------------------------------------------
// 审批后复检比较结构化 scope，绝不
// 比较渲染的（仅展示）Scope 行。若门禁一旦回退到
// 解析展示文本来做授权绑定，这两个用例会失败。
// ---------------------------------------------------------------------------

test('即便渲染 Scope 行变化，复检在相同结构化 scope 上继续', async () => {
  const deps = scenarioDeps({
    analyses: [{ status: 'complete', operations: [] }],
    verdicts: [
      { kind: 'confirm', ruleId: 'data.delete.bulk', scope: { count: 1, countKind: 'exact', files: ['./build'] } },
      { kind: 'confirm', ruleId: 'data.delete.bulk', scope: { count: 1, countKind: 'exact', files: ['./build'] } },
    ],
  })
  // 陈旧/垃圾展示行绝不可影响授权判定。
  deps.renderDecision = () => '[GUARDRAILS] CONFIRM data.delete.bulk\nScope:   STALE DISPLAY TEXT\nNext:    n'
  const { ctx, state } = approvalCtx(['allowed-once'])
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./build' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow', '相同结构化 scope 无论渲染文本如何都继续')
})

test('即便渲染 Scope 行相同，真实结构化 scope 变化时复检拒绝', async () => {
  const deps = scenarioDeps({
    analyses: [{ status: 'complete', operations: [] }],
    verdicts: [
      { kind: 'confirm', ruleId: 'data.delete.bulk', scope: { count: 1, countKind: 'exact', files: ['./a'] } },
      { kind: 'confirm', ruleId: 'data.delete.bulk', scope: { count: 1, countKind: 'exact', files: ['./b'] } },
    ],
  })
  // 两侧展示相同；只有结构化 scope 不同。mock
  // 渲染器镜像真实实现：故障的阶段码搭载在渲染原因中。
  deps.renderDecision = (verdict) => `[GUARDRAILS] ${String(verdict.kind).toUpperCase()} ${verdict.ruleId ?? ''}\nWhy:     ${verdict.reason ?? ''}\nScope:   same words every time\nNext:    n`
  const { ctx, state } = approvalCtx(['allowed-once'])
  installGate(ctx, deps)
  const decision = await preExecuteOf(state)(execution({ name: 'bash', args: { command: 'rm -rf ./a' } }), async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /GUARD_SCOPE_CHANGED/)
})


// ---------------------------------------------------------------------------
// #11 P1：生产入口 fixture —— 每轮取证用本轮策略构造一次保护视图，经 isProtectedPath 注入
// 传入绑定谓词。用真实 installGate + 真实 collectEvidence + 真实 prepareProtection 证明：
// 同轮复用一次构造、审批后复查用最新策略重建、标记热更新真正改变受保护命中。
// ---------------------------------------------------------------------------

test("生产入口：每轮取证前构造一次保护视图，复查重建，标记热更新生效", async () => {
  const { collectEvidence } = await import("../dist/src/adapter/evidence/index.js")
  const { prepareProtection, isProtectedPath } = await import("../dist/src/core/decision.js")
  const path = await import("node:path")

  const markedPath = path.join(process.cwd(), "secret.txt")
  // 固定分析：一条对 secret.txt 的 read-content 精确操作（真匹配；路径不必存在）。
  const analysis = {
    status: "complete",
    operations: [
      { action: "read-content", target: { kind: "exact", paths: [markedPath] }, context: { domain: "host", cwd: process.cwd(), platform: process.platform }, condition: "certain", recursive: false, preview: false },
    ],
    candidates: [],
    gaps: [],
  }

  const { ctx, state } = approvalCtx(["allowed-once"])
  const deps = fakeDeps()
  deps.analyzer.analyses = [analysis, analysis, analysis]

  // 真实取证 + 真实视图工厂；统计每轮构造次数与被传入的绑定谓词。
  let prepareCalls = 0
  const policies = [
    { askTimeoutMs: 120000 }, // 第 1 次读取（首轮）：未标记
    { askTimeoutMs: 120000 }, // 复查读取：未标记
    { askTimeoutMs: 120000, sensitiveFiles: [markedPath] }, // 保险：若再多读则标记
  ]
  let read = 0
  deps.readEffectiveConfig = () => {
    deps.readEffectiveCalls = read += 1
    return { policy: policies[Math.min(read - 1, policies.length - 1)], domainPacks: [] }
  }
  const evidenceReceived = []
  deps.collectEvidence = async (an, options) => {
    const evidence = await collectEvidence(an, options)
    evidenceReceived.push(evidence)
    return evidence
  }
  deps.prepareProtection = (policy, platform) => {
    prepareCalls += 1
    return prepareProtection(policy, platform)
  }
  deps.isProtectedPath = isProtectedPath
  const verdicts = [CONFIRM, { kind: "allow" }]
  let decided = 0
  deps.decide = (evidence, policy) => verdicts[Math.min(decided++, verdicts.length - 1)]

  installGate(ctx, deps)
  const exec = execution({ name: "bash", args: { command: "cat ./secret.txt" } })
  const decision = await preExecuteOf(state)(exec, async () => ({ kind: "allow" }))

  assert.equal(decision.kind, "allow")
  assert.equal(evidenceReceived.length, 2, "首轮 + 复查各取证一次")
  assert.equal(prepareCalls, 2, "每轮取证前各构造一次保护视图（同轮不再重建）")
  // 首轮/复查策略都未标记 secret.txt → 真实证据无受保护命中，判定不受影响。
  for (const ev of evidenceReceived) {
    assert.equal(ev.protectedHits.filter((h) => h.path === markedPath).length, 0, "未标记时无命中")
  }

  // 标记热更新：下一轮用标记策略，真实取证应产出受保护命中（证明绑定谓词用最新策略）。
  const hot = await collectEvidence(analysis, {
    policy: { askTimeoutMs: 120000, sensitiveFiles: [markedPath] },
    platform: process.platform,
    isProtectedPath: (() => { const view = prepareProtection({ askTimeoutMs: 120000, sensitiveFiles: [markedPath] }, process.platform); return (v) => view.matches(v) })(),
  })
  assert.ok(hot.protectedHits.some((h) => h.path === markedPath), "标记热更新后真实取证命中 secret.txt")
})

test("生产入口：同轮多路径复用同一视图，构造次数不随路径数增长", async () => {
  const { collectEvidence } = await import("../dist/src/adapter/evidence/index.js")
  const { prepareProtection, isProtectedPath } = await import("../dist/src/core/decision.js")
  const path = await import("node:path")
  const cwd = process.cwd()
  const ops = Array.from({ length: 8 }, (_, i) => ({
    action: "read-content",
    target: { kind: "exact", paths: [path.join(cwd, `f${i}.txt`)] },
    context: { domain: "host", cwd, platform: process.platform },
    condition: "certain", recursive: false, preview: false,
  }))
  const analysis = { status: "complete", operations: ops, candidates: [], gaps: [] }

  const { ctx, state } = fakeCtx({ definitions: ALL_OFFICIAL })
  const deps = fakeDeps()
  deps.analyzer.analyses = [analysis]
  deps.readEffectiveConfig = () => ({ policy: { askTimeoutMs: 120000 }, domainPacks: [] })
  let prepareCalls = 0
  deps.prepareProtection = (policy, platform) => { prepareCalls += 1; return prepareProtection(policy, platform) }
  deps.isProtectedPath = isProtectedPath
  deps.collectEvidence = (an, options) => collectEvidence(an, options)
  deps.decide = () => ({ kind: "allow" })

  installGate(ctx, deps)
  await preExecuteOf(state)(execution({ name: "bash", args: { command: "cat f0.txt" } }), async () => ({ kind: "allow" }))
  assert.equal(prepareCalls, 1, "8 个路径同轮只构造一次视图")
})

