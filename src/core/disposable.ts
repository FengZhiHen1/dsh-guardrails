// disposable — 保守地识别工具生成的构建产物与缓存文件（FILE），且绑定项目边界。
// 纯函数、同步：无文件系统 IO、无异步、不依赖文件内容。调用方（适配层）确认
// 项目根与可信边界，提供根处实际存在的标记文件名（NAMES），解析路径、拒绝
// 链接/挂载逃逸、保留受保护文件豁免，并证明源码/配置可再生成（见
// src/adapter/disposable-evidence.js）。本模块只回答：“对于声明了该标记的项目，
// 这个根相对路径形状是否匹配已知的常规产物位置，且是否避开了归档/依赖前缀？”
//
// 本模块以 FILE 粒度返回证据。只有普通文件才计入调用方的删除限额，因此仅目录
// 命中毫无用处，这里不产生这种结果：目录路径始终返回 { disposable: false }。
//
// 设计规则（见 docs/technical-details/批量删除白名单.md）：
// - 每条规则都把项目标记前置条件与常规文档化输出位置内的严格 FILE 形状配对。
//   不跳过任何子树。
// - 归档/依赖前缀不是豁免域：路径嵌套在 EXCLUDED_DISPOSABLE_SEGMENTS
//   （大小写不敏感）之一下面的命中一律拒绝。target/classes 或 target/test-classes
//   *内部*的合法 Java 包路径段不受该禁令约束（它们不是归档/前缀目录）。
//   build/dist 不被直接禁止，因为合法的 TS 产物可能位于其中。
// - Cargo 依赖产物本轮故意不自动豁免：若不执行或完整解释工具链，就无法把它们
//   归因到依赖来源，因此按普通文件计入。
// - 无法识别的形状返回 { disposable: false }。

/** 一个已识别为可清理的 FILE，以及命中它的规则。 */
export interface DisposableMatch {
  disposable: true
  ruleId: string
}
/** 未命中任何可清理文件规则的路径（目录形状也始终如此）。 */
export interface NotDisposable {
  disposable: false
}

/**
 * 适配层可在已确认的项目根收集的标记文件名。
 * 它们有两个用途：(a) 用于根发现的项目边界检测（使嵌套的 Rust/Cargo 项目不会
 * 继承外层项目的标记）；(b) 为下方文件规则把关，只有当标记确实意味着某产物时
 * 才生效。标记存在本身从不授予豁免——只有文件规则才授予。尤其是本轮 Cargo.toml
 * 不为任何规则把关（Cargo 产物正常计数）；它仅作为边界标记列出。Go/Gradle/PHP
 * 工具链故意不在其中。
 */
export const PROJECT_MARKERS: readonly string[] = Object.freeze([
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'tox.ini',
  'pytest.ini',
  'mypy.ini',
  '.mypy.ini',
  'pom.xml',
  'Cargo.toml',
  'tsconfig.json',
])

/**
 * 属于归档/依赖域、绝非豁免域的目录段名。比较时大小写不敏感。导出供证据适配层
 * 做边界/根前缀检查。不可变。
 */
export const EXCLUDED_DISPOSABLE_SEGMENTS: readonly string[] = Object.freeze([
  'backup',
  'backups',
  'archive',
  'archives',
  'snapshot',
  'snapshots',
  'node_modules',
  'vendor',
  'third_party',
  '.git',
])

const EXCLUDED_SET: Set<string> = new Set(EXCLUDED_DISPOSABLE_SEGMENTS)

// --- 辅助函数 ---------------------------------------------------------------

// 任何含 Python 源码的项目，CPython 都会把字节码写入 __pycache__/。
const PYTHON_MARKERS: readonly string[] = ['pyproject.toml', 'setup.py', 'setup.cfg', 'tox.ini']
// pytest 将跨运行状态持久化在 <rootdir>/.pytest_cache/v/cache/。
const PYTEST_MARKERS: readonly string[] = ['pyproject.toml', 'setup.py', 'setup.cfg', 'tox.ini', 'pytest.ini']
// mypy 将增量缓存存放在 <project root>/.mypy_cache/<pyver>/。
const MYPY_MARKERS: readonly string[] = ['mypy.ini', '.mypy.ini', 'setup.cfg', 'pyproject.toml']
// Maven 编译输出到 target/{classes,test-classes}（Super POM 默认值）。
const MAVEN_MARKERS: readonly string[] = ['pom.xml']
// TypeScript 增量状态（<config>.tsbuildinfo）由 tsconfig 驱动的构建生成，因此以
// tsconfig.json 是否存在作为门禁；.tsbuildinfo 后缀即文档化的产物。
const TS_MARKERS: readonly string[] = ['tsconfig.json']

const hasMarker = (set: Set<string>, names: readonly string[]): boolean => names.some((name) => set.has(name))

/** CPython 缓存标签，例如 cpython-312（PEP 3147）。 */
const CPythonTag = /^cpython-\d{2,3}$/
/** PEP 488 引入的优化级别后缀，例如 opt-1 / opt-2。 */
const OptTag = /^opt-[12]$/
/** 模块主干中使用的单个 Python 标识符段。 */
const PyIdent = /^[A-Za-z_][A-Za-z0-9_]*$/
/** Maven/DEX 风格的已编译类文件名。 */
const ClassName = /^[^./\\]+\.class$/
/** mypy 缓存叶子文件，<module>.data.json 或 <module>.meta.json。 */
const MypyJson = /\.(data|meta)\.json$/
/** TypeScript 增量构建信息文件名（默认 <config>.tsbuildinfo）。 */
const TsBuildInfo = /\.tsbuildinfo$/

/**
 * 将以 '/' 分隔的根相对路径拆分为路径段。
 * 当该值不是安全的相对路径时返回 null（为空、为绝对路径、含盘符/UNC 根，
 * 或含 `..` 逃逸段）。
 */
function segments(value: unknown): string[] | null {
  if (typeof value !== 'string' || value === '') return null
  if (value.includes('\0')) return null
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return null
  if (value.startsWith('\\\\')) return null
  const parts = value.split('/')
  if (parts.some((p) => p === '..')) return null
  const kept = parts.filter((p) => p !== '' && p !== '.')
  return kept.length ? kept : null
}

/**
 * 当 segs[0..limit-1] 中某个目录段是归档/依赖前缀时返回 true。`limit` 限制检查
 * 的前导段数量。对于 target/{classes,test-classes} 之下的 Java 包尾部，调用方传入
 * 更大的 start，以免包名被误禁。
 */
function hasExcludedPrefix(segs: string[], start: number, limit: number): boolean {
  for (let i = start; i < limit; i += 1) {
    if (EXCLUDED_SET.has(segs[i].toLowerCase())) return true
  }
  return false
}

const result = (ruleId: string): DisposableMatch => ({ disposable: true, ruleId })
const NONE: NotDisposable = Object.freeze({ disposable: false })

// --- 规则求值（仅文件） ------------------------------------------

/**
 * Python 字节码：__pycache__/<module stem>.cpython-<ver>[.opt-N].pyc。
 * 主干必须是严格的点分 Python 标识符（例如 `a.b`），绝不能含 shell/路径元字符。
 * 源码配对证据由适配层负责。
 */
function matchPyc(segs: string[], markers: Set<string>): DisposableMatch | null {
  if (segs.length < 2 || segs[segs.length - 2] !== '__pycache__') return null
  if (!hasMarker(markers, PYTHON_MARKERS)) return null
  const name = segs[segs.length - 1]
  const parts = name.split('.')
  // <stem> . cpython-<ver> [ . opt-N ] . pyc  => 至少 3 段。
  if (parts.length < 3) return null
  if (parts[parts.length - 1] !== 'pyc') return null
  let tagIndex = parts.length - 2
  if (OptTag.test(parts[tagIndex])) {
    tagIndex -= 1
    if (tagIndex < 1) return null
  }
  if (!CPythonTag.test(parts[tagIndex])) return null
  // 主干是缓存标签之前的全部内容；每个点分段都必须是严格的 Python 标识符
  //（不含 '-'、'+'、空格等）。
  const stemParts = parts.slice(0, tagIndex)
  if (stemParts.length === 0) return null
  if (!stemParts.every((p) => PyIdent.test(p))) return null
  return result('py-pyc-file')
}

/** <rootdir>/.pytest_cache/v/cache/ 下的 pytest 跨运行缓存状态文件。 */
function matchPytestCache(segs: string[], markers: Set<string>): DisposableMatch | null {
  if (segs.length !== 4) return null
  if (segs[0] !== '.pytest_cache' || segs[1] !== 'v' || segs[2] !== 'cache') return null
  if (!hasMarker(markers, PYTEST_MARKERS)) return null
  return ['nodeids', 'lastfailed', 'stepwise'].includes(segs[3]) ? result('pytest-cache-file') : null
}

/** mypy 增量缓存：.mypy_cache/<pyver>/.../<module>.{data,meta}.json */
function matchMypyCache(segs: string[], markers: Set<string>): DisposableMatch | null {
  if (segs.length < 3) return null
  if (segs[0] !== '.mypy_cache') return null
  if (!/^\d+\.\d+$/.test(segs[1])) return null
  if (!hasMarker(markers, MYPY_MARKERS)) return null
  return MypyJson.test(segs[segs.length - 1]) ? result('mypy-cache-file') : null
}

/**
 * Maven 已编译类：target/classes 或 target/test-classes 下任意深度的 .class 文件。
 * 锚点之下的 Java 包路径段即使拼出归档/前缀词也是合法的，因此排除检查从
 * target/<kind> 之后开始。源码配对证据（src/main/java|src/test/java）由适配层负责。
 */
function matchMavenClass(segs: string[], markers: Set<string>): DisposableMatch | null {
  if (segs.length < 3) return null
  if (segs[0] !== 'target') return null
  if (segs[1] !== 'classes' && segs[1] !== 'test-classes') return null
  if (!hasMarker(markers, MAVEN_MARKERS)) return null
  if (!ClassName.test(segs[segs.length - 1])) return null
  // 只有 target/ 之上的前缀才可能是归档/依赖域；target/classes 之下的包路径段不受
  // 禁令约束。
  if (hasExcludedPrefix(segs, 0, 1)) return null
  return result('maven-class-file')
}

/** TypeScript 增量构建信息：<name>.tsbuildinfo */
function matchTsBuildInfo(segs: string[], markers: Set<string>): DisposableMatch | null {
  if (!hasMarker(markers, TS_MARKERS)) return null
  return TsBuildInfo.test(segs[segs.length - 1]) ? result('ts-buildinfo-file') : null
}

const FILE_RULES: Array<(segs: string[], markers: Set<string>) => DisposableMatch | null> = [
  matchPyc,
  matchPytestCache,
  matchMypyCache,
  matchMavenClass,
  matchTsBuildInfo,
]

/**
 * 将单个根相对路径归类为已知的可清理构建/缓存 FILE。
 * 目录条目永不可清理（不计入限额）。
 *
 * @param input.relativePath  以 '/' 分隔，相对于已确认的项目根
 *   （无前导斜杠/盘符，不含 `..`）。
 * @param input.projectMarkers  已确认根处实际存在的精确标记文件名（NAMES）
 *   （例如 'pyproject.toml'、'tsconfig.json' 这类文件名）。
 * @param input.isDirectory  为 true 时始终返回 NONE（目录由调用方去重并单独报告，
 *   从不豁免）。
 */
export function classifyDisposable({
  relativePath,
  projectMarkers = [],
  isDirectory = false,
}: { relativePath?: unknown; projectMarkers?: unknown; isDirectory?: boolean } = {}): DisposableMatch | NotDisposable {
  const segs = segments(relativePath)
  if (!segs) return NONE
  if (isDirectory) return NONE

  const markers = new Set<string>(
    Array.isArray(projectMarkers) ? projectMarkers.filter((m): m is string => typeof m === 'string') : [],
  )

  // 对每条规则都做归档/依赖前缀守卫，唯独 target/classes 之下的 Java 包尾部例外
  //（由 matchMavenClass 自行处理）。未把归档名段放在目录位置的规则不受影响。
  const dirLimit = segs.length - 1
  const earlyExcluded = hasExcludedPrefix(segs, 0, dirLimit)

  for (const rule of FILE_RULES) {
    // Maven 自行复查前缀（仅 target/ 之上），因此即使 target/classes 之下的包路径段
    // 拼出前缀词，也允许继续。
    if (rule === matchMavenClass) {
      const matched = matchMavenClass(segs, markers)
      if (matched) return matched
      continue
    }
    if (earlyExcluded) continue
    const matched = rule(segs, markers)
    if (matched) return matched
  }
  return NONE
}
