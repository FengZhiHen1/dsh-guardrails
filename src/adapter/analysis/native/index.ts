// 原生规则包基础设施的公共表面。
//
// Terraform 与 Pulumi 规则包充当生产派发器的前门（命中直接产出；其他任何形态
// 回退到 commands-remote），由 commands.ts 经 `./dispatch.js` 导入本模块。

export * from './types.js'
export * from './declarative.js'
export * from './registry.js'
export { terraformPack, createTerraformAnalyzer } from './packs/terraform.js'
export { pulumiPack, createPulumiAnalyzer } from './packs/pulumi.js'

import { NativeRegistry } from './registry.js'
import { terraformPack, createTerraformAnalyzer } from './packs/terraform.js'
import { pulumiPack, createPulumiAnalyzer } from './packs/pulumi.js'

/** 构建一个注册了 Terraform 与 Pulumi 规则包的注册表，包含它们的代码处理器。
 * 供生产前门（`dispatch.ts`）与等价性测试使用。 */
export function createPilotRegistry(): NativeRegistry {
  return new NativeRegistry({
    packs: [
      { ...terraformPack, analyzers: [createTerraformAnalyzer()] },
      { ...pulumiPack, analyzers: [createPulumiAnalyzer()] },
    ],
  })
}
