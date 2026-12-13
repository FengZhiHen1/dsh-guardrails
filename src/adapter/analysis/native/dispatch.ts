// 生产前门桥：命令目录把 Terraform/Pulumi 的 argv 交给原生领域注册表。
//
// 注册表只返回结构化事实；本桥对每个非命中 argv 返回 null，使调用方回退到
// commands-remote 的既有处理器，从而保留既有默认覆盖。哪些领域包参与本次调用由
// 调用级有效配置给出的 `enabledPacks` 决定：被停用的包绝不产出任何事实，其增量
// 分析不参与判定。

import { createPilotRegistry } from './index.js'
import type { NativeRegistry } from './registry.js'
import type { Dialect, ExecutionDomain, NativeFact } from './types.js'

/** 程序名到其所属领域规则包稳定 id 的映射。 */
const PACK_OF_PROGRAM: Readonly<Record<string, string>> = {
  terraform: 'native.terraform',
  pulumi: 'native.pulumi',
}

// 按启用包集合缓存注册表，避免每次调用重建。键为排序去重后的包 id 连接串。
const registryCache = new Map<string, NativeRegistry>()
// 直接调用（未提供 enabledPacks）时使用的全量注册表，保持对既有直接调用者的行为。
const allRegistry = createPilotRegistry()

function registryFor(enabledPacks: readonly string[]): NativeRegistry {
  const key = [...new Set(enabledPacks)].sort().join(',')
  let registry = registryCache.get(key)
  if (!registry) {
    registry = createPilotRegistry(enabledPacks)
    registryCache.set(key, registry)
  }
  return registry
}

export interface PilotMatchInput {
  program: string
  args: readonly (string | null)[]
  dialect?: string
  domain?: string
  context?: Readonly<Record<string, unknown>>
  origin?: Readonly<Record<string, unknown>>
  condition?: string
  /** 本次调用生效的领域包 id。省略时使用全部随附规则包（仅供直接调用/测试）；
   * 生产路径始终传入调用级有效配置中的集合。 */
  enabledPacks?: readonly string[]
}

/** 当已启用的原生注册表识别出该程序的命令时返回操作事实，否则返回 null 表示
 * 调用方必须回退到既有处理器。 */
export function matchPilotCommand(input: PilotMatchInput): readonly NativeFact[] | null {
  const program = input.program.toLowerCase()
  const packId = PACK_OF_PROGRAM[program]
  if (!packId) return null
  // 领域包停用：该包不参与本次调用，交给既有处理器保留默认覆盖。
  if (input.enabledPacks !== undefined && !input.enabledPacks.includes(packId)) return null
  // `--` 以声明式匹配器未建模的、供应商相关的语义结束选项解析（既有操作数收集器
  // 对裸 `--` 的处理不同：`collectNames` 拒绝它，terraform 的过滤器则继续）。
  // 它是复杂形态，因此留给既有处理器——这样两条路径产出的事实保持一致。
  if (input.args.includes('--')) return null
  const registry = input.enabledPacks === undefined ? allRegistry : registryFor(input.enabledPacks)
  const outcome = registry.match({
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
