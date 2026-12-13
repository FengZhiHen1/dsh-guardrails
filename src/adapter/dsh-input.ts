// dsh-input — 前门分类：按架构契约（架构重构设计「前门分类」, DSR-022, DSR-026），把一个官方
// ToolExecution 映射为分析单元（内联源码）或结构化目标分析。
//
// 本文件依赖的已验证官方事实（DSH 0.2.2-rc.2，Inspect + 源码）：
//   ToolExecution { callId, rootCallId, name, schema?, arguments, agent?, toolSet?, parent?, signal }
//     — `agent` 是作用域；`parent` 标记 PTC 子分发；arguments 被深度冻结。
//   Definition 选择：ctx.tools.executable(name, execution.agent, execution.toolSet) ——
//     带作用域的注册会遮蔽全局注册，并应用步骤准入，因此由可执行定义决定是否存在，绝不单凭名称。
//   pwsh / bash args：{ command, description, workdir?, ... }（新进程；官方默认目录是会话工作区）。
//   terminal_send args：{ sessionId, text, ... }；terminals.list(owner) 快照携带目标会话的权威
//     后端 `type`。没有契约声明终端的 shell 方言或目录：该单元不携带任何 cwd/platform
//     假设，仅在找到时携带快照 type（可选元数据）。
//   run_code args：{ code, description, ... }；程序从 Session 的当前目录启动；其语言是
//     ctx.ptcRuntime.language。
//   fs 工具：read/read_image(file_path)、write(file_path)、edit(file_path)、
//     apply_patch(input) —— 补丁路径相对于 Session 工作目录，并通过官方 Codex 风格解析器
//     （@deepseek-ai/dsh-fs-patch parsePatch）解析。
//   搜索工具（@deepseek-ai/dsh-tool-fs-search）：grep { pattern, path? 文件或目录,
//     include? 单个 glob }，glob { pattern, path? 目录 }。只有显式的字符串 path 才命名真实文件；
//     缺失 path 意味着目录级搜索，绝不触发保护（DSR-015：仅精确路径相等）。
//   web_fetch args：{ url } —— 独立 HTTP 面；只扫描真实的官方参数。
//
// 结构化文件工具绝不经过 shell/程序分析器（架构「前门分类」）。本模块合成与分析器成员返回的
// 相同分析形状：
//   { status: 'complete'|'partial'|'fault', operations, candidates, gaps, inlineCredential? }
// 操作只携带原始目标：
//   { action, context:{domain:'fs',cwd?}, target:{kind:'exact',paths:[fsTarget]},
//     recursive, preview, condition, origin }
// evidence 适配器通过 ctx.fs.resolve 针对此处记录的同一个 context.cwd 解析每个路径，并用
// ctx.fs.stat 观察它（evidence 对等方）。
//
// 状态诚实而非安慰：当每个目标都以权威基准目录枚举时是 'complete'；当缺少一个真实假设
// （目标基准未知）时是 'partial'——绝不编造；当分析根本无法枚举时（补丁解析不可用/失败）是
// 'fault'，它经由决策点中的统一失败语义处理。

import { constructOperationTarget, type AnalysisResult, type OperationFact } from '../core/facts.js'

/** 本模块读取的官方工具定义子集（结构化边界）。 */
export interface ToolDefinition {
  [key: string]: unknown
  name?: unknown
  execute?: unknown
  parameters?: unknown
}

/** 一个官方 ToolExecution 子集（结构化；容忍未知字段）。 */
export interface Execution {
  [key: string]: unknown
  name?: unknown
  callId?: unknown
  schema?: unknown
  arguments?: Record<string, unknown>
  signal?: AbortSignal
  agent?: { session?: { header?: { cwd?: unknown } } } & Record<string, unknown>
}

/** 前门使用的 Cordis 插件上下文子集（结构化边界）。 */
export interface DshCtx {
  tools: { executable(name: unknown, agent?: unknown, toolSet?: unknown): ToolDefinition | undefined }
  get(key: string): unknown
}

/** 交给 planExecution 的注入解析器/侧服务。 */
interface PlanDeps {
  parsePatch?: (patch: string) => unknown
}

/** 供 shell/程序分析器使用的一个内联源码分析单元。 */
interface InlineUnit {
  [key: string]: unknown
  source: { kind: 'inline'; text: string }
  context: Record<string, unknown>
  origin: Record<string, unknown>
  language?: string
}

/** 门禁所运行的最终分类。 */
type Plan =
  | { kind: 'skip' }
  | { kind: 'command'; unit: InlineUnit }
  | { kind: 'structured'; analysis: AnalysisResult }
  | { kind: 'fault'; code: string; reason: string }

/** 官方一次性 shell 工具：工具名 → 命令方言/语言。 */
const SHELL_TOOLS = new Map<string, string>([
  ['pwsh', 'powershell'],
  ['bash', 'bash'],
])

/** 本模块建模其显式目标参数的结构化文件工具。 */
const STRUCTURED_TARGET_TOOLS = new Set(['read', 'read_image', 'write', 'edit', 'apply_patch'])

/** 官方搜索工具（内容扫描 vs 元数据查询），按 DSR-015 规划。 */
const SEARCH_TOOLS = new Set(['grep', 'glob'])

/** 每个被分类的官方工具必须声明为必需的那个参数。 */
const EXPECTED_PARAM = new Map<string, string>([
  ['pwsh', 'command'],
  ['bash', 'command'],
  ['terminal_send', 'text'],
  ['read', 'file_path'],
  ['read_image', 'file_path'],
  ['write', 'file_path'],
  ['edit', 'file_path'],
  ['apply_patch', 'input'],
  ['grep', 'pattern'],
  ['glob', 'pattern'],
  ['web_fetch', 'url'],
])

/** 面向模型的保留程序传输（dsh-tools RUN_CODE_NAME）。 */
const RUN_CODE = 'run_code'

/**
 * 解析分发器实际会用于本次执行的可执行工具定义，包括带作用域的遮蔽与步骤的准入集。
 * 注意：`run_code` 是保留传输，绝不是注册——ctx.tools.executable 对它返回 undefined，
 * 因此调用方对它特判。
 * @returns 该定义；当名称在此处不可执行时返回 undefined
 *   （分发器随后以 UNKNOWN_TOOL 失败）。
 */
export function resolveDefinition(ctx: DshCtx, execution: Execution): ToolDefinition | undefined {
  return ctx.tools.executable(execution.name, execution.agent, execution.toolSet)
}

/** 该 context 是否实际挂载了 PTC 运行时（run_code 的载体）。 */
function ptcRuntimeActive(ctx: DshCtx): boolean {
  const runtime = ctx.get('ptcRuntime') as { language?: unknown } | null | undefined
  return Boolean(
    runtime && typeof runtime === 'object' && typeof runtime.language === 'string' && runtime.language.length > 0,
  )
}

/** 可检查时，ToolSchema/ToolDefinition 声明的参数映射。 */
function declaredParams(source: unknown): Record<string, unknown> | undefined {
  const params = (source as { parameters?: unknown } | null | undefined)?.parameters
  return params && typeof params === 'object' && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : undefined
}

/**
 * 源是否声明了期望的参数。当声明不可检查时，答案为“无法确认”（true），planExecution 中的
 * 参数校验保持权威；当声明可检查且期望的键缺失时，该注册不具备官方形状，不得仅凭名称分类。
 */
function declaresParam(source: unknown, key: string): boolean {
  const params = declaredParams(source)
  if (params === undefined) return true
  const properties = (params.properties ?? {}) as Record<string, unknown>
  const required = params.required as unknown[] | undefined
  return Object.hasOwn(properties, key) && Array.isArray(required) && required.includes(key)
}

/**
 * 为一次执行给出被分类的定义，应用官方契约允许的每项检查：存在性（或保留的 PTC 传输）、
 * 真实的 `execute` 主体，以及定义上和绑定期 schema 上声明为必需的参数。对形状不同的任意
 * 带作用域注册，仅名称匹配并不构成分类。
 */
function definitionFor(ctx: DshCtx, execution: Execution): ToolDefinition | undefined {
  if (!execution || typeof execution.name !== 'string') return undefined
  const name = execution.name
  if (name === RUN_CODE) {
    // 保留传输：不存在注册；要求活跃运行时。
    return ptcRuntimeActive(ctx) ? { name: RUN_CODE, reserved: true } : undefined
  }
  const definition = resolveDefinition(ctx, execution)
  if (definition === undefined) return undefined
  if (typeof definition.execute !== 'function') return undefined
  const expected = EXPECTED_PARAM.get(name)
  if (expected !== undefined) {
    if (!declaresParam(definition, expected)) return undefined
    if (execution.schema !== undefined && !declaresParam(execution.schema, expected)) return undefined
  }
  return definition
}

/** 本门禁端到端分析的面；成员资格是第一道过滤。 */
const ANALYZED_FACES = new Set<string>([
  ...SHELL_TOOLS.keys(),
  'terminal_send',
  RUN_CODE,
  'web_fetch',
  ...STRUCTURED_TARGET_TOOLS,
  ...SEARCH_TOOLS,
])

/**
 * 两个钩子共用的同步前门谓词。仅当面对本门禁端到端分析（命令执行面 + 结构化文件工具 +
 * 官方搜索工具 + 独立 HTTP 凭据面）且其定义通过官方契约允许的每项检查时为 true。绝不执行
 * IO 或解析。
 * @throws 当注册表查找本身失败时抛出（上游的有界故障）。
 */
export function requiresAnalysis(ctx: DshCtx, execution: Execution): boolean {
  if (!execution || typeof execution.name !== 'string') return false
  if (!ANALYZED_FACES.has(execution.name)) return false
  return definitionFor(ctx, execution) !== undefined
}

/**
 * 实际的会话工作目录（已提交），相对目标的权威基准。当没有可用的权威目录时返回 undefined——
 * 调用方把目标基准记为未知，而不是替换成一个未经证明的进程 cwd。
 */
export function sessionCwd(ctx: DshCtx, execution: Execution): string | undefined {
  const session = execution?.agent?.session
  const directories = ctx.get('workingDirectory') as { get?: (session: unknown) => unknown } | null | undefined
  if (session && directories && typeof directories.get === 'function') {
    const cwd = directories.get(session)
    if (typeof cwd === 'string' && cwd.length > 0) return cwd
  }
  const cwd = session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
}

/**
 * 沙箱受限的工作区根，按会话解析。抛出的策略是硬性分析失败，不被吞掉：另一个目录可能
 * 使相对目标归属错误。
 */
export function workspaceRootOf(ctx: DshCtx, execution: Execution): string | undefined {
  const policy = ctx.get('sandboxPolicy') as { resolve?: (options: unknown) => unknown } | null | undefined
  if (!policy || typeof policy.resolve !== 'function') return undefined
  const resolved = policy.resolve(execution?.agent?.session ? { session: execution.agent.session } : {})
  const root = (resolved as { workspaceRoot?: unknown } | null | undefined)?.workspaceRoot
  return typeof root === 'string' ? root : undefined
}

/**
 * shell 执行唯一有效的 cwd。只有 shell 工具携带 `workdir` 参数；其他工具不得被无关参数
 * 重定向。相对 workdir 值先针对真实会话 cwd 解析，再回退到官方会话工作区默认值；两者都
 * 没有时，基准未知，且不编造任何目录。
 */
export function effectiveCwd(
  ctx: DshCtx,
  execution: Execution,
  args: Record<string, unknown> | undefined,
): string | undefined {
  const workdir =
    SHELL_TOOLS.has(execution.name as string) && args && typeof args.workdir === 'string' && args.workdir.length > 0
      ? args.workdir
      : undefined
  const base = sessionCwd(ctx, execution) ?? workspaceRootOf(ctx, execution)
  if (workdir) {
    if (base === undefined || base.length === 0) {
      throw new Error('guardrails: relative workdir has no resolvable base directory')
    }
    if (isAbsolute(workdir)) return workdir
    return resolveRelative(base, workdir)
  }
  return base
}

// 有界的本地路径辅助函数：门禁只解析 `workdir` shell 参数；其他所有路径在 evidence 适配器的
// fsProvider 处理之前保持原始。
function isAbsolute(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\\\')
}

function resolveRelative(base: string, value: string): string {
  const separator = base.includes('\\') ? '\\' : '/'
  const trimmed = base.endsWith(separator) || base.endsWith('/') ? base : base + separator
  return trimmed + value
}

/**
 * terminal_send 目标的权威终端元数据，当实际契约提供它时。`type` 是创建该会话的后端类型；
 * 它命名终端后端而非 shell 方言，因此调用方将其视为可选上下文，缺失时回退为空（不做假设）。
 */
export function terminalSnapshotOf(
  ctx: DshCtx,
  execution: Execution,
  args: Record<string, unknown> | undefined,
): { sessionId?: unknown; type?: unknown } | undefined {
  const terminals = ctx.get('terminals') as { list?: (agent: unknown) => unknown } | null | undefined
  if (!terminals || typeof terminals.list !== 'function') return undefined
  if (!execution?.agent || !args || typeof args.sessionId !== 'string') return undefined
  try {
    const snapshots = terminals.list(execution.agent)
    if (!Array.isArray(snapshots)) return undefined
    return (snapshots as { sessionId?: unknown; type?: unknown }[]).find(
      (snapshot) => snapshot?.sessionId === args.sessionId,
    )
  } catch {
    return undefined
  }
}

/** 为 shell/程序分析器构建一个内联源码分析单元。 */
function inlineUnit({
  text,
  domain,
  cwd,
  platform,
  language,
  execution,
  terminal,
}: {
  text: string
  domain: string
  cwd?: string
  platform?: string
  language?: string
  execution: Execution
  terminal?: Record<string, unknown>
}): InlineUnit {
  return {
    source: { kind: 'inline', text },
    context: {
      domain,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(platform !== undefined ? { platform } : {}),
    },
    origin: {
      entry: execution.name,
      callId: execution.callId,
      ...(terminal !== undefined ? { terminal } : {}),
    },
    ...(language !== undefined ? { language } : {}),
  }
}

/** 一个结构化目标操作；原始路径在 evidence 处理前保持未解析。 */
function targetOperation({
  action,
  execution,
  cwd,
  fsTarget,
  recursive = false,
}: {
  action: string
  execution: Execution
  cwd: string | undefined
  fsTarget: string
  recursive?: boolean
}): OperationFact {
  return {
    action,
    context: { domain: 'fs', ...(cwd !== undefined ? { cwd } : {}) },
    target: constructOperationTarget({ kind: 'exact', paths: [fsTarget] }),
    recursive,
    preview: false,
    condition: 'certain',
    origin: { entry: execution.name, callId: execution.callId },
  }
}

/** 结构化工具唯一的显式文件目标，兼容两种拼写。 */
function targetOf(args: Record<string, unknown> | undefined): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const target = args.file_path ?? args.path
  return typeof target === 'string' && target.length > 0 ? target : undefined
}

/**
 * 独立 HTTP 参数中的高置信内联凭据。只有带非空密码的 URL userinfo 形式
 * （scheme://user:password@host）才符合：它是唯一始终命名真实机密传输的写法。
 * 变量引用、占位符和查询属性不在此判定。
 */
export function hasInlineHttpCredential(url: unknown): boolean {
  if (typeof url !== 'string' || url.length === 0) return false
  const match = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/:@\\\s]+):([^@\\\s]+)@/.exec(url)
  return match !== null && match[1].length > 0 && match[2].length > 0
}

/** 合成与分析器成员共享的分析形状（结构化面）。 */
function structuredAnalysis({
  status,
  operations,
  candidates = [],
  gaps = [],
  inlineCredential,
}: {
  status: AnalysisResult['status']
  operations: OperationFact[]
  candidates?: AnalysisResult['candidates']
  gaps?: AnalysisResult['gaps']
  inlineCredential?: boolean
}): AnalysisResult {
  return {
    status,
    operations,
    candidates,
    gaps,
    ...(inlineCredential === true ? { inlineCredential: true } : {}),
  }
}

/** 非字符串的命令文本是有界故障，绝不猜测。 */
function invalidUnitFault(code: string): { kind: 'fault'; code: string; reason: string } {
  return {
    kind: 'fault',
    code,
    reason: `${code}: the tool argument carrying command text was not a string; invocation refused.`,
  }
}

/**
 * apply_patch：用注入的官方风格解析器解析（可能异步），并将 Codex 操作映射到目标动作。
 * 解析失败或缺失解析器是带显式 unknown 候选的 'fault' 分析，绝不是静默通过（统一失败语义）。
 * Delete File 删除一个文件，非递归；带 Move to 的 Update 拆分为源移除与目标写入；
 * 每个 Add/Update 内容变更都是内容写入。
 */
async function planApplyPatch(ctx: DshCtx, execution: Execution, patch: string, deps: PlanDeps): Promise<Plan> {
  const cwd = sessionCwd(ctx, execution)
  const parsePatch = typeof deps.parsePatch === 'function' ? deps.parsePatch : undefined
  if (parsePatch === undefined) {
    return {
      kind: 'structured',
      analysis: structuredAnalysis({
        status: 'fault',
        operations: [],
        candidates: [{ kind: 'unknown', reason: 'patch-parser-unavailable' }],
        gaps: [{ code: 'GUARD_PATCH_PARSE_FAILED' }],
      }),
    }
  }
  let parsed: unknown
  try {
    parsed = await parsePatch(patch)
  } catch {
    parsed = undefined
  }
  if (!Array.isArray(parsed)) {
    return {
      kind: 'structured',
      analysis: structuredAnalysis({
        status: 'fault',
        operations: [],
        candidates: [{ kind: 'unknown', reason: 'patch-unparsed' }],
        gaps: [{ code: 'GUARD_PATCH_PARSE_FAILED' }],
      }),
    }
  }
  const operations: OperationFact[] = []
  for (const operation of parsed as Record<string, unknown>[]) {
    if (!operation || typeof operation.path !== 'string' || operation.path.length === 0) continue
    if (operation.kind === 'delete') {
      operations.push(
        targetOperation({
          action: 'delete',
          execution,
          cwd,
          fsTarget: operation.path,
          recursive: false,
        }),
      )
    } else if (operation.kind === 'update') {
      if (typeof operation.moveTo === 'string' && operation.moveTo.length > 0) {
        operations.push(targetOperation({ action: 'move-source', execution, cwd, fsTarget: operation.path }))
        operations.push(targetOperation({ action: 'write-content', execution, cwd, fsTarget: operation.moveTo }))
      } else {
        operations.push(targetOperation({ action: 'write-content', execution, cwd, fsTarget: operation.path }))
      }
    } else if (operation.kind === 'add') {
      operations.push(targetOperation({ action: 'write-content', execution, cwd, fsTarget: operation.path }))
    }
  }
  return { kind: 'structured', analysis: structuredAnalysis({ status: 'complete', operations }) }
}

/** 一个结构化面的内容动作：写面为修改，其他一律为读取。 */
function contentActionOf(name: string): string {
  return name === 'write' || name === 'edit' ? 'write-content' : 'read-content'
}

async function planStructuredTool(
  ctx: DshCtx,
  execution: Execution,
  args: Record<string, unknown> | undefined,
  deps: PlanDeps,
): Promise<Plan> {
  const name = execution.name as string
  if (name === 'apply_patch') {
    if (typeof args?.input !== 'string') return { kind: 'skip' }
    return planApplyPatch(ctx, execution, args.input, deps)
  }
  const target = targetOf(args)
  if (target === undefined) {
    // 缺失/无效目标属于工具自身的参数错误；没有可保护的目标集合，因此门禁不编造一个。
    return { kind: 'skip' }
  }
  const cwd = sessionCwd(ctx, execution)
  if (cwd === undefined) {
    // 没有权威基准目录：诚实记录 gap，而不是替换成一个未经证明的进程 cwd。目标本身仍是精确的。
    return {
      kind: 'structured',
      analysis: structuredAnalysis({
        status: 'partial',
        operations: [
          targetOperation({
            action: contentActionOf(name),
            execution,
            cwd: undefined,
            fsTarget: target,
          }),
        ],
        gaps: [{ code: 'GUARD_TARGET_BASE_UNKNOWN' }],
      }),
    }
  }
  return {
    kind: 'structured',
    analysis: structuredAnalysis({
      status: 'complete',
      operations: [
        targetOperation({
          action: contentActionOf(name),
          execution,
          cwd,
          fsTarget: target,
        }),
      ],
    }),
  }
}

/**
 * glob：一次元数据查询（R-04：无论基准名称是什么，元数据从不确认）。搜索基准在给出时取显式
 * `path`，否则取会话工作目录。DESIGN_NOTE：既无 `path` 又无权威会话 cwd 时基准未知；门禁
 * 不记录任何查询，而不是编造一个基准目录。
 */
function planGlob(ctx: DshCtx, execution: Execution, args: Record<string, unknown> | undefined): Plan {
  const cwd = sessionCwd(ctx, execution)
  const base =
    typeof args?.path === 'string' && args.path.length > 0
      ? args.path
      : typeof cwd === 'string' && cwd.length > 0
        ? cwd
        : undefined
  if (base === undefined) return { kind: 'skip' }
  const pattern = typeof args?.pattern === 'string' && args.pattern.length > 0 ? args.pattern : undefined
  return {
    kind: 'structured',
    analysis: structuredAnalysis({
      status: 'complete',
      operations: [
        {
          action: 'metadata',
          context: { domain: 'fs', ...(cwd !== undefined ? { cwd } : {}) },
          target: constructOperationTarget({ kind: 'pattern', base, pattern }),
          recursive: false,
          preview: false,
          condition: 'certain',
          origin: { entry: execution.name, callId: execution.callId },
        },
      ],
    }),
  }
}

/**
 * 把一次执行分类为门禁所运行的计划。之所以异步，仅因为注入的补丁解析器可能异步（会被 await）；
 * 此处所有上下文解析都是同步的注册表/服务读取。
 */
export async function planExecution(ctx: DshCtx, execution: Execution, deps: PlanDeps = {}): Promise<Plan> {
  if (!execution || typeof execution.name !== 'string') return { kind: 'skip' }
  // 与 requiresAnalysis 相同的分类门禁：仅保留 PTC 传输与经形状校验的定义，使对任意带作用域
  // 注册的仅名称匹配绝不进入分析流水线。
  if (definitionFor(ctx, execution) === undefined) return { kind: 'skip' }
  const args = execution.arguments
  const name = execution.name

  // 命令执行面：shell 工具、终端文本以及 PTC 程序。
  if (SHELL_TOOLS.has(name)) {
    if (typeof args?.command !== 'string') return invalidUnitFault('GUARD_INVALID_SHELL_INPUT')
    let cwd: string | undefined
    try {
      cwd = effectiveCwd(ctx, execution, args)
    } catch {
      return {
        kind: 'fault',
        code: 'GUARD_WORKDIR_UNRESOLVED',
        reason: 'GUARD_WORKDIR_UNRESOLVED: the relative workdir has no resolvable base directory; invocation refused.',
      }
    }
    return {
      kind: 'command',
      unit: inlineUnit({
        text: args.command,
        domain: 'host',
        cwd,
        platform: process.platform,
        language: SHELL_TOOLS.get(name),
        execution,
      }),
    }
  }
  if (name === 'terminal_send') {
    if (typeof args?.text !== 'string') return invalidUnitFault('GUARD_INVALID_SHELL_INPUT')
    // 没有契约声明终端的 shell 方言或目录：该单元不携带 cwd/platform 假设；仅当 terminals
    // 服务认识该会话时携带权威后端类型。
    const snapshot = terminalSnapshotOf(ctx, execution, args)
    return {
      kind: 'command',
      unit: inlineUnit({
        text: args.text,
        domain: 'host',
        execution,
        terminal: snapshot ? { type: snapshot.type } : undefined,
      }),
    }
  }
  if (name === RUN_CODE) {
    if (typeof args?.code !== 'string') return invalidUnitFault('GUARD_INVALID_SHELL_INPUT')
    // 官方契约：每个程序从 Session 的当前目录启动。
    const ptc = ctx.get('ptcRuntime') as { language?: unknown } | null | undefined
    return {
      kind: 'command',
      unit: inlineUnit({
        text: args.code,
        domain: 'host',
        cwd: sessionCwd(ctx, execution),
        platform: process.platform,
        language: typeof ptc?.language === 'string' ? ptc.language : undefined,
        execution,
      }),
    }
  }

  // 独立 HTTP 面：在唯一真实的官方参数内做内联凭据判定；不做删除分析（DSR-022 让网络工具通过）。
  if (name === 'web_fetch') {
    if (typeof args?.url !== 'string') return { kind: 'skip' }
    return {
      kind: 'structured',
      analysis: structuredAnalysis({
        status: 'complete',
        operations: [],
        inlineCredential: hasInlineHttpCredential(args.url),
      }),
    }
  }

  // 官方搜索工具（架构「前门分类」+ DSR-015）。
  // grep：显式的字符串 `path` 是唯一能命名真实文件的写法，因此它规划一个读内容的精确目标——
  // 受保护的命中随后在决策点经由 credential.file.read 流转。`include` 只过滤匹配，绝不改变动作。
  // 缺失 path 意味着对会话工作区做目录级搜索：保护是精确路径相等且没有命名精确文件，
  // 因此绝不触发（DSR-015），门禁不记录任何目标，而不是编造一个。
  if (name === 'grep') {
    const explicit = typeof args?.path === 'string' && args.path.length > 0 ? args.path : undefined
    if (explicit === undefined) {
      return { kind: 'structured', analysis: structuredAnalysis({ status: 'complete', operations: [] }) }
    }
    return planStructuredTool(ctx, execution, args, deps)
  }
  if (name === 'glob') {
    return planGlob(ctx, execution, args)
  }

  // 结构化文件工具：显式目标操作，不做命令解析。
  if (STRUCTURED_TARGET_TOOLS.has(name)) {
    return planStructuredTool(ctx, execution, args, deps)
  }

  // 其他一切——MCP、未知、编排、只读观察——都不进入删除分析（DSR-022）。
  return { kind: 'skip' }
}
