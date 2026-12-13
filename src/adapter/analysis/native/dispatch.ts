// 生产前门：命令目录把 argv 交给原生领域注册表。
//
// 注册表只返回结构化事实/发现；本模块把注册表的 `MatchOutcome` 归类为
// `NativeDispatchOutcome`，使命令目录能明确区分 hit / no-risk / unmodeled / fault /
// unhandled 并各走一条真实分支（不再把一切塌缩成“有事实/无事实”）。主分派不硬编码
// 任何程序名或程序→包映射：是否参与本次调用由注册表自身的覆盖范围
//（`handlesProgram`）与调用级有效配置给出的 `enabledPacks` 共同决定——新增领域包
// 只需注册，无需改这里或 commands.ts。

import { createNativeRegistry } from './index.js'
import type { NativeRegistry } from './registry.js'
import type { Dialect, ExecutionDomain, NativeDispatchOutcome } from './types.js'

// 按启用包集合缓存注册表，避免每次调用重建。键为排序去重后的包 id 连接串；
// `undefined`（直接调用/测试）使用独立的“全量”键，避免与“空集合”混淆。
const ALL_PACKS_KEY = '\u0000all'
const registryCache = new Map<string, NativeRegistry>()

function registryFor(enabledPacks?: readonly string[]): NativeRegistry {
  const key = enabledPacks === undefined ? ALL_PACKS_KEY : [...new Set(enabledPacks)].sort().join(',')
  let registry = registryCache.get(key)
  if (!registry) {
    registry = createNativeRegistry(enabledPacks)
    registryCache.set(key, registry)
  }
  return registry
}

// 命令目录也接收外部提供者的字符串。只将契约中的值交给规则，缺省值沿用注册表默认行为。
function executionDomain(value?: string): ExecutionDomain | undefined {
  switch (value) {
    case undefined:
    case 'host':
    case 'wsl':
    case 'ssh':
    case 'container':
    case 'remote':
      return value
    default:
      return 'unknown'
  }
}

function executionCondition(value?: string) {
  return value === undefined || value === 'certain' || value === 'possible' ? value : 'unknown'
}

export interface NativeMatchInput {
  program: string
  args: readonly (string | null)[]
  dialect?: Dialect
  domain?: string
  context?: Readonly<Record<string, unknown>>
  origin?: Readonly<Record<string, unknown>>
  condition?: string
  /** 本次调用生效的领域包 id。省略时使用全部随附规则包（仅供直接调用/测试）；
   * 生产路径始终传入调用级有效配置中的集合。 */
  enabledPacks?: readonly string[]
  /** 仅测试用的注册表覆盖缝隙：给定后直接使用，不查缓存；生产路径不传。 */
  _registry?: NativeRegistry
}

/** 把注册表的匹配结果归类为命令目录消费的判别结果。
 *
 * 覆盖范围/启用集合/选项结束符都在此先判：不归本注册表处理时返回 `unhandled`，
 * 调用方回退既有处理器。代码处理器抛错会被捕获并归为 `fault`（携带原始错误，
 * 调用方据此保留既有的分析故障处理），因此“原生匹配失败”与“未建模/回退”在类型上
 * 不再混淆。 */
export function matchNativeCommand(input: NativeMatchInput): NativeDispatchOutcome {
  const program = input.program.toLowerCase()
  const registry = input._registry ?? registryFor(input.enabledPacks)
  if (!registry.handlesProgram(program)) return { kind: 'unhandled' }
  // `--` 以声明式匹配器未建模的、供应商相关的语义结束选项解析（既有操作数收集器
  // 对裸 `--` 的处理不同：`collectNames` 拒绝它，terraform 的过滤器则继续）。
  // 它是复杂形态，因此留给既有处理器——这样两条路径产出的事实保持一致。
  if (input.args.includes('--')) return { kind: 'unhandled' }
  let outcome
  try {
    outcome = registry.match({
      program,
      args: input.args,
      dialect: input.dialect,
      domain: executionDomain(input.domain),
      context: input.context,
      origin: input.origin,
      condition: executionCondition(input.condition),
    })
  } catch (error) {
    return {
      kind: 'fault',
      reason: error instanceof Error ? error.message : String(error),
      error,
    }
  }
  switch (outcome.status) {
    case 'hit':
      return { kind: 'hit', ruleId: outcome.ruleId, facts: outcome.facts, findings: outcome.findings }
    case 'preview':
    case 'recognized-no-risk':
      return { kind: 'no-risk', status: outcome.status, ruleId: outcome.ruleId }
    case 'deferred':
    case 'unmodeled':
      return { kind: 'unmodeled', status: outcome.status, reason: outcome.reason }
    case 'no-match':
      return { kind: 'unhandled' }
  }
}
