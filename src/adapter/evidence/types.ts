import type {
  CoverageGap,
  CoverageIssue,
  CoverageStatus,
  EmittedOperationFact,
  EmittedRiskFinding,
  EmittedTarget,
  ExecutionContext,
  GitRisk,
  OperationIdentity,
  ProtectedHit,
} from '../../core/facts.js'

// types — evidence 适配器共享的结构类型（evidence/index.ts +
// evidence/inventory.ts）。
//
// 这些接口描述跨越“分析 → 证据”边界以及“证据编排 → 盘存”边界的对象。它们刻意保持
// 结构化：分析层构建普通对象，而这些类型只命名 evidence 层读取或修改的字段。
// 动态/未经证明的值保持 `unknown`，由消费方代码（规则、守卫）收窄，绝不盲目断言。
//
// 归一化目标与执行上下文不再在此重复定义：`EvidenceTarget`/`OperationContext` 均转出
// `src/core/facts.ts` 的单一契约。

/** 分析层产出的一个操作目标——公共契约 `EmittedTarget`（规范化前的结构投影；
 * 唯一规范化点为 `core/decision.ts` 的 `readTarget`）。 */
export type EvidenceTarget = EmittedTarget

/** 操作携带的执行上下文（结构化；所有字段可选）；唯一权威定义见 `core/facts.ts`。 */
export type OperationContext = ExecutionContext

/**
 * 一个已分析的操作在证据层的只读读取投影。
 *
 * 不是平行模型：字段名称与含义全部取自公共契约 `EmittedOperationFact`，仅把证据层会
 * 读取的字段收窄成只读视图（`target` 收窄为 `EmittedTarget`，`details` 收窄为可读的
 * 对象视图），并去掉过宽的索引签名。证据层只读取、不改写，故 `preview`/`recursive`
 * 保持可缺席以容忍分析边界的宽松形态。
 */
export type EvidenceOperation = Readonly<Pick<EmittedOperationFact, 'action' | 'recursive' | 'preview'>> & {
  readonly target?: EvidenceTarget
  readonly context?: OperationContext
  readonly details?: Readonly<Record<string, unknown>>
}

/** 一次证据收集的有界资源包络。 */
export interface EvidenceLimits {
  [key: string]: number
  deadlineMs: number
  maxEntries: number
  maxDepth: number
  maxOperations: number
  threshold: number
}

/** evidence 层记录的一条结构化检查问题——公共契约 `CoverageIssue`。 */
export type EvidenceIssue = CoverageIssue

/** 不透明的 `domain: 'fs'` provider（DSH 受管文件服务契约）。 */
export interface FsProvider {
  resolve(raw: unknown, options: { cwd?: string; signal?: AbortSignal }): Promise<unknown>
  stat(target: unknown, signal?: AbortSignal): Promise<unknown>
  processPath?(target: unknown): unknown
}

/** 有界的只读 git 探测缝隙：`(argv, { timeout }) => { stdout }`。 */
export type EvidenceGitRun = (argv: string[], options: { timeout: number }) => Promise<{ stdout?: unknown }>

/** Linux 挂载边界检查器（在其他平台为空操作）。 */
export interface MountBoundary {
  check(target: unknown, boundary?: string): Promise<{ safe: boolean; reason?: string }>
}

/** 可重建证据适配器（disposable-evidence 模块实例）。 */
export interface DisposableAdapter {
  verify(args: {
    absolute: string
    projectRoot: string
    projectMarkers: string[]
    ruleId: string
  }): Promise<{ eligible: boolean; reason?: string }>
}

/** 可重建形态分类的结果（纯核心匹配器）。 */
export interface DisposableShape {
  disposable?: unknown
  ruleId?: unknown
}

/** 一个已定位的项目根，以及在彼处观察到的标记文件基名。 */
export interface ProjectRootInfo {
  root: string
  markers: string[]
}

/** 目录级的可重建观察记录（盘存遍历状态）。 */
export interface DirRecord {
  key: string
  path: string
  complete: boolean
  files: string[]
  links: string[]
  dirs: string[]
}

/** 一条可重建豁免记录。 */
export interface ExemptionRecord {
  path: string
  kind: string
  ruleId?: unknown
  conclusion: string
  reason?: string
}

/** fs 域后端身份及内容版本对。 */
export interface FsIdentity {
  key: string
  version: string | null
}

/** 可变的盘存累积状态（见 createInventoryState）。 */
export interface InventoryState {
  files: string[]
  links: string[]
  directories: string[]
  roots: string[]
  unknown: string[]
  exemptions: ExemptionRecord[]
  counted: number
  seen: Set<string>
  dirsSeen: Set<string>
  visited: Set<string>
  realPaths: Map<string, string | null>
  dirTree: Map<string, DirRecord>
  exemptPaths: Set<string>
  seenKeys: Set<string>
  fsIdentities: FsIdentity[]
  hostVersions: string[][]
  stoppedAtThreshold: boolean
  failed: boolean
  /** 证据层对单个操作的展示范围补充，按操作对象身份映射；只读观测，不改写分析事实本身。 */
  operationScopes: WeakMap<object, string[]>
  /** 证据层标记“git 证据已定范围”的操作；只读观测，不改写分析事实本身。 */
  gitEvidenceOps: WeakSet<object>
}

/** 最终去重后的盘存视图（finalizeInventory）。 */
export interface InventoryView {
  kind: string
  count: number
  files: string[]
  links: string[]
  directories: string[]
  roots: string[]
  unknown: string[]
  fingerprint?: string
}

/** 传递给盘存辅助函数的共享证据编排上下文。 */
export interface EvidenceContext {
  [key: string]: unknown
  platform: string
  windows: boolean
  workspaceRoot: string | null
  limits: EvidenceLimits
  deadlineAt: number
  signal?: AbortSignal
  consume(): boolean
  noteIssue(issue: EvidenceIssue): void
  noteProtected(value: unknown, action: string): boolean | undefined
  noteGitRisk(paths: unknown[], reason: string): void
  fsProvider?: FsProvider
  gitRun?: EvidenceGitRun
  windowsInventory?: unknown
  mount: MountBoundary
  evidence: DisposableAdapter | null
  classify: (args: { relativePath: string; projectMarkers: string[]; isDirectory: boolean }) => DisposableShape | null
  markers: Set<string>
  rootCache: Map<string, ProjectRootInfo | null>
  commonDirFor(dir: string): Promise<string | null>
  getSystemTrees(): Promise<unknown>
  protectedPaths: Set<string>
}

/** 灾难身份命中——公共契约 `OperationIdentity`。 */
export type EvidenceIdentity = OperationIdentity

/** 受保护路径命中——公共契约 `ProtectedHit`。 */
export type EvidenceProtectedHit = ProtectedHit

/** Git 风险观察——公共契约 `GitRisk`。 */
export type EvidenceGitRisk = GitRisk

/**
 * 一次取证的结构化快照：供风险裁决消费的只读结果。
 *
 * 区分“裁决证据”（operations / inventory / identities / protectedHits / 逐操作观测）与
 * “仅显示或转发”的信息（exemptions / issues / 凭据标志）。分析状态、操作事实、风险发现
 * 与缺口以分析层发出的原始形态原样转发（只读视图，不冻结、不改写上游输入）；证据层自身
 * 产出的观察结果（inventory / identities / protectedHits / exemptions / issues /
 * operationScopes / operationGitEvidence / gitRisk）在装配时深冻结。
 * 本快照由证据层产出后视为只读，不据其展示文本做权限判定（权限归 core/decision）。
 */
export interface EvidenceSnapshot {
  analysisStatus: CoverageStatus
  readonly operations: readonly EvidenceOperation[]
  readonly candidates: readonly EmittedRiskFinding[]
  readonly gaps: readonly CoverageGap[]
  readonly identities: readonly EvidenceIdentity[]
  readonly inventory: InventoryView
  readonly protectedHits: readonly EvidenceProtectedHit[]
  readonly exemptions: readonly ExemptionRecord[]
  readonly issues: readonly EvidenceIssue[]
  readonly operationScopes: readonly (readonly string[])[]
  readonly operationGitEvidence: readonly boolean[]
  readonly inlineCredential?: boolean
  readonly credentialTextMention?: boolean
  readonly gitRisk?: EvidenceGitRisk
}
