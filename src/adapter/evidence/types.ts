// types — shared structural types for the evidence adapter (evidence/index.ts +
// evidence/inventory.ts).
//
// These interfaces describe the objects that cross the analysis → evidence boundary
// and the evidence orchestration → inventory boundary. They are deliberately
// structural: the analysis layer builds plain objects, and these types only name the
// fields the evidence layer reads or mutates. Dynamic/unproven values stay `unknown`
// and are narrowed by the consuming code (rules, guards), never asserted blindly.

/** One operation target as produced by the analysis layer. `knownScope` is mutated in
 * place by the inventory to name an observed range; `reason` distinguishes unknown kinds. */
export interface EvidenceTarget {
  [key: string]: unknown
  kind: string
  paths?: unknown[]
  root?: unknown
  base?: unknown
  maxDepth?: unknown
  reason?: unknown
  knownScope?: unknown[]
}

/** Target context carried by an operation (structural; all fields optional). */
export interface OperationContext {
  [key: string]: unknown
  domain?: string
  cwd?: string
  platform?: string
}

/** One analyzed operation (only the fields the evidence layer consumes). */
export interface EvidenceOperation {
  [key: string]: unknown
  action: string
  target?: EvidenceTarget
  context?: OperationContext
  preview?: boolean
  recursive?: boolean | 'unknown'
  details?: Record<string, unknown>
}

/** Bounded resource envelope for one evidence collection. */
export interface EvidenceLimits {
  [key: string]: number
  deadlineMs: number
  maxEntries: number
  maxDepth: number
  maxOperations: number
  threshold: number
}

/** A structured stage issue recorded by the evidence layer. */
export interface EvidenceIssue {
  kind: string
  reason?: unknown
  path?: string
}

/** Opaque `domain: 'fs'` provider (DSH managed file service contract). */
export interface FsProvider {
  resolve(raw: unknown, options: { cwd?: string; signal?: AbortSignal }): Promise<unknown>
  stat(target: unknown, signal?: AbortSignal): Promise<unknown>
  processPath?(target: unknown): unknown
}

/** Bounded read-only git probe seam: `(argv, { timeout }) => { stdout }`. */
export type EvidenceGitRun = (argv: string[], options: { timeout: number }) => Promise<{ stdout?: unknown }>

/** Linux mount-boundary checker (no-op elsewhere). */
export interface MountBoundary {
  check(target: unknown, boundary?: string): Promise<{ safe: boolean; reason?: string }>
}

/** Rebuildable-evidence adapter (the disposable-evidence module instance). */
export interface DisposableAdapter {
  verify(args: {
    absolute: string
    projectRoot: string
    projectMarkers: string[]
    ruleId: string
  }): Promise<{ eligible: boolean; reason?: string }>
}

/** Result of a rebuildable-shape classification (pure core matcher). */
export interface DisposableShape {
  disposable?: unknown
  ruleId?: unknown
}

/** A located project root with the marker basenames observed there. */
export interface ProjectRootInfo {
  root: string
  markers: string[]
}

/** Directory-level rebuildable observation record (inventory walk state). */
export interface DirRecord {
  key: string
  path: string
  complete: boolean
  files: string[]
  links: string[]
  dirs: string[]
}

/** One rebuildable-exemption record. */
export interface ExemptionRecord {
  path: string
  kind: string
  ruleId?: unknown
  conclusion: string
  reason?: string
}

/** fs-domain backend identity plus content version pair. */
export interface FsIdentity {
  key: string
  version: string | null
}

/** Mutable inventory accumulation state (see createInventoryState). */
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
}

/** Final deduped inventory view (finalizeInventory). */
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

/** Shared evidence-orchestration context passed to inventory helpers. */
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
