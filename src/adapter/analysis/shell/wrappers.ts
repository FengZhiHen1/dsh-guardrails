// Shell 分析层的 wrapper / 解释器 argv 语义。
//
// 移植自已验证的适配器机制（src/adapter/shell-analysis.mjs）。这些辅助函数只
// 检查官方解析器已产出的 argv；绝不执行或解释被分析文本。按当前划分，共享命令
// 目录负责 wrapper 路由（脚本、WSL、cmd）；本模块只判定外层 AST 中是否可证明
// 存在内联嵌套脚本文本，以便分析器产出一个显式的嵌套分析子单元。

// 官方解析器能重新解析其内联脚本的解释器入口，映射到解析方言。`bash` -> bash
// 方言，`sh` -> posix 方言（绝不用 bash：两者语义不同）。
export const SHELL_WRAPPER_DIALECT = new Map([
  ['bash', 'bash'],
  ['sh', 'posix'],
])
// 没有受支持语法的 POSIX shell；其内联 `-c` 形式绝不猜测（替换语法无法证明
// 内联语义）。
export const OTHER_POSIX_SHELLS = new Set(['dash', 'zsh', 'ksh', 'mksh', 'ash', 'fish'])
export const POWERSHELL_NAMES = new Set(['pwsh', 'powershell'])
export const CMD_NAMES = new Set(['cmd'])
export const WSL_NAMES = new Set(['wsl'])

const WRAPPER_BASENAMES = new Set([
  ...SHELL_WRAPPER_DIALECT.keys(),
  ...OTHER_POSIX_SHELLS,
  ...POWERSHELL_NAMES,
  ...CMD_NAMES,
  ...WSL_NAMES,
])

/**
 * 仅当命令名是裸（无限定）命令词时才将其归类为 wrapper。像 `/tmp/bash` 或
 * `C:\evil\bash` 这样的路径限定名不可信：它可能是任意攻击者程序，因此绝不能
 * 当作真正的解释器消费。
 * - 在 POSIX 来源方言下，只有精确的裸名可信；`BASH`、`bash.exe`、`Bash` 可能是
 *   任意外部程序，保持不透明。
 * - 在 Windows/PowerShell 来源方言下，匹配不区分大小写并去掉结尾的 `.exe`
 *  （原生命令在真实 Windows 中的行为）。
 * 返回 `{ trusted, base, qualified? }`。
 */
/** 枚举一次解释器调用的结果（见 interpreterInlineScript）。 */
export interface InlineScriptResult {
  script: string | null
  hasFileArg: boolean
  dynamic: boolean
  encoded?: boolean
  unknownReason: string | null
  scriptFile?: string
}

export function wrapperName(
  name: unknown,
  { posix = false }: { posix?: boolean } = {},
): { trusted: boolean; base: string | null; qualified?: boolean } {
  if (typeof name !== 'string' || name.length === 0) return { trusted: false, base: null }
  if (name.includes('/') || name.includes('\\') || name.includes(':'))
    return { trusted: false, base: null, qualified: true }
  if (posix) return { trusted: true, base: name }
  return { trusted: true, base: name.toLowerCase().replace(/\.exe$/, '') }
}

/** 当路径限定的基名归一化为已知解释器名时返回 true。 */
export function interpreterShapedName(name: unknown): boolean {
  if (typeof name !== 'string' || name.length === 0) return false
  const base = (name.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '')
  return WRAPPER_BASENAMES.has(base)
}

/**
 * 检测仅在 POSIX 不可信归一化（大小写折叠或去 `.exe`）后才看起来像已知解释器
 * 的裸名。这样的名字可能是任意外部程序，因此绝不能将其解包。
 */
export function looksLikeOpaqueInterpreter(name: unknown, posix: unknown): boolean {
  if (typeof name !== 'string' || name.length === 0) return false
  if (name.includes('/') || name.includes('\\') || name.includes(':')) return false
  if (!posix) return false
  const folded = name.toLowerCase().replace(/\.exe$/, '')
  if (name === folded) return false // 精确裸名：真正的受信任 wrapper
  return WRAPPER_BASENAMES.has(folded)
}

/**
 * 枚举一次解释器调用的选项，以定位内联脚本。
 * 返回 `{ script, hasFileArg, dynamic, encoded?, unknownReason }`：
 * - `script`：当存在且为字面的 `-c`/`-Command` 时为字面内联脚本文本；
 * - `hasFileArg`：存在脚本文件参数（或编码命令）（不透明；脚本路由由共享目录
 *   负责）；
 * - `dynamic`：相关参数是动态的 / 不可证明；
 * - `encoded`：存在 `-EncodedCommand` 载荷；
 * - `unknownReason`：当调用携带我们无法证明其效果的选项时非空（未知标志、
 *   启动/profile 选项、登录/交互式 shell、缺少 -NoProfile、-Command 之后
 *   的尾随参数）。分析器将这些映射为显式的覆盖缺口类型；不会有任何内容被静默
 *   丢弃。
 */
export function interpreterInlineScript(
  args: unknown[],
  { powershell = false }: { powershell?: boolean } = {},
): InlineScriptResult {
  let i = 0
  const valueOptions = new Set(['-o', '+o'])
  const startupOptions = new Set(['--rcfile', '--init-file', '--profile', '-profile'])
  // PowerShell：只有这些简单的启动标志被视为安全（不改变状态/配置）。
  const psSafeSwitches = new Set(['-noprofile', '-nop', '-nologo', '-nol', '-noninteractive', '-noni'])
  // 这些会改变 cwd/配置/环境（或进入交互式会话），因此即使消费了其值，内部执行
  // 上下文仍无法证明：它们产生一个覆盖缺口。
  const psUnsafeValueOptions = new Set([
    '-workingdirectory',
    '-wd',
    '-executionpolicy',
    '-ep',
    '-windowstyle',
    '-version',
    '-v',
    '-configurationname',
    '-inputformat',
    '-outputformat',
    '-psconsolefile',
    '-custompipename',
  ])
  const psUnsafeSwitches = new Set(['-noexit'])
  let optionUnknown: string | null = null
  const merge = (reason: unknown): string | null => {
    if (!reason) return optionUnknown
    return optionUnknown ? `${optionUnknown}; ${reason}` : String(reason)
  }
  let psNoProfile = false
  while (i < args.length) {
    const arg = args[i]
    if (arg === null || typeof arg !== 'string')
      return { script: null, hasFileArg: false, dynamic: true, unknownReason: optionUnknown }
    if (arg === '--') {
      i += 1
      return attach(fileOrRest(args, i), optionUnknown)
    }
    if (powershell) {
      const lower = arg.toLowerCase()
      if (lower === '-noprofile' || lower === '-nop') {
        psNoProfile = true
        i += 1
        continue
      }
      if (lower === '-command' || lower === '-c') {
        const next = args[i + 1]
        if (next === undefined || next === null || typeof next !== 'string') {
          return { script: null, hasFileArg: false, dynamic: true, unknownReason: optionUnknown }
        }
        const trailing = args.slice(i + 2)
        if (trailing.length > 0) {
          return {
            script: null,
            hasFileArg: false,
            dynamic: false,
            unknownReason: merge('PowerShell -Command followed by extra arguments; command string not provable'),
          }
        }
        const baseUnknown = !psNoProfile
          ? 'PowerShell inner invocation without -NoProfile may load profile startup code'
          : null
        return { script: next, hasFileArg: false, dynamic: false, unknownReason: merge(baseUnknown) }
      }
      if (lower === '-encodedcommand' || lower === '-ec') {
        return { script: null, hasFileArg: true, dynamic: false, encoded: true, unknownReason: optionUnknown }
      }
      if (lower === '-file' || lower === '-f') {
        // 该值指向一个脚本文件；其余单词是该脚本的参数。没有 -NoProfile 时，
        // profile 启动代码可能重定义脚本所运行的命令，故仅凭文本无法证明真实效果：
        // 像 -Command 一样将其标记出来。
        const fileUnknown = !psNoProfile
          ? 'PowerShell script-file invocation without -NoProfile may load profile startup code'
          : null
        const next = args[i + 1]
        if (next === undefined || next === null || typeof next !== 'string') {
          return { script: null, hasFileArg: true, dynamic: true, unknownReason: merge(fileUnknown) }
        }
        return { script: null, hasFileArg: true, dynamic: false, unknownReason: merge(fileUnknown), scriptFile: next }
      }
      if (psUnsafeValueOptions.has(lower)) {
        // 消费该值（不是程序/命令字符串），但上下文仍无法证明。
        const value = args[i + 1]
        optionUnknown = merge(
          `PowerShell option '${arg}' changes execution context (cwd/config/environment); inner target not proven`,
        )
        if (value === undefined || value === null || typeof value !== 'string') {
          return { script: null, hasFileArg: false, dynamic: true, unknownReason: optionUnknown }
        }
        i += 2
        continue
      }
      if (psUnsafeSwitches.has(lower)) {
        optionUnknown = merge(`PowerShell option '${arg}' enters an interactive session; context not proven`)
        i += 1
        continue
      }
      if (psSafeSwitches.has(lower)) {
        i += 1
        continue
      }
      if (lower.startsWith('-')) {
        return {
          script: null,
          hasFileArg: false,
          dynamic: false,
          unknownReason: merge(`PowerShell option '${arg}' is not modeled`),
        }
      }
      // PowerShell 选项位置上的第一个裸词：命令字符串本身。
      const baseUnknown = !psNoProfile
        ? 'PowerShell inner invocation without -NoProfile may load profile startup code'
        : null
      return { script: arg, hasFileArg: false, dynamic: false, unknownReason: merge(baseUnknown) }
    }
    // POSIX 风格解释器。
    if (startupOptions.has(arg)) {
      return {
        script: null,
        hasFileArg: false,
        dynamic: false,
        unknownReason: `Interpreter startup option '${arg}' can run arbitrary startup code`,
      }
    }
    // `+` 前缀的簇是禁用选项（如 `+c`）；它从不请求内联命令字符串。`bash +c 'x'`
    // 会把 `x` 当作脚本文件运行，而不是当作命令。
    if (arg.length > 1 && arg[0] === '+' && !arg.startsWith('++')) {
      return {
        script: null,
        hasFileArg: false,
        dynamic: false,
        unknownReason: `Interpreter '${arg}' is an option-disabling form; inline command not proven`,
      }
    }
    if (arg.length > 1 && arg[0] === '-' && !arg.startsWith('--')) {
      const cluster = arg.slice(1)
      if (cluster.includes('c')) {
        const next = args[i + 1]
        if (next === undefined || next === null || typeof next !== 'string') {
          return { script: null, hasFileArg: false, dynamic: true, unknownReason: optionUnknown }
        }
        // 只有精确的 `-c` 是被静默接受的内联命令标志。任何组合簇（如
        // -lc/-ic/-ec/-xc）仍允许我们提取脚本，但其余标志并未证明安全，因此必须
        // 携带一个显式的 unknown。
        if (cluster !== 'c') {
          optionUnknown = merge(`Interpreter flags '-${cluster}' alongside -c are not proven safe`)
        }
        return { script: next, hasFileArg: false, dynamic: false, unknownReason: optionUnknown }
      }
      if (cluster.includes('l') || cluster.includes('i')) {
        return {
          script: null,
          hasFileArg: false,
          dynamic: false,
          unknownReason: merge(`Interpreter flags '-${cluster}' can load startup/profile code`),
        }
      }
      // `-o <value>` 消费紧随其后的值，但会改变 shell 行为；无法证明安全。
      if (cluster === 'o') {
        optionUnknown = merge(`Interpreter option '-o' is not proven safe`)
        i += 2
        continue
      }
      return {
        script: null,
        hasFileArg: false,
        dynamic: false,
        unknownReason: merge(`Interpreter option '${arg}' is not modeled`),
      }
    }
    if (valueOptions.has(arg)) {
      optionUnknown = merge(`Interpreter option '${arg}' is not proven safe`)
      i += 2
      continue
    }
    if (arg.startsWith('--')) {
      return {
        script: null,
        hasFileArg: false,
        dynamic: false,
        unknownReason: merge(`Interpreter option '${arg}' is not modeled`),
      }
    }
    // 第一个裸词：传给解释器的脚本路径。脚本文件路由（有界读取与重新解析）属于
    // 共享命令目录。
    return fileOrRest(args, i)
  }
  // 无内联脚本且无文件参数：交互式 shell。其启动文件可能运行代码。
  return {
    script: null,
    hasFileArg: false,
    dynamic: false,
    unknownReason: 'Interactive shell (no inline script) may run startup/profile code',
  }
}

function fileOrRest(args: unknown[], i: number): InlineScriptResult {
  const word = args[i]
  if (word === null || typeof word !== 'string') {
    return { script: null, hasFileArg: false, dynamic: true, unknownReason: null }
  }
  return { script: null, hasFileArg: true, dynamic: false, unknownReason: null, scriptFile: word }
}

/** 将累积的选项 unknown 原因附加到结果对象。 */
function attach(result: InlineScriptResult, extra: string | null): InlineScriptResult {
  if (!extra) return result
  return { ...result, unknownReason: result.unknownReason ? `${result.unknownReason}; ${extra}` : extra }
}
