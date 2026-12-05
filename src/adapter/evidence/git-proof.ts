// git-proof.js — 针对 git 专有破坏性操作的有界只读 Git 探测。
//
// 边界：每次探测都是试运行（`clean -n -d`、`status --porcelain`，以及可复用的 worktree
// 决策模块——它本身会探测 `worktree list`、`rev-parse --show-toplevel`、
// `symbolic-ref -q HEAD` 与 `status`），或仅元数据的存在性检查（`rev-parse --absolute-git-dir`
// 加上对 `--abort` 的进行中标记条目做 lstat）。没有探测会写入仓库、运行钩子或过滤器，
// 也不打印仓库内容。
//
// 诚实规则：输出有界；只要有一行无法解析，整个探测即判为 unknown（绝不产生部分计数）；
// 失败、超时或被取消的探测都是 unknown，调用方必须将其视为阶段问题，而非空的影响集合。

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import path from 'node:path'
import { gitWorktreeRemoveDecision, type WorktreeVerdict } from '../git-evidence.js'

const runFile = promisify(execFile)
const GIT_TIMEOUT_MS = 10_000
const GIT_MAX_BUFFER = 1 << 20 // 1 MiB 的 porcelain/clean 输出

/** 注入的 git runner（测试用）；默认 runner 启动 git。 */
type GitRun = (argv: string[], options: { timeout: number }) => Promise<{ stdout?: unknown }>

/** 一次探测结果：ok 并带 stdout，或失败并带可选数字 code / deadline 标志。 */
interface ProbeResult {
  ok: boolean
  stdout?: string
  code?: number | null
  deadline?: boolean
}

/** 有界试运行 git 探测的解析后证明结果。 */
interface ProofResult {
  state: 'known' | 'unknown'
  reason?: string
  entries?: { path: string; isDirectory: boolean }[]
  paths?: string[]
  inProgress?: boolean
  markers?: string[]
  gitDir?: string
}

function gitEnvironment() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  // 已净化：任何继承的 GIT_* 覆盖都不能改写我们要检查的仓库；无提示、无惰性拉取、
  // 无系统属性、不执行钩子/过滤器，且使用字面 pathspec，使包含 glob 字符的项目子路径
  // 无法扩大查询范围。
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_ATTR_NOSYSTEM = '1'
  env.GIT_LITERAL_PATHSPECS = '1'
  return env
}

function callTimeout(deadlineAt?: number): number {
  if (!Number.isFinite(deadlineAt)) return GIT_TIMEOUT_MS
  const remaining = (deadlineAt as number) - Date.now()
  return remaining <= 0 ? 0 : Math.max(1, Math.min(GIT_TIMEOUT_MS, remaining))
}

/**
 * 运行一次 git 探测。`run`（测试）接收 argv 并提供 stdout；默认 runner 以净化后的环境、
 * 有界超时与有界缓冲区启动 `git`。
 */
async function probe(
  argv: string[],
  { deadlineAt, signal, run }: { deadlineAt?: number; signal?: AbortSignal; run?: GitRun },
): Promise<ProbeResult> {
  const timeout = callTimeout(deadlineAt)
  if (timeout === 0) return { ok: false, deadline: true }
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
        signal,
        env: gitEnvironment(),
      }))
    }
    return { ok: true, stdout: typeof stdout === 'string' ? stdout : String(stdout ?? '') }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    const err = error as { code?: unknown }
    return { ok: false, code: typeof err.code === 'number' ? err.code : null }
  }
}

/**
 * 将 `git clean -n -d [-x]` 输出解析为确切受影响的条目。只接受 "Would remove <path>"
 * （末尾 "/" 标记目录）以及文档化的 "Would skip repository" 行。`-z` 引号路径或任何其他行
 * 都会使输出无法解析 => unknown（绝不产生部分计数）。
 */
export function parseCleanProof(stdout: unknown): ProofResult {
  const entries = []
  for (const line of String(stdout).split(/\r?\n/)) {
    if (line.trim() === '') continue
    if (line.startsWith('Would skip repository ')) continue
    if (!line.startsWith('Would remove ')) return { state: 'unknown', reason: 'git-clean-unparseable' }
    const raw = line.slice('Would remove '.length)
    if (raw.startsWith('"') || raw.includes('\u0000') || raw.includes('\uFFFD')) {
      return { state: 'unknown', reason: 'git-clean-unparseable' }
    }
    entries.push({ path: raw.replace(/\/+$/, ''), isDirectory: /\/$/.test(raw) })
  }
  return { state: 'known', entries }
}

/** 探测在 `cwd` 中真实 `git clean -d [-x]` 会移除什么（始终是试运行）。 */
export async function proveClean({
  cwd,
  ignored = false,
  deadlineAt,
  signal,
  run,
}: {
  cwd?: string
  ignored?: boolean
  deadlineAt?: number
  signal?: AbortSignal
  run?: GitRun
} = {}): Promise<ProofResult> {
  const argv = ['-C', cwd as string, 'clean', '-n', '-d']
  if (ignored === true) argv.push('-x')
  const result = await probe(argv, { deadlineAt, signal, run })
  if (!result.ok) return { state: 'unknown', reason: result.deadline ? 'deadline' : 'git-clean-failed' }
  return parseCleanProof(result.stdout)
}

/**
 * 将 `git status --porcelain -uno -- <paths>` 解析为受影响路径。Porcelain v1：
 * "XY <path>"，重命名 "R  old -> new"（两侧都受影响）。C 引号路径与无法表示的名称
 * 一律拒绝（unknown），绝不静默解码。
 */
export function parseRestoreProof(stdout: unknown): ProofResult {
  const paths = []
  for (const line of String(stdout).split(/\r?\n/)) {
    if (line.trim() === '') continue
    if (line.length < 4 || line.includes('"') || line.includes('\u0000') || line.includes('\uFFFD')) {
      return { state: 'unknown', reason: 'git-restore-unparseable' }
    }
    const body = line.slice(3)
    const arrow = body.indexOf(' -> ')
    if (arrow >= 0) paths.push(body.slice(0, arrow), body.slice(arrow + 4))
    else paths.push(body)
  }
  return { state: 'known', paths }
}

/**
 * 探测在 `cwd` 中真实 `git restore -- <paths>` / `git checkout -- <paths>` 会覆盖什么。
 * `git restore` 的位置操作数是 pathspec（tree-ish 只能通过 `--source` 提供），因此不需要 `--`
 * 分隔符；`git checkout` 的操作数可能是一个分支，因此只有显式的 `--` 才能使其可证明。
 * 含糊性判定由调用方负责：提供的 `paths` 已是解析后的 pathspec 集合。
 */
export async function proveRestore({
  cwd,
  paths,
  deadlineAt,
  signal,
  run,
}: {
  cwd?: string
  paths?: string[]
  deadlineAt?: number
  signal?: AbortSignal
  run?: GitRun
} = {}): Promise<ProofResult> {
  if (!Array.isArray(paths) || paths.length === 0) return { state: 'known', paths: [] }
  const result = await probe(['-C', cwd as string, 'status', '--porcelain', '-uno', '--', ...paths], {
    deadlineAt,
    signal,
    run,
  })
  if (!result.ok) return { state: 'unknown', reason: result.deadline ? 'deadline' : 'git-restore-failed' }
  return parseRestoreProof(result.stdout)
}

/**
 * worktree 移除判定。复用已校验的决策模块（已注册的链接 worktree、未锁定、非 detached HEAD、
 * 干净树、有界忽略计数）；其 `run` 注入被转发，使测试保持确定性。判定为
 * { kind: 'count' | 'deny' | 'unknown', ... }，所有失败都保持失败关闭。
 */
export async function proveWorktreeRemove({
  cwd,
  path: targetPath,
  deadlineAt,
  run,
}: { cwd?: string; path?: string; deadlineAt?: number; run?: GitRun } = {}): Promise<WorktreeVerdict> {
  // 决策模块用 deadlineAt 与其自身的净化环境约束每次探测；已过期的截止时间在不再启动 git 的情况下
  // 产生 `unknown`。
  return gitWorktreeRemoveDecision({ cwd, path: targetPath, deadlineAt, run })
}

/**
 * `git <subcommand> --abort` 的进行中状态标记（DSR-031 决定 8）：证明某个操作正在进行、
 * 且其 abort 会丢弃未提交工作区变更的 Git 目录条目。`rebase-merge`/`rebase-apply` 是目录；
 * 三个 `*_HEAD` 文件是排序器状态文件。
 */
const ABORT_STATE_MARKERS = Object.freeze([
  Object.freeze({ name: 'rebase-merge', kind: 'directory' }),
  Object.freeze({ name: 'rebase-apply', kind: 'directory' }),
  Object.freeze({ name: 'MERGE_HEAD', kind: 'file' }),
  Object.freeze({ name: 'CHERRY_PICK_HEAD', kind: 'file' }),
  Object.freeze({ name: 'REVERT_HEAD', kind: 'file' }),
])

/**
 * 证明 `cwd` 中是否有可中止的 Git 操作正在进行。
 *
 * 只读：一次 `git -C <cwd> rev-parse --absolute-git-dir`，以及仅用 lstat 对该目录下标记条目
 * 做存在性检查。不写入任何内容，不打印仓库内容，探测绝不运行被分析的命令。
 *
 * 结果形状（调用方必须把 `state: 'unknown'` 映射为有意为之的 unknown，绝不映射为检查故障 —— D1）：
 * - `{ state: 'known', inProgress: true, markers, gitDir }`  证明进行中状态；
 * - `{ state: 'known', inProgress: false, gitDir }`          证明不存在；
 * - `{ state: 'unknown', reason }`                           探测无法得出结论。
 *
 * `consume`（共享证据预算）可选；每次标记 lstat 消耗一个单位。共享截止时间约束 git 调用与
 * 标记检查；取消会重新抛出。
 */
export async function proveAbortState({
  cwd,
  deadlineAt,
  signal,
  run,
  consume,
}: {
  cwd?: string
  deadlineAt?: number
  signal?: AbortSignal
  run?: GitRun
  consume?: () => boolean
} = {}): Promise<ProofResult> {
  if (typeof cwd !== 'string' || cwd === '') return { state: 'unknown', reason: 'git-cwd-unresolved' }
  if (signal?.aborted) throw signal.reason ?? new Error('guardrails: evidence cancelled')
  const directory = await probe(['-C', cwd, 'rev-parse', '--absolute-git-dir'], { deadlineAt, signal, run })
  if (!directory.ok) return { state: 'unknown', reason: directory.deadline ? 'deadline' : 'git-dir-unresolved' }
  const gitDir = String(directory.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '')
  // NUL 或替换字符无法可靠指向真实目录：保持 unknown，而不是探测一个被破坏的路径。
  if (!gitDir || gitDir.includes('\u0000') || gitDir.includes('\uFFFD')) {
    return { state: 'unknown', reason: 'git-dir-unresolved' }
  }
  const markers = []
  for (const marker of ABORT_STATE_MARKERS) {
    if (signal?.aborted) throw signal.reason ?? new Error('guardrails: evidence cancelled')
    if (Number.isFinite(deadlineAt) && Date.now() > (deadlineAt as number))
      return { state: 'unknown', reason: 'deadline' }
    if (typeof consume === 'function' && !consume()) return { state: 'unknown', reason: 'budget' }
    let info
    try {
      info = await fs.lstat(path.join(gitDir, marker.name))
    } catch (error) {
      const err = error as { code?: unknown }
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue // 已证明不存在
      return { state: 'unknown', reason: 'abort-state-unreadable' }
    }
    if (marker.kind === 'directory' ? info.isDirectory() : info.isFile()) markers.push(marker.name)
  }
  return { state: 'known', inProgress: markers.length > 0, markers, gitDir }
}
