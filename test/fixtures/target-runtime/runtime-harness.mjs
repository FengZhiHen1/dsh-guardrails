// dsh-guardrails 真实运行时验收测试的可复用 harness。
//
// 这里的一切都针对经 DSH_RUNTIME_PATH 锚点定位的 REAL DSH 0.3.0-rc.2 运行时
// （启动器安装，如 <launcher>/versions/0.3.0-rc.2、含 package.json 的包目录，
// 或 package.json 路径）。harness 从不启动 DSH 实例、从不写 profile、从不执行
// 破坏性命令：每个 fixture 都位于 os.tmpdir() 下自己的 mkdtemp 目录，每个工具体
// 都是计数 no-op，除非测试显式声明否则。
//
// 针对已安装运行时包核实过的组合说明：
// - 运行时依赖被 pnpm 隐藏：锚点必须经其 realpath 解析
//   （versions 目录内符号链接的 `node_modules/@deepseek-ai/dsh`），否则同级的
//   `@deepseek-ai/*` 包无法解析。
// - `tools.execute` 经已选根注册表派发：每个作用域恰好其一为
//   `@deepseek-ai/dsh-tool-registry-native` 或 `@deepseek-ai/dsh-tool-registry-ptc`。
//   PTC 根注册表只接纳 `run_code` 作为直接调用；其他工具只能作为程序内的 SDK 子派发
//   触达，每个都经完整的 pre-execute/guard 管线并带各自的 ToolExecution 对象。
// - `tools/pre-execute` 是有序 waterfall；后注册的监听器在先前之后运行，
//   因此追加在 gate 之后的观察者只看到 gate 用 `next()` 放行的调用。
import { createRequire } from 'node:module'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

const anchor = process.env.DSH_RUNTIME_PATH

export let runtimeSkipReason = anchor
  ? undefined
  : '请将 DSH_RUNTIME_PATH 指向已安装的 DSH 运行时（启动器 versions/0.3.0-rc.2、其包目录，或一个 package.json）'

/** 解析一个锚定在运行时真实包树内部的 require。 */
function anchorRequire(anchor) {
  // versions 目录名如 `0.3.0-rc.2` 末尾带 `.2`，故文件/目录之分只看 stat，
  // 绝不看扩展名。
  const candidates = []
  try {
    if (statSync(anchor).isFile()) candidates.push(anchor)
  } catch {
    // 不是文件路径；落到下面的目录形态。
  }
  candidates.push(join(anchor, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), join(anchor, 'package.json'))
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      return createRequire(realpathSync(candidate))
    } catch {
      // 尝试下一个候选形态。
    }
  }
  throw new Error(`DSH_RUNTIME_PATH does not point at a usable runtime anchor: ${anchor}`)
}

export let runtime
let requireFromRuntime
if (!runtimeSkipReason) {
  try {
    requireFromRuntime = anchorRequire(anchor)
    const load = async name => import(pathToFileURL(requireFromRuntime.resolve(name)).href)
    const [cordis, tools, prompt, native, ptcExecutor, userApproval, projections, sessionData, sessionStore, session] = await Promise.all([
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-tools',
      '@deepseek-ai/dsh-system-prompt',
      '@deepseek-ai/dsh-tool-registry-native',
      '@deepseek-ai/dsh-tool-registry-ptc',
      '@deepseek-ai/dsh-user-approval',
      '@deepseek-ai/dsh-session-projection',
      '@deepseek-ai/dsh-session-data-persisted',
      '@deepseek-ai/dsh-session-store',
      '@deepseek-ai/dsh-session',
    ].map(load))
    runtime = { cordis, tools, prompt, native, ptcExecutor, userApproval, projections, sessionData, sessionStore, session }
  } catch (error) {
    runtime = undefined
    runtimeSkipReason = `无法加载 DSH_RUNTIME_PATH 下的运行时包：${error?.message ?? error}`
  }
}

/**
 * 按需加载额外的官方运行时包（例如可选的 `@deepseek-ai/dsh-tool-fs` apply_patch 组合）。
 * 需要一个可用的锚点。
 */
export async function loadRuntimePackage(name) {
  if (!requireFromRuntime) throw new Error(runtimeSkipReason)
  return import(pathToFileURL(requireFromRuntime.resolve(name)).href)
}

/**
 * 挂载一个隔离的真实组合并注册被测 gate。
 * options:
 *   executor          'native'（默认）或 'ptc'
 *   ptcRuntime        'ptc' 时必需：一个 fixture PTC 运行时对象
 *   gate              guardrails 入口的 { apply }；省略则不装 gate 运行
 *   config            传给 gate.apply 的普通配置对象
 *   workingDirectory  fixture 根覆盖（默认：全新托管的临时根）
 *   approval          桩结果（'rejected' | 'allowed-once' | fn）或 'real-never'
 *                     以挂载 policy 为 'never' 的真实 ApprovalService
 * 返回 { ctx, root, approvalRequests }。
 */
export async function mount(t, options = {}) {
  if (!runtime) throw new Error(runtimeSkipReason)
  const root = options.workingDirectory ?? await fixtureRoot(t, options.label ?? 'mount')
  const approvalRequests = []
  const ctx = new runtime.cordis.Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(runtime.sessionData.default)
  await ctx.plugin(runtime.projections.default)
  await ctx.plugin(runtime.prompt.default)
  await ctx.plugin(runtime.tools.default)
  if (options.executor === 'ptc') {
    if (!options.ptcRuntime) throw new Error('executor "ptc" requires a ptcRuntime fixture')
    ctx.provide('ptcRuntime', options.ptcRuntime)
    await ctx.plugin(runtime.ptcExecutor)
  } else {
    await ctx.plugin(runtime.native)
  }
  // 会话工作目录与 sandbox 边界都是托管临时根，
  // 使相对目标与项目作用域都留在 fixture 内。
  ctx.provide('workingDirectory', { get: () => root, ensure: async () => root })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: root }) })
  const fsLocal = await loadRuntimePackage('@deepseek-ai/dsh-fs-local')
  await ctx.plugin(fsLocal.default, { cwd: root })
  if (options.approval === 'real-never') {
    await ctx.plugin(runtime.userApproval.default, { policy: 'never' })
  } else {
    const outcome = options.approval ?? 'rejected'
    ctx.provide('approval', {
      request: async request => {
        approvalRequests.push(request)
        return typeof outcome === 'function' ? outcome(request) : outcome
      },
    })
  }
  if (options.gate) {
    await ctx.plugin({ name: 'guardrails-test-mount', inject: ['tools'], apply: options.gate.apply }, options.config ?? {})
  }
  return { ctx, root, approvalRequests }
}

/** 一个一次性托管临时 fixture 根，测试结束时删除。 */
export async function fixtureRoot(t, label = 'root') {
  const root = await mkdtemp(join(tmpdir(), `gr-target-${label}-`))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

/** 合成 agent + session，其 header cwd 为 fixture 根。 */
export function makeAgent(root, ctx) {
  const session = { id: `target-${Math.random().toString(36).slice(2)}`, header: { cwd: root }, append() {} }
  return { agent: { session, ctx }, session }
}

/** 带一个打开 turn 的真实 session，供真实 ApprovalService 组合使用。 */
export async function realSession(ctx, id = 'target-runtime') {
  if (!runtime) throw new Error(runtimeSkipReason)
  const data = await ctx.sessionData.create(id)
  const session = runtime.sessionStore.Session.fromData(data, { mode: 'create' })
  session.append('turn/start', { turn: 1 })
  return session
}

/** 注册一个计数 no-op 工具体。派发计数是可观察信号。 */
export function registerCounting(ctx, name, counter) {
  const argument = { pwsh: 'command', bash: 'command', read: 'file_path', apply_patch: 'input' }[name]
  const parameters = argument
    ? { type: 'object', properties: { [argument]: { type: 'string' } }, required: [argument] }
    : { type: 'object' }
  ctx.tools.register({
    name,
    description: 'Synthetic target-runtime fixture tool.',
    parameters,
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async () => { counter.calls += 1; return 'synthetic-noop' },
  })
}

export const toolCall = (name, args, id = 'c1') => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
export const resultOf = response => response.results[0].result

/** 执行一次工具调用并返回其结算结果。 */
export async function runTool(ctx, agent, name, args, signal = new AbortController().signal) {
  return resultOf(await ctx.tools.execute({ signal, agent, calls: [toolCall(name, args, `${name}-c1`)] }))
}

/**
 * 在 gate 之后追加观察者：条目只为 gate 用 next() 放行的执行出现。
 * `nested` 区分 SDK 子派发（其 ToolExecution 带 parent 令牌）与外部调用。
 */
export function observePreExecute(ctx, log = []) {
  const dispose = ctx.on('tools/pre-execute', async (execution, next) => {
    log.push({ name: execution.name, callId: execution.callId, nested: execution.parent !== undefined, execution })
    return next()
  })
  return { log, dispose }
}

/** 一个 fixture PTC 运行时：无限子调用、无 sandbox、无状态。 */
export function fixturePtcRuntime(run) {
  return {
    language: 'typescript',
    programFormat: 'function-body',
    retainsState: false,
    resolve: spec => ({ ...spec, timeoutMs: null }),
    run,
    release() {},
  }
}

/** 在 `root/name` 下创建 `count` 个文件并返回目录路径。 */
export async function writeTree(root, name, count) {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  for (let i = 0; i < count; i += 1) await writeFile(join(dir, `f${i}.txt`), 'x')
  return dir
}

/** 把路径引用为 PowerShell 单引号字面量。 */
export const psLiteral = value => `'${String(value).replace(/'/g, "''")}'`

/**
 * 构建 Codex 风格 patch 文本（`@deepseek-ai/dsh-fs-patch` 解析的确切文法，
 * 按其文档示例：`*** Begin Patch`、有序的 Add/Update/Delete 头、+/- hunk 行、
 * `*** End Patch`）。
 */
export function patchText(operations) {
  const lines = ['*** Begin Patch']
  for (const op of operations) {
    if (op.kind === 'delete') {
      lines.push(`*** Delete File: ${op.path}`)
    } else if (op.kind === 'add') {
      lines.push(`*** Add File: ${op.path}`)
      for (const line of op.lines ?? ['content']) lines.push(`+${line}`)
    } else if (op.kind === 'update') {
      lines.push(`*** Update File: ${op.path}`)
      for (const line of op.remove ?? []) lines.push(`-${line}`)
      for (const line of op.add ?? []) lines.push(`+${line}`)
    } else {
      throw new Error(`unknown patch operation kind: ${op.kind}`)
    }
  }
  lines.push('*** End Patch')
  return lines.join('\n')
}
