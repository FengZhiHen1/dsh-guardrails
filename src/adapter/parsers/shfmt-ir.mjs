// 仅消费 mvdan 的类型化 AST；不确定的展开保持为动态。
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

function literalParts(parts, quoted = false) {
  if (!Array.isArray(parts)) throw new TypeError('Missing shell word parts')
  let value = ''
  for (const part of parts) {
    if (part.Type === 'SglQuoted' && !part.Dollar) value += part.Value
    else if (part.Type === 'DblQuoted' && !part.Dollar) {
      const nested = literalParts(part.Parts ?? [], true)
      if (nested === null) return null
      value += nested
    } else if (part.Type === 'Lit') {
      // 反斜杠、波浪号、花括号与 glob 语法需要展开；绝不猜测。
      if (typeof part.Value !== 'string' || /\\/.test(part.Value) || (!quoted && /[*?\[\]~{}]/.test(part.Value)))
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
export function bashCommands(ast) {
  if (ast?.Type !== 'File' || (ast.Stmts !== undefined && !Array.isArray(ast.Stmts)))
    throw new TypeError('Not a shfmt File')
  const commands = []
  const unknown = new Set()
  const functions = new Set()
  // 迭代遍历限制 JS 栈使用，即使面对深度嵌套的合法 AST。
  const pending = [{ node: ast, scope: 'script', redirects: [] }]
  let nodes = 0
  while (pending.length) {
    if (++nodes > 200000) throw new RangeError('Shell AST node budget exceeded')
    const { node, scope, redirects } = pending.pop()
    if (!node || typeof node !== 'object') continue
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) pending.push({ node: node[i], scope, redirects })
      continue
    }
    if (node.Type === 'FuncDecl') {
      functions.add(node.Name?.Value)
      continue
    }
    // 携带 `Assigns` 的 CallExpr 会执行 shell/状态赋值（例如 `x=/srv`、
    // `export X=..`）。它们会改变状态，因此命令列表中任何固定的目标集合
    // 都不可信；显式标记。
    if (node.Assigns?.length) unknown.add('Bash assignment changes state')
    if (node.Type && !structuralTypes.has(node.Type)) throw new TypeError(`Unsupported Bash AST ${node.Type}`)
    if (
      node.Type === 'DeclClause' ||
      node.Type === 'LetClause' ||
      node.Type === 'ArithmCmd' ||
      node.Type === 'ArithmExp'
    )
      unknown.add(`Bash ${node.Type} evaluation`)
    // 循环与条件/分支体控制或重复执行：从字面命令列表取得的固定目标集合不可信。
    // 即使对字面量体也显式标记。
    if (node.Type === 'ForClause' || node.Type === 'WordIter' || node.Type === 'CStyleLoop')
      unknown.add('Bash for loop repeats execution')
    if (node.Type === 'WhileClause') unknown.add('Bash loop repeats execution')
    if (node.Type === 'IfClause') unknown.add('Bash conditional statement gates execution')
    if (node.Type === 'CaseClause') unknown.add('Bash case statement gates execution')
    const nextScope = ['CmdSubst', 'ProcSubst', 'Subshell'].includes(node.Type) ? node.Type : scope
    const nextRedirects = node.Redirs
      ? node.Redirs.map((redir) => {
          if (!Number.isInteger(redir.Op)) throw new TypeError('Malformed shell redirection')
          const operator = ['>', '>>', '<', '<>', '<&', '>&', '>|', '<<', '<<-', '<<<', '&>', '&>>'][redir.Op - 54]
          if (!operator) throw new TypeError('Unknown shfmt redirection')
          return { operator, target: redir.Word ? literalParts(redir.Word.Parts) : null, heredoc: Boolean(redir.Hdoc) }
        })
      : nextScope !== scope
        ? []
        : redirects
    if (node.Type === 'CallExpr' && node.Args?.length) {
      const words = node.Args.map((word) => literalParts(word.Parts))
      if (words.includes(null)) unknown.add('Dynamic command or argument')
      commands.push({ name: words[0], args: words.slice(1), redirects: nextRedirects, scope: nextScope })
    } else if ((node.Type === 'CallExpr' && nextRedirects.length) || (node.Redirs?.length && !node.Cmd)) {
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
