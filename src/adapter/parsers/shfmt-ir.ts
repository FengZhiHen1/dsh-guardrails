// 仅消费 mvdan 的类型化 AST；不确定的展开保持为动态。
//
// AST 来自外部进程（shfmt --to-json）输出的 JSON，形状不可信，因此入口以
// `unknown` 接收并逐层做结构化收窄，不用 `any` 逃避。

/** 命令 IR 中的重定向事实。target 为 null 表示目标无法静态确定。 */
interface RedirectFact {
  operator: string
  target: string | null
  heredoc: boolean
}

/** 一条命令 IR；name 为 null 表示无法静态确定的命令。 */
interface CommandFact {
  name: string | null
  args: (string | null)[]
  redirects: RedirectFact[]
  scope: string
}

/** bashCommands 的可观察结果：命令事实与非确定原因。 */
interface BashCommandsResult {
  commands: CommandFact[]
  unknown: string[]
}

const structuralTypes = new Set([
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

/** 一个未类型化的 AST 节点（来自外部 JSON）。字段访问一律经可选链与类型守卫。 */
type AstNode = Record<string, unknown>

function asNode(value: unknown): AstNode | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as AstNode) : undefined
}

function literalParts(parts: unknown, quoted = false): string | null {
  if (!Array.isArray(parts)) throw new TypeError('Missing shell word parts')
  let value = ''
  for (const rawPart of parts) {
    const part = asNode(rawPart)
    if (!part) return null
    if (part.Type === 'SglQuoted' && !part.Dollar) value += String(part.Value)
    else if (part.Type === 'DblQuoted' && !part.Dollar) {
      const nested = literalParts(part.Parts ?? [], true)
      if (nested === null) return null
      value += nested
    } else if (part.Type === 'Lit') {
      // 反斜杠、波浪号、花括号与 glob 语法需要展开；绝不猜测。
      if (typeof part.Value !== 'string' || /\\/.test(part.Value) || (!quoted && /[*?[\]~{}]/.test(part.Value)))
        return null
      value += part.Value
    } else return null
  }
  return value
}

/**
 * 将官方类型化 JSON 转换为命令 IR，且不执行 shell 展开求值。
 * @throws {TypeError} AST 结构或操作符不受支持时抛出。
 * @throws {RangeError} AST 超出遍历预算时抛出。
 */
export function bashCommands(ast: unknown): BashCommandsResult {
  const root = asNode(ast)
  if (root?.Type !== 'File' || (root.Stmts !== undefined && !Array.isArray(root.Stmts))) {
    throw new TypeError('Not a shfmt File')
  }
  const commands: CommandFact[] = []
  const unknown = new Set<string>()
  const functions = new Set<unknown>()
  // 迭代遍历限制 JS 栈使用，即使面对深度嵌套的合法 AST。
  const pending: { node: unknown; scope: string; redirects: RedirectFact[] }[] = [
    { node: root, scope: 'script', redirects: [] },
  ]
  let nodes = 0
  while (pending.length) {
    if (++nodes > 200000) throw new RangeError('Shell AST node budget exceeded')
    const { node: rawNode, scope, redirects } = pending.pop()!
    if (!rawNode || typeof rawNode !== 'object') continue
    if (Array.isArray(rawNode)) {
      for (let i = rawNode.length - 1; i >= 0; i--) pending.push({ node: rawNode[i], scope, redirects })
      continue
    }
    const node = rawNode as AstNode
    if (node.Type === 'FuncDecl') {
      functions.add(asNode(node.Name)?.Value)
      continue
    }
    // 携带 `Assigns` 的 CallExpr 会执行 shell/状态赋值（例如 `x=/srv`、
    // `export X=..`）。它们会改变状态，因此命令列表中任何固定的目标集合
    // 都不可信；显式标记。
    if (Array.isArray(node.Assigns) && node.Assigns.length) unknown.add('Bash assignment changes state')
    if (node.Type && !structuralTypes.has(node.Type as string))
      throw new TypeError(`Unsupported Bash AST ${String(node.Type)}`)
    if (
      node.Type === 'DeclClause' ||
      node.Type === 'LetClause' ||
      node.Type === 'ArithmCmd' ||
      node.Type === 'ArithmExp'
    )
      unknown.add(`Bash ${String(node.Type)} evaluation`)
    // 循环与条件/分支体控制或重复执行：从字面命令列表取得的固定目标集合不可信。
    // 即使对字面量体也显式标记。
    if (node.Type === 'ForClause' || node.Type === 'WordIter' || node.Type === 'CStyleLoop')
      unknown.add('Bash for loop repeats execution')
    if (node.Type === 'WhileClause') unknown.add('Bash loop repeats execution')
    if (node.Type === 'IfClause') unknown.add('Bash conditional statement gates execution')
    if (node.Type === 'CaseClause') unknown.add('Bash case statement gates execution')
    const isSubScope = ['CmdSubst', 'ProcSubst', 'Subshell'].includes(node.Type as string)
    const nextScope = isSubScope ? (node.Type as string) : scope
    const nextRedirects: RedirectFact[] = node.Redirs
      ? (node.Redirs as unknown[]).map((rawRedir) => {
          const redir = asNode(rawRedir)
          if (!redir || !Number.isInteger(redir.Op)) throw new TypeError('Malformed shell redirection')
          const operator = ['>', '>>', '<', '<>', '<&', '>&', '>|', '<<', '<<-', '<<<', '&>', '&>>'][
            (redir.Op as number) - 54
          ]
          if (!operator) throw new TypeError('Unknown shfmt redirection')
          const word = asNode(redir.Word)
          return {
            operator,
            target: word ? literalParts(word.Parts) : null,
            heredoc: Boolean(redir.Hdoc),
          }
        })
      : nextScope !== scope
        ? []
        : redirects
    if (node.Type === 'CallExpr' && Array.isArray(node.Args) && node.Args.length) {
      const words = (node.Args as unknown[]).map((word) => literalParts(asNode(word)?.Parts))
      if (words.includes(null)) unknown.add('Dynamic command or argument')
      commands.push({ name: words[0], args: words.slice(1), redirects: nextRedirects, scope: nextScope })
    } else if (
      (node.Type === 'CallExpr' && nextRedirects.length) ||
      (Array.isArray(node.Redirs) && node.Redirs.length && !node.Cmd)
    ) {
      commands.push({ name: null, args: [], redirects: nextRedirects, scope: nextScope })
    }
    for (const [key, value] of Object.entries(node)) {
      if (value && typeof value === 'object' && !['Pos', 'End', 'Position', 'Comments', 'Last'].includes(key))
        pending.push({ node: value, scope: nextScope, redirects: nextRedirects })
    }
  }
  for (const command of commands)
    if (functions.has(command.name)) unknown.add('Invocation of locally defined Bash function')
  return { commands, unknown: [...unknown] }
}
