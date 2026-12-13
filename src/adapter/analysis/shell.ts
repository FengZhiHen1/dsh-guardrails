// shell — 对单个已路由 shell 单元的官方 AST 分析。
//
// 边界：本分析器只通过官方解析器重新解析 *文本*（经持久化 pwsh 助手使用 Microsoft
// PowerShell Parser，以及官方 mvdan/sh v3.12.0 的类型化 JSON）。它从不解释、求值或
// 执行受检文本，也从不派生被分析的 shell。它负责：AST 级命令事实、执行与数据的区分、
// 内联提取的 PowerShell 调用参数语义、可证明的 `cd` 状态，以及文件重定向。共享命令
// 目录（main）负责包装器路由、脚本文件、WSL 与删除 sink 识别——本模块对 sink 一无所知。
//
// 单单元契约（`analyze(unit, env)` 无值解析）：
//
// unit = {
//   unitId: string,                       // 由 main 分配的相关 id
//   source: { kind: 'inline', text },     // 受分析的 shell 文本（数据）
//   language: 'bash' | 'posix' | 'powershell'（'pwsh' 作为别名接受）,
//   context: { domain?, cwd?, platform?, distribution?, user? },
//                                         // domain 为 'host' | 'unknown' | 其他字符串
//                                         // distribution/user 透传（WSL 路由）
//   origin?,                              // 不透明，在每条事实上回传
//   scriptArgs?,                          // 仅记录；位置参数保持动态
// }
//
// env 发射器（全部可选；缺失的发射器会丢弃该通道）：
//   command(executable, args, options) — 一条命令调用事实。
//     args: (string|null)[]；null = 动态/无法证明的词。
//     options: {
//       origin: { ...unit.origin, commandIndex, commandName },
//       context: { dialect, domain, cwd?, platform? },
//       condition: 'certain' | 'possible' | 'unknown',
//       powershell?: true,               // 参数遵循 PowerShell 调用语义
//       patterns: boolean[],             // 并行：值为 glob 模式词
//       literalOperands?: boolean[],     // 仅 POSIX：以 '-' 开头的带引号字面量值
//       dataArgs: boolean[],             // 并行：参数处于数据位置（R-19）
//       pipeline?: { index: number, source: string|null },
//                                        // 仅 PowerShell（DSR-031 决定 9）。index 是该命令
//                                        // 在其 PipelineAst 中的 0 起始槽位；source 是紧邻
//                                        // 前一个流水线元素的有界、纯字面量文本，当该元素不是
//                                        // 可证明命令时为 null。它是相邻元素的范围标签，不是
//                                        // 整条流水线，也不是删除判定；当解析器未返回流水线
//                                        // 信息时缺席。
//     }
//   operation(action, target, options) — 文件重定向效果。
//     action: 'truncate-content' | 'write-content' | 'read-content'
//     target: { kind: 'exact', paths: [text] } | { kind: 'unknown', reason }
//     options: { origin, context, condition, recursive: false, preview: false, details: { operator } }
//     重定向先于其所属的命令事实建模，使同一次调用的盘存先看到文件效果；
//     heredoc 定界符与流合并不产生操作。
//   child(unit) — 在外层 AST 中发现的显式嵌套执行（可证明的 bash/sh/pwsh 内联脚本）；
//     unitId 为 `${parent}/${commandIndex}`。由 main 排空并路由（再次按 shell 或交给
//     某个语言 provider）。
//   gap(kind, origin?) — 分析覆盖失败。种类：'parse-error'、
//     'budget-commands'、'budget-children'、'unsupported-language'、
//     'control-flow'、'state-mutation'、'startup-code'、'pwsh-profile'、
//     'pwsh-trailing-args'、'pwsh-context-option'、'encoded-command'、
//     'cmd-inline'、'unsupported-interpreter'、'untrusted-interpreter-path'、
//     'opaque-interpreter'、'dynamic-script'、'interactive-shell'、
//     'unmodeled-interpreter-option'、'local-function'、'dynamic-code'、
//     'parser-unknown'。
//   candidate('dynamic-execution', reason, knownScope?, origin?) — 动态执行通道
//     （DSR-026）。reason 从不包含可执行文件名称或原始源文本。
//   step(count = 1) — 为 main 全局预算做的工作单元记账。
//
// 工作目录规则：仅当单元 cwd 在 TARGET 平台的路径语义下为绝对路径时才被接受
// （WSL 即使在 Windows 主机上也是 POSIX）。经主机文件系统验证的字面量 `cd` 会细化它；
// 无法证明的 `cd` 会从后续事实中移除该 cwd 并发出 'state-mutation' 覆盖缺口；子 shell
// 中的 cd 既不传播也不标记，子 shell 内的命令不携带可证明的 cwd。
//
// env.signal 中止解析（重新抛出 CANCELLED 编码的错误）；不读取 env.limits
// （上限来自 createShellAnalyzer 的 options.limits）。
//
// 失败划分（按 架构重构设计 统一失败语义）：
// - 解析器 SYNTAX 失败 -> gap('parse-error')，分析结束（部分事实）。
// - 二进制/IO/协议/超时/队列/完整性/输入上限失败以及取消 -> 抛出（在调用方 fail-closed）。
// - 单元 / env 畸形 -> TypeError（路由缺陷，由 main 使调用失败）。

import path from 'node:path'
import fs from 'node:fs/promises'
import { createShellParsers } from '../parsers/index.mjs'
import { parsePosix } from './shell/posix-parser.js'
import {
  wrapperName,
  looksLikeOpaqueInterpreter,
  interpreterShapedName,
  interpreterInlineScript,
  SHELL_WRAPPER_DIALECT,
  OTHER_POSIX_SHELLS,
  POWERSHELL_NAMES,
  CMD_NAMES,
} from './shell/wrappers.js'
import {
  computeDataArgs,
  computePatterns,
  computeLiteralOperands,
  collectHeredocs,
  classifyParserUnknown,
  mapInterpreterUnknowns,
  isStateMutator,
  CD_FAMILY,
  trackableCdArgument,
} from './shell/facts.js'

const DEFAULT_LIMITS = Object.freeze({ maxCommands: 4096, maxChildren: 64 })
const DEFAULT_PARSER_LIMITS = Object.freeze({
  timeoutMs: 5000,
  startupTimeoutMs: 10000,
  maxInputBytes: 262144,
  maxOutputBytes: 8388608,
  maxConcurrent: 2,
  maxQueue: 16,
})
const PARSER_LIMIT_KEYS = [
  'timeoutMs',
  'startupTimeoutMs',
  'maxInputBytes',
  'maxOutputBytes',
  'maxConcurrent',
  'maxQueue',
  'pwshPath',
  'spawnProcess',
]
const SUPPORTED_LANGUAGES = new Set(['bash', 'posix', 'powershell'])

/** shell 单元携带的操作目标上下文（结构；所有字段可选）。 */
interface ShellContext {
  [key: string]: unknown
  domain?: string
  cwd?: string
  platform?: string
  distribution?: string
  user?: string
}

/** 一个提交分析的 shell 单元。 */
interface ShellUnit {
  [key: string]: unknown
  unitId: string
  source: { kind: string; text: unknown }
  language?: string
  context?: ShellContext
  origin?: unknown
  scriptArgs?: unknown
}

/** 共享解析器产出的单条命令的结构视图。 */
interface ShellCommand {
  name: string | null
  args: (string | null)[]
  words?: unknown
  redirects?: unknown
  scope?: string
  condition?: string
  pipelineIndex?: unknown
  pipelineSource?: unknown
}

interface ParsedShell {
  commands: ShellCommand[]
  unknown?: unknown[]
}

type GapFn = (kind: string, origin?: unknown) => void
type StepFn = (count?: number) => void
type ChildFn = (input: unknown) => void
type OriginFn = (index: number, name: string | null) => Record<string, unknown>
type ContextFn = (cmd: ShellCommand) => Record<string, unknown>
type ConditionFn = (cmd: ShellCommand) => string
type CandidateFn = (kind: string, reason: string, knownScope?: unknown, origin?: unknown) => void

/** 交给 env.command / env.operation 的选项对象（并行事实通道）。 */
interface EmitPayload {
  [key: string]: unknown
  origin: Record<string, unknown>
  context: Record<string, unknown>
  condition: string
  powershell?: true
  patterns?: boolean[]
  dataArgs?: boolean[]
  literalOperands?: boolean[]
  pipeline?: { index: number; source: string | null }
  heredocs?: { operator: string; body: string }[]
}
type EmitCommandFn = (name: string | null, args: unknown[], payload: EmitPayload) => void
type EmitOperationFn = (action: string, target: unknown, options: EmitPayload) => void

/** 交给 analyze 的环境（结构；缺失的发射器会丢弃其通道）。 */
interface ShellEnv {
  [key: string]: unknown
  signal?: AbortSignal
  command?: EmitCommandFn
  operation?: EmitOperationFn
  child?: ChildFn
  gap?: GapFn
  candidate?: CandidateFn
  step?: StepFn
  limits?: unknown
}

interface ShellAnalyzerLimits {
  [key: string]: unknown
  maxCommands?: number
  maxChildren?: number
  parser?: unknown
  timeoutMs?: number
  maxInputBytes?: number
  maxOutputBytes?: number
  maxConcurrent?: number
  maxQueue?: number
}
interface ParserPool {
  parse(kind: string, text: string, options: { signal?: AbortSignal }): Promise<unknown>
  dispose?(): Promise<void> | void
  ready?(): Promise<void>
  warmup?(): Promise<void>
}
interface ShellAnalyzerOptions {
  parsers?: ParserPool
  limits?: ShellAnalyzerLimits
}
interface ShellArgLimits {
  maxCommands: number
  maxChildren: number
}
interface ShellState {
  commands: number
  children: number
}

interface EmitCommandArgs {
  cmd: ShellCommand
  index: number
  name: string | null
  args: (string | null)[]
  language: string
  command: EmitCommandFn
  step: StepFn
  state: ShellState
  limits: ShellArgLimits
  emitGap: (kind: string) => void
  emitContext: ContextFn
  commandOrigin: OriginFn
}
interface EmitRedirectsArgs {
  operation: EmitOperationFn
  commandOrigin: OriginFn
  emitContext: ContextFn
  conditionOf: ConditionFn
  step: StepFn
  state: ShellState
  limits: ShellArgLimits
  emitGap: (kind: string) => void
  name: string | null
}
interface HandleWrapperArgs {
  cmd: ShellCommand
  index: number
  name: string
  posix: boolean
  args: (string | null)[]
  language: string
  context: ShellContext
  state: ShellState
  limits: ShellArgLimits
  emitGap: (kind: string) => void
  child: ChildFn
  step: StepFn
  operation: EmitOperationFn
  emitRedirects: (cmd: ShellCommand, index: number, args: EmitRedirectsArgs) => void
  emitContext: ContextFn
  commandOrigin: OriginFn
  conditionOf: ConditionFn
}

/** 单条已解析命令的 PowerShell 流水线溯源（DSR-031 决定 9）。
 * `index` 是该命令在其 PipelineAst 中的 0 起始槽位；`source` 仅是由解析器产出的
 * 紧邻前一个元素的文本（仅字面量词，有界，不含臆测的动态内容）。当解析器未提供
 * 流水线信息（非 PowerShell 方言、注入的池或较旧的助手）时返回 undefined，
 * 因此那里的载荷语义保持不变。 */
function pipelineOf(cmd: ShellCommand): { index: number; source: string | null } | undefined {
  const index = cmd.pipelineIndex
  if (!Number.isSafeInteger(index) || (index as number) < 0) return undefined
  const source = typeof cmd.pipelineSource === 'string' && cmd.pipelineSource.length > 0 ? cmd.pipelineSource : null
  return { index: index as number, source }
}

/**
 * 创建一个绑定到单个官方解析器池的 shell 分析器。
 * @param {object} [options]
 * @param {{parse:function, dispose?:function}} [options.parsers] 注入的池；
 *   省略时会创建一个专用池，并由 `dispose()` 释放。
 * @param {{maxCommands?:number, maxChildren?:number, parser?:object,
 *   timeoutMs?:number, maxInputBytes?:number, maxOutputBytes?:number,
 *   maxConcurrent?:number, maxQueue?:number}} [options.limits]
 */
export function createShellAnalyzer(options: ShellAnalyzerOptions = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options.limits } as ShellArgLimits
  const parserLimits = {
    ...DEFAULT_PARSER_LIMITS,
    ...Object.fromEntries(
      PARSER_LIMIT_KEYS.filter((key) => options.limits && options.limits?.[key] !== undefined).map((key) => [
        key,
        options.limits?.[key],
      ]),
    ),
    ...(options.limits?.parser ?? {}),
  }
  const ownedParsers = options.parsers ? null : createShellParsers(parserLimits)
  const parsers = (options.parsers ?? ownedParsers) as ParserPool

  /**
   * 分析一个 shell 单元并通过 `env` 发出事实。无值解析；除解析器调用外，
   * 所有结果都通过发射器同步交付。
   */
  async function analyze(unit: ShellUnit, env: ShellEnv): Promise<void> {
    if (!env || typeof env !== 'object') throw new TypeError('shell.analyze: env must be an object')
    if (!unit || typeof unit !== 'object') throw new TypeError('shell.analyze: unit must be an object')
    if (typeof unit.unitId !== 'string' || unit.unitId.length === 0)
      throw new TypeError('shell.analyze: unit.unitId must be a non-empty string')
    const source = unit.source
    if (!source || source.kind !== 'inline' || typeof source.text !== 'string') {
      throw new TypeError('shell.analyze: unit.source must be { kind: "inline", text: string }')
    }
    const context: ShellContext = unit.context ?? {}
    if (typeof context !== 'object') throw new TypeError('shell.analyze: unit.context must be an object')
    const origin: Record<string, unknown> =
      unit.origin && typeof unit.origin === 'object' ? (unit.origin as Record<string, unknown>) : {}

    const language = unit.language === 'pwsh' ? 'powershell' : unit.language
    const command: EmitCommandFn = env.command ?? (() => {})
    const operation: EmitOperationFn = env.operation ?? (() => {})
    const child: ChildFn = env.child ?? (() => {})
    const gap: GapFn = env.gap ?? (() => {})
    const candidate: CandidateFn = env.candidate ?? (() => {})
    const step: StepFn = env.step ?? (() => {})

    if (typeof language !== 'string' || !SUPPORTED_LANGUAGES.has(language)) {
      gap('unsupported-language', origin)
      return
    }

    const domain = context.domain ?? 'host'
    const platform = typeof context.platform === 'string' ? context.platform : undefined
    // 路径语义遵循 TARGET 平台：WSL 单元即使在 Windows 主机上也是 POSIX；
    // 继承的输入保持其声明的平台。
    const pathMod = domain === 'wsl' || platform === 'linux' ? path.posix : platform === 'win32' ? path.win32 : path

    const unitContext = (): Record<string, unknown> => {
      const value: Record<string, unknown> = { dialect: language, domain }
      if (platform) value.platform = platform
      if (context.distribution !== undefined) value.distribution = context.distribution
      if (context.user !== undefined) value.user = context.user
      return value
    }

    step(1) // 解析工作
    let parsed: ParsedShell
    try {
      parsed =
        language === 'powershell'
          ? ((await parsers.parse('powershell', source.text, { signal: env.signal })) as ParsedShell)
          : await parsePosix(source.text, language, parserLimits as Parameters<typeof parsePosix>[2], env.signal)
    } catch (error) {
      // 解析器语法失败 -> 部分分析，由 main 通过 gap 通道分诊。资源/基础设施
      // 失败以及取消会向外传播，使调用方 fail-closed。
      if ((error as { code?: unknown } | null | undefined)?.code === 'SYNTAX') {
        gap('parse-error', origin)
        return
      }
      throw error
    }

    const state: ShellState = { commands: 0, children: 0 }
    const gapKinds = new Set<string>()
    let controlFlowSeen = false
    const emitGap = (kind: string): void => {
      if (kind === 'control-flow') controlFlowSeen = true
      if (gapKinds.has(kind)) return
      gapKinds.add(kind)
      gap(kind, origin)
    }
    const commandOrigin: OriginFn = (index, name) => ({ ...origin, commandIndex: index, commandName: name })
    const conditionOf = (cmd: ShellCommand): string => {
      if (language === 'powershell') {
        // 脚本块/子表达式范围属于受门控的执行。仅当单元没有助手无法归属到
        // 单条命令的控制流构造时，顶层范围才可证明为无条件。
        if (cmd.scope !== undefined && cmd.scope !== 'script') return 'possible'
        return controlFlowSeen ? 'unknown' : 'certain'
      }
      return cmd.condition ?? 'unknown'
    }
    const SUBSHELL_SCOPES = new Set(['CmdSubst', 'Subshell', 'ProcSubst'])
    const emitContext = (cmd: ShellCommand): Record<string, unknown> => {
      const value = unitContext()
      // 命令替换/子 shell 内的命令以该子 shell 的 cwd 运行，本分析不跟踪它：
      // 其 cwd 保持不可证明（省略），而不继承父级的。
      const subshell = cmd !== undefined && SUBSHELL_SCOPES.has(cmd.scope as string)
      if (!subshell && trackedCwd !== undefined) value.cwd = trackedCwd
      return value
    }

    for (const reason of parsed.unknown ?? []) {
      const kind = classifyParserUnknown(reason)
      if (kind) emitGap(kind)
    }

    // 可证明的工作目录：main 提供的绝对 cwd（目标平台语义），再由经主机文件系统
    // 验证的同单元字面量 `cd` 命令细化。无法证明的 cd 会移除可证明的 cwd。
    let trackedCwd =
      typeof context.cwd === 'string' && pathMod.isAbsolute(context.cwd) ? pathMod.normalize(context.cwd) : undefined

    for (let index = 0; index < parsed.commands.length; index += 1) {
      if (state.commands >= limits.maxCommands) {
        emitGap('budget-commands')
        return
      }
      const cmd = parsed.commands[index]
      const posix = language !== 'powershell'
      const args = Array.isArray(cmd.args) ? cmd.args : []
      const name = cmd.name

      if (typeof name === 'string' && CD_FAMILY.has(name.toLowerCase())) await trackCd(cmd)

      if (typeof name === 'string' && isStateMutator(name, language)) emitGap('state-mutation')

      if (name === null) {
        // 动态执行通道（名称为动态）或仅含重定向的语句（无命令词）。
        // 重定向仍然生效。
        if (
          args.length > 0 ||
          (parsed.unknown ?? []).some((reason) => String(reason).startsWith('Dynamic command or argument'))
        ) {
          candidate(
            'dynamic-execution',
            'Command name is dynamic; the executed program cannot be identified from the AST',
            undefined,
            commandOrigin(index, null),
          )
          step(1)
        }
        emitRedirects(cmd, index, {
          operation,
          commandOrigin,
          emitContext,
          conditionOf,
          step,
          state,
          limits,
          emitGap,
          name: null,
        })
        continue
      }

      const consumed = await handleWrapper({
        cmd,
        index,
        name,
        posix,
        args,
        language,
        context,
        state,
        limits,
        emitGap,
        child,
        step,
        operation,
        emitRedirects,
        emitContext,
        commandOrigin,
        conditionOf,
      })
      if (!consumed) {
        // 重定向先于其所属调用建模，使同一次调用的盘存先看到文件效果。
        emitRedirects(cmd, index, {
          operation,
          commandOrigin,
          emitContext,
          conditionOf,
          step,
          state,
          limits,
          emitGap,
          name,
        })
        emitCommand({
          cmd,
          index,
          name,
          args,
          language,
          command,
          step,
          state,
          limits,
          emitGap,
          emitContext,
          commandOrigin,
        })
      }
    }

    async function trackCd(cmd: ShellCommand): Promise<void> {
      // 命令替换/子 shell 内的 cd 不改变父 shell 的 cwd：绝不传播，绝不标记。
      if (language !== 'powershell' && SUBSHELL_SCOPES.has(cmd.scope as string)) return
      const arg = trackableCdArgument(Array.isArray(cmd.args) ? cmd.args : [])
      const scopeOk = cmd.scope === undefined || cmd.scope === 'script' || cmd.scope === 'file'
      if (arg !== null && domain === 'host' && scopeOk && typeof trackedCwd === 'string') {
        const resolved = pathMod.isAbsolute(arg) ? pathMod.normalize(arg) : pathMod.resolve(trackedCwd, arg)
        try {
          const info = await fs.lstat(resolved)
          // 真实目录会移动被跟踪的 cwd；缺失/非目录/符号链接目标在
          // 执行时可能解析为不同的结果。
          if (info.isDirectory() && !info.isSymbolicLink()) {
            trackedCwd = resolved
            return
          }
        } catch {
          /* 落入后续：无法证明 */
        }
      }
      trackedCwd = undefined
      emitGap('state-mutation')
    }

    function emitCommand({
      cmd,
      index,
      name,
      args,
      language: dialect,
      command: emitCommandFn,
      step: stepFn,
      state: st,
      limits: budget,
      emitGap: emitGapLocal,
      emitContext: ctxFn,
      commandOrigin: originFn,
    }: EmitCommandArgs): void {
      if (st.commands >= budget.maxCommands) {
        emitGapLocal('budget-commands')
        return
      }
      const powershell = dialect === 'powershell'
      const payload: EmitPayload = {
        origin: originFn(index, name),
        context: ctxFn(cmd),
        condition: conditionOf(cmd),
        ...(powershell ? { powershell: true } : {}),
        patterns: computePatterns(args, cmd.words, { powershell }),
        dataArgs: computeDataArgs(name, args, { powershell }),
      }
      if (!powershell) {
        const literalOperands = computeLiteralOperands(cmd.words)
        if (literalOperands) payload.literalOperands = literalOperands
      } else {
        // 相邻上游溯源保持为事实而非决策：本模块从不调用 env.candidate，
        // 也从不据此移除命令。
        const pipeline = pipelineOf(cmd)
        if (pipeline) payload.pipeline = pipeline
      }
      // 原始 heredoc 正文随命令事实一并传递：由共享目录决定哪些接收方消费它们
      // （shell 解释器、ssh），哪些保持为数据（cat、tee、python、…）。heredoc 不存在
      // 文件操作，因此它与重定向操作保持分离。
      const heredocs = collectHeredocs(cmd.redirects)
      if (heredocs) payload.heredocs = heredocs
      emitCommandFn(name, args, payload)
      stepFn(1)
      st.commands += 1
    }

    function emitRedirects(
      cmd: ShellCommand,
      index: number,
      {
        operation: emitOperationFn,
        commandOrigin: originFn,
        emitContext: ctxFn,
        conditionOf: condFn,
        step: stepFn,
        state: st,
        limits: budget,
        emitGap: emitGapLocal,
        name,
      }: EmitRedirectsArgs,
    ): void {
      for (const redirect of Array.isArray(cmd.redirects) ? cmd.redirects : []) {
        const action =
          redirect.operator === '>' || redirect.operator === '>|' || redirect.operator === '&>'
            ? 'truncate-content'
            : redirect.operator === '>>' || redirect.operator === '&>>'
              ? 'write-content'
              : redirect.operator === '<' || redirect.operator === '<>'
                ? 'read-content'
                : null // heredoc 与流合并没有文件目标
        if (!action) continue
        if (st.commands >= budget.maxCommands) {
          emitGapLocal('budget-commands')
          return
        }
        emitOperationFn(
          action,
          redirect.target === null || redirect.target === undefined
            ? { kind: 'unknown', reason: 'Redirect target is dynamic' }
            : { kind: 'exact', paths: [redirect.target] },
          {
            origin: originFn(index, name),
            context: ctxFn(cmd),
            condition: condFn(cmd),
            recursive: false,
            preview: false,
            details: { operator: redirect.operator },
          },
        )
        stepFn(1)
        st.commands += 1
      }
    }

    /**
     * 尝试消费一个解释器调用，其内联脚本显式存在于外层 AST 中，并发出一个
     * 嵌套分析子单元。其他所有情形（脚本文件、WSL、cmd、动态内联脚本、
     * 非 shell 程序）都保留为供共享目录使用的普通命令事实。
     * 当包装器被消费时返回 true。
     */
    async function handleWrapper({
      cmd,
      index,
      name,
      posix,
      args,
      state: st,
      limits: budget,
      emitGap: emitGapLocal,
      child: emitChild,
      step: stepFn,
      operation: emitOperationFn,
      emitRedirects: redirectFn,
      emitContext: ctxFn,
      commandOrigin: originFn,
      conditionOf: condFn,
    }: HandleWrapperArgs): Promise<boolean> {
      const { trusted, base, qualified } = wrapperName(name, { posix })
      if (qualified) {
        // 带路径限定、形似解释器的名称（如 /tmp/bash）不是受信任的包装器，
        // 不会被消费；它保留为命令事实。
        if (interpreterShapedName(name)) emitGapLocal('untrusted-interpreter-path')
        return false
      }
      if (looksLikeOpaqueInterpreter(name, posix)) {
        // 例如 POSIX 的 `BASH`/`bash.exe`/`BaSh`：可能是任意外部程序。
        emitGapLocal('opaque-interpreter')
        return false
      }
      if (!trusted || base === null) return false

      if (CMD_NAMES.has(base)) {
        emitGapLocal('cmd-inline')
        return false
      }
      if (OTHER_POSIX_SHELLS.has(base)) {
        // dash/zsh/ksh/... 没有受支持的文法；内联形式保持不透明。
        emitGapLocal('unsupported-interpreter')
        return false
      }
      let innerDialect
      if (POWERSHELL_NAMES.has(base)) innerDialect = 'powershell'
      else innerDialect = SHELL_WRAPPER_DIALECT.get(base)
      if (!innerDialect) return false // 不是 shell 解释器：普通命令事实

      const inline = interpreterInlineScript(args, { powershell: innerDialect === 'powershell' })
      if (inline.encoded) emitGapLocal('encoded-command')
      if (inline.unknownReason) for (const kind of mapInterpreterUnknowns(inline.unknownReason)) emitGapLocal(kind)
      if (inline.dynamic) emitGapLocal('dynamic-script')
      if (inline.dynamic || inline.hasFileArg || inline.script === null) return false

      // 显式嵌套执行：消费包装器，并把可证明的内联文本交回 main 进行路由。
      // 子单元继承该单元的上下文（domain/platform/distribution/user）与被跟踪的 cwd；
      // 子 shell 内的包装器没有可证明的 cwd 可继承。
      if (st.children >= budget.maxChildren) {
        emitGapLocal('budget-children')
        return false
      }
      const childContext = { ...ctxFn(cmd), dialect: innerDialect }
      // 外层解释器仍会执行包装器自身的重定向；它们在所属调用之前建模。
      redirectFn(cmd, index, {
        operation: emitOperationFn,
        commandOrigin: originFn,
        emitContext: ctxFn,
        conditionOf: condFn,
        step: stepFn,
        state: st,
        limits: budget,
        emitGap: emitGapLocal,
        name,
      })
      emitChild({
        unitId: `${unit.unitId}/${index}`,
        source: { kind: 'inline', text: inline.script },
        language: innerDialect,
        context: childContext,
        origin: originFn(index, name),
      })
      stepFn(1)
      st.children += 1
      return true
    }
  }

  return {
    analyze,
    /** 预热持久解析器 helper（有界冷启动）；注入的池若未提供则不预热。 */
    ...(parsers.warmup ? { warmup: () => parsers.warmup!() } : {}),
    /** 等待持久解析器 helper 就绪，供上层在分析预算之外调用。 */
    ...(parsers.ready ? { ready: () => parsers.ready!() } : {}),
    /** 终止拥有的解析器池；注入的池保持不变。 */
    async dispose() {
      if (ownedParsers) await ownedParsers.dispose()
    },
  }
}
