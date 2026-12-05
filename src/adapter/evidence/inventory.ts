// inventory.js — 破坏性操作的有界只读目标盘存。
//
// 职责（docs/technical-details/架构重构设计「证据适配器」）：在操作自己的执行域内解释其目标，
// 用 lstat/opendir/realpath 观察目录条目，按域归一化路径去重，计数非豁免常规文件 + 链接条目，
// 单独列出已去重的目录，并记录可重建候选及其豁免判定。
//
// 身份与资源边界：
// - 仅元数据：lstat/opendir/realpath，或针对不透明 `domain: 'fs'` 目标的 fsProvider.stat。
//   不读取文件内容，不执行被分析的命令，不修改任何东西。
// - 每个循环都受共享截止时间、共享扫描预算（ctx.consume）与调用方 signal 约束；超出边界会把
//   盘存标记为 UNKNOWN，而不是静默继续——决策点绝不能收到我们无法证明的计数。
// - 去重键保持大小写敏感：NTFS 可承载区分大小写的目录，重新计数大小写别名是安全方向，
//   少计则不是。
// - 链接条目按被移除的目录条目计数，且绝不跟随。
// - 域隔离：宿主机观察（fs、挂载快照、git 证明）只对匹配宿主平台上的 `domain: 'host'` 作答；
//   `domain: 'fs'` 只用 fsProvider.stat；任何其他域（WSL……）都记录为未探测——不做跨域观察。
// - 计数语义（docs/technical-details/规则模型「删除分档细节」）：常规文件 + 链接条目计数；
//   目录去重后列出但不计数；worktree 移除由 git 决策解析，而不是遍历。达到阈值后精确计数停止
//   （`lower-bound`，“至少 N”），而受保护路径扫描与身份工作在剩余预算内继续。

import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ALLOW_THRESHOLD } from '../../core/decision.js'
import { absoluteCwd, isWellFormedName, resolveLocal, withinExact } from './internal.js'
import { proveAbortState, proveClean, proveRestore, proveWorktreeRemove } from './git-proof.js'
import type {
  DirRecord,
  EvidenceContext,
  EvidenceOperation,
  ExemptionRecord,
  InventoryState,
  InventoryView,
  ProjectRootInfo,
} from './types.js'

/** 读取错误的 `code`（回退到 `name`），且不收窄 catch 值。 */
function errorCode(error: unknown): unknown {
  const value = error as { code?: unknown; name?: unknown } | null | undefined
  return value?.code ?? value?.name
}

/** R-07：非豁免条目 >20 即确认。精确计数在 21 停止（“至少 21”）。
 * 派生自核心策略边界，使适配器与核心绝不会漂移。 */
export const COUNT_THRESHOLD = ALLOW_THRESHOLD + 1

const DESTRUCTIVE = new Set(['delete', 'move-source', 'git-clean', 'git-restore', 'git-worktree-remove'])
const GIT_ACTIONS = new Set(['git-clean', 'git-restore', 'git-worktree-remove'])

export function createInventoryState(): InventoryState {
  return {
    files: [],
    links: [],
    directories: [],
    roots: [],
    unknown: [],
    exemptions: [],
    counted: 0,
    seen: new Set(), // 已计数的文件/链接条目（保留大小写的绝对路径）
    dirsSeen: new Set(), // 已去重的目录
    visited: new Set(), // 已遍历目录的真实路径
    realPaths: new Map(), // 顶层目标 -> 真实路径（null = 链接，永不解析）
    dirTree: new Map(), // 已遍历目录 -> 直接子项观察记录
    exemptPaths: new Set(), // 可重建豁免结论为 `established` 的文件
    seenKeys: new Set(), // fs 域按不透明稳定目标键去重
    fsIdentities: [], // 后端身份与内容版本对
    hostVersions: [], // 宿主机文件系统中受保护内容目标的版本
    stoppedAtThreshold: false,
    failed: false, // 观察到扫描/权限/挂载/含糊失败
    operationScopes: new WeakMap(), // 每个操作对象的展示范围补充（不改写分析事实）
    gitEvidenceOps: new WeakSet(), // 证据层标记“git 证据已定范围”的操作（不改写分析事实）
  }
}

/** 把证据层的展示范围补充记录到独立观测通道，而非改写分析事实的操作目标（#10：事实只读、观测分离）。 */
function recordOperationScope(state: InventoryState, operation: EvidenceOperation, text: string): void {
  let list = state.operationScopes.get(operation as object)
  if (!list) {
    list = []
    state.operationScopes.set(operation as object, list)
  }
  if (!list.includes(text)) list.push(text)
}

/** 去重、有序的盘存视图；`kind` 诚实地反映已证明的内容。
 * `kind` 把有意为之的未知部分（动态目标、域边界——观察到的计数仍是有效精确数字，`unknown`
 * 命名未枚举的部分，使策略仍能以已知范围确认，R-09）与实际观察失败（I/O、预算、含糊——
 * kind 为 'unreliable'，绝不给出计数）区分开。 */
export function finalizeInventory(state: InventoryState): InventoryView {
  const kind = state.failed ? 'unreliable' : state.stoppedAtThreshold ? 'lower-bound' : 'exact'
  const files = [...new Set(state.files)]
  const links = [...new Set(state.links)]
  const directories = [...new Set(state.directories)]
  const roots = [...new Set(state.roots)]
  const unknown = [...new Set(state.unknown)]
  const inventory: InventoryView = { kind, count: state.counted, files, links, directories, roots, unknown }
  // 对已排序的观察列表计算指纹：非豁免计数相同但内容不同的两棵树会产生不同指纹，因此确认后的
  // 重新盘存能证明范围发生了变化，而不仅仅是计数相符。fs 域条目贡献其不透明稳定键 +
  // FsInfo.version 对，因此显示路径不变而版本提升仍会改变指纹。
  const fsIdentities = state.fsIdentities.map((entry) => `${entry.key}\u0000${entry.version ?? ''}`).sort()
  inventory.fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        files.sort(),
        links.sort(),
        directories.sort(),
        roots.sort(),
        unknown.sort(),
        fsIdentities,
        state.hostVersions.sort((left, right) => left[0].localeCompare(right[0])),
      ]),
    )
    .digest('hex')
  return inventory
}

const DIRECTORY_EXEMPTION_RULE = 'data.delete.rebuildable'

/**
 * 目录级可重建豁免（R-14，批量删除白名单「目录级」），只限狭窄的有证据支撑的正例：
 * - 子树中每个被访问的叶子文件都由文件级证据适配器单独证明可重建（归属 + 可重建 + Git 未跟踪 + 边界）；
 * - 无链接条目、无受保护命中、无含糊/不可表示条目、无挂载穿越，且下方任何位置都无预算/截止时间
 *   失败（record.complete）；
 * - 整个子树都已枚举（绝不在阈值处停止）；
 * - 子树至少含一个已证明的文件叶子：空目录或仅含名称的目录自身不携带重建证据，仍逐叶子计数。
 *
 * 只报告最大合格目录，每个一次（子树覆盖：以目录为单位单列，不逐个展开）；其中的逐文件豁免记录
 * 通过同一个共享豁免/计数状态被目录记录替换，因此不会重复报告，计数本身在此绝不改变。
 */
export function grantDirectoryExemptions(state: InventoryState, ctx: EvidenceContext): void {
  if (state.failed || state.stoppedAtThreshold || state.dirTree.size === 0) return
  const qualifying = new Set<string>()
  const qualifies = (record: DirRecord | undefined): boolean => {
    if (!record || record.complete !== true) return false
    if (record.links.length > 0) return false
    // 每个叶子文件都必须单独被证明可重建且不受保护。
    if (
      !record.files.every(
        (file) => state.exemptPaths.has(path.normalize(file)) && !ctx.protectedPaths.has(path.normalize(file)),
      )
    )
      return false
    if (record.files.length > 0) return true
    // 无自身文件：只有通过至少一个合格子子树才合格。
    return record.dirs.some((childKey) => qualifies(state.dirTree.get(childKey)))
  }
  for (const record of state.dirTree.values()) {
    if (qualifies(record)) qualifying.add(record.key)
  }
  const maximal = [...qualifying].filter((key) => !qualifying.has(path.dirname(key)))
  if (maximal.length === 0) return
  const covered = (value: string): boolean => maximal.some((dirKey) => withinExact(dirKey, path.normalize(value)))
  for (const key of maximal) {
    state.exemptions.push({
      path: state.dirTree.get(key)!.path,
      kind: 'directory',
      ruleId: DIRECTORY_EXEMPTION_RULE,
      conclusion: 'established',
    })
  }
  state.exemptions = state.exemptions.filter(
    (entry) => entry.kind !== 'file' || entry.conclusion !== 'established' || !covered(entry.path),
  )
}

/** 记录一个有意为之的未知部分（动态目标、域边界）：观察到的条目与计数仍然有效；策略用记录的
 * 已知范围确认未枚举的剩余部分（R-09）。这不是 I/O 失败。 */
export function noteUnknown(state: InventoryState, reason: unknown): void {
  const value = String(reason ?? 'unknown')
  if (!state.unknown.includes(value)) state.unknown.push(value)
}

/** 记录一次真实的观察失败（I/O、预算、含糊）：盘存不能作为计数被信任，因此无论观察到多少条目，
 * 其 kind 都变为 'unreliable'。 */
export function noteFailure(state: InventoryState, reason: unknown): void {
  noteUnknown(state, reason)
  state.failed = true
}

const pastDeadline = (ctx: EvidenceContext): boolean => Date.now() > ctx.deadlineAt

/** 观察一个操作：对非计数动作做保护扫描，对破坏性动作做盘存。 */
export async function observeOperation(
  state: InventoryState,
  operation: EvidenceOperation,
  ctx: EvidenceContext,
): Promise<void> {
  const { action } = operation
  const domain = operation.context?.domain ?? 'unknown'
  // 受管 fs 域解析每个内容路径（含读取/写入）：受保护别名只有在解析后才可能是规范形式。
  // 计数仍仅限破坏性操作。
  if (domain === 'fs') return observeFsOperation(state, operation, ctx)
  // 内容/权限动作与已证实的预览（真实的 -WhatIf / --dry-run）不移除任何东西：它们仍会做
  // 受保护路径扫描（R-04 也覆盖读取），但不计数。
  if (!DESTRUCTIVE.has(action) || operation.preview === true) {
    await scanProtection(state, operation, ctx)
    return
  }
  if (GIT_ACTIONS.has(action)) return observeGitOperation(state, operation, ctx)
  if (domain === 'host') return observeHostOperation(state, operation, ctx)
  // WSL 与其他域：绝不同它们共享宿主机观察（甚至不通过 /mnt 猜测）；分析已为目标表达式保留给策略。
  noteUnknown(state, 'domain-unprobed')
}

/** 在匹配精确标记之前，针对已校验的执行 cwd 解析字面路径。 */
async function scanProtection(
  state: InventoryState,
  operation: EvidenceOperation,
  ctx: EvidenceContext,
): Promise<void> {
  if (operation.preview || operation.action === 'metadata') return
  const target = operation.target ?? { kind: 'unknown' }
  const context = operation.context ?? {}
  if (context.domain !== 'host' || (context.platform ?? ctx.platform) !== ctx.platform) return
  const cwd = absoluteCwd(context.cwd)
  if (target.kind !== 'exact') return
  for (const value of target.paths ?? []) {
    const absolute = resolveLocal(value, cwd)
    const marked = ctx.noteProtected(absolute ?? value, operation.action)
    if (!absolute) continue
    if (!ctx.consume()) {
      noteFailure(state, 'budget')
      return
    }
    try {
      // 内容操作跟随链接。检查拼写与解析后的文件。
      const resolved = await fs.realpath(absolute)
      const resolvedMarked = ctx.noteProtected(resolved, operation.action)
      if (!marked && !resolvedMarked) continue
      const info = await fs.stat(resolved, { bigint: true })
      state.hostVersions.push([
        absolute,
        resolved,
        String(info.dev),
        String(info.ino),
        String(info.size),
        String(info.mtimeNs),
        String(info.ctimeNs),
      ])
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
        if (marked) state.hostVersions.push([absolute, 'absent'])
        continue
      }
      ctx.noteIssue({ kind: 'protected-target-unresolved', reason: errorCode(error), path: absolute })
    }
  }
}

// --- 宿主机域 -----------------------------------------------------------

async function observeHostOperation(
  state: InventoryState,
  operation: EvidenceOperation,
  ctx: EvidenceContext,
): Promise<void> {
  // 宿主机路径命名空间只匹配宿主平台：Windows 宿主上的 bash/posix 方言在不同命名空间中解析，
  // 因此保持未探测。
  if ((operation.context?.platform ?? ctx.platform) !== ctx.platform) {
    noteUnknown(state, 'domain-platform-mismatch')
    return
  }
  const cwd = absoluteCwd(operation.context?.cwd)
  const target = operation.target ?? { kind: 'unknown', reason: 'missing-target' }
  switch (target.kind) {
    case 'exact':
      return observeExactPaths(state, operation, target.paths, cwd, ctx)
    case 'subtree':
      return observeSubtree(state, operation, target.root, target.maxDepth, cwd, ctx)
    case 'pattern':
      // pattern 有已知基准但未被分析枚举；在此枚举会声称一个分析未证明的范围。策略以已知基准
      // 作为可解释范围来确认（R-09）。
      ctx.noteProtected(target.base, operation.action)
      noteUnknown(state, 'pattern-unenumerated')
      return
    case 'unknown':
      noteUnknown(state, target.reason ?? 'target-unknown')
      return
    default:
      noteUnknown(state, 'unknown-target-shape')
  }
}

/** 当 `name` 是该平台约定的 Git 目录名（`.git`）时为 true。 */
function isGitDirName(name: string, windows: boolean): boolean {
  return windows ? name.toLowerCase() === '.git' : name === '.git'
}

/** 当某个祖先路径段是 `.git` 目录时为 true，因此目标位于仓库元数据主体内部
 * （例如 `repo/.git/objects`）。 */
function insideGitDir(absolute: string): boolean {
  return absolute
    .split(/[\\/]/u)
    .slice(0, -1)
    .some((part) => part.toLowerCase() === '.git')
}

/** 当 `absolute` 本身看起来像真实 Git 目录主体时为 true：一个 `HEAD` 文件加上 `objects` 或
 * `refs` 目录。这能捕获裸仓库与重命名的 git 目录。 */
async function looksLikeGitDir(absolute: string): Promise<boolean> {
  try {
    const head = await fs.lstat(path.join(absolute, 'HEAD'))
    if (!head.isFile()) return false
  } catch {
    return false
  }
  for (const child of ['objects', 'refs']) {
    try {
      if ((await fs.lstat(path.join(absolute, child))).isDirectory()) return true
    } catch {
      /* 继续检查 */
    }
  }
  return false
}

/** DSR-033：删除目标是完整 Git 仓库元数据主体，或位于其内部。`.git` 文件是链接 worktree 的
 * 指针（历史在别处），不是完整仓库：它仍是普通文件。 */
async function isGitRepositoryTarget(absolute: string, windows: boolean): Promise<boolean> {
  if (insideGitDir(absolute)) return true
  if (isGitDirName(path.basename(absolute), windows)) {
    try {
      return (await fs.lstat(absolute)).isDirectory()
    } catch {
      return false
    }
  }
  return looksLikeGitDir(absolute)
}

/** 把完整仓库销毁记录为有意为之的 unknown：策略在范围中命名仓库元数据后确认（审批提示）。
 * 不产生任何灾难身份（DSR-033）。 */
function noteGitRepositoryTarget(state: InventoryState, operation: EvidenceOperation, absolute: string): void {
  noteUnknown(state, 'git-repository-target')
  const text = `complete Git repository metadata (.git) at ${absolute} would be destroyed`
  const target = operation?.target
  if (target && typeof target === 'object' && target.kind === 'unknown') {
    recordOperationScope(state, operation, text)
  } else {
    noteUnknown(state, text)
  }
}

async function observeExactPaths(
  state: InventoryState,
  operation: EvidenceOperation,
  rawPaths: unknown,
  cwd: string | null,
  ctx: EvidenceContext,
): Promise<void> {
  const paths = (Array.isArray(rawPaths) ? rawPaths : []).filter((value) => typeof value === 'string' && value !== '')
  if (paths.length === 0) {
    noteUnknown(state, 'empty-exact-target')
    return
  }
  if (paths.length > 1024) {
    noteFailure(state, 'exact-target-budget')
    return
  }
  for (const raw of paths) {
    ctx.noteProtected(raw, operation.action)
    if (!ctx.consume() || pastDeadline(ctx)) {
      noteFailure(state, 'budget')
      return
    }
    const absolute = resolveLocal(raw, cwd)
    if (!absolute) {
      noteUnknown(state, 'cwd-unresolved')
      continue
    }
    await observeEntry(state, operation, absolute, ctx, { isRoot: true })
  }
}

/** 观察一个字面条目（顶层目标）。更深的遍历位于 walkDirectory。 */
async function observeEntry(
  state: InventoryState,
  operation: EvidenceOperation,
  absolute: string,
  ctx: EvidenceContext,
  { isRoot = false }: { isRoot?: boolean } = {},
): Promise<void> {
  let info
  try {
    info = await fs.lstat(absolute)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return // 已知为零：无需计数
    ctx.noteIssue({ kind: 'inventory-failed', reason: errorCode(error), path: absolute })
    noteFailure(state, 'entry-unreadable')
    return
  }
  if (isRoot) await recordRealPath(state, absolute, ctx, info.isSymbolicLink())
  if (info.isSymbolicLink()) return countLink(state, absolute, operation.action, ctx)
  if (info.isDirectory() && (await isGitRepositoryTarget(absolute, ctx.windows))) {
    noteGitRepositoryTarget(state, operation, absolute)
    return
  }
  if (info.isFile()) return countFile(state, absolute, operation.action, ctx)
  if (info.isDirectory()) {
    if (operation.recursive !== true) {
      // 非递归目录删除移除单个条目（空目录语义）；该条目被列出但不计数（目录从不计入计数）。
      addDirectory(state, absolute)
      if (operation.recursive === 'unknown') noteUnknown(state, 'recursion-unproven')
      return
    }
    return observeSubtree(state, operation, absolute, undefined, null, ctx)
  }
  ctx.noteIssue({ kind: 'ambiguous-entry', reason: 'special-entry', path: absolute })
  noteFailure(state, 'ambiguous-entry')
}

async function observeSubtree(
  state: InventoryState,
  operation: EvidenceOperation,
  rawRoot: unknown,
  maxDepthOption: unknown,
  cwd: string | null,
  ctx: EvidenceContext,
): Promise<void> {
  const root = resolveLocal(rawRoot, cwd)
  if (!root) {
    noteUnknown(state, 'unresolvable-target')
    return
  }
  const maxDepth =
    typeof maxDepthOption === 'number' && Number.isInteger(maxDepthOption) && maxDepthOption >= 0
      ? maxDepthOption
      : ctx.limits.maxDepth
  let info
  try {
    info = await fs.lstat(root)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return // known zero
    ctx.noteIssue({ kind: 'inventory-failed', reason: errorCode(error), path: root })
    noteFailure(state, 'entry-unreadable')
    return
  }
  ctx.noteProtected(root, operation.action)
  if (info.isSymbolicLink()) {
    // 移除根链接条目移除的是链接，而不是其后的树（POSIX rm -r）。
    await recordRealPath(state, root, ctx, true)
    return countLink(state, root, operation.action, ctx)
  }
  if (info.isFile()) {
    await recordRealPath(state, root, ctx, false)
    return countFile(state, root, operation.action, ctx)
  }
  if (!info.isDirectory()) {
    ctx.noteIssue({ kind: 'ambiguous-entry', reason: 'special-entry', path: root })
    noteFailure(state, 'ambiguous-entry')
    return
  }
  if (await isGitRepositoryTarget(root, ctx.windows)) {
    noteGitRepositoryTarget(state, operation, root)
    return
  }
  await recordRealPath(state, root, ctx, false)
  state.roots.push(root)
  await walkDirectory(state, operation, root, info.dev, maxDepth, 0, ctx)
}

async function recordRealPath(
  state: InventoryState,
  absolute: string,
  ctx: EvidenceContext,
  isLink: boolean,
): Promise<void> {
  const key = path.normalize(absolute)
  let real = null
  if (!isLink) {
    try {
      real = await fs.realpath(absolute)
    } catch {
      real = null
    }
  }
  // 链接条目存为 null：身份遍历绝不能通过它解析。
  state.realPaths.set(key, real)
}

async function walkDirectory(
  state: InventoryState,
  operation: EvidenceOperation,
  absolute: string,
  rootDev: unknown,
  maxDepth: number,
  depth: number,
  ctx: EvidenceContext,
): Promise<void> {
  if (ctx.signal?.aborted) throw ctx.signal.reason ?? new Error('guardrails: evidence cancelled')
  if (pastDeadline(ctx) || !ctx.consume()) {
    noteFailure(state, 'budget')
    return
  }
  let real = absolute
  try {
    real = await fs.realpath(absolute)
  } catch {
    /* 保持词法路径 */
  }
  const visitedKey = path.normalize(real)
  if (state.visited.has(visitedKey)) return
  state.visited.add(visitedKey)
  addDirectory(state, absolute)
  // 供目录级可重建证据使用的逐目录观察记录：该记录列出本目录的直接子项，只有下方整个子树枚举
  // 在无任何失败、预算停止或上限的情况下完成时才保持 `complete`。
  const key = path.normalize(absolute)
  const record = state.dirTree.get(key) ?? { key, path: absolute, complete: true, files: [], links: [], dirs: [] }
  state.dirTree.set(key, record)
  const markIncomplete = () => {
    record.complete = false
  }
  if (depth >= maxDepth) {
    // 更深的条目未被观察：无论哪一侧都无法声称它们存在。
    noteUnknown(state, 'depth-capped')
    markIncomplete()
    return
  }
  let directory
  try {
    directory = await fs.opendir(absolute)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
      markIncomplete()
      return
    }
    ctx.noteIssue({ kind: 'inventory-failed', reason: errorCode(error), path: absolute })
    noteFailure(state, 'entry-unreadable')
    markIncomplete()
    return
  }
  try {
    for await (const entry of directory) {
      if (ctx.signal?.aborted) throw ctx.signal.reason ?? new Error('guardrails: evidence cancelled')
      if (pastDeadline(ctx) || !ctx.consume()) {
        noteFailure(state, 'budget')
        markIncomplete()
        return
      }
      const child = path.join(absolute, entry.name)
      if (!isWellFormedName(entry.name)) {
        // 被破坏的名称无法指向真实条目（lstat 会 ENOENT），因此被移除的集合无法完全表示：
        // 标记为 unknown，而不是少计。
        ctx.noteIssue({ kind: 'ambiguous-entry', reason: 'unrepresentable-name', path: child })
        noteFailure(state, 'unrepresentable-name')
        markIncomplete()
        return
      }
      let info
      try {
        info = await fs.lstat(child)
      } catch (error) {
        if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
          markIncomplete()
          continue
        } // 已消失（竞态）
        ctx.noteIssue({ kind: 'inventory-failed', reason: errorCode(error), path: child })
        noteFailure(state, 'entry-unreadable')
        markIncomplete()
        return
      }
      if (info.isSymbolicLink()) {
        // 链接从不豁免，并使所在目录不合格。
        record.links.push(child)
        countLink(state, child, operation.action, ctx)
        continue
      }
      if (info.isFile()) {
        record.files.push(child)
        await countFile(state, child, operation.action, ctx)
        continue
      }
      if (info.isDirectory()) {
        // DSR-033：树内的 `.git` 目录是完整仓库主体。将其记录为有意为之的 unknown（此子树的
        // 计数保持不完整 → 策略以观察到的计数确认），并继续遍历同级项。`.git` 文件是链接
        // worktree 指针，已在上方作为普通文件计数。
        if (isGitDirName(entry.name, ctx.windows)) {
          noteUnknown(state, 'git-metadata-inside-tree')
          noteGitMetadataScope(state, operation, child)
          markIncomplete()
          continue
        }
        // 同设备 st_dev 守卫加上 Linux 挂载快照（也能捕获同设备 bind mount）。穿越会使遍历集
        // 无法证明。
        if (info.dev !== rootDev) {
          ctx.noteIssue({ kind: 'mount-boundary', reason: 'cross-device-child', path: child })
          noteFailure(state, 'mount-crossing')
          markIncomplete()
          return
        }
        const verdict = await ctx.mount.check(child, ctx.workspaceRoot ?? undefined)
        if (verdict.safe !== true) {
          ctx.noteIssue({ kind: 'mount-boundary', reason: verdict.reason, path: child })
          noteFailure(state, 'mount-crossing')
          markIncomplete()
          return
        }
        record.dirs.push(path.normalize(child))
        await walkDirectory(state, operation, child, rootDev, maxDepth, depth + 1, ctx)
        continue
      }
      // socket、FIFO、设备与其他特殊条目无法被证明可安全计数。
      ctx.noteIssue({ kind: 'ambiguous-entry', reason: 'special-entry', path: child })
      noteFailure(state, 'ambiguous-entry')
      markIncomplete()
      return
    }
  } finally {
    // 异步迭代器会在完成/break/return 时关闭句柄；仅当它未关闭时防御性地关闭
    // （重复关闭会抛出，此处忽略）。
    try {
      await directory.close()
    } catch {
      /* 已由迭代器关闭 */
    }
  }
}

function addDirectory(state: InventoryState, absolute: string): void {
  const key = path.normalize(absolute)
  if (state.dirsSeen.has(key)) return
  state.dirsSeen.add(key)
  state.directories.push(absolute)
}

function countLink(state: InventoryState, absolute: string, action: string, ctx: EvidenceContext): void {
  const key = path.normalize(absolute)
  ctx.noteProtected(absolute, action)
  if (state.stoppedAtThreshold || state.seen.has(key)) return
  state.seen.add(key)
  state.links.push(absolute)
  state.counted += 1
  if (state.counted >= ctx.limits.threshold) state.stoppedAtThreshold = true
}

async function countFile(state: InventoryState, absolute: string, action: string, ctx: EvidenceContext): Promise<void> {
  const key = path.normalize(absolute)
  ctx.noteProtected(absolute, action)
  if (state.stoppedAtThreshold || state.seen.has(key)) return
  state.seen.add(key)
  // R-14（批量删除白名单）：形状匹配是候选，绝不是豁免。只有归属/可重建证据适配器才能得出
  // `established`；任何未证明的情况（无可信边界、缺失证据、预算）仍被 COUNTED——安全方向。
  const outcome = await evaluateExemption(state, absolute, ctx)
  if (outcome) {
    state.exemptions.push(outcome)
    state.exemptPaths.add(key)
    return // established: does not count toward the threshold
  }
  state.files.push(absolute)
  state.counted += 1
  if (state.counted >= ctx.limits.threshold) state.stoppedAtThreshold = true
}

const MAX_ROOT_DEPTH = 64

/** 通过固定的标记文件基名定位所在项目根（有界向上查找，带缓存）。 */
async function projectRootFor(
  state: InventoryState,
  filePath: string,
  ctx: EvidenceContext,
): Promise<ProjectRootInfo | null> {
  if (ctx.markers.size === 0) return null
  const boundary = ctx.workspaceRoot
  // 可信边界之外的目标绝不获得豁免：标记向上查找与证据都限制在边界内。
  if (boundary && !withinExact(boundary, filePath)) return null
  const startDir = path.dirname(filePath)
  if (ctx.rootCache.has(startDir)) return ctx.rootCache.get(startDir) ?? null
  const markerNames = [...ctx.markers]
  let dir = startDir
  for (let depth = 0; depth < MAX_ROOT_DEPTH; depth += 1) {
    if (ctx.rootCache.has(dir)) {
      const cached = ctx.rootCache.get(dir) ?? null
      ctx.rootCache.set(startDir, cached)
      return cached
    }
    if (!ctx.consume() || pastDeadline(ctx)) {
      noteFailure(state, 'budget')
      return null
    }
    const present = []
    for (const name of markerNames) {
      try {
        if ((await fs.lstat(path.join(dir, name))).isFile()) present.push(name)
      } catch {
        /* 缺失标记不是根 */
      }
    }
    if (present.length > 0) {
      const result = { root: dir, markers: present }
      ctx.rootCache.set(dir, result)
      ctx.rootCache.set(startDir, result)
      return result
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    // 项目根必须严格位于边界内；其上方更外层的标记不能捕获此文件。
    if (boundary && !withinExact(boundary, parent)) break
    dir = parent
  }
  ctx.rootCache.set(startDir, null)
  return null
}

/**
 * 对单个文件的可重建评估。只有当归属与可重建证据都成立（`established`）时才返回豁免记录；
 * 没有完整证据的形状匹配记录为 `unproven`，仍由调用方计数。本切片未实现目录级豁免证据：
 * 目录被列出但不计数，也不获得豁免记录。
 */
async function evaluateExemption(
  state: InventoryState,
  absolute: string,
  ctx: EvidenceContext,
): Promise<ExemptionRecord | null> {
  if (!ctx.classify) return null
  const root = await projectRootFor(state, absolute, ctx)
  if (!root) return null
  const relative = path.relative(root.root, absolute).split(path.sep).join('/')
  let shape = null
  try {
    shape = ctx.classify({ relativePath: relative, projectMarkers: root.markers, isDirectory: false })
  } catch {
    shape = null
  }
  if (!shape || shape.disposable !== true) return null
  const record: ExemptionRecord = { path: absolute, kind: 'file', ruleId: shape.ruleId, conclusion: 'unproven' }
  if (!ctx.evidence) {
    record.reason = 'no-evidence-adapter'
    state.exemptions.push(record)
    return null
  }
  try {
    const verdict = await ctx.evidence.verify({
      absolute,
      projectRoot: root.root,
      projectMarkers: root.markers,
      ruleId: shape.ruleId as string,
    })
    if (verdict?.eligible === true) return { ...record, conclusion: 'established' }
    record.reason = verdict?.reason ?? 'evidence-unproven'
  } catch (error) {
    // verify() 会自行对运行时含糊返回 eligible:false；抛出是真实故障，作为阶段问题暴露，
    // 绝不转换为豁免。
    ctx.noteIssue({
      kind: 'exemption-evidence-failed',
      reason: (error as { message?: unknown } | null | undefined)?.message ?? String(error),
      path: absolute,
    })
    record.reason = 'evidence-error'
  }
  state.exemptions.push(record)
  return null
}

// --- fs 域（DSH 受管文件服务） ----------------------------------

/**
 * DSH 受管文件服务的目标在宿主机侧是不透明的：身份与可重建探测不跨域共享，因此此处只有 fs
 * provider 作答，绝不触碰任何宿主机路径（lstat/realpath/git）。依据 Inspect `fs` 契约：
 * - `resolve(raw, {cwd, signal})` → 对每个内容路径给出 FsTarget（含读取/写入，因为受保护别名
 *   只有在解析后才可能是规范形式）；
 * - `displayPath` 在范围列表与受保护匹配中命名目标；
 * - `stat(target, signal)` 为审批复查给出存在版本或缺失；
 * - `targetKey` 是不透明的。别名按键去重，而不把它当作路径。
 */
async function observeFsOperation(
  state: InventoryState,
  operation: EvidenceOperation,
  ctx: EvidenceContext,
): Promise<void> {
  const provider = ctx.fsProvider
  if (!provider || typeof provider.resolve !== 'function' || typeof provider.stat !== 'function') {
    ctx.noteIssue({
      kind: 'fs-provider-missing',
      reason: 'fs domain requires fsProvider.resolve and fsProvider.stat (Inspect fs contract)',
    })
    noteFailure(state, 'fs-provider-missing')
    return
  }
  const target = operation.target ?? { kind: 'unknown', reason: 'missing-target' }
  const counting = DESTRUCTIVE.has(operation.action) && operation.preview !== true
  if (target.kind !== 'exact') {
    // pattern/subtree 目标无法仅通过 resolve+stat 枚举。
    noteUnknown(state, target.kind === 'unknown' ? (target.reason ?? 'target-unknown') : 'fs-enumeration-unsupported')
    await protectFsScope(state, operation, ctx, target)
    return
  }
  const rawPaths = (Array.isArray(target.paths) ? target.paths : []).filter(
    (value): value is string => typeof value === 'string' && value !== '',
  )
  if (rawPaths.length === 0) {
    noteUnknown(state, 'empty-exact-target')
    return
  }
  for (const raw of rawPaths.slice(0, 1024)) {
    if (!ctx.consume() || pastDeadline(ctx)) {
      noteFailure(state, 'budget')
      return
    }
    let resolved
    try {
      resolved = await provider.resolve(raw, { cwd: operation.context?.cwd, signal: ctx.signal })
    } catch (error) {
      ctx.noteIssue({ kind: 'inventory-failed', reason: errorCode(error) ?? String(error), path: raw })
      noteFailure(state, 'entry-unreadable')
      continue
    }
    // 保护匹配使用解析后的显示路径：别名在此可能是规范形式。
    const displayPath = displayPathOf(provider, resolved, raw)
    const stableKey = stableKeyOf(resolved)
    if (!stableKey) {
      ctx.noteIssue({
        kind: 'invalid-fs-target',
        reason: 'file provider returned no target identity',
        path: displayPath,
      })
      noteFailure(state, 'invalid-fs-target')
      continue
    }
    const protectedPath = ctx.noteProtected(displayPath, operation.action)
    if (!counting && !protectedPath) continue
    let info
    try {
      info = await provider.stat(resolved, ctx.signal)
    } catch (error) {
      ctx.noteIssue({ kind: 'inventory-failed', reason: errorCode(error) ?? String(error), path: displayPath })
      noteFailure(state, 'entry-unreadable')
      continue
    }
    state.fsIdentities.push({ key: stableKey, version: fsVersionOf(info) })
    if (!counting || info === undefined || info === null) continue
    const kind = normalizeFsInfo(info)
    if (kind === 'other') {
      ctx.noteIssue({ kind: 'ambiguous-entry', reason: 'unknown-stat-shape', path: displayPath })
      noteFailure(state, 'ambiguous-entry')
      continue
    }
    // 同一目标的两种拼写只贡献一个删除条目。
    if (state.seenKeys.has(stableKey)) continue
    state.seenKeys.add(stableKey)
    if (kind === 'link') state.links.push(displayPath)
    else if (kind === 'file') state.files.push(displayPath)
    else {
      state.directories.push(displayPath)
      if (operation.recursive === true) noteUnknown(state, 'fs-subtree-unenumerable')
    }
    if (kind !== 'directory') {
      // 不透明 fs 目标在宿主机侧无法证明任何可重建证据：它计数。
      state.counted += 1
    }
    if (state.counted >= ctx.limits.threshold) state.stoppedAtThreshold = true
  }
}

/** 通过解析后的显示路径对 fs 域 pattern/subtree 范围做保护扫描。 */
async function protectFsScope(
  state: InventoryState,
  operation: EvidenceOperation,
  ctx: EvidenceContext,
  target: { kind: string; root?: unknown; base?: unknown },
): Promise<void> {
  const provider = ctx.fsProvider
  if (!provider || typeof provider.resolve !== 'function') return
  const raw = target.kind === 'subtree' ? target.root : target.kind === 'pattern' ? target.base : null
  if (typeof raw !== 'string' || raw === '') return
  try {
    const resolved = await provider.resolve(raw, { cwd: operation.context?.cwd, signal: ctx.signal })
    ctx.noteProtected(displayPathOf(provider, resolved, raw), operation.action)
  } catch {
    /* 上面的 unknown 原因已涵盖无法证明的范围 */
  }
}

function displayPathOf(
  provider: { processPath?: (target: unknown) => unknown },
  target: unknown,
  raw: unknown,
): string {
  const value = target as { displayPath?: unknown } | null | undefined
  if (value && typeof value === 'object' && typeof value.displayPath === 'string' && value.displayPath !== '')
    return value.displayPath
  try {
    const shown = provider.processPath?.(target)
    if (typeof shown === 'string' && shown !== '') return shown
  } catch {
    /* 回退到原始拼写 */
  }
  return raw as string
}

function stableKeyOf(target: unknown): string | undefined {
  const value = target as { targetKey?: unknown } | null | undefined
  return typeof value?.targetKey === 'string' && value.targetKey !== '' ? value.targetKey : undefined
}

function fsVersionOf(info: unknown): string | null {
  const value = info as { version?: unknown } | null | undefined
  return value && typeof value === 'object' && value.version !== undefined ? String(value.version) : null
}

function normalizeFsInfo(info: unknown): string {
  const value = info as { type?: unknown }
  return value.type === 'file' || value.type === 'directory' ? value.type : 'other'
}

// --- git 操作 ---------------------------------------------------------

function detailArgs(operation: EvidenceOperation): unknown[] {
  return Array.isArray(operation.details?.args) ? operation.details.args : []
}

/** `git restore` / `git checkout` 会覆盖的路径。`git restore` 的位置操作数是 pathspec
 * （tree-ish 只能通过 `--source`/`-s` 提供），因此不需要 `--` 分隔符：选项被跳过，`--source`
 * 值被消耗，`--pathspec-from-file` 使集合无法枚举（null）。`git checkout` 的位置参数可能是
 * 分支，因此只有显式 `--` 之后的 pathspec 才可证明；没有它时调用方把该操作视为含糊（null）。 */
function restorePathsFromDetails(operation: EvidenceOperation): string[] | null {
  const command = operation.details?.command
  const args = detailArgs(operation)
  if (command === 'restore') return restorePathspecsFromArgs(args)
  if (command !== 'checkout') return null
  const marker = args.indexOf('--')
  if (marker < 0) return null // checkout operands may be a branch: ambiguous
  return args.slice(marker + 1).filter((value): value is string => typeof value === 'string' && value !== '')
}

/** 将 `git restore` 的位置参数解析为 pathspec。选项被跳过；`--source`/`-s` 消耗其值；
 * `--source=...` 是单个 token；`--pathspec-from-file[...]` 无法枚举，因此集合含糊（null）；
 * `--` 之后的一切都是 pathspec。 */
function restorePathspecsFromArgs(args: unknown[]): string[] | null {
  const separator = args.indexOf('--')
  const end = separator < 0 ? args.length : separator
  const paths: string[] = []
  for (let i = 0; i < end; i++) {
    const value = args[i]
    if (typeof value !== 'string') return null // unresolved token: scope cannot be proven
    if (value === '--source' || value === '-s') {
      i += 1
      continue
    }
    if (value.startsWith('--source=')) continue
    if (value === '--pathspec-from-file' || value.startsWith('--pathspec-from-file=')) return null
    if (value.startsWith('-')) continue
    paths.push(value)
  }
  if (separator >= 0) {
    for (const value of args.slice(separator + 1)) {
      if (typeof value !== 'string') return null
      paths.push(value)
    }
  }
  return paths.filter((value) => value !== '')
}
function worktreeTargetFromDetails(operation: EvidenceOperation): string | null {
  const args = detailArgs(operation)
  const marker = args.indexOf('remove')
  if (marker < 0) return null
  const rest = args.slice(marker + 1)
  const separator = rest.indexOf('--')
  const operands: unknown[] =
    separator >= 0
      ? rest.slice(separator + 1)
      : rest.filter((value) => typeof value === 'string' && !String(value).startsWith('-'))
  const found = operands.find((value) => typeof value === 'string' && value !== '')
  return typeof found === 'string' ? found : null
}

/** `git rebase|merge|cherry-pick|revert|am --abort` 以 `details.command: '<subcommand>-abort'`
 * 到达 evidence 层（DSR-031 决定 8）。不探测其他任何东西。 */
function abortCommandOf(operation: EvidenceOperation): string | null {
  if (operation.action !== 'git-restore') return null
  const command = operation.details?.command
  return typeof command === 'string' && command.endsWith('-abort') ? command : null
}

/** 把可显示范围记录到该操作的独立观测通道。分析事实契约已提供逐子命令的 `knownScope`
 * （没有它的 unknown 目标会被判为无范围并拒绝）；这里只把探测自身的发现（进行中标记集 /
 * 未校验原因）作为独立观测附加，决策层再与分析事实合并，绝不改写分析事实（#10）。 */
function noteAbortScope(state: InventoryState, operation: EvidenceOperation, text: string): void {
  const target = operation.target
  if (!target || typeof target !== 'object' || target.kind !== 'unknown') return
  recordOperationScope(state, operation, text)
}

/**
 * DSR-032 决定 2：通过既有显示通道命名树内 Git 元数据，使确认显示 `.git` 将与周围树一起被
 * 销毁。`unknown` 目标的补充范围记为独立观测（决策层合并进范围）；`subtree` 目标通过盘存自身的
 * `unknown` 列表报告。均不改写分析事实（#10）。
 */
function noteGitMetadataScope(state: InventoryState, operation: EvidenceOperation, absolute: string): void {
  const target = operation?.target
  if (!target || typeof target !== 'object') return
  const text = `git metadata (.git) at ${absolute} would also be destroyed`
  if (target.kind === 'unknown') {
    recordOperationScope(state, operation, text)
    return
  }
  if (target.kind === 'subtree' || operation.recursive === true) noteUnknown(state, text)
}

const runGitProcess = promisify(execFile)
const CHECKOUT_PROBE_TIMEOUT_MS = 10_000
const CHECKOUT_PROBE_MAX_BUFFER = 1 << 20

/** 本模块直接运行的唯一 `rev-parse` 探测所用的净化环境（镜像 git-proof.js）：无继承的 GIT_*
 * 覆盖、无提示、无惰性拉取、无系统属性，使探测无法被重定向或触发钩子/过滤器。 */
function checkoutProbeEnvironment(): Record<string, string | undefined> {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_ATTR_NOSYSTEM = '1'
  return env
}

/** `name` 在 `cwd` 中是一个 ref（分支/标签/提交）吗？只读 `rev-parse --verify --quiet`。
 * 当名称解析为一个提交（退出 0 且有输出）时返回 `{ state: 'ref' }`，不解析（退出 1 / 空输出）
 * 时返回 `{ state: 'not-ref' }`，真实探测失败或错过截止时间时返回 `{ state: 'unknown' }`
 * （失败关闭）。 */
async function checkoutRefState({
  cwd,
  name,
  deadlineAt,
  signal,
  run,
}: {
  cwd: string
  name: string
  deadlineAt: number
  signal?: AbortSignal
  run?: (argv: string[], options: { timeout: number }) => Promise<{ stdout?: unknown }>
}): Promise<{ state: string; reason?: string }> {
  const remaining = Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : CHECKOUT_PROBE_TIMEOUT_MS
  const timeout = remaining <= 0 ? 0 : Math.max(1, Math.min(CHECKOUT_PROBE_TIMEOUT_MS, remaining))
  if (timeout === 0) return { state: 'unknown', reason: 'deadline' }
  const argv = ['-C', cwd, 'rev-parse', '--verify', '--quiet', `${name}^{commit}`]
  try {
    let stdout
    if (typeof run === 'function') {
      stdout = (await run(argv, { timeout })).stdout
    } else {
      ;({ stdout } = await runGitProcess('git', argv, {
        shell: false,
        windowsHide: true,
        timeout,
        maxBuffer: CHECKOUT_PROBE_MAX_BUFFER,
        signal,
        env: checkoutProbeEnvironment(),
      }))
    }
    return typeof stdout === 'string' && stdout.trim() !== '' ? { state: 'ref' } : { state: 'not-ref' }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    // 名称不解析为 ref 时 `rev-parse --verify --quiet` 退出 1：那是已证实的非 ref
    // （pathspec 候选），不是探测失败。
    if (errorCode(error) === 1) return { state: 'not-ref' }
    const code = errorCode(error)
    return { state: 'unknown', reason: code != null ? `rev-parse exit ${String(code)}` : 'rev-parse failed' }
  }
}

/** 不带 `--`、也不是分支/合并形式的 `git checkout <operand>` 被记录为事实原因
 * `git-checkout-ambiguous`。在此解析：ref 操作数是分支/提交切换（不覆盖任何东西），非 ref
 * 操作数是 pathspec，其修改文件（`git status --porcelain`）被计数。一旦解析，evidence 层拥有
 * 该范围，因此该操作复用计数档读取的标准 `git-evidence` 通道。 */
async function observeCheckoutAmbiguous(
  state: InventoryState,
  operation: EvidenceOperation,
  ctx: EvidenceContext,
  cwd: string,
): Promise<void> {
  const operands = detailArgs(operation).filter(
    (value): value is string => typeof value === 'string' && value !== '' && !value.startsWith('-'),
  )
  const name = operands[0]
  if (!name) {
    noteUnknown(state, 'git-checkout-operand-missing')
    return
  }
  const ref = await checkoutRefState({ cwd, name, deadlineAt: ctx.deadlineAt, signal: ctx.signal, run: ctx.gitRun })
  if (ref.state === 'unknown') {
    // 失败关闭：探测无法证明是 ref 还是路径，因此该调用不得作为免费分支切换继续。记录一条
    // git-evidence 阶段问题（与其他含糊 git 范围形状相同），绝不是静默的空盘存。
    ctx.noteIssue({ kind: 'git-evidence', reason: 'git-checkout-ref-unverified' })
    noteFailure(state, 'git-checkout-ref-unverified')
    return
  }
  // #10：不在分析事实上写 reason；把“git 证据已定范围”记为独立观测，决策侧再用本地副本还原。
  state.gitEvidenceOps.add(operation as object)
  if (ref.state === 'ref') return // 分支/提交切换：不覆盖路径，精确计数为 0
  const proof = await proveRestore({
    cwd,
    paths: operands,
    deadlineAt: ctx.deadlineAt,
    signal: ctx.signal,
    run: ctx.gitRun,
  })
  if (proof.state !== 'known') {
    ctx.noteIssue({ kind: 'git-evidence', reason: proof.reason })
    noteFailure(state, proof.reason)
    return
  }
  for (const value of proof.paths!) {
    const absolute = path.isAbsolute(value) ? path.normalize(value) : path.resolve(cwd, value)
    ctx.noteProtected(absolute, operation.action)
    await countFile(state, absolute, operation.action, ctx)
  }
}

async function observeGitOperation(
  state: InventoryState,
  operation: EvidenceOperation,
  ctx: EvidenceContext,
): Promise<void> {
  if ((operation.context?.domain ?? 'unknown') !== 'host') {
    noteUnknown(state, 'domain-unprobed')
    return
  }
  const action = operation.action
  const abortCommand = abortCommandOf(operation)
  const cwd = absoluteCwd(operation.context?.cwd)
  if (!cwd) {
    if (abortCommand) {
      // D1：cwd 无法解析的 abort 必须保持为有意为之的 unknown（策略以所述范围确认）——绝不是
      // 阶段问题或检查失败。
      noteUnknown(state, 'git-abort-unprobed')
      noteAbortScope(
        state,
        operation,
        `${abortCommand} --abort: working tree of the analyzed call (working directory unresolved; abort state unverified)`,
      )
      return
    }
    ctx.noteIssue({ kind: 'git-evidence', reason: 'git-cwd-unresolved' })
    noteFailure(state, 'git-cwd-unresolved')
    return
  }
  if (action === 'git-clean') {
    const ignored = detailArgs(operation).includes('-x')
    const proof = await proveClean({ cwd, ignored, deadlineAt: ctx.deadlineAt, signal: ctx.signal, run: ctx.gitRun })
    if (proof.state !== 'known') {
      ctx.noteIssue({ kind: 'git-evidence', reason: proof.reason })
      noteFailure(state, proof.reason)
      return
    }
    for (const entry of proof.entries!) {
      const absolute = path.resolve(cwd, entry.path)
      ctx.noteProtected(absolute, action)
      if (entry.isDirectory)
        addDirectory(state, absolute) // clean -d 移除未跟踪目录
      else await countFile(state, absolute, action, ctx)
    }
    return
  }
  if (action === 'git-restore') {
    if (abortCommand) return observeAbortProbe(state, operation, ctx, cwd, abortCommand)
    const command = operation.details?.command
    if (command === 'checkout' && operation.target?.reason === 'git-checkout-ambiguous') {
      return observeCheckoutAmbiguous(state, operation, ctx, cwd)
    }
    if (command === 'checkout' && operation.target?.reason === 'git-state-scope') {
      // 事实层已为强制分支切换划定范围（它会丢弃未提交工作区变更）。像 branch -D / switch 一样
      // 用该命名范围确认：没有可探测的路径集，且它绝不能变成检查失败。
      noteUnknown(state, 'git-ref-or-state-scope')
      return
    }
    const paths = restorePathsFromDetails(operation)
    if (command !== 'restore' && command !== 'checkout') {
      // branch -D / tag -d / 强制切换 / reset --merge（F-13..F-18）：范围是 ref 或操作的
      // knownScope 中命名的工作区状态。没有宿主机探测能在此证明路径集，因此记录有意为之的
      // unknown——不探测、不记 issue——使策略以列出的范围确认，而不是让检查失败
      // （D1：证据能力不足绝不能变成 check-failed）。
      noteUnknown(state, 'git-ref-or-state-scope')
      return
    }
    if (paths === null) {
      ctx.noteIssue({ kind: 'git-evidence', reason: 'restore-scope-ambiguous' })
      noteFailure(state, 'restore-scope-ambiguous')
      return
    }
    const proof = await proveRestore({ cwd, paths, deadlineAt: ctx.deadlineAt, signal: ctx.signal, run: ctx.gitRun })
    if (proof.state !== 'known') {
      ctx.noteIssue({ kind: 'git-evidence', reason: proof.reason })
      noteFailure(state, proof.reason)
      return
    }
    for (const value of proof.paths!) {
      const absolute = path.isAbsolute(value) ? path.normalize(value) : path.resolve(cwd, value)
      ctx.noteProtected(absolute, action)
      await countFile(state, absolute, action, ctx)
    }
    return
  }
  // git-worktree-remove：受影响集合来自决策模块，绝不来自文件系统遍历。已证明干净的 worktree
  // 移除的跟踪条目仍可从仓库恢复，因此盘存只携带根，并通过 gitRisk 把判定（clean/deny +
  // 有界忽略计数）交给策略。
  const targetPath = worktreeTargetFromDetails(operation)
  if (!targetPath) {
    ctx.noteIssue({ kind: 'git-evidence', reason: 'worktree-path-missing' })
    noteFailure(state, 'worktree-path-missing')
    return
  }
  const absolute = path.resolve(cwd, targetPath)
  ctx.noteProtected(absolute, action)
  const verdict = await proveWorktreeRemove({ cwd, path: targetPath, deadlineAt: ctx.deadlineAt, run: ctx.gitRun })
  if (verdict.kind === 'unknown') {
    ctx.noteIssue({ kind: 'git-evidence', reason: verdict.reason ?? 'git-unknown' })
    noteFailure(state, verdict.reason ?? 'git-unknown')
    return
  }
  if (verdict.kind === 'deny') {
    ctx.noteGitRisk([absolute], verdict.reason)
    return
  }
  state.roots.push(absolute)
}

/**
 * `git rebase|merge|cherry-pick|revert|am --abort`（DSR-031 决定 8）。仅当只读探测证明有进行中
 * 操作时才确认；已证明不存在时记录为空，使决策的 `git-evidence` 例外放行该调用（D4）。无法
 * 得出结论的探测记录带未校验范围的有意 unknown——绝不是阶段问题，也绝不是盘存失败，因此它
 * 绝不会变成 `execution.check-failed`（D1）。
 */
async function observeAbortProbe(
  state: InventoryState,
  operation: EvidenceOperation,
  ctx: EvidenceContext,
  cwd: string,
  abortCommand: string,
): Promise<void> {
  const proof = await proveAbortState({
    cwd,
    deadlineAt: ctx.deadlineAt,
    signal: ctx.signal,
    run: ctx.gitRun,
    consume: ctx.consume,
  })
  if (proof.state !== 'known') {
    noteUnknown(state, 'git-abort-unprobed')
    noteAbortScope(
      state,
      operation,
      `${abortCommand} --abort: working tree at ${cwd} (abort state unverified: ${proof.reason})`,
    )
    return
  }
  if (proof.inProgress !== true) return
  noteUnknown(state, 'git-abort-in-progress')
  noteAbortScope(
    state,
    operation,
    `${abortCommand} --abort: working tree at ${cwd} (in-progress state: ${proof.markers!.join(', ')}; uncommitted changes would be discarded)`,
  )
}
