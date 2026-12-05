// 写入失效判定（#11）：从 evidence/index 抽离的纯逻辑——判断调用内靠前的写入是否可能改变
// 稍后删除的目标集合。纯函数、无 I/O，便于单元测试；由 collect 编排复用，降低 index 耦合。

import { absoluteCwd, resolveLocal, withinExact } from './internal.js'
import type { EvidenceOperation } from './types.js'

/** 用于重叠检查的一个已知范围描述。 */
export interface ScopeLike {
  unknown: boolean
  paths: string[]
  roots: string[]
}

/** 会改动既有条目的操作（写入/截断）。 */
export const MUTATING_ACTIONS = new Set(['write-content', 'truncate-content'])

/** 一个操作目标的可解析已知范围；fs 域或无法解析时失败关闭为 unknown。 */
export function knownScopeOf(operation: EvidenceOperation): ScopeLike {
  const target = (operation.target ?? { kind: 'unknown' }) as Record<string, unknown>
  // fs 域范围在宿主机侧是不透明的：能否与稍后的删除重叠在此无法证明，因此像无法解析的范围一样失败关闭。
  if ((operation.context?.domain ?? 'unknown') === 'fs') return { unknown: true, paths: [], roots: [] }
  const cwd = absoluteCwd(operation.context?.cwd)
  if (target.kind === 'exact') {
    const paths = (Array.isArray(target.paths) ? target.paths : [])
      .map((value) => resolveLocal(value, cwd))
      .filter((value): value is string => Boolean(value))
    return paths.length ? { unknown: false, paths, roots: [] } : { unknown: true, paths: [], roots: [] }
  }
  if (target.kind === 'pattern' && typeof target.base === 'string') {
    const base = resolveLocal(target.base, cwd)
    return base ? { unknown: false, paths: [], roots: [base] } : { unknown: true, paths: [], roots: [] }
  }
  if (target.kind === 'subtree' && typeof target.root === 'string') {
    const root = resolveLocal(target.root, cwd)
    return root ? { unknown: false, paths: [], roots: [root] } : { unknown: true, paths: [], roots: [] }
  }
  return { unknown: true, paths: [], roots: [] }
}

/** 写入范围是否可能与删除范围重叠（任一未知即视为重叠，安全方向；仅 Windows 折叠大小写）。 */
export function scopesOverlap(write: ScopeLike, del: ScopeLike, windows: boolean): boolean {
  if (write.unknown || del.unknown) return true
  // 仅在 Windows 上折叠大小写：别名必须使其失效（安全方向）。
  const hit = (a: string, b: string): boolean => withinExact(a, b, windows) || withinExact(b, a, windows)
  const targets = [...del.paths, ...del.roots]
  const sources = [...write.paths, ...write.roots]
  return targets.some((t) => sources.some((s) => hit(s, t)))
}
