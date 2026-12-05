// 目标路径解析（#11/#10）：从 evidence/index 抽离的纯目标解析辅助——把分析事实的 target
// 结构解析为身份候选路径、选择器或首个精确路径。无 I/O、无共享状态。

import { absoluteCwd } from './internal.js'
import type { EvidenceContext, EvidenceOperation } from './types.js'

/** 选择器形状的 deviceMutation（{diskNumber}|{driveLetter}）；字符串则视为路径。 */
export function selectorFromDeviceMutation(declared: unknown): Record<string, unknown> | null {
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) return null
  const source = declared as Record<string, unknown>
  const selector: Record<string, unknown> = {}
  if (Number.isSafeInteger(source.diskNumber)) selector.diskNumber = source.diskNumber
  if (typeof source.driveLetter === 'string') selector.driveLetter = source.driveLetter
  return Object.keys(selector).length > 0 ? selector : null
}

/** 路径形状的 deviceMutation：字符串路径，或携带 `path` 成员的对象。 */
export function deviceMutationPaths(declared: unknown): string[] {
  if (typeof declared === 'string' && declared !== '') return [declared]
  if (
    declared &&
    typeof declared === 'object' &&
    !Array.isArray(declared) &&
    typeof (declared as Record<string, unknown>).path === 'string' &&
    (declared as Record<string, unknown>).path !== ''
  ) {
    return [(declared as Record<string, unknown>).path as string]
  }
  return []
}

/** git-history 销毁的身份命名路径：有界只读探测得到的仓库真实公共目录，回退到探测 cwd。 */
export async function gitHistoryIdentityPath(operation: EvidenceOperation, ctx: EvidenceContext): Promise<string> {
  const cwd = absoluteCwd(operation.context?.cwd)
  const common = cwd ? await ctx.commonDirFor(cwd) : null
  return common ?? cwd ?? ''
}

/** 首个精确路径（exact 的 paths[0]，或 subtree 的 root），无法确定时为 null。 */
export function firstExactPath(target: Record<string, unknown>): string | null {
  if (target.kind === 'exact')
    return (
      ((Array.isArray(target.paths) ? target.paths : []).find((value) => typeof value === 'string' && value !== '') as
        string | undefined) ?? null
    )
  if (target.kind === 'subtree' && typeof target.root === 'string') return target.root
  return null
}
