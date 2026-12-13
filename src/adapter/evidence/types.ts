import type {
  CoverageGap,
  CoverageIssue,
  CoverageStatus,
  RiskFinding,
  GitRisk,
  OperationFact,
  OperationIdentity,
  ProtectedHit,
} from '../../core/facts.js'

export type { OperationFact as EvidenceOperation } from '../../core/facts.js'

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

/** 有界的只读 git 探测缝隙——仅供既有导入路径复用，唯一权威定义见 git-runner 的 `GitRun`。 */
export type EvidenceGitRun = import('./git-runner.js').GitRun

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
 * 一次取证的结构化快照：分析事实复制后与观察结果一起冻结，证据层不修改上游输入。
 * 判定消费 operations、candidates、gaps、inventory、identities、protectedHits 与逐操作观测；
 * issues 参与封闭失败语义，凭据标志参与凭据规则。展示文本本身不授予权限。
 */
export interface EvidenceSnapshot {
  readonly analysisStatus: CoverageStatus
  readonly operations: readonly OperationFact[]
  readonly candidates: readonly RiskFinding[]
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
