// 灾难身份观测（#11）：把「一个操作是否销毁灾难级对象」的身份取证从 evidence/index 抽离为
// 独立模块。只读探测、失败关闭；共享截止时间与扫描预算由传入的 ctx 约束。纯编排 + 只读探测，
// 不修改文件系统。

import fs from 'node:fs/promises'
import path from 'node:path'
import { errorField, hasDotDot } from './internal.js'
import {
  RULES,
  metadataProbe,
  matchSystemTree,
  observeDeviceIdentity,
  observeDeviceSelectorIdentity,
  observeLinuxBlockIdentity,
  isDeviceNamespacePath,
} from './identity.js'
import { deviceMutationPaths, gitHistoryIdentityPath, selectorFromDeviceMutation } from './target-paths.js'
import type { EvidenceContext, EvidenceIdentity, EvidenceOperation, InventoryState } from './types.js'
import type { WindowsInventory } from '../windows-devices.js'

/** 破坏性动作集合（含 git 破坏语义）；灾难身份只对破坏性非预览操作产生。 */
export const DESTRUCTIVE = new Set(['delete', 'move-source', 'git-clean', 'git-restore', 'git-worktree-remove'])

/**
 * 为一个操作收集灾难身份（规则模型「规则目录」catastrophic.*）。
 * 结论是失败关闭且有探测支撑的：
 * - git-history-destroy 来自分析证实的子命令事实，但已证实的预览（`git push --dry-run`）
 *   不销毁任何东西且不记录任何身份；
 * - 声明的 deviceMutation 只是分析侧“本操作具有破坏性设备用途”的事实——它不是物理设备的证明
 *   （普通镜像文件不得仅因该词就被拒绝）。设备身份只由已校验的只读宿主机探测授予；可探测但
 *   无法证明的设备保持无身份并记录一条显式身份问题（关键身份取证失败 → 调用方的检查失败语义）。
 *   声明的事实在透传操作上保留给策略。
 * - 系统树与 git 元数据身份只适用于普通路径上的破坏性非预览操作，依据与已证实宿主机观察的
 *   realpath 相等。
 */
export async function collectIdentities(
  operation: EvidenceOperation,
  state: InventoryState,
  ctx: EvidenceContext,
  identities: EvidenceIdentity[],
): Promise<void> {
  const { action } = operation
  const target = (operation.target ?? { kind: 'unknown' }) as Record<string, unknown>
  const details = (operation.details ?? {}) as Record<string, unknown>
  const domain = operation.context?.domain ?? 'unknown'
  const hostProbes = domain === 'host' && (operation.context?.platform ?? ctx.platform) === ctx.platform

  // 1) Git 历史销毁：当一个有界只读探测可行时，身份命名仓库真实公共目录，否则用探测 cwd。
  //    已证实的预览（例如 `git push --dry-run`）不移除任何东西且不记录任何身份。其他域上
  //    不做宿主机探测。
  if (action === 'git-history-destroy') {
    if (operation.preview !== true) {
      identities.push({ ruleId: RULES.gitHistory, path: await gitHistoryIdentityPath(operation, ctx), action })
    }
    return
  }

  if (!hostProbes || operation.preview === true) return

  // 2) 原始存储写入可以在不删除目录条目的情况下销毁设备。
  const mayMutate =
    DESTRUCTIVE.has(action) || action === 'write-content' || action === 'truncate-content' || details.deviceMutation
  if (!mayMutate) return
  const selector = selectorFromDeviceMutation(details.deviceMutation)
  if (selector) {
    const identity = await observeDeviceSelectorIdentity({
      selector,
      windowsInventory: ctx.windowsInventory as WindowsInventory | undefined,
      signal: ctx.signal,
      deadlineAt: ctx.deadlineAt,
    })
    if (identity) identities.push({ ruleId: RULES.device, path: JSON.stringify(selector), action })
    else ctx.noteIssue({ kind: 'device-identity-unproven', reason: 'device selector could not be proven physical' })
  }
  const devicePaths = new Set<string>()
  for (const declaredPath of deviceMutationPaths(details.deviceMutation)) {
    if (isDeviceNamespacePath(declaredPath, ctx.platform)) devicePaths.add(declaredPath)
  }
  for (const absolute of identityPaths(target, operation.context?.cwd)) {
    if (isDeviceNamespacePath(absolute, ctx.platform)) devicePaths.add(absolute)
  }
  for (const absolute of devicePaths) {
    let identity: string | null = null
    if (ctx.windows) {
      identity = await observeDeviceIdentity({
        target: absolute,
        windowsInventory: ctx.windowsInventory as WindowsInventory | undefined,
        signal: ctx.signal,
        deadlineAt: ctx.deadlineAt,
      })
    } else if (ctx.platform === 'linux') {
      const metadata = await metadataProbe(absolute, { signal: ctx.signal })
      if (
        (metadata.state === 'known' && !metadata.stat.isBlockDevice()) ||
        (metadata.state === 'unknown' && (metadata.code === 'ENOENT' || metadata.code === 'ENOTDIR'))
      )
        continue
      identity = await observeLinuxBlockIdentity({
        target: absolute,
        systemTrees: await ctx.getSystemTrees(),
        signal: ctx.signal,
        consume: ctx.consume,
        deadlineAt: ctx.deadlineAt,
      })
    }
    if (identity) identities.push({ ruleId: RULES.device, path: absolute, action })
    else
      ctx.noteIssue({
        kind: 'device-identity-unproven',
        reason: 'device probe could not prove physical identity',
        path: absolute,
      })
  }

  // 3) 普通路径：仅宿主机系统树身份，且仅破坏性操作。
  if (!DESTRUCTIVE.has(action)) return
  for (const absolute of identityPaths(target, operation.context?.cwd)) {
    if (isDeviceNamespacePath(absolute, ctx.platform)) continue // 已在上面处理
    const real = await knownRealPath(state, absolute, ctx)
    if (!real) continue
    // 整个宿主机系统树销毁——仅 realpath 相等：删除树内单个文件是普通删除，不是灾难身份。
    if (matchSystemTree(await ctx.getSystemTrees(), real, ctx.windows)) {
      identities.push({ ruleId: RULES.root, path: real, action })
      continue
    }
    // DSR-033：销毁一个完整 Git 仓库（`.git` 主体本身、裸仓库，或包含其一目录树）是审批提示，
    // 不是绝对拒绝。盘存以带范围句子的有意 unknown 来表达它；此处不再产生任何灾难身份。
  }
}

/** 顶层身份路径：精确目标路径与子树根，针对 cwd 解析。 */
function identityPaths(target: Record<string, unknown>, cwd: unknown): string[] {
  const resolve = (value: unknown): string | null => {
    if (typeof value !== 'string' || value === '' || value.includes('\u0000') || hasDotDot(value)) return null
    return path.isAbsolute(value) ? path.normalize(value) : cwd ? path.resolve(cwd as string, value) : null
  }
  if (target.kind === 'exact')
    return (Array.isArray(target.paths) ? target.paths : [])
      .map(resolve)
      .filter((value): value is string => Boolean(value))
  if (target.kind === 'subtree') {
    const root = resolve(target.root)
    return root ? [root] : []
  }
  return []
}

/**
 * 顶层身份候选的真实路径，从盘存遍历中缓存。链接条目缓存为 null：移除链接绝不销毁其后的树，
 * 因此绝不能通过它解析出任何身份。
 */
async function knownRealPath(state: InventoryState, absolute: string, ctx: EvidenceContext): Promise<string | null> {
  const key = path.normalize(absolute)
  if (state.realPaths.has(key)) return state.realPaths.get(key) as string | null
  try {
    const info = await fs.lstat(absolute)
    if (info.isSymbolicLink()) {
      state.realPaths.set(key, null)
      return null
    }
  } catch (error) {
    const code = errorField(error, 'code')
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      state.realPaths.set(key, null)
      return null
    }
    throw error
  }
  const probe = await metadataProbe(absolute, { signal: ctx.signal })
  const real = probe.state === 'known' ? probe.path : null
  state.realPaths.set(key, real)
  return real
}
