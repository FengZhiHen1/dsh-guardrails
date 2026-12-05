// git-evidence — 只读、有界地观察 `git worktree remove` 命令是否可以继续执行。
// 核心模块（src/core/git-intent.js）对命令行进行分类并产生 `git-worktree-remove` 操作；
// 本适配器将该操作转换为决策。它绝不修改仓库：每次探测都是试运行（`worktree list`、
// `rev-parse`、`symbolic-ref`、`status`）。
//
// 设计规则（见 tmp/guardrails-v4-contract.md §Git evidence 与 DSR-020）：
// - 任何含糊情况都是 `unknown`，调用方必须把 `unknown` 视为拒绝。
//   失败、超时、截断或无法解析的探测绝不产生计数。
// - worktree 移除是最严格的检查。用户规则优先于文件计数规则：对非忽略条目零容忍
//   （任何未跟踪、已暂存或未暂存的变更都拒绝），且在扣除可重建的构建产物/缓存之后，
//   被忽略的条目最多 20 个。detached HEAD、主 worktree、未注册路径、锁定的 worktree，
//   或任何 git 失败/超时都拒绝。
// - `git clean` / `git restore` 的计数位于 evidence 层
//   （src/adapter/evidence/git-proof.js）。
// - 共享计划截止时间约束每次调用。已过期的截止时间在不再启动 git 的情况下判为 `unknown`。
//
// 可测性：每个入口都接受一个可选注入的 `run(argv)`，它代替真实的 `git` 子进程，
// 解析出 `{ stdout }`（或拒绝），因此超时与无法解析输出的路径无需依赖挂起的进程即可测试。
// 默认 runner 以净化后的环境、有界超时与有界输出缓冲区启动 `git`。

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import path from 'node:path'

const runFile = promisify(execFile)

/** 注入的 git runner（测试用）；默认 runner 启动 git。 */
type GitRun = (argv: string[], options: { timeout: number }) => Promise<{ stdout?: unknown }>

/** 一次探测结果：ok 并带 stdout，或失败并带可选数字 code / deadline 标志。 */
interface ProbeResult {
  ok: boolean
  stdout?: string
  code?: number | null
  deadline?: boolean
}

/** evidence 层消费的 worktree 移除判定。 */
export type WorktreeVerdict =
  | { kind: 'count'; count: number }
  | { kind: 'deny'; reason: string; count?: number }
  | { kind: 'unknown'; reason?: string }

/** 一条解析后的 `git worktree list --porcelain` 条目。 */
interface WorktreeEntry {
  path: string
  locked: boolean
  bare: boolean
  detached: boolean
  branch: string | null
}

const GIT_TIMEOUT_MS = 10_000
const GIT_MAX_BUFFER = 1 << 20 // 1 MiB 的 porcelain/clean 输出
const IGNORED_COUNT_LIMIT = 20

const isWindows = process.platform === 'win32'

/** 属于可重建构建产物/缓存的忽略条目：从计数中跳过。 */
const REBUILDABLE_SEGMENTS = Object.freeze([
  // 依赖 / vendored 目录树。
  'node_modules',
  'vendor',
  // Python 缓存。
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  // 通用缓存。
  '.cache',
  '.turbo',
  '.parcel-cache',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.angular',
  '.nyc_output',
  '.gradle',
  // 常规构建产物目录。
  'dist',
  'build',
  'out',
  'target',
  'bin',
  'obj',
  'coverage',
])

const REBUILDABLE_SEGMENT_SET = new Set(REBUILDABLE_SEGMENTS)
const REBUILDABLE_EXTENSION = /\.(?:pyc|pyo|pyd|class|o|obj|pdb|tsbuildinfo)$/i

// --- 共享辅助函数 --------------------------------------------------------

function unknown(reason: string): WorktreeVerdict {
  return { kind: 'unknown', reason }
}

/**
 * 净化后的环境：任何继承的 GIT_* 覆盖都不能改写我们要检查的仓库，无终端提示、
 * 无惰性拉取、无系统属性。绝不打印。
 */
function gitEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key]
  }
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_ATTR_NOSYSTEM = '1'
  return env
}

/**
 * 由共享计划截止时间推导的逐调用超时。当截止时间已过时返回 0（调用方在不启动 git 的情况下
 * 报告 `unknown`）。
 */
function callTimeout(deadlineAt?: number): number {
  if (typeof deadlineAt !== 'number') return GIT_TIMEOUT_MS
  const remaining = deadlineAt - Date.now()
  if (remaining <= 0) return 0
  return Math.max(1, Math.min(GIT_TIMEOUT_MS, remaining))
}

/**
 * 运行一次 git 探测。返回 `{ ok:true, stdout }` 或 `{ ok:false, code, deadline }`，
 * 其中 `code` 是数字退出码（当仓库以非零状态应答时），`deadline` 标记已过期的截止时间。
 * 注入：当 `run` 是函数时，它接收 git argv 并提供 stdout。
 */
async function probe(run: GitRun | undefined, argv: string[], deadlineAt?: number): Promise<ProbeResult> {
  const timeout = callTimeout(deadlineAt)
  if (timeout === 0) return { ok: false, code: null, deadline: true }
  try {
    let stdout
    if (typeof run === 'function') {
      stdout = (await run(argv, { timeout })).stdout
    } else {
      ;({ stdout } = await runFile('git', argv, {
        shell: false,
        windowsHide: true,
        timeout,
        maxBuffer: GIT_MAX_BUFFER,
        env: gitEnv(),
      }))
    }
    return { ok: true, stdout: typeof stdout === 'string' ? stdout : String(stdout ?? '') }
  } catch (error) {
    const err = error as { code?: unknown }
    const code = typeof err.code === 'number' ? err.code : null
    return { ok: false, code, deadline: false }
  }
}

/** 非空输出行，且不修改它们（porcelain 前缀是有意义的）。 */
function outputLines(stdout: unknown): string[] {
  return String(stdout)
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
}

/**
 * 为身份比较规范化路径：存在时取真实路径（使 Windows 8.3 短名与长名比较相等），
 * 否则取解析后的词法路径。
 */
async function canonical(value: string): Promise<string> {
  const abs = path.resolve(value)
  try {
    return await fs.realpath(abs)
  } catch {
    return abs
  }
}

/** 将规范化路径归一化为比较键（仅在 Windows 上折叠大小写）。 */
function comparisonKey(canonicalPath: string): string {
  let p = String(canonicalPath).replace(/\\/g, '/')
  p = p.replace(/\/{2,}/g, '/')
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1)
  return isWindows ? p.toLowerCase() : p
}

/** 当可重建的构建产物/缓存条目可从忽略计数中跳过时为 true。 */
function isRebuildableIgnored(relativePath: unknown): boolean {
  const cleaned = String(relativePath).replace(/\/+$/, '')
  const segments = cleaned.split('/').filter(Boolean)
  if (segments.length === 0) return false
  const lower = segments.map((segment) => segment.toLowerCase())
  if (lower.some((segment) => REBUILDABLE_SEGMENT_SET.has(segment))) return true
  // 裸产物文件（编译后的字节码/对象、增量构建信息）即便不在常规目录内也可重建。
  return REBUILDABLE_EXTENSION.test(lower[lower.length - 1])
}

/** 解析 `git worktree list --porcelain`。形状无法解析时返回 null。 */
function parseWorktreeList(stdout: unknown): WorktreeEntry[] | null {
  const entries: WorktreeEntry[] = []
  let current: WorktreeEntry | null = null
  for (const raw of String(stdout).split(/\r?\n/)) {
    if (raw === '') {
      if (current) {
        entries.push(current)
        current = null
      }
      continue
    }
    const space = raw.indexOf(' ')
    const key = space === -1 ? raw : raw.slice(0, space)
    const value = space === -1 ? '' : raw.slice(space + 1)
    if (key === 'worktree') {
      if (current) entries.push(current)
      current = { path: value, locked: false, bare: false, detached: false, branch: null }
      if (value === '') return null
      continue
    }
    if (!current) return null
    if (key === 'locked') current.locked = true
    else if (key === 'bare') current.bare = true
    else if (key === 'detached') current.detached = true
    else if (key === 'branch') current.branch = value
    // 其他键（HEAD、prunable……）不改变决策。
  }
  if (current) entries.push(current)
  return entries
}

// --- 公共 API ------------------------------------------------------------

/**
 * 判定 `git worktree remove <path>` 是否可以继续执行。
 *
 * 顺序（所有失败都拒绝；对调用方而言 `unknown` 即拒绝）：
 *  1. 解析操作目标，
 *  2. 它必须是已注册、未锁定的链接 worktree（绝不是当前/主 worktree），
 *  3. detached HEAD 拒绝，
 *  4. 任何非忽略条目（未跟踪/已暂存/未暂存）都拒绝——零容忍，
 *  5. 忽略条目扣除可重建构建产物/缓存后必须 ≤ 20。
 *
 * @param {object} input
 * @param {string} input.cwd  命令运行所在的仓库目录。
 * @param {string} input.path  命令行给出的 worktree 路径（相对或绝对）。
 * @param {number} [input.deadlineAt]
 * @param {Function} [input.run]
 * @returns {Promise<
 *   {kind:'count', count:number} |
 *   {kind:'deny', reason:string, count?:number} |
 *   {kind:'unknown', reason?:string}>}
 */
export async function gitWorktreeRemoveDecision({
  cwd,
  path: targetPath,
  deadlineAt,
  run,
}: { cwd?: string; path?: string; deadlineAt?: number; run?: GitRun } = {}): Promise<WorktreeVerdict> {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    throw new TypeError('guardrails: gitWorktreeRemoveDecision requires a cwd string')
  }
  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    return unknown('worktree-path-missing')
  }

  // 1. 相对于 cwd 解析操作目标。
  let targetAbs
  try {
    targetAbs = path.resolve(cwd, targetPath)
  } catch {
    return unknown('worktree-path-unresolved')
  }
  const targetKey = comparisonKey(await canonical(targetAbs))

  // 2. 它必须是已注册的链接 worktree，未锁定，且不是当前/主 worktree。
  const list = await probe(run, ['-C', cwd, 'worktree', 'list', '--porcelain'], deadlineAt)
  if (!list.ok) return unknown(list.deadline ? 'deadline' : 'worktree-list-failed')
  const entries = parseWorktreeList(list.stdout)
  if (!entries || entries.length === 0) return unknown('worktree-list-unparseable')

  const entryKeys = []
  for (const entry of entries) entryKeys.push(comparisonKey(await canonical(entry.path)))
  const index = entryKeys.indexOf(targetKey)
  if (index === -1) return unknown('worktree-not-registered')

  const entry = entries[index]
  if (entry.locked) return { kind: 'deny', reason: 'locked' }
  if (entry.bare) return unknown('worktree-bare')

  const ownTop = await probe(run, ['-C', cwd, 'rev-parse', '--show-toplevel'], deadlineAt)
  if (!ownTop.ok) return unknown(ownTop.deadline ? 'deadline' : 'worktree-toplevel-failed')
  const ownTopRaw = (ownTop.stdout ?? '').trim()
  if (ownTopRaw === '') return unknown('worktree-toplevel-unavailable')
  const ownTopKey = comparisonKey(await canonical(ownTopRaw))
  // 拒绝命令所在的 worktree，并拒绝主（第一个）worktree。
  if (targetKey === ownTopKey) return { kind: 'deny', reason: 'main-worktree' }
  if (index === 0) return { kind: 'deny', reason: 'main-worktree' }

  // 3. detached HEAD 无法归因于某个分支：拒绝。
  const head = await probe(run, ['-C', targetAbs, 'symbolic-ref', '-q', 'HEAD'], deadlineAt)
  if (!head.ok) {
    if (head.deadline) return unknown('deadline')
    // 退出状态 1 表示“不是符号引用”（detached）；其他任何情况都是 unknown。
    if (head.code === 1) return { kind: 'deny', reason: 'detached-head' }
    return unknown('worktree-head-unavailable')
  }

  // 4. 对非忽略条目零容忍。
  const status = await probe(run, ['-C', targetAbs, 'status', '--porcelain', '-unormal'], deadlineAt)
  if (!status.ok) return unknown(status.deadline ? 'deadline' : 'worktree-status-failed')
  const dirty = outputLines(status.stdout)
  if (dirty.some((line) => !line.startsWith('!!'))) {
    return { kind: 'deny', reason: 'untracked-or-modified' }
  }

  // 5. 忽略条目扣除可重建构建产物/缓存后必须 ≤ 20。
  const ignoredStatus = await probe(
    run,
    ['-C', targetAbs, 'status', '--porcelain', '-unormal', '--ignored=matching'],
    deadlineAt,
  )
  if (!ignoredStatus.ok) return unknown(ignoredStatus.deadline ? 'deadline' : 'worktree-status-failed')

  let count = 0
  for (const line of outputLines(ignoredStatus.stdout)) {
    if (!line.startsWith('!!')) return { kind: 'deny', reason: 'untracked-or-modified' }
    const relativePath = line.slice(2).trim()
    if (relativePath === '') return unknown('worktree-status-unparseable')
    if (isRebuildableIgnored(relativePath)) continue
    count += 1
  }
  if (count > IGNORED_COUNT_LIMIT) {
    return { kind: 'deny', reason: 'ignored-over-limit', count }
  }
  return { kind: 'count', count }
}
