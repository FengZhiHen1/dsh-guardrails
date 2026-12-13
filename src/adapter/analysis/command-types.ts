import type { ExecutionContext } from '../context.js'
import type { Argv, CoverageGap, OperationTarget } from '../../core/facts.js'
import type { NativeRegistry } from './native/registry.js'

// 命令目录分发层的共享结构类型。
//
// 这些类型描述分析器（index.ts）、shell/program provider 与两份命令目录
// （commands.ts、commands-remote.ts）之间的动态边界。它们不增加运行时代码、
// 不改变任何行为，只为目录之间已经传递的 argv/option/env 形状命名。
//
// argv 是 `(string | null)[]`：已解析的词是字符串，动态解析的词（变量、替换、
// 展开）是 null。其唯一权威定义见 `src/core/facts.ts`（`Argv`），此处转出以保持
// 既有导入路径。option 袋携带并行的各条事实通道（`patterns`、`literalOperands`、
// `heredocs`、`pipeline`）以及执行上下文和 origin；它通过索引签名保持开放，
// 因为处理函数在展开时会追加 `recursive`、`details`、`exactRecursive` 等临时字段。

/** 规范化参数向量：已解析的词是字符串，未解析的词是 null。 */
export type { Argv } from '../../core/facts.js'

/** 一个位置操作数及其在 argv 中的 0 起始槽位，外加可选的归档基目录
 * （tar 会把 `-C` 目录与每个成员一并保留）。 */
export interface Operand {
  value: string | null
  index: number
  base?: string | null
}

/** 每个单元与事实都携带的执行上下文（结构）；唯一权威定义见 `../context.ts`。 */
export type CommandContext = ExecutionContext

/** 贯通两份目录的 options/事实载荷（结构）。 */
export interface CommandOptions {
  [key: string]: unknown
  context: CommandContext
  origin?: unknown
  condition?: string
  powershell?: boolean
  patterns?: boolean[]
  literalOperands?: boolean[]
  heredocs?: { operator: string; body: string }[]
  pipeline?: { index: number; source: string | null }
}

/** 命令解析器视角下的一个单元：队列帧字段，加上由调用方合并进来的
 * 可选发出载荷（`{ ...unit, ...options }`）。 */
export interface ResolveUnit extends CommandOptions {
  language?: string
  cmdDialect?: boolean
}

/** 交给解析器的环境（结构化的分析器边界）。 */
export interface CommandEnv {
  gap(kind: string, origin?: unknown, recognition?: CoverageGap['recognition']): void
  operation(action: string, target: unknown, options?: Record<string, unknown>): void
  candidate(kind: unknown, reason: unknown, knownScope?: unknown, origin?: unknown): void
  child(input: unknown): void
  readonly registry?: NativeRegistry
}

/** 远程目录处理函数可用的精确环境。受信任处理器只发出操作事实与风险候选，
 * 不发出覆盖缺口或子单元（那些由主分派负责），因此这里只暴露 `operation`/`candidate`，
 * `operation` 的 `target` 直接是核心 `OperationTarget`，避免在桥接处强转。 */
export interface RemoteCommandEnv {
  operation(action: string, target: OperationTarget, options?: Record<string, unknown>): void
  candidate(kind: unknown, reason: unknown, knownScope?: unknown, origin?: unknown): void
}

/** 远程目录处理函数：argv 加 options 与 env，返回它是否已发出事实
 * （调用方把 `=== true` 映射到自己的控制流）。 */
export type RemoteHandler = (args: Argv, options: CommandOptions, env: RemoteCommandEnv) => unknown
