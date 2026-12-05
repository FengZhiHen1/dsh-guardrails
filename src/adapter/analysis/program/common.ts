// common — 程序（内联源码）分析提供方共用的词汇。
//
// 本模块拥有提供方产出的事实形状，以及到 `createProgramAnalyzer` 的 `env`
// 回调约定的映射。它不含分析逻辑：提供方产出纯事实对象，`program.js` 将它们
// 映射到 env 回调上，从而不会静默丢弃任何内容。
//
// 事实形状（提供方与 program.js 之间的内部约定）：
//   { t: 'operation', action: 'delete'|'move-source', target, recursive: boolean,
//     condition, line, function?, details? }
//   { t: 'command', executable: string, args: (string|null)[], condition, line, function? }
//   { t: 'shell', text: string, condition, line, function? }
//   { t: 'child-script', executable: string, args: string[], condition, line, function? }
//   { t: 'candidate', kind: string, reason: string, knownScope?: string[], line, function? }
//   { t: 'gap', kind: string, detail?, line?, function? }
//
// 操作目标形状（AbstractPath，见 docs/technical-details/架构重构设计.md）：
//   { kind: 'exact', paths: string[] } | { kind: 'pattern', base, glob }
//   | { kind: 'subtree', root: string } | { kind: 'unknown', reason: string }

// 来自共享 API 的 condition 词汇：顶层可达的 sink 为 'certain'；嵌套在控制流
// 中的 sink（或仅通过条件调用点可达）为 'possible'；可达性未解析为 'unknown'。
export const CONDITION = Object.freeze({ CERTAIN: 'certain', POSSIBLE: 'possible', UNKNOWN: 'unknown' })

// 资源默认值；env.limits（timeoutMs、maxInputBytes、maxOutputBytes、maxSteps）
// 在每次调用时覆盖它们。
export interface ProgramLimits {
  timeoutMs: number
  maxInputBytes: number
  maxOutputBytes: number
  maxSteps: number
  deadline?: number
}

/** Objective facts one provider returns after one pass (internal pipeline contract). */
export interface ProviderOutcome {
  facts: unknown[]
  truncated?: unknown
  stepsUsed: number
  parseDiagnostics?: unknown
}

export const DEFAULT_LIMITS: ProgramLimits = Object.freeze({
  timeoutMs: 5000,
  maxInputBytes: 1 << 20, // 1 MiB，与外部脚本文件相同的上限
  maxOutputBytes: 8388608,
  maxSteps: 20000,
})

// 其 argv 派生会指向一个程序单元的语言运行时，入口识别器
//（docs/technical-details/跨语言删除分析.md「入口识别」）必须处理：被派生的脚本或
// 内联源码需要自己的分析遍历。其他任何静态 argv 都作为普通命令事实上报。
const RUNTIME_BARE_NAMES = new Set([
  'python',
  'python3',
  'pythonw',
  'py',
  'node',
  'nodejs',
  'tsx',
  'ts-node',
  'deno',
  'bun',
  'uv',
  'npm',
  'pnpm',
  'yarn',
])

/**
 * 对静态派生的可执行文件名进行分类。
 * - 只有裸（无限定）名被信任为运行时；路径限定的名可能是任意程序，作为命令
 *   事实上报。
 * - `uv run ...` / `npm|pnpm|yarn run|exec ...` 计为运行时派生。
 */
export function isRuntimeSpawn(executable: unknown, args: unknown): boolean {
  if (typeof executable !== 'string' || executable.length === 0) return false
  if (executable.includes('/') || executable.includes('\\') || executable.includes(':')) return false
  const base = executable.toLowerCase().replace(/\.exe$/, '')
  if (!RUNTIME_BARE_NAMES.has(base)) return false
  const first = Array.isArray(args) ? args[0] : null
  if ((base === 'uv' || base === 'npm' || base === 'pnpm' || base === 'yarn') && first !== 'run' && first !== 'exec')
    return false
  return true
}

// 内嵌 shell 文本的 shell 方言（os.system / child_process.exec …）。
// POSIX /bin/sh 是 `posix` 方言；Windows 通过 cmd.exe 运行这些，而没有任何
// 提供方为其建模，因此那里的方言如实标记为 `unknown`。
export function shellLanguageForPlatform(platform: unknown): 'unknown' | 'posix' {
  return platform === 'win32' ? 'unknown' : 'posix'
}

/**
 * 由单元来源加上源码位置合成每事实的来源。
 * 当单元来源是对象时，用 `line`/`function` 扩展它；其他任何来源形状原样传递
 *（此时位置只在流水线的诊断中可用，在事实层并不丢失）。
 */
export interface FactLocation {
  line?: unknown
  function?: unknown
}

export function factOrigin(unitOrigin: unknown, fact: FactLocation | null | undefined): unknown {
  if (unitOrigin && typeof unitOrigin === 'object' && !Array.isArray(unitOrigin)) {
    const origin: Record<string, unknown> = { ...(unitOrigin as Record<string, unknown>) }
    if (fact && Number.isInteger(fact.line)) origin.line = fact.line
    if (fact && typeof fact.function === 'string') origin.function = fact.function
    return origin
  }
  return unitOrigin
}

/** 归一化的提供方操作目标（事实产出所消费的 AbstractPath 子集）。 */
export type NormalizedTarget =
  | { kind: 'exact'; paths: string[] }
  | { kind: 'subtree'; root: string }
  | { kind: 'pattern'; base: string; glob: string }
  | { kind: 'unknown'; reason: string }

/** 校验提供方产出的操作目标；任何格式错误的都变为 unknown。 */
export function normalizeTarget(target: unknown): NormalizedTarget {
  if (!target || typeof target !== 'object') return { kind: 'unknown', reason: 'malformed target' }
  const t = target as Record<string, unknown>
  if (t.kind === 'exact') {
    if (Array.isArray(t.paths) && t.paths.length > 0 && t.paths.every((p) => typeof p === 'string' && p.length > 0)) {
      return { kind: 'exact', paths: [...new Set(t.paths as string[])] }
    }
    return { kind: 'unknown', reason: 'unresolved target path' }
  }
  if (t.kind === 'subtree' && typeof t.root === 'string' && t.root.length > 0) return { kind: 'subtree', root: t.root }
  if (t.kind === 'pattern' && typeof t.base === 'string' && typeof t.glob === 'string')
    return { kind: 'pattern', base: t.base, glob: t.glob }
  if (t.kind === 'unknown' && typeof t.reason === 'string') return { kind: 'unknown', reason: t.reason }
  return { kind: 'unknown', reason: 'unresolved target path' }
}
