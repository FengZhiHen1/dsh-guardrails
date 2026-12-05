// index.ts — evidence 适配器入口：collectEvidence(analysis, options)。
//
// 角色（docs/technical-details/架构重构设计「证据适配器」）：把统一分析结果（status /
// operations / candidates / gaps）转换为单一纯决策点消费的观察证据——灾难身份、一次有界去重
// 盘存、受保护路径命中、可重建豁免判定、git 风险观察与阶段问题。本模块拥有编排与资源包络；
// 它绝不决定 allow/confirm/deny，也绝不产生身份规则 id 之外的规则裁决。
//
// 身份与资源边界：
// - 只读：lstat/opendir/realpath、有界 /proc 读取、有界只读 git 探测、只读 Windows Storage
//   盘存，以及针对不透明 `domain: 'fs'` 目标的 fsProvider.stat。没有任何东西修改文件系统；
//   被分析的命令文本是数据，绝不执行。
// - 域隔离：宿主机探测只对 `domain: 'host'` 且声明平台与宿主机匹配的操作作答。`domain: 'fs'`
//   目标保持不透明（除非存在已校验的宿主机映射，否则不做宿主机探测——本切片未接线任何映射）。
//   其他域（WSL……）被记录为未探测。
// - 保护匹配是注入的（`isProtectedPath(path, policy, platform)`）；适配器绝不自行编造受保护
//   列表，缺失注入是显式阶段问题，绝不是静默的“没有任何东西受保护”。
// - 资源包络：一个共享截止时间、一个共享扫描预算（maxEntries）与调用方 signal 约束每个循环。
//   与已验证的 observeTargets 一样，整个收集在截止时间竞速内落定，因为原生元数据调用无法
//   逐个中止；被取消或过期的收集会拒绝，使调用方可以应用检查失败语义，而不是信任部分观察。
// - candidates、gaps 与分析状态原样透传；分析层负责覆盖报告，evidence 层负责观察。

import path from 'node:path'
import fs from 'node:fs/promises'
import { createMountBoundary } from '../mount-boundary.js'
import { createDisposableEvidence } from '../disposable-evidence.js'
import { classifyDisposable, PROJECT_MARKERS } from '../../core/disposable.js'
import { comparable, absoluteCwd, hasDotDot, resolveLocal, withinExact } from './internal.js'
import {
  RULES,
  metadataProbe,
  matchSystemTree,
  observeSystemTrees,
  observeDeviceIdentity,
  observeDeviceSelectorIdentity,
  observeLinuxBlockIdentity,
  isDeviceNamespacePath,
  gitCommonDir,
} from './identity.js'
import {
  COUNT_THRESHOLD,
  createInventoryState,
  finalizeInventory,
  grantDirectoryExemptions,
  noteUnknown,
  observeOperation,
} from './inventory.js'
import type {
  DisposableAdapter,
  EvidenceContext,
  EvidenceGitRun,
  EvidenceIssue,
  EvidenceLimits,
  EvidenceOperation,
  EvidenceSnapshot,
  FsProvider,
  InventoryState,
  MountBoundary,
} from './types.js'
import type { WindowsInventory } from '../windows-devices.js'

const DEFAULT_LIMITS = Object.freeze({
  deadlineMs: 5_000, // 整个收集的截止时间（与每次探测和遍历共享）
  maxEntries: 4_096, // 跨遍历、探测与证据检查的共享扫描预算
  maxDepth: 16, // 未声明 maxDepth 的递归树的遍历深度
  maxOperations: 256, // 每次调用观察的操作数
  threshold: COUNT_THRESHOLD, // R-07 提前停止：“至少 21”（确认边界为 20）
})

const DESTRUCTIVE = new Set(['delete', 'move-source', 'git-clean', 'git-restore', 'git-worktree-remove'])

/** evidence 层消费的统一分析结果形状。 */
interface AnalysisLike {
  status: 'complete' | 'partial' | 'fault'
  operations: EvidenceOperation[]
  candidates: unknown[]
  gaps: unknown[]
  inlineCredential?: boolean
  credentialTextMention?: boolean
}

/** collectEvidence 接受的选项（全部可选；为测试保留缝隙）。 */
interface CollectOptions {
  policy?: unknown
  signal?: AbortSignal
  workspaceRoot?: string
  limits?: Partial<EvidenceLimits>
  fsProvider?: FsProvider
  platform?: string
  isProtectedPath?: (value: string, policy: unknown, platform: string) => boolean
  gitRun?: EvidenceGitRun
  _windowsInventory?: WindowsInventory
  _evidence?: DisposableAdapter | null
  _mount?: MountBoundary
}

/** 交给内部 collect() 的完全解析后的参数（缝隙已取默认值）。 */
interface CollectArgs extends CollectOptions {
  analysis: AnalysisLike
  limits: EvidenceLimits
  platform: string
  deadlineAt: number
  policy: unknown
  signal: AbortSignal
}

/** 一个灾难身份（ruleId + 观察到的路径 + 动作）。 */
interface Identity {
  ruleId: string
  path: string
  action: string
}
/** 一个受保护路径命中。 */
interface ProtectedHit {
  path: string
  action: string
}
/** 用于重叠检查的一个已知范围描述。 */
interface ScopeLike {
  unknown: boolean
  paths: string[]
  roots: string[]
}
/** 一条 git 风险累积记录。 */
interface GitRiskState {
  paths: string[]
  reason: string
}

function errorField(error: unknown, key: 'code' | 'message'): unknown {
  return (error as Record<string, unknown> | null | undefined)?.[key]
}

/**
 * 为一次已分析调用收集目标证据。
 *
 * @param analysis 统一分析结果 { status, operations, candidates, gaps }
 * @param options 注入的 policy、signal、工作区边界、limits 与测试缝隙
 * @returns 依据 架构重构设计「取证结果形状」的证据
 * @throws {TypeError|RangeError} 分析或 limits 格式不良
 */
export async function collectEvidence(
  analysis: unknown,
  {
    policy = null,
    signal,
    workspaceRoot,
    limits: limitOverrides,
    fsProvider,
    platform = process.platform,
    isProtectedPath,
    gitRun,
    _windowsInventory,
    _evidence,
    _mount,
  }: CollectOptions = {},
): Promise<EvidenceSnapshot> {
  if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis))
    throw new TypeError('guardrails: analysis result object is required')
  const { status, operations, candidates, gaps } = analysis as AnalysisLike
  if (!['complete', 'partial', 'fault'].includes(status))
    throw new TypeError('guardrails: analysis status must be complete, partial or fault')
  for (const member of [operations, candidates, gaps]) {
    if (!Array.isArray(member))
      throw new TypeError('guardrails: analysis operations, candidates and gaps must be arrays')
  }
  const limits = { ...DEFAULT_LIMITS, ...limitOverrides } as EvidenceLimits
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] <= 0)
      throw new RangeError(`guardrails: invalid evidence limit ${key}`)
  }

  // 截止时间竞速：原生元数据请求无法中止，因此——与已验证的 observeTargets 一样——整个收集
  // 通过一次拒绝竞速在预算内落定。
  const controller = new AbortController()
  const merged = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])])
  let settle!: () => void
  const interrupted = new Promise<never>((_, reject) => {
    settle = () => reject(merged.reason ?? new Error('guardrails: evidence collection cancelled'))
    if (merged.aborted) settle()
    else merged.addEventListener('abort', settle, { once: true })
  })
  // 当调用方在下方的竞速之前就中止时，其提前抛出会使 `interrupted` 没有处理器；将其标记为已处理，
  // 使该拒绝绝不表现为 unhandledRejection。
  interrupted.catch(() => {})
  const startedAt = Date.now()
  const deadlineAt = startedAt + limits.deadlineMs
  const timer = setTimeout(
    () => controller.abort(new Error('guardrails: evidence collection deadline')),
    limits.deadlineMs,
  )
  try {
    // 在竞速之前就已中止的调用方 signal 必须立即拒绝：Promise.race 按数组顺序附加其反应，
    // 因此在一个微任务内就 resolve 的 collect() 否则会胜过已拒绝的中断并返回过期观察。
    merged.throwIfAborted()
    return await Promise.race([
      collect({
        analysis: analysis as AnalysisLike,
        policy,
        signal: merged,
        workspaceRoot,
        limits,
        fsProvider,
        platform,
        isProtectedPath,
        gitRun,
        _windowsInventory,
        _evidence,
        _mount,
        deadlineAt,
      }),
      interrupted,
    ])
  } finally {
    clearTimeout(timer)
    merged.removeEventListener('abort', settle)
  }
}

async function collect({
  analysis,
  policy,
  signal,
  workspaceRoot,
  limits,
  fsProvider,
  platform,
  isProtectedPath,
  gitRun,
  _windowsInventory,
  _evidence,
  _mount,
  deadlineAt,
}: CollectArgs): Promise<EvidenceSnapshot> {
  const windows = platform === 'win32'
  const identities: Identity[] = []
  const issues: EvidenceIssue[] = []
  const protectedHits: ProtectedHit[] = []
  const protectedSeen = new Set<string>()
  const protectedPaths = new Set<string>()
  const state = createInventoryState()
  let gitRisk: GitRiskState | null = null
  let matcherMissingNoted = false
  let scanned = 0
  let systemTreesPromise: Promise<string[]> | null = null
  const commonDirs = new Map<string, string | null>()

  const noteIssue = (issue: EvidenceIssue): void => {
    if (issues.length < limits.maxOperations) issues.push(issue)
  }

  /** 仅通过注入的匹配器进行去重的受保护路径匹配。 */
  const noteProtected = (value: unknown, action: string): boolean | undefined => {
    if (typeof value !== 'string' || value === '') return undefined
    if (typeof isProtectedPath !== 'function') {
      if (!matcherMissingNoted) {
        matcherMissingNoted = true
        noteIssue({
          kind: 'protected-matcher-missing',
          reason: 'isProtectedPath was not injected; protected matching skipped',
        })
      }
      return undefined
    }
    let hit = false
    try {
      hit = isProtectedPath(value, policy, platform) === true
    } catch (error) {
      noteIssue({
        kind: 'protected-matcher-failed',
        reason: String(errorField(error, 'message') ?? String(error)),
        path: value,
      })
      return undefined
    }
    if (!hit) return undefined
    protectedPaths.add(value)
    const key = `${action}\u0000${value}`
    if (!protectedSeen.has(key)) {
      protectedSeen.add(key)
      protectedHits.push({ path: value, action })
    }
    return true
  }

  // 一个跨遍历、身份探测与证据检查共享的观察计数器：任何辅助函数都无法使合并工作量超过 maxEntries。
  const consume = (): boolean => {
    if (Date.now() > deadlineAt) return false
    scanned += 1
    return scanned <= limits.maxEntries
  }

  /** 共享、惰性计算的宿主机系统树观察（每次调用一次遍历）。 */
  const getSystemTrees = (): Promise<string[]> => {
    systemTreesPromise ??= observeSystemTrees({ signal, consume, deadlineAt })
    return systemTreesPromise
  }

  /** 共享、缓存的 git 公共目录探测（每个不同目录一次有界探测）。 */
  const commonDirFor = async (dir: unknown): Promise<string | null> => {
    const key = path.normalize(String(dir))
    if (commonDirs.has(key)) return commonDirs.get(key) as string | null
    const value = await gitCommonDir({ cwd: dir as string, signal, deadlineAt, run: gitRun })
    commonDirs.set(key, value)
    return value
  }

  const noteGitRisk = (paths: unknown[], reason: string): void => {
    if (!Array.isArray(paths) || paths.length === 0 || typeof reason !== 'string') return
    gitRisk = gitRisk
      ? { paths: [...new Set([...gitRisk.paths, ...(paths as string[])])], reason: `${gitRisk.reason}; ${reason}` }
      : { paths: [...(paths as string[])], reason }
  }

  // 挂载快照（仅 Linux；其他平台为空操作）与可重建证据适配器每次调用创建一次，并共享本次调用的
  // 预算与截止时间。
  const boundaryAbs = typeof workspaceRoot === 'string' && path.isAbsolute(workspaceRoot) ? workspaceRoot : null
  const ctx: EvidenceContext = {
    platform,
    windows,
    workspaceRoot: boundaryAbs,
    limits,
    deadlineAt,
    signal,
    consume,
    noteIssue,
    noteProtected,
    noteGitRisk,
    fsProvider,
    gitRun,
    windowsInventory: _windowsInventory,
    mount: _mount ?? createMountBoundary({ signal, deadlineAt, consume }),
    evidence:
      _evidence ??
      (boundaryAbs ? createDisposableEvidence({ boundary: boundaryAbs, signal, deadlineAt, consume }) : null),
    classify: classifyDisposable as EvidenceContext['classify'],
    markers: new Set(PROJECT_MARKERS.map((name: unknown) => comparable(name, windows))),
    rootCache: new Map(),
    commonDirFor,
    getSystemTrees,
    protectedPaths,
  }

  const observed =
    analysis.operations.length > limits.maxOperations
      ? analysis.operations.slice(0, limits.maxOperations)
      : analysis.operations
  if (analysis.operations.length > limits.maxOperations) {
    noteIssue({
      kind: 'operation-budget',
      reason: `${analysis.operations.length} operations exceed the evidence cap of ${limits.maxOperations}`,
    })
  }

  // 语义遍历顺序（分析按执行位置对操作排序）：调用中靠前的、已知的非预览写入可能创建或覆盖
  // 稍后删除会移除的条目。失效判定是 SCOPE 限定的：只有当写入的已知范围可能与删除的已知范围
  // 重叠（精确路径、pattern 基准与子树根、任一方向的包含）时才适用。无法解析范围的写入是真实
  // 不确定性并失败关闭：它可能影响稍后的删除，因此稍后的盘存被标记为 unknown（有意为之，不是
  // I/O 失败），且每个受影响的操作记录一条 issue（架构重构设计 stage 5: 记录受影响的操作和原因）。
  const MUTATING = new Set(['write-content', 'truncate-content'])
  const writeScopes: ScopeLike[] = []
  const knownScopeOf = (operation: EvidenceOperation): ScopeLike => {
    const target = (operation.target ?? { kind: 'unknown' }) as Record<string, unknown>
    // fs 域范围在宿主机侧是不透明的：它能否与稍后的删除重叠在此无法证明，因此像无法解析的
    // 范围一样失败关闭。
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
  const scopesOverlap = (write: ScopeLike, del: ScopeLike): boolean => {
    if (write.unknown || del.unknown) return true
    // 仅在 Windows 上折叠大小写：别名必须使其失效（安全方向）。
    const hit = (a: string, b: string): boolean => withinExact(a, b, ctx.windows) || withinExact(b, a, ctx.windows)
    const targets = [...del.paths, ...del.roots]
    const sources = [...write.paths, ...write.roots]
    return targets.some((t) => sources.some((s) => hit(s, t)))
  }

  for (const operation of observed) {
    signal.throwIfAborted()
    if (Date.now() > deadlineAt) {
      noteIssue({ kind: 'deadline', reason: 'deadline reached before all operations were observed' })
      break
    }
    if (!operation || typeof operation !== 'object' || typeof operation.action !== 'string') {
      noteIssue({ kind: 'malformed-operation', reason: 'operation without an action' })
      continue
    }
    const destructive = DESTRUCTIVE.has(operation.action) && operation.preview !== true
    try {
      if (destructive && writeScopes.some((write) => scopesOverlap(write, knownScopeOf(operation)))) {
        noteIssue({
          kind: 'invalidated-inventory',
          reason: 'a preceding write in the same call can change this target set before it executes',
          path: firstExactPath((operation.target ?? {}) as Record<string, unknown>) ?? undefined,
        })
        noteUnknown(state, 'preceding-mutation')
      }
      await observeOperation(state, operation, ctx)
      await collectIdentities(operation, state, ctx, identities)
    } catch (error) {
      // 取消会传播（截止时间竞速也会拒绝）；其他任何情况都是本操作的一个阶段问题，
      // 绝不是静默丢弃已收集的证据。
      if (signal.aborted) throw error
      noteIssue({
        kind: 'inventory-failed',
        reason: String(errorField(error, 'code') ?? errorField(error, 'message') ?? String(error)),
      })
      state.failed = true
    }
    if (MUTATING.has(operation.action) && operation.preview !== true) writeScopes.push(knownScopeOf(operation))
  }

  // 允许级观察不得来自过期观察：在把证据交给调用方之前重新检查取消（截止时间竞速覆盖过期）。
  signal.throwIfAborted()

  // 目录级可重建证据在遍历之后于同一个共享状态上运行：合格目录只报告一次，并涵盖其逐文件记录。
  grantDirectoryExemptions(state, ctx)

  // #10：把每个操作的证据层展示范围补充作为独立观测交付（与分析事实索引对齐），不改写分析事实。
  const operationScopes = analysis.operations.map((operation) => [
    ...(state.operationScopes.get(operation as object) ?? []),
  ])
  const operationGitEvidence = analysis.operations.map((operation) => state.gitEvidenceOps.has(operation as object))

  return assembleEvidenceSnapshot(state, analysis, {
    identities,
    protectedHits,
    issues,
    operationScopes,
    operationGitEvidence,
    gitRisk: gitRisk ?? undefined,
  })
}

/**
 * 把盘存状态与分析事实组装成只读的结构化证据快照（#11：单一快照装配点，降低 collect 耦合）。
 * 证据层拥有的裁决/展示数据在此冻结；分析事实由 #10 只读契约保护，不在本轮冻结。
 */
function assembleEvidenceSnapshot(
  state: InventoryState,
  analysis: AnalysisLike,
  extras: {
    identities: EvidenceSnapshot['identities']
    protectedHits: EvidenceSnapshot['protectedHits']
    issues: EvidenceSnapshot['issues']
    operationScopes: string[][]
    operationGitEvidence: boolean[]
    gitRisk: EvidenceSnapshot['gitRisk']
  },
): EvidenceSnapshot {
  const snapshot: EvidenceSnapshot = {
    analysisStatus: analysis.status,
    operations: analysis.operations,
    candidates: analysis.candidates,
    gaps: analysis.gaps,
    identities: extras.identities,
    inventory: finalizeInventory(state),
    protectedHits: extras.protectedHits,
    exemptions: state.exemptions,
    issues: extras.issues,
    operationScopes: extras.operationScopes,
    operationGitEvidence: extras.operationGitEvidence,
  }
  // 宿主机收集原样转发分析凭据标志（凭据面）。
  if (analysis.inlineCredential !== undefined) snapshot.inlineCredential = analysis.inlineCredential
  if (analysis.credentialTextMention !== undefined) snapshot.credentialTextMention = analysis.credentialTextMention
  if (extras.gitRisk) snapshot.gitRisk = extras.gitRisk
  freezeEvidenceSnapshot(snapshot)
  return snapshot
}

/** 递归冻结对象图（容忍循环与已冻结值）。 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

/** 冻结证据快照里由证据层拥有的裁决/展示数据，防止下游误改（分析事实不在此冻结）。 */
function freezeEvidenceSnapshot(snapshot: EvidenceSnapshot): void {
  deepFreeze(snapshot.inventory)
  deepFreeze(snapshot.identities)
  deepFreeze(snapshot.protectedHits)
  deepFreeze(snapshot.exemptions)
  deepFreeze(snapshot.issues)
  deepFreeze(snapshot.operationScopes)
  deepFreeze(snapshot.operationGitEvidence)
  if (snapshot.gitRisk) deepFreeze(snapshot.gitRisk)
}

// --- 灾难身份 ----------------------------------------------------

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
async function collectIdentities(
  operation: EvidenceOperation,
  state: InventoryState,
  ctx: EvidenceContext,
  identities: Identity[],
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

/** 选择器形状的 deviceMutation（{diskNumber}|{driveLetter}）；字符串则视为路径。 */
function selectorFromDeviceMutation(declared: unknown): Record<string, unknown> | null {
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) return null
  const source = declared as Record<string, unknown>
  const selector: Record<string, unknown> = {}
  if (Number.isSafeInteger(source.diskNumber)) selector.diskNumber = source.diskNumber
  if (typeof source.driveLetter === 'string') selector.driveLetter = source.driveLetter
  return Object.keys(selector).length > 0 ? selector : null
}

/** 路径形状的 deviceMutation：字符串路径，或携带 `path` 成员的对象。 */
function deviceMutationPaths(declared: unknown): string[] {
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

async function gitHistoryIdentityPath(operation: EvidenceOperation, ctx: EvidenceContext): Promise<string> {
  const cwd = absoluteCwd(operation.context?.cwd)
  const common = cwd ? await ctx.commonDirFor(cwd) : null
  return common ?? cwd ?? ''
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

function firstExactPath(target: Record<string, unknown>): string | null {
  if (target.kind === 'exact')
    return (
      ((Array.isArray(target.paths) ? target.paths : []).find((value) => typeof value === 'string' && value !== '') as
        string | undefined) ?? null
    )
  if (target.kind === 'subtree' && typeof target.root === 'string') return target.root
  return null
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
