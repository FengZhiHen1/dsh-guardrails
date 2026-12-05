// js — 基于官方 TypeScript Compiler API 的 JavaScript/TypeScript 程序提供方。
//
// 受检源码只用 `ts.createSourceFile` 解析；从不针对真实文件做类型检查，从不执行，
// 也从不求值。有界目标求值仅对字面路径表达式做纯字符串运算
//（docs/technical-details/跨语言删除分析.md「有界目标求值」）。
//
// 子集（docs/technical-details/跨语言删除分析.md「删除 sink 识别」）：
// - node:fs / node:fs/promises：rm、rmSync、unlink、unlinkSync、rmdir、rmdirSync、
//   promises.rm/unlink/rmdir -> delete；rename/renameSync（以及 promises.rename）
//   -> move-source
// - fs-extra：remove/removeSync/emptyDir/emptyDirSync -> delete，move/moveSync
//   -> move-source；rimraf：rimraf/sync/rimrafSync/native -> delete
// - child_process：带字面命令的 exec/execSync -> shell 事实；动态命令 -> 风险候选；
//   spawn/spawnSync/execFile/execFileSync 带静态 argv -> 命令事实或（对语言运行时）
//   子脚本事实；fork -> 子脚本
// - eval / new Function -> 动态执行风险候选
// - tools.* / ctx.tools.* 的 SDK 子调用被跳过：它们在 dispatch 时经过自己的门禁，
//   不得被重复判定
// - 别名：import/default/namespace/named、`import x = require(...)`、require() 解构、
//   require(<字符串字面量>) 直接链、字符串字面量元素成员（fs['rmSync']）、模块级与
//   单赋值局部常量、带单调用点参数绑定的小型局部函数
// - 可达性：模块顶层加上被调用/被引用的函数；含已注册 sink 但未被可达的函数作为
//   覆盖缺口上报

import { createRequire } from 'node:module'
import { isRuntimeSpawn, CONDITION, type ProviderOutcome, type ProgramLimits } from './common.js'
import type * as TS from 'typescript'

/** 延迟加载的 TypeScript 编译器模块类型。 */
type TypeScriptModule = typeof import('typescript')

/** 一个局部函数绑定节点（声明或表达式）。 */
type FunctionLikeNode = TS.FunctionDeclaration | TS.FunctionExpression | TS.ArrowFunction

/** 绑定器产出的一个作用域绑定。 */
type Binding =
  | { k: 'module'; module: string }
  | { k: 'member'; module: string; member: string }
  | { k: 'path'; value: string }
  | { k: 'value'; value: string }
  | { k: 'enum'; base: string | null }
  | { k: 'func'; node: FunctionLikeNode; name: string }
  | { k: 'unknown' }

/** 一条产出的事实/覆盖缺口记录（形状定义于 common.ts）。 */
type Fact = Record<string, unknown>

const FS_MODULES = new Set(['fs', 'node:fs'])
const FS_PROMISES_MODULES = new Set(['fs/promises', 'node:fs/promises'])
const FSX_MODULES = new Set(['fs-extra'])
const RIMRAF_MODULES = new Set(['rimraf'])
const CP_MODULES = new Set(['child_process', 'node:child_process'])
const PATH_MODULES = new Set(['path', 'node:path', 'path/posix', 'path/win32'])
const PATH_METHODS = new Set(['join', 'resolve', 'dirname', 'basename', 'normalize'])

const FS_DELETE = new Set(['rm', 'rmSync', 'unlink', 'unlinkSync', 'rmdir', 'rmdirSync'])
const FS_MOVE = new Set(['rename', 'renameSync'])
const FS_CONTENT = new Map([
  ['readFile', 'read-content'],
  ['readFileSync', 'read-content'],
  ['createReadStream', 'read-content'],
  ['writeFile', 'write-content'],
  ['writeFileSync', 'write-content'],
  ['createWriteStream', 'write-content'],
  ['appendFile', 'write-content'],
  ['appendFileSync', 'write-content'],
  ['truncate', 'truncate-content'],
  ['truncateSync', 'truncate-content'],
])
const FS_COPY = new Set(['copyFile', 'copyFileSync'])
const FSX_DELETE = new Set(['remove', 'removeSync', 'emptyDir', 'emptyDirSync'])
const FSX_MOVE = new Set(['move', 'moveSync'])
const RIMRAF_DELETE = new Set(['rimraf', 'sync', 'rimrafSync', 'native'])
const CP_SHELL = new Set(['exec', 'execSync'])
const CP_ARGV = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync'])
// 执行 sink 的成员名（child_process API）。在未建模模块上通过 require 直接链调用
// 时（require('cp').exec(x)），它们是动态执行，绝不静默跳过；在已建模模块上，
// 它们流入下面的正常派发。
const CP_SINK_NAMES = new Set([...CP_SHELL, ...CP_ARGV])
// 带已建模删除/执行 sink 的模块：其对象上的计算成员名（fs[k](x)）会作为动态执行
// 风险候选浮现。
const SINK_MODULES = new Set([...FS_MODULES, ...FS_PROMISES_MODULES, ...FSX_MODULES, ...RIMRAF_MODULES, ...CP_MODULES])
const MODELED_MODULES = new Set([...SINK_MODULES, ...PATH_MODULES])

class Unk extends Error {
  base: string | null
  constructor(reason: string, base: string | null = null) {
    super(reason)
    this.base = base
  }
}

class Scope {
  vars: Map<string, Binding>
  parent: Scope | null
  constructor(parent: Scope | null = null) {
    this.vars = new Map()
    this.parent = parent
  }
  get(name: string): Binding | null {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- 从此作用域向上遍历父链
    let scope: Scope | null = this
    while (scope) {
      const binding = scope.vars.get(name)
      if (binding !== undefined) return binding
      scope = scope.parent
    }
    return null
  }
}

class Analyzer {
  ts: TypeScriptModule
  sf: TS.SourceFile
  cwd: string | null
  sep: string
  maxSteps: number
  maxFacts: number
  signal: AbortSignal | undefined
  deadline: number | undefined
  steps: number
  facts: Fact[]
  gaps: Fact[]
  opaqueCalls: Set<string>
  functions: Map<string, FunctionLikeNode>
  classes: Map<string, TS.ClassDeclaration>
  callSites: Map<string, TS.CallExpression[]>
  referenced: Set<string>
  activeStack: string[]
  inlined: Set<string>

  constructor(
    ts: TypeScriptModule,
    sourceFile: TS.SourceFile,
    cwd: string | null,
    platform: string | null,
    maxSteps: number,
    maxFacts: number,
    { signal, deadline }: { signal?: AbortSignal; deadline?: number } = {},
  ) {
    this.ts = ts
    this.sf = sourceFile
    this.cwd = cwd
    this.sep = platform === 'win32' ? '\\' : '/'
    this.maxSteps = maxSteps
    this.maxFacts = maxFacts
    this.signal = signal
    this.deadline = deadline
    this.steps = 0
    this.facts = []
    this.gaps = []
    this.opaqueCalls = new Set()
    this.functions = new Map()
    this.classes = new Map()
    this.callSites = new Map()
    this.referenced = new Set()
    this.activeStack = []
    this.inlined = new Set() // 从可达调用点已内联的函数
  }

  line(node: TS.Node): number {
    return this.sf.getLineAndCharacterOfPosition(node.getStart(this.sf)).line + 1
  }
  // 遍历器在遍历之间扣减步数并检查取消/截止时间；超时或取消以信号中止，
  // 绝不产生结果。
  tick(): void {
    if (this.signal?.aborted) throw 'cancelled'
    if (this.deadline !== undefined && Date.now() > this.deadline) throw 'timeout'
    if (++this.steps > this.maxSteps) throw 'steps'
  }
  add(fact: Fact): void {
    if (this.facts.length >= this.maxFacts) throw 'facts'
    this.facts.push(fact)
  }
  gap(kind: string, detail?: unknown, node?: TS.Node | null, fn?: string | null): void {
    this.gaps.push({
      t: 'gap',
      kind,
      ...(detail ? { detail } : {}),
      ...(node ? { line: this.line(node) } : {}),
      ...(fn ? { function: fn } : {}),
    })
  }
  cond(depth: number): string {
    return depth > 0 ? CONDITION.POSSIBLE : CONDITION.CERTAIN
  }

  // ---------------- 名称解析 ----------------

  dotted(node: TS.Node, scope: Scope): string | null {
    this.tick()
    const ts = this.ts
    if (ts.isIdentifier(node)) {
      const binding = scope.get(node.text)
      if (!binding) {
        // PTC SDK 根（`tools`/`ctx`）是程序全局量而非导入；解析它们，使 handleCall
        // 能跳过 SDK 子调用而不上报不透明覆盖缺口。
        if (node.text === 'tools' || node.text === 'ctx') return node.text
        return null
      }
      if (binding.k === 'module') return binding.module
      if (binding.k === 'member') return `${binding.module}.${binding.member}`
      return null
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
      const base = this.dotted(node.expression, scope)
      return base ? `${base}.${node.name.text}` : null
    }
    // require(<字符串字面量>) 直接链和字符串字面量元素成员像导入一样解析：
    // require('fs').rmSync(...)、fs['rmSync'](...)。
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require' &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      return node.arguments[0].text
    }
    if (ts.isElementAccessExpression(node) && node.argumentExpression && ts.isStringLiteral(node.argumentExpression)) {
      const base = this.dotted(node.expression, scope)
      return base ? `${base}.${node.argumentExpression.text}` : null
    }
    return null
  }

  // ---------------- 有界目标求值 ----------------

  evalString(node: TS.Node, scope: Scope): string {
    this.tick()
    const ts = this.ts
    if (ts.isStringLiteral(node)) return node.text
    if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isTemplateExpression(node)) {
      let value = node.head.text
      for (const span of node.templateSpans) {
        value += this.evalString(span.expression, scope)
        value += span.literal.text
      }
      return value
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === this.ts.SyntaxKind.PlusToken) {
      return this.evalString(node.left, scope) + this.evalString(node.right, scope)
    }
    if (ts.isIdentifier(node)) {
      const binding = scope.get(node.text)
      if (!binding) throw new Unk(`name '${node.text}' is not a locally verified constant`)
      if (binding.k === 'value' || binding.k === 'path') return binding.value
      if (binding.k === 'enum') throw new Unk('value comes from directory enumeration', binding.base)
      throw new Unk(`name '${node.text}' is ${binding.k}`)
    }
    if (ts.isCallExpression(node)) return this.evalCallString(node, scope)
    if (ts.isPropertyAccessExpression(node)) {
      const binding = ts.isIdentifier(node.expression) ? scope.get(node.expression.text) : null
      if (binding && (binding.k === 'path' || binding.k === 'value') && ts.isIdentifier(node.name)) {
        return this.evalPathMember(binding.value, node.name.text)
      }
      throw new Unk('property access not evaluated')
    }
    throw new Unk(`expression ${this.ts.SyntaxKind[node.kind]} not evaluated`)
  }

  evalPathMember(value: string, name: string): string {
    const work = value.replace(/[\\/]+$/, '')
    const cut = Math.max(work.lastIndexOf('/'), work.lastIndexOf('\\'))
    if (name === 'parent') return cut > 0 ? work.slice(0, cut) : cut === 0 ? work.slice(0, 1) : '.'
    if (name === 'name') return cut >= 0 ? work.slice(cut + 1) : work
    if (name === 'stem' || name === 'suffix') {
      const base = cut >= 0 ? work.slice(cut + 1) : work
      const dot = base.lastIndexOf('.')
      return name === 'stem' ? (dot > 0 ? base.slice(0, dot) : base) : dot > 0 ? base.slice(dot) : ''
    }
    throw new Unk(`path member '${name}' not evaluated`)
  }

  evalCallString(node: TS.CallExpression, scope: Scope): string {
    this.tick()
    const dotted = this.dotted(node.expression, scope)
    const args = node.arguments
    if (dotted && PATH_MODULES.has(dotted.split('.')[0])) {
      const members = dotted
        .split('.')
        .slice(1)
        .filter((m) => m !== 'posix' && m !== 'win32')
      const method = members[members.length - 1]
      if (members.length === 1 && PATH_METHODS.has(method)) {
        if (method === 'join') {
          const parts = args.map((a) => this.evalString(a, scope))
          if (parts.length === 0) throw new Unk('join with no parts')
          let base = parts[0]
          for (const part of parts.slice(1)) {
            if (/^[\\/]/.test(part) || /^[A-Za-z]:/.test(part)) base = part
            else base = base.endsWith('/') || base.endsWith('\\') ? base + part : base + this.sep + part
          }
          return base
        }
        const value = this.evalString(args[0], scope)
        if (method === 'resolve') {
          if (/^[\\/]/.test(value) || /^[A-Za-z]:/.test(value)) return value
          if (this.cwd)
            return this.cwd.endsWith('/') || this.cwd.endsWith('\\') ? this.cwd + value : this.cwd + this.sep + value
          throw new Unk('relative resolve without a verified cwd')
        }
        if (method === 'normalize') return value
        return this.evalPathMember(value, method)
      }
    }
    if (dotted && dotted === 'process.cwd' && this.cwd) return this.cwd
    if (this.ts.isIdentifier(node.expression) && node.expression.text === 'String' && args.length === 1)
      return this.evalString(args[0], scope)
    throw new Unk(`call ${dotted ?? 'opaque'} not evaluated`)
  }

  // ---------------- 绑定 ----------------

  bindModule(name: string, module: string, scope: Scope): void {
    scope.vars.set(name, { k: 'module', module })
  }

  bindImports(sf: TS.SourceFile, scope: Scope): void {
    const ts = this.ts
    for (const statement of sf.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const module = statement.moduleSpecifier.text
        const clause = statement.importClause
        if (!clause) continue
        if (clause.name) this.bindModule(clause.name.text, module, scope)
        const bindings = clause.namedBindings
        if (bindings && ts.isNamespaceImport(bindings)) this.bindModule(bindings.name.text, module, scope)
        else if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            const imported =
              element.propertyName && ts.isIdentifier(element.propertyName)
                ? element.propertyName.text
                : element.name.text
            scope.vars.set(element.name.text, { k: 'member', module, member: imported })
          }
        }
      } else if (
        ts.isImportEqualsDeclaration(statement) &&
        statement.moduleReference &&
        ts.isExternalModuleReference(statement.moduleReference) &&
        statement.moduleReference.expression &&
        ts.isStringLiteral(statement.moduleReference.expression)
      ) {
        this.bindModule(statement.name.text, statement.moduleReference.expression.text, scope)
      }
    }
  }

  bindDeclaration(statement: TS.Statement, scope: Scope): boolean {
    const ts = this.ts
    if (!ts.isVariableStatement(statement)) return false
    let bound = false
    for (const declaration of statement.declarationList.declarations) {
      // const { remove, removeSync } = require('fs-extra') —— 成员绑定。
      if (
        ts.isObjectBindingPattern(declaration.name) &&
        declaration.initializer &&
        ts.isCallExpression(declaration.initializer) &&
        ts.isIdentifier(declaration.initializer.expression) &&
        declaration.initializer.expression.text === 'require' &&
        declaration.initializer.arguments.length === 1 &&
        ts.isStringLiteral(declaration.initializer.arguments[0])
      ) {
        const module = declaration.initializer.arguments[0].text
        for (const element of declaration.name.elements) {
          if (!ts.isBindingElement(element)) continue
          const imported =
            element.propertyName && ts.isIdentifier(element.propertyName)
              ? element.propertyName.text
              : ts.isIdentifier(element.name)
                ? element.name.text
                : null
          if (imported && ts.isIdentifier(element.name)) {
            scope.vars.set(element.name.text, { k: 'member', module, member: imported })
            bound = true
          }
        }
        continue
      }
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue
      bound = bound || this.bindInitializer(declaration.name.text, declaration.initializer, scope)
    }
    return bound
  }

  bindInitializer(name: string, initializer: TS.Expression, scope: Scope): boolean {
    const ts = this.ts
    this.tick()
    // const fs = require('node:fs') / const { rm } = require('node:fs/promises')
    if (
      ts.isCallExpression(initializer) &&
      ts.isIdentifier(initializer.expression) &&
      initializer.expression.text === 'require' &&
      initializer.arguments.length === 1 &&
      ts.isStringLiteral(initializer.arguments[0])
    ) {
      const module = initializer.arguments[0].text
      this.bindModule(name, module, scope)
      return true
    }
    // const rm = fs.rm / const r = rimraf.sync / const p = path.join
    if (ts.isPropertyAccessExpression(initializer) && ts.isIdentifier(initializer.name)) {
      const dotted = this.dotted(initializer, scope)
      if (dotted) {
        const [module, ...members] = dotted.split('.')
        scope.vars.set(name, { k: 'member', module, member: members.join('.') })
        return true
      }
    }
    // const p = Path(d) / 路径值
    if (
      ts.isCallExpression(initializer) ||
      ts.isStringLiteral(initializer) ||
      ts.isTemplateExpression(initializer) ||
      (ts.isBinaryExpression(initializer) && initializer.operatorToken.kind === ts.SyntaxKind.PlusToken)
    ) {
      try {
        scope.vars.set(name, { k: 'path', value: this.evalString(initializer, scope) })
        return true
      } catch (error) {
        if (!(error instanceof Unk)) throw error
        scope.vars.set(name, { k: 'unknown' })
        return false
      }
    }
    // 局部函数引用：const clean = (p) => { ... }
    if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
      scope.vars.set(name, { k: 'func', node: initializer, name })
      this.functions.set(name, initializer)
      return true
    }
    if (ts.isIdentifier(initializer)) {
      const binding = scope.get(initializer.text)
      if (binding && (binding.k === 'value' || binding.k === 'path')) {
        scope.vars.set(name, { k: 'path', value: binding.value })
        return true
      }
      if (binding && binding.k === 'member') {
        scope.vars.set(name, { k: 'member', module: binding.module, member: binding.member })
        return true
      }
    }
    scope.vars.set(name, { k: 'unknown' })
    return false
  }

  // ---------------- 语句遍历 ----------------

  walkStatements(statements: readonly TS.Statement[], scope: Scope, depth: number, fn: string | null): void {
    for (const statement of statements) this.walkStatement(statement, scope, depth, fn)
  }

  walkStatement(statement: TS.Statement, scope: Scope, depth: number, fn: string | null): void {
    this.tick()
    const ts = this.ts
    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) return // 可达性阶段
    if (ts.isVariableStatement(statement)) {
      this.bindDeclaration(statement, scope)
      this.walkNode(statement.declarationList, scope, depth, fn)
      return
    }
    if (ts.isExpressionStatement(statement)) {
      this.walkExpression(statement.expression, scope, depth, fn)
      return
    }
    if (ts.isIfStatement(statement)) {
      this.walkExpression(statement.expression, scope, depth, fn)
      this.walkStatement(statement.thenStatement, scope, depth + 1, fn)
      if (statement.elseStatement) this.walkStatement(statement.elseStatement, scope, depth + 1, fn)
      return
    }
    // WhileStatement 的循环体在 `statement` 里（没有 thenStatement）。
    if (ts.isWhileStatement(statement)) {
      this.walkExpression(statement.expression, scope, depth, fn)
      this.walkStatement(statement.statement, scope, depth + 1, fn)
      return
    }
    if (ts.isForStatement(statement) || ts.isForOfStatement(statement) || ts.isForInStatement(statement)) {
      if (ts.isForStatement(statement)) {
        if (statement.initializer) this.walkNode(statement.initializer, scope, depth, fn)
        if (statement.condition) this.walkExpression(statement.condition, scope, depth, fn)
        if (statement.incrementor) this.walkExpression(statement.incrementor, scope, depth, fn)
      } else {
        if (statement.initializer) this.walkNode(statement.initializer, scope, depth, fn)
        this.bindEnumeration(statement, scope)
        this.walkExpression(statement.expression, scope, depth, fn)
      }
      this.walkStatement(statement.statement, scope, depth + 1, fn)
      return
    }
    if (ts.isDoStatement(statement)) {
      this.walkStatement(statement.statement, scope, depth + 1, fn)
      this.walkExpression(statement.expression, scope, depth, fn)
      return
    }
    if (ts.isBlock(statement)) {
      this.walkStatements(statement.statements, new Scope(scope), depth, fn)
      return
    }
    if (ts.isTryStatement(statement)) {
      this.walkStatement(statement.tryBlock, scope, depth + 1, fn)
      if (statement.catchClause && statement.catchClause.block)
        this.walkStatement(statement.catchClause.block, scope, depth + 1, fn)
      if (statement.finallyBlock) this.walkStatement(statement.finallyBlock, scope, depth + 1, fn)
      return
    }
    if (ts.isSwitchStatement(statement)) {
      this.walkExpression(statement.expression, scope, depth, fn)
      for (const clause of statement.caseBlock.clauses) this.walkStatements(clause.statements, scope, depth + 1, fn)
      return
    }
    if (ts.isReturnStatement(statement) && statement.expression) {
      this.walkExpression(statement.expression, scope, depth, fn)
      return
    }
    this.walkNode(statement, scope, depth, fn)
  }

  bindEnumeration(statement: TS.Statement, scope: Scope): void {
    // for (const f of fs.readdirSync(dir)) -> 带已验证 base 的枚举绑定
    const ts = this.ts
    if (!ts.isForOfStatement(statement)) return
    let boundName: string | null = null
    if (ts.isIdentifier(statement.initializer)) boundName = statement.initializer.text
    else if (
      ts.isVariableDeclarationList(statement.initializer) &&
      statement.initializer.declarations.length === 1 &&
      ts.isIdentifier(statement.initializer.declarations[0].name)
    )
      boundName = statement.initializer.declarations[0].name.text
    if (!boundName) return
    const call = statement.expression
    if (!ts.isCallExpression(call)) return
    const dotted = this.dotted(call.expression, scope)
    if (!dotted) return
    const [module, ...members] = dotted.split('.')
    if (FS_MODULES.has(module) || FS_PROMISES_MODULES.has(module)) {
      const method = members[members.length - 1]
      if (method !== 'readdir' && method !== 'readdirSync') return
      try {
        const base = this.evalString(call.arguments[0], scope)
        scope.vars.set(boundName, { k: 'enum', base })
      } catch (error) {
        if (error instanceof Unk && error.base) scope.vars.set(boundName, { k: 'enum', base: error.base })
      }
    }
  }

  walkExpression(node: TS.Node, scope: Scope, depth: number, fn: string | null): void {
    this.tick()
    const ts = this.ts
    if (ts.isCallExpression(node)) {
      this.handleCall(node, scope, depth, fn)
      return
    }
    if (ts.isNewExpression(node)) {
      const dotted = this.dotted(node.expression, scope)
      const name = dotted ?? (ts.isIdentifier(node.expression) ? node.expression.text : null)
      if (name === 'Function' || name === 'eval') {
        this.add({
          t: 'candidate',
          kind: 'dynamic-execution',
          reason: 'new Function executes dynamically constructed code',
          condition: this.cond(depth),
          line: this.line(node),
          ...(fn ? { function: fn } : {}),
        })
        return
      }
      for (const arg of node.arguments ?? []) this.walkExpression(arg, scope, depth, fn)
      return
    }
    // 对子节点做深度优先，排除点号解析噪声。
    ts.forEachChild(node, (child: TS.Node) => {
      if (ts.isCallExpression(child) || ts.isNewExpression(child)) this.walkExpression(child, scope, depth, fn)
      else if (ts.isStatement(child)) this.walkStatement(child, scope, depth, fn)
      else this.walkExpression(child, scope, depth, fn)
    })
  }

  walkNode(node: TS.Node, scope: Scope, depth: number, fn: string | null): void {
    const ts = this.ts
    ts.forEachChild(node, (child: TS.Node) => {
      if (ts.isStatement(child)) this.walkStatement(child, scope, depth, fn)
      else this.walkExpression(child, scope, depth, fn)
    })
  }

  // ---------------- 调用派发 ----------------

  handleCall(node: TS.CallExpression, scope: Scope, depth: number, fn: string | null): void {
    this.tick()
    const ts = this.ts
    const line = this.line(node)
    const cond = this.cond(depth)
    const dotted = this.dotted(node.expression, scope)
    // 被调链的根，若其为 require(...) 调用（如果有）：直接链
    //（require('cp').exec(x)）和动态说明符的 require。
    const requireRoot = this.rootRequireCall(node.expression)

    // tools.<name> / ctx.tools.<name> 的 SDK 子调用：dispatch 时经过自己的门禁。
    if (
      dotted &&
      (dotted === 'tools' ||
        dotted.startsWith('tools.') ||
        dotted.startsWith('ctx.tools.') ||
        dotted.startsWith('ctx.'))
    )
      return

    if (!dotted && ts.isIdentifier(node.expression)) {
      const name = node.expression.text
      if (name === 'eval') {
        this.add({
          t: 'candidate',
          kind: 'dynamic-execution',
          reason: 'eval() executes dynamically constructed code',
          condition: cond,
          line,
          ...(fn ? { function: fn } : {}),
        })
        return
      }
      if (name === 'require' && node.arguments.length === 1 && !ts.isStringLiteral(node.arguments[0])) {
        this.opaqueCalls.add('require(dynamic)')
        return
      }
      // require(<字符串字面量>) 调用是可证明的绑定，不是不透明表面（R-9）：
      // 直接链与解构形式都会解析它。
      if (name === 'require' && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
        return
      }
      const binding = scope.get(name)
      if (binding && binding.k === 'func') {
        this.inlineFunction(binding, node, scope, depth)
        return
      }
      if (!binding) this.opaqueCalls.add(name)
    }

    if (!dotted) {
      // 绝不能静默丢弃的反例：动态计算的模块说明符的 require
      //（require(m).rmSync(x)）以及已解析 sink 模块上的计算成员名（fs[k](x)）都是
      // 动态执行风险候选。
      if (requireRoot && !ts.isStringLiteral(requireRoot.arguments[0])) {
        this.add({
          t: 'candidate',
          kind: 'dynamic-execution',
          reason: 'require() module specifier is not statically known',
          condition: cond,
          line,
          ...(fn ? { function: fn } : {}),
        })
      } else if (
        ts.isElementAccessExpression(node.expression) &&
        node.expression.argumentExpression &&
        !ts.isStringLiteral(node.expression.argumentExpression)
      ) {
        const base = this.dotted(node.expression.expression, scope)
        const baseModule = base ? base.split('.')[0] : null
        if (baseModule && SINK_MODULES.has(baseModule)) {
          this.add({
            t: 'candidate',
            kind: 'dynamic-execution',
            reason: 'member name of a resolved module is computed at runtime',
            condition: cond,
            line,
            ...(fn ? { function: fn } : {}),
          })
        }
      }
      // 对值的方法调用（例如 Path(...).unlink()）——尝试接收者路径值。
      if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.name)) {
        if (this.handleValueMethod(node, scope, cond, line, fn)) return
        const receiverBinding = ts.isIdentifier(node.expression.expression)
          ? scope.get(node.expression.expression.text)
          : null
        if (receiverBinding && (receiverBinding.k === 'path' || receiverBinding.k === 'value')) {
          this.opaqueCalls.add(node.expression.name.text)
          return
        }
      }
      for (const arg of node.arguments) this.walkExpression(arg, scope, depth, fn)
      return
    }

    const [module, ...members] = dotted.split('.')
    const member = members[members.length - 1]
    const chain = members.filter((m) => m !== 'promises' && m !== 'posix' && m !== 'win32')

    if ((FS_MODULES.has(module) || FS_PROMISES_MODULES.has(module)) && chain.length === 1) {
      const contentAction = FS_CONTENT.get(member)
      if (contentAction) {
        this.reportContent(contentAction, node.arguments[0], scope, cond, line, fn)
        return
      }
      if (FS_COPY.has(member)) {
        this.reportContent('copy-content', node.arguments[0], scope, cond, line, fn)
        this.reportContent('write-content', node.arguments[1], scope, cond, line, fn)
        return
      }
      if (FS_DELETE.has(member)) {
        this.reportDelete(node, member, scope, cond, line, fn, {
          recursiveOption: member === 'rm' || member === 'rmSync' || member === 'rmdir' || member === 'rmdirSync',
        })
        return
      }
      if (chain.length === 1 && FS_MOVE.has(member)) {
        this.reportMove(node, scope, cond, line, fn)
        return
      }
    }
    if (FSX_MODULES.has(module) && chain.length === 1) {
      if (FSX_DELETE.has(member)) {
        this.reportDelete(node, member, scope, cond, line, fn, {
          recursiveOption: false,
          alwaysRecursive: true,
          contentsOnly: member.startsWith('emptyDir'),
        })
        return
      }
      if (FSX_MOVE.has(member)) {
        this.reportMove(node, scope, cond, line, fn)
        return
      }
    }
    if (RIMRAF_MODULES.has(module) && chain.length === 1 && RIMRAF_DELETE.has(member)) {
      this.reportDelete(node, member, scope, cond, line, fn, { recursiveOption: false, alwaysRecursive: true })
      return
    }
    if (CP_MODULES.has(module) && chain.length === 1) {
      if (CP_SHELL.has(member)) {
        this.reportShellExec(node, scope, cond, line, fn)
        return
      }
      if (CP_ARGV.has(member)) {
        this.reportSpawn(node, scope, cond, line, fn)
        return
      }
      if (member === 'fork') {
        this.reportFork(node, scope, cond, line, fn)
        return
      }
    }
    // 通过 require 直接链在未建模模块上调用执行 sink 名（require('cp').exec(x)）属于
    // 动态执行，绝不静默跳过。未建模模块上的导入/成员绑定保持既有的不透明语义。
    if (
      requireRoot &&
      ts.isStringLiteral(requireRoot.arguments[0]) &&
      CP_SINK_NAMES.has(member) &&
      !MODELED_MODULES.has(module)
    ) {
      this.add({
        t: 'candidate',
        kind: 'dynamic-execution',
        reason: `execution sink '${member}' on unmodeled module '${module}'`,
        condition: cond,
        line,
        ...(fn ? { function: fn } : {}),
      })
      return
    }
    for (const arg of node.arguments) this.walkExpression(arg, scope, depth, fn)
  }

  // 沿被调链向下走到根 require(...) 调用（如果有）。
  rootRequireCall(node: TS.Node): TS.CallExpression | null {
    const ts = this.ts
    let current: TS.Node = node
    while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) current = current.expression
    if (
      ts.isCallExpression(current) &&
      ts.isIdentifier(current.expression) &&
      current.expression.text === 'require' &&
      current.arguments.length === 1
    )
      return current
    return null
  }

  handleValueMethod(node: TS.CallExpression, scope: Scope, cond: string, line: number, fn: string | null): boolean {
    // 路径绑定的方法 sink：p.unlink()、p.rmdir()；rimraf 的默认调用形态通过模块
    // 绑定处理；这里只覆盖值接收者。
    const ts = this.ts
    const expression = node.expression as TS.PropertyAccessExpression
    const attr = expression.name.text
    if (attr !== 'unlink' && attr !== 'rmdir') return false
    const binding = ts.isIdentifier(expression.expression) ? scope.get(expression.expression.text) : null
    if (!binding || (binding.k !== 'path' && binding.k !== 'value')) return false
    this.add({
      t: 'operation',
      action: 'delete',
      target: { kind: 'exact', paths: [binding.value] },
      recursive: false,
      condition: cond,
      line,
      ...(fn ? { function: fn } : {}),
    })
    return true
  }

  resolveTarget(
    node: TS.CallExpression,
    scope: Scope,
  ): { value?: string; candidateReason?: string; knownScope?: unknown } {
    // 返回 {value} 或 {candidateReason, knownScope?}
    const args = node.arguments
    if (args.length === 0) return { candidateReason: 'sink called without a positional target' }
    try {
      return { value: this.evalString(args[0], scope) }
    } catch (error) {
      if (!(error instanceof Unk)) throw error
      let receiver: string | null = null
      if (this.ts.isIdentifier(args[0])) {
        const binding = scope.get(args[0].text)
        if (binding && binding.k === 'enum') receiver = binding.base
      }
      return {
        candidateReason: `target is not statically evaluable (${error.message})`,
        knownScope: receiver ? [receiver] : error.base ? [error.base] : null,
      }
    }
  }

  reportContent(
    action: string,
    argument: TS.Expression | undefined,
    scope: Scope,
    condition: string,
    line: number,
    fn: string | null,
  ): void {
    if (!argument) return
    try {
      const value = this.evalString(argument, scope)
      this.add({
        t: 'operation',
        action,
        target: { kind: 'exact', paths: [value] },
        recursive: false,
        condition,
        line,
        ...(fn ? { function: fn } : {}),
      })
    } catch (error) {
      if (!(error instanceof Unk)) throw error
      this.add({ t: 'gap', kind: 'content-target-unresolved', line, ...(fn ? { function: fn } : {}) })
    }
  }

  reportDelete(
    node: TS.CallExpression,
    member: string,
    scope: Scope,
    cond: string,
    line: number,
    fn: string | null,
    {
      recursiveOption,
      alwaysRecursive = false,
      contentsOnly = false,
    }: { recursiveOption: boolean; alwaysRecursive?: boolean; contentsOnly?: boolean },
  ): void {
    let recursive: boolean | 'unknown' = alwaysRecursive
    let details: string | null = contentsOnly ? 'directory contents are removed, the directory itself is kept' : null
    if (recursiveOption) {
      const options = node.arguments[1]
      if (options && this.ts.isObjectLiteralExpression(options)) {
        for (const property of options.properties) {
          if (this.ts.isSpreadAssignment(property) || this.ts.isComputedPropertyName(property.name)) {
            recursive = 'unknown'
          } else if ((property.name as TS.Identifier | undefined)?.text === 'recursive') {
            const kind = this.ts.isPropertyAssignment(property) ? property.initializer.kind : undefined
            recursive =
              kind === this.ts.SyntaxKind.TrueKeyword
                ? true
                : kind === this.ts.SyntaxKind.FalseKeyword
                  ? false
                  : 'unknown'
          }
        }
      } else if (options) {
        recursive = 'unknown'
        details = 'options object is not statically known'
      }
    }
    const target = this.resolveTarget(node, scope)
    if (target.value !== undefined) {
      this.add({
        t: 'operation',
        action: 'delete',
        target: { kind: 'exact', paths: [target.value] },
        recursive,
        condition: cond,
        line,
        ...(details ? { details } : {}),
        ...(fn ? { function: fn } : {}),
      })
    } else {
      this.add({
        t: 'candidate',
        kind: 'unverified-effect',
        reason: `${member}: ${target.candidateReason}`,
        condition: cond,
        line,
        ...(target.knownScope ? { knownScope: target.knownScope } : {}),
        ...(fn ? { function: fn } : {}),
      })
    }
  }

  reportMove(node: TS.CallExpression, scope: Scope, cond: string, line: number, fn: string | null): void {
    const args = node.arguments
    if (args.length < 2) {
      this.add({
        t: 'candidate',
        kind: 'unverified-effect',
        reason: 'move without statically known source or destination',
        condition: cond,
        line,
        ...(fn ? { function: fn } : {}),
      })
      return
    }
    let source: string | undefined
    let destination: string | undefined
    const issues: string[] = []
    try {
      source = this.evalString(args[0], scope)
    } catch (error) {
      if (!(error instanceof Unk)) throw error
      issues.push(`source (${error.message})`)
    }
    try {
      destination = this.evalString(args[1], scope)
    } catch (error) {
      if (!(error instanceof Unk)) throw error
      issues.push(`destination (${error.message})`)
    }
    if (issues.length > 0) {
      this.add({
        t: 'candidate',
        kind: 'unverified-effect',
        reason: `move: ${issues.join(', ')} not statically evaluable`,
        condition: cond,
        line,
        ...(fn ? { function: fn } : {}),
      })
      return
    }
    this.add({
      t: 'operation',
      action: 'move-source',
      target: { kind: 'exact', paths: [source] },
      recursive: false,
      condition: cond,
      line,
      ...(destination ? { details: `destination: ${destination}` } : {}),
      ...(fn ? { function: fn } : {}),
    })
  }

  reportShellExec(node: TS.CallExpression, scope: Scope, cond: string, line: number, fn: string | null): void {
    const command = node.arguments[0]
    try {
      const text = this.evalString(command, scope)
      this.add({ t: 'shell', text, condition: cond, line, ...(fn ? { function: fn } : {}) })
    } catch (error) {
      if (!(error instanceof Unk)) throw error
      this.add({
        t: 'candidate',
        kind: 'dynamic-execution',
        reason: `exec command is not statically known (${error.message})`,
        condition: cond,
        line,
        ...(error.base ? { knownScope: [error.base] } : {}),
        ...(fn ? { function: fn } : {}),
      })
    }
  }

  reportSpawn(node: TS.CallExpression, scope: Scope, cond: string, line: number, fn: string | null): void {
    const args = node.arguments
    if (args.length === 0) {
      this.add({
        t: 'candidate',
        kind: 'dynamic-execution',
        reason: 'spawn without a static command',
        condition: cond,
        line,
        ...(fn ? { function: fn } : {}),
      })
      return
    }
    let shellOption = false
    const options = args[2]
    if (options && this.ts.isObjectLiteralExpression(options)) {
      for (const property of options.properties) {
        if (
          this.ts.isPropertyAssignment(property) &&
          this.ts.isIdentifier(property.name) &&
          property.name.text === 'shell'
        ) {
          shellOption = property.initializer.kind === this.ts.SyntaxKind.TrueKeyword
        }
      }
    }
    let executable: string
    try {
      executable = this.evalString(args[0], scope)
    } catch (error) {
      if (!(error instanceof Unk)) throw error
      this.add({
        t: 'candidate',
        kind: 'dynamic-execution',
        reason: `spawn command is not statically known (${error.message})`,
        condition: cond,
        line,
        ...(error.base ? { knownScope: [error.base] } : {}),
        ...(fn ? { function: fn } : {}),
      })
      return
    }
    const argv: (string | null)[] = []
    let allStatic = true
    if (args[1] && this.ts.isArrayLiteralExpression(args[1])) {
      for (const element of args[1].elements) {
        if (this.ts.isSpreadElement(element)) {
          allStatic = false
          argv.push(null)
          continue
        }
        try {
          argv.push(this.evalString(element, scope))
        } catch (error) {
          if (!(error instanceof Unk)) throw error
          argv.push(null)
          allStatic = false
        }
      }
    } else if (args[1]) {
      allStatic = false
    }
    if (shellOption) {
      if (allStatic) {
        const text = [executable, ...argv].join(' ')
        this.add({ t: 'shell', text, condition: cond, line, ...(fn ? { function: fn } : {}) })
      } else {
        this.add({
          t: 'candidate',
          kind: 'dynamic-execution',
          reason: 'spawn with shell:true has a partially dynamic command',
          condition: cond,
          line,
          ...(fn ? { function: fn } : {}),
        })
      }
      return
    }
    if (isRuntimeSpawn(executable, argv)) {
      this.add({ t: 'child-script', executable, args: argv, condition: cond, line, ...(fn ? { function: fn } : {}) })
    } else {
      this.add({ t: 'command', executable, args: argv, condition: cond, line, ...(fn ? { function: fn } : {}) })
    }
  }

  reportFork(node: TS.CallExpression, scope: Scope, cond: string, line: number, fn: string | null): void {
    const args = node.arguments
    if (args.length === 0) {
      this.add({
        t: 'candidate',
        kind: 'dynamic-execution',
        reason: 'fork without a static module path',
        condition: cond,
        line,
        ...(fn ? { function: fn } : {}),
      })
      return
    }
    let script: string
    try {
      script = this.evalString(args[0], scope)
    } catch (error) {
      if (!(error instanceof Unk)) throw error
      this.add({
        t: 'candidate',
        kind: 'dynamic-execution',
        reason: `fork module path is not statically known (${error.message})`,
        condition: cond,
        line,
        ...(fn ? { function: fn } : {}),
      })
      return
    }
    const argv: (string | null)[] = [script]
    if (args[1] && this.ts.isArrayLiteralExpression(args[1])) {
      for (const element of args[1].elements) {
        try {
          argv.push(this.evalString(element, scope))
        } catch {
          argv.push(null)
        }
      }
    }
    this.add({
      t: 'child-script',
      executable: 'node',
      args: argv,
      condition: cond,
      line,
      ...(fn ? { function: fn } : {}),
    })
  }

  // ---------------- 局部函数内联 ----------------

  inlineFunction(
    binding: { k: 'func'; node: FunctionLikeNode; name: string },
    callNode: TS.CallExpression,
    scope: Scope,
    depth: number,
  ): void {
    this.tick()
    const ts = this.ts
    const name = binding.name ?? '<anonymous>'
    if (this.activeStack.includes(name)) return
    this.inlined.add(name)
    if (this.activeStack.length >= 4) {
      this.gap('call-depth-exceeded', 'local function inlining stopped at depth limit', callNode, name)
      return
    }
    const local = new Scope(scope)
    const { names: params, rest } = getParameterNames(ts, binding.node)
    const args = callNode.arguments
    for (let index = 0; index < params.length; index += 1) {
      const param = params[index]
      if (!param) continue
      if (index < args.length) {
        try {
          local.vars.set(param, { k: 'path', value: this.evalString(args[index], scope) })
        } catch (error) {
          if (!(error instanceof Unk)) throw error
          local.vars.set(param, { k: 'unknown' })
        }
      } else local.vars.set(param, { k: 'unknown' })
    }
    if (rest) local.vars.set(rest, { k: 'unknown' })
    this.activeStack.push(name)
    try {
      const body = binding.node.body
      if (body && ts.isBlock(body)) this.walkStatements(body.statements, local, depth, name)
      else if (body) this.walkExpression(body, local, depth, name)
    } finally {
      this.activeStack.pop()
    }
  }

  analyzeDetached(
    node: { parameters?: TS.NodeArray<TS.ParameterDeclaration>; body?: TS.ConciseBody },
    name: string,
  ): void {
    const ts = this.ts
    const local = new Scope()
    const { names, rest } = getParameterNames(ts, node)
    for (const param of names) if (param) local.vars.set(param, { k: 'unknown' })
    if (rest) local.vars.set(rest, { k: 'unknown' })
    this.activeStack.push(name)
    try {
      const body = node.body
      if (body && ts.isBlock(body)) this.walkStatements(body.statements, local, 1, name)
      else if (body) this.walkExpression(body, local, 1, name)
    } finally {
      this.activeStack.pop()
    }
  }

  // ---------------- 可达性 ----------------

  collectSymbols(sf: TS.SourceFile, scope: Scope): void {
    const ts = this.ts
    for (const statement of sf.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        this.functions.set(statement.name.text, statement)
        scope.vars.set(statement.name.text, { k: 'func', node: statement, name: statement.name.text })
      } else if (ts.isClassDeclaration(statement) && statement.name) {
        this.classes.set(statement.name.text, statement)
        scope.vars.set(statement.name.text, { k: 'unknown' })
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue
          if (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer)) {
            this.functions.set(declaration.name.text, declaration.initializer)
            scope.vars.set(declaration.name.text, {
              k: 'func',
              node: declaration.initializer,
              name: declaration.name.text,
            })
          }
        }
      }
    }
    for (const node of sf.statements) collectCallsAndReferences(ts, node, this.callSites, this.referenced, null)
  }

  hasRegisteredSink(node: TS.Node, scope: Scope): boolean {
    let found = false
    const visit = (current: TS.Node): void => {
      this.tick()
      const ts = this.ts
      if (ts.isCallExpression(current)) {
        const dotted = this.dotted(current.expression, scope)
        if (dotted) {
          const [module, ...members] = dotted.split('.')
          const chain = members.filter((m) => m !== 'promises' && m !== 'posix' && m !== 'win32')
          if (
            (FS_MODULES.has(module) ||
              FS_PROMISES_MODULES.has(module) ||
              FSX_MODULES.has(module) ||
              RIMRAF_MODULES.has(module) ||
              CP_MODULES.has(module)) &&
            chain.length === 1
          ) {
            found = true
            return
          }
        }
        const name = ts.isIdentifier(current.expression) ? current.expression.text : null
        if (name === 'eval' || name === 'exec' || name === 'compile') {
          found = true
          return
        }
      }
      if (found) return
      ts.forEachChild(current, visit)
    }
    try {
      visit(node)
    } catch {
      return true
    }
    return found
  }

  run(sf: TS.SourceFile): void {
    const moduleScope = new Scope()
    this.bindImports(sf, moduleScope)
    this.collectSymbols(sf, moduleScope)
    this.walkStatements(sf.statements, moduleScope, 0, null)
    for (const [name, node] of this.functions) {
      if ((this.callSites.has(name) || this.referenced.has(name)) && !this.inlined.has(name))
        this.analyzeDetached(node, name)
    }
    if (this.classes) {
      for (const [name, classNode] of this.classes) {
        for (const member of classNode.members) {
          const method = this.ts.isMethodDeclaration(member) ? member : null
          if (!method || !method.body) continue
          const methodName = (method.name as TS.Identifier | undefined)?.text ?? '<computed>'
          if (this.referenced.has(name))
            this.analyzeDetached({ body: method.body, parameters: method.parameters }, `${name}.${methodName}`)
          else if (this.hasRegisteredSink(method, moduleScope))
            this.gap('unreached-sink-function', `method of never-referenced class '${name}'`, method, methodName)
        }
      }
    }
    for (const [name, node] of this.functions) {
      if (!this.callSites.has(name) && !this.referenced.has(name) && this.hasRegisteredSink(node, moduleScope)) {
        this.gap('unreached-sink-function', 'function is never called or referenced', node, name)
      }
    }
  }

  finish(truncated: string | null): { facts: Fact[]; truncated: string | null } {
    for (const entry of this.gaps) this.facts.push(entry)
    if (this.opaqueCalls.size > 0) {
      const sample = [...this.opaqueCalls].sort().slice(0, 8)
      this.facts.push({
        t: 'gap',
        kind: 'opaque-calls',
        detail: `unmodeled calls (possible under-report): ${sample.join(', ')}${this.opaqueCalls.size > 8 ? ' …' : ''}`,
      })
    }
    const seen = new Set<string>()
    const unique: Fact[] = []
    for (const fact of this.facts) {
      const key = JSON.stringify(fact)
      if (seen.has(key)) continue
      seen.add(key)
      unique.push(fact)
    }
    return { facts: unique, truncated }
  }
}

function getParameterNames(
  ts: TypeScriptModule,
  node: { parameters?: TS.NodeArray<TS.ParameterDeclaration> },
): { names: (string | null)[]; rest: string | null } {
  const names: (string | null)[] = []
  let rest: string | null = null
  for (const parameter of node.parameters ?? []) {
    if (parameter.dotDotDotToken) {
      if (ts.isIdentifier(parameter.name)) rest = parameter.name.text
      continue
    }
    names.push(ts.isIdentifier(parameter.name) ? parameter.name.text : null)
  }
  return { names, rest }
}

function collectCallsAndReferences(
  ts: TypeScriptModule,
  node: TS.Node,
  callSites: Map<string, TS.CallExpression[]>,
  referenced: Set<string>,
  skip: TS.Node | null,
): void {
  const visit = (current: TS.Node): void => {
    if (ts.isCallExpression(current) || ts.isNewExpression(current)) {
      if (ts.isIdentifier(current.expression)) {
        const list = callSites.get(current.expression.text) ?? []
        list.push(current as TS.CallExpression)
        callSites.set(current.expression.text, list)
        visitArguments(ts, current.arguments, callSites, referenced)
        return
      }
    } else if (ts.isIdentifier(current) && !ts.isPropertyName(current) && current !== skip) {
      const identifier = current as TS.Identifier
      const parent = identifier.parent
      const parentIsCallTarget =
        parent && (ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === identifier
      if (!parentIsCallTarget && !isBindingContext(ts, identifier)) referenced.add(identifier.text)
    }
    ts.forEachChild(current, visit)
  }
  visit(node)
}

function visitArguments(
  ts: TypeScriptModule,
  args: readonly TS.Expression[] | undefined,
  callSites: Map<string, TS.CallExpression[]>,
  referenced: Set<string>,
): void {
  for (const arg of args ?? []) collectCallsAndReferences(ts, arg, callSites, referenced, null)
}

function isBindingContext(ts: TypeScriptModule, identifier: TS.Identifier): boolean {
  const parent = identifier.parent
  if (!parent) return true
  if (ts.isVariableDeclaration(parent) && parent.name === identifier) return true
  if (ts.isParameter(parent) && parent.name === identifier) return true
  if (
    (ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isMethodDeclaration(parent)) &&
    parent.name === identifier
  )
    return true
  if (ts.isPropertyAccessExpression(parent) && parent.name === identifier) return true
  if (ts.isPropertyAssignment(parent) && parent.name === identifier) return true
  if (ts.isImportSpecifier(parent) && (parent.name === identifier || parent.propertyName === identifier)) return true
  if (ts.isImportClause(parent) && parent.name === identifier) return true
  if (ts.isNamespaceImport(parent) && parent.name === identifier) return true
  if (ts.isBindingElement(parent) && (parent.name === identifier || parent.propertyName === identifier)) return true
  return false
}

export function createJsProvider(options: { typescript?: unknown } = {}) {
  let ts: TypeScriptModule | null = (options.typescript as TypeScriptModule | null | undefined) ?? null
  let disposed = false
  function loadTs(): TypeScriptModule {
    if (ts) return ts
    try {
      ts = createRequire(import.meta.url)('typescript') as TypeScriptModule
    } catch {
      const missing = new Error('typescript dependency is not installed') as Error & { unavailable?: boolean }
      missing.unavailable = true
      throw missing
    }
    return ts
  }

  return {
    /** 将一个内联 JS/TS 单元解析为事实对象。提供方失败时抛出。 */
    analyze(
      source: string,
      {
        language,
        cwd,
        platform,
        limits,
        signal,
      }: { language: string; cwd?: unknown; platform?: unknown; limits: ProgramLimits; signal?: AbortSignal },
    ): ProviderOutcome & { parseDiagnostics: boolean; stepsUsed: number } {
      if (disposed) throw new Error('provider disposed')
      const compiler = loadTs()
      const scriptKind = language === 'typescript' ? compiler.ScriptKind.TS : compiler.ScriptKind.JS
      const sourceFile = compiler.createSourceFile(
        language === 'typescript' ? 'unit.ts' : 'unit.js',
        source,
        compiler.ScriptTarget.Latest,
        /* setParentNodes */ true,
        scriptKind,
      )
      const analyzer = new Analyzer(
        compiler,
        sourceFile,
        typeof cwd === 'string' ? cwd : null,
        typeof platform === 'string' ? platform : null,
        limits.maxSteps,
        4096,
        { signal, deadline: limits.deadline },
      )
      let truncated: string | null = null
      try {
        analyzer.run(sourceFile)
      } catch (signal2) {
        if (signal2 === 'steps' || signal2 === 'facts') truncated = signal2
        else throw signal2 // 'cancelled' | 'timeout' | 真实错误：绝不作为结果
      }
      const parseDiagnostics = (sourceFile as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics
      return {
        ...analyzer.finish(truncated),
        parseDiagnostics: Array.isArray(parseDiagnostics) && parseDiagnostics.length > 0,
        stepsUsed: analyzer.steps,
      }
    },
    dispose() {
      disposed = true
      ts = null
    },
  }
}
