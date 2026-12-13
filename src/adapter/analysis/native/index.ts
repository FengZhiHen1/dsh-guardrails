// 原生规则包基础设施的公共表面。
//
// 注册表与领域规则包是 Terraform/Pulumi 的生产前门：命令目录（经 `dispatch.ts`）
// 查询本模块，命中的结构化事实被回放进分析器 env；未命中的形态回退到
// commands-remote 的既有处理器。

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

/** 构建一个注册了随附领域规则包的注册表，包含它们的代码处理器。
 *
 * `enabledPacks` 省略时注册全部规则包（供直接调用与等价性测试使用）；给定一组包 id
 * 时只注册该集合，使“领域包停用”真正移除对应规则的增量分析能力。 */
export function createNativeRegistry(enabledPacks?: readonly string[]): NativeRegistry {
  const packs =
    enabledPacks === undefined ? bundledPacks() : bundledPacks().filter((pack) => enabledPacks.includes(pack.id))
  return new NativeRegistry({ packs })
}
