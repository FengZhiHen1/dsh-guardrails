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
function bundledPacks(): { pack: Pack; analyzerProgram: 'terraform' | 'pulumi' }[] {
  return [
    { pack: terraformPack, analyzerProgram: 'terraform' },
    { pack: pulumiPack, analyzerProgram: 'pulumi' },
  ]
}

function analyzerFor(program: 'terraform' | 'pulumi') {
  return program === 'terraform' ? createTerraformAnalyzer() : createPulumiAnalyzer()
}

/** 每个随附包按本次是否启用装配：受信任代码处理器（基线覆盖）始终注册，声明式规则与
 * 策略只在该包启用时加入增量能力。这样试点程序只经注册表一次分派，基线覆盖不因停用
 * 包而消失，增量能力按有效包开关。 */
export function createNativeRegistry(enabledPacks: readonly string[]): NativeRegistry {
  const packs: Pack[] = bundledPacks().map(({ pack, analyzerProgram }) => {
    const enabled = enabledPacks.includes(pack.id)
    return {
      id: pack.id,
      name: pack.name,
      description: pack.description,
      rules: enabled ? pack.rules : [],
      analyzers: [analyzerFor(analyzerProgram)],
      ...(enabled && pack.policies ? { policies: pack.policies } : {}),
    }
  })
  return new NativeRegistry({ packs })
}
