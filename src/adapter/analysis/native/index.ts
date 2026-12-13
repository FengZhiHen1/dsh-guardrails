export * from './types.js'
export * from './declarative.js'
export * from './registry.js'
export { terraformPack, createTerraformAnalyzer } from './packs/terraform.js'
export { pulumiPack, createPulumiAnalyzer } from './packs/pulumi.js'

import { NativeRegistry } from './registry.js'
import { terraformPack, createTerraformAnalyzer } from './packs/terraform.js'
import { pulumiPack, createPulumiAnalyzer } from './packs/pulumi.js'
import type { Pack } from './types.js'

/** 随附的领域规则包（含其受信任代码处理器），按稳定包 id 索引。单一事实源：
 * 生产注册表、等价性测试与“随附集合”断言都从这里取。 */
function bundledPacks(): Pack[] {
  return [
    { ...terraformPack, analyzers: [createTerraformAnalyzer()] },
    { ...pulumiPack, analyzers: [createPulumiAnalyzer()] },
  ]
}

/** 只注册本次明确启用的增量包。基础覆盖仍由命令目录提供。 */
export function createNativeRegistry(enabledPacks: readonly string[]): NativeRegistry {
  if (!enabledPacks.length) return new NativeRegistry()
  return new NativeRegistry({ packs: bundledPacks().filter((pack) => enabledPacks.includes(pack.id)) })
}
