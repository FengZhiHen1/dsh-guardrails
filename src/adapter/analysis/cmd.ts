// cmd.js — 受限的 cmd.exe 内联文本分析（adapter 层，win32 主机）。
//
// 范围（覆盖契约 F-09..F-11 与 win32 内嵌 shell 路径）：cmd.exe 文本从两个入口
// 到达本模块——shell 层产出的 `cmd /c <text>` 命令事实，以及在 win32 主机上方言
// 诚实为 `unknown` 的解释器内联源所携带的内嵌 shell 文本。本模块只把文本切分为
// 片段，并对每个片段做词法切分（TOKENIZE），自身从不解释 cmd.exe 语义。片段通过
// env.command 重新作为命令事实发出，因此共享命令目录（commands.js）始终是唯一的
// sink 识别器。
//
// 词法器无法证明的任何内容都保留既有的 `cmd-inline` 覆盖缺口，并带诊断放行
// （D1/D3：覆盖缺口绝不升级为拒绝）：`%VAR%` 展开、for/if/goto/set/call 关键字族、
// 脱字符转义、重定向、不配对引号以及超预算片段。

const MAX_CMD_SEGMENTS = 256
const MAX_CMD_TOKENS = 64

// 片段级关键字：该语句是控制流或 shell 状态，而非普通命令——整个片段保留为
// 覆盖缺口。仅在首个 token 上检查。
const CMD_KEYWORDS = new Set(['for', 'if', 'goto', 'call', 'set', 'setlocal', 'endlocal', 'shift', 'rem'])

/** 本模块向其发出的最小 provider 环境（结构边界）。 */
export interface CmdEnv {
  gap(kind: string, origin?: unknown): void
  command(name: string, args: string[], options: Record<string, unknown>): void
  step?(): void
}

/** 按未加引号的 `&`、`|` 和换行把 cmd 文本切分为有界片段。
 * `&`/`&&`/`||` 的两侧以及每一行都会执行，因此切分是精确的。 */
function splitSegments(text: string): string[] | null {
  const segments = []
  let current = ''
  let quoted = false
  for (const ch of text) {
    if (ch === '"') {
      quoted = !quoted
      current += ch
    } else if (!quoted && (ch === '&' || ch === '|')) {
      segments.push(current)
      current = ''
    } else if (ch === '\n' || ch === '\r') {
      segments.push(current)
      current = ''
      quoted = false
    } else {
      current += ch
    }
    if (segments.length > MAX_CMD_SEGMENTS) return null
  }
  segments.push(current)
  return segments
}

/** 按未加引号的空白对一个片段做词法切分。词法器无法证明的任何内容返回
 * null（见模块头部说明）。 */
function tokenize(segment: string): string[] | null {
  const tokens = []
  let current = ''
  let quoted = false
  for (const ch of segment) {
    if (ch === '"') {
      quoted = !quoted
      continue
    }
    if (!quoted && (ch === '<' || ch === '>' || ch === '^')) return null
    if (!quoted && /\s/u.test(ch)) {
      if (current !== '') tokens.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (quoted) return null // 引号不配对
  if (current !== '') tokens.push(current)
  if (tokens.length === 0 || tokens.length > MAX_CMD_TOKENS) return null
  for (const token of tokens) {
    if (/%[^%]*%/u.test(token)) return null // %VAR% 展开无法证明
  }
  if (CMD_KEYWORDS.has(tokens[0].toLowerCase())) return null
  return tokens
}

/** 分析一个内联 cmd.exe 文本单元（供流水线使用的 provider 风格入口）。 */
export function analyzeCmdInline(
  unit: { source: { text: unknown }; origin?: unknown; condition?: string },
  env: CmdEnv,
): void {
  resolveCmdText(unit.source.text, { origin: unit.origin, condition: unit.condition }, env)
}

/** 切分并词法切分 cmd 文本，把每个片段重新作为命令事实发出。 */
export function resolveCmdText(
  text: unknown,
  { origin, condition }: { origin?: unknown; condition?: string },
  env: CmdEnv,
): void {
  const segments = typeof text === 'string' ? splitSegments(text) : null
  if (segments === null) {
    env.gap('cmd-inline', origin)
    return
  }
  let index = 0
  for (const segment of segments) {
    env.step?.()
    index += 1
    if (index > MAX_CMD_SEGMENTS) {
      env.gap('cmd-inline', origin)
      return
    }
    const tokens = tokenize(segment)
    if (tokens === null) {
      env.gap('cmd-inline', origin)
      continue
    }
    const [name, ...rest] = tokens
    env.command(name, rest, {
      origin:
        origin && typeof origin === 'object'
          ? { ...(origin as Record<string, unknown>), commandIndex: index - 1, commandName: name }
          : origin,
      condition: condition ?? 'certain',
      cmdDialect: true,
      // cmd.exe 自身不展开通配符：由被调用的程序展开，因此通配符 token 的标记
      // 与未加引号的 POSIX glob 词完全一致。
      patterns: rest.map((value) => /[*?]/u.test(value)),
    })
  }
}
