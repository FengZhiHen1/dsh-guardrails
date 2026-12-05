// Shell 分析层的有界事实表：数据位置标注、glob 元数据、引号操作数元数据、
// parser-unknown 分类、状态变更命令集合与字面 `cd` 跟踪。
//
// 本模块的一切事实都只从类型化解析器输出推导。模块内不把被分析文本当作代码
// 读取、不执行任何内容，也不产出风险判定（判定只存在于单一策略决策点）。

// 参数为纯文本载荷的命令（需求 R-19 / 命令文本分析「有界事实提取」数据位置
// 标注）。其参数永不指向删除目标。
export const DATA_ALL_COMMANDS = new Set(['echo', 'printf', 'write', 'write-output', 'write-host'])

// 紧随其后的值为文本载荷的选项（message / pattern / title）。
export const DATA_VALUE_OPTIONS: Record<string, Set<string>> = {
  git: new Set(['-m', '--message']),
  grep: new Set(['-e', '--regexp']),
  egrep: new Set(['-e', '--regexp']),
  fgrep: new Set(['-e', '--regexp']),
  rg: new Set(['-e', '--regexp']),
  gh: new Set(['-t', '--title', '-b', '--body']),
}

/** 与 args 逐位对齐的布尔向量，标记数据位置。 */
export function computeDataArgs(
  name: unknown,
  args: unknown[],
  { powershell = false }: { powershell?: boolean } = {},
): boolean[] {
  const flags = new Array(args.length).fill(false)
  if (typeof name !== 'string') return flags
  const lower = name.toLowerCase()
  if (DATA_ALL_COMMANDS.has(lower)) return flags.fill(true)
  const options = DATA_VALUE_OPTIONS[lower]
  if (!options) return flags
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (typeof arg !== 'string') continue
    const key = powershell ? arg.toLowerCase() : arg
    if (options.has(key) && i + 1 < args.length) flags[i + 1] = true
  }
  return flags
}

/**
 * 与 args 逐位对齐的布尔向量，标记 glob 模式值。
 * POSIX：根据单词事实置位（POSIX shell 中只有未加引号的 glob 元字符会展开；
 * 加引号的 glob 是字面数据，保持 false）。
 * PowerShell：路径参数会展开通配符，因此任何包含 `*`、`?` 或 `[` 的字面值都
 * 标记（对字面方括号取保守处理）。
 */
export function computePatterns(
  args: unknown[],
  words: unknown,
  { powershell = false }: { powershell?: boolean } = {},
): boolean[] {
  const flags = new Array(args.length).fill(false)
  if (powershell) {
    for (let i = 0; i < args.length; i += 1) {
      const value = args[i]
      if (typeof value === 'string' && /[*?[]/.test(value)) flags[i] = true
    }
    return flags
  }
  if (Array.isArray(words)) {
    for (let i = 0; i < words.length && i < flags.length; i += 1) {
      if (words[i]?.glob) flags[i] = true
    }
  }
  return flags
}

/**
 * 与 args 逐位对齐的布尔向量，标记以 `-` 或 `~` 开头的引号操作数单词：在 POSIX
 * shell 中，引号单词是字面值，绝不是选项标志，也绝不做波浪号展开。仅对 POSIX
 * 来源可用——PowerShell 辅助输出不携带参数/字面来源信息（已记录的局限）。
 */
export function computeLiteralOperands(words: unknown): boolean[] | undefined {
  if (!Array.isArray(words)) return undefined
  return words.map((word) =>
    Boolean(word?.quoted && typeof word?.text === 'string' && (word.text.startsWith('-') || word.text.startsWith('~'))),
  )
}

/**
 * 将解析器诊断映射为覆盖缺口类型。当诊断已由产出的事实体完全表示时返回 null
 *（例如动态单词会以 null 参数呈现，不应让整个分析单元失败）。
 */
export function classifyParserUnknown(reason: unknown): string | null {
  const text = String(reason)
  if (/Dynamic command or argument/.test(text)) return null
  if (
    /loop repeats execution|for loop repeats|conditional statement gates|case statement gates|try\/catch statement gates|switch statement gates|trap statement installs/.test(
      text,
    )
  )
    return 'control-flow'
  if (/assignment changes state/.test(text)) return 'state-mutation'
  if (/locally defined (Bash|PowerShell) function/.test(text)) return 'local-function'
  if (/#requires|using statement/.test(text)) return 'startup-code'
  if (/member\/type expression|construct can execute or load code/.test(text)) return 'dynamic-code'
  if (/(DeclClause|LetClause|ArithmCmd|ArithmExp) evaluation/.test(text)) return 'dynamic-code'
  return 'parser-unknown'
}

/**
 * 将解释器调用的 unknown 原因（wrappers.js）映射为覆盖缺口类型。
 * 该原因可能用 '; ' 合并了多条事实。
 */
export function mapInterpreterUnknowns(reason: unknown): string[] {
  const kinds = new Set<string>()
  for (const segment of String(reason).split('; ')) {
    if (/NoProfile|profile startup/.test(segment)) kinds.add('pwsh-profile')
    else if (/extra arguments/.test(segment)) kinds.add('pwsh-trailing-args')
    else if (/changes execution context/.test(segment)) kinds.add('pwsh-context-option')
    else if (/interactive session|Interactive shell|no inline script/.test(segment)) kinds.add('interactive-shell')
    else if (/encoded command|EncodedCommand/i.test(segment)) kinds.add('encoded-command')
    else if (/startup|rcfile|init-file/.test(segment)) kinds.add('startup-code')
    else kinds.add('unmodeled-interpreter-option')
  }
  return [...kinds]
}

/**
 * 附着于单个命令重定向的原始 heredoc 正文（事实模块：只从类型化解析器输出
 * 推导，不作风险判定）。正文即接收方从 stdin 读取的文本；分隔符是否加引号只
 * 影响变量求值，不影响该文本会在以 stdin 喂入的解释器中执行这一事实。
 * 当命令没有可提取的 heredoc 正文时返回 undefined。
 */
export function collectHeredocs(redirects: unknown): { operator: string; body: string }[] | undefined {
  if (!Array.isArray(redirects)) return undefined
  const bodies = redirects
    .filter(
      (redirect) =>
        (redirect?.operator === '<<' || redirect?.operator === '<<-') && typeof redirect.heredocBody === 'string',
    )
    .map((redirect) => ({ operator: redirect.operator, body: redirect.heredocBody }))
  return bodies.length > 0 ? bodies : undefined
}

// 会改变 shell/会话状态的命令，因此固定的操作目标集合不可信。能跟踪字面目标的
// 改变 cwd 命令由 cd 跟踪器处理并跳过（pushd/popd 改变的是栈，仍作为显式的
// 状态变更覆盖缺口）。
export const BASH_STATE_MUTATORS = new Set([
  'pushd',
  'popd',
  'alias',
  'unalias',
  'export',
  'unset',
  'declare',
  'typeset',
  'local',
  'readonly',
  'source',
  '.',
  'eval',
  'exec',
  'trap',
  'set',
  'shopt',
  'enable',
  'hash',
  'builtin',
])
export const POWERSHELL_STATE_MUTATORS = new Set([
  'push-location',
  'pop-location',
  'set-variable',
  'new-variable',
  'remove-variable',
  'set-item',
  'new-item',
  'invoke-expression',
  'iex',
  'import-module',
  'set-alias',
  'new-alias',
  'set-executionpolicy',
  'set-psdebug',
  '.',
])
export const CD_FAMILY = new Set(['cd', 'set-location', 'sl', 'chdir'])
const CD_PATH_OPTIONS = new Set(['-path', '-literalpath'])

/** 当命令改变状态且不是可跟踪的字面 cd 时返回 true。 */
export function isStateMutator(name: unknown, dialect: unknown): boolean {
  if (typeof name !== 'string') return false
  const lower = name.toLowerCase()
  if (CD_FAMILY.has(lower)) return false
  return (dialect === 'powershell' ? POWERSHELL_STATE_MUTATORS : BASH_STATE_MUTATORS).has(lower)
}

/** 返回简单 `cd`/`Set-Location` 的字面目录参数，否则返回 null。 */
function literalCdArgument(args: unknown[]): string | null {
  if (args.length === 1 && typeof args[0] === 'string') return args[0]
  if (
    args.length === 2 &&
    typeof args[0] === 'string' &&
    CD_PATH_OPTIONS.has(args[0].toLowerCase()) &&
    typeof args[1] === 'string'
  )
    return args[1]
  return null
}

/**
 * 仅当字面 cd 目标是普通目录单词（不含 glob、波浪号、NUL 或 `..` 段——这些的
 * 解析结果可能与 shell 的真实路径不同）时才可跟踪。返回字面目录文本或 null。
 */
export function trackableCdArgument(args: unknown[]): string | null {
  const arg = literalCdArgument(args)
  if (arg === null || arg.length === 0) return null
  if (/[*?[\]{}]/.test(arg) || arg.includes('\u0000')) return null
  if (arg === '~' || arg.startsWith('~/') || arg.startsWith('~\\')) return null
  if (arg.split(/[\\/]/).some((segment) => segment === '..')) return null
  return arg
}
