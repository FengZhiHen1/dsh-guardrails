// 面向 POSIX 家族 shell 文本的有界官方 shfmt（mvdan/sh v3.12.0）客户端。
//
// 被分析文本是数据：它以 stdin 交给经校验和验证的 vendored shfmt 二进制，
// 绝不执行或解释。本模块复用已验证的 vendor 资产并沿用解析器池的预算机制，
// 但保留共享池映射器会抹平的字级（WORD-LEVEL）引号与 glob 事实，使分析层能产出
// 准确的 `patterns` 与 `literalOperands`。
//
// 错误码遵循分析器的失败划分：
// - `SYNTAX`   ：shfmt 拒绝了输入（解析器语法失败 -> 部分覆盖缺口）。
// - 其余全部（`UNAVAILABLE`、`INTEGRITY`、`TIMEOUT`、`IO`、`INPUT_LIMIT`、
//   `OUTPUT_LIMIT`、`PROTOCOL`、`CANCELLED`）属于资源或基础设施失败，必须向上
//   传播（由调用方 fail-closed 处理）。

import { spawn } from 'node:child_process'
import { readFile, chmod } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export class PosixParseError extends Error {
  code: string
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'PosixParseError'
    this.code = code
  }
}

// 官方类型化 JSON 可能包含的节点类型；其他任何类型一律拒绝而非猜测
//（与共享解析器池相同的约定）。
const STRUCTURAL_TYPES = new Set([
  'File',
  'CallExpr',
  'Block',
  'Subshell',
  'BinaryCmd',
  'IfClause',
  'WhileClause',
  'ForClause',
  'WordIter',
  'CStyleLoop',
  'CaseClause',
  'CaseItem',
  'TestClause',
  'DeclClause',
  'LetClause',
  'TimeClause',
  'CoprocClause',
  'Lit',
  'SglQuoted',
  'DblQuoted',
  'ParamExp',
  'CmdSubst',
  'ProcSubst',
  'ArithmExp',
  'ArithmCmd',
  'BinaryArithm',
  'UnaryArithm',
  'ParenArithm',
  'BinaryTest',
  'UnaryTest',
  'ParenTest',
  'ArrayExpr',
  'ArrayElem',
  'ExtGlob',
  'BraceExp',
])
const REDIRECT_OPERATORS = ['>', '>>', '<', '<>', '<&', '>&', '>|', '<<', '<<-', '<<<', '&>', '&>>']
const AST_NODE_BUDGET = 200000

// shfmt 从外部二进制产出类型化 JSON AST；TypeScript 没有为其定义类型，
// 因此节点是一个显式的动态接缝，下文每次访问都做结构再校验。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ShfmtNode = any

/** 一个规约后的 shell 单词（仅含可证明的事实）。 */
type WordInfo = { dynamic: true } | { dynamic: false; text: string; quoted: boolean; glob: boolean }

/** 附着于命令的一条重定向事实。 */
interface ShellRedirect {
  operator: string
  target: string | null
  heredoc: boolean
  heredocBody?: string
}

/** 从 AST 产出的一条命令事实。 */
interface ShellCommand {
  name: string | null
  args: (string | null)[]
  words: WordInfo[]
  redirects: ShellRedirect[]
  scope: string
  condition: string
}

/** 一个待处理的迭代遍历帧。 */
interface PendingFrame {
  node: ShfmtNode
  scope: string
  redirects: ShellRedirect[]
  gated: boolean
}

// 已验证的 vendored 二进制，每进程解析并校验校验和一次。
let verifiedBinary: string | null = null

async function verifiedShfmt(): Promise<string> {
  if (verifiedBinary) return verifiedBinary
  const manifest = JSON.parse(
    await readFile(fileURLToPath(new URL('../../../../vendor/shfmt/manifest.json', import.meta.url)), 'utf8'),
  )
  const entry = manifest.binaries[`${process.platform}-${process.arch}`]
  if (!entry) throw new PosixParseError('UNAVAILABLE', 'Unsupported shfmt platform')
  const url = new URL(`../../../../vendor/shfmt/${entry.file}`, import.meta.url)
  const binPath = fileURLToPath(url)
  let binary
  try {
    binary = await readFile(binPath)
  } catch (error) {
    throw new PosixParseError('UNAVAILABLE', 'Local shfmt binary unavailable', { cause: error })
  }
  if (createHash('sha256').update(binary).digest('hex') !== entry.sha256)
    throw new PosixParseError('INTEGRITY', 'shfmt SHA256 mismatch')
  // Windows 上的 npm 打包会丢弃 Unix 可执行位；只恢复已验证的二进制。
  if (process.platform !== 'win32') await chmod(binPath, 0o755)
  verifiedBinary = binPath
  return verifiedBinary
}

/**
 * 将一个 shell 单词（类型化部分组成的列表）规约为可证明的事实。
 * 当该单词需要解析器无法证明的展开时返回 `{ dynamic: true }`；否则返回
 * `{ dynamic: false, text, quoted, glob }`，其中 `quoted` 表示至少有一个部分
 * 被引号包裹（因此前导 `-` 是字面操作数而非标志），`glob` 表示单词中留有
 * 未加引号的 glob 元字符（shell 会在运行时将其展开为模式目标）。
 */
function wordInfo(parts: unknown, quoted = false): WordInfo {
  if (!Array.isArray(parts)) throw new TypeError('Missing shell word parts')
  let text = ''
  let quotedAny = quoted
  let glob = false
  for (const part of parts) {
    if (part.Type === 'SglQuoted' && !part.Dollar) {
      text += part.Value
      quotedAny = true
    } else if (part.Type === 'DblQuoted' && !part.Dollar) {
      const nested = wordInfo(part.Parts ?? [], true)
      if (nested.dynamic) return { dynamic: true }
      // 引号内的 glob 字符在 POSIX shell 中是字面数据；嵌套的 `glob` 标志
      // 有意不向上传播。
      text += nested.text
      quotedAny = true
    } else if (part.Type === 'Lit') {
      if (typeof part.Value !== 'string') return { dynamic: true }
      if (part.Value.includes('\\')) return { dynamic: true } // 转义需要展开；绝不猜测
      if (!quoted) {
        if (/[*?[]/.test(part.Value)) glob = true
        if (part.Value.includes('{') || part.Value.includes('}')) return { dynamic: true } // 花括号展开无法证明
        // 未加引号的 `~` 不再强制为动态单词：波浪号展开只发生在单词开头，
        // 并解析到宿主主目录，commands.js 会用 os.homedir() 对其归一化（一项
        // 适配器事实，与已验证的 cd 同等信任级别）。`~user` 形式同样到达
        // commands.js，并在那里保持不可解析；单词中部的波浪号是字面数据。
      }
      text += part.Value
    } else return { dynamic: true } // ParamExp/CmdSubst/ProcSubst/ArithmExp/ExtGlob/... 无法证明
  }
  return { dynamic: false, text, quoted: quotedAny, glob }
}

/**
 * 一个 heredoc 正文的原始文本——恰是接收方从 stdin 读取的内容。
 * 类型化 AST 把纯字面文本保存在 Lit 值中；最后一部分的位置区间会延伸到分隔符
 * 行，因此非字面部分直接从源码切片，并以下一部分或分隔符为界。加引号与不加
 * 引号的分隔符都产出可执行的正文文本；其中的展开保留在文本中，会作为 shell
 * 数据重新分析。位置不可用时正文无法提取（undefined），从而保持既有的覆盖缺口
 * 行为而不是猜测。
 */
function heredocBodyText(redir: ShfmtNode, sourceBytes: Buffer): string | undefined {
  const hdoc = redir.Hdoc
  if (!hdoc || !Array.isArray(hdoc.Parts) || !hdoc.Pos || !hdoc.End) return undefined
  const start = hdoc.Pos.Offset
  const end = hdoc.End.Offset
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > sourceBytes.length)
    return undefined
  const delimiter: WordInfo = redir.Word ? wordInfo(redir.Word.Parts) : { dynamic: true }
  const delimiterStart =
    !delimiter.dynamic && delimiter.text.length > 0 && end - delimiter.text.length >= start
      ? end - delimiter.text.length
      : end
  let text = ''
  for (let k = 0; k < hdoc.Parts.length; k++) {
    const part = hdoc.Parts[k]
    if (part?.Type === 'Lit' && typeof part.Value === 'string') {
      text += part.Value
      continue
    }
    const partStart = part?.Pos?.Offset
    const nextStart = k + 1 < hdoc.Parts.length ? hdoc.Parts[k + 1]?.Pos?.Offset : undefined
    const partEnd = Number.isInteger(nextStart)
      ? nextStart
      : Number.isInteger(part?.End?.Offset)
        ? Math.min(part.End.Offset, delimiterStart)
        : undefined
    if (
      !Number.isInteger(partStart) ||
      !Number.isInteger(partEnd) ||
      partStart < start ||
      partEnd > end ||
      partEnd < partStart
    )
      return undefined
    text += sourceBytes.subarray(partStart, partEnd).toString('utf8')
  }
  return text
}

/**
 * 将官方类型化 JSON AST 转换为命令事实，且不求值 shell 展开。每条命令携带
 * `condition`（在任何循环或条件之外为 'certain'，之内为 'possible'）及其参数
 * 的完整单词事实。
 * @throws {TypeError} AST 结构或运算符不受支持时抛出。
 * @throws {RangeError} AST 超出遍历预算时抛出。
 */
export function posixCommands(ast: ShfmtNode, sourceBytes: Buffer): { commands: ShellCommand[]; unknown: string[] } {
  if (ast?.Type !== 'File' || (ast.Stmts !== undefined && !Array.isArray(ast.Stmts)))
    throw new TypeError('Not a shfmt File')
  const commands: ShellCommand[] = []
  const unknown = new Set<string>()
  const functions = new Set<string>()
  // 迭代式遍历限制 JS 栈占用，即使 AST 合法但嵌套很深也如此。
  const pending: PendingFrame[] = [{ node: ast, scope: 'script', redirects: [], gated: false }]
  let nodes = 0
  while (pending.length) {
    if (++nodes > AST_NODE_BUDGET) throw new RangeError('Shell AST node budget exceeded')
    const { node, scope, redirects, gated } = pending.pop() as PendingFrame
    if (!node || typeof node !== 'object') continue
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) pending.push({ node: node[i], scope, redirects, gated })
      continue
    }
    if (node.Type === 'FuncDecl') {
      functions.add(node.Name?.Value)
      continue
    }
    // 赋值（`x=/srv`、`export X=..`）改变 shell 状态，因此由字面命令列表推导出的
    // 任何固定操作目标集合都不可信。
    if (node.Assigns?.length) unknown.add('Bash assignment changes state')
    if (node.Type && !STRUCTURAL_TYPES.has(node.Type)) throw new TypeError(`Unsupported Bash AST ${node.Type}`)
    if (
      node.Type === 'DeclClause' ||
      node.Type === 'LetClause' ||
      node.Type === 'ArithmCmd' ||
      node.Type === 'ArithmExp'
    )
      unknown.add(`Bash ${node.Type} evaluation`)
    let childGated = gated
    if (node.Type === 'ForClause' || node.Type === 'WordIter' || node.Type === 'CStyleLoop') {
      unknown.add('Bash for loop repeats execution')
      childGated = true
    }
    if (node.Type === 'WhileClause') {
      unknown.add('Bash loop repeats execution')
      childGated = true
    }
    if (node.Type === 'IfClause') {
      unknown.add('Bash conditional statement gates execution')
      childGated = true
    }
    if (node.Type === 'CaseClause') {
      unknown.add('Bash case statement gates execution')
      childGated = true
    }
    const nextScope = ['CmdSubst', 'ProcSubst', 'Subshell'].includes(node.Type) ? node.Type : scope
    const nextRedirects: ShellRedirect[] = node.Redirs
      ? node.Redirs.map((redir: ShfmtNode) => {
          if (!Number.isInteger(redir.Op)) throw new TypeError('Malformed shell redirection')
          const operator = REDIRECT_OPERATORS[redir.Op - 54]
          if (!operator) throw new TypeError('Unknown shfmt redirection')
          const target = redir.Word ? wordInfo(redir.Word.Parts) : { dynamic: true as const }
          const body =
            (operator === '<<' || operator === '<<-') && sourceBytes instanceof Uint8Array
              ? heredocBodyText(redir, sourceBytes)
              : undefined
          const fact: ShellRedirect = {
            operator,
            target: target.dynamic ? null : target.text,
            heredoc: Boolean(redir.Hdoc),
          }
          if (body !== undefined) fact.heredocBody = body
          return fact
        })
      : nextScope !== scope
        ? []
        : redirects
    if (node.Type === 'CallExpr' && node.Args?.length) {
      const words = node.Args.map((word: ShfmtNode) => wordInfo(word.Parts)) as WordInfo[]
      if (words.some((word) => word.dynamic)) unknown.add('Dynamic command or argument')
      commands.push({
        name: words[0].dynamic ? null : words[0].text,
        args: words.slice(1).map((word) => (word.dynamic ? null : word.text)),
        words: words.slice(1),
        redirects: nextRedirects,
        scope: nextScope,
        condition: childGated ? 'possible' : 'certain',
      })
    } else if ((node.Type === 'CallExpr' && nextRedirects.length) || (node.Redirs?.length && !node.Cmd)) {
      // 没有命令词的重定向仍会打开目标文件。
      commands.push({
        name: null,
        args: [],
        words: [],
        redirects: nextRedirects,
        scope: nextScope,
        condition: childGated ? 'possible' : 'certain',
      })
    }
    for (const [key, value] of Object.entries(node)) {
      if (value && typeof value === 'object' && !['Pos', 'End', 'Position', 'Comments', 'Last'].includes(key))
        pending.push({ node: value, scope: nextScope, redirects: nextRedirects, gated: childGated })
    }
  }
  for (const command of commands)
    if (functions.has(command.name as string)) unknown.add('Invocation of locally defined Bash function')
  return { commands, unknown: [...unknown] }
}

/**
 * 通过官方 shfmt 二进制解析 POSIX 家族 shell 文本。
 * @param {'bash'|'posix'} dialect 语言方言；绝不猜测。
 * @param {{timeoutMs:number,maxInputBytes:number,maxOutputBytes:number}} limits
 * @param {AbortSignal=} signal
 * @returns {Promise<{commands:Array,unknown:string[]}>}
 */
export async function parsePosix(
  source: string,
  dialect: unknown,
  limits: { timeoutMs: number; maxInputBytes: number; maxOutputBytes: number },
  signal?: AbortSignal,
): Promise<{ commands: ShellCommand[]; unknown: string[] }> {
  if (typeof source !== 'string' || Buffer.byteLength(source) > limits.maxInputBytes) {
    throw new PosixParseError('INPUT_LIMIT', 'Shell input exceeded budget or is not text')
  }
  if (signal?.aborted) throw new PosixParseError('CANCELLED', 'Shell parsing cancelled')
  const binary = await verifiedShfmt()
  // `-ln` 选择语言方言：bash 或 posix（shfmt 的 POSIX 模式）。绝不猜测。
  const languageDialect = dialect === 'posix' ? 'posix' : 'bash'
  const text = await new Promise<string>((resolve, reject) => {
    const child = spawn(binary, ['-ln', languageDialect, '--to-json'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const chunks: Buffer[] = []
    let size = 0
    let diagnostics = 0
    let settled = false
    // Promise 完成辅助函数：resolve 与 reject 共用一条带守卫的调用路径。
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const finish =
      (fn: (value: any) => void) =>
      (value: any): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        fn(value)
      }
    /* eslint-enable @typescript-eslint/no-explicit-any */
    const onAbort = () => {
      child.kill()
      finish(reject)(new PosixParseError('CANCELLED', 'Shell parsing cancelled'))
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(reject)(new PosixParseError('TIMEOUT', 'shfmt deadline exceeded'))
    }, limits.timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk) => {
      size += chunk.length
      if (size > limits.maxOutputBytes) {
        child.kill()
        finish(reject)(new PosixParseError('OUTPUT_LIMIT', 'shfmt output exceeded budget'))
      } else chunks.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      diagnostics += chunk.length
      if (diagnostics > limits.maxOutputBytes) {
        child.kill()
        finish(reject)(new PosixParseError('OUTPUT_LIMIT', 'shfmt diagnostics exceeded budget'))
      }
    })
    child.on('error', (error) =>
      finish(reject)(new PosixParseError('UNAVAILABLE', 'shfmt unavailable', { cause: error })),
    )
    child.stdin.on('error', (error) =>
      finish(reject)(new PosixParseError('IO', 'shfmt input failed', { cause: error })),
    )
    child.on('close', (code) => {
      if (code === 0) finish(resolve)(Buffer.concat(chunks).toString('utf8'))
      else finish(reject)(new PosixParseError('SYNTAX', 'shfmt rejected shell input'))
    })
    child.stdin.end(source)
  })
  let ast: ShfmtNode
  try {
    ast = JSON.parse(text)
  } catch (error) {
    throw new PosixParseError('PROTOCOL', 'Invalid shfmt AST', { cause: error })
  }
  try {
    return posixCommands(ast, Buffer.from(source, 'utf8'))
  } catch (error) {
    if (error instanceof PosixParseError) throw error
    throw new PosixParseError('PROTOCOL', 'Invalid shfmt AST', { cause: error })
  }
}
