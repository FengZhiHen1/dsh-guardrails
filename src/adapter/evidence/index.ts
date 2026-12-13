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
//   目标保持不透明（除非存在已校验的宿主机映射，否则不做宿主机探测——目前未接线任何映射）。
//   其他域（WSL……）被记录为未探测。
// - 保护匹配是注入的（`isProtectedPath(path, policy, platform)`）；适配器绝不自行编造受保护
//   列表，缺失注入是显式阶段问题，绝不是静默的“没有任何东西受保护”。
// - 资源包络：一个共享截止时间、一个共享扫描预算（maxEntries）与调用方 signal 约束每个循环。
//   与已验证的 observeTargets 一样，整个收集在截止时间竞速内落定，因为原生元数据调用无法
//   逐个中止；被取消或过期的收集会拒绝，使调用方可以应用检查失败语义，而不是信任部分观察。
// - candidates、gaps 与分析状态原样透传；分析层负责覆盖报告，evidence 层负责观察。

import path from 'node:path'
import { createMountBoundary } from '../mount-boundary.js'
import { createDisposableEvidence } from '../disposable-evidence.js'
import { classifyDisposable, PROJECT_MARKERS } from '../../core/disposable.js'
import { comparable, errorField } from './internal.js'
import { observeSystemTrees, gitCommonDir } from './identity.js'
import { DESTRUCTIVE, collectIdentities } from './identity-observation.js'
import {
  COUNT_THRESHOLD,
  createInventoryState,
  grantDirectoryExemptions,
  noteUnknown,
  observeOperation,
} from './inventory.js'
import type {
  DisposableAdapter,
  EvidenceContext,
  EvidenceGitRisk,
  EvidenceGitRun,
  EvidenceIdentity,
  EvidenceIssue,
  EvidenceLimits,
  EvidenceProtectedHit,
  EvidenceSnapshot,
  FsProvider,
  MountBoundary,
} from './types.js'
import type { WindowsInventory } from '../windows-devices.js'
import { MUTATING_ACTIONS, knownScopeOf, scopesOverlap as scopesOverlapWith, type ScopeLike } from './write-scope.js'
import { assembleEvidenceSnapshot, type SnapshotAnalysis } from './snapshot.js'
import { firstExactPath } from './target-paths.js'

const DEFAULT_LIMITS = Object.freeze({
  deadlineMs: 5_000, // 整个收集的截止时间（与每次探测和遍历共享）
  maxEntries: 4_096, // 跨遍历、探测与证据检查的共享扫描预算
  maxDepth: 16, // 未声明 maxDepth 的递归树的遍历深度
  maxOperations: 256, // 每次调用观察的操作数
  threshold: COUNT_THRESHOLD, // R-07 提前停止：“至少 21”（确认边界为 20）
})

/** evidence 层消费的统一分析结果——公共契约的只读投影 `SnapshotAnalysis`
 *（操作以证据层读取视图呈现、风险发现保留发出形态），不在此另立一套字段。 */
type AnalysisLike = SnapshotAnalysis

/** collectEvidence 接受的选项（全部可选；为测试保留缝隙）。 */
interface CollectOptions {
  policy?: unknown
  signal?: AbortSignal
  workspaceRoot?: string
  limits?: Partial<EvidenceLimits>
  fsProvider?: FsProvider
  platform?: string
  isProtectedPath?: (value: string, policy: unknown, platform: string) => boolean
  /** 可选：把原始策略一次性规范化为调用级只读匹配视图（逐路径复用，避免热路径重复规范化）。
   * 未提供时回退到逐路径调用 `isProtectedPath`（保留自定义注入缝与既有语义）。 */
  _prepareProtection?: (policy: unknown, platform: string) => { matches(value: unknown): boolean }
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
    _prepareProtection,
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
        _prepareProtection,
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
  _prepareProtection,
  gitRun,
  _windowsInventory,
  _evidence,
  _mount,
  deadlineAt,
}: CollectArgs): Promise<EvidenceSnapshot> {
  const windows = platform === 'win32'
  // 调用级一次性构造只读保护匹配视图（规范化一次、逐路径复用）。审批后的新一轮 collect
  // 会重新构造，从而取得热更新后的策略；未提供工厂时回退到逐路径 `isProtectedPath`。
  const preparedProtection = _prepareProtection ? _prepareProtection(policy, platform) : null
  const matchProtected: ((path: string) => boolean) | null = preparedProtection
    ? (path: string): boolean => preparedProtection.matches(path)
    : typeof isProtectedPath === 'function'
      ? (path: string): boolean => isProtectedPath(path, policy, platform) === true
      : null
  const identities: EvidenceIdentity[] = []
  const issues: EvidenceIssue[] = []
  const protectedHits: EvidenceProtectedHit[] = []
  const protectedSeen = new Set<string>()
  const protectedPaths = new Set<string>()
  const state = createInventoryState()
  let gitRisk: EvidenceGitRisk | null = null
  let matcherMissingNoted = false
  let scanned = 0
  let systemTreesPromise: Promise<string[]> | null = null
  const commonDirs = new Map<string, string | null>()

  const noteIssue = (issue: EvidenceIssue): void => {
    if (issues.length < limits.maxOperations) issues.push(issue)
  }

  /** 受保护路径匹配：优先用调用级预构造视图（规范化一次），否则回退到逐路径注入匹配器。 */
  const noteProtected = (value: unknown, action: string): boolean | undefined => {
    if (typeof value !== 'string' || value === '') return undefined
    if (!matchProtected) {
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
      hit = matchProtected(value)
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
  // I/O 失败）。每个受影响的操作都要记录原因。
  const MUTATING = MUTATING_ACTIONS
  const writeScopes: ScopeLike[] = []
  const scopesOverlap = (write: ScopeLike, del: ScopeLike): boolean => scopesOverlapWith(write, del, ctx.windows)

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

  // 把每个操作的证据层展示范围补充作为独立观测交付（与分析事实索引对齐），不改写分析事实。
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
