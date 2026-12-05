// 生产前门桥（Issue #6 阶段 2）。
//
// 原生试点注册表对 Terraform/Pulumi 程序优先运行。声明式（或委托）的 HIT 会以
// 遗留处理器本会产出的精确操作事实被回放。其他任何形态——动态操作数、未建模标志、
// 预览、`--` 选项结束、或无匹配——返回 null，使调用方回退到 commands-remote
//（对那些形态它仍具权威）。
//
// 注册表从不授权也从不执行：它只返回结构化事实。本桥对每一个非命中 argv 保留
// 遗留处理器的精确语义，方式是委托给它，而不是重新解释该形态。

import { createPilotRegistry } from './index.js'
import type { Dialect, ExecutionDomain, NativeFact } from './types.js'

const PILOT_PROGRAMS = new Set(['terraform', 'pulumi'])

// 每进程一个注册表实例；规则包在加载时校验。
const pilotRegistry = createPilotRegistry()

export interface PilotMatchInput {
  program: string
  args: readonly (string | null)[]
  dialect?: string
  domain?: string
  context?: Readonly<Record<string, unknown>>
  origin?: Readonly<Record<string, unknown>>
  condition?: string
}

/** 当原生注册表识别出该程序的命令时返回操作事实，否则返回 null 表示调用方必须
 * 回退到遗留处理器。 */
export function matchPilotCommand(input: PilotMatchInput): readonly NativeFact[] | null {
  const program = input.program.toLowerCase()
  if (!PILOT_PROGRAMS.has(program)) return null
  // `--` 以声明式匹配器未建模的、供应商相关的语义结束选项解析（遗留操作数收集器
  // 对裸 `--` 的处理不同：`collectNames` 拒绝它，terraform 的过滤器则继续）。
  // 它是复杂形态，因此留给遗留处理器——这样两条路径产出的事实保持一致。
  if (input.args.includes('--')) return null
  const outcome = pilotRegistry.match({
    program,
    args: input.args,
    dialect: input.dialect as Dialect | undefined,
    domain: input.domain as ExecutionDomain | undefined,
    context: input.context,
    origin: input.origin,
    condition: input.condition,
  })
  return outcome.status === 'hit' ? outcome.facts : null
}
