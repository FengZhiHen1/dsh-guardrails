// 生产前门：命令目录把 argv 交给原生领域注册表。
//
// 注册表只返回结构化事实；本模块对每个非命中 argv 返回 null，使调用方回退到
// commands-remote 的既有处理器，从而保留既有默认覆盖。主分派不硬编码任何程序名或
// 程序→包映射：是否参与本次调用由注册表自身的覆盖范围（`handlesProgram`）与调用级
// 有效配置给出的 `enabledPacks` 共同决定——新增领域包只需注册，无需改这里或 commands.ts。

import { createPilotRegistry } from './index.js'
import type { NativeRegistry } from './registry.js'
import type { Dialect, ExecutionDomain, NativeFact } from './types.js'

// 按启用包集合缓存注册表，避免每次调用重建。键为排序去重后的包 id 连接串；
// `undefined`（直接调用/测试）使用独立的“全量”键，避免与“空集合”混淆。
const ALL_PACKS_KEY = '\u0000all'
const registryCache = new Map<string, NativeRegistry>()

function registryFor(enabledPacks?: readonly string[]): NativeRegistry {
  const key = enabledPacks === undefined ? ALL_PACKS_KEY : [...new Set(enabledPacks)].sort().join(',')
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
  const registry = registryFor(input.enabledPacks)
  // 主分派无需知道哪个包覆盖哪个程序：注册表按已注册规则/分析器作答。未覆盖（或
  // 覆盖它的包本次未启用）时返回 null，交给既有处理器保留默认覆盖。
  if (!registry.handlesProgram(program)) return null
  // `--` 以声明式匹配器未建模的、供应商相关的语义结束选项解析（既有操作数收集器
  // 对裸 `--` 的处理不同：`collectNames` 拒绝它，terraform 的过滤器则继续）。
  // 它是复杂形态，因此留给既有处理器——这样两条路径产出的事实保持一致。
  if (input.args.includes('--')) return null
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
