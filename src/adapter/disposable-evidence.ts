// disposable-evidence — 白名单命中的条件性归属/可重建证据。
//
// 纯核心匹配器（`classifyDisposable`）只回答“这个路径形状看起来像已知的构建/缓存产物吗？”。
// 形状匹配并非证明。本适配器在豁免可减少删除计数之前补上缺失的证据：
//   - 产物必须被包含在可信项目边界与项目根之间，位于归档/依赖域之外，且到达时未发生链接逃逸；
//   - 它不能是 Git 跟踪的索引条目，且其 Git 状态必须可证明；
//   - 对从源码重建的规则，配对的源码/配置必须存在并能证明之（Python => 配对的 .py；
//     Maven => 标准 .java 源码；TS => 一个推导出恰好此 build-info 路径的有界本地 tsconfig.json）。
//
// 边界：仅只读的元数据/源码规范性检查。本模块绝不执行项目构建器、编译器、Git 钩子、过滤器、
// 插件或运行时导入，绝不读取凭据，绝不返回文件内容。未经证明的证据 => { eligible: false }，
// 使调用方按普通文件计数。耗尽的预算或截止时间绝不产生豁免。意外的编程错误会向上暴露；
// 它们不会被静默转换为豁免。

import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { EXCLUDED_DISPOSABLE_SEGMENTS } from '../core/disposable.js'
import type { DisposableAdapter } from './evidence/types.js'

const runFile = promisify(execFile)

// 归档/依赖域路径段永不作为豁免域（大小写不敏感匹配）。名单以 core 的
// EXCLUDED_DISPOSABLE_SEGMENTS 为唯一权威，此处复用同一冻结列表，避免两处定义漂移。

const GIT_TIMEOUT_MS = 2_000
const GIT_MAX_BUFFER = 1 << 20 // 1 MiB of NUL-separated tracked paths
const MAX_GIT_ANCESTORS = 256 // depth cap for the ancestor `.git` search to filesystem root
const MAX_TS_CONFIG_ANCESTORS = 64
const MAX_SOURCE_BYTES = 64 * 1024 // bounded config/source existence reads are just lstat; keep a cap for content reads

const isWindows = process.platform === 'win32'

/** 针对一个项目根的一次 Git 资格观察。 */
interface GitEligibility {
  kind: 'non-git' | 'tracked-set' | 'unknown'
  tracked?: Set<string>
  reason?: string
  top?: string
}
/** 祖先 `.git` 搜索的结果。 */
type GitMeta = { kind: 'found'; path: string; dir: string } | { kind: 'absent' } | { kind: 'unknown'; reason: string }
/** 布尔/字符串选项推导辅助函数的哨兵。 */
type OptionValue<T> = T | 'invalid' | undefined

function errorField(error: unknown, key: 'code' | 'message'): unknown {
  return (error as Record<string, unknown> | null | undefined)?.[key]
}

/** 仅在 Windows 上折叠大小写，匹配 NTFS 语义；POSIX 保持精确。 */
function foldSeg(value: unknown): string {
  return isWindows ? String(value).toLowerCase() : String(value)
}

// 排除的归档/依赖词在每个平台上都按大小写不敏感匹配（纯核心也如此），
// 独立于操作系统的路径大小写语义。
const EXCLUDED_SET = new Set((EXCLUDED_DISPOSABLE_SEGMENTS as unknown[]).map((seg) => String(seg).toLowerCase()))

/** 归一化为本地绝对形式以用于比较。 */
function normalizeAbs(value: string): string {
  return path.resolve(value)
}

/** 仅在 Windows 上用于 Git 索引资格的键形式：折叠大小写的绝对路径。
 * 计数侧的去重必须保持大小写敏感；这只是 VCS 比较。 */
function trackedKey(value: string): string {
  const abs = path.resolve(value)
  return isWindows ? abs.toLowerCase() : abs
}

/**
 * 当 `child` 为 `parent` 或位于 `parent` 内部时为 true，使用保守、大小写敏感的精确路径段前缀
 * 比较（分隔符已归一化）。我们绝不能使用 `path.win32.relative`，它在 Windows 上折叠大小写：
 * 在支持区分大小写目录的 NTFS 上，`C:\repo` 与 `C:\REPO` 可能是不同目录，因此折叠大小写的
 * 包含检查可能错误地把豁免授予外部项目。此检查用于授予侧（边界/根包含）；任何大小写或拼写
 * 不匹配都直接得到“不包含” => 普通计数。（Git 索引比较仍在 Windows 上折叠大小写，因为它只会
 * 撤销资格。）
 */
function isWithin(parent: string, child: string): boolean {
  const norm = (value: string): string => {
    let p = String(value).replace(/\\/g, '/')
    // 折叠重复分隔符与结尾斜杠，保留盘符根前缀不变。
    p = p.replace(/\/{2,}/g, '/')
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1)
    return p
  }
  const p = norm(normalizeAbs(parent))
  const c = norm(normalizeAbs(child))
  if (c === p) return true
  // 根（"/" 或 "C:/"）已以 '/' 结尾，因此防止缺少分隔符。
  const withSep = p.endsWith('/') ? p : p + '/'
  return c.startsWith(withSep)
}

/** 将本地路径拆分为非空路径段。 */
function segmentsOf(value: string): string[] {
  return String(value).split(/[\\/]/).filter(Boolean)
}

/**
 * 当任一路径段是排除的归档/依赖域时为 true。所有平台上匹配都不区分大小写。注意：调用方只传入
 * 产物前缀（相对 projectRoot），使诸如 `.../target/classes/com/vendor/Foo.class` 的合法 Java
 * 包路径段按其真实输出布局判定，而不是按无关的边界路径。`excludedWordsInSegments` 是共享谓词。
 */
function segmentsIncludeExcluded(relativePath: string): boolean {
  return segmentsOf(relativePath).some((seg) => EXCLUDED_SET.has(seg.toLowerCase()))
}

/**
 * 对排除域检查，只返回产物在其规则特定规范输出锚点之前的开头路径段。更深的段可能是合法的
 * 包/模块名（例如 target/classes 内字面名为 `vendor`/`backup` 的 Java 包），不得被禁止。
 * 当没有锚点适用时，检查整个相对路径。
 */
function leadingSegmentsForRule(ruleId: string, relativePath: string): string {
  const segs = segmentsOf(relativePath)
  const lower = segs.map((seg) => seg.toLowerCase())
  let anchor = -1
  if (ruleId === 'py-pyc-file') {
    // __pycache__/<file>.pyc —— 锚定在末尾的 __pycache__ 目录。
    if (segs.length >= 2) anchor = segs.length - 2
  } else if (ruleId === 'maven-class-file') {
    // target/{classes|test-classes}/... —— 锚定在 `target`。
    const t = lower.indexOf('target')
    if (t >= 0) anchor = t
  } else if (ruleId === 'pytest-cache-file') {
    const p = lower.indexOf('.pytest_cache')
    if (p >= 0) anchor = p
  } else if (ruleId === 'mypy-cache-file') {
    const m = lower.indexOf('.mypy_cache')
    if (m >= 0) anchor = m
  }
  // TS build-info 和其他一切：无锚点 => 检查整个路径。
  const leading = anchor >= 0 ? segs.slice(0, anchor) : segs
  return leading.join('/')
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new Error('guardrails: evidence check cancelled')
}

/**
 * 解析真实路径并断言它保持在 `root` 内，不随符号链接逃逸。
 * 返回真实路径；当路径逃逸/无法解析时返回 null。
 */
async function realWithin(root: string, target: string, signal: AbortSignal | undefined): Promise<string | null> {
  assertNotAborted(signal)
  let realRoot: string
  let realTarget: string
  try {
    realRoot = await fs.realpath(root)
    realTarget = await fs.realpath(target)
  } catch {
    return null
  }
  return isWithin(realRoot, realTarget) ? realTarget : null
}

/** lstat；ENOENT/ENOTDIR（不存在）时返回 null，否则抛出。 */
async function lstatOrNull(target: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | null> {
  try {
    return await fs.lstat(target)
  } catch (error) {
    const code = errorField(error, 'code')
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

/** 仅对存在的常规、非符号链接文件为 true。 */
async function isRegularFile(target: string): Promise<boolean> {
  const info = await lstatOrNull(target)
  return Boolean(info && info.isFile() && !info.isSymbolicLink())
}

/** evidence 工厂接受的选项（供 evidence 编排器使用的缝隙）。 */
interface EvidenceOptions {
  boundary?: unknown
  signal?: AbortSignal
  deadlineAt?: number
  consume?: () => boolean
}

export function createDisposableEvidence({
  boundary,
  signal,
  deadlineAt,
  consume,
}: EvidenceOptions = {}): DisposableAdapter {
  if (typeof boundary !== 'string' || !path.isAbsolute(boundary)) {
    throw new TypeError('guardrails: evidence boundary must be an absolute path')
  }
  if (typeof consume !== 'function') {
    throw new TypeError('guardrails: evidence consume() budget hook is required')
  }
  const boundaryAbs = normalizeAbs(boundary)
  const consumeFn = consume

  // 每个计划的缓存：绝不逐文件启动 Git / 重读配置。
  const gitCache = new Map<string, GitEligibility>() // projectRoot -> 资格
  const tsConfigCache = new Map<string, string | null>() // configDir|file -> 推导结果

  const atDeadline = (): boolean => typeof deadlineAt === 'number' && Date.now() > deadlineAt

  /** 预留一个预算单位；耗尽时返回 false（不得豁免）。抛出的 consume() 是编程错误，
   * 必须向上暴露，绝不能被吞成“无预算”。 */
  function reserve(): boolean {
    if (atDeadline()) return false
    return consumeFn() === true
  }

  // --- Git 跟踪证据 ------------------------------------------------
  // 净化后的环境，使 GIT_* 路径/worktree 覆盖不能改写我们要检查的仓库。
  // 绝不打印环境或配置。
  function gitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const key of Object.keys(env)) {
      if (key.startsWith('GIT_')) delete env[key]
    }
    env.GIT_OPTIONAL_LOCKS = '0'
    env.GIT_TERMINAL_PROMPT = '0'
    env.GIT_NO_LAZY_FETCH = '1'
    // 对元数据查询绝不运行项目钩子/过滤器。
    env.GIT_ATTR_NOSYSTEM = '1'
    // 把 pathspec 参数当作字面量（绝不当 glob），使包含 `*`、`?` 或 `[...]` 的项目子路径
    // 无法扩大/缩小 ls-files 结果。
    env.GIT_LITERAL_PATHSPECS = '1'
    return env
  }

  /** 根据剩余计划截止时间重新计算逐调用 git 超时。 */
  function gitTimeoutRemaining(): number {
    const remaining = typeof deadlineAt === 'number' ? deadlineAt - Date.now() : GIT_TIMEOUT_MS
    return Math.max(1, Math.min(GIT_TIMEOUT_MS, remaining))
  }

  /**
   * 从 `start` 向上搜索直到文件系统根，找到最近的已存在 `.git`（目录或文件）。monorepo 子项目
   * 或 fixture 可能被其 VCS 根位于项目边界之外的父仓库跟踪，因此搜索不得在边界处停止。只有
   * 到达文件系统根且未找到 `.git` 的完整遍历才证明是非 Git 项目；深度上限、权限错误或预算
   * 耗尽都是 `unknown`（普通计数），绝不是 `absent`。
   */
  async function findGitMetadata(start: string): Promise<GitMeta> {
    let dir = normalizeAbs(start)
    for (let depth = 0; depth < MAX_GIT_ANCESTORS; depth += 1) {
      if (!reserve()) return { kind: 'unknown', reason: 'budget' }
      const candidate = path.join(dir, '.git')
      let info
      try {
        info = await lstatOrNull(candidate)
      } catch {
        // 探测祖先时的权限/IO 含糊：无法证明非 Git。
        return { kind: 'unknown', reason: 'git-probe-error' }
      }
      if (info) return { kind: 'found', path: candidate, dir }
      const parent = path.dirname(dir)
      if (parent === dir) return { kind: 'absent' } // 到达 FS 根：完整搜索
      dir = parent
    }
    // 在文件系统根之前到达深度上限：不是完整搜索。
    return { kind: 'unknown', reason: 'git-depth-cap' }
  }

  /**
   * 加载 `projectRoot` 最近 Git 根的已跟踪文件集。
   * 返回 { kind:'non-git' } | { kind:'tracked-set', tracked:Set(realpath) } |
   * { kind:'unknown', reason }。未知/不可读/含糊的情况不得豁免。
   */
  async function trackedSetFor(projectRoot: string): Promise<GitEligibility> {
    const key = normalizeAbs(projectRoot)
    const cached = gitCache.get(key)
    if (cached) return cached
    const result = await computeTracked(key)
    gitCache.set(key, result)
    return result
  }

  async function computeTracked(projectRoot: string): Promise<GitEligibility> {
    const meta = await findGitMetadata(projectRoot)
    if (meta.kind === 'unknown') return meta
    if (meta.kind === 'absent') return { kind: 'non-git' }
    if (!reserve()) return { kind: 'unknown', reason: 'budget' }

    const timeout = gitTimeoutRemaining()
    let top: string
    try {
      const { stdout } = await runFile('git', ['-C', projectRoot, 'rev-parse', '--show-toplevel'], {
        shell: false,
        windowsHide: true,
        timeout,
        maxBuffer: 32768,
        signal,
        env: gitEnv(),
      })
      top = stdout.trim()
    } catch {
      // 不可用 / 不可读 / 不是真实仓库 => unknown，而非 "non-git"。
      return { kind: 'unknown', reason: 'git-toplevel-unavailable' }
    }
    const topRaw = top ? normalizeAbs(top) : null
    if (!topRaw) {
      return { kind: 'unknown', reason: 'git-toplevel-ambiguous' }
    }
    // 通过 realpath 规范化两侧，使 Windows 8.3 短名（例如来自 os.tmpdir()）与 git 报告的
    // 长名比较相等。
    let topAbs: string
    let rootReal: string
    try {
      topAbs = await fs.realpath(topRaw)
      rootReal = await fs.realpath(projectRoot)
    } catch {
      return { kind: 'unknown', reason: 'git-path-canonicalize-failed' }
    }
    // VCS 顶层可能位于项目边界之外（monorepo 子项目、嵌套在父仓库中的 fixture）。我们只要求它是
    // 项目根的真实祖先（或等于项目根），使跟踪条目可针对真实仓库根映射为绝对路径。顶层若不是
    // 项目的祖先，意味着仓库身份含糊 -> 普通计数。
    if (!isWithin(topAbs, rootReal)) {
      return { kind: 'unknown', reason: 'git-toplevel-not-ancestor' }
    }
    if (!reserve()) return { kind: 'unknown', reason: 'budget' }
    // 将跟踪列表限定到项目子树（有界，而非整个仓库）。
    const relProject = path.relative(topAbs, rootReal)
    const pathspec = relProject === '' ? '.' : relProject
    let list: string
    try {
      const { stdout } = await runFile(
        'git',
        ['--literal-pathspecs', '-C', topAbs, 'ls-files', '-z', '--cached', '--recurse-submodules', '--', pathspec],
        {
          shell: false,
          windowsHide: true,
          timeout: gitTimeoutRemaining(),
          maxBuffer: GIT_MAX_BUFFER,
          signal,
          env: gitEnv(),
        },
      )
      list = stdout
    } catch {
      return { kind: 'unknown', reason: 'git-tracked-unavailable' }
    }
    const tracked = new Set<string>()
    let truncated = false
    if (list.length >= GIT_MAX_BUFFER) truncated = true // output capped: cannot prove untracked
    for (const entry of list.split('\u0000')) {
      if (!entry) continue
      // ls-files 路径相对于仓库顶层。仅为了 VCS 资格比较存储折叠大小写的 Windows 绝对路径
      // （NTFS 不区分大小写，索引拼写可能与磁盘上的大小写不同）；计数侧去重保持大小写敏感。
      // POSIX 路径按原样存储。
      const abs = path.resolve(topAbs, entry)
      tracked.add(isWindows ? abs.toLowerCase() : abs)
    }
    if (truncated) return { kind: 'unknown', reason: 'git-tracked-truncated' }
    return { kind: 'tracked-set', tracked, top: topAbs }
  }

  // --- 规则特定源码证据 ---------------------------------------

  /**
   * 确认 `candidate` 是位于 `projectRoot` 内部、且没有逃出项目的符号链接祖先的真实常规文件：
   * 从 projectRoot 向下到文件父目录的每个路径组件都做 lstat（必须是真实目录而非链接），最终
   * realpath 必须仍在项目内。每次 IO 预留一个预算单位。这防止仅对叶子做 lstat 就接受
   * src/main/java -> 外部符号链接。
   */
  async function safeSourceFile(
    candidate: string,
    projectRoot: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    assertNotAborted(signal)
    const rootAbs = normalizeAbs(projectRoot)
    const candidateAbs = normalizeAbs(candidate)
    if (!isWithin(rootAbs, candidateAbs)) return false
    if (!reserve()) return false
    let info
    try {
      info = await lstatOrNull(candidateAbs)
    } catch {
      return false
    }
    if (!info || !info.isFile() || info.isSymbolicLink()) return false
    // 遍历从 projectRoot 向下到父目录的每个祖先目录，拒绝链接。
    const relDir = path.relative(rootAbs, path.dirname(candidateAbs))
    const parts = relDir === '' ? [] : relDir.split(path.sep).filter(Boolean)
    let current = rootAbs
    for (const part of parts) {
      current = path.join(current, part)
      if (!reserve()) return false
      let dirInfo
      try {
        dirInfo = await lstatOrNull(current)
      } catch {
        return false
      }
      if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return false
    }
    // 最终真实路径证明：没有任何组件通过链接逃出项目。
    const real = await realWithin(rootAbs, candidateAbs, signal)
    return real !== null
  }

  /** Python：<dir>/__pycache__/<stem>.<cpython-ver>[.opt-N].pyc => <dir>/<stem>.py */
  async function pySourceEvidence(
    absolute: string,
    projectRoot: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const base = path.basename(absolute)
    if (!base.endsWith('.pyc')) return false
    let stem = base.slice(0, -'.pyc'.length)
    // 去掉可选的结尾 .opt-N（PEP 488）。
    stem = stem.replace(/\.opt-[12]$/, '')
    // 去掉结尾的 .cpython-<ver> 标签。
    const tagIndex = stem.lastIndexOf('.')
    if (tagIndex <= 0) return false
    const tag = stem.slice(tagIndex + 1)
    if (!/^cpython-\d{2,3}$/.test(tag)) return false
    stem = stem.slice(0, tagIndex)
    if (!stem) return false
    // 配对源码位于 SOURCE 目录旁边，即 __pycache__ 的父目录（PEP 3147）。若产物不在
    // __pycache__ 目录下，则回退到其自身目录。
    const parentDir = path.dirname(absolute)
    const sourceDir = path.basename(parentDir) === '__pycache__' ? path.dirname(parentDir) : parentDir
    return safeSourceFile(path.join(sourceDir, stem + '.py'), projectRoot, signal)
  }

  /**
   * Maven：target/{classes|test-classes}/<pkg path>/<Name>[$Inner...].class =>
   * <projectRoot>/src/{main|test}/java/<pkg path>/<Outer>.java。嵌套 `$` 类映射到外部类源码。
   * 桶是严格的：classes->src/main/java，test-classes->src/test/java（不交叉查找）。
   * 支持默认包（parts.length===3，例如 target/classes/App.class）。
   */
  async function mavenSourceEvidence(
    absolute: string,
    projectRoot: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const rel = path.relative(normalizeAbs(projectRoot), normalizeAbs(absolute))
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false
    const parts = rel.split(path.sep)
    if (parts.length < 3) return false // target / (classes|test-classes) / <Name.class> 是最少
    if (foldSeg(parts[0]) !== 'target') return false
    const bucket = foldSeg(parts[1])
    if (bucket !== 'classes' && bucket !== 'test-classes') return false
    const pkgDirs = parts.slice(2, -1)
    let simple = parts[parts.length - 1]
    if (!simple.endsWith('.class')) return false
    simple = simple.slice(0, -'.class'.length)
    // 嵌套类：Outer$Inner -> Outer。
    const dollar = simple.indexOf('$')
    if (dollar >= 0) simple = simple.slice(0, dollar)
    if (!simple) return false
    const sourcesRoot = bucket === 'test-classes' ? path.join('src', 'test', 'java') : path.join('src', 'main', 'java')
    const candidate = path.join(normalizeAbs(projectRoot), sourcesRoot, ...pkgDirs, simple + '.java')
    return safeSourceFile(candidate, projectRoot, signal)
  }

  /**
   * 对 tsconfig.json 的有界严格 JSON 读取。通过已打开的句柄读取，带固定 64 KiB + 1 字节上限
   * （使打开后增长的文件也无法无界读取——我们绝不 stat 后再 readFile）。拒绝注释/尾逗号
   * （严格 JSON）、extends/references 以及字符串替换。非常规/符号链接/超限读取返回 null
   * （不支持 => 普通计数）。每次 IO 预留一个预算单位。
   */
  async function readTsConfig(
    target: string,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown> | null> {
    assertNotAborted(signal)
    if (!reserve()) return null
    let handle
    let raw: string
    try {
      handle = await fs.open(target, 'r')
      const buffer = Buffer.alloc(MAX_SOURCE_BYTES + 1)
      const { bytesRead } = await handle.read(buffer, 0, MAX_SOURCE_BYTES + 1, 0)
      if (bytesRead > MAX_SOURCE_BYTES) return null // 增长超过固定上限：不支持
      raw = buffer.toString('utf8', 0, bytesRead)
    } catch {
      return null
    } finally {
      if (handle) {
        try {
          await handle.close()
        } catch {
          /* 已关闭 */
        }
      }
    }
    let data: unknown
    try {
      data = JSON.parse(raw) // 严格 JSON：拒绝注释/尾逗号
    } catch {
      return null
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return null
    const record = data as Record<string, unknown>
    if ('extends' in record || 'references' in record) return null
    const opts = record.compilerOptions
    if (opts !== undefined) {
      if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) return null
      if ('extends' in (opts as Record<string, unknown>)) return null
      for (const value of Object.values(opts as Record<string, unknown>)) {
        if (typeof value === 'string' && value.includes('${')) return null
      }
    }
    return record
  }

  /**
   * 计算已解析 tsconfig 会输出的 tsbuildinfo 路径；若无法确定推导则返回 null。遵循文档化的公式：
   *   - 设置了 outFile：<outFile dir>/<outFile stem>.tsbuildinfo
   *   - 否则：<outDir || configDir>/<config basename>.tsbuildinfo
   *   - 显式 tsBuildInfoFile 覆盖以上两者（路径相对于配置目录）。
   * 选项值必须具有文档化的确切类型；存在但类型错误的键会被拒绝（返回 null），而不是静默视为省略。
   *
   * 公式（依据 https://www.typescriptlang.org/tsconfig/tsBuildInfoFile.html）：
   *   1. 显式 tsBuildInfoFile  -> resolve（相对于配置目录）
   *   2. 设置了 outFile               -> <outFile>.tsbuildinfo（追加，保留扩展名）
   *   3. 同时设置 rootDir 与 outDir    -> <outDir>/<从 rootDir 到 configDir 的相对路径>/<config 名>.tsbuildinfo
   *                                   例如 rootDir=src, outDir=dest, config=./tsconfig.json =>
   *                                   相对(src -> .) = '..' => dest/../tsconfig.tsbuildinfo
   *                                   = ./tsconfig.tsbuildinfo（不在 dest 内）
   *   4. 仅 outDir                   -> <outDir>/<config 名>.tsbuildinfo
   *   5. 其他情况                     -> <configDir>/<config 名>.tsbuildinfo
   */
  function deriveTsBuildInfoPath(
    configDir: string,
    configName: string,
    data: Record<string, unknown> | null,
  ): string | null {
    const opts = (data && (data.compilerOptions as Record<string, unknown> | undefined)) || {}
    // 对影响推导的选项做严格类型校验。
    const asBool = (v: unknown): OptionValue<boolean> => {
      if (v === undefined) return undefined
      return typeof v === 'boolean' ? v : 'invalid'
    }
    const asStr = (v: unknown): OptionValue<string> => {
      if (v === undefined) return undefined
      if (typeof v !== 'string' || v === '') return 'invalid'
      if (v.includes('${')) return 'invalid'
      return v
    }
    const incremental = asBool(opts.incremental)
    const composite = asBool(opts.composite)
    const tsBuildInfoFile = asStr(opts.tsBuildInfoFile)
    const outFile = asStr(opts.outFile)
    const outDir = asStr(opts.outDir)
    const rootDir = asStr(opts.rootDir)
    if (
      incremental === 'invalid' ||
      composite === 'invalid' ||
      tsBuildInfoFile === 'invalid' ||
      outFile === 'invalid' ||
      outDir === 'invalid' ||
      rootDir === 'invalid'
    ) {
      return null
    }
    if (incremental !== true && composite !== true) return null

    const configAbs = normalizeAbs(configDir)
    const base = path.basename(configName).replace(/\.json$/i, '') || 'tsconfig'

    // 1. 显式路径（相对于配置目录）始终优先。
    if (typeof tsBuildInfoFile === 'string') {
      return normalizeAbs(path.resolve(configAbs, tsBuildInfoFile))
    }
    // 2. 有 outFile 但没有显式 tsBuildInfoFile：默认产物名在官方文档中含糊
    //    （<outFile>.tsbuildinfo 简写 vs TS 3.4 示例 foo.js -> foo.tsbuildinfo 去掉扩展名）。
    //    我们刻意不猜测：返回 null，使该文件按普通计数。显式 tsBuildInfoFile（上文已处理）仍受支持。
    if (typeof outFile === 'string') {
      return null
    }
    // 3./4. 存在 outDir。
    if (typeof outDir === 'string') {
      const outAbs = normalizeAbs(path.resolve(configAbs, outDir))
      if (typeof rootDir === 'string') {
        // <outDir>/<从 rootDir 到配置目录的相对路径>/<config 名>.tsbuildinfo
        const rootAbs = normalizeAbs(path.resolve(configAbs, rootDir))
        const rel = path.relative(rootAbs, configAbs)
        return normalizeAbs(path.join(outAbs, rel, base + '.tsbuildinfo'))
      }
      return path.join(outAbs, base + '.tsbuildinfo')
    }
    // 5. 否则：与配置并排。
    return path.join(configAbs, base + '.tsbuildinfo')
  }

  /**
   * TS：找到一个有界本地 tsconfig.json，其推导结果等于该产物。我们检查产物祖先目录直到项目根
   * （含项目根本身）的 tsconfig.json。项目内其他任何位置的显式 tsBuildInfoFile 都保守地按普通
   * 计数处理。
   */
  async function tsEvidence(absolute: string, projectRoot: string, signal: AbortSignal | undefined): Promise<boolean> {
    if (!path.basename(absolute).endsWith('.tsbuildinfo')) return false
    const rootAbs = normalizeAbs(projectRoot)
    let dir = path.dirname(normalizeAbs(absolute))
    for (let depth = 0; depth < MAX_TS_CONFIG_ANCESTORS; depth += 1) {
      if (!isWithin(rootAbs, dir)) return false
      if (!reserve()) return false
      const configPath = path.join(dir, 'tsconfig.json')
      let derived: string | null
      if (tsConfigCache.has(configPath)) {
        derived = tsConfigCache.get(configPath) as string | null
      } else {
        const data = await readTsConfig(configPath, signal)
        derived = data ? deriveTsBuildInfoPath(dir, 'tsconfig.json', data) : null
        tsConfigCache.set(configPath, derived)
      }
      if (derived && foldSeg(derived) === foldSeg(normalizeAbs(absolute))) return true
      if (dir === rootAbs) return false
      const parent = path.dirname(dir)
      if (parent === dir) return false
      dir = parent
    }
    return false
  }

  // --- 校验（verify） ---------------------------------------------------------------

  const CACHE_STATE_RULES = new Set(['pytest-cache-file', 'mypy-cache-file'])

  async function verify({
    absolute,
    projectRoot,
    projectMarkers,
    ruleId,
  }: { absolute?: string; projectRoot?: string; projectMarkers?: string[]; ruleId?: string } = {}): Promise<{
    eligible: boolean
    reason?: string
  }> {
    // 意外的编程错误会向上暴露；它们绝不会被转换为豁免。
    return verifyInner({ absolute, projectRoot, projectMarkers, ruleId })
  }

  async function verifyInner({
    absolute,
    projectRoot,
    ruleId,
  }: {
    absolute?: string
    projectRoot?: string
    projectMarkers?: string[]
    ruleId?: string
  }): Promise<{ eligible: boolean; reason?: string }> {
    if (typeof absolute !== 'string' || typeof projectRoot !== 'string') {
      throw new TypeError('guardrails: evidence verify requires absolute and projectRoot')
    }
    if (typeof ruleId !== 'string' || ruleId.length === 0) {
      return { eligible: false, reason: 'unknown-rule' }
    }
    if (atDeadline() || !reserve()) return { eligible: false, reason: 'budget' }

    const rootAbs = normalizeAbs(projectRoot)
    const artifactAbs = normalizeAbs(absolute)
    // 包含：边界必须包含 projectRoot，projectRoot 必须包含产物。
    if (!isWithin(boundaryAbs, rootAbs)) return { eligible: false, reason: 'project-outside-boundary' }
    if (!isWithin(rootAbs, artifactAbs)) return { eligible: false, reason: 'artifact-outside-project' }

    // 归档/依赖域：(a) 从可信边界到项目根的路径本身不得位于排除域下；(b) 产物的开头路径段
    // （在其规范输出锚点之前）不得是排除域——但 target/classes 内更深的合法 Java 包名
    // （例如 com/vendor/Foo）不得被禁止。`leadingSegmentsForRule` 只产出要检查的前缀。
    const relFromRoot = path.relative(rootAbs, artifactAbs)
    if (segmentsIncludeExcluded(leadingSegmentsForRule(ruleId, relFromRoot))) {
      return { eligible: false, reason: 'excluded-domain' }
    }
    const relBoundaryToRoot = path.relative(boundaryAbs, rootAbs)
    if (segmentsIncludeExcluded(relBoundaryToRoot)) return { eligible: false, reason: 'excluded-boundary-domain' }

    // 产物必须是到达时未发生链接逃逸的真实常规文件。下面的规则计算使用词法 `artifactAbs`
    // （它已被包含）；真实路径只用于链接逃逸证明与 Git 索引比较。否则在 Windows 上，
    // 短（8.3）realpath 会破坏针对长 projectRoot 的 `path.relative`。
    const realArtifact = await realWithin(rootAbs, artifactAbs, signal)
    if (!realArtifact) return { eligible: false, reason: 'artifact-link-escape' }
    if (!(await isRegularFile(artifactAbs))) return { eligible: false, reason: 'artifact-not-regular' }

    // Git 跟踪：被跟踪或未知的 Git 状态绝不被豁免。比较词法路径与真实路径，二者都采用跟踪集
    // 在 Windows 上使用的同一折叠大小写键形式，使短/长名与索引大小写差异仍能匹配。
    // （其他地方的计数去重保持大小写敏感；这仅是 VCS 资格。）
    const git = await trackedSetFor(rootAbs)
    if (git.kind === 'unknown') return { eligible: false, reason: 'git-unknown' }
    if (
      git.kind === 'tracked-set' &&
      git.tracked &&
      (git.tracked.has(trackedKey(artifactAbs)) || git.tracked.has(trackedKey(realArtifact)))
    ) {
      return { eligible: false, reason: 'git-tracked' }
    }
    // 非 Git 项目仍可能在此被豁免；其归属证明就是下面的源码/配置证据
    // （一次完整的有界搜索未找到 Git 元数据）。

    let proven = false
    let reason: string | undefined
    switch (ruleId) {
      case 'py-pyc-file':
        proven = await pySourceEvidence(artifactAbs, rootAbs, signal)
        reason = proven ? undefined : 'py-source-missing'
        break
      case 'maven-class-file':
        proven = await mavenSourceEvidence(artifactAbs, rootAbs, signal)
        reason = proven ? undefined : 'java-source-missing'
        break
      case 'ts-buildinfo-file':
        proven = await tsEvidence(artifactAbs, rootAbs, signal)
        reason = proven ? undefined : 'ts-config-not-derivable'
        break
      default:
        if (CACHE_STATE_RULES.has(ruleId)) {
          // 狭窄的常规缓存状态已由纯匹配器校验；上面的项目/包含/跟踪检查是所需的额外证据。
          proven = true
        } else {
          proven = false
          reason = 'unsupported-rule'
        }
        break
    }
    if (!proven) return { eligible: false, reason }
    // 最终门禁：已证明的豁免仍要求剩余预算/截止时间。若计划截止时间已过或共享预算在校验中途
    // 耗尽，则不豁免（普通计数）。此复查发生在最后一次 IO 之后。
    if (atDeadline() || !reserve()) return { eligible: false, reason: 'budget' }
    return { eligible: true }
  }

  return { verify }
}
